// 冒烟测试：用本地假 OpenAI 兼容中转端点验证 custom Provider 的 SSE 闭环与配置优先级。
// 不依赖真实 API Key 或外部网络。运行：npm run smoke:custom
import * as fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { ProviderEvent } from "../src/kernel/provider";
import { createProvider } from "../src/kernel/provider-factory";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

interface Captured {
  url: string;
  method: string;
  body: any;
  authorization: string | undefined;
}

async function main(): Promise<void> {
  const captured: Captured[] = [];
  const sse =
    'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":34,"prompt_tokens_details":{"cached_tokens":100}}}\n\n' +
    "data: [DONE]\n\n";

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      captured.push({
        url: req.url ?? "",
        method: req.method ?? "",
        body: JSON.parse(raw),
        authorization: req.headers.authorization,
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sse);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  try {
    // custom 是一等 kind：复用 OpenAI 兼容 /chat/completions 实现，但 name 为 custom。
    const provider = createProvider("custom", {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: "test-key",
      model: "deepseek-chat",
      maxTokens: 512,
    });
    assert(provider.name === "custom", `custom kind 应得到 name=custom，实际 ${provider.name}`);

    const events: ProviderEvent[] = [];
    for await (const ev of provider.streamTurn({
      model: "config-default",
      messages: [{ role: "user", content: "hi" }],
      tools: [],
    })) {
      events.push(ev);
    }

    // 1) 假 server 断言请求结构：地址、路径、鉴权、真实模型名、流式开关。
    assert(captured.length === 1, `应发出 1 次请求，实际 ${captured.length}`);
    const r = captured[0];
    assert(r.method === "POST", "应为 POST 请求");
    assert(r.url === "/v1/chat/completions", `请求路径应为 /v1/chat/completions，实际 ${r.url}`);
    assert(r.authorization === "Bearer test-key", "应携带 Bearer test-key");
    assert(r.body.model === "deepseek-chat", `body.model 应为 deepseek-chat，实际 ${r.body.model}`);
    assert(r.body.stream === true, "body.stream 应为 true");
    assert(r.body.max_tokens === 512, `body.max_tokens 应为 512，实际 ${r.body.max_tokens}`);
    assert(r.body.stream_options?.include_usage === true, "应开启 stream_options.include_usage 以获取用量");

    // 2) SSE 归一化：delta → usage → done（用量来自末尾空 choices 块）。
    assert(events.length === 3, `应产出 3 个事件，实际 ${events.length}`);
    const first = events[0];
    const usageEv = events[1];
    const last = events[2];
    assert(first?.type === "delta" && first.text === "你好", "首个事件应为 delta 你好");
    assert(
      usageEv?.type === "usage" &&
        usageEv.usage.inputTokens === 120 &&
        usageEv.usage.outputTokens === 34 &&
        usageEv.usage.cacheReadTokens === 100,
      `第二个事件应为用量（120/34/缓存 100），实际 ${JSON.stringify(usageEv)}`,
    );
    assert(last?.type === "done", "末个事件应为 done");

    // 3) 配置优先级：保存配置 cfg.kind 优先于环境变量 FUSION_PROVIDER。
    const tempFile = path.join(os.tmpdir(), `q-smoke-custom-${process.pid}-${Date.now()}.json`);
    const prevConfigPath = process.env.FUSION_CONFIG_PATH;
    const prevProvider = process.env.FUSION_PROVIDER;
    try {
      // 配置需带本地端点与 key，避免 OpenAIProvider 的缺失凭证校验干扰优先级断言。
      fs.writeFileSync(
        tempFile,
        JSON.stringify({ kind: "custom", baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: "test-key" }),
        "utf8",
      );
      process.env.FUSION_CONFIG_PATH = tempFile;
      process.env.FUSION_PROVIDER = "mock";
      const fromConfig = createProvider();
      assert(fromConfig.name === "custom", `保存配置应优先于环境变量，实际 ${fromConfig.name}`);
      const explicit = createProvider("mock", { kind: "custom" });
      assert(explicit.name === "mock", `显式 kind 应最优先，实际 ${explicit.name}`);
    } finally {
      if (prevConfigPath === undefined) delete process.env.FUSION_CONFIG_PATH;
      else process.env.FUSION_CONFIG_PATH = prevConfigPath;
      if (prevProvider === undefined) delete process.env.FUSION_PROVIDER;
      else process.env.FUSION_PROVIDER = prevProvider;
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    }

    console.log("OK: custom 中转端点 SSE 闭环 + 请求结构 + 配置优先级 全部通过。");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

void main();
