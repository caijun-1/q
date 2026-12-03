// 本地混合知识库 RAG 域路由：rag/index | rag/search | rag/stats | rag/clear
// 同时注册 kb_search 工具，让 Agent 可按需检索本地工作区知识库。
import {
  METHODS,
  type RagIndexParams,
  type RagSearchParams,
} from "../../protocol/index";
import { LocalRagEngine } from "../rag";
import type { Tool } from "../tools";
import type { RouteMap, RpcDeps } from "./types";

export function createRagRoutes(deps: RpcDeps): RouteMap {
  const engine = new LocalRagEngine(deps.dataDir());

  const kbSearchTool: Tool = {
    name: "kb_search",
    description: "在已建立的本地工作区知识库（文档、代码、配置）中执行 BM25 + 中文二元组混合检索。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词或问题" },
        limit: { type: "number", description: "返回条数上限（默认 6）" },
      },
      required: ["query"],
    },
    run: async (args, ctx) => {
      const q = String(args.query ?? "").trim();
      if (!q) throw new Error("query required");
      const limit = Number(args.limit) || 6;
      const ws = ctx?.cwd || deps.currentCwd();
      let hits = engine.search(q, ws, limit);
      if (!hits.length) {
        // 若尚未索引，自动执行一次快速增量索引后再检。
        engine.indexDirectory(ws);
        hits = engine.search(q, ws, limit);
      }
      if (!hits.length) return "未在本地知识库中找到相关片段。";
      return hits
        .map((h, i) => `[${i + 1}] ${h.filePath}:${h.startLine}-${h.endLine} (score=${h.score})\n${h.snippet}`)
        .join("\n\n---\n\n");
    },
  };

  deps.registerToolSource(() => [kbSearchTool]);

  return {
    [METHODS.RAG_INDEX]: (params: unknown) => {
      const p = (params ?? {}) as RagIndexParams;
      const ws = p.workspace || deps.currentCwd();
      return engine.indexDirectory(ws);
    },
    [METHODS.RAG_SEARCH]: (params: unknown) => {
      const p = (params ?? {}) as RagSearchParams;
      if (!p?.query || !String(p.query).trim()) throw new Error("query required");
      return { hits: engine.search(String(p.query), p.workspace, p.limit) };
    },
    [METHODS.RAG_STATS]: (params: unknown) => {
      const p = (params ?? {}) as RagIndexParams;
      return engine.stats(p.workspace);
    },
    [METHODS.RAG_CLEAR]: (params: unknown) => {
      const p = (params ?? {}) as RagIndexParams;
      engine.clear(p.workspace);
      return { cleared: true };
    },
  };
}
