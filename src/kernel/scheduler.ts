// 定时任务调度器（对齐 Hermes 的自然语言定时任务）：
// 以分钟为最小粒度，持久化到 JSON；到期后在后台以全新会话无人值守执行。
import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { resolveDataDir } from "./memory";

export interface ScheduleRun {
  at: number;
  ok: boolean;
  text: string;
}

export interface Schedule {
  id: string;
  name: string;
  prompt: string;
  everyMinutes: number;
  enabled: boolean;
  createdAt: number;
  nextRunAt: number;
  lastRun?: ScheduleRun;
}

export interface SchedulerEvent {
  type: "start" | "done" | "error" | "changed";
  scheduleId: string;
  name?: string;
  text?: string;
}

export type ScheduleRunner = (schedule: Schedule) => Promise<string>;

const MIN_MINUTES = 1;

function loadSchedules(file: string): Schedule[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((s): s is Schedule => !!s && typeof s === "object" && typeof (s as Schedule).prompt === "string");
  } catch {
    return [];
  }
}

export class Scheduler {
  private items: Schedule[];
  private timer?: NodeJS.Timeout;
  private running = new Set<string>();
  /** 运行状态事件（供 RPC 通知给 UI）。 */
  onEvent?: (event: SchedulerEvent) => void;

  constructor(
    private runner: ScheduleRunner,
    private file: string = path.join(resolveDataDir(), "schedules.json"),
    private tickMs = 15_000,
  ) {
    this.items = loadSchedules(this.file);
  }

  start(): void {
    if (this.timer) return;
    // 启动时把过期的下次执行时间顺延，避免关掉应用后堆积立即触发。
    const now = Date.now();
    let touched = false;
    for (const s of this.items) {
      if (s.enabled && s.nextRunAt <= now) {
        s.nextRunAt = now + Math.max(MIN_MINUTES, s.everyMinutes) * 60_000;
        touched = true;
      }
    }
    if (touched) this.persist();
    this.timer = setInterval(() => void this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  list(): Schedule[] {
    return [...this.items].sort((a, b) => a.nextRunAt - b.nextRunAt);
  }

  create(input: { name?: string; prompt: string; everyMinutes: number; enabled?: boolean }): Schedule {
    const prompt = String(input.prompt ?? "").trim();
    if (!prompt) throw new Error("任务内容不能为空");
    const every = Math.max(MIN_MINUTES, Math.round(Number(input.everyMinutes) || 0));
    const schedule: Schedule = {
      id: `sch_${randomUUID().slice(0, 8)}`,
      name: String(input.name ?? "").trim() || prompt.slice(0, 24),
      prompt,
      everyMinutes: every,
      enabled: input.enabled !== false,
      createdAt: Date.now(),
      nextRunAt: Date.now() + every * 60_000,
    };
    this.items.push(schedule);
    this.persist();
    this.onEvent?.({ type: "changed", scheduleId: schedule.id });
    return schedule;
  }

  remove(id: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter((s) => s.id !== id);
    const changed = this.items.length !== before;
    if (changed) {
      this.persist();
      this.onEvent?.({ type: "changed", scheduleId: id });
    }
    return changed;
  }

  setEnabled(id: string, enabled: boolean): boolean {
    const s = this.items.find((x) => x.id === id);
    if (!s) return false;
    s.enabled = enabled;
    s.nextRunAt = Date.now() + Math.max(MIN_MINUTES, s.everyMinutes) * 60_000;
    this.persist();
    this.onEvent?.({ type: "changed", scheduleId: id });
    return true;
  }

  /** 立即执行一次，返回运行结果。 */
  async runNow(id: string): Promise<ScheduleRun> {
    const s = this.items.find((x) => x.id === id);
    if (!s) throw new Error("任务不存在");
    return await this.execute(s);
  }

  private async tick(): Promise<void> {
    const now = Date.now();
    for (const s of this.items) {
      if (!s.enabled || s.nextRunAt > now || this.running.has(s.id)) continue;
      void this.execute(s);
    }
  }

  private async execute(s: Schedule): Promise<ScheduleRun> {
    if (this.running.has(s.id)) throw new Error("任务正在执行中");
    this.running.add(s.id);
    this.onEvent?.({ type: "start", scheduleId: s.id, name: s.name });
    let run: ScheduleRun;
    try {
      const text = await this.runner(s);
      run = { at: Date.now(), ok: true, text };
    } catch (err) {
      run = { at: Date.now(), ok: false, text: (err as Error).message };
    }
    this.running.delete(s.id);
    s.nextRunAt = Date.now() + Math.max(MIN_MINUTES, s.everyMinutes) * 60_000;
    s.lastRun = run;
    this.persist();
    this.onEvent?.({
      type: run.ok ? "done" : "error",
      scheduleId: s.id,
      name: s.name,
      text: run.text,
    });
    return run;
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.items, null, 2), "utf8");
  }
}
