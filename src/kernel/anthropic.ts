// Anthropic Provider（M3）：内部统一消息模型 → /v1/messages（流式 SSE）→ ProviderEvent。
// 只做协议翻译与事件归一化；工具执行仍由 Session 负责，保持 Provider 中立。
import {
  messageText,
  type ChatMessage,
  type ContentBlock,
} from "../protocol/index";
import {
  DEFAULT_MODEL,
  type Provider,
  type ProviderEvent,
  type ProviderRequest,
} from "./provider";

export interface AnthropicOptions {
  apiKey?: string;
  baseUrl?: string;
  maxTokens?: number;
  version?: string;
  defaultModel?: string;
}

interface StreamEvent {
  type: string;
  index?: number;
  content_block?: { type?: string; id?: string; name?: string; text?: string };
  delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string | null };
  error?: { message?: string };
  /** message_start 携带 input_tokens 与缓存读写明细。 */
  message?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  /** message_delta 携带最终 output_tokens。 */
  usage?: { output_tokens?: number };
}

interface PendingTool {
  id: string;
  name: string;
  json: string;
}

export class AnthropicProvider implements Provider {
  readonly name = "anthropic";
  private apiKey: string;
  private baseUrl: string;
  private maxTokens: number;
  private version: string;
  private defaultModel: string;

  constructor(opts: AnthropicOptions = {}) {
    this.apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";
    this.baseUrl = (opts.baseUrl ?? process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com").replace(/\/+$/, "");
    this.maxTokens = opts.maxTokens ?? Number(process.env.ANTHROPIC_MAX_TOKENS ?? 8192);
    this.version = opts.version ?? "2023-06-01";
    this.defaultModel = opts.defaultModel || process.env.ANTHROPIC_MODEL || "claude-sonnet-4-5";
    if (!this.apiKey && this.baseUrl === "https://api.anthropic.com") {
      throw new Error("ANTHROPIC_API_KEY 未设置（或用 ANTHROPIC_BASE_URL 指向本地服务）");
    }
  }

  private resolveModel(model: string): string {
    if (!model || model === DEFAULT_MODEL || model === "config-default") return this.defaultModel;
    // 选择器上的「风格」模型名（claude-sonnet-4.5 / gpt-6.2-sol / mock-echo-1）不是 Anthropic 合法 id，
    // 真实请求一律回落到设置中的默认模型，避免上游 404。
    if (model.includes(".") || model.startsWith("gpt-") || model.startsWith("mock-")) {
      return this.defaultModel;
    }
    return model;
  }

  async *streamTurn(req: ProviderRequest): AsyncGenerator<ProviderEvent, void, unknown> {
    const { system, messages } = toAnthropicMessages(req.messages);
    // 对话前缀缓存：在最后一条消息的最后一个块打缓存点，
    // 下一轮请求可复用上一轮已缓存的历史前缀，多轮对话的成本与延迟都显著下降。
    if (messages.length) {
      const last = messages[messages.length - 1] as { content?: unknown };
      const blocks = Array.isArray(last.content) ? (last.content as Array<Record<string, unknown>>) : [];
      if (blocks.length) blocks[blocks.length - 1].cache_control = { type: "ephemeral" };
    }
    // 提示词缓存：system 与工具定义是最稳定的前缀，打上 ephemeral 断点后，
    // 多轮/工具循环只按全价计费变化部分，命中缓存时延迟也显著更低。
    const systemBlocks = system
      ? [{ type: "text", text: system, cache_control: { type: "ephemeral" } }]
      : undefined;
    const tools = req.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
    if (tools.length) {
      // 最后一个工具打缓存断点，覆盖前面全部工具定义。
      (tools[tools.length - 1] as Record<string, unknown>).cache_control = { type: "ephemeral" };
    }
    const thinking =
      req.reasoningEffort === "high" && this.maxTokens > 2048
        ? { type: "enabled", budget_tokens: Math.min(8192, Math.max(1024, Math.floor(this.maxTokens * 0.4))) }
        : undefined;
    const body = {
      model: this.resolveModel(req.model),
      max_tokens: this.maxTokens,
      stream: true,
      ...(thinking ? { thinking } : {}),
      ...(systemBlocks ? { system: systemBlocks } : {}),
      messages,
      ...(tools.length ? { tools } : {}),
    };

    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": this.version,
      },
      body: JSON.stringify(body),
      signal: req.signal,
    });

    if (!res.ok || !res.body) {
      const detail = await res.text().catch(() => "");
      throw new Error(`Anthropic 请求失败 ${res.status}: ${detail.slice(0, 500)}`);
    }

    let stopReason = "end_turn";
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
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
          if (!data) continue;

          let ev: StreamEvent;
          try {
            ev = JSON.parse(data) as StreamEvent;
          } catch {
            continue;
          }

          if (ev.type === "error") {
            throw new Error(`Anthropic 流错误: ${ev.error?.message ?? "unknown"}`);
          }
          if (ev.type === "content_block_start" && ev.content_block?.type === "tool_use") {
            pending.set(ev.index ?? 0, {
              id: ev.content_block.id ?? "",
              name: ev.content_block.name ?? "",
              json: "",
            });
          }
          if (ev.type === "content_block_delta") {
            if (ev.delta?.type === "text_delta" && ev.delta.text) {
              yield { type: "delta", text: ev.delta.text };
            }
            if (ev.delta?.type === "input_json_delta") {
              const p = pending.get(ev.index ?? 0);
              if (p) p.json += ev.delta.partial_json ?? "";
            }
          }
          if (ev.type === "content_block_stop") {
            const p = pending.get(ev.index ?? 0);
            if (p) {
              pending.delete(ev.index ?? 0);
              yield { type: "tool_call", call: { id: p.id, name: p.name, args: parseJsonObject(p.json) } };
            }
          }
          if (ev.type === "message_start" && ev.message?.usage) {
            const u = ev.message.usage;
            inputTokens = u.input_tokens ?? inputTokens;
            cacheReadTokens = u.cache_read_input_tokens ?? cacheReadTokens;
            cacheWriteTokens = u.cache_creation_input_tokens ?? cacheWriteTokens;
          }
          if (ev.type === "message_delta") {
            if (ev.delta?.stop_reason) stopReason = ev.delta.stop_reason;
            if (ev.usage?.output_tokens != null) outputTokens = ev.usage.output_tokens;
          }
          if (ev.type === "message_stop") {
            if (inputTokens || outputTokens || cacheReadTokens || cacheWriteTokens) {
              yield {
                type: "usage",
                usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens },
              };
            }
            yield { type: "done", stopReason };
            return;
          }
        }
      }
    }

    if (inputTokens || outputTokens || cacheReadTokens || cacheWriteTokens) {
      yield { type: "usage", usage: { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } };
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

/** 内部消息 → Anthropic 请求：system 抽到顶层，tool 结果转为 user/tool_result 块。 */
function toAnthropicMessages(messages: ChatMessage[]): {
  system: string;
  messages: Array<{ role: "user" | "assistant"; content: unknown }>;
} {
  const systemParts: string[] = [];
  const out: Array<{ role: "user" | "assistant"; content: unknown }> = [];

  for (const m of messages) {
    if (m.role === "system") {
      systemParts.push(typeof m.content === "string" ? m.content : messageText(m));
      continue;
    }
    if (m.role === "tool") {
      const blocks = Array.isArray(m.content)
        ? m.content.filter((b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result")
        : [];
      if (blocks.length > 0) {
        out.push({
          role: "user",
          content: blocks.map((b) => ({
            type: "tool_result",
            tool_use_id: b.toolUseId,
            content: b.content,
            ...(b.isError ? { is_error: true } : {}),
          })),
        });
      }
      continue;
    }
    const role = m.role === "assistant" ? "assistant" : "user";
    const content =
      typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content.map(toAnthropicBlock);
    out.push({ role, content });
  }

  return { system: systemParts.join("\n\n"), messages: out };
}

function toAnthropicBlock(block: ContentBlock): unknown {
  if (block.type === "text") return { type: "text", text: block.text };
  if (block.type === "tool_use") return { type: "tool_use", id: block.id, name: block.name, input: block.input };
  return {
    type: "tool_result",
    tool_use_id: block.toolUseId,
    content: block.content,
    ...(block.isError ? { is_error: true } : {}),
  };
}
