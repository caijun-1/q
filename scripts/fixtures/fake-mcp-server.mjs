// 测试用 MCP server：stdio NDJSON JSON-RPC。
// 提供 get_weather / add_numbers 两个工具，用于 smoke-m6 验证 MCP 客户端与 tool_search。
import * as readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

const TOOLS = [
  {
    name: "get_weather",
    description: "查询指定城市的天气（演示用）",
    inputSchema: {
      type: "object",
      properties: { city: { type: "string", description: "城市名" } },
      required: ["city"],
    },
  },
  {
    name: "add_numbers",
    description: "计算两个数字之和",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
];

rl.on("line", (line) => {
  if (!line.trim()) return;
  let req;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }
  const { id, method, params } = req;
  if (id === undefined) return; // 通知（notifications/initialized）不响应

  const reply = (result) => send({ jsonrpc: "2.0", id, result });
  const fail = (message) => send({ jsonrpc: "2.0", id, error: { code: -32601, message } });

  if (method === "initialize") {
    reply({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake-mcp", version: "1.0.0" } });
  } else if (method === "tools/list") {
    reply({ tools: TOOLS });
  } else if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    if (name === "get_weather") {
      reply({ content: [{ type: "text", text: `sunny 25C in ${args.city ?? "unknown"}` }] });
    } else if (name === "add_numbers") {
      reply({ content: [{ type: "text", text: String(Number(args.a ?? 0) + Number(args.b ?? 0)) }] });
    } else {
      reply({ content: [{ type: "text", text: `unknown tool: ${name}` }], isError: true });
    }
  } else {
    fail(`method not found: ${method}`);
  }
});
