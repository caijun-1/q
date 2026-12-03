// 内核接缝契约（T01 单源，只由 T01 写；T02–T05 只读本文件并各自实现 routes/*.ts）。
//
// 目标：`rpc.ts` 改造为注册式接缝后，T02（市场）/T03（技能）/T04（plan）/T05（git）
// 只需要新增自己的 `routes/<域>.ts`，不再修改 `rpc.ts`。为此本文件定义四类扩展点：
//   1) RouteMap           —— 每个域把自己的 RPC 方法注册进来（未知方法仍返回 METHOD_NOT_FOUND）
//   2) ToolSource         —— 按 depth 提供工具（depth>0 为子代理，模块可据此降级）
//   3) PromptSection 提供者 —— 向系统提示词注入段落（id 进 meta.sections，可观测）
//   4) PlanGate / ToolGuard —— 人审闸门与调用守卫（plan 只读、技能白名单等）
import type { Id, McpServerDTO, PlanStepDTO } from "../../protocol/index";
import type { PlanStep, Tool, ToolRuntime } from "../tools";
import type { PluginHost } from "../plugins";
import type { MemoryStore } from "../memory";
import type { FeatureFlags } from "../features";
import type { PromptSection } from "../../prompts/types";

/** 提示词附加段的单源定义在 prompts/types.ts，这里再导出，避免模块两处 import。 */
export type { PromptSection };

/* ---------------- 1) 路由 ---------------- */

/** 路由处理器：同步或异步返回 result；抛错由 rpc.ts 统一转 INTERNAL_ERROR。 */
export type RouteHandler = (params: unknown) => Promise<unknown> | unknown;

/** 一个域导出的全部路由：method → handler。空对象表示该域暂未启用任何方法。 */
export type RouteMap = Record<string, RouteHandler>;

/* ---------------- 2) 工具源 ---------------- */

/** 每个会话创建工具集时被调用；depth>0 为子代理，模块可据此降级或返回空数组。 */
export type ToolSource = (depth: number) => Tool[];

/* ---------------- 3) 提示词段提供者 ---------------- */

/** 每轮装配前被调用；返回 undefined 表示本轮不注入（例如无启用的技能）。 */
export type PromptSectionProvider = () => PromptSection | undefined;

/* ---------------- 4) 计划闸门 / 调用守卫 ---------------- */

/**
 * 模型在 plan 阶段交卷的计划（协议侧 `PlanStepDTO` 与内核 `PlanStep` 结构一致，
 * 因此两边可直接互换，无需转换）。
 */
export interface PlanPayload {
  /** plan_<8hex> */
  planId: string;
  turnId: string;
  mode: "plan";
  steps: PlanStep[];
  /** 只读探索记录，形如 "read_file:src/kernel/session.ts" */
  explored: string[];
  readonly: true;
}

/** 人审结论：批准（可带编辑后的步骤）/ 继续规划 / 取消。 */
export type PlanDecision =
  | { action: "approve"; steps: PlanStep[] }
  | { action: "replan"; note?: string }
  | { action: "cancel" };

/**
 * 计划批准闸门：由 routes/plan.ts 通过 deps.setPlanGate 安装。
 * 缺省（未安装）时 session 视为「立即批准」，保证 normal 模式完全不受影响。
 */
export type PlanGate = (turnId: string, plan: PlanPayload) => Promise<PlanDecision>;

/** 守卫上下文（session 逐次调用工具时提供）。 */
export interface ToolGuardContext {
  cwd: string;
  model: string;
  /**
   * 当前 turn 标识（T12 追加，可选）。
   * 守卫需要「本 turn 内是否已写过某文件」这类轮内状态时靠它做 key；
   * 缺省（undefined）时守卫必须退化为无状态行为，保证老调用方语义不变。
   */
  turnId?: string;
}

/** 守卫结论：allowed=false 时 reason 应使用约定错误码（如 skill_tool_not_allowed）。 */
export interface ToolGuardVerdict {
  allowed: boolean;
  reason?: string;
}

/** 调用守卫：在 Policy 放行之后、真正执行之前生效（技能白名单、plan 只读第二道等）。 */
export type ToolGuard = (
  call: { name: string; args: Record<string, unknown> },
  ctx: ToolGuardContext,
) => ToolGuardVerdict | Promise<ToolGuardVerdict>;

/**
 * 决策前置守卫（T12）：「把 auto 抬成 ask」的唯一干净通道。
 *
 * 为什么需要它：ToolGuard 只能在「已批准」之后拒绝（allowed=false），表达不了
 * 「停下来问用户」；而 Policy 的额外规则是同步的，也拿不到 git 这类异步信息。
 * 因此本守卫在 `PolicyEngine.evaluate()` 之后、`onToolCall` **之前**运行：
 *  - 返回非空字符串 = 这次调用需要人工确认，字符串是给人看的理由（会并入 reasons）；
 *  - 返回 null = 不改变 Policy 结论。
 * 只作用于 `decision === "auto"` 的调用：`deny` 永不被抬成 ask（保持硬拒语义）。
 */
export type PreflightGuard = (
  call: { name: string; args: Record<string, unknown> },
  ctx: ToolGuardContext,
) => Promise<string | null>;

/* ---------------- RpcDeps：模块可用的内核能力（最小暴露面） ---------------- */

/**
 * 只暴露必要能力，禁止模块拿到整个 RpcServer。
 * 模块在自己的 `create<Domain>Routes(deps)` 里完成一切接线
 * （registerToolSource / registerPromptSection / registerToolGuard / setPlanGate）。
 */
export interface RpcDeps {
  /** 数据目录（FUSION_DATA_DIR 或 <cwd>/.fusion-data）。 */
  dataDir(): string;
  /** 最近一次 turn 的 cwd（市场安装占位符 {workspace} 用它），缺省 process.cwd()。 */
  currentCwd(): string;
  respond(id: Id, result: unknown): void;
  respondError(id: Id, code: number, message: string): void;
  notify(method: string, params: unknown): void;
  /** 基础工具运行时（内置 + 插件 + MCP 工具都在这里）。 */
  tools: ToolRuntime;
  plugins: PluginHost;
  memory: MemoryStore;
  features: FeatureFlags;
  /** 重新读取 mcp.json 并重连（会清空旧会话，见风险 R2）。 */
  reloadMcp(): Promise<void>;
  /** MCP server 列表（含连接状态），供 market/list 合并展示。 */
  mcpList(): Promise<McpServerDTO[]>;
  /** 中断指定 turn（plan 闸门等待期间同样生效）。 */
  abortTurn(turnId: string): boolean;
  registerToolSource(src: ToolSource): void;
  registerPromptSection(fn: PromptSectionProvider): void;
  /**
   * 注册调用守卫（T01 扩展点，设计 §3.1 之外的必要补充）：
   * 技能白名单（T03）与 plan 只读第二道（T04）都需要在「不改 session.ts」的前提下
   * 介入工具执行，故以守卫链形式暴露；未注册时 session 行为完全不变。
   */
  registerToolGuard(guard: ToolGuard): void;
  /**
   * 注册「决策前置守卫」（T12）：可在 `onToolCall` 之前把 auto 抬成 ask。
   * 未注册时 policy 结论逐字不变（零影响）。
   */
  registerPreflightGuard(guard: PreflightGuard): void;
  setPlanGate(gate: PlanGate): void;
}

/** 便于模块把协议侧步骤与内核步骤互转（结构一致，仅用于类型收窄）。 */
export function toPlanSteps(steps: PlanStepDTO[]): PlanStep[] {
  return steps.map((s) => ({ step: s.step, status: s.status }));
}
