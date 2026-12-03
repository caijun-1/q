// AUTO-GENERATED FILE. DO NOT EDIT BY HAND.
// Source: src/protocol/index.ts (PROTOCOL_SCHEMA.methods / notifications).
// Regenerate: npm run generate:ts ; verify: npm run generate:ts -- --check

import type {
  ApprovalForgetParams,
  ApprovalForgetResult,
  ApprovalMemoryList,
  ArtifactDeclareParams,
  ArtifactDeclareResult,
  ArtifactListParams,
  ArtifactListResult,
  ArtifactRemoveParams,
  ArtifactRemoveResult,
  CompressParams,
  CompressResult,
  MarketActionResult,
  MarketInstallParams,
  MarketInstallResult,
  MarketListParams,
  MarketListResult,
  MarketRemoveParams,
  MarketSetParams,
  MarketSyncParams,
  MarketSyncResult,
  MarketValidateParams,
  MarketValidateResult,
  McpAddParams,
  McpRemoveParams,
  McpServerDTO,
  McpTestParams,
  McpTestResult,
  MemoryAddParams,
  MemoryEntryDTO,
  MemoryRemoveParams,
  PlanAckResult,
  PlanApproveParams,
  PlanCancelParams,
  PlanProposedEvent,
  PlanReplanParams,
  PluginDTO,
  PluginSetParams,
  ProtocolSchema,
  ScheduleCreateParams,
  ScheduleDTO,
  ScheduleEventPayload,
  ScheduleRemoveParams,
  ScheduleToggleParams,
  SessionCreateParams,
  SessionCreateResult,
  SkillDTO,
  SkillDoctorResult,
  SkillGetParams,
  SkillGetResult,
  SkillListParams,
  StatusResult,
  SubagentUpdateEvent,
  ToolApproveParams,
  ToolApproveResult,
  TurnCancelParams,
  TurnCancelResult,
  TurnDeltaEvent,
  TurnDoneEvent,
  TurnErrorEvent,
  TurnStartParams,
  TurnStartResult,
  TurnToolAutoEvent,
  TurnToolCallEvent,
  TurnToolResultEvent,
} from "./index";

// Schema references without a matching declaration in index.ts (mapped to unknown):
// - ScheduleRun (method schedule/run result)
// - PromptGetParams (method prompt/get params)
// - PromptInfo (method prompt/get result)
// - PromptGetParams (method prompt/refresh params)
// - PromptInfo (method prompt/refresh result)

export const METHOD_NAMES = [
  "session/create",
  "turn/start",
  "turn/cancel",
  "tool/approve",
  "debug/schema",
  "memory/list",
  "memory/add",
  "memory/remove",
  "memory/clear",
  "schedule/list",
  "schedule/create",
  "schedule/remove",
  "schedule/toggle",
  "schedule/run",
  "plugin/list",
  "plugin/set",
  "plugin/reload",
  "context/compress",
  "status/get",
  "prompt/get",
  "prompt/refresh",
  "mcp/list",
  "mcp/add",
  "mcp/remove",
  "mcp/test",
  "mcp/reload",
  "market/list",
  "market/install",
  "market/remove",
  "market/set",
  "market/sync",
  "market/validate",
  "skill/list",
  "skill/get",
  "plan/approve",
  "plan/replan",
  "plan/cancel",
  "approval/memory",
  "approval/forget",
  "skill/doctor",
  "artifact/list",
  "artifact/declare",
  "artifact/remove",
] as const;
export type MethodName = (typeof METHOD_NAMES)[number];

export const NOTIFICATION_NAMES = [
  "turn/delta",
  "turn/tool_call",
  "turn/tool_result",
  "turn/done",
  "turn/error",
  "subagent/update",
  "schedule/event",
  "plan/proposed",
  "turn/tool.auto",
] as const;
export type NotificationName = (typeof NOTIFICATION_NAMES)[number];

export interface MethodBinding<Params, Result> {
  params: Params;
  result: Result;
}

export type MethodSchemaMap = {
  "session/create": MethodBinding<SessionCreateParams, SessionCreateResult>; // 创建会话
  "turn/start": MethodBinding<TurnStartParams, TurnStartResult>; // 开始一轮对话；立即返回 turnId，随后经通知推送流式事件
  "turn/cancel": MethodBinding<TurnCancelParams, TurnCancelResult>; // 取消一轮（M1 占位）
  "tool/approve": MethodBinding<ToolApproveParams, ToolApproveResult>; // 回传工具审批结果（M4 接入）
  "debug/schema": MethodBinding<undefined, ProtocolSchema>; // 导出本协议 schema
  "memory/list": MethodBinding<undefined, MemoryEntryDTO[]>; // 列出长期记忆
  "memory/add": MethodBinding<MemoryAddParams, MemoryEntryDTO>; // 新增一条长期记忆
  "memory/remove": MethodBinding<MemoryRemoveParams, { removed: boolean }>; // 删除一条长期记忆
  "memory/clear": MethodBinding<undefined, { ok: boolean }>; // 清空长期记忆
  "schedule/list": MethodBinding<undefined, ScheduleDTO[]>; // 列出定时任务
  "schedule/create": MethodBinding<ScheduleCreateParams, ScheduleDTO>; // 创建定时任务
  "schedule/remove": MethodBinding<ScheduleRemoveParams, { removed: boolean }>; // 删除定时任务
  "schedule/toggle": MethodBinding<ScheduleToggleParams, { ok: boolean }>; // 启用/停用定时任务
  "schedule/run": MethodBinding<ScheduleRemoveParams, unknown>; // 立即执行定时任务
  "plugin/list": MethodBinding<undefined, PluginDTO[]>; // 列出插件（内置 + 用户）
  "plugin/set": MethodBinding<PluginSetParams, { ok: boolean }>; // 启用/停用用户插件
  "plugin/reload": MethodBinding<undefined, { ok: boolean }>; // 重新加载用户插件
  "context/compress": MethodBinding<CompressParams, CompressResult>; // 压缩历史上下文
  "status/get": MethodBinding<undefined, StatusResult>; // 内核与会话状态
  "prompt/get": MethodBinding<unknown, unknown>; // 读取当前提示词来源与版本元信息
  "prompt/refresh": MethodBinding<unknown, unknown>; // 强制刷新提示词缓存并回传来源与版本
  "mcp/list": MethodBinding<undefined, McpServerDTO[]>; // 列出 MCP servers 及连接状态
  "mcp/add": MethodBinding<McpAddParams, { ok: boolean; error?: string }>; // 新增/更新 MCP server 并重连
  "mcp/remove": MethodBinding<McpRemoveParams, { ok: boolean }>; // 移除 MCP server
  "mcp/test": MethodBinding<McpTestParams, McpTestResult>; // 测试 MCP server 连接与工具列表
  "mcp/reload": MethodBinding<undefined, { ok: boolean }>; // 重新连接全部 MCP server
  "market/list": MethodBinding<MarketListParams, MarketListResult>; // 扩展市场：索引 + 安装态合并视图（带 source / errors / stale）
  "market/install": MethodBinding<MarketInstallParams, MarketInstallResult>; // 扩展市场：安装条目（本地目录源，失败本机零变更）
  "market/remove": MethodBinding<MarketRemoveParams, MarketActionResult>; // 扩展市场：卸载条目并清理运行时
  "market/set": MethodBinding<MarketSetParams, MarketActionResult>; // 扩展市场：启用/停用条目（plugin/skill/mcp 统一）
  "market/sync": MethodBinding<MarketSyncParams, MarketSyncResult>; // 扩展市场：同步远程索引（失败降级为 stale）
  "market/validate": MethodBinding<MarketValidateParams, MarketValidateResult>; // 扩展市场：只读诊断目录/索引（作者自检）
  "skill/list": MethodBinding<SkillListParams, SkillDTO[]>; // 技能库：列出技能（含解析失败标记）
  "skill/get": MethodBinding<SkillGetParams, SkillGetResult>; // 技能库：读取单个技能的元信息与正文
  "plan/approve": MethodBinding<PlanApproveParams, PlanAckResult>; // plan：批准计划（可带编辑后的步骤）并在同一 turn 续跑
  "plan/replan": MethodBinding<PlanReplanParams, PlanAckResult>; // plan：带反馈继续规划（回到 planning）
  "plan/cancel": MethodBinding<PlanCancelParams, PlanAckResult>; // plan：取消本轮（stopReason=cancelled）
  "approval/memory": MethodBinding<undefined, ApprovalMemoryList>; // 审批记忆：列出已记住的工具/文件夹放行记录
  "approval/forget": MethodBinding<ApprovalForgetParams, ApprovalForgetResult>; // 审批记忆：撤销一条记忆（key 来自 approval/memory 或 turn/tool.auto）
  "skill/doctor": MethodBinding<undefined, SkillDoctorResult>; // 技能自检：SKILL.md 可解析性 / description / 引用脚本存在性 / 脚本语法 / tools 白名单
  "artifact/list": MethodBinding<ArtifactListParams, ArtifactListResult>; // 产物：列出声明（workspace 覆盖 data；坏 JSON 进 errors 不拖垮整表）
  "artifact/declare": MethodBinding<ArtifactDeclareParams, ArtifactDeclareResult>; // 产物：声明一份产物（Q 兑现不了的能力位一律拒绝并解释原因）
  "artifact/remove": MethodBinding<ArtifactRemoveParams, ArtifactRemoveResult>; // 产物：移除声明（两个作用域都查）
};

export type NotificationSchemaMap = {
  "turn/delta": TurnDeltaEvent; // 流式文本增量
  "turn/tool_call": TurnToolCallEvent; // 一次工具调用及其审批决策
  "turn/tool_result": TurnToolResultEvent; // 工具执行结果
  "turn/done": TurnDoneEvent; // 一轮结束
  "turn/error": TurnErrorEvent; // 一轮出错
  "subagent/update": SubagentUpdateEvent; // 子代理状态更新
  "schedule/event": ScheduleEventPayload; // 定时任务运行事件
  "plan/proposed": PlanProposedEvent; // plan 阶段模型交卷、等待人审
  "turn/tool.auto": TurnToolAutoEvent; // 因审批记忆直接放行（ask → auto）
};

export type ParamsOf<M extends MethodName> = MethodSchemaMap[M]["params"];
export type ResultOf<M extends MethodName> = MethodSchemaMap[M]["result"];
export type ParamsOfNotification<N extends NotificationName> = NotificationSchemaMap[N];
