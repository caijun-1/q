// 并行多 Agent 调度 & 多任务指挥台域路由：subagent/fanout | mission/list | mission/cancel
import {
  METHODS,
  type MissionCancelParams,
  type SubagentFanoutParams,
} from "../../protocol/index";
import { MissionCoordinator } from "../subagent-fanout";
import type { HarnessManager } from "../harness";
import type { SubagentDeps } from "../subagent";
import type { RouteMap, RpcDeps } from "./types";

export function createMissionRoutes(
  deps: RpcDeps,
  subagentDeps: SubagentDeps,
  harnessManager?: HarnessManager,
): RouteMap {
  const coordinator = new MissionCoordinator(harnessManager);

  // depth=0（主代理）额外获得 spawn_parallel_subagents 工具，支持并行扇出调研/分析子任务。
  deps.registerToolSource((depth) => {
    if (depth > 0) return [];
    return [
      {
        name: "spawn_parallel_subagents",
        description: "并行派发多个独立只读子代理任务（有界并发扇出），汇总各子代理摘要返回主会话。",
        parameters: {
          type: "object",
          properties: {
            tasks: {
              type: "array",
              description: "要并行执行的子任务数组",
              items: {
                type: "object",
                properties: {
                  task: { type: "string", description: "子任务描述" },
                  tools: { type: "array", items: { type: "string" }, description: "可选工具白名单" },
                },
                required: ["task"],
              },
            },
            maxConcurrency: { type: "number", description: "最大并发数（默认 3，上限 6）" },
            worktree: { type: "boolean", description: "是否为每个子任务分配独立 Git Worktree 隔离目录" },
          },
          required: ["tasks"],
        },
        run: async (args, ctx) => {
          const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
          if (!rawTasks.length) throw new Error("tasks required");
          const results = await coordinator.fanout(
            subagentDeps,
            {
              tasks: rawTasks as SubagentFanoutParams["tasks"],
              cwd: ctx?.cwd || deps.currentCwd(),
              maxConcurrency: Number(args.maxConcurrency) || 3,
              worktree: Boolean(args.worktree),
            },
            deps.currentCwd(),
          );
          return results
            .map((r, i) => `### 子任务 ${i + 1}: ${r.task} [${r.status}]\n${r.summary || r.error || "(无输出)"}`)
            .join("\n\n");
        },
      },
    ];
  });

  return {
    [METHODS.SUBAGENT_FANOUT]: async (params: unknown) => {
      const p = (params ?? {}) as SubagentFanoutParams;
      if (!Array.isArray(p?.tasks) || !p.tasks.length) throw new Error("tasks required");
      const results = await coordinator.fanout(subagentDeps, p, deps.currentCwd());
      return { results };
    },
    [METHODS.MISSION_LIST]: () => ({ tasks: coordinator.list() }),
    [METHODS.MISSION_CANCEL]: (params: unknown) => {
      const p = (params ?? {}) as MissionCancelParams;
      if (!p?.taskId) throw new Error("taskId required");
      return { cancelled: coordinator.cancel(String(p.taskId)) };
    },
  };
}
