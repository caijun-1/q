// 内置技能 bootstrap（T14）：把仓库自带的 `skills/<id>` 补进 `<dataDir>/skills`。
//
// 为什么需要这一层：
//   `SkillRegistry` 只扫三个来源（workspace / data / market），项目根的 `skills/` 不在其中，
//   于是「仓库里明明有 docx/xlsx/pptx 技能」和「运行时一个都加载不到」同时成立。
//   把内置技能落到 dataDir 是唯一不改注册表语义的做法：注册表仍然只认识三个来源，
//   而内置技能成为「用户可改、可停用、可删掉后被补回」的普通 data 技能。
//
// 三条不可动摇的约束：
//   ① **绝不覆盖**：目标目录已存在就跳过。用户可能改过 SKILL.md，覆盖等于吞掉他的改动。
//   ② **绝不自我复制**：dataDir 落在源目录内部时直接返回空（否则会把技能复制进自己，无限膨胀）。
//   ③ **绝不阻断启动**：单个技能复制失败只记一条告警，继续下一个。
import { promises as fs, readdirSync, statSync, type Dirent } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DIR_SKILLS } from "./paths";
import { SKILL_MD } from "./skills";

/** 内置技能源目录的环境变量覆盖（测试与自定义发行版用）。 */
export const BUILTIN_SKILLS_ENV = "Q_BUILTIN_SKILLS";

/** 本模块所在目录（src/kernel 或 dist/kernel），用于「上溯两级找项目根」。 */
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

export interface BuiltinBootstrapResult {
  /** 本次新装上的技能 id。 */
  installed: string[];
  /** 目标已存在、未覆盖的 id。 */
  skipped: string[];
  /** 实际使用的源目录（没找到源目录时为 undefined）。 */
  sourceDir?: string;
}

/** Windows 路径大小写不敏感：比较前统一折叠，避免同一目录被判成两个。 */
function foldPath(target: string): string {
  const resolved = path.resolve(target);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** `child` 是否等于 `parent` 或位于其内部。 */
function isSameOrInside(child: string, parent: string): boolean {
  const c = foldPath(child);
  const p = foldPath(parent);
  return c === p || c.startsWith(`${p}${path.sep}`);
}

/** 目录里是否至少有一个 `<id>/SKILL.md`（否则它只是碰巧叫 skills 的普通目录）。 */
function looksLikeSkillRoot(dir: string): boolean {
  let children: Dirent[];
  try {
    children = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const child of children) {
    if (!child.isDirectory() && !child.isSymbolicLink()) continue;
    if (child.name.startsWith(".")) continue;
    try {
      if (statSync(path.join(dir, child.name, SKILL_MD)).isFile()) return true;
    } catch {
      /* 该子目录不是技能，继续看下一个 */
    }
  }
  return false;
}

/**
 * 按序探测内置技能源目录，取第一个真的含技能的。
 *
 * 顺序即优先级：环境变量（测试/自定义）> 进程 cwd > 模块上溯两级（src/kernel → 项目根，
 * dist/kernel → 项目根）> Electron 打包后的 resourcesPath。
 * **找不到返回 undefined，不抛错**：内置技能不是启动的必要条件。
 */
export function resolveBuiltinSkillsDir(): string | undefined {
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  const candidates = [
    process.env[BUILTIN_SKILLS_ENV],
    path.join(process.cwd(), "skills"),
    path.resolve(MODULE_DIR, "..", "..", "skills"),
    resourcesPath ? path.join(resourcesPath, "skills") : undefined,
  ];
  for (const candidate of candidates) {
    if (!candidate || !candidate.trim()) continue;
    const dir = path.resolve(candidate);
    if (looksLikeSkillRoot(dir)) return dir;
  }
  return undefined;
}

/** 列出源目录下的技能 id（含 SKILL.md 的子目录），按 id 排序以便日志与断言可预期。 */
function listSourceSkills(sourceDir: string): Array<{ id: string; dir: string }> {
  let children: Dirent[];
  try {
    children = readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const skills: Array<{ id: string; dir: string }> = [];
  for (const child of children) {
    if (!child.isDirectory() && !child.isSymbolicLink()) continue;
    if (child.name.startsWith(".")) continue;
    const dir = path.join(sourceDir, child.name);
    try {
      if (!statSync(path.join(dir, SKILL_MD)).isFile()) continue;
    } catch {
      continue;
    }
    skills.push({ id: child.name, dir });
  }
  return skills.sort((a, b) => a.id.localeCompare(b.id));
}

/** 目标是否已存在（存在即跳过，**绝不覆盖**）。 */
async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 把内置技能补进 `<dataDir>/skills`；只补缺失，已存在的一律跳过。
 *
 * 幂等：第二次调用 `installed` 为空。防自复制：`<dataDir>/skills` 与源目录互相包含时
 * （同路径或落在对方内部）直接返回空结果，一个目录都不创建。
 * `options.sourceDir` 仅供测试显式指定源目录。
 */
export async function bootstrapBuiltinSkills(
  dataDir: string,
  options: { sourceDir?: string } = {},
): Promise<BuiltinBootstrapResult> {
  if (!dataDir || !dataDir.trim()) return { installed: [], skipped: [] };
  const sourceDir = options.sourceDir ?? resolveBuiltinSkillsDir();
  if (!sourceDir) return { installed: [], skipped: [] };

  const targetRoot = path.resolve(dataDir, DIR_SKILLS);
  // ② 防自复制：任何一种包含关系都直接退出（否则 target 会落在 source 里，边复制边扩源）。
  if (isSameOrInside(targetRoot, sourceDir) || isSameOrInside(sourceDir, targetRoot)) {
    return { installed: [], skipped: [], sourceDir };
  }

  const skillDirs = listSourceSkills(sourceDir);
  if (!skillDirs.length) return { installed: [], skipped: [], sourceDir };

  const installed: string[] = [];
  const skipped: string[] = [];
  try {
    await fs.mkdir(targetRoot, { recursive: true });
  } catch (err) {
    console.error(`[warn] builtin skills: 无法创建 ${targetRoot}: ${(err as Error).message}`);
    return { installed: [], skipped: skillDirs.map((s) => s.id), sourceDir };
  }

  for (const { id, dir } of skillDirs) {
    const dest = path.join(targetRoot, id);
    if (await exists(dest)) {
      skipped.push(id);
      continue;
    }
    try {
      // recursive 复制整目录（含 scripts/ templates/），保证脚本与模板一起落地。
      await fs.cp(dir, dest, { recursive: true, errorOnExist: false, force: false });
      installed.push(id);
    } catch (err) {
      // ③ 单个坏技能不拖垮启动：清掉半成品，记告警，继续下一个。
      await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
      console.error(`[warn] builtin skills: 复制 ${id} 失败: ${(err as Error).message}`);
    }
  }
  return { installed, skipped, sourceDir };
}

/** 一条便于日志/测试断言的摘要文本。 */
export function formatBootstrapSummary(result: BuiltinBootstrapResult): string {
  return `builtin skills: installed=${result.installed.length} skipped=${result.skipped.length}`;
}
