// 单源协议定义：UI ↔ Kernel 的 JSON-RPC 2.0 契约。
// 类型、方法名、通知名，以及供 `debug/schema` 导出的机器可读 schema 均由此派生。
// 设计对齐蓝图 §6：stdio NDJSON 传输 + server→client 事件通知。

export const JSONRPC_VERSION = "2.0" as const;
export const PROTOCOL_VERSION = "0.1.0" as const;
export const TRANSPORT = "stdio-ndjson" as const;

/* ---------------- JSON-RPC 2.0 基础帧 ---------------- */
export type Id = string | number | null;

export interface JsonRpcRequest<P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: Id;
  method: string;
  params?: P;
}
export interface JsonRpcNotification<P = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  method: string;
  params?: P;
}
export interface JsonRpcErrorObject {
  code: number;
  message: string;
  data?: unknown;
}
export interface JsonRpcSuccessResponse<R = unknown> {
  jsonrpc: typeof JSONRPC_VERSION;
  id: Id;
  result: R;
}
export interface JsonRpcErrorResponse {
  jsonrpc: typeof JSONRPC_VERSION;
  id: Id;
  error: JsonRpcErrorObject;
}
export type JsonRpcResponse<R = unknown> = JsonRpcSuccessResponse<R> | JsonRpcErrorResponse;

export const RPC_ERROR = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  SESSION_NOT_FOUND: -32002,
} as const;

/* ---------------- 方法名 / 通知名（单源） ---------------- */
export const METHODS = {
  SESSION_CREATE: "session/create",
  TURN_START: "turn/start",
  TURN_CANCEL: "turn/cancel",
  TOOL_APPROVE: "tool/approve",
  DEBUG_SCHEMA: "debug/schema",
  MEMORY_LIST: "memory/list",
  MEMORY_ADD: "memory/add",
  MEMORY_REMOVE: "memory/remove",
  MEMORY_CLEAR: "memory/clear",
  SCHEDULE_LIST: "schedule/list",
  SCHEDULE_CREATE: "schedule/create",
  SCHEDULE_REMOVE: "schedule/remove",
  SCHEDULE_TOGGLE: "schedule/toggle",
  SCHEDULE_RUN: "schedule/run",
  PLUGIN_LIST: "plugin/list",
  PLUGIN_SET: "plugin/set",
  PLUGIN_RELOAD: "plugin/reload",
  CONTEXT_COMPRESS: "context/compress",
  STATUS_GET: "status/get",
  PROMPT_GET: "prompt/get",
  PROMPT_REFRESH: "prompt/refresh",
  MCP_LIST: "mcp/list",
  MCP_ADD: "mcp/add",
  MCP_REMOVE: "mcp/remove",
  MCP_TEST: "mcp/test",
  MCP_RELOAD: "mcp/reload",
  /* ---- P1 增量：扩展市场 / 技能库 / plan-first（共 11 个，26 → 37） ---- */
  MARKET_LIST: "market/list",
  MARKET_INSTALL: "market/install",
  MARKET_REMOVE: "market/remove",
  MARKET_SET: "market/set",
  MARKET_SYNC: "market/sync",
  MARKET_VALIDATE: "market/validate",
  SKILL_LIST: "skill/list",
  SKILL_GET: "skill/get",
  PLAN_APPROVE: "plan/approve",
  PLAN_REPLAN: "plan/replan",
  PLAN_CANCEL: "plan/cancel",
  /* ---- T13 增量：审批记忆（39 个方法） ---- */
  /** 列出已记住的「工具 / 文件夹」放行记录。 */
  APPROVAL_MEMORY: "approval/memory",
  /** 撤销一条记忆（key 来自 approval/memory 或 turn/tool.auto 通知）。 */
  APPROVAL_FORGET: "approval/forget",
  /* ---- T14 增量：技能自检（40 个方法） ---- */
  /** 技能自检：SKILL.md 可解析性 / description / 引用脚本是否存在 / 脚本语法 / tools 白名单。 */
  SKILL_DOCTOR: "skill/doctor",
  /* ---- T16 增量：产物声明（43 个方法） ---- */
  /** 列出产物声明（workspace 覆盖 data，坏 JSON 进 errors）。 */
  ARTIFACT_LIST: "artifact/list",
  /** 声明一份产物（拒绝 Q 兑现不了的能力位）。 */
  ARTIFACT_DECLARE: "artifact/declare",
  /** 移除一份产物声明（两个作用域都查）。 */
  ARTIFACT_REMOVE: "artifact/remove",
  /* ---- v1.0 Phase 1：Checkpoint 时光倒流 & Local-Only 隐私锁（48 个方法） ---- */
  CHECKPOINT_LIST: "checkpoint/list",
  CHECKPOINT_DIFF: "checkpoint/diff",
  CHECKPOINT_RESTORE: "checkpoint/restore",
  PRIVACY_GET: "privacy/get",
  PRIVACY_SET: "privacy/set",
  /* ---- v1.5 Phase 2：本地混合知识库 RAG（52 个方法） ---- */
  RAG_INDEX: "rag/index",
  RAG_SEARCH: "rag/search",
  RAG_STATS: "rag/stats",
  RAG_CLEAR: "rag/clear",
  /* ---- v1.5 Phase 2：并行多 Agent 调度 & 多任务指挥台（55 个方法） ---- */
  SUBAGENT_FANOUT: "subagent/fanout",
  MISSION_LIST: "mission/list",
  MISSION_CANCEL: "mission/cancel",
  /* ---- v1.5+ 扩展：全球主流外部驱动与 ACP 适配（59 个方法） ---- */
  HARNESS_LIST: "harness/list",
  HARNESS_CHECK: "harness/check",
  HARNESS_REGISTER: "harness/register",
  HARNESS_REMOVE: "harness/remove",
} as const;

export const NOTIFICATIONS = {
  TURN_DELTA: "turn/delta",
  /** 推理模型的思考片段：UI 只用来提示「正在思考」，不展示内容。 */
  TURN_THINKING: "turn/thinking",
  TURN_TOOL_CALL: "turn/tool_call",
  TURN_TOOL_RESULT: "turn/tool_result",
  TURN_DONE: "turn/done",
  TURN_ERROR: "turn/error",
  SUBAGENT_UPDATE: "subagent/update",
  SCHEDULE_EVENT: "schedule/event",
  /** P1：plan 阶段模型交卷、等待人审（7 → 8）。 */
  PLAN_PROPOSED: "plan/proposed",
  /** T13：因审批记忆直接放行（ask → auto），UI 据此显示「已记住」徽标（8 → 9）。 */
  TURN_TOOL_AUTO: "turn/tool.auto",
  /** v1.0：Turn 内首次文件写入前自动创建 Checkpoint 快照（9 → 10）。 */
  CHECKPOINT_CREATED: "checkpoint/created",
} as const;

/* ---------------- 数据模型（内部统一消息模型，Provider 中立） ---------------- */
export type Role = "system" | "user" | "assistant" | "tool";

/** 内部统一内容块（Provider 中立）。工具调用/结果用结构化块表达，支撑多轮工具循环。 */
export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; toolUseId: string; content: string; isError?: boolean };

export interface ChatMessage {
  role: Role;
  content: string | ContentBlock[];
}

/** 取消息的纯文本部分（忽略工具块）。 */
export function messageText(message: ChatMessage): string {
  if (typeof message.content === "string") return message.content;
  let out = "";
  for (const block of message.content) {
    if (block.type === "text") out += block.text;
  }
  return out;
}
export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}
export interface ToolResult {
  id: string;
  name: string;
  ok: boolean;
  content: string;
}
/** 审批前的变更预览（写入 diff / 待执行命令）。 */
export interface ToolPreview {
  kind: "diff" | "command";
  path?: string;
  command?: string;
  isNew?: boolean;
  added?: number;
  removed?: number;
  diff?: string;
  truncated?: boolean;
}

export type ApprovalPolicy = "auto" | "ask" | "deny" | "full";
export type ApprovalDecision = "auto" | "ask" | "deny";

/* ---------------- 方法 params / result ---------------- */
export interface SessionCreateParams {
  model?: string;
  approvalPolicy?: ApprovalPolicy;
}
export interface SessionCreateResult {
  sessionId: string;
}
export interface TurnStartParams {
  sessionId?: string;
  input: string;
  model?: string;
  approvalPolicy?: ApprovalPolicy;
  /** 工作目录（工具根目录 + 环境上下文），缺省为内核进程 cwd。 */
  cwd?: string;
  persistentInstructions?: string;
  /** 历史对话（客户端维护，每轮携带），用于多轮上下文。 */
  history?: HistoryMessage[];
  /** 执行模式：normal（默认）或 plan（先产出只读计划再经人审）。 */
  mode?: TurnMode;
  /** 外部原生驱动 ID（缺省或 "native" 走 Q 自有内核；支持 codex/claude/antigravity/gemini/opencode/goose/aider/copilot/dsh 或自定义驱动）。 */
  harness?: string;
  /** 推理强度：low（简单）/ medium（中度）/ high（深度），同步映射至各家 Provider 推理参数。 */
  reasoningEffort?: ReasoningEffort;
}

/** 推理强度档位。 */
export type ReasoningEffort = "low" | "medium" | "high";

/** 一轮对话的执行模式（plan 需 features.plan_mode 打开）。 */
export type TurnMode = "normal" | "plan";

/**
 * P1 新增的 13 个方法名（由 rpc.ts 的域路由处理，不在内置 switch 内）。
 * 单源派生：`CORE_METHOD_NAMES = METHODS - P1_METHOD_NAMES`。
 */
export const P1_METHOD_NAMES: ReadonlySet<string> = new Set<string>([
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
  "checkpoint/list",
  "checkpoint/diff",
  "checkpoint/restore",
  "privacy/get",
  "privacy/set",
  "rag/index",
  "rag/search",
  "rag/stats",
  "rag/clear",
  "subagent/fanout",
  "mission/list",
  "mission/cancel",
  "harness/list",
  "harness/check",
  "harness/register",
  "harness/remove",
]);

/** 既有 26 个方法（`RpcServer.handle()` 内置 switch 处理的那批，不允许被域路由覆盖）。 */
export const CORE_METHOD_NAMES: ReadonlySet<string> = new Set<string>(
  Object.values(METHODS).filter((name) => !P1_METHOD_NAMES.has(name)),
);

/** 历史对话条目（纯文本，工具块由内核在轮内处理）。 */
export interface HistoryMessage {
  role: "user" | "assistant";
  text: string;
}
export interface TurnStartResult {
  sessionId: string;
  turnId: string;
  /** 非致命提示（例如 mode="plan" 但 plan_mode 开关已关闭，按 normal 执行）。 */
  warning?: string;
}
export interface TurnCancelParams {
  turnId: string;
}
export interface TurnCancelResult {
  cancelled: boolean;
}
/**
 * 审批记忆粒度（T13）：
 *  - `once`          只批准这一次（默认，行为与旧客户端完全一致）；
 *  - `always_tool`   记住「这个文件夹 + 这个工具」；
 *  - `always_folder` 记住「这个文件夹」，目录内所有待批准操作都自动放行。
 */
export type ApprovalScope = "once" | "always_tool" | "always_folder";

/** 记忆命中来源：`tool` = 记住过该工具；`folder` = 信任了整个文件夹。 */
export type ApprovalVia = "tool" | "folder";

export interface ToolApproveParams {
  turnId: string;
  callId: string;
  approved: boolean;
  /** 记忆粒度；缺省 once（老客户端不传 = 不落记忆）。 */
  scope?: ApprovalScope;
}
export interface ToolApproveResult {
  accepted: boolean;
  /** 本次因 scope 落下的记忆 key（供 UI 立刻显示「已记住」并可撤销）。 */
  remembered?: string;
}

/* ---------------- 审批记忆（T13） ---------------- */

/** 一条已记住的放行记录。 */
export interface ApprovalMemoryItemDTO {
  /** 可直接传给 approval/forget 的 key（folder 或 `folder\u0000tool`） */
  key: string;
  folder: string;
  /** 仅 tools 条目有 */
  tool?: string;
  /** 最近一次记住/命中时间（毫秒时间戳） */
  at: number;
  /** 记录次数（重复记住会累加） */
  count: number;
}

export interface ApprovalMemoryList {
  tools: ApprovalMemoryItemDTO[];
  folders: ApprovalMemoryItemDTO[];
}

export interface ApprovalForgetParams {
  key: string;
}

export interface ApprovalForgetResult {
  removed: boolean;
}

/* ---------------- 记忆（长期记忆） ---------------- */
export interface MemoryEntryDTO {
  id: string;
  text: string;
  tags: string[];
  createdAt: number;
}
export interface MemoryAddParams {
  text: string;
  tags?: string[];
}
export interface MemoryRemoveParams {
  id: string;
}

/* ---------------- 定时任务 ---------------- */
export interface ScheduleDTO {
  id: string;
  name: string;
  prompt: string;
  everyMinutes: number;
  enabled: boolean;
  createdAt: number;
  nextRunAt: number;
  lastRun?: { at: number; ok: boolean; text: string };
}
export interface ScheduleCreateParams {
  name?: string;
  prompt: string;
  everyMinutes: number;
  enabled?: boolean;
}
export interface ScheduleRemoveParams {
  id: string;
}
export interface ScheduleToggleParams {
  id: string;
  enabled: boolean;
}

/* ---------------- 插件 ---------------- */
export interface PluginDTO {
  id: string;
  name: string;
  version: string;
  description: string;
  source: "builtin" | "user";
  enabled: boolean;
  error?: string;
  tools?: string[];
}
export interface PluginSetParams {
  id: string;
  enabled: boolean;
}

/* ---------------- 上下文压缩 ---------------- */
export interface CompressParams {
  messages: Array<{ role: "user" | "assistant" | "tool"; text: string }>;
  keep?: number;
}
export interface CompressResult {
  summary: string;
  kept: number;
  originalChars: number;
  summaryChars: number;
}

/* ---------------- 状态 ---------------- */
export interface StatusResult {
  provider: string;
  model: string;
  memoryCount: number;
  scheduleCount: number;
  pluginCount: number;
  tools: string[];
}

/* ---------------- MCP 外部工具 ---------------- */
export interface McpServerDTO {
  name: string;
  command: string;
  args: string[];
  enabled: boolean;
  connected: boolean;
  toolCount: number;
  error?: string;
}
export interface McpAddParams {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}
export interface McpRemoveParams {
  name: string;
}
export interface McpTestParams {
  name?: string;
  command?: string;
  args?: string[];
}
export interface McpTestResult {
  ok: boolean;
  tools: string[];
  error?: string;
}

/* ---------------- 通知 payload ---------------- */
export interface TurnDeltaEvent {
  turnId: string;
  text: string;
}
export interface TurnToolCallEvent {
  turnId: string;
  call: ToolCall;
  decision: ApprovalDecision;
  risk?: string;
  reasons?: string[];
  preview?: ToolPreview;
}
export interface TurnToolResultEvent {
  turnId: string;
  result: ToolResult;
}
/**
 * T13：这次调用是被「审批记忆」放行的（ask → auto），用户没有点按钮。
 * 带上 key 是为了让 UI 能就地撤销（approval/forget { key }）。
 */
export interface TurnToolAutoEvent {
  turnId: string;
  callId: string;
  name: string;
  via: ApprovalVia;
  key: string;
  folder: string;
}
export interface TurnDoneEvent {
  turnId: string;
  stopReason: string;
  finalText: string;
}
export interface TurnErrorEvent {
  turnId: string;
  message: string;
}
export interface SubagentUpdateEvent {
  turnId: string;
  id: string;
  task: string;
  status: "running" | "done" | "error";
  steps: number;
  text?: string;
  /* ---- P1 增量：以下字段全部可选，向后兼容旧客户端 ---- */
  /** 子代理实际调用过的工具名（去重） */
  toolsUsed?: string[];
  /** 结构化摘要（≤1200 字），status="done" 时提供 */
  summary?: string;
  /** 因无审批通道 / 白名单外而被拒的调用 */
  denied?: Array<{ tool: string; code: string }>;
  /** 子代理读写过的文件（相对 cwd） */
  filesTouched?: string[];
  /** done | max_steps | cancelled | error */
  stopReason?: string;
  error?: string;
}
export interface ScheduleEventPayload {
  type: "start" | "done" | "error" | "changed";
  scheduleId: string;
  name?: string;
  text?: string;
}

/* ---------------- 扩展市场（P0-1 / P0-2 / P0-3） ---------------- */

/** 市场条目类型：运行时形态完全不同，由 InstallerAdapter 按 type 分派。 */
export type MarketItemType = "plugin" | "skill" | "mcp";
export type MarketSourceKind = "local-dir" | "git" | "builtin" | "http";

/** 条目来源描述（索引里声明，安装时据此取源）。 */
export interface MarketItemSource {
  kind: MarketSourceKind;
  /** kind=local-dir 时相对索引文件或绝对路径 */
  path?: string;
  /** kind=git 时的仓库地址；kind=http 时的条目包 JSON 地址（仅 HTTPS） */
  url?: string;
  ref?: string;
}

/** D6：env 只允许键名，禁止明文值。 */
export interface MarketPermissions {
  /** 声明需要的工具名（本期仅展示，P2 才强制） */
  tools?: string[];
  network?: boolean;
  /** 仅键名数组 */
  env?: string[];
}

/** 索引中的一条能力条目（校验通过后的形态）。 */
export interface MarketItem {
  id: string;
  name: string;
  type: MarketItemType;
  version: string;
  description: string;
  author?: string;
  tags?: string[];
  source: MarketItemSource;
  /** 相对条目目录的入口文件（plugin: *.mjs；skill: SKILL.md；mcp: manifest.json） */
  entry?: string;
  minAppVersion?: string;
  permissions?: MarketPermissions;
  checksum?: string;
}

/** 市场索引文件（进入逐条校验前 items 不做类型假设）。 */
export interface MarketIndex {
  schemaVersion: 1;
  name?: string;
  updatedAt?: string;
  items: unknown[];
}

/** 市场域错误码（机器可读 snake_case；message 面向用户为中文）。 */
export type MarketErrorCode =
  | "index_missing"
  | "index_invalid"
  | "invalid_id"
  | "invalid_type"
  | "empty_version"
  | "invalid_source"
  | "entry_escape"
  | "entry_missing"
  | "duplicate_id"
  | "env_plaintext_in_index"
  | "source_missing"
  | "manifest_missing"
  | "version_conflict"
  | "checksum_mismatch"
  | "unsupported_type"
  | "feature_disabled"
  | "invalid_params"
  | "io_error";

export interface MarketError {
  code: MarketErrorCode;
  message: string;
}

/** 单条索引条目的校验错误（永不因一条坏条目中断整表）。 */
export interface MarketItemError extends MarketError {
  /** 校验失败时尽力回传原始 id；无法取得时为 `#<index>` */
  itemId: string;
}

export interface MarketIndexLoad {
  items: MarketItem[];
  errors: MarketItemError[];
  /** D2：索引权威来源（工作区 > 数据目录 > 空） */
  source: { kind: "workspace" | "data" | "empty"; path?: string };
  /** P1-1：远程同步失败时为 true */
  stale: boolean;
  lastSyncAt?: string;
}

/** D1：启用态唯一事实源（market/installed.json 的一条记录）。 */
export interface InstalledItem {
  id: string;
  type: MarketItemType;
  version: string;
  /** 相对 dataDir，例如 market/items/pdf-extract */
  path: string;
  source: MarketItemSource;
  /** ISO 8601 UTC */
  installedAt: string;
  enabled: boolean;
  checksum?: string;
  error?: string | null;
}

export interface InstalledState {
  schemaVersion: 1;
  items: InstalledItem[];
}

/** market/list 的单元：索引 ∩ 安装态的合并视图。 */
export interface MarketListItem extends MarketItem {
  installed: boolean;
  installedVersion?: string;
  enabled?: boolean;
  /** 索引有+已装=both；仅索引=index；仅已装=installed；校验失败=broken */
  status: "index" | "installed" | "both" | "broken";
  error?: string;
}

export interface MarketListParams {
  type?: MarketItemType;
  query?: string;
}

export interface MarketListResult {
  items: MarketListItem[];
  errors: MarketItemError[];
  source: { kind: "workspace" | "data" | "empty"; path?: string };
  stale: boolean;
  lastSyncAt?: string;
}

/** U3：path 优先（本地目录源），id 走索引解析。 */
export interface MarketInstallParams {
  id?: string;
  path?: string;
  force?: boolean;
}

export interface MarketInstallResult {
  ok: boolean;
  item?: InstalledItem;
  error?: MarketError;
  /** P1-4：安装后自检（可选） */
  selfCheck?: { ok: boolean; message?: string };
  /** R2：运行时重连会让旧会话失效，提示客户端开新会话 */
  requiresNewSession?: boolean;
}

export interface MarketRemoveParams {
  id: string;
}

export interface MarketSetParams {
  id: string;
  enabled: boolean;
}

export interface MarketActionResult {
  ok: boolean;
  error?: MarketItemError;
}

export interface MarketSyncParams {
  url?: string;
  timeoutMs?: number;
}

export interface MarketSyncResult {
  ok: boolean;
  lastSyncAt?: string;
  stale: boolean;
  imported?: number;
  error?: MarketError;
}

export interface MarketValidateParams {
  path: string;
}

export interface MarketValidateResult {
  ok: boolean;
  items: MarketItem[];
  errors: MarketItemError[];
}

/* ---------------- 技能库（P0-4） ---------------- */

export type SkillSource = "market" | "data" | "workspace";

export interface SkillDTO {
  id: string;
  name: string;
  version: string;
  description: string;
  tools: string[];
  model: string;
  tags: string[];
  source: SkillSource;
  enabled: boolean;
  /** front-matter 非法 / 缺 name、description */
  error?: string;
  /** 正文长度（字符），便于排查注入体积 */
  bodyChars: number;
}

export interface SkillListParams {
  includeDisabled?: boolean;
}

export interface SkillGetParams {
  id: string;
}

export interface SkillGetResult {
  skill: SkillDTO;
  /** SKILL.md 的 Markdown 正文（front-matter 之后） */
  body: string;
}

/* ---------------- 技能自检（T14） ---------------- */

/** 技能自检的细项（每项都是「真的碰过磁盘 / 跑过 node --check」得出的）。 */
export interface SkillDoctorChecks {
  /** SKILL.md 是否存在且可读。 */
  hasSkillMd: boolean;
  /** 是否存在 scripts/ 目录。 */
  hasScripts: boolean;
  /** 正文提到但磁盘上找不到的脚本（相对技能目录）。 */
  referencedMissing: string[];
}

/** 单个技能的体检结果；`problems` 为空即健康。 */
export interface SkillDoctorEntry {
  id: string;
  source: SkillSource;
  ok: boolean;
  /** 形如 `script_missing: scripts/x.mjs` / `syntax_error: ...` / `unknown_tool: foo` */
  problems: string[];
  checks: SkillDoctorChecks;
}

/** `skill/doctor` 返回值：任一技能不健康 → ok=false（CLI 据此返回退出码 1）。 */
export interface SkillDoctorResult {
  ok: boolean;
  entries: SkillDoctorEntry[];
}

/* ---------------- 产物声明（T16） ---------------- */

/**
 * 产物形态。
 * 只有这五种是 Q 真能渲染/交付的；其它形态（例如「视频」「3D」）不该出现在枚举里。
 */
export type ArtifactKind = "design" | "slides" | "doc" | "sheet" | "page";

/** 声明的作用域：工作区（随项目走）或数据目录（随用户走）。 */
export type ArtifactScope = "workspace" | "data";

/**
 * Q 真正能兑现的能力位，只有这四个。
 *
 * 为什么其余能力位一律拒绝：逆向来的 `design.artifact.json` 里还有
 * room / db / user / mcp / sample / paste / artifact —— 那些依赖云端房间、租户数据库、
 * 用户身份体系。Q 是本地 Electron 应用，没有这些东西；声明了也只能是**假功能**。
 * 假功能比没有功能更糟：模型会以为能用，用户会以为已开。
 */
export interface ArtifactCapabilities {
  /** 能把 files 导出到用户指定位置。 */
  downloads?: boolean;
  /** 能在文件旁记录批注（存本地 sidecar json）。 */
  comments?: boolean;
  /** 目录内有 assets/ 静态资源可预览。 */
  assets?: boolean;
  /** 允许列表内的开关名。 */
  flags?: string[];
}

/** 一份产物声明（协议侧形态，`scope` 由实际生效目录决定）。 */
export interface ArtifactDeclaration {
  /** ^[a-z][a-z0-9-]{0,63}$，同目录内唯一。 */
  key: string;
  title: string;
  kind: ArtifactKind;
  /** 形如 "q-1.0"：本机产物契约版本。 */
  contract: string;
  /** 图标名（允许列表内）。 */
  icon?: string;
  /** 语义色调名（允许列表内）。 */
  tint?: string;
  capabilities: ArtifactCapabilities;
  /** 关联的产物文件，相对 <cwd> 的路径。 */
  files?: string[];
  /** ISO 时间戳；declare 时缺失会自动补上。 */
  createdAt: string;
  scope: ArtifactScope;
}

export interface ArtifactListParams {
  /** 只看某个作用域（缺省两者合并，workspace 覆盖 data）。 */
  scope?: ArtifactScope;
}

export interface ArtifactListResult {
  artifacts: ArtifactDeclaration[];
  /** 单条坏 JSON 不拖垮整表：这里记录读不出来的文件。 */
  errors: Array<{ path: string; message: string }>;
}

export interface ArtifactDeclareParams {
  /** 未校验的原始声明（校验细节由内核负责，客户端不必重复实现）。 */
  declaration: unknown;
  scope?: ArtifactScope;
}

/** 声明失败：code 是机器可读的错误码，message 必须说清「为什么不行」。 */
export interface ArtifactDeclareError {
  ok: false;
  code: string;
  message: string;
  /** 可操作建议（例如「改成 files: ["slides/deck.pptx"]」）。 */
  hint?: string;
}

export interface ArtifactDeclareOk {
  ok: true;
  artifact: ArtifactDeclaration;
  /** 不阻断声明的提醒（例如 files 里有还没生成的文件）。 */
  warnings?: string[];
}

export type ArtifactDeclareResult = ArtifactDeclareOk | ArtifactDeclareError;

export interface ArtifactRemoveParams {
  key: string;
}

export interface ArtifactRemoveResult {
  /** 两个作用域都查过：任一处删到即 true。 */
  removed: boolean;
}

/* ---------------- Plan-first（P0-5 / P0-6） ---------------- */

export type PlanStepStatus = "pending" | "in_progress" | "done";

/**
 * 计划步骤（协议侧形态）。
 * 与内核 `src/kernel/tools.ts` 的 `PlanStep` 结构完全一致（`{step,status}`），
 * 因此两侧可互相赋值；协议层不 import kernel，保持单向依赖。
 */
export interface PlanStepDTO {
  step: string;
  status: PlanStepStatus;
}

export interface PlanApproveParams {
  turnId: string;
  /** 人审时可编辑步骤（增/删/改序）；缺省沿用模型提交的计划 */
  steps?: PlanStepDTO[];
}

export interface PlanReplanParams {
  turnId: string;
  note?: string;
}

export interface PlanCancelParams {
  turnId: string;
}

export interface PlanAckResult {
  accepted: boolean;
  error?: string;
}

export interface PlanProposedEvent {
  turnId: string;
  planId: string;
  mode: "plan";
  steps: PlanStepDTO[];
  /** 只读探索记录，形如 "read_file:src/kernel/session.ts" */
  explored: string[];
  readonly: true;
}

/* ---------------- Checkpoint 时光倒流 & Local-Only 隐私锁（v1.0） ---------------- */

export interface CheckpointFileDTO {
  path: string;
  existedBefore: boolean;
}

export interface CheckpointEntryDTO {
  checkpointId: string;
  sessionId: string;
  turnId: string;
  cwd: string;
  prompt?: string;
  kind: "turn" | "redo";
  createdAt: number;
  files: CheckpointFileDTO[];
}

export interface CheckpointListParams {
  sessionId?: string;
}

export interface CheckpointListResult {
  checkpoints: CheckpointEntryDTO[];
}

export interface CheckpointDiffParams {
  checkpointId: string;
}

export interface CheckpointFileDiffDTO {
  path: string;
  status: "modified" | "created" | "deleted" | "unchanged";
  added: number;
  removed: number;
  preview: string;
}

export interface CheckpointDiffResult {
  checkpointId: string;
  files: CheckpointFileDiffDTO[];
}

export interface CheckpointRestoreParams {
  checkpointId: string;
}

export interface CheckpointRestoreResult {
  restored: boolean;
  checkpointId: string;
  redoCheckpointId?: string;
  restoredFiles: string[];
  deletedFiles: string[];
  prompt?: string;
  error?: string;
}

export interface CheckpointCreatedEvent {
  checkpoint: CheckpointEntryDTO;
}

export interface PrivacyStateDTO {
  localOnly: boolean;
}

export interface PrivacySetParams {
  localOnly: boolean;
}

export interface RagIndexParams {
  workspace?: string;
}

export interface RagIndexResult {
  workspace: string;
  indexedFiles: number;
  skippedFiles: number;
  totalChunks: number;
}

export interface RagSearchParams {
  query: string;
  workspace?: string;
  limit?: number;
}

export interface RagHitDTO {
  filePath: string;
  startLine: number;
  endLine: number;
  score: number;
  snippet: string;
}

export interface RagSearchResult {
  hits: RagHitDTO[];
}

export interface RagStatsResult {
  files: number;
  chunks: number;
}

export interface FanoutTaskInput {
  task: string;
  tools?: string[];
  model?: string;
  /** 可选：派发给本机外部驱动（codex / claude / antigravity / gemini / opencode / acp 等）。 */
  harness?: string;
}

export interface SubagentFanoutParams {
  tasks: FanoutTaskInput[];
  cwd?: string;
  maxConcurrency?: number;
  worktree?: boolean;
}

export interface MissionTaskDTO {
  taskId: string;
  turnId: string;
  task: string;
  status: "running" | "done" | "error" | "cancelled";
  steps: number;
  toolsUsed: string[];
  summary?: string;
  error?: string;
  worktreePath?: string;
  branch?: string;
  startedAt: number;
  endedAt?: number;
}

export interface SubagentFanoutResult {
  results: MissionTaskDTO[];
}

export interface MissionListResult {
  tasks: MissionTaskDTO[];
}

export interface MissionCancelParams {
  taskId: string;
}

export type HarnessTransportKind = "cli-ndjson" | "cli-text" | "acp" | "python-sdk";

export interface HarnessDetectDTO {
  id: string;
  name: string;
  vendor: string;
  installed: boolean;
  builtin: boolean;
  transport: HarnessTransportKind;
  version?: string;
  setupHint?: string;
  models?: string[];
}

export interface HarnessListResult {
  harnesses: HarnessDetectDTO[];
}

export interface HarnessCheckParams {
  id: string;
}

export interface HarnessRegisterParams {
  id: string;
  name: string;
  vendor?: string;
  transport: HarnessTransportKind;
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface HarnessRemoveParams {
  id: string;
}

/* ---------------- 机器可读 schema（供 debug/schema 导出） ---------------- */
export interface MethodDoc {
  name: string;
  summary: string;
  params?: string;
  result?: string;
}
export interface ProtocolSchema {
  protocolVersion: string;
  jsonrpc: string;
  transport: string;
  methods: MethodDoc[];
  notifications: MethodDoc[];
}

export const PROTOCOL_SCHEMA: ProtocolSchema = {
  protocolVersion: PROTOCOL_VERSION,
  jsonrpc: JSONRPC_VERSION,
  transport: TRANSPORT,
  methods: [
    { name: METHODS.SESSION_CREATE, summary: "创建会话", params: "SessionCreateParams", result: "SessionCreateResult" },
    { name: METHODS.TURN_START, summary: "开始一轮对话；立即返回 turnId，随后经通知推送流式事件", params: "TurnStartParams", result: "TurnStartResult" },
    { name: METHODS.TURN_CANCEL, summary: "取消一轮（M1 占位）", params: "TurnCancelParams", result: "TurnCancelResult" },
    { name: METHODS.TOOL_APPROVE, summary: "回传工具审批结果（M4 接入）", params: "ToolApproveParams", result: "ToolApproveResult" },
    { name: METHODS.DEBUG_SCHEMA, summary: "导出本协议 schema", result: "ProtocolSchema" },
    { name: METHODS.MEMORY_LIST, summary: "列出长期记忆", result: "MemoryEntryDTO[]" },
    { name: METHODS.MEMORY_ADD, summary: "新增一条长期记忆", params: "MemoryAddParams", result: "MemoryEntryDTO" },
    { name: METHODS.MEMORY_REMOVE, summary: "删除一条长期记忆", params: "MemoryRemoveParams", result: "{ removed: boolean }" },
    { name: METHODS.MEMORY_CLEAR, summary: "清空长期记忆", result: "{ ok: boolean }" },
    { name: METHODS.SCHEDULE_LIST, summary: "列出定时任务", result: "ScheduleDTO[]" },
    { name: METHODS.SCHEDULE_CREATE, summary: "创建定时任务", params: "ScheduleCreateParams", result: "ScheduleDTO" },
    { name: METHODS.SCHEDULE_REMOVE, summary: "删除定时任务", params: "ScheduleRemoveParams", result: "{ removed: boolean }" },
    { name: METHODS.SCHEDULE_TOGGLE, summary: "启用/停用定时任务", params: "ScheduleToggleParams", result: "{ ok: boolean }" },
    { name: METHODS.SCHEDULE_RUN, summary: "立即执行定时任务", params: "ScheduleRemoveParams", result: "ScheduleRun" },
    { name: METHODS.PLUGIN_LIST, summary: "列出插件（内置 + 用户）", result: "PluginDTO[]" },
    { name: METHODS.PLUGIN_SET, summary: "启用/停用用户插件", params: "PluginSetParams", result: "{ ok: boolean }" },
    { name: METHODS.PLUGIN_RELOAD, summary: "重新加载用户插件", result: "{ ok: boolean }" },
    { name: METHODS.CONTEXT_COMPRESS, summary: "压缩历史上下文", params: "CompressParams", result: "CompressResult" },
    { name: METHODS.STATUS_GET, summary: "内核与会话状态", result: "StatusResult" },
    { name: METHODS.PROMPT_GET, summary: "读取当前提示词来源与版本元信息", params: "PromptGetParams", result: "PromptInfo" },
    { name: METHODS.PROMPT_REFRESH, summary: "强制刷新提示词缓存并回传来源与版本", params: "PromptGetParams", result: "PromptInfo" },
    { name: METHODS.MCP_LIST, summary: "列出 MCP servers 及连接状态", result: "McpServerDTO[]" },
    { name: METHODS.MCP_ADD, summary: "新增/更新 MCP server 并重连", params: "McpAddParams", result: "{ ok: boolean; error?: string }" },
    { name: METHODS.MCP_REMOVE, summary: "移除 MCP server", params: "McpRemoveParams", result: "{ ok: boolean }" },
    { name: METHODS.MCP_TEST, summary: "测试 MCP server 连接与工具列表", params: "McpTestParams", result: "McpTestResult" },
    { name: METHODS.MCP_RELOAD, summary: "重新连接全部 MCP server", result: "{ ok: boolean }" },
    { name: METHODS.MARKET_LIST, summary: "扩展市场：索引 + 安装态合并视图（带 source / errors / stale）", params: "MarketListParams", result: "MarketListResult" },
    { name: METHODS.MARKET_INSTALL, summary: "扩展市场：安装条目（本地目录源，失败本机零变更）", params: "MarketInstallParams", result: "MarketInstallResult" },
    { name: METHODS.MARKET_REMOVE, summary: "扩展市场：卸载条目并清理运行时", params: "MarketRemoveParams", result: "MarketActionResult" },
    { name: METHODS.MARKET_SET, summary: "扩展市场：启用/停用条目（plugin/skill/mcp 统一）", params: "MarketSetParams", result: "MarketActionResult" },
    { name: METHODS.MARKET_SYNC, summary: "扩展市场：同步远程索引（失败降级为 stale）", params: "MarketSyncParams", result: "MarketSyncResult" },
    { name: METHODS.MARKET_VALIDATE, summary: "扩展市场：只读诊断目录/索引（作者自检）", params: "MarketValidateParams", result: "MarketValidateResult" },
    { name: METHODS.SKILL_LIST, summary: "技能库：列出技能（含解析失败标记）", params: "SkillListParams", result: "SkillDTO[]" },
    { name: METHODS.SKILL_GET, summary: "技能库：读取单个技能的元信息与正文", params: "SkillGetParams", result: "SkillGetResult" },
    { name: METHODS.PLAN_APPROVE, summary: "plan：批准计划（可带编辑后的步骤）并在同一 turn 续跑", params: "PlanApproveParams", result: "PlanAckResult" },
    { name: METHODS.PLAN_REPLAN, summary: "plan：带反馈继续规划（回到 planning）", params: "PlanReplanParams", result: "PlanAckResult" },
    { name: METHODS.PLAN_CANCEL, summary: "plan：取消本轮（stopReason=cancelled）", params: "PlanCancelParams", result: "PlanAckResult" },
    { name: METHODS.APPROVAL_MEMORY, summary: "审批记忆：列出已记住的工具/文件夹放行记录", result: "ApprovalMemoryList" },
    { name: METHODS.APPROVAL_FORGET, summary: "审批记忆：撤销一条记忆（key 来自 approval/memory 或 turn/tool.auto）", params: "ApprovalForgetParams", result: "ApprovalForgetResult" },
    { name: METHODS.SKILL_DOCTOR, summary: "技能自检：SKILL.md 可解析性 / description / 引用脚本存在性 / 脚本语法 / tools 白名单", result: "SkillDoctorResult" },
    { name: METHODS.ARTIFACT_LIST, summary: "产物：列出声明（workspace 覆盖 data；坏 JSON 进 errors 不拖垮整表）", params: "ArtifactListParams", result: "ArtifactListResult" },
    { name: METHODS.ARTIFACT_DECLARE, summary: "产物：声明一份产物（Q 兑现不了的能力位一律拒绝并解释原因）", params: "ArtifactDeclareParams", result: "ArtifactDeclareResult" },
    { name: METHODS.ARTIFACT_REMOVE, summary: "产物：移除声明（两个作用域都查）", params: "ArtifactRemoveParams", result: "ArtifactRemoveResult" },
    { name: METHODS.CHECKPOINT_LIST, summary: "检查点：列出当前会话或全部自动生成的时光回滚点", params: "CheckpointListParams", result: "CheckpointListResult" },
    { name: METHODS.CHECKPOINT_DIFF, summary: "检查点：对比检查点快照与当前工作区的文件差异", params: "CheckpointDiffParams", result: "CheckpointDiffResult" },
    { name: METHODS.CHECKPOINT_RESTORE, summary: "检查点：将工作区文件原子回滚至检查点前状态（并自动生成 Redo 反向快照）", params: "CheckpointRestoreParams", result: "CheckpointRestoreResult" },
    { name: METHODS.PRIVACY_GET, summary: "隐私锁：读取当前 Local-Only 离线隐私模式状态", result: "PrivacyStateDTO" },
    { name: METHODS.PRIVACY_SET, summary: "隐私锁：开启或关闭 Local-Only 离线隐私模式（阻断外网模型与搜索）", params: "PrivacySetParams", result: "PrivacyStateDTO" },
    { name: METHODS.RAG_INDEX, summary: "知识库：增量索引工作区文档与代码分块至本地 SQLite WAL", params: "RagIndexParams", result: "RagIndexResult" },
    { name: METHODS.RAG_SEARCH, summary: "知识库：BM25 + 中英二元组混合检索本地知识库", params: "RagSearchParams", result: "RagSearchResult" },
    { name: METHODS.RAG_STATS, summary: "知识库：查询已索引文件数与分块数", params: "RagIndexParams", result: "RagStatsResult" },
    { name: METHODS.RAG_CLEAR, summary: "知识库：清空指定工作区或全部本地索引", params: "RagIndexParams", result: "{ cleared: boolean }" },
    { name: METHODS.SUBAGENT_FANOUT, summary: "多代理：有界并发扇出执行多个隔离子任务（可选 Git Worktree 隔离）", params: "SubagentFanoutParams", result: "SubagentFanoutResult" },
    { name: METHODS.MISSION_LIST, summary: "指挥台：列出运行中与历史多代理任务状态", result: "MissionListResult" },
    { name: METHODS.MISSION_CANCEL, summary: "指挥台：取消指定运行中的子代理任务", params: "MissionCancelParams", result: "{ cancelled: boolean }" },
    { name: METHODS.HARNESS_LIST, summary: "外部驱动：探测全球主流 CLI/SDK/ACP 驱动在本机的安装与就绪状态", result: "HarnessListResult" },
    { name: METHODS.HARNESS_CHECK, summary: "外部驱动：按需复检单个外部驱动可用性", params: "HarnessCheckParams", result: "HarnessDetectDTO" },
    { name: METHODS.HARNESS_REGISTER, summary: "外部驱动：注册自定义 CLI 或通用 ACP 协议驱动", params: "HarnessRegisterParams", result: "HarnessDetectDTO" },
    { name: METHODS.HARNESS_REMOVE, summary: "外部驱动：移除用户注册的自定义驱动", params: "HarnessRemoveParams", result: "{ removed: boolean }" },
  ],
  notifications: [
    { name: NOTIFICATIONS.TURN_DELTA, summary: "流式文本增量", params: "TurnDeltaEvent" },
    { name: NOTIFICATIONS.TURN_TOOL_CALL, summary: "一次工具调用及其审批决策", params: "TurnToolCallEvent" },
    { name: NOTIFICATIONS.TURN_TOOL_RESULT, summary: "工具执行结果", params: "TurnToolResultEvent" },
    { name: NOTIFICATIONS.TURN_DONE, summary: "一轮结束", params: "TurnDoneEvent" },
    { name: NOTIFICATIONS.TURN_ERROR, summary: "一轮出错", params: "TurnErrorEvent" },
    { name: NOTIFICATIONS.SUBAGENT_UPDATE, summary: "子代理状态更新", params: "SubagentUpdateEvent" },
    { name: NOTIFICATIONS.SCHEDULE_EVENT, summary: "定时任务运行事件", params: "ScheduleEventPayload" },
    { name: NOTIFICATIONS.PLAN_PROPOSED, summary: "plan 阶段模型交卷、等待人审", params: "PlanProposedEvent" },
    { name: NOTIFICATIONS.TURN_TOOL_AUTO, summary: "因审批记忆直接放行（ask → auto）", params: "TurnToolAutoEvent" },
    { name: NOTIFICATIONS.CHECKPOINT_CREATED, summary: "Turn 内写操作前自动创建了时光回滚检查点", params: "CheckpointCreatedEvent" },
  ],
};
