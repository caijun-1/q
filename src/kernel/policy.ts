// Policy & Approval（M4）：基于规则的风险分类器（GuardianV2 思路的精简版）。
// 输入工具调用与工作目录，输出审批决策（auto / ask / deny）、风险级别与理由。
// E10：注入式模型打分（规则分为安全下限，只升不降）+ 可选云端复核审计，默认不改行为。
import path from "node:path";
import type { ApprovalDecision, ApprovalPolicy, ToolCall } from "../protocol/index";

export type RiskLevel = "low" | "medium" | "high";

export interface PolicyDecision {
  decision: ApprovalDecision;
  risk: RiskLevel;
  score: number;
  reasons: string[];
}

export interface PolicyContext {
  cwd: string;
  /** 可选会话标识，仅用于云端复核 payload。 */
  sessionId?: string;
}

/* ---------------- E10：模型打分（注入式，默认不改行为） ---------------- */

export interface ModelScoreResult {
  score: number;
  reasons?: string[];
}

export type ModelScorer = (
  call: Pick<ToolCall, "name" | "args">,
  ctx: PolicyContext,
) => ModelScoreResult | Promise<ModelScoreResult>;

/* ---------------- E10：云端复核审计（可选，默认关） ---------------- */

/** 上报白名单：严禁携带文件内容、命令全文、args 原文。 */
export interface CloudReviewPayload {
  toolName: string;
  risk: RiskLevel;
  score: number;
  decision: ApprovalDecision;
  pathBasename?: string;
  sessionId?: string;
}

export interface CloudReviewResult {
  decision?: ApprovalDecision;
  reasons?: string[];
}

export interface CloudReviewHook {
  review(input: CloudReviewPayload): Promise<CloudReviewResult>;
}

/* ---------------- P1 接缝：外部注入的额外风险规则 ---------------- */

/**
 * 一条额外规则的结果：
 *  - `score`  与规则分取 max（只升不降），用于把某类调用抬到更高风险档；
 *  - `deny`   为 true 时强制 deny（不受 approvalPolicy 影响），用于 plan 阶段只读兜底；
 *  - `reasons` 追加到决策理由，供 `turn/tool_call` 观测（例如 `plan_mode_readonly`）。
 */
export interface ExtraPolicyRuleResult {
  score?: number;
  deny?: boolean;
  reasons?: string[];
}

/** 额外规则：在 computeRule 之后生效；返回 undefined 表示本条不适用。 */
export type ExtraPolicyRule = (
  call: Pick<ToolCall, "name" | "args">,
  ctx: PolicyContext,
) => ExtraPolicyRuleResult | undefined;

export interface PolicyEngineOptions {
  scorer?: ModelScorer;
  cloudReview?: CloudReviewHook;
  /** 会话标识，注入到云端复核 payload。 */
  sessionId?: string;
  /** 异步模型打分超时（毫秒），默认 1000。 */
  scorerTimeoutMs?: number;
  /** 云端复核超时（毫秒），默认 2000。 */
  reviewTimeoutMs?: number;
  /**
   * 额外风险规则（P1 接缝，默认空 = 行为不变）。
   * 在规则打分之后取 max，并可强制 deny；任何一条规则抛错按「不适用」忽略。
   */
  extraRules?: ExtraPolicyRule[];
}

/** evaluateAsync 的返回：本地决策 + 可选复核建议。 */
export interface AsyncPolicyDecision extends PolicyDecision {
  review?: CloudReviewResult;
}

interface CommandRule {
  re: RegExp;
  label: string;
}

const HIGH_RISK_COMMANDS: CommandRule[] = [
  { re: /\brm\s+-[a-z]*r[a-z]*f|\brm\s+-[a-z]*f[a-z]*r/i, label: "递归强制删除" },
  { re: /\brmdir\s+\/s/i, label: "递归删除目录" },
  { re: /\bdel\s+\/[fsq]/i, label: "强制删除文件" },
  { re: /\bformat\s+[a-z]:/i, label: "格式化磁盘" },
  { re: /\bmkfs\b/i, label: "创建文件系统" },
  { re: /\bshutdown\b|\breboot\b/i, label: "关机/重启" },
  { re: /\breg\s+delete\b/i, label: "删除注册表" },
  { re: /(curl|wget)[^|]*\|\s*(sh|bash|powershell)/i, label: "远程脚本直接执行" },
];

/** 决策严重度：复核建议只能往更高档升。 */
const DECISION_RANK: Record<ApprovalDecision, number> = { auto: 0, ask: 1, deny: 2 };

/** 补丁文件指令行，例如 `*** Delete File: ../../important.txt`。 */
const PATCH_FILE_LINE_RE = /^\*\*\* (Add|Update|Delete) File:\s*(.+)$/;

interface PatchDirective {
  kind: "Add" | "Update" | "Delete";
  file: string;
}

/** 逐行提取补丁中的文件指令；语法错误由工具层拒绝，这里只做宽容解析。 */
function parsePatchDirectives(patch: string): PatchDirective[] {
  const directives: PatchDirective[] = [];
  for (const line of patch.split(/\r?\n/)) {
    const match = PATCH_FILE_LINE_RE.exec(line);
    if (!match) continue;
    const file = match[2].trim();
    if (!file) continue;
    directives.push({ kind: match[1] as PatchDirective["kind"], file });
  }
  return directives;
}

/** 白名单 + 脱敏：只保留工具名、风险、分数、决策、路径 basename、可选 sessionId。 */
function buildCloudReviewPayload(
  call: Pick<ToolCall, "name" | "args">,
  decision: PolicyDecision,
  ctx: PolicyContext,
): CloudReviewPayload {
  const payload: CloudReviewPayload = {
    toolName: call.name,
    risk: decision.risk,
    score: decision.score,
    decision: decision.decision,
  };
  const rawPath = typeof call.args?.path === "string" ? call.args.path : "";
  if (rawPath) {
    // path.basename 后再次切分，确保任何平台都不残留目录分隔符。
    const basename = path.basename(rawPath).split(/[\\/]/).pop() ?? "";
    if (basename) payload.pathBasename = basename;
  }
  if (ctx.sessionId) payload.sessionId = ctx.sessionId;
  return payload;
}

export class PolicyEngine {
  private options: PolicyEngineOptions;

  constructor(private mode: ApprovalPolicy = "auto", options: PolicyEngineOptions = {}) {
    this.options = options;
  }

  /**
   * 同步评估：模型打分仅接受同步返回；异步 scorer 在同步路径按 fail-safe 忽略。
   * 云端复核为 ask/deny 时 fire-and-forget，不阻塞本地决策。
   */
  evaluate(call: Pick<ToolCall, "name" | "args">, ctx: PolicyContext): PolicyDecision {
    const model = this.resolveModelScoreSync(call, ctx);
    const decision = this.computeLocal(call, ctx, model);
    this.fireCloudReview(call, decision, ctx);
    return decision;
  }

  /**
   * 异步评估：等待模型打分与云端复核；复核建议只能升档不能降档。
   * 打分/复核失败均 fail-safe/fail-open，退回本地决策，不抛错。
   */
  async evaluateAsync(call: Pick<ToolCall, "name" | "args">, ctx: PolicyContext): Promise<AsyncPolicyDecision> {
    const model = await this.resolveModelScoreAsync(call, ctx);
    const decision = this.computeLocal(call, ctx, model);
    const review = await this.runCloudReview(call, decision, ctx);
    if (review?.decision && DECISION_RANK[review.decision] > DECISION_RANK[decision.decision]) {
      const raised = review.decision;
      decision.score = Math.max(decision.score, raised === "deny" ? 70 : 30);
      decision.risk = decision.score >= 70 ? "high" : decision.score >= 30 ? "medium" : "low";
      decision.decision = raised;
    }
    if (review?.reasons?.length) {
      for (const r of review.reasons) decision.reasons.push(`cloud_review: ${r}`);
    }
    return review ? { ...decision, review } : { ...decision };
  }

  /** 规则分 + 模型分合成（规则分为安全下限，max 保证只升不降）。 */
  private computeLocal(
    call: Pick<ToolCall, "name" | "args">,
    ctx: PolicyContext,
    model?: ModelScoreResult,
  ): PolicyDecision {
    if (this.mode === "deny") {
      return { decision: "deny", risk: "high", score: 100, reasons: ["approvalPolicy=deny"] };
    }

    const { score: ruleScore, reasons } = this.computeRule(call, ctx);
    let score = ruleScore;
    if (model && Number.isFinite(model.score)) {
      score = Math.max(ruleScore, model.score);
      reasons.push(`model_score=${model.score}`);
      if (model.reasons?.length) {
        for (const r of model.reasons) reasons.push(`model: ${r}`);
      }
    }

    // P1 接缝：额外规则只升不降，可强制 deny；单条规则抛错不影响其它规则。
    let forcedDeny = false;
    for (const rule of this.options.extraRules ?? []) {
      let result: ExtraPolicyRuleResult | undefined;
      try {
        result = rule(call, ctx);
      } catch {
        result = undefined;
      }
      if (!result) continue;
      if (typeof result.score === "number" && Number.isFinite(result.score)) {
        score = Math.max(score, result.score);
      }
      if (result.deny) forcedDeny = true;
      if (result.reasons?.length) {
        for (const r of result.reasons) reasons.push(r);
      }
    }

    const risk: RiskLevel = score >= 70 ? "high" : score >= 30 ? "medium" : "low";
    let decision: ApprovalDecision;
    if (this.mode === "full") {
      // 完全访问：不经审批直接放行（plan 只读等硬拒绝仍由 forcedDeny 兜底）。
      decision = "auto";
    } else if (risk === "high") {
      decision = "deny";
    } else if (this.mode === "auto") {
      decision = "auto";
    } else if (this.mode === "ask") {
      decision = risk === "low" ? "auto" : "ask";
    } else {
      decision = "deny";
    }

    // MCP 外部工具即使用户选择 auto，也默认要求显式审批（完全访问除外）。
    const isMcp = call.name.startsWith("mcp__");
    if (isMcp && decision === "auto" && this.mode !== "full") decision = "ask";

    // 额外规则的硬拒绝优先级最高（例如 plan 阶段写类工具）。
    if (forcedDeny) decision = "deny";

    return { decision, risk, score, reasons };
  }

  /** 纯规则打分，与旧版完全一致（含新增工具 case）。 */
  private computeRule(
    call: Pick<ToolCall, "name" | "args">,
    ctx: PolicyContext,
  ): { score: number; reasons: string[] } {
    let score = 30;
    const reasons: string[] = [];
    const isMcp = call.name.startsWith("mcp__");

    switch (call.name) {
      case "echo":
        score = 0;
        break;
      case "tool_search":
        score = 5;
        reasons.push("搜索工具");
        break;
      case "list_files":
        score = 5;
        break;
      case "update_plan":
        score = 5;
        reasons.push("更新计划");
        break;
      case "code_mode":
        score = 40;
        reasons.push("沙箱内执行代码");
        break;
      /* ---- T05：载入技能指令只是读取本地 SKILL.md，与 read_file 同级 ---- */
      case "skill_use":
        score = 10;
        reasons.push("载入技能指令");
        break;
      case "read_file":
        score = 10;
        reasons.push("读取文件");
        break;
      case "remember":
        score = 10;
        reasons.push("写入长期记忆");
        break;
      case "spawn_subagent":
        score = 40;
        reasons.push("委派子代理");
        break;
      case "web_search":
        score = 35;
        reasons.push("网络外发");
        break;
      /* ---- T05：git 三工具（只读两个按低风险，提交与写文件同级偏上） ---- */
      case "git_status":
        score = 5;
        reasons.push("查看 git 状态");
        break;
      case "git_diff":
        score = 10;
        reasons.push("查看 git 差异");
        break;
      case "git_commit":
        score = 50;
        reasons.push("创建 git 提交");
        break;
      case "write_file":
      case "apply_patch":
        score = 45;
        reasons.push("写入文件");
        break;
      case "shell": {
        score = 60;
        reasons.push("执行 shell 命令");
        const command = String(call.args?.command ?? "");
        for (const rule of HIGH_RISK_COMMANDS) {
          if (rule.re.test(command)) {
            score = 95;
            reasons.push(rule.label);
            break;
          }
        }
        break;
      }
      default:
        // 外部 MCP 工具默认按更高风险处理（蓝图 §13 M6：MCP 工具默认 ask/deny）。
        score = isMcp ? 55 : 50;
        reasons.push(isMcp ? "外部 MCP 工具" : "未注册工具");
    }

    // 路径越界检测（读/写类工具）。
    const rawPath = typeof call.args?.path === "string" ? call.args.path : "";
    if (rawPath) {
      const resolved = path.resolve(ctx.cwd, rawPath);
      const inside = resolved === ctx.cwd || resolved.startsWith(ctx.cwd + path.sep);
      if (!inside) {
        score = Math.max(score, 90);
        reasons.push("目标路径位于工作目录之外");
      }
      if (rawPath.includes("..")) {
        score = Math.max(score, 85);
        reasons.push("路径包含 ..");
      }
    }

    // apply_patch 的路径藏在 args.patch 内，需逐条解析补丁指令做纵深防御。
    // 放在 computeRule 中，evaluate 与 evaluateAsync 共用同一套判定。
    if (call.name === "apply_patch") {
      try {
        const directives = parsePatchDirectives(String(call.args?.patch ?? ""));
        const deletes = directives.filter((d) => d.kind === "Delete").length;
        if (directives.length > 0) {
          reasons.push(`patch: ${directives.length} files, ${deletes} deletes`);
        }
        // 删除比写入更危险；批量改动也升档（单文件 Add/Update 维持 45）。
        if (deletes > 0) score = Math.max(score, 60);
        if (directives.length >= 3) score = Math.max(score, 55);
        for (const d of directives) {
          const resolved = path.resolve(ctx.cwd, d.file);
          const inside = resolved === ctx.cwd || resolved.startsWith(ctx.cwd + path.sep);
          if (!inside) {
            score = Math.max(score, 90);
            reasons.push("补丁目标路径越界");
          }
          if (d.file.includes("..")) {
            score = Math.max(score, 85);
            reasons.push("补丁路径包含 ..");
          }
        }
      } catch {
        // 解析失败不抛错，退回基础 45 分（坏补丁由工具层拒绝）。
      }
    }

    return { score, reasons };
  }

  /** 同步路径只接受同步打分结果；Promise 一律忽略（fail-safe）。 */
  private resolveModelScoreSync(
    call: Pick<ToolCall, "name" | "args">,
    ctx: PolicyContext,
  ): ModelScoreResult | undefined {
    const scorer = this.options.scorer;
    if (!scorer) return undefined;
    try {
      const result = scorer(call, ctx);
      if (result && typeof result === "object" && !("then" in result)) {
        return result as ModelScoreResult;
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /** 异步路径等待打分，带超时；任何失败退回规则分（fail-safe）。 */
  private async resolveModelScoreAsync(
    call: Pick<ToolCall, "name" | "args">,
    ctx: PolicyContext,
  ): Promise<ModelScoreResult | undefined> {
    const scorer = this.options.scorer;
    if (!scorer) return undefined;
    const timeoutMs = this.options.scorerTimeoutMs ?? 1000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => scorer(call, ctx)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("scorer timeout")), timeoutMs);
        }),
      ]);
      return result && typeof result === "object" ? (result as ModelScoreResult) : undefined;
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** ask/deny 时触发云端复核审计，fire-and-forget 并吞掉所有错误。 */
  private fireCloudReview(
    call: Pick<ToolCall, "name" | "args">,
    decision: PolicyDecision,
    ctx: PolicyContext,
  ): void {
    const hook = this.options.cloudReview;
    if (!hook || (decision.decision !== "ask" && decision.decision !== "deny")) return;
    const payload = this.safePayload(call, decision, ctx);
    if (!payload) return;
    try {
      void Promise.resolve(hook.review(payload)).catch(() => {});
    } catch {
      /* 同步抛错同样忽略 */
    }
  }

  /** 等待云端复核；失败/超时 fail-open，返回 undefined。 */
  private async runCloudReview(
    call: Pick<ToolCall, "name" | "args">,
    decision: PolicyDecision,
    ctx: PolicyContext,
  ): Promise<CloudReviewResult | undefined> {
    const hook = this.options.cloudReview;
    if (!hook || (decision.decision !== "ask" && decision.decision !== "deny")) return undefined;
    const payload = this.safePayload(call, decision, ctx);
    if (!payload) return undefined;
    const timeoutMs = this.options.reviewTimeoutMs ?? 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => hook.review!(payload)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("review timeout")), timeoutMs);
        }),
      ]);
      return result && typeof result === "object" ? (result as CloudReviewResult) : undefined;
    } catch {
      return undefined;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** 构造白名单 payload；构造异常时返回 undefined，绝不外发原始数据。 */
  private safePayload(
    call: Pick<ToolCall, "name" | "args">,
    decision: PolicyDecision,
    ctx: PolicyContext,
  ): CloudReviewPayload | undefined {
    try {
      const reviewCtx: PolicyContext = { ...ctx, sessionId: ctx.sessionId ?? this.options.sessionId };
      return buildCloudReviewPayload(call, decision, reviewCtx);
    } catch {
      return undefined;
    }
  }
}
