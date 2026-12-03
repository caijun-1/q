// MCP 客户端（M6）：以 stdio NDJSON JSON-RPC 连接外部 MCP server，
// 支持 initialize / tools/list / tools/call，并把 MCP 工具适配为内核 Tool。
// 工具默认不直接注册进 ToolRuntime，而是交给 tool_search 延迟加载（省 token）。
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import * as readline from "node:readline";
import type { Tool } from "./tools";

export interface McpServerConfig {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /**
   * per-server 启用开关（P0-3）。
   * - 缺省（undefined）视为启用，兼容既有 mcp/add 写入的配置；
   * - false 时 connectAll 跳过该 server（工具不注册，工具列表里消失）。
   */
  enabled?: boolean;
}

export interface McpConfig {
  servers: Record<string, McpServerConfig>;
}

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface JsonRpcFrame {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code?: number; message?: string };
}

interface PendingCall {
  resolve(value: unknown): void;
  reject(err: Error): void;
  timer: NodeJS.Timeout;
}

const PROTOCOL_VERSION = "2024-11-05";
const DEFAULT_TIMEOUT_MS = 10_000;

export class McpClient {
  private pending = new Map<number, PendingCall>();
  private seq = 0;
  private closed = false;

  private constructor(
    readonly serverName: string,
    private proc: ChildProcessWithoutNullStreams,
    private timeoutMs: number,
  ) {
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.onLine(line));
    proc.stderr.on("data", () => {
      /* 外部 server 的 stderr 不污染协议通道 */
    });
    proc.on("error", (err) => this.failAll(err));
    proc.on("exit", (code) => this.failAll(new Error(`MCP server "${serverName}" exited (code=${code})`)));
  }

  /** 启动外部进程并完成 initialize 握手。 */
  static async connect(name: string, cfg: McpServerConfig, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<McpClient> {
    if (!cfg?.command) throw new Error(`MCP server "${name}" 缺少 command`);
    const proc = spawn(cfg.command, cfg.args ?? [], {
      cwd: cfg.cwd,
      // D6：env 值支持 ${ENV:NAME} 引用，spawn 时才解析，磁盘上不落明文。
      env: { ...process.env, ...resolveEnvRefs(cfg.env) },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const client = new McpClient(name, proc, timeoutMs);
    await client.request("initialize", {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "fusion-agent", version: "0.1.0" },
    });
    client.notify("notifications/initialized", {});
    return client;
  }

  private onLine(line: string): void {
    if (!line.trim()) return;
    let frame: JsonRpcFrame;
    try {
      frame = JSON.parse(line) as JsonRpcFrame;
    } catch {
      return;
    }
    if (frame.id === undefined || frame.id === null) return; // 服务端主动通知，暂不处理
    const key = typeof frame.id === "number" ? frame.id : Number(frame.id);
    const pending = this.pending.get(key);
    if (!pending) return;
    this.pending.delete(key);
    clearTimeout(pending.timer);
    if (frame.error) {
      pending.reject(new Error(frame.error.message ?? `MCP error ${frame.error.code ?? ""}`));
    } else {
      pending.resolve(frame.result);
    }
  }

  request(method: string, params: unknown): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`MCP server "${this.serverName}" 已关闭`));
    const id = ++this.seq;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP 请求超时：${this.serverName}/${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err as Error);
      }
    });
  }

  notify(method: string, params: unknown): void {
    if (this.closed) return;
    try {
      this.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n");
    } catch {
      /* 通知失败不阻塞主流程 */
    }
  }

  async listTools(): Promise<McpToolInfo[]> {
    const result = (await this.request("tools/list", {})) as { tools?: McpToolInfo[] } | undefined;
    return Array.isArray(result?.tools)
      ? result.tools.map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: t.inputSchema,
        }))
      : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = (await this.request("tools/call", { name, arguments: args })) as
      | { content?: Array<{ type?: string; text?: string }>; isError?: boolean }
      | undefined;
    const text = Array.isArray(result?.content)
      ? result.content
          .filter((c) => c?.type === "text" && typeof c.text === "string")
          .map((c) => c.text)
          .join("\n")
      : "";
    if (result?.isError) throw new Error(text || `MCP tool "${name}" 返回错误`);
    return text || JSON.stringify(result ?? {});
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error(`MCP server "${this.serverName}" 已关闭`));
    try {
      this.proc.stdin.end();
    } catch {
      /* ignore */
    }
    this.proc.kill();
  }

  private failAll(err: Error): void {
    this.closed = true;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }
}

/** 一条配置里所有 server 的连接结果；单个失败不影响其它 server。 */
export class McpManager {
  private clients = new Map<string, McpClient>();
  readonly errors: string[] = [];

  get(name: string): McpClient | undefined {
    return this.clients.get(name);
  }
  get serverNames(): string[] {
    return [...this.clients.keys()];
  }

  static async connectAll(config: McpConfig, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<McpManager> {
    const manager = new McpManager();
    for (const [name, cfg] of Object.entries(config.servers ?? {})) {
      // P0-3：被停用的 server 直接跳过（不算错误，不产生连接）。
      if (cfg?.enabled === false) continue;
      try {
        manager.clients.set(name, await McpClient.connect(name, cfg, timeoutMs));
      } catch (err) {
        manager.errors.push(`${name}: ${(err as Error).message}`);
      }
    }
    return manager;
  }

  /** 把所有 MCP 工具适配为内核 Tool（命名为 mcp__<server>__<tool>）。 */
  async toolAdapters(): Promise<Tool[]> {
    const tools: Tool[] = [];
    for (const [server, client] of this.clients) {
      for (const info of await client.listTools()) {
        tools.push({
          name: `mcp__${server}__${info.name}`,
          description: `[MCP:${server}] ${info.description ?? info.name}`,
          parameters: info.inputSchema ?? { type: "object", properties: {} },
          run: (args) => client.callTool(info.name, args),
        });
      }
    }
    return tools;
  }

  closeAll(): void {
    for (const client of this.clients.values()) client.close();
    this.clients.clear();
  }
}

/** 读取 MCP 配置文件；文件缺失或格式错误时返回空配置（不影响主流程）。 */
export async function loadMcpConfig(filePath: string): Promise<McpConfig> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as { servers?: McpConfig["servers"]; mcpServers?: McpConfig["servers"] };
    return { servers: parsed.servers ?? parsed.mcpServers ?? {} };
  } catch {
    return { servers: {} };
  }
}

/** 持久化 MCP 配置（统一写 servers 字段）。 */
export async function saveMcpConfig(filePath: string, config: McpConfig): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, JSON.stringify({ servers: config.servers }, null, 2), "utf8");
}

/* ---------------- D6：env 引用与掩码 ---------------- */

/** 允许出现在配置文件里的 env 引用形式：`${ENV:NAME}`。 */
export const ENV_REF_RE = /^\$\{ENV:[A-Z0-9_]+\}$/;

/** 从引用里取变量名；不是引用时返回 undefined。 */
export function envRefName(value: string): string | undefined {
  const match = /^\$\{ENV:([A-Z0-9_]+)\}$/.exec(value);
  return match ? match[1] : undefined;
}

/**
 * spawn 前解析 env：`${ENV:NAME}` 取 process.env[NAME]，
 * 未定义则丢弃该键（不写空值、不把引用原样传给子进程）；明文值原样透传（兼容既有 mcp/add）。
 */
export function resolveEnvRefs(
  env: Record<string, string> | undefined,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(env ?? {})) {
    const refName = envRefName(raw);
    if (refName) {
      const resolved = source[refName];
      if (resolved !== undefined) out[key] = resolved;
      continue;
    }
    out[key] = raw;
  }
  return out;
}

/** DTO 掩码：只暴露键名，值一律 `***`。 */
export function maskEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return undefined;
  const keys = Object.keys(env);
  if (!keys.length) return undefined;
  const masked: Record<string, string> = {};
  for (const key of keys) masked[key] = "***";
  return masked;
}

/** 宽容读取配置：缺失/非法一律返回空 servers（供 market 与 CLI 复用）。 */
export async function readMcpConfigSafe(filePath: string): Promise<McpConfig> {
  return loadMcpConfig(filePath);
}

/** 写入/覆盖一个 server（P1：供 rpc 的 mcp/add 与 market 安装路径共用同一实现）。 */
export async function addServer(
  filePath: string,
  name: string,
  cfg: McpServerConfig,
): Promise<McpConfig> {
  const config = await loadMcpConfig(filePath);
  config.servers[name] = {
    command: cfg.command,
    args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
    ...(cfg.env && typeof cfg.env === "object" ? { env: cfg.env } : {}),
    ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
    ...(cfg.enabled === false ? { enabled: false } : {}),
  };
  await saveMcpConfig(filePath, config);
  return config;
}

/** 移除一个 server；返回是否原本存在。 */
export async function removeServer(filePath: string, name: string): Promise<boolean> {
  const config = await loadMcpConfig(filePath);
  const existed = Object.prototype.hasOwnProperty.call(config.servers, name);
  delete config.servers[name];
  await saveMcpConfig(filePath, config);
  return existed;
}

/**
 * 启停一个 server（P0-3）。false 时只置 `enabled:false` 并保留配置，
 * 便于重新启用；返回是否找到该 server。
 */
export async function setServerEnabled(
  filePath: string,
  name: string,
  enabled: boolean,
): Promise<boolean> {
  const config = await loadMcpConfig(filePath);
  const cfg = config.servers[name];
  if (!cfg) return false;
  if (enabled) {
    // 启用时清掉字段（缺省即启用），保持配置文件最小化。
    delete cfg.enabled;
  } else {
    cfg.enabled = false;
  }
  await saveMcpConfig(filePath, config);
  return true;
}
