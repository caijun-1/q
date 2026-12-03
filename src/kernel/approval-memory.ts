// T13 审批记忆（approval memory）：把「一次批准」升级为「记住这个工具 / 这个文件夹」。
//
// 安全硬边界（本文件的全部存在意义以此为前提，测试可证明）：
//  1) 记忆只作用于 **ask → auto** 这一段：rpc 只在 `onApprovalRequired` 里查记忆，
//     而该回调只在 Policy 判 `ask` 时被 session 调用。Policy 判 `deny` 的调用永远不走这条路。
//  2) 记忆不解除任何守卫：plan 只读守卫（以及技能白名单等）在审批之后仍然串行执行，
//     因此「记住」过 write_file 也不能在 plan 阶段写文件。
//  3) 记忆按「文件夹 + 工具」区间生效：跨文件夹不继承（避免 A 项目的一次放权泄漏到 B 项目）。
//
// 存储：`<dataDir>/approvals.json`，结构固定 version=1；原子写（临时文件 + rename）；
// 文件损坏 → 备份成 `approvals.json.bad` 后重置为空，绝不抛错（审批链路不能被一个坏文件带崩）。
import * as fs from "node:fs";
import * as path from "node:path";

/** 记忆粒度：单次 / 只记这个工具 / 记住整个文件夹。 */
export type ApprovalScope = "once" | "always_tool" | "always_folder";

/** 命中记忆时的来源（用于 `turn/tool.auto` 通知与 UI 徽标文案）。 */
export type ApprovalVia = "tool" | "folder";

/** key 分隔符：`${folder}\u0000${tool}`。用 NUL 是因为它不可能出现在路径或工具名里。 */
export const APPROVAL_KEY_SEPARATOR = "\u0000";

export const APPROVAL_FILE_NAME = "approvals.json";
export const APPROVAL_BACKUP_NAME = "approvals.json.bad";

/** 一条记忆的时间戳与命中次数。 */
export interface ApprovalStamp {
  at: number;
  count: number;
}

/** approvals.json 的磁盘结构（version 1）。 */
export interface ApprovalSnapshot {
  version: 1;
  /** key = `${folder}\u0000${tool}` */
  tools: Record<string, ApprovalStamp>;
  /** key = `${folder}` */
  folders: Record<string, ApprovalStamp>;
}

/** 供 `approval/memory` 返回的一条记忆。 */
export interface ApprovalMemoryItem {
  /** 可直接传给 `approval/forget` 的 key（folder 或 folder\0tool） */
  key: string;
  folder: string;
  /** 仅 tools 条目有 */
  tool?: string;
  at: number;
  count: number;
}

export interface ApprovalMemoryList {
  tools: ApprovalMemoryItem[];
  folders: ApprovalMemoryItem[];
}

/** 把协议传来的 scope 收敛成合法值（未知值一律按 once 处理，绝不意外放权）。 */
export function normalizeApprovalScope(raw: unknown): ApprovalScope {
  return raw === "always_tool" || raw === "always_folder" ? raw : "once";
}

/** 文件夹归一化：绝对路径 + 空值兜底到 cwd。 */
export function resolveFolderKey(folder: string): string {
  const raw = String(folder ?? "").trim();
  if (!raw) return process.cwd();
  try {
    return path.resolve(raw);
  } catch {
    return raw;
  }
}

/** 组装 tools 的存储 key。 */
export function approvalKey(folder: string, tool: string): string {
  return `${resolveFolderKey(folder)}${APPROVAL_KEY_SEPARATOR}${String(tool ?? "").trim()}`;
}

/** 拆分 tools 的存储 key；结构不对时把整段当作 folder（宽容降级）。 */
export function splitApprovalKey(key: string): { folder: string; tool: string } {
  const index = key.indexOf(APPROVAL_KEY_SEPARATOR);
  if (index < 0) return { folder: key, tool: "" };
  return { folder: key.slice(0, index), tool: key.slice(index + 1) };
}

/** Windows 路径大小写不敏感：比较前折叠；POSIX 保持原样。 */
function foldCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function emptySnapshot(): ApprovalSnapshot {
  return { version: 1, tools: {}, folders: {} };
}

/** 结构校验：任何不符都视为「损坏」，交给调用方走备份 + 重置。 */
function parseSnapshot(raw: unknown): ApprovalSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const version = obj.version;
  const tools = obj.tools;
  const folders = obj.folders;
  if (version !== 1) return null;
  if (!tools || typeof tools !== "object" || Array.isArray(tools)) return null;
  if (!folders || typeof folders !== "object" || Array.isArray(folders)) return null;
  const snapshot = emptySnapshot();
  for (const [key, stamp] of Object.entries(tools as Record<string, unknown>)) {
    const normalized = normalizeStamp(stamp);
    if (normalized) snapshot.tools[key] = normalized;
  }
  for (const [key, stamp] of Object.entries(folders as Record<string, unknown>)) {
    const normalized = normalizeStamp(stamp);
    if (normalized) snapshot.folders[key] = normalized;
  }
  return snapshot;
}

function normalizeStamp(raw: unknown): ApprovalStamp | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const at = typeof obj.at === "number" && Number.isFinite(obj.at) ? obj.at : Date.now();
  const count = typeof obj.count === "number" && Number.isFinite(obj.count) && obj.count > 0 ? Math.trunc(obj.count) : 1;
  return { at, count };
}

/**
 * key 的比较形态：只折叠 **folder 部分**。
 * 理由：Windows 上路径大小写不敏感，但工具名是标识符（`write_file` ≠ `WRITE_FILE`），
 * 把整条 key 一起折叠会让工具名也变成大小写不敏感，属于无意义的放宽。
 */
function foldKey(key: string): string {
  const sep = key.indexOf(APPROVAL_KEY_SEPARATOR);
  if (sep < 0) return foldCase(key);
  return `${foldCase(key.slice(0, sep))}${key.slice(sep)}`;
}

/** 在 map 里按「平台敏感度」查找已存在的 key（避免 Windows 上出现两条只差大小写的记录）。 */
function findExistingKey(map: Record<string, ApprovalStamp>, key: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(map, key)) return key;
  const target = foldKey(key);
  for (const existing of Object.keys(map)) {
    if (foldKey(existing) === target) return existing;
  }
  return undefined;
}

/** 命中即累加次数，否则新建一条。 */
function bump(map: Record<string, ApprovalStamp>, key: string, at: number): void {
  const existing = findExistingKey(map, key);
  if (existing) {
    map[existing] = { at, count: map[existing].count + 1 };
    return;
  }
  map[key] = { at, count: 1 };
}

export class ApprovalMemory {
  /** approvals.json 绝对路径（测试用它断言原子写）。 */
  readonly file: string;
  private state: ApprovalSnapshot;
  /** 最近一次「损坏备份」的落点（便于诊断，不参与逻辑）。 */
  private brokenBackup?: string;

  constructor(dataDir: string) {
    this.file = path.join(resolveFolderKey(dataDir), APPROVAL_FILE_NAME);
    this.state = this.load();
  }

  /** 损坏备份路径（只在本次进程真的发生过降级时存在）。 */
  get backupFile(): string | undefined {
    return this.brokenBackup;
  }

  /**
   * 查询是否已有记忆放行。folder 优先于 tool（folder 是更大的授权面）。
   * @returns "folder" | "tool" | null（null 表示没有记忆，需要正常审批）
   */
  allows(folder: string, tool: string): ApprovalVia | null {
    const dir = resolveFolderKey(folder);
    if (findExistingKey(this.state.folders, dir)) return "folder";
    const name = String(tool ?? "").trim();
    if (!name) return null;
    return findExistingKey(this.state.tools, approvalKey(dir, name)) ? "tool" : null;
  }

  /** 写入一条记忆（once 不落盘）。返回是否真的写成功了。 */
  remember(folder: string, tool: string, scope: ApprovalScope): boolean {
    const dir = resolveFolderKey(folder);
    const at = Date.now();
    if (scope === "always_folder") {
      bump(this.state.folders, dir, at);
    } else if (scope === "always_tool") {
      const name = String(tool ?? "").trim();
      if (!name) return false;
      bump(this.state.tools, approvalKey(dir, name), at);
    } else {
      return false; // once：不改状态、不落盘
    }
    return this.persist();
  }

  /**
   * 撤销一条记忆。`key` 可以是 folder，也可以是 `${folder}\0${tool}`
   * （`approval/memory` 返回的 key 原样传回即可）。
   */
  forget(key: string): boolean {
    const raw = String(key ?? "").trim();
    if (!raw) return false;
    // 兼容人肉输入：`<folder>::<tool>` 等价于内部的 `${folder}\0${tool}`
    // （NUL 打不进终端，CLI 与手写脚本都需要这个友好写法）。
    let target = raw;
    if (!raw.includes(APPROVAL_KEY_SEPARATOR)) {
      const sep = raw.lastIndexOf("::");
      if (sep > 0) target = approvalKey(raw.slice(0, sep), raw.slice(sep + 2));
    }
    let removed = false;
    const toolKey = findExistingKey(this.state.tools, target);
    if (toolKey) {
      delete this.state.tools[toolKey];
      removed = true;
    }
    const folderKey = findExistingKey(this.state.folders, target);
    if (folderKey) {
      delete this.state.folders[folderKey];
      removed = true;
    }
    // 也允许传 folder（前缀）一次性清掉该文件夹下的全部工具记忆。
    if (!removed) {
      const folder = resolveFolderKey(target);
      for (const existing of Object.keys(this.state.tools)) {
        if (foldCase(splitApprovalKey(existing).folder) !== foldCase(folder)) continue;
        delete this.state.tools[existing];
        removed = true;
      }
    }
    if (removed) this.persist();
    return removed;
  }

  /** 列出全部记忆（最近的在前）。 */
  list(): ApprovalMemoryList {
    const folders: ApprovalMemoryItem[] = Object.entries(this.state.folders).map(([key, stamp]) => ({
      key,
      folder: key,
      at: stamp.at,
      count: stamp.count,
    }));
    const tools: ApprovalMemoryItem[] = Object.entries(this.state.tools).map(([key, stamp]) => {
      const { folder, tool } = splitApprovalKey(key);
      return { key, folder, tool, at: stamp.at, count: stamp.count };
    });
    const byRecency = (a: ApprovalMemoryItem, b: ApprovalMemoryItem) => b.at - a.at || b.count - a.count;
    return { tools: tools.sort(byRecency), folders: folders.sort(byRecency) };
  }

  /** 磁盘结构的只读快照（测试断言用）。 */
  snapshot(): ApprovalSnapshot {
    return { version: 1, tools: { ...this.state.tools }, folders: { ...this.state.folders } };
  }

  /* ---------------- 内部：加载 / 原子落盘 / 损坏降级 ---------------- */

  private load(): ApprovalSnapshot {
    let text: string;
    try {
      text = fs.readFileSync(this.file, "utf8");
    } catch (err) {
      // 文件不存在是正常首次运行为；其它读失败同样降级为空（不抛）。
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return emptySnapshot();
      this.quarantine();
      return emptySnapshot();
    }
    try {
      const snapshot = parseSnapshot(JSON.parse(text) as unknown);
      if (snapshot) return snapshot;
    } catch {
      /* JSON 坏了，走下面的备份 */
    }
    this.quarantine();
    return emptySnapshot();
  }

  /** 把损坏文件改名备份（尽力而为：rename 失败就复制 + 删，再失败就放弃）。 */
  private quarantine(): void {
    const backup = path.join(path.dirname(this.file), APPROVAL_BACKUP_NAME);
    try {
      // 先清掉上一次的备份：Windows 上 rename 到已存在目标的行为不够可靠。
      fs.rmSync(backup, { force: true });
    } catch {
      /* 清理失败不影响主流程 */
    }
    try {
      fs.renameSync(this.file, backup);
      this.brokenBackup = backup;
      return;
    } catch {
      /* 跨设备 / 被占用：退化为复制 */
    }
    try {
      fs.copyFileSync(this.file, backup);
      fs.unlinkSync(this.file);
      this.brokenBackup = backup;
    } catch {
      /* 连备份都做不到：放弃，直接以空状态继续（记忆丢失优于链路中断） */
    }
  }

  /** 原子写：同目录临时文件 + rename（崩溃时要么旧内容要么新内容，不会出现半个 JSON）。 */
  private persist(): boolean {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, "utf8");
      fs.renameSync(tmp, this.file);
      return true;
    } catch {
      // 落盘失败不影响本次放行（内存状态已生效），但下次启动会丢这条记忆。
      return false;
    }
  }
}

/* ---------------- 进程内共享实例（rpc 与 routes/approval 必须是同一个写入方） ---------------- */

let shared: { dir: string; memory: ApprovalMemory } | undefined;

/**
 * 按 dataDir 取共享实例：rpc（审批回路）与 routes/approval（查询/撤销）必须共用同一份内存状态，
 * 否则会出现「刚记住但 list 看不到」的双写入方问题（与 market 的 shared store 同一思路）。
 */
export function getSharedApprovalMemory(dataDir: string): ApprovalMemory {
  const dir = resolveFolderKey(dataDir || path.join(process.cwd(), ".fusion-data"));
  if (shared && foldCase(shared.dir) === foldCase(dir)) return shared.memory;
  const memory = new ApprovalMemory(dir);
  shared = { dir, memory };
  return memory;
}

/** 清空共享实例（测试切换 FUSION_DATA_DIR 时调用，避免读到上一个目录的状态）。 */
export function resetSharedApprovalMemory(): void {
  shared = undefined;
}
