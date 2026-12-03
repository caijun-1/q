// M1 端到端冒烟测试（内存级，确定性）：直接驱动 RpcServer，
// 喂入 NDJSON 请求行，收集响应与通知，断言一次 turn 的完整闭环。
// 运行：npm run smoke
import { RpcServer } from "../src/kernel/rpc";
import { METHODS, NOTIFICATIONS } from "../src/protocol/index";

interface Frame {
  id?: unknown;
  method?: string;
  result?: any;
  error?: any;
  params?: any;
}

const frames: Frame[] = [];
const server = new RpcServer((msg) => frames.push(msg as Frame));

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

async function main(): Promise<void> {
  // 1) turn/start 请求（NDJSON 行）
  await server.handle(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: METHODS.TURN_START, params: { input: "你好 M1" } }),
  );
  // 等待异步 turn 事件推送完成
  await new Promise((r) => setTimeout(r, 200));

  const startResp = frames.find((f) => f.id === 1 && f.result);
  assert(!!startResp, "应收到 turn/start 响应");
  assert(!!startResp!.result.sessionId, "响应应包含 sessionId");
  assert(!!startResp!.result.turnId, "响应应包含 turnId");
  const turnId = startResp!.result.turnId;

  const deltas = frames.filter((f) => f.method === NOTIFICATIONS.TURN_DELTA);
  assert(deltas.length >= 1, "应收到至少一条 turn/delta");
  assert(deltas.every((d) => d.params.turnId === turnId), "delta 通知应携带一致的 turnId");

  const toolCall = frames.find((f) => f.method === NOTIFICATIONS.TURN_TOOL_CALL);
  assert(!!toolCall, "应收到 turn/tool_call");
  assert(toolCall!.params.call.name === "echo", "工具应为 echo");
  const echoed = String(toolCall!.params.call.args.text ?? "");
  assert(echoed.includes("你好 M1") && echoed.trimEnd().endsWith("你好 M1"), "echo 参数应包含用户输入");

  const toolResult = frames.find((f) => f.method === NOTIFICATIONS.TURN_TOOL_RESULT);
  assert(!!toolResult, "应收到 turn/tool_result");
  assert(toolResult!.params.result.ok === true, "echo 应执行成功");
  assert(toolResult!.params.result.content === echoed, "echo 应原样返回输入");

  const done = frames.find((f) => f.method === NOTIFICATIONS.TURN_DONE);
  assert(!!done, "应收到 turn/done");
  assert(done!.params.finalText.includes("你好 M1"), "finalText 应包含回显内容");

  // 2) debug/schema 可导出
  const before = frames.length;
  await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 2, method: METHODS.DEBUG_SCHEMA }));
  const schemaResp = frames.slice(before).find((f) => f.id === 2);
  assert(!!schemaResp?.result?.methods, "debug/schema 应返回 methods");

  // 3) 未知方法返回 METHOD_NOT_FOUND
  const before2 = frames.length;
  await server.handle(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "no/such" }));
  const errResp = frames.slice(before2).find((f) => f.id === 3);
  assert(errResp?.error?.code === -32601, "未知方法应返回 -32601");

  console.log(`OK: ${frames.length} 帧；turn 闭环 + echo 工具 + schema + 错误码 全部通过。`);
}

void main();
