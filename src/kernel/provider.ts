// Provider 适配层：内部统一消息模型 → 各家模型请求；流式 delta 归一化为 ProviderEvent。
// M1 提供 MockProvider；M3 增加 AnthropicProvider（见 anthropic.ts）。
import { messageText, type ChatMessage, type ReasoningEffort, type ToolCall } from "../protocol/index";
import type { Tool } from "./tools";

/** 一次模型请求的 token 用量（各 Provider 按自身字段归一化）。 */
export interface ProviderUsage {
  inputTokens: number;
  outputTokens: number;
  /** 命中提示词缓存的输入 token（不计全价 / 更快）。 */
  cacheReadTokens?: number;
  /** 本次写入缓存的输入 token（Anthropic 首次请求）。 */
  cacheWriteTokens?: number;
}

export type ProviderEvent =
  | { type: "delta"; text: string }
  /** 推理模型的思考过程（不进入最终回答，仅用于提示「正在思考」）。 */
  | { type: "thinking"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "usage"; usage: ProviderUsage }
  | { type: "done"; stopReason: string };

export interface ProviderRequest {
  model: string;
  messages: ChatMessage[];
  tools: Tool[];
  /** 推理强度（low / medium / high）。 */
  reasoningEffort?: ReasoningEffort;
  /** 取消信号：中止流式请求（用于「停止生成」）。 */
  signal?: AbortSignal;
}

export interface Provider {
  readonly name: string;
  streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown>;
}

export const DEFAULT_MODEL = "mock-echo-1";

/** 模型目录条目（内核侧单源，供 debug models 与桌面端选择器对齐）。 */
export interface ModelCatalogEntry {
  id: string;
  name: string;
  description: string;
  /** 处理该模型的 Provider / 提示词风格；"config" 表示由用户在设置中指定。 */
  provider: string;
}

/**
 * Q 可选模型目录：仅列出已存在的实际选项，不编造上游模型。
 * 与桌面端 app.js 的 MODELS 保持一致；Provider 真实请求模型由各 Provider 的 defaultModel 决定。
 */
export const MODELS: readonly ModelCatalogEntry[] = [
  { id: "mock-echo-1", name: "Local Demo", description: "mock provider, offline echo", provider: "mock" },
  {
    id: "config-default",
    name: "Configured Default",
    description: "use the provider and model from settings",
    provider: "config",
  },
  {
    id: "claude-sonnet-4.5",
    name: "Claude Sonnet 4.5",
    description: "Anthropic-style prompt variant",
    provider: "anthropic",
  },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", description: "Codex-style prompt variant", provider: "openai" },
];

let counter = 0;
const nextId = (prefix: string) => `${prefix}_${++counter}`;

/**
 * MockProvider：脚本化 turn，用于离线验证状态机 / 工具 / RPC，不访问真实模型。
 * 第一次调用：回显用户输入 + 发起一次 echo 工具调用；
 * 工具结果回灌后（最后一条为 tool 消息）：输出结束语并 done。
 */
export class MockProvider implements Provider {
  readonly name = "mock";

  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const last = req.messages[req.messages.length - 1];
    const user = [...req.messages].reverse().find((m) => m.role === "user");
    const userText = user ? messageText(user) : "";

    if (last?.role === "tool") {
      yield { type: "delta", text: "工具结果已回灌，任务完成。\n" };
      yield { type: "done", stopReason: "end_turn" };
      return;
    }

    yield { type: "delta", text: `收到：${userText}\n` };
    yield { type: "tool_call", call: { id: nextId("call"), name: "echo", args: { text: userText } } };
    yield { type: "done", stopReason: "tool_use" };
  }
}
