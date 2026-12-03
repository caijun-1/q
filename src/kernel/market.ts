// 市场层（P0-1 / P0-2 / P0-3）：能力索引 + 本机安装态 + 安装卸载启停 + 三类型接线。
//
// 关键结构：
//   - 索引与安装态**物理分离**（N1）：index.json 可被远程整体替换，installed.json 是本机唯一事实；
//   - 一条坏条目不拖垮整表（N2）：validateIndexEntries 逐条 try，产出 items + errors；
//   - 三类条目统一安装态、分派适配器（N3）：plugin → PluginHost，skill → 技能注册表，mcp → mcp.json；
//   - 安装失败零变更（N4）：复制到 .tmp → rename 落位 → 适配器生效 → 最后写 installed.json，失败回滚；
//   - 秘密不落明文（D6）：索引/manifest 的 env 只允许键名或 ${ENV:NAME} 引用，写 mcp.json 也只落引用。
import { promises as fs } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type {
  InstalledItem,
  InstalledState,
  MarketError,
  MarketErrorCode,
  MarketInstallParams,
  MarketInstallResult,
  MarketIndex,
  MarketItem,
  MarketItemError,
  MarketItemType,
  MarketListParams,
  MarketListResult,
  MarketPermissions,
  MarketSourceKind,
  MarketSyncParams,
  MarketSyncResult,
  MarketValidateResult,
} from "../protocol/index";
import type { PluginHost } from "./plugins";
import { probePluginEntry } from "./plugins";
import {
  ENV_REF_RE,
  addServer,
  loadMcpConfig,
  removeServer,
  setServerEnabled,
} from "./mcp";
import {
  FILE_MARKET_CACHE,
  FILE_MARKET_META,
  LEGACY_PLUGINS_JSON,
  MIGRATED_PLUGINS_JSON,
  MCP_CONFIG_JSON,
  ensureDir,
  marketIndexPath,
  marketInstalledPath,
  marketItemsDir,
  pathExists,
  readJsonSafe,
  workspaceMarketIndex,
  writeJsonAtomic,
} from "./paths";

// 协议侧已定义同名 DTO，这里再导出，供路由层只 import market.ts 一处。
export type {
  InstalledItem,
  InstalledState,
  MarketError,
  MarketErrorCode,
  MarketIndex,
  MarketItem,
  MarketItemError,
  MarketItemType,
  MarketListParams,
  MarketListResult,
  MarketPermissions,
  MarketSourceKind,
} from "../protocol/index";

/* ---------------- 常量与类型 ---------------- */

/** 条目 id 规则（§3.2 校验表）：小写字母数字开头，允许 . _ -，2-64 字符。 */
export const MARKET_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;

/** manifest.json 文件名（plugin / mcp 条目）。 */
export const MANIFEST_JSON = "manifest.json";
/** skill 条目的入口文件名。 */
export const SKILL_MD = "SKILL.md";
/** 索引文件在目录里的候选名（validate 用）。 */
const INDEX_CANDIDATES = ["market.json", "index.json"];
/** 默认远程同步超时。 */
const DEFAULT_SYNC_TIMEOUT_MS = 5000;
/** 安装中间态目录前缀（扫描时跳过）。 */
const TMP_PREFIX = ".tmp-";

const ITEM_TYPES: ReadonlySet<string> = new Set<MarketItemType>(["plugin", "skill", "mcp"]);
const SOURCE_KINDS: ReadonlySet<string> = new Set<MarketSourceKind>([
  "local-dir",
  "git",
  "builtin",
  "http",
]);

/** 远程条目包限制：防止资料库返回超大包或路径穿越。 */
const HTTP_BUNDLE_MAX_BYTES = 512 * 1024;
const HTTP_BUNDLE_MAX_FILES = 64;
const HTTP_INSTALL_TIMEOUT_MS = 20_000;

/** 只允许 HTTPS；本机调试可用 http://localhost 或 http://127.0.0.1。 */
function isAllowedHttpUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  } catch {
    return false;
  }
}

/** 条目包内的路径必须是普通相对路径，禁止绝对路径 / .. / 盘符。 */
function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.startsWith("/") || /^[A-Za-z]:/.test(rel) || rel.includes("\0")) return false;
  return rel.split("/").every((part) => part && part !== "." && part !== "..");
}

/** 三类条目的运行时适配器，install/remove/setEnabled 按 type 分派。 */
export interface InstallerAdapter {
  /** 在条目已落位到 targetDir 之后调用，负责让运行时感知（不改 installed.json）。 */
  install(item: MarketItem, targetDir: string): Promise<void>;
  /** 卸载前的运行时清理（此时条目目录仍存在）。 */
  remove(record: InstalledItem): Promise<void>;
  /** 启用/停用（D1 的唯一事实源由 store 负责写）。 */
  setEnabled(record: InstalledItem, enabled: boolean): Promise<void>;
  /** P1-4 安装后自检。 */
  selfCheck?(record: InstalledItem): Promise<{ ok: boolean; message?: string }>;
}

export interface MarketStoreOptions {
  dataDir: string;
  /** D2：工作区索引候选路径（<cwd>/.q/market.json），由当前 turn 的 cwd 提供。 */
  workspaceIndexPath?: () => string | undefined;
  plugins: PluginHost;
  /** mcp 运行时重连；mcp 类条目生效时调用。 */
  reloadMcp: () => Promise<void>;
  /** 技能注册表刷新钩子（T03 接入；缺省 no-op，保证 T02 可独立编译）。 */
  reloadSkills?: () => Promise<void> | void;
  /** 注入 fetch（离线/测试用）；缺省全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 覆盖默认适配器（测试用）。 */
  adapters?: Partial<Record<MarketItemType, InstallerAdapter>>;
}

/** market/validate 的数量汇总：把「几条能装、几条有问题」从 errors 数组里提出来，不用客户端自己数。 */
export interface MarketValidateSummary {
  ok: number;
  failed: number;
}

/**
 * validate 的返回：在协议 DTO 上附加 summary。
 * 为什么不直接改 protocol/index.ts：那是这轮别人正在改的公共契约，而 summary 是纯增量字段，
 * 老客户端忽略它也不会坏。等协议下一次统一升级时再收编，避免两边同时改同一个文件。
 */
export type MarketValidateReport = MarketValidateResult & { summary: MarketValidateSummary };

/** items 是校验通过的条目、errors 是有问题的条目，两者互斥计数。 */
function summarizeValidate(items: MarketItem[], errors: MarketItemError[]): MarketValidateSummary {
  return { ok: items.length, failed: errors.length };
}

/** 索引同步元信息（index.meta.json）。 */
export interface MarketIndexMeta {
  sourceUrl?: string;
  lastSyncAt?: string;
  etag?: string;
  stale?: boolean;
}

/* ---------------- 小工具 ---------------- */

function errCode(code: MarketErrorCode, message: string): MarketError {
  return { code, message };
}

function asItemError(itemId: string, error: MarketError): MarketItemError {
  return { itemId, code: error.code, message: error.message };
}

function nowIso(): string {
  return new Date().toISOString();
}

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** 路径是否仍在 root 内（含等于 root）。 */
function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/** 逐文件复制，跳过符号链接（N4 的 O_NOFOLLOW 语义）。 */
async function copyTree(src: string, dest: string): Promise<void> {
  const stat = await fs.lstat(src);
  if (stat.isSymbolicLink()) return; // 跳过链接，避免越界复制
  if (stat.isDirectory()) {
    await fs.mkdir(dest, { recursive: true });
    for (const name of await fs.readdir(src)) {
      await copyTree(path.join(src, name), path.join(dest, name));
    }
    return;
  }
  if (stat.isFile()) {
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(src, dest);
  }
}

/** 目录内容哈希（sha256，排序后逐文件累积），用于 checksum 校验与记录。 */
export async function hashTree(dir: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (current: string, rel: string): Promise<void> => {
    const entries = (await fs.readdir(current, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const abs = path.join(current, entry.name);
      const relName = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(abs, relName);
        continue;
      }
      if (!entry.isFile()) continue;
      const content = await fs.readFile(abs);
      hash.update(`${relName}\0`);
      hash.update(createHash("sha256").update(content).digest("hex"));
      hash.update("\n");
    }
  };
  await walk(dir, "");
  return hash.digest("hex");
}

/** 极简 front-matter 标量读取（仅 id/name/version/description，供安装记录使用）。 */
function readSkillScalars(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return out;
  for (const line of match[1].split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][\w-]*)\s*:\s*(.+?)\s*$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    if (!["id", "name", "version", "description"].includes(key)) continue;
    out[key] = m[2].replace(/^["']|["']$/g, "").trim();
  }
  return out;
}

/* ---------------- 索引逐条校验（N2） ---------------- */

/**
 * 逐条校验索引条目：任意一条失败只记 errors，不影响其它条目。
 * @param rawItems 索引里的 items 数组（未知形态）
 * @param baseDir  索引所在目录，用于 entry 越界判定
 */
export function validateIndexEntries(
  rawItems: unknown[],
  baseDir: string,
): { items: MarketItem[]; errors: MarketItemError[] } {
  const items: MarketItem[] = [];
  const errors: MarketItemError[] = [];
  const seen = new Set<string>();

  rawItems.forEach((raw, index) => {
    const fallbackId = `#${index}`;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push({ itemId: fallbackId, code: "index_invalid", message: `第 ${index} 条不是对象` });
      return;
    }
    const obj = raw as Record<string, unknown>;
    const rawId = typeof obj.id === "string" ? obj.id.trim() : "";
    const itemId = rawId || fallbackId;
    const local: MarketItemError[] = [];

    // ① id
    if (!rawId || !MARKET_ID_RE.test(rawId)) {
      local.push({
        itemId,
        code: "invalid_id",
        message: `id 非法（需匹配 ${MARKET_ID_RE.source}）`,
      });
    } else if (seen.has(rawId)) {
      local.push({ itemId, code: "duplicate_id", message: `id 重复：${rawId}` });
    }

    // ② type
    const type = typeof obj.type === "string" ? obj.type : "";
    if (!ITEM_TYPES.has(type)) {
      local.push({ itemId, code: "invalid_type", message: `type 必须是 plugin/skill/mcp：${type || "(空)"}` });
    }

    // ③ version
    const version = typeof obj.version === "string" ? obj.version.trim() : "";
    if (!version) local.push({ itemId, code: "empty_version", message: "version 不能为空" });

    // ④ source
    const sourceRaw = (obj.source ?? {}) as Record<string, unknown>;
    const kind = typeof sourceRaw.kind === "string" ? sourceRaw.kind : "";
    const sourcePath = typeof sourceRaw.path === "string" ? sourceRaw.path.trim() : "";
    const sourceUrl = typeof sourceRaw.url === "string" ? sourceRaw.url.trim() : "";
    if (!SOURCE_KINDS.has(kind)) {
      local.push({ itemId, code: "invalid_source", message: `source.kind 非法：${kind || "(空)"}` });
    } else if (kind === "git" && !sourceUrl) {
      local.push({ itemId, code: "invalid_source", message: "source.kind=git 时必须提供 url" });
    } else if (kind === "local-dir" && !sourcePath) {
      local.push({ itemId, code: "invalid_source", message: "source.kind=local-dir 时必须提供 path" });
    } else if (kind === "http" && !sourceUrl) {
      local.push({ itemId, code: "invalid_source", message: "source.kind=http 时必须提供 url" });
    } else if (kind === "http" && sourceUrl && !isAllowedHttpUrl(sourceUrl)) {
      local.push({
        itemId,
        code: "invalid_source",
        message: "资料库地址必须是 HTTPS（本机 localhost 除外）",
      });
    }

    // ⑤ entry 越界
    const entry = typeof obj.entry === "string" ? obj.entry.trim() : "";
    if (entry) {
      if (path.isAbsolute(entry) || entry.includes("..")) {
        local.push({ itemId, code: "entry_escape", message: `entry 不得为绝对路径或包含 ..：${entry}` });
      } else if (!isInside(baseDir, path.resolve(baseDir, entry))) {
        local.push({ itemId, code: "entry_escape", message: `entry 越界：${entry}` });
      }
    }

    // ⑥ permissions.env（D6）
    const envError = validatePermissionsEnv(obj.permissions);
    if (envError) local.push({ itemId, ...envError });

    if (local.length > 0) {
      errors.push(...local);
      return; // 该条不入 items（半成品条目不允许出现在列表里）
    }
    if (rawId) seen.add(rawId);

    const permissions = normalizePermissions(obj.permissions);
    items.push({
      id: rawId,
      name: typeof obj.name === "string" && obj.name.trim() ? obj.name.trim() : rawId,
      type: type as MarketItemType,
      version,
      description: typeof obj.description === "string" ? obj.description : "",
      ...(typeof obj.author === "string" && obj.author ? { author: obj.author } : {}),
      ...(Array.isArray(obj.tags)
        ? { tags: obj.tags.filter((t): t is string => typeof t === "string") }
        : {}),
      source: {
        kind: kind as MarketSourceKind,
        ...(sourcePath ? { path: sourcePath } : {}),
        ...(sourceUrl ? { url: sourceUrl } : {}),
        ...(typeof sourceRaw.ref === "string" && sourceRaw.ref ? { ref: sourceRaw.ref } : {}),
      },
      ...(entry ? { entry } : {}),
      ...(typeof obj.minAppVersion === "string" && obj.minAppVersion
        ? { minAppVersion: obj.minAppVersion }
        : {}),
      ...(permissions ? { permissions } : {}),
      ...(typeof obj.checksum === "string" && obj.checksum ? { checksum: obj.checksum } : {}),
    });
  });

  return { items, errors };
}

/** D6：permissions.env 只允许键名数组，或值形如 ${ENV:NAME} 的对象。 */
function validatePermissionsEnv(raw: unknown): MarketError | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const env = (raw as Record<string, unknown>).env;
  if (env === undefined || env === null) return undefined;
  if (Array.isArray(env)) {
    for (const key of env) {
      if (typeof key !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        return errCode("env_plaintext_in_index", `permissions.env 只允许键名，出现非键名项：${String(key)}`);
      }
    }
    return undefined;
  }
  if (typeof env === "object") {
    for (const [key, value] of Object.entries(env as Record<string, unknown>)) {
      if (typeof value !== "string" || !ENV_REF_RE.test(value)) {
        return errCode(
          "env_plaintext_in_index",
          `permissions.env.${key} 必须是 \${ENV:NAME} 引用，禁止明文`,
        );
      }
    }
    return undefined;
  }
  return errCode("env_plaintext_in_index", "permissions.env 必须是键名数组或 ${ENV:NAME} 对象");
}

function normalizePermissions(raw: unknown): MarketPermissions | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: MarketPermissions = {};
  if (Array.isArray(obj.tools)) {
    out.tools = obj.tools.filter((t): t is string => typeof t === "string");
  }
  if (typeof obj.network === "boolean") out.network = obj.network;
  if (Array.isArray(obj.env)) {
    out.env = obj.env.filter((t): t is string => typeof t === "string");
  } else if (obj.env && typeof obj.env === "object") {
    // 对象形态：对外只暴露键名（值本来就只能是引用，这里再收敛一次）。
    out.env = Object.keys(obj.env as Record<string, unknown>);
  }
  return Object.keys(out).length ? out : undefined;
}

/* ---------------- MarketStore ---------------- */

export class MarketStore {
  private installed: InstalledState = { schemaVersion: 1, items: [] };
  private initPromise?: Promise<void>;
  private readonly dataDir: string;
  private readonly itemsDir: string;
  private readonly indexPath: string;
  private readonly installedPath: string;
  private readonly cachePath: string;
  private readonly metaPath: string;
  private readonly mcpConfigPath: string;
  private readonly plugins: PluginHost;
  private readonly reloadMcp: () => Promise<void>;
  /** 技能注册表刷新钩子：由 T03 在 routes/skill.ts 里通过 setSkillReloader 注入。 */
  private reloadSkills: () => Promise<void> | void;
  private readonly fetchImpl?: typeof fetch;
  private readonly workspaceIndexPath?: () => string | undefined;
  private readonly adapters: Record<MarketItemType, InstallerAdapter>;
  /** 串行化写操作，避免并发写坏 installed.json（R7）。 */
  private writeChain: Promise<unknown> = Promise.resolve();

  constructor(opts: MarketStoreOptions) {
    this.dataDir = opts.dataDir;
    this.itemsDir = marketItemsDir(opts.dataDir);
    this.indexPath = marketIndexPath(opts.dataDir);
    this.installedPath = marketInstalledPath(opts.dataDir);
    this.cachePath = path.join(path.dirname(this.indexPath), FILE_MARKET_CACHE);
    this.metaPath = path.join(path.dirname(this.indexPath), FILE_MARKET_META);
    this.mcpConfigPath = path.join(opts.dataDir, MCP_CONFIG_JSON);
    this.plugins = opts.plugins;
    this.reloadMcp = opts.reloadMcp;
    this.reloadSkills = opts.reloadSkills ?? (() => {});
    this.fetchImpl = opts.fetchImpl;
    this.workspaceIndexPath = opts.workspaceIndexPath;
    this.adapters = {
      plugin: opts.adapters?.plugin ?? this.createPluginAdapter(),
      skill: opts.adapters?.skill ?? this.createSkillAdapter(),
      mcp: opts.adapters?.mcp ?? this.createMcpAdapter(),
    };
  }

  /* ---------- 生命周期 ---------- */

  /** 读安装态 + 一次性迁移旧 plugins.json（幂等）。 */
  init(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.doInit();
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const raw = await readJsonSafe<InstalledState>(this.installedPath);
    this.installed = this.normalizeInstalled(raw);
    // 注意：这里**不**创建 market/ 目录、也不写空 installed.json。
    // 只有真正安装/迁移时才落盘，避免只读场景（普通对话）在数据目录留下空文件。
    await this.migrateLegacyPluginsJson();
  }

  private normalizeInstalled(raw: InstalledState | undefined): InstalledState {
    if (!raw || !Array.isArray(raw.items)) return { schemaVersion: 1, items: [] };
    const items: InstalledItem[] = [];
    for (const item of raw.items) {
      if (!item || typeof item !== "object") continue;
      const rec = item as InstalledItem;
      if (typeof rec.id !== "string" || !rec.id) continue;
      if (!ITEM_TYPES.has(String(rec.type))) continue;
      items.push({
        id: rec.id,
        type: rec.type,
        version: typeof rec.version === "string" ? rec.version : "0.0.0",
        path: typeof rec.path === "string" ? rec.path : toPosix(path.join("market", "items", rec.id)),
        source: rec.source && typeof rec.source === "object" ? rec.source : { kind: "local-dir" },
        installedAt: typeof rec.installedAt === "string" ? rec.installedAt : nowIso(),
        enabled: rec.enabled === true,
        ...(typeof rec.checksum === "string" ? { checksum: rec.checksum } : {}),
        ...(rec.error === null || typeof rec.error === "string" ? { error: rec.error } : {}),
      });
    }
    return { schemaVersion: 1, items };
  }

  /**
   * D1：把旧 plugins.json 的启用态灌入 installed.json，然后重命名为 .bak。
   * 平铺插件会补建 installed 记录，否则迁移后它们的启用态会丢失。
   */
  private async migrateLegacyPluginsJson(): Promise<void> {
    const legacyFile = path.join(this.dataDir, LEGACY_PLUGINS_JSON);
    if (!(await pathExists(legacyFile))) return;
    const legacy = await readJsonSafe<{ enabled?: unknown }>(legacyFile);
    const enabledIds = new Set<string>(
      Array.isArray(legacy?.enabled)
        ? (legacy!.enabled as unknown[]).filter((x): x is string => typeof x === "string")
        : [],
    );
    const flatDir = path.join(this.dataDir, "plugins");
    let files: string[] = [];
    try {
      files = (await fs.readdir(flatDir)).filter((f) => /\.(mjs|js)$/i.test(f));
    } catch {
      files = [];
    }
    let migrated = 0;
    for (const file of files) {
      const id = path.basename(file).replace(/\.(mjs|js)$/i, "");
      if (this.getInstalled(id)) continue;
      this.installed.items.push({
        id,
        type: "plugin",
        version: "0.0.0",
        path: toPosix(path.join("plugins", file)),
        source: { kind: "local-dir", path: toPosix(path.join("plugins", file)) },
        installedAt: nowIso(),
        enabled: enabledIds.has(id),
        error: null,
      });
      migrated++;
    }
    if (migrated > 0) await this.persist();
    const backup = path.join(this.dataDir, MIGRATED_PLUGINS_JSON);
    await fs.rm(backup, { force: true }).catch(() => {});
    await fs.rename(legacyFile, backup).catch(() => {});
  }

  /** D1：把本 store 挂成 PluginHost 的启用态来源（同步，供路由工厂调用）。 */
  attachTo(host: PluginHost): void {
    host.attachStateSource({
      isEnabled: (id: string) => this.isEnabled(id),
      setEnabled: (id: string, enabled: boolean) => this.setPluginEnabled(id, enabled),
      ready: () => this.init(),
    });
  }

  /**
   * 技能注册表刷新钩子（T03 用）：技能安装/卸载/启停后需要 rescans。
   * 由 routes/skill.ts 通过 getSharedMarketStore()?.setSkillReloader(registry.reload) 注入。
   */
  setSkillReloader(fn: () => Promise<void> | void): void {
    this.reloadSkills = fn;
  }

  /* ---------- 安装态读写 ---------- */

  getInstalled(id: string): InstalledItem | undefined {
    return this.installed.items.find((item) => item.id === id);
  }

  listInstalled(): InstalledItem[] {
    return [...this.installed.items];
  }

  /** D1：PluginStateSource 实现。 */
  isEnabled(id: string): boolean {
    return this.getInstalled(id)?.enabled === true;
  }

  /** D1：PluginHost 回写启用态（只落盘，不做运行时启停，避免与 applyEnabled 回环）。 */
  async setPluginEnabled(id: string, enabled: boolean): Promise<void> {
    await this.init();
    const record = this.getInstalled(id);
    if (!record) return;
    record.enabled = enabled;
    await this.persist();
  }

  private persist(): Promise<void> {
    const snapshot: InstalledState = {
      schemaVersion: 1,
      items: this.installed.items.map((item) => ({ ...item })),
    };
    this.writeChain = this.writeChain.then(
      () => writeJsonAtomic(this.installedPath, snapshot),
      () => writeJsonAtomic(this.installedPath, snapshot),
    );
    return this.writeChain.then(
      () => undefined,
      () => undefined,
    );
  }

  /* ---------- 索引（D2） ---------- */

  /** D2：工作区索引 > 数据目录索引 > 空索引。工作区索引只读、不落副本。 */
  async resolveIndex(): Promise<{ kind: "workspace" | "data" | "empty"; path?: string }> {
    const workspace = this.workspaceIndexPath?.();
    if (workspace && (await pathExists(workspace))) return { kind: "workspace", path: workspace };
    if (await pathExists(this.indexPath)) return { kind: "data", path: this.indexPath };
    return { kind: "empty" };
  }

  private async readMeta(): Promise<MarketIndexMeta> {
    return (await readJsonSafe<MarketIndexMeta>(this.metaPath)) ?? {};
  }

  private async writeMeta(meta: MarketIndexMeta): Promise<void> {
    await writeJsonAtomic(this.metaPath, meta);
  }

  /** 加载并逐条校验索引；永不抛错（N2）。 */
  async loadIndex(): Promise<{
    items: MarketItem[];
    errors: MarketItemError[];
    source: { kind: "workspace" | "data" | "empty"; path?: string };
    stale: boolean;
    lastSyncAt?: string;
  }> {
    const meta = await this.readMeta();
    const source = await this.resolveIndex();
    const base = {
      stale: meta.stale === true,
      ...(meta.lastSyncAt ? { lastSyncAt: meta.lastSyncAt } : {}),
    };
    if (source.kind === "empty" || !source.path) {
      return { items: [], errors: [], source: { kind: "empty" }, ...base };
    }
    const parsed = await readJsonSafe<unknown>(source.path);
    const sourceView = { kind: source.kind, path: source.path };
    if (parsed === undefined) {
      return {
        items: [],
        errors: [{ itemId: "#index", code: "index_invalid", message: `索引无法解析：${source.path}` }],
        source: sourceView,
        ...base,
      };
    }
    const rawItems = (parsed as MarketIndex)?.items;
    if (!Array.isArray(rawItems)) {
      return {
        items: [],
        errors: [{ itemId: "#index", code: "index_invalid", message: "索引缺少 items 数组" }],
        source: sourceView,
        ...base,
      };
    }
    const { items, errors } = validateIndexEntries(rawItems, path.dirname(source.path));
    return { items, errors, source: sourceView, ...base };
  }

  /* ---------- market/list ---------- */

  async list(params: MarketListParams = {}): Promise<MarketListResult> {
    await this.init();
    const index = await this.loadIndex();
    const merged = new Map<string, MarketListResult["items"][number]>();

    for (const item of index.items) {
      merged.set(item.id, { ...item, installed: false, status: "index" });
    }
    for (const record of this.installed.items) {
      const existing = merged.get(record.id);
      const broken = typeof record.error === "string" && record.error.length > 0;
      if (existing) {
        merged.set(record.id, {
          ...existing,
          installed: true,
          installedVersion: record.version,
          enabled: record.enabled,
          status: broken ? "broken" : "both",
          ...(broken ? { error: record.error as string } : {}),
        });
        continue;
      }
      // 索引里已删除但本机还装着的条目：仍要能被管理（status=installed）。
      merged.set(record.id, {
        id: record.id,
        name: record.id,
        type: record.type,
        version: record.version,
        description: "",
        source: record.source,
        installed: true,
        installedVersion: record.version,
        enabled: record.enabled,
        status: broken ? "broken" : "installed",
        ...(broken ? { error: record.error as string } : {}),
      });
    }

    let items = [...merged.values()];
    if (params.type) items = items.filter((item) => item.type === params.type);
    const query = (params.query ?? "").trim().toLowerCase();
    if (query) {
      items = items.filter((item) =>
        [item.id, item.name, item.description, ...(item.tags ?? [])]
          .join(" ")
          .toLowerCase()
          .includes(query),
      );
    }
    return {
      items,
      errors: index.errors,
      source: index.source,
      stale: index.stale,
      ...(index.lastSyncAt ? { lastSyncAt: index.lastSyncAt } : {}),
    };
  }

  /* ---------- market/validate ---------- */

  /** 只读诊断：支持目录（含 index.json/market.json）、单个条目目录、索引文件。 */
  async validate(target: string): Promise<MarketValidateReport> {
    const abs = path.resolve(target);
    const stat = await fs.stat(abs).catch(() => undefined);
    if (!stat) {
      return {
        ok: false,
        items: [],
        errors: [{ itemId: "#path", code: "index_missing", message: `路径不存在：${abs}` }],
        summary: { ok: 0, failed: 1 },
      };
    }
    // ① 单个条目目录（作者自检单条）
    if (stat.isDirectory()) {
      const read = await this.readItemFromDir(abs);
      if (!("error" in read)) {
        const { items, errors } = validateIndexEntries([read.item], path.dirname(abs));
        return { ok: errors.length === 0, items, errors, summary: summarizeValidate(items, errors) };
      }
    }
    // ② 索引文件（目录内自动找 market.json / index.json）
    let indexFile = abs;
    if (stat.isDirectory()) {
      indexFile = "";
      for (const candidate of INDEX_CANDIDATES) {
        const full = path.join(abs, candidate);
        if (await pathExists(full)) {
          indexFile = full;
          break;
        }
      }
      if (!indexFile) {
        return {
          ok: false,
          items: [],
          errors: [
            {
              itemId: "#index",
              code: "index_missing",
              message: `目录中未找到索引文件（${INDEX_CANDIDATES.join(" / ")}）`,
            },
          ],
          summary: { ok: 0, failed: 1 },
        };
      }
    }
    const parsed = await readJsonSafe<unknown>(indexFile);
    if (parsed === undefined) {
      return {
        ok: false,
        items: [],
        errors: [{ itemId: "#index", code: "index_invalid", message: `索引无法解析：${indexFile}` }],
        summary: { ok: 0, failed: 1 },
      };
    }
    const rawItems = (parsed as MarketIndex)?.items;
    if (!Array.isArray(rawItems)) {
      return {
        ok: false,
        items: [],
        errors: [{ itemId: "#index", code: "index_invalid", message: "索引缺少 items 数组" }],
        summary: { ok: 0, failed: 1 },
      };
    }
    const { items, errors } = validateIndexEntries(rawItems, path.dirname(indexFile));
    return { ok: errors.length === 0, items, errors, summary: summarizeValidate(items, errors) };
  }

  /* ---------- market/install（N4 两阶段 + 零变更） ---------- */

  async install(params: MarketInstallParams): Promise<MarketInstallResult> {
    await this.init();

    // 1) 解析来源（D3-U3：path 优先，其次索引里的 local-dir）
    const resolved = await this.resolveInstallSource(params);
    if ("error" in resolved) return { ok: false, error: resolved.error };
    const { item, sourceDir, manifest, tempDir: remoteDir } = resolved;

    // 2) 条目级校验（env / entry 越界 / id / type / version）
    const itemErrors = validateIndexEntries([item], sourceDir);
    if (itemErrors.errors.length > 0) {
      if (remoteDir) await fs.rm(remoteDir, { recursive: true, force: true }).catch(() => {});
      const first = itemErrors.errors[0];
      return { ok: false, error: { code: first.code, message: first.message } };
    }

    // 3) 版本冲突（同版本一律拒绝；异版本需 force）
    const existing = this.getInstalled(item.id);
    if (existing && (existing.version === item.version || params.force !== true)) {
      if (remoteDir) await fs.rm(remoteDir, { recursive: true, force: true }).catch(() => {});
      return {
        ok: false,
        error: errCode(
          "version_conflict",
          existing.version === item.version
            ? `已安装同版本 ${item.id}@${existing.version}`
            : `已安装 ${item.id}@${existing.version}，覆盖需 force`,
        ),
      };
    }

    // 4) 两阶段落位
    const targetDir = path.join(this.itemsDir, item.id);
    const tmpDir = path.join(this.itemsDir, `${TMP_PREFIX}${item.id}-${process.pid}`);
    const record: InstalledItem = {
      id: item.id,
      type: item.type,
      version: item.version,
      path: toPosix(path.relative(this.dataDir, targetDir)),
      source: item.source,
      installedAt: nowIso(),
      // 安装 ≠ 启用（R8：plugin 的 *.mjs 必须在显式启用后才 import）。
      enabled: false,
      error: null,
    };
    let placed = false;
    let backupDir: string | undefined;
    let adapterStarted = false;
    try {
      await ensureDir(this.itemsDir);
      await fs.rm(tmpDir, { recursive: true, force: true });

      // ① 复制 / 生成记录到中间目录
      if (item.type === "mcp") {
        await ensureDir(tmpDir);
        await writeJsonAtomic(
          path.join(tmpDir, MANIFEST_JSON),
          normalizeMcpManifest(item, manifest ?? {}),
        );
      } else {
        await copyTree(sourceDir, tmpDir);
      }
      // ② 校验和（索引声明时必验）
      if (item.checksum) {
        const actual = await hashTree(tmpDir);
        if (actual !== item.checksum) {
          throw Object.assign(new Error(`校验和不匹配：期望 ${item.checksum}，实际 ${actual}`), {
            marketError: errCode("checksum_mismatch", "条目内容与索引声明的 checksum 不一致"),
          });
        }
        record.checksum = actual;
      }
      // ③ 入口存在性
      await this.assertEntryExists(item, tmpDir);

      // ④ 原子落位（覆盖安装先备份旧目录）
      if (await pathExists(targetDir)) {
        backupDir = `${targetDir}.bak-${Date.now()}`;
        await fs.rename(targetDir, backupDir);
      }
      await fs.rename(tmpDir, targetDir);
      placed = true;

      // ⑤ 运行时生效（plugin/skill 只扫描；mcp 写 mcp.json 并重连，默认停用）
      await this.adapters[item.type].install(item, targetDir);
      adapterStarted = true;

      // ⑥ 最后一步：写 installed.json（失败即回滚）
      this.installed.items = this.installed.items.filter((it) => it.id !== item.id);
      this.installed.items.push(record);
      await this.persist();

      // ⑦ 安装后自检（P1-4，可选）
      let selfCheck: { ok: boolean; message?: string } | undefined;
      const adapter = this.adapters[item.type];
      if (adapter.selfCheck) {
        try {
          selfCheck = await adapter.selfCheck(record);
        } catch (err) {
          selfCheck = { ok: false, message: (err as Error).message };
        }
      }
      if (backupDir) await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
      return {
        ok: true,
        item: record,
        ...(selfCheck ? { selfCheck } : {}),
        // R2：mcp 重连会清空旧会话，提示客户端开新会话。
        ...(item.type === "mcp" ? { requiresNewSession: true } : {}),
      };
    } catch (err) {
      // 零变更回滚：运行时 → 目录 → installed.json
      await this.rollbackInstall({
        record,
        targetDir,
        tmpDir,
        placed,
        backupDir,
        adapterStarted,
      });
      const marketError = (err as { marketError?: MarketError }).marketError;
      return {
        ok: false,
        error: marketError ?? errCode("io_error", (err as Error).message),
      };
    } finally {
      if (remoteDir) await fs.rm(remoteDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async rollbackInstall(state: {
    record: InstalledItem;
    targetDir: string;
    tmpDir: string;
    placed: boolean;
    backupDir?: string;
    adapterStarted: boolean;
  }): Promise<void> {
    if (state.adapterStarted) {
      try {
        await this.adapters[state.record.type].remove(state.record);
      } catch {
        /* 回滚尽力而为 */
      }
    }
    await fs.rm(state.tmpDir, { recursive: true, force: true }).catch(() => {});
    if (state.placed) {
      await fs.rm(state.targetDir, { recursive: true, force: true }).catch(() => {});
    }
    if (state.backupDir) {
      await fs.rename(state.backupDir, state.targetDir).catch(() => {});
    }
    this.installed.items = this.installed.items.filter((it) => it.id !== state.record.id);
    try {
      await this.plugins.reload();
    } catch {
      /* 忽略 */
    }
    await this.persist();
  }

  /**
   * 下载 http 条目包并展开到临时目录。
   * 条目包格式：{ "files": { "SKILL.md": "...", "manifest.json": "..." } }
   * 只接受 skill / mcp；plugin 需要执行代码，不走远程安装。
   */
  private async materializeHttpItem(
    entry: MarketItem,
  ): Promise<{ dir: string; manifest?: Record<string, unknown> } | { error: MarketError }> {
    if (entry.type === "plugin") {
      return { error: errCode("unsupported_type", "远程资料库暂不支持 plugin 条目") };
    }
    const url = entry.source.url ?? "";
    if (!isAllowedHttpUrl(url)) {
      return { error: errCode("invalid_source", "资料库地址必须是 HTTPS（本机 localhost 除外）") };
    }
    const doFetch = this.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
    if (!doFetch) return { error: errCode("io_error", "当前运行时不支持 fetch") };

    let dir = "";
    try {
      const response = await doFetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(HTTP_INSTALL_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > HTTP_BUNDLE_MAX_BYTES) {
        throw new Error(`条目包超过 ${HTTP_BUNDLE_MAX_BYTES / 1024}KB 限制`);
      }
      const parsed = JSON.parse(text) as { files?: unknown };
      const files = parsed?.files;
      if (!files || typeof files !== "object" || Array.isArray(files)) {
        throw new Error("条目包缺少 files 对象");
      }
      const entries = Object.entries(files as Record<string, unknown>);
      if (entries.length === 0 || entries.length > HTTP_BUNDLE_MAX_FILES) {
        throw new Error(`条目包文件数需在 1-${HTTP_BUNDLE_MAX_FILES} 之间`);
      }

      await ensureDir(this.itemsDir);
      dir = await fs.mkdtemp(path.join(this.itemsDir, `${TMP_PREFIX}http-`));
      let manifest: Record<string, unknown> | undefined;
      for (const [rawName, rawContent] of entries) {
        if (typeof rawContent !== "string") throw new Error(`文件内容必须是字符串：${rawName}`);
        const rel = rawName.replace(/\\/g, "/");
        if (!isSafeRelativePath(rel)) throw new Error(`条目包路径非法：${rawName}`);
        const dest = path.resolve(dir, rel);
        if (!isInside(dir, dest)) throw new Error(`条目包路径越界：${rawName}`);
        await ensureDir(path.dirname(dest));
        await fs.writeFile(dest, rawContent, "utf8");
        if (rel === MANIFEST_JSON) {
          const rawManifest = JSON.parse(rawContent) as unknown;
          if (!rawManifest || typeof rawManifest !== "object" || Array.isArray(rawManifest)) {
            throw new Error("manifest.json 必须是对象");
          }
          manifest = rawManifest as Record<string, unknown>;
        }
      }

      const required = entry.type === "skill" ? SKILL_MD : MANIFEST_JSON;
      if (!(await pathExists(path.join(dir, required)))) throw new Error(`条目包缺少 ${required}`);
      if (entry.type === "mcp") {
        const server = (manifest?.server ?? {}) as Record<string, unknown>;
        if (typeof server.command !== "string" || !server.command) {
          throw new Error("manifest.server.command 缺失");
        }
      }
      return { dir, ...(manifest ? { manifest } : {}) };
    } catch (err) {
      if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      return { error: errCode("io_error", `下载资料库条目失败：${(err as Error).message}`) };
    }
  }

  /** 解析安装来源：path（绝对/相对 cwd）优先，其次索引 id → local-dir / http。 */
  private async resolveInstallSource(
    params: MarketInstallParams,
  ): Promise<
    | { item: MarketItem; sourceDir: string; manifest?: Record<string, unknown>; tempDir?: string }
    | { error: MarketError }
  > {
    const wantedId = typeof params.id === "string" ? params.id.trim() : "";
    const wantedPath = typeof params.path === "string" ? params.path.trim() : "";
    if (wantedPath) {
      const dir = path.resolve(wantedPath);
      if (!(await pathExists(dir))) {
        return { error: errCode("source_missing", `源目录不存在：${dir}`) };
      }
      const read = await this.readItemFromDir(dir);
      if ("error" in read) return { error: read.error };
      return { item: read.item, sourceDir: dir, ...(read.manifest ? { manifest: read.manifest } : {}) };
    }
    if (!wantedId) {
      return { error: errCode("invalid_params", "安装需要 path（本地目录）或 id（索引条目）") };
    }
    const index = await this.loadIndex();
    const entry = index.items.find((item) => item.id === wantedId);
    if (!entry) {
      return { error: errCode("source_missing", `索引中找不到条目：${wantedId}`) };
    }
    if (entry.source.kind === "http") {
      const bundle = await this.materializeHttpItem(entry);
      if ("error" in bundle) return bundle;
      return {
        item: { ...entry, source: { ...entry.source } },
        sourceDir: bundle.dir,
        ...(bundle.manifest ? { manifest: bundle.manifest } : {}),
        tempDir: bundle.dir,
      };
    }
    if (entry.source.kind !== "local-dir" || !entry.source.path) {
      return {
        error: errCode(
          "invalid_source",
          `当前仅支持 local-dir / http 源安装（${wantedId} 为 ${entry.source.kind}）`,
        ),
      };
    }
    const base = index.source.path ? path.dirname(index.source.path) : process.cwd();
    const dir = path.resolve(base, entry.source.path);
    if (!(await pathExists(dir))) {
      return { error: errCode("source_missing", `索引声明的源目录不存在：${dir}`) };
    }
    const read = await this.readItemFromDir(dir);
    if ("error" in read) return { error: read.error };
    // 索引元信息优先（名称/描述/版本以索引为准），来源与入口以实际目录为准。
    return {
      item: {
        ...read.item,
        ...entry,
        source: { ...entry.source },
        ...(read.item.entry ? { entry: read.item.entry } : {}),
      },
      sourceDir: dir,
      ...(read.manifest ? { manifest: read.manifest } : {}),
    };
  }

  /** 从条目目录读取 manifest：manifest.json（plugin/mcp）或 SKILL.md（skill）。 */
  private async readItemFromDir(
    dir: string,
  ): Promise<{ item: MarketItem; manifest?: Record<string, unknown> } | { error: MarketError }> {
    const manifestFile = path.join(dir, MANIFEST_JSON);
    const manifest = await readJsonSafe<Record<string, unknown>>(manifestFile);
    if (manifest) {
      const type = typeof manifest.type === "string" ? manifest.type : "";
      if (!ITEM_TYPES.has(type)) {
        return { error: errCode("invalid_type", `manifest.type 非法：${type || "(空)"}`) };
      }
      const id =
        (typeof manifest.id === "string" && manifest.id.trim()) || path.basename(dir);
      const item: MarketItem = {
        id,
        name: typeof manifest.name === "string" && manifest.name ? manifest.name : id,
        type: type as MarketItemType,
        version: typeof manifest.version === "string" ? manifest.version.trim() : "",
        description: typeof manifest.description === "string" ? manifest.description : "",
        source: { kind: "local-dir", path: "." },
        ...(typeof manifest.entry === "string" && manifest.entry
          ? { entry: manifest.entry }
          : type === "plugin"
            ? { entry: "index.mjs" }
            : {}),
        ...(manifest.permissions && typeof manifest.permissions === "object"
          ? (() => {
              const permissions = normalizePermissions(manifest.permissions);
              return permissions ? { permissions } : {};
            })()
          : {}),
        ...(typeof manifest.checksum === "string" && manifest.checksum
          ? { checksum: manifest.checksum }
          : {}),
      };
      if (item.type === "mcp") {
        const server = (manifest.server ?? {}) as Record<string, unknown>;
        if (!server || typeof server !== "object" || typeof server.command !== "string" || !server.command) {
          return { error: errCode("manifest_missing", "mcp 条目的 manifest.server.command 缺失") };
        }
      }
      return { item, manifest };
    }

    const skillFile = path.join(dir, SKILL_MD);
    if (await pathExists(skillFile)) {
      let text = "";
      try {
        text = await fs.readFile(skillFile, "utf8");
      } catch (err) {
        return { error: errCode("io_error", `读取 SKILL.md 失败：${(err as Error).message}`) };
      }
      const scalars = readSkillScalars(text);
      const id = scalars.id || path.basename(dir);
      return {
        item: {
          id,
          name: scalars.name || id,
          type: "skill",
          version: scalars.version || "0.0.0",
          description: scalars.description || "",
          source: { kind: "local-dir", path: "." },
          entry: SKILL_MD,
        },
      };
    }

    return {
      error: errCode("manifest_missing", `条目目录缺少 ${MANIFEST_JSON} 或 ${SKILL_MD}：${dir}`),
    };
  }

  /** 按类型校验入口文件是否真的落在条目目录里。 */
  private async assertEntryExists(item: MarketItem, dir: string): Promise<void> {
    const entry = item.entry ?? (item.type === "plugin" ? "index.mjs" : item.type === "skill" ? SKILL_MD : MANIFEST_JSON);
    if (path.isAbsolute(entry) || entry.includes("..")) {
      throw Object.assign(new Error(`entry 越界：${entry}`), {
        marketError: errCode("entry_escape", `entry 不得为绝对路径或包含 ..：${entry}`),
      });
    }
    const full = path.resolve(dir, entry);
    if (!isInside(dir, full)) {
      throw Object.assign(new Error(`entry 越界：${entry}`), {
        marketError: errCode("entry_escape", `entry 越界：${entry}`),
      });
    }
    if (!(await pathExists(full))) {
      throw Object.assign(new Error(`入口文件缺失：${entry}`), {
        marketError: errCode("entry_missing", `入口文件缺失：${entry}`),
      });
    }
  }

  /* ---------- market/remove ---------- */

  async remove(id: string): Promise<{ ok: boolean; error?: MarketItemError }> {
    await this.init();
    const record = this.getInstalled(id);
    if (!record) {
      return { ok: false, error: { itemId: id, code: "invalid_id", message: `未安装：${id}` } };
    }
    try {
      await this.adapters[record.type].remove(record);
    } catch (err) {
      return {
        ok: false,
        error: { itemId: id, code: "io_error", message: `运行时清理失败：${(err as Error).message}` },
      };
    }
    const target = path.resolve(this.dataDir, record.path);
    await fs.rm(target, { recursive: true, force: true }).catch(() => {});
    this.installed.items = this.installed.items.filter((item) => item.id !== id);
    await this.persist();
    return { ok: true };
  }

  /* ---------- market/set（D1） ---------- */

  async setEnabled(id: string, enabled: boolean): Promise<{ ok: boolean; error?: MarketItemError }> {
    await this.init();
    const record = this.getInstalled(id);
    if (!record) {
      return { ok: false, error: { itemId: id, code: "invalid_id", message: `未安装：${id}` } };
    }
    try {
      await this.adapters[record.type].setEnabled(record, enabled);
    } catch (err) {
      return {
        ok: false,
        error: { itemId: id, code: "io_error", message: `启停失败：${(err as Error).message}` },
      };
    }
    record.enabled = enabled;
    record.error = null;
    await this.persist();
    return { ok: true };
  }

  /* ---------- market/sync（P1-1） ---------- */

  async sync(params: MarketSyncParams = {}): Promise<MarketSyncResult> {
    await this.init();
    const meta = await this.readMeta();
    const url = (params.url ?? meta.sourceUrl ?? "").trim();
    if (!url) {
      await this.writeMeta({ ...meta, stale: true });
      return {
        ok: false,
        stale: true,
        ...(meta.lastSyncAt ? { lastSyncAt: meta.lastSyncAt } : {}),
        error: errCode("index_missing", "未配置远程索引地址（params.url 或上次同步的 sourceUrl）"),
      };
    }
    const doFetch = this.fetchImpl ?? (typeof fetch === "function" ? fetch : undefined);
    if (!doFetch) {
      return {
        ok: false,
        stale: true,
        ...(meta.lastSyncAt ? { lastSyncAt: meta.lastSyncAt } : {}),
        error: errCode("io_error", "当前运行时不支持 fetch"),
      };
    }
    const timeoutMs = clamp(params.timeoutMs ?? DEFAULT_SYNC_TIMEOUT_MS, 500, 30_000);
    try {
      const response = await doFetch(url, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new Error("返回内容不是合法 JSON");
      }
      const rawItems = (parsed as MarketIndex)?.items;
      if (!Array.isArray(rawItems)) throw new Error("返回索引缺少 items 数组");
      const { items } = validateIndexEntries(rawItems, path.dirname(url));
      // 只落校验通过的条目：避免把非法/明文 env 条目写进本地权威索引（D6）。
      const index: MarketIndex = {
        schemaVersion: 1,
        ...(typeof (parsed as MarketIndex).name === "string" ? { name: (parsed as MarketIndex).name } : {}),
        updatedAt: nowIso(),
        items,
      };
      await writeJsonAtomic(this.indexPath, index);
      await writeJsonAtomic(this.cachePath, index);
      const lastSyncAt = nowIso();
      await this.writeMeta({
        sourceUrl: url,
        lastSyncAt,
        ...(response.headers?.get?.("etag") ? { etag: String(response.headers.get("etag")) } : {}),
        // stale 只描述「远程是否可达」：本次拿到并落库成功即 false（坏条目已丢弃，见 imported）。
        stale: false,
      });
      // 注意：绝不动 installed.json（同步失败/成功都不影响本机安装态）。
      // 坏条目已被丢弃，`imported` 即落库条数（与远程条数之差就是被丢弃的数量）。
      return { ok: true, lastSyncAt, stale: false, imported: items.length };
    } catch (err) {
      // 优雅降级：保留既有 index.json / installed.json，只把 meta 标成 stale。
      await this.writeMeta({ ...meta, sourceUrl: url, stale: true }).catch(() => {});
      return {
        ok: false,
        stale: true,
        ...(meta.lastSyncAt ? { lastSyncAt: meta.lastSyncAt } : {}),
        error: errCode("io_error", (err as Error).message),
      };
    }
  }

  /* ---------- 三类适配器 ---------- */

  private createPluginAdapter(): InstallerAdapter {
    return {
      install: async () => {
        // 落位后让宿主重新扫描（install≠enable：enabled 仍为 false，不会被 import 生效）。
        await this.plugins.reload();
      },
      remove: async (record) => {
        const id = record.id;
        await this.plugins.applyEnabled(id, false).catch(() => {});
        await this.plugins.reload();
      },
      setEnabled: async (record, enabled) => {
        const ok = await this.plugins.applyEnabled(record.id, enabled);
        if (!ok && enabled) throw new Error(`插件启用失败：${record.id}`);
      },
      selfCheck: async (record) => {
        const dir = path.resolve(this.dataDir, record.path);
        const manifest = await readJsonSafe<Record<string, unknown>>(path.join(dir, MANIFEST_JSON));
        const entry = typeof manifest?.entry === "string" && manifest.entry ? manifest.entry : "index.mjs";
        const probe = await probePluginEntry(path.join(dir, entry));
        if (!probe.ok) return { ok: false, message: probe.error };
        return { ok: true, message: `插件入口可用（${probe.name ?? record.id}）` };
      },
    };
  }

  private createSkillAdapter(): InstallerAdapter {
    return {
      install: async () => {
        await this.reloadSkills();
      },
      remove: async () => {
        await this.reloadSkills();
      },
      setEnabled: async () => {
        // 技能启用态由 installed.json 承载（SkillRegistry 从 MarketStore 读取）。
        await this.reloadSkills();
      },
      selfCheck: async (record) => {
        const dir = path.resolve(this.dataDir, record.path);
        const file = path.join(dir, SKILL_MD);
        if (!(await pathExists(file))) return { ok: false, message: `缺少 ${SKILL_MD}` };
        return { ok: true };
      },
    };
  }

  private createMcpAdapter(): InstallerAdapter {
    return {
      install: async (item, targetDir) => {
        const server = await this.readMcpServerSpec(targetDir);
        if (!server) throw new Error(`${MANIFEST_JSON} 缺少 server 定义`);
        // D6：env 只写 ${ENV:NAME} 引用（原样保留引用，spawn 时才解析），不落明文。
        await addServer(this.mcpConfigPath, server.name, {
          command: server.command,
          args: server.args,
          ...(server.env ? { env: server.env } : {}),
          enabled: false, // install≠enable
        });
        await this.reloadMcp();
      },
      remove: async (record) => {
        const dir = path.resolve(this.dataDir, record.path);
        const server = await this.readMcpServerSpec(dir).catch(() => undefined);
        if (server) await removeServer(this.mcpConfigPath, server.name);
        else await removeServer(this.mcpConfigPath, record.id);
        await this.reloadMcp();
      },
      setEnabled: async (record, enabled) => {
        const dir = path.resolve(this.dataDir, record.path);
        const server = await this.readMcpServerSpec(dir);
        if (!server) throw new Error(`${MANIFEST_JSON} 缺少 server 定义`);
        const found = await setServerEnabled(this.mcpConfigPath, server.name, enabled);
        if (!found) {
          // 配置曾被手工删除：按记录重新补写（保持"启停幂等"）。
          await addServer(this.mcpConfigPath, server.name, {
            command: server.command,
            args: server.args,
            ...(server.env ? { env: server.env } : {}),
            enabled,
          });
        }
        await this.reloadMcp();
      },
      selfCheck: async (record) => {
        const config = await loadMcpConfig(this.mcpConfigPath);
        const dir = path.resolve(this.dataDir, record.path);
        const server = await this.readMcpServerSpec(dir).catch(() => undefined);
        const name = server?.name ?? record.id;
        if (!config.servers[name]) return { ok: false, message: `mcp.json 中缺少 server：${name}` };
        return { ok: true, message: `已登记 server：${name}` };
      },
    };
  }

  /** 读取 mcp 条目 manifest 里的 server 定义（env 值必须为 ${ENV:NAME} 引用或省略）。 */
  private async readMcpServerSpec(
    dir: string,
  ): Promise<{ name: string; command: string; args: string[]; env?: Record<string, string> } | undefined> {
    const manifest = await readJsonSafe<Record<string, unknown>>(path.join(dir, MANIFEST_JSON));
    const server = (manifest?.server ?? undefined) as Record<string, unknown> | undefined;
    if (!server || typeof server !== "object") return undefined;
    const command = typeof server.command === "string" ? server.command : "";
    if (!command) return undefined;
    const name =
      (typeof server.name === "string" && server.name.trim()) ||
      (typeof manifest?.id === "string" ? manifest.id : path.basename(dir));
    const args = Array.isArray(server.args) ? server.args.map(String) : [];
    let env: Record<string, string> | undefined;
    if (server.env && typeof server.env === "object" && !Array.isArray(server.env)) {
      env = {};
      for (const [key, value] of Object.entries(server.env as Record<string, unknown>)) {
        const text = String(value ?? "");
        // D6：明文值不落盘 → 丢弃并改写成引用占位（键保留，值为空引用说明来源缺失）。
        env[key] = ENV_REF_RE.test(text) ? text : `\${ENV:${key.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()}}`;
      }
    }
    return { name, command, args, ...(env ? { env } : {}) };
  }
}

/** 把 mcp 条目 manifest 规范化后落盘（安装记录用，不含明文 env）。 */
function normalizeMcpManifest(item: MarketItem, manifest: Record<string, unknown>): Record<string, unknown> {
  const server = (manifest.server ?? {}) as Record<string, unknown>;
  const envRaw = (server.env ?? {}) as Record<string, unknown>;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(envRaw)) {
    const text = String(value ?? "");
    env[key] = ENV_REF_RE.test(text)
      ? text
      : `\${ENV:${key.replace(/[^A-Za-z0-9_]/g, "_").toUpperCase()}}`;
  }
  return {
    id: item.id,
    name: item.name,
    type: item.type,
    version: item.version,
    description: item.description,
    server: {
      name: typeof server.name === "string" && server.name ? server.name : item.id,
      command: typeof server.command === "string" ? server.command : "",
      args: Array.isArray(server.args) ? server.args.map(String) : [],
      ...(Object.keys(env).length ? { env } : {}),
    },
  };
}

/** 市场层的默认工作区索引解析器（供路由层复用）。 */
export function workspaceIndexResolver(currentCwd: () => string): () => string | undefined {
  return () => {
    const cwd = currentCwd();
    return cwd ? workspaceMarketIndex(cwd) : undefined;
  };
}

/* ---------------- 进程内单例（跨模块只读访问） ---------------- */

/**
 * 市场层单例：由 `routes/market.ts` 的工厂在构造期登记。
 * 其它模块（T03 技能注册表）用 `getSharedMarketStore()` 读取启用态，
 * **不要**各自 new 一个 MarketStore（会有两份 installed.json 写入方）。
 * 注意：`isEnabled()` 是同步读内存；调用方必须先 `await store.init()` 才能拿到真实启用态。
 */
let sharedStore: MarketStore | undefined;

export function setSharedMarketStore(store: MarketStore): void {
  sharedStore = store;
}

export function getSharedMarketStore(): MarketStore | undefined {
  return sharedStore;
}
