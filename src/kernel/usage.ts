// 本地 Token 消耗持久化与热力图聚合引擎（SQLite WAL）：
//   - 每轮 turn/done 自动记账，100% 本地离线存储于 q.db；
//   - 提供按天热力图、连续活跃 Streak、24 小时心流分布、多模型占比与单日下钻明细。
import path from "node:path";
import { openWalDb, type SqliteDbLike } from "./sqlite-store";

export interface UsageRecordInput {
  ts?: number;
  sessionId: string;
  convTitle?: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  durationMs?: number;
}

export interface DailyUsageDTO {
  day: string;
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  turns: number;
  topModel: string;
}

export interface ModelShareDTO {
  model: string;
  total: number;
  input: number;
  output: number;
  cacheRead: number;
  turns: number;
  avgMs: number;
  share: number;
}

export interface UsageHeatmapResult {
  days: number;
  kpi: {
    totalTokens: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheHitRate: number;
    turns: number;
    activeDays: number;
    streakDays: number;
  };
  daily: DailyUsageDTO[];
  byModel: ModelShareDTO[];
  byHour: number[];
}

function toLocalDay(ts: number): string {
  const d = new Date(ts);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

export class LocalUsageStore {
  private db: SqliteDbLike;

  constructor(dataDir: string) {
    this.db = openWalDb(path.join(dataDir, "q.db"));
  }

  record(input: UsageRecordInput): void {
    const ts = input.ts ?? Date.now();
    const day = toLocalDay(ts);
    const hour = new Date(ts).getHours();
    this.db
      .prepare(
        `INSERT INTO token_usage
         (ts, day, hour, session_id, conv_title, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, duration_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ts,
        day,
        hour,
        input.sessionId,
        (input.convTitle || "").slice(0, 120),
        input.model || "unknown",
        Math.max(0, Math.round(input.inputTokens)),
        Math.max(0, Math.round(input.outputTokens)),
        Math.max(0, Math.round(input.cacheReadTokens ?? 0)),
        Math.max(0, Math.round(input.cacheWriteTokens ?? 0)),
        Math.max(0, Math.round(input.durationMs ?? 0)),
      );
  }

  heatmap(days = 180, modelFilter?: string): UsageHeatmapResult {
    const span = Math.min(365, Math.max(7, Math.round(days)));
    const cutoffTs = Date.now() - span * 86400 * 1000;
    const cutoffDay = toLocalDay(cutoffTs);
    const mf = modelFilter?.trim() || "";

    const rows = (
      mf
        ? this.db
            .prepare(
              `SELECT day, hour, model, input_tokens, output_tokens, cache_read_tokens, duration_ms
               FROM token_usage WHERE day >= ? AND model = ? ORDER BY ts ASC`,
            )
            .all(cutoffDay, mf)
        : this.db
            .prepare(
              `SELECT day, hour, model, input_tokens, output_tokens, cache_read_tokens, duration_ms
               FROM token_usage WHERE day >= ? ORDER BY ts ASC`,
            )
            .all(cutoffDay)
    ) as Array<{
      day: string;
      hour: number;
      model: string;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      duration_ms: number;
    }>;

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    const byHour = Array.from({ length: 24 }, () => 0);

    const dayAcc = new Map<
      string,
      { input: number; output: number; cacheRead: number; turns: number; models: Map<string, number> }
    >();
    const modelAcc = new Map<
      string,
      { input: number; output: number; cacheRead: number; turns: number; msSum: number }
    >();

    for (const r of rows) {
      const inp = Number(r.input_tokens) || 0;
      const out = Number(r.output_tokens) || 0;
      const cr = Number(r.cache_read_tokens) || 0;
      const dur = Number(r.duration_ms) || 0;
      const tot = inp + out;

      inputTokens += inp;
      outputTokens += out;
      cacheReadTokens += cr;
      const h = Math.min(23, Math.max(0, Number(r.hour) || 0));
      byHour[h] += tot;

      let d = dayAcc.get(r.day);
      if (!d) {
        d = { input: 0, output: 0, cacheRead: 0, turns: 0, models: new Map() };
        dayAcc.set(r.day, d);
      }
      d.input += inp;
      d.output += out;
      d.cacheRead += cr;
      d.turns += 1;
      d.models.set(r.model, (d.models.get(r.model) ?? 0) + tot);

      let m = modelAcc.get(r.model);
      if (!m) {
        m = { input: 0, output: 0, cacheRead: 0, turns: 0, msSum: 0 };
        modelAcc.set(r.model, m);
      }
      m.input += inp;
      m.output += out;
      m.cacheRead += cr;
      m.turns += 1;
      m.msSum += dur;
    }

    const daily: DailyUsageDTO[] = [];
    for (const [day, d] of [...dayAcc.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      let topModel = "";
      let topVal = -1;
      for (const [mn, mv] of d.models) {
        if (mv > topVal) {
          topVal = mv;
          topModel = mn;
        }
      }
      daily.push({
        day,
        total: d.input + d.output,
        input: d.input,
        output: d.output,
        cacheRead: d.cacheRead,
        turns: d.turns,
        topModel,
      });
    }

    const totalTokens = inputTokens + outputTokens;
    const byModel: ModelShareDTO[] = [...modelAcc.entries()]
      .map(([model, m]) => {
        const total = m.input + m.output;
        return {
          model,
          total,
          input: m.input,
          output: m.output,
          cacheRead: m.cacheRead,
          turns: m.turns,
          avgMs: m.turns ? Math.round(m.msSum / m.turns) : 0,
          share: totalTokens > 0 ? Number((total / totalTokens).toFixed(4)) : 0,
        };
      })
      .sort((a, b) => b.total - a.total);

    // 计算当前连续活跃天数（从今天或昨天往前连续有记录的天数）
    let streakDays = 0;
    const now = new Date();
    for (let i = 0; i < 365; i++) {
      const check = toLocalDay(now.getTime() - i * 86400 * 1000);
      if (dayAcc.has(check)) streakDays++;
      else if (i > 0) break;
    }

    const denom = inputTokens + cacheReadTokens;
    const cacheHitRate = denom > 0 ? Number((cacheReadTokens / denom).toFixed(4)) : 0;

    return {
      days: span,
      kpi: {
        totalTokens,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheHitRate,
        turns: rows.length,
        activeDays: dayAcc.size,
        streakDays,
      },
      daily,
      byModel,
      byHour,
    };
  }

  dayDetail(day: string, modelFilter?: string) {
    const mf = modelFilter?.trim() || "";
    const rows = mf
      ? this.db
          .prepare(
            `SELECT ts, session_id, conv_title, model, input_tokens, output_tokens, cache_read_tokens, duration_ms
             FROM token_usage WHERE day = ? AND model = ? ORDER BY ts DESC`,
          )
          .all(day, mf)
      : this.db
          .prepare(
            `SELECT ts, session_id, conv_title, model, input_tokens, output_tokens, cache_read_tokens, duration_ms
             FROM token_usage WHERE day = ? ORDER BY ts DESC`,
          )
          .all(day);
    return {
      day,
      items: rows.map((r) => ({
        ts: Number(r.ts),
        sessionId: String(r.session_id),
        convTitle: String(r.conv_title || "未命名对话"),
        model: String(r.model),
        input: Number(r.input_tokens) || 0,
        output: Number(r.output_tokens) || 0,
        cacheRead: Number(r.cache_read_tokens) || 0,
        durationMs: Number(r.duration_ms) || 0,
      })),
    };
  }

  exportCsv(days = 180, modelFilter?: string): { csv: string; filename: string } {
    const hm = this.heatmap(days, modelFilter);
    const header = "day,total_tokens,input_tokens,output_tokens,cache_read_tokens,turns,top_model";
    const body = hm.daily.map(
      (d) => `${d.day},${d.total},${d.input},${d.output},${d.cacheRead},${d.turns},"${d.topModel.replace(/"/g, '""')}"`,
    );
    return {
      csv: [header, ...body].join("\n"),
      filename: `q-token-usage-${toLocalDay(Date.now())}.csv`,
    };
  }
}
