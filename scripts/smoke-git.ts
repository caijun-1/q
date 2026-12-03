// 冒烟测试：git 闭环（P0-7 / T05）。
//   - git_status：分支 + 变更清单（含 ?? untracked）+ 干净态
//   - git_diff：内容 / stat / staged / 路径限定 / 超限截断
//   - git_commit：缺 message 被拒、默认 add -u 只提交已跟踪改动、新增文件需显式 paths、
//                 返回短哈希与实际提交清单
//   - D5：push / reset --hard / rebase / --amend / -a / --no-verify / shell 元字符一律
//         git_forbidden_subcommand（既经 assertSafeGitArgs，也经 execGit 拒绝）
//   - 降级：非 git 目录返回 not_a_git_repo，不抛崩
//   - Policy：git_status/git_diff 低风险 auto、git_commit 50 分（ask 模式必须审批）；
//             审批被拒 → 不落库（HEAD 不变）
//   - 预览：git_commit 审批前给出命令 + 待提交文件清单
//   - 工具面：depth=0 有 git_*，depth=1 没有（子代理不给写能力）
// 全程 os.tmpdir + 真实 git init，try/finally 清理；git 配置文件指向临时空文件，
// 不受本机 global config（gpgsign 等）影响。
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const execFileAsync = promisify(execFile);
const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-git-"));
const dataDir = path.join(tmpRoot, "data");
const repo = path.join(tmpRoot, "repo");
const plainDir = path.join(tmpRoot, "not-a-repo");
const emptyConfig = path.join(tmpRoot, "gitconfig");

process.env.FUSION_DATA_DIR = dataDir;
// 隔离本机 git 配置（gpgsign / hooks / template），保证提交结果确定。
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_AUTHOR_NAME = "Q Smoke";
process.env.GIT_AUTHOR_EMAIL = "q-smoke@example.com";
process.env.GIT_COMMITTER_NAME = "Q Smoke";
process.env.GIT_COMMITTER_EMAIL = "q-smoke@example.com";

await fs.mkdir(dataDir, { recursive: true });
await fs.mkdir(repo, { recursive: true });
await fs.mkdir(plainDir, { recursive: true });
await fs.writeFile(emptyConfig, "", "utf8");

async function rawGit(args: string[], cwd = repo): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, windowsHide: true });
  return String(stdout ?? "");
}

async function write(file: string, text: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}

const {
  ALLOWED_VERBS,
  GitError,
  assertSafeGitArgs,
  detectGit,
  execGit,
  gitCommit,
  gitDiff,
  gitStatus,
} = await import("../src/kernel/git");
const { PolicyEngine } = await import("../src/kernel/policy");
const { buildToolPreview, createGitTools } = await import("../src/kernel/tools");
const { RpcServer } = await import("../src/kernel/rpc");
const { Session } = await import("../src/kernel/session");
const { METHODS } = await import("../src/protocol/index");

try {
  /* ==================== 0) 准备一个真实仓库 ==================== */
  await rawGit(["init", "-q", "-b", "main"]);
  await write(path.join(repo, "a.txt"), "one\n");
  await rawGit(["add", "a.txt"]);
  await rawGit(["commit", "-q", "-m", "init"]);
  const headInit = (await rawGit(["rev-parse", "--short", "HEAD"])).trim();

  {
    const detection = await detectGit(repo);
    assert(detection.available === true, "应检测到 git 可执行文件");
    assert(detection.repo === true, "临时目录应被识别为 git 仓库");
    const notRepo = await detectGit(plainDir);
    assert(notRepo.available === true && notRepo.repo === false, `非仓库应识别为 repo=false：${JSON.stringify(notRepo)}`);
    console.log(`OK 0: 真实仓库就绪（HEAD=${headInit}）/ detectGit 区分「无 git」与「非仓库」`);
  }

  /* ==================== 1) git_status：干净 / 变更 / untracked ==================== */
  {
    const clean = await gitStatus(repo);
    assert(clean.ok === true, `初始状态应 ok：${JSON.stringify(clean.error)}`);
    assert(clean.clean === true && clean.files.length === 0, "初始应无变更");
    assert(clean.branch === "main", `分支应为 main：${clean.branch}`);

    await write(path.join(repo, "a.txt"), "two\n");
    await write(path.join(repo, "b.txt"), "brand-new\n");

    const dirty = await gitStatus(repo);
    assert(dirty.ok === true && dirty.clean === false, "有改动后应非干净");
    const statuses = dirty.files.map((f) => `${f.status}:${f.path}`).sort();
    assert(statuses.includes("M:a.txt"), `应出现 M:a.txt：${JSON.stringify(statuses)}`);
    assert(statuses.includes("??:b.txt"), `应出现 ?? untracked：${JSON.stringify(statuses)}`);
    const untracked = dirty.files.find((f) => f.path === "b.txt")!;
    assert(untracked.staged === false, "untracked 不应是 staged");

    // 非仓库降级
    const notRepo = await gitStatus(plainDir);
    assert(notRepo.ok === false, "非仓库应 ok=false");
    assert(notRepo.error?.code === "not_a_git_repo", `应为 not_a_git_repo：${JSON.stringify(notRepo.error)}`);
    console.log("OK 1: git_status（分支 / 干净态 / M + ?? / 非仓库 not_a_git_repo 不崩）");
  }

  /* ==================== 2) git_diff：内容 / stat / 路径 / 截断 ==================== */
  {
    const full = await gitDiff(repo);
    assert(full.ok === true, `diff 应 ok：${JSON.stringify(full.error)}`);
    assert(full.text.includes("-one") && full.text.includes("+two"), `diff 应含改动：${full.text.slice(0, 200)}`);
    assert(full.truncated === false, "小 diff 不应截断");

    const stat = await gitDiff(repo, { stat: true });
    assert(stat.ok === true && stat.text.includes("a.txt"), `--stat 应含 a.txt：${stat.text.slice(0, 200)}`);

    const byPath = await gitDiff(repo, { path: "a.txt" });
    assert(byPath.text.includes("a.txt") && !byPath.text.includes("b.txt"), "path 限定应只含目标文件");
    const other = await gitDiff(repo, { path: "b.txt" });
    assert(!other.text.includes("brand-new"), "untracked 不出现在 git diff（与 git 行为一致）");

    // 超限截断：先把 a.txt 撑成大改动，再用 maxChars=200 取
    const bigBody = Array.from({ length: 80 }, (_, i) => `line-${i}-${"x".repeat(40)}`).join("\n");
    await write(path.join(repo, "a.txt"), `${bigBody}\n`);
    const clipped = await gitDiff(repo, { maxChars: 200 });
    assert(clipped.truncated === true, "超限应标注 truncated");
    assert(clipped.text.includes("diff 已截断"), "截断应带提示");
    // 复原为小改动，后续提交用例按小 diff 走
    await write(path.join(repo, "a.txt"), "two\n");

    // 越界路径必须拒绝（gitDiff 以结构化错误降级返回，不抛）
    const escape = await gitDiff(repo, { path: "../outside.txt" });
    assert(escape.ok === false, "越界路径应失败");
    assert(escape.error?.code === "git_forbidden_subcommand", `越界应 git_forbidden_subcommand：${JSON.stringify(escape.error)}`);

    const stagedBefore = await gitDiff(repo, { staged: true });
    assert(stagedBefore.ok === true && stagedBefore.text.trim() === "", "未 add 前 --cached 应为空");
    console.log("OK 2: git_diff（内容 / --stat / path 限定 / 截断标注 / 越界拒绝 / --cached）");
  }

  /* ==================== 3) D5：危险子命令与危险参数一律拒绝 ==================== */
  {
    const forbidden: Array<{ args: string[]; label: string }> = [
      { args: ["push", "origin", "main"], label: "push" },
      { args: ["reset", "--hard", "HEAD~1"], label: "reset --hard" },
      { args: ["rebase", "-i", "HEAD~2"], label: "rebase" },
      { args: ["commit", "--amend", "-m", "x"], label: "commit --amend" },
      { args: ["commit", "-m", "x", "--no-verify"], label: "--no-verify" },
      { args: ["commit", "-a", "-m", "x"], label: "commit -a" },
      { args: ["checkout", "--", "a.txt"], label: "checkout" },
      { args: ["-C", "/tmp", "status"], label: "-C 换仓库" },
      // 注意：元字符扫描只作用于「指令参数位」。`-m` 之后的消息体与 `--` 之后的路径属于
      // 数据位，由 execFile 传 argv 不经 shell，故豁免（见下方 OK 4b）。此处测的是指令位。
      { args: ["log", "--pretty=%H; rm -rf /"], label: "shell 元字符（指令位）" },
      { args: ["rev-parse", "HEAD|whoami"], label: "shell 管道符（指令位）" },
      { args: ["commit", "-m", "x", "$(whoami)"], label: "命令替换（指令位）" },
      { args: ["commit", "-m", "a\0b"], label: "消息体空字节" },
      { args: ["commit", "--upload-pack=evil", "-m", "x"], label: "赋值型危险参数" },
      { args: [], label: "空参数" },
    ];
    for (const item of forbidden) {
      let message = "";
      try {
        assertSafeGitArgs(item.args);
      } catch (err) {
        message = (err as Error).message;
        assert(err instanceof GitError, `${item.label} 应抛 GitError`);
        assert((err as InstanceType<typeof GitError>).code === "git_forbidden_subcommand" || item.label === "空参数", `${item.label} 应为 git_forbidden_subcommand：${message}`);
      }
      assert(message.length > 0, `${item.label} 应被拒绝`);
      assert(message.includes("git_forbidden_subcommand") || item.label === "空参数", `${item.label} 拒绝信息应带码：${message}`);
    }
    // 白名单动词本身允许
    assertSafeGitArgs(["status", "--porcelain"]);
    assertSafeGitArgs(["diff", "--cached", "--", "a.txt"]);
    assertSafeGitArgs(["rev-parse", "--short", "HEAD"]);
    assert(ALLOWED_VERBS.includes("symbolic-ref"), "白名单应含 symbolic-ref");

    // 经 execGit 也同样拒绝（不只是校验函数）
    let execRejected = "";
    try {
      await execGit(repo, ["push", "origin", "main"]);
    } catch (err) {
      execRejected = (err as Error).message;
    }
    assert(execRejected.includes("git_forbidden_subcommand"), `execGit 应拒绝 push：${execRejected}`);
    console.log("OK 3: D5 白名单（push/reset --hard/rebase/--amend/-a/--no-verify/-C/元字符 全拒，白名单动词放行）");
  }

  /* ==================== 4) git_commit：message 必填 / add -u 范围 / paths 显式 / 短哈希 ==================== */
  {
    // message 缺失
    let noMessage = "";
    try {
      await gitCommit(repo, { message: "   " });
    } catch (err) {
      noMessage = (err as Error).message;
    }
    assert(noMessage.includes("message required"), `缺 message 应报错：${noMessage}`);
    assert(noMessage.includes("git_failed"), "缺 message 应带 git_failed 码");

    // 默认 add -u：只提交 a.txt，b.txt 仍 untracked
    const first = await gitCommit(repo, { message: "改 a.txt" });
    assert(first.ok === true, `提交应成功：${JSON.stringify(first.error)}`);
    assert(/^[0-9a-f]{6,}$/.test(first.hash ?? ""), `应返回短哈希：${first.hash}`);
    assert(first.committed.length === 1 && first.committed[0] === "a.txt", `committed 应只有 a.txt：${JSON.stringify(first.committed)}`);
    assert((first.skippedUntracked ?? []).includes("b.txt"), `应提示未提交的 b.txt：${JSON.stringify(first.skippedUntracked)}`);
    const afterFirst = await gitStatus(repo);
    assert(afterFirst.files.some((f) => f.status === "??" && f.path === "b.txt"), "b.txt 应仍是 untracked（新增文件不隐式入库）");
    assert(!afterFirst.files.some((f) => f.path === "a.txt"), "a.txt 应已提交（工作区无改动）");

    // 显式 paths：新增文件被纳入
    const second = await gitCommit(repo, { message: "新增 b.txt", paths: ["b.txt"] });
    assert(second.ok === true, `显式 paths 提交应成功：${JSON.stringify(second.error)}`);
    assert(second.committed.includes("b.txt"), `committed 应含 b.txt：${JSON.stringify(second.committed)}`);
    const afterSecond = await gitStatus(repo);
    assert(afterSecond.clean === true, `两次提交后应干净：${JSON.stringify(afterSecond.files)}`);

    // 无改动时提交应失败（不静默成功）
    const empty = await gitCommit(repo, { message: "没东西可提交" });
    assert(empty.ok === false && empty.error?.code === "git_failed", `无改动应失败：${JSON.stringify(empty)}`);

    // 非仓库降级
    const notRepo = await gitCommit(plainDir, { message: "x" });
    assert(notRepo.ok === false && notRepo.error?.code === "not_a_git_repo", `非仓库应 not_a_git_repo：${JSON.stringify(notRepo)}`);
    console.log("OK 4: git_commit（缺 message 拒 / add -u 只提交修改 / 新增需 paths / 短哈希 / 无改动失败 / 非仓库降级）");
  }

  /* ==================== 4b) git_commit 消息体：允许 & ; $ 与多行（execFile 不经 shell） ==================== */
  {
    await write(path.join(repo, "msg1.txt"), "m1\n");
    const r1 = await gitCommit(repo, { message: "fix: a & b; cost $5", paths: ["msg1.txt"] });
    assert(r1.ok, `含 & ; $ 的单行 message 应成功：${JSON.stringify(r1.error)}`);
    assert(typeof r1.hash === "string" && r1.hash.length >= 7, `应返回短哈希：${r1.hash}`);

    await write(path.join(repo, "msg2.txt"), "m2\n");
    const r2 = await gitCommit(repo, { message: "feat: 多行标题\n\n- 第一行\n- 第二行", paths: ["msg2.txt"] });
    assert(r2.ok, `多行 message 应成功：${JSON.stringify(r2.error)}`);

    // 数据放行不等于指令放行：危险子命令仍必须被拒。
    for (const bad of [["push"], ["reset", "--hard"], ["rebase", "main"], ["commit", "--amend", "-m", "x"]]) {
      let blocked = false;
      try {
        assertSafeGitArgs(bad);
      } catch (err) {
        blocked = (err as InstanceType<typeof GitError>).code === "git_forbidden_subcommand";
      }
      assert(blocked, `危险子命令应仍被拒：${bad.join(" ")}`);
    }
    console.log("OK 4b: git 消息体（& ; $ 与多行放行，push/reset --hard/rebase/--amend 仍拒）");
  }

  /* ==================== 5) Policy：只读 auto、提交需审批、被拒不落库 ==================== */
  {
    const ask = new PolicyEngine("ask");
    const statusDecision = ask.evaluate({ name: "git_status", args: {} }, { cwd: repo });
    const diffDecision = ask.evaluate({ name: "git_diff", args: {} }, { cwd: repo });
    const commitDecision = ask.evaluate({ name: "git_commit", args: { message: "x" } }, { cwd: repo });
    assert(statusDecision.decision === "auto" && statusDecision.score <= 10, `git_status 应为低风险 auto：${JSON.stringify(statusDecision)}`);
    assert(diffDecision.decision === "auto", `git_diff 应为 auto：${JSON.stringify(diffDecision)}`);
    assert(commitDecision.score >= 45, `git_commit 分值应 ≥45：${commitDecision.score}`);
    assert(commitDecision.decision === "ask", `ask 模式下 git_commit 必须弹审批：${commitDecision.decision}`);

    // 审批被拒（ask + 无审批通道）→ 不执行、HEAD 不变
    const headBefore = (await rawGit(["rev-parse", "HEAD"])).trim();
    await write(path.join(repo, "a.txt"), "three\n");
    const scripted = {
      name: "scripted",
      index: 0,
      async *streamTurn(): AsyncGenerator<{ type: string; text?: string; call?: unknown; stopReason?: string }> {
        const step = this.index++;
        if (step > 0) {
          yield { type: "done", stopReason: "end_turn" };
          return;
        }
        yield {
          type: "tool_call",
          call: { id: "c1", name: "git_commit", args: { message: "should be rejected" } },
        };
        yield { type: "done", stopReason: "tool_use" };
      },
    };
    const session = new Session(scripted as unknown as import("../src/kernel/provider").Provider);
    let toolResult: { name: string; ok: boolean; content: string } | undefined;
    await session.runTurn(
      { input: "提交一下", cwd: repo, approvalPolicy: "ask" },
      {
        onDelta: () => {},
        onToolCall: () => {},
        onToolResult: (r) => {
          toolResult = { name: r.name, ok: r.ok, content: r.content };
        },
        onDone: () => {},
        onError: (m) => {
          throw new Error(`不应出现 turn 错误：${m}`);
        },
      },
    );
    assert(!!toolResult && toolResult.ok === false, `无审批通道时 git_commit 应被拒：${JSON.stringify(toolResult)}`);
    assert(toolResult!.content.includes("approval rejected"), `拒绝原因应为 approval rejected：${toolResult!.content}`);
    const headAfter = (await rawGit(["rev-parse", "HEAD"])).trim();
    assert(headBefore === headAfter, "审批被拒后不得产生新提交（D5）");
    console.log("OK 5: Policy（只读 auto / git_commit 50 分 ask）/ 审批被拒不落库（HEAD 不变）");
  }

  /* ==================== 6) 审批预览：命令 + 待提交清单 ==================== */
  {
    const preview = await buildToolPreview({ id: "p1", name: "git_commit", args: { message: "改 a.txt" } }, { cwd: repo });
    assert(!!preview, "git_commit 应产出预览");
    assert(preview!.kind === "command", `预览类型应为 command：${preview!.kind}`);
    assert((preview!.command ?? "").includes("git commit -m"), `预览应含 commit 命令：${preview!.command}`);
    assert((preview!.command ?? "").includes("git add -u"), "默认范围应为 add -u");
    assert((preview!.command ?? "").includes("a.txt"), `预览应含待提交文件：${preview!.command}`);

    const withPaths = await buildToolPreview(
      { id: "p2", name: "git_commit", args: { message: "新增", paths: ["n.txt"] } },
      { cwd: repo },
    );
    assert((withPaths!.command ?? "").includes("-- n.txt"), `显式 paths 应体现在命令里：${withPaths!.command}`);

    // 非仓库目录不得抛错
    const noRepoPreview = await buildToolPreview({ id: "p3", name: "git_commit", args: { message: "x" } }, { cwd: plainDir });
    assert(!!noRepoPreview && noRepoPreview.kind === "command", "非仓库时仍应返回命令预览（不崩）");
    console.log("OK 6: git_commit 审批预览（命令 + 文件清单 + 显式 paths + 非仓库不崩）");
  }

  /* ==================== 7) 工具面：depth 降级 + RPC 端到端 ==================== */
  {
    const frames: Array<Record<string, unknown>> = [];
    const scripted = {
      name: "scripted",
      index: 0,
      async *streamTurn(): AsyncGenerator<{ type: string; text?: string; call?: unknown; stopReason?: string }> {
        const step = this.index++;
        if (step > 0) {
          yield { type: "done", stopReason: "end_turn" };
          return;
        }
        yield { type: "tool_call", call: { id: "g1", name: "git_status", args: {} } };
        yield { type: "done", stopReason: "tool_use" };
      },
    };
    const server = new RpcServer(
      (msg) => frames.push(msg as Record<string, unknown>),
      () => scripted as unknown as import("../src/kernel/provider").Provider,
    );
    type Probe = { has(name: string): boolean };
    const main = (server as unknown as { createTools(depth: number): Probe }).createTools(0);
    const sub = (server as unknown as { createTools(depth: number): Probe }).createTools(1);
    for (const name of ["git_status", "git_diff", "git_commit"]) {
      assert(main.has(name), `depth=0 应有 ${name}`);
      assert(!sub.has(name), `depth=1 不应有 ${name}（子代理不给 git 写能力）`);
    }
    // createGitTools 与运行时注册的是同一批语义
    const names = createGitTools().map((t) => t.name).sort();
    assert(names.join(",") === "git_commit,git_diff,git_status", `createGitTools 应返回三工具：${names}`);

    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 1, method: METHODS.TURN_START, params: { input: "看状态", cwd: repo } }));
    // 轮询等待（固定 sleep 在慢机器上会偶发失败）。
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (frames.some((f) => f.method === "turn/tool_result")) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const result = frames
      .filter((f) => f.method === "turn/tool_result")
      .map((f) => (f.params as { result: { name: string; ok: boolean; content: string } }).result)
      .find((r) => r.name === "git_status");
    assert(!!result && result.ok, `RPC 内 git_status 应成功：${JSON.stringify(result)}`);
    assert(result!.content.includes("branch=main"), `结果应含分支：${result!.content}`);
    console.log("OK 7: 工具面（depth=0 三工具 / depth=1 无）/ RPC 端到端 git_status");
  }

  console.log("OK: git 闭环（status / diff / commit / D5 白名单 / 审批不落库 / 预览 / depth 降级）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
