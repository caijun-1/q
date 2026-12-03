// T12 路径黑名单（纯函数，无 IO）：写/删之前先判定目标是否属于「一票否决」区。
//
// 为什么放在工具层（tools.ts）而不是只在 Policy 里打分：
//  - Policy 的分数只决定 ask/auto；用户点「批准」之后仍然会真的写到 `.git/config`。
//  - 这里返回的是硬拒（工具抛错），与审批通道正交：无论 approvalPolicy 是 auto 还是 ask，
//    系统目录、凭据目录、`.git` 内部都写不进去。
//
// 明确的放行清单（用户确有需求，不拦）：node_modules / dist / .env / 任意普通源码路径。
import path from "node:path";

/** 命中的一条拦截记录。`code` 直接进错误文本，便于客户端与测试分流。 */
export type PathGuardHit = { code: string; reason: string };

/** 写还是删：删除多一条「不得指向工作区根或其祖先」的规则。 */
export type PathGuardKind = "write" | "delete";

export const PATH_GUARD_CODE = {
  GIT: "path_protected_git",
  CREDENTIALS: "path_protected_credentials",
  SYSTEM: "path_protected_system",
  ROOT: "path_protected_root",
} as const;

/**
 * 每个错误码对应的「可操作建议」。
 * 被拒的是模型，模型需要知道下一步该干什么，否则会原地重试同一个调用。
 */
export const PATH_GUARD_SUGGESTION: Record<string, string> = {
  [PATH_GUARD_CODE.GIT]:
    "请用 git 工具操作版本库（git_status / git_diff / git_commit），而不是直接写 .git 内部文件。",
  [PATH_GUARD_CODE.CREDENTIALS]:
    "凭据目录由用户自己维护；如需变更，请让用户手动操作，或先把目标文件复制到工作区内再改。",
  [PATH_GUARD_CODE.SYSTEM]:
    "系统目录不接受工具写入；请在工作区内完成改动，由用户自行部署。",
  [PATH_GUARD_CODE.ROOT]:
    "不允许把工作区根或其祖先当作删除目标；请给出具体的文件或目录路径。",
};

/** 凭据目录：路径中任意一段命中即拦。 */
const CREDENTIAL_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".azure", ".kube"]);

/** `.git` 内部（任意层级，兼容 monorepo 里的嵌套仓库）。 */
const GIT_SEGMENT = ".git";

/**
 * POSIX 系统目录（大小写按平台处理，`/System` 是 macOS 的保留大写）。
 * 只在这些路径真的是绝对 POSIX 路径时才会命中，Windows 上不会误伤。
 */
const POSIX_SYSTEM_DIRS = ["/etc", "/usr", "/bin", "/sbin", "/boot", "/System"];

/** Windows 系统目录：`<盘符>:\Windows` 及其子路径；以及任意层级的 system32。 */
const WINDOWS_ROOT_RE = /^[a-z]:\/windows(\/|$)/;

/** Windows 大小写不敏感：比较前统一折叠（POSIX 保持原样，目录名区分大小写）。 */
function foldCase(value: string): string {
  return process.platform === "win32" ? value.toLowerCase() : value;
}

function splitSegments(abs: string): string[] {
  return abs.split(/[\\/]+/).filter((segment) => segment.length > 0);
}

function hit(code: string, reason: string): PathGuardHit {
  return { code, reason };
}

/** 目标是否为「工作区根或其祖先」（仅删除类操作使用）。 */
function isRootOrAncestor(base: string, abs: string): boolean {
  const b = foldCase(base);
  const a = foldCase(abs);
  if (a === b) return true;
  const withSep = a.endsWith(path.sep) ? a : a + path.sep;
  return b.startsWith(withSep);
}

/** 是否落在系统目录里（Windows 与 POSIX 两套规则都判，按实际路径形态命中其一）。 */
function isSystemPath(abs: string, segments: string[]): boolean {
  const normalized = foldCase(abs).replace(/\\/g, "/");
  if (WINDOWS_ROOT_RE.test(normalized)) return true;
  if (segments.map(foldCase).includes("system32")) return true;
  if (!normalized.startsWith("/")) return false;
  for (const dir of POSIX_SYSTEM_DIRS) {
    const cmp = foldCase(dir);
    if (normalized === cmp || normalized.startsWith(`${cmp}/`)) return true;
  }
  return false;
}

/**
 * 判定一次写/删除是否被黑名单拦下。
 *
 * @param cwd 工作目录（相对目标基于它解析；`delete` 时还用它与目标比祖先关系）
 * @param target 目标路径（可以是相对 cwd 的相对路径，也可以是绝对路径）
 * @param kind 写入还是删除
 * @returns 命中返回 `{code, reason}`；未命中返回 `null`
 */
export function inspectWritePath(
  cwd: string,
  target: string,
  kind: PathGuardKind,
): PathGuardHit | null {
  const rawTarget = String(target ?? "").trim();
  if (!rawTarget) return null; // 空目标交给工具层报 "path required"，不在这里抢答
  const base = path.resolve(cwd || process.cwd());
  const abs = path.resolve(base, rawTarget);
  const segments = splitSegments(abs);
  const folded = segments.map(foldCase);

  // 1) .git 内部：任何层级都拦（index/objects/refs/hooks/config/HEAD 一视同仁）
  if (folded.includes(GIT_SEGMENT)) {
    return hit(
      PATH_GUARD_CODE.GIT,
      `目标是 git 元数据目录内的文件：${abs}（直接写入会破坏版本库一致性）`,
    );
  }

  // 2) 凭据目录
  const credential = folded.find((segment) => CREDENTIAL_SEGMENTS.has(segment));
  if (credential) {
    return hit(
      PATH_GUARD_CODE.CREDENTIALS,
      `目标路径包含受保护的凭据目录段「${credential}」：${abs}`,
    );
  }

  // 3) 系统目录
  if (isSystemPath(abs, segments)) {
    return hit(PATH_GUARD_CODE.SYSTEM, `目标位于系统目录：${abs}`);
  }

  // 4) 删除类额外规则：不得指向工作区根或其祖先
  if (kind === "delete" && isRootOrAncestor(base, abs)) {
    return hit(PATH_GUARD_CODE.ROOT, `删除目标等于工作区根或其祖先：${abs}`);
  }

  return null;
}

/** 把命中记录格式化成一句可直接抛给模型看的话（含 code 与建议）。 */
export function formatPathGuardFailure(result: PathGuardHit): string {
  const suggestion = PATH_GUARD_SUGGESTION[result.code];
  return suggestion ? `${result.code}: ${result.reason}\n建议：${suggestion}` : `${result.code}: ${result.reason}`;
}

/**
 * 工具层入口：命中即抛错（错误文本带 code + 建议）。
 * 未命中不产生任何副作用，也不改变既有工具行为。
 */
export function assertWritePathAllowed(cwd: string, target: string, kind: PathGuardKind): void {
  const result = inspectWritePath(cwd, target, kind);
  if (result) throw new Error(formatPathGuardFailure(result));
}
