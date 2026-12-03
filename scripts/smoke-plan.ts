// 冒烟测试：plan-first + 子代理升级（T04）。
//   - 双重只读拦截：plan 阶段 shell/write_file/apply_patch 被拒、mcp__* 被拒、只读放行
//     （第一道 = Policy extraRule，第二道 = ToolGuard；两者都做规则级断言）
//   - 无探索直接交卷 → 拒绝（no_exploration）
//   - submit_plan → plan/proposed 通知；approve 后同 turnId 续跑、turn/done 只一次、编辑步骤生效并落盘
//   - replan → 回到 planning（同轮第二次 plan/proposed）后批准
//   - cancel → 干净结束（stopReason=cancelled）
//   - 子代理：只读放行 / 写操作因无审批通道被拒（D4）/ 摘要长度受限 / 白名单外拒绝
//     / depth=1 无 spawn_subagent / 技能激活隔离
// 全程 os.tmpdir + FUSION_DATA_DIR 隔离，不联网，不污染仓库根。
// 运行：npm run smoke:plan
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-plan-"));
const dataDir = path.join(tmpRoot, "data");
const wsRoot = path.join(tmpRoot, "ws");
process.env.FUSION_DATA_DIR = dataDir;
await fs.mkdir(path.join(wsRoot, ".q"), { recursive: true });
await fs.mkdir(dataDir, { recursive: true });
await fs.writeFile(path.join(wsRoot, "note.txt"), "NOTE-CONTENT\n", "utf8");

const { RpcServer } = await import("../src/kernel/rpc");
const { METHODS } = await import("../src/protocol/index");
const { composeTurnGuard, createPlanReadonlyRule } = await import("../src/kernel/session");
const { PlanStore, createSubmitPlanTool, normalizePlanSteps, formatPlanSteps } = await import("../src/kernel/plan");
const { SUBAGENT_SUMMARY_MAX_CHARS, SUBAGENT_TRUNCATION_MARK, buildSubagentSummary } = await import(
  "../src/kernel/subagent"
);

type Call = { name: string; args: Record<string, unknown> };
type Step = { calls?: Call[]; text?: string };

/* ---------------- scripted provider（主会话脚本 + 每个子代理一份脚本） ---------------- */

const LONG_TEXT = "长文本".repeat(900); // 2700 字，用于触发摘要截断

/** 主会话（含 plan 轮次）的逐步脚本。 */
const mainScript: Step[] = [
  // ---- Turn A（plan）：无探索直接交卷 → 拒 ----
  { calls: [{ name: "submit_plan", args: { steps: [{ step: "先看看代码" }] } }] },
  // 只读探索（计入 explored）
  { calls: [{ name: "read_file", args: { path: "note.txt" } }] },
  // 写类 + MCP：全部应被拒
  {
    calls: [
      { name: "shell", args: { command: "echo should-not-run" } },
      { name: "write_file", args: { path: "plan-blocked.txt", content: "x" } },
      { name: "apply_patch", args: { patch: "*** Begin Patch\n*** Add File: p.txt\n+a\n*** End Patch" } },
      { name: "mcp__demo__ping", args: {} },
    ],
  },
  // 交卷（有探索了）→ 等 approve（带编辑步骤）
  {
    calls: [
      {
        name: "submit_plan",
        args: {
          steps: [
            { step: "模型写的第 1 步", status: "pending" },
            { step: "模型写的第 2 步", status: "pending" },
            { step: "模型写的第 3 步", status: "pending" },
          ],
        },
      },
    ],
  },
  // 批准后：写文件应放行
  { calls: [{ name: "write_file", args: { path: "after-approve.txt", content: "approved-write" } }] },
  { calls: [] },
  // ---- Turn B（plan + replan）：探索 → 交卷 → replan → 再探索 → 交卷 → approve ----
  { calls: [{ name: "read_file", args: { path: "note.txt" } }] },
  { calls: [{ name: "submit_plan", args: { steps: [{ step: "第一版计划" }] } }] },
  { calls: [{ name: "list_files", args: {} }] },
  { calls: [{ name: "submit_plan", args: { steps: [{ step: "第二版计划 A" }, { step: "第二版计划 B" }] } }] },
  { calls: [] },
  // ---- Turn C（plan + cancel）----
  { calls: [{ name: "read_file", args: { path: "note.txt" } }] },
  { calls: [{ name: "submit_plan", args: { steps: [{ step: "会被取消的计划" }] } }] },
  // ---- Turn D（normal）：skill 激活 → 子代理 ×3 ----
  { calls: [{ name: "skill_use", args: { id: "iso-skill" } }] },
  {
    calls: [
      { name: "spawn_subagent", args: { task: "只读任务" } },
      { name: "spawn_subagent", args: { task: "白名单任务", tools: ["echo"] } },
      { name: "spawn_subagent", args: { task: "隔离与摘要任务", model: "mock-child" } },
    ],
  },
  { calls: [] },
];

/** 子代理脚本（每个子会话一份，按创建顺序取）。 */
const childScripts: Step[][] = [
  // 子代理 A：只读放行 + 写类因无审批通道被拒
  [
    {
      calls: [
        { name: "read_file", args: { path: "note.txt" } },
        { name: "write_file", args: { path: "child-write.txt", content: "x" } },
        { name: "shell", args: { command: "echo child-no" } },
      ],
    },
    { calls: [] },
  ],
  // 子代理 B：白名单外（read_file 不在 ["echo"] 里）拒绝 —— 用只读工具，
  // 确保拒因来自白名单守卫而不是「无审批通道」（policy 先于 guard 生效）。
  [{ calls: [{ name: "read_file", args: { path: "note.txt" } }] }, { calls: [] }],
  // 子代理 C：echo（隔离验证）+ 超长文本（摘要截断）
  [{ calls: [{ name: "echo", args: { text: "child-c-echo" } }] }, { text: LONG_TEXT }],
];

let providerCount = 0;
let childIndex = 0;

function makeScripted(script: Step[]) {
  let index = 0;
  return {
    name: "scripted",
    async *streamTurn(): AsyncGenerator<{ type: string; text?: string; call?: unknown; stopReason?: string }> {
      const step = script[index++] ?? { calls: [] };
      if (step.text) yield { type: "delta", text: step.text };
      const calls = step.calls ?? [];
      if (!calls.length) {
        yield { type: "done", stopReason: "end_turn" };
        return;
      }
      yield { type: "delta", text: "step" };
      for (const [i, call] of calls.entries()) {
        yield { type: "tool_call", call: { id: `c_${index}_${i}`, name: call.name, args: call.args } };
      }
      yield { type: "done", stopReason: "tool_use" };
    },
  };
}

const frames: Array<Record<string, unknown>> = [];
const mainProvider = makeScripted(mainScript);
const server = new RpcServer(
  (msg) => frames.push(msg as Record<string, unknown>),
  () => {
    providerCount++;
    if (providerCount === 1) return mainProvider as unknown as import("../src/kernel/provider").Provider;
    const script = childScripts[childIndex++] ?? [];
    return makeScripted(script) as unknown as import("../src/kernel/provider").Provider;
  },
);

type Probe = { has(name: string): boolean };
const rpcCall = async (id: number, method: string, params?: unknown) => {
  await server.handle(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  return frames.find((f) => f.id === id) as
    | { result?: Record<string, unknown>; error?: { code: number; message: string } }
    | undefined;
};

async function waitFor(check: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const begin = Date.now();
  while (Date.now() - begin < timeoutMs) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`FAIL: 等待超时：${label}`);
}

const notifications = (method: string) =>
  frames.filter((f) => f.method === method).map((f) => f.params as Record<string, unknown>);
const toolsOf = (turnId: string) =>
  notifications("turn/tool_result")
    .filter((p) => p.turnId === turnId)
    .map((p) => p.result as { name: string; ok: boolean; content: string });
const byName = (turnId: string, name: string) => toolsOf(turnId).find((r) => r.name === name);
const callInfoOf = (turnId: string, name: string) =>
  notifications("turn/tool_call")
    .filter((p) => p.turnId === turnId)
    .map((p) => p as { call: { name: string }; decision?: string; risk?: string; reasons?: string[] })
    .find((p) => p.call.name === name);

try {
  /* ==================== 1) 双重只读拦截（规则级：两层各自断言） ==================== */
  {
    // 第一道：Policy extraRule（只读阶段）
    const rule = createPlanReadonlyRule(() => true);
    const denyOf = (name: string) => rule({ name, args: {} }, { cwd: wsRoot });
    assert(denyOf("shell")?.deny === true, "Policy 层应 deny shell");
    assert(denyOf("write_file")?.deny === true, "Policy 层应 deny write_file");
    assert(denyOf("apply_patch")?.deny === true, "Policy 层应 deny apply_patch");
    assert(denyOf("spawn_subagent")?.deny === true, "Policy 层应 deny spawn_subagent");
    assert(denyOf("mcp__demo__ping")?.deny === true, "Policy 层应 deny mcp__*（R3）");
    assert(denyOf("mcp__demo__ping")?.reasons?.includes("plan_mcp_disabled") === true, "MCP 拒绝理由应为 plan_mcp_disabled");
    assert(denyOf("read_file") === undefined, "Policy 层不应拦只读工具");
    assert(denyOf("submit_plan")?.score === 0, "submit_plan 应给 0 分（交卷不算副作用）");

    // 第二道：ToolGuard（只读阶段 + 外部守卫叠加）
    const guard = composeTurnGuard(undefined, "plan", () => true);
    assert(!!guard, "plan 模式应产生守卫");
    const verdictOf = async (name: string) => guard!({ name, args: {} }, { cwd: wsRoot, model: "m" });
    assert((await verdictOf("shell")).allowed === false, "Guard 层应拒 shell");
    assert((await verdictOf("write_file")).allowed === false, "Guard 层应拒 write_file");
    assert((await verdictOf("apply_patch")).allowed === false, "Guard 层应拒 apply_patch");
    assert((await verdictOf("spawn_subagent")).allowed === false, "Guard 层应拒 spawn_subagent");
    assert((await verdictOf("mcp__demo__ping")).allowed === false, "Guard 层应拒 mcp__*");
    assert((await verdictOf("read_file")).allowed === true, "Guard 层应放行只读工具");
    const shellVerdict = await verdictOf("shell");
    assert((shellVerdict.reason ?? "").includes("plan_mode_readonly"), `拒绝理由应带 plan_mode_readonly：${shellVerdict.reason}`);

    // 批准后（readOnly=false）两层都不再限制
    const ruleAfter = createPlanReadonlyRule(() => false);
    assert(ruleAfter({ name: "write_file", args: {} }, { cwd: wsRoot }) === undefined, "批准后 Policy 层应放行写");
    const guardAfter = composeTurnGuard(undefined, "plan", () => false);
    assert((await guardAfter!({ name: "write_file", args: {} }, { cwd: wsRoot, model: "m" })).allowed === true, "批准后 Guard 层应放行写");

    // normal 模式：守卫原样透传（行为不变）
    const baseGuard = () => ({ allowed: false, reason: "base_denied" });
    assert(composeTurnGuard(baseGuard, "normal", () => true) === baseGuard, "normal 模式应原样返回外部守卫");
    assert(composeTurnGuard(undefined, "normal", () => true) === undefined, "normal 模式无守卫时应为 undefined");

    // 计划工具与归一化
    const tool = createSubmitPlanTool();
    assert(tool.name === "submit_plan", "工具名应为 submit_plan");
    let notPlanError = "";
    try {
      await tool.run({ steps: [{ step: "x" }] }, { cwd: wsRoot, model: "m" });
    } catch (err) {
      notPlanError = (err as Error).message;
    }
    assert(notPlanError.includes("plan_mode_required"), `非 plan 模式调用应报 plan_mode_required：${notPlanError}`);
    assert(normalizePlanSteps([{ step: "a" }])[0].status === "pending", "status 缺省应为 pending");
    let emptyError = "";
    try {
      normalizePlanSteps([]);
    } catch (err) {
      emptyError = (err as Error).message;
    }
    assert(emptyError.includes("must not be empty"), "空步骤应被拒");
    assert(formatPlanSteps([{ step: "a", status: "done" }]).includes("[done] a"), "formatPlanSteps 应带状态");
    console.log("OK 1: 双重只读拦截（Policy 层 + Guard 层各自断言）/ normal 模式守卫零改动 / submit_plan 非 plan 拒绝 / 步骤归一化");
  }

  /* ==================== 2) depth 语义：submit_plan 主会话有、子代理无 ==================== */
  {
    const main = (server as unknown as { createTools(depth: number): Probe }).createTools(0);
    const sub = (server as unknown as { createTools(depth: number): Probe }).createTools(1);
    assert(main.has("submit_plan"), "depth=0 应注册 submit_plan（registerToolSource）");
    assert(main.has("spawn_subagent"), "depth=0 应有 spawn_subagent");
    assert(!sub.has("submit_plan"), "depth=1 不应有 submit_plan");
    assert(!sub.has("spawn_subagent"), "depth=1 不应有 spawn_subagent（禁嵌套）");
    console.log("OK 2: 工具源按 depth 降级（submit_plan / spawn_subagent 仅主会话）");
  }

  /* ==================== 3) plan 轮：无探索拒计划 → 只读拦截 → approve 续跑 ==================== */
  const turnA = (await rpcCall(1, METHODS.TURN_START, {
    input: "先规划再实现",
    cwd: wsRoot,
    mode: "plan",
    approvalPolicy: "auto",
  }))!.result as { turnId: string; sessionId: string };
  assert(!!turnA?.turnId, "plan 轮应返回 turnId");
  const turnAId = turnA.turnId;

  await waitFor(() => notifications("plan/proposed").some((p) => p.turnId === turnAId), "第 1 轮 plan/proposed");
  const proposedA = notifications("plan/proposed").filter((p) => p.turnId === turnAId)[0];
  assert(proposedA.mode === "plan", "plan/proposed.mode 应为 plan");
  assert(proposedA.readonly === true, "plan/proposed.readonly 应为 true");
  assert(/^plan_[0-9a-f]{8}$/.test(String(proposedA.planId)), `planId 形态应为 plan_<8hex>：${proposedA.planId}`);
  assert(Array.isArray(proposedA.steps) && (proposedA.steps as unknown[]).length === 3, "plan/proposed 应带 3 步");
  const exploredA = proposedA.explored as string[];
  assert(exploredA.length > 0, "explored 不应为空（内核统计的只读探索）");
  assert(exploredA.some((e) => e.startsWith("read_file:")), `explored 应含 read_file 记录：${JSON.stringify(exploredA)}`);

  // 无探索时的第一次交卷被拒
  const noExploration = byName(turnAId, "submit_plan");
  assert(!!noExploration && !noExploration.ok, "无探索交卷应失败");
  assert(noExploration!.content.includes("no_exploration"), `应报 no_exploration：${noExploration!.content}`);
  // 写类与 MCP 全部被拒且未真的执行
  const shellA = byName(turnAId, "shell");
  assert(!!shellA && !shellA.ok && shellA.content.includes("denied by policy"), `plan 阶段 shell 应被拒：${JSON.stringify(shellA)}`);
  assert(!shellA!.content.includes("should-not-run"), "被拒的 shell 不应真的执行");
  assert(!byName(turnAId, "write_file")!.ok, "plan 阶段 write_file 应被拒");
  assert(!byName(turnAId, "apply_patch")!.ok, "plan 阶段 apply_patch 应被拒");
  const mcpA = byName(turnAId, "mcp__demo__ping");
  assert(!!mcpA && !mcpA.ok, "plan 阶段 mcp__* 应被拒（R3）");
  // 只读放行 + 风险理由可观测
  assert(byName(turnAId, "read_file")!.ok, "plan 阶段只读工具应放行");
  assert(!!callInfoOf(turnAId, "shell")?.reasons?.includes("plan_mode_readonly"), "shell 的风险理由应含 plan_mode_readonly");
  assert(!!callInfoOf(turnAId, "mcp__demo__ping")?.reasons?.includes("plan_mcp_disabled"), "MCP 的风险理由应含 plan_mcp_disabled");
  assert(callInfoOf(turnAId, "shell")?.decision === "deny", "shell 的决策应为 deny（Policy 层硬拒）");

  // 人审编辑步骤后批准
  const editedSteps = [
    { step: "人审改写的第 1 步", status: "pending" },
    { step: "人审改写的第 2 步", status: "pending" },
  ];
  const approveA = (await rpcCall(2, METHODS.PLAN_APPROVE, { turnId: turnAId, steps: editedSteps }))!.result as {
    accepted: boolean;
    error?: string;
  };
  assert(approveA.accepted === true, `plan/approve 应成功：${JSON.stringify(approveA)}`);

  await waitFor(() => notifications("turn/done").some((p) => p.turnId === turnAId), "第 1 轮 turn/done");
  const approvedResult = toolsOf(turnAId).filter((r) => r.name === "submit_plan").pop();
  assert(!!approvedResult && approvedResult.ok, "批准后 submit_plan 结果应为 ok");
  assert(approvedResult!.content.includes("plan approved: 2 steps"), `应提示 2 步（编辑生效）：${approvedResult!.content}`);
  assert(approvedResult!.content.includes("人审改写的第 1 步"), "tool_result 应反映编辑后的步骤");
  // 同轮续跑：编辑后写文件放行
  const afterApprove = byName(turnAId, "write_file");
  const writeResults = toolsOf(turnAId).filter((r) => r.name === "write_file");
  const lastWrite = writeResults[writeResults.length - 1];
  assert(writeResults.length >= 2 && !afterApprove!.ok && lastWrite.ok, "批准前拒绝、批准后放行（同一轮）");
  const onDisk = await fs.readFile(path.join(wsRoot, "after-approve.txt"), "utf8").catch(() => "");
  assert(onDisk === "approved-write", `批准后写入应落盘：${JSON.stringify(onDisk)}`);
  // 计划落盘（与 update_plan 同一份存储）
  const savedPlan = await new PlanStore().read(wsRoot);
  assert(savedPlan.length === 2 && savedPlan[0].step === "人审改写的第 1 步", `批准的计划应落 .q/plan.json：${JSON.stringify(savedPlan)}`);
  // turn/done 只一次，且事件全在同一 turnId
  assert(notifications("turn/done").filter((p) => p.turnId === turnAId).length === 1, "turn/done 应只发一次");
  const doneA = notifications("turn/done").find((p) => p.turnId === turnAId)!;
  assert(doneA.stopReason === "end_turn", `第 1 轮 stopReason 应为 end_turn：${doneA.stopReason}`);
  console.log("OK 3: 无探索拒计划 / 只读双拦截（含理由可观测）/ approve 同轮续跑 / 编辑步骤生效并落盘 / turn/done 一次");
  await new Promise((r) => setTimeout(r, 50));

  /* ==================== 4) replan → 回到 planning → 再批准 ==================== */
  {
    const started = (await rpcCall(3, METHODS.TURN_START, {
      sessionId: turnA.sessionId,
      input: "再规划一次",
      cwd: wsRoot,
      mode: "plan",
    }))!.result as { turnId: string };
    const turnId = started.turnId;
    await waitFor(() => notifications("plan/proposed").filter((p) => p.turnId === turnId).length >= 1, "第 2 轮首次 plan/proposed");
    const replan = (await rpcCall(4, METHODS.PLAN_REPLAN, { turnId, note: "多考虑错误分支" }))!.result as { accepted: boolean };
    assert(replan.accepted === true, "plan/replan 应成功");
    // 回到 planning 后模型再次交卷 → 第二次 plan/proposed（证明只读阶段可继续）
    await waitFor(() => notifications("plan/proposed").filter((p) => p.turnId === turnId).length >= 2, "第 2 轮第二次 plan/proposed");
    const second = notifications("plan/proposed").filter((p) => p.turnId === turnId)[1];
    assert((second.steps as unknown[]).length === 2, "第二次交卷应为 2 步");
    const replanResult = toolsOf(turnId).filter((r) => r.name === "submit_plan")[0];
    assert(replanResult.ok && replanResult.content.includes("replan"), `replan 结果应可见：${replanResult.content}`);
    const approve = (await rpcCall(5, METHODS.PLAN_APPROVE, { turnId }))!.result as { accepted: boolean };
    assert(approve.accepted === true, "replan 后的 approve 应成功");
    await waitFor(() => notifications("turn/done").some((p) => p.turnId === turnId), "第 2 轮 turn/done");
    assert(notifications("turn/done").filter((p) => p.turnId === turnId).length === 1, "replan 轮 turn/done 应只一次");
    const done = notifications("turn/done").find((p) => p.turnId === turnId)!;
    assert(done.stopReason === "end_turn", "replan 轮应以 end_turn 结束");
    // 未编辑时沿用模型步骤
    const saved = await new PlanStore().read(wsRoot);
    assert(saved.length === 2 && saved[0].step === "第二版计划 A", `未编辑时应沿用模型步骤：${JSON.stringify(saved)}`);
    console.log("OK 4: replan 回 planning（两次 plan/proposed 同 turnId）/ 未编辑沿用模型步骤 / turn/done 一次");
  }

  /* ==================== 5) cancel 干净结束 ==================== */
  {
    const started = (await rpcCall(6, METHODS.TURN_START, {
      sessionId: turnA.sessionId,
      input: "会被取消",
      cwd: wsRoot,
      mode: "plan",
    }))!.result as { turnId: string };
    const turnId = started.turnId;
    await waitFor(() => notifications("plan/proposed").some((p) => p.turnId === turnId), "第 3 轮 plan/proposed");
    const cancel = (await rpcCall(7, METHODS.PLAN_CANCEL, { turnId }))!.result as { accepted: boolean };
    assert(cancel.accepted === true, "plan/cancel 应成功");
    await waitFor(() => notifications("turn/done").some((p) => p.turnId === turnId), "第 3 轮 turn/done");
    const done = notifications("turn/done").find((p) => p.turnId === turnId)!;
    assert(done.stopReason === "cancelled", `cancel 后 stopReason 应为 cancelled：${done.stopReason}`);
    assert(notifications("turn/done").filter((p) => p.turnId === turnId).length === 1, "cancel 轮 turn/done 应只一次");
    assert(!notifications("turn/error").some((p) => p.turnId === turnId), "cancel 不应产生 turn/error");
    const cancelledResult = toolsOf(turnId).filter((r) => r.name === "submit_plan").pop()!;
    assert(cancelledResult.content.includes("cancelled"), "submit_plan 结果应体现取消");
    // 无 pending 时的三方法都返回 plan_not_awaiting / invalid_params
    const notAwaiting = (await rpcCall(8, METHODS.PLAN_APPROVE, { turnId }))!.result as { accepted: boolean; error?: string };
    assert(notAwaiting.accepted === false && notAwaiting.error === "plan_not_awaiting", `无 pending 应 plan_not_awaiting：${JSON.stringify(notAwaiting)}`);
    const badParam = (await rpcCall(9, METHODS.PLAN_CANCEL, { turnId: "  " }))!.result as { error?: string };
    assert(badParam.error === "invalid_params", `空 turnId 应 invalid_params：${JSON.stringify(badParam)}`);
    console.log("OK 5: cancel 干净结束（cancelled、无 error、turn/done 一次）/ 无 pending 与空参数的错误码");
  }

  /* ==================== 6) 子代理：D4 / 白名单 / 摘要 / 隔离 / 禁嵌套 ==================== */
  {
    // 技能 fixture：白名单只含 read_file + spawn_subagent，用于验证「不继承父轮激活」
    const skillDir = path.join(wsRoot, ".q", "skills", "iso-skill");
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, "SKILL.md"),
      [
        "---",
        "id: iso-skill",
        "name: 隔离技能",
        "version: 1.0.0",
        "description: 验证子代理不继承父轮技能激活",
        "tools: [read_file, spawn_subagent]",
        "---",
        "",
        "ISO-BODY",
        "",
      ].join("\n"),
      "utf8",
    );

    const started = (await rpcCall(10, METHODS.TURN_START, {
      sessionId: turnA.sessionId,
      input: "派三个子代理",
      cwd: wsRoot,
      approvalPolicy: "auto",
    }))!.result as { turnId: string };
    const turnId = started.turnId;
    await waitFor(() => notifications("turn/done").some((p) => p.turnId === turnId), "第 4 轮 turn/done", 15000);

    const spawns = toolsOf(turnId).filter((r) => r.name === "spawn_subagent");
    assert(spawns.length === 3, `应有 3 次 spawn_subagent，实际 ${spawns.length}`);
    // 子代理 A：只读放行、写类被拒（D4），摘要带 denied
    assert(spawns[0].content.includes("read_file"), "子代理 A 摘要应体现只读探索");
    assert(spawns[0].content.includes("approval_unavailable"), `子代理 A 应记录无审批通道拒绝：${spawns[0].content.slice(0, 300)}`);
    assert(spawns[0].content.includes("write_file(approval_unavailable)"), "write_file 应被 approval_unavailable 拒绝");
    assert(!(await fs.stat(path.join(wsRoot, "child-write.txt")).catch(() => null)), "子代理写文件不应真的落盘");
    // 子代理 B：白名单外拒绝
    assert(spawns[1].content.includes("subagent_tool_not_allowed"), `子代理 B 应报白名单拒绝：${spawns[1].content.slice(0, 300)}`);
    // 子代理 C：echo 放行（技能激活未泄漏）+ 摘要长度受限
    assert(!spawns[2].content.includes("skill_tool_not_allowed"), "子代理不应继承父轮技能白名单（echo 应放行）");
    assert(spawns[2].content.length <= SUBAGENT_SUMMARY_MAX_CHARS + 200, `返回摘要应受限，实际 ${spawns[2].content.length}`);
    assert(spawns[2].content.includes(SUBAGENT_TRUNCATION_MARK), "超长摘要应带截断标注");

    // subagent/update 事件字段（T01 扩展的可选字段）
    const updates = notifications("subagent/update").filter((p) => p.turnId === turnId);
    assert(updates.length >= 6, `应有 running/done 事件，实际 ${updates.length}`);
    const doneEvents = updates.filter((p) => p.status === "done");
    assert(doneEvents.length === 3, `应有 3 个 done 事件，实际 ${doneEvents.length}`);
    const firstDone = doneEvents[0] as { toolsUsed?: string[]; summary?: string; denied?: Array<{ tool: string; code: string }>; stopReason?: string };
    assert(Array.isArray(firstDone.toolsUsed) && firstDone.toolsUsed.includes("read_file"), "done 事件应带 toolsUsed");
    assert(typeof firstDone.summary === "string" && firstDone.summary.length <= SUBAGENT_SUMMARY_MAX_CHARS, "done 事件应带受限长度的 summary");
    assert(Array.isArray(firstDone.denied) && firstDone.denied.length >= 2, `done 事件应带 denied 明细：${JSON.stringify(firstDone.denied)}`);
    assert(typeof firstDone.stopReason === "string", "done 事件应带 stopReason");

    // 摘要契约单测
    const summary = buildSubagentSummary("x".repeat(5000), {
      stopReason: "end_turn",
      steps: 2,
      toolsUsed: ["read_file"],
      denied: [],
      filesTouched: [],
    });
    assert(summary.length <= SUBAGENT_SUMMARY_MAX_CHARS, `buildSubagentSummary 应 ≤${SUBAGENT_SUMMARY_MAX_CHARS}，实际 ${summary.length}`);
    assert(summary.endsWith(SUBAGENT_TRUNCATION_MARK), "截断应带尾部标注");
    assert(summary.startsWith("[子代理摘要]"), "摘要应带头部元信息");
    console.log("OK 6: 子代理 D4（只读放行/写类 approval_unavailable 且不落盘）/ 白名单拒绝 / 摘要截断 / 技能隔离 / depth=1 禁嵌套 / update 字段");
  }

  console.log("OK: plan-first（只读双拦截 / 无探索拒计划 / approve 同轮续跑 / replan / cancel）+ 子代理升级（D4 / 白名单 / 摘要 / 隔离）全部通过。");
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
