// 冒烟测试：T11 行为守则提示词段（behavior_contract）。
//   - 段内容：id / 中文标题 / 八条原则齐备 / 正文 ≤1200 字
//   - 未注册（extraSections 缺省或空数组）时装配输出**逐字节**与基线一致
//   - 注册后：system 只多出 `\n\n# 行为守则\n<body>`，`meta.sections` 追加 behavior_contract
//   - 端到端：RpcServer 装配出的 system 消息里能看到该段（证明接线生效，不只是函数可用）
// 全程 os.tmpdir + FUSION_DATA_DIR 隔离，不联网。运行：npm run smoke:behavior
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { assemblePrompt } from "../src/prompts/assembler";
import {
  BEHAVIOR_SECTION_BODY,
  BEHAVIOR_SECTION_ID,
  BEHAVIOR_SECTION_TITLE,
  createBehaviorSection,
} from "../src/prompts/behavior";
import { createBehaviorRoutes } from "../src/kernel/routes/behavior";
import { createDefaultToolRuntime } from "../src/kernel/tools";
import type { PromptSection, PromptSectionProvider, RpcDeps } from "../src/kernel/routes/types";
import type { EnvSnapshot } from "../src/prompts/env";
import type { Provider, ProviderEvent, ProviderRequest } from "../src/kernel/provider";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-behavior-"));
process.env.FUSION_DATA_DIR = path.join(tmpRoot, "data");
await fs.mkdir(path.join(tmpRoot, "ws"), { recursive: true });

const { RpcServer } = await import("../src/kernel/rpc");

/** 固定环境快照：避免装配结果依赖本机 cwd / git 状态。 */
const env: EnvSnapshot = {
  cwd: "C:\\work\\demo",
  os: "Windows_NT 10.0.26100 (win32/x64)",
  currentTimezone: "Asia/Shanghai",
  folderSelected: "demo",
  gitStatus: "main (clean)",
};

const tools = createDefaultToolRuntime().list();
const baseOptions = { input: "hi", model: "gpt-6.2-sol", tools, env } as const;

/** 采集 provider：只记录它收到的请求，然后立刻结束（不产生工具调用）。 */
class CaptureProvider implements Provider {
  readonly name = "capture";
  readonly seen: ProviderRequest[] = [];
  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    this.seen.push(req);
    yield { type: "delta", text: "ok" };
    yield { type: "done", stopReason: "end_turn" };
  }
}

async function main(): Promise<void> {
  // ---------- 1) 段内容自检 ----------
  const section = createBehaviorSection();
  assert(section.id === BEHAVIOR_SECTION_ID, `段 id 应为 ${BEHAVIOR_SECTION_ID}（实际 ${section.id}）`);
  assert(BEHAVIOR_SECTION_ID === "behavior_contract", "段 id 必须固定为 behavior_contract");
  assert(section.title === BEHAVIOR_SECTION_TITLE, "段标题应与常量一致");
  assert(/^[\u4e00-\u9fff]+$/.test(String(section.title)), `段标题应为中文（实际 ${section.title}）`);
  assert(BEHAVIOR_SECTION_BODY.length <= 1200, `正文应 ≤1200 字（实际 ${BEHAVIOR_SECTION_BODY.length}）`);
  const bodyChecks: Array<[string, string]> = [
    ["不要反复请求确认", "第 1 条：已授权操作不重复请求"],
    ["只读操作", "第 1 条：只读无需额外授权"],
    ["优先于", "第 2 条：用户指令优先级最高"],
    ["SKILL.md", "第 2 条：用户意图 vs 本地文档"],
    ["依据出自哪里", "第 3 条：请求确认必须说明出处"],
    ["对外发消息", "第 4 条：不得代用户外发消息"],
    ["偏向行动", "第 4 条：偏向行动"],
    ["诊断", "第 5 条：按任务性质划分边界"],
    ["apply_patch", "第 6 条：改文件用 apply_patch"],
    ["未提交的改动属于用户", "第 6 条：未提交改动归属用户（T12 语义基准）"],
    ["绝不回滚", "第 6 条：不回滚他人改动"],
    ["$HOME", "第 7 条：破坏性操作禁止递归根目录"],
    ["git_diff", "第 7 条：先用只读命令确认目标"],
    ["早先某次被拒", "第 7 条：早先的拒绝不绑架后续判断"],
    ["自动复核", "第 7 条：自动复核拒绝要如实转达"],
    ["宣布完成前", "第 8 条：交付前自检"],
    ["rg", "第 8 条：优先 rg 检索"],
    ["60 秒", "第 8 条：避免长时间阻塞等待"],
  ];
  for (const [needle, label] of bodyChecks) {
    assert(BEHAVIOR_SECTION_BODY.includes(needle), `正文应覆盖${label}（缺少「${needle}」）`);
  }
  // 逆向合规自检：不能出现任何常见厂商提示词的整句标记（只抄原则不抄文案）。
  for (const forbidden of ["You are Claude", "You are Codex", "Anthropic", "OpenAI"]) {
    assert(!BEHAVIOR_SECTION_BODY.includes(forbidden), `正文不应出现第三方产品标识：${forbidden}`);
  }

  // ---------- 2) 未注册：输出与基线逐字节一致 ----------
  const baseline = assemblePrompt(baseOptions);
  const withEmpty = assemblePrompt({ ...baseOptions, extraSections: [] });
  const withUndefined = assemblePrompt({ ...baseOptions, extraSections: undefined });
  assert(baseline.system === withEmpty.system, "extraSections=[] 时 system 应与基线逐字节一致");
  assert(baseline.system === withUndefined.system, "extraSections=undefined 时应与基线逐字节一致");
  assert(
    JSON.stringify(baseline.meta.sections) === JSON.stringify(["base_template", "tool_guidance"]),
    `未注册时 sections 应只有两段（实际 ${baseline.meta.sections.join(",")}）`,
  );
  assert(!baseline.system.includes(BEHAVIOR_SECTION_TITLE), "未注册时 system 不应出现行为守则标题");
  // 提供者返回空 body 也不应污染 sections（装配器的既有语义）。
  const withEmptyBody = assemblePrompt({
    ...baseOptions,
    extraSections: [{ id: "behavior_contract", title: "空段", body: "   " }],
  });
  assert(withEmptyBody.system === baseline.system, "空 body 段不应改变 system");
  assert(!withEmptyBody.meta.sections.includes(BEHAVIOR_SECTION_ID), "空 body 段不应记入 sections");

  // ---------- 3) 注册后：只追加一段，其余字节不变 ----------
  const registered = assemblePrompt({ ...baseOptions, extraSections: [section] });
  const expectedSuffix = `\n\n# ${BEHAVIOR_SECTION_TITLE}\n${BEHAVIOR_SECTION_BODY}`;
  assert(
    registered.system === baseline.system + expectedSuffix,
    "注册后 system 必须等于「基线 + 恰好一段追加」",
  );
  assert(
    registered.meta.sections.includes(BEHAVIOR_SECTION_ID),
    `meta.sections 应包含 ${BEHAVIOR_SECTION_ID}（实际 ${registered.meta.sections.join(",")}）`,
  );
  assert(
    registered.meta.sections[registered.meta.sections.length - 1] === BEHAVIOR_SECTION_ID,
    "behavior_contract 应追加在 sections 末尾（保持注册顺序语义）",
  );

  // ---------- 4) 接线：createBehaviorRoutes 注册的是同一条段 ----------
  const providers: PromptSectionProvider[] = [];
  const fakeDeps = {
    registerPromptSection: (fn: PromptSectionProvider) => providers.push(fn),
  } as unknown as RpcDeps;
  const routes = createBehaviorRoutes(fakeDeps);
  assert(Object.keys(routes).length === 0, "createBehaviorRoutes 不应注册任何 RPC 方法");
  assert(providers.length === 1, `应注册 1 个提示词段提供者（实际 ${providers.length}）`);
  const provided = providers[0]() as PromptSection | undefined;
  assert(!!provided && provided.id === BEHAVIOR_SECTION_ID, "提供者返回的段 id 应为 behavior_contract");
  const fromProvider = assemblePrompt({ ...baseOptions, extraSections: [provided!] });
  assert(fromProvider.system === registered.system, "经接线取得的段装配结果应与直接注入一致");

  // ---------- 5) 端到端：RpcServer 真实装配 ----------
  const capture = new CaptureProvider();
  const frames: Array<Record<string, unknown>> = [];
  const server = new RpcServer((msg) => frames.push(msg as Record<string, unknown>), () => capture);
  try {
    await server.handle(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "turn/start",
        params: { input: "随便说点什么", cwd: path.join(tmpRoot, "ws") },
      }),
    );
    await sleep(120);
    assert(capture.seen.length >= 1, "provider 应至少被调用一次");
    const system = capture.seen[0].messages[0];
    assert(system.role === "system", "首条消息应为 system");
    const systemText = String(system.content);
    assert(systemText.includes(`# ${BEHAVIOR_SECTION_TITLE}`), "端到端 system 应包含行为守则段标题");
    assert(systemText.includes("apply_patch"), "端到端 system 应包含 apply_patch 纪律");
    assert(systemText.includes("绝不回滚"), "端到端 system 应包含「不回滚他人改动」");
    assert(frames.some((f) => f.id === 1), "turn/start 应有响应");
  } finally {
    server.stop();
  }

  console.log(
    `OK: behavior_contract 注入 + 八条原则齐备（${BEHAVIOR_SECTION_BODY.length} 字）+ 未注册逐字节一致 + 端到端装配全部通过。`,
  );
}

try {
  await main();
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
