// 产物声明路由（T16）：artifact/list、artifact/declare、artifact/remove。
//
// 这个模块的核心不是「存一份 JSON」，而是**拒绝 Q 兑现不了的能力位**。
// 逆向来的 Claude 协议里 design/slides artifact 带一大串能力位：
// downloads / artifact / comments / room / db / assets / user / sample / paste / flags，
// slides 还挂 mcp.servers。其中 room（云端协作房间）、db（租户数据库）、user（用户身份）、
// mcp（云端 MCP）、sample（示例房间）、paste（云端粘贴板）、artifact（嵌套产物托管）
// 全都依赖云端基础设施，而 Q 是纯本地 Electron 应用。
//
// 所以本模块只声明 downloads / comments / assets / flags 四项，其余**逐个拒绝并解释原因**。
// 静默忽略是最坏的选择：模型会以为能力已开、用户会以为功能已有，最后两边都落空。
import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import {
  METHODS,
  type ArtifactCapabilities,
  type ArtifactDeclaration,
  type ArtifactDeclareError,
  type ArtifactDeclareParams,
  type ArtifactDeclareResult,
  type ArtifactKind,
  type ArtifactListParams,
  type ArtifactListResult,
  type ArtifactRemoveParams,
  type ArtifactRemoveResult,
  type ArtifactScope,
} from "../../protocol/index";
import {
  ARTIFACT_FILE_SUFFIX,
  artifactFilePath,
  artifactsDir,
  workspaceArtifactsDir,
  writeJsonAtomic,
} from "../paths";
import type { RpcDeps, RouteMap } from "./types";

/* ---------------- 允许列表（导出给 smoke / CLI 引用，避免测试里再抄一份字面量） ---------------- */

/** 产物 key 的合法形状：小写字母开头，只含小写字母/数字/连字符。 */
export const ARTIFACT_KEY_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** 契约版本形状，例如 "q-1.0"。 */
export const ARTIFACT_CONTRACT_RE = /^[a-z][a-z0-9-]*-\d+\.\d+$/;

/** Q 能渲染的产物形态。 */
export const ARTIFACT_KINDS: readonly ArtifactKind[] = ["design", "slides", "doc", "sheet", "page"];

/** 允许的语义色调名。 */
export const ARTIFACT_TINTS: readonly string[] = [
  "violet",
  "blue",
  "teal",
  "green",
  "yellow",
  "orange",
  "red",
  "gray",
];

/** 允许的图标名。 */
export const ARTIFACT_ICONS: readonly string[] = ["palette", "slides", "document", "table", "page", "code", "chart"];

/** 允许的开关名。 */
export const ARTIFACT_FLAGS: readonly string[] = ["bottom_toolbar", "full_bleed", "print_friendly"];

/** Q 真能兑现的能力位。 */
export const ARTIFACT_SUPPORTED_CAPABILITIES: readonly string[] = ["downloads", "comments", "assets", "flags"];

/** 机器可读的错误码（客户端按码分流，不解析文案）。 */
export const ARTIFACT_ERROR = {
  INVALID_DECLARATION: "artifact_invalid_declaration",
  INVALID_KEY: "artifact_invalid_key",
  INVALID_TITLE: "artifact_invalid_title",
  INVALID_KIND: "artifact_invalid_kind",
  INVALID_CONTRACT: "artifact_invalid_contract",
  INVALID_TINT: "artifact_invalid_tint",
  INVALID_ICON: "artifact_invalid_icon",
  INVALID_CAPABILITIES: "artifact_invalid_capabilities",
  UNSUPPORTED_CAPABILITY: "artifact_unsupported_capability",
  UNSUPPORTED_FLAG: "artifact_unsupported_flag",
  FILES_OUTSIDE_WORKSPACE: "artifact_files_outside_workspace",
  INVALID_FILES: "artifact_invalid_files",
} as const;

/** 标题长度上限（只是防呆：太长的标题在卡片里会被截断到不可读）。 */
const TITLE_MAX_CHARS = 120;

/**
 * 云端能力位的中文说明。
 * 每个词都必须点出「它为什么需要云端」，否则用户看不出这是能力边界而不是我们的疏漏。
 */
const CLOUD_CAPABILITY_LABEL: Record<string, string> = {
  room: "云端协作房间",
  db: "租户数据库",
  user: "用户身份体系",
  mcp: "云端 MCP 服务",
  sample: "示例 / 模板房间",
  paste: "云端粘贴板",
  artifact: "嵌套产物托管",
};

/** 生成「为什么拒绝」的完整文案：必须解释原因，不许只说 unsupported。 */
export function unsupportedCapabilityMessage(name: string): string {
  const label = CLOUD_CAPABILITY_LABEL[name];
  if (label) {
    return (
      `Q 是本地应用，没有${label}（${name}）能力；产物只存在这台机器上，` +
      `声明 ${name} 也不会有任何效果，请不要声明它。`
    );
  }
  return (
    `Q 不认识能力位 ${name}：本机只支持 ${ARTIFACT_SUPPORTED_CAPABILITIES.join(" / ")} 四项。` +
    `如果你需要的是云端能力，Q 是本地应用，没有这项能力。`
  );
}

/** 构造一条失败结果。 */
function fail(code: string, message: string, hint?: string): ArtifactDeclareError {
  return hint ? { ok: false, code, message, hint } : { ok: false, code, message };
}

/* ---------------- 校验 ---------------- */

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 相对 <cwd> 的路径是否逃出工作区（`../`、绝对路径、盘符都不允许）。 */
function escapesWorkspace(cwd: string, file: string): boolean {
  if (!file.trim()) return true;
  if (path.isAbsolute(file)) return true;
  const resolved = path.resolve(cwd, file);
  const rel = path.relative(cwd, resolved);
  if (!rel) return false; // 指向 cwd 本身（极少见，但不算逃逸）
  return rel.startsWith("..") || path.isAbsolute(rel);
}

interface PrepareContext {
  cwd: string;
  /** 缺省 createdAt（调用方已按「保留旧值」策略算好）。 */
  createdAt: string;
}

type Prepared =
  | { ok: true; artifact: Omit<ArtifactDeclaration, "scope">; warnings: string[] }
  | ArtifactDeclareError;

/**
 * 校验并归一化一份声明。
 *
 * 顺序有意如此：先看有没有声明云端能力位（最需要解释的错误），再看字段格式。
 * 这样模型拿到的是「你不能声明 room，因为……」，而不是一堆格式错误里的某一个。
 */
async function prepareDeclaration(raw: unknown, ctx: PrepareContext): Promise<Prepared> {
  if (!isPlainObject(raw)) {
    return fail(
      ARTIFACT_ERROR.INVALID_DECLARATION,
      "declaration 必须是一个对象（包含 key / title / kind / contract / capabilities）。",
      '例如：{ "declaration": { "key": "deck", "title": "季度汇报", "kind": "slides", "contract": "q-1.0", "capabilities": { "downloads": true } } }',
    );
  }

  // ① 能力位：先拒绝云端能力，且必须解释原因。
  const rawCapabilities = raw.capabilities;
  if (rawCapabilities !== undefined && !isPlainObject(rawCapabilities)) {
    return fail(
      ARTIFACT_ERROR.INVALID_CAPABILITIES,
      "capabilities 必须是对象，例如 { \"downloads\": true }。",
    );
  }
  const capabilitiesInput = (rawCapabilities ?? {}) as Record<string, unknown>;
  for (const name of Object.keys(capabilitiesInput)) {
    if (!ARTIFACT_SUPPORTED_CAPABILITIES.includes(name)) {
      return fail(ARTIFACT_ERROR.UNSUPPORTED_CAPABILITY, unsupportedCapabilityMessage(name));
    }
  }

  const capabilities: ArtifactCapabilities = {};
  for (const name of ["downloads", "comments", "assets"] as const) {
    const value = capabilitiesInput[name];
    if (value === undefined) continue;
    if (typeof value !== "boolean") {
      return fail(ARTIFACT_ERROR.INVALID_CAPABILITIES, `capabilities.${name} 必须是布尔值。`);
    }
    capabilities[name] = value;
  }
  if (capabilitiesInput.flags !== undefined) {
    const flags = capabilitiesInput.flags;
    if (!Array.isArray(flags)) {
      return fail(
        ARTIFACT_ERROR.INVALID_CAPABILITIES,
        `capabilities.flags 必须是字符串数组，允许值：${ARTIFACT_FLAGS.join(" / ")}。`,
      );
    }
    const cleaned: string[] = [];
    for (const flag of flags) {
      if (typeof flag !== "string" || !ARTIFACT_FLAGS.includes(flag)) {
        return fail(
          ARTIFACT_ERROR.UNSUPPORTED_FLAG,
          `Q 不支持开关 ${String(flag)}；允许的开关只有 ${ARTIFACT_FLAGS.join(" / ")}。` +
            "其它开关在本地渲染里没有对应实现，声明了也不会生效。",
        );
      }
      if (!cleaned.includes(flag)) cleaned.push(flag);
    }
    if (cleaned.length) capabilities.flags = cleaned;
  }

  // ② key
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  if (!ARTIFACT_KEY_RE.test(key)) {
    return fail(
      ARTIFACT_ERROR.INVALID_KEY,
      `key 不合法：${JSON.stringify(String(raw.key ?? ""))}。必须是小写字母开头、` +
        "只含小写字母 / 数字 / 连字符，长度 1–64（例如 quarterly-deck）。",
      'key 会用作文件名（<key>.artifact.json），因此不能含大写、空格、斜杠或中文。',
    );
  }

  // ③ title
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || title.length > TITLE_MAX_CHARS) {
    return fail(
      ARTIFACT_ERROR.INVALID_TITLE,
      `title 必须是 1–${TITLE_MAX_CHARS} 字的非空字符串（当前 ${title.length} 字）。`,
    );
  }

  // ④ kind
  const kind = typeof raw.kind === "string" ? (raw.kind.trim() as ArtifactKind) : ("" as ArtifactKind);
  if (!ARTIFACT_KINDS.includes(kind)) {
    return fail(
      ARTIFACT_ERROR.INVALID_KIND,
      `kind 不合法：${JSON.stringify(String(raw.kind ?? ""))}。允许的形态只有 ${ARTIFACT_KINDS.join(" / ")}。`,
    );
  }

  // ⑤ contract
  const contract = typeof raw.contract === "string" ? raw.contract.trim() : "";
  if (!contract || !ARTIFACT_CONTRACT_RE.test(contract)) {
    return fail(
      ARTIFACT_ERROR.INVALID_CONTRACT,
      `contract 不合法：${JSON.stringify(contract)}。应形如 "q-1.0"（前缀 + 主.次 版本号）。`,
    );
  }

  // ⑥ icon / tint（可选项，但给了就必须在允许列表内）
  let icon: string | undefined;
  if (raw.icon !== undefined) {
    if (typeof raw.icon !== "string" || !ARTIFACT_ICONS.includes(raw.icon)) {
      return fail(
        ARTIFACT_ERROR.INVALID_ICON,
        `icon 不在允许列表：${JSON.stringify(raw.icon)}。允许值：${ARTIFACT_ICONS.join(" / ")}。`,
      );
    }
    icon = raw.icon;
  }
  let tint: string | undefined;
  if (raw.tint !== undefined) {
    if (typeof raw.tint !== "string" || !ARTIFACT_TINTS.includes(raw.tint)) {
      return fail(
        ARTIFACT_ERROR.INVALID_TINT,
        `tint 不在允许列表：${JSON.stringify(raw.tint)}。允许值：${ARTIFACT_TINTS.join(" / ")}。`,
      );
    }
    tint = raw.tint;
  }

  // ⑦ files：必须都在工作区内；不存在的不静默丢，而是给 warning。
  const warnings: string[] = [];
  let files: string[] | undefined;
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files)) {
      return fail(ARTIFACT_ERROR.INVALID_FILES, "files 必须是字符串数组（相对工作区的路径）。");
    }
    const cleaned: string[] = [];
    for (const item of raw.files) {
      if (typeof item !== "string" || !item.trim()) {
        return fail(ARTIFACT_ERROR.INVALID_FILES, "files 里每一项都必须是非空字符串路径。");
      }
      const file = item.trim().replace(/\\/g, "/");
      if (escapesWorkspace(ctx.cwd, file)) {
        return fail(
          ARTIFACT_ERROR.FILES_OUTSIDE_WORKSPACE,
          `files 里的 ${JSON.stringify(file)} 逃出了工作区。产物文件必须是工作区内的相对路径，` +
            "不能用 ../ 或绝对路径指向工作区之外。",
          '改用工作区内的相对路径，例如 "slides/deck.pptx"。',
        );
      }
      if (!cleaned.includes(file)) cleaned.push(file);
    }
    files = cleaned;

    const missing: string[] = [];
    for (const file of cleaned) {
      try {
        await fs.access(path.resolve(ctx.cwd, file));
      } catch {
        missing.push(file);
      }
    }
    if (missing.length) {
      // 不删、不丢：产物常见「先声明、后生成」，把缺的文件丢掉会让声明永远残缺。
      warnings.push(
        `files 里有 ${missing.length} 个文件当前不存在：${missing.join("、")}（已保留声明，` +
          "文件生成后会正常出现在列表里）。",
      );
    }
  }

  const artifact: Omit<ArtifactDeclaration, "scope"> = {
    key,
    title,
    kind,
    contract,
    ...(icon ? { icon } : {}),
    ...(tint ? { tint } : {}),
    capabilities,
    ...(files && files.length ? { files } : {}),
    createdAt: ctx.createdAt,
  };
  return { ok: true, artifact, warnings };
}

/* ---------------- 读取 ---------------- */

/** 宽松解析一份已落盘的声明：结构不对就返回错误文本（由调用方进 errors）。 */
function parseStored(raw: unknown): { ok: true; artifact: ArtifactDeclaration } | { ok: false; message: string } {
  if (!isPlainObject(raw)) return { ok: false, message: "内容不是对象" };
  const key = typeof raw.key === "string" ? raw.key : "";
  if (!ARTIFACT_KEY_RE.test(key)) return { ok: false, message: `key 不合法：${JSON.stringify(key)}` };
  const kind = typeof raw.kind === "string" ? (raw.kind as ArtifactKind) : ("" as ArtifactKind);
  if (!ARTIFACT_KINDS.includes(kind)) return { ok: false, message: `kind 不合法：${JSON.stringify(String(raw.kind ?? ""))}` };
  const title = typeof raw.title === "string" ? raw.title : "";
  if (!title.trim()) return { ok: false, message: "缺少 title" };
  const contract = typeof raw.contract === "string" ? raw.contract : "";
  if (!contract) return { ok: false, message: "缺少 contract" };
  const capabilities = isPlainObject(raw.capabilities) ? (raw.capabilities as ArtifactCapabilities) : {};
  const files = Array.isArray(raw.files) ? raw.files.filter((f): f is string => typeof f === "string") : undefined;
  const createdAt = typeof raw.createdAt === "string" && raw.createdAt ? raw.createdAt : new Date(0).toISOString();
  return {
    ok: true,
    artifact: {
      key,
      title,
      kind,
      contract,
      ...(typeof raw.icon === "string" ? { icon: raw.icon } : {}),
      ...(typeof raw.tint === "string" ? { tint: raw.tint } : {}),
      capabilities,
      ...(files && files.length ? { files } : {}),
      createdAt,
      scope: "data", // 由调用方按实际目录覆盖
    },
  };
}

/** 读取一个声明目录；单条坏 JSON 记进 errors，不影响其它条目。 */
async function readDir(
  dir: string,
  scope: ArtifactScope,
  errors: Array<{ path: string; message: string }>,
): Promise<ArtifactDeclaration[]> {
  let children: Dirent[];
  try {
    children = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return []; // 目录不存在是完全正常的状态（还没声明过任何产物）
  }
  const found: ArtifactDeclaration[] = [];
  for (const child of children) {
    if (!child.isFile() || !child.name.endsWith(ARTIFACT_FILE_SUFFIX)) continue;
    const file = path.join(dir, child.name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await fs.readFile(file, "utf8"));
    } catch (err) {
      errors.push({ path: file, message: `无法解析：${(err as Error).message}` });
      continue;
    }
    const result = parseStored(parsed);
    if (!result.ok) {
      errors.push({ path: file, message: result.message });
      continue;
    }
    found.push({ ...result.artifact, scope });
  }
  return found;
}

/** 读一份声明（不存在或坏掉都返回 undefined，用于「保留旧 createdAt」这类软需求）。 */
async function readOne(file: string): Promise<ArtifactDeclaration | undefined> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as unknown;
    const result = parseStored(parsed);
    return result.ok ? result.artifact : undefined;
  } catch {
    return undefined;
  }
}

/* ---------------- 路由 ---------------- */

/**
 * 创建产物域路由。
 *
 * 作用域优先级与技能一致：workspace（随项目走）覆盖 data（随用户走）。
 * 覆盖只发生在「同一个 key」上，两边的文件都保留——否则改工作区设置就会丢产物。
 */
export function createArtifactRoutes(deps: RpcDeps): RouteMap {
  const dirFor = (scope: ArtifactScope): string =>
    scope === "workspace" ? workspaceArtifactsDir(deps.currentCwd()) : artifactsDir(deps.dataDir());

  return {
    [METHODS.ARTIFACT_LIST]: async (params): Promise<ArtifactListResult> => {
      const p = (params ?? {}) as ArtifactListParams;
      const wanted: ArtifactScope | undefined =
        p.scope === "workspace" || p.scope === "data" ? p.scope : undefined;
      const errors: Array<{ path: string; message: string }> = [];
      // 先 data 后 workspace：后写覆盖前者，从而「workspace 优先」。
      const byKey = new Map<string, ArtifactDeclaration>();
      const order: ArtifactScope[] = wanted ? [wanted] : ["data", "workspace"];
      for (const scope of order) {
        for (const artifact of await readDir(dirFor(scope), scope, errors)) {
          byKey.set(artifact.key, artifact);
        }
      }
      const artifacts = [...byKey.values()].sort((a, b) => a.key.localeCompare(b.key));
      return { artifacts, errors };
    },

    [METHODS.ARTIFACT_DECLARE]: async (params): Promise<ArtifactDeclareResult> => {
      const p = (params ?? {}) as ArtifactDeclareParams;
      const scope: ArtifactScope = p.scope === "data" ? "data" : "workspace";
      const cwd = deps.currentCwd();
      if (!cwd) {
        return fail(
          ARTIFACT_ERROR.INVALID_DECLARATION,
          "没有可用的工作目录，无法定位产物文件；请先选择工作区。",
        );
      }
      const dir = dirFor(scope);
      const file = (() => {
        const rawKey = isPlainObject(p.declaration) && typeof p.declaration.key === "string" ? p.declaration.key.trim() : "";
        // key 还没校验，先用它算出「是否已有同名声明」，只为保留旧 createdAt。
        return ARTIFACT_KEY_RE.test(rawKey) ? artifactFilePath(dir, rawKey) : undefined;
      })();
      const previous = file ? await readOne(file) : undefined;
      const prepared = await prepareDeclaration(p.declaration, {
        cwd,
        createdAt: previous?.createdAt ?? new Date().toISOString(),
      });
      if (!prepared.ok) return prepared;

      const declaration: ArtifactDeclaration = { ...prepared.artifact, scope };
      await writeJsonAtomic(artifactFilePath(dir, declaration.key), declaration);
      return prepared.warnings.length
        ? { ok: true, artifact: declaration, warnings: prepared.warnings }
        : { ok: true, artifact: declaration };
    },

    [METHODS.ARTIFACT_REMOVE]: async (params): Promise<ArtifactRemoveResult> => {
      const p = (params ?? {}) as ArtifactRemoveParams;
      const key = typeof p.key === "string" ? p.key.trim() : "";
      if (!key) return { removed: false };
      let removed = false;
      // 两个作用域都查：调用方只知道 key，不该被迫先查 scope 再删。
      for (const scope of ["workspace", "data"] as ArtifactScope[]) {
        const file = artifactFilePath(dirFor(scope), key);
        try {
          await fs.rm(file, { force: false });
          removed = true;
        } catch {
          /* 该作用域没有这份声明，继续看另一个 */
        }
      }
      return { removed };
    },
  };
}
