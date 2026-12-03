// OpenAI 兼容 Provider：/chat/completions（流式 SSE）→ ProviderEvent。
// 适用于 OpenAI、DeepSeek（https://api.deepseek.com）以及任何 OpenAI 兼容网关。
import { messageText, type ChatMessage, type ContentBlock } from "../protocol/index";
import {
  DEFAULT_MODEL,
  type Provider,
  type ProviderEvent,
  type ProviderRequest,
} from "./provider";

export interface OpenAIOptions {
  /** Provider 标识，默认 "openai"；工厂在 custom kind 下传入 "custom" 以区分第三方端点。 */
  name?: string;
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  defaultModel?: string;
}

interface DeltaToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

interface StreamChunk {
  choices?: Array<{
    delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: DeltaToolCall[] };
    finish_reason?: string | null;
  }>;
  /** 末尾 usage 块（stream_options.include_usage 开启时返回）。 */
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
  };
  error?: { message?: string };
}

interface PendingTool {
  id: string;
  name: string;
  json: string;
}

export class OpenAIProvider implements Provider {
  readonly name: string;
  private apiKey: string;
  private baseUrl: string;
  private maxTokens: number;
  private defaultModel: string;

  constructor(opts: OpenAIOptions = {}) {
    this.name = opts.name ?? "openai";
    this.apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.maxTokens = opts.maxTokens ?? Number(process.env.OPENAI_MAX_TOKENS ?? 16384);
    this.defaultModel = opts.defaultModel || process.env.OPENAI_MODEL || "gpt-4o-mini";
    const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(this.baseUrl);
    if (!this.apiKey && !isLocal) {
      throw new Error("OPENAI_API_KEY 未设置（或把 Base URL 指向本地服务）");
    }
  }

  private resolveModel(model: string): string {
    if (!model || model === DEFAULT_MODEL || model === "config-default") return this.defaultModel;
    // 选择器上的「风格」模型名（claude-sonnet-4.5 / gpt-6.2-sol / mock-echo-1）不是 OpenAI/DeepSeek
    // 合法 id，真实请求回落到设置中的默认模型，避免上游 400。既有设计，不因 custom 改变。
    // custom 端点传入的真实模型名（deepseek-chat / gpt-4o 等）不含点、也不匹配上述前缀，
    // 因此能原样透传给中转站；只有 config-default / mock-echo-1 这类风格名会回落。
    if (model.includes(".") || model.startsWith("claude-") || model.startsWith("mock-")) {
      return this.defaultModel;
    }
    return model;
  }

  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const messages = toOpenAIMessages(req.messages);
    const body: Record<string, unknown> = {
      model: this.resolveModel(req.model),
      max_tokens: this.maxTokens,
      stream: true,
      // 让兼容端点回传 usage，用于客户端展示「本轮花了多少 token」。
      stream_options: { include_usage: true },
      ...(req.reasoningEffort ? { reasoning_effort: req.reasoningEffort } : {}),
      messages,
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              function: { name: t.name, description: t.description, parameters: t.parameters },
            })),
          }
        : {}),
    };
    const headers = {
      "content-type": "application/json",
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
    };
    const send = () =>
      fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: req.signal,
      });

    let res = await send();
    let detail = "";
    // 兼容性回退：旧端点可能不认 stream_options 或较大的 max_tokens。
    if (res.status === 400) {
      detail = await res.text().catch(() => "");
      if (/reasoning_effort/i.test(detail)) {
        delete body.reasoning_effort;
        res = await send();
        detail = res.status === 400 ? await res.text().catch(() => "") : "";
      }
      if (/stream_options|include_usage/i.test(detail)) {
        delete body.stream_options;
        res = await send();
        detail = res.status === 400 ? await res.text().catch(() => "") : "";
      }
      if (res.status === 400 && /max_tokens|max_completion_tokens|maximum/i.test(detail)) {
        for (const cap of [8192, 4096]) {
          body.max_tokens = cap;
          res = await send();
          if (res.status !== 400) {
            detail = "";
            break;
          }
          detail = await res.text().catch(() => "");
          if (!/max_tokens|max_completion_tokens|maximum/i.test(detail)) break;
        }
      }
    }

    if (!res.ok || !res.body) {
      if (!detail) detail = await res.text().catch(() => "");
      throw new Error(`模型请求失败 ${res.status}: ${detail.slice(0, 500)}`);
    }

    let stopReason = "end_turn";
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    const pending = new Map<number, PendingTool>();
    const decoder = new TextDecoder();
    const reader = res.body.getReader();
    let buffer = "";

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

      let idx: number;
      while ((idx = buffer.indexOf("\n\n")) !== -1) {
        const raw = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        for (const line of raw.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (!data || data === "[DONE]") continue;

          let chunk: StreamChunk;
          try {
            chunk = JSON.parse(data) as StreamChunk;
          } catch {
            continue;
          }
          if (chunk.error) throw new Error(`模型流错误: ${chunk.error.message ?? "unknown"}`);
          // usage 可能出现在 choices 为空的末尾块，先于 choice 判断解析。
          if (chunk.usage) {
            inputTokens = chunk.usage.prompt_tokens ?? inputTokens;
            outputTokens = chunk.usage.completion_tokens ?? outputTokens;
            cacheReadTokens = chunk.usage.prompt_tokens_details?.cached_tokens ?? cacheReadTokens;
          }

          const choice = chunk.choices?.[0];
          if (!choice) continue;
          // 推理模型（如 deepseek-flash）会先流式输出 reasoning_content；
          // 只用于「正在思考」提示，不并入最终回答。
          if (choice.delta?.reasoning_content) {
            yield { type: "thinking", text: choice.delta.reasoning_content };
          }
          if (choice.delta?.content) {
            yield { type: "delta", text: choice.delta.content };
          }
          if (choice.delta?.tool_calls) {
            for (const tc of choice.delta.tool_calls) {
              const i = tc.index ?? 0;
              const p = pending.get(i) ?? { id: "", name: "", json: "" };
              if (tc.id) p.id = tc.id;
              if (tc.function?.name) p.name += tc.function.name;
              if (tc.function?.arguments) p.json += tc.function.arguments;
              pending.set(i, p);
            }
          }
          if (choice.finish_reason) {
            stopReason = choice.finish_reason === "tool_calls" ? "tool_use" : "end_turn";
          }
        }
      }
    }

    for (const [i, p] of pending) {
      if (!p.name) continue;
      await Promise.resolve();
      yield { type: "tool_call", call: { id: p.id || `call_${i}`, name: p.name, args: parseJsonObject(p.json) } };
    }
    if (inputTokens || outputTokens || cacheReadTokens) {
      yield { type: "usage", usage: { inputTokens, outputTokens, cacheReadTokens } };
    }
    yield { type: "done", stopReason };
  }
}

function parseJsonObject(json: string): Record<string, unknown> {
  if (!json.trim()) return {};
  try {
    const parsed = JSON.parse(json) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 内部消息 → OpenAI chat/completions 消息。 */
function toOpenAIMessages(messages: ChatMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];

  for (const m of messages) {
    if (m.role === "system") {
      out.push({ role: "system", content: typeof m.content === "string" ? m.content : messageText(m) });
      continue;
    }
    if (m.role === "tool") {
      const blocks = Array.isArray(m.content)
        ? m.content.filter((b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result")
        : [];
      for (const b of blocks) {
        out.push({ role: "tool", tool_call_id: b.toolUseId, content: b.content });
      }
      continue;
    }
    if (m.role === "assistant") {
      const text = messageText(m);
      const toolUses = Array.isArray(m.content)
        ? m.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
        : [];
      out.push({
        role: "assistant",
        content: text || null,
        ...(toolUses.length
          ? {
              tool_calls: toolUses.map((b) => ({
                id: b.id,
                type: "function",
                function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
              })),
            }
          : {}),
      });
      continue;
    }
    out.push({ role: "user", content: messageText(m) });
  }

  return out;
}
