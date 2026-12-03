// 子代理（T01 从 rpc.ts 搬迁；T04 升级签名 / 摘要 / 白名单 / D4 写操作安全）。
//
// 隔离方式沿用既有机制：
//  - 子会话用 depth=1 的工具集（不含 spawn_subagent，禁嵌套递归）；
//  - 子会话独立 Session 与独立上下文，父会话只拿到**摘要**；
//  - 运行前清掉父轮技能激活态（T03 的 SkillSession 是进程内单例）。
//
// D4（写操作安全，本轮落地）：
//  - 子会话 approvalPolicy 固定 `"ask"` 且**不注入** onApprovalRequired，
//    沿用 session 既有语义「ask 无审批通道 = 拒绝」；
//  - 因此写类调用（write_file/apply_patch=45、shell=60 → medium → ask）被拒，
//    只读调用（read_file=10、list_files/tool_search/update_plan=5 → low → auto）放行；
//  - **不再**像 T01 那样给子代理 `auto`（那等于把写操作全放行）。
import { randomUUID } from "node:crypto";
import { Session } from "./session";
import type { Provider } from "./provider";
import type { SubagentUpdateEvent } from "../protocol/index";
import type { Tool, ToolRuntime } from "./tools";
import type { ToolGuard, ToolSource } from "./routes/types";
import { getSharedSkillSession } from "./skills";

/** 摘要硬上限（字符数）；超出部分截断并标注。 */
export const SUBAGENT_SUMMARY_MAX_CHARS = 2000;
/** 截断标记（尾部标注，便于客户端判断是否还有更多内容）。 */
export const SUBAGENT_TRUNCATION_MARK = "…[truncated]";
/** 上报的文件数上限（避免事件过大）。 */
const FILES_MAX = 10;

/** 子代理工具所需的内核能力（只暴露必要面）。 */
export interface SubagentDeps {
  /** 子会话使用的 Provider 工厂（每次新建，便于测试注入假 Provider）。 */
  createProvider(): Provider;
  /** 构造指定 depth 的工具集；子代理固定用 depth=1。 */
  createTools(depth: number): ToolRuntime;
  /** 命中长期记忆的条目文本（注入子代理上下文）。 */
  memoryHints(task: string): string[];
  /** 发出 subagent/update 通知。 */
  notifySubagent(event: SubagentUpdateEvent): void;
  /** 父 turn 的 turnId（事件归属用）。 */
  currentTurnId(): string;
}

/** 被拒调用的错误码归类（与 session 的拒绝文案一一对应）。 */
function classifyDenial(content: string): string | undefined {
  const text = content ?? "";
  if (text.includes("subagent_tool_not_allowed")) return "subagent_tool_not_allowed";
  if (text.startsWith("guard denied:")) return "guard_denied";
  if (text.includes("approval rejected")) return "approval_unavailable";
  if (text.includes("denied by policy")) return "policy_denied";
  return undefined;
}

/**
 * 构造工具白名单守卫：**严格生效**，不在名单里的调用一律拒绝。
 * 语义上不给任何隐式放行（调用方要什么就显式写什么），拒绝码 `subagent_tool_not_allowed`
 * 会随 tool_result 进入 denied 记录并出现在 subagent/update 事件里。
 */
function createWhitelistGuard(whitelist: string[]): ToolGuard {
  return (call) => {
    if (whitelist.includes(call.name)) return { allowed: true };
    return {
      allowed: false,
      reason: `subagent_tool_not_allowed (${call.name} 不在子代理白名单: ${whitelist.join(",") || "(空)"})`,
    };
  };
}

/** 摘要契约：头部元信息 + 正文，总长 ≤ SUBAGENT_SUMMARY_MAX_CHARS，截断时尾部标注。 */
export function buildSubagentSummary(
  text: string,
  meta: {
    stopReason: string;
    steps: number;
    toolsUsed: string[];
    denied: Array<{ tool: string; code: string }>;
    filesTouched: string[];
    error?: string;
  },
): string {
  const head: string[] = [
    `[子代理摘要] stop=${meta.stopReason} steps=${meta.steps} tools=${meta.toolsUsed.join(",") || "(none)"}`,
  ];
  if (meta.denied.length) {
    head.push(`denied=${meta.denied.map((d) => `${d.tool}(${d.code})`).join(",")}`);
  }
  if (meta.filesTouched.length) head.push(`files=${meta.filesTouched.slice(0, FILES_MAX).join(",")}`);
  if (meta.error) head.push(`error=${meta.error}`);
  const header = head.join("\n");
  const body = (text ?? "").trim();
  const budget = SUBAGENT_SUMMARY_MAX_CHARS - header.length - 1;
  if (budget <= 0) return header.slice(0, SUBAGENT_SUMMARY_MAX_CHARS);
  if (!body) return header;
  const clipped =
    body.length > budget
      ? `${body.slice(0, Math.max(0, budget - SUBAGENT_TRUNCATION_MARK.length))}${SUBAGENT_TRUNCATION_MARK}`
      : body;
  return `${header}\n${clipped}`;
}

/** 构造 spawn_subagent 工具（T04 升级：task / tools / model 三参，摘要返回，D4 安全）。 */
export function createSubagentTool(deps: SubagentDeps): Tool {
  return {
    name: "spawn_subagent",
    description:
      "把一个独立子任务交给隔离子代理执行（独立上下文，只读安全：有副作用的调用需要审批，但子代理没有审批通道，因此会被拒绝）。返回受限长度的结论摘要。可选 tools 限定子代理可用的工具名白名单，可选 model 覆盖模型。",
    parameters: {
      type: "object",
      properties: {
        task: { type: "string", description: "要子代理独立完成的子任务" },
        tools: {
          type: "array",
          description: "可选：工具白名单（严格生效，名单外的调用会被拒绝）",
          items: { type: "string" },
        },
        model: { type: "string", description: "可选：子代理使用的模型（缺省沿用父会话模型）" },
      },
      required: ["task"],
    },
    run: async (args, ctx) => {
      const task = String(args.task ?? "").trim();
      if (!task) throw new Error("task required");
      const whitelist = Array.isArray(args.tools)
        ? args.tools.map((t) => String(t).trim()).filter((t) => t.length > 0)
        : undefined;
      const requestedModel = typeof args.model === "string" ? args.model.trim() : "";
      const model = requestedModel || ctx.model;
      const id = `sub_${randomUUID().slice(0, 8)}`;

      // 技能激活隔离：SkillSession 是进程内单例，父轮若激活过技能，子代理会继承白名单。
      try {
        getSharedSkillSession()?.reset();
      } catch {
        /* 技能模块未启用/未注册时忽略 */
      }

      const child = new Session(deps.createProvider(), deps.createTools(1));
      const toolsUsed = new Set<string>();
      const denied: Array<{ tool: string; code: string }> = [];
      const filesTouched = new Set<string>();
      let text = "";
      let steps = 0;
      let stopReason = "end_turn";
      let error: string | undefined;

      const emit = (status: "running" | "done" | "error", extra: Partial<SubagentUpdateEvent> = {}) =>
        deps.notifySubagent({
          turnId: deps.currentTurnId(),
          id,
          task,
          status,
          steps,
          ...extra,
        });

      emit("running");
      try {
        await child.runTurn(
          {
            input: task,
            model,
            cwd: ctx.cwd,
            // D4：固定 ask；不注入 onApprovalRequired → ask 即拒绝。
            approvalPolicy: "ask",
            memory: deps.memoryHints(task),
            ...(whitelist ? { toolGuard: createWhitelistGuard(whitelist) } : {}),
          },
          {
            onDelta: (t) => {
              text += t;
            },
            onToolCall: (_callId, name, callArgs) => {
              steps++;
              toolsUsed.add(name);
              const p = typeof callArgs?.path === "string" ? callArgs.path : "";
              if (p && filesTouched.size < FILES_MAX) filesTouched.add(p);
            },
            onToolResult: (result) => {
              if (result.ok) return;
              const code = classifyDenial(result.content);
              if (code && !denied.some((d) => d.tool === result.name && d.code === code)) {
                denied.push({ tool: result.name, code });
              }
            },
            onDone: (reason) => {
              stopReason = reason || stopReason;
            },
            onError: (message) => {
              error = message;
              text += `\n[子代理错误] ${message}`;
            },
          },
        );
      } catch (err) {
        // 子会话异常不应把父 turn 打断：降级为摘要里的 error 字段。
        error = (err as Error).message;
        text += `\n[子代理异常] ${error}`;
      }

      const summary = buildSubagentSummary(text, {
        stopReason,
        steps,
        toolsUsed: [...toolsUsed],
        denied,
        filesTouched: [...filesTouched],
        ...(error ? { error } : {}),
      });
      emit(error ? "error" : "done", {
        text: summary.slice(0, 600),
        summary,
        toolsUsed: [...toolsUsed],
        denied,
        filesTouched: [...filesTouched],
        stopReason,
        ...(error ? { error } : {}),
      });
      return `子代理完成（${steps} 次工具调用，stop=${stopReason}）：\n${summary}`;
    },
  };
}

/**
 * 工具源接缝：depth=0 时提供 spawn_subagent，depth>0（子代理自身）返回空数组。
 * 与搬迁前 `createTools(depth)` 的 `if (depth === 0)` 语义完全一致 —— 禁嵌套由此保证。
 */
export function createSubagentToolSource(deps: SubagentDeps): ToolSource {
  return (depth: number): Tool[] => (depth === 0 ? [createSubagentTool(deps)] : []);
}
