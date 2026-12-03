// 并行多 Agent 扇出与多任务协调引擎（v1.5）：
//   - 有界并发池（默认并发 3，上限 6）并行驱动多个独立 Session；
//   - 可选 Git Worktree 隔离（若工作区为 Git 仓库则在 .q/worktrees/<taskId> 派生独立分支）；
//   - 维护任务态势表（running/done/error/cancelled），支持 mission/list 与 mission/cancel。
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  NOTIFICATIONS,
  type FanoutTaskInput,
  type MissionTaskDTO,
  type SubagentFanoutParams,
} from "../protocol/index";
import { Session } from "./session";
import { buildSubagentSummary, type SubagentDeps } from "./subagent";
import type { HarnessManager } from "./harness";
import type { ToolGuard } from "./routes/types";

const execFileAsync = promisify(execFile);
const MAX_MISSIONS = 50;

async function tryCreateWorktree(cwd: string, taskId: string): Promise<{ worktreePath?: string; branch?: string }> {
  try {
    await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, timeout: 3000 });
    const wtRoot = path.join(cwd, ".q", "worktrees");
    fs.mkdirSync(wtRoot, { recursive: true });
    const wtPath = path.join(wtRoot, taskId);
    const branch = `q/task-${taskId}`;
    await execFileAsync("git", ["worktree", "add", "-b", branch, wtPath, "HEAD"], { cwd, timeout: 8000 });
    return { worktreePath: wtPath, branch };
  } catch {
    return {};
  }
}

async function tryCleanupWorktree(cwd: string, worktreePath?: string, branch?: string): Promise<void> {
  if (!worktreePath) return;
  try {
    await execFileAsync("git", ["worktree", "remove", "--force", worktreePath], { cwd, timeout: 5000 });
  } catch {}
  if (branch) {
    try {
      await execFileAsync("git", ["branch", "-D", branch], { cwd, timeout: 3000 });
    } catch {}
  }
}

export class MissionCoordinator {
  private tasks: MissionTaskDTO[] = [];
  private controllers = new Map<string, AbortController>();

  constructor(private harnessManager?: HarnessManager) {}

  list(): MissionTaskDTO[] {
    return [...this.tasks].reverse();
  }

  cancel(taskId: string): boolean {
    const ctrl = this.controllers.get(taskId);
    if (!ctrl) return false;
    ctrl.abort();
    const t = this.tasks.find((item) => item.taskId === taskId);
    if (t && t.status === "running") {
      t.status = "cancelled";
      t.endedAt = Date.now();
    }
    return true;
  }

  async fanout(deps: SubagentDeps, params: SubagentFanoutParams, fallbackCwd: string): Promise<MissionTaskDTO[]> {
    const inputs = Array.isArray(params.tasks) ? params.tasks.filter((t) => t && String(t.task || "").trim()) : [];
    if (!inputs.length) return [];

    const concurrency = Math.max(1, Math.min(6, Number(params.maxConcurrency) || 3));
    const baseCwd = params.cwd || fallbackCwd;
    const parentTurnId = deps.currentTurnId() || `mission_${randomUUID().slice(0, 8)}`;

    const results: MissionTaskDTO[] = new Array(inputs.length);
    let cursor = 0;

    const runOne = async (idx: number, item: FanoutTaskInput): Promise<void> => {
      const taskId = `sub_${randomUUID().slice(0, 8)}`;
      const controller = new AbortController();
      this.controllers.set(taskId, controller);

      const wt = params.worktree ? await tryCreateWorktree(baseCwd, taskId) : {};
      const taskCwd = wt.worktreePath || baseCwd;

      const entry: MissionTaskDTO = {
        taskId,
        turnId: parentTurnId,
        task: item.task.trim(),
        status: "running",
        steps: 0,
        toolsUsed: [],
        ...(wt.worktreePath ? { worktreePath: wt.worktreePath } : {}),
        ...(wt.branch ? { branch: wt.branch } : {}),
        startedAt: Date.now(),
      };
      this.tasks.push(entry);
      if (this.tasks.length > MAX_MISSIONS) {
        this.tasks = this.tasks.slice(-MAX_MISSIONS);
      }

      deps.notifySubagent({
        turnId: parentTurnId,
        id: taskId,
        task: entry.task,
        status: "running",
        steps: 0,
      });

      const whitelist = Array.isArray(item.tools)
        ? item.tools.map((t) => String(t).trim()).filter(Boolean)
        : undefined;
      const toolGuard: ToolGuard | undefined = whitelist
        ? (call) =>
            whitelist.includes(call.name)
              ? { allowed: true }
              : { allowed: false, reason: `subagent_tool_not_allowed (${call.name})` }
        : undefined;

      const toolsUsed: string[] = [];
      const denied: Array<{ tool: string; code: string }> = [];
      const filesTouched: string[] = [];
      let steps = 0;
      let finalText = "";
      let errMsg: string | undefined;
      let stopReason = "end_turn";

      try {
        const harnessId = (item.harness || "native").trim() || "native";
        if (harnessId !== "native" && this.harnessManager) {
          await this.harnessManager.runTurn(
            harnessId,
            {
              qSessionId: taskId,
              prompt: entry.task,
              cwd: taskCwd,
              model: item.model,
              signal: controller.signal,
            },
            {
              onDelta: () => {},
              onToolEvent: (name) => {
                steps++;
                entry.steps = steps;
                if (!toolsUsed.includes(name)) toolsUsed.push(name);
                entry.toolsUsed = [...toolsUsed];
              },
              onDone: (text) => {
                stopReason = "end_turn";
                finalText = text;
              },
              onError: (msg) => {
                stopReason = "error";
                errMsg = msg;
              },
            },
          );
        } else {
          const sub = new Session(deps.createProvider(), deps.createTools(1));
          await sub.runTurn(
            {
              input: entry.task,
              model: item.model,
              // 若在独立 Worktree 沙箱中且用户显式传入了工具白名单，仍维持 ask 无回调安全兜底（只读安全）。
              approvalPolicy: "ask",
              cwd: taskCwd,
              memory: deps.memoryHints(entry.task),
              signal: controller.signal,
              ...(toolGuard ? { toolGuard } : {}),
            },
            {
              onDelta: () => {},
              onToolCall: (_id, name) => {
                steps++;
                entry.steps = steps;
                if (!toolsUsed.includes(name)) toolsUsed.push(name);
                entry.toolsUsed = [...toolsUsed];
              },
              onToolResult: (res) => {
                if (!res.ok) denied.push({ tool: res.name, code: "denied" });
              },
              onDone: (reason, text) => {
                stopReason = reason;
                finalText = text;
              },
              onError: (msg) => {
                stopReason = "error";
                errMsg = msg;
              },
            },
          );
        }
      } catch (err) {
        stopReason = "error";
        errMsg = (err as Error).message;
      } finally {
        this.controllers.delete(taskId);
        if (params.worktree && wt.worktreePath) {
          await tryCleanupWorktree(baseCwd, wt.worktreePath, wt.branch);
        }
      }

      const summary = buildSubagentSummary(finalText, {
        stopReason,
        steps,
        toolsUsed,
        denied,
        filesTouched,
        error: errMsg,
      });

      if (controller.signal.aborted) {
        entry.status = "cancelled";
      } else {
        entry.status = errMsg ? "error" : "done";
      }
      entry.summary = summary;
      if (errMsg) entry.error = errMsg;
      entry.endedAt = Date.now();

      deps.notifySubagent({
        turnId: parentTurnId,
        id: taskId,
        task: entry.task,
        status: entry.status === "cancelled" ? "error" : entry.status,
        steps: entry.steps,
        toolsUsed: entry.toolsUsed,
        summary: entry.summary,
        ...(entry.error ? { error: entry.error } : {}),
      });

      results[idx] = { ...entry };
    };

    const workers = Array.from({ length: Math.min(concurrency, inputs.length) }, async () => {
      while (cursor < inputs.length) {
        const idx = cursor++;
        await runOne(idx, inputs[idx]);
      }
    });
    await Promise.all(workers);
    return results;
  }
}

export { NOTIFICATIONS };
