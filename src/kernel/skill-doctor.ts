// `q skill doctor` / `skill/doctor` 的实现（T14）：技能自检，把「看起来装上了但用不了」的情况挖出来。
//
// 为什么要做：技能是「一段写给模型看的指令 + 一堆脚本」，最容易坏的地方恰恰是**指令里提到的
// 脚本不存在**（改了文件名忘了改文档）或**脚本有语法错**（模型照着跑必然失败）。
// 这两种情况注册表都发现不了——SKILL.md 本身是合法的。所以 doctor 必须真的去碰磁盘、真的去
// `node --check`，而不是只读元信息。
//
// 设计取舍：
//  - 只报告、不修复：修哪一侧（文档还是脚本）是作者的判断，doctor 不该替他决定。
//  - 单个技能检查失败不影响其它技能（一个坏技能不能让整张表变空）。
import { execFile } from "node:child_process";
import { promises as fs, type Dirent } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { SkillSource } from "../protocol/index";
import { SKILL_DESCRIPTION_MAX_CHARS, SKILL_MD, type SkillRegistry } from "./skills";

const execFileAsync = promisify(execFile);

/** 单条脚本语法检查的超时（毫秒）。 */
const NODE_CHECK_TIMEOUT_MS = 5000;

/** 正文里引用的脚本路径（`scripts/xxx.mjs` / `.cjs` / `.js`）。 */
const SCRIPT_REF_RE = /scripts\/[A-Za-z0-9._-]+\.(?:mjs|cjs|js)/g;

/** 技能自检的细项结果。 */
export interface SkillDoctorChecks {
  /** SKILL.md 是否存在且可读。 */
  hasSkillMd: boolean;
  /** 是否存在 scripts/ 目录。 */
  hasScripts: boolean;
  /** 正文提到但磁盘上找不到的脚本（相对技能目录）。 */
  referencedMissing: string[];
}

/** 单个技能的体检结果。 */
export interface SkillDoctorEntry {
  id: string;
  source: SkillSource;
  /** true = 无任何问题。 */
  ok: boolean;
  /** 空数组 = 健康；每条形如 `script_missing: scripts/x.mjs`。 */
  problems: string[];
  checks: SkillDoctorChecks;
}

export interface SkillDoctorResult {
  /** true = 真的体检过且全健康。拿不到注册表时为 false（见 unavailable）。 */
  ok: boolean;
  entries: SkillDoctorEntry[];
  /**
   * 无法完成诊断时的原因（注册表不可用 / 技能功能已关闭）。
   * 有值即代表「这份结果不能当作健康」——**不能**同时给出空 entries 就当没事，
   * 否则 CLI 会打印「0 个技能，0 个有问题」，而这是最容易骗过人的假象。
   */
  unavailable?: string;
}

/** 构造「诊断不可用」结果（统一前缀，避免各处自己拼字符串拼出不同措辞）。 */
export function skillDoctorUnavailable(reason: string): SkillDoctorResult {
  return { ok: false, entries: [], unavailable: `技能注册表不可用：${reason}` };
}

/** 判断路径是否为目录（不抛错）。 */
async function isDir(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** 判断文件是否存在（不抛错）。 */
async function isFile(target: string): Promise<boolean> {
  try {
    return (await fs.stat(target)).isFile();
  } catch {
    return false;
  }
}

/** 从正文里抽出所有引用到的脚本路径（去重、保持出现顺序）。 */
export function extractScriptRefs(body: string): string[] {
  const found = body.match(SCRIPT_REF_RE) ?? [];
  const unique: string[] = [];
  for (const item of found) {
    if (!unique.includes(item)) unique.push(item);
  }
  return unique;
}

/** 取错误输出的第一行有效内容（`node --check` 的错误往往第一行就够定位）。 */
function firstLine(text: string | undefined): string {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .find((s) => s.length > 0);
  return line ?? "unknown_error";
}

/**
 * `node --check <file>`：语法错误返回错误摘要，正常返回 undefined。
 * 用 execFile（不经 shell）+ 5s 超时：脚本是本地文件，但没有理由无限等它。
 */
async function checkSyntax(file: string): Promise<string | undefined> {
  try {
    await execFileAsync(process.execPath, ["--check", file], {
      timeout: NODE_CHECK_TIMEOUT_MS,
      windowsHide: true,
    });
    return undefined;
  } catch (err) {
    const error = err as { stderr?: string; stdout?: string; message?: string; killed?: boolean };
    if (error.killed) return "check_timeout";
    return firstLine(error.stderr) !== "unknown_error" ? firstLine(error.stderr) : firstLine(error.message);
  }
}

/** 列出 scripts/ 下所有 .mjs（按名排序，输出稳定）。 */
async function listScripts(dir: string): Promise<string[]> {
  const scriptsDir = path.join(dir, "scripts");
  let children: Dirent[];
  try {
    children = await fs.readdir(scriptsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return children
    .filter((child) => child.isFile() && child.name.endsWith(".mjs"))
    .map((child) => child.name)
    .sort((a, b) => a.localeCompare(b));
}

/**
 * 体检注册表里的全部技能。
 *
 * `registry` 允许为空：调用方（RPC 路由 / CLI）可能拿不到注册表（skills flag 关闭、
 * 或技能库尚未装配）。此时**必须**返回 `ok:false` + `unavailable`，绝不能返回
 * `{ ok:true, entries: [] }`——「0 个技能、0 个问题」在人眼里等于「一切正常」，
 * 但真相是「我什么都没看到」。诊断工具谎报健康比直接报错更危险。
 *
 * `availableTools` 传入当前工具集时，会额外检查技能声明的 `tools` 是否真的存在
 * （白名单引用不存在的工具是另一种常见错：技能激活后自己把要用的工具挡在门外）。
 */
export async function diagnoseSkills(
  registry: SkillRegistry | null | undefined,
  availableTools?: readonly string[],
  unavailableReason = "技能库未装配（skills 功能关闭或尚未初始化）",
): Promise<SkillDoctorResult> {
  if (!registry) return skillDoctorUnavailable(unavailableReason);
  const entries = registry.list();
  const toolSet = availableTools ? new Set(availableTools) : undefined;
  const results: SkillDoctorEntry[] = [];

  for (const entry of entries) {
    const problems: string[] = [];
    const id = entry.manifest.id;

    // 1) SKILL.md 存在 + front-matter 可解析（entry.error 已由注册表算好）
    const hasSkillMd = await isFile(entry.file);
    if (!hasSkillMd) problems.push(`skill_md_missing: ${SKILL_MD}`);
    if (entry.error) problems.push(`skill_error: ${entry.error}`);

    // 2) description 非空且 ≤200（解析失败时 manifest 不可信，跳过这一项避免重复报）
    if (!entry.error) {
      const description = entry.manifest.description ?? "";
      if (!description.trim()) problems.push("description_missing");
      else if (description.length > SKILL_DESCRIPTION_MAX_CHARS) {
        problems.push(`description_too_long: ${description.length}>${SKILL_DESCRIPTION_MAX_CHARS}`);
      }
    }

    // 3) 正文引用的脚本必须真实存在
    const referencedMissing: string[] = [];
    for (const ref of extractScriptRefs(entry.body)) {
      if (!(await isFile(path.join(entry.dir, ref)))) referencedMissing.push(ref);
    }
    for (const ref of referencedMissing) problems.push(`script_missing: ${ref}`);

    // 4) scripts/*.mjs 语法检查
    const hasScripts = await isDir(path.join(entry.dir, "scripts"));
    for (const name of await listScripts(entry.dir)) {
      const syntax = await checkSyntax(path.join(entry.dir, "scripts", name));
      if (syntax) problems.push(`syntax_error: scripts/${name}: ${syntax}`);
    }

    // 5) tools 白名单里的工具名必须真实存在
    if (toolSet) {
      for (const tool of entry.manifest.tools ?? []) {
        if (!toolSet.has(tool)) problems.push(`unknown_tool: ${tool}`);
      }
    }

    results.push({
      id,
      source: entry.source,
      ok: problems.length === 0,
      problems,
      checks: { hasSkillMd, hasScripts, referencedMissing },
    });
  }

  return { ok: results.every((item) => item.ok), entries: results };
}

/** 把结果渲染成人类可读表格（CLI 用；列宽按内容自适应但对齐稳定）。 */
export function formatDoctorTable(result: SkillDoctorResult): string {
  // 不可用时只输出原因：绝不能落到下面的「(没有技能)」分支，
  // 那种输出会让人以为「查过了，没有技能，所以没问题」。
  if (result.unavailable) return `  ${result.unavailable}`;
  if (!result.entries.length) return "  (没有技能)";
  const idWidth = Math.max(4, ...result.entries.map((e) => e.id.length));
  const sourceWidth = Math.max(6, ...result.entries.map((e) => e.source.length));
  return result.entries
    .map((entry) => {
      const head = `  ${entry.id.padEnd(idWidth)}  ${entry.source.padEnd(sourceWidth)}  ${entry.ok ? "ok" : "FAIL"}`;
      return entry.ok ? head : `${head}  ${entry.problems.join("；")}`;
    })
    .join("\n");
}
