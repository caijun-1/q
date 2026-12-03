// M4 冒烟测试：Policy 风险分类 + 工具执行 + Session 审批回路 + RPC tool/approve 闭环。
// 不依赖真实模型与 UI。运行：npm run smoke:m4
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { PolicyEngine } from "../src/kernel/policy";
import { createDefaultToolRuntime } from "../src/kernel/tools";
import { Session } from "../src/kernel/session";
import { RpcServer } from "../src/kernel/rpc";
import type { Provider, ProviderEvent, ProviderRequest } from "../src/kernel/provider";
import type { ToolResult } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 测试用 Provider：先发起一次 write_file 调用，收到 tool 结果后结束。 */
class WriteProvider implements Provider {
  readonly name = "test-write";
  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const last = req.messages[req.messages.length - 1];
    if (last?.role === "tool") {
      yield { type: "delta", text: "完成" };
      yield { type: "done", stopReason: "end_turn" };
      return;
    }
    yield {
      type: "tool_call",
      call: { id: "call_w1", name: "write_file", args: { path: "out.txt", content: "hello m4" } },
    };
    yield { type: "done", stopReason: "tool_use" };
  }
}

async function main(): Promise<void> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "fusion-m4-"));

  try {
    // 1) Policy 规则
    const auto = new PolicyEngine("auto");
    assert(auto.evaluate({ name: "echo", args: { text: "x" } }, { cwd }).decision === "auto", "echo 应 auto");
    assert(
      auto.evaluate({ name: "write_file", args: { path: "a.txt", content: "x" } }, { cwd }).decision === "auto",
      "auto 模式中风险应自动放行",
    );

    const ask = new PolicyEngine("ask");
    assert(
      ask.evaluate({ name: "write_file", args: { path: "a.txt", content: "x" } }, { cwd }).decision === "ask",
      "ask 模式下写文件应询问",
    );
    const danger = ask.evaluate({ name: "shell", args: { command: "rm -rf /" } }, { cwd });
    assert(danger.decision === "deny" && danger.risk === "high", "高危命令应 deny");
    assert(
      ask.evaluate({ name: "read_file", args: { path: "../secret" } }, { cwd }).decision === "deny",
      "越界路径应 deny",
    );
    assert(new PolicyEngine("deny").evaluate({ name: "echo", args: {} }, { cwd }).decision === "deny", "deny 模式全拒");

    // 2) 工具执行
    const rt = createDefaultToolRuntime();
    const w = await rt.execute({ id: "t1", name: "write_file", args: { path: "a.txt", content: "abc" } }, { cwd });
    assert(w.ok, `write_file 应成功：${w.content}`);
    const r = await rt.execute({ id: "t2", name: "read_file", args: { path: "a.txt" } }, { cwd });
    assert(r.ok && r.content === "abc", "read_file 应读回 abc");
    const sh = await rt.execute({ id: "t3", name: "shell", args: { command: "echo hi" } }, { cwd });
    assert(sh.ok && sh.content.includes("exit=0") && /hi/i.test(sh.content), `shell 应执行成功：${sh.content}`);

    // 3) Session 审批：拒绝
    const session = new Session(new WriteProvider(), createDefaultToolRuntime());
    let results: ToolResult[] = [];
    let err = "";
    await session.runTurn(
      { input: "write", cwd, approvalPolicy: "ask" },
      {
        onDelta: () => {},
        onToolCall: () => {},
        onApprovalRequired: async () => false,
        onToolResult: (x) => results.push(x),
        onDone: () => {},
        onError: (m) => (err = m),
      },
    );
    assert(err === "", `拒绝流程不应报错：${err}`);
    assert(results[0]?.ok === false && results[0]?.content === "approval rejected", "拒绝后结果应为 approval rejected");
    const deniedExists = await fs
      .stat(path.join(cwd, "out.txt"))
      .then(() => true)
      .catch(() => false);
    assert(!deniedExists, "拒绝后不应写入文件");

    // 4) Session 审批：批准
    results = [];
    await session.runTurn(
      { input: "write", cwd, approvalPolicy: "ask" },
      {
        onDelta: () => {},
        onToolCall: () => {},
        onApprovalRequired: async () => true,
        onToolResult: (x) => results.push(x),
        onDone: () => {},
        onError: (m) => (err = m),
      },
    );
    assert(err === "" && results[0]?.ok === true, "批准后工具应执行成功");
    assert((await fs.readFile(path.join(cwd, "out.txt"), "utf8")) === "hello m4", "文件内容应正确");

    // 5) RPC 审批闭环：turn/tool_call(ask) → tool/approve → tool_result → turn/done
    const frames: any[] = [];
    const server = new RpcServer((m) => frames.push(m), () => new WriteProvider());
    await server.handle(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "turn/start", params: { input: "write", cwd, approvalPolicy: "ask" } }),
    );
    await sleep(50);

    const callFrame = frames.find((f) => f.method === "turn/tool_call");
    assert(!!callFrame, "应收到 turn/tool_call");
    assert(callFrame.params.decision === "ask", "RPC 应推送 ask 决策");
    assert(Array.isArray(callFrame.params.reasons), "应携带风险理由");

    await server.handle(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tool/approve",
        params: { turnId: callFrame.params.turnId, callId: callFrame.params.call.id, approved: true },
      }),
    );
    await sleep(100);

    const approveResp = frames.find((f) => f.id === 2);
    assert(approveResp?.result?.accepted === true, "tool/approve 应返回 accepted=true");
    const resultFrame = frames.find((f) => f.method === "turn/tool_result");
    assert(resultFrame?.params?.result?.ok === true, "批准后应收到成功的 tool_result");
    assert(!!frames.find((f) => f.method === "turn/done"), "应收到 turn/done");
    assert((await fs.readFile(path.join(cwd, "out.txt"), "utf8")) === "hello m4", "RPC 批准后文件应写入");

    console.log("OK: Policy 分类 + 工具执行 + 审批拒绝/批准 + RPC tool/approve 闭环 全部通过。");
  } finally {
    await fs.rm(cwd, { recursive: true, force: true });
  }
}

void main();
