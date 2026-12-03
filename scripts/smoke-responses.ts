// 冒烟测试：用本地假 Responses API SSE 服务验证 /v1/responses 适配 + 工具循环 + 请求体语义。
// 不依赖真实 API Key。运行：npm run smoke:responses
import http from "node:http";
import type { AddressInfo } from "node:net";
import { OpenAIResponsesProvider } from "../src/kernel/openai-responses";
import { Session } from "../src/kernel/session";
import { createDefaultToolRuntime } from "../src/kernel/tools";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

function sse(events: unknown[]): string {
  return events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
}

const round1 = sse([
  { type: "response.output_text.delta", item_id: "msg_1", delta: "检查中" },
  {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "function_call", id: "item_1", call_id: "call_1", name: "echo", arguments: "" },
  },
  { type: "response.function_call_arguments.delta", item_id: "item_1", delta: '{"text":"hi"}' },
  { type: "response.function_call_arguments.done", item_id: "item_1", arguments: '{"text":"hi"}' },
  {
    type: "response.output_item.done",
    output_index: 0,
    item: { type: "function_call", id: "item_1", call_id: "call_1", name: "echo", arguments: '{"text":"hi"}' },
  },
  {
    type: "response.completed",
    response: {
      status: "completed",
      usage: { input_tokens: 500, output_tokens: 10, input_tokens_details: { cached_tokens: 400 } },
    },
  },
]);

const round2 = sse([
  { type: "response.output_text.delta", item_id: "msg_2", delta: "完成" },
  {
    type: "response.completed",
    response: {
      status: "completed",
      usage: { input_tokens: 600, output_tokens: 20, input_tokens_details: { cached_tokens: 500 } },
    },
  },
]);

interface Captured {
  url: string;
  method: string;
  body: any;
  headers: http.IncomingHttpHeaders;
}

async function main(): Promise<void> {
  const captured: Captured[] = [];
  let round = 0;

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      captured.push({
        url: req.url ?? "",
        method: req.method ?? "",
        body: JSON.parse(raw),
        headers: req.headers,
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(round++ === 0 ? round1 : round2);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const provider = new OpenAIResponsesProvider({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "test-key" });
  const session = new Session(provider, createDefaultToolRuntime());

  const toolCalls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
  const deltas: string[] = [];
  let finalText = "";
  let stopReason = "";
  let error = "";
  let toolOk = false;
  let toolContent = "";
  let stats: { inputTokens: number; outputTokens: number; cacheReadTokens: number; steps: number } | undefined;

  await session.runTurn(
    { input: "hi", model: "gpt-6.2-sol" },
    {
      onDelta: (t) => deltas.push(t),
      onToolCall: (id, name, args) => toolCalls.push({ id, name, args }),
      onToolResult: (r) => {
        toolOk = r.ok;
        toolContent = r.content;
      },
      onDone: (s, f, st) => {
        stopReason = s;
        finalText = f;
        stats = st;
      },
      onError: (m) => (error = m),
    },
  );

  // 1) 基本闭环
  assert(error === "", `不应报错：${error}`);
  assert(deltas.includes("检查中") && deltas.includes("完成"), "应收到两轮文本 delta");
  assert(finalText.includes("检查中") && finalText.includes("完成"), "finalText 应汇总两轮文本");
  assert(stopReason === "end_turn", `stopReason 应为 end_turn，实际 ${stopReason}`);
  assert(toolOk && toolContent === "hi", "工具应执行成功并返回 hi");
  assert(
    stats?.inputTokens === 1100 && stats?.outputTokens === 30 && stats?.cacheReadTokens === 900 && stats?.steps === 2,
    `用量统计应为输入 1100 / 输出 30 / 缓存 900 / 2 轮，实际 ${JSON.stringify(stats)}`,
  );

  // 2) function_call 被解析为 tool_call（携带 call_id 与参数）
  assert(toolCalls.length === 1, `应有 1 次工具调用，实际 ${toolCalls.length}`);
  assert(
    toolCalls[0].id === "call_1" && toolCalls[0].name === "echo",
    "tool_call 应携带 call_id=call_1 与 name=echo",
  );
  assert(JSON.stringify(toolCalls[0].args) === '{"text":"hi"}', "tool_call args 应正确解析");

  // 3) 第一次请求：路径与 Responses 语义字段
  assert(captured.length === 2, `应发出 2 次请求，实际 ${captured.length}`);
  const r1 = captured[0];
  assert(r1.url === "/responses", `请求路径应为 /responses，实际 ${r1.url}`);
  assert(r1.method === "POST", "应为 POST 请求");
  assert(r1.headers.authorization === "Bearer test-key", "应携带 Bearer token");
  assert(r1.body.stream === true, "应开启 stream");
  assert(r1.body.max_output_tokens === 8192, "应使用 Responses 的 max_output_tokens 字段");
  assert(r1.body.model === "gpt-4o-mini", "风格模型名应回落到默认模型");
  assert(Array.isArray(r1.body.input) && r1.body.input.length === 1, "input 应为数组且仅一条 user 消息");
  const firstUserText = r1.body.input[0].content.map((b: any) => b.text || "").join("\n");
  assert(
    r1.body.input[0].role === "user" &&
      r1.body.input[0].content[0].type === "input_text" &&
      firstUserText.includes("# Environment snapshot") &&
      firstUserText.trimEnd().endsWith("hi"),
    "user 消息应转为 input_text 条目并携带环境快照",
  );
  assert(
    typeof r1.body.instructions === "string" && r1.body.instructions.includes("You are Q"),
    "system 应抽到顶层 instructions",
  );
  assert(
    r1.body.tools?.[0]?.type === "function" && r1.body.tools[0].name === "echo" && !!r1.body.tools[0].parameters,
    "工具应映射为 Responses function tool",
  );

  // 4) 第二次请求：function_call 与 function_call_output 回灌
  const r2 = captured[1];
  const fc = r2.body.input.find((it: any) => it.type === "function_call");
  assert(
    fc?.call_id === "call_1" && fc?.name === "echo" && fc?.arguments === '{"text":"hi"}',
    "assistant 应回灌 function_call（含 call_id/name/arguments）",
  );
  const out = r2.body.input.find((it: any) => it.type === "function_call_output");
  assert(out?.call_id === "call_1" && out?.output === "hi", "tool_result 应转为 function_call_output 并携带 call_id");

  server.close();
  server.closeAllConnections();

  console.log("OK: Responses 请求结构 + SSE 归一化 + function_call 工具循环 + 结果回灌 全部通过。");
}

void main();
