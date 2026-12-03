// T12 dirty worktree 保护（三段式：保护 → 能绕就绕 → 绕不过才问人）。
//
// 语义基准来自逆向原文（prompt-08.md:89）：未提交的改动属于用户，agent 要做的是
// 「不破坏」而不是「一碰就停」。原文的收尾动作是 escalate to the user —— 升级给用户确认，
// 不是替用户拒绝。因此本守卫的结论不是 allow/deny，而是「要不要问人」：
//   ① 保护（底线，任何情况不放松）：绝不静默覆盖或回滚用户未提交的改动。
//   ② 能绕就绕：apply_patch 的 Update 如果 hunk 上下文能在**当前工作区内容**里精确匹配，
//      说明模型是在用户改动之上做增量 —— 直接放行（一处字节都不会被吞掉）。
//   ③ 绕不过才问：`write_file`（全量覆写）、`Delete File`、以及上下文匹配不上的 Update，
//      才属于「会吞掉用户改动」，此时把这次调用升级为 ask，由用户点按钮决定。
//
// 为什么是 PreflightGuard 而不是 ToolGuard / policy 额外规则：
//  - `PolicyEngine.evaluate()` 同步，git 查询异步，额外规则也同步；
//  - 更要紧的是 `computeLocal` 在 `mode==="auto"` 下「非 high 一律 auto」，
//    把 score 抬到 60 在桌面端默认策略下不产生 ask（抬分提级在这条链路上是空操作）；
//  - ToolGuard 只能在人审之后拒绝，表达不了「停下来问用户」，用户看到的将是
//    「被拒绝了」而界面上没有按钮能放行。
// 于是本守卫挂在 `evaluate()` 之后、`onToolCall` 之前，唯一职责是把 auto 抬成 ask。
//
// 减噪（不放松底线，只避免同一意图被反复问）：
//  - 本 turn 内某个 dirty 目标已经被问过、且**磁盘内容随之后确实变了**（说明上一轮
//    确实批准并写成功了），再写同一文件不再弹窗；内容没变（用户拒绝 / 写失败）则重新问。
// 非 git 仓库 / 无 git / 查询失败 / 超时 → 返回 null 放行（保护只在能判断时生效）。
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { execGit } from "../git";
import { parsePatch, patchHunksMatch, type PatchHunk } from "../tools";
import type { PreflightGuard, RpcDeps, RouteMap, ToolGuardContext } from "./types";

/** 升级为人审时 reason 的前缀：客户端/模型按这个码分流。 */
export const DIRTY_WORKTREE_CODE = "dirty_worktree_requires_approval";

/** 只对写类工具生效；其它工具直接放行（零额外开销，也不查 git）。 */
const WRITE_TOOL_NAMES: ReadonlySet<string> = new Set(["write_file", "apply_patch"]);

/** 缺省 git 查询超时（毫秒）。 */
const DEFAULT_TIMEOUT_MS = 5000;

/** 进程内最多记住多少个 turn 的「问过的目标」（默认 32，超出按插入顺序淘汰）。 */
const DEFAULT_MAX_TURNS = 32;

/**
 * 一个待写/待删目标。
 * `kind` 决定它属于「能绕」还是「绕不过」：
 *  - add    新建文件，不可能吞掉用户改动 → 永远放行；
 *  - update 有 hunk，能匹配当前内容就说明是增量 → 放行；
 *  - write  write_file 全量覆写 → 绕不过；
 *  - delete 删除文件 → 绕不过。
 */
export interface DirtyTarget {
  /** 相对工作区的路径（保留模型写的样子，便于回显）。 */
  path: string;
  kind: "write" | "delete" | "add" | "update";
  /** 仅 update：用于判定「是否基于当前工作区内容」 */
  hunks?: PatchHunk[];
}

/** 中文动作描述（reason 里要让人一眼看出「为什么这次绕不过」）。 */
function describeKind(kind: DirtyTarget["kind"]): string {
  switch (kind) {
    case "write":
      return "整体覆写";
    case "delete":
      return "删除";
    case "update":
      return "修改";
    default:
      return "新增";
  }
}

/**
 * 从一次调用里取出所有目标路径。
 * - `write_file`：`args.path`（全量覆写）
 * - `apply_patch`：复用 tools.ts 的 `parsePatch`（与真正执行同一份解析器），
 *   Add → add、Delete → delete、Update → update（带 hunk）
 */
export function extractDirtyTargets(call: { name: string; args: Record<string, unknown> }): DirtyTarget[] {
  if (call.name === "write_file") {
    const raw = typeof call.args?.path === "string" ? call.args.path.trim() : "";
    return raw ? [{ path: raw, kind: "write" }] : [];
  }
  if (call.name !== "apply_patch") return [];
  const patch = typeof call.args?.patch === "string" ? call.args.patch : "";
  if (!patch.trim()) return [];
  let ops;
  try {
    ops = parsePatch(patch);
  } catch {
    // 坏补丁交给工具层报错；守卫不在这里抢答（否则错误信息会变成「路径」而不是语法）。
    return [];
  }
  const seen = new Set<string>();
  const targets: DirtyTarget[] = [];
  for (const op of ops) {
    const key = op.path.replace(/\\/g, "/");
    if (seen.has(key)) continue;
    seen.add(key);
    if (op.kind === "add") targets.push({ path: op.path, kind: "add" });
    else if (op.kind === "delete") targets.push({ path: op.path, kind: "delete" });
    else targets.push({ path: op.path, kind: "update", hunks: op.hunks });
  }
  return targets;
}

/** porcelain 输出里是否存在任意非空状态（` M` / `M ` / `MM` / `A ` / `??` …）。 */
function hasDirtyEntry(porcelain: string): boolean {
  for (const token of porcelain.split("\0")) {
    if (token.length < 4) continue;
    if (token.slice(0, 2).trim().length > 0) return true;
  }
  return false;
}

/** 「能绕就绕」判定：Update 的 hunk 能否在当前磁盘内容上精确匹配。 */
async function updateFitsCurrent(abs: string, hunks: PatchHunk[] | undefined): Promise<boolean> {
  if (!hunks) return false;
  try {
    const current = await fs.readFile(abs, "utf8");
    // 空 hunk 列表等价于「不改内容」：既不吞改动也无副作用，按可绕处理。
    return patchHunksMatch(current, hunks);
  } catch {
    // 读不到当前内容就无法证明这次是增量 —— 按「绕不过」处理（守住底线）。
    return false;
  }
}

/** 内容指纹：用于判断「上一轮被问过之后，这个文件到底有没有被写成」。读不到 → null。 */
async function contentFingerprint(abs: string): Promise<string | null> {
  try {
    const buffer = await fs.readFile(abs);
    return createHash("sha1").update(buffer).digest("hex");
  } catch {
    return null;
  }
}

export interface DirtyPreflightOptions {
  /**
   * 注入的 porcelain 查询（测试可替换）。
   * 返回 null 表示「无法判断」（非仓库 / 无 git / 超时 / 失败）→ 调用方放行。
   */
  statusPorcelain?: (cwd: string, relPath: string) => Promise<string | null>;
  /** git 查询超时（默认 5000ms）。 */
  timeoutMs?: number;
  /** 进程内最多记住多少个 turn 的问询记录（默认 32，超出按插入顺序淘汰）。 */
  maxTurns?: number;
}

/** 缺省查询：execFile 直调 git（不经 shell），超时 5s，失败按「无法判断」处理。 */
async function defaultStatusPorcelain(
  cwd: string,
  relPath: string,
  timeoutMs: number,
): Promise<string | null> {
  try {
    const result = await execGit(cwd, ["status", "--porcelain", "-z", "--", relPath], timeoutMs);
    // 退出码非 0：不是仓库 / git 出错 —— 都无法给出可信结论，按放行处理。
    if (result.code !== 0) return null;
    return result.stdout;
  } catch {
    // ENOENT（没装 git）与超时同样降级为「无法判断」。
    return null;
  }
}

/**
 * 一个 turn 内的问询记录：
 *  - `asked`    绝对路径 → 上次「问人」时的内容指纹；
 *  - `approved` 本 turn 内已被放行过的路径（由「问过之后内容确实变了」推断得出）。
 * 推断而不是记账，是因为 preflight 拿不到人审结论（它在 onApprovalRequired 之前跑）；
 * 而「问过之后文件内容真的变了」等价于「这次写确实被批准并执行成功了」。
 */
interface TurnDirtyState {
  asked: Map<string, string | null>;
  approved: Set<string>;
}

/**
 * 创建 dirty worktree 的「决策前置守卫」。
 *
 * 返回非空字符串 = 这次调用需要用户确认（字符串直接进 `reasons`，是给人看的理由）；
 * 返回 null = 不改变 Policy 结论（auto 保持 auto）。
 * 拿不到 turnId 时退化为无记忆：每次都问（宁可多问，不可静默覆盖）。
 */
export function createDirtyPreflight(options: DirtyPreflightOptions = {}): PreflightGuard {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxTurns = options.maxTurns ?? DEFAULT_MAX_TURNS;
  const query =
    options.statusPorcelain ?? ((cwd: string, rel: string) => defaultStatusPorcelain(cwd, rel, timeoutMs));
  const turns = new Map<string, TurnDirtyState>();

  const stateFor = (turnId: string): TurnDirtyState | undefined => {
    if (!turnId) return undefined;
    let state = turns.get(turnId);
    if (!state) {
      state = { asked: new Map<string, string | null>(), approved: new Set<string>() };
      turns.set(turnId, state);
      // 长会话兜底：Map 保持插入序，淘汰最老的 turn。
      while (turns.size > maxTurns) {
        const oldest = turns.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        turns.delete(oldest);
      }
    }
    return state;
  };

  return async (call, ctx: ToolGuardContext) => {
    if (!WRITE_TOOL_NAMES.has(call.name)) return null;
    const targets = extractDirtyTargets(call);
    if (!targets.length) return null;

    const turnId = (ctx.turnId ?? "").trim();
    const state = stateFor(turnId);
    const blocked: string[] = [];

    for (const target of targets) {
      // ① 新建文件不可能吞掉已有改动。
      if (target.kind === "add") continue;
      const abs = path.resolve(ctx.cwd, target.path);
      const rel = path.relative(ctx.cwd, abs);
      // 工作区外的目标由 policy / path-guard 负责，这里不重复判断。
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const display = rel.split(path.sep).join("/");
      const porcelain = await query(ctx.cwd, display);
      if (porcelain === null) continue; // 无法判断 → 放行
      if (!hasDirtyEntry(porcelain)) continue;
      // ② 能绕就绕：Update 的 hunk 能在当前内容里匹配 → 说明是在用户改动之上做增量。
      if (target.kind === "update" && (await updateFitsCurrent(abs, target.hunks))) continue;

      // ③ 绕不过：整体覆写 / 删除 / 上下文对不上 —— 会吞掉用户改动。
      // 本 turn 内已确认放行过的路径：不再重复弹窗（用户在这个 turn 里已经为它点过一次）。
      if (state?.approved.has(abs)) continue;
      // 本 turn 内问过、且之后磁盘内容真的变了 → 说明上一轮被批准并写成功了，转为已放行；
      // 内容没变说明当时被拒或写失败，必须重新问一次（不能因为被拒过就静默放行）。
      const fingerprint = await contentFingerprint(abs);
      if (state?.asked.has(abs)) {
        const previous = state.asked.get(abs);
        if (fingerprint !== null && previous !== null && fingerprint !== previous) {
          state.asked.delete(abs);
          state.approved.add(abs);
          continue;
        }
      }
      if (state) state.asked.set(abs, fingerprint);
      blocked.push(`${display}（${describeKind(target.kind)}）`);
    }

    if (!blocked.length) return null;
    return (
      `${DIRTY_WORKTREE_CODE}: ${blocked.join("、")} 存在未提交改动，本次操作会覆盖它们。` +
      "未提交的改动属于用户，需要你确认是否继续；" +
      "如果只是想改几行，让模型改用 apply_patch 基于当前文件内容做增量修改即可（hunk 上下文能匹配上就直接放行，不会来问你）。"
    );
  };
}

/**
 * 路由工厂（与 routes/git.ts 同风格）：把 preflight 守卫挂进 rpc 的守卫链，
 * 自身不注册任何 RPC 方法。未安装时 `composePreflightGuards()` 返回 undefined，
 * session 的策略路径逐字不变（零影响）。
 */
export function createDirtyWorktreeRoutes(deps: RpcDeps): RouteMap {
  deps.registerPreflightGuard(createDirtyPreflight());
  return {};
}
