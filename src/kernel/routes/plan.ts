// plan 路由（T04 实装）：plan/approve、plan/replan、plan/cancel + 安装 PlanGate + 注册 submit_plan。
//
// 重要语义（D3：同一 turn 内续跑）：
//  - 闸门（PlanGate）由 session 在模型交卷后调用，本模块只负责「挂起 → 等人审 → 回传结论」；
//  - approve / replan / cancel 三个方法只做一件事：把结论塞进对应 pending 的 resolver，
//    **不重启 turn、不改 messages**，因此 turnId 与上下文全程不变，turn/done 只发一次；
//  - approve 支持可选 steps 覆盖（人审编辑步骤生效），批准结果同时落 `.q/plan.json`
//    （与 update_plan 同一份存储），执行阶段读到的就是人审通过的那一份。
import { featureOn } from "../features";
import { createSubmitPlanTool, normalizePlanSteps, PlanError, PlanStore, type PlanDecision, type PlanGate, type PlanPayload } from "../plan";
import { METHODS, type PlanAckResult, type PlanApproveParams, type PlanCancelParams, type PlanReplanParams } from "../../protocol/index";
import type { PlanStep } from "../tools";
import type { RpcDeps, RouteMap } from "./types";

/** 一条等待人审的计划。 */
interface PendingPlan {
  planId: string;
  /** session 侧 turnId（可能为空串：rpc.ts 未把 turnId 透传给 runTurn）。 */
  turnId: string;
  payload: PlanPayload;
  resolve(decision: PlanDecision): void;
}

/**
 * 目标 turn 的定位规则（按序）：
 *  1) turnId 精确匹配（T05 起 rpc.ts 已透传 turnId，session 与 rpc 的 turnId 完全一致）；
 *  2) planId 匹配（客户端也可直接回传 planId，便于幂等重放）。
 * T04 期间的「唯一 pending 兜底」已删除：turnId 对齐后不再需要，避免误命中别的 turn。
 */
function takePending(pending: Map<string, PendingPlan>, target: string): PendingPlan | undefined {
  if (!pending.size) return undefined;
  for (const entry of pending.values()) if (entry.turnId && entry.turnId === target) return entry;
  for (const entry of pending.values()) if (entry.planId === target) return entry;
  return undefined;
}

/**
 * 创建 plan 域路由。
 * plan_mode flag 关闭时：不装闸门、不注册 submit_plan、三个方法统一返回 feature_disabled
 * （rpc.ts 已把 mode=plan 降级为 normal 并回传 warning，这里只保持一致语义）。
 */
export function createPlanRoutes(deps: RpcDeps): RouteMap {
  const store = new PlanStore();
  const pending = new Map<string, PendingPlan>();

  /** 挂起一条计划并把 resolver 交给调用方（session）。 */
  const gate: PlanGate = (turnId: string, plan: PlanPayload) =>
    new Promise<PlanDecision>((resolve) => {
      // 防泄漏：新计划进来时清掉残留（单 turn 语义下不该有第二个，属于兜底）。
      pending.clear();
      pending.set(plan.planId, {
        planId: plan.planId,
        turnId: typeof turnId === "string" ? turnId : "",
        payload: plan,
        resolve: (decision: PlanDecision) => {
          pending.delete(plan.planId);
          resolve(decision);
        },
      });
    });

  const enabled = featureOn(deps.features, "plan_mode");
  if (enabled) {
    deps.setPlanGate(gate);
    // submit_plan 只给主会话（depth=0）：子代理在 plan 阶段本就该只读，不需要交卷能力。
    deps.registerToolSource((depth) => (depth === 0 ? [createSubmitPlanTool()] : []));
  }

  const disabled = (): PlanAckResult => ({ accepted: false, error: "feature_disabled" });

  /** approve 的入参校验：turnId 必填；steps 可带（人审编辑）。 */
  const resolveApprove = async (params: unknown): Promise<PlanAckResult> => {
    const p = (params ?? {}) as PlanApproveParams;
    const target = typeof p.turnId === "string" ? p.turnId.trim() : "";
    if (!target) return { accepted: false, error: "invalid_params" };
    const entry = takePending(pending, target);
    if (!entry) return { accepted: false, error: "plan_not_awaiting" };

    let steps: PlanStep[];
    try {
      // 人审未编辑时沿用模型提交的步骤（parse 一次保证结构合法）。
      steps = normalizePlanSteps(p.steps && p.steps.length ? p.steps : entry.payload.steps);
    } catch (err) {
      const message = err instanceof PlanError ? `${err.code}: ${err.message}` : String((err as Error).message);
      return { accepted: false, error: `invalid_steps: ${message}` };
    }

    // 先落盘再放行：执行阶段（含 update_plan）读到的就是人审通过的计划。
    try {
      await store.write(deps.currentCwd(), steps);
    } catch {
      /* 计划文件写失败不阻塞批准（内存计划仍然生效），由 update_plan 后续补写。 */
    }

    entry.resolve({ action: "approve", steps });
    return { accepted: true };
  };

  const resolveReplan = (params: unknown): PlanAckResult => {
    const p = (params ?? {}) as PlanReplanParams;
    const target = typeof p.turnId === "string" ? p.turnId.trim() : "";
    if (!target) return { accepted: false, error: "invalid_params" };
    const entry = takePending(pending, target);
    if (!entry) return { accepted: false, error: "plan_not_awaiting" };
    const note = typeof p.note === "string" ? p.note.trim() : "";
    entry.resolve(note ? { action: "replan", note } : { action: "replan" });
    return { accepted: true };
  };

  const resolveCancel = (params: unknown): PlanAckResult => {
    const p = (params ?? {}) as PlanCancelParams;
    const target = typeof p.turnId === "string" ? p.turnId.trim() : "";
    if (!target) return { accepted: false, error: "invalid_params" };
    const entry = takePending(pending, target);
    if (!entry) return { accepted: false, error: "plan_not_awaiting" };
    entry.resolve({ action: "cancel" });
    return { accepted: true };
  };

  return {
    [METHODS.PLAN_APPROVE]: async (params) => (enabled ? resolveApprove(params) : disabled()),
    [METHODS.PLAN_REPLAN]: async (params) => (enabled ? resolveReplan(params) : disabled()),
    [METHODS.PLAN_CANCEL]: async (params) => (enabled ? resolveCancel(params) : disabled()),
  };
}
