// NDJSON JSON-RPC 2.0 服务端：从 stdin 逐行读取请求，响应与事件通知写 stdout。
// 在 M4 工具审批之上，新增记忆、定时任务、插件、上下文压缩、子代理与状态查询。
//
// P1 接缝化（T01）：本文件自此只保留「核心 turn 通道 + 注册式接缝」：
//   - `routes`                ：各域（market/skill/plan/git）注册的 RPC 方法，未命中仍返回 METHOD_NOT_FOUND；
//   - `toolSources`           ：按 depth 提供工具（子代理 / skill_use 等）；
//   - `promptSectionProviders`：向系统提示词注入段落（技能清单等）；
//   - `toolGuards`            ：Policy 放行后的调用守卫（技能白名单 / plan 只读）；
//   - `planGate`              ：plan 人审闸门。
// T02–T05 只需实现各自的 `routes/<域>.ts`，不再修改本文件。
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  CORE_METHOD_NAMES,
  JSONRPC_VERSION,
  METHODS,
  NOTIFICATIONS,
  PROTOCOL_SCHEMA,
  RPC_ERROR,
  type ChatMessage,
  type CompressParams,
  type Id,
  type JsonRpcRequest,
  type McpAddParams,
  type McpRemoveParams,
  type McpServerDTO,
  type McpTestParams,
  type MemoryAddParams,
  type MemoryRemoveParams,
  type PluginSetParams,
  type ScheduleCreateParams,
  type ScheduleRemoveParams,
  type ScheduleToggleParams,
  type SubagentUpdateEvent,
  type ToolApproveParams,
  type TurnStartParams,
  type TurnStartResult,
} from "../protocol/index";
import { Session } from "./session";
import { createProvider } from "./provider-factory";
import type { Provider } from "./provider";
import { createDefaultToolRuntime, type Tool, type ToolRuntime } from "./tools";
import { MemoryStore, resolveDataDir } from "./memory";
import { closeWalDb } from "./sqlite-store";
import { Scheduler } from "./scheduler";
import { PluginHost } from "./plugins";
import { compressHistory } from "./compress";
import { loadMcpConfig, McpClient, McpManager, saveMcpConfig } from "./mcp";
import { readProjectInstructions, searchProjectTool } from "./project";
import { resolvePrompt } from "../prompts/source";
import { StdioTransport, type KernelTransport } from "./transport";
import { featureOn, loadFeatureFlags, type FeatureFlags } from "./features";
import { createSubagentToolSource, type SubagentDeps } from "./subagent";
import { createApprovalRoutes } from "./routes/approval";
import { createBehaviorRoutes } from "./routes/behavior";
import { createDirtyWorktreeRoutes } from "./routes/guard-dirty";
import { createGitRoutes } from "./routes/git";
import { createMarketRoutes } from "./routes/market";
import { createPlanRoutes } from "./routes/plan";
import { createSkillRoutes } from "./routes/skill";
import { createSkillDoctorRoutes } from "./routes/skill-doctor";
import { createArtifactRoutes } from "./routes/artifact";
import { createCheckpointRoutes } from "./routes/checkpoint";
import { createPrivacyRoutes, isProviderAllowedInLocalOnly } from "./routes/privacy";
import { createRagRoutes } from "./routes/rag";
import { createMissionRoutes } from "./routes/mission";
import { HarnessManager } from "./harness";
import { createHarnessRoutes } from "./routes/harness";
import { LocalUsageStore } from "./usage";
import { createUsageRoutes } from "./routes/usage";
import { estimateTokens } from "./compress";
import { bootstrapBuiltinSkills, formatBootstrapSummary } from "./builtin-skills";
import { getSharedSkillSession } from "./skills";
import {
  approvalKey,
  getSharedApprovalMemory,
  normalizeApprovalScope,
  type ApprovalScope,
} from "./approval-memory";
import type {
  PlanGate,
  PreflightGuard,
  PromptSection,
  PromptSectionProvider,
  RouteHandler,
  RpcDeps,
  ToolGuard,
  ToolSource,
} from "./routes/types";

type Send = (msg: object) => void;

/** 内置 switch 已处理的方法（P1 之前协议全量），域路由不允许覆盖。 */
const BUILTIN_METHODS: ReadonlySet<string> = CORE_METHOD_NAMES;

interface PendingApproval {
  turnId: string;
  resolve: (approved: boolean) => void;
  /** T13：记住放行时要用到的工具名与文件夹（来自发起审批的那次调用）。 */
  toolName: string;
  folder: string;
}

export class RpcServer {
  private sessions = new Map<string, Session>();
  private pendingApprovals = new Map<string, PendingApproval>();
  /** 每轮 turn 的取消控制器。 */
  private controllers = new Map<string, AbortController>();
  private turnMeta = new Map<string, { sessionId: string; prompt?: string }>();
  private localOnly = false;
  private lastThinkingAt = new Map<string, number>();
  private memory = new MemoryStore();
  /**
   * T13 审批记忆：与 routes/approval.ts 共用同一实例（同一个 approvals.json 写入方）。
   * 它只把 ask 变 auto —— Policy 判 deny 的调用不会走到 onApprovalRequired，因此永不被记忆放行。
   */
  private approvals = getSharedApprovalMemory(resolveDataDir());
  private harnessManager = new HarnessManager(resolveDataDir());
  private scheduler: Scheduler;
  private plugins: PluginHost;
  private baseTools: ToolRuntime;
  /** 外部 MCP servers 与它们注册进基础工具集的工具名。 */
  private mcp?: McpManager;
  private mcpToolNames: string[] = [];
  private mcpConfigPath = path.join(resolveDataDir(), "mcp.json");
  private usageStore = new LocalUsageStore(resolveDataDir());
  /** 当前进行中的 turn（子代理事件用）。 */
  private activeTurnId = "";
  /** 最近一次 turn 使用的模型（status 展示用）。 */
  private lastModel = "mock-echo-1";
  /** 最近一次 turn 的 cwd（市场安装占位符 {workspace} 用它）。 */
  private lastCwd = process.cwd();
  /** 在飞（尚未 done/error）的 turn 数，用于 stdio 关闭时优雅退出。 */
  activeTurns = 0;
  onIdle?: () => void;
  private ready: Promise<void>;
  private send: Send;
  private transport?: KernelTransport;

  /* ---------------- P1 接缝状态 ---------------- */

  /** 各域注册的 RPC 方法（method → handler）。 */
  private routes = new Map<string, RouteHandler>();
  /** 按 depth 提供工具的源列表（子代理 / skill_use / git 工具等）。 */
  private toolSources: ToolSource[] = [];
  /** 提示词附加段提供者（技能清单等）。 */
  private promptSectionProviders: PromptSectionProvider[] = [];
  /** 调用守卫链（技能白名单 / plan 只读第二道）。 */
  private toolGuards: ToolGuard[] = [];
  /**
   * 决策前置守卫链（T12）：在 Policy 评估之后、UI 首帧之前把 auto 抬成 ask。
   * 与 toolGuards 分开存放——两者时机与语义不同，混在一起会说不清「谁在拦」。
   */
  private preflightGuards: PreflightGuard[] = [];
  /** plan 人审闸门；未安装时 session 视为立即批准。 */
  private planGate?: PlanGate;
  /** 内核 feature flags（P1 四个开关默认开，不受 FUSION_FEATURES 白名单影响）。 */
  private features: FeatureFlags = loadFeatureFlags();

  /**
   * 第一参兼容旧签名 `send: Send`；传 KernelTransport 时发送走 transport.send、
   * 输入走 transport.onLine；不传则默认 StdioTransport。
   */
  constructor(
    sendOrTransport?: Send | KernelTransport,
    private makeProvider: () => Provider = () => createProvider(),
  ) {
    if (typeof sendOrTransport === "function") {
      this.send = sendOrTransport;
    } else {
      const transport = sendOrTransport ?? new StdioTransport();
      this.transport = transport;
      this.send = (msg) => transport.send(JSON.stringify(msg));
      transport.onLine((line) => {
        if (line.trim()) void this.handle(line);
      });
    }
    this.baseTools = createDefaultToolRuntime();
    this.plugins = new PluginHost(this.baseTools);
    this.scheduler = new Scheduler((schedule) => this.runHeadless(schedule.prompt));
    this.scheduler.onEvent = (event) =>
      this.notify(NOTIFICATIONS.SCHEDULE_EVENT, {
        type: event.type,
        scheduleId: event.scheduleId,
        name: event.name,
        text: event.text,
      });
    // 接缝：先注册子代理工具源（depth=0 时提供 spawn_subagent），
    // 再安装各域路由——模块在自己的 create<Domain>Routes 里完成接线。
    this.toolSources.push(createSubagentToolSource(this.buildSubagentDeps()));
    this.installRoutes();
    this.ready = this.init();
  }

  private async init(): Promise<void> {
    await this.bootstrapSkills();
    await this.plugins.init();
    await this.reloadMcp();
    this.scheduler.start();
  }

  /**
   * T14：把仓库内置技能补进 `<dataDir>/skills`，让注册表能扫到它们。
   *
   * 位置在 init 的最前面：`handle()` 会 `await this.ready`，所以任何请求都在 bootstrap
   * 完成之后才被处理。但**注册表在构造期已经同步扫过一遍**（那时磁盘上还没有内置技能），
   * 因此装上东西之后必须 `reload()`，否则 `skill/list` 首轮读到的仍是空缓存。
   * 失败不阻断启动（内置技能不是必要条件），日志只打一行便于排查。
   */
  private async bootstrapSkills(): Promise<void> {
    if (this.features.builtinSkillsBootstrap === false) return;
    try {
      const result = await bootstrapBuiltinSkills(resolveDataDir());
      // console.error：stdio 通道上 stdout 属于 JSON-RPC，日志必须走 stderr。
      console.error(formatBootstrapSummary(result));
      if (result.installed.length) await getSharedSkillSession()?.registryRef.reload();
    } catch (err) {
      console.error(`[warn] builtin skills bootstrap failed: ${(err as Error).message}`);
    }
  }

  /** 停止后台计时器、断开 MCP（进程退出前调用）。 */
  stop(): void {
    this.scheduler.stop();
    this.mcp?.closeAll();
    this.transport?.close();
    closeWalDb(path.join(resolveDataDir(), "q.db"));
  }

  /** 重新读取 mcp.json、连接全部 server，并把适配后的工具注册进基础运行时。 */
  private async reloadMcp(): Promise<void> {
    this.mcp?.closeAll();
    for (const name of this.mcpToolNames) this.baseTools.unregister(name);
    this.mcpToolNames = [];
    this.mcp = undefined;
    const config = await loadMcpConfig(this.mcpConfigPath);
    if (!Object.keys(config.servers).length) return;
    const manager = await McpManager.connectAll(config);
    this.mcp = manager;
    try {
      const adapters = await manager.toolAdapters();
      for (const tool of adapters) {
        this.baseTools.register(tool);
        this.mcpToolNames.push(tool.name);
      }
    } catch (err) {
      manager.errors.push(`工具发现失败：${(err as Error).message}`);
    }
    // 已有会话持有旧工具集，重连后清空，下一轮自动重建。
    this.sessions.clear();
  }

  /** 汇总配置与连接状态，供管理界面展示。 */
  private async mcpList(): Promise<McpServerDTO[]> {
    const config = await loadMcpConfig(this.mcpConfigPath);
    const connected = new Set(this.mcp?.serverNames ?? []);
    const counts = new Map<string, number>();
    for (const toolName of this.mcpToolNames) {
      const rest = toolName.startsWith("mcp__") ? toolName.slice(5) : toolName;
      const sep = rest.lastIndexOf("__");
      if (sep > 0) counts.set(rest.slice(0, sep), (counts.get(rest.slice(0, sep)) ?? 0) + 1);
    }
    return Object.entries(config.servers).map(([name, cfg]) => {
      const error = this.mcp?.errors.find((e) => e.startsWith(`${name}:`));
      return {
        name,
        command: cfg.command,
        args: cfg.args ?? [],
        enabled: cfg.enabled !== false,
        connected: connected.has(name),
        toolCount: counts.get(name) ?? 0,
        error: connected.has(name) ? undefined : error ?? "未连接",
      };
    });
  }

  private endTurn(): void {
    this.activeTurns = Math.max(0, this.activeTurns - 1);
    this.activeTurnId = "";
    if (this.activeTurns === 0) this.onIdle?.();
  }

  private rejectApprovals(turnId: string): void {
    for (const [callId, p] of this.pendingApprovals) {
      if (p.turnId === turnId) {
        this.pendingApprovals.delete(callId);
        p.resolve(false);
      }
    }
  }

  /**
   * 落一条审批记忆（T13），返回可回传给 UI 的 key（失败返回 undefined）。
   * key 的形状与 `approval/memory` 返回的一致，UI 可直接用它调用 `approval/forget` 撤销。
   */
  private rememberApproval(pending: PendingApproval, scope: ApprovalScope): string | undefined {
    const saved = this.approvals.remember(pending.folder, pending.toolName, scope);
    if (!saved) return undefined;
    return scope === "always_folder" ? pending.folder : approvalKey(pending.folder, pending.toolName);
  }

  private respond(id: Id, result: unknown): void {
    this.send({ jsonrpc: JSONRPC_VERSION, id, result });
  }
  private respondError(id: Id, code: number, message: string): void {
    this.send({ jsonrpc: JSONRPC_VERSION, id, error: { code, message } });
  }
  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: JSONRPC_VERSION, method, params });
  }

  /**
   * 每个会话一套工具：内置 8 个 + 插件/MCP 工具 + 各注册源按 depth 提供的工具。
   * depth>0（子代理）时子代理源返回空数组，因此不会暴露 spawn_subagent（避免无限递归）。
   */
  private createTools(depth = 0): ToolRuntime {
    const rt = createDefaultToolRuntime();
    // 复制插件注册的工具。
    for (const tool of this.baseTools.list()) {
      if (!rt.has(tool.name)) rt.register(tool);
    }
    // 注册源提供的工具（子代理 / 技能 / git 等），顺序即工具列表顺序。
    for (const source of this.toolSources) {
      for (const tool of source(depth)) {
        if (!rt.has(tool.name)) rt.register(tool);
      }
    }
    rt.register(this.rememberTool());
    rt.register(searchProjectTool);
    return rt;
  }

  /** 让模型把值得长期保留的事实写入记忆库。 */
  private rememberTool(): Tool {
    return {
      name: "remember",
      description: "把用户偏好或长期有效的事实写入长期记忆，供以后的会话参考。",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "要记住的内容（简洁陈述句）" },
          tags: { type: "array", items: { type: "string" }, description: "可选标签" },
        },
        required: ["text"],
      },
      run: async (args) => {
        const text = String(args.text ?? "").trim();
        if (!text) throw new Error("text required");
        const tags = Array.isArray(args.tags) ? args.tags.map((t) => String(t)) : [];
        const entry = this.memory.add(text, tags);
        return `已记住（${entry.id}）：${entry.text}`;
      },
    };
  }

  /* ---------------- P1 接缝实现 ---------------- */

  /** 子代理工具所需的依赖（原内联实现已迁至 subagent.ts，行为不变）。 */
  private buildSubagentDeps(): SubagentDeps {
    return {
      createProvider: () => this.makeProvider(),
      createTools: (depth: number) => this.createTools(depth),
      memoryHints: (task: string) => this.memory.retrieve(task, 3).map((m) => m.text),
      notifySubagent: (event: SubagentUpdateEvent) => this.notify(NOTIFICATIONS.SUBAGENT_UPDATE, event),
      currentTurnId: () => this.activeTurnId,
    };
  }

  /**
   * 安装各域路由：每个域只拿到 RpcDeps（最小暴露面），在自己的工厂函数里
   * 完成 registerToolSource / registerPromptSection / registerToolGuard / setPlanGate。
   * T02–T05 实装 routes/*.ts 后此方法无需改动（新增域才需要在这里加一行）。
   */
  private installRoutes(): void {
    const deps = this.buildDeps();
    const domainRoutes = [
      createMarketRoutes(deps),
      createSkillRoutes(deps),
      createPlanRoutes(deps),
      createGitRoutes(deps),
      // T11：行为守则提示词段（只注入，不新增方法）
      createBehaviorRoutes(deps),
      // T13：approval/memory + approval/forget
      createApprovalRoutes(deps),
      // T12：dirty worktree 守卫（只注册守卫，不新增方法）
      createDirtyWorktreeRoutes(deps),
      // T14：技能自检（必须在 createSkillRoutes 之后取到共享注册表）
      createSkillDoctorRoutes(deps),
      // T16：产物声明（artifact/list|declare|remove）
      createArtifactRoutes(deps),
      // v1.0：Checkpoint 时光倒流 & Local-Only 隐私锁
      createCheckpointRoutes(deps, {
        getTurnMeta: (turnId) => this.turnMeta.get(turnId),
      }),
      createPrivacyRoutes(deps, {
        isLocalOnly: () => this.localOnly,
        setLocalOnly: (next) => {
          this.localOnly = next;
        },
      }),
      // v1.5：本地混合知识库 RAG（rag/index|search|stats|clear + kb_search 工具）
      createRagRoutes(deps),
      // v1.5：并行多 Agent 扇出 & 多任务指挥台（subagent/fanout + mission/list|cancel）
      createMissionRoutes(deps, this.buildSubagentDeps(), this.harnessManager),
      // v1.5+：全球主流外部原生驱动 & 通用 ACP（harness/list|check|register|remove）
      createHarnessRoutes(this.harnessManager),
      // v2.0：Token 消耗热力图与用量聚合
      createUsageRoutes(this.usageStore),
    ];
    for (const routes of domainRoutes) {
      for (const [method, handler] of Object.entries(routes)) {
        // 内置 26 个方法优先；域名与其冲突时保留内置实现，避免被静默覆盖。
        if (this.isBuiltinMethod(method) || this.routes.has(method)) continue;
        this.routes.set(method, handler);
      }
    }
  }

  /** 是否为内置 switch 已处理的方法（域名不允许覆盖内置行为）。 */
  private isBuiltinMethod(method: string): boolean {
    return BUILTIN_METHODS.has(method);
  }

  /** 给业务模块的内核能力视图（禁止拿到整个 RpcServer）。 */
  private buildDeps(): RpcDeps {
    return {
      dataDir: () => resolveDataDir(),
      currentCwd: () => this.lastCwd,
      respond: (id: Id, result: unknown) => this.respond(id, result),
      respondError: (id: Id, code: number, message: string) => this.respondError(id, code, message),
      notify: (method: string, params: unknown) => this.notify(method, params),
      tools: this.baseTools,
      plugins: this.plugins,
      memory: this.memory,
      features: this.features,
      reloadMcp: () => this.reloadMcp(),
      mcpList: () => this.mcpList(),
      abortTurn: (turnId: string) => this.abortTurn(turnId),
      registerToolSource: (src: ToolSource) => {
        this.toolSources.push(src);
      },
      registerPromptSection: (fn: PromptSectionProvider) => {
        this.promptSectionProviders.push(fn);
      },
      registerToolGuard: (guard: ToolGuard) => {
        this.toolGuards.push(guard);
      },
      registerPreflightGuard: (guard: PreflightGuard) => {
        this.preflightGuards.push(guard);
      },
      setPlanGate: (gate: PlanGate) => {
        this.planGate = gate;
      },
    };
  }

  /** 收齐本轮提示词附加段（提供者抛错按「本轮不注入」处理，不影响主流程）。 */
  private collectPromptSections(): PromptSection[] {
    const sections: PromptSection[] = [];
    for (const provider of this.promptSectionProviders) {
      try {
        const section = provider();
        if (section && (section.body ?? "").trim()) sections.push(section);
      } catch {
        /* 单个提供者失败不影响其它段 */
      }
    }
    return sections;
  }

  /** 把多个守卫合成一条链；无守卫时返回 undefined（session 行为不变）。 */
  private composeToolGuard(): ToolGuard | undefined {
    if (!this.toolGuards.length) return undefined;
    const guards = [...this.toolGuards];
    return async (call, ctx) => {
      for (const guard of guards) {
        const verdict = await guard(call, ctx);
        if (verdict && verdict.allowed === false) {
          return { allowed: false, reason: verdict.reason ?? "denied_by_guard" };
        }
      }
      return { allowed: true };
    };
  }

  /**
   * 把多个 preflight 守卫合成一条链，**首个非空即返回**（顺序即注册顺序）。
   *
   * 为什么不是「收集所有理由」：preflight 的语义是「这次要不要问人」，只要有一个人
   * 说要问就够了；继续跑后面的守卫只会白花一次 git 查询，理由也会重复堆叠。
   * 无守卫时返回 undefined —— session 的策略分支逐字不变（零影响）。
   */
  private composePreflightGuards(): PreflightGuard | undefined {
    if (!this.preflightGuards.length) return undefined;
    const guards = [...this.preflightGuards];
    return async (call, ctx) => {
      for (const guard of guards) {
        const reason = await guard(call, ctx);
        if (reason) return reason;
      }
      return null;
    };
  }

  /** 中断指定 turn（plan 闸门等待期间同样生效）；不存在时返回 false。 */
  abortTurn(turnId: string): boolean {
    const controller = turnId ? this.controllers.get(turnId) : undefined;
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /** 无人值守执行一段提示词（定时任务用），返回最终文本。 */
  private async runHeadless(prompt: string): Promise<string> {
    const session = new Session(this.makeProvider(), this.createTools(0));
    let text = "";
    await session.runTurn(
      {
        input: prompt,
        approvalPolicy: "auto",
        memory: this.memory.retrieve(prompt, 3).map((m) => m.text),
      },
      {
        onDelta: (t) => {
          text += t;
        },
        onToolCall: () => {},
        onToolResult: () => {},
        onDone: () => {},
        onError: (message) => {
          text += `\n[错误] ${message}`;
        },
      },
    );
    return text.trim();
  }

  /**
   * 提示词来源信息的薄封装：只调用 resolvePrompt，不改签名校验与缓存核心逻辑。
   * forceRefresh=true 对齐 CLI `debug refresh-prompt` 的强制刷新语义。
   */
  private async promptInfo(model: string, forceRefresh: boolean) {
    const result = await resolvePrompt({
      model,
      forceRefresh,
      ...(forceRefresh ? { rollout: 100 } : {}),
    });
    return {
      source: result.source,
      templateId: result.template.id,
      version: result.template.version,
      meta: result.meta,
    };
  }

  /** 处理一行 NDJSON 请求。 */
  async handle(line: string): Promise<void> {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(line) as JsonRpcRequest;
    } catch {
      this.respondError(null, RPC_ERROR.PARSE_ERROR, "parse error");
      return;
    }
    const { id, method } = req;
    try {
      await this.ready;
      switch (method) {
        case METHODS.SESSION_CREATE: {
          const s = new Session(this.makeProvider(), this.createTools(0));
          this.sessions.set(s.id, s);
          this.respond(id, { sessionId: s.id });
          break;
        }
        case METHODS.TURN_START:
          await this.onTurnStart(id, req.params as TurnStartParams);
          break;
        case METHODS.TOOL_APPROVE: {
          const p = (req.params ?? {}) as ToolApproveParams;
          const pending = p.callId ? this.pendingApprovals.get(p.callId) : undefined;
          if (!pending) {
            this.respond(id, { accepted: false });
            break;
          }
          this.pendingApprovals.delete(p.callId);
          // T13：三态审批。scope 缺省 once（老客户端不传 = 与旧行为逐字节一致，不落记忆）。
          const scope = normalizeApprovalScope(p.scope);
          // 只有「批准 + 非 once」才写记忆；拒绝永远不产生记忆（否则拒一次反而被永久放行）。
          const remembered =
            p.approved === true && scope !== "once" ? this.rememberApproval(pending, scope) : undefined;
          pending.resolve(!!p.approved);
          this.respond(id, remembered ? { accepted: true, remembered } : { accepted: true });
          break;
        }
        case METHODS.DEBUG_SCHEMA:
          this.respond(id, PROTOCOL_SCHEMA);
          break;
        case METHODS.TURN_CANCEL: {
          const p = (req.params ?? {}) as { turnId?: string };
          const controller = p.turnId ? this.controllers.get(p.turnId) : undefined;
          if (!controller) {
            this.respond(id, { cancelled: false });
            break;
          }
          controller.abort();
          this.respond(id, { cancelled: true });
          break;
        }
        case METHODS.MEMORY_LIST:
          this.respond(id, this.memory.list());
          break;
        case METHODS.MEMORY_ADD: {
          const p = req.params as MemoryAddParams;
          const entry = this.memory.add(p?.text ?? "", p?.tags);
          this.respond(id, entry);
          break;
        }
        case METHODS.MEMORY_REMOVE: {
          const p = req.params as MemoryRemoveParams;
          this.respond(id, { removed: this.memory.remove(p?.id ?? "") });
          break;
        }
        case METHODS.MEMORY_CLEAR:
          this.memory.clear();
          this.respond(id, { ok: true });
          break;
        case METHODS.SCHEDULE_LIST:
          this.respond(id, this.scheduler.list());
          break;
        case METHODS.SCHEDULE_CREATE: {
          const p = req.params as ScheduleCreateParams;
          this.respond(id, this.scheduler.create(p));
          break;
        }
        case METHODS.SCHEDULE_REMOVE: {
          const p = req.params as ScheduleRemoveParams;
          this.respond(id, { removed: this.scheduler.remove(p?.id ?? "") });
          break;
        }
        case METHODS.SCHEDULE_TOGGLE: {
          const p = req.params as ScheduleToggleParams;
          this.respond(id, { ok: this.scheduler.setEnabled(p?.id ?? "", !!p?.enabled) });
          break;
        }
        case METHODS.SCHEDULE_RUN: {
          const p = req.params as ScheduleRemoveParams;
          this.respond(id, await this.scheduler.runNow(p?.id ?? ""));
          break;
        }
        case METHODS.PLUGIN_LIST:
          this.respond(id, this.plugins.list());
          break;
        case METHODS.PLUGIN_SET: {
          const p = req.params as PluginSetParams;
          this.respond(id, { ok: await this.plugins.setEnabled(p?.id ?? "", !!p?.enabled) });
          break;
        }
        case METHODS.PLUGIN_RELOAD:
          await this.plugins.reload();
          this.respond(id, { ok: true });
          break;
        case METHODS.CONTEXT_COMPRESS: {
          const p = req.params as CompressParams;
          this.respond(id, compressHistory(p?.messages ?? [], p?.keep));
          break;
        }
        case METHODS.MCP_LIST:
          this.respond(id, await this.mcpList());
          break;
        case METHODS.MCP_ADD: {
          const p = req.params as McpAddParams;
          const name = String(p?.name ?? "").trim();
          const command = String(p?.command ?? "").trim();
          if (!name || !command) {
            this.respondError(id, RPC_ERROR.INVALID_PARAMS, "name and command required");
            break;
          }
          const config = await loadMcpConfig(this.mcpConfigPath);
          config.servers[name] = {
            command,
            args: Array.isArray(p.args) ? p.args.map(String) : [],
            ...(p.env && typeof p.env === "object" ? { env: p.env } : {}),
          };
          await saveMcpConfig(this.mcpConfigPath, config);
          await this.reloadMcp();
          const error = this.mcp?.errors.find((e) => e.startsWith(`${name}:`));
          this.respond(id, { ok: !error, error });
          break;
        }
        case METHODS.MCP_REMOVE: {
          const p = req.params as McpRemoveParams;
          const config = await loadMcpConfig(this.mcpConfigPath);
          const name = String(p?.name ?? "").trim();
          const existed = !!config.servers[name];
          delete config.servers[name];
          await saveMcpConfig(this.mcpConfigPath, config);
          await this.reloadMcp();
          this.respond(id, { ok: existed });
          break;
        }
        case METHODS.MCP_TEST: {
          const p = req.params as McpTestParams;
          const name = String(p?.name ?? "").trim();
          const config = await loadMcpConfig(this.mcpConfigPath);
          const cfg = (name && config.servers[name]) || {
            command: String(p?.command ?? "").trim(),
            args: Array.isArray(p?.args) ? p.args.map(String) : [],
          };
          if (!cfg.command) {
            this.respond(id, { ok: false, tools: [], error: "缺少 command" });
            break;
          }
          let client: McpClient | undefined;
          try {
            client = await McpClient.connect(name || "test", cfg);
            const tools = await client.listTools();
            this.respond(id, { ok: true, tools: tools.map((t) => t.name) });
          } catch (err) {
            this.respond(id, { ok: false, tools: [], error: (err as Error).message });
          } finally {
            client?.close();
          }
          break;
        }
        case METHODS.MCP_RELOAD:
          await this.reloadMcp();
          this.respond(id, { ok: true });
          break;
        case METHODS.STATUS_GET: {
          let provider = "mock";
          try {
            provider = this.makeProvider().name;
          } catch {
            provider = "unavailable";
          }
          this.respond(id, {
            provider,
            model: this.lastModel,
            memoryCount: this.memory.list().length,
            scheduleCount: this.scheduler.list().length,
            pluginCount: this.plugins.list().length,
            tools: this.createTools(0).list().map((t) => t.name),
          });
          break;
        }
        case METHODS.PROMPT_GET: {
          const p = (req.params ?? {}) as { model?: string };
          this.respond(id, await this.promptInfo(String(p?.model || this.lastModel), false));
          break;
        }
        case METHODS.PROMPT_REFRESH: {
          const p = (req.params ?? {}) as { model?: string };
          this.respond(id, await this.promptInfo(String(p?.model || this.lastModel), true));
          break;
        }
        default: {
          // P1 接缝：各域注册的方法（market/* / skill/* / plan/* / git/*）。
          // 未注册的未知方法仍返回 METHOD_NOT_FOUND，不误吞。
          const handler = this.routes.get(method);
          if (!handler) {
            this.respondError(id, RPC_ERROR.METHOD_NOT_FOUND, `method not found: ${method}`);
            break;
          }
          const result = await handler(req.params);
          this.respond(id, result);
          break;
        }
      }
    } catch (err) {
      this.respondError(id ?? null, RPC_ERROR.INTERNAL_ERROR, (err as Error).message);
    }
  }

  private async onTurnStart(id: Id, params: TurnStartParams): Promise<void> {
    if (!params?.input) {
      this.respondError(id, RPC_ERROR.INVALID_PARAMS, "input required");
      return;
    }
    const harnessId = (params.harness || "native").trim() || "native";
    if (this.localOnly && harnessId !== "native") {
      this.respondError(
        id,
        RPC_ERROR.INVALID_PARAMS,
        `local_only_privacy_lock: Local-Only 隐私锁已开启，已阻断外部驱动 ${harnessId}`,
      );
      return;
    }
    if (
      this.localOnly &&
      harnessId === "native" &&
      !isProviderAllowedInLocalOnly(process.env.FUSION_PROVIDER, process.env.FUSION_BASE_URL)
    ) {
      this.respondError(
        id,
        RPC_ERROR.INVALID_PARAMS,
        "local_only_privacy_lock: Local-Only 隐私锁已开启，已阻断外网模型请求（请切换至 Ollama / LM Studio 或关闭隐私锁）",
      );
      return;
    }
    let session = params.sessionId ? this.sessions.get(params.sessionId) : undefined;
    if (!session) {
      session = new Session(this.makeProvider(), this.createTools(0));
      this.sessions.set(session.id, session);
    }
    const active = session;
    const turnId = randomUUID();
    const controller = new AbortController();
    this.controllers.set(turnId, controller);
    this.turnMeta.set(turnId, { sessionId: active.id, prompt: params.input });
    this.activeTurns++;
    this.activeTurnId = turnId;
    this.lastModel = params.model || this.lastModel;
    const history: ChatMessage[] = Array.isArray(params.history)
      ? params.history
          .filter((h) => h && typeof h.text === "string" && h.text.trim())
          .map((h) => ({ role: h.role === "assistant" ? "assistant" : "user", content: h.text }))
      : [];
    const cwd = params.cwd || process.cwd();
    this.lastCwd = cwd;
    // 自动读取 AGENTS.md / Q.md / CLAUDE.md，与客户端传入的持久指令合并。
    const projectNotes = await readProjectInstructions(cwd);
    const persistentInstructions =
      [params.persistentInstructions, projectNotes].filter(Boolean).join("\n\n") || undefined;
    // P1 接缝：plan 模式在 flag 关闭时按 normal 执行并回传 warning（不静默改变语义）。
    const planEnabled = featureOn(this.features, "plan_mode");
    const requestedMode = params.mode === "plan" ? "plan" : "normal";
    const mode = requestedMode === "plan" && !planEnabled ? "normal" : requestedMode;
    const warning =
      requestedMode === "plan" && !planEnabled ? "plan_mode disabled: executed as normal" : undefined;
    // 先返回 turnId，再异步推送流式事件。
    const started: TurnStartResult = { sessionId: active.id, turnId, ...(warning ? { warning } : {}) };
    this.respond(id, started);

    if (harnessId !== "native") {
      void this.harnessManager.runTurn(
        harnessId,
        {
          qSessionId: active.id,
          prompt: params.input,
          cwd,
          model: params.model,
          reasoningEffort: params.reasoningEffort,
          signal: controller.signal,
        },
        {
          onDelta: (text) => this.notify(NOTIFICATIONS.TURN_DELTA, { turnId, text }),
          onThinking: () => {
            const now = Date.now();
            if (now - (this.lastThinkingAt.get(turnId) ?? 0) < 400) return;
            this.lastThinkingAt.set(turnId, now);
            this.notify(NOTIFICATIONS.TURN_THINKING, { turnId });
          },
          onToolEvent: (name) =>
            this.notify(NOTIFICATIONS.TURN_TOOL_CALL, {
              turnId,
              call: { id: randomUUID(), name, args: {} },
              decision: "auto",
            }),
          onDone: (finalText) => {
            this.controllers.delete(turnId);
            this.turnMeta.delete(turnId);
            this.lastThinkingAt.delete(turnId);
            this.notify(NOTIFICATIONS.TURN_DONE, { turnId, stopReason: "end_turn", finalText });
            this.endTurn();
          },
          onError: (message) => {
            this.controllers.delete(turnId);
            this.turnMeta.delete(turnId);
            this.lastThinkingAt.delete(turnId);
            this.notify(NOTIFICATIONS.TURN_ERROR, { turnId, message });
            this.endTurn();
          },
        },
      );
      return;
    }

    const toolGuard = this.composeToolGuard();
    const preflightGuard = this.composePreflightGuards();
    void active.runTurn(
      {
        input: params.input,
        model: params.model,
        reasoningEffort: params.reasoningEffort,
        approvalPolicy: params.approvalPolicy,
        cwd,
        // 授权 B（T05）：透传 turnId，使 plan/proposed.turnId、plan 闸门 key
        // 与客户端回传三者完全一致（T04 Known Issue 1）。
        turnId,
        persistentInstructions,
        history,
        memory: this.memory.retrieve(params.input, 5).map((m) => m.text),
        signal: controller.signal,
        // P1 接缝：模式、提示词附加段、守卫链与 plan 闸门（模块注册，缺省不生效）。
        mode,
        extraSections: this.collectPromptSections(),
        ...(toolGuard ? { toolGuard } : {}),
        // T12：dirty worktree 这类「光看参数判断不了、要问用户」的守卫走 preflight，
        // 在 Policy 之后、onToolCall 之前把 auto 抬成 ask。
        ...(preflightGuard ? { preflightGuard } : {}),
        ...(this.planGate ? { planGate: this.planGate } : {}),
      },
      {
        onDelta: (text) => this.notify(NOTIFICATIONS.TURN_DELTA, { turnId, text }),
        onThinking: () => {
          // 思考片段很密集，UI 只需要一个「正在思考」信号，按 400ms 节流。
          const now = Date.now();
          if (now - (this.lastThinkingAt.get(turnId) ?? 0) < 400) return;
          this.lastThinkingAt.set(turnId, now);
          this.notify(NOTIFICATIONS.TURN_THINKING, { turnId });
        },
        onToolCall: (callId, name, args, decision, info, preview) =>
          this.notify(NOTIFICATIONS.TURN_TOOL_CALL, {
            turnId,
            call: { id: callId, name, args },
            decision,
            ...(info ? { risk: info.risk, reasons: info.reasons } : {}),
            ...(preview ? { preview } : {}),
          }),
        // T13：审批回路。先查记忆（只作用于 ask 级调用——本回调仅由 ask 触发，
        // Policy 判 deny 的调用根本到不了这里，因此 deny 永远不会被记忆放行）。
        onApprovalRequired: (call) =>
          new Promise<boolean>((resolve) => {
            const via = this.approvals.allows(cwd, call.name);
            if (via) {
              const key = via === "folder" ? cwd : approvalKey(cwd, call.name);
              this.notify(NOTIFICATIONS.TURN_TOOL_AUTO, {
                turnId,
                callId: call.id,
                name: call.name,
                via,
                key,
                folder: cwd,
              });
              resolve(true);
              return;
            }
            this.pendingApprovals.set(call.id, {
              turnId,
              resolve,
              toolName: call.name,
              folder: cwd,
            });
          }),
        onToolResult: (result) => this.notify(NOTIFICATIONS.TURN_TOOL_RESULT, { turnId, result }),
        // P1 接缝：plan 阶段模型交卷 → 通知客户端等待人审（plan 状态机由 T04 驱动）。
        onPlanProposed: (plan) =>
          this.notify(NOTIFICATIONS.PLAN_PROPOSED, {
            turnId,
            planId: plan.planId,
            mode: plan.mode,
            steps: plan.steps,
            explored: plan.explored,
            readonly: plan.readonly,
          }),
        onDone: (stopReason, finalText, stats) => {
          const meta = this.turnMeta.get(turnId);
          this.controllers.delete(turnId);
          this.turnMeta.delete(turnId);
          this.lastThinkingAt.delete(turnId);
          this.rejectApprovals(turnId);
          try {
            const inp = stats?.inputTokens ?? estimateTokens(meta?.prompt || params.input || "");
            const out = stats?.outputTokens ?? estimateTokens(finalText || "");
            this.usageStore.record({
              sessionId: active.id,
              convTitle: (meta?.prompt || params.input || "").slice(0, 60),
              model: params.model || this.lastModel || "default",
              inputTokens: inp,
              outputTokens: out,
              cacheReadTokens: stats?.cacheReadTokens ?? 0,
              cacheWriteTokens: stats?.cacheWriteTokens ?? 0,
              durationMs: (stats as { elapsedMs?: number; durationMs?: number } | undefined)?.elapsedMs ?? (stats as { durationMs?: number } | undefined)?.durationMs ?? 0,
            });
          } catch {}
          this.notify(NOTIFICATIONS.TURN_DONE, {
            turnId,
            stopReason,
            finalText,
            ...(stats ? { stats } : {}),
          });
          this.endTurn();
        },
        onError: (message) => {
          this.controllers.delete(turnId);
          this.turnMeta.delete(turnId);
          this.lastThinkingAt.delete(turnId);
          this.rejectApprovals(turnId);
          this.notify(NOTIFICATIONS.TURN_ERROR, { turnId, message });
          this.endTurn();
        },
      },
    );
  }
}

/** 以 stdio NDJSON 方式运行服务（供 Electron 或测试脚本通过管道连接）。 */
export function serveStdio(): void {
  const transport = new StdioTransport();
  const server = new RpcServer(transport);
  let closed = false;
  const maybeExit = () => {
    if (closed && server.activeTurns === 0) {
      server.stop?.();
      process.exit(0);
    }
  };
  server.onIdle = maybeExit;
  transport.onClose = () => {
    closed = true;
    maybeExit();
  };
}
