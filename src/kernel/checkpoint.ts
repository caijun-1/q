// Turn 级 Checkpoint 时光倒流引擎（v1.0）：
//   - 在每轮首次写文件前自动捕获内容寻址快照（CAS），不污染用户 .git 历史；
//   - 同一 turn 内多次修改同一文件时，始终保留「该轮开始前」的初始状态；
//   - restore 本身会自动生成一条 kind="redo" 反向快照，确保回滚动作本身 100% 可逆。
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  CheckpointDiffResult,
  CheckpointEntryDTO,
  CheckpointFileDiffDTO,
  CheckpointRestoreResult,
} from "../protocol/index";

interface StoredCheckpointFile {
  /** 相对于 cwd 的路径（若在工作区外则为绝对路径）。 */
  path: string;
  /** 绝对路径（用于读写恢复）。 */
  absPath: string;
  existedBefore: boolean;
  /** existedBefore=true 时指向 blobs/<sha256>。 */
  blobHash?: string;
}

interface StoredCheckpoint {
  checkpointId: string;
  sessionId: string;
  turnId: string;
  cwd: string;
  prompt?: string;
  kind: "turn" | "redo";
  createdAt: number;
  files: StoredCheckpointFile[];
}

const MAX_CHECKPOINTS = 80;
const MAX_DIFF_LINES = 120;

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function toDto(cp: StoredCheckpoint): CheckpointEntryDTO {
  return {
    checkpointId: cp.checkpointId,
    sessionId: cp.sessionId,
    turnId: cp.turnId,
    cwd: cp.cwd,
    ...(cp.prompt ? { prompt: cp.prompt } : {}),
    kind: cp.kind,
    createdAt: cp.createdAt,
    files: cp.files.map((f) => ({ path: f.path, existedBefore: f.existedBefore })),
  };
}

/** 从工具入参里提取将被写入/修改的目标文件路径。 */
export function extractWriteTargets(
  toolName: string,
  args: Record<string, unknown>,
  cwd: string,
): string[] {
  const targets: string[] = [];
  if (toolName === "write_file" || toolName === "edit_file") {
    const p = typeof args.path === "string" ? args.path : typeof args.Path === "string" ? args.Path : "";
    if (p.trim()) targets.push(path.resolve(cwd, p.trim()));
  } else if (toolName === "apply_patch") {
    const patch = typeof args.patch === "string" ? args.patch : typeof args.input === "string" ? args.input : "";
    const direct = typeof args.path === "string" ? args.path : "";
    if (direct.trim()) targets.push(path.resolve(cwd, direct.trim()));
    for (const line of patch.split(/\r?\n/)) {
      const m = /^\*\*\* (?:Update|Add|Delete) File:\s*(.+)$/.exec(line.trim());
      if (m?.[1]) targets.push(path.resolve(cwd, m[1].trim()));
    }
  }
  return Array.from(new Set(targets));
}

/** 计算两个文本之间的轻量级行统计与预览片段。 */
function computeLineDiff(beforeText: string | null, afterText: string | null): {
  status: CheckpointFileDiffDTO["status"];
  added: number;
  removed: number;
  preview: string;
} {
  if (beforeText === null && afterText === null) {
    return { status: "unchanged", added: 0, removed: 0, preview: "" };
  }
  if (beforeText === null && afterText !== null) {
    const lines = afterText.split(/\r?\n/);
    const preview = lines
      .slice(0, MAX_DIFF_LINES)
      .map((l) => `+ ${l}`)
      .join("\n");
    return { status: "created", added: lines.length, removed: 0, preview };
  }
  if (beforeText !== null && afterText === null) {
    const lines = beforeText.split(/\r?\n/);
    const preview = lines
      .slice(0, MAX_DIFF_LINES)
      .map((l) => `- ${l}`)
      .join("\n");
    return { status: "deleted", added: 0, removed: lines.length, preview };
  }
  if (beforeText === afterText) {
    return { status: "unchanged", added: 0, removed: 0, preview: "" };
  }
  const a = beforeText!.split(/\r?\n/);
  const b = afterText!.split(/\r?\n/);
  const setA = new Set(a);
  const setB = new Set(b);
  let removed = 0;
  let added = 0;
  const out: string[] = [];
  for (const line of a) {
    if (!setB.has(line)) {
      removed++;
      if (out.length < MAX_DIFF_LINES) out.push(`- ${line}`);
    }
  }
  for (const line of b) {
    if (!setA.has(line)) {
      added++;
      if (out.length < MAX_DIFF_LINES) out.push(`+ ${line}`);
    }
  }
  return {
    status: "modified",
    added: added || (beforeText !== afterText ? 1 : 0),
    removed: removed || (beforeText !== afterText ? 1 : 0),
    preview: out.join("\n"),
  };
}

export class CheckpointManager {
  private baseDir: string;
  private blobsDir: string;
  private indexFile: string;
  private items: StoredCheckpoint[] = [];

  constructor(dataDir: string) {
    this.baseDir = path.join(dataDir, "checkpoints");
    this.blobsDir = path.join(this.baseDir, "blobs");
    this.indexFile = path.join(this.baseDir, "index.json");
    this.load();
  }

  private load(): void {
    try {
      const raw = fs.readFileSync(this.indexFile, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) this.items = parsed as StoredCheckpoint[];
    } catch {
      this.items = [];
    }
  }

  private save(): void {
    fs.mkdirSync(this.blobsDir, { recursive: true });
    if (this.items.length > MAX_CHECKPOINTS) {
      this.items = this.items.slice(-MAX_CHECKPOINTS);
    }
    const tmp = `${this.indexFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.items, null, 2), "utf8");
    fs.renameSync(tmp, this.indexFile);
  }

  private writeBlob(buf: Buffer): string {
    fs.mkdirSync(this.blobsDir, { recursive: true });
    const hash = sha256(buf);
    const dest = path.join(this.blobsDir, hash);
    if (!fs.existsSync(dest)) {
      fs.writeFileSync(dest, buf);
    }
    return hash;
  }

  private readBlob(hash?: string): Buffer | null {
    if (!hash) return null;
    try {
      return fs.readFileSync(path.join(this.blobsDir, hash));
    } catch {
      return null;
    }
  }

  /**
   * 在写操作执行前捕获文件快照。
   * 返回新创建的 CheckpointEntryDTO（若本次是该 turn 第一次捕获），若已存在则仅追加新触及的文件并返回 undefined。
   */
  captureBeforeWrite(params: {
    sessionId: string;
    turnId: string;
    cwd: string;
    prompt?: string;
    absPaths: string[];
  }): CheckpointEntryDTO | undefined {
    if (!params.absPaths.length) return undefined;
    this.load();
    let cp = this.items.find((c) => c.turnId === params.turnId && c.kind === "turn");
    const isNew = !cp;
    if (!cp) {
      cp = {
        checkpointId: `cp_${randomUUID().slice(0, 8)}`,
        sessionId: params.sessionId,
        turnId: params.turnId,
        cwd: params.cwd,
        prompt: params.prompt,
        kind: "turn",
        createdAt: Date.now(),
        files: [],
      };
      this.items.push(cp);
    }
    let changed = false;
    for (const abs of params.absPaths) {
      const normalizedAbs = path.resolve(abs);
      if (cp.files.some((f) => f.absPath === normalizedAbs)) continue;
      const rel = path.relative(params.cwd, normalizedAbs);
      const displayPath = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel.replace(/\\/g, "/") : normalizedAbs;
      if (fs.existsSync(normalizedAbs)) {
        const stat = fs.statSync(normalizedAbs);
        if (!stat.isFile()) continue;
        const buf = fs.readFileSync(normalizedAbs);
        const hash = this.writeBlob(buf);
        cp.files.push({ path: displayPath, absPath: normalizedAbs, existedBefore: true, blobHash: hash });
      } else {
        cp.files.push({ path: displayPath, absPath: normalizedAbs, existedBefore: false });
      }
      changed = true;
    }
    if (!changed && isNew) {
      this.items.pop();
      return undefined;
    }
    if (changed) this.save();
    return isNew ? toDto(cp) : undefined;
  }

  list(sessionId?: string): CheckpointEntryDTO[] {
    this.load();
    const filtered = sessionId ? this.items.filter((c) => c.sessionId === sessionId) : this.items;
    return [...filtered].reverse().map(toDto);
  }

  diff(checkpointId: string): CheckpointDiffResult {
    this.load();
    const cp = this.items.find((c) => c.checkpointId === checkpointId);
    if (!cp) {
      return { checkpointId, files: [] };
    }
    const files: CheckpointFileDiffDTO[] = cp.files.map((f) => {
      const beforeBuf = f.existedBefore ? this.readBlob(f.blobHash) : null;
      const beforeText = beforeBuf ? beforeBuf.toString("utf8") : null;
      let afterText: string | null = null;
      if (fs.existsSync(f.absPath)) {
        try {
          afterText = fs.readFileSync(f.absPath, "utf8");
        } catch {
          afterText = null;
        }
      }
      const d = computeLineDiff(beforeText, afterText);
      return { path: f.path, ...d };
    });
    return { checkpointId, files };
  }

  restore(checkpointId: string): CheckpointRestoreResult {
    this.load();
    const cp = this.items.find((c) => c.checkpointId === checkpointId);
    if (!cp) {
      return {
        restored: false,
        checkpointId,
        restoredFiles: [],
        deletedFiles: [],
        error: `checkpoint not found: ${checkpointId}`,
      };
    }

    // 先对当前磁盘状态拍一条反向 redo 快照，确保回滚操作本身可撤销。
    const redoCp: StoredCheckpoint = {
      checkpointId: `cp_${randomUUID().slice(0, 8)}`,
      sessionId: cp.sessionId,
      turnId: cp.turnId,
      cwd: cp.cwd,
      prompt: cp.prompt,
      kind: "redo",
      createdAt: Date.now(),
      files: [],
    };
    for (const f of cp.files) {
      if (fs.existsSync(f.absPath)) {
        try {
          const buf = fs.readFileSync(f.absPath);
          redoCp.files.push({
            path: f.path,
            absPath: f.absPath,
            existedBefore: true,
            blobHash: this.writeBlob(buf),
          });
        } catch {
          redoCp.files.push({ path: f.path, absPath: f.absPath, existedBefore: false });
        }
      } else {
        redoCp.files.push({ path: f.path, absPath: f.absPath, existedBefore: false });
      }
    }
    this.items.push(redoCp);

    const restoredFiles: string[] = [];
    const deletedFiles: string[] = [];
    for (const f of cp.files) {
      if (f.existedBefore) {
        const buf = this.readBlob(f.blobHash);
        if (buf !== null) {
          fs.mkdirSync(path.dirname(f.absPath), { recursive: true });
          fs.writeFileSync(f.absPath, buf);
          restoredFiles.push(f.path);
        }
      } else if (fs.existsSync(f.absPath)) {
        fs.unlinkSync(f.absPath);
        deletedFiles.push(f.path);
      }
    }
    this.save();
    return {
      restored: true,
      checkpointId,
      redoCheckpointId: redoCp.checkpointId,
      restoredFiles,
      deletedFiles,
      ...(cp.prompt ? { prompt: cp.prompt } : {}),
    };
  }
}
