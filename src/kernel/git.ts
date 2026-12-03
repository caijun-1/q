// git 内核（T05，D5）：只读 status/diff + 需审批的 commit。
//
// 安全基线：
//  1) 一律 `execFile("git", args)` —— 不拼 shell 字符串，天然免疫注入；
//  2) **动词白名单** `ALLOWED_VERBS`：白名单外的动词（push/reset/rebase/checkout/...）
//     直接抛 `git_forbidden_subcommand`；
//  3) `assertSafeGitArgs` 对参数做二次校验：危险令牌（--amend/--no-verify/-f/--hard）、
//     改变仓库/工作树的全局参数（-C/--git-dir/--work-tree/-c）、任何 shell 元字符一律拒绝；
//  4) 子进程不读终端输入（GIT_TERMINAL_PROMPT=0），带超时，失败降级为结构化错误不抛崩。
//
// 与 `update_plan` 一致：本文件只暴露「结构化结果」，文本化交给 tools.ts 的 Tool 包装。
import { execFile } from "node:child_process";
import path from "node:path";

/** D5 白名单：只允许这些动词，其余一律 `git_forbidden_subcommand`。 */
export const ALLOWED_VERBS = [
  "status",
  "diff",
  "add",
  "commit",
  "log",
  "rev-parse",
  "symbolic-ref",
] as const;

export type AllowedVerb = (typeof ALLOWED_VERBS)[number];

/** D5 危险令牌：即使动词在白名单内也不允许出现。 */
export const FORBIDDEN_TOKENS = [
  "--amend",
  "--no-verify",
  "--hard",
  "--force",
  "--force-with-lease",
  "--no-gpg-sign",
  "-f",
  "-a",
  "--all",
] as const;

/** 一律拒绝的动词（校验失败时用于给出更精确的提示）。 */
export const FORBIDDEN_VERBS = [
  "push",
  "reset",
  "rebase",
  "merge",
  "checkout",
  "switch",
  "restore",
  "clean",
  "cherry-pick",
  "revert",
  "tag",
  "branch",
  "remote",
  "config",
  "submodule",
  "filter-branch",
  "gc",
  "prune",
  "update-ref",
  "stash",
  "apply",
  "am",
] as const;

/** 会改变「在哪个仓库执行」的全局参数：白名单外的能力，一律拒绝。 */
const REPO_OVERRIDE_FLAGS = ["-C", "--git-dir", "--work-tree", "-c", "--exec-path", "--namespace"];

/** shell 元字符：execFile 本就不走 shell，这里做纵深防御（防止未来被误接进 shell）。 */
const SHELL_METACHAR_RE = /[;&|`$<>\n\r]/;

const DEFAULT_TIMEOUT_MS = 15000;
const MAX_BUFFER = 4 * 1024 * 1024;
/** 默认 diff 展示上限（字符）。 */
export const DEFAULT_MAX_DIFF_CHARS = 20000;

export type GitErrorCode =
  | "git_unavailable"
  | "not_a_git_repo"
  | "git_forbidden_subcommand"
  | "git_timeout"
  | "git_failed";

/** git 层错误：`code` 直接进工具错误文本，便于客户端分流。 */
export class GitError extends Error {
  constructor(
    public readonly code: GitErrorCode,
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "GitError";
  }
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitFileChange {
  path: string;
  /** M/A/D/R/C/U 或 `??`（untracked） */
  status: string;
  staged: boolean;
}

export interface GitStatus {
  ok: boolean;
  branch?: string;
  upstream?: string;
  clean: boolean;
  files: GitFileChange[];
  error?: { code: GitErrorCode; message: string };
}

export interface GitDiffOptions {
  path?: string;
  staged?: boolean;
  stat?: boolean;
  maxChars?: number;
}

export interface GitDiff {
  ok: boolean;
  text: string;
  truncated: boolean;
  error?: { code: GitErrorCode; message: string };
}

export interface GitCommitOptions {
  message: string;
  paths?: string[];
  allowEmpty?: boolean;
}

export interface GitCommitResult {
  ok: boolean;
  hash?: string;
  /** 本次实际提交的文件（默认 `add -u` 的范围） */
  committed: string[];
  /** 未提交的 untracked（默认不提交新增文件，需显式 paths） */
  skippedUntracked?: string[];
  error?: { code: GitErrorCode; message: string };
}

/* ---------------- 安全校验 ---------------- */

/**
 * 参数二次校验（D5）：
 *  - 第一个参数必须是白名单动词；
 *  - 不允许危险令牌、仓库覆盖参数与任何 shell 元字符；
 *  - 形如 `--upload-pack=...` 的赋值型参数一律拒绝（只接受我们显式构造的参数）。
 */
export function assertSafeGitArgs(args: string[]): void {
  if (!Array.isArray(args) || args.length === 0) {
    throw new GitError("git_failed", "git args required");
  }
  const verb = args[0];
  if ((FORBIDDEN_VERBS as readonly string[]).includes(verb)) {
    throw new GitError("git_forbidden_subcommand", `${verb} 被 D5 安全策略禁止（只允许 ${ALLOWED_VERBS.join("/")}）`);
  }
  if (!(ALLOWED_VERBS as readonly string[]).includes(verb)) {
    throw new GitError("git_forbidden_subcommand", `未在白名单内的 git 动词：${verb}`);
  }
  const sepIndex = args.indexOf("--");
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== "string") throw new GitError("git_failed", "git args must be strings");
    const prev = args[i - 1];
    // 提交消息体与 `--` 之后的路径是「数据」而非「指令」：execFile 不经 shell，
    // 因此允许它们包含 & ; $ | ` 与换行（多行提交说明），仅拒绝空字节。
    const isMessageValue = prev === "-m" || prev === "--message";
    const isPathValue = sepIndex !== -1 && i > sepIndex;
    if (isMessageValue || isPathValue) {
      if (arg.includes("\0")) {
        throw new GitError("git_forbidden_subcommand", "参数含非法空字节");
      }
      continue;
    }
    // `--message=...` 同样是数据，豁免元字符与赋值型检查。
    if (arg.startsWith("--message=")) {
      if (arg.includes("\0")) {
        throw new GitError("git_forbidden_subcommand", "参数含非法空字节");
      }
      continue;
    }
    if (SHELL_METACHAR_RE.test(arg)) {
      throw new GitError("git_forbidden_subcommand", `参数含 shell 元字符：${arg}`);
    }
    const lower = arg.toLowerCase();
    if ((FORBIDDEN_TOKENS as readonly string[]).includes(lower)) {
      throw new GitError("git_forbidden_subcommand", `危险参数被禁止：${arg}`);
    }
    if (REPO_OVERRIDE_FLAGS.some((flag) => arg === flag || arg.startsWith(`${flag}=`))) {
      throw new GitError("git_forbidden_subcommand", `不允许改变仓库位置的参数：${arg}`);
    }
    // `--upload-pack=x` / `--exec-path=x` 这类赋值型长参数只允许我们显式用到的形式。
    if (arg.startsWith("--") && arg.includes("=") && !/^--(porcelain|unified|stat|name-only|short)\b/.test(arg)) {
      throw new GitError("git_forbidden_subcommand", `不允许的赋值型参数：${arg}`);
    }
  }
}

/** 校验相对路径不出工作区；返回可交给 git 的相对路径。 */
function relativePathInside(cwd: string, raw: string): string {
  const value = String(raw ?? "").trim();
  if (!value) throw new GitError("git_failed", "path must not be empty");
  if (value.startsWith("-")) throw new GitError("git_forbidden_subcommand", `path 不能以 - 开头：${value}`);
  const base = path.resolve(cwd);
  const abs = path.resolve(base, value);
  if (abs !== base && !abs.startsWith(base + path.sep)) {
    throw new GitError("git_forbidden_subcommand", `path 越出工作区：${value}`);
  }
  const rel = path.relative(base, abs);
  if (!rel) throw new GitError("git_failed", "path must point to a file inside the workspace");
  return rel.split(path.sep).join("/");
}

/* ---------------- 子进程 ---------------- */

/**
 * 执行 git（唯一出口）：execFile + 白名单校验 + 超时 + 关闭交互提示。
 * 退出码非 0 不抛错，交由调用方按结构化结果处理。
 */
export async function execGit(
  cwd: string,
  args: string[],
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<GitResult> {
  assertSafeGitArgs(args);
  return await new Promise<GitResult>((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        timeout: timeoutMs,
        maxBuffer: MAX_BUFFER,
        windowsHide: true,
        // 不读写交互提示、不弹凭据框；不继承可能改变行为的 git 环境变量。
        env: {
          ...process.env,
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_PAGER: "cat",
          LC_ALL: "C",
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
        if (err.code === "ENOENT") {
          reject(new GitError("git_unavailable", "未找到 git 可执行文件"));
          return;
        }
        if (err.killed || err.code === "ETIMEDOUT" || (err as { signal?: string }).signal) {
          reject(new GitError("git_timeout", `git ${args[0]} 超时（${timeoutMs}ms）`));
          return;
        }
        const exitCode = typeof err.code === "number" ? err.code : 1;
        resolve({ code: exitCode, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      },
    );
  });
}

/**
 * 探测可执行文件与仓库：都失败也不抛错（降级）。
 * 只用白名单动词 `rev-parse` —— 它在非仓库目录返回非 0 退出码，正好区分「无 git」与「非仓库」。
 */
export async function detectGit(cwd: string): Promise<{ available: boolean; repo: boolean }> {
  try {
    const res = await execGit(cwd, ["rev-parse", "--is-inside-work-tree"], 5000);
    if (res.code === 0 && res.stdout.trim() === "true") return { available: true, repo: true };
    return { available: true, repo: false };
  } catch {
    // ENOENT（无 git）或超时：按不可用处理，交由调用方向上报 git_unavailable。
    return { available: false, repo: false };
  }
}

/* ---------------- status ---------------- */

interface PorcelainEntry {
  x: string;
  y: string;
  path: string;
}

/** 解析 `git status --porcelain -z`（NUL 分隔；rename/copy 会多带一个原路径 token）。 */
function parsePorcelain(stdout: string): PorcelainEntry[] {
  const tokens = stdout.split("\0");
  const entries: PorcelainEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const file = token.slice(3);
    entries.push({ x, y, path: file });
    if (x === "R" || x === "C" || y === "R" || y === "C") i++; // 跳过原路径
  }
  return entries;
}

function toFileChange(entry: PorcelainEntry): GitFileChange {
  const untracked = entry.x === "?" && entry.y === "?";
  const status = untracked ? "??" : entry.x !== " " ? entry.x : entry.y;
  return { path: entry.path, status, staged: !untracked && entry.x !== " " };
}

/** 读取分支 / 上游 / 变更清单（只读）。 */
export async function gitStatus(cwd: string): Promise<GitStatus> {
  const detection = await detectGit(cwd);
  if (!detection.available) {
    return {
      ok: false,
      clean: false,
      files: [],
      error: { code: "git_unavailable", message: "未找到 git 可执行文件" },
    };
  }
  if (!detection.repo) {
    return {
      ok: false,
      clean: false,
      files: [],
      error: { code: "not_a_git_repo", message: `不是 git 仓库（也没有上层仓库）：${cwd}` },
    };
  }
  try {
    const status = await execGit(cwd, ["status", "--porcelain", "-z"]);
    if (status.code !== 0) {
      return {
        ok: false,
        clean: false,
        files: [],
        error: { code: "git_failed", message: status.stderr.trim() || `git status 退出码 ${status.code}` },
      };
    }
    const files = parsePorcelain(status.stdout).map(toFileChange);

    let branch: string | undefined;
    const symbolic = await execGit(cwd, ["symbolic-ref", "--short", "-q", "HEAD"]).catch(() => undefined);
    if (symbolic && symbolic.code === 0 && symbolic.stdout.trim()) {
      branch = symbolic.stdout.trim();
    } else {
      // detached HEAD：用短哈希标识
      const head = await execGit(cwd, ["rev-parse", "--short", "HEAD"]).catch(() => undefined);
      branch = head && head.code === 0 && head.stdout.trim() ? `(detached ${head.stdout.trim()})` : "(unknown)";
    }

    let upstream: string | undefined;
    const up = await execGit(cwd, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).catch(() => undefined);
    if (up && up.code === 0 && up.stdout.trim()) upstream = up.stdout.trim();

    return { ok: true, branch, ...(upstream ? { upstream } : {}), clean: files.length === 0, files };
  } catch (err) {
    const e = err as GitError;
    return {
      ok: false,
      clean: false,
      files: [],
      error: { code: e.code ?? "git_failed", message: e.message },
    };
  }
}

/* ---------------- diff ---------------- */

/** 读取 diff（只读），支持 path / staged / stat，超限截断并标注。 */
export async function gitDiff(cwd: string, opts: GitDiffOptions = {}): Promise<GitDiff> {
  const maxChars = Math.max(200, Math.min(opts.maxChars ?? DEFAULT_MAX_DIFF_CHARS, 200000));
  const detection = await detectGit(cwd);
  if (!detection.available) {
    return { ok: false, text: "", truncated: false, error: { code: "git_unavailable", message: "未找到 git 可执行文件" } };
  }
  if (!detection.repo) {
    return {
      ok: false,
      text: "",
      truncated: false,
      error: { code: "not_a_git_repo", message: `不是 git 仓库（也没有上层仓库）：${cwd}` },
    };
  }
  try {
    const args = ["diff"];
    if (opts.staged) args.push("--cached");
    if (opts.stat) args.push("--stat");
    if (opts.path) args.push("--", relativePathInside(cwd, opts.path));
    const res = await execGit(cwd, args);
    if (res.code !== 0) {
      return {
        ok: false,
        text: "",
        truncated: false,
        error: { code: "git_failed", message: res.stderr.trim() || `git diff 退出码 ${res.code}` },
      };
    }
    const text = res.stdout;
    if (text.length <= maxChars) return { ok: true, text, truncated: false };
    return {
      ok: true,
      text: `${text.slice(0, maxChars)}\n…（diff 已截断，原始 ${text.length} 字符）`,
      truncated: true,
    };
  } catch (err) {
    const e = err as GitError;
    return { ok: false, text: "", truncated: false, error: { code: e.code ?? "git_failed", message: e.message } };
  }
}

/* ---------------- commit ---------------- */

/**
 * 提交（D5）：
 *  - message **必填**（缺省报错，不自动生成）；
 *  - 无 paths 时固定 `git add -u`（只提交已跟踪文件的改动，新增文件不隐式入库）；
 *  - 有 paths 时 `git add -- <paths>`（此时新增文件会被显式纳入）；
 *  - 永不拼 `-a` / `--amend` / `--no-verify`。
 */
export async function gitCommit(cwd: string, opts: GitCommitOptions): Promise<GitCommitResult> {
  const message = String(opts.message ?? "").trim();
  if (!message) throw new GitError("git_failed", "git_commit: message required（不自动生成提交信息）");
  if (message.includes("\0")) throw new GitError("git_failed", "git_commit: message 含非法字符");

  const detection = await detectGit(cwd);
  if (!detection.available) {
    return { ok: false, committed: [], error: { code: "git_unavailable", message: "未找到 git 可执行文件" } };
  }
  if (!detection.repo) {
    return {
      ok: false,
      committed: [],
      error: { code: "not_a_git_repo", message: `不是 git 仓库（也没有上层仓库）：${cwd}` },
    };
  }

  try {
    const before = await gitStatus(cwd);
    const untracked = before.files.filter((f) => f.status === "??").map((f) => f.path);

    const paths = Array.isArray(opts.paths) && opts.paths.length ? opts.paths.map((p) => relativePathInside(cwd, p)) : [];
    const addArgs = paths.length ? ["add", "--", ...paths] : ["add", "-u"];
    const add = await execGit(cwd, addArgs);
    if (add.code !== 0) {
      return {
        ok: false,
        committed: [],
        error: { code: "git_failed", message: add.stderr.trim() || `git add 退出码 ${add.code}` },
      };
    }

    // 暂存区清单 = 本次将提交的文件（在 commit 之前取，失败时也能定位范围）。
    const staged = await execGit(cwd, ["diff", "--cached", "--name-only", "-z"]);
    const committed = staged.code === 0 ? staged.stdout.split("\0").filter((s) => s.length > 0) : [];

    const commitArgs = ["commit", "-m", message];
    if (opts.allowEmpty) commitArgs.push("--allow-empty");
    const commit = await execGit(cwd, commitArgs);
    if (commit.code !== 0) {
      return {
        ok: false,
        committed: [],
        error: {
          code: "git_failed",
          message: commit.stderr.trim() || commit.stdout.trim() || `git commit 退出码 ${commit.code}`,
        },
      };
    }

    const head = await execGit(cwd, ["rev-parse", "--short", "HEAD"]);
    const hash = head.code === 0 ? head.stdout.trim() : undefined;
    // 默认模式下未提交的 untracked 显式告知，避免「以为提交了新增文件」。
    const skippedUntracked = paths.length ? untracked.filter((p) => !committed.includes(p)) : untracked;
    return {
      ok: true,
      ...(hash ? { hash } : {}),
      committed,
      ...(skippedUntracked.length ? { skippedUntracked } : {}),
    };
  } catch (err) {
    const e = err as GitError;
    return { ok: false, committed: [], error: { code: e.code ?? "git_failed", message: e.message } };
  }
}
