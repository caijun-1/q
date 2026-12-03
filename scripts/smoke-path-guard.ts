// 冒烟测试：T12 路径黑名单（path-guard）+ dirty worktree 保护（preflight 通道）。
//   - 纯函数：.git 内部 / 凭据目录 / 系统目录 / 删除指向工作区根 → 命中；node_modules、dist、.env、普通源码 → 放行
//   - 工具集成：write_file 与 apply_patch（Add/Update/Delete 三种指令）被硬拒，错误文本带 code + 建议
//   - dirty preflight（三段式：保护 / 能绕就绕 / 绕不过才问人）：
//       ?? / ` M` / `M `/ `MM` / `A ` + write_file  → ask（返回理由）
//       ?? / ` M` + apply_patch Update 且 hunk 匹配 → 放行（返回 null，不弹审批）
//       ?? / ` M` + apply_patch Update 但 hunk 不匹配 → ask
//       ?? / ` M` + apply_patch Delete File      → ask
//       clean 文件 / 非 write 工具 / 非 git / 查询失败 / 超时 → 放行
//       同 turn 已批准并写成 → 不再重复问；被拒（内容没变）→ 重新问；换 turn → 重新问
//   - 真实 git 回归：真仓库里「新建文件 → 下一轮增量改」全程不弹审批；整体覆写要审批
//   - 端到端（RpcServer + approvalPolicy=auto）：policy 原本判 auto 的调用被真的抬成 ask，
//     onApprovalRequired 真的被调用，**批准前磁盘一字节未变**；拒绝 → 仍未变；批准后才更新
// 全程 os.tmpdir，不联网、不碰工作区。运行：npm run smoke:path-guard
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { PATH_GUARD_CODE, inspectWritePath } from "../src/kernel/path-guard";
import { createDefaultToolRuntime } from "../src/kernel/tools";
import { createDirtyPreflight, DIRTY_WORKTREE_CODE, extractDirtyTargets } from "../src/kernel/routes/guard-dirty";
import type { ToolGuardContext } from "../src/kernel/routes/types";
import type { Provider, ProviderEvent, ProviderRequest } from "../src/kernel/provider";

/** 一条脚本化的工具调用。 */
interface ScriptedCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

/** 端到端用例用：按预先给定的脚本发一次工具调用，拿到 tool_result 后收尾。 */
class ScriptProvider implements Provider {
  readonly name = "script";
  constructor(private readonly calls: ScriptedCall[]) {}
  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const last = req.messages[req.messages.length - 1];
    if (last?.role === "tool") {
      yield { type: "done", stopReason: "end_turn" };
      return;
    }
    for (const call of this.calls) yield { type: "tool_call", call };
    yield { type: "done", stopReason: "tool_use" };
  }
}

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const execFileAsync = promisify(execFile);
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-pathguard-"));
process.env.FUSION_DATA_DIR = path.join(tmpRoot, "data");
const cwd = path.join(tmpRoot, "ws");
const plainDir = path.join(tmpRoot, "plain");
await fs.mkdir(cwd, { recursive: true });
await fs.mkdir(plainDir, { recursive: true });
await fs.mkdir(path.join(tmpRoot, "data"), { recursive: true });

const isWindows = process.platform === "win32";

/** 轮询等待（避免固定 sleep 让用例又慢又脆）。 */
async function waitFor<T>(fn: () => T | undefined, label: string, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const value = fn();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`FAIL: 等待超时：${label}`);
}

/** 断言某个目标被指定 code 拦下。 */
function expectHit(target: string, kind: "write" | "delete", code: string, label: string): void {
  const hit = inspectWritePath(cwd, target, kind);
  assert(!!hit, `${label}：应命中拦截（${target}）`);
  assert(hit!.code === code, `${label}：code 应为 ${code}（实际 ${hit!.code}）`);
  assert(hit!.reason.length > 0, `${label}：reason 不应为空`);
}

/** 断言某个目标放行。 */
function expectPass(target: string, kind: "write" | "delete", label: string): void {
  const hit = inspectWritePath(cwd, target, kind);
  assert(hit === null, `${label}：应放行（实际命中 ${hit?.code}：${target}）`);
}

async function main(): Promise<void> {
  // ---------- 1) 命中：.git 内部 ----------
  expectHit(".git/config", "write", PATH_GUARD_CODE.GIT, ".git/config");
  expectHit(".git/index", "write", PATH_GUARD_CODE.GIT, ".git/index");
  expectHit(".git/objects/ab/cdef0123", "write", PATH_GUARD_CODE.GIT, ".git/objects 深层");
  expectHit(".git/refs/heads/main", "delete", PATH_GUARD_CODE.GIT, ".git/refs 删除");
  expectHit(".git/HEAD", "write", PATH_GUARD_CODE.GIT, ".git/HEAD");
  expectHit(path.join(cwd, ".git", "hooks", "pre-commit"), "write", PATH_GUARD_CODE.GIT, ".git/hooks 绝对路径");

  // ---------- 2) 命中：凭据目录 ----------
  expectHit(".ssh/id_rsa", "write", PATH_GUARD_CODE.CREDENTIALS, ".ssh/id_rsa");
  expectHit(".gnupg/secring.gpg", "write", PATH_GUARD_CODE.CREDENTIALS, ".gnupg");
  expectHit(".aws/credentials", "write", PATH_GUARD_CODE.CREDENTIALS, ".aws/credentials");
  expectHit(".azure/accessTokens.json", "write", PATH_GUARD_CODE.CREDENTIALS, ".azure");
  expectHit(".kube/config", "write", PATH_GUARD_CODE.CREDENTIALS, ".kube/config");
  expectHit(`deep/nested/.ssh/authorized_keys`, "write", PATH_GUARD_CODE.CREDENTIALS, "嵌套凭据目录");

  // ---------- 3) 命中：系统目录 ----------
  if (isWindows) {
    expectHit("C:/Windows/win.ini", "write", PATH_GUARD_CODE.SYSTEM, "C:\\Windows");
    expectHit("C:/Windows/System32/drivers/etc/hosts", "write", PATH_GUARD_CODE.SYSTEM, "System32");
  } else {
    expectHit("/etc/passwd", "write", PATH_GUARD_CODE.SYSTEM, "/etc/passwd");
    expectHit("/usr/local/bin/tool", "write", PATH_GUARD_CODE.SYSTEM, "/usr/local/bin");
    expectHit("/bin/sh", "write", PATH_GUARD_CODE.SYSTEM, "/bin/sh");
    expectHit("/System/Library/x", "write", PATH_GUARD_CODE.SYSTEM, "/System");
  }

  // ---------- 4) 命中：删除指向工作区根或其祖先 ----------
  expectHit(".", "delete", PATH_GUARD_CODE.ROOT, "删除工作区根");
  expectHit(cwd, "delete", PATH_GUARD_CODE.ROOT, "删除工作区根（绝对路径）");
  expectHit("..", "delete", PATH_GUARD_CODE.ROOT, "删除工作区父目录");
  // 同一个目标只是「写」时不触发 root 规则（写根的语义由其它规则兜底）。
  assert(inspectWritePath(cwd, ".", "write") === null, "写工作区根不应命中 root 规则");

  // ---------- 5) 放行清单 ----------
  expectPass("node_modules/pkg/index.js", "write", "node_modules");
  expectPass("dist/bundle.js", "write", "dist");
  expectPass(".env", "write", ".env");
  expectPass(".env.local", "write", ".env.local");
  expectPass("src/a.ts", "write", "普通源码");
  expectPass("src/a.ts", "delete", "普通源码删除");
  expectPass("node_modules", "delete", "node_modules 目录删除");
  expectPass(".gitignore", "write", ".gitignore（不是 .git 目录）");
  expectPass("docs/git/config.md", "write", "普通目录名含 git");

  // ---------- 6) 工具集成：write_file ----------
  const rt = createDefaultToolRuntime();
  const ctx = { cwd };
  const gitWrite = await rt.execute({ id: "w1", name: "write_file", args: { path: ".git/config", content: "x" } }, ctx);
  assert(!gitWrite.ok, "write_file 写 .git/config 应失败");
  assert(gitWrite.content.includes(PATH_GUARD_CODE.GIT), `错误应带 code：${gitWrite.content}`);
  assert(gitWrite.content.includes("建议"), `错误应带可操作建议：${gitWrite.content}`);
  assert(gitWrite.content.includes("git_diff") || gitWrite.content.includes("git 工具"), "建议应指向 git 工具");

  const sshWrite = await rt.execute({ id: "w2", name: "write_file", args: { path: ".ssh/id_rsa", content: "x" } }, ctx);
  assert(!sshWrite.ok && sshWrite.content.includes(PATH_GUARD_CODE.CREDENTIALS), "write_file 写 .ssh 应被拒");

  const okWrite = await rt.execute({ id: "w3", name: "write_file", args: { path: "src/a.ts", content: "ok" } }, ctx);
  assert(okWrite.ok, `write_file 写普通源码应成功：${okWrite.content}`);
  const envWrite = await rt.execute({ id: "w4", name: "write_file", args: { path: ".env", content: "A=1" } }, ctx);
  assert(envWrite.ok, `.env 必须放行（用户确有需求）：${envWrite.content}`);
  const nmWrite = await rt.execute(
    { id: "w5", name: "write_file", args: { path: "node_modules/x/index.js", content: "ok" } },
    ctx,
  );
  assert(nmWrite.ok, `node_modules 必须放行：${nmWrite.content}`);

  // ---------- 7) 工具集成：apply_patch 三指令 ----------
  const addGit = await rt.execute(
    {
      id: "p1",
      name: "apply_patch",
      args: { patch: "*** Begin Patch\n*** Add File: .git/hooks/pre-commit\n+#!/bin/sh\n*** End Patch" },
    },
    ctx,
  );
  assert(!addGit.ok && addGit.content.includes(PATH_GUARD_CODE.GIT), `apply_patch Add 到 .git 应被拒：${addGit.content}`);

  await fs.writeFile(path.join(cwd, "src", "a.ts"), "line1\n", "utf8");
  const updSsh = await rt.execute(
    {
      id: "p2",
      name: "apply_patch",
      args: { patch: "*** Begin Patch\n*** Update File: .ssh/id_rsa\n@@\n-line1\n+line2\n*** End Patch" },
    },
    ctx,
  );
  assert(
    !updSsh.ok && updSsh.content.includes(PATH_GUARD_CODE.CREDENTIALS),
    `apply_patch Update 到 .ssh 应被拒：${updSsh.content}`,
  );

  const delRoot = await rt.execute(
    { id: "p3", name: "apply_patch", args: { patch: "*** Begin Patch\n*** Delete File: .\n*** End Patch" } },
    ctx,
  );
  assert(
    !delRoot.ok && delRoot.content.includes(PATH_GUARD_CODE.ROOT),
    `apply_patch Delete 指向工作区根应被拒：${delRoot.content}`,
  );

  const okPatch = await rt.execute(
    {
      id: "p4",
      name: "apply_patch",
      args: { patch: "*** Begin Patch\n*** Add File: src/ok.txt\n+hello\n*** End Patch" },
    },
    ctx,
  );
  assert(okPatch.ok, `apply_patch 写普通文件应成功：${okPatch.content}`);
  // 整批原子性：坏的那条不能导致好的一条落盘。
  const mixed = await rt.execute(
    {
      id: "p5",
      name: "apply_patch",
      args: {
        patch:
          "*** Begin Patch\n*** Add File: src/should-not-exist.txt\n+x\n*** Add File: .git/config\n+y\n*** End Patch",
      },
    },
    ctx,
  );
  assert(!mixed.ok, "含 .git 目标的补丁应整批失败");
  const mixedExists = await fs
    .stat(path.join(cwd, "src", "should-not-exist.txt"))
    .then(() => true)
    .catch(() => false);
  assert(!mixedExists, "整批原子性：被拒的补丁不得留下任何文件");

  // ---------- 8) 目标解析（kind 决定「能绕」还是「绕不过」） ----------
  const writeTargets = extractDirtyTargets({ name: "write_file", args: { path: "a.txt" } });
  assert(writeTargets.length === 1 && writeTargets[0].kind === "write", "write_file 应解析出 1 个 write 目标");
  const patchTargets = extractDirtyTargets({
    name: "apply_patch",
    args: {
      patch:
        "*** Begin Patch\n*** Update File: a.txt\n@@\n-a\n+b\n*** Delete File: b.txt\n*** Add File: c.txt\n+x\n*** End Patch",
    },
  });
  assert(patchTargets.length === 3, `补丁应解析出 3 个目标（实际 ${patchTargets.length}）`);
  assert(patchTargets.find((t) => t.path === "b.txt")?.kind === "delete", "Delete File 应标为 delete");
  assert(patchTargets.find((t) => t.path === "c.txt")?.kind === "add", "Add File 应标为 add（不可能吞改动）");
  const updateTarget = patchTargets.find((t) => t.path === "a.txt");
  assert(updateTarget?.kind === "update", "Update File 应标为 update");
  assert(Array.isArray(updateTarget?.hunks) && updateTarget!.hunks!.length === 1, "Update 应带上 hunk 供匹配判定");
  assert(extractDirtyTargets({ name: "read_file", args: { path: "a.txt" } }).length === 0, "只读工具不应有目标");
  assert(
    extractDirtyTargets({ name: "apply_patch", args: { patch: "*** Begin Patch\n*** Add File" } }).length === 0,
    "坏补丁不应解析出目标（错误交给工具层报）",
  );

  // ---------- 9) dirty preflight：三段式（保护 / 能绕就绕 / 绕不过才问人） ----------
  // 注入 porcelain，逐条覆盖 git status 的各种状态码。返回 null = 不改决策（不弹审批）。
  const queried: string[] = [];
  const dirtyStatus = new Map<string, string>([
    ["dirty.ts", " M dirty.ts"], // 工作区已改未暂存
    ["dirty2.ts", "?? dirty2.ts"], // 未跟踪（agent 上一轮刚建的文件也是这个状态）
    ["staged.ts", "A  staged.ts"], // 已暂存的新文件
    ["both.ts", "MM both.ts"], // 暂存后又改
  ]);
  const preflight = createDirtyPreflight({
    statusPorcelain: async (_cwd, rel) => {
      queried.push(rel);
      const status = dirtyStatus.get(rel);
      return status ? `${status}\0` : "";
    },
  });
  const t1: ToolGuardContext = { cwd, model: "m", turnId: "turn_1" };
  const writeCall = (p: string) => ({ name: "write_file", args: { path: p } });
  const patchCall = (patch: string) => ({ name: "apply_patch", args: { patch } });
  await fs.writeFile(path.join(cwd, "dirty.ts"), "line1\nline2\n", "utf8");
  await fs.writeFile(path.join(cwd, "dirty2.ts"), "untracked\n", "utf8");

  // ① 保护：整体覆写 dirty 文件 → 升级为人审（返回理由，不是直接拒）
  const overwriteAsk = await preflight(writeCall("dirty.ts"), t1);
  assert(typeof overwriteAsk === "string" && overwriteAsk.length > 0, "write_file 覆写 dirty 文件应升级为人审");
  assert(overwriteAsk!.startsWith(DIRTY_WORKTREE_CODE), `理由应带 code：${overwriteAsk}`);
  assert(overwriteAsk!.includes("dirty.ts"), `理由应点名文件：${overwriteAsk}`);
  assert(overwriteAsk!.includes("未提交的改动属于用户"), "理由应写明语义基准");
  assert(overwriteAsk!.includes("apply_patch"), "理由应给出可绕的下一步（改用增量补丁）");

  // `??` 未跟踪文件用 write_file 整体覆写同样是「可能吞掉用户内容」→ 必须问
  const untrackedOverwrite = await preflight(writeCall("dirty2.ts"), t1);
  assert(typeof untrackedOverwrite === "string", "?? 未跟踪文件被整体覆写应升级为人审");
  // 已暂存 / 暂存后又改 同样是 dirty
  assert(typeof (await preflight(writeCall("staged.ts"), t1)) === "string", "A  状态文件应升级为人审");
  assert(typeof (await preflight(writeCall("both.ts"), t1)) === "string", "MM 状态文件应升级为人审");

  // clean 文件：不查也知道没必要问（这里 porcelain 返回空串）
  const cleanPass = await preflight(writeCall("clean.ts"), t1);
  assert(cleanPass === null, "clean 文件应放行（返回 null）");

  // 非写类工具：连 git 都不查
  const beforeRead = queried.length;
  const readPass = await preflight({ name: "read_file", args: { path: "dirty.ts" } }, t1);
  assert(readPass === null && queried.length === beforeRead, "非写类工具应直接放行且不查 git");
  const diffPass = await preflight({ name: "git_diff", args: { path: "dirty.ts" } }, t1);
  assert(diffPass === null && queried.length === beforeRead, "只读的 git_diff 不应触发询问（也没有逃逸口了）");

  // ② 能绕就绕：Update 的上下文能精确匹配当前内容 → 放行（在用户改动之上做增量）
  const fitPass = await preflight(
    patchCall("*** Begin Patch\n*** Update File: dirty.ts\n@@\n line1\n-line2\n+line2-changed\n*** End Patch"),
    t1,
  );
  assert(fitPass === null, `能匹配当前内容的增量补丁应放行（实际：${fitPass ?? "null"}）`);
  // 同一条规则对 `??` 同样成立：这是「新建文件 → 下一轮再改」能跑通的关键
  const untrackedFit = await preflight(
    patchCall("*** Begin Patch\n*** Update File: dirty2.ts\n@@\n-untracked\n+untracked-changed\n*** End Patch"),
    t1,
  );
  assert(untrackedFit === null, `?? 文件上的增量补丁应放行（实际：${untrackedFit ?? "null"}）`);
  // Add File 不可能吞掉已有改动
  assert(
    (await preflight(patchCall("*** Begin Patch\n*** Add File: brand-new.ts\n+x\n*** End Patch"), t1)) === null,
    "Add File 不可能吞掉改动，应放行",
  );

  // ③ 绕不过：hunk 与实际内容对不上（模型基于过时内容改）→ 问人
  const notMatchAsk = await preflight(
    patchCall("*** Begin Patch\n*** Update File: dirty.ts\n@@\n-这行根本不存在\n+x\n*** End Patch"),
    t1,
  );
  assert(typeof notMatchAsk === "string", "上下文匹配不上的 Update 应升级为人审");
  assert(notMatchAsk!.includes("dirty.ts"), `理由应点名文件：${notMatchAsk}`);

  // ③ 绕不过：删除 dirty 文件
  const delAsk = await preflight(patchCall("*** Begin Patch\n*** Delete File: dirty.ts\n*** End Patch"), t1);
  assert(typeof delAsk === "string", "删除 dirty 文件应升级为人审");
  assert(delAsk!.includes("删除"), `理由应说明是删除动作：${delAsk}`);

  // 多目标补丁：只要有一个「绕不过」的目标就整体问，并点名
  const multiAsk = await preflight(
    patchCall("*** Begin Patch\n*** Update File: dirty.ts\n@@\n line1\n-line2\n+line2-x\n*** Delete File: staged.ts\n*** End Patch"),
    t1,
  );
  assert(typeof multiAsk === "string", "补丁里只要有一个绕不过的 dirty 目标就应整体问人");
  assert(multiAsk!.includes("staged.ts"), `理由应点名 dirty 目标：${multiAsk}`);

  // ---------- 9b) 减噪：同 turn 批准过一次后不再重复问 ----------
  // 用一个独立 turn 做这组（避免上面 9 节已经把 dirty.ts 记录成「问过」）。
  const noiseTurn: ToolGuardContext = { cwd, model: "m", turnId: "turn_noise" };
  const firstAsk = await preflight(writeCall("dirty.ts"), noiseTurn);
  assert(typeof firstAsk === "string", "第一次整体覆写 dirty 文件应问人");
  // 用户拒绝 → 磁盘内容不变 → 再问一次（不能因为被拒过就静默放行）
  const afterReject = await preflight(writeCall("dirty.ts"), noiseTurn);
  assert(typeof afterReject === "string", "被拒后内容未变，再写同一文件仍应问人");
  // 用户批准 → 内容真的变了 → 本 turn 内再写同一文件不再弹窗
  await fs.writeFile(path.join(cwd, "dirty.ts"), "line1\nline2-changed\n", "utf8");
  const afterApprove = await preflight(writeCall("dirty.ts"), noiseTurn);
  assert(afterApprove === null, `同 turn 内批准过且已写成，不应重复问（实际：${afterApprove ?? "null"}）`);
  // 再写一次仍然不问（本 turn 的授权对该路径续期，不再逐次打断）
  const afterApproveAgain = await preflight(writeCall("dirty.ts"), noiseTurn);
  assert(afterApproveAgain === null, `同 turn 内已获授权后继续覆写同一文件仍不应问（实际：${afterApproveAgain ?? "null"}）`);
  // 换 turn → 重新保护
  const nextTurnAsk = await preflight(writeCall("dirty.ts"), { cwd, model: "m", turnId: "turn_2" });
  assert(typeof nextTurnAsk === "string", "新 turn 应重新询问同一 dirty 文件");
  // 无 turnId（老调用方）→ 无记忆，每次都问
  assert(typeof (await preflight(writeCall("dirty.ts"), { cwd, model: "m" })) === "string", "无 turnId 时仍应问人");

  // 非 git / 查询失败（null）→ 放行（保护只在能判断时生效）
  const unknownPreflight = createDirtyPreflight({ statusPorcelain: async () => null });
  assert((await unknownPreflight(writeCall("dirty.ts"), t1)) === null, "无法判断（非仓库/无 git/超时）时应放行");

  // ---------- 10) 真实 git 回归（安装 git 时执行，否则跳过） ----------
  let realGitChecked = false;
  let gitAvailable = false;
  try {
    await execFileAsync("git", ["--version"], { windowsHide: true });
    gitAvailable = true;
  } catch {
    gitAvailable = false;
  }
  if (gitAvailable) {
    const repo = path.join(tmpRoot, "repo");
    await fs.mkdir(repo, { recursive: true });
    const emptyConfig = path.join(tmpRoot, "gitconfig");
    await fs.writeFile(emptyConfig, "", "utf8");
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: emptyConfig,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Q Smoke",
      GIT_AUTHOR_EMAIL: "q-smoke@example.com",
      GIT_COMMITTER_NAME: "Q Smoke",
      GIT_COMMITTER_EMAIL: "q-smoke@example.com",
    };
    const run = (args: string[]) => execFileAsync("git", args, { cwd: repo, env: gitEnv, windowsHide: true });
    await run(["init"]);
    await fs.writeFile(path.join(repo, "a.txt"), "v1\n", "utf8");
    await fs.writeFile(path.join(repo, "stable.txt"), "s\n", "utf8");
    await run(["add", "--", "a.txt", "stable.txt"]);
    await run(["commit", "-m", "init"]);
    // 制造 dirty：工作区改动（ M）+ 一个已暂存的新文件（A ）
    await fs.writeFile(path.join(repo, "a.txt"), "v2\n", "utf8");
    await fs.writeFile(path.join(repo, "staged.txt"), "n\n", "utf8");
    await run(["add", "--", "staged.txt"]);

    const real = createDirtyPreflight();
    const realCtx: ToolGuardContext = { cwd: repo, model: "m", turnId: "real_turn" };
    assert(typeof (await real(writeCall("a.txt"), realCtx)) === "string", "真实仓库：已修改未提交的文件整体覆写应问人");
    assert(typeof (await real(writeCall("staged.txt"), realCtx)) === "string", "真实仓库：已暂存（A ）的文件整体覆写应问人");
    assert((await real(writeCall("stable.txt"), realCtx)) === null, "真实仓库：干净文件应放行");
    assert((await real(writeCall("brand-new.txt"), realCtx)) === null, "真实仓库：不存在的全新文件应放行");

    // 核心场景：agent 上一轮新建的未跟踪文件（??），下一轮用增量补丁改 → 全程不弹审批
    await fs.writeFile(path.join(repo, "created.ts"), "export const x = 1;\n", "utf8");
    const createdOverwrite = await real(writeCall("created.ts"), { cwd: repo, model: "m", turnId: "real_created_1" });
    assert(typeof createdOverwrite === "string", "真实仓库：?? 文件被整体覆写应问人");
    const createdPatch = await real(
      {
        name: "apply_patch",
        args: {
          patch:
            "*** Begin Patch\n*** Update File: created.ts\n@@\n export const x = 1;\n+export const y = 2;\n*** End Patch",
        },
      },
      { cwd: repo, model: "m", turnId: "real_created_2" },
    );
    assert(createdPatch === null, `真实仓库：?? 文件上的增量补丁应放行（实际：${createdPatch ?? "null"}）`);

    // 能绕就绕：a.txt 仍是 dirty，但基于当前内容（v2）的增量补丁能精确匹配 → 放行
    const incremental = await real(
      { name: "apply_patch", args: { patch: "*** Begin Patch\n*** Update File: a.txt\n@@\n-v2\n+v3\n*** End Patch" } },
      { cwd: repo, model: "m", turnId: "real_turn_2" },
    );
    assert(incremental === null, `真实仓库：能匹配当前内容的增量补丁应放行（${incremental ?? "null"}）`);
    // 绕不过：同一个 dirty 文件整体覆写 → 新 turn 里仍然问
    const delDirty = await real(patchCall("*** Begin Patch\n*** Delete File: a.txt\n*** End Patch"), {
      cwd: repo,
      model: "m",
      turnId: "real_turn_3",
    });
    assert(typeof delDirty === "string", "真实仓库：删除 dirty 文件应问人");
    // 非仓库目录放行
    const plainAsk = await real(writeCall("a.txt"), { cwd: plainDir, model: "m", turnId: "plain_turn" });
    assert(plainAsk === null, "非 git 仓库应放行");

    // ---------- 11) 端到端：approvalPolicy=auto 下真的出现 ask，且批准前磁盘不变 ----------
    const { RpcServer } = await import("../src/kernel/rpc");
    const frames: Array<Record<string, any>> = [];
    let script: ScriptedCall[] = [];
    const server = new RpcServer(
      (msg) => frames.push(msg as Record<string, any>),
      () => new ScriptProvider(script),
    );
    /** 起一轮并等到 done（或超时）。 */
    const runTurnWith = async (calls: ScriptedCall[]): Promise<void> => {
      script = calls;
      const mark = frames.length;
      await server.handle(
        JSON.stringify({
          jsonrpc: "2.0",
          id: frames.length + 1,
          method: "turn/start",
          params: { input: "e2e", cwd: repo, approvalPolicy: "auto" },
        }),
      );
      await waitFor(
        () => frames.slice(mark).some((f) => f.method === "turn/done" || f.method === "turn/error") || undefined,
        "turn 结束",
      );
    };
    const toolCallFrames = (mark: number) =>
      frames.slice(mark).filter((f) => f.method === "turn/tool_call");
    const toolResultFrames = (mark: number) =>
      frames.slice(mark).filter((f) => f.method === "turn/tool_result");

    try {
      // 11-a) 「第 1 轮新建文件 → 第 2 轮增量修改」全程不该弹审批（untracked 分级不能误伤正常开发）
      let mark = frames.length;
      await runTurnWith([
        {
          id: "call_add",
          name: "apply_patch",
          args: { patch: "*** Begin Patch\n*** Add File: e2e-new.ts\n+line A\n*** End Patch" },
        },
      ]);
      let calls = toolCallFrames(mark);
      assert(calls.length === 1 && calls[0].params.decision === "auto", `新建文件应为 auto：${JSON.stringify(calls)}`);
      assert(toolResultFrames(mark)[0]?.params.result.ok === true, "新建文件应执行成功");
      assert(!frames.slice(mark).some((f) => f.method === "turn/tool_call" && f.params.decision === "ask"), "新建文件不应弹审批");

      mark = frames.length;
      await runTurnWith([
        {
          id: "call_upd",
          name: "apply_patch",
          args: {
            patch: "*** Begin Patch\n*** Update File: e2e-new.ts\n@@\n line A\n+line B\n*** End Patch",
          },
        },
      ]);
      calls = toolCallFrames(mark);
      assert(calls.length === 1 && calls[0].params.decision === "auto", `?? 文件的增量修改应为 auto：${JSON.stringify(calls)}`);
      assert(toolResultFrames(mark)[0]?.params.result.ok === true, `增量修改应执行成功：${JSON.stringify(toolResultFrames(mark))}`);
      const e2eNew = await fs.readFile(path.join(repo, "e2e-new.ts"), "utf8");
      assert(e2eNew === "line A\nline B\n", `增量修改结果不符：${JSON.stringify(e2eNew)}`);

      // 11-b) 整体覆写 dirty 文件 → decision 必须真的变成 ask（approvalPolicy 仍是 auto）
      const before = await fs.readFile(path.join(repo, "a.txt"), "utf8");
      assert(before === "v2\n", `基线内容应为 v2（实际 ${JSON.stringify(before)}）`);
      mark = frames.length;
      script = [{ id: "call_over", name: "write_file", args: { path: "a.txt", content: "被覆盖了\n" } }];
      await server.handle(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 9002,
          method: "turn/start",
          params: { input: "覆盖 a.txt", cwd: repo, approvalPolicy: "auto" },
        }),
      );
      const askFrame = await waitFor(
        () => toolCallFrames(mark).find((f) => f.params.decision === "ask" && f.params.call.name === "write_file"),
        "write_file 的 ask 帧（auto 被抬成 ask）",
      );
      // 批准前：磁盘一字节未变
      const pendingContent = await fs.readFile(path.join(repo, "a.txt"), "utf8");
      assert(pendingContent === "v2\n", `批准前磁盘必须原样保留（实际 ${JSON.stringify(pendingContent)}）`);
      assert(
        (askFrame.params.reasons ?? []).some((r: string) => String(r).includes(DIRTY_WORKTREE_CODE)),
        `ask 理由应带 ${DIRTY_WORKTREE_CODE}：${JSON.stringify(askFrame.params.reasons)}`,
      );

      // 拒绝 → 内容仍未变，tool_result.ok=false
      await new Promise((resolve) => setTimeout(resolve, 120)); // 让 onApprovalRequired 把 pending 登记好
      await server.handle(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 9003,
          method: "tool/approve",
          params: { callId: askFrame.params.call.id, approved: false },
        }),
      );
      const rejected = await waitFor(
        () => toolResultFrames(mark).find((f) => f.params.result.id === askFrame.params.call.id),
        "拒绝后的 tool_result",
      );
      assert(rejected.params.result.ok === false, "拒绝后 tool_result.ok 应为 false");
      const afterReject = await fs.readFile(path.join(repo, "a.txt"), "utf8");
      assert(afterReject === "v2\n", `拒绝后磁盘必须原样保留（实际 ${JSON.stringify(afterReject)}）`);

      // 再来一轮，这次批准 → 内容才更新
      mark = frames.length;
      await server.handle(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 9004,
          method: "turn/start",
          params: { input: "覆盖 a.txt", cwd: repo, approvalPolicy: "auto" },
        }),
      );
      const askFrame2 = await waitFor(
        () => toolCallFrames(mark).find((f) => f.params.decision === "ask" && f.params.call.name === "write_file"),
        "第二次 ask 帧",
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
      await server.handle(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 9005,
          method: "tool/approve",
          params: { callId: askFrame2.params.call.id, approved: true },
        }),
      );
      const approved = await waitFor(
        () => toolResultFrames(mark).find((f) => f.params.result.id === askFrame2.params.call.id),
        "批准后的 tool_result",
      );
      assert(approved.params.result.ok === true, `批准后应执行成功：${approved.params.result.content}`);
      const afterApproveContent = await fs.readFile(path.join(repo, "a.txt"), "utf8");
      assert(afterApproveContent === "被覆盖了\n", `批准后内容才更新（实际 ${JSON.stringify(afterApproveContent)}）`);

      // 11-c) 同一个 turn 内两次覆写同一 dirty 文件 → 只弹一次审批（减噪不能变成打扰）
      mark = frames.length;
      script = [
        { id: "call_two_1", name: "write_file", args: { path: "a.txt", content: "A\n" } },
        { id: "call_two_2", name: "write_file", args: { path: "a.txt", content: "B\n" } },
      ];
      await server.handle(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 9006,
          method: "turn/start",
          params: { input: "写两次 a.txt", cwd: repo, approvalPolicy: "auto" },
        }),
      );
      const firstAsk = await waitFor(
        () => toolCallFrames(mark).find((f) => f.params.decision === "ask"),
        "同 turn 第一次 ask",
      );
      await new Promise((resolve) => setTimeout(resolve, 120));
      await server.handle(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 9007,
          method: "tool/approve",
          params: { callId: firstAsk.params.call.id, approved: true },
        }),
      );
      await waitFor(
        () => frames.slice(mark).some((f) => f.method === "turn/done" || f.method === "turn/error") || undefined,
        "11-c 轮结束",
      );
      const asksInTurn = toolCallFrames(mark).filter((f) => f.params.decision === "ask");
      assert(
        asksInTurn.length === 1,
        `同 turn 内第二次覆写同一文件不应再弹审批（实际 ${asksInTurn.length} 次）`,
      );
      const twoResults = toolResultFrames(mark);
      assert(
        twoResults.length === 2 && twoResults.every((f) => f.params.result.ok === true),
        `两次覆写都应执行成功：${JSON.stringify(twoResults.map((f) => f.params.result))}`,
      );
      const twiceContent = await fs.readFile(path.join(repo, "a.txt"), "utf8");
      assert(twiceContent === "B\n", `两次覆写后内容应为 B（实际 ${JSON.stringify(twiceContent)}）`);
      realGitChecked = true;
    } finally {
      server.stop();
    }
  } else {
    // 机器没装 git：跳过真实仓库部分（注入式用例已覆盖判定逻辑）。
    console.log("  note: 未检测到 git，跳过真实仓库用例（注入式用例已覆盖判定逻辑）");
  }

  console.log(
    `OK: path-guard 黑名单（git/凭据/系统/根删除）+ 工具硬拒 + dirty 三段式` +
      `（保护 / 能绕就绕 / 绕不过才问人）+ auto→ask 端到端` +
      `${realGitChecked ? "（含真实 git 仓库）" : "（真实 git 用例已跳过）"} 全部通过。`,
  );
}

try {
  await main();
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
