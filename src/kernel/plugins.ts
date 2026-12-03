// 插件宿主（对齐 DSH 的插件化运行时）：
// 内置能力以描述项呈现；用户插件支持两种落位：
//   ① 旧平铺：<dataDir>/plugins/*.mjs（历史形态，继续兼容）
//   ② 市场安装：<dataDir>/market/items/<id>/manifest.json + entry（P0-2）
// 启用态（D1）：市场层启用时由 MarketStore 通过 PluginStateSource 提供（installed.json 为唯一事实源），
// 未接线时保留旧行为（plugins.json），保证既有 smoke 与老用户零回归。
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import type { Tool, ToolRuntime } from "./tools";
import type { Provider } from "./provider";
import {
  listProviderFactories,
  registerProviderFactory,
  unregisterProviderFactory,
} from "./provider-factory";
import { resolveDataDir } from "./memory";
import { loadFeatureFlags } from "./features";

export interface PluginContext {
  dataDir: string;
  registerTool(tool: Tool): void;
  registerProvider(name: string, factory: () => Provider): void;
}

export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  source: "builtin" | "user";
  enabled: boolean;
  error?: string;
  tools?: string[];
  /** 落位来源：平铺插件目录 / 市场安装目录（便于「扩展」页分组展示）。 */
  origin?: "plugins-dir" | "market";
  /** 市场安装条目的落位目录（相对 dataDir），非市场来源时缺省。 */
  dir?: string;
}

/**
 * D1：启用态来源接口。由 market.ts 的 MarketStore 实现并挂到 PluginHost 上，
 * 使 plugin/set 与 market/set 落到同一份事实（installed.json）。
 */
export interface PluginStateSource {
  isEnabled(id: string): boolean;
  setEnabled(id: string, enabled: boolean): void | Promise<void>;
  /** 启用态数据是否就绪（MarketStore 读盘完成）；PluginHost.init 会先 await。 */
  ready?(): Promise<void>;
}

interface UserPlugin {
  info: PluginInfo;
  file: string;
  register?: (ctx: PluginContext) => void | Promise<void>;
  tools: string[];
  providers: string[];
}

/** 市场条目的 manifest.json（plugin 类型）。 */
interface UserPluginManifest {
  id?: string;
  name?: string;
  version?: string;
  description?: string;
  type?: string;
  entry?: string;
}

const BUILTIN: PluginInfo[] = [
  { id: "core-tools", name: "核心工具", version: "1.0.0", description: "echo / read_file / write_file / shell", source: "builtin", enabled: true },
  { id: "mcp", name: "MCP 外部工具", version: "1.0.0", description: "接入 MCP Servers，并支持 tool_search 动态发现", source: "builtin", enabled: true },
  { id: "code-mode", name: "Code Mode", version: "1.0.0", description: "以代码方式编排工具调用", source: "builtin", enabled: true },
  { id: "providers", name: "Provider 适配", version: "1.0.0", description: "Mock / Anthropic / OpenAI 兼容（DeepSeek 等）", source: "builtin", enabled: true },
];
const BUILTIN_IDS = new Set(BUILTIN.map((b) => b.id));

interface PluginState {
  enabled: string[];
}

function readState(file: string): PluginState {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (parsed && typeof parsed === "object" && Array.isArray((parsed as PluginState).enabled)) {
      return { enabled: (parsed as PluginState).enabled.filter((x) => typeof x === "string") };
    }
  } catch {
    /* 首次运行 */
  }
  return { enabled: [] };
}

/** 市场安装目录（<dataDir>/market/items）；market flag 关闭时不扫描。 */
function defaultMarketItemsDir(): string {
  return path.join(resolveDataDir(), "market", "items");
}

export class PluginHost {
  private plugins = new Map<string, UserPlugin>();
  private state: PluginState;
  private stateSource?: PluginStateSource;
  /** 市场安装目录（子目录 = 条目 id，内含 manifest.json + entry）。 */
  private marketDir: string;
  /** 市场安装条目是否参与扫描（受 features.market 约束，默认开）。 */
  private scanMarket: boolean;

  constructor(
    private tools: ToolRuntime,
    private pluginDir: string = path.join(resolveDataDir(), "plugins"),
    private stateFile: string = path.join(resolveDataDir(), "plugins.json"),
    options: { marketItemsDir?: string; scanMarket?: boolean } = {},
  ) {
    this.state = readState(this.stateFile);
    this.marketDir = options.marketItemsDir ?? defaultMarketItemsDir();
    this.scanMarket = options.scanMarket ?? loadFeatureFlags().market !== false;
  }

  /**
   * D1：挂上启用态来源（由 MarketStore 提供）。
   * 挂上之后：① 启用态以来源为准；② 不再写 plugins.json；③ init 前先等来源就绪。
   */
  attachStateSource(source: PluginStateSource): void {
    this.stateSource = source;
  }

  /** 是否已接入外部启用态来源（市场层在线）。 */
  get hasStateSource(): boolean {
    return !!this.stateSource;
  }

  /** 发现插件文件并加载已启用项。 */
  async init(): Promise<void> {
    // D1：市场层的 installed.json 必须先读完，否则启用态判断会得到全 false。
    if (this.stateSource?.ready) {
      try {
        await this.stateSource.ready();
      } catch {
        /* 启用态读盘失败时按「全部停用」降级，不阻塞内核启动 */
      }
    }
    await this.discover();
    for (const plugin of this.plugins.values()) {
      if (this.isEnabled(plugin.info.id)) await this.activate(plugin);
    }
  }

  list(): PluginInfo[] {
    const user = [...this.plugins.values()].map((p) => ({
      ...p.info,
      tools: p.tools.length ? [...p.tools] : undefined,
      error: p.info.error,
    }));
    return [...BUILTIN, ...user];
  }

  /**
   * 启停插件。
   * - 已接市场层：只做运行时启停，持久化交给 stateSource（installed.json）；
   * - 未接市场层：沿用旧行为（本地 state + 写 plugins.json）。
   */
  async setEnabled(id: string, enabled: boolean): Promise<boolean> {
    if (BUILTIN_IDS.has(id)) return false;
    const p = this.plugins.get(id);
    if (!p) return false;
    await this.applyEnabled(id, enabled);
    if (this.stateSource) {
      try {
        await this.stateSource.setEnabled(id, enabled);
      } catch {
        return false;
      }
      return true;
    }
    if (enabled) {
      if (!this.state.enabled.includes(id)) this.state.enabled.push(id);
    } else {
      this.state.enabled = this.state.enabled.filter((x) => x !== id);
    }
    this.persist();
    return p.info.enabled === enabled;
  }

  /**
   * 只做运行时启停，不碰任何持久化（供 MarketStore 的 plugin 适配器调用，
   * 避免 setEnabled → stateSource.setEnabled → 再次回到这里形成回环）。
   */
  async applyEnabled(id: string, enabled: boolean): Promise<boolean> {
    const p = this.plugins.get(id);
    if (!p) return false;
    if (enabled) {
      await this.activate(p);
    } else {
      this.deactivate(p);
    }
    return p.info.enabled === enabled;
  }

  async reload(): Promise<void> {
    for (const p of this.plugins.values()) this.deactivate(p);
    this.plugins.clear();
    await this.init();
  }

  private isEnabled(id: string): boolean {
    if (this.stateSource) return this.stateSource.isEnabled(id);
    return this.state.enabled.includes(id);
  }

  private async activate(p: UserPlugin): Promise<void> {
    if (!p.register) {
      p.info.error = "插件缺少 register 导出";
      p.info.enabled = false;
      return;
    }
    const ctx: PluginContext = {
      dataDir: resolveDataDir(),
      registerTool: (tool) => {
        this.tools.register(tool);
        if (!p.tools.includes(tool.name)) p.tools.push(tool.name);
      },
      registerProvider: (name, factory) => {
        const key = name.toLowerCase();
        registerProviderFactory(key, factory);
        if (!p.providers.includes(key)) p.providers.push(key);
      },
    };
    try {
      await p.register(ctx);
      p.info.enabled = true;
      p.info.error = undefined;
    } catch (err) {
      p.info.error = (err as Error).message;
      p.info.enabled = false;
    }
  }

  private deactivate(p: UserPlugin): void {
    for (const name of p.tools) this.tools.unregister(name);
    for (const name of p.providers) unregisterProviderFactory(name);
    p.tools = [];
    p.providers = [];
    p.info.enabled = false;
  }

  /** 两路扫描：旧平铺 *.mjs/*.js + 市场安装目录 items/<id>/manifest.json。 */
  private async discover(): Promise<void> {
    await this.discoverFlatDir();
    if (this.scanMarket) await this.discoverMarketItems();
    // 已注册的 Provider 工厂会出现在探测列表里，便于 UI 展示。
    void listProviderFactories();
  }

  /** ① 旧平铺目录：文件名即 id。 */
  private async discoverFlatDir(): Promise<void> {
    let files: string[] = [];
    try {
      files = fs
        .readdirSync(this.pluginDir)
        .filter((f) => /\.(mjs|js)$/i.test(f))
        .map((f) => path.join(this.pluginDir, f));
    } catch {
      return; // 插件目录不存在时静默跳过
    }
    await Promise.all(
      files.map((file) =>
        this.loadPlugin(path.basename(file).replace(/\.(mjs|js)$/i, ""), file, { origin: "plugins-dir" }),
      ),
    );
  }

  /** ② 市场安装目录：<items>/<目录名>/manifest.json，id 以 manifest.id 为准。 */
  private async discoverMarketItems(): Promise<void> {
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(this.marketDir, { withFileTypes: true }).filter((e) => e.isDirectory());
    } catch {
      return; // 市场目录不存在时静默跳过
    }
    const jobs: Array<Promise<void>> = [];
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue; // 跳过 .tmp-* 中间态
      const dir = path.join(this.marketDir, entry.name);
      const manifestFile = path.join(dir, "manifest.json");
      let manifest: UserPluginManifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as UserPluginManifest;
      } catch {
        continue; // skill / mcp 条目或非法 manifest：不是 plugin，跳过
      }
      if (manifest.type && manifest.type !== "plugin") continue;
      const id = typeof manifest.id === "string" && manifest.id ? manifest.id : entry.name;
      const relDir = path.relative(resolveDataDir(), dir).split(path.sep).join("/");
      const entryFile = path.join(
        dir,
        typeof manifest.entry === "string" && manifest.entry ? manifest.entry : "index.mjs",
      );
      // 入口必须仍在条目目录内（纵深防御，越界条目直接标错并跳过 import）。
      const rel = path.relative(dir, entryFile);
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        this.plugins.set(id, {
          info: {
            id,
            name: id,
            version: "0.0.0",
            description: "入口越界",
            source: "user",
            enabled: false,
            error: "entry_escape",
            origin: "market",
            dir: relDir,
          },
          file: entryFile,
          tools: [],
          providers: [],
        });
        continue;
      }
      jobs.push(this.loadPlugin(id, entryFile, { origin: "market", manifest, dir: relDir }));
    }
    await Promise.all(jobs);
  }

  /** 加载一个入口文件并登记（import 失败也登记，便于 UI 显示原因）。 */
  private async loadPlugin(
    id: string,
    file: string,
    opts: { origin: PluginInfo["origin"]; manifest?: UserPluginManifest; dir?: string },
  ): Promise<void> {
    const manifest = opts.manifest ?? {};
    const base: PluginInfo = {
      id,
      name: typeof manifest.name === "string" && manifest.name ? manifest.name : id,
      version: typeof manifest.version === "string" && manifest.version ? manifest.version : "0.0.0",
      description:
        typeof manifest.description === "string" && manifest.description ? manifest.description : "用户插件",
      source: "user",
      enabled: this.isEnabled(id),
      ...(opts.origin ? { origin: opts.origin } : {}),
      ...(opts.dir ? { dir: opts.dir } : {}),
    };
    try {
      const mod = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as Record<string, unknown>;
      const resolved: PluginInfo = {
        ...base,
        id: typeof mod.id === "string" && mod.id ? mod.id : base.id,
        name: typeof mod.name === "string" && mod.name ? mod.name : base.name,
        version: typeof mod.version === "string" ? mod.version : base.version,
        description: typeof mod.description === "string" ? mod.description : base.description,
      };
      this.plugins.set(resolved.id, {
        info: resolved,
        file,
        register: typeof mod.register === "function" ? (mod.register as UserPlugin["register"]) : undefined,
        tools: [],
        providers: [],
      });
      // 激活由 init() 在 discover 之后按启用态统一执行，这里不主动 activate。
    } catch (err) {
      this.plugins.set(base.id, {
        info: { ...base, enabled: false, error: (err as Error).message },
        file,
        tools: [],
        providers: [],
      });
    }
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    fs.writeFileSync(this.stateFile, JSON.stringify(this.state, null, 2), "utf8");
  }
}

/**
 * 探测一个插件入口文件是否可用（不激活、不注册工具）。
 * 供市场安装后的自检（P1-4）与 CLI 诊断复用。
 */
export async function probePluginEntry(
  file: string,
): Promise<{ ok: boolean; id?: string; name?: string; version?: string; error?: string }> {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return { ok: false, error: `not a file: ${file}` };
  } catch {
    return { ok: false, error: `entry_missing: ${file}` };
  }
  try {
    const mod = (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as Record<string, unknown>;
    if (typeof mod.register !== "function") return { ok: false, error: "plugin has no register export" };
    return {
      ok: true,
      ...(typeof mod.id === "string" ? { id: mod.id } : {}),
      ...(typeof mod.name === "string" ? { name: mod.name } : {}),
      ...(typeof mod.version === "string" ? { version: mod.version } : {}),
    };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}
