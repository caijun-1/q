// 数据目录 / 市场 / 技能路径常量与文件读写工具（P1 单源）。
// 约定（设计 §7.1）：所有 JSON 写盘必须经 writeJsonAtomic（临时文件 + rename），
// 对同一路径的写操作走 serializeQueue 串行化，避免并发写坏 installed.json。
import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveDataDir } from "./memory";

/* ---------------- 目录与文件常量（禁止在别处再写字面量） ---------------- */

/** 数据目录下的市场根目录：<dataDir>/market */
export const DIR_MARKET = "market";
/** 远程/本地索引：<dataDir>/market/index.json */
export const FILE_MARKET_INDEX = "index.json";
/** P1-1：远程同步失败时的回退缓存：<dataDir>/market/index.cache.json */
export const FILE_MARKET_CACHE = "index.cache.json";
/** P1-1：同步元信息 {sourceUrl,lastSyncAt,etag,stale}：<dataDir>/market/index.meta.json */
export const FILE_MARKET_META = "index.meta.json";
/** D1：启用态唯一事实源：<dataDir>/market/installed.json */
export const FILE_MARKET_INSTALLED = "installed.json";
/** 安装落位目录（目录名即条目 id）：<dataDir>/market/items/<id> */
export const DIR_MARKET_ITEMS = "items";
/** 数据目录下的技能目录：<dataDir>/skills/<id>/SKILL.md */
export const DIR_SKILLS = "skills";
/** 数据目录下的产物声明目录：<dataDir>/artifacts/<key>.artifact.json */
export const DIR_ARTIFACTS = "artifacts";
/** 产物声明文件名后缀（目录内即 `<key>.artifact.json`）。 */
export const ARTIFACT_FILE_SUFFIX = ".artifact.json";
/** 工作区产物声明目录（随项目走）：<cwd>/.q/artifacts */
export const WORKSPACE_ARTIFACTS = ".q/artifacts";
/** D2：工作区市场索引（最高优先）：<cwd>/.q/market.json */
export const WORKSPACE_MARKET_INDEX = ".q/market.json";
/** 工作区技能目录：<cwd>/.q/skills */
export const WORKSPACE_SKILLS = ".q/skills";
/** 与 update_plan 共用的计划文件：<cwd>/.q/plan.json */
export const WORKSPACE_PLAN = ".q/plan.json";
/** 旧插件启用态文件（仅兼容读 + 一次性迁移）：<dataDir>/plugins.json */
export const LEGACY_PLUGINS_JSON = "plugins.json";
/** 迁移后的备份文件名 */
export const MIGRATED_PLUGINS_JSON = "plugins.json.migrated.bak";
/** MCP 配置文件：<dataDir>/mcp.json */
export const MCP_CONFIG_JSON = "mcp.json";

/* ---------------- 目录解析（全部相对 dataDir / cwd） ---------------- */

/** 数据目录（FUSION_DATA_DIR 或 <cwd>/.fusion-data），与 memory.ts 同一实现。 */
export function dataDir(): string {
  return resolveDataDir();
}

/** <dataDir>/market */
export function marketDir(root: string = dataDir()): string {
  return path.join(root, DIR_MARKET);
}

/** <dataDir>/market/items（安装落位根） */
export function marketItemsDir(root: string = dataDir()): string {
  return path.join(marketDir(root), DIR_MARKET_ITEMS);
}

/** <dataDir>/market/index.json */
export function marketIndexPath(root: string = dataDir()): string {
  return path.join(marketDir(root), FILE_MARKET_INDEX);
}

/** <dataDir>/market/installed.json */
export function marketInstalledPath(root: string = dataDir()): string {
  return path.join(marketDir(root), FILE_MARKET_INSTALLED);
}

/** <dataDir>/skills */
export function skillsDir(root: string = dataDir()): string {
  return path.join(root, DIR_SKILLS);
}

/** <dataDir>/mcp.json */
export function mcpConfigPath(root: string = dataDir()): string {
  return path.join(root, MCP_CONFIG_JSON);
}

/** <cwd>/.q/market.json（D2 最高优先索引） */
export function workspaceMarketIndex(cwd: string): string {
  return path.join(cwd, WORKSPACE_MARKET_INDEX);
}

/** <cwd>/.q/skills */
export function workspaceSkillsDir(cwd: string): string {
  return path.join(cwd, WORKSPACE_SKILLS);
}

/** <cwd>/.q/plan.json */
export function workspacePlanFile(cwd: string): string {
  return path.join(cwd, WORKSPACE_PLAN);
}

/** <dataDir>/artifacts（用户级产物声明） */
export function artifactsDir(root: string = dataDir()): string {
  return path.join(root, DIR_ARTIFACTS);
}

/** <cwd>/.q/artifacts（项目级产物声明，优先级高于 data） */
export function workspaceArtifactsDir(cwd: string): string {
  return path.join(cwd, WORKSPACE_ARTIFACTS);
}

/**
 * 某个声明目录下 `<key>.artifact.json` 的完整路径。
 * key 由调用方保证已过 `^[a-z][a-z0-9-]{0,63}$` 校验（这里不做二次校验，
 * 但拼接前仍用 basename 兜一道，避免任何调用路径把 `../` 带进来）。
 */
export function artifactFilePath(dir: string, key: string): string {
  return path.join(dir, `${path.basename(key)}${ARTIFACT_FILE_SUFFIX}`);
}

/* ---------------- 文件读写工具 ---------------- */

/** 递归建目录（幂等）。 */
export async function ensureDir(dir: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true });
}

/** 判断路径是否存在（不抛错）。 */
export async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 宽容读取 JSON：文件缺失、内容非法、读失败一律返回 undefined，永不抛错。
 * 需要区分「缺失」与「非法」的调用方请自行读文件。
 */
export async function readJsonSafe<T = unknown>(file: string): Promise<T | undefined> {
  try {
    const text = await fs.readFile(file, "utf8");
    const parsed = JSON.parse(text) as unknown;
    return (parsed ?? undefined) as T | undefined;
  } catch {
    return undefined;
  }
}

/* ---------------- 同一路径的写串行化 ---------------- */

/** 每个绝对路径一条 promise 链，保证同一文件的写操作串行执行。 */
const writeQueues = new Map<string, Promise<unknown>>();

/**
 * 把 fn 排到 `file` 的写队列尾部，保证同一文件的写操作不会交错。
 * fn 抛错不会污染队列（后续任务照常执行），错误原样抛给调用方。
 */
export function serializeQueue<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const previous = writeQueues.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  // 队列尾部只保留「已完成」状态，避免未处理拒绝。
  writeQueues.set(
    key,
    run.then(
      () => undefined,
      () => undefined,
    ),
  );
  return run;
}

/**
 * 原子写 JSON：先写 `<file>.tmp-<pid>-<seq>`，再 rename 覆盖目标。
 * 通过 serializeQueue 保证同一文件串行，避免并发写坏。
 */
export async function writeJsonAtomic(file: string, value: unknown): Promise<void> {
  const text = `${JSON.stringify(value, null, 2)}\n`;
  await serializeQueue(file, async () => {
    await ensureDir(path.dirname(file));
    const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    try {
      await fs.writeFile(tmp, text, "utf8");
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  });
}
