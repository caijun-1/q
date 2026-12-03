// 冒烟测试：T13 审批三态 + 信任文件夹（approval memory）。
//
// 覆盖：
//   - once 不落记忆（连文件都不该被创建）
//   - always_tool 只对「同 folder + 同 tool」生效；跨 tool 不生效
//   - always_folder 对同 folder 的所有工具生效；跨 folder 不生效
//   - Windows 大小写不敏感比较
//   - forget / approval/forget 撤销生效；空 key 安全拒绝
//   - approvals.json 原子写（写后可直接 JSON.parse，临时文件已 rename 掉）
//   - 文件损坏 → 备份为 approvals.json.bad 并重置为空，不抛
//   - 安全硬边界：Policy 判 deny 的调用不被记忆放行；plan 只读守卫在记忆之后仍然生效
//   - RPC 闭环：turn/tool.auto 通知携带 via/key，UI 可据此撤销
// 全程 os.tmpdir + FUSION_DATA_DIR 隔离，不联网。运行：npm run smoke:approval
import * as fsSync from "node:fs";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

function assert(cond: unknown, msg: string): void {
  if (!cond) throw new Error(`FAIL: ${msg}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q-approval-"));
const dataDir = path.join(tmpRoot, "data");
const folderA = path.join(tmpRoot, "projA");
const folderB = path.join(tmpRoot, "projB");
process.env.FUSION_DATA_DIR = dataDir;
await fs.mkdir(dataDir, { recursive: true });
await fs.mkdir(folderA, { recursive: true });
await fs.mkdir(folderB, { recursive: true });

const {
  APPROVAL_BACKUP_NAME,
  APPROVAL_FILE_NAME,
  ApprovalMemory,
  approvalKey,
  getSharedApprovalMemory,
  normalizeApprovalScope,
  resetSharedApprovalMemory,
} = await import("../src/kernel/approval-memory");
const { RpcServer } = await import("../src/kernel/rpc");
const { composeTurnGuard } = await import("../src/kernel/session");
const { METHODS } = await import("../src/protocol/index");
import type { Provider, ProviderEvent, ProviderRequest } from "../src/kernel/provider";

const approvalsFile = path.join(dataDir, APPROVAL_FILE_NAME);

interface Frame {
  id?: unknown;
  method?: string;
  result?: any;
  error?: any;
  params?: any;
}

/** 脚本化 provider：每轮发起一次写类调用，收到 tool 结果后结束。 */
class ScriptProvider implements Provider {
  readonly name = "script";
  /** 本轮要发起的工具名；默认 write_file。 */
  toolName = "write_file";
  private seq = 0;
  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const last = req.messages[req.messages.length - 1];
    if (last?.role === "tool") {
      yield { type: "delta" as const, text: "完成" };
      yield { type: "done" as const, stopReason: "end_turn" };
      return;
    }
    this.seq++;
    if (this.toolName === "apply_patch") {
      yield {
        type: "tool_call" as const,
        call: {
          id: `call_patch_${this.seq}`,
          name: "apply_patch",
          args: {
            patch: `*** Begin Patch\n*** Add File: patch-${this.seq}.txt\n+hello\n*** End Patch`,
          },
        },
      };
    } else {
      yield {
        type: "tool_call" as const,
        call: { id: `call_write_${this.seq}`, name: "write_file", args: { path: `out-${this.seq}.txt`, content: "hi" } },
      };
    }
    yield { type: "done" as const, stopReason: "tool_use" };
  }
}

const frames: Frame[] = [];
const provider = new ScriptProvider();

function framesOf(turnId: string, method: string): Frame[] {
  return frames.filter((f) => f.method === method && f.params?.turnId === turnId);
}

async function waitFor<T>(probe: () => T | undefined, label: string, timeoutMs = 3000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`FAIL: 等待超时 → ${label}`);
    await sleep(20);
  }
}

let nextId = 1;

async function main(): Promise<void> {
  /* ================= A) ApprovalMemory 单元语义 ================= */

  const mem = new ApprovalMemory(dataDir);
  // A1) once 不落记忆
  assert(mem.remember(folderA, "write_file", "once") === false, "once 不应写入记忆");
  assert(!fsSync.existsSync(approvalsFile), "once 不应创建 approvals.json");
  assert(mem.allows(folderA, "write_file") === null, "once 之后不应命中记忆");

  // A2) always_tool 只对同 folder + 同 tool 生效
  assert(mem.remember(folderA, "write_file", "always_tool") === true, "always_tool 应写入成功");
  assert(mem.allows(folderA, "write_file") === "tool", "同 folder+tool 应命中 tool");
  assert(mem.allows(folderA, "apply_patch") === null, "同 folder 但不同 tool 不应命中");
  assert(mem.allows(folderB, "write_file") === null, "不同 folder 不应命中（跨项目不继承）");

  // A3) always_folder 覆盖同 folder 的所有工具，但不越界
  assert(mem.remember(folderB, "write_file", "always_folder") === true, "always_folder 应写入成功");
  assert(mem.allows(folderB, "apply_patch") === "folder", "信任文件夹应对其它工具生效");
  assert(mem.allows(folderB, "shell") === "folder", "信任文件夹应对任意工具生效");
  assert(mem.allows(folderA, "apply_patch") === null, "A 只记住过 write_file，不应被文件夹信任");
  assert(mem.allows(folderA, "write_file") === "tool", "A 的 tool 记忆应保留");
  // folder 优先于 tool
  mem.remember(folderA, "write_file", "always_folder");
  assert(mem.allows(folderA, "write_file") === "folder", "folder 记忆应优先于 tool 记忆");

  // A4) Windows 大小写不敏感（folder 折叠，工具名不折叠）
  if (process.platform === "win32") {
    assert(mem.allows(folderA.toUpperCase(), "write_file") === "folder", "Windows 下 folder 比较应大小写不敏感");
    const folderC = path.join(tmpRoot, "projC");
    mem.remember(folderC, "write_file", "always_tool");
    assert(mem.allows(folderC, "write_file") === "tool", "前置条件：C 记住了 write_file");
    assert(mem.allows(folderC, "WRITE_FILE") === null, "工具名保持大小写敏感（工具名是标识符不是路径）");
    assert(mem.forget(folderC) === true, "清理 C 的工具记忆");
  }

  // A5) scope 归一化：未知值不放大授权
  assert(normalizeApprovalScope("always_folder") === "always_folder", "合法 scope 应原样返回");
  assert(normalizeApprovalScope("always_tool") === "always_tool", "合法 scope 应原样返回");
  assert(normalizeApprovalScope("whatever") === "once", "未知 scope 应降级为 once");
  assert(normalizeApprovalScope(undefined) === "once", "缺省 scope 应为 once");

  // A6) 原子写：写后可直接 JSON.parse，临时文件不残留
  const raw = fsSync.readFileSync(approvalsFile, "utf8");
  const parsed = JSON.parse(raw) as { version: number; tools: Record<string, unknown>; folders: Record<string, unknown> };
  assert(parsed.version === 1, `approvals.json version 应为 1（实际 ${parsed.version}）`);
  assert(Object.keys(parsed.folders).length === 2, `应有 2 条 folder 记忆（实际 ${Object.keys(parsed.folders).length}）`);
  assert(Object.keys(parsed.tools).length === 1, `应有 1 条 tool 记忆（实际 ${Object.keys(parsed.tools).length}）`);
  assert(
    !fsSync.existsSync(`${approvalsFile}.tmp-${process.pid}`),
    "临时文件应已被 rename 掉（原子写）",
  );
  assert(
    Object.keys(parsed.tools)[0] === approvalKey(folderA, "write_file"),
    "tool 记忆的 key 应为 `<folder>\\0<tool>`",
  );

  // A7) list / forget
  const listed = mem.list();
  assert(listed.folders.length === 2 && listed.tools.length === 1, "list 应返回 2 folder + 1 tool");
  assert(listed.tools[0].tool === "write_file" && listed.tools[0].folder === folderA, "list 的 tool 条目字段应完整");
  const toolKey = listed.tools[0].key;
  assert(mem.forget(toolKey) === true, "forget 应删除 tool 记忆");
  assert(mem.allows(folderA, "write_file") === "folder", "删除 tool 记忆后仍应命中 folder 记忆");
  assert(mem.forget(folderA) === true, "forget 应删除 folder 记忆");
  assert(mem.allows(folderA, "write_file") === null, "删除 folder 记忆后应回到未授权");
  assert(mem.forget("这条 key 根本不存在") === false, "不存在的 key 应返回 false");
  // 友好写法：folder::tool
  mem.remember(folderB, "shell", "always_tool");
  assert(mem.forget(`${folderB}::shell`) === true, "folder::tool 写法应能撤销 tool 记忆");

  /* ================= B) 文件损坏降级 ================= */

  const folderBackup = path.join(dataDir, APPROVAL_BACKUP_NAME);
  fsSync.rmSync(folderBackup, { force: true });
  fsSync.writeFileSync(approvalsFile, "{ 这不是合法 JSON", "utf8");
  const recovered = new ApprovalMemory(dataDir);
  const snapshot = recovered.snapshot();
  assert(Object.keys(snapshot.tools).length === 0 && Object.keys(snapshot.folders).length === 0, "损坏文件应重置为空");
  assert(fsSync.existsSync(folderBackup), "损坏文件应被备份为 approvals.json.bad");
  assert(recovered.backupFile === folderBackup, "backupFile 应指向备份路径");
  assert(recovered.allows(folderA, "write_file") === null, "降级后不应有残留记忆");
  // 结构不对（version 错）同样按损坏处理
  fsSync.writeFileSync(approvalsFile, JSON.stringify({ version: 2, tools: {}, folders: {} }), "utf8");
  const recovered2 = new ApprovalMemory(dataDir);
  assert(Object.keys(recovered2.snapshot().tools).length === 0, "version 不符应重置为空");

  // 清空后做 RPC 闭环
  fsSync.rmSync(approvalsFile, { force: true });
  resetSharedApprovalMemory();

  /* ================= C) RPC 闭环 ================= */

  const server = new RpcServer((msg) => frames.push(msg as Frame), () => provider);

  const startTurn = async (params: Record<string, unknown>): Promise<string> => {
    const id = nextId++;
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id, method: METHODS.TURN_START, params }));
    const response = frames.find((f) => f.id === id);
    assert(!!response && !response.error, `turn/start 不应报错：${response?.error?.message ?? ""}`);
    const turnId = response!.result?.turnId as string;
    assert(typeof turnId === "string" && turnId.length > 0, "turn/start 应返回 turnId");
    return turnId;
  };

  /** 等这一轮的第一个 ask 工具调用。 */
  const waitAsk = async (turnId: string): Promise<Frame> =>
    waitFor(() => framesOf(turnId, "turn/tool_call").find((f) => f.params?.decision === "ask"), `turn ${turnId} 的 ask 调用`);

  const approve = async (turnId: string, callId: string, approved: boolean, scope?: string) => {
    const id = nextId++;
    await server.handle(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: METHODS.TOOL_APPROVE,
        params: { turnId, callId, approved, ...(scope ? { scope } : {}) },
      }),
    );
    const response = await waitFor(() => frames.find((f) => f.id === id), "tool/approve 响应");
    return response.result as { accepted: boolean; remembered?: string };
  };

  const waitDone = async (turnId: string): Promise<Frame> =>
    waitFor(() => framesOf(turnId, "turn/done")[0], `turn ${turnId} 结束`);

  try {
    // C1) once：批准一次，不落记忆
    provider.toolName = "write_file";
    const t1 = await startTurn({ input: "写个文件", cwd: folderA, approvalPolicy: "ask" });
    const ask1 = await waitAsk(t1);
    const r1 = await approve(t1, ask1.params.call.id, true);
    assert(r1.accepted === true, "tool/approve 应返回 accepted=true");
    assert(r1.remembered === undefined, "scope=once 时不应返回 remembered");
    await waitDone(t1);
    assert(!fsSync.existsSync(approvalsFile), "scope=once 批准后不应创建 approvals.json");

    // C2) 没有记忆 → 下一轮仍然要问
    const t2 = await startTurn({ input: "再写一个", cwd: folderA, approvalPolicy: "ask" });
    const ask2 = await waitAsk(t2);
    assert(framesOf(t2, "turn/tool.auto").length === 0, "无记忆时不应出现 turn/tool.auto");
    // 这次点「记住」
    const r2 = await approve(t2, ask2.params.call.id, true, "always_tool");
    assert(typeof r2.remembered === "string" && r2.remembered.includes("\u0000"), `remembered 应为 folder\\0tool（实际 ${r2.remembered}）`);
    assert(r2.remembered === approvalKey(folderA, "write_file"), "remembered key 应与存储 key 一致");
    await waitDone(t2);
    assert(fsSync.existsSync(approvalsFile), "always_tool 应落盘 approvals.json");
    const onDisk = JSON.parse(fsSync.readFileSync(approvalsFile, "utf8")) as {
      tools: Record<string, unknown>;
      folders: Record<string, unknown>;
    };
    assert(Object.keys(onDisk.tools).length === 1 && Object.keys(onDisk.folders).length === 0, "always_tool 只应写 tools");

    // C3) 记忆生效：同 folder + 同 tool 不再询问，直接放行并广播 turn/tool.auto
    const t3 = await startTurn({ input: "第三次写", cwd: folderA, approvalPolicy: "ask" });
    const auto3 = await waitFor(() => framesOf(t3, "turn/tool.auto")[0], "turn/tool.auto（tool 记忆）");
    assert(auto3.params.via === "tool", `via 应为 tool（实际 ${auto3.params.via}）`);
    assert(auto3.params.name === "write_file", "自动放行的工具名应为 write_file");
    assert(auto3.params.key === approvalKey(folderA, "write_file"), "自动放行通知应带可撤销的 key");
    assert(auto3.params.folder === folderA, "自动放行通知应带 folder");
    const result3 = await waitFor(() => framesOf(t3, "turn/tool_result")[0], "t3 的 tool_result");
    assert(result3.params.result.ok === true, `记忆放行后工具应真的执行：${JSON.stringify(result3.params.result)}`);
    await waitDone(t3);

    // C4) 跨 folder 不生效：folderB 里同一工具仍需人工批准
    const t4 = await startTurn({ input: "换个项目写", cwd: folderB, approvalPolicy: "ask" });
    const ask4 = await waitAsk(t4);
    assert(framesOf(t4, "turn/tool.auto").length === 0, "跨 folder 不应被记忆放行");
    await approve(t4, ask4.params.call.id, true);
    await waitDone(t4);

    // C5) 信任此文件夹：同 folder 的其它工具也自动放行
    const t5 = await startTurn({ input: "信任这个文件夹", cwd: folderB, approvalPolicy: "ask" });
    const ask5 = await waitAsk(t5);
    const r5 = await approve(t5, ask5.params.call.id, true, "always_folder");
    assert(r5.remembered === folderB, `always_folder 的 remembered 应为 folder（实际 ${r5.remembered}）`);
    await waitDone(t5);

    provider.toolName = "apply_patch";
    const t6 = await startTurn({ input: "补丁也应该放行", cwd: folderB, approvalPolicy: "ask" });
    const auto6 = await waitFor(() => framesOf(t6, "turn/tool.auto")[0], "turn/tool.auto（folder 记忆）");
    assert(auto6.params.via === "folder", `via 应为 folder（实际 ${auto6.params.via}）`);
    assert(auto6.params.name === "apply_patch", "folder 记忆应覆盖其它工具");
    await waitFor(() => framesOf(t6, "turn/tool_result")[0], "t6 的 tool_result");
    await waitDone(t6);

    // C6) 反证：folderA 只记住过 write_file，apply_patch 仍要问
    provider.toolName = "apply_patch";
    const t7 = await startTurn({ input: "A 里打补丁", cwd: folderA, approvalPolicy: "ask" });
    const ask7 = await waitAsk(t7);
    assert(framesOf(t7, "turn/tool.auto").length === 0, "tool 级记忆不应覆盖同 folder 的其它工具");
    await approve(t7, ask7.params.call.id, false);
    await waitDone(t7);

    // C7) approval/memory 路由 + approval/forget 撤销
    const idMem = nextId++;
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: idMem, method: METHODS.APPROVAL_MEMORY }));
    const memList = (await waitFor(() => frames.find((f) => f.id === idMem), "approval/memory 响应")).result as {
      tools: Array<{ key: string; folder: string; tool?: string }>;
      folders: Array<{ key: string; folder: string }>;
    };
    assert(memList.tools.length === 1 && memList.tools[0].tool === "write_file", "approval/memory 应列出 tool 记忆");
    assert(memList.folders.length === 1 && memList.folders[0].folder === folderB, "approval/memory 应列出 folder 记忆");

    const idForget = nextId++;
    await server.handle(
      JSON.stringify({ jsonrpc: "2.0", id: idForget, method: METHODS.APPROVAL_FORGET, params: { key: folderB } }),
    );
    const forgot = (await waitFor(() => frames.find((f) => f.id === idForget), "approval/forget 响应")).result as {
      removed: boolean;
    };
    assert(forgot.removed === true, "approval/forget 应返回 removed=true");
    const idForget2 = nextId++;
    await server.handle(JSON.stringify({ jsonrpc: "2.0", id: idForget2, method: METHODS.APPROVAL_FORGET, params: {} }));
    const forgot2 = (await waitFor(() => frames.find((f) => f.id === idForget2), "approval/forget 空 key")).result as {
      removed: boolean;
    };
    assert(forgot2.removed === false, "空 key 应返回 removed=false（不误删）");

    // 撤销后 folderB 不再自动放行
    provider.toolName = "write_file";
    const t8 = await startTurn({ input: "撤销后再写", cwd: folderB, approvalPolicy: "ask" });
    const ask8 = await waitAsk(t8);
    assert(framesOf(t8, "turn/tool.auto").length === 0, "forget 之后不应再自动放行");
    await approve(t8, ask8.params.call.id, true);
    await waitDone(t8);

    /* ================= D) 安全硬边界 ================= */

    // D1) Policy 判 deny 的调用：即使记忆覆盖该 folder+tool，也不得放行
    getSharedApprovalMemory(dataDir).remember(folderA, "write_file", "always_folder");
    assert(getSharedApprovalMemory(dataDir).allows(folderA, "write_file") === "folder", "前置条件：A 已被信任");
    provider.toolName = "write_file";
    const t9 = await startTurn({ input: "deny 模式下写", cwd: folderA, approvalPolicy: "deny" });
    const res9 = await waitFor(() => framesOf(t9, "turn/tool_result")[0], "t9 的 tool_result");
    assert(res9.params.result.ok === false, "deny 模式下工具不应执行");
    assert(String(res9.params.result.content).includes("denied by policy"), `应为 policy 拒绝：${res9.params.result.content}`);
    assert(framesOf(t9, "turn/tool.auto").length === 0, "deny 的调用不应出现 turn/tool.auto（记忆不得放行 deny）");
    await waitDone(t9);

    // D2) plan 只读阶段：记忆覆盖 write_file，但仍不得写
    const t10 = await startTurn({ input: "计划阶段想直接写", cwd: folderA, approvalPolicy: "ask", mode: "plan" });
    const planCall = await waitFor(() => framesOf(t10, "turn/tool_call")[0], "t10 的 tool_call");
    assert(planCall.params.decision === "deny", `plan 阶段写类工具应 deny（实际 ${planCall.params.decision}）`);
    assert(
      (planCall.params.reasons ?? []).some((r: string) => r.includes("plan_mode_readonly")),
      `理由应包含 plan_mode_readonly：${JSON.stringify(planCall.params.reasons)}`,
    );
    assert(framesOf(t10, "turn/tool.auto").length === 0, "plan 阶段不应出现 turn/tool.auto");
    const planResult = await waitFor(() => framesOf(t10, "turn/tool_result")[0], "t10 的 tool_result");
    assert(planResult.params.result.ok === false, "plan 阶段写类工具不应执行");
    await waitDone(t10);

    // D3) 第二道（守卫）本身与审批记忆正交：直接单测 composeTurnGuard
    const planGuard = composeTurnGuard(undefined, "plan", () => true);
    assert(!!planGuard, "plan 模式应产出守卫");
    const guardVerdict = await planGuard!({ name: "write_file", args: { path: "x.txt" } }, { cwd: folderA, model: "m" });
    assert(guardVerdict.allowed === false, "plan 只读守卫应拒绝 write_file（与审批记忆无关）");
    assert(String(guardVerdict.reason).includes("plan_mode_readonly"), `守卫理由应为 plan_mode_readonly：${guardVerdict.reason}`);

    // D4) 拒绝永不产生记忆
    assert(!fsSync.readFileSync(approvalsFile, "utf8").includes(`"${folderA}\u0000shell"`), "拒绝过的调用不应写入记忆");

    console.log(
      "OK: once/always_tool/always_folder 三态 + 跨 folder 隔离 + 跨 tool 隔离 + forget + " +
        "原子写 + 损坏降级 + deny/plan 只读硬边界 + turn/tool.auto 通知 全部通过。",
    );
  } finally {
    server.stop();
  }
}

try {
  resetSharedApprovalMemory();
  await main();
} finally {
  resetSharedApprovalMemory();
  await fs.rm(tmpRoot, { recursive: true, force: true });
}
