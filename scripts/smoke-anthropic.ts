// M3 冒烟测试：用本地假 Anthropic SSE 服务验证 Provider 适配 + 工具循环 + 请求体结构。
// 不依赖真实 API Key。运行：npm run smoke:anthropic
import http from "node:http";
import type { AddressInfo } from "node:net";
import { AnthropicProvider } from "../src/kernel/anthropic";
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
  {
    type: "message_start",
    message: {
      id: "msg_1",
      role: "assistant",
      usage: { input_tokens: 1000, cache_creation_input_tokens: 800, output_tokens: 12 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "检查中" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "echo" } },
  { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"text":"hi"}' } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 20 } },
  { type: "message_stop" },
]);

const round2 = sse([
  {
    type: "message_start",
    message: {
      id: "msg_2",
      role: "assistant",
      usage: { input_tokens: 1200, cache_read_input_tokens: 1000, output_tokens: 5 },
    },
  },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "完成" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 30 } },
  { type: "message_stop" },
]);

interface Captured {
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
      captured.push({ body: JSON.parse(raw), headers: req.headers });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(round++ === 0 ? round1 : round2);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const provider = new AnthropicProvider({ baseUrl: `http://127.0.0.1:${port}`, apiKey: "test-key" });
  const session = new Session(provider, createDefaultToolRuntime());

  const deltas: string[] = [];
  let finalText = "";
  let stopReason = "";
  let error = "";
  let toolOk = false;
  let toolContent = "";
  let stats: { inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number; elapsedMs: number; steps: number } | undefined;

  await session.runTurn(
    { input: "hi", model: "claude-sonnet-4.5" },
    {
      onDelta: (t) => deltas.push(t),
      onToolCall: () => {},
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

  // 2) 两次请求（工具循环）
  assert(captured.length === 2, `应发出 2 次请求，实际 ${captured.length}`);

  // 3) 第一次请求结构
  const r1 = captured[0];
  assert(r1.headers["x-api-key"] === "test-key", "应携带 x-api-key");
  assert(r1.headers["anthropic-version"] === "2023-06-01", "应携带 anthropic-version");
  // system 应抽到顶层，且含装配管线的稳定段：
  // base_template 身份（"You are Q"）+ tool_guidance（"# Available tools"）。
  const system = r1.body.system;
  const systemText = Array.isArray(system)
    ? system.map((b: any) => b.text || "").join("\n\n")
    : system;
  assert(
    typeof systemText === "string" &&
      systemText.length > 0 &&
      systemText.includes("You are Q") &&
      systemText.includes("# Available tools"),
    "system 应抽到顶层且含 base_template 与 tool_guidance",
  );
  assert(
    Array.isArray(system) && system[0]?.cache_control?.type === "ephemeral",
    "system 应打提示词缓存断点（cache_control: ephemeral）",
  );
  assert(r1.body.messages.length === 1 && r1.body.messages[0].role === "user", "首轮 messages 应仅一条 user");
  const firstUserText = r1.body.messages[0].content.map((b: any) => b.text || "").join("\n");
  assert(
    r1.body.messages[0].content[0].type === "text" &&
      firstUserText.includes("# Environment snapshot") &&
      firstUserText.trimEnd().endsWith("hi"),
    "user 文本应包含环境快照与原始输入",
  );
  assert(r1.body.tools?.[0]?.name === "echo" && !!r1.body.tools[0].input_schema, "工具应转为 name + input_schema");
  assert(
    r1.body.tools?.[r1.body.tools.length - 1]?.cache_control?.type === "ephemeral",
    "最后一个工具应打缓存断点，覆盖全部工具定义",
  );
  assert(r1.body.stream === true, "应开启 stream");

  // 4) 第二次请求：assistant tool_use + user tool_result 回灌
  const r2 = captured[1];
  assert(r2.body.messages.length === 3, `第二轮 messages 应为 3 条，实际 ${r2.body.messages.length}`);
  const asst = r2.body.messages[1];
  assert(asst.role === "assistant", "第二条应为 assistant");
  const toolUse = asst.content.find((b: any) => b.type === "tool_use");
  assert(toolUse?.id === "toolu_1" && toolUse?.name === "echo", "assistant 应含 tool_use 块");
  assert(JSON.stringify(toolUse?.input) === '{"text":"hi"}', "tool_use input 应正确解析");
  const toolResultMsg = r2.body.messages[2];
  assert(toolResultMsg.role === "user", "tool_result 应以 user 角色回灌");
  assert(
    toolResultMsg.content[0].type === "tool_result" && toolResultMsg.content[0].tool_use_id === "toolu_1",
    "tool_result 应携带 tool_use_id",
  );
  assert(toolResultMsg.content[0].content === "hi", "tool_result 内容应为 hi");

  // 5) 用量统计：两轮累加，并带缓存命中/写入
  assert(
    stats?.inputTokens === 2200 && stats?.outputTokens === 50,
    `token 统计应为输入 2200 / 输出 50，实际 ${JSON.stringify(stats)}`,
  );
  assert(
    stats?.cacheReadTokens === 1000 && stats?.cacheWriteTokens === 800,
    `缓存统计应为读 1000 / 写 800，实际 ${JSON.stringify(stats)}`,
  );
  assert(stats?.steps === 2 && typeof stats?.elapsedMs === "number", "应统计轮次与耗时");

  server.close();
  server.closeAllConnections();

  console.log("OK: Anthropic 请求结构 + SSE 归一化 + 工具循环 + 结果回灌 全部通过。");
}

void main();
