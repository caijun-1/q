// Token 用量统计与热力图聚合冒烟测试
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeWalDb } from "../src/kernel/sqlite-store";
import { LocalUsageStore } from "../src/kernel/usage";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "q-usage-"));
const store = new LocalUsageStore(tmp);
const now = Date.now();

store.record({
  ts: now - 86400 * 1000,
  sessionId: "s1",
  convTitle: "昨日架构评审",
  model: "deepseek-chat",
  inputTokens: 1200,
  outputTokens: 400,
  cacheReadTokens: 600,
  durationMs: 950,
});
store.record({
  ts: now,
  sessionId: "s2",
  convTitle: "今日代码生成",
  model: "deepseek-reasoner",
  inputTokens: 3000,
  outputTokens: 1500,
  cacheReadTokens: 1500,
  durationMs: 1400,
});

const hm = store.heatmap(90);
if (hm.kpi.totalTokens !== 6100) throw new Error(`totalTokens mismatch: ${hm.kpi.totalTokens}`);
if (hm.kpi.streakDays < 2) throw new Error(`streakDays expected >=2, got ${hm.kpi.streakDays}`);
if (hm.byModel.length !== 2) throw new Error(`byModel expected 2, got ${hm.byModel.length}`);

const todayStr = hm.daily[hm.daily.length - 1].day;
const detail = store.dayDetail(todayStr);
if (detail.items.length !== 1 || detail.items[0].model !== "deepseek-reasoner") {
  throw new Error(`dayDetail mismatch: ${JSON.stringify(detail)}`);
}

const csv = store.exportCsv(90);
if (!csv.csv.includes("deepseek-reasoner")) throw new Error("CSV export missing model");

closeWalDb(path.join(tmp, "q.db"));
fs.rmSync(tmp, { recursive: true, force: true });
console.log("OK: smoke:usage 全部断言通过");
