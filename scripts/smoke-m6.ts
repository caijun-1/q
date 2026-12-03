// M6 冒烟测试：MCP stdio 客户端 + 动态工具注册（tool_search）+ code_mode 沙箱 + feature flags + Policy。
// 需要一个假的 MCP server（scripts/fixtures/fake-mcp-server.mjs）。
// 运行：npm run smoke:m6
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentRuntime } from "../src/kernel/runtime";
import { loadFeatureFlags, parseFeatureList } from "../src/kernel/features";
import { McpManager, loadMcpConfig } from "../src/kernel/mcp";
import { PolicyEngine } from "../src/kernel/policy";
import { Session } from "../src/kernel/session";
import type { Provider, ProviderEvent, ProviderRequest } from "../src/kernel/provider";
import type { ToolResult } from "../src/protocol/index";

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    console.error(`FAIL: ${msg}`);
    process.exit(1);
  }
}

const WEATHER_TOOL = "mcp__demo__get_weather";
const ADD_TOOL = "mcp__demo__add_numbers";

/** 先 tool_search 注册 MCP 工具，下一轮再调用它，用于验证动态注册生效。 */
class SearchThenCallProvider implements Provider {
  readonly name = "test-search-then-call";
  private step = 0;
  sawMcpTool = false;

  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const step = this.step++;
    if (step === 0) {
      this.sawMcpTool = req.tools.some((t) => t.name === WEATHER_TOOL);
      yield { type: "tool_call", call: { id: "call_search", name: "tool_search", args: { query: "weather" } } };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    if (step === 1) {
      this.sawMcpTool = this.sawMcpTool || req.tools.some((t) => t.name === WEATHER_TOOL);
      yield {
        type: "tool_call",
        call: { id: "call_weather", name: WEATHER_TOOL, args: { city: "Beijing" } },
      };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    yield { type: "delta", text: "MCP 完成" };
    yield { type: "done", stopReason: "end_turn" };
  }
}

async function main(): Promise<void> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "fusion-m6-"));
  const fixture = path.resolve("scripts/fixtures/fake-mcp-server.mjs");
  const cfgPath = path.join(tmp, "mcp.json");
  await fs.writeFile(
    cfgPath,
    JSON.stringify({ servers: { demo: { command: process.execPath, args: [fixture] } } }, null, 2),
    "utf8",
  );

  const agents = [] as Array<Awaited<ReturnType<typeof createAgentRuntime>>>;
  try {
    // 1) Feature flags
    const defaults = loadFeatureFlags({});
    assert(defaults.mcp && defaults.tool_search && defaults.code_mode, "默认应启用全部能力");
    const onlySearch = loadFeatureFlags({ FUSION_FEATURES: "tool_search" });
    assert(!onlySearch.mcp && onlySearch.tool_search && !onlySearch.code_mode, "FUSION_FEATURES 应作为白名单");
    assert(!loadFeatureFlags({ FUSION_FEATURE_CODE_MODE: "0" }).code_mode, "单项覆盖应可关闭 code_mode");
    const parsed = parseFeatureList("mcp,code_mode");
    assert(!!parsed && parsed.mcp && !parsed.tool_search && parsed.code_mode, "parseFeatureList 解析失败");

    // 2) MCP 配置加载
    const cfg = await loadMcpConfig(cfgPath);
    assert(!!cfg.servers.demo, "应读取到 demo server 配置");
    const missing = await loadMcpConfig(path.join(tmp, "nope.json"));
    assert(Object.keys(missing.servers).length === 0, "缺失配置应返回空 servers");

    // 3) 运行时装配 + 延迟注册
    const agent = await createAgentRuntime({ mcpConfigPath: cfgPath });
    agents.push(agent);
    assert(agent.errors.length === 0, `MCP 连接不应报错：${agent.errors.join("; ")}`);
    assert(agent.catalog.size === 2, `catalog 应有 2 个 MCP 工具，实际 ${agent.catalog.size}`);
    assert(!!agent.runtime.get("tool_search") && !!agent.runtime.get("code_mode"), "应注册 tool_search/code_mode");
    assert(!agent.runtime.get(WEATHER_TOOL), "MCP 工具不应预先注册（应延迟加载）");

    // 4) tool_search 命中 → 注册 → 可直接调用
    const s1 = await agent.runtime.execute(
      { id: "s1", name: "tool_search", args: { query: "weather" } },
      { cwd: tmp },
    );
    assert(s1.ok && s1.content.includes(WEATHER_TOOL), `tool_search 应命中天气工具：${s1.content}`);
    assert(!!agent.runtime.get(WEATHER_TOOL), "tool_search 命中后应注册进 runtime");
    const w = await agent.runtime.execute(
      { id: "w1", name: WEATHER_TOOL, args: { city: "Shanghai" } },
      { cwd: tmp },
    );
    assert(w.ok && w.content.includes("sunny") && w.content.includes("Shanghai"), `MCP 调用失败：${w.content}`);

    // 5) select 精确选择 + 计算工具
    const s2 = await agent.runtime.execute(
      { id: "s2", name: "tool_search", args: { query: "", select: ADD_TOOL } },
      { cwd: tmp },
    );
    assert(s2.ok && s2.content.includes(ADD_TOOL), "select 应精确注册 add_numbers");
    const sum = await agent.runtime.execute({ id: "a1", name: ADD_TOOL, args: { a: 1, b: 2 } }, { cwd: tmp });
    assert(sum.ok && sum.content.trim() === "3", `add_numbers 应返回 3，实际 ${sum.content}`);

    // 6) code_mode 沙箱
    const cm = await agent.runtime.execute(
      {
        id: "c1",
        name: "code_mode",
        args: { code: "const xs=[1,2,3]; console.log('sum', xs.reduce((a,b)=>a+b,0)); xs.length" },
      },
      { cwd: tmp },
    );
    assert(cm.ok && cm.content.includes("sum 6") && cm.content.includes("=> 3"), `code_mode 输出异常：${cm.content}`);
    const noProcess = await agent.runtime.execute(
      { id: "c2", name: "code_mode", args: { code: "typeof process" } },
      { cwd: tmp },
    );
    assert(noProcess.content.includes("undefined"), `沙箱不应暴露 process：${noProcess.content}`);
    const boom = await agent.runtime.execute(
      { id: "c3", name: "code_mode", args: { code: "throw new Error('boom')" } },
      { cwd: tmp },
    );
    assert(!boom.ok || boom.content.includes("code_mode error"), "脚本异常应被捕获并返回错误");

    // 7) Policy 对 MCP 工具默认 ask
    const auto = new PolicyEngine("auto");
    const mcpDecision = auto.evaluate({ name: WEATHER_TOOL, args: {} }, { cwd: tmp });
    assert(mcpDecision.decision === "ask", `MCP 工具在 auto 模式下应 ask，实际 ${mcpDecision.decision}`);
    assert(mcpDecision.reasons.some((r) => r.includes("MCP")), "应记录 MCP 风险理由");
    assert(auto.evaluate({ name: "code_mode", args: { code: "1" } }, { cwd: tmp }).decision === "auto", "code_mode 应 auto");
    assert(auto.evaluate({ name: "tool_search", args: { query: "x" } }, { cwd: tmp }).decision === "auto", "tool_search 应 auto");
    assert(
      new PolicyEngine("deny").evaluate({ name: WEATHER_TOOL, args: {} }, { cwd: tmp }).decision === "deny",
      "deny 模式应拒绝 MCP 工具",
    );

    // 8) Session 动态注册：tool_search 结果在下一轮可见并可调用
    const dynamicAgent = await createAgentRuntime({ mcpConfigPath: cfgPath });
    agents.push(dynamicAgent);
    const provider = new SearchThenCallProvider();
    const session = new Session(provider, dynamicAgent.runtime);
    const results: ToolResult[] = [];
    let err = "";
    await session.runTurn(
      { input: "北京天气如何", cwd: tmp, approvalPolicy: "auto" },
      {
        onDelta: () => {},
        onToolCall: () => {},
        onApprovalRequired: async () => true,
        onToolResult: (r) => results.push(r),
        onDone: () => {},
        onError: (m) => (err = m),
      },
    );
    assert(err === "", `Session 不应报错：${err}`);
    assert(provider.sawMcpTool, "tool_search 后下一轮应能看到新注册的 MCP 工具");
    assert(results.length >= 2, `应有 2 次工具结果，实际 ${results.length}`);
    assert(results[0].name === "tool_search" && results[0].ok, "首次应为 tool_search");
    assert(
      results[1].name === WEATHER_TOOL && results[1].ok && results[1].content.includes("Beijing"),
      `第二次应成功调用 MCP 工具：${results[1]?.content}`,
    );

    // 9) 关闭能力开关后不注册对应工具
    const noFlags = await createAgentRuntime({
      features: { mcp: true, tool_search: false, code_mode: false },
      mcpConfigPath: cfgPath,
    });
    agents.push(noFlags);
    assert(!noFlags.runtime.get("tool_search") && !noFlags.runtime.get("code_mode"), "关闭开关后不应注册工具");
    assert(noFlags.catalog.size === 2, "catalog 仍应收集 MCP 工具");

    // 10) 单个 MCP server 失败不影响其它
    const badManager = await McpManager.connectAll(
      {
        servers: {
          demo: { command: process.execPath, args: [fixture] },
          broken: { command: "definitely-not-a-real-command-xyz" },
        },
      },
      2000,
    );
    try {
      assert(badManager.errors.length === 1, `应记录 1 个失败 server，实际 ${badManager.errors.length}`);
      assert(badManager.serverNames.includes("demo"), "健康 server 应保持连接");
    } finally {
      badManager.closeAll();
    }

    console.log(
      "OK: MCP 客户端 + 延迟工具注册（tool_search）+ code_mode 沙箱 + feature flags + Policy(MCP ask) + Session 动态注册 全部通过。",
    );
  } finally {
    for (const a of agents) a.mcp?.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

void main();
