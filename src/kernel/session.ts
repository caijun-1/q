// Session / Turn 状态机：装配 Prompt → 驱动 Provider 流 → 执行工具 → 回灌结果继续，直到结束。
// M3 起支持多轮工具循环（assistant tool_use ↔ user tool_result），最多 MAX_STEPS 轮。
// P1（T01）：加接缝——状态值 planning/awaiting_approval、mode/toolGuard/extraSections/
// policyExtraRules/planGate 选项与 onPlanProposed 事件。
// P1（T04）：实现 plan-first 状态机本体：
//   planning（只读探索）→ submit_plan 交卷 → awaiting_approval（等闸门）→
//   approve（同一 turnId/messages 续跑，只读解除）/ replan（回到 planning）/ cancel（干净结束）。
//   normal（auto/ask）路径逐字保持不变。
import { randomUUID } from "node:crypto";
import type {
  ApprovalDecision,
  ApprovalPolicy,
  ChatMessage,
  ContentBlock,
  ToolCall,
  ToolResult,
  TurnMode,
  ReasoningEffort,
} from "../protocol/index";
import { assemblePrompt } from "../prompts/assembler";
import type { PromptAssembly, PromptSection, PromptTemplate } from "../prompts/types";
import { DEFAULT_MODEL, MockProvider, type Provider } from "./provider";
import { PolicyEngine, type ExtraPolicyRule, type PolicyDecision } from "./policy";
import { buildToolPreview, createDefaultToolRuntime, type PlanStep, type ToolPreview, type ToolRuntime } from "./tools";
import { createPlanId, formatPlanSteps, normalizePlanSteps } from "./plan";
import type { PlanDecision, PlanGate, PlanPayload, PreflightGuard, ToolGuard } from "./routes/types";

/**
 * 一轮的状态。
 * - `planning` / `awaiting_approval` 为 P1 plan-first 预留（T04 实现状态机）；
 * - 其余态与既有实现一致。
 */
export type TurnState =
  | "idle"
  | "assembling"
  | "streaming"
  | "executing_tools"
  | "planning"
  | "awaiting_approval"
  | "done"
  | "error";

const MAX_STEPS = 24;

/** 允许 replan 的次数上限（超出视为规划失控，按 error 结束，避免无限人机拉锯）。 */
const MAX_REPLANS = 3;
/** 计划阶段被硬禁的工具（写类）。`submit_plan` 由 session 拦截，不在此列。 */
const PLAN_WRITE_TOOLS: ReadonlySet<string> = new Set(["write_file", "apply_patch", "shell"]);
/** 计划阶段一并禁掉的「会产生副作用或放大面」的工具。 */
const PLAN_BLOCKED_TOOLS: ReadonlySet<string> = new Set([...PLAN_WRITE_TOOLS, "spawn_subagent"]);
/** 探索记录上限（进 PlanPayload.explored，避免把提示词/事件撑爆）。 */
const EXPLORED_MAX = 50;
/** 单条探索记录的字符上限。 */
const EXPLORED_ITEM_MAX_CHARS = 120;

/**
 * plan 阶段只读兜底（第一道，Policy 层）：写类工具与 MCP 工具强制 deny，
 * `submit_plan` 明确给 0 分（它不是真实副作用操作，不该被人审策略拦下）。
 * 只在只读阶段生效；approve 之后同一轮解除限制（D3）。
 */
export function createPlanReadonlyRule(isReadOnly: () => boolean): ExtraPolicyRule {  return (call) => {
    if (!isReadOnly()) return undefined;
    if (call.name === "submit_plan") return { score: 0 };
    if (call.name.startsWith("mcp__")) return { deny: true, reasons: ["plan_mcp_disabled"] };
    if (PLAN_BLOCKED_TOOLS.has(call.name)) return { deny: true, reasons: ["plan_mode_readonly"] };
    return undefined;
  };
}

/**
 * 组合本轮守卫（第二道拦截）：plan 只读阶段先拦一遍，再交给外部守卫（技能白名单等）。
 * normal 模式直接返回外部守卫，保证既有行为完全不变。
 */
export function composeTurnGuard(
  base: ToolGuard | undefined,
  mode: TurnMode,
  isReadOnly: () => boolean,
): ToolGuard | undefined {
  if (mode !== "plan") return base;
  return async (call, ctx) => {
    if (isReadOnly()) {
      if (call.name.startsWith("mcp__")) {
        return { allowed: false, reason: "plan_mcp_disabled (计划阶段禁用 MCP 工具)" };
      }
      if (PLAN_BLOCKED_TOOLS.has(call.name)) {
        return { allowed: false, reason: `plan_mode_readonly (${call.name} 在计划阶段不可用)` };
      }
    }
    return base ? base(call, ctx) : { allowed: true };
  };
}

/** 把一次调用压成一条探索记录，形如 `read_file:src/kernel/session.ts`。 */
function describeExploration(call: ToolCall): string | undefined {
  const args = (call.args ?? {}) as Record<string, unknown>;
  const raw =
    typeof args.path === "string"
      ? args.path
      : typeof args.query === "string"
        ? args.query
        : typeof args.command === "string"
          ? args.command
          : "";
  const target = raw.trim().replace(/\s+/g, " ").slice(0, EXPLORED_ITEM_MAX_CHARS);
  return target ? `${call.name}:${target}` : call.name;
}

/**
 * 等待人审结论，并与中断信号竞速：abort 时按 cancel 处理
 * （否则 plan 闸门挂起会让 turn 永远不结束，abort 形同失效）。
 */
function awaitPlanDecision(promise: Promise<PlanDecision>, signal?: AbortSignal): Promise<PlanDecision> {
  const cancelled: PlanDecision = { action: "cancel" };
  if (!signal) return promise.catch(() => cancelled);
  if (signal.aborted) return Promise.resolve(cancelled);
  return new Promise<PlanDecision>((resolve) => {
    const onAbort = () => settle(cancelled);
    const settle = (decision: PlanDecision) => {
      signal.removeEventListener("abort", onAbort);
      resolve(decision);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(settle, () => settle(cancelled));
  });
}

/** 一次 `submit_plan` 交卷的处理结果。 */
type PlanOutcome =
  | { kind: "rejected"; accepted: false; message: string }
  | { kind: "approved"; accepted: true; message: string; followUp: ChatMessage }
  | { kind: "replan"; accepted: true; message: string; followUp: ChatMessage }
  | { kind: "cancel"; accepted: false; message: string };

/** 一轮的 token 用量与耗时汇总，供客户端展示「花了多少、用了多久」。 */
export interface TurnStats {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  elapsedMs: number;
  steps: number;
  /** Provider 名称；用于区分缓存 token 是否已包含在 inputTokens 里（Anthropic 不包含）。 */
  provider?: string;
}

export interface TurnEvents {
  onDelta(text: string): void;
  /** 推理模型的思考片段（可选），用于在等待首个答案时提示「正在思考」。 */
  onThinking?(text: string): void;
  onToolCall(
    callId: string,
    name: string,
    args: Record<string, unknown>,
    decision: ApprovalDecision,
    risk?: PolicyDecision,
    preview?: ToolPreview,
  ): void;
  /** ask 级调用的人审回路；未提供时按拒绝处理。 */
  onApprovalRequired?(call: ToolCall, info: PolicyDecision): Promise<boolean>;
  onToolResult(result: ToolResult): void;
  /**
   * plan 阶段模型交卷（P1 接缝）：T04 在此把 PlanPayload 转成 `plan/proposed` 通知，
   * 随后经 PlanGate 等待人审。
   */
  onPlanProposed?(plan: PlanPayload): void;
  onDone(stopReason: string, finalText: string, stats?: TurnStats): void;
  onError(message: string): void;
}

export interface TurnOptions {
  input: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  approvalPolicy?: ApprovalPolicy;
  /** 工作目录（用于环境上下文与 git 状态），缺省 process.cwd()。 */
  cwd?: string;
  /** 持久指令，装配时追加到系统提示词。 */
  persistentInstructions?: string;
  /** 指定提示词模板（M5 服务端下发）；缺省按模型选内嵌变体。 */
  template?: PromptTemplate;
  /** 提示词来源元数据，仅用于观测。 */
  promptSource?: PromptAssembly["meta"]["promptSource"];
  /** 命中长期记忆的条目（注入系统提示词）。 */
  memory?: string[];
  /** 历史对话（用于多轮上下文；由客户端在每轮携带）。 */
  history?: ChatMessage[];
  /** 取消信号（停止生成）。 */
  signal?: AbortSignal;

  /* ---------------- P1 接缝（默认不改变既有行为） ---------------- */

  /** 执行模式；`plan` 的只读裁剪与状态机由 T04 实现，本层仅透传。 */
  mode?: TurnMode;
  /** 提示词附加段（技能清单 / plan 指令），逐段追加并记入 meta.sections。 */
  extraSections?: PromptSection[];
  /** 额外风险规则（plan 只读兜底），注入 PolicyEngine。 */
  policyExtraRules?: ExtraPolicyRule[];
  /** 调用守卫（技能白名单等）：Policy 放行后、执行前生效；缺省无守卫。 */
  toolGuard?: ToolGuard;
  /**
   * 决策前置守卫（T12）：在 Policy 评估之后、`onToolCall` 之前运行，
   * 返回非空字符串即把本次 `auto` 抬成 `ask`（`deny` 永不被抬升）。缺省无守卫。
   */
  preflightGuard?: PreflightGuard;
  /** 计划批准闸门；缺省视为立即批准（normal 模式不受影响）。 */
  planGate?: PlanGate;
  /**
   * 本轮 turnId（rpc 侧生成的那个）。目前 rpc.ts 未透传本字段，plan 事件与闸门对账
   * 因此使用内核自生成 id，并由 routes/plan.ts 做「唯一 pending」兜底（见该文件注释）。
   */
  turnId?: string;
}

export class Session {
  readonly id: string;
  state: TurnState = "idle";
  /** 最近一次装配结果，供 debug / 测试内省。 */
  lastAssembly?: PromptAssembly;
  /** 最近一次交给模型/人审的计划（plan 模式内省用）。 */
  pendingPlan?: PlanPayload;
  private provider: Provider;
  private tools: ToolRuntime;

  /** 当前 Provider 名称（供 status 展示）。 */
  get providerName(): string {
    return this.provider.name;
  }
  get toolRuntime(): ToolRuntime {
    return this.tools;
  }

  constructor(provider?: Provider, tools?: ToolRuntime, id?: string) {
    this.provider = provider ?? new MockProvider();
    this.tools = tools ?? createDefaultToolRuntime();
    this.id = id ?? `sess_${Math.random().toString(36).slice(2, 10)}`;
  }

  async runTurn(opts: TurnOptions, ev: TurnEvents): Promise<void> {
    const model = opts.model ?? DEFAULT_MODEL;
    const policy: ApprovalPolicy = opts.approvalPolicy ?? "auto";
    const cwd = opts.cwd ?? process.cwd();
    const mode: TurnMode = opts.mode === "plan" ? "plan" : "normal";
    /** 本轮 turnId：plan 事件与闸门对账都用它（同一轮全程不变，D3）。 */
    const turnId = (opts.turnId ?? "").trim() || `turn_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
    /** plan 只读阶段开关：approve 之后置 false，同一轮即可写。 */
    let readOnly = mode === "plan";
    /** 本轮真正执行成功的只读探索记录（内核统计，不采信模型自述）。 */
    const explored: string[] = [];
    let replans = 0;
    // P1 接缝：额外规则默认空数组 → 与既有决策完全一致；plan 模式追加只读兜底（第一道）。
    const extraRules: ExtraPolicyRule[] = [...(opts.policyExtraRules ?? [])];
    if (mode === "plan") extraRules.push(createPlanReadonlyRule(() => readOnly));
    const policyEngine = new PolicyEngine(policy, extraRules.length ? { extraRules } : {});
    // plan 模式在外部守卫之外再套一层只读拦截（第二道）；normal 模式原样透传。
    const toolGuard = composeTurnGuard(opts.toolGuard, mode, () => readOnly);
    const toolList = this.tools.list();
    let finalText = "";
    // 用量与耗时：跨多轮工具循环累加，结束时一次性回传客户端。
    const startedAt = Date.now();
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let stepsUsed = 0;
    const finish = (stopReason: string) => {
      ev.onDone(stopReason, finalText, {
        ...usage,
        elapsedMs: Date.now() - startedAt,
        steps: stepsUsed,
        provider: this.provider.name,
      });
    };

    try {
      this.state = "assembling";
      const assembly = assemblePrompt({
        input: opts.input,
        model,
        tools: toolList,
        cwd,
        persistentInstructions: opts.persistentInstructions,
        template: opts.template,
        memory: opts.memory,
        promptSource: opts.promptSource,
        extraSections: opts.extraSections,
      });
      this.lastAssembly = assembly;
      const messages: ChatMessage[] = [...assembly.messages];
      // 在 system 与当前用户输入之间插入历史对话，形成多轮上下文。
      if (opts.history?.length) messages.splice(1, 0, ...opts.history);
      // 把逐轮变化的环境快照/记忆拼到当前输入消息前：
      // user 消息本来每轮就是新鲜的，多这一小段不影响 [system + 历史] 这条稳定缓存前缀。
      if (assembly.volatileContext) {
        const tail = messages[messages.length - 1];
        const base = typeof tail.content === "string" ? tail.content : "";
        tail.content = `${assembly.volatileContext}\n\n${base}`;
      }

      let stopReason = "end_turn";
      let emptyRetried = false;
      let effectiveEffort = opts.reasoningEffort;
      for (let step = 0; step < MAX_STEPS; step++) {
        if (opts.signal?.aborted) {
          this.state = "done";
          finish("cancelled");
          return;
        }
        // 每轮重新取工具列表：tool_search 可能在上一轮动态注册了 MCP 工具。
        const activeTools = this.tools.list();
        // 1) 流式请求模型，收集本轮文本与工具调用。
        this.state = mode === "plan" && readOnly ? "planning" : "streaming";
        stepsUsed++;
        let stepText = "";
        const calls: ToolCall[] = [];
        for await (const e of this.provider.streamTurn({
          model,
          messages,
          tools: activeTools,
          reasoningEffort: effectiveEffort,
          signal: opts.signal,
        })) {
          if (e.type === "delta") {
            stepText += e.text;
            finalText += e.text;
            ev.onDelta(e.text);
          } else if (e.type === "tool_call") {
            calls.push(e.call);
          } else if (e.type === "thinking") {
            ev.onThinking?.(e.text);
          } else if (e.type === "usage") {
            usage.inputTokens += e.usage.inputTokens || 0;
            usage.outputTokens += e.usage.outputTokens || 0;
            usage.cacheReadTokens += e.usage.cacheReadTokens || 0;
            usage.cacheWriteTokens += e.usage.cacheWriteTokens || 0;
          } else if (e.type === "done") {
            stopReason = e.stopReason;
          }
        }

        // 流被取消：保留已生成内容并按「已取消」结束。
        if (opts.signal?.aborted) {
          this.state = "done";
          finish("cancelled");
          return;
        }

        // 2) 无工具调用 → 检查是否因思考占满输出导致空回复，若是则降级思考强度自动自愈重试 1 次。
        if (calls.length === 0) {
          if (!finalText.trim() && !emptyRetried && step < MAX_STEPS - 1 && this.provider.name !== "mock") {
            emptyRetried = true;
            effectiveEffort = "low";
            messages.push({
              role: "user",
              content:
                stopReason === "length"
                  ? "思考过程占满了输出长度，请跳过思考直接输出完整最终结果，不要再调用工具。"
                  : "请直接给出完整最终回答，不要返回空内容，也不要再调用工具。",
            });
            continue;
          }
          this.state = "done";
          finish(stopReason);
          return;
        }

        // 3) 记录 assistant 消息（文本 + tool_use 块），再执行工具。
        const assistantBlocks: ContentBlock[] = [];
        if (stepText) assistantBlocks.push({ type: "text", text: stepText });
        for (const call of calls) {
          assistantBlocks.push({ type: "tool_use", id: call.id, name: call.name, input: call.args });
        }
        messages.push({ role: "assistant", content: assistantBlocks });

        // 4) 按策略执行工具，收集 tool_result 块。
        const resultBlocks: ContentBlock[] = [];
        let followUp: ChatMessage | undefined;
        let planCancelled = false;
        for (const call of calls) {
          // plan-first：submit_plan 不是真实工具执行，而是「交卷 → 人审 → 续跑」握手。
          // 必须在 Policy 之前拦截，否则会被人审策略当成普通工具再问一次。
          if (mode === "plan" && call.name === "submit_plan") {
            ev.onToolCall(call.id, call.name, call.args, "auto", {
              decision: "auto",
              risk: "low",
              score: 0,
              reasons: ["plan_handshake"],
            });
            const outcome = await this.proposePlan(call, { turnId, explored, planGate: opts.planGate, signal: opts.signal, ev });
            ev.onToolResult({ id: call.id, name: call.name, ok: outcome.accepted, content: outcome.message });
            resultBlocks.push({
              type: "tool_result",
              toolUseId: call.id,
              content: outcome.message,
              isError: !outcome.accepted,
            });
            if (outcome.kind === "approved") {
              readOnly = false; // D3：批准后同一轮解除只读，直接进入执行
              followUp = outcome.followUp;
            } else if (outcome.kind === "replan") {
              replans++;
              if (replans > MAX_REPLANS) {
                // 推送已产生的 tool_result 后再结束，避免消息序列不完整。
                messages.push({ role: "tool", content: resultBlocks });
                this.state = "error";
                ev.onError(`plan replan 次数超过上限（${MAX_REPLANS}）`);
                return;
              }
              followUp = outcome.followUp;
            } else if (outcome.kind === "cancel") {
              planCancelled = true;
              break;
            }
            continue;
          }

          const evaluated = policyEngine.evaluate(call, { cwd });
          // T12：决策前置守卫（dirty worktree 等）。位置严格在 `onToolCall` 之前——
          // 这样客户端首帧就渲染成「待批准」，不会先渲染「自动」再突变，避免视觉抖动。
          // 只抬 auto → ask：Policy 判 deny 的调用不允许被守卫「降级」成人审放行。
          let info: PolicyDecision = evaluated;
          let escalation: string | undefined;
          if (info.decision === "auto" && opts.preflightGuard) {
            let reason: string | null = null;
            try {
              reason = await opts.preflightGuard(call, { cwd, model, turnId });
            } catch (err) {
              // 守卫自身故障不能退化成「静默放行」：按需要人确认处理，并把错误原文给人看。
              reason = `preflight_guard_error: ${(err as Error).message}`;
            }
            if (reason) {
              escalation = reason;
              // 换成可写副本：evaluate 的返回可能是冻结对象/被复用，直接改会传染调用方。
              info = { ...info, decision: "ask", reasons: [...(info.reasons ?? []), reason] };
            }
          }
          // 审批前计算变更预览（写入 diff / 待执行命令），失败不影响执行流程。
          let preview: ToolPreview | undefined;
          try {
            preview = await buildToolPreview(call, { cwd, model });
          } catch {
            preview = undefined;
          }
          ev.onToolCall(call.id, call.name, call.args, info.decision, info, preview);

          let approved = true;
          if (info.decision === "deny") {
            approved = false;
          } else if (info.decision === "ask") {
            approved = ev.onApprovalRequired ? await ev.onApprovalRequired(call, info) : false;
          }

          // P1 接缝：守卫链（技能白名单 + plan 只读第二道等）。未注册守卫时行为与既有实现一致。
          // T12：额外带上 turnId，供轮内状态类守卫使用。
          // 注意 dirty worktree 不在这里——它要「问人」而不是「拒绝」，走上面的 preflight。
          let guardReason: string | undefined;
          if (approved && toolGuard) {
            try {
              const verdict = await toolGuard(call, { cwd, model, turnId });
              if (verdict && verdict.allowed === false) {
                approved = false;
                guardReason = verdict.reason ?? "denied_by_guard";
              }
            } catch (err) {
              approved = false;
              guardReason = `guard_error: ${(err as Error).message}`;
            }
          }

          let result: ToolResult;
          if (approved) {
            this.state = "executing_tools";
            result = await this.tools.execute(call, { cwd, model });
            // plan 只读阶段：成功执行的调用计入探索记录（交卷时要求非空）。
            if (readOnly && result.ok && call.name !== "submit_plan") {
              const entry = describeExploration(call);
              if (entry && explored.length < EXPLORED_MAX && !explored.includes(entry)) explored.push(entry);
            }
          } else {
            result = {
              id: call.id,
              name: call.name,
              ok: false,
              content: guardReason
                ? `guard denied: ${guardReason}`
                : info.decision === "deny"
                  ? "denied by policy"
                  : escalation
                    ? `approval rejected: ${escalation}`
                    : "approval rejected",
            };
          }
          ev.onToolResult(result);
          resultBlocks.push({
            type: "tool_result",
            toolUseId: call.id,
            content: result.content,
            isError: !result.ok,
          });
        }
        messages.push({ role: "tool", content: resultBlocks });
        // cancel：本轮干净结束（stopReason=cancelled），不再请求模型。
        if (planCancelled) {
          this.state = "done";
          finish("cancelled");
          return;
        }        // approve / replan 的后续指令以 user 消息回灌，模型在同一 turnId 内继续。
        if (followUp) messages.push(followUp);
      }

      this.state = "error";
      ev.onError(`超过最大工具循环轮数（${MAX_STEPS}）`);
    } catch (err) {
      if (opts.signal?.aborted) {
        this.state = "done";
        finish("cancelled");
        return;
      }
      this.state = "error";
      ev.onError((err as Error).message);
    }
  }

  /**
   * 处理一次 `submit_plan` 交卷：
   *  1) 校验步骤结构（`normalizePlanSteps`）；
   *  2) 无探索记录 → 拒绝交卷（防止模型凭空给计划）；
   *  3) 发 `onPlanProposed`（rpc 转 `plan/proposed` 通知）并进入 awaiting_approval；
   *  4) 等闸门结论；abort 与「未安装闸门」都按既定语义处理。
   */
  private async proposePlan(
    call: ToolCall,
    ctx: {
      turnId: string;
      explored: string[];
      planGate?: PlanGate;
      signal?: AbortSignal;
      ev: TurnEvents;
    },
  ): Promise<PlanOutcome> {
    let steps: PlanStep[];
    try {
      steps = normalizePlanSteps((call.args ?? {}).steps);
    } catch (err) {
      return { kind: "rejected", accepted: false, message: `submit_plan_invalid: ${(err as Error).message}` };
    }
    if (!ctx.explored.length) {
      return {
        kind: "rejected",
        accepted: false,
        message:
          "submit_plan_rejected: no_exploration（计划阶段必须先用只读工具探索代码，再提交计划；当前探索记录为空）",
      };
    }

    const payload: PlanPayload = {
      planId: createPlanId(),
      turnId: ctx.turnId,
      mode: "plan",
      steps,
      explored: [...ctx.explored],
      readonly: true,
    };
    this.pendingPlan = payload;
    ctx.ev.onPlanProposed?.(payload);

    this.state = "awaiting_approval";
    // 未安装闸门时视为立即批准（与 T01 契约一致），normal 模式不会被影响。
    const decision = await awaitPlanDecision(
      ctx.planGate ? ctx.planGate(ctx.turnId, payload) : Promise.resolve({ action: "approve", steps }),
      ctx.signal,
    );

    if (decision.action === "cancel") {
      return { kind: "cancel", accepted: false, message: "plan cancelled by user" };
    }
    if (decision.action === "replan") {
      const note = decision.note?.trim();
      return {
        kind: "replan",
        accepted: true,
        message: `plan replan requested${note ? `: ${note}` : ""}`,
        followUp: {
          role: "user",
          content: `[replan] ${note || "请调整计划"}：继续保持只读探索，然后再次调用 submit_plan 提交修订后的计划（原计划已退回）。`,
        },
      };
    }

    // 人审可能编辑步骤（增/删/改序）：以闸门回传的为准，缺省沿用模型提交的。
    const finalSteps = Array.isArray(decision.steps) && decision.steps.length ? decision.steps : steps;
    this.pendingPlan = { ...payload, steps: finalSteps };
    this.state = "streaming";
    return {
      kind: "approved",
      accepted: true,
      message: `plan approved: ${finalSteps.length} steps\n${formatPlanSteps(finalSteps)}`,
      followUp: {
        role: "user",
        content: `计划已批准（${finalSteps.length} 步），现在可以写文件并按步骤执行：\n${formatPlanSteps(finalSteps)}`,
      },
    };
  }
}
