// Fusion Agent CLI（M4）。同一内核的入口：
//   run                    本地跑一轮（默认 mock；--provider anthropic 接真实模型）
//   app-server             以 stdio NDJSON JSON-RPC 运行（Provider 由 FUSION_PROVIDER 决定）
//   debug schema           导出协议单源 schema
//   debug prompt-input     导出"模型实际可见的完整消息列表"
// P1（T05）追加三组子命令：market / skill / git（见 printHelp）。
// market / skill 走**进程内 RpcServer**（与桌面端同一条路由 → 输出必然一致）；
// git 直接调 kernel/git.ts（git 不进 RPC 协议，见设计 §9-3）。
import * as readline from "node:readline/promises";
import { createServer, type IncomingMessage } from "node:http";
import { Session } from "./kernel/session";
import { RpcServer, serveStdio } from "./kernel/rpc";
import { WebSocketTransport } from "./kernel/transport";
import { websocketAccept } from "./kernel/ws-frame";
import { DEFAULT_MODEL, MODELS } from "./kernel/provider";
import {
  BUILTIN_PROVIDER_KINDS,
  createProvider,
  listProviderFactories,
} from "./kernel/provider-factory";
import { createDefaultToolRuntime, createGitTools } from "./kernel/tools";
import { createAgentRuntime } from "./kernel/runtime";
import { formatDoctorTable, type SkillDoctorResult } from "./kernel/skill-doctor";
import { parseFeatureList } from "./kernel/features";
import { gitCommit, gitDiff, gitStatus } from "./kernel/git";
import type { PolicyDecision } from "./kernel/policy";
import { PolicyEngine } from "./kernel/policy";
import { assemblePrompt } from "./prompts/assembler";
import { resolvePrompt, type PromptResolution } from "./prompts/source";
import {
  METHODS,
  PROTOCOL_SCHEMA,
  PROTOCOL_VERSION,
  type ApprovalPolicy,
  type ToolCall,
} from "./protocol/index";

const [, , cmd, ...rest] = process.argv;

function printHelp(): void {
  console.log(`fusion-agent v${PROTOCOL_VERSION}（M4：工具 + Policy/Approval + Electron UI）

用法:
  fusion-agent run [选项] "<输入>"          本地跑一轮
  fusion-agent app-server                   以 stdio NDJSON JSON-RPC 运行服务
  fusion-agent app-server --transport ws [选项]  以 WebSocket 提供远程内核服务
  fusion-agent debug schema                 导出协议 schema
  fusion-agent debug models                 导出模型目录与 Provider 列表（JSON）
  fusion-agent debug prompt-input [选项]    导出模型可见消息（JSON）
  fusion-agent debug refresh-prompt [选项]  强制刷新提示词缓存

market 子命令（与桌面端同一条 RPC 路由，输出一致）:
  fusion-agent market list [--type plugin|skill|mcp] [--query <词>] [--json]
  fusion-agent market install <本地目录|索引 id> [--force] [--json]
  fusion-agent market remove <id> [--json]
  fusion-agent market enable <id> | disable <id> [--json]
  fusion-agent market sync [--url <索引地址>] [--timeout <毫秒>] [--json]
  fusion-agent market validate [目录] [--json]

skill 子命令:
  fusion-agent skill list [--all] [--json]
  fusion-agent skill get <id> [--json]
  fusion-agent skill doctor [--json]          技能自检（0 健康 / 1 有问题 / 2 无法判断）

git 子命令（只读两个 + 需确认的提交，D5 白名单）:
  fusion-agent git status [--json]
  fusion-agent git diff [路径] [--staged] [--stat] [--max-chars <n>] [--json]
  fusion-agent git commit --message "提交信息" [--paths a.txt,b.txt] [--yes] [--json]

plan 子命令:
  N/A（计划审批需要常驻会话；请用桌面端 Plan 卡片，或 run --mode plan 查看计划）

approval 子命令（审批记忆，T13）:
  fusion-agent approval list [--json]
  fusion-agent approval forget <folder | folder::tool> [--json]

ws 选项:
  --port <0-65535>             监听端口（默认 8787；0 表示随机端口）
  --host <地址>                监听地址（默认 127.0.0.1；显式放宽才绑其他地址）
  --token <token>              鉴权 token（缺省读 FUSION_WS_TOKEN）
  token 可经 query ?token= 或 Sec-WebSocket-Protocol 传递；缺失/错误返回 401。

run / prompt-input 选项:
  --provider <mock|anthropic|openai|openai-responses|custom>  Provider（默认 mock；也可用 FUSION_PROVIDER）
  --model <slug>               模型 slug（默认 ${DEFAULT_MODEL}）
  --cwd <路径>                 工作目录（影响环境上下文与工具根目录）
  --approval <auto|ask|deny>   审批策略（默认 auto）
  --mode <normal|plan>         plan 模式：先只读探索并产出计划再执行（默认 normal）
  --instructions <文本>         持久指令，追加到系统提示词
  --prompt-url <url>           提示词服务地址（缺省读 FUSION_PROMPT_URL）
  --user <id>                  灰度主体标识（缺省 anonymous）
  --mcp-config <文件>          MCP server 配置（JSON，含 servers/mcpServers）
  --features <列表>            启用能力，如 mcp,tool_search,code_mode

Anthropic 环境变量:
  ANTHROPIC_API_KEY / ANTHROPIC_BASE_URL / ANTHROPIC_MODEL / ANTHROPIC_MAX_TOKENS

提示词下发环境变量（M5）:
  FUSION_PROMPT_URL / FUSION_PROMPT_SIGNING_KEY / FUSION_PROMPT_ROLLOUT / FUSION_DATA_DIR

示例:
  npm run cli -- run "你好"
  npm run cli -- run --approval ask "写一个文件"
  npm run cli -- run --mode plan "重构登录模块"
  npm run cli -- market list --json
  npm run cli -- market validate ./my-extension
  npm run cli -- skill get pdf-extract
  npm run cli -- git status
  npm run cli -- git commit --message "fix: 修正登录校验"
  npm run cli -- approval list
  npm run cli -- approval forget "C:\\\\work\\\\demo::write_file"
  npm run cli -- debug prompt-input --model gpt-6.2-sol --input "修复登录 bug"
  npm run cli -- debug refresh-prompt --model claude-sonnet-4.5`);
}

/** 若配置了提示词服务则解析下发/缓存模板，否则返回 undefined（使用内嵌）。 */
async function resolveCliPrompt(flags: Record<string, string>): Promise<PromptResolution | undefined> {
  const url = flags["prompt-url"] ?? process.env.FUSION_PROMPT_URL;
  if (!url) return undefined;
  return resolvePrompt({
    model: flags.model ?? DEFAULT_MODEL,
    url,
    userId: flags.user,
  });
}

function parseArgs(args: string[]): { flags: Record<string, string>; positional: string[] } {
  const flags: Record<string, string> = {};
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const key = a.slice(2);
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = "";
    }
  }
  return { flags, positional };
}

interface WsOptions {
  port: number;
  host: string;
  token?: string;
}

function parseWsOptions(args: string[]): WsOptions | undefined {
  const { flags } = parseArgs(args);
  const port = flags.port === undefined || flags.port === "" ? 8787 : Number(flags.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) return undefined;
  return {
    port,
    host: flags.host || "127.0.0.1",
    token: flags.token || process.env.FUSION_WS_TOKEN || undefined,
  };
}

/** 仅允许本机来源；缺失 Origin 的原生客户端放行。 */
function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
  } catch {
    return false;
  }
}

function tokenMatches(req: IncomingMessage, expected?: string): boolean {
  if (!expected) return true;
  let queryToken: string | null = null;
  try {
    queryToken = new URL(req.url ?? "/", "http://127.0.0.1").searchParams.get("token");
  } catch {
    // url 非法时仅尝试 subprotocol。
  }
  const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((s) => s.trim());
  return queryToken === expected || protocols.includes(expected);
}

/** 以 node:http upgrade 事件实现最小 WebSocket 服务端，复用同一 RpcServer 内核。 */
function serveWebSocket(options: WsOptions): void {
  const MAX_CONNECTIONS = 16;
  const MAX_PAYLOAD = 1024 * 1024;
  let connections = 0;

  const server = createServer((_req, res) => {
    res.writeHead(426, { "Content-Type": "text/plain" });
    res.end("WebSocket upgrade required\n");
  });

  server.on("upgrade", (req, socket, head) => {
    const reject = (status: number, reason: string) => {
      socket.write(
        `HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
      );
      socket.destroy();
    };
    if (String(req.headers.upgrade ?? "").toLowerCase() !== "websocket") {
      reject(400, "Bad Request");
      return;
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key) {
      reject(400, "Bad Request");
      return;
    }
    if (!originAllowed(req.headers.origin ? String(req.headers.origin) : undefined)) {
      reject(403, "Forbidden");
      return;
    }
    if (!tokenMatches(req, options.token)) {
      reject(401, "Unauthorized");
      return;
    }
    if (connections >= MAX_CONNECTIONS) {
      reject(503, "Service Unavailable");
      return;
    }

    const protocols = String(req.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((s) => s.trim());
    const selected = options.token && protocols.includes(options.token) ? options.token : "";
    const response = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${websocketAccept(key)}`,
      ...(selected ? [`Sec-WebSocket-Protocol: ${selected}`] : []),
      "",
      "",
    ].join("\r\n");
    socket.write(response);
    connections++;

    const transport = new WebSocketTransport(socket, MAX_PAYLOAD, head);
    const rpc = new RpcServer(transport);
    transport.onClose = () => {
      connections = Math.max(0, connections - 1);
      rpc.stop();
    };
  });

  server.on("error", (err) => {
    console.error(`[fatal] ws server: ${(err as Error).message}`);
    process.exitCode = 1;
  });

  server.listen(options.port, options.host, () => {
    const addr = server.address();
    const actualPort = addr && typeof addr === "object" ? addr.port : options.port;
    // port=0 时便于测试脚本读取真实端口。
    console.log(`WS_LISTENING ${options.host}:${actualPort}`);
  });
}

/** 交互式审批：ask 级工具调用在终端询问 y/N。 */
function makeApprovalHandler() {
  let rl: readline.Interface | undefined;
  return {
    async ask(call: ToolCall, info: PolicyDecision): Promise<boolean> {
      rl ??= readline.createInterface({ input: process.stdin, output: process.stdout });
      const reason = info.reasons.length ? ` - ${info.reasons.join("; ")}` : "";
      const answer = await rl.question(
        `\n[approval] ${call.name}(${JSON.stringify(call.args)}) risk=${info.risk}${reason} 允许？(y/N) `,
      );
      return /^y(es)?$/i.test(answer.trim());
    },
    close(): void {
      rl?.close();
    },
  };
}

/* ================= P1 子命令（T05）：market / skill / git / plan ================= */

/**
 * 通过**进程内** RpcServer 执行一次方法调用。
 * 好处：CLI 与桌面端/测试走同一条路由与同一份存储，`market validate` 等输出天然一致；
 * 缺点：每个子命令起一个轻量服务（进程内，无 socket），开销可忽略。
 */
async function rpcOnce(method: string, params?: unknown): Promise<unknown> {
  const frames: Array<Record<string, unknown>> = [];
  const server = new RpcServer((msg) => frames.push(msg as Record<string, unknown>));
  try {
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }));
  } finally {
    server.stop?.();
  }
  const frame = frames.find((f) => f.id === 1) as
    | { result?: unknown; error?: { code: number; message: string } }
    | undefined;
  if (!frame) throw new Error(`no response: ${method}`);
  if (frame.error) throw new Error(`${method}: ${frame.error.message}`);
  return frame.result;
}

/** 统一的失败输出（不抛栈，退出码 1）。 */
function cliFail(message: string): void {
  console.error(`[error] ${message}`);
  process.exitCode = 1;
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

/** `market list|install|remove|enable|disable|sync|validate`。 */
async function marketCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const { flags, positional } = parseArgs(args.slice(1));
  const json = "json" in flags;

  if (sub === "list") {
    const res = (await rpcOnce(METHODS.MARKET_LIST, {
      ...(flags.type ? { type: flags.type } : {}),
      ...(flags.query ? { query: flags.query } : {}),
    })) as {
      items: Array<{ id: string; type: string; version?: string; installed?: boolean; enabled?: boolean; description?: string }>;
      errors: Array<{ itemId: string; code: string; message: string }>;
      source: { kind: string; path?: string };
      stale: boolean;
    };
    if (json) return printJson(res);
    console.log(`来源 ${res.source.kind}${res.source.path ? ` (${res.source.path})` : ""} · stale=${res.stale}`);
    for (const item of res.items) {
      const state = item.installed ? (item.enabled ? "已启用" : "已安装") : "未安装";
      console.log(`  ${item.id} [${item.type}] ${item.version ?? "-"} · ${state}${item.description ? ` · ${item.description}` : ""}`);
    }
    for (const e of res.errors) console.log(`  ! ${e.itemId}: ${e.code} ${e.message}`);
    if (!res.items.length) console.log("  (索引为空)");
    return;
  }

  if (sub === "install") {
    const target = positional[0];
    if (!target) return cliFail("用法: market install <本地目录|索引 id> [--force]");
    // path 优先（本地目录存在即按目录装），否则按索引 id 装（U3）。
    const looksLikePath = /[\\/]/.test(target) || target.startsWith(".");
    const res = (await rpcOnce(METHODS.MARKET_INSTALL, {
      ...(looksLikePath ? { path: target } : { id: target }),
      ...("force" in flags ? { force: true } : {}),
    })) as { ok: boolean; item?: { id: string; enabled: boolean; version?: string }; error?: { code: string; message: string }; requiresNewSession?: boolean };
    if (json) return printJson(res);
    if (!res.ok) return cliFail(`${res.error?.code ?? "install_failed"}: ${res.error?.message ?? ""}`);
    console.log(`已安装 ${res.item?.id} ${res.item?.version ?? ""}（enabled=${res.item?.enabled}）`);
    if (res.requiresNewSession) console.log("提示：运行时已重连，请开启新会话以使用新扩展。");
    return;
  }

  if (sub === "remove" || sub === "enable" || sub === "disable") {
    const id = positional[0];
    if (!id) return cliFail(`用法: market ${sub} <id>`);
    const res =
      sub === "remove"
        ? ((await rpcOnce(METHODS.MARKET_REMOVE, { id })) as { ok: boolean; error?: { code: string; message: string } })
        : ((await rpcOnce(METHODS.MARKET_SET, { id, enabled: sub === "enable" })) as {
            ok: boolean;
            error?: { code: string; message: string };
          });
    if (json) return printJson(res);
    if (!res.ok) return cliFail(`${res.error?.code ?? `${sub}_failed`}: ${res.error?.message ?? ""}`);
    console.log(sub === "remove" ? `已卸载 ${id}` : `${sub === "enable" ? "已启用" : "已停用"} ${id}`);
    return;
  }

  if (sub === "sync") {
    const res = (await rpcOnce(METHODS.MARKET_SYNC, {
      ...(flags.url ? { url: flags.url } : {}),
      ...(flags.timeout ? { timeoutMs: Number(flags.timeout) } : {}),
    })) as { ok: boolean; lastSyncAt?: string; stale: boolean; imported?: number; error?: { code: string; message: string } };
    if (json) return printJson(res);
    if (!res.ok) return cliFail(`${res.error?.code ?? "sync_failed"}: ${res.error?.message ?? ""}`);
    console.log(`同步完成 lastSyncAt=${res.lastSyncAt ?? "-"} imported=${res.imported ?? 0} stale=${res.stale}`);
    return;
  }

  if (sub === "validate") {
    const target = positional[0] ?? flags.path ?? ".";
    // 与 RPC 完全同一条路径：输出一致性由此保证。
    const res = (await rpcOnce(METHODS.MARKET_VALIDATE, { path: target })) as {
      ok: boolean;
      items: Array<{ id: string; type: string; version?: string }>;
      errors: Array<{ itemId: string; code: string; message: string }>;
    };
    if (json) return printJson(res);
    console.log(`校验 ${target}: ok=${res.ok} items=${res.items.length} errors=${res.errors.length}`);
    for (const item of res.items) console.log(`  ${item.id} [${item.type}] ${item.version ?? "-"}`);
    for (const e of res.errors) console.log(`  ! ${e.itemId}: ${e.code} ${e.message}`);
    if (!res.ok) process.exitCode = 1;
    return;
  }

  cliFail(`未知 market 子命令：${sub}（可用 list/install/remove/enable/disable/sync/validate）`);
}

/** `skill list|get`。 */
async function skillCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const { flags, positional } = parseArgs(args.slice(1));
  const json = "json" in flags;

  if (sub === "list") {
    const res = (await rpcOnce(METHODS.SKILL_LIST, "all" in flags ? {} : { includeDisabled: true })) as Array<{
      id: string;
      name: string;
      version: string;
      source: string;
      enabled: boolean;
      error?: string;
      description: string;
    }>;
    if (json) return printJson(res);
    for (const s of res) {
      const state = s.enabled ? "已启用" : "已停用";
      console.log(`  ${s.id} v${s.version} [${s.source}] ${state}${s.error ? ` ! ${s.error}` : ""} · ${s.name}`);
    }
    if (!res.length) console.log("  (没有技能)");
    return;
  }

  if (sub === "get") {
    const id = positional[0];
    if (!id) return cliFail("用法: skill get <id>");
    const res = (await rpcOnce(METHODS.SKILL_GET, { id })) as {
      skill: { id: string; enabled: boolean; source: string; tools: string[]; error?: string };
      body: string;
    };
    if (json) return printJson(res);
    if (res.skill.error) return cliFail(`${id}: ${res.skill.error}`);
    console.log(`${res.skill.id} [${res.skill.source}] enabled=${res.skill.enabled} tools=${res.skill.tools.join(",") || "(默认)"}`);
    console.log(res.body.trim() || "(空正文)");
    return;
  }

  if (sub === "doctor") {
    // 体检走 RPC，与桌面端/测试看的是同一份注册表结论。
    const res = (await rpcOnce(METHODS.SKILL_DOCTOR)) as SkillDoctorResult;
    // 退出码三档：0 = 全健康、1 = 有技能有问题、2 = 不可用（无法判断）。
    // 「不可用」必须与「健康」区分开，否则 CI 会把一次没跑成的体检当成绿灯。
    const exitCode = res.unavailable ? 2 : res.ok ? 0 : 1;
    if (json) {
      printJson(res);
      process.exitCode = exitCode;
      return;
    }
    if (res.unavailable) {
      // 只说「不可用 + 原因」，绝不打印「0 个技能，0 个有问题」——
      // 那句话会让人以为验过了，而实际上一根技能都没看到。
      // unavailable 自带「技能注册表不可用：」前缀，这里剥掉避免和「不可用 ——」重复一遍。
      const detail = res.unavailable.replace(/^技能注册表不可用：/, "");
      console.log(`技能自检：不可用 —— ${detail}`);
      process.exitCode = 2;
      return;
    }
    const bad = res.entries.filter((e) => !e.ok).length;
    console.log(`技能自检：${res.entries.length} 个技能，${bad} 个有问题`);
    console.log(formatDoctorTable(res));
    // 退出码 1：让 CI/脚本能直接判定「技能有毛病」，不必解析输出。
    if (!res.ok) process.exitCode = 1;
    return;
  }

  cliFail(`未知 skill 子命令：${sub}（可用 list/get/doctor）`);
}

/** `git status|diff|commit`（git 不进 RPC 协议，直接调内核）。 */
async function gitCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "status";
  const { flags, positional } = parseArgs(args.slice(1));
  const json = "json" in flags;
  const cwd = process.cwd();

  if (sub === "status") {
    const res = await gitStatus(cwd);
    if (json) return printJson(res);
    if (!res.ok) return cliFail(`${res.error?.code}: ${res.error?.message}`);
    console.log(`分支 ${res.branch}${res.upstream ? ` → ${res.upstream}` : ""}${res.clean ? "（工作区干净）" : ""}`);
    for (const f of res.files) console.log(`  ${f.status} ${f.staged ? "[staged] " : ""}${f.path}`);
    return;
  }

  if (sub === "diff") {
    const res = await gitDiff(cwd, {
      ...(positional[0] ? { path: positional[0] } : {}),
      staged: "staged" in flags,
      stat: "stat" in flags,
      ...(flags["max-chars"] ? { maxChars: Number(flags["max-chars"]) } : {}),
    });
    if (json) return printJson(res);
    if (!res.ok) return cliFail(`${res.error?.code}: ${res.error?.message}`);
    console.log(res.text.trim() || "(无差异)");
    if (res.truncated) console.log("…（diff 已截断，可用 --max-chars 调整）");
    return;
  }

  if (sub === "commit") {
    const message = flags.message ?? flags.m ?? "";
    if (!message.trim()) return cliFail('用法: git commit --message "提交信息" [--paths a.txt,b.txt] [--yes]');
    // 与 agent 链路同一套风险判定：ask 时必须人工确认，拒绝即不落库。
    const decision = new PolicyEngine("ask").evaluate({ name: "git_commit", args: { message } }, { cwd });
    if (decision.decision === "ask" && !("yes" in flags)) {
      const approval = makeApprovalHandler();
      let allowed = false;
      try {
        allowed = await approval.ask({ id: "cli_git_commit", name: "git_commit", args: { message } } as ToolCall, decision);
      } finally {
        approval.close();
      }
      if (!allowed) return cliFail("已取消：未创建提交");
    } else if (decision.decision === "deny") {
      return cliFail("已被 Policy 拒绝：未创建提交");
    }
    const paths = (flags.paths ?? "")
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const res = await gitCommit(cwd, { message, ...(paths.length ? { paths } : {}) });
    if (json) return printJson(res);
    if (!res.ok) return cliFail(`${res.error?.code ?? "git_failed"}: ${res.error?.message ?? ""}`);
    console.log(`已提交 ${res.hash ?? "(unknown)"}（${res.committed.length} 个文件）`);
    for (const f of res.committed) console.log(`  ${f}`);
    if (res.skippedUntracked?.length) {
      console.log(`未提交的 untracked（需显式 --paths）：${res.skippedUntracked.join(", ")}`);
    }
    return;
  }

  cliFail(`未知 git 子命令：${sub}（可用 status/diff/commit）`);
}

/**
 * `approval list|forget`：审批记忆的可观测面与撤销入口（T13）。
 * 与桌面端走同一条 RPC 路由，因此输出与 UI 看到的是同一份 approvals.json。
 */
async function approvalCommand(args: string[]): Promise<void> {
  const sub = args[0] ?? "list";
  const { flags, positional } = parseArgs(args.slice(1));
  const json = "json" in flags;

  if (sub === "list") {
    const res = (await rpcOnce(METHODS.APPROVAL_MEMORY)) as {
      tools: Array<{ key: string; folder: string; tool?: string; at: number; count: number }>;
      folders: Array<{ key: string; folder: string; at: number; count: number }>;
    };
    if (json) return printJson(res);
    console.log(`文件夹信任：${res.folders.length} 条 · 工具记忆：${res.tools.length} 条`);
    for (const f of res.folders) console.log(`  [folder] ${f.folder}（记住 ${f.count} 次）`);
    // key 里的 NUL 无法在终端输入，这里统一用 `<folder>::<tool>` 展示（forget 两种写法都认）。
    for (const t of res.tools) console.log(`  [tool]   ${t.folder}::${t.tool ?? ""}（记住 ${t.count} 次）`);
    if (!res.folders.length && !res.tools.length) console.log("  无记忆（还没有记住任何工具或文件夹）");
    return;
  }

  if (sub === "forget") {
    const key = positional[0] ?? flags.key;
    if (!key) {
      return cliFail("用法: approval forget <folder | folder::tool>（列表见 `approval list`）");
    }
    const res = (await rpcOnce(METHODS.APPROVAL_FORGET, { key })) as { removed: boolean };
    if (json) return printJson(res);
    if (!res.removed) return cliFail(`未找到匹配的记忆：${key}`);
    console.log(`已撤销记忆：${key}`);
    return;
  }

  cliFail(`未知 approval 子命令：${sub}（可用 list/forget）`);
}

/** `plan ...`：CLI 无常驻会话，如实标注 N/A（不硬做交互）。 */
function planCommand(args: string[]): void {
  const sub = args[0] ?? "";
  console.log(`plan ${sub ? `${sub} ` : ""}：N/A`);
  console.log("计划审批需要与一个正在 awaiting_approval 的 turn 交互，CLI 单次执行没有常驻会话，");
  console.log("因此 plan/approve|replan|cancel 不提供 CLI 入口。可选：");
  console.log("  · `fusion-agent run --mode plan \"<输入>\"`：本地跑一轮并打印计划（闸门缺省为立即批准）");
  console.log("  · 桌面端 Plan 卡片：批准 / 编辑步骤 / 重新规划 / 取消");
}

async function main(): Promise<void> {
  switch (cmd) {
    case "run": {
      const { flags, positional } = parseArgs(rest);
      const input = positional.join(" ") || "hello";
      const prompt = await resolveCliPrompt(flags);
      const agent = await createAgentRuntime({
        mcpConfigPath: flags["mcp-config"],
        features: parseFeatureList(flags.features),
      });
      for (const e of agent.errors) console.error(`[warn] ${e}`);
      // T05：git 走工具源（与 RPC 侧一致的 depth=0 语义），CLI 直接装配到运行时。
      if (agent.features.git !== false) {
        for (const tool of createGitTools()) agent.runtime.register(tool);
      }
      const session = new Session(createProvider(flags.provider), agent.runtime);
      const approval = makeApprovalHandler();
      const mode = flags.mode === "plan" ? "plan" : "normal";
      try {
        await session.runTurn(
          {
            input,
            model: flags.model,
            cwd: flags.cwd,
            approvalPolicy: (flags.approval as ApprovalPolicy | undefined) ?? "auto",
            persistentInstructions: flags.instructions,
            mode,
            template: prompt?.template,
            promptSource: prompt
              ? {
                  kind: prompt.source,
                  version: prompt.meta.version,
                  etag: prompt.meta.etag,
                  signatureVerified: prompt.meta.signatureVerified,
                }
              : undefined,
          },
          {
            onDelta: (t) => process.stdout.write(t),
            onToolCall: (_id, name, args, decision, info) =>
              console.log(
                `\n[tool_call] ${name}(${JSON.stringify(args)}) decision=${decision}${
                  info ? ` risk=${info.risk}` : ""
                }`,
              ),
            onApprovalRequired: approval.ask,
            onToolResult: (r) => console.log(`[tool_result] ${r.name} ok=${r.ok} -> ${JSON.stringify(r.content)}`),
            // plan 模式：CLI 无常驻会话，闸门缺省即「立即批准」，这里把计划打印出来。
            onPlanProposed: (plan) => {
              console.log(`\n[plan] ${plan.planId} 待执行 ${plan.steps.length} 步（explored=${plan.explored.length}）`);
              plan.steps.forEach((s, i) => console.log(`  ${i + 1}. [${s.status}] ${s.step}`));
            },
            onDone: (reason) => console.log(`\n[done] stopReason=${reason}`),
            onError: (m) => console.error(`[error] ${m}`),
          },
        );
      } finally {
        agent.mcp?.closeAll();
        approval.close();
      }
      break;
    }
    case "market":
      await marketCommand(rest);
      break;
    case "skill":
      await skillCommand(rest);
      break;
    case "git":
      await gitCommand(rest);
      break;
    case "plan":
      planCommand(rest);
      break;
    case "approval":
      await approvalCommand(rest);
      break;
    case "app-server": {
      const { flags } = parseArgs(rest);
      if (flags.transport === "ws") {
        const options = parseWsOptions(rest);
        if (!options) {
          console.error("[fatal] invalid ws options");
          process.exitCode = 1;
          break;
        }
        serveWebSocket(options);
      } else if (flags.transport && flags.transport !== "stdio") {
        console.error(`[fatal] unsupported transport: ${flags.transport}`);
        process.exitCode = 1;
      } else {
        serveStdio();
      }
      break;
    }
    case "debug": {
      const sub = rest[0];
      if (sub === "schema") {
        console.log(JSON.stringify(PROTOCOL_SCHEMA, null, 2));
      } else if (sub === "models") {
        console.log(
          JSON.stringify(
            {
              defaultModel: DEFAULT_MODEL,
              models: MODELS,
              providers: BUILTIN_PROVIDER_KINDS,
              registeredProviders: listProviderFactories(),
            },
            null,
            2,
          ),
        );
      } else if (sub === "prompt-input") {
        const { flags } = parseArgs(rest.slice(1));
        const prompt = await resolveCliPrompt(flags);
        const assembly = assemblePrompt({
          input: flags.input ?? "hello",
          model: flags.model ?? DEFAULT_MODEL,
          tools: createDefaultToolRuntime().list(),
          cwd: flags.cwd,
          persistentInstructions: flags.instructions,
          template: prompt?.template,
          promptSource: prompt
            ? {
                kind: prompt.source,
                version: prompt.meta.version,
                etag: prompt.meta.etag,
                signatureVerified: prompt.meta.signatureVerified,
              }
            : undefined,
        });
        console.log(JSON.stringify(assembly, null, 2));
      } else if (sub === "refresh-prompt") {
        const { flags } = parseArgs(rest.slice(1));
        const model = flags.model ?? DEFAULT_MODEL;
        const url = flags["prompt-url"] ?? process.env.FUSION_PROMPT_URL;
        if (!url) {
          console.log(JSON.stringify({ ok: false, reason: "未配置 FUSION_PROMPT_URL" }, null, 2));
          break;
        }
        const result = await resolvePrompt({
          model,
          url,
          userId: flags.user,
          forceRefresh: true,
          rollout: 100,
        });
        console.log(
          JSON.stringify(
            {
              ok: result.source !== "embedded",
              source: result.source,
              templateId: result.template.id,
              templateVersion: result.template.version,
              ...result.meta,
            },
            null,
            2,
          ),
        );
      } else {
        printHelp();
      }
      break;
    }
    default:
      printHelp();
  }
}

main().catch((err: unknown) => {
  console.error(`[fatal] ${(err as Error).message}`);
  process.exitCode = 1;
});
