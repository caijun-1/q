// 技能库（P0-4）：SKILL.md 解析 → 注册表 → 提示词清单注入 → skill_use 按需载入 + 白名单守卫。
//
// 三个来源（工作区优先）：
//   ① <cwd>/.q/skills/<id>/SKILL.md      → source "workspace"（项目级，最高优先）
//   ② <dataDir>/skills/<id>/SKILL.md     → source "data"（用户手工放置）
//   ③ <dataDir>/market/items/<id>/SKILL.md → source "market"（市场安装，启用态由 installed.json 决定）
//
// 启用态（D1）：只要该 id 在 installed.json 里有记录，就以记录为准（即使正文被工作区覆盖）；
// 没有记录的 data/workspace 技能默认启用。
//
// 单条坏 SKILL.md 只标 error，不注入、不影响其它技能（N2）。
import fs from "node:fs";
import path from "node:path";
import type { SkillDTO, SkillSource } from "../protocol/index";
import type { PromptSection } from "../prompts/types";
import type { Tool } from "./tools";
import { parseFrontMatter, scalar, stringArray } from "./frontmatter";
import { hintFor } from "./messages";

/** 提示词清单硬上限（字符数）。 */
export const SKILL_CATALOG_MAX_CHARS = 2000;
/** 单条描述的硬上限（字符数）。 */
export const SKILL_DESCRIPTION_MAX_CHARS = 200;
/** 技能入口文件名。 */
export const SKILL_MD = "SKILL.md";

/**
 * 技能未声明 `tools` 时的默认白名单 = 只读集合（对齐 Design §3.3「缺省 = READ_ONLY_TOOLS」）。
 * 注意：`git_status/git_diff/submit_plan` 属后续任务工具，此处只列当前确实存在的只读工具，
 * 避免白名单引用不存在的工具名。
 */
export const SKILL_DEFAULT_TOOLS: readonly string[] = [
  "read_file",
  "list_files",
  "tool_search",
  "web_search",
  "echo",
  "update_plan",
];

/**
 * 无论激活了哪个技能都始终放行的工具（团队约定，见任务单第 5 条）：
 * - `skill_use`：否则激活后无法切换/再次载入技能；
 * - `read_file` / `list_files` / `tool_search`：只读探索与工具发现，不产生副作用。
 */
export const SKILL_ALWAYS_ALLOWED: readonly string[] = [
  "skill_use",
  "read_file",
  "read_blob",
  "list_files",
  "tool_search",
];

/** 技能元信息（front-matter 的强类型视图）。 */
export interface SkillManifest {
  id: string;
  name: string;
  version: string;
  /** 一句话，进提示词清单（≤200 字） */
  description: string;
  /** 白名单；缺省 = SKILL_DEFAULT_TOOLS */
  tools?: string[];
  /** 预路由触发词（关键词 / *.ext / /regex/） */
  triggers?: string[];
  model?: "inherit" | string;
  tags?: string[];
}

/** 一条技能（含正文与扫描来源）。 */
export interface SkillEntry {
  /** 尽力构造（坏条目的 id/name 可能回退到目录名）。 */
  manifest: SkillManifest;
  /** front-matter 之后的 Markdown 正文 */
  body: string;
  dir: string;
  file: string;
  source: SkillSource;
  enabled: boolean;
  /** 形如 `skill_parse_error: ...` / `skill_missing_field: name` */
  error?: string;
  /**
   * error 对应的人话建议（来自 messages.hintFor）。
   * 为什么放在 entry 而不是只放进 DTO：DTO 是协议契约，这轮不动；
   * 但列表页/诊断命令读的是 entry，有了 hint 才能直接告诉用户"改哪一行"。
   */
  hint?: string;
}

export interface SkillRegistryOptions {
  dataDir: string;
  /** 市场安装目录（<dataDir>/market/items），缺省按 dataDir 推导。 */
  itemsDir?: string;
  /** <cwd>/.q/skills；每次扫描时求值，cwd 变化会自动重扫。 */
  workspaceSkillsDir?: () => string | undefined;
  /** 市场启用态（由 MarketStore.isEnabled 提供）；无记录时返回 undefined。 */
  isEnabledFromMarket?: (id: string) => boolean | undefined;
}

/** 来源覆盖优先级：数字越大越优先。 */
const SOURCE_PRIORITY: Record<SkillSource, number> = { market: 0, data: 1, workspace: 2 };

function truncate(text: string, max: number): string {
  const value = text.trim();
  if (value.length <= max) return value;
  return `${value.slice(0, Math.max(0, max - 1))}…`;
}

/** 给坏条目补上人话建议：code 可能带 `: 细节` 后缀，交给 hintFor 做前缀回退。 */
function withHint(entry: SkillEntry): SkillEntry {
  const hint = hintFor(entry.error)?.zh;
  return hint ? { ...entry, hint } : entry;
}

/** 把 SkillEntry 转成协议 DTO。 */
export function toSkillDTO(entry: SkillEntry): SkillDTO {
  const { manifest } = entry;
  return {
    id: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    tools: [...(manifest.tools ?? SKILL_DEFAULT_TOOLS)],
    model: manifest.model ?? "inherit",
    tags: [...(manifest.tags ?? [])],
    source: entry.source,
    enabled: entry.enabled,
    ...(entry.error ? { error: entry.error } : {}),
    bodyChars: entry.body.length,
  };
}

/* ---------------- 注册表 ---------------- */

export class SkillRegistry {
  private entries: SkillEntry[] = [];
  private loaded = false;
  private dirty = true;
  private scannedWorkspaceDir?: string;

  constructor(private opts: SkillRegistryOptions) {}

  /** 扫描三来源（幂等；同步实现，list/get/promptSection 会惰性触发，避免首轮竞态）。 */
  async init(): Promise<void> {
    this.ensureLoaded();
  }

  /** 重新扫描（安装/卸载/启停后调用）。 */
  async reload(): Promise<void> {
    this.dirty = true;
    this.ensureLoaded();
  }

  /** includeDisabled === false 时只返回启用项；缺省返回全部（含坏条目，便于排查）。 */
  list(opts: { includeDisabled?: boolean } = {}): SkillEntry[] {
    this.ensureLoaded();
    this.pruneMissing();
    // 启用态是「活」的：installed.json 可能在扫描之后被改（market/set 的写序在适配器之后），
    // 因此每次读取都用 MarketStore 的当前值覆盖扫描时的快照，避免缓存读到旧启用态（D1）。
    const all = this.entries.map((entry) => this.withLiveEnabled(entry));
    const filtered = opts.includeDisabled === false ? all.filter((e) => e.enabled) : all;
    return filtered.sort((a, b) => a.manifest.id.localeCompare(b.manifest.id));
  }

  get(id: string): SkillEntry | undefined {
    this.ensureLoaded();
    this.pruneMissing();
    const key = id.trim();
    if (!key) return undefined;
    const entry = this.entries.find((item) => item.manifest.id === key);
    return entry ? this.withLiveEnabled(entry) : undefined;
  }

  /**
   * 生成「可用技能清单」提示词段：只含启用且解析成功的技能，只注入 id + description。
   * 总字数 ≤ SKILL_CATALOG_MAX_CHARS，单条 ≤ SKILL_DESCRIPTION_MAX_CHARS；无可用技能返回 undefined。
   */
  promptSection(): PromptSection | undefined {
    this.ensureLoaded();
    const usable = this.list({ includeDisabled: false }).filter((entry) => !entry.error);
    if (!usable.length) return undefined;

    const header = "以下技能可用。需要某个技能的详细步骤时，先调用 skill_use(id) 载入其指令，再按指令执行。";
    const lines: string[] = [];
    let used = header.length + 1;
    let omitted = 0;
    for (const entry of usable) {
      const { id, description } = entry.manifest;
      const line = `- ${id}: ${truncate(description, SKILL_DESCRIPTION_MAX_CHARS)}（skill_use("${id}")）`;
      const cost = line.length + 1;
      if (used + cost > SKILL_CATALOG_MAX_CHARS) {
        omitted++;
        continue;
      }
      lines.push(line);
      used += cost;
    }
    if (!lines.length) return undefined;
    if (omitted > 0) {
      lines.push(`- （另有 ${omitted} 个技能未列出：清单已达 ${SKILL_CATALOG_MAX_CHARS} 字上限）`);
    }
    const body = [header, ...lines].join("\n");
    return { id: "skill_catalog", title: "技能清单", body };
  }

  /* ---------- 扫描实现 ---------- */

  private ensureLoaded(): void {
    const workspaceDir = this.opts.workspaceSkillsDir?.();
    if (this.loaded && !this.dirty && this.scannedWorkspaceDir === workspaceDir) return;
    this.entries = this.scanAll(workspaceDir);
    this.loaded = true;
    this.dirty = false;
    this.scannedWorkspaceDir = workspaceDir;
  }

  /** 清掉已从磁盘消失的条目（卸载后不必等下一次整表重扫，避免出现幽灵技能）。 */
  private pruneMissing(): void {
    const alive = this.entries.filter((entry) => fs.existsSync(entry.file));
    if (alive.length !== this.entries.length) this.entries = alive;
  }

  /** 用 MarketStore 的当前启用态覆盖扫描快照（见 list 的注释）。 */
  private withLiveEnabled(entry: SkillEntry): SkillEntry {
    const enabled = this.resolveEnabled(entry.manifest.id, entry.source);
    return enabled === entry.enabled ? entry : { ...entry, enabled };
  }

  private scanAll(workspaceDir: string | undefined): SkillEntry[] {
    const itemsDir = this.opts.itemsDir ?? path.join(this.opts.dataDir, "market", "items");
    const sources: Array<{ dir: string | undefined; source: SkillSource }> = [
      { dir: itemsDir, source: "market" },
      { dir: path.join(this.opts.dataDir, "skills"), source: "data" },
      { dir: workspaceDir, source: "workspace" },
    ];
    const byId = new Map<string, SkillEntry>();
    for (const { dir, source } of sources) {
      if (!dir) continue;
      for (const entry of this.scanDir(dir, source)) {
        const id = entry.manifest.id;
        const existing = byId.get(id);
        // 高优先级来源覆盖低优先级（市场 < 数据目录 < 工作区）。
        if (existing && SOURCE_PRIORITY[existing.source] > SOURCE_PRIORITY[source]) continue;
        byId.set(id, entry);
      }
    }
    return [...byId.values()];
  }

  /** 扫描一个目录下的 `<sub>/SKILL.md`；单条解析失败只标 error。 */
  private scanDir(dir: string, source: SkillSource): SkillEntry[] {
    let children: fs.Dirent[] = [];
    try {
      children = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return []; // 目录不存在时静默跳过
    }
    const entries: SkillEntry[] = [];
    for (const child of children) {
      if (child.name.startsWith(".")) continue; // 跳过 .tmp-* / 隐藏目录
      if (!child.isDirectory() && !child.isSymbolicLink()) continue;
      const skillDir = path.join(dir, child.name);
      const file = path.join(skillDir, SKILL_MD);
      const entry = this.readEntry(file, skillDir, source);
      if (entry) entries.push(entry);
    }
    return entries;
  }

  /** 读取并解析一份 SKILL.md；文件不存在返回 undefined（该目录不是技能）。 */
  private readEntry(file: string, dir: string, source: SkillSource): SkillEntry | undefined {
    const fallbackId = path.basename(dir);
    let text: string;
    try {
      if (!fs.statSync(file).isFile()) return undefined;
      text = fs.readFileSync(file, "utf8");
    } catch {
      return undefined;
    }
    const front = parseFrontMatter(text);
    const declaredId = scalar(front.data, "id");
    const id = declaredId ?? fallbackId;
    const enabled = this.resolveEnabled(id, source);
    const base: SkillEntry = {
      manifest: { id, name: id, version: "0.0.0", description: "" },
      body: front.body,
      dir,
      file,
      source,
      enabled,
    };

    if (front.error) {
      return withHint({ ...base, error: `skill_parse_error: ${front.error.message}` });
    }
    const name = scalar(front.data, "name");
    const description = scalar(front.data, "description");
    const missing = !name ? "name" : !description ? "description" : undefined;
    if (missing) {
      return withHint({ ...base, error: `skill_missing_field: ${missing}` });
    }
    const tools = stringArray(front.data, "tools");
    const tags = stringArray(front.data, "tags");
    const triggers = stringArray(front.data, "triggers");
    const model = scalar(front.data, "model");
    return {
      ...base,
      manifest: {
        id,
        name: name as string,
        version: scalar(front.data, "version") ?? "0.0.0",
        description: description as string,
        ...(tools && tools.length ? { tools } : {}),
        ...(triggers && triggers.length ? { triggers } : {}),
        ...(model ? { model } : { model: "inherit" }),
        ...(tags && tags.length ? { tags } : {}),
      },
    };
  }

  /** 根据用户输入匹配 triggers / tags / description，返回高置信度 Top-K 技能用于预路由。 */
  route(userInput: string, topK = 2): Array<{ entry: SkillEntry; score: number }> {
    const q = userInput.trim().toLowerCase();
    if (!q) return [];
    const scored: Array<{ entry: SkillEntry; score: number }> = [];
    for (const entry of this.list()) {
      if (!entry.enabled || entry.error) continue;
      let score = 0;
      for (const trig of entry.manifest.triggers ?? []) {
        const t = trig.trim().toLowerCase();
        if (!t) continue;
        if (t.startsWith("*.") && q.includes(t.slice(1))) {
          score += 5;
        } else if (t.startsWith("/") && t.endsWith("/") && t.length > 2) {
          try {
            if (new RegExp(t.slice(1, -1), "i").test(userInput)) score += 6;
          } catch {}
        } else if (q.includes(t)) {
          score += 5;
        }
      }
      if (q.includes(entry.manifest.id.toLowerCase())) score += 4;
      for (const tag of entry.manifest.tags ?? []) {
        if (tag && q.includes(tag.toLowerCase())) score += 2;
      }
      if (score > 0) scored.push({ entry, score });
    }
    return scored.sort((a, b) => b.score - a.score).slice(0, Math.max(1, topK));
  }

  /** D1：有市场安装记录就以记录为准；无记录的非市场来源默认启用。 */
  private resolveEnabled(id: string, source: SkillSource): boolean {
    const fromMarket = this.opts.isEnabledFromMarket?.(id);
    if (fromMarket !== undefined) return fromMarket;
    return source !== "market";
  }
}

/* ---------------- 会话级激活状态（U1：单轮） ---------------- */

/**
 * 每个会话一份：记录本轮激活的技能与其白名单。
 * 说明：受 T01 接缝限制（ToolGuard/RpcDeps 不携带会话标识），当前实现为**进程内单例**，
 * 由提示词段提供者在每轮 turn 开始前 `reset()`（见 routes/skill.ts），即 U1 的「单轮激活」。
 */
export class SkillSession {
  private current?: { id: string; allowedTools: string[] };

  constructor(private registry: SkillRegistry) {}

  /** 注册表（供其它模块/测试读取清单，避免重复扫描）。 */
  get registryRef(): SkillRegistry {
    return this.registry;
  }

  activeId(): string | undefined {
    return this.current?.id;
  }

  /** 当前激活技能的白名单（未激活时为空数组）。 */
  activeTools(): string[] {
    return this.current ? [...this.current.allowedTools] : [];
  }

  /**
   * 激活一个技能：返回正文与生效白名单。
   * 抛错（由 ToolRuntime 转成 ok:false 的 tool_result）：
   * - `skill_not_found`：id 不存在
   * - `skill_disabled`：技能被停用
   * - `skill_parse_error` / `skill_missing_field`：技能元信息不可用
   */
  use(id: string): { instructions: string; allowedTools: string[] } {
    const entry = this.registry.get(id);
    if (!entry) throw new Error(`skill_not_found: ${id}`);
    if (!entry.enabled) throw new Error(`skill_disabled: ${id}`);
    if (entry.error) {
      const code = entry.error.startsWith("skill_parse_error") ? "skill_parse_error" : "skill_missing_field";
      throw new Error(`${code}: ${entry.error}`);
    }
    const allowedTools = [...(entry.manifest.tools ?? SKILL_DEFAULT_TOOLS)];
    this.current = { id: entry.manifest.id, allowedTools };
    return { instructions: entry.body, allowedTools };
  }

  /**
   * 守卫：存在激活技能时，工具名必须在其白名单内。
   * 始终放行：skill_use 与只读探索类（SKILL_ALWAYS_ALLOWED）。
   * MCP 工具（mcp__*）与插件新注册的工具一律视为白名单外（不默认信任外部工具）。
   */
  guard(toolName: string): { allowed: boolean; reason?: string } {
    if (!this.current) return { allowed: true };
    if (SKILL_ALWAYS_ALLOWED.includes(toolName)) return { allowed: true };
    if (this.current.allowedTools.includes(toolName)) return { allowed: true };
    return {
      allowed: false,
      reason: `skill_tool_not_allowed (${toolName} 不在技能 ${this.current.id} 的白名单: ${this.current.allowedTools.join(",")})`,
    };
  }

  /** 每轮 turn 开始时清空（U1：单轮激活）。 */
  reset(): void {
    this.current = undefined;
  }
}

/* ---------------- skill_use 工具 ---------------- */

/** 构造 skill_use 工具（通过 registerToolSource 注册，不改 tools.ts）。 */
export function createSkillUseTool(session: SkillSession): Tool {
  return {
    name: "skill_use",
    description:
      "载入一个技能的完整指令（SKILL.md 正文），激活后本技能的 tools 白名单生效。参数 id 为技能 id（见系统提示词的技能清单）。",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "技能 id" },
      },
      required: ["id"],
    },
    async run(args) {
      const id = String(args.id ?? "").trim();
      if (!id) throw new Error("skill_use: id required");
      const { instructions, allowedTools } = session.use(id);
      const header = `skill_use ok: ${id}（本轮激活，白名单：${allowedTools.join(", ") || "(空)"}）`;
      return instructions.trim() ? `${header}\n\n${instructions.trim()}` : header;
    },
  };
}

/* ---------------- 进程内单例（供 T04 等模块读取/重置） ---------------- */

let sharedSession: SkillSession | undefined;

/** 由 routes/skill.ts 在构造期登记。 */
export function setSharedSkillSession(session: SkillSession): void {
  sharedSession = session;
}

/** 供其它模块读取当前激活态；子代理运行前可 reset 以隔离父轮激活（T04 用）。 */
export function getSharedSkillSession(): SkillSession | undefined {
  return sharedSession;
}
