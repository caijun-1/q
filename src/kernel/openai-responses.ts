// OpenAI Responses API Provider：内部统一消息模型 → /v1/responses（流式 SSE）→ ProviderEvent。
// 与旧 openai.ts（/chat/completions）并存，通过 --provider openai-responses 选择。
// 蓝图 §5.3 要求同时支持 Anthropic /v1/messages 与 OpenAI /v1/responses，此文件为后者实现。
import { messageText, type ChatMessage, type ContentBlock } from "../protocol/index";
import {
  DEFAULT_MODEL,
  type Provider,
  type ProviderEvent,
  type ProviderRequest,
} from "./provider";

export interface OpenAIResponsesOptions {
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  defaultModel?: string;
}

interface ResponsesItem {
  type?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
}

interface ResponsesStreamEvent {
  type?: string;
  item_id?: string;
  delta?: string;
  arguments?: string;
  item?: ResponsesItem;
  response?: {
    status?: string;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
    };
  };
  error?: { message?: string };
}

interface PendingCall {
  id: string;
  name: string;
  json: string;
  emitted: boolean;
}

export class OpenAIResponsesProvider implements Provider {
  readonly name = "openai-responses";
  private apiKey: string;
  private baseUrl: string;
  private maxTokens: number;
  private defaultModel: string;

  constructor(opts: OpenAIResponsesOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.baseUrl = (opts.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
    this.maxTokens = opts.maxTokens ?? Number(process.env.OPENAI_MAX_TOKENS ?? 8192);
    this.defaultModel = opts.defaultModel || process.env.OPENAI_MODEL || "gpt-4o-mini";
    const isLocal = /localhost|127\.0\.0\.1|0\.0\.0\.0/.test(this.baseUrl);
    if (!this.apiKey && !isLocal) {
      throw new Error("OPENAI_API_KEY 未设置（或把 Base URL 指向本地服务）");
    }
  }

  private resolveModel(model: string): string {
    if (!model || model === DEFAULT_MODEL || model === "config-default") return this.defaultModel;
    // 选择器上的「风格」模型名不是 Responses API 合法 id，真实请求回落到设置中的默认模型。
    if (model.includes(".") || model.startsWith("claude-") || model.startsWith("mock-")) {
      return this.defaultModel;
    }
    return model;
  }

  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const { instructions, input } = toResponsesInput(req.messages);
    const body: Record<string, unknown> = {
      model: this.resolveModel(req.model),
      max_output_tokens: this.maxTokens,
      stream: true,
      input,
      ...(req.reasoningEffort ? { reasoning: { effort: req.reasoningEffort } } : {}),
      ...(instructions ? { instructions } : {}),
      ...(req.tools.length
        ? {
            tools: req.tools.map((t) => ({
              type: "function",
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          }
        : {}),
    };

    const res = await fetch(`${this.baseUrl}/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Responses 请求失败 ${res.status}: ${detail.slice(0, 500)}`);
    }

    let stopReason = "end_turn";
    let hasFunctionCall = false;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    const pending = new Map<string, PendingCall>();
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

          let ev: ResponsesStreamEvent;
          try {
            ev = JSON.parse(data) as ResponsesStreamEvent;
          } catch {
            continue;
          }
          if (ev.type === "error") {
            throw new Error(`Responses 流错误: ${ev.error?.message ?? "unknown"}`);
          }

          if (ev.type === "response.output_text.delta") {
            if (ev.delta) yield { type: "delta", text: ev.delta };
            continue;
          }

          if (ev.type === "response.output_item.added" || ev.type === "response.output_item.done") {
            const item = ev.item;
            if (item?.type === "function_call") {
              hasFunctionCall = true;
              const key = item.id ?? item.call_id ?? "";
              const p = pending.get(key) ?? {
                id: item.call_id ?? item.id ?? "",
                name: "",
                json: "",
                emitted: false,
              };
              if (item.call_id) p.id = item.call_id;
              if (item.name) p.name = item.name;
              if (typeof item.arguments === "string" && item.arguments) {
                // done 携带完整参数时覆盖累积值；added 只在尚无累积值时初始化。
                if (ev.type === "response.output_item.done" || !p.json) p.json = item.arguments;
              }
              pending.set(key, p);
              if (ev.type === "response.output_item.done" && !p.emitted && p.name) {
                p.emitted = true;
                yield {
                  type: "tool_call",
                  call: { id: p.id, name: p.name, args: parseJsonObject(p.json) },
                };
              }
            }
            continue;
          }

          if (ev.type === "response.function_call_arguments.delta") {
            const p = pending.get(ev.item_id ?? "");
            if (p && ev.delta) p.json += ev.delta;
            continue;
          }

          if (ev.type === "response.function_call_arguments.done") {
            const p = pending.get(ev.item_id ?? "");
            if (p && typeof ev.arguments === "string") p.json = ev.arguments;
            continue;
          }

          if (ev.type === "response.completed") {
            stopReason = hasFunctionCall ? "tool_use" : "end_turn";
            const u = ev.response?.usage;
            if (u) {
              inputTokens = u.input_tokens ?? inputTokens;
              outputTokens = u.output_tokens ?? outputTokens;
              cacheReadTokens = u.input_tokens_details?.cached_tokens ?? cacheReadTokens;
            }
          }
        }
      }
    }

    // 流结束时兜底输出尚未随 output_item.done 发出的工具调用。
    for (const p of pending.values()) {
      if (!p.emitted && p.name) {
        p.emitted = true;
        yield { type: "tool_call", call: { id: p.id, name: p.name, args: parseJsonObject(p.json) } };
      }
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

/** 内部消息 → Responses input：system 抽到 instructions，工具结果用 function_call_output 回灌。 */
function toResponsesInput(messages: ChatMessage[]): {
  instructions: string;
  input: Array<Record<string, unknown>>;
} {
  const instructionsParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const m of messages) {
    if (m.role === "system") {
      instructionsParts.push(typeof m.content === "string" ? m.content : messageText(m));
      continue;
    }
    if (m.role === "tool") {
      const blocks = Array.isArray(m.content)
        ? m.content.filter((b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result")
        : [];
      for (const b of blocks) {
        input.push({ type: "function_call_output", call_id: b.toolUseId, output: b.content });
      }
      continue;
    }
    if (m.role === "assistant") {
      const text = messageText(m);
      if (text) input.push({ role: "assistant", content: [{ type: "input_text", text }] });
      const toolUses = Array.isArray(m.content)
        ? m.content.filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
        : [];
      for (const b of toolUses) {
        input.push({
          type: "function_call",
          call_id: b.id,
          name: b.name,
          arguments: JSON.stringify(b.input ?? {}),
        });
      }
      continue;
    }
    input.push({ role: "user", content: [{ type: "input_text", text: messageText(m) }] });
  }

  return { instructions: instructionsParts.join("\n\n"), input };
}
