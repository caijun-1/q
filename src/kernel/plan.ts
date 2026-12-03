// plan-first 内核层（T04）：计划存储 + 步骤归一化 + `submit_plan` 工具。
//
// 三条约定：
//  1) 存储只有一份：直接沿用 `update_plan` 的 `<cwd>/.q/plan.json`（结构同为 `PlanStep[]`），
//     不新建第二份计划文件，避免「工具看到的计划」与「人审批准的计划」打架。
//  2) 契约单源：`PlanPayload` / `PlanDecision` / `PlanGate` 定义在 `./routes/types`（T01），
//     这里只 import 并 re-export，**不重复定义**（裁定 4）。
//  3) `explored` 由内核统计（session 记录本轮真正执行过的只读调用），不采信模型自述，
//     避免模型在未探索时凭空交卷。
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { PlanDecision, PlanGate, PlanPayload } from "./routes/types";
import type { PlanStep, Tool } from "./tools";

export type { PlanDecision, PlanGate, PlanPayload };
export type { PlanStep };

/** 计划文件相对 cwd 的路径（与 `update_plan` 完全一致）。 */
export const PLAN_FILE_RELATIVE = ".q/plan.json";
/** 单次交卷的步骤上限（防模型刷屏，同时限制人审成本）。 */
export const PLAN_MAX_STEPS = 50;
/** 单条步骤的字符上限。 */
export const PLAN_MAX_STEP_CHARS = 500;

const PLAN_STATUSES: ReadonlyArray<PlanStep["status"]> = ["pending", "in_progress", "done"];

/** 计划相关错误（code 直接进 tool_result / 路由 error 字段，便于客户端分流）。 */
export class PlanError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PlanError";
  }
}

/**
 * 把任意输入归一成 `PlanStep[]`。
 * 规则（与 `update_plan` 的 plan 数组语义一致，但在此处补齐上限与默认值）：
 *  - 必须是数组，长度 1..PLAN_MAX_STEPS；
 *  - 每项 `{step: 非空字符串, status?: pending|in_progress|done}`，status 缺省 pending；
 *  - step 超长直接拒绝（不静默截断，避免人审看到被截断的步骤）。
 */
export function normalizePlanSteps(raw: unknown): PlanStep[] {
  if (!Array.isArray(raw)) throw new PlanError("invalid_steps", "steps must be an array");
  if (raw.length === 0) throw new PlanError("invalid_steps", "steps must not be empty");
  if (raw.length > PLAN_MAX_STEPS) {
    throw new PlanError("invalid_steps", `too many steps (${raw.length} > ${PLAN_MAX_STEPS})`);
  }
  return raw.map((item, i) => {
    if (!item || typeof item !== "object") {
      throw new PlanError("invalid_steps", `step ${i} must be an object`);
    }
    const obj = item as Record<string, unknown>;
    const step = String(obj.step ?? "").trim();
    if (!step) throw new PlanError("invalid_steps", `step ${i} is empty`);
    if (step.length > PLAN_MAX_STEP_CHARS) {
      throw new PlanError("invalid_steps", `step ${i} too long (${step.length} > ${PLAN_MAX_STEP_CHARS})`);
    }
    const rawStatus = String(obj.status ?? "pending");
    const status = PLAN_STATUSES.find((s) => s === rawStatus);
    if (!status) throw new PlanError("invalid_steps", `step ${i} invalid status: ${rawStatus}`);
    return { step, status };
  });
}

/** 生成计划 id（`plan_<8hex>`，与 PlanPayload 注释一致）。 */
export function createPlanId(): string {
  return `plan_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
}

/** 计划的纯文本形态（进 tool_result / 批准后的续跑指令，模型与人都能读）。 */
export function formatPlanSteps(steps: PlanStep[]): string {
  if (!steps.length) return "(空计划)";
  return steps.map((s, i) => `${i + 1}. [${s.status}] ${s.step}`).join("\n");
}

/** 计划文件读写（薄封装，只做 IO 与格式校验，不含业务判定）。 */
export class PlanStore {
  constructor(private readonly opts: { filePath?: (cwd: string) => string } = {}) {}

  /** 计划文件绝对路径（默认 `<cwd>/.q/plan.json`）。 */
  filePath(cwd: string): string {
    return this.opts.filePath ? this.opts.filePath(cwd) : path.join(cwd, ".q", "plan.json");
  }

  /** 读取当前计划；文件不存在或内容不可解析时返回空数组（不让坏文件拖垮流程）。 */
  async read(cwd: string): Promise<PlanStep[]> {
    const file = this.filePath(cwd);
    try {
      const text = await fs.promises.readFile(file, "utf8");
      return normalizePlanSteps(JSON.parse(text));
    } catch {
      return [];
    }
  }

  /** 写入计划（整体替换），返回相对 cwd 的路径（观测用）。 */
  async write(cwd: string, steps: PlanStep[]): Promise<string> {
    const plan = normalizePlanSteps(steps);
    const file = this.filePath(cwd);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    // 与 update_plan 完全相同的序列化格式，保证两个写入方彼此可读。
    await fs.promises.writeFile(file, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
    return path.relative(cwd, file).split(path.sep).join("/");
  }
}

/**
 * `submit_plan` 工具：plan 阶段由模型调用，把结构化步骤交给内核做人审。
 *
 * 注意：真正的手续（校验 explored、发 `plan/proposed`、等闸门）由 session 内核完成，
 * 本工具只在「非 plan 模式」被真正执行——此时明确拒绝，避免 normal 模式偷偷产出计划。
 */
export function createSubmitPlanTool(): Tool {
  return {
    name: "submit_plan",
    description:
      "在 plan 模式下提交结构化执行计划供人审（提交前必须先只读探索）。参数 steps 为步骤数组 [{step, status}]，status 取 pending/in_progress/done（缺省 pending）。人审通过后同一轮继续执行。",
    parameters: {
      type: "object",
      properties: {
        steps: {
          type: "array",
          description: `计划步骤（1-${PLAN_MAX_STEPS} 条，每条 ≤${PLAN_MAX_STEP_CHARS} 字）`,
          items: {
            type: "object",
            properties: {
              step: { type: "string", description: "这一步要做什么" },
              status: { type: "string", enum: ["pending", "in_progress", "done"] },
            },
            required: ["step", "status"],
          },
        },
      },
      required: ["steps"],
    },
    async run(args) {
      // 在 plan 模式下 session 会拦截本调用，不会走到这里；走到这里说明模式不对。
      const steps = normalizePlanSteps(args.steps);
      throw new PlanError(
        "plan_mode_required",
        `plan_mode_required: submit_plan 仅在 plan 模式下可用（收到 ${steps.length} 步，请以 mode="plan" 重新发起本轮）`,
      );
    },
  };
}
