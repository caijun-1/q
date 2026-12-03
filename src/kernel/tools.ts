// 工具运行时：echo / read_file / write_file / shell / apply_patch / update_plan / web_search / list_files。
// T05 追加 git_status / git_diff / git_commit（只读两个 + 需审批的提交），内核逻辑在 git.ts。
// 工具只负责执行；风险判断与审批由 Policy 层负责（见 policy.ts）。
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { exec } from "node:child_process";
import type { ToolCall, ToolResult } from "../protocol/index";
import { gitCommit, gitDiff, gitStatus } from "./git";
import { assertWritePathAllowed } from "./path-guard";

/** web_search 检索结果（由注入的 searcher 提供，工具本身不编造内容）。 */
export interface WebSearchResult {
  title: string;
  url: string;
  snippet: string;
}

/** 检索后端注入点：无注入时 web_search 只返回 offline 标记。 */
export type WebSearcher = (query: string, limit: number) => Promise<WebSearchResult[]>;

export interface ToolContext {
  cwd: string;
  /** 当前轮使用的模型（供子代理等工具复用同一模型）。 */
  model?: string;
  /** 可选：注入的联网检索实现（测试或上层装配可用本地假实现替换）。 */
  searcher?: WebSearcher;
}

export interface Tool {
  name: string;
  description: string;
  /** JSON Schema（用于转成各 Provider 的 tools 定义）。 */
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: ToolContext): Promise<string>;
}

/** 审批前展示给用户的变更预览（写入 diff / 待执行命令）。 */
export interface ToolPreview {
  kind: "diff" | "command";
  path?: string;
  command?: string;
  isNew?: boolean;
  added?: number;
  removed?: number;
  diff?: string;
  truncated?: boolean;
}

const DEFAULT_CTX: ToolContext = { cwd: process.cwd() };
const CAS_OUTPUT_THRESHOLD = 8192;

function validateToolArgs(schema: Record<string, unknown> | undefined, args: Record<string, unknown>): string | null {
  if (!schema || typeof schema !== "object") return null;
  const required = Array.isArray(schema.required) ? schema.required : [];
  const missing = required.filter((k) => typeof k === "string" && (args[k] === undefined || args[k] === null || args[k] === ""));
  if (missing.length) {
    return `参数缺失 (${missing.join(", ")})，请按工具 Schema 补全后重试。`;
  }
  const props = (schema.properties ?? {}) as Record<string, { type?: string }>;
  for (const [key, val] of Object.entries(args)) {
    const expected = props[key]?.type;
    if (!expected || val === undefined || val === null) continue;
    const actual = Array.isArray(val) ? "array" : typeof val;
    if (expected === "integer" && (typeof val !== "number" || !Number.isInteger(val))) {
      return `参数 ${key} 期望 integer，实际为 ${actual}，请修正后重试。`;
    }
    if (expected !== "integer" && expected !== actual) {
      return `参数 ${key} 期望 ${expected}，实际为 ${actual}，请修正后重试。`;
    }
  }
  return null;
}

async function offloadLargeOutput(content: string, cwd: string): Promise<string> {
  if (content.length <= CAS_OUTPUT_THRESHOLD) return content;
  const blobId = createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
  try {
    const dir = path.join(cwd || process.cwd(), ".q", "blobs");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, blobId), content, "utf8");
    const head = content.slice(0, 2000);
    const tail = content.slice(-1000);
    return `${head}\n\n... [输出共 ${content.length} 字符，已自动归档至 blob_id="${blobId}"；可用 read_blob(id="${blobId}", offset, limit) 按需分段读取] ...\n\n${tail}`;
  } catch {
    return content;
  }
}

export class ToolRuntime {
  private tools = new Map<string, Tool>();

  register(tool: Tool): void {
    this.tools.set(tool.name, tool);
  }
  unregister(name: string): void {
    this.tools.delete(name);
  }
  has(name: string): boolean {
    return this.tools.has(name);
  }
  list(): Tool[] {
    return [...this.tools.values()];
  }
  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  async execute(call: ToolCall, ctx: ToolContext = DEFAULT_CTX): Promise<ToolResult> {
    const tool = this.tools.get(call.name);
    if (!tool) {
      return { id: call.id, name: call.name, ok: false, content: `unknown tool: ${call.name}` };
    }
    const args = call.args ?? {};
    const schemaErr = validateToolArgs(tool.parameters as Record<string, unknown>, args);
    if (schemaErr) {
      return { id: call.id, name: call.name, ok: false, content: `schema error (${call.name}): ${schemaErr}` };
    }
    try {
      const raw = await tool.run(args, ctx);
      const content = call.name === "read_blob" ? raw : await offloadLargeOutput(raw, ctx.cwd);
      return { id: call.id, name: call.name, ok: true, content };
    } catch (err) {
      return { id: call.id, name: call.name, ok: false, content: `tool error: ${(err as Error).message}` };
    }
  }
}

export const echoTool: Tool = {
  name: "echo",
  description: "原样返回输入文本（最小验证工具）。",
  parameters: {
    type: "object",
    properties: { text: { type: "string", description: "要回显的文本" } },
    required: ["text"],
  },
  async run(args) {
    return String(args.text ?? "");
  },
};

export const readFileTool: Tool = {
  name: "read_file",
  description: "读取工作区内的文本文件（UTF-8）。",
  parameters: {
    type: "object",
    properties: { path: { type: "string", description: "相对工作目录的文件路径" } },
    required: ["path"],
  },
  async run(args, ctx) {
    return await fs.readFile(resolvePath(ctx, args.path), "utf8");
  },
};

export const writeFileTool: Tool = {
  name: "write_file",
  description: "写入（覆盖）工作区内的文本文件，必要时创建父目录。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作目录的文件路径" },
      content: { type: "string", description: "要写入的完整文本" },
    },
    required: ["path", "content"],
  },
  async run(args, ctx) {
    const target = resolveInside(ctx, args.path);
    // T12：路径黑名单（.git / 凭据目录 / 系统目录）在落盘前硬拦，命中直接抛错。
    assertWritePathAllowed(ctx.cwd, target, "write");
    await fs.mkdir(path.dirname(target), { recursive: true });
    const content = String(args.content ?? "");
    await fs.writeFile(target, content, "utf8");
    return `已写入 ${target}（${content.length} 字符）`;
  },
};

export const shellTool: Tool = {
  name: "shell",
  description: "在工作目录执行一条 shell 命令（30 秒超时）。",
  parameters: {
    type: "object",
    properties: { command: { type: "string", description: "要执行的命令" } },
    required: ["command"],
  },
  run(args, ctx) {
    const command = String(args.command ?? "");
    return new Promise<string>((resolve) => {
      // Windows 控制台默认 GBK（CP936），按 UTF-8 解码会变成乱码。
      exec(
        command,
        {
          cwd: ctx.cwd,
          timeout: 30_000,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
          encoding: "buffer",
        },
        (err, stdout, stderr) => {
          const rawCode = err ? (err as unknown as { code?: unknown }).code : 0;
          const code = typeof rawCode === "number" ? rawCode : err ? 1 : 0;
          const out = decodeOutput(stdout as Buffer).trimEnd();
          const errOut = decodeOutput(stderr as Buffer).trimEnd();
          resolve(
            `exit=${code}${out ? `\nstdout:\n${out}` : ""}${errOut ? `\nstderr:\n${errOut}` : ""}`,
          );
        },
      );
    });
  },
};

/** 优先 UTF-8；出现替换字符时按 Windows 的 GBK 再解一次。 */
function decodeOutput(buf: Buffer | undefined): string {
  if (!buf || buf.length === 0) return "";
  const utf8 = buf.toString("utf8");
  if (process.platform !== "win32" || !utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gbk").decode(buf);
  } catch {
    return utf8;
  }
}

function resolvePath(ctx: ToolContext, raw: unknown): string {
  const p = String(raw ?? "").trim();
  if (!p) throw new Error("path required");
  return path.resolve(ctx.cwd, p);
}

/** 写入类工具自保：解析后必须仍位于 cwd 内（path.relative 在 Windows 上大小写不敏感）。 */
function resolveInside(ctx: ToolContext, raw: unknown): string {
  const target = resolvePath(ctx, raw);
  const rel = path.relative(ctx.cwd, target);
  if (rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    throw new Error(`path outside workspace: ${String(raw)}`);
  }
  return target;
}

/** 拒绝经符号链接逃逸出工作区的路径（目标本身或其任一级父目录）。 */
async function assertNoSymlinkEscape(root: string, target: string): Promise<void> {
  const rel = path.relative(root, target);
  let cur = root;
  for (const seg of rel.split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    let stat;
    try {
      stat = await fs.lstat(cur);
    } catch {
      return; // 尚未创建的路径段，无链接可逃逸。
    }
    if (stat.isSymbolicLink()) throw new Error(`refusing symlink path: ${seg}`);
  }
}

/* ---------------- apply_patch：Codex 风格补丁（解析 + 原子落盘） ---------------- */

type PatchLineType = " " | "+" | "-";
interface PatchLine {
  type: PatchLineType;
  text: string;
}
/** 一个 @@ 段（导出供 T12 的「是否基于当前内容」判定复用同一份结构）。 */
export interface PatchHunk {
  header: string;
  lines: PatchLine[];
}
export type PatchOp =
  | { kind: "add"; path: string; lines: string[] }
  | { kind: "delete"; path: string }
  | { kind: "update"; path: string; hunks: PatchHunk[] };

/** 按 `*** ` 指令分块解析补丁；@@ 段内逐行按前缀分类，不做任何模糊匹配。 */
export function parsePatch(raw: string): PatchOp[] {
  const lines = raw.replace(/\r\n?/g, "\n").split("\n");
  while (lines.length && lines[0] === "") lines.shift();
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  if (!lines.length || lines[0].trim() !== "*** Begin Patch") {
    throw new Error("apply_patch: patch must start with *** Begin Patch");
  }

  const ops: PatchOp[] = [];
  let current: PatchOp | undefined;
  let ended = false;
  let i = 1;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith("*** ")) {
      const directive = line.trim();
      if (directive === "*** End Patch") {
        ended = true;
        i++;
        break;
      }
      const m = /^\*\*\* (Update|Add|Delete) File:\s*(.+?)\s*$/.exec(directive);
      if (!m) throw new Error(`apply_patch: unsupported directive: ${directive}`);
      const filePath = m[2].trim();
      if (!filePath) throw new Error(`apply_patch: empty path in ${directive}`);
      if (m[1] === "Add") current = { kind: "add", path: filePath, lines: [] };
      else if (m[1] === "Delete") current = { kind: "delete", path: filePath };
      else current = { kind: "update", path: filePath, hunks: [] };
      ops.push(current);
      i++;
      continue;
    }
    if (!current) throw new Error(`apply_patch: unexpected line before file directive: ${line}`);
    if (line.startsWith("@@")) {
      if (current.kind !== "update") throw new Error("apply_patch: @@ only valid in Update File");
      current.hunks.push({ header: line.trim(), lines: [] });
      i++;
      continue;
    }
    if (current.kind === "add") {
      if (!line.startsWith("+")) throw new Error(`apply_patch: Add File line must start with +: ${line}`);
      current.lines.push(line.slice(1));
      i++;
      continue;
    }
    if (current.kind === "delete") {
      if (line.trim() !== "") throw new Error(`apply_patch: Delete File must not contain lines: ${line}`);
      i++;
      continue;
    }
    const hunk = current.hunks[current.hunks.length - 1];
    if (!hunk) throw new Error(`apply_patch: expected @@ before content line: ${line}`);
    if (line.startsWith("+")) hunk.lines.push({ type: "+", text: line.slice(1) });
    else if (line.startsWith("-")) hunk.lines.push({ type: "-", text: line.slice(1) });
    else hunk.lines.push({ type: " ", text: line.startsWith(" ") ? line.slice(1) : line });
    i++;
  }
  if (!ended) throw new Error("apply_patch: missing *** End Patch");

  const seen = new Set<string>();
  for (const op of ops) {
    const key = op.path.replace(/\\/g, "/");
    if (seen.has(key)) throw new Error(`apply_patch: duplicate path: ${op.path}`);
    seen.add(key);
  }
  return ops;
}

function splitTextLines(text: string): { lines: string[]; trailingNewline: boolean } {
  const normalized = text.replace(/\r\n?/g, "\n");
  const trailingNewline = normalized.endsWith("\n");
  const body = trailingNewline ? normalized.slice(0, -1) : normalized;
  return { lines: body.length ? body.split("\n") : [], trailingNewline };
}

/** 精确匹配连续上下文（含 - 行），找不到即报错；返回下一段的搜索起点。 */
function applyPatchHunk(lines: string[], hunk: PatchHunk, searchFrom: number): number {
  const oldLines: string[] = [];
  const newLines: string[] = [];
  for (const l of hunk.lines) {
    if (l.type !== "+") oldLines.push(l.text);
    if (l.type !== "-") newLines.push(l.text);
  }
  let index = -1;
  if (oldLines.length === 0) {
    index = Math.min(searchFrom, lines.length);
  } else {
    for (let i = searchFrom; i + oldLines.length <= lines.length; i++) {
      let match = true;
      for (let j = 0; j < oldLines.length; j++) {
        if (lines[i + j] !== oldLines[j]) {
          match = false;
          break;
        }
      }
      if (match) {
        index = i;
        break;
      }
    }
  }
  if (index < 0) throw new Error(`apply_patch: context not found in ${hunk.header || "@@"}`);
  lines.splice(index, oldLines.length, ...newLines);
  return index + newLines.length;
}

/**
 * 预判一组 hunk 能否完整应用到给定内容（T12 dirty worktree 守卫用）。
 *
 * 存在的意义是「单一判定源」：守卫的「能绕就绕」与执行期的失败点必须完全一致，
 * 否则会出现「预判说能、落地时炸」的漂移。因此这里直接复用 `splitTextLines` /
 * `applyPatchHunk`，在副本上试跑一遍，任何一段匹配不上就返回 false。
 * 空 hunk 列表视为无改动（不吞任何内容）→ true。
 */
export function patchHunksMatch(content: string, hunks: PatchHunk[]): boolean {
  const { lines } = splitTextLines(content);
  const buffer = [...lines];
  let cursor = 0;
  try {
    for (const hunk of hunks) cursor = applyPatchHunk(buffer, hunk, cursor);
    return true;
  } catch {
    return false;
  }
}

interface PatchSnapshot {
  target: string;
  existed: boolean;
  original: string;
  final?: string;
  remove?: boolean;
}

function directiveLabel(op: PatchOp): string {
  return op.kind === "add" ? "Add File" : op.kind === "delete" ? "Delete File" : "Update File";
}

/**
 * 单条指令失败时的整体失败说明。
 * 为什么要拼这么长：apply_patch 是原子写入，用户看到「失败」第一反应是去翻目录看有没有半截文件。
 * 所以必须一次说清「第几条、哪一类指令、哪个文件、为什么、其余为什么没执行、磁盘到底动没动」。
 */
export function patchFailureMessage(total: number, index: number, op: PatchOp | undefined, error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  if (index < 0 || !op) return `补丁未应用：${reason}。磁盘无变化。`;
  const rest = total - 1;
  const tail = rest > 0 ? `其余 ${rest} 条指令因原子性未执行，磁盘无变化。` : "磁盘无变化。";
  return `补丁未应用：第 ${index + 1} 条指令（${directiveLabel(op)}: ${op.path}）失败：${reason}。${tail}`;
}

async function runApplyPatch(args: Record<string, unknown>, ctx: ToolContext): Promise<string> {
  const raw = typeof args.patch === "string" ? args.patch : "";
  if (!raw.trim()) throw new Error("patch required");
  const ops = parsePatch(raw);
  const snapshots: PatchSnapshot[] = [];
  const added: string[] = [];
  const updated: string[] = [];
  const deleted: string[] = [];

  // 阶段一：全部解析到内存，校验路径与前置条件，此时不写任何文件。
  // 用下标而不是 for...of：失败消息要报「第几条指令」，没有下标就只能说"补丁失败"。
  let currentIndex = -1;
  try {
    for (const op of ops) {
      currentIndex += 1;
      const target = resolveInside(ctx, op.path);
      await assertNoSymlinkEscape(ctx.cwd, target);
      // T12：补丁的三种指令都要过路径黑名单（删除用 delete 语义，多一条「不得指向工作区根」）。
      assertWritePathAllowed(ctx.cwd, target, op.kind === "delete" ? "delete" : "write");
      const display = op.path.replace(/\\/g, "/");
      if (op.kind === "add") {
        const exists = await fs
          .stat(target)
          .then(() => true)
          .catch(() => false);
        if (exists) throw new Error(`apply_patch: file already exists: ${op.path}`);
        snapshots.push({ target, existed: false, original: "", final: op.lines.join("\n") + (op.lines.length ? "\n" : "") });
        added.push(display);
        continue;
      }
      let original = "";
      try {
        original = await fs.readFile(target, "utf8");
      } catch {
        throw new Error(`apply_patch: file not found: ${op.path}`);
      }
      if (op.kind === "delete") {
        snapshots.push({ target, existed: true, original, remove: true });
        deleted.push(display);
        continue;
      }
      const { lines, trailingNewline } = splitTextLines(original);
      let cursor = 0;
      for (const hunk of op.hunks) cursor = applyPatchHunk(lines, hunk, cursor);
      snapshots.push({
        target,
        existed: true,
        original,
        final: lines.join("\n") + (trailingNewline ? "\n" : ""),
      });
      updated.push(display);
    }
  } catch (err) {
    // 原始错误文本原样保留在 reason 里：path-guard 的 code 与冒烟断言都依赖它
    throw new Error(patchFailureMessage(ops.length, currentIndex, ops[currentIndex], err));
  }

  // 阶段二：一次性落盘；任何一步失败都按快照逆序回滚，保证整批原子性。
  let committed = 0;
  try {
    for (const snap of snapshots) {
      if (snap.remove) {
        await fs.unlink(snap.target);
      } else {
        await fs.mkdir(path.dirname(snap.target), { recursive: true });
        await fs.writeFile(snap.target, snap.final ?? "", "utf8");
      }
      committed++;
    }
  } catch (err) {
    for (let i = committed - 1; i >= 0; i--) {
      const snap = snapshots[i];
      try {
        if (snap.existed) {
          await fs.mkdir(path.dirname(snap.target), { recursive: true });
          await fs.writeFile(snap.target, snap.original, "utf8");
        } else {
          await fs.unlink(snap.target).catch(() => {});
        }
      } catch {
        /* 回滚尽力而为，原始错误继续上抛 */
      }
    }
    // 不在 catch 里 throw err：原始错误只说"写失败"，用户需要知道回滚过几条、还要不要自己检查
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(
      `补丁写入失败：${reason}。已回滚 ${committed} 条已写入的改动，请用 git_status 确认工作区是否干净。`,
    );
  }

  const rows = [
    ...added.map((p) => `  A ${p}`),
    ...updated.map((p) => `  M ${p}`),
    ...deleted.map((p) => `  D ${p}`),
  ];
  return [
    `apply_patch ok: added=${added.length} deleted=${deleted.length} updated=${updated.length}`,
    ...rows,
  ].join("\n");
}

export const applyPatchTool: Tool = {
  name: "apply_patch",
  description:
    "Codex 风格补丁：以 *** Begin Patch / *** Update File / *** Add File / *** Delete File / @@ / +/- 行描述变更；按上下文精确定位，整批原子写入（失败不落盘）。参数 patch 为补丁全文。",
  parameters: {
    type: "object",
    properties: { patch: { type: "string", description: "完整的 *** Begin Patch ... *** End Patch 文本" } },
    required: ["patch"],
  },
  run: runApplyPatch,
};

/* ---------------- git 工具（T05，D5）：status / diff 只读，commit 需审批 ---------------- */

/** git 结构化错误的文本形态（`<code>: <message>`，便于客户端分流）。 */
function gitFailure(error: { code?: string; message?: string } | undefined): string {
  const code = error?.code ?? "git_failed";
  const message = error?.message ?? "git 调用失败";
  return message.startsWith(`${code}:`) ? message : `${code}: ${message}`;
}

/** 只读：查看分支与变更清单（含 `??` untracked）。 */
export const gitStatusTool: Tool = {
  name: "git_status",
  description:
    "查看 git 工作区状态（只读）：当前分支、上游、变更文件清单（含 ?? untracked）。不是 git 仓库或没有 git 可执行文件时返回可读错误，不执行任何写操作。",
  parameters: { type: "object", properties: {}, required: [] },
  async run(_args, ctx) {
    const res = await gitStatus(ctx.cwd);
    if (!res.ok) throw new Error(gitFailure(res.error));
    const lines = [
      `git_status ok: branch=${res.branch ?? "(unknown)"}${res.upstream ? ` upstream=${res.upstream}` : ""} clean=${
        res.clean
      } files=${res.files.length}`,
    ];
    for (const file of res.files) {
      lines.push(`${file.status}\t${file.staged ? "[staged] " : ""}${file.path}`);
    }
    if (!res.files.length) lines.push("(工作区干净)");
    return lines.join("\n");
  },
};

/** 只读：查看 diff（支持 path / staged / stat，超限截断）。 */
export const gitDiffTool: Tool = {
  name: "git_diff",
  description:
    "查看 git 差异（只读）。可选 path 限定单个路径（必须在工作区内）、staged 只看已暂存、stat 只看统计、maxChars 限制返回长度（超出会标注截断）。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "可选：限定路径（相对工作区）" },
      staged: { type: "boolean", description: "只看已暂存（git diff --cached）" },
      stat: { type: "boolean", description: "只看统计（git diff --stat）" },
      maxChars: { type: "number", description: "返回字符上限（默认 20000）" },
    },
    required: [],
  },
  async run(args, ctx) {
    const res = await gitDiff(ctx.cwd, {
      path: typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined,
      staged: args.staged === true,
      stat: args.stat === true,
      maxChars: typeof args.maxChars === "number" ? args.maxChars : undefined,
    });
    if (!res.ok) throw new Error(gitFailure(res.error));
    const header = `git_diff ok: staged=${args.staged === true} stat=${args.stat === true} truncated=${res.truncated}`;
    return res.text.trim() ? `${header}\n${res.text}` : `${header}\n(无差异)`;
  },
};

/** 写操作：提交（message 必填；默认 add -u，新文件需显式 paths；禁 -a/--amend/--no-verify）。 */
export const gitCommitTool: Tool = {
  name: "git_commit",
  description:
    "提交当前改动（需用户审批）。message 必填（不会自动生成）。默认执行 git add -u，只提交已跟踪文件的修改；新增文件必须在 paths 里显式列出。不拼接 -a / --amend / --no-verify，不执行 push。返回短哈希与实际提交的文件清单。",
  parameters: {
    type: "object",
    properties: {
      message: { type: "string", description: "提交信息（必填，不会自动生成）" },
      paths: {
        type: "array",
        items: { type: "string" },
        description: "可选：显式暂存并提交的路径（相对工作区）；新文件必须走这里",
      },
    },
    required: ["message"],
  },
  async run(args, ctx) {
    const message = String(args.message ?? "").trim();
    if (!message) throw new Error("git_commit: message required");
    const paths = Array.isArray(args.paths)
      ? args.paths.map((p) => String(p)).filter((p) => p.trim().length > 0)
      : [];
    const res = await gitCommit(ctx.cwd, { message, ...(paths.length ? { paths } : {}) });
    if (!res.ok) throw new Error(gitFailure(res.error));
    const lines = [`git_commit ok: ${res.hash ?? "(unknown)"} committed=${res.committed.length}`];
    for (const file of res.committed) lines.push(`  ${file}`);
    if (res.skippedUntracked?.length) {
      lines.push(`skipped_untracked (未提交，需显式 paths)：${res.skippedUntracked.join(", ")}`);
    }
    return lines.join("\n");
  },
};

/** git 三工具（由 routes/git.ts 按 depth 注册，不进默认运行时）。 */
export function createGitTools(): Tool[] {
  return [gitStatusTool, gitDiffTool, gitCommitTool];
}

/* ---------------- update_plan：本地计划状态 ---------------- */

export type PlanStatus = "pending" | "in_progress" | "done";
export interface PlanStep {
  step: string;
  status: PlanStatus;
}

const PLAN_STATUSES: PlanStatus[] = ["pending", "in_progress", "done"];

function normalizePlanStatus(raw: unknown): PlanStatus {
  const status = String(raw ?? "pending");
  if (!PLAN_STATUSES.includes(status as PlanStatus)) {
    throw new Error(`update_plan: invalid status: ${status}`);
  }
  return status as PlanStatus;
}

function normalizePlan(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) throw new Error("update_plan: plan must be an array");
  return raw.map((item, i) => {
    if (!item || typeof item !== "object") throw new Error(`update_plan: step ${i} must be an object`);
    const obj = item as Record<string, unknown>;
    const step = String(obj.step ?? "").trim();
    if (!step) throw new Error(`update_plan: step ${i} is empty`);
    return { step, status: normalizePlanStatus(obj.status ?? "pending") };
  });
}

async function readSavedPlan(file: string): Promise<PlanStep[]> {
  try {
    return normalizePlan(JSON.parse(await fs.readFile(file, "utf8")));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

export const updatePlanTool: Tool = {
  name: "update_plan",
  description:
    "更新工作区 .q/plan.json 中的步骤状态（纯本地，不联网）。两种用法：直接传 plan 数组整体替换；或用 op 增量操作（add / update / clear，update 用 index 或 step 定位）。返回当前计划摘要文本。",
  parameters: {
    type: "object",
    properties: {
      plan: {
        type: "array",
        description: "可选：完整步骤列表 [{step, status}]，status 取 pending/in_progress/done",
        items: {
          type: "object",
          properties: {
            step: { type: "string" },
            status: { type: "string", enum: ["pending", "in_progress", "done"] },
          },
          required: ["step", "status"],
        },
      },
      op: { type: "string", description: "可选增量操作：add / update / clear", enum: ["add", "update", "clear"] },
      step: { type: "string", description: "add 时新增步骤名；update 时按步骤名定位" },
      index: { type: "number", description: "update 时按序号定位（优先于 step）" },
      status: { type: "string", description: "add/update 时的状态", enum: ["pending", "in_progress", "done"] },
    },
    required: [],
  },
  async run(args, ctx) {
    const file = resolveInside(ctx, ".q/plan.json");
    let plan = await readSavedPlan(file);
    if (Array.isArray(args.plan)) {
      plan = normalizePlan(args.plan);
    } else {
      const op = String(args.op ?? "").trim();
      if (op === "clear") {
        plan = [];
      } else if (op === "add") {
        const step = String(args.step ?? "").trim();
        if (!step) throw new Error("update_plan: step required for add");
        plan.push({ step, status: normalizePlanStatus(args.status ?? "pending") });
      } else if (op === "update") {
        const idx =
          typeof args.index === "number"
            ? args.index
            : plan.findIndex((s) => s.step === String(args.step ?? ""));
        if (idx < 0 || idx >= plan.length) throw new Error("update_plan: step not found");
        plan[idx] = { ...plan[idx], status: normalizePlanStatus(args.status ?? "pending") };
      } else {
        throw new Error("update_plan: plan array or op required");
      }
    }
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, JSON.stringify(plan, null, 2) + "\n", "utf8");
    const counts = { pending: 0, in_progress: 0, done: 0 };
    for (const s of plan) counts[s.status]++;
    return [
      `update_plan ok: ${plan.length} steps (pending=${counts.pending} in_progress=${counts.in_progress} done=${counts.done})`,
      ...plan.map((s, i) => `${i + 1}. [${s.status}] ${s.step}`),
      `saved: ${path.relative(ctx.cwd, file).split(path.sep).join("/")}`,
    ].join("\n");
  },
};

/* ---------------- web_search：可注入检索后端，无后端则明确 offline ---------------- */

export function createWebSearchTool(injected?: WebSearcher): Tool {
  return {
    name: "web_search",
    description:
      "联网检索（结果由上层注入的 searcher 提供）。无注入后端时返回 offline 标记与空结果，不编造任何条目。参数 query 必填，limit 可选（1-10，默认 5）。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词" },
        limit: { type: "number", description: "最多返回条数（1-10，默认 5）" },
      },
      required: ["query"],
    },
    async run(args, ctx) {
      const query = String(args.query ?? "").trim();
      if (!query) throw new Error("web_search: query required");
      let limit = Number(args.limit ?? 5);
      if (!Number.isFinite(limit)) limit = 5;
      limit = Math.max(1, Math.min(10, Math.trunc(limit)));
      const searcher = injected ?? ctx.searcher;
      if (!searcher) {
        return `web_search: search backend unavailable (offline)\nquery: ${query}\nresults: 0 (offline)`;
      }
      const raw = await searcher(query, limit);
      if (!Array.isArray(raw)) throw new Error("web_search: searcher must return an array");
      const results = raw.slice(0, limit).map((r) => ({
        title: String(r?.title ?? ""),
        url: String(r?.url ?? ""),
        snippet: String(r?.snippet ?? ""),
      }));
      if (results.length === 0) return `web_search: query: ${query}\nresults: 0 (no_result)`;
      return [
        `web_search: query: ${query} results=${results.length}`,
        ...results.map(
          (r, i) => `${i + 1}. ${r.title}\n   ${r.url}\n   ${r.snippet}`,
        ),
      ].join("\n");
    },
  };
}

export const webSearchTool = createWebSearchTool();

/* ---------------- list_files：受深度与忽略规则约束的目录列举 ---------------- */

const DEFAULT_IGNORED_DIRS = ["node_modules", ".git", "dist", "build", "out", ".q", "coverage", ".cache"];
const MAX_LIST_ENTRIES = 500;

export const listFilesTool: Tool = {
  name: "list_files",
  description:
    "列举工作区内的相对路径（文件或目录，目录以 / 结尾）。参数 path 默认工作目录，maxDepth 默认 2（0-10），ignore 可追加忽略的目录/文件名；默认忽略 node_modules/.git/dist 等。最多返回 500 条。",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "相对工作目录的起始路径" },
      maxDepth: { type: "number", description: "递归深度上限（默认 2）" },
      ignore: { type: "array", items: { type: "string" }, description: "追加忽略的名称" },
    },
    required: [],
  },
  async run(args, ctx) {
    const root = resolveInside(ctx, args.path ?? ".");
    let maxDepth = Number(args.maxDepth ?? 2);
    if (!Number.isFinite(maxDepth)) maxDepth = 2;
    maxDepth = Math.max(0, Math.min(10, Math.trunc(maxDepth)));
    const extraIgnore = Array.isArray(args.ignore) ? args.ignore.map((v) => String(v)) : [];
    const ignored = new Set([...DEFAULT_IGNORED_DIRS, ...extraIgnore].filter(Boolean));
    const entries: string[] = [];
    let truncated = false;

    const walk = async (dir: string, depth: number): Promise<void> => {
      if (truncated) return;
      const children = await fs.readdir(dir, { withFileTypes: true });
      children.sort((a, b) => a.name.localeCompare(b.name));
      for (const child of children) {
        if (truncated) return;
        const abs = path.join(dir, child.name);
        const rel = path.relative(root, abs).split(path.sep).join("/");
        if (ignored.has(child.name) || rel.split("/").some((seg) => ignored.has(seg))) continue;
        if (child.isDirectory()) {
          entries.push(rel + "/");
          if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true;
            return;
          }
          if (depth < maxDepth) await walk(abs, depth + 1);
        } else if (child.isFile()) {
          entries.push(rel);
          if (entries.length >= MAX_LIST_ENTRIES) {
            truncated = true;
            return;
          }
        }
      }
    };
    await walk(root, 0);
    return [
      `list_files: ${entries.length} entries (maxDepth=${maxDepth}, truncated=${truncated})`,
      ...entries.map((e) => `  ${e}`),
    ].join("\n");
  },
};

/* ---------------- 审批前预览：写入 diff / 待执行命令 ---------------- */

const MAX_DIFF_LINES = 300;
const MAX_PREVIEW_CHARS = 8000;

/** 行级 diff（先裁剪公共前后缀，再对中间段做 LCS），超过上限时退化为整体替换。 */
function diffLines(oldText: string, newText: string): Array<{ type: " " | "+" | "-"; text: string }> {
  // 去掉结尾换行带来的空行，让预览更紧凑。
  const a = oldText.length ? oldText.replace(/\n$/, "").split("\n") : [];
  const b = newText.length ? newText.replace(/\n$/, "").split("\n") : [];
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);
  const ops: Array<{ type: " " | "+" | "-"; text: string }> = [];
  for (let i = 0; i < start; i++) ops.push({ type: " ", text: a[i] });
  if (midA.length * midB.length > 1_500_000) {
    for (const line of midA) ops.push({ type: "-", text: line });
    for (const line of midB) ops.push({ type: "+", text: line });
  } else {
    // LCS 动态规划（限制在可接受的规模内）。
    const rows = midA.length + 1;
    const cols = midB.length + 1;
    const dp = new Uint32Array(rows * cols);
    for (let i = midA.length - 1; i >= 0; i--) {
      for (let j = midB.length - 1; j >= 0; j--) {
        dp[i * cols + j] = midA[i] === midB[j]
          ? dp[(i + 1) * cols + j + 1] + 1
          : Math.max(dp[(i + 1) * cols + j], dp[i * cols + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midA.length && j < midB.length) {
      if (midA[i] === midB[j]) {
        ops.push({ type: " ", text: midA[i] });
        i++;
        j++;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        ops.push({ type: "-", text: midA[i++] });
      } else {
        ops.push({ type: "+", text: midB[j++] });
      }
    }
    while (i < midA.length) ops.push({ type: "-", text: midA[i++] });
    while (j < midB.length) ops.push({ type: "+", text: midB[j++] });
  }
  for (let i = endA; i < a.length; i++) ops.push({ type: " ", text: a[i] });
  return ops;
}

/**
 * 生成工具调用的审批预览。覆盖 write_file（unified 风格 diff）、shell（命令文本）
 * 与 apply_patch（补丁摘要 + 原文）；其他工具返回 undefined。读取旧文件失败时按「新文件」处理。
 */
export async function buildToolPreview(
  call: ToolCall,
  ctx: ToolContext = DEFAULT_CTX,
): Promise<ToolPreview | undefined> {
  if (call.name === "shell") {
    const command = String(call.args?.command ?? "").trim();
    return command ? { kind: "command", command } : undefined;
  }
  if (call.name === "apply_patch") {
    const patch = String(call.args?.patch ?? "");
    if (!patch.trim()) return undefined;
    let add = 0;
    let update = 0;
    let del = 0;
    try {
      for (const op of parsePatch(patch)) {
        if (op.kind === "add") add++;
        else if (op.kind === "delete") del++;
        else update++;
      }
    } catch {
      /* 坏补丁也展示原文，交给执行阶段报错 */
    }
    const header = `apply_patch (add=${add} update=${update} delete=${del})`;
    const truncated = patch.length > MAX_PREVIEW_CHARS;
    return {
      kind: "command",
      command: `${header}\n${truncated ? patch.slice(0, MAX_PREVIEW_CHARS) : patch}`,
      truncated,
    };
  }
  if (call.name === "git_commit") {
    // 审批前展示：将执行的命令 + 待提交文件清单（含新增文件的提示）。
    const message = String(call.args?.message ?? "").trim();
    const explicit = Array.isArray(call.args?.paths)
      ? (call.args.paths as unknown[]).map((p) => String(p)).filter((p) => p.trim().length > 0)
      : [];
    let pending: string[] = [];
    let untracked: string[] = [];
    try {
      const status = await gitStatus(ctx.cwd);
      if (status.ok) {
        pending = status.files.filter((f) => f.status !== "??").map((f) => f.path);
        untracked = status.files.filter((f) => f.status === "??").map((f) => f.path);
      }
    } catch {
      /* 非仓库/无 git：只展示命令，具体错误留给执行阶段 */
    }
    const scope = explicit.length ? `-- ${explicit.join(" ")}` : "-u";
    const command = [
      `git add ${scope}`,
      `git commit -m '${message || "(缺少 message)"}'`,
      `files: ${(explicit.length ? explicit : pending).join(", ") || "(无已跟踪改动)"}`,
      ...(untracked.length ? [`untracked (不会提交，需显式 paths)：${untracked.join(", ")}`] : []),
    ].join("\n");
    return {
      kind: "command",
      command: command.length > MAX_PREVIEW_CHARS ? `${command.slice(0, MAX_PREVIEW_CHARS)}\n…（预览已截断）` : command,
      truncated: command.length > MAX_PREVIEW_CHARS,
    };
  }
  if (call.name !== "write_file") return undefined;

  const target = resolvePath(ctx, call.args?.path);
  const content = String(call.args?.content ?? "");
  let oldText = "";
  let isNew = true;
  try {
    oldText = await fs.readFile(target, "utf8");
    isNew = false;
  } catch {
    /* 新文件 */
  }
  const ops = diffLines(oldText, content);
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.type === "+") added++;
    else if (op.type === "-") removed++;
  }
  let truncated = false;
  let shown = ops;
  if (ops.length > MAX_DIFF_LINES) {
    shown = ops.slice(0, MAX_DIFF_LINES);
    truncated = true;
  }
  let diff = shown.map((op) => `${op.type}${op.text}`).join("\n");
  if (diff.length > MAX_PREVIEW_CHARS) {
    diff = `${diff.slice(0, MAX_PREVIEW_CHARS)}\n…（预览已截断）`;
    truncated = true;
  }
  return {
    kind: "diff",
    path: path.relative(ctx.cwd, target) || target,
    isNew,
    added,
    removed,
    diff,
    truncated,
  };
}

export const readBlobTool: Tool = {
  name: "read_blob",
  description: "按偏移分段读取已归档的长工具输出（blob_id）。",
  parameters: {
    type: "object",
    properties: {
      id: { type: "string", description: "16 位十六进制 blob_id" },
      offset: { type: "number", description: "起始字符偏移，默认 0" },
      limit: { type: "number", description: "读取最大字符数，默认 4000" },
    },
    required: ["id"],
  },
  async run(args, ctx) {
    const id = String(args.id ?? "").trim();
    if (!/^[a-f0-9]{16}$/i.test(id)) throw new Error("非法的 blob_id");
    const offset = Math.max(0, Number(args.offset) || 0);
    const limit = Math.min(16000, Math.max(100, Number(args.limit) || 4000));
    const text = await fs.readFile(path.join(ctx.cwd || process.cwd(), ".q", "blobs", id), "utf8");
    const slice = text.slice(offset, offset + limit);
    return `[blob=${id} offset=${offset}..${offset + slice.length} / total=${text.length}]\n${slice}`;
  },
};

export function createDefaultToolRuntime(): ToolRuntime {
  const rt = new ToolRuntime();
  rt.register(echoTool);
  rt.register(readFileTool);
  rt.register(writeFileTool);
  rt.register(shellTool);
  rt.register(applyPatchTool);
  rt.register(updatePlanTool);
  rt.register(webSearchTool);
  rt.register(listFilesTool);
  rt.register(readBlobTool);
  return rt;
}
