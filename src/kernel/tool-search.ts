// tool_search（M6）：延迟加载工具 schema。
// 工具目录里存放未直接注册的工具（典型是 MCP 工具）；模型按关键词搜索，
// 命中后才注册进 ToolRuntime，从而避免一次性把所有 schema 塞进上下文。
import type { Tool, ToolRuntime } from "./tools";

export interface CatalogEntry {
  tool: Tool;
  keywords: string[];
}

export class ToolCatalog {
  private entries = new Map<string, CatalogEntry>();

  add(tool: Tool, keywords: string[] = []): void {
    this.entries.set(tool.name, { tool, keywords });
  }

  addAll(tools: Tool[]): void {
    for (const tool of tools) this.add(tool);
  }

  get(name: string): Tool | undefined {
    return this.entries.get(name)?.tool;
  }

  all(): Tool[] {
    return [...this.entries.values()].map((e) => e.tool);
  }

  get size(): number {
    return this.entries.size;
  }

  /** 关键词打分：命中工具名权重更高；空查询返回空。 */
  search(query: string, limit = 8): Tool[] {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const terms = q.split(/\s+/).filter(Boolean);

    const scored: Array<{ tool: Tool; score: number }> = [];
    for (const entry of this.entries.values()) {
      const name = entry.tool.name.toLowerCase();
      const haystack = `${name} ${entry.tool.description} ${entry.keywords.join(" ")}`.toLowerCase();
      let score = 0;
      for (const term of terms) {
        if (name.includes(term)) score += 3;
        else if (haystack.includes(term)) score += 1;
      }
      if (score > 0) scored.push({ tool: entry.tool, score });
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, limit).map((s) => s.tool);
  }
}

/**
 * 构造 tool_search 工具。命中后把工具注册进 runtime，
 * Session 下一轮会重新读取工具列表，因此模型可以直接调用新工具。
 */
export function createToolSearchTool(catalog: ToolCatalog, runtime: ToolRuntime): Tool {
  return {
    name: "tool_search",
    description:
      "按关键词搜索可用的延迟加载工具（例如外部 MCP 工具）。命中后工具会被注册，随后可直接调用。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词（工具名或功能描述）" },
        select: { type: "string", description: "可选：精确选择某个工具名，跳过搜索" },
      },
      required: ["query"],
    },
    async run(args) {
      const query = String(args.query ?? "");
      const select = typeof args.select === "string" ? args.select.trim() : "";
      const matched = select
        ? [catalog.get(select) ?? catalog.search(select)[0]].filter((t): t is Tool => !!t)
        : catalog.search(query);

      if (matched.length === 0) {
        return JSON.stringify({ found: 0, registered: [], tools: [] });
      }
      for (const tool of matched) runtime.register(tool);
      return JSON.stringify(
        {
          found: matched.length,
          registered: matched.map((t) => t.name),
          tools: matched.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters })),
        },
        null,
        2,
      );
    },
  };
}
