// 全球主流外部原生驱动（Harness & Universal ACP）托管引擎（v1.5+）：
//   - 合规路线：直接托管本机已安装的官方 CLI / Python SDK / ACP 适配器，复用用户合法登录态；
//   - 内置 9 大全球主流平台（Codex / Claude Code / Antigravity / Gemini CLI / OpenCode / Goose / Aider / Copilot / DSH）；
//   - 支持通过 harnesses.json 注册任意自定义 CLI 或标准 ACP（Agent Client Protocol）驱动；
//   - 统一事件归一化为 onDelta / onThinking / onToolEvent / onDone / onError，并在 q.db 持久化跨轮会话映射。
import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type {
  HarnessDetectDTO,
  HarnessRegisterParams,
  HarnessTransportKind,
} from "../protocol/index";
import { openReadOnlyDb, openWalDb, type SqliteDbLike } from "./sqlite-store";

const execFileAsync = promisify(execFile);

export interface HarnessTurnRequest {
  qSessionId: string;
  prompt: string;
  cwd: string;
  model?: string;
  reasoningEffort?: "low" | "medium" | "high";
  signal?: AbortSignal;
}

export interface HarnessTurnCallbacks {
  onDelta: (text: string) => void;
  onThinking?: () => void;
  onToolEvent?: (name: string, detail?: string) => void;
  onDone: (finalText: string) => void;
  onError: (message: string) => void;
}

export interface HarnessSpec {
  id: string;
  name: string;
  vendor: string;
  builtin: boolean;
  transport: HarnessTransportKind;
  command: string;
  detectArgs?: string[];
  argsTemplate?: string[];
  modelFlag?: string;
  resumeFlag?: string;
  env?: Record<string, string>;
  setupHint?: string;
  models?: string[];
}

const BUILTIN_SPECS: HarnessSpec[] = [
  {
    id: "codex",
    name: "Codex CLI",
    vendor: "OpenAI",
    builtin: true,
    transport: "cli-ndjson",
    command: "codex",
    detectArgs: ["--version"],
    argsTemplate: ["exec", "--json", "{{prompt}}"],
    modelFlag: "--model",
    setupHint: "npm i -g @openai/codex && codex login",
    models: [],
  },
  {
    id: "claude",
    name: "Claude Code",
    vendor: "Anthropic",
    builtin: true,
    transport: "cli-ndjson",
    command: "claude",
    detectArgs: ["--version"],
    argsTemplate: ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "dontAsk", "{{prompt}}"],
    modelFlag: "--model",
    resumeFlag: "--resume",
    setupHint: "npm i -g @anthropic-ai/claude-code && claude",
    models: [],
  },
  {
    id: "antigravity",
    name: "Antigravity",
    vendor: "Google",
    builtin: true,
    transport: "python-sdk",
    command: "agy",
    detectArgs: ["--version"],
    setupHint: "启动 Antigravity 桌面端或安装 agy CLI",
    models: [],
  },
  {
    id: "gemini",
    name: "Gemini CLI",
    vendor: "Google",
    builtin: true,
    transport: "cli-ndjson",
    command: "gemini",
    detectArgs: ["--version"],
    argsTemplate: ["-p", "{{prompt}}", "--output-format", "stream-json"],
    modelFlag: "-m",
    setupHint: "npm i -g @google/gemini-cli && gemini",
    models: [],
  },
  {
    id: "opencode",
    name: "OpenCode",
    vendor: "OpenCode",
    builtin: true,
    transport: "cli-ndjson",
    command: "opencode",
    detectArgs: ["--version"],
    argsTemplate: ["run", "--format", "json", "{{prompt}}"],
    modelFlag: "--model",
    setupHint: "npm i -g opencode-ai",
    models: [],
  },
  {
    id: "goose",
    name: "Goose",
    vendor: "Block",
    builtin: true,
    transport: "cli-text",
    command: "goose",
    detectArgs: ["--version"],
    argsTemplate: ["run", "--no-session", "--text", "{{prompt}}"],
    setupHint: "pipx install goose-ai",
    models: [],
  },
  {
    id: "aider",
    name: "Aider",
    vendor: "Aider",
    builtin: true,
    transport: "cli-text",
    command: "aider",
    detectArgs: ["--version"],
    argsTemplate: ["--yes-always", "--no-auto-commits", "--message", "{{prompt}}"],
    modelFlag: "--model",
    setupHint: "pip install aider-chat",
    models: [],
  },
  {
    id: "copilot",
    name: "GitHub Copilot CLI",
    vendor: "GitHub",
    builtin: true,
    transport: "cli-text",
    command: "copilot",
    detectArgs: ["--version"],
    argsTemplate: ["-p", "{{prompt}}"],
    modelFlag: "--model",
    setupHint: "npm i -g @github/copilot",
    models: [],
  },
  {
    id: "dsh",
    name: "DSH (DeepSeek Harness)",
    vendor: "DeepSeek",
    builtin: true,
    transport: "cli-text",
    command: "dsh",
    detectArgs: ["--version"],
    argsTemplate: ["run", "{{prompt}}"],
    modelFlag: "--model",
    setupHint: "安装并配置 dsh 运行时",
    models: [],
  },
  {
    id: "trae",
    name: "TRAE",
    vendor: "ByteDance",
    builtin: true,
    transport: "cli-text",
    command: "trae",
    detectArgs: ["--version"],
    argsTemplate: ["chat", "{{prompt}}"],
    modelFlag: "--model",
    setupHint: "启动 TRAE 桌面端或安装 TRAE CLI",
    models: [],
  },
  {
    id: "workbuddy",
    name: "WorkBuddy",
    vendor: "Tencent",
    builtin: true,
    transport: "cli-ndjson",
    command: "workbuddy",
    detectArgs: ["--version"],
    argsTemplate: ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "dontAsk", "{{prompt}}"],
    modelFlag: "--model",
    resumeFlag: "--resume",
    setupHint: "安装 WorkBuddy 桌面端（内置 CLI）或配置 workbuddy CLI",
    models: [],
  },
  {
    id: "kimi",
    name: "Kimi",
    vendor: "Moonshot AI",
    builtin: true,
    transport: "cli-ndjson",
    command: "kimi",
    detectArgs: ["--version"],
    argsTemplate: ["--print", "{{prompt}}"],
    modelFlag: "--model",
    setupHint: "pip install kimi-cli && kimi login",
    models: [],
  },
];

function killProcessTree(child: ChildProcess): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      child.kill("SIGTERM");
    }
  } catch {}
}

function expandArgs(template: string[], vars: Record<string, string>): string[] {
  return template.map((arg) =>
    arg
      .replace(/\{\{prompt\}\}/g, vars.prompt ?? "")
      .replace(/\{\{cwd\}\}/g, vars.cwd ?? "")
      .replace(/\{\{model\}\}/g, vars.model ?? "")
      .replace(/\{\{sessionId\}\}/g, vars.sessionId ?? ""),
  );
}

/** 从常见外部 CLI 的 NDJSON 行中提取统一增量、思考、工具或会话 ID。 */
export function parseNdjsonEvent(obj: Record<string, unknown>): {
  delta?: string;
  thinking?: boolean;
  toolName?: string;
  sessionId?: string;
  finalText?: string;
  error?: string;
} {
  const sid =
    typeof obj.session_id === "string"
      ? obj.session_id
      : typeof obj.sessionId === "string"
        ? obj.sessionId
        : undefined;

  if (obj.event === "thinking" || obj.type === "thinking") {
    return { thinking: true, ...(sid ? { sessionId: sid } : {}) };
  }
  if (obj.event === "error" || obj.type === "error") {
    const msg =
      typeof obj.message === "string"
        ? obj.message
        : typeof (obj.error as any)?.message === "string"
          ? String((obj.error as any).message)
          : JSON.stringify(obj);
    return { error: msg, ...(sid ? { sessionId: sid } : {}) };
  }
  if (obj.event === "done") {
    return {
      finalText: typeof obj.finalText === "string" ? obj.finalText : undefined,
      ...(sid ? { sessionId: sid } : {}),
    };
  }
  if (obj.event === "tool_call" && typeof obj.name === "string") {
    return { toolName: obj.name, ...(sid ? { sessionId: sid } : {}) };
  }

  // Claude stream-json: {"type":"assistant","message":{"content":[{"type":"text","text":"..."}]}}
  if (obj.type === "assistant" && obj.message && typeof obj.message === "object") {
    const content = (obj.message as any).content;
    if (Array.isArray(content)) {
      const texts = content
        .filter((b: any) => b?.type === "text" && typeof b.text === "string")
        .map((b: any) => b.text)
        .join("");
      const toolUse = content.find((b: any) => b?.type === "tool_use" && typeof b.name === "string");
      return {
        ...(texts ? { delta: texts } : {}),
        ...(toolUse ? { toolName: String(toolUse.name) } : {}),
        ...(sid ? { sessionId: sid } : {}),
      };
    }
  }

  // Codex exec --json: {"type":"item.completed","item":{"type":"agent_message","text":"..."}}
  if (obj.type === "item.completed" && obj.item && typeof obj.item === "object") {
    const item = obj.item as any;
    if (typeof item.text === "string") {
      return { delta: item.text, ...(sid ? { sessionId: sid } : {}) };
    }
  }

  // 通用 delta / text 字段
  if (typeof obj.delta === "string") return { delta: obj.delta, ...(sid ? { sessionId: sid } : {}) };
  if (typeof obj.text === "string") return { delta: obj.text, ...(sid ? { sessionId: sid } : {}) };
  if (typeof obj.result === "string") return { finalText: obj.result, ...(sid ? { sessionId: sid } : {}) };
  return sid ? { sessionId: sid } : {};
}

export class HarnessManager {
  private customFile: string;
  private db: SqliteDbLike;

  constructor(private dataDir: string) {
    this.customFile = path.join(dataDir, "harnesses.json");
    this.db = openWalDb(path.join(dataDir, "q.db"));
  }

  private loadCustomSpecs(): HarnessSpec[] {
    try {
      const raw = fs.readFileSync(this.customFile, "utf8");
      const arr = JSON.parse(raw);
      if (!Array.isArray(arr)) return [];
      return arr
        .filter((item) => item && typeof item.id === "string" && typeof item.command === "string")
        .map((item) => ({
          id: String(item.id),
          name: String(item.name || item.id),
          vendor: String(item.vendor || "Custom"),
          builtin: false,
          transport: (item.transport || "cli-text") as HarnessTransportKind,
          command: String(item.command),
          argsTemplate: Array.isArray(item.args) ? item.args.map(String) : undefined,
          env: item.env && typeof item.env === "object" ? item.env : undefined,
          detectArgs: ["--version"],
        }));
    } catch {
      return [];
    }
  }

  private saveCustomSpecs(list: HarnessSpec[]): void {
    fs.mkdirSync(path.dirname(this.customFile), { recursive: true });
    const serialized = list.map((s) => ({
      id: s.id,
      name: s.name,
      vendor: s.vendor,
      transport: s.transport,
      command: s.command,
      ...(s.argsTemplate ? { args: s.argsTemplate } : {}),
      ...(s.env ? { env: s.env } : {}),
    }));
    fs.writeFileSync(this.customFile, JSON.stringify(serialized, null, 2), "utf8");
  }

  allSpecs(): HarnessSpec[] {
    const customs = this.loadCustomSpecs();
    const map = new Map<string, HarnessSpec>();
    for (const b of BUILTIN_SPECS) map.set(b.id, b);
    for (const c of customs) map.set(c.id, c);
    return [...map.values()];
  }

  private pushUniqueModel(out: string[], seen: Set<string>, val: unknown): void {
    if (typeof val !== "string") return;
    const s = val.trim();
    if (s && !seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }

  /** 动态读取本机 TRAE / Trae CN 的 state.vscdb 中记录的真实可用模型列表。 */
  private discoverTraeModels(home: string, appData: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const dbCandidates = [
      path.join(appData, "Trae CN", "User", "globalStorage", "state.vscdb"),
      path.join(appData, "Trae", "User", "globalStorage", "state.vscdb"),
      path.join(home, "Library", "Application Support", "Trae CN", "User", "globalStorage", "state.vscdb"),
      path.join(home, "Library", "Application Support", "Trae", "User", "globalStorage", "state.vscdb"),
      path.join(home, ".config", "Trae CN", "User", "globalStorage", "state.vscdb"),
      path.join(home, ".config", "Trae", "User", "globalStorage", "state.vscdb"),
    ];
    const groupOrder = ["solo_agent", "builder", "chat_v3", "agent", "solo_coder", "solo_work_lite", "builder_v3"];
    for (const dbPath of dbCandidates) {
      const db = openReadOnlyDb(dbPath);
      if (!db) continue;
      try {
        const rows = db.prepare("SELECT key, value FROM ItemTable WHERE key LIKE '%model_list_map%'").all();
        for (const r of rows) {
          if (typeof r.value !== "string") continue;
          try {
            const obj = JSON.parse(r.value) as Record<string, unknown>;
            const keys = [...groupOrder.filter((k) => k in obj), ...Object.keys(obj).filter((k) => !groupOrder.includes(k))];
            for (const gk of keys) {
              const arr = obj[gk];
              if (!Array.isArray(arr)) continue;
              for (const item of arr) {
                if (item && typeof item === "object") {
                  const rec = item as Record<string, unknown>;
                  this.pushUniqueModel(out, seen, rec.display_name ?? rec.name ?? rec.model_name ?? rec.id);
                }
              }
            }
          } catch {}
        }
      } catch {} finally {
        try {
          db.close();
        } catch {}
      }
      if (out.length) break;
    }
    return out;
  }

  /** 查找最新一份 WorkBuddy 产品模型快照（~/.workbuddy/cache/acc-product-config-v3*.json）。 */
  private findLatestWorkBuddyProductConfig(home: string): string | undefined {
    const cacheDir = path.join(home, ".workbuddy", "cache");
    if (!fs.existsSync(cacheDir)) return undefined;
    try {
      const files = fs
        .readdirSync(cacheDir)
        .filter((f) => f.startsWith("acc-product-config-v3") && f.endsWith(".json"))
        .map((f) => {
          const full = path.join(cacheDir, f);
          return { full, mtime: fs.statSync(full).mtimeMs };
        })
        .sort((a, b) => b.mtime - a.mtime);
      return files[0]?.full;
    } catch {
      return undefined;
    }
  }

  /** 参考 CodexHost：定位 WorkBuddy 安装目录及其自带的 codebuddy CLI 运行时。 */
  private resolveWorkBuddyRuntime():
    | { executable: string; cliPath: string; liteOnly: boolean; productConfigPath?: string; configDir: string }
    | undefined {
    const home = process.env.USERPROFILE || process.env.HOME || "";
    const localApp = process.env.LOCALAPPDATA || "";
    const progFiles = process.env.ProgramFiles || "C:\\Program Files";
    const configDir = path.join(home, ".workbuddy");
    const productConfigPath = this.findLatestWorkBuddyProductConfig(home);

    if (process.platform === "darwin") {
      for (const app of ["/Applications/WorkBuddy AI.app", "/Applications/WorkBuddy.app"]) {
        const exe = path.join(app, "Contents", "MacOS", "Electron");
        const cli = path.join(app, "Contents", "Resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
        if (fs.existsSync(exe) && fs.existsSync(cli)) {
          const distDir = path.join(path.dirname(path.dirname(cli)), "dist");
          const liteOnly =
            fs.existsSync(path.join(distDir, "codebuddy-lite-wb.mjs")) &&
            !fs.existsSync(path.join(distDir, "codebuddy.js"));
          return { executable: exe, cliPath: cli, liteOnly, productConfigPath, configDir };
        }
      }
      return undefined;
    }

    if (process.platform !== "win32") return undefined;
    const roots = [
      "D:\\work\\WorkBuddy",
      "D:\\WorkBuddy",
      path.join(localApp, "Programs", "WorkBuddy"),
      path.join(localApp, "Programs", "WorkBuddy AI"),
      path.join(localApp, "Programs", "WorkBuddyAI"),
      path.join(progFiles, "WorkBuddy"),
      path.join(progFiles, "WorkBuddy AI"),
    ];
    const exeNames = ["WorkBuddy.exe", "WorkBuddy-app.exe", "WorkBuddy AI.exe", "WorkBuddyAI.exe"];
    const checkDir = (dir: string) => {
      const cli = path.join(dir, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy");
      if (!fs.existsSync(cli)) return undefined;
      const exe = exeNames.map((n) => path.join(dir, n)).find((p) => fs.existsSync(p));
      if (!exe) return undefined;
      const distDir = path.join(path.dirname(path.dirname(cli)), "dist");
      const liteOnly =
        fs.existsSync(path.join(distDir, "codebuddy-lite-wb.mjs")) &&
        !fs.existsSync(path.join(distDir, "codebuddy.js"));
      return { executable: exe, cliPath: cli, liteOnly, productConfigPath, configDir };
    };
    for (const root of roots) {
      if (!root || !fs.existsSync(root)) continue;
      const direct = checkDir(root);
      if (direct) return direct;
      const verDir = path.join(root, "versions");
      if (fs.existsSync(verDir)) {
        try {
          const vers = fs.readdirSync(verDir).sort().reverse();
          for (const v of vers) {
            const hit = checkDir(path.join(verDir, v));
            if (hit) return hit;
          }
        } catch {}
      }
    }
    return undefined;
  }

  /** 动态读取本机 WorkBuddy 真实模型（优先 acc-product-config-v3*.json 中 CLI 支持的模型）。 */
  private discoverWorkBuddyModels(home: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const cfgPath = this.findLatestWorkBuddyProductConfig(home);
    if (cfgPath) {
      try {
        const parsed = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as {
          models?: Array<{ id?: unknown }>;
          agents?: Array<{ name?: unknown; models?: unknown[] }>;
        };
        const cliAgent = Array.isArray(parsed?.agents)
          ? parsed.agents.find((a) => a && a.name === "cli")
          : undefined;
        const cliIds = Array.isArray(cliAgent?.models) ? cliAgent.models : [];
        for (const id of cliIds) this.pushUniqueModel(out, seen, id);
        if (!out.length && Array.isArray(parsed?.models)) {
          for (const m of parsed.models) this.pushUniqueModel(out, seen, m?.id);
        }
      } catch {}
    }
    if (out.length) return out;

    const modelsJson = path.join(home, ".workbuddy", "models.json");
    if (fs.existsSync(modelsJson)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(modelsJson, "utf8"));
        const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.models) ? parsed.models : [];
        for (const item of arr) {
          if (typeof item === "string") this.pushUniqueModel(out, seen, item);
          else if (item && typeof item === "object") {
            const rec = item as Record<string, unknown>;
            this.pushUniqueModel(out, seen, rec.id ?? rec.model ?? rec.name);
          }
        }
      } catch {}
    }
    const db = openReadOnlyDb(path.join(home, ".workbuddy", "workbuddy.db"));
    if (db) {
      try {
        const rows = db
          .prepare("SELECT model, MAX(last_activity_at) AS ts FROM sessions WHERE model IS NOT NULL AND model != '' GROUP BY model ORDER BY ts DESC")
          .all();
        for (const r of rows) this.pushUniqueModel(out, seen, r.model);
        const autoRows = db
          .prepare("SELECT DISTINCT model_id FROM automations WHERE model_id IS NOT NULL AND model_id != ''")
          .all();
        for (const r of autoRows) this.pushUniqueModel(out, seen, r.model_id);
      } catch {} finally {
        try {
          db.close();
        } catch {}
      }
    }
    for (const sp of [path.join(home, ".workbuddy", "settings.json"), path.join(home, ".codebuddy", "settings.json")]) {
      if (!fs.existsSync(sp)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(sp, "utf8"));
        this.pushUniqueModel(out, seen, j?.model);
        if (Array.isArray(j?.models)) for (const m of j.models) this.pushUniqueModel(out, seen, m);
      } catch {}
    }
    return out;
  }

  /** 动态读取各平台本机配置文件/数据库中的真实模型（TRAE / WorkBuddy 不使用捏造默认值）。 */
  private discoverLocalModels(spec: HarnessSpec): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const home = process.env.USERPROFILE || process.env.HOME || "";
    const appData = process.env.APPDATA || "";
    const add = (val: unknown) => this.pushUniqueModel(out, seen, val);
    try {
      if (spec.id === "trae") {
        return this.discoverTraeModels(home, appData);
      }
      if (spec.id === "workbuddy") {
        return this.discoverWorkBuddyModels(home);
      }
      if (spec.id === "claude") {
        for (const fp of [path.join(home, ".claude", "settings.json"), path.join(home, ".claude", "settings.local.json")]) {
          if (!fs.existsSync(fp)) continue;
          const j = JSON.parse(fs.readFileSync(fp, "utf8"));
          add(j?.model);
          const env = j?.env;
          if (env && typeof env === "object") {
            for (const k of [
              "ANTHROPIC_MODEL",
              "ANTHROPIC_DEFAULT_OPUS_MODEL",
              "ANTHROPIC_DEFAULT_SONNET_MODEL",
              "ANTHROPIC_DEFAULT_HAIKU_MODEL",
              "ANTHROPIC_SMALL_FAST_MODEL",
            ]) {
              add(env[k]);
            }
          }
        }
      } else if (spec.id === "codex") {
        const tomlPath = path.join(home, ".codex", "config.toml");
        if (fs.existsSync(tomlPath)) {
          const txt = fs.readFileSync(tomlPath, "utf8");
          for (const m of txt.matchAll(/^\s*model\s*=\s*"([^"]+)"/gm)) add(m[1]);
        }
        const cachePath = path.join(home, ".codex", "models_cache.json");
        if (fs.existsSync(cachePath)) {
          const j = JSON.parse(fs.readFileSync(cachePath, "utf8"));
          const arr = Array.isArray(j) ? j : Array.isArray(j?.models) ? j.models : [];
          for (const item of arr) {
            if (typeof item === "string") add(item);
            else if (item && typeof item === "object") add(item.display_name ?? item.slug ?? item.id ?? item.name);
          }
        }
      } else if (spec.id === "antigravity") {
        const agyCli = path.join(home, ".gemini", "antigravity-cli", "settings.json");
        if (fs.existsSync(agyCli)) {
          const j = JSON.parse(fs.readFileSync(agyCli, "utf8"));
          add(j?.model);
          if (Array.isArray(j?.models)) for (const m of j.models) add(m);
        }
        // 读取官方 agentapi.bat 支持的标准模型档位（flash / pro / flash_lite）
        const agentApiBat = path.join(home, ".gemini", "antigravity", "bin", process.platform === "win32" ? "agentapi.bat" : "agentapi");
        if (fs.existsSync(agentApiBat)) {
          for (const tier of ["flash", "pro", "flash_lite"]) add(tier);
        }
      } else if (spec.id === "gemini") {
        const p = path.join(home, ".gemini", "settings.json");
        if (fs.existsSync(p)) {
          const j = JSON.parse(fs.readFileSync(p, "utf8"));
          add(j?.model);
          if (Array.isArray(j?.models)) for (const m of j.models) add(m);
        }
      } else if (spec.id === "opencode") {
        const p = path.join(home, ".config", "opencode", "opencode.json");
        if (fs.existsSync(p)) {
          const j = JSON.parse(fs.readFileSync(p, "utf8"));
          add(j?.model);
          add(j?.small_model);
          if (j?.provider && typeof j.provider === "object") {
            for (const prov of Object.values(j.provider as Record<string, Record<string, unknown>>)) {
              const modelsObj = prov?.models;
              if (modelsObj && typeof modelsObj === "object") {
                for (const [mk, mv] of Object.entries(modelsObj as Record<string, Record<string, unknown>>)) {
                  add(mv?.name ?? mk);
                }
              }
            }
          }
        }
      } else if (spec.id === "kimi") {
        const tomlPath = path.join(home, ".kimi", "config.toml");
        if (fs.existsSync(tomlPath)) {
          const txt = fs.readFileSync(tomlPath, "utf8");
          for (const m of txt.matchAll(/^\s*(?:default_model|model)\s*=\s*"([^"]+)"/gm)) add(m[1]);
        }
        const jsonPath = path.join(home, ".kimi", "config.json");
        if (fs.existsSync(jsonPath)) {
          const j = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
          add(j?.default_model ?? j?.model);
          if (Array.isArray(j?.models)) for (const m of j.models) add(m);
        }
      } else if (spec.id === "goose") {
        const p = path.join(home, ".config", "goose", "config.yaml");
        if (fs.existsSync(p)) {
          const m = /^\s*GOOSE_MODEL\s*:\s*['"]?([^\s'"#]+)/m.exec(fs.readFileSync(p, "utf8"));
          if (m?.[1]) add(m[1]);
        }
      } else if (spec.id === "aider") {
        const p = path.join(home, ".aider.conf.yml");
        if (fs.existsSync(p)) {
          const m = /^\s*model\s*:\s*['"]?([^\s'"#]+)/m.exec(fs.readFileSync(p, "utf8"));
          if (m?.[1]) add(m[1]);
        }
      }
    } catch {}
    for (const m of spec.models ?? []) add(m);
    return out;
  }

  /** 获取当前运行中的桌面端进程名集合（小写），用于秒级识别已打开的 Trae/WorkBuddy/Antigravity 等。 */
  private async getRunningProcesses(): Promise<Set<string>> {
    const out = new Set<string>();
    try {
      if (process.platform === "win32") {
        const { stdout } = await execFileAsync("tasklist", ["/FO", "CSV", "/NH"], {
          timeout: 2000,
          windowsHide: true,
        });
        for (const line of String(stdout || "").split(/\r?\n/)) {
          const m = /^"([^"]+)"/.exec(line.trim());
          if (m?.[1]) out.add(m[1].toLowerCase());
        }
      } else {
        const { stdout } = await execFileAsync("ps", ["-eo", "comm="], { timeout: 2000 });
        for (const line of String(stdout || "").split(/\r?\n/)) {
          if (line.trim()) out.add(line.trim().toLowerCase());
        }
      }
    } catch {}
    return out;
  }

  async detectOne(spec: HarnessSpec, runningProcs?: Set<string>): Promise<HarnessDetectDTO> {
    const procs = runningProcs ?? (await this.getRunningProcesses());
    const discovered = this.discoverLocalModels(spec);
    const modelsProp = discovered.length ? { models: discovered } : {};
    if (spec.id === "antigravity") {
      // 1. 优先探测 Python SDK (google-antigravity)
      try {
        const py = process.platform === "win32" ? "python" : "python3";
        await execFileAsync(py, ["-c", "import google.antigravity"], { timeout: 2500, windowsHide: true });
        return {
          id: spec.id,
          name: spec.name,
          vendor: spec.vendor,
          installed: true,
          builtin: spec.builtin,
          transport: "python-sdk",
          version: "google-antigravity SDK",
          ...modelsProp,
        };
      } catch {}

      // 2. 仅当桌面端进程确实在后台运行时，才视为已就绪（避免仅因缓存目录存在而误报）
      const hitAgyProc = [...procs].find((p) => p.includes("antigravity"));
      if (hitAgyProc) {
        const localApp = process.env.LOCALAPPDATA || "";
        const agyVerFile = path.join(localApp, "Programs", "antigravity", "version");
        let ver = `运行中 (${hitAgyProc.replace(/\.exe$/i, "")})`;
        try {
          if (fs.existsSync(agyVerFile)) {
            ver = `${fs.readFileSync(agyVerFile, "utf8").trim()} (运行中)`;
          }
        } catch {}
        return {
          id: spec.id,
          name: spec.name,
          vendor: spec.vendor,
          installed: true,
          builtin: spec.builtin,
          transport: "python-sdk",
          version: ver,
          ...modelsProp,
        };
      }
    }

    if (spec.id === "workbuddy") {
      const wb = this.resolveWorkBuddyRuntime();
      if (wb) {
        const isRunning = [...procs].some((p) => p.includes("workbuddy") || p.includes("codebuddy"));
        return {
          id: spec.id,
          name: spec.name,
          vendor: spec.vendor,
          installed: true,
          builtin: spec.builtin,
          transport: spec.transport,
          version: isRunning ? "运行中 · 内置 CLI 已就绪" : "内置 CLI 已就绪",
          ...modelsProp,
        };
      }
    }

    try {
      const { stdout } = await execFileAsync(spec.command, spec.detectArgs ?? ["--version"], {
        timeout: 2500,
        windowsHide: true,
        shell: process.platform === "win32",
      });
      const ver = String(stdout || "").trim().split(/\r?\n/)[0]?.slice(0, 48);
      return {
        id: spec.id,
        name: spec.name,
        vendor: spec.vendor,
        installed: true,
        builtin: spec.builtin,
        transport: spec.transport,
        ...(ver ? { version: ver } : {}),
        ...modelsProp,
      };
    } catch {
      // 补充：检测运行中进程（Trae CN / TraeWork / WorkBuddy / CodeBuddy 等）与常见数据/安装目录
      const procKeywords: Record<string, string[]> = {
        trae: ["trae"],
        workbuddy: ["workbuddy", "codebuddy"],
        antigravity: ["antigravity"],
      };
      const kws = procKeywords[spec.id] || [];
      if (kws.length) {
        const hitProc = [...procs].find((p) => kws.some((kw) => p.includes(kw)));
        if (hitProc) {
          return {
            id: spec.id,
            name: spec.name,
            vendor: spec.vendor,
            installed: true,
            builtin: spec.builtin,
            transport: spec.transport,
            version: `桌面端运行中 (${hitProc.replace(/\.exe$/i, "")} · 仅支持查看模型)`,
            ...modelsProp,
          };
        }
      }

      return {
        id: spec.id,
        name: spec.name,
        vendor: spec.vendor,
        installed: false,
        builtin: spec.builtin,
        transport: spec.transport,
        ...(spec.setupHint ? { setupHint: spec.setupHint } : {}),
        ...modelsProp,
      };
    }
  }

  async list(): Promise<HarnessDetectDTO[]> {
    const procs = await this.getRunningProcesses();
    return Promise.all(this.allSpecs().map((s) => this.detectOne(s, procs)));
  }

  async check(id: string): Promise<HarnessDetectDTO> {
    const spec = this.allSpecs().find((s) => s.id === id);
    if (!spec) throw new Error(`unknown harness: ${id}`);
    return this.detectOne(spec);
  }

  async register(params: HarnessRegisterParams): Promise<HarnessDetectDTO> {
    const id = String(params?.id || "").trim().toLowerCase();
    if (!id || id === "native" || !/^[a-z0-9_-]{1,32}$/.test(id)) {
      throw new Error("invalid harness id (use 1-32 chars: a-z, 0-9, -, _)");
    }
    if (!params.command || !String(params.command).trim()) {
      throw new Error("command required");
    }
    const customs = this.loadCustomSpecs().filter((c) => c.id !== id);
    const next: HarnessSpec = {
      id,
      name: String(params.name || id).trim(),
      vendor: String(params.vendor || "Custom").trim(),
      builtin: false,
      transport: params.transport || "cli-text",
      command: String(params.command).trim(),
      argsTemplate: Array.isArray(params.args) ? params.args.map(String) : undefined,
      env: params.env,
      detectArgs: ["--version"],
    };
    customs.push(next);
    this.saveCustomSpecs(customs);
    return this.detectOne(next);
  }

  remove(id: string): boolean {
    const customs = this.loadCustomSpecs();
    const filtered = customs.filter((c) => c.id !== id);
    if (filtered.length === customs.length) return false;
    this.saveCustomSpecs(filtered);
    return true;
  }

  private getExternalSessionId(qSessionId: string, harnessId: string): string | undefined {
    const row = this.db
      .prepare("SELECT external_session_id FROM harness_sessions WHERE q_session_id = ? AND harness_id = ?")
      .get(qSessionId, harnessId);
    return row?.external_session_id ? String(row.external_session_id) : undefined;
  }

  private saveExternalSessionId(qSessionId: string, harnessId: string, externalId: string): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO harness_sessions (q_session_id, harness_id, external_session_id, updated_at) VALUES (?, ?, ?, ?)",
      )
      .run(qSessionId, harnessId, externalId, Date.now());
  }

  async runTurn(harnessId: string, req: HarnessTurnRequest, cb: HarnessTurnCallbacks): Promise<void> {
    const spec = this.allSpecs().find((s) => s.id === harnessId);
    if (!spec) {
      cb.onError(`未找到外部驱动：${harnessId}`);
      return;
    }

    if (spec.transport === "acp") {
      await this.runAcpTurn(spec, req, cb);
      return;
    }

    if (spec.transport === "python-sdk" && spec.id === "antigravity") {
      await this.runAntigravityBridgeTurn(spec, req, cb);
      return;
    }

    const extSid = this.getExternalSessionId(req.qSessionId, spec.id);
    const tpl = spec.argsTemplate ?? ["{{prompt}}"];
    const args = expandArgs(tpl, {
      prompt: req.prompt,
      cwd: req.cwd,
      model: req.model || "",
      sessionId: extSid || "",
    });
    // CodexHost 式模型 slug 透传：若选定了模型且未在模板显式占位，则自动注入 --model / -m 参数
    if (req.model && spec.modelFlag && !tpl.some((a) => a.includes("{{model}}"))) {
      args.unshift(spec.modelFlag, req.model);
    }
    if (extSid && spec.resumeFlag && !args.includes(spec.resumeFlag)) {
      args.unshift(spec.resumeFlag, extSid);
    }

    const wbRuntime = spec.id === "workbuddy" ? this.resolveWorkBuddyRuntime() : undefined;
    const spawnCmd = wbRuntime ? wbRuntime.executable : spec.command;
    const spawnArgs = wbRuntime ? [wbRuntime.cliPath, ...args] : args;
    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(req.reasoningEffort ? { Q_REASONING_EFFORT: req.reasoningEffort } : {}),
      ...(spec.env ?? {}),
      ...(wbRuntime
        ? {
            ELECTRON_RUN_AS_NODE: "1",
            ...(wbRuntime.liteOnly ? { CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1" } : {}),
            WORKBUDDY_CONFIG_DIR: wbRuntime.configDir,
            CODEBUDDY_CONFIG_DIR: wbRuntime.configDir,
            ...(wbRuntime.productConfigPath ? { ACC_PRODUCT_CONFIG_PATH: wbRuntime.productConfigPath } : {}),
          }
        : {}),
    };

    await new Promise<void>((resolve) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: req.cwd,
        env: spawnEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: wbRuntime ? false : process.platform === "win32",
      });

      let settled = false;
      let accText = "";
      let errBuf = "";
      let lineBuf = "";

      const finish = (errMsg?: string) => {
        if (settled) return;
        settled = true;
        req.signal?.removeEventListener("abort", onAbort);
        if (errMsg) cb.onError(errMsg);
        else cb.onDone(accText);
        resolve();
      };

      const onAbort = () => {
        killProcessTree(child);
        finish("cancelled");
      };
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener("abort", onAbort);

      child.stdout.on("data", (chunk: Buffer) => {
        const str = chunk.toString("utf8");
        if (spec.transport === "cli-text") {
          accText += str;
          cb.onDelta(str);
          return;
        }
        lineBuf += str;
        let idx: number;
        while ((idx = lineBuf.indexOf("\n")) !== -1) {
          const raw = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (!raw) continue;
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const ev = parseNdjsonEvent(parsed);
            if (ev.sessionId) this.saveExternalSessionId(req.qSessionId, spec.id, ev.sessionId);
            if (ev.thinking) cb.onThinking?.();
            if (ev.toolName) cb.onToolEvent?.(ev.toolName);
            if (ev.delta) {
              accText += ev.delta;
              cb.onDelta(ev.delta);
            }
            if (ev.finalText && !accText) {
              accText = ev.finalText;
              cb.onDelta(ev.finalText);
            }
            if (ev.error) {
              finish(ev.error);
              return;
            }
          } catch {
            // 非 JSON 行直接作为文本透传，保证健壮性
            accText += `${raw}\n`;
            cb.onDelta(`${raw}\n`);
          }
        }
      });

      let errChunks: Buffer[] = [];
      child.stderr.on("data", (d: Buffer) => {
        errChunks.push(d);
        errBuf += d.toString("utf8");
      });

      const decodeErr = () => {
        const buf = Buffer.concat(errChunks);
        const utf8 = buf.toString("utf8").trim();
        if (utf8.includes("\uFFFD") && process.platform === "win32") {
          try {
            return new TextDecoder("gbk").decode(buf).trim();
          } catch {}
        }
        return utf8;
      };

      child.on("error", (err) => {
        const msg = err.message || "";
        if (/ENOENT/i.test(msg)) {
          finish(`未在本机找到 ${spec.name} 的官方命令行程序（${spec.command}），当前无法从 Q 直接转发对话。请切回「Q 自有内核」使用，或安装官方 CLI 后直连。`);
        } else {
          finish(msg);
        }
      });
      child.on("close", (code) => {
        if (settled) return;
        if (code !== 0 && !accText) {
          const detail = decodeErr();
          if (
            code === 9009 ||
            /not recognized as an internal or external command|command not found|不是内部或外部命令|找不到/i.test(detail)
          ) {
            finish(`未在本机找到 ${spec.name} 的官方命令行程序（${spec.command}），当前无法从 Q 直接转发对话。请切回「Q 自有内核」使用，或安装官方 CLI 后直连。`);
          } else {
            finish(detail || `${spec.name} exited with code ${code}`);
          }
        } else {
          finish();
        }
      });
    });
  }

  /** 通过 Antigravity 官方公开的 agentapi CLI 执行对话并支持多轮续聊。 */
  private async runAntigravityAgentApiTurn(
    agentApiPath: string,
    req: HarnessTurnRequest,
    cb: HarnessTurnCallbacks,
  ): Promise<void> {
    const extSid = this.getExternalSessionId(req.qSessionId, "antigravity");
    const args = extSid
      ? ["send-message", extSid, req.prompt]
      : ["new-conversation", ...(req.model ? [`--model=${req.model}`] : []), req.prompt];

    await new Promise<void>((resolve) => {
      const child = spawn(agentApiPath, args, {
        cwd: req.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        shell: process.platform === "win32",
      });

      let settled = false;
      let accText = "";
      let errBuf = "";
      const finish = (errMsg?: string) => {
        if (settled) return;
        settled = true;
        req.signal?.removeEventListener("abort", onAbort);
        if (errMsg) cb.onError(errMsg);
        else cb.onDone(accText);
        resolve();
      };
      const onAbort = () => {
        killProcessTree(child);
        finish("cancelled");
      };
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener("abort", onAbort);

      child.stdout.on("data", (chunk: Buffer) => {
        const s = chunk.toString("utf8");
        accText += s;
        cb.onDelta(s);
      });
      child.stderr.on("data", (d: Buffer) => {
        errBuf += d.toString("utf8");
      });
      child.on("error", (err) => finish(err.message));
      child.on("close", (code) => {
        if (settled) return;
        // 若 new-conversation 输出中包含 conversation_id / UUID，保存用于后续 send-message 续聊
        if (!extSid) {
          const idMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(accText);
          if (idMatch?.[1]) this.saveExternalSessionId(req.qSessionId, "antigravity", idMatch[1]);
        }
        if (code !== 0 && !accText) finish(errBuf.trim() || `agentapi exited with code ${code}`);
        else finish();
      });
    });
  }

  private async runAntigravityBridgeTurn(
    spec: HarnessSpec,
    req: HarnessTurnRequest,
    cb: HarnessTurnCallbacks,
  ): Promise<void> {
    const py = process.platform === "win32" ? "python" : "python3";
    let hasPySdk = false;
    try {
      await execFileAsync(py, ["-c", "import google.antigravity"], { timeout: 2000, windowsHide: true });
      hasPySdk = true;
    } catch {}

    const home = process.env.USERPROFILE || process.env.HOME || "";
    const agentApiPath = path.join(home, ".gemini", "antigravity", "bin", process.platform === "win32" ? "agentapi.bat" : "agentapi");
    if (!hasPySdk && fs.existsSync(agentApiPath)) {
      if (!process.env.ANTIGRAVITY_LS_ADDRESS) {
        cb.onError("Antigravity 桌面版未向外部进程开放运行时地址（缺少 ANTIGRAVITY_LS_ADDRESS），且本机未安装 google-antigravity SDK。请切回「Q 自有内核」或使用已就绪的「WorkBuddy」。");
        return;
      }
      await this.runAntigravityAgentApiTurn(agentApiPath, req, cb);
      return;
    }

    const bridgePath = path.resolve(process.cwd(), "services", "agy-bridge", "bridge.py");
    if (!fs.existsSync(bridgePath)) {
      cb.onError(`未找到 Antigravity 桥接脚本：${bridgePath}`);
      return;
    }
    await new Promise<void>((resolve) => {
      const child = spawn(py, [bridgePath], {
        cwd: req.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      let settled = false;
      let accText = "";
      let lineBuf = "";
      let errBuf = "";

      const finish = (errMsg?: string) => {
        if (settled) return;
        settled = true;
        req.signal?.removeEventListener("abort", onAbort);
        killProcessTree(child);
        if (errMsg) cb.onError(errMsg);
        else cb.onDone(accText);
        resolve();
      };

      const onAbort = () => finish("cancelled");
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener("abort", onAbort);

      child.stdout.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = lineBuf.indexOf("\n")) !== -1) {
          const raw = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (!raw) continue;
          try {
            const ev = parseNdjsonEvent(JSON.parse(raw) as Record<string, unknown>);
            if (ev.thinking) cb.onThinking?.();
            if (ev.toolName) cb.onToolEvent?.(ev.toolName);
            if (ev.delta) {
              accText += ev.delta;
              cb.onDelta(ev.delta);
            }
            if (ev.finalText !== undefined) {
              if (ev.finalText && !accText) accText = ev.finalText;
              finish();
              return;
            }
            if (ev.error) {
              finish(ev.error);
              return;
            }
          } catch {}
        }
      });

      child.stderr.on("data", (d: Buffer) => {
        errBuf += d.toString("utf8");
      });
      child.on("error", (err) => finish(err.message));
      child.on("close", (code) => {
        if (!settled) finish(code !== 0 && !accText ? errBuf.trim() || `${spec.name} exited ${code}` : undefined);
      });

      child.stdin.write(
        `${JSON.stringify({ id: "t1", cmd: "chat", prompt: req.prompt, cwd: req.cwd, ...(req.model ? { model: req.model } : {}) })}\n`,
      );
    });
  }

  /** 通用 ACP（Agent Client Protocol）JSON-RPC 2.0 over stdio 适配器。 */
  private async runAcpTurn(
    spec: HarnessSpec,
    req: HarnessTurnRequest,
    cb: HarnessTurnCallbacks,
  ): Promise<void> {
    await new Promise<void>((resolve) => {
      const child = spawn(spec.command, spec.argsTemplate ?? [], {
        cwd: req.cwd,
        env: { ...process.env, ...(spec.env ?? {}) },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        shell: process.platform === "win32",
      });

      let settled = false;
      let accText = "";
      let lineBuf = "";
      let errBuf = "";
      let rpcSeq = 1;

      const finish = (errMsg?: string) => {
        if (settled) return;
        settled = true;
        req.signal?.removeEventListener("abort", onAbort);
        killProcessTree(child);
        if (errMsg) cb.onError(errMsg);
        else cb.onDone(accText);
        resolve();
      };

      const sendRpc = (method: string, params: unknown): number => {
        const id = rpcSeq++;
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        return id;
      };

      const onAbort = () => finish("cancelled");
      if (req.signal?.aborted) {
        onAbort();
        return;
      }
      req.signal?.addEventListener("abort", onAbort);

      const initId = sendRpc("initialize", { protocolVersion: 1, clientInfo: { name: "Q", version: "1.0.0" } });
      let newSessionId = -1;
      let promptId = -1;

      child.stdout.on("data", (chunk: Buffer) => {
        lineBuf += chunk.toString("utf8");
        let idx: number;
        while ((idx = lineBuf.indexOf("\n")) !== -1) {
          const raw = lineBuf.slice(0, idx).trim();
          lineBuf = lineBuf.slice(idx + 1);
          if (!raw) continue;
          let msg: any;
          try {
            msg = JSON.parse(raw);
          } catch {
            continue;
          }
          if (msg.id === initId) {
            if (msg.error) {
              finish(msg.error.message || "ACP initialize failed");
              return;
            }
            newSessionId = sendRpc("session/new", { cwd: req.cwd, mcpServers: [] });
          } else if (msg.id === newSessionId) {
            if (msg.error) {
              finish(msg.error.message || "ACP session/new failed");
              return;
            }
            const sid = msg.result?.sessionId || "default";
            promptId = sendRpc("session/prompt", {
              sessionId: sid,
              prompt: [{ type: "text", text: req.prompt }],
            });
          } else if (msg.id === promptId) {
            if (msg.error) finish(msg.error.message || "ACP session/prompt failed");
            else finish();
            return;
          } else if (msg.method === "session/update") {
            const upd = msg.params?.update;
            const kind = upd?.sessionUpdate;
            if (kind === "agent_message_chunk" && typeof upd?.content?.text === "string") {
              accText += upd.content.text;
              cb.onDelta(upd.content.text);
            } else if (kind === "agent_thought_chunk") {
              cb.onThinking?.();
            } else if (kind === "tool_call" && typeof upd?.title === "string") {
              cb.onToolEvent?.(upd.title);
            }
          }
        }
      });

      child.stderr.on("data", (d: Buffer) => {
        errBuf += d.toString("utf8");
      });
      child.on("error", (err) => finish(err.message));
      child.on("close", (code) => {
        if (!settled) finish(code !== 0 && !accText ? errBuf.trim() || `ACP exited ${code}` : undefined);
      });
    });
  }
}
