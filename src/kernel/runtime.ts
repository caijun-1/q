// Agent 运行时装配（M6）：内置工具 + tool_search + code_mode + MCP 工具（延迟加载）。
// MCP 工具不直接注册，而是先放进 ToolCatalog，由 tool_search 按需注册。
import { createCodeModeTool } from "./code-mode";
import { loadFeatureFlags, type FeatureFlags } from "./features";
import { McpManager, loadMcpConfig } from "./mcp";
import { createDefaultToolRuntime, type ToolRuntime } from "./tools";
import { ToolCatalog, createToolSearchTool } from "./tool-search";

export interface AgentRuntimeOptions {
  features?: FeatureFlags;
  /** MCP 配置文件路径；提供时才会连接外部 server。 */
  mcpConfigPath?: string;
}

export interface AgentRuntime {
  runtime: ToolRuntime;
  catalog: ToolCatalog;
  features: FeatureFlags;
  mcp?: McpManager;
  /** 非致命错误（例如某个 MCP server 启动失败）。 */
  errors: string[];
}

export async function createAgentRuntime(opts: AgentRuntimeOptions = {}): Promise<AgentRuntime> {
  const features = opts.features ?? loadFeatureFlags();
  const runtime = createDefaultToolRuntime();
  const catalog = new ToolCatalog();
  const errors: string[] = [];

  if (features.code_mode) runtime.register(createCodeModeTool());
  // tool_search 需要显式持有 catalog 与 runtime 的引用。
  if (features.tool_search) runtime.register(createToolSearchTool(catalog, runtime));

  let mcp: McpManager | undefined;
  if (features.mcp && opts.mcpConfigPath) {
    try {
      const config = await loadMcpConfig(opts.mcpConfigPath);
      mcp = await McpManager.connectAll(config);
      errors.push(...mcp.errors);
      catalog.addAll(await mcp.toolAdapters());
    } catch (err) {
      errors.push(`MCP 初始化失败：${(err as Error).message}`);
    }
  }

  return { runtime, catalog, features, mcp, errors };
}
