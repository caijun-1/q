// 上下文压缩（对齐 Hermes /compress 与 DSH 的上下文管理）：
// 采用确定性的启发式摘要，离线可用、零 token 成本；保留最近若干条原文。
export interface CompactMessage {
  role: "user" | "assistant" | "tool";
  text: string;
}

export interface CompactResult {
  summary: string;
  kept: number;
  originalChars: number;
  summaryChars: number;
}

const MAX_SUMMARY_CHARS = 2400;

/** 粗略估算中英混排 Token 数（中文约 1 字/token，英文约 4 字符/token）。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x2e80) cjk++;
  }
  return cjk + Math.ceil((text.length - cjk) / 4);
}

/** 上下文 Token 预算管理器（System 15% / RAG 20% / History 45% / Tool 20%）。 */
export class TokenBudgetManager {
  constructor(readonly maxTokens = 64000) {}
  allocations() {
    return {
      system: Math.floor(this.maxTokens * 0.15),
      rag: Math.floor(this.maxTokens * 0.2),
      history: Math.floor(this.maxTokens * 0.45),
      tool: Math.floor(this.maxTokens * 0.2),
    };
  }
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

/**
 * 压缩历史：保留最近 keep 条原文，更早的消息折叠成要点摘要。
 * keep 默认 6，保证最近上下文完整。
 */
export function compressHistory(messages: CompactMessage[], keep = 6): CompactResult {
  const originalChars = messages.reduce((n, m) => n + (m.text?.length ?? 0), 0);
  const cut = Math.max(0, messages.length - keep);
  const older = messages.slice(0, cut);
  const kept = messages.length - cut;

  const lines: string[] = [];
  const anchors: string[] = [];
  for (const m of older) {
    const text = m.text ?? "";
    if (!text.trim()) continue;
    // 关键约束/blob 引用提取为进展锚点，防止长对话遗忘
    if (m.role === "user" && /必须|不要|禁止|务必|记住|约束/.test(text)) {
      anchors.push(`- [关键约束] ${clip(text, 160)}`);
    } else if (m.role === "tool" && /blob_id="[a-f0-9]{16}"/.test(text)) {
      const bm = /blob_id="([a-f0-9]{16})"/.exec(text);
      anchors.push(`- [长输出归档] blob_id=${bm?.[1]}（可用 read_blob 回查）`);
    }
    if (m.role === "user") lines.push(`- 用户：${clip(text, 140)}`);
    else if (m.role === "assistant") lines.push(`- 助手：${clip(text, 180)}`);
    // 工具输出体积大但信息密度低，压缩时只记一笔。
    else lines.push(`- 工具结果：${clip(text, 60)}`);
  }

  const combined = [...anchors.slice(-6), ...lines];
  let summary = combined.join("\n");
  if (summary.length > MAX_SUMMARY_CHARS) summary = summary.slice(0, MAX_SUMMARY_CHARS) + "\n…（更早内容已省略）";

  return {
    summary,
    kept,
    originalChars,
    summaryChars: summary.length,
  };
}
