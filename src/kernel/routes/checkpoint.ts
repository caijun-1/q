// Checkpoint 域路由：checkpoint/list | checkpoint/diff | checkpoint/restore
import {
  METHODS,
  NOTIFICATIONS,
  type CheckpointDiffParams,
  type CheckpointListParams,
  type CheckpointRestoreParams,
} from "../../protocol/index";
import { CheckpointManager, extractWriteTargets } from "../checkpoint";
import type { RouteMap, RpcDeps } from "./types";

export interface CheckpointRouteOptions {
  getTurnMeta?: (turnId: string) => { sessionId: string; prompt?: string } | undefined;
}

export function createCheckpointRoutes(deps: RpcDeps, opts?: CheckpointRouteOptions): RouteMap {
  const manager = new CheckpointManager(deps.dataDir());

  // 通过 ToolGuard 接缝在每次已放行的写文件调用前自动拍摄快照。
  deps.registerToolGuard((call, ctx) => {
    if (!ctx.turnId) return { allowed: true };
    const targets = extractWriteTargets(call.name, call.args, ctx.cwd);
    if (!targets.length) return { allowed: true };
    const meta = opts?.getTurnMeta?.(ctx.turnId);
    const created = manager.captureBeforeWrite({
      sessionId: meta?.sessionId ?? ctx.turnId,
      turnId: ctx.turnId,
      cwd: ctx.cwd,
      prompt: meta?.prompt,
      absPaths: targets,
    });
    if (created) {
      deps.notify(NOTIFICATIONS.CHECKPOINT_CREATED, { checkpoint: created });
    }
    return { allowed: true };
  });

  return {
    [METHODS.CHECKPOINT_LIST]: (params: unknown) => {
      const p = (params ?? {}) as CheckpointListParams;
      return { checkpoints: manager.list(p.sessionId) };
    },
    [METHODS.CHECKPOINT_DIFF]: (params: unknown) => {
      const p = (params ?? {}) as CheckpointDiffParams;
      if (!p?.checkpointId) throw new Error("checkpointId required");
      return manager.diff(String(p.checkpointId));
    },
    [METHODS.CHECKPOINT_RESTORE]: (params: unknown) => {
      const p = (params ?? {}) as CheckpointRestoreParams;
      if (!p?.checkpointId) throw new Error("checkpointId required");
      return manager.restore(String(p.checkpointId));
    },
  };
}
