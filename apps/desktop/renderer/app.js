// 渲染进程：Q 的聊天界面。
// 通过 preload 暴露的最小桥收发 NDJSON JSON-RPC；本地持久化对话、主题与偏好。
const api = window.fusion || { send() {}, onLine() {}, openExternal() {} };

/* ================= 常量与状态 ================= */
const LS = {
  theme: "q.theme",
  model: "q.model",
  approval: "q.approval",
  deep: "q.deep",
  effort: "q.effort",
  sidebar: "q.sidebar",
  convs: "q.convs",
  active: "q.active",
  lang: "q.lang",
  workspace: "q.workspace",
  shortcuts: "q.shortcuts",
  autoCompress: "q.autoCompress",
  mode: "q.mode",
  density: "q.density",
  wrapCode: "q.wrapCode",
  sendKey: "q.sendKey",
  restore: "q.restore",
  drafts: "q.drafts",
  instructions: "q.instructions",
  setupDismissed: "q.setupDismissed",
  wizardSeen: "q.wizardSeen",
  sidePanel: "q.sidePanel",
  spWidth: "q.spWidth",
  spSection: "q.spSection",
};

/** 可配置的快捷键动作与默认组合。 */
const SHORTCUT_ACTIONS = [
  { id: "newChat", label: "新对话", def: "Ctrl+N" },
  { id: "palette", label: "搜索对话 / 命令面板", def: "Ctrl+K" },
  { id: "sidebar", label: "收起 / 展开侧边栏", def: "Ctrl+B" },
  { id: "settings", label: "打开设置", def: "Ctrl+," },
  { id: "shortcuts", label: "键盘快捷键", def: "Ctrl+/" },
  { id: "stop", label: "停止生成", def: "Esc" },
];

const MODELS = [
  { id: "mock-echo-1", name: "本地演示", desc: "mock Provider · 离线回显" },
  { id: "config-default", name: "按推理配置", desc: "使用设置中的 Provider / 模型" },
  { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", desc: "Anthropic 风格提示词" },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol", desc: "Codex 风格提示词" },
];

const SEND_ICON =
  '<svg class="ico" style="width:18px;height:18px"><use href="#i-arrow-up"></use></svg>';
const STOP_ICON =
  '<svg class="ico" style="width:16px;height:16px"><use href="#i-stop"></use></svg>';
const DEEP_INSTRUCTION = "在回答前先给出简短的推理要点（最多 5 条），再给出最终结论。";

function read(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}
function write(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 存储不可用时静默降级 */
  }
}
function readJSON(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v ? JSON.parse(v) : fallback;
  } catch {
    return fallback;
  }
}

const state = {
  theme: read(LS.theme, "light"),
  model: read(LS.model, "config-default"),
  approval: read(LS.approval, "auto"),
  deep: read(LS.deep, "0") === "1",
  // 思考强度：0 简洁 / 1 均衡 / 2 深度（放在模型菜单里，与模型选择同处）
  effort: Math.max(0, Math.min(2, Number(read(LS.effort, "1")) | 0)),
  sidebarOpen: read(LS.sidebar, "1") !== "0",
  convs: sanitizeConvs(readJSON(LS.convs, [])),
  // 关闭「启动时恢复上次会话」后，本次启动从新对话开始（历史仍保留在侧边栏）。
  activeId: read(LS.restore, "1") === "0" ? "" : read(LS.active, ""),
  lang: read(LS.lang, "zh-CN"),
  density: read(LS.density, "comfortable") === "compact" ? "compact" : "comfortable",
  wrapCode: read(LS.wrapCode, "0") === "1",
  sendKey: read(LS.sendKey, "enter") === "ctrl" ? "ctrl" : "enter",
  restoreSession: read(LS.restore, "1") !== "0",
  providerConfig: null,
  attachments: [],
  showArchived: false,
  workspace: read(LS.workspace, ""),
  autoCompress: Number(read(LS.autoCompress, "128000")) || 0,
  // T05：执行模式（normal / plan）。plan 走内核的 plan-first 状态机。
  mode: read(LS.mode, "normal") === "plan" ? "plan" : "normal",
  // 每个会话独立保存未发送的草稿，切换会话不丢失。
  drafts: (() => {
    const v = readJSON(LS.drafts, {});
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  })(),
  instructions: read(LS.instructions, ""),
  sidePanelOpen: read(LS.sidePanel, "1") !== "0",
  appSettings: { minimizeToTray: false, autoLaunch: false, zoom: 100, notifyDone: false, notifyBackground: true },
  /** 正在录制新组合键的动作 id。 */
  recordingShortcut: "",
};

// 合并默认快捷键与用户自定义项。
state.shortcuts = { ...Object.fromEntries(SHORTCUT_ACTIONS.map((a) => [a.id, a.def])), ...readJSON(LS.shortcuts, {}) };

let activeConv = state.convs.find((c) => c.id === state.activeId) || null;
let sessionId = null;
let currentTurnId = null;
let busy = false;
let currentAssistant = null;
let currentAssistantItem = null;
let renderRaf = 0;
let saveTimer = 0;
let toastTimer = 0;
const toolCards = new Map();
const runtimeSessions = new Map();

/* ================= 界面文案（zh-CN / en-US） ================= */
// 未提供翻译的语言统一回退到 English。
const EN = {
  "全面升级界面排版与交互：完整支持 Markdown 表格、引用块、分割线与任务列表；全站下拉框与设置开关升级为专属暖陶土控件。": "Upgraded typography and UI controls: full Markdown tables, blockquotes, horizontal rules, and task lists, plus custom terracotta dropdowns and toggle switches.",
  "新增 Token 消耗贪吃蛇热力图与多维洞察：提供 60fps 贪吃蛇动画、缓存命中仪表盘、24 小时高峰分布、模型占比与单日会话下钻。": "Added Token usage heatmap with 60fps contribution snake animation, cache savings ring, 24-hour activity peaks, model breakdown, and daily drill-down.",
  "新增多模型同屏对比与统一命令面板（Ctrl+K），支持一键采纳回复与快捷键直达。": "Added side-by-side multi-model Compare Mode and unified Command Palette (Ctrl+K) with one-click adopt.",
  "升级本地知识库检索与生成稳定性：支持代码与文档结构化分块检索，避免独立创作任务空转并支持空回复自动重试。": "Improved local knowledge base search with structured chunking, prevented unnecessary tool calls on standalone creative tasks, and added automatic retry for empty replies.",
  "提供 Windows 正式安装包，内置全新无边框暗黑暖陶土风格安装与卸载向导，卸载默认保护本地对话与配置数据。": "Added Windows installer with custom frameless dark terracotta install and uninstall UI, preserving local chats and settings by default.",
  "新对话": "New chat",
  "搜索对话": "Search chats",
  "搜索对话…": "Search chats…",
  "设置": "Settings",
  "关闭": "Close",
  "菜单": "Menu",
  "收起 / 展开侧边栏 (Ctrl+B)": "Toggle sidebar (Ctrl+B)",
  "切换侧边栏": "Toggle sidebar",
  "后退": "Back",
  "前进": "Forward",
  "最小化": "Minimize",
  "最大化": "Maximize",
  "本地会话": "Local session",
  "· 本地会话": "· Local session",
  "等待内核…": "Waiting for kernel…",
  "本地内核 · stdio JSON-RPC": "Local kernel · stdio JSON-RPC",
  "就绪": "Ready",
  "生成中…": "Generating…",
  "无限可能，即刻生成": "Infinite possibilities, made in an instant.",
  "把任务交给 Q —— 它会规划步骤、调用工具，在你的工作区里把事做完。":
    "Hand the task to Q — it plans steps, uses tools, and gets things done in your workspace.",
  "梳理项目结构": "Map the project",
  "读取目录并总结模块职责": "Read the tree and summarize modules",
  "解释配置文件": "Explain config",
  "读懂 package.json 的脚本": "Understand package.json scripts",
  "写一个测试文件": "Write a test file",
  "验证工具调用与写入链路": "Verify tool calls and file writes",
  "检查运行环境": "Check environment",
  "确认 Node 与系统版本": "Confirm Node and OS versions",
  "给 Q 发送消息…": "Message Q…",
  "附加文本文件作为上下文": "Attach a text file as context",
  "附件": "Attachments",
  "深度思考": "Deep thinking",
  "开启后先给出推理要点，再给结论": "Show reasoning points before the answer",
  "发送": "Send",
  "本地演示": "Local demo",
  "按推理配置": "Use inference settings",
  "mock Provider · 离线回显": "Mock provider · offline echo",
  "使用设置中的 Provider / 模型": "Use the provider and model from settings",
  "Anthropic 风格提示词": "Anthropic-style prompt",
  "Codex 风格提示词": "Codex-style prompt",
  "Q 可能会出错，请核查重要信息。": "Q can make mistakes. Please double-check important information.",
  "关闭窗口": "Close window",
  "语言": "Language",
  "推理配置": "Inference",
  "查看更新日志": "View changelog",
  "了解更多": "Learn more",
  "关于 Q": "About Q",
  "使用教程": "Tutorial",
  "使用条款": "Terms of use",
  "隐私政策": "Privacy policy",
  "键盘快捷键": "Keyboard shortcuts",
  "偏好": "Preferences",
  "通用": "General",
  "工具审批": "Tool approvals",
  "本机": "This computer",
  "数据": "Data",
  "关于": "About",
  "外观": "Appearance",
  "主题": "Theme",
  "跟随系统": "System",
  "浅色": "Light",
  "深色": "Dark",
  "界面语言": "Interface language",
  "简体中文": "Simplified Chinese",
  "保存配置": "Save",
  "默认模型": "Default model",
  "最大输出 tokens": "Max output tokens",
  "Mock（本地回显）": "Mock (local echo)",
  "OpenAI 兼容（DeepSeek 等）": "OpenAI-compatible (DeepSeek, etc.)",
  "OpenAI Responses": "OpenAI Responses",
  "自定义端点（OpenAI 兼容 / 中转站）": "Custom endpoint (OpenAI-compatible / relay)",
  "选择真实 Provider 并填写 Base URL/API Key 后，Q 将调用 API 而非本地回显。":
    "Select a real provider and fill in the Base URL / API Key; Q will call the API instead of local echo.",
  "https://xxx/v1（Responses 端点）": "https://xxx/v1 (Responses endpoint)",
  "https://api.deepseek.com/v1 或中转站地址": "https://api.deepseek.com/v1 or a relay URL",
  "保存后对新会话生效；密钥仅保存在本机应用数据目录。":
    "Applies to new sessions. The API key is stored only in this app's local data folder.",
  "当前会话模型": "Session model",
  "实际请求模型": "Effective model",
  "选择「按推理配置」使用上面的 Provider 与默认模型。":
    "Choose “Use inference settings” to use the provider and model above.",
  "自动放行低风险，拒绝高风险": "Allow low risk, deny high risk",
  "中高风险都先询问": "Ask for medium and high risk",
  "全部拒绝（安全模式）": "Deny all (safe mode)",
  "MCP 外部工具在 auto 模式下仍会请求确认。": "External MCP tools still ask for confirmation in auto mode.",
  "仅删除本机保存的会话记录，不影响工作区文件。": "Only deletes local chat records; workspace files are untouched.",
  "清除所有本地对话": "Clear all local chats",
  "名称": "Name",
  "内核": "Kernel",
  "提示词": "Prompt",
  "里程碑": "Milestones",
  "服务端下发 → 本地缓存 → 内嵌": "Server → local cache → embedded",
  "提示词版本": "Prompt version",
  "强制刷新提示词": "Force refresh prompt",
  "刷新中…": "Refreshing…",
  "检查中…": "Checking…",
  "检查失败": "Check failed",
  "M1 – M6 已通过": "M1 – M6 passed",
  "选择语言": "Choose your language",
  "打开设置": "Open settings",
  "关闭弹窗 / 菜单": "Close dialogs / menus",
  "发送消息": "Send message",
  "更新日志": "Changelog",
  "工具": "Tools",
  "模型": "Models",
  "会话": "Sessions",
  "今天": "Today",
  "昨天": "Yesterday",
  "最近 7 天": "Last 7 days",
  "更早": "Earlier",
  "对话": "Chat",
  "没有匹配的对话": "No matching chats",
  "还没有对话": "No chats yet",
  "你开始的会话会显示在这里": "Sessions you start will show up here",
  "删除对话": "Delete chat",
  "请等待当前回复结束": "Please wait for the current reply",
  "对话已删除": "Chat deleted",
  "复制": "Copy",
  "重新生成": "Regenerate",
  "自动": "Auto",
  "待批准": "Pending",
  "已拒绝": "Denied",
  "参数": "Arguments",
  "批准": "Approve",
  "拒绝": "Deny",
  "已批准该工具调用": "Tool call approved",
  "已拒绝该工具调用": "Tool call denied",
  "结果": "Result",
  "(无输出)": "(no output)",
  "移除": "Remove",
  "审批策略已更新": "Approval policy updated",
  "没有可清除的对话": "No chats to clear",
  "确定清除所有本地对话？此操作不可撤销。": "Clear all local chats? This cannot be undone.",
  "已清除所有对话": "All chats cleared",
  "已开启深度思考": "Deep thinking on",
  "已关闭深度思考": "Deep thinking off",
  "最多附加 3 个文件": "Up to 3 files",
  "代码已复制": "Code copied",
  "已复制": "Copied",
  "内核已连接": "Kernel connected",
  "内核未连接": "Kernel disconnected",
  "请填写 Base URL": "Enter a Base URL",
  "请填写默认模型": "Enter a default model",
  "远程端点请填写 API Key": "Enter an API Key for remote endpoints",
  "推理配置已保存（新会话生效）": "Inference settings saved (applies to new sessions)",
  "更新日志": "Changelog",
  "新增 Claude 风格账户菜单：设置、语言、推理配置、更新日志、了解更多。":
    "Claude-style account menu: Settings, Language, Inference, Changelog and Learn more.",
  "设置为双栏布局，统一主题、语言、Provider、审批与数据管理。":
    "Two-pane Settings with theme, language, provider, approvals and data management.",
  "推理配置支持 Mock / Anthropic / OpenAI 兼容（DeepSeek 等）。":
    "Inference supports Mock, Anthropic and OpenAI-compatible providers (DeepSeek, etc.).",
  "语言切换、键盘快捷键（Ctrl+/）与更新日志上线。": "Language switching, keyboard shortcuts (Ctrl+/) and changelog.",
  "无边框窗口、自绘标题栏与窗口按钮。": "Frameless window with custom title bar and window controls.",
  "提示词服务端下发、本地缓存与签名校验。": "Server-delivered prompts with local cache and signature verification.",
  "工具执行、审批策略与 Electron 桌面壳。": "Tool execution, approval policy and the Electron shell.",
  "Anthropic 流式 Provider 与工具调用协议。": "Streaming Anthropic provider and tool-call protocol.",
  "本地会话持久化、搜索与模型选择。": "Local chat persistence, search and model selection.",
  "stdio NDJSON JSON-RPC 内核与会话状态机。": "stdio NDJSON JSON-RPC kernel and session state machine.",
  "能力": "Capabilities",
  "长期记忆": "Long-term memory",
  "自动化": "Automation",
  "扩展": "Extensions",
  "新增记忆": "New memory",
  "添加": "Add",
  "清空记忆": "Clear memory",
  "已记住": "Remembered",
  "任务列表": "Tasks",
  "创建定时任务": "Create task",
  "名称": "Name",
  "任务内容": "Task prompt",
  "间隔（分钟）": "Interval (minutes)",
  "当前内核": "Kernel",
  "运行时": "Runtime",
  "检测中…": "Detecting…",
  "插件": "Plugins",
  "重新加载": "Reload",
  "子代理": "Subagents",
  "执行中": "Running",
  "已完成": "Done",
  "失败": "Failed",
  "运行": "Run",
  "停用": "Disable",
  "启用": "Enable",
  "已启用": "Enabled",
  "未启用": "Disabled",
  "搜索对话或输入命令…": "Search chats or type a command…",
  "命令": "Commands",
  "对话": "Chats",
  "没有匹配结果": "No results",
  "还没有记忆。添加后会自动注入相关对话。": "No memories yet. Added memories are injected into related chats.",
  "还没有定时任务。": "No scheduled tasks yet.",
  "跨会话记住的偏好与事实，会按相关度自动注入每一轮对话。": "Preferences and facts remembered across chats, injected by relevance.",
  "无人值守定时执行任务，结果保存在本机。": "Run tasks unattended on a schedule; results stay on this device.",

  /* ---- T05：扩展页三 tab / 市场 / 来源 ---- */
  "已安装": "Installed",
  "市场": "Marketplace",
  "来源": "Sources",
  "扩展市场": "Extension marketplace",
  "本地安装": "Install from folder",
  "索引来源": "Index sources",
  "加载位置": "Load locations",
  "安装不等于启用：安装后扩展处于未启用状态，需要手动启用才会加载到当前进程。":
    "Installing is not enabling: an installed extension stays disabled until you enable it.",
  "填写包含 manifest.json（插件 / MCP）或 SKILL.md（技能）的本地目录。":
    "Point to a folder containing manifest.json (plugin / MCP) or SKILL.md (skill).",
  "优先级：工作区索引 > 数据目录索引 > 空。工作区索引只读，不会被复制到数据目录。":
    "Precedence: workspace index > data-dir index > empty. The workspace index is read-only.",
  "已安装扩展、技能与插件的实际读取位置；启停状态以 installed.json 为唯一事实源。":
    "Where installed extensions, skills and plugins are read from; enabled state lives in installed.json.",
  "搜索名称 / 描述": "Search name / description",
  "同步索引": "Sync index",
  "校验目录": "Validate folder",
  "安装": "Install",
  "卸载": "Remove",
  "已安装未启用": "Installed, disabled",
  "可更新": "Update available",
  "索引问题": "Index issue",
  "没有匹配的扩展。": "No matching extensions.",
  "索引为空：可同步远程索引，或用下方「本地安装」直接装本地目录。":
    "Index is empty — sync a remote index, or install a local folder below.",
  "当前生效来源": "Active source",
  "优先级": "Precedence",
  "最近同步": "Last synced",
  "新鲜度": "Freshness",
  "正常": "OK",
  "可能过期（已降级使用缓存）": "Possibly stale (using cache)",
  "（未同步）": "(never synced)",
  "已安装扩展": "Installed extensions",
  "启停事实源": "Enabled-state source of truth",
  "数据目录技能": "Data-dir skills",
  "工作区技能": "Workspace skills",
  "计划文件": "Plan file",

  /* ---- T05：计划模式与 Plan 卡片 ---- */
  "普通模式": "Normal mode",
  "计划模式": "Plan mode",
  "计划待批准": "Plan awaiting approval",
  "批准并执行": "Approve & run",
  "重新规划": "Re-plan",
  "取消本轮": "Cancel turn",
  "＋ 添加步骤": "＋ Add step",
  "删除该步骤": "Delete this step",
  "重新规划时给模型的反馈（可选）": "Feedback for re-planning (optional)",
  "切换计划模式（Shift+Tab）：先只读探索并产出计划再执行":
    "Toggle plan mode (Shift+Tab): explore read-only, then propose a plan",

  /* ---- T13：审批三态与审批记忆 ---- */
  "记住": "Remember",
  "信任此文件夹": "Trust this folder",
  "已记住": "Remembered",
  "已信任文件夹": "Folder trusted",
  "已记住并批准该工具调用": "Remembered & approved",
  "点击撤销这条审批记忆": "Click to forget this remembered approval",
  "记住这个工具：该目录内同类调用不再询问":
    "Remember this tool: stop asking for it in this folder",
  "该目录内所有待批准操作将自动放行":
    "Every pending approval in this folder will be auto-approved",
  "已撤销该条审批记忆": "Forgot that remembered approval",
  "该调用已自动放行（审批记忆），本次点击未生效":
    "This call was auto-approved by approval memory; this click had no effect",

  /* ---- T16：产物面板 ---- */
  "产物": "Artifacts",
  "还没有产物。让 agent 声明一个 design / slides / doc 交付物后，会出现在这里。":
    "No artifacts yet. Once the agent declares a design / slides / doc deliverable, it shows up here.",
  "关联文件": "Files",
  "未声明文件": "No files declared",
  "无（该产物没有声明任何能力位）": "None (no capabilities declared)",
  "契约": "Contract",
  "创建于": "Created",
  "打开": "Open",
  "在文件夹中显示": "Show in folder",
  "此产物不支持导出": "This artifact does not support export",
  "工作区": "Workspace",
  "用户目录": "User data",
  "设计": "Design",
  "演示": "Slides",
  "文档": "Doc",
  "表格": "Sheet",
  "页面": "Page",
  "可导出到本地": "Exportable locally",
  "支持本地批注": "Local comments",
  "含预览资源": "Preview assets",
  "底部工具条": "Bottom toolbar",
  "满版铺开": "Full bleed",
  "适合打印": "Print friendly",

  /* ---- 个性化 / 引导 / 滚动 ---- */
  "个性化": "Personalization",
  "给 Q 的长期指令": "Custom instructions for Q",
  "例如：回答简洁，优先给出可执行步骤；涉及代码时先说明改动范围。":
    "e.g. Keep answers concise and actionable; for code, state the scope of changes first.",
  "附加到每一轮请求，只保存在本机，不会上传。":
    "Appended to every request. Stored locally and never uploaded.",
  "当前使用本地演示模型，配置 API 后可以处理真实任务。":
    "You're using the local demo model. Configure an API to handle real tasks.",
  "去配置": "Set up",
  "关闭提示": "Dismiss",
  "回到底部": "Back to bottom",

  /* ---- 侧边栏 / 输入区 / 设置搜索 ---- */
  "项目": "Projects",
  "自定义": "Customize",
  "更多": "More",
  "选择文件夹": "Choose folder",
  "选择工作文件夹": "Choose a workspace folder",
  "当前工作区；点击切换": "Current workspace; click to change",
  "描述要构建、修改或修复的内容": "Describe something to build, change, or fix",
  "自动审批": "Auto-approve",
  "询问后执行": "Ask first",
  "拒绝执行": "Deny",
  "搜索设置…": "Search settings…",
  "深度思考：先给出推理要点": "Deep thinking: outline reasoning first",
  "计划模式（Shift+Tab）": "Plan mode (Shift+Tab)",

  /* ---- 外观 / 通知 / 数据 ---- */
  "界面缩放": "UI scale",
  "消息密度": "Message density",
  "舒适": "Comfortable",
  "紧凑": "Compact",
  "代码块自动换行": "Wrap code blocks",
  "发送键": "Send key",
  "Enter 发送": "Enter to send",
  "Ctrl+Enter 发送": "Ctrl+Enter to send",
  "启动时恢复上次会话": "Restore last chat on launch",
  "通知": "Notifications",
  "任务完成时发送桌面通知": "Desktop notification when a turn finishes",
  "仅当窗口在后台时通知": "Only notify while in the background",
  "通知走系统通知中心，内容只包含会话标题，不会上传。":
    "Notifications use the system center; only the chat title is included and nothing is uploaded.",
  "本地数据": "Local data",
  "对话占用": "Chat storage",
  "导出全部对话": "Export all chats",
  "导入对话": "Import chats",
  "打开数据目录": "Open data folder",
  "导出为 JSON（包含全部会话）；导入按会话 ID 合并，不会覆盖更新的本地记录。":
    "Exported as JSON with every chat; imports merge by chat ID and never overwrite newer local records.",
  "已开启任务完成通知": "Turn notifications on",
  "已关闭任务完成通知": "Turn notifications off",
  "已开启仅后台通知": "Only notify in background",
  "已关闭仅后台通知": "Notify regardless of focus",
  "已打开数据目录": "Opened the data folder",
};

const EN_RULES = [
  [/^(\d+) 轮对话 · 本地内核$/, (m) => `${m[1]} turns · Local kernel`],
  [/^错误：(.*)$/s, (m) => `Error: ${m[1]}`],
  [/^界面异常：(.*)$/s, (m) => `UI error: ${m[1]}`],
  [/^请求失败：(.*)$/s, (m) => `Request failed: ${m[1]}`],
  [/^审批失败：(.*)$/s, (m) => `Approval failed: ${m[1]}`],
  [/^保存失败：(.*)$/s, (m) => `Save failed: ${m[1]}`],
  [/^已切换到 (.*)$/s, (m) => `Switched to ${m[1]}`],
  [/^刷新失败：(.*)$/s, (m) => `Refresh failed: ${m[1]}`],
  [
    /^来源：(服务端下发|本地缓存|内嵌) · 版本：(.+)$/,
    (m) => `Source: ${{ 服务端下发: "Server", 本地缓存: "Local cache", 内嵌: "Embedded" }[m[1]]} · Version: ${m[2]}`,
  ],
  [
    /^已刷新：来源 (服务端下发|本地缓存|内嵌) · 版本 (.+)$/,
    (m) => `Refreshed: source ${{ 服务端下发: "Server", 本地缓存: "Local cache", 内嵌: "Embedded" }[m[1]]} · version ${m[2]}`,
  ],
  [/^发现新版本 (.+)$/, (m) => `New version available: ${m[1]}`],
  [/^已是最新版本（(.+)）$/, (m) => `Up to date (${m[1]})`],
  [
    /^离线状态下无法检查更新，当前显示的是本地版本（(.+)）$/,
    (m) => `Offline — cannot check for updates; showing the local version (${m[1]})`,
  ],
  [/^界面语言：(.*)$/s, (m) => `Language: ${m[1]}`],
  [/^无法读取 (.*)$/s, (m) => `Cannot read ${m[1]}`],
  [/^(.+) 超过 120KB，已跳过$/s, (m) => `${m[1]} exceeds 120 KB, skipped`],
  [/^（附件：(.*)）$/s, (m) => `(Attachments: ${m[1]})`],
  [/^(.+) · 结果$/s, (m) => `${m[1]} · Result`],
  [/^(\d+) 字$/, (m) => `${m[1]} chars`],
  [/^风险 (低|中|高)$/, (m) => `Risk: ${({ 低: "Low", 中: "Medium", 高: "High" })[m[1]]}`],
  [/^(.*)\n…（已截断）$/s, (m) => `${m[1]}\n…(truncated)`],

  /* ---- T05：扩展页 / 市场 / 计划模式的动态文案 ---- */
  [/^(\d+) 步 · 探索 (\d+) 次$/, (m) => `${m[1]} steps · ${m[2]} explorations`],
  [/^(.+) · 结果$/, (m) => `${m[1]} · result`],
  [/^已批准 (\d+) 步，继续执行中…$/, (m) => `Approved ${m[1]} steps — running…`],
  [/^已退回重新规划，模型将基于反馈修订计划…$/, () => "Sent back for re-planning…"],
  [/^已取消本轮$/, () => "Turn cancelled"],
  [/^已切换到计划模式：先只读探索，再产出计划待批准$/, () => "Switched to plan mode: explore read-only, then propose a plan"],
  [/^已切换到普通模式$/, () => "Switched to normal mode"],
  [/^已安装 (.+)（未启用）$/, (m) => `Installed ${m[1]} (disabled)`],
  [/^已启用 (.+)$/, (m) => `Enabled ${m[1]}`],
  [/^已停用 (.+)$/, (m) => `Disabled ${m[1]}`],
  [/^已卸载 (.+)$/, (m) => `Removed ${m[1]}`],
  [/^索引已同步（(\d+) 条）$/, (m) => `Index synced (${m[1]} entries)`],
  [/^校验结果：ok=(.+) items=(\d+) errors=(\d+)$/, (m) => `Validate: ok=${m[1]} items=${m[2]} errors=${m[3]}`],
  [/^安装中…$/, () => "Installing…"],
  [/^同步中…$/, () => "Syncing…"],
  [/^先填写要校验的本地目录。$/, () => "Enter a folder to validate first."],
  [/^先填写本地扩展目录。$/, () => "Enter a local extension folder first."],
  [
    /^来源 (workspace|data|empty)(.*)$/s,
    (m) => `Source ${m[1]}${m[2].replace(" · 索引可能过期", " · index may be stale")}`,
  ],
  [/^计划操作失败：(.*)$/s, (m) => `Plan action failed: ${m[1]}`],
  [/^安装失败：(.*)$/s, (m) => `Install failed: ${m[1]}`],
  [/^操作失败：(.*)$/s, (m) => `Operation failed: ${m[1]}`],
  [/^卸载失败：(.*)$/s, (m) => `Remove failed: ${m[1]}`],
  [/^同步失败：(.*)$/s, (m) => `Sync failed: ${m[1]}`],
  [/^校验失败：(.*)$/s, (m) => `Validate failed: ${m[1]}`],
  [/^至少保留一个步骤$/, () => "Keep at least one step"],
  /* ---- T13：审批记忆失败/空态文案 ---- */
  [/^撤销失败：(.*)$/s, (m) => `Forget failed: ${m[1]}`],
  [/^无记忆（还没有记住任何工具或文件夹）$/, () => "No remembered approvals yet"],
  /* ---- T16：产物面板的动态文案 ---- */
  [/^(\d+) 个文件$/, (m) => `${m[1]} ${m[1] === "1" ? "file" : "files"}`],
  [/^读取产物失败：(.*)$/s, (m) => `Failed to load artifacts: ${m[1]}`],
  [/^打开失败：(.*)$/s, (m) => `Open failed: ${m[1]}`],
  [/^显示失败：(.*)$/s, (m) => `Reveal failed: ${m[1]}`],
  /* ---- 数据备份 / 通知的动态文案 ---- */
  [/^(\d+) 个对话 · 约 (\d+) KB$/, (m) => `${m[1]} chats · ~${m[2]} KB`],
  [/^已导出 (\d+) 个对话$/, (m) => `Exported ${m[1]} chats`],
  [/^已导入：新增 (\d+)，更新 (\d+)$/, (m) => `Imported: ${m[1]} new, ${m[2]} updated`],
  [/^导入失败：(.*)$/s, (m) => `Import failed: ${m[1]}`],
  [/^已开启开机启动$/, () => "Launch at login on"],
  [/^已关闭开机启动$/, () => "Launch at login off"],
];

function translateString(s) {
  if (state.lang === "zh-CN" || !s) return s;
  const trimmed = s.trim();
  if (!trimmed) return s;
  const start = s.indexOf(trimmed);
  const lead = s.slice(0, start);
  const trail = s.slice(start + trimmed.length);
  let out = EN[trimmed];
  if (out === undefined) {
    for (const [re, fn] of EN_RULES) {
      const m = trimmed.match(re);
      if (m) {
        out = fn(m);
        break;
      }
    }
  }
  return out === undefined ? s : lead + out + trail;
}

const textOriginals = new WeakMap();
const attrOriginals = new WeakMap();
const I18N_ATTRS = ["placeholder", "title", "aria-label"];

function translateTextNode(node) {
  let src = textOriginals.get(node);
  if (src === undefined) {
    src = node.nodeValue;
    textOriginals.set(node, src);
  }
  const next = translateString(src);
  if (node.nodeValue !== next) node.nodeValue = next;
}

function translateTree(root) {
  if (!root) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (!node.nodeValue || !node.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
      const parent = node.parentElement;
      // `[data-i18n-key]` 的节点由 translateMarked 独占负责：两个通道都写同一个节点会
      // 互相覆盖原文快照，导致切回中文时还原成英文。
      if (parent && parent.closest(".msg, script, style, .lang-opt, [data-i18n-key]")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  while (walker.nextNode()) translateTextNode(walker.currentNode);
}

/**
 * 卡片式动态区块（工具卡片 / Plan 卡片）挂在消息流里，既不在 applyI18n 的容器白名单内，
 * 又会命中 translateTree 对 `.msg` 的 REJECT（消息正文不该被机翻）。
 * 所以这类「UI 文案」节点显式打 data-i18n-key 标记，走独立通道：
 * 与 textOriginals 同样的「快照中文原文 → 按语言双向切换」语义，切回中文能还原。
 */
const markedOriginals = new WeakMap();

function translateMarked(root) {
  const scope = root && root.querySelectorAll ? root : document;
  const nodes = scope.querySelectorAll("[data-i18n-key]");
  nodes.forEach((node) => {
    let src = markedOriginals.get(node);
    if (src === undefined) {
      src = node.textContent;
      markedOriginals.set(node, src);
    }
    const next = state.lang === "zh-CN" ? src : translateString(src);
    if (node.textContent !== next) node.textContent = next;
  });
}

/** 标记一个元素为可翻译 UI 文案（值为可选去重 key，仅作 marker 用）。 */
function markI18n(node, key = "") {
  if (node) node.setAttribute("data-i18n-key", key);
  return node;
}

function applyI18n() {
  document
    .querySelectorAll(".sidebar, .topbar, .composer-wrap, .empty, .app-menu, .account-menu, .learn-menu, .modal, .toast")
    .forEach(translateTree);

  // 卡片类文案：走标记通道（不受 .msg REJECT 影响）
  translateMarked(document);

  document.querySelectorAll("[placeholder], [title], [aria-label]").forEach((el) => {
    let store = attrOriginals.get(el);
    if (!store) {
      store = {};
      for (const a of I18N_ATTRS) if (el.hasAttribute(a)) store[a] = el.getAttribute(a);
      attrOriginals.set(el, store);
    }
    for (const a of I18N_ATTRS) {
      if (store[a] == null) continue;
      const next = state.lang === "zh-CN" ? store[a] : translateString(store[a]);
      if (el.getAttribute(a) !== next) el.setAttribute(a, next);
    }
  });
}

/* ================= DOM ================= */
const $ = (id) => document.getElementById(id);
const appEl = $("app");
const chatEl = $("chat");
const messagesEl = $("messages");
const emptyEl = $("empty");
const emptyBgEl = $("emptyBg");
const inputEl = $("input");
const sendBtn = $("send");
const statusEl = $("status");
const statusText = $("statusText");
const connEl = $("conn");
const connDot = $("connDot");
const connModel = $("connModel");
const convListEl = $("convList");
const convTitleEl = $("convTitle");
const convSubEl = $("convSub");
const searchEl = $("searchInput");
const modelBtn = $("modelBtn");
const modelMenu = $("modelMenu");
const modelLabel = $("modelLabel");
const deepToggle = $("deepToggle");
const pickFolderBtn = $("pickFolderBtn");
const approvalBtnEl = $("approvalBtn");
const approvalLabelEl = $("approvalLabel");
const approvalPop = $("approvalPop");
const chatSeg = $("chatSeg");
const settingsSearchEl = $("settingsSearch");
const setupBanner = $("setupBanner");
const scrollBottomBtn = $("scrollBottomBtn");
// 连接模型向导
const modelWizard = $("modelWizard");
const mwProviders = $("mwProviders");
const mwBaseUrl = $("mwBaseUrl");
const mwApiKey = $("mwApiKey");
const mwModel = $("mwModel");
const mwModelList = $("mwModelList");
const mwLocal = $("mwLocal");
const mwResult = $("mwResult");
const mwTestBtn = $("mwTest");
const mwDetectBtn = $("mwDetect");
const mwSaveBtn = $("mwSave");
const attachBtn = $("attachBtn");
const fileChips = $("fileChips");
const fileInput = $("fileInput");
const charCount = $("charCount");
const toastEl = $("toast");
const settingsModal = $("settingsModal");
const settingsModel = $("settingsModel");
const settingsApproval = $("settingsApproval");
const themeSeg = $("themeSeg");
const accountMenu = $("accountMenu");
const learnMenu = $("learnMenu");
const learnItem = $("learnItem");
const langModal = $("langModal");
const shortcutsModal = $("shortcutsModal");
const docModal = $("docModal");
const docTitle = $("docTitle");
const docBody = $("docBody");
const settingsPanel = $("settingsPanel");
const settingsBtn = $("settingsBtn");
const cfgKind = $("cfgKind");
const cfgBaseUrl = $("cfgBaseUrl");
const cfgApiKey = $("cfgApiKey");
const cfgModel = $("cfgModel");
const cfgMaxTokens = $("cfgMaxTokens");
const cfgKindHint = $("cfgKindHint");
const toggleApiKey = $("toggleApiKey");
const approvalDetail = $("approvalDetail");
const approvalDetailTitle = $("approvalDetailTitle");
const approvalDetailTag = $("approvalDetailTag");
const approvalDetailDesc = $("approvalDetailDesc");
const approvalDetailHint = $("approvalDetailHint");
const settingsSearchEmpty = $("settingsSearchEmpty");
const changelogModal = $("changelogModal");
// T16：产物面板
const artifactModal = $("artifactModal");
const artifactListEl = $("artifactList");
const artifactEmptyEl = $("artifactEmpty");
const artifactErrorsEl = $("artifactErrors");
const artifactBtn = $("artifactBtn");
// 右侧工作台
const sidePanel = $("sidePanel");
const spBody = $("spBody");
const spTitle = $("spTitle");
const spHome = $("spHome");
const spToggle = $("spToggle");
// 能力扩展（记忆 / 自动化 / 扩展 / 命令面板 / 子代理）
const paletteModal = $("paletteModal");
const paletteInput = $("paletteInput");
const paletteList = $("paletteList");
const subagentPanel = $("subagentPanel");
const saList = $("saList");
const memoryInput = $("memoryInput");
const memoryListEl = $("memoryList");
const memoryCountEl = $("memoryCount");
const schName = $("schName");
const schPrompt = $("schPrompt");
const schEvery = $("schEvery");
const schListEl = $("schList");
const pluginListEl = $("pluginList");
const mcpListEl = $("mcpList");
// T05：扩展页三 tab + 市场 + 来源 + 计划模式开关
const extTabsEl = $("extTabs");
const marketListEl = $("marketList");
const marketSourcesEl = $("marketSources");
const sourcePathsEl = $("sourcePaths");
const marketQueryEl = $("marketQuery");
const marketPathEl = $("marketPath");
const marketHintEl = $("marketHint");
const marketSourceUrlEl = $("marketSourceUrl");
const marketSourceHintEl = $("marketSourceHint");
const MARKET_SOURCE_KEY = "q.market.sourceUrl";
const Q_LIBRARY_URL = "https://caijun-1.github.io/q-site/market.json";
try {
  const savedSource = localStorage.getItem(MARKET_SOURCE_KEY);
  if (savedSource && marketSourceUrlEl && !marketSourceUrlEl.value) marketSourceUrlEl.value = savedSource;
} catch {
  /* 忽略存储不可用 */
}
const modeToggleEl = $("modeToggle");
const modeLabelEl = $("modeLabel");
const ctxMeter = $("ctxMeter");
const ctxFill = $("ctxFill");
const ctxPop = $("ctxPop");
const cpPct = $("cpPct");
const cpUsed = $("cpUsed");
const cpTotal = $("cpTotal");
const cpStack = $("cpStack");
const cpLegend = $("cpLegend");
const cpSizeLabel = $("cpSizeLabel");
const cpSizeRange = $("cpSizeRange");
const optAutoCompress = $("optAutoCompress");
const optInstructions = $("optInstructions");
const optAutoLaunch = $("optAutoLaunch");
const optMinimizeToTray = $("optMinimizeToTray");
const optZoom = $("optZoom");
const optDensity = $("optDensity");
const optWrapCode = $("optWrapCode");
const optSendKey = $("optSendKey");
const optRestore = $("optRestore");
const optNotifyDone = $("optNotifyDone");
const optNotifyBackground = $("optNotifyBackground");
const dataUsageEl = $("dataUsage");
const shortcutListEl = $("shortcutList");
const updateStatusEl = $("updateStatus");
const promptVersionEl = $("promptVersion");
const promptStatusEl = $("promptStatus");

/* ================= 工具函数 ================= */
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}
function cap(value, n) {
  if (value === undefined || value === null) return value;
  const s = String(value);
  return s.length > n ? `${s.slice(0, n)}\n…（已截断）` : s;
}
function uid() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `c_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}
function titleFrom(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  if (!t) return "新对话";
  return t.length > 28 ? `${t.slice(0, 28)}…` : t;
}
function el(tag, cls) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  return node;
}
function svgIcon(id, cls) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("class", cls ? `ico ${cls}` : "ico");
  const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
  use.setAttribute("href", id);
  svg.appendChild(use);
  return svg;
}
function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove("show"), 1800);
  applyI18n();
}
async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

/* ================= 持久化 ================= */
function sanitizeItem(item) {
  if (!item || typeof item.type !== "string") return null;
  if (item.type === "tool") {
    return {
      type: "tool",
      callId: String(item.callId || ""),
      name: String(item.name || "tool"),
      args: item.args && typeof item.args === "object" ? item.args : {},
      decision: ["auto", "ask", "deny"].includes(item.decision) ? item.decision : "auto",
      risk: item.risk,
      reasons: Array.isArray(item.reasons) ? item.reasons.slice(0, 6) : [],
      preview: item.preview && typeof item.preview === "object" ? item.preview : undefined,
      turnId: item.turnId,
      resolution: item.resolution === "approved" || item.resolution === "rejected" ? item.resolution : null,
    };
  }
  if (item.type === "result") {
    return {
      type: "result",
      callId: String(item.callId || ""),
      name: String(item.name || "tool"),
      ok: !!item.ok,
      content: String(item.content || ""),
    };
  }
  if (item.type === "assistant") {
    const out = { type: "assistant", text: String(item.text || "") };
    // token / 耗时统计要一起存，否则重启后这行就丢了。
    if (item.stats) out.stats = item.stats;
    return out;
  }
  if (item.type === "user") {
    return { type: "user", text: String(item.text || "") };
  }
  return null;
}
function sanitizeConvs(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((c) => c && typeof c.id === "string")
    .map((c) => ({
      id: c.id,
      title: String(c.title || "对话").slice(0, 60),
      createdAt: Number(c.createdAt) || Date.now(),
      updatedAt: Number(c.updatedAt) || Date.now(),
      pinned: !!c.pinned,
      archived: !!c.archived,
      items: Array.isArray(c.items) ? c.items.map(sanitizeItem).filter(Boolean) : [],
    }))
    .slice(0, 40);
}
function scheduleSave(delay = 500) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, delay);
}
function saveNow() {
  clearTimeout(saveTimer);
  state.convs = state.convs.slice(0, 40);
  const serializable = state.convs.map((c) => ({
    ...c,
    items: c.items.map((i) => {
      if (i.type === "assistant" || i.type === "user") return { ...i, text: cap(i.text, 20000) };
      if (i.type === "result") return { ...i, content: cap(i.content, 20000) };
      return i;
    }),
  }));
  write(LS.convs, JSON.stringify(serializable));
  write(LS.active, activeConv ? activeConv.id : "");
}

/* ================= 主题 ================= */
const mediaDark = window.matchMedia?.("(prefers-color-scheme: dark)");
function resolvedTheme() {
  if (state.theme === "system") return mediaDark?.matches ? "dark" : "light";
  return state.theme;
}
function applyTheme() {
  const theme = resolvedTheme();
  document.documentElement.dataset.theme = theme;
  themeSeg.querySelectorAll("[data-theme-choice]").forEach((b) => {
    b.classList.toggle("active", b.dataset.themeChoice === state.theme);
  });
  api.setTitleBarTheme?.(theme);
}
function setTheme(theme) {
  state.theme = theme;
  write(LS.theme, theme);
  applyTheme();
}
mediaDark?.addEventListener?.("change", () => {
  if (state.theme === "system") applyTheme();
});

/* ================= 阅读体验（密度 / 代码换行 / 发送键） ================= */
function applyDisplay() {
  document.body.classList.toggle("compact", state.density === "compact");
  document.body.classList.toggle("wrap-code", state.wrapCode);
  if (optDensity) optDensity.value = state.density;
  if (optWrapCode) optWrapCode.checked = state.wrapCode;
  if (optSendKey) optSendKey.value = state.sendKey;
  if (optRestore) optRestore.checked = state.restoreSession;
}

/* ================= 侧边栏 ================= */
function applySidebar() {
  appEl.classList.toggle("collapsed", !state.sidebarOpen);
}
function toggleSidebar() {
  state.sidebarOpen = !state.sidebarOpen;
  write(LS.sidebar, state.sidebarOpen ? "1" : "0");
  applySidebar();
}

function groupConvs(list) {
  const now = new Date();
  const startToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startYesterday = startToday - 86400000;
  const startWeek = startToday - 6 * 86400000;
  const groups = { 今天: [], 昨天: [], "最近 7 天": [], 更早: [] };
  for (const c of list) {
    if (c.updatedAt >= startToday) groups["今天"].push(c);
    else if (c.updatedAt >= startYesterday) groups["昨天"].push(c);
    else if (c.updatedAt >= startWeek) groups["最近 7 天"].push(c);
    else groups["更早"].push(c);
  }
  return Object.entries(groups).filter(([, arr]) => arr.length);
}

function togglePin(id) {
  const conv = state.convs.find((c) => c.id === id);
  if (!conv) return;
  conv.pinned = !conv.pinned;
  saveNow();
  renderConvList();
  toast(conv.pinned ? "已置顶" : "已取消置顶");
}
/** 行内重命名：把标题替换为输入框，回车提交、Esc 取消。 */
function renameConversation(conv, titleEl) {
  const input = document.createElement("input");
  input.className = "conv-rename";
  input.value = conv.title;
  titleEl.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const commit = () => {
    if (done) return;
    done = true;
    const next = input.value.trim();
    if (next && next !== conv.title) {
      conv.title = next.slice(0, 60);
      conv.updatedAt = Date.now();
      saveNow();
      updateHeader();
    }
    renderConvList();
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commit();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      done = true;
      renderConvList();
    }
  });
  input.addEventListener("blur", commit);
  input.addEventListener("click", (e) => e.stopPropagation());
}

function renderConvList() {
  const q = searchEl.value.trim().toLowerCase();
  const filtered = state.convs.filter((c) => {
    // 归档会话默认隐藏；搜索或开启「显示归档」时才出现。
    if (c.archived && !q && !state.showArchived) return false;
    return !q || c.title.toLowerCase().includes(q);
  });
  convListEl.textContent = "";
  if (!filtered.length) {
    const emptyNode = el("div", "conv-empty");
    emptyNode.textContent = q ? "没有匹配的对话" : "你开始的会话会显示在这里";
    convListEl.appendChild(emptyNode);
    applyI18n();
    return;
  }
  const sorted = [...filtered].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
  const pinned = sorted.filter((c) => c.pinned);
  const groups = pinned.length ? [["置顶", pinned], ...groupConvs(sorted.filter((c) => !c.pinned))] : groupConvs(sorted);
  for (const [label, arr] of groups) {
    const group = el("div", "conv-group");
    group.textContent = label;
    convListEl.appendChild(group);
    for (const conv of arr) {
      const item = el("div", "conv-item");
      if (activeConv && conv.id === activeConv.id) item.classList.add("active");
      if (conv.pinned) item.appendChild(svgIcon("#i-pin", "conv-pin-mark"));
      const title = el("span", "conv-title");
      title.textContent = conv.title;

      const pin = el("button", "conv-act" + (conv.pinned ? " active" : ""));
      pin.type = "button";
      pin.title = conv.pinned ? "取消置顶" : "置顶对话";
      pin.appendChild(svgIcon("#i-pin"));
      pin.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePin(conv.id);
      });

      const edit = el("button", "conv-act");
      edit.type = "button";
      edit.title = "重命名";
      edit.appendChild(svgIcon("#i-edit"));
      edit.addEventListener("click", (e) => {
        e.stopPropagation();
        renameConversation(conv, title);
      });

      const del = el("button", "conv-act conv-del");
      del.type = "button";
      del.title = "删除对话";
      del.appendChild(svgIcon("#i-trash"));
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        deleteConversation(conv.id);
      });
      const acts = el("div", "conv-acts");
      acts.append(pin, edit, del);
      item.append(title, acts);
      item.addEventListener("click", () => selectConversation(conv.id));
      convListEl.appendChild(item);
    }
  }
  applyI18n();
}

/* ================= 会话 ================= */
function clearChat() {
  messagesEl.querySelectorAll(".msg, .tool-card, .notice, .thinking-hint").forEach((n) => n.remove());
  destroyOrb();
  toolCards.clear();
  currentAssistant = null;
  currentAssistantItem = null;
}
function refreshEmpty() {
  const isEmpty = !messagesEl.querySelector(".msg, .tool-card, .notice");
  emptyEl.hidden = !isEmpty;
  emptyBgEl.hidden = !isEmpty;
  if (!isEmpty) {
    stopLogoShark();
    stopAsciiField();
  } else {
    startLogoShark();
    startAsciiField();
  }
}

// ===== 新建对话空态：logo 周围巡游的字符鲨鱼 =====
// logo 居中，几条字符鲨鱼在它周围来回游动，配少量小鱼与淡网格点缀。
let logoShark = null;

function themeVar(name, fallback) {
  const v = getComputedStyle(document.body).getPropertyValue(name).trim();
  return v || fallback;
}

function mountLogoShark(canvas) {
  const ctx = canvas.getContext("2d");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.clientWidth || 640;
  const H = canvas.clientHeight || 208;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const dark = document.documentElement.dataset.theme === "dark";
  return {
    ctx, W, H, raf: 0, running: true, t0: performance.now(),
    colors: {
      soft: themeVar("--text-3", "#73726c"),
      accent: themeVar("--brand", "#d97757"),
      light: !dark,
      // 浅色：浅灰格底 + 深色字符；深色：灰格底 + 近黑字符（对齐源引擎的字符画法）
      ink: dark ? "#0c0d10" : "#2b322c",
      inkSoft: dark ? "#15171c" : "#3a423b",
      eyeGlyph: dark ? "#9aa0ad" : "#7d838c",
    },
    // 5 条不同种类/大小的鲨鱼沿椭圆轨道绕着 logo 巡游（与参考图二一致的朝向分布）
    sharks: [
      { kind: "hammerhead", len: 162, rx: 0.4, ry: 0.3, omega: 0.24, dir: 1, phase: 0.6, seed: 3, depth: 0.9 },
      { kind: "zebra", len: 112, rx: 0.31, ry: 0.26, omega: 0.31, dir: -1, phase: 2.0, seed: 41, depth: 0.72 },
      { kind: "classic", len: 146, rx: 0.43, ry: 0.33, omega: 0.2, dir: 1, phase: 3.3, seed: 19, depth: 0.94 },
      { kind: "thresher", len: 122, rx: 0.34, ry: 0.29, omega: 0.28, dir: -1, phase: 4.5, seed: 67, depth: 0.76 },
      { kind: "mako", len: 136, rx: 0.38, ry: 0.31, omega: 0.25, dir: 1, phase: 5.4, seed: 83, depth: 0.86 },
    ],
    fish: Array.from({ length: 16 }, (_, i) => ({
      x: (i * 0.117 + 0.05) % 1,
      y: 0.08 + ((i * 0.191) % 0.84),
      sp: 0.3 + (i % 4) * 0.12,
      ph: i * 1.7,
      ch: i % 6 === 0 ? "‹" : i % 6 === 1 ? "›" : "·",
      warm: i % 5 === 0,
      a: (i % 3) * 0.08,
    })),
  };
}

// 形状与采样移植自 # ASCII Shark：俯视鲨鱼，身体沿脊线对称，
// 胸鳍/腹鳍/尾鳍按三角裁剪（含 falcate 凹后缘）。
const sstep = (e0, e1, x) => {
  const v = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
  return v * v * (3 - 2 * v);
};

function classicHalfWidth(s) {
  if (s < 0.13) return 0.09 * Math.pow(Math.sin((s / 0.13) * Math.PI / 2), 0.95);
  if (s < 0.3) return 0.09 + 0.016 * sstep(0.13, 0.3, s);
  if (s < 0.84) return 0.019 + 0.087 * Math.pow(1 - (s - 0.3) / 0.54, 1.25);
  const k = (s - 0.84) / 0.16;
  return 0.019 * (1 - k) + 0.012 * Math.sin(k * Math.PI);
}

const SHARK_SHAPES = {
  classic: {
    halfWidth: classicHalfWidth,
    pectoral: [0.15, 0.43, 0.55, 0.26], falcate: true,
    pelvic: [0.57, 0.65, 0.69, 0.085], caudal: 0.085,
    dorsal: [0.33, 0.47], secondDorsal: [0.71, 0.76],
    eye: [0.1, 0.14], gills: [0.19, 0.29],
    tint: [0.92, 0.97, 1.05],
  },
  hammerhead: {
    halfWidth: (s) => {
      if (s < 0.06) return 0.045;
      if (s < 0.3) return 0.045 + 0.061 * sstep(0.06, 0.3, s);
      return classicHalfWidth(s) * 0.92;
    },
    head: { span: 0.17, sweep: 0.035, depth: 0.09, notch: 0 },
    pectoral: [0.17, 0.4, 0.5, 0.22], falcate: true,
    pelvic: [0.56, 0.63, 0.67, 0.075], caudal: 0.11,
    dorsal: [0.28, 0.44], secondDorsal: [0.7, 0.74],
    eye: null, gills: [0.16, 0.26],
    tint: [0.96, 0.98, 0.9],
  },
  zebra: {
    halfWidth: (s) => {
      if (s < 0.1) return 0.075 * Math.pow(Math.sin((s / 0.1) * Math.PI / 2), 0.7);
      if (s < 0.28) return 0.075 + 0.025 * sstep(0.1, 0.28, s);
      if (s < 0.55) return 0.022 + 0.078 * Math.pow(1 - (s - 0.28) / 0.27, 1.1);
      const k = (s - 0.55) / 0.45;
      return 0.022 * (1 - k * k) + 0.012 * Math.sin(k * Math.PI);
    },
    pectoral: [0.12, 0.3, 0.36, 0.19], falcate: false,
    pelvic: [0.42, 0.48, 0.51, 0.065], caudal: 0,
    dorsal: [0.36, 0.44], secondDorsal: [0.49, 0.53],
    eye: [0.06, 0.09], gills: [0.13, 0.2],
    tint: [1.08, 0.97, 0.74],
  },
  thresher: {
    halfWidth: (s) => {
      if (s < 0.08) return 0.07 * Math.pow(Math.sin((s / 0.08) * Math.PI / 2), 0.75);
      if (s < 0.2) return 0.07 + 0.02 * sstep(0.08, 0.2, s);
      if (s < 0.48) return 0.012 + 0.078 * Math.pow(1 - (s - 0.2) / 0.28, 1.3);
      const k = (s - 0.48) / 0.52;
      return 0.012 * (1 - k) + 0.006 * Math.sin(k * Math.PI * 0.9) + 0.002;
    },
    pectoral: [0.12, 0.27, 0.36, 0.2], falcate: true,
    pelvic: [0.37, 0.41, 0.44, 0.045], caudal: 0,
    dorsal: [0.24, 0.32], secondDorsal: [0.45, 0.47],
    eye: [0.05, 0.1], gills: [0.11, 0.18],
    tint: [1, 0.9, 1.08],
  },
  mako: {
    halfWidth: (s) => {
      if (s < 0.17) return 0.088 * Math.pow(Math.sin((s / 0.17) * Math.PI / 2), 1.5);
      if (s < 0.32) return 0.088 + 0.012 * sstep(0.17, 0.32, s);
      if (s < 0.86) return 0.014 + 0.086 * Math.pow(1 - (s - 0.32) / 0.54, 1.45);
      const k = (s - 0.86) / 0.14;
      return 0.014 * (1 - k) + 0.01 * Math.sin(k * Math.PI);
    },
    pectoral: [0.18, 0.4, 0.5, 0.21], falcate: true,
    pelvic: [0.58, 0.64, 0.68, 0.06], caudal: 0.13,
    dorsal: [0.34, 0.45], secondDorsal: [0.76, 0.79],
    eye: [0.11, 0.15], gills: [0.2, 0.3],
    tint: [0.78, 0.9, 1.2],
  },
};

function inTri(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  return !((d1 < 0 || d2 < 0 || d3 < 0) && (d1 > 0 || d2 > 0 || d3 > 0));
}

const SHARK_RAMP = ":;t%SX8#@";
const SHARK_FIN = "%;tS:";
const SHARK_RIDGE = "@8%";
const SHARK_EDGE_HEAVY = ":;";
const SHARK_EDGE_LIGHT = ".',`";
// 源引擎的 4 个亚采样点（归一化到格子内）
const SHARK_SUBS = [[0.25, 0.3], [0.75, 0.3], [0.25, 0.72], [0.75, 0.72]];

/** 源引擎的 hash3：把 (a,b,c) 打散成 0..1，保证同一格逐帧稳定。 */
function hash3(a, b, c) {
  let h = (Math.imul(a | 0, 374761393) ^ Math.imul(b | 0, 668265263) ^ Math.imul(c | 0, 2246822519)) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

/**
 * 判定一个点是否落在鲨鱼上（移植自 # ASCII Shark 的 sampleShark）。
 * 结果写进 out：flag 1 身体 / 2 鳍 / 3 背脊 / 4 眼睛，shade 决定字符与亮度。
 */
function sampleShark(shape, u, a, L, bend, out) {
  const s = u / L;
  if (s < 0 || s > 1) return false;
  const av = Math.abs(a - bend);
  const w = shape.halfWidth(Math.min(1, s)) * L;
  out.s = s;
  out.v = (a - bend >= 0 ? 1 : -1) * av;
  const head = shape.head;
  if (head && u < L * (head.sweep + head.depth + head.notch)) {
    const r = av / (L * head.span);
    const front = L * head.sweep * r * r + L * head.notch * Math.max(0, 1 - r / 0.14);
    const depth = L * head.depth * (1 - 0.2 * r ** 4);
    if (r <= 1 && u >= front && u <= front + depth) {
      out.flag = r > 0.84 ? 4 : 1;
      out.shade = r > 0.84 ? 0 : 0.62 - 0.2 * r + (u < front + L * 0.012 ? 0.1 : 0);
      return true;
    }
  }
  if (av <= w) {
    const across = av / (w || 1);
    let shade = 0.58 - across * across * 0.42;
    out.flag = 1;
    if (s > shape.dorsal[0] && s < shape.dorsal[1] && across < 0.3) {
      out.flag = 3;
      shade = 1;
    } else if (s > shape.secondDorsal[0] && s < shape.secondDorsal[1] && across < 0.4) {
      shade = Math.max(shade, 0.82);
    } else if (shape.eye && s > shape.eye[0] && s < shape.eye[1] && across > 0.6) {
      out.flag = 4;
      shade = 0;
    } else if (s > shape.gills[0] && s < shape.gills[1] && across > 0.58) {
      // 鳃裂：每隔一条压暗
      if (Math.floor(((s - shape.gills[0]) / (shape.gills[1] - shape.gills[0])) * 5) % 2 === 0) shade *= 0.45;
    } else if (s < 0.05) {
      shade = Math.max(shade, 0.7);
    }
    out.shade = shade;
    return true;
  }
  const tip = L * shape.pectoral[3];
  const [p0, p1, p2] = shape.pectoral;
  if (inTri(u, av, L * p0, 0, L * p1, 0, L * p2, tip) &&
      !(shape.falcate && inTri(u, av, L * p1, 0, L * (p1 + (p2 - p1) * 0.33), tip * 0.55, L * p2, tip))) {
    out.flag = 2;
    out.shade = 0.38 + 0.22 * (1 - Math.min(1, av / tip));
    return true;
  }
  const [v0, v1, v2, vr] = shape.pelvic;
  if (inTri(u, av, L * v0, 0, L * v1, 0, L * v2, L * vr) ||
      (shape.caudal > 0 && inTri(u, av, L * 0.86, 0, L * 0.95, 0, L, L * shape.caudal))) {
    out.flag = 2;
    out.shade = 0.36;
    return true;
  }
  return false;
}

const SHARK_ACCENTS = ["#e0892c", "#e03a32", "#b44ae0", "#33c8cc", "#3cb54a", "#3150e8", "#d9c14a"];

/**
 * 在世界网格上按任意朝向采样并绘制鲨鱼：格子保持正立，
 * 形状按 heading 旋转——与 # ASCII Shark 的渲染方式一致。
 */
function drawShark(ctx, t, W, H, sh, colors) {
  const cw = 5.6, chh = 8;
  const L = sh.len;
  const shape = SHARK_SHAPES[sh.kind] || SHARK_SHAPES.classic;
  const ang = sh.phase + t * sh.omega * sh.dir;
  const heading = ang + (sh.dir > 0 ? Math.PI / 2 : -Math.PI / 2);
  const hx = Math.cos(heading), hy = Math.sin(heading);
  const cx = W / 2 + Math.cos(ang) * sh.rx * W;
  const cy = H / 2 + Math.sin(ang) * sh.ry * H + Math.sin(t * 0.8 + sh.phase) * 2;

  const dim = 0.84 + 0.16 * (sh.depth ?? 0.9);
  // 种类色偏只做轻微着色，整体保持参考图里的浅灰基调
  const rawTint = shape.tint || [1, 1, 1];
  const tint = rawTint.map((v) => 1 + (v - 1) * 0.55);
  const light = colors.light;
  const cols = Math.ceil(W / cw), rows = Math.ceil(H / chh);
  const reach = L * 0.62;
  const c0 = Math.max(0, Math.floor((cx - reach) / cw));
  const c1 = Math.min(cols - 1, Math.floor((cx + reach) / cw));
  const r0 = Math.max(0, Math.floor((cy - reach) / chh));
  const r1 = Math.min(rows - 1, Math.floor((cy + reach) / chh));
  if (c0 > c1 || r0 > r1) return;

  const cell = (level) => {
    const l = Math.max(0, level * dim);
    return `rgb(${Math.round(Math.min(255, l * tint[0]))},${Math.round(Math.min(255, l * tint[1]))},${Math.round(Math.min(255, l * tint[2]))})`;
  };
  const edgeInk = (cov) => {
    if (light) {
      const g = Math.round(138 + cov * 62);
      return `rgb(${g},${g},${g - 2})`;
    }
    return cell(70 + cov * 80);
  };

  ctx.font = `${chh * 0.82}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
  const hit = { flag: 0, shade: 0, s: 0, v: 0 };

  for (let r = r0; r <= r1; r++) {
    for (let c = c0; c <= c1; c++) {
      const px = c * cw, py = r * chh;
      const uAt = (qx, qy) => L / 2 - ((qx - cx) * hx + (qy - cy) * hy);
      const aAt = (qx, qy) => -((qx - cx) * hy) + (qy - cy) * hx;
      // 尾部波动：越靠尾摆幅越大
      const bendAt = (u) => Math.sin(t * 2.4 - (u / L) * 5.2 + sh.phase) *
        L * 0.05 * (0.1 + 0.9 * Math.pow(Math.max(0, u / L), 1.8));

      const qx = px + cw / 2, qy = py + chh / 2;
      const u = uAt(qx, qy);
      const centerHit = sampleShark(shape, u, aAt(qx, qy), L, bendAt(u), hit);
      const cFlag = hit.flag, cShade = hit.shade;
      let hits = centerHit ? 1 : 0;
      let lastS = hit.s, lastV = hit.v;
      for (const [sx, sy] of SHARK_SUBS) {
        const su = uAt(px + sx * cw, py + sy * chh);
        if (sampleShark(shape, su, aAt(px + sx * cw, py + sy * chh), L, bendAt(su), hit)) {
          hits++;
          lastS = hit.s;
          lastV = hit.v;
        }
      }
      if (hits === 0) continue;
      const coverage = hits / 5;
      const key = (hash3(Math.round(lastS * 52), Math.round(lastV / (cw * 0.9)), sh.seed || 7) * 4294967295) >>> 0;
      const tick = Math.floor(t * 2.4 + (key % 997) / 97);
      const roll = hash3(key, tick, 7);

      // 覆盖不足 60% 的格子画成边缘字符，不填格底
      if (!centerHit || coverage < 0.6) {
        const set = coverage >= 0.5 ? SHARK_EDGE_HEAVY : SHARK_EDGE_LIGHT;
        ctx.globalAlpha = 0.8;
        ctx.fillStyle = roll < 0.08 ? colors.accent : edgeInk(coverage);
        ctx.fillText(set[(key >>> 8) % set.length], px + cw / 2, py + chh / 2 + 1);
        continue;
      }

      let level;
      let glyph;
      if (cFlag === 3) {
        level = light ? 236 : 226;
        glyph = SHARK_RIDGE[(key >>> 8) % SHARK_RIDGE.length];
      } else if (cFlag === 4) {
        level = light ? 44 : 14;
        glyph = "o";
      } else if (cFlag === 2) {
        level = light ? 178 + cShade * 26 : 40 + cShade * 120;
        glyph = SHARK_FIN[(key >>> 8) % SHARK_FIN.length];
      } else {
        level = light ? 198 + cShade * 34 : 46 + cShade * 160;
        const jitter = ((key >>> 4) % 3) - 1;
        glyph = SHARK_RAMP[Math.max(0, Math.min(8, Math.floor((1 - cShade) * 8.99) + jitter))];
      }
      // 实心格：先铺格底，再压一个深色字符（与源引擎一致）
      ctx.globalAlpha = 1;
      ctx.fillStyle = cell(level);
      ctx.fillRect(px + 0.15, py + 0.15, cw - 0.3, chh - 0.3);
      let color;
      if (cFlag === 4) color = colors.eyeGlyph;
      else if (roll < 0.09) color = SHARK_ACCENTS[(key >>> 3) % SHARK_ACCENTS.length];
      else if (!light && roll < 0.13) color = "#ffffff";
      else color = cShade > 0.55 ? colors.ink : colors.inkSoft;
      ctx.fillStyle = color;
      ctx.fillText(glyph, px + cw / 2, py + chh / 2 + 1);
    }
  }
  ctx.globalAlpha = 1;
}

function drawLogoShark(s, now) {
  if (!s || !s.running) return;
  const { ctx, W, H, colors } = s;
  const t = (now - s.t0) / 1000;
  ctx.clearRect(0, 0, W, H);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  // 零散小鱼
  ctx.font = '10px ui-monospace, "SF Mono", Menlo, Consolas, monospace';
  for (const f of s.fish) {
    f.x -= f.sp * 0.004;
    if (f.x < -0.03) f.x = 1.03;
    ctx.globalAlpha = 0.3 + f.a;
    ctx.fillStyle = f.warm ? colors.accent : colors.soft;
    ctx.fillText(f.ch, f.x * W, (f.y + Math.sin(t * 0.8 + f.ph) * 0.02) * H);
  }
  ctx.globalAlpha = 1;

  for (const sh of s.sharks) drawShark(ctx, t, W, H, sh, colors);
}

function logoSharkLoop(now) {
  if (!logoShark || !logoShark.running) return;
  drawLogoShark(logoShark, now);
  logoShark.raf = requestAnimationFrame(logoSharkLoop);
}
function startLogoShark() {
  const canvas = $("asciiShark");
  if (!canvas || emptyEl.hidden) return;
  if (!logoShark) {
    logoShark = mountLogoShark(canvas);
    logoShark.raf = requestAnimationFrame(logoSharkLoop);
  } else if (!logoShark.running) {
    logoShark.running = true;
    logoShark.raf = requestAnimationFrame(logoSharkLoop);
  }
}
function stopLogoShark() {
  if (!logoShark) return;
  logoShark.running = false;
  if (logoShark.raf) cancelAnimationFrame(logoShark.raf);
  logoShark.raf = 0;
}

// ===== 新建对话空态：漂浮的字符簇 =====
// 沿随机路径铺开字符，带缓慢漂移与闪烁；中央标题区留白，配色随主题切换。
const FIELD_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#%&*=+<>/_-:.";
const FIELD_BLOCKS = "█▓▒░■□▪◆•";
const FIELD_PALETTE = {
  light: ["#3b4a6b", "#5c6b4f", "#8a8073", "#7a5e6b", "#4d6b5d", "#8d7440"],
  dark: ["#8f9fc2", "#9aa885", "#b4ab9c", "#b18fa1", "#7fb8a0", "#c9a86a"],
};
let asciiFieldState = null;

function mountAsciiField(canvas) {
  const ctx = canvas.getContext("2d");
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const W = canvas.clientWidth || 800;
  const H = canvas.clientHeight || 520;
  canvas.width = Math.round(W * dpr);
  canvas.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

  const palette = FIELD_PALETTE[document.documentElement.dataset.theme === "light" ? "light" : "dark"];
  const cw = 12, chh = 13;
  const cols = Math.max(8, Math.floor(W / cw));
  const rows = Math.max(8, Math.floor(H / chh));
  const rnd = Math.random;
  const glyphs = [];
  const used = new Set();

  function pushGlyph(c, r, alpha, color) {
    if (c < 1 || r < 1 || c >= cols - 1 || r >= rows - 1) return;
    const key = r * cols + c;
    if (used.has(key)) return;
    const nx = (c + 0.5) / cols, ny = (r + 0.5) / rows;
    // 中央标题/企鹅区留白
    if (((nx - 0.5) / 0.34) ** 2 + ((ny - 0.43) / 0.26) ** 2 < 1) return;
    // 底部建议区留白
    if (ny > 0.66 && Math.abs(nx - 0.5) < 0.36) return;
    used.add(key);
    const isBlock = rnd() < 0.12;
    glyphs.push({
      x: (c + 0.5) * cw,
      y: (r + 0.5) * chh,
      ch: isBlock
        ? FIELD_BLOCKS[Math.floor(rnd() * FIELD_BLOCKS.length)]
        : FIELD_CHARS[Math.floor(rnd() * FIELD_CHARS.length)],
      alt: FIELD_CHARS[Math.floor(rnd() * FIELD_CHARS.length)],
      color: rnd() < 0.85 ? color : palette[Math.floor(rnd() * palette.length)],
      a: alpha * (0.6 + rnd() * 0.55),
      ph: rnd() * Math.PI * 2,
      sp: 0.5 + rnd() * 1.2,
      mut: Math.floor(rnd() * 16),
    });
  }

  // 每簇从不同方位蜿蜒生长，绕开中央区域。
  const clusters = [
    { x: 0.10, y: 0.14, ang: 2.5, steps: 90, alpha: 0.75, density: 0.45 },
    { x: 0.20, y: 0.32, ang: 2.0, steps: 34, alpha: 0.5, density: 0.3 },
    { x: 0.34, y: 0.05, ang: 0.2, steps: 80, alpha: 0.65, density: 0.4 },
    { x: 0.88, y: 0.12, ang: 2.6, steps: 24, alpha: 0.45, density: 0.2 },
    { x: 0.93, y: 0.36, ang: 1.6, steps: 28, alpha: 0.4, density: 0.2 },
    { x: 0.06, y: 0.58, ang: 0.6, steps: 28, alpha: 0.45, density: 0.2 },
    { x: 0.90, y: 0.62, ang: 1.9, steps: 24, alpha: 0.4, density: 0.2 },
    { x: 0.86, y: 0.84, ang: 3.2, steps: 62, alpha: 0.6, density: 0.4 },
    { x: 0.12, y: 0.86, ang: 0.1, steps: 30, alpha: 0.45, density: 0.25 },
  ];
  for (const seed of clusters) {
    let x = seed.x * cols, y = seed.y * rows, ang = seed.ang;
    let color = palette[Math.floor(rnd() * palette.length)];
    for (let i = 0; i < seed.steps; i++) {
      ang += (rnd() - 0.5) * 0.55;
      x += Math.cos(ang) * 0.85;
      y += Math.sin(ang) * 0.85;
      const c = Math.round(x), r = Math.round(y);
      if (c <= 0 || r <= 0 || c >= cols - 1 || r >= rows - 1) break;
      pushGlyph(c, r, seed.alpha, color);
      if (rnd() < seed.density) {
        pushGlyph(c + (rnd() < 0.5 ? -1 : 1), r + (rnd() < 0.3 ? -1 : 1), seed.alpha * 0.55, color);
      }
      if (rnd() < 0.05) color = palette[Math.floor(rnd() * palette.length)];
    }
  }

  return {
    ctx, W, H, glyphs, dpr,
    fs: Math.round(chh * 0.82),
    t0: performance.now(), last: 0, raf: 0, running: true,
  };
}

function drawAsciiField(f, now) {
  if (!f || !f.running) return;
  const { ctx, W, H, glyphs, fs } = f;
  const t = (now - f.t0) / 1000;
  ctx.clearRect(0, 0, W, H);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = `${fs}px ui-monospace, "SF Mono", Menlo, Consolas, monospace`;
  for (const g of glyphs) {
    const dx = Math.sin(t * 0.32 * g.sp + g.ph) * 1.8;
    const dy = Math.cos(t * 0.26 * g.sp + g.ph * 1.4) * 2.0;
    const tw = 0.5 + 0.5 * Math.sin(t * g.sp + g.ph * 2.1);
    ctx.globalAlpha = g.a * (0.5 + 0.5 * tw);
    ctx.fillStyle = g.color;
    const mutating = Math.floor(t * 0.6 + g.ph * 3) % 17 === g.mut;
    ctx.fillText(mutating ? g.alt : g.ch, g.x + dx, g.y + dy);
  }
  ctx.globalAlpha = 1;
}

function fieldLoop(now) {
  if (!asciiFieldState || !asciiFieldState.running) return;
  if (now - asciiFieldState.last >= 33) {
    asciiFieldState.last = now;
    drawAsciiField(asciiFieldState, now);
  }
  asciiFieldState.raf = requestAnimationFrame(fieldLoop);
}

function startAsciiField() {
  const canvas = $("asciiField");
  if (!canvas || emptyEl.hidden) return;
  if (!asciiFieldState) {
    asciiFieldState = mountAsciiField(canvas);
    asciiFieldState.raf = requestAnimationFrame(fieldLoop);
  } else if (!asciiFieldState.running) {
    asciiFieldState.running = true;
    asciiFieldState.raf = requestAnimationFrame(fieldLoop);
  }
}

function stopAsciiField() {
  if (!asciiFieldState) return;
  asciiFieldState.running = false;
  if (asciiFieldState.raf) cancelAnimationFrame(asciiFieldState.raf);
  asciiFieldState.raf = 0;
}

function rebuildEmptyArt() {
  if (emptyEl.hidden) return;
  stopLogoShark();
  logoShark = null;
  startLogoShark();
  stopAsciiField();
  asciiFieldState = null;
  startAsciiField();
}

// 窗口缩放、侧栏拖拽改变宽度时重建；主题切换后按新配色重建。
let emptyArtTimer = 0;
new ResizeObserver(() => {
  clearTimeout(emptyArtTimer);
  emptyArtTimer = setTimeout(rebuildEmptyArt, 160);
}).observe(emptyBgEl);
new MutationObserver(rebuildEmptyArt).observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["data-theme"],
});
startLogoShark();
if (!emptyEl.hidden) startAsciiField();
function updateHeader() {
  if (activeConv) {
    convTitleEl.textContent = activeConv.title;
    const turns = activeConv.items.filter((i) => i.type === "user").length;
    convSubEl.textContent = `${turns} 轮对话 · 本地内核`;
  } else {
    convTitleEl.textContent = "新对话";
    convSubEl.textContent = "本地内核 · stdio JSON-RPC";
  }
  applyI18n();
}
/* ---------- 草稿保护 ---------- */
let draftTimer = 0;
function draftKey() {
  return activeConv?.id || "__new";
}
function persistDrafts() {
  // 单条截断到 8000 字，最多保留 40 条，避免 localStorage 无限膨胀。
  const entries = Object.entries(state.drafts).filter(([, t]) => typeof t === "string" && t.trim());
  while (entries.length > 40) entries.shift();
  state.drafts = Object.fromEntries(entries);
  write(LS.drafts, JSON.stringify(state.drafts));
}
function saveDraftNow() {
  if (!inputEl) return;
  const key = draftKey();
  const text = inputEl.value;
  if (text.trim()) state.drafts[key] = text.slice(0, 8000);
  else delete state.drafts[key];
  persistDrafts();
}
function scheduleDraftSave() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraftNow, 300);
}
function clearDraftFor(key) {
  delete state.drafts[key];
  persistDrafts();
}
function restoreDraft() {
  inputEl.value = state.drafts[draftKey()] || "";
  autoGrow();
  updateCharCount();
  updateSendState();
}

function newChat() {
  if (busy) {
    toast("请等待当前回复结束");
    return;
  }
  saveDraftNow();
  activeConv = null;
  state.activeId = "";
  sessionId = null;
  clearChat();
  refreshEmpty();
  updateHeader();
  updateContextMeter();
  renderConvList();
  saveNow();
  restoreDraft();
  inputEl.focus();
}
function startConversation(titleText) {
  const now = Date.now();
  const conv = {
    id: uid(),
    title: titleFrom(titleText),
    createdAt: now,
    updatedAt: now,
    items: [],
  };
  state.convs.unshift(conv);
  activeConv = conv;
  state.activeId = conv.id;
  sessionId = null;
  renderConvList();
  updateHeader();
  return conv;
}
function selectConversation(id) {
  if (busy) {
    toast("请等待当前回复结束");
    return;
  }
  const conv = state.convs.find((c) => c.id === id);
  if (!conv) return;
  saveDraftNow();
  activeConv = conv;
  state.activeId = conv.id;
  sessionId = runtimeSessions.get(conv.id) || null;
  replay(conv);
  restoreDraft();
  updateHeader();
  updateContextMeter();
  renderConvList();
  saveNow();
  inputEl.focus();
}
function deleteConversation(id) {
  state.convs = state.convs.filter((c) => c.id !== id);
  runtimeSessions.delete(id);
  clearDraftFor(id);
  if (activeConv && activeConv.id === id) {
    activeConv = null;
    state.activeId = "";
    sessionId = null;
    clearChat();
    refreshEmpty();
    updateHeader();
    updateContextMeter();
  }
  renderConvList();
  saveNow();
  toast("对话已删除");
}
function replay(conv) {
  clearChat();
  if (!conv || !conv.items.length) {
    refreshEmpty();
    return;
  }
  for (const item of conv.items) {
    if (item.type === "user") addUserMessage(item.text);
    else if (item.type === "assistant") renderAssistantItem(item);
    else if (item.type === "tool") addToolCard(item, { replay: true });
    else if (item.type === "result") attachToolResult(item);
    else if (item.type === "summary") addNotice(item.text);
  }
  refreshEmpty();
  scrollBottom();
}

/* ================= Markdown ================= */
function renderInlineMd(raw) {
  let s = raw;
  const inline = [];
  s = s.replace(/`([^`\n]+)`/g, (_m, code) => {
    inline.push(code);
    return `\u0000I${inline.length - 1}\u0000`;
  });
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  s = s.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s.,!?;:）)。」』])/g, "$1<em>$2</em>");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" data-external="$2">$1</a>');
  s = s.replace(/\u0000I(\d+)\u0000/g, (_m, i) => `<code class="inline-code">${inline[Number(i)]}</code>`);
  return s;
}

function splitTableRow(line) {
  let trimmed = line.trim();
  if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
  if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSepLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length >= 2 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseTableAligns(line) {
  return splitTableRow(line).map((c) => {
    if (c.startsWith(":") && c.endsWith(":")) return "center";
    if (c.endsWith(":")) return "right";
    return "left";
  });
}

function renderMarkdown(src) {
  if (!src) return "";
  const blocks = [];
  let text = String(src).replace(/```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*?)```/g, (_m, lang, code) => {
    blocks.push({ lang: lang || "code", code: code.replace(/\n$/, "") });
    return `\u0000B${blocks.length - 1}\u0000`;
  });

  text = escapeHtml(text);

  const lines = text.split("\n");
  const out = [];
  let para = [];
  let list = null;
  let quote = [];
  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.map(renderInlineMd).join("<br>")}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };
  const flushQuote = () => {
    if (quote.length) {
      out.push(`<blockquote>${quote.map(renderInlineMd).join("<br>")}</blockquote>`);
      quote = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) {
      flushPara();
      closeList();
      flushQuote();
      continue;
    }
    if (/^\u0000B\d+\u0000$/.test(line)) {
      flushPara();
      closeList();
      flushQuote();
      out.push(line);
      continue;
    }
    if (/^(?:[-*_]\s*){3,}$/.test(line)) {
      flushPara();
      closeList();
      flushQuote();
      out.push("<hr>");
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isTableSepLine(lines[i + 1])) {
      flushPara();
      closeList();
      flushQuote();
      const headers = splitTableRow(line);
      const aligns = parseTableAligns(lines[i + 1]);
      i += 1;
      const bodyRows = [];
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1].trim();
        if (!nextLine || !nextLine.includes("|") || /^\u0000B\d+\u0000$/.test(nextLine)) break;
        bodyRows.push(splitTableRow(nextLine));
        i += 1;
      }
      const thead = headers
        .map((h, idx) => `<th style="text-align:${aligns[idx] || "left"}">${renderInlineMd(h)}</th>`)
        .join("");
      const tbody = bodyRows
        .map(
          (row) =>
            `<tr>${headers
              .map((_, idx) => `<td style="text-align:${aligns[idx] || "left"}">${renderInlineMd(row[idx] ?? "")}</td>`)
              .join("")}</tr>`,
        )
        .join("");
      out.push(`<div class="md-table-wrap"><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></div>`);
      continue;
    }
    const bq = /^&gt;\s?(.*)$/.exec(line);
    if (bq) {
      flushPara();
      closeList();
      quote.push(bq[1]);
      continue;
    }
    flushQuote();
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      flushPara();
      closeList();
      const level = Math.min(heading[1].length + 2, 5);
      out.push(`<h${level}>${renderInlineMd(heading[2])}</h${level}>`);
      continue;
    }
    const task = /^[-*]\s+\[([ xX])\]\s+(.*)$/.exec(line);
    if (task) {
      flushPara();
      if (list !== "ul") {
        closeList();
        out.push('<ul class="md-task-list">');
        list = "ul";
      }
      const checked = task[1].toLowerCase() === "x";
      out.push(`<li class="md-task-item${checked ? " checked" : ""}"><span class="md-task-box" aria-hidden="true">${checked ? "✓" : ""}</span><span>${renderInlineMd(task[2])}</span></li>`);
      continue;
    }
    const bullet = /^[-*]\s+(.*)$/.exec(line);
    if (bullet) {
      flushPara();
      if (list !== "ul") {
        closeList();
        out.push("<ul>");
        list = "ul";
      }
      out.push(`<li>${renderInlineMd(bullet[1])}</li>`);
      continue;
    }
    const ordered = /^\d+[.)]\s+(.*)$/.exec(line);
    if (ordered) {
      flushPara();
      if (list !== "ol") {
        closeList();
        out.push("<ol>");
        list = "ol";
      }
      out.push(`<li>${renderInlineMd(ordered[1])}</li>`);
      continue;
    }
    closeList();
    para.push(line);
  }
  flushPara();
  closeList();
  flushQuote();

  return out
    .join("")
    .replace(/\u0000B(\d+)\u0000/g, (_m, i) => {
      const b = blocks[Number(i)];
      return `<div class="code-block"><div class="code-head"><span>${escapeHtml(b.lang)}</span><button class="code-copy" data-code-copy>复制</button></div><pre><code>${escapeHtml(b.code)}</code></pre></div>`;
    });
}

/* ================= 消息渲染 ================= */
function scrollBottom() {
  chatEl.scrollTop = chatEl.scrollHeight;
  if (scrollBottomBtn) scrollBottomBtn.hidden = true;
}
function nearBottom() {
  return chatEl.scrollHeight - chatEl.scrollTop - chatEl.clientHeight < 140;
}
function makeAction(label, iconId, action) {
  const btn = el("button", "msg-action");
  btn.type = "button";
  btn.dataset.action = action;
  // 文本节点无法挂属性，包一层 span 才能走 data-i18n-key 标记通道
  //（消息正文本身不该被翻译，所以不能指望 translateTree 扫 .msg）。
  const text = document.createElement("span");
  text.textContent = label;
  markI18n(text, "msg.action");
  btn.append(svgIcon(iconId), text);
  return btn;
}
function addUserMessage(text) {
  const row = el("div", "msg user");
  const bubble = el("div", "bubble");
  bubble.textContent = text;
  row.appendChild(bubble);
  row._raw = text;
  messagesEl.appendChild(row);
  scrollBottom();
}
function addAssistantMessage(text) {
  const row = el("div", "msg assistant");
  const avatar = el("div", "avatar");
  const img = document.createElement("img");
  img.src = "assets/logo-128.png";
  img.alt = "";
  avatar.appendChild(img);

  const body = el("div", "body");
  const md = el("div", "md");
  md.innerHTML = renderMarkdown(text);
  const actions = el("div", "msg-actions");
  actions.append(makeAction("复制", "#i-copy", "copy"), makeAction("重新生成", "#i-retry", "retry"));
  body.append(md, actions);
  row.append(avatar, body);
  row._raw = text;
  messagesEl.appendChild(row);
  applyI18n();
  scrollBottom();
  return { row, md };
}
function formatTokens(n) {
  const v = Number(n) || 0;
  if (v >= 10000) return `${Math.round(v / 1000)}k`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
  return String(v);
}
/** 在本轮助手消息下方展示 token 用量与耗时，让「更快 / 更省」可被看见。 */
function attachTurnStats(stats) {
  const rows = messagesEl.querySelectorAll(".msg.assistant");
  const row = rows[rows.length - 1];
  if (!row) return;
  const body = row.querySelector(".body");
  if (!body) return;
  row.querySelector(".msg-stats")?.remove();
  const parts = [];
  const input = stats.inputTokens || 0;
  const output = stats.outputTokens || 0;
  const cached = stats.cacheReadTokens || 0;
  const cacheWrite = stats.cacheWriteTokens || 0;
  // Anthropic 的 inputTokens 不含缓存读写；OpenAI 兼容接口的 prompt_tokens 已包含命中部分。
  const separateCache =
    typeof stats.provider === "string" && stats.provider
      ? /anthropic/i.test(stats.provider)
      : cacheWrite > 0;
  const promptTotal = separateCache ? input + cached + cacheWrite : input;
  const hitRate = promptTotal > 0 ? Math.min(100, Math.max(0, (cached / promptTotal) * 100)) : 0;
  const hitText = hitRate > 0 && hitRate < 1 ? "<1" : String(Math.round(hitRate));
  if (input || output) parts.push(`↑${formatTokens(input)} ↓${formatTokens(output)}`);
  if (cached) parts.push(`缓存 ${formatTokens(cached)}`);
  if (promptTotal > 0 && (cached > 0 || cacheWrite > 0)) parts.push(`命中 ${hitText}%`);
  if (stats.elapsedMs) parts.push(`${(stats.elapsedMs / 1000).toFixed(1)}s`);
  if (!parts.length) return;
  const line = el("div", "msg-stats");
  line.textContent = parts.join(" · ");
  line.title = `输入 ${input} tokens · 输出 ${output} tokens · 缓存命中 ${cached}（${hitText}%） · 用时 ${stats.elapsedMs}ms · ${stats.steps} 轮`;
  body.appendChild(line);
}
/** 回放对话时重建助手消息，并把该轮的 token / 耗时统计重新挂回去（否则重启后丢失）。 */
function renderAssistantItem(item) {
  addAssistantMessage(item.text);
  if (item.stats) attachTurnStats(item.stats);
}
function addNotice(text) {
  const node = el("div", "notice");
  node.textContent = translateString(text);
  messagesEl.appendChild(node);
  scrollBottom();
}
// 推理模型会先输出一段思考内容，界面用这个提示告诉用户「它没卡住」。
let thinkingEl = null;
let turnHadAssistant = false;

// ===== Thinking Orbs：思考指示器里的粒子球 =====
// 参考 libraries.dev/orbs 的九态动效（MIT）；这里用轻量 canvas 重绘，不引入 React 依赖。
const ORB_STATES = {
  working: { color: "#6b5bd6", rot: 1.6, turb: 0.10, pulse: 0.10 },
  searching: { color: "#2f97c4", rot: 3.2, turb: 0.07, pulse: 0.06 },
  solving: { color: "#d99a3f", rot: 0.9, turb: 0.18, pulse: 0.18 },
  listening: { color: "#3fae83", rot: 0.6, turb: 0.14, pulse: 0.28 },
  connecting: { color: "#2f8fc9", rot: 3.8, turb: 0.05, pulse: 0.05 },
  weaving: { color: "#ac53c2", rot: 2.4, turb: 0.14, pulse: 0.10 },
  composing: { color: "#d15a9b", rot: 1.5, turb: 0.12, pulse: 0.12 },
  breathing: { color: "#7b7ef0", rot: 0.4, turb: 0.12, pulse: 0.34 },
  shaping: { color: "#4f97d0", rot: 1.1, turb: 0.16, pulse: 0.14 },
};
let orb = null;
function orbRand(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function orbRGBA(hex, alpha) {
  const h = String(hex).replace("#", "");
  const r = parseInt(h.slice(0, 2), 16), g = parseInt(h.slice(2, 4), 16), b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}
function mountOrb(canvas) {
  const dpr = window.devicePixelRatio || 1;
  const size = 18;
  canvas.width = Math.round(size * dpr);
  canvas.height = Math.round(size * dpr);
  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const rnd = orbRand(20261130);
  const N = 40;
  orb = {
    ctx, size, state: "working", t0: performance.now(), raf: 0,
    parts: Array.from({ length: N }, (_, i) => ({
      base: (i / N) * Math.PI * 2,
      ph: rnd() * Math.PI * 2,
      ph2: rnd() * Math.PI * 2,
      rr: 0.35 + rnd() * 0.65,
      sz: 0.6 + rnd() * 1.0,
      dir: rnd() > 0.25 ? 1 : -1,
    })),
  };
  const loop = (ts) => { if (!orb) return; drawOrb(ts, false); orb.raf = requestAnimationFrame(loop); };
  orb.raf = requestAnimationFrame(loop);
}
function drawOrb(ts, still) {
  if (!orb) return;
  const { ctx, size } = orb;
  const st = ORB_STATES[orb.state] || ORB_STATES.working;
  const t = still ? 0 : (ts - orb.t0) / 1000;
  const cx = size / 2, cy = size / 2, R = size / 2 - 2;
  ctx.clearRect(0, 0, size, size);

  // 呼吸式整体缩放，让球体“活着”
  const breath = 1 + 0.06 * Math.sin(t * 1.4);
  const g = ctx.createRadialGradient(cx, cy, 0, cx, cy, R + 1.5);
  g.addColorStop(0, orbRGBA(st.color, 0.6));
  g.addColorStop(0.5, orbRGBA(st.color, 0.24));
  g.addColorStop(1, orbRGBA(st.color, 0));
  ctx.fillStyle = g;
  ctx.beginPath(); ctx.arc(cx, cy, (R + 1.5) * breath, 0, Math.PI * 2); ctx.fill();

  ctx.save();
  ctx.shadowColor = st.color;
  ctx.shadowBlur = 4;
  ctx.fillStyle = st.color;
  const rot = t * st.rot;
  for (const p of orb.parts) {
    // 三层正弦叠加形成持续湍流，避免看起来像静止点阵
    const wob = Math.sin(t * 1.7 + p.ph) * st.turb + Math.sin(t * 2.6 + p.ph2) * st.turb * 0.6;
    const rad = R * ((0.55 + 0.34 * p.rr) * breath + wob + st.pulse * 0.5 * Math.sin(t * 1.2 + p.ph));
    const ang = p.base + rot * p.dir + wob * 1.6 + 0.25 * Math.sin(t * 0.9 + p.ph2);
    const x = cx + Math.cos(ang) * rad;
    const y = cy + Math.sin(ang) * rad;
    const tw = 0.5 + 0.5 * Math.sin(t * 3 + p.ph2);
    ctx.globalAlpha = 0.35 + 0.6 * tw;
    ctx.beginPath(); ctx.arc(x, y, p.sz * (0.8 + 0.5 * tw), 0, Math.PI * 2); ctx.fill();
  }
  // 两个绕圈的高亮点，动态更醒目
  for (let k = 0; k < 2; k++) {
    const a = rot * (1.5 + k * 0.6) + k * Math.PI;
    const rr2 = R * (0.78 + 0.1 * Math.sin(t * 2 + k));
    const x = cx + Math.cos(a) * rr2, y = cy + Math.sin(a) * rr2;
    ctx.globalAlpha = 0.95;
    ctx.beginPath(); ctx.arc(x, y, 1.4, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
  ctx.globalAlpha = 1;
}
function setOrbState(state) { if (orb) orb.state = ORB_STATES[state] ? state : "working"; }
function destroyOrb() {
  if (orb) { if (orb.raf) cancelAnimationFrame(orb.raf); orb = null; }
}

function showThinking(state = "working") {
  if (!thinkingEl) {
    thinkingEl = el("div", "thinking-hint");
    const canvas = el("canvas", "th-orb");
    const label = el("span", "th-label");
    label.textContent = "模型正在思考…";
    thinkingEl.append(canvas, label);
  }
  if (!thinkingEl.isConnected) messagesEl.appendChild(thinkingEl);
  const canvas = thinkingEl.querySelector(".th-orb");
  if (!orb) mountOrb(canvas);
  setOrbState(state);
  scrollBottom();
}
function hideThinking() {
  if (thinkingEl && thinkingEl.isConnected) thinkingEl.remove();
  destroyOrb();
}
function labelNode(text) {
  const node = el("div", "tool-label");
  node.textContent = text;
  // 工具卡片内的 UI 标签（"参数"/"输出"等）需要跟随语言，走标记通道。
  if (text) markI18n(node, "tool.label");
  return node;
}
/** 变更预览的可读摘要（审批卡片标题下方）。 */
function previewSummary(preview) {
  if (!preview) return "";
  if (preview.kind === "diff") {
    return `将${preview.isNew ? "新建" : "写入"} ${preview.path}（+${preview.added || 0} −${preview.removed || 0} 行）`;
  }
  if (preview.kind === "command") return `将执行命令：${cap(preview.command, 120)}`;
  return "";
}
/** 渲染写入 diff / 待执行命令预览。 */
function buildPreviewNode(preview) {
  if (!preview) return null;
  const wrap = el("div", "preview-wrap");
  const head = el("div", "preview-head");
  if (preview.kind === "diff") {
    const label = el("span");
    label.textContent = preview.isNew ? "新建文件" : "写入预览";
    const pathEl = el("span", "preview-path");
    pathEl.textContent = preview.path || "";
    const stat = el("span", "preview-stat");
    const add = el("span", "add");
    add.textContent = `+${preview.added || 0}`;
    const del = el("span", "del");
    del.textContent = `−${preview.removed || 0}`;
    stat.append(add, del);
    head.append(label, pathEl, stat);
    wrap.appendChild(head);
    const view = el("pre", "diff-view");
    for (const line of String(preview.diff || "").split("\n")) {
      const cls = line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : "meta";
      const row = el("span", `diff-line ${cls}`);
      row.textContent = line || " ";
      view.appendChild(row);
    }
    if (preview.truncated) {
      const more = el("span", "diff-line meta");
      more.textContent = "…（预览已截断）";
      view.appendChild(more);
    }
    wrap.appendChild(view);
    return wrap;
  }
  if (preview.kind === "command") {
    const label = el("span");
    label.textContent = "将要执行";
    head.append(label);
    wrap.appendChild(head);
    const view = el("div", "command-view");
    const prompt = el("span", "prompt");
    prompt.textContent = "$ ";
    view.append(prompt, document.createTextNode(preview.command || ""));
    wrap.appendChild(view);
    return wrap;
  }
  return null;
}
function addToolCard(item, { replay = false } = {}) {
  const card = el("div", "tool-card");
  const head = el("button", "tool-head");
  head.type = "button";

  const status = el("span", `tool-status ${item.decision}`);
  const name = el("span", "tool-name");
  name.textContent = item.name;
  const isGit = String(item.name || "").startsWith("git_");
  const gitTag = isGit ? el("span", "git-tag") : null;
  if (gitTag) gitTag.textContent = "GIT";
  const badge = el("span", `badge ${item.decision}`);
  badge.textContent = item.decision === "auto" ? "自动" : item.decision === "ask" ? "待批准" : "已拒绝";
  markI18n(badge, "tool.badge");

  const meta = el("span", "tool-meta");
  if (item.risk) {
    const risk = el("span", "tool-risk");
    risk.textContent = `风险 ${({ low: "低", medium: "中", high: "高" })[item.risk] || item.risk}`;
    markI18n(risk, "tool.risk");
    meta.appendChild(risk);
  }
  meta.appendChild(svgIcon("#i-chevron", "tool-chevron"));
  head.append(status, name);
  if (gitTag) head.appendChild(gitTag);
  head.append(badge, meta);
  if (item.reasons?.length) head.title = item.reasons.join("；");

  const body = el("div", "tool-body");
  // git 卡片：先用一行人话摘要说明将要做什么（提交信息 / diff 范围），
  // 再复用既有的 preview（命令预览）与审批按钮，不新造通道。
  if (isGit) {
    const line = el("div", "git-call");
    line.textContent = gitCallSummary(item.name, item.args);
    body.appendChild(line);
  }
  const previewNode = buildPreviewNode(item.preview);
  if (previewNode) body.appendChild(previewNode);
  const summary = previewSummary(item.preview);
  if (summary) {
    const summaryNode = el("div", "approval-summary");
    summaryNode.textContent = summary;
    body.appendChild(summaryNode);
  }
  const pre = document.createElement("pre");
  pre.textContent = JSON.stringify(item.args ?? {}, null, 2);
  const slot = el("div", "tool-result-slot");
  body.append(labelNode("参数"), pre, slot);

  if (item.decision === "ask" && !replay && !item.resolution) {
    const wrap = el("div", "approval");
    const yes = el("button", "yes");
    yes.type = "button";
    yes.textContent = "批准";
    markI18n(yes, "tool.approve");
    // T13 三态审批：批准（一次）/ 记住（该工具）/ 信任此文件夹 / 拒绝。
    const remember = el("button", "remember");
    remember.type = "button";
    remember.textContent = "记住";
    remember.title = "记住这个工具：该目录内同类调用不再询问";
    markI18n(remember, "tool.remember");
    const trust = el("button", "trust");
    trust.type = "button";
    trust.textContent = "信任此文件夹";
    trust.title = "该目录内所有待批准操作将自动放行";
    markI18n(trust, "tool.trust");
    const no = el("button", "no");
    no.type = "button";
    no.textContent = "拒绝";
    markI18n(no, "tool.deny");
    yes.addEventListener("click", () => decideApproval(entry, true, "once"));
    remember.addEventListener("click", () => decideApproval(entry, true, "always_tool"));
    trust.addEventListener("click", () => decideApproval(entry, true, "always_folder"));
    no.addEventListener("click", () => decideApproval(entry, false, "once"));
    wrap.append(yes, remember, trust, no);
    body.appendChild(wrap);
    card.classList.add("open");
  } else if (item.resolution) {
    const done = el("div", "approval-done");
    done.textContent = item.resolution === "approved" ? "已批准该工具调用" : "已拒绝该工具调用";
    markI18n(done, "tool.resolution");
    body.appendChild(done);
  }

  head.addEventListener("click", () => card.classList.toggle("open"));
  card.append(head, body);
  messagesEl.appendChild(card);
  applyI18n();
  scrollBottom();

  const entry = { item, el: card, head, status, badge, slot, turnId: item.turnId };
  toolCards.set(item.callId, entry);
  // 历史重放：记住过的调用在下次打开会话时仍要显示徽标（否则用户会以为记忆丢了）。
  if (item.remembered) attachRememberedBadge(entry, item.remembered);
  return entry;
}

/**
 * 「已记住」徽标（T13）：审批记忆把一次 ask 直接放行时打上（turn/tool.auto），
 * 或用户自己点了「记住 / 信任此文件夹」后补上。点击徽标即撤销该条记忆。
 *
 * 为什么要 stopPropagation：徽标挂在 tool-head（本身是个 button）里，
 * 不拦截冒泡会顺带把卡片折叠掉。
 */
function attachRememberedBadge(entry, info) {
  if (!entry || !entry.head) return;
  if (entry.head.querySelector(".badge.remembered")) {
    if (info && info.key) {
      const existing = entry.head.querySelector(".badge.remembered");
      existing.dataset.key = info.key;
    }
    return;
  }
  const badge = el("span", "badge remembered");
  badge.setAttribute("role", "button");
  badge.tabIndex = 0;
  // folder 与 tool 两种粒度的文案不同：用户需要一眼看出「放行面」有多大。
  badge.textContent = info && info.via === "folder" ? "已信任文件夹" : "已记住";
  badge.title = "点击撤销这条审批记忆";
  markI18n(badge, "tool.remembered");
  if (info && info.key) badge.dataset.key = info.key;
  const forget = async (event) => {
    event.stopPropagation();
    event.preventDefault();
    const key = badge.dataset.key;
    if (!key) return;
    try {
      const res = await rpc("approval/forget", { key });
      if (res && res.removed) {
        badge.remove();
        toast("已撤销该条审批记忆");
      } else {
        toast("撤销失败：未找到该条记忆");
      }
    } catch (err) {
      toast(`撤销失败：${err.message}`);
    }
  };
  badge.addEventListener("click", forget);
  badge.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") void forget(event);
  });
  entry.head.appendChild(badge);
  // 记忆放行意味着这次调用已经执行：把还在等用户点击的按钮换成既成事实，
  // 否则用户会以为还需要再点一次（点了会拿到 accepted=false）。
  const live = entry.el ? entry.el.querySelector(".approval") : null;
  if (live && !entry.item.resolution) {
    entry.item.resolution = "approved";
    const done = el("div", "approval-done");
    done.textContent = "已记住并批准该工具调用";
    markI18n(done, "tool.resolution");
    live.replaceWith(done);
  }
  applyI18n();
}
function attachToolResult(item) {
  const entry = toolCards.get(item.callId);
  if (!entry) {
    const card = el("div", "tool-card open");
    const head = el("div", "tool-head");
    const status = el("span", `tool-status ${item.ok ? "ok" : "err"}`);
    const name = el("span", "tool-name");
    name.textContent = `${item.name} · 结果`;
    markI18n(name, "tool.result");
    head.append(status, name);
    const pre = document.createElement("pre");
    pre.className = item.ok ? "ok" : "err";
    pre.textContent = item.content || "(无输出)";
    const body = el("div", "tool-body");
    body.appendChild(pre);
    card.append(head, body);
    messagesEl.appendChild(card);
    scrollBottom();
    return;
  }
  entry.status.className = `tool-status ${item.ok ? "ok" : "err"}`;
  const pre = document.createElement("pre");
  pre.className = item.ok ? "ok" : "err";
  pre.textContent = item.content || "(无输出)";
  entry.slot.append(labelNode("结果"), pre);
  if (!item.ok) entry.el.classList.add("open");
  scrollBottom();
}
/**
 * 审批三态（T13）：scope = "once" | "always_tool" | "always_folder"。
 * `always_folder` 会把这个目录内所有待批准操作一并放行，属于较大的授权面，
 * 因此先做二次确认（明确写出后果），确认后才发 RPC。
 */
async function decideApproval(entry, approved, scope = "once") {
  const folder = state.workspace || "";
  if (approved && scope === "always_folder") {
    const message =
      state.lang === "zh-CN"
        ? `信任整个文件夹？\n\n${folder || "（当前工作目录）"}\n\n该目录内所有待批准操作将自动放行、不再询问。\n可随时在工具卡片的「已信任文件夹」徽标上点击撤销。`
        : `Trust the whole folder?\n\n${folder || "(current working directory)"}\n\nEvery pending approval in this folder will be auto-approved without asking.\nYou can revoke it anytime from the "Folder trusted" badge.`;
    if (typeof window.confirm === "function" && !window.confirm(message)) return;
  }
  entry.el.querySelectorAll(".approval button").forEach((b) => (b.disabled = true));
  try {
    const res = await rpc("tool/approve", {
      turnId: entry.turnId,
      callId: entry.item.callId,
      approved,
      scope,
    });
    // 内核找不到 pending（例如该调用已被审批记忆自动放行）：不要假装点击生效。
    if (res && res.accepted === false) {
      toast("该调用已自动放行（审批记忆），本次点击未生效");
      return;
    }
    entry.item.resolution = approved ? "approved" : "rejected";
    // 记住成功才显示徽标：落盘失败（或 scope=once）时不能骗用户「已记住」。
    if (approved && scope !== "once" && res && res.remembered) {
      attachRememberedBadge(entry, { via: scope === "always_folder" ? "folder" : "tool", key: res.remembered });
    }
    const wrap = entry.el.querySelector(".approval");
    if (wrap) {
      const done = el("div", "approval-done");
      const remembered = approved && scope !== "once";
      done.textContent = approved
        ? remembered
          ? "已记住并批准该工具调用"
          : "已批准该工具调用"
        : "已拒绝该工具调用";
      markI18n(done, "tool.resolution");
      wrap.replaceWith(done);
      applyI18n();
    }
    scheduleSave(0);
  } catch (err) {
    toast(`审批失败：${err.message}`);
  }
}

/* ================= 流式渲染 ================= */
function scheduleAssistantRender() {
  if (renderRaf) return;
  renderRaf = requestAnimationFrame(() => {
    renderRaf = 0;
    if (!currentAssistant || !currentAssistantItem) return;
    const stick = nearBottom();
    currentAssistant.md.innerHTML = renderMarkdown(currentAssistantItem.text) + '<span class="cursor"></span>';
    currentAssistant.row._raw = currentAssistantItem.text;
    if (stick) scrollBottom();
    updateContextMeter();
  });
}
function finishAssistantSegment() {
  if (renderRaf) {
    cancelAnimationFrame(renderRaf);
    renderRaf = 0;
  }
  if (currentAssistant) {
    const text = currentAssistantItem ? currentAssistantItem.text : currentAssistant.row._raw || "";
    currentAssistant.md.innerHTML = renderMarkdown(text);
    currentAssistant.row._raw = text;
  }
  currentAssistant = null;
  currentAssistantItem = null;
}
function updateSendState() {
  // 生成中按钮是「停止」，永远可点；空闲时按输入内容决定是否可发送。
  sendBtn.disabled = !busy && !inputEl.value.trim() && state.attachments.length === 0;
}
function setBusy(value) {
  busy = value;
  sendBtn.innerHTML = value ? STOP_ICON : SEND_ICON;
  sendBtn.title = value ? "停止生成 (Esc)" : "发送";
  statusEl.classList.toggle("busy", value);
  statusText.textContent = value ? "生成中…" : "就绪";
  updateSendState();
  applyI18n();
}
function maybeNotifyDone() {
  const cfg = state.appSettings || {};
  if (!cfg.notifyDone) return;
  // 默认只在后台通知：用户正盯着窗口时再弹系统通知是打扰。
  if (cfg.notifyBackground !== false && !document.hidden) return;
  void api.notifyDone?.({ title: "Q · 任务完成", body: activeConv?.title || "本轮任务已结束" });
}
function finishTurn() {
  finishAssistantSegment();
  setBusy(false);
  currentTurnId = null;
  if (activeConv) {
    activeConv.updatedAt = Date.now();
    const firstUser = activeConv.items.find((i) => i.type === "user");
    if (firstUser && activeConv.title === "新对话") activeConv.title = titleFrom(firstUser.text);
  }
  renderConvList();
  updateHeader();
  updateContextMeter();
  saveNow();
}

/* ================= RPC ================= */
let seq = 0;
const pending = new Map();

function rpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = ++seq;
    pending.set(id, { resolve, reject });
    api.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

api.onLine((line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.id !== undefined && pending.has(msg.id)) {
    const p = pending.get(msg.id);
    pending.delete(msg.id);
    if (msg.error) p.reject(new Error(msg.error.message || "请求失败"));
    else p.resolve(msg.result);
    return;
  }
  if (msg.method) handleEvent(msg.method, msg.params || {});
});

const compareTurnMap = new Map();

function handleEvent(method, p) {
  if (p && p.turnId && compareTurnMap.has(p.turnId)) {
    compareTurnMap.get(p.turnId)(method, p);
    return;
  }
  // 侧边对话使用独立会话：按 turnId 分流，避免把它的流式事件写进主线对话。
  if (sideTurnId && p && p.turnId === sideTurnId) {
    handleSideEvent(method, p);
    return;
  }
  switch (method) {
    case "turn/thinking":
      showThinking("solving");
      break;
    case "turn/delta": {
      hideThinking();
      if (!activeConv) break;
      if (!currentAssistantItem) {
        currentAssistantItem = { type: "assistant", text: "" };
        activeConv.items.push(currentAssistantItem);
        currentAssistant = addAssistantMessage("");
        turnHadAssistant = true;
      }
      currentAssistantItem.text += p.text;
      currentAssistant.row._raw = currentAssistantItem.text;
      scheduleAssistantRender();
      break;
    }
    case "turn/tool_call": {
      if (!activeConv) break;
      finishAssistantSegment();
      const item = {
        type: "tool",
        callId: p.call.id,
        name: p.call.name,
        args: p.call.args || {},
        decision: p.decision,
        risk: p.risk,
        reasons: p.reasons || [],
        preview: p.preview,
        turnId: p.turnId,
        resolution: null,
      };
      activeConv.items.push(item);
      addToolCard(item);
      scheduleSave();
      break;
    }
    case "turn/tool_result": {
      if (!activeConv) break;
      const item = {
        type: "result",
        callId: p.result.id,
        name: p.result.name,
        ok: !!p.result.ok,
        content: String(p.result.content ?? ""),
      };
      activeConv.items.push(item);
      attachToolResult(item);
      scheduleSave();
      break;
    }
    case "turn/tool.auto": {
      // 审批记忆直接放行（用户没点按钮）：在对应卡片上打「已记住」徽标，可就地撤销。
      const entry = toolCards.get(p.callId);
      if (entry) {
        entry.item.remembered = { via: p.via, key: p.key };
        attachRememberedBadge(entry, { via: p.via, key: p.key });
      }
      break;
    }
    case "checkpoint/created": {
      if (p?.checkpoint && typeof attachCheckpointPill === "function") {
        attachCheckpointPill(p.checkpoint);
      }
      break;
    }
    case "turn/done": {
      hideThinking();
      // finishTurn 会把 currentAssistantItem 置空，先抓住引用，好把统计写进对话记录。
      const lastAssistant = currentAssistantItem;
      finishTurn();
      if (turnHadAssistant) {
        if (p.stats) {
          attachTurnStats(p.stats);
          if (lastAssistant) {
            lastAssistant.stats = p.stats;
            scheduleSave();
          }
        }
      } else {
        // 模型只回了思考内容或空串：明确告诉用户，而不是留一条没有回复的消息。
        addNotice("模型这次没有给出最终内容（可能思考过程占满了输出长度），请重试。");
      }
      turnHadAssistant = false;
      // 只在正常完成时通知；turn/error 也走 finishTurn，但不能谎报「已完成」。
      maybeNotifyDone();
      break;
    }
    case "turn/error":
      hideThinking();
      finishAssistantSegment();
      addNotice(`错误：${p.message}`);
      setBusy(false);
      finishTurn();
      turnHadAssistant = false;
      break;
    case "subagent/update":
      updateSubagent(p);
      break;
    case "plan/proposed":
      if (!activeConv) break;
      finishAssistantSegment();
      addPlanCard(p);
      break;
    case "schedule/event":
      if (p.type === "done" && p.name) toast(`定时任务「${p.name}」已完成`);
      else if (p.type === "error") toast(`定时任务「${p.name}」执行失败`);
      if (!settingsModal.hidden && !document.querySelector('[data-page-panel="automation"]')?.hidden) {
        void loadSchedules();
      }
      break;
    default:
      break;
  }
}

/* ================= 执行模式（normal / plan，Shift+Tab 切换） ================= */
function renderModeLabel() {
  if (!modeLabelEl) return;
  modeLabelEl.textContent = state.mode === "plan" ? "计划模式" : "普通模式";
  if (modeToggleEl) {
    modeToggleEl.classList.toggle("on", state.mode === "plan");
    modeToggleEl.title = state.mode === "plan" ? "计划模式已开启（Shift+Tab 退出）" : "计划模式（Shift+Tab）";
  }
}
function setMode(mode) {
  state.mode = mode === "plan" ? "plan" : "normal";
  write(LS.mode, state.mode);
  renderModeLabel();
  toast(state.mode === "plan" ? "已切换到计划模式：先只读探索，再产出计划待批准" : "已切换到普通模式");
}
function toggleMode() {
  setMode(state.mode === "plan" ? "normal" : "plan");
}

/* ================= Plan 卡片（plan/proposed → 人审） ================= */
/**
 * 渲染计划人审卡片：步骤可编辑（增 / 删 / 改），四个动作分别走
 * plan/approve（带编辑后的 steps）/ plan/replan（带反馈）/ plan/cancel。
 * 全部复用既有 RPC 通道，不新造审批链路。
 */
function addPlanCard(p) {
  const planId = String(p.planId || "");
  const turnId = String(p.turnId || "");
  const card = el("div", "plan-card");
  const head = el("div", "plan-head");
  const title = el("span", "", "");
  title.textContent = "计划待批准";
  markI18n(title, "plan.title");
  const count = el("span", "plan-status");
  count.textContent = `${(p.steps || []).length} 步 · 探索 ${(p.explored || []).length} 次`;
  markI18n(count, "plan.count");
  const pid = el("span", "plan-id");
  pid.textContent = planId;
  head.append(title, count, pid);

  const body = el("div", "plan-body");
  const stepsWrap = el("div", "plan-steps");
  const rows = [];

  const addRow = (text) => {
    const row = el("div", "plan-step");
    const idx = el("span", "plan-idx");
    const input = document.createElement("input");
    input.type = "text";
    input.value = text || "";
    input.spellcheck = false;
    const del = el("button", "plan-del");
    del.type = "button";
    del.textContent = "×";
    del.title = "删除该步骤";
    del.addEventListener("click", () => {
      const i = rows.findIndex((r) => r.row === row);
      if (i >= 0) rows.splice(i, 1);
      row.remove();
      renumber();
    });
    row.append(idx, input, del);
    rows.push({ row, input });
    stepsWrap.appendChild(row);
    renumber();
    return input;
  };
  const renumber = () => rows.forEach((r, i) => (r.row.querySelector(".plan-idx").textContent = String(i + 1)));

  for (const step of p.steps || []) addRow(step.step);

  const addStepBtn = el("button", "", "");
  addStepBtn.type = "button";
  addStepBtn.textContent = "＋ 添加步骤";
  addStepBtn.className = "mini-btn";
  markI18n(addStepBtn, "plan.addStep");
  // T05 遗漏：该按钮此前未绑定点击，点了不增行。补上并让新行同步 i18n 属性。
  addStepBtn.addEventListener("click", () => {
    const input = addRow("");
    applyI18n();
    input.focus();
  });

  const note = document.createElement("input");
  note.type = "text";
  note.className = "plan-note";
  note.placeholder = "重新规划时给模型的反馈（可选）";
  note.spellcheck = false;

  const actions = el("div", "plan-actions");
  const approveBtn = el("button", "primary");
  approveBtn.type = "button";
  approveBtn.textContent = "批准并执行";
  markI18n(approveBtn, "plan.approve");
  const replanBtn = el("button", "", "");
  replanBtn.type = "button";
  replanBtn.textContent = "重新规划";
  markI18n(replanBtn, "plan.replan");
  const cancelBtn = el("button", "", "");
  cancelBtn.type = "button";
  cancelBtn.textContent = "取消本轮";
  markI18n(cancelBtn, "plan.cancel");

  const finish = (text, ok = true) => {
    actions.querySelectorAll("button").forEach((b) => (b.disabled = true));
    stepsWrap.querySelectorAll("input").forEach((i) => (i.disabled = true));
    note.disabled = true;
    addStepBtn.disabled = true;
    const status = el("div", ok ? "plan-status" : "ext-err");
    status.textContent = text;
    markI18n(status, "plan.status");
    body.appendChild(status);
    applyI18n();
    card.classList.toggle("done", ok);
  };

  const run = async (fn) => {
    actions.querySelectorAll("button").forEach((b) => (b.disabled = true));
    try {
      await fn();
    } catch (err) {
      toast(`计划操作失败：${err.message}`);
      actions.querySelectorAll("button").forEach((b) => (b.disabled = false));
    }
  };

  approveBtn.addEventListener("click", () =>
    run(async () => {
      const steps = rows
        .map((r) => r.input.value.trim())
        .filter(Boolean)
        .map((step) => ({ step, status: "pending" }));
      if (!steps.length) throw new Error("至少保留一个步骤");
      const res = await rpc("plan/approve", { turnId, steps });
      if (!res?.accepted) throw new Error(res?.error || "未批准");
      finish(`已批准 ${steps.length} 步，继续执行中…`);
    }),
  );
  replanBtn.addEventListener("click", () =>
    run(async () => {
      const res = await rpc("plan/replan", { turnId, note: note.value.trim() });
      if (!res?.accepted) throw new Error(res?.error || "未接受");
      finish("已退回重新规划，模型将基于反馈修订计划…");
    }),
  );
  cancelBtn.addEventListener("click", () =>
    run(async () => {
      const res = await rpc("plan/cancel", { turnId });
      if (!res?.accepted) throw new Error(res?.error || "未取消");
      finish("已取消本轮", false);
    }),
  );

  actions.append(approveBtn, replanBtn, cancelBtn);
  body.append(stepsWrap, addStepBtn, note, actions);
  card.append(head, body);
  messagesEl.appendChild(card);
  applyI18n();
  scrollBottom();
  scheduleSave();
}

/* ================= git 工具卡片 ================= */

function gitCallSummary(name, args) {
  const a = args || {};
  if (name === "git_commit") {
    const paths = Array.isArray(a.paths) ? a.paths.join(", ") : "";
    return `git commit -m "${cap(String(a.message || ""), 120)}"${paths ? ` · paths: ${paths}` : " · add -u"}`;
  }
  if (name === "git_diff") {
    const parts = [];
    if (a.path) parts.push(`path=${a.path}`);
    if (a.staged) parts.push("staged");
    if (a.stat) parts.push("stat");
    return `git diff${parts.length ? ` ${parts.join(" ")}` : ""}`;
  }
  return "git status";
}


/* ================= 子代理监控 ================= */
const subagents = new Map();
function updateSubagent(p) {
  subagents.set(p.id, p);
  subagentPanel.hidden = false;
  renderSubagents();
}
function renderSubagents() {
  saList.textContent = "";
  const items = [...subagents.values()]
    .sort((a, b) => (a.status === "running" ? 0 : 1) - (b.status === "running" ? 0 : 1))
    .slice(0, 8);
  for (const s of items) {
    const row = el("div", `sa-item ${s.status === "running" ? "" : s.status}`);
    const task = el("div", "sa-task");
    task.textContent = s.task;
    const stat = el("div", "sa-stat");
    const dot = el("span", "sa-dot");
    const label = el(
      "span",
      "",
    );
    label.textContent =
      s.status === "running" ? `执行中 · ${s.steps} 步` : s.status === "done" ? "已完成" : "失败";
    stat.append(dot, label);
    row.append(task, stat);
    saList.appendChild(row);
  }
}

/* ================= 上下文用量 ================= */
function fmtTokens(n) {
  if (n >= 1000) return `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k`;
  return String(n);
}
/** 粗略 token 估算：中英混排平均约 3.2 字符 / token。 */
function estimateConvTokens() {
  if (!activeConv) return 0;
  let chars = 0;
  for (const item of activeConv.items) {
    if (item.type === "user" || item.type === "assistant") chars += String(item.text || "").length;
    else if (item.type === "result") chars += String(item.content || "").length;
    else if (item.type === "summary") chars += String(item.text || "").length;
  }
  return Math.ceil(chars / 3.2);
}
/** 上下文用量的分项估算（系统提示词 / 工具与子智能体 / 对话 / MCP / 技能）。 */
const CTX_SIZES = [128000, 200000, 300000, 1000000];
const CTX_COLORS = {
  system: "#7f9d7a",
  tools: "#5f9ea0",
  conv: "#d97757",
  mcp: "#8b7bb8",
  skills: "#c9a227",
};
function ctxBreakdown() {
  const conv = estimateConvTokens();
  const subagents = state.subagents instanceof Map ? state.subagents.size : 0;
  return [
    { key: "system", name: "系统提示词", tokens: 2200 },
    { key: "tools", name: "工具及子智能体", tokens: 1500 + subagents * 240 },
    { key: "conv", name: "对话消息", tokens: conv },
    { key: "mcp", name: "连接器及MCP", tokens: 100 },
    { key: "skills", name: "技能", tokens: 140 },
  ].map((p) => ({ ...p, color: CTX_COLORS[p.key] }));
}
function ctxLimit() {
  const v = state.autoCompress || 128000;
  let best = 0;
  for (let i = 0; i < CTX_SIZES.length; i++) {
    if (Math.abs(CTX_SIZES[i] - v) < Math.abs(CTX_SIZES[best] - v)) best = i;
  }
  return CTX_SIZES[best];
}
let lastMeterAt = 0;
function updateContextMeter() {
  if (!ctxMeter) return;
  // 流式输出时按帧触发，做轻量节流避免重复遍历长会话。
  if (Date.now() - lastMeterAt < 300) return;
  lastMeterAt = Date.now();
  const total = ctxBreakdown().reduce((sum, p) => sum + p.tokens, 0);
  const limit = ctxLimit();
  const pct = Math.min(1, total / limit);
  // 圆环周长 2πr（r=15）≈94.25，按比例回填。
  if (ctxFill) ctxFill.style.strokeDashoffset = String(94.25 * (1 - pct));
  ctxMeter.classList.toggle("warn", pct >= 0.7 && pct < 0.9);
  ctxMeter.classList.toggle("danger", pct >= 0.9);
  ctxMeter.title = state.autoCompress
    ? `上下文已用 ${Math.round(pct * 100)}%；达到 ${fmtTokens(limit)} 时自动压缩`
    : "自动压缩已关闭";
  if (ctxPop && !ctxPop.hidden) renderCtxPop();
}
function renderCtxPop() {
  if (!ctxPop) return;
  const parts = ctxBreakdown();
  const limit = ctxLimit();
  const total = parts.reduce((sum, p) => sum + p.tokens, 0);
  cpPct.textContent = `${((total / limit) * 100).toFixed(1)}%`;
  cpUsed.textContent = fmtTokens(total);
  cpTotal.textContent = fmtTokens(limit);
  cpStack.textContent = "";
  cpLegend.textContent = "";
  for (const part of parts) {
    const pctLimit = (part.tokens / limit) * 100;
    const bar = el("i");
    bar.style.width = `${pctLimit}%`;
    bar.style.background = part.color;
    cpStack.appendChild(bar);
    const row = el("div", "cp-row");
    const dot = el("span", "cp-dot");
    dot.style.background = part.color;
    const name = el("span", "cp-name");
    name.textContent = part.name;
    const val = el("span", "cp-val");
    val.textContent = `${pctLimit.toFixed(pctLimit < 1 ? 1 : 0)}%`;
    row.append(dot, name, val);
    cpLegend.appendChild(row);
  }
  const idx = CTX_SIZES.indexOf(limit);
  cpSizeRange.value = String(idx < 0 ? 0 : idx);
  cpSizeLabel.textContent = `${fmtTokens(limit)} 上下文 · 默认`;
}
function positionPopover(pop, anchor) {
  const rect = anchor.getBoundingClientRect();
  const w = pop.offsetWidth || 300;
  // 水平居中在触发控件正上方，而不是右对齐到控件右边缘。
  let left = rect.left + rect.width / 2 - w / 2;
  left = Math.max(12, Math.min(left, window.innerWidth - w - 12));
  let top = rect.top - pop.offsetHeight - 10;
  if (top < 12) top = rect.bottom + 10;
  pop.style.left = `${left}px`;
  pop.style.top = `${top}px`;
}
function openCtxPop() {
  renderCtxPop();
  ctxPop.hidden = false;
  positionPopover(ctxPop, ctxMeter);
}
function closeCtxPop() {
  if (ctxPop) ctxPop.hidden = true;
}
function collectCompressMsgs() {
  const msgs = [];
  for (const item of activeConv?.items || []) {
    if (item.type === "user") msgs.push({ role: "user", text: item.text });
    else if (item.type === "assistant" && item.text) msgs.push({ role: "assistant", text: item.text });
    else if (item.type === "result") msgs.push({ role: "tool", text: `[${item.name}] ${item.content}` });
  }
  return msgs;
}
/** 把压缩结果写回会话：较早的消息替换为一条摘要，并重绘。 */
function applyCompression(res, msgs) {
  const older = Math.max(0, msgs.length - res.kept);
  const msgItems = activeConv.items.filter(
    (i) => i.type === "user" || (i.type === "assistant" && i.text) || i.type === "result",
  );
  const drop = new Set(msgItems.slice(0, older));
  const keptItems = activeConv.items.filter((i) => !drop.has(i));
  const summaryItem = {
    type: "summary",
    text: `（上下文已压缩：${res.originalChars} → ${res.summaryChars} 字符）\n${res.summary}`,
  };
  activeConv.items = [summaryItem, ...keptItems];
  activeConv.updatedAt = Date.now();
  clearChat();
  for (const item of activeConv.items) {
    if (item.type === "user") addUserMessage(item.text);
    else if (item.type === "assistant") renderAssistantItem(item);
    else if (item.type === "tool") addToolCard(item, { replay: true });
    else if (item.type === "result") attachToolResult(item);
    else if (item.type === "summary") addNotice(item.text);
  }
  refreshEmpty();
  updateContextMeter();
  saveNow();
}
/** 发送前检查用量，超过阈值时静默压缩较早对话。 */
async function maybeAutoCompress() {
  if (!activeConv || !state.autoCompress) return;
  if (estimateConvTokens() < state.autoCompress) return;
  const msgs = collectCompressMsgs();
  if (msgs.length <= 8) return;
  try {
    const res = await rpc("context/compress", { messages: msgs, keep: 8 });
    applyCompression(res, msgs);
    toast("上下文已自动压缩");
  } catch {
    /* 压缩失败不阻塞发送 */
  }
}

/* ================= 发送 ================= */
function buildInput(text, attachments) {
  if (!attachments.length) return text;
  const parts = attachments.map((a) => `<file name="${a.name}">\n${a.content}\n</file>`);
  return `${text}\n\n${parts.join("\n\n")}`.trim();
}
function autoGrow() {
  inputEl.style.height = "auto";
  inputEl.style.height = `${Math.min(inputEl.scrollHeight, 176)}px`;
}
function updateCharCount() {
  const n = inputEl.value.trim().length;
  charCount.textContent = n ? `${n} 字` : "";
}
function renderFileChips() {
  fileChips.textContent = "";
  state.attachments.forEach((file, index) => {
    const chip = el("span", "file-chip");
    const name = el("span");
    name.textContent = file.name;
    const remove = el("button");
    remove.type = "button";
    remove.title = "移除";
    remove.appendChild(svgIcon("#i-x"));
    remove.addEventListener("click", () => {
      state.attachments.splice(index, 1);
      renderFileChips();
    });
    chip.append(name, remove);
    fileChips.appendChild(chip);
  });
  attachBtn.disabled = state.attachments.length >= 3;
  updateSendState();
}
function clearAttachments() {
  state.attachments = [];
  renderFileChips();
}

async function send() {
  if (busy) return;
  const draftKeyAtSend = draftKey();
  const text = inputEl.value.trim();
  const attachments = state.attachments.slice();
  if (!text && !attachments.length) return;
  // 斜杠命令在本地处理，不进入模型。
  if (text.startsWith("/") && !attachments.length) {
    void handleSlash(text);
    return;
  }
  // 未接入真实模型时，不要把消息喂给本地回显，直接引导连接，避免无意义的「收到：…」。
  if (!providerReady()) {
    toast("先连接一个模型，Q 才能真正回复");
    openModelWizard();
    return;
  }

  if (!activeConv) {
    startConversation(text || attachments[0].name);
  } else if (!activeConv.items.length) {
    activeConv.title = titleFrom(text || attachments[0].name);
    activeConv.updatedAt = Date.now();
  }

  // 上下文超出阈值时先自动压缩，再携带最近历史。
  await maybeAutoCompress();

  // 携带最近的对话历史，让模型真正具备多轮上下文。
  const history = activeConv.items
    .filter((i) => i.type === "user" || (i.type === "assistant" && i.text))
    .slice(-12)
    .map((i) => ({ role: i.type === "user" ? "user" : "assistant", text: i.text }));

  const display = text || `（附件：${attachments.map((a) => a.name).join("、")}）`;
  const userItem = { type: "user", text: display };
  activeConv.items.push(userItem);
  activeConv.updatedAt = Date.now();

  emptyEl.hidden = true;
  emptyBgEl.hidden = true;
  stopAsciiField();
  addUserMessage(display);
  inputEl.value = "";
  inputEl.style.height = "auto";
  updateCharCount();
  clearAttachments();
  clearDraftFor(draftKeyAtSend);
  setBusy(true);
  turnHadAssistant = false;
  showThinking("working");
  currentAssistant = null;
  currentAssistantItem = null;
  renderConvList();
  updateHeader();
  updateContextMeter();
  scheduleSave(0);

  if (window.__compareMode && !attachments.length && text) {
    const saved = loadSavedModels();
    const models = saved.length >= 2 ? saved.slice(0, 2) : [state.providerConfig?.model || state.model];
    setBusy(false);
    hideThinking();
    void window.runCompareTurn?.(text, models);
    return;
  }

  try {
    const model = state.providerConfig?.model || state.model;
    const params = {
      input: buildInput(text, attachments),
      model,
      approvalPolicy: state.approval,
    };
    if (state.workspace) params.cwd = state.workspace;
    if (state.mode === "plan") params.mode = "plan";
    if (sessionId) params.sessionId = sessionId;
    if (history.length) params.history = history;
    // 长期指令、深度思考与「思考强度」合并为同一份持久指令，避免互相覆盖。
    const effortHint = state.deep ? "" : state.effort === 2 ? EFFORT_HIGH_HINT : state.effort === 0 ? EFFORT_LOW_HINT : "";
    const extraInstructions = [state.instructions.trim(), state.deep ? DEEP_INSTRUCTION : "", effortHint]
      .filter(Boolean)
      .join("\n\n");
    if (extraInstructions) params.persistentInstructions = extraInstructions;
    params.reasoningEffort = state.deep || state.effort === 2 ? "high" : state.effort === 0 ? "low" : "medium";
    const res = await rpc("turn/start", params);
    if (res?.sessionId) {
      sessionId = res.sessionId;
      runtimeSessions.set(activeConv.id, res.sessionId);
    }
    if (res?.turnId) currentTurnId = res.turnId;
  } catch (err) {
    addNotice(`请求失败：${err.message}`);
    setBusy(false);
    finishTurn();
  }
}

async function cancelTurn() {
  const turnId = currentTurnId;
  if (!turnId) return;
  try {
    await rpc("turn/cancel", { turnId });
  } catch {
    /* 已完成或不存在时忽略 */
  }
  addNotice("已停止生成");
}

function retry() {
  if (busy || !activeConv) return;
  const lastUser = [...activeConv.items].reverse().find((i) => i.type === "user");
  if (!lastUser) return;
  inputEl.value = lastUser.text;
  autoGrow();
  updateCharCount();
  send();
}

/* ================= 模型 ================= */
/** 是否已接入真实模型（非本地演示）。未接入时的回复没有实际意义。 */
function providerReady() {
  const kind = state.providerConfig?.kind;
  return !!kind && kind !== "mock";
}
function currentModel() {
  const cfg = state.providerConfig || {};
  if (providerReady()) {
    return { id: "config-default", name: cfg.model || "已配置模型", desc: cfg.kind || "" };
  }
  return { id: "config-default", name: "未连接模型", desc: "点击连接模型" };
}
const EFFORT_LABELS = ["简单", "中度", "深度"];
const EFFORT_HIGH_HINT = "请充分推理：先在心里拆解问题、权衡取舍，再给出结论。";
const EFFORT_LOW_HINT = "请尽量简洁：能一句话说清就不要展开，直接给结论。";
let effortField = null;
let effortRaf = 0;

/** 星空渐变填充（按 Deep Agent 的 createEffortField 还原）。 */
function createEffortField(canvas, getRatio) {
  const ctx = canvas.getContext("2d");
  let width = 0, height = 0, phase = 0;
  const stars = Array.from({ length: 64 }, (_, i) => ({
    x: (i * 0.61803398875) % 1,
    y: (i * 0.754877666) % 1,
    size: 0.35 + (i % 5) * 0.13,
    speed: 0.3 + (i % 7) * 0.1,
  }));
  const resize = () => {
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.max(1, Math.round(width * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  };
  const draw = () => {
    if (!ctx || width <= 0 || height <= 0) return;
    const ratio = getRatio();
    phase += 0.016 * (0.16 + ratio * 0.85);
    const hue = 210 + ratio * ratio * 63;
    const fill = 32 + (width - 32) * ratio;
    ctx.clearRect(0, 0, width, height);
    const base = ctx.createLinearGradient(0, 0, Math.max(fill, 32), 0);
    base.addColorStop(0, "#30343a");
    base.addColorStop(0.28, `hsl(${hue - 12} 38% 47%)`);
    base.addColorStop(0.65, `hsl(${hue} 79% 70%)`);
    base.addColorStop(1, `hsl(${hue + 5} 88% 70%)`);
    ctx.fillStyle = base;
    ctx.fillRect(0, 0, width, height);
    ctx.save();
    ctx.globalCompositeOperation = "screen";
    for (let band = 0; band < 7; band++) {
      ctx.beginPath();
      for (let x = 0; x <= width + 4; x += 4) {
        const y = height * (0.12 + band * 0.15) + Math.sin(x * 0.034 + phase + band * 1.8) * 5 + Math.sin(x * 0.079 - phase * 0.6 + band) * 2 - x * 0.035;
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineWidth = 2 + (band % 3) * 2;
      ctx.strokeStyle = `hsla(${hue + band * 2} 90% 87% / ${0.06 + ratio * 0.025})`;
      ctx.stroke();
    }
    const glowX = fill * (0.6 + Math.sin(phase * 0.7) * 0.12);
    const glow = ctx.createRadialGradient(glowX, height * 0.7, 0, glowX, height * 0.7, 46);
    glow.addColorStop(0, `hsla(${hue - 12} 100% 88% / .35)`);
    glow.addColorStop(1, `hsla(${hue} 100% 80% / 0)`);
    ctx.fillStyle = glow;
    ctx.fillRect(0, 0, width, height);
    for (const [i, star] of stars.entries()) {
      const x = ((star.x + phase * star.speed * 0.08) % 1) * width;
      const y = (((star.y - phase * star.speed * 0.04) % 1) + 1) % 1 * height;
      const fade = Math.min(1, x / 55);
      const twinkle = 0.45 + Math.sin(phase * 2 + i * 1.9) * 0.25;
      ctx.fillStyle = `rgba(255,255,255,${fade * twinkle * (0.4 + ratio * 0.6)})`;
      ctx.beginPath();
      ctx.ellipse(x, y, star.size * (1 + ratio * 0.5), star.size * 0.65, -0.45, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
    const shade = ctx.createLinearGradient(0, 0, Math.max(fill, 32), 0);
    shade.addColorStop(0, "rgba(36,39,44,.8)");
    shade.addColorStop(0.45, "rgba(36,39,44,0)");
    ctx.fillStyle = shade;
    ctx.fillRect(0, 0, width, height);
  };
  resize();
  draw();
  let observer = null;
  if (typeof ResizeObserver === "function") {
    observer = new ResizeObserver(() => { resize(); draw(); });
    observer.observe(canvas);
  }
  return { draw, dispose: () => observer?.disconnect() };
}

/** 推理强度滑块的动画循环：菜单关闭或重建后自动停止。 */
function startEffortLoop() {
  if (effortRaf || !effortField) return;
  const step = (now) => {
    effortRaf = 0;
    const f = effortField;
    if (!f || modelMenu.hidden) return;
    const dt = Math.min(0.05, Math.max(0, (now - f.last) / 1000));
    f.last = now;
    f.current += (f.target - f.current) * Math.min(1, dt * 14);
    if (Math.abs(f.target - f.current) < 0.0008) f.current = f.target;
    f.paint(f.current);
    f.draw();
    effortRaf = requestAnimationFrame(step);
  };
  effortRaf = requestAnimationFrame(step);
}

function renderEffortControl() {
  if (effortRaf) cancelAnimationFrame(effortRaf);
  effortRaf = 0;
  effortField?.dispose?.();
  effortField = null;

  const box = el("div", "effort-box");
  const title = el("div", "mm-label");
  title.textContent = "推理强度";

  const slider = el("div", "effort-slider");
  slider.tabIndex = 0;
  slider.setAttribute("role", "slider");
  slider.setAttribute("aria-label", "推理强度");
  slider.setAttribute("aria-valuemin", "0");
  slider.setAttribute("aria-valuemax", "2");

  const fill = el("div", "effort-fill");
  const canvas = document.createElement("canvas");
  fill.appendChild(canvas);
  const dots = el("div", "effort-dots");
  for (let i = 0; i < 3; i++) dots.appendChild(el("span"));
  const thumb = el("span", "effort-thumb");
  slider.append(fill, dots, thumb);

  const scale = el("div", "effort-stops");
  const btns = EFFORT_LABELS.map((label, i) => {
    const b = el("button");
    b.type = "button";
    b.textContent = label;
    b.addEventListener("click", (e) => {
      e.stopPropagation();
      setEffort(i);
    });
    scale.appendChild(b);
    return b;
  });

  const paint = (p) => {
    slider.style.setProperty("--p", String(p));
    box.style.setProperty("--effort-hue", String(210 + p * p * 63));
    slider.toggleAttribute("data-max", p > 0.999);
    const idx = Math.round(p * 2);
    slider.setAttribute("aria-valuenow", String(idx));
    slider.setAttribute("aria-valuetext", EFFORT_LABELS[idx]);
    btns.forEach((b, i) => b.classList.toggle("on", i === idx));
  };

  const field = { current: state.effort / 2, target: state.effort / 2, last: performance.now(), paint };
  const canvasField = createEffortField(canvas, () => field.current);
  field.draw = canvasField.draw;
  field.dispose = canvasField.dispose;
  field.paint(field.current);
  effortField = field;

  function setEffort(i) {
    state.effort = Math.max(0, Math.min(2, i));
    localStorage.setItem(LS.effort, String(state.effort));
    field.target = state.effort / 2;
    startEffortLoop();
  }

  const ratioFromX = (clientX) => {
    const rect = slider.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left - 16) / Math.max(1, rect.width - 32)));
  };
  slider.addEventListener("click", (e) => e.stopPropagation());
  slider.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    slider.setPointerCapture(e.pointerId);
    setEffort(Math.round(ratioFromX(e.clientX) * 2));
    e.preventDefault();
  });
  slider.addEventListener("pointermove", (e) => {
    if (!slider.hasPointerCapture(e.pointerId)) return;
    const i = Math.round(ratioFromX(e.clientX) * 2);
    if (i !== state.effort) setEffort(i);
  });
  slider.addEventListener("keydown", (e) => {
    let i = state.effort;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") i++;
    else if (e.key === "ArrowLeft" || e.key === "ArrowDown") i--;
    else if (e.key === "Home") i = 0;
    else if (e.key === "End") i = 2;
    else return;
    e.preventDefault();
    setEffort(Math.max(0, Math.min(2, i)));
  });

  box.append(title, slider, scale);
  return box;
}

const SAVED_MODELS_KEY = "q.savedModels.v1";

function loadSavedModels() {
  try {
    const raw = localStorage.getItem(SAVED_MODELS_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((m) => m && m.model && m.baseUrl) : [];
  } catch {
    return [];
  }
}

function upsertSavedModel(cfg) {
  if (!cfg || !cfg.model || !cfg.baseUrl || cfg.kind === "mock") return;
  const key = `${cfg.baseUrl}|${cfg.model}`;
  const list = loadSavedModels().filter((m) => `${m.baseUrl}|${m.model}` !== key);
  list.unshift({
    kind: cfg.kind,
    baseUrl: cfg.baseUrl,
    apiKey: cfg.apiKey || "",
    model: cfg.model,
    maxTokens: cfg.maxTokens || 16384,
  });
  try {
    localStorage.setItem(SAVED_MODELS_KEY, JSON.stringify(list.slice(0, 15)));
  } catch {}
}

async function switchSavedModel(cfg) {
  try {
    await api.saveProviderConfig?.(cfg);
    state.providerConfig = { ...cfg };
    upsertSavedModel(cfg);
    if (typeof fillProviderConfig === "function") fillProviderConfig();
    if (typeof updateSetupBanner === "function") updateSetupBanner();
    updateModelUI();
    toast(`已切换模型：${cfg.model}`);
  } catch (err) {
    toast(`切换失败：${err.message}`);
  }
}

function renderModelMenu() {
  modelMenu.textContent = "";
  const ready = providerReady();
  if (ready && state.providerConfig?.model && state.providerConfig?.baseUrl) {
    upsertSavedModel(state.providerConfig);
  }
  const saved = loadSavedModels();
  const modelSec = el("div", "mm-section");
  const modelLab = el("div", "mm-label");
  modelLab.textContent = "模型";
  modelSec.appendChild(modelLab);

  if (!ready || !saved.length) {
    const opt = el("button", "model-opt" + (ready ? " selected" : ""));
    opt.type = "button";
    const name = el("span", "m-name");
    name.textContent = ready ? state.providerConfig?.model || "已配置模型" : "未连接模型";
    opt.appendChild(name);
    if (ready) opt.appendChild(svgIcon("#i-check", "m-check"));
    opt.addEventListener("click", (e) => {
      e.stopPropagation();
      modelMenu.hidden = true;
      if (!ready) openModelWizard();
    });
    modelSec.appendChild(opt);
  } else {
    const curKey = `${state.providerConfig?.baseUrl || ""}|${state.providerConfig?.model || ""}`;
    for (const item of saved) {
      const selected = `${item.baseUrl}|${item.model}` === curKey;
      const opt = el("button", "model-opt" + (selected ? " selected" : ""));
      opt.type = "button";
      const name = el("span", "m-name");
      name.textContent = item.model;
      name.title = `${item.model} (${item.baseUrl})`;
      opt.appendChild(name);
      if (selected) opt.appendChild(svgIcon("#i-check", "m-check"));
      opt.addEventListener("click", (e) => {
        e.stopPropagation();
        modelMenu.hidden = true;
        if (!selected) void switchSavedModel(item);
      });
      modelSec.appendChild(opt);
    }
  }
  modelMenu.appendChild(modelSec);

  // 推理强度
  modelMenu.appendChild(el("div", "model-divider"));
  modelMenu.appendChild(renderEffortControl());

  // 末尾入口：添加或重新配置模型
  modelMenu.appendChild(el("div", "model-divider"));
  const add = el("button", "model-add model-connect");
  add.type = "button";
  add.appendChild(svgIcon("#i-gear"));
  const addLabel = el("span");
  addLabel.textContent = ready ? "添加 / 配置模型…" : "连接模型…";
  add.appendChild(addLabel);
  add.addEventListener("click", (e) => {
    e.stopPropagation();
    modelMenu.hidden = true;
    openModelWizard();
  });
  modelMenu.appendChild(add);

  if (!modelMenu.hidden) startEffortLoop();
}
function updateModelUI() {
  const ready = providerReady();
  const model = currentModel();
  const displayName = ready ? model.name : "连接模型";
  modelLabel.textContent = displayName;
  connModel.textContent = ready ? model.name : "未连接";
  settingsModel.value = "config-default";
  const inf = $("inferenceModel");
  const isMock = state.providerConfig?.kind === "mock";
  if (inf) inf.textContent = isMock ? "Mock（本地回显）" : ready ? model.name : "未连接";
  renderModelMenu();
  applyI18n();
}
function setModel(id) {
  if (!MODELS.some((m) => m.id === id)) return;
  state.model = id;
  write(LS.model, id);
  updateModelUI();
}

/* ================= 设置 ================= */
function buildSettings() {
  settingsModel.textContent = "";
  const model = currentModel();
  const opt = document.createElement("option");
  opt.value = "config-default";
  const isMock = state.providerConfig?.kind === "mock";
  opt.textContent = isMock ? "Mock（本地回显）" : providerReady() ? `${model.name}（当前配置）` : "未连接模型";
  settingsModel.appendChild(opt);
  settingsModel.value = "config-default";
  settingsApproval.value = state.approval;
  renderApprovalDetail();
}
function syncSettings() {
  settingsModel.value = state.model;
  settingsApproval.value = state.approval;
  renderApprovalDetail();
  if (optInstructions) optInstructions.value = state.instructions;
  themeSeg.querySelectorAll("[data-theme-choice]").forEach((b) => {
    b.classList.toggle("active", b.dataset.themeChoice === state.theme);
  });
}
/** 设置页搜索：匹配导航标题和对应面板里的所有文字，分组标题自动收纳。 */
function filterSettingsNav(query) {
  const q = query.trim().toLowerCase();
  let firstVisible = null;
  let group = null;
  let groupHasItem = false;
  for (const child of document.querySelectorAll("#settingsNav > *")) {
    if (child.classList.contains("sn-group")) {
      if (group) group.hidden = !groupHasItem;
      group = child;
      groupHasItem = false;
      continue;
    }
    if (!child.classList.contains("sn-item")) continue;
    const panel = document.querySelector(`[data-page-panel="${child.dataset.page}"]`);
    const hay = `${child.textContent} ${panel?.textContent || ""}`.toLowerCase();
    const hit = !q || hay.includes(q);
    child.hidden = !hit;
    if (hit) {
      groupHasItem = true;
      if (!firstVisible) firstVisible = child;
    }
  }
  if (group) group.hidden = !groupHasItem;
  if (settingsSearchEmpty) settingsSearchEmpty.hidden = !q || Boolean(firstVisible);
  if (q && firstVisible) showSettingsPage(firstVisible.dataset.page);
}
const APPROVAL_LABELS = { ask: "手动审批", auto: "自动审批", full: "完全访问", deny: "拒绝执行" };
const APPROVAL_DETAILS = {
  ask: {
    title: "手动审批",
    tag: "稳妥",
    desc: "写文件、运行命令、调用外部 MCP 工具前都会先询问你。",
    hint: "适合不熟悉的任务，需要你在场逐项确认。",
  },
  auto: {
    title: "自动审批",
    tag: "推荐",
    desc: "低风险操作由 AI 审核后执行；写盘、运行命令和外部 MCP 工具仍会询问。",
    hint: "日常使用推荐，高风险操作仍保留确认。",
  },
  full: {
    title: "完全访问",
    tag: "高风险",
    desc: "所有工具直接执行，不再逐次确认。",
    hint: "仅在你完全信任当前任务时使用；可能修改文件或执行命令，且无法撤销。",
  },
  deny: {
    title: "全部拒绝",
    tag: "只读",
    desc: "拒绝所有工具调用，只保留纯对话。",
    hint: "适合只读分析或敏感环境。",
  },
};
function renderApprovalDetail() {
  if (!approvalDetail) return;
  const key = settingsApproval.value;
  const info = APPROVAL_DETAILS[key] || APPROVAL_DETAILS.auto;
  approvalDetail.dataset.risk = key === "full" ? "high" : "normal";
  if (approvalDetailTitle) approvalDetailTitle.textContent = info.title;
  if (approvalDetailTag) approvalDetailTag.textContent = info.tag;
  if (approvalDetailDesc) approvalDetailDesc.textContent = info.desc;
  if (approvalDetailHint) approvalDetailHint.textContent = info.hint;
}
/** 输入区右侧的审批策略胶囊，文案与浮层/设置页保持一致。 */
function renderApprovalChip() {
  if (approvalLabelEl) approvalLabelEl.textContent = APPROVAL_LABELS[state.approval] || "自动审批";
}
function renderApprovalPop() {
  if (!approvalPop) return;
  approvalPop.querySelectorAll(".ap-opt").forEach((btn) => {
    btn.classList.toggle("selected", btn.dataset.approval === state.approval);
  });
}
function openApprovalPop() {
  if (!approvalPop) return;
  renderApprovalPop();
  approvalPop.hidden = false;
  positionPopover(approvalPop, approvalBtnEl);
}
function closeApprovalPop() {
  if (approvalPop) approvalPop.hidden = true;
}
function openSettings(page) {
  syncSettings();
  if (settingsSearchEl) settingsSearchEl.value = "";
  filterSettingsNav("");
  showSettingsPage(page || "general");
  settingsModal.hidden = false;
}
function closeSettings() {
  settingsModal.hidden = true;
}
function showSettingsPage(page) {
  const valid = ["general", "inference", "approval", "shortcuts", "memory", "automation", "plugins", "data", "about"];
  const target = valid.includes(page) ? page : "general";
  document.querySelectorAll(".sn-item").forEach((b) => {
    b.classList.toggle("active", b.dataset.page === target);
  });
  document.querySelectorAll("[data-page-panel]").forEach((p) => {
    p.hidden = p.dataset.pagePanel !== target;
  });
  if (settingsPanel) settingsPanel.scrollTop = 0;
  if (target === "memory") void loadMemory();
  else if (target === "automation") void loadSchedules();
  else if (target === "plugins") {
    void loadPlugins();
    void loadMcp();
  } else if (target === "shortcuts") renderShortcutSettings();
  else if (target === "data") renderDataUsage();
  else if (target === "about") {
    void loadAppInfo();
    void loadPromptInfo();
  }
}

/* ================= 推理配置 ================= */
const CFG_HINTS = {
  mock: { url: "", model: "" },
  anthropic: { url: "https://api.anthropic.com", model: "claude-sonnet-4-5" },
  openai: { url: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  "openai-responses": { url: "https://xxx/v1（Responses 端点）", model: "gpt-4o-mini", defaultUrl: "" },
  custom: { url: "https://api.deepseek.com/v1 或中转站地址", model: "deepseek-chat", defaultUrl: "", defaultModel: "" },
};
function providerDefaults(kind) {
  const hint = CFG_HINTS[kind] || {};
  return {
    url: hint.defaultUrl !== undefined ? hint.defaultUrl : hint.url || "",
    model: hint.defaultModel !== undefined ? hint.defaultModel : hint.model || "",
  };
}

function fillProviderConfig() {
  const cfg = state.providerConfig || {};
  cfgKind.value = cfg.kind || "mock";
  cfgBaseUrl.value = cfg.baseUrl || "";
  cfgApiKey.value = cfg.apiKey || "";
  cfgModel.value = cfg.model || "";
  cfgMaxTokens.value = String(cfg.maxTokens || 16384);
  syncCfgHints();
}
function setCfgPlaceholder(el, source) {
  // 记录中文原文，切换语言时由 applyI18n 按当前语言重新计算占位提示。
  const store = attrOriginals.get(el) || {};
  store.placeholder = source;
  attrOriginals.set(el, store);
  el.placeholder = translateString(source);
}
function syncCfgHints() {
  const kind = cfgKind.value;
  const hint = CFG_HINTS[kind] || CFG_HINTS.mock;
  setCfgPlaceholder(cfgBaseUrl, hint.url);
  setCfgPlaceholder(cfgModel, hint.model);
  const isMock = kind === "mock";
  [cfgBaseUrl, cfgApiKey, cfgModel, cfgMaxTokens].forEach((field) => {
    if (!field) return;
    field.disabled = isMock;
    const wrap = field.closest(".sp-field");
    if (wrap) wrap.hidden = isMock;
  });
  if (cfgKindHint) {
    cfgKindHint.textContent = isMock
      ? "Mock 使用本地回显，不需要 Base URL、密钥或模型。"
      : "选择真实 Provider 并填写 Base URL/API Key 后，Q 将调用 API 而非本地回显。";
  }
  if (toggleApiKey) toggleApiKey.disabled = isMock;
}
/** 仅在仍是本地演示 Provider 时展示配置引导；用户关闭后不再打扰。 */
function updateSetupBanner() {
  if (!setupBanner) return;
  const dismissed = read(LS.setupDismissed, "0") === "1";
  const kind = state.providerConfig?.kind || "mock";
  setupBanner.hidden = dismissed || kind !== "mock";
}
async function loadProviderConfig() {
  try {
    state.providerConfig = (await api.getProviderConfig?.()) || {};
  } catch {
    state.providerConfig = {};
  }
  fillProviderConfig();
  // 模型由 Provider 配置决定，不再让用户在内置模型间切换。
  state.model = "config-default";
  write(LS.model, "config-default");
  updateModelUI();
  updateSetupBanner();
  // 首次运行且从未配置：自动打开连接向导，避免用户对着本地回显发呆。
  if (!state.providerConfig?.kind && read(LS.wizardSeen, "0") !== "1") {
    write(LS.wizardSeen, "1");
    setTimeout(() => {
      if (!busy) openModelWizard();
    }, 700);
  }
}
async function saveProviderConfigForm() {
  const cfg = {
    kind: cfgKind.value,
    baseUrl: cfgBaseUrl.value.trim(),
    apiKey: cfgApiKey.value.trim(),
    model: cfgModel.value.trim(),
    maxTokens: Number(cfgMaxTokens.value) || 16384,
  };
  if (cfg.kind !== "mock" && !cfg.baseUrl) {
    toast("请填写 Base URL");
    return;
  }
  if (cfg.kind !== "mock" && !cfg.model) {
    toast("请填写默认模型");
    return;
  }
  // 内核对远程端点强制校验 apiKey；本地服务（localhost/127.0.0.1/0.0.0.0）可留空。
  if (
    cfg.kind !== "mock" &&
    !cfg.apiKey &&
    !/^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?\//i.test(cfg.baseUrl)
  ) {
    toast("远程端点请填写 API Key");
    return;
  }
  try {
    await api.saveProviderConfig?.(cfg);
    state.providerConfig = cfg;
    setModel(cfg.kind === "mock" ? "mock-echo-1" : "config-default");
    updateModelUI();
    updateSetupBanner();
    toast("推理配置已保存（新会话生效）");
  } catch (err) {
    toast(`保存失败：${err.message}`);
  }
}

/* ================= 连接模型向导 ================= */
const PROVIDER_PRESETS = [
  { id: "deepseek", name: "DeepSeek", hint: "性价比之选", kind: "openai", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "anthropic", name: "Anthropic", hint: "Claude 官方", kind: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-sonnet-4-5" },
  { id: "openai", name: "OpenAI", hint: "GPT 官方", kind: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "qwen", name: "通义千问", hint: "阿里云百炼", kind: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
  { id: "zhipu", name: "智谱 GLM", hint: "国产通用", kind: "openai", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4-flash" },
  { id: "moonshot", name: "Kimi", hint: "月之暗面", kind: "openai", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  { id: "siliconflow", name: "硅基流动", hint: "多模型聚合", kind: "openai", baseUrl: "https://api.siliconflow.cn/v1", model: "deepseek-ai/DeepSeek-V3" },
  { id: "openrouter", name: "OpenRouter", hint: "海外聚合", kind: "openai", baseUrl: "https://openrouter.ai/api/v1", model: "anthropic/claude-3.5-sonnet" },
  { id: "custom", name: "自定义 / 中转", hint: "任意兼容端点", kind: "custom", baseUrl: "", model: "" },
];
let mwPresetId = "deepseek";

function mwSetResult(status, text) {
  if (!mwResult) return;
  mwResult.hidden = !text;
  mwResult.className = `mw-result ${status}`;
  mwResult.textContent = text || "";
}
function mwPreset() {
  return PROVIDER_PRESETS.find((p) => p.id === mwPresetId) || PROVIDER_PRESETS[0];
}
function renderProviderPresets() {
  if (!mwProviders) return;
  mwProviders.textContent = "";
  for (const preset of PROVIDER_PRESETS) {
    const btn = el("button", "mw-provider");
    btn.type = "button";
    if (preset.id === mwPresetId) btn.classList.add("active");
    const name = el("span", "mp-name");
    name.textContent = preset.name;
    const hint = el("span", "mp-hint");
    hint.textContent = preset.hint;
    btn.append(name, hint);
    btn.addEventListener("click", () => {
      mwPresetId = preset.id;
      renderProviderPresets();
      mwApplyPreset(preset);
    });
    mwProviders.appendChild(btn);
  }
}
function mwApplyPreset(preset) {
  if (!preset) return;
  if (preset.baseUrl) mwBaseUrl.value = preset.baseUrl;
  mwModel.value = preset.model || "";
  mwSetResult("", "");
}
function openModelWizard() {
  if (!modelWizard) return;
  const cfg = state.providerConfig || {};
  const sameUrl = (a, b) => String(a || "").replace(/\/+$/, "") === String(b || "").replace(/\/+$/, "");
  const known = PROVIDER_PRESETS.find((p) => p.baseUrl && sameUrl(p.baseUrl, cfg.baseUrl));
  mwPresetId = known
    ? known.id
    : cfg.kind === "anthropic"
      ? "anthropic"
      : cfg.kind && cfg.kind !== "mock"
        ? "custom"
        : "deepseek";
  renderProviderPresets();
  const preset = mwPreset();
  mwBaseUrl.value = cfg.baseUrl || preset.baseUrl || "";
  mwApiKey.value = cfg.apiKey || "";
  mwModel.value = cfg.model || preset.model || "";
  mwModelList.textContent = "";
  mwLocal.textContent = "";
  mwSetResult("", "");
  modelWizard.hidden = false;
  setTimeout(() => mwApiKey.focus(), 40);
}
function closeModelWizard() {
  if (modelWizard) modelWizard.hidden = true;
}
function collectWizardConfig() {
  return {
    kind: mwPreset().kind,
    baseUrl: mwBaseUrl.value.trim().replace(/\/+$/, ""),
    apiKey: mwApiKey.value.trim(),
    model: mwModel.value.trim(),
    maxTokens: Number(cfgMaxTokens?.value) || 16384,
  };
}
function validateWizardConfig(cfg) {
  if (!cfg.baseUrl) return "请填写 Base URL";
  if (!cfg.model) return "请填写模型名称";
  const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|0\.0\.0\.0)(:\d+)?\//i.test(`${cfg.baseUrl}/`);
  if (!cfg.apiKey && !isLocal) return "远程服务需要 API Key";
  return "";
}
async function testWizardConnection() {
  const cfg = collectWizardConfig();
  const bad = validateWizardConfig(cfg);
  if (bad) {
    mwSetResult("err", bad);
    return;
  }
  mwSetResult("pending", "正在测试连接…");
  mwTestBtn.disabled = true;
  try {
    const r = await api.testProvider?.(cfg);
    if (!r) {
      mwSetResult("err", "当前环境不支持连接测试");
    } else if (r.ok) {
      mwSetResult("ok", `连接成功，延迟 ${r.latency}ms`);
    } else {
      mwSetResult("err", `连接失败：${r.error || "未知错误"}`);
    }
  } catch (err) {
    mwSetResult("err", `连接失败：${err.message}`);
  } finally {
    mwTestBtn.disabled = false;
  }
}
async function detectLocalModels() {
  mwSetResult("pending", "正在检测本机模型服务…");
  mwDetectBtn.disabled = true;
  try {
    const r = await api.detectLocalModels?.();
    const found = Array.isArray(r?.found) ? r.found : [];
    mwLocal.textContent = "";
    if (!found.length) {
      mwSetResult("err", "未发现本地模型。安装并启动 Ollama 或 LM Studio 后可一键接入。");
      return;
    }
    mwSetResult("", "");
    for (const item of found) {
      const models = item.models.length ? item.models : [""];
      for (const model of models) {
        const chip = el("button", "mw-chip");
        chip.type = "button";
        chip.textContent = `${item.name}${model ? ` · ${model}` : ""}`;
        chip.addEventListener("click", () => {
          mwPresetId = "custom";
          renderProviderPresets();
          mwBaseUrl.value = item.baseUrl;
          mwModel.value = model;
          mwApiKey.value = "";
          mwSetResult("ok", `已选择本地 ${item.name}${model ? ` / ${model}` : ""}，可直接保存`);
        });
        mwLocal.appendChild(chip);
      }
    }
  } catch (err) {
    mwSetResult("err", `检测失败：${err.message}`);
  } finally {
    mwDetectBtn.disabled = false;
  }
}
async function saveWizardConfig() {
  const cfg = collectWizardConfig();
  const bad = validateWizardConfig(cfg);
  if (bad) {
    mwSetResult("err", bad);
    return;
  }
  mwSaveBtn.disabled = true;
  try {
    await api.saveProviderConfig?.(cfg);
    state.providerConfig = cfg;
    upsertSavedModel(cfg);
    fillProviderConfig();
    updateSetupBanner();
    closeModelWizard();
    toast(`已连接：${cfg.model}`);
    // 新会话才会使用新 Provider；保留现有对话，直接开始一轮新对话。
    if (!busy) {
      setModel("config-default");
      newChat();
    } else {
      setModel("config-default");
      updateModelUI();
      toast("配置已保存，本轮结束后对新会话生效");
    }
  } catch (err) {
    mwSetResult("err", `保存失败：${err.message}`);
  } finally {
    mwSaveBtn.disabled = false;
  }
}

/* ================= 更新日志 ================= */
function openChangelog() {
  changelogModal.hidden = false;
}
function closeChangelog() {
  changelogModal.hidden = true;
}

/* ================= 产物面板（T16） ================= */
// 形态与能力位的中文名。能力位一律翻译成「用户能拿它做什么」，不是字段名本身——
// 用户不关心 downloads 这个词，只关心能不能把文件拿走。
const ARTIFACT_KIND_LABEL = { design: "设计", slides: "演示", doc: "文档", sheet: "表格", page: "页面" };
const ARTIFACT_SCOPE_LABEL = { workspace: "工作区", data: "用户目录" };
const ARTIFACT_CAP_LABEL = { downloads: "可导出到本地", comments: "支持本地批注", assets: "含预览资源" };
const ARTIFACT_FLAG_LABEL = { bottom_toolbar: "底部工具条", full_bleed: "满版铺开", print_friendly: "适合打印" };

let artifactState = { artifacts: [], errors: [] };
/** 当前展开的产物 key；空串表示全部收起。 */
let artifactExpandedKey = "";

/** 把 capabilities 摊平成一句句人话（点开卡片时用）。 */
function artifactCapabilityLines(capabilities) {
  const caps = capabilities || {};
  const lines = [];
  for (const key of ["downloads", "comments", "assets"]) {
    if (caps[key]) lines.push(ARTIFACT_CAP_LABEL[key]);
  }
  for (const flag of Array.isArray(caps.flags) ? caps.flags : []) {
    lines.push(ARTIFACT_FLAG_LABEL[flag] || flag);
  }
  return lines;
}

/** 一个可翻译的文本节点：写入中文原文 + 打标记，翻译交给 applyI18n 的标记通道。 */
function i18nText(tag, cls, text, key) {
  const node = el(tag, cls);
  node.textContent = text;
  return markI18n(node, key);
}

/** 构造一张产物卡片。文本一律先写中文原文，再由标记通道按当前语言改写。 */
function buildArtifactCard(item) {
  const files = Array.isArray(item.files) ? item.files : [];
  const card = el("div", "artifact-card");
  card.dataset.key = item.key;
  if (artifactExpandedKey === item.key) card.classList.add("open");

  const head = el("div", "artifact-head");
  // 标题是用户/模型给的业务内容，不进翻译通道。
  const name = el("span", "artifact-name");
  name.textContent = item.title || item.key;
  head.appendChild(name);
  head.appendChild(i18nText("span", "artifact-kind", ARTIFACT_KIND_LABEL[item.kind] || item.kind, `artifact.kind.${item.kind}`));
  head.appendChild(
    i18nText("span", "artifact-scope", ARTIFACT_SCOPE_LABEL[item.scope] || item.scope, `artifact.scope.${item.scope}`),
  );
  const meta = el("span", "artifact-meta");
  meta.appendChild(i18nText("span", "", `${files.length} 个文件`, "artifact.fileCount"));
  head.appendChild(meta);

  const actions = el("div", "artifact-actions");
  // downloads 只有显式声明 true 才算「能导出」：没声明就当作不支持，别给用户一个点了没反应的按钮。
  if (item.capabilities && item.capabilities.downloads === true && files.length) {
    const open = i18nText("button", "primary artifact-open", "打开", "artifact.open");
    open.type = "button";
    open.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void openArtifactFile(files[0]);
    });
    actions.appendChild(open);
  } else {
    actions.appendChild(i18nText("span", "artifact-unsupported", "此产物不支持导出", "artifact.noDownload"));
  }
  const reveal = i18nText("button", "artifact-reveal", "在文件夹中显示", "artifact.reveal");
  reveal.type = "button";
  reveal.addEventListener("click", (ev) => {
    ev.stopPropagation();
    void revealArtifactFile(files[0]);
  });
  actions.appendChild(reveal);

  const detail = el("div", "artifact-detail");
  const fileRow = el("div", "row");
  fileRow.appendChild(i18nText("b", "", "关联文件", "artifact.filesLabel"));
  if (files.length) {
    for (const file of files) {
      const line = el("div", "row");
      const code = document.createElement("code");
      code.textContent = file;
      line.appendChild(code);
      detail.appendChild(line);
    }
    detail.insertBefore(fileRow, detail.firstChild);
  } else {
    fileRow.appendChild(document.createTextNode(" · "));
    fileRow.appendChild(i18nText("span", "", "未声明文件", "artifact.noFiles"));
    detail.appendChild(fileRow);
  }
  const capRow = el("div", "row");
  capRow.appendChild(i18nText("b", "", "能力", "artifact.capsLabel"));
  const capLines = artifactCapabilityLines(item.capabilities);
  if (capLines.length) {
    for (const line of capLines) {
      capRow.appendChild(document.createTextNode(" · "));
      capRow.appendChild(i18nText("span", "", line, "artifact.cap"));
    }
  } else {
    capRow.appendChild(document.createTextNode(" · "));
    capRow.appendChild(i18nText("span", "", "无（该产物没有声明任何能力位）", "artifact.noCaps"));
  }
  detail.appendChild(capRow);
  const metaRow = el("div", "row");
  metaRow.appendChild(i18nText("b", "", "契约", "artifact.contractLabel"));
  metaRow.appendChild(document.createTextNode(` · ${item.contract || "-"} · `));
  metaRow.appendChild(i18nText("span", "", "创建于", "artifact.createdAt"));
  metaRow.appendChild(document.createTextNode(` ${String(item.createdAt || "").slice(0, 10)}`));
  detail.appendChild(metaRow);

  card.append(head, actions, detail);
  card.addEventListener("click", () => {
    artifactExpandedKey = artifactExpandedKey === item.key ? "" : item.key;
    renderArtifacts();
  });
  return card;
}

function renderArtifacts() {
  const list = Array.isArray(artifactState.artifacts) ? artifactState.artifacts : [];
  artifactListEl.textContent = "";
  artifactEmptyEl.hidden = list.length > 0;
  for (const item of list) artifactListEl.appendChild(buildArtifactCard(item));

  // 读不出来的声明文件单独列在底部：不静默吞掉，否则用户永远不知道有产物丢了。
  const errors = Array.isArray(artifactState.errors) ? artifactState.errors : [];
  artifactErrorsEl.textContent = "";
  artifactErrorsEl.hidden = errors.length === 0;
  for (const entry of errors) {
    const row = el("div", "artifact-error-row");
    row.textContent = `${entry.path}：${entry.message}`;
    artifactErrorsEl.appendChild(row);
  }
  translateMarked(artifactModal);
}

async function loadArtifacts() {
  try {
    const res = await rpc("artifact/list", {});
    artifactState = {
      artifacts: Array.isArray(res?.artifacts) ? res.artifacts : [],
      errors: Array.isArray(res?.errors) ? res.errors : [],
    };
  } catch (err) {
    artifactState = { artifacts: [], errors: [] };
    toast(`读取产物失败：${err.message}`);
  }
  renderArtifacts();
}

function openArtifacts() {
  artifactModal.hidden = false;
  void loadArtifacts();
}
function closeArtifacts() {
  artifactModal.hidden = true;
  artifactBtn?.classList.remove("active");
  chatSeg?.classList.add("active");
}

/** 用系统默认程序打开产物文件（路径由主进程按工作区解析并校验）。 */
async function openArtifactFile(file) {
  if (!file) return;
  try {
    const res = await api.openPath?.(file);
    if (res && res.ok === false) toast(`打开失败：${res.error || "未知原因"}`);
  } catch (err) {
    toast(`打开失败：${err.message}`);
  }
}

/* ================= 右侧工作台 ================= */
const SP_ITEMS = [
  { key: "summary", icon: "i-sliders", title: "任务摘要", desc: "查看任务执行进展、产物汇总及关联信息" },
  { key: "files", icon: "i-folder", title: "文件", desc: "浏览和预览任务文件" },
  { key: "browser", icon: "i-globe", title: "浏览器", desc: "在面板内预览网页并调试" },
  { key: "sidechat", icon: "i-chat", title: "侧边对话", desc: "基于当前上下文开启独立对话，不打断当前任务" },
  { key: "changes", icon: "i-branch", title: "代码变更", desc: "查看工作区未提交的改动与差异" },
  { key: "terminal", icon: "i-code", title: "终端", desc: "在工作区运行命令及脚本" },
];

// 侧边对话：独立会话，与主线对话并行，互不打断。
let sideSessionId = null;
let sideTurnId = null;
let sideBusy = false;
let sideMessages = [];
let sideLogEl = null;
let sideSendEl = null;
let sideRenderRaf = 0;
let termLast = "";
let termHistory = [];
let termNav = -1;

// 工作台：记住上次打开的分区与宽度；文件树展开状态仅本次运行有效。
const SP_MIN_WIDTH = 280;
const SP_MAX_WIDTH = 620;
let spWidth = Math.min(SP_MAX_WIDTH, Math.max(SP_MIN_WIDTH, Number(read(LS.spWidth, "340")) || 340));
let spSection = read(LS.spSection, "");
const spExpanded = new Set();

function applySpWidth() {
  if (sidePanel) sidePanel.style.width = `${spWidth}px`;
}

function setSidePanel(open) {
  state.sidePanelOpen = !!open;
  write(LS.sidePanel, open ? "1" : "0");
  if (!sidePanel) return;
  sidePanel.hidden = !open;
  spToggle?.classList.toggle("active", !!open);
  if (open) {
    const valid = SP_ITEMS.some((i) => i.key === spSection);
    if (valid) void openSideSection(spSection);
    else renderSidePanelHome();
  } else {
    sideLogEl = null;
    sideSendEl = null;
  }
}

function spRow(label, value) {
  const row = el("div", "sp-row");
  const a = el("span");
  a.textContent = label;
  const b = el("span");
  b.textContent = String(value);
  row.append(a, b);
  return row;
}
function spEmpty(text) {
  const d = el("div", "sp-empty");
  d.textContent = text;
  return d;
}
function spButton(label, icon) {
  const btn = el("button", "sp-btn");
  btn.type = "button";
  btn.innerHTML = `<svg class="ico"><use href="#${icon}"></use></svg><span></span>`;
  btn.querySelector("span").textContent = label;
  return btn;
}
function effectiveModelName() {
  return state.model === "config-default"
    ? state.providerConfig?.model || "按推理配置"
    : state.model;
}

/** 汇总本会话写入的文件与内核产物（本会话优先，去重）。 */
async function collectSessionFiles() {
  const seen = new Set();
  const files = [];
  for (const t of activeConv?.items || []) {
    if (t.type !== "tool") continue;
    const p = t.preview?.kind === "diff" ? t.preview.path : t.name === "write_file" ? t.args?.path : "";
    if (p && !seen.has(p)) {
      seen.add(p);
      files.push({ path: p, title: "本会话写入" });
    }
  }
  try {
    const res = await rpc("artifact/list", {});
    for (const a of res?.artifacts || []) {
      for (const p of a.files || []) {
        if (!seen.has(p)) {
          seen.add(p);
          files.push({ path: p, title: a.title });
        }
      }
    }
  } catch {
    /* 产物读取失败时仅展示会话内写入的文件 */
  }
  return files;
}

function renderSidePanelHome() {
  if (!spBody) return;
  spSection = "";
  write(LS.spSection, "");
  sideLogEl = null;
  sideSendEl = null;
  spHome.hidden = true;
  spTitle.textContent = "工作台";
  spBody.textContent = "";
  const hint = el("div", "sp-hint");
  hint.textContent = "从这里开始";
  const list = el("div", "sp-list");
  for (const it of SP_ITEMS) {
    const btn = el("button", "sp-item");
    btn.type = "button";
    btn.innerHTML = `<svg class="ico"><use href="#${it.icon}"></use></svg><span><b></b><small></small></span>`;
    btn.querySelector("b").textContent = it.title;
    btn.querySelector("small").textContent = it.desc;
    btn.addEventListener("click", () => void openSideSection(it.key));
    list.appendChild(btn);
  }
  spBody.append(hint, list);
}

async function openSideSection(key) {
  const meta = SP_ITEMS.find((i) => i.key === key);
  spSection = key;
  write(LS.spSection, key);
  spTitle.textContent = meta?.title || "工作台";
  spBody.textContent = "";
  spHome.hidden = false;
  sideLogEl = null;
  sideSendEl = null;
  const box = el("div", "sp-section");
  spBody.appendChild(box);

  if (key === "summary") return renderSummarySection(box);
  if (key === "files") return renderFilesSection(box);
  if (key === "browser") return renderBrowserSection(box);
  if (key === "sidechat") return renderSideChat(box);
  if (key === "changes") return renderChangesSection(box);
  if (key === "terminal") return renderTerminalSection(box);
}

/* ---------- 任务摘要 ---------- */
async function renderSummarySection(box) {
  const items = activeConv?.items || [];
  const tools = items.filter((i) => i.type === "tool");
  const okTools = tools.filter((t) => t.ok !== false).length;
  const title = el("div", "sp-sec-title");
  title.textContent = "本会话概览";
  box.append(
    title,
    spRow("对话消息", items.length),
    spRow("工具调用", `${okTools} / ${tools.length} 成功`),
    spRow("模型", effectiveModelName()),
    spRow("工作区", state.workspace || "未选择"),
  );
  try {
    const res = await rpc("artifact/list", {});
    box.appendChild(spRow("产物", (res?.artifacts || []).length));
  } catch {
    /* 产物读取失败不影响摘要 */
  }
  if (tools.length) {
    const t2 = el("div", "sp-sec-title");
    t2.textContent = "最近工具";
    box.appendChild(t2);
    for (const t of tools.slice(-8).reverse()) {
      box.appendChild(spRow(t.name || "tool", t.ok === false ? "失败" : "成功"));
    }
  }
}

/* ---------- 文件 ---------- */
function splitPath(p) {
  const s = String(p);
  const i = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return { base: i >= 0 ? s.slice(i + 1) : s, dir: i >= 0 ? s.slice(0, i) : "" };
}
/** 按扩展名挑一个图标，贴近 Trae 资源管理器。 */
function fileIcon(name) {
  const ext = (String(name).split(".").pop() || "").toLowerCase();
  if (ext === "html" || ext === "htm") return "i-globe";
  if (["ts", "tsx", "js", "jsx", "mjs", "cjs", "css", "scss", "json"].includes(ext)) return "i-code";
  if (["md", "txt"].includes(ext)) return "i-file";
  return "i-file";
}

function buildFileTree(paths) {
  const root = { dirs: new Map(), files: [] };
  for (const p of paths) {
    const parts = String(p).split("/").filter(Boolean);
    if (!parts.length) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let child = node.dirs.get(parts[i]);
      if (!child) {
        child = { dirs: new Map(), files: [] };
        node.dirs.set(parts[i], child);
      }
      node = child;
    }
    node.files.push(parts[parts.length - 1]);
  }
  return root;
}

function fileTreeRow(filePath, name, depth) {
  const row = el("button", "sp-file");
  row.type = "button";
  row.title = filePath;
  row.style.paddingLeft = `${6 + depth * 14}px`;
  row.innerHTML =
    '<span class="sp-chev-sp"></span>' +
    `<svg class="ico"><use href="#${fileIcon(name)}"></use></svg><span><b></b></span>` +
    '<span class="sp-file-act" title="在文件夹中显示"><svg class="ico"><use href="#i-folder"></use></svg></span>';
  row.querySelector("b").textContent = name;
  row.addEventListener("click", () => void openArtifactFile(filePath));
  row.querySelector(".sp-file-act").addEventListener("click", (event) => {
    event.stopPropagation();
    void revealArtifactFile(filePath);
  });
  return row;
}

/** 搜索命中的扁平行：文件名 + 所在目录。 */
function flatFileRow(filePath) {
  const { base, dir } = splitPath(filePath);
  const row = el("button", "sp-file");
  row.type = "button";
  row.title = filePath;
  row.style.paddingLeft = "8px";
  row.innerHTML =
    `<svg class="ico"><use href="#${fileIcon(base)}"></use></svg><span><b></b><small></small></span>` +
    '<span class="sp-file-act" title="在文件夹中显示"><svg class="ico"><use href="#i-folder"></use></svg></span>';
  row.querySelector("b").textContent = base;
  row.querySelector("small").textContent = dir || "工作区根目录";
  row.addEventListener("click", () => void openArtifactFile(filePath));
  row.querySelector(".sp-file-act").addEventListener("click", (event) => {
    event.stopPropagation();
    void revealArtifactFile(filePath);
  });
  return row;
}

function renderFileTree(node, container, prefix, depth, repaint) {
  const dirs = [...node.dirs.keys()].sort((a, b) => a.localeCompare(b, "zh"));
  const files = node.files.slice().sort((a, b) => a.localeCompare(b, "zh"));
  for (const name of dirs) {
    const path = prefix ? `${prefix}/${name}` : name;
    const open = spExpanded.has(path);
    const row = el("button", "sp-file sp-folder" + (open ? " open" : ""));
    row.type = "button";
    row.title = path;
    row.style.paddingLeft = `${6 + depth * 14}px`;
    row.innerHTML =
      '<svg class="ico chev"><use href="#i-chevron-right"></use></svg><svg class="ico"><use href="#i-folder"></use></svg><span><b></b></span>';
    row.querySelector("b").textContent = name;
    row.addEventListener("click", () => {
      if (open) spExpanded.delete(path);
      else spExpanded.add(path);
      repaint();
    });
    container.appendChild(row);
    if (open) renderFileTree(node.dirs.get(name), container, path, depth + 1, repaint);
  }
  for (const name of files) {
    const path = prefix ? `${prefix}/${name}` : name;
    container.appendChild(fileTreeRow(path, name, depth));
  }
}

async function renderFilesSection(box) {
  const actions = el("div", "sp-actions");
  const filter = el("input", "sp-input");
  filter.placeholder = "筛选文件…";
  const refresh = spButton("刷新", "i-retry");
  actions.append(filter, refresh);
  const caption = el("div", "sp-status");
  const list = el("div", "sp-list");
  box.append(actions, caption, list);
  let all = [];
  const paint = () => {
    const anchor = list.scrollTop;
    list.textContent = "";
    const q = filter.value.trim().toLowerCase();
    if (q) {
      const files = all.filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
      if (!files.length) {
        list.appendChild(spEmpty("没有匹配的文件"));
        return;
      }
      for (const p of files) list.appendChild(flatFileRow(p));
      return;
    }
    if (!all.length) {
      list.appendChild(spEmpty("工作区还没有文件"));
      return;
    }
    renderFileTree(buildFileTree(all), list, "", 0, paint);
    list.scrollTop = anchor;
  };
  const load = async () => {
    let res;
    try {
      res = await api.listWorkspace?.();
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    all = res?.ok ? res.files : [];
    if (!all.length) all = (await collectSessionFiles()).map((f) => f.path);
    caption.textContent = res?.ok && res.root ? `工作区：${res.root}` : "当前未选择工作区，显示应用目录";
    paint();
  };
  filter.addEventListener("input", paint);
  refresh.addEventListener("click", () => void load());
  await load();
}

/* ---------- 浏览器（面板内预览） ---------- */
async function renderBrowserSection(box) {
  let res;
  try {
    res = await api.listWorkspace?.();
  } catch {
    res = null;
  }
  let files = res?.ok ? res.files : [];
  if (!files.length) files = (await collectSessionFiles()).map((f) => f.path);
  const htmls = files.filter((f) => /\.html?$/i.test(f));
  if (!htmls.length) {
    box.appendChild(spEmpty("工作区里还没有 HTML 文件。让 Q 生成网页后可以在这里预览。"));
    return;
  }
  const actions = el("div", "sp-actions");
  const select = el("select", "sp-input");
  for (const p of htmls.slice(0, 50)) {
    const opt = document.createElement("option");
    opt.value = p;
    opt.textContent = p;
    select.appendChild(opt);
  }
  const refresh = spButton("刷新", "i-retry");
  const external = spButton("在浏览器打开", "i-external");
  actions.append(select, refresh, external);
  const frame = el("iframe", "sp-frame");
  frame.setAttribute("sandbox", "allow-scripts allow-forms allow-modals allow-popups");
  const caption = el("div", "sp-status");
  const show = async () => {
    const target = select.value;
    caption.textContent = target;
    const abs = await api.pathOf?.(target);
    if (!abs?.ok) {
      frame.removeAttribute("src");
      caption.textContent = `无法定位：${target}`;
      return;
    }
    const url = "file:///" + abs.path.replace(/\\/g, "/").replace(/^\/+/, "");
    frame.src = encodeURI(url);
  };
  select.addEventListener("change", () => void show());
  refresh.addEventListener("click", () => void show());
  external.addEventListener("click", () => void openArtifactFile(select.value));
  box.append(actions, frame, caption);
  await show();
}

/* ---------- 侧边对话 ---------- */
function renderSideChat(box) {
  const chat = el("div", "sp-chat");
  const log = el("div", "sp-chat-log");
  const hint = el("div", "sp-status");
  const ctxCount = (activeConv?.items || []).filter((i) => i.type === "user" || (i.type === "assistant" && i.text)).length;
  hint.textContent = ctxCount
    ? `已带入当前对话最近 ${Math.min(ctxCount, 6)} 条消息作为上下文`
    : "当前对话为空，仍可单独提问";
  const inputRow = el("div", "sp-chat-input");
  const input = el("textarea");
  input.placeholder = "基于当前上下文提问…";
  const send = el("button", "sp-send");
  send.type = "button";
  send.title = "发送";
  send.innerHTML = '<svg class="ico" style="width:15px;height:15px"><use href="#i-arrow-up"></use></svg>';
  inputRow.append(input, send);
  chat.append(log, hint, inputRow);
  box.appendChild(chat);

  sideLogEl = log;
  sideSendEl = send;
  renderSideMessages();
  send.disabled = sideBusy || !input.value.trim();
  input.addEventListener("input", () => {
    send.disabled = sideBusy || !input.value.trim();
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendSideChat();
    }
  });
  send.addEventListener("click", () => void sendSideChat());
  setTimeout(() => input.focus(), 30);
}

function renderSideMessages() {
  if (!sideLogEl) return;
  sideLogEl.textContent = "";
  if (!sideMessages.length) {
    sideLogEl.appendChild(spEmpty("在这里追问当前任务，不会打断主线对话。"));
  }
  for (const m of sideMessages) {
    const line = el("div", `sp-msg-line ${m.role}`);
    line.textContent = m.text;
    sideLogEl.appendChild(line);
  }
  const last = sideMessages[sideMessages.length - 1];
  if (sideBusy && (!last || last.role !== "assistant" || !last.text)) {
    const typing = el("div", "sp-msg-line assistant");
    typing.textContent = "思考中…";
    sideLogEl.appendChild(typing);
  }
  if (sideSendEl) sideSendEl.disabled = sideBusy;
  sideLogEl.scrollTop = sideLogEl.scrollHeight;
}

function scheduleSideRender() {
  if (sideRenderRaf) return;
  sideRenderRaf = requestAnimationFrame(() => {
    sideRenderRaf = 0;
    renderSideMessages();
  });
}

async function sendSideChat() {
  if (sideBusy) return;
  const input = document.querySelector(".sp-chat-input textarea");
  if (!input) return;
  const text = input.value.trim();
  if (!text) return;
  if (!providerReady()) {
    toast("先连接一个模型，Q 才能真正回复");
    openModelWizard();
    return;
  }
  input.value = "";
  if (sideSendEl) sideSendEl.disabled = true;
  sideMessages.push({ role: "user", text });
  const assistant = { role: "assistant", text: "" };
  sideMessages.push(assistant);
  sideBusy = true;
  renderSideMessages();

  const history = (activeConv?.items || [])
    .filter((i) => i.type === "user" || (i.type === "assistant" && i.text))
    .slice(-6)
    .map((i) => ({ role: i.type === "user" ? "user" : "assistant", text: i.text }));
  const params = {
    input: text,
    model: effectiveModelName(),
    approvalPolicy: "auto",
    history,
    persistentInstructions:
      "这是侧边对话：用户在主线任务之外单独提问，请简洁回答，不要修改工作区文件。",
  };
  if (state.workspace) params.cwd = state.workspace;
  if (sideSessionId) params.sessionId = sideSessionId;
  try {
    const res = await rpc("turn/start", params);
    if (res?.sessionId) sideSessionId = res.sessionId;
    if (res?.turnId) sideTurnId = res.turnId;
  } catch (err) {
    assistant.text = `请求失败：${err.message}`;
    sideBusy = false;
    renderSideMessages();
  }
}

/** 侧边对话的流式事件：按 turnId 与主线对话分流。 */
function handleSideEvent(method, p) {
  const last = sideMessages[sideMessages.length - 1];
  if (method === "turn/delta") {
    if (last && last.role === "assistant") last.text += p.text;
    scheduleSideRender();
    return;
  }
  if (method === "turn/thinking") {
    scheduleSideRender();
    return;
  }
  if (method === "turn/tool_call") {
    const name = p.call?.name || "tool";
    if (p.decision === "ask") {
      sideMessages.push({ role: "tool", text: `已跳过需要审批的工具：${name}` });
      void rpc("tool/approve", {
        turnId: sideTurnId,
        callId: p.call?.id,
        approved: false,
        scope: "once",
      }).catch(() => {});
    } else {
      sideMessages.push({ role: "tool", text: `使用工具：${name}` });
    }
    scheduleSideRender();
    return;
  }
  if (method === "turn/tool_result") return;
  if (method === "turn/done") {
    sideBusy = false;
    sideTurnId = null;
    if (last && last.role === "assistant" && !last.text) last.text = "（模型没有返回内容，请重试）";
    renderSideMessages();
    return;
  }
  if (method === "turn/error") {
    sideBusy = false;
    sideTurnId = null;
    if (last && last.role === "assistant") last.text = last.text || `出错：${p.message}`;
    renderSideMessages();
  }
}

/* ---------- 代码变更 ---------- */
async function renderChangesSection(box) {
  const actions = el("div", "sp-actions");
  const refresh = spButton("刷新", "i-retry");
  actions.appendChild(refresh);
  const list = el("div", "sp-list");
  const detail = el("pre", "sp-diff");
  detail.hidden = true;
  box.append(actions, list, detail);
  const load = async () => {
    list.textContent = "";
    detail.hidden = true;
    let res;
    try {
      res = await api.gitChanges?.();
    } catch (err) {
      res = { ok: false, error: err.message };
    }
    if (!res) {
      res = { ok: false, error: "主进程尚未提供 Git 能力" };
    }
    if (!res.ok) {
      list.appendChild(spEmpty(res.error || "读取 Git 状态失败"));
      return;
    }
    const title = el("div", "sp-sec-title");
    title.textContent = `${res.branch || "HEAD"} · ${res.files.length} 个变更`;
    list.appendChild(title);
    if (!res.files.length) {
      list.appendChild(spEmpty("工作区干净，没有未提交的变更。"));
      return;
    }
    for (const f of res.files) {
      const btn = el("button", "sp-git-file");
      btn.type = "button";
      btn.innerHTML = '<span class="st"></span><span class="p"></span><span class="n"></span>';
      btn.querySelector(".st").textContent = f.status;
      btn.querySelector(".p").textContent = f.path;
      const stat = [f.added ? `+${f.added}` : "", f.removed ? `−${f.removed}` : ""].filter(Boolean).join(" ");
      btn.querySelector(".n").textContent = stat;
      btn.addEventListener("click", async () => {
        detail.hidden = false;
        detail.textContent = "读取差异…";
        try {
          const d = await api.gitDiff?.(f.path);
          detail.textContent = d?.ok ? d.diff : `读取失败：${d?.error || "未知原因"}`;
        } catch (err) {
          detail.textContent = `读取失败：${err.message}`;
        }
      });
      list.appendChild(btn);
    }
  };
  refresh.addEventListener("click", () => void load());
  await load();
}

/* ---------- 终端 ---------- */
function renderTerminalSection(box) {
  const row = el("div", "sp-input-row");
  const input = el("input", "sp-input");
  input.placeholder = "输入命令，Enter 运行（工作区目录）";
  const run = spButton("运行", "i-code");
  row.append(input, run);
  const out = el("pre", "sp-pre");
  out.textContent = termLast || "命令输出会显示在这里。";
  box.append(row, out);

  const submit = async () => {
    const cmd = input.value.trim();
    if (!cmd || run.disabled) return;
    run.disabled = true;
    termHistory.push(cmd);
    if (termHistory.length > 20) termHistory.shift();
    termNav = -1;
    out.textContent = `$ ${cmd}\n运行中…`;
    try {
      const res = await api.runCommand?.(cmd);
      if (!res) {
        out.textContent = `$ ${cmd}\n主进程尚未提供终端能力`;
        return;
      }
      const parts = [`$ ${cmd}`];
      if (res.stdout) parts.push(res.stdout);
      if (res.stderr) parts.push(res.stderr);
      if (!res.ok && res.timedOut) parts.push("（命令超时，已终止）");
      else if (!res.ok && !res.stdout && !res.stderr) parts.push(`（退出码 ${res.code}）`);
      termLast = parts.join("\n");
      out.textContent = termLast;
    } catch (err) {
      termLast = `$ ${cmd}\n运行失败：${err.message}`;
      out.textContent = termLast;
    } finally {
      run.disabled = false;
      input.value = "";
      input.focus();
    }
  };
  run.addEventListener("click", () => void submit());
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void submit();
      return;
    }
    // ↑ / ↓ 翻上一条命令，贴近终端习惯。
    if (event.key === "ArrowUp" && termHistory.length) {
      event.preventDefault();
      termNav = termNav < 0 ? termHistory.length - 1 : Math.max(0, termNav - 1);
      input.value = termHistory[termNav];
    } else if (event.key === "ArrowDown" && termNav >= 0) {
      event.preventDefault();
      termNav += 1;
      if (termNav >= termHistory.length) {
        termNav = -1;
        input.value = "";
      } else {
        input.value = termHistory[termNav];
      }
    }
  });

  const items = (activeConv?.items || []).filter(
    (i) => i.type === "tool" && (/shell|run|exec/i.test(i.name || "") || i.preview?.kind === "command"),
  );
  if (items.length) {
    const title = el("div", "sp-sec-title");
    title.textContent = "本会话命令";
    box.appendChild(title);
    for (const t of items.slice(-8)) {
      const pre = el("pre", "sp-pre");
      const cmdLine = t.preview?.kind === "command" ? `$ ${t.preview.command}\n` : "";
      pre.textContent = cmdLine + (t.content || "(无输出)");
      box.appendChild(pre);
    }
  }
}

spToggle?.addEventListener("click", () => setSidePanel(!state.sidePanelOpen));
$("spClose")?.addEventListener("click", () => setSidePanel(false));
$("spHome")?.addEventListener("click", renderSidePanelHome);
document.addEventListener("keydown", (event) => {
  if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "b") {
    event.preventDefault();
    setSidePanel(!state.sidePanelOpen);
  }
});
applySpWidth();
/* 拖住工作台左边缘调整宽度，双击复位到 340px。 */
const spResizer = $("spResizer");
if (spResizer) {
  spResizer.addEventListener("mousedown", (event) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = spWidth;
    document.body.classList.add("sp-resizing");
    const onMove = (e) => {
      spWidth = Math.min(SP_MAX_WIDTH, Math.max(SP_MIN_WIDTH, startWidth - (e.clientX - startX)));
      applySpWidth();
    };
    const onUp = () => {
      document.body.classList.remove("sp-resizing");
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      write(LS.spWidth, String(Math.round(spWidth)));
    };
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
  });
  spResizer.addEventListener("dblclick", () => {
    spWidth = 340;
    applySpWidth();
    write(LS.spWidth, "340");
  });
}
setSidePanel(state.sidePanelOpen);

/** 在系统文件管理器中定位产物文件。 */
async function revealArtifactFile(file) {
  if (!file) return;
  try {
    const res = await api.revealPath?.(file);
    if (res && res.ok === false) toast(`显示失败：${res.error || "未知原因"}`);
  } catch (err) {
    toast(`显示失败：${err.message}`);
  }
}

/* ================= 语言 ================= */
function applyLang() {
  const opts = document.querySelectorAll(".lang-opt");
  let label = "简体中文";
  opts.forEach((b) => {
    const active = b.dataset.lang === state.lang;
    b.classList.toggle("active", active);
    if (active) label = b.dataset.name;
  });
  const labelEl = $("langLabel");
  if (labelEl) labelEl.textContent = label;
  document.documentElement.lang = state.lang;
  applyI18n();
  if (settingsModel) buildSettings();
}
function openLang() {
  applyLang();
  langModal.hidden = false;
}
function closeLang() {
  langModal.hidden = true;
}

/* ================= 快捷键弹窗 ================= */
function openShortcuts() {
  // 用当前（可能已自定义）组合键刷新弹窗内容。
  const list = shortcutsModal.querySelector(".short-list");
  if (list) {
    list.textContent = "";
    for (const action of SHORTCUT_ACTIONS) {
      const row = el("div", "short-row");
      const label = document.createElement("span");
      label.textContent = action.label;
      const kbd = document.createElement("kbd");
      kbd.textContent = state.shortcuts[action.id] || "未设置";
      row.append(label, kbd);
      list.appendChild(row);
    }
    const sendRow = el("div", "short-row");
    sendRow.innerHTML = `<span>发送消息</span><kbd>${state.sendKey === "ctrl" ? "Ctrl+Enter" : "Enter"}</kbd>`;
    list.appendChild(sendRow);
  }
  shortcutsModal.hidden = false;
}
function closeShortcuts() {
  shortcutsModal.hidden = true;
}

/* ================= 使用条款 / 隐私政策 ================= */
const DOC_CONTENT = {
  privacy: {
    title: "隐私政策",
    html: `
      <p>Q 是本地优先的桌面客户端，没有账号体系，也不含埋点、广告或行为分析 SDK。</p>
      <h4>保存在本机</h4>
      <ul>
        <li>会话记录、设置、长期记忆与市场安装内容默认存放在本机应用数据目录。</li>
        <li>快捷键、主题、语言等偏好只保存在本地。</li>
        <li>设置 → 数据可以导出或清除本地对话，也可以打开数据目录自行备份。</li>
      </ul>
      <h4>会发出去的请求</h4>
      <ul>
        <li>对话内容、系统提示词与工具上下文会发送给你配置的模型服务端点，由其按自身条款处理；Q 不做中转。</li>
        <li>检查更新、刷新提示词、同步资料库会向你或内置配置的服务地址发起 HTTPS 请求。</li>
        <li>启用 MCP server 后，由该 server 自行决定访问哪些本地文件或网络资源。</li>
      </ul>
      <h4>第三方内容</h4>
      <p>技能与 MCP 由第三方发布，启用前请阅读其正文与配置；安装不等于授权访问全部文件。</p>
      <h4>删除</h4>
      <p>卸载扩展或清除本地对话即可移除对应数据；卸载应用后，应用数据目录需要手动删除。</p>
    `,
  },
  terms: {
    title: "使用条款",
    html: `
      <p>Q 按“现状”提供，用于本地 AI 工作台与扩展管理，不承诺无错误或不间断。</p>
      <h4>使用边界</h4>
      <ul>
        <li>不要用 Q 处理违法内容，或你无权访问、上传的数据。</li>
        <li>模型输出可能不准确；执行命令、写文件、调用 MCP 工具前请自行确认。</li>
        <li>第三方技能、MCP server 与模型服务各自适用其发布者条款，风险由使用者承担。</li>
      </ul>
      <h4>数据责任</h4>
      <p>重要会话与工作区文件请自行备份。清除对话、卸载扩展或切换模型服务都可能造成数据不可恢复。</p>
      <h4>变更</h4>
      <p>条款随版本更新，具体以当前版本与更新日志为准；代码许可以仓库声明为准。</p>
    `,
  },
};

function openDoc(kind) {
  const doc = DOC_CONTENT[kind];
  if (!doc) return;
  docTitle.textContent = doc.title;
  docBody.innerHTML = doc.html;
  docModal.hidden = false;
}

function closeDoc() {
  docModal.hidden = true;
}

/* ================= 账户菜单 ================= */
let learnTimer = 0;
function placeAccountMenu() {
  const r = settingsBtn.getBoundingClientRect();
  accountMenu.style.left = Math.round(r.left) + "px";
  accountMenu.style.width = Math.round(r.width) + "px";
  accountMenu.style.bottom = Math.round(window.innerHeight - r.top + 6) + "px";
}
function openAccountMenu() {
  placeAccountMenu();
  accountMenu.hidden = false;
  learnMenu.hidden = true;
}
function closeAccountMenu() {
  clearTimeout(learnTimer);
  accountMenu.hidden = true;
  learnMenu.hidden = true;
}
function openLearnMenu() {
  clearTimeout(learnTimer);
  const r = learnItem.getBoundingClientRect();
  learnMenu.hidden = false;
  const w = learnMenu.offsetWidth;
  const h = learnMenu.offsetHeight;
  let left = r.right + 6;
  if (left + w > window.innerWidth - 8) left = r.left - w - 6;
  let top = r.top;
  if (top + h > window.innerHeight - 8) top = window.innerHeight - h - 8;
  learnMenu.style.left = Math.round(left) + "px";
  learnMenu.style.top = Math.round(top) + "px";
}
// 鼠标离开「了解更多」或子菜单后收起；留一点延迟，方便从条目移到右侧子菜单。
function scheduleCloseLearn() {
  clearTimeout(learnTimer);
  learnTimer = setTimeout(() => {
    learnMenu.hidden = true;
  }, 180);
}

/* ================= 事件绑定 ================= */
sendBtn.addEventListener("click", () => {
  if (busy) void cancelTurn();
  else void send();
});
inputEl.addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  // 「Ctrl+Enter 发送」模式下，单独 Enter 保留换行；其他模式下 Enter 直接发送。
  if (state.sendKey === "ctrl" && !(e.ctrlKey || e.metaKey)) return;
  e.preventDefault();
  void send();
});
inputEl.addEventListener("input", () => {
  autoGrow();
  updateCharCount();
  updateSendState();
  scheduleDraftSave();
});

document.addEventListener("click", (e) => {
  const card = e.target.closest(".suggestion");
  if (!card || emptyEl.hidden) return;
  inputEl.value = card.dataset.prompt || "";
  inputEl.dispatchEvent(new Event("input", { bubbles: true }));
  inputEl.focus();
});

$("newChat").addEventListener("click", newChat);
$("sidebarToggle").addEventListener("click", toggleSidebar);
$("winMin")?.addEventListener("click", () => api.minimize?.());
$("winMax")?.addEventListener("click", () => api.toggleMaximize?.());
$("winClose")?.addEventListener("click", () => api.close?.());

const appMenu = $("appMenu");
$("tbMenu")?.addEventListener("click", (e) => {
  e.stopPropagation();
  appMenu.hidden = !appMenu.hidden;
});
appMenu?.addEventListener("click", (e) => {
  const act = e.target.closest("[data-act]")?.dataset.act;
  if (!act) return;
  appMenu.hidden = true;
  if (act === "new") newChat();
  else if (act === "settings") openSettings();
  else if (act === "close") api.close?.();
});
document.addEventListener("click", (e) => {
  if (!appMenu || appMenu.hidden) return;
  if (e.target.closest("#appMenu") || e.target.closest("#tbMenu")) return;
  appMenu.hidden = true;
});

function showSearch() {
  const box = $("searchBox");
  if (box) box.hidden = false;
  searchEl.focus();
  searchEl.select();
}
$("searchNav")?.addEventListener("click", showSearch);
settingsBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  if (accountMenu.hidden) openAccountMenu();
  else closeAccountMenu();
});
accountMenu.addEventListener("click", (e) => {
  const item = e.target.closest("[data-act]");
  if (!item) return;
  const act = item.dataset.act;
  if (act === "learn") {
    openLearnMenu();
    return;
  }
  closeAccountMenu();
  if (act === "settings") openSettings("general");
  else if (act === "language") openLang();
  else if (act === "inference") openSettings("inference");
  else if (act === "changelog") openChangelog();
});
learnItem.addEventListener("mouseenter", () => {
  if (!accountMenu.hidden) openLearnMenu();
});
learnItem.addEventListener("mouseleave", scheduleCloseLearn);
learnMenu.addEventListener("mouseenter", () => clearTimeout(learnTimer));
learnMenu.addEventListener("mouseleave", scheduleCloseLearn);
learnMenu.addEventListener("click", (e) => {
  // 外链一律交给系统浏览器，避免把应用窗口导航到外部站点。
  const link = e.target.closest("a[data-external]");
  if (link) {
    e.preventDefault();
    closeAccountMenu();
    api.openExternal(link.getAttribute("href"));
    return;
  }
  if (e.target.closest('[data-act="about"]')) {
    closeAccountMenu();
    openSettings("about");
    return;
  }
  const docBtn = e.target.closest("[data-doc]");
  if (docBtn) {
    closeAccountMenu();
    openDoc(docBtn.dataset.doc);
    return;
  }
  if (e.target.closest('[data-act="shortcuts"]')) {
    closeAccountMenu();
    openShortcuts();
  }
});
document.addEventListener("click", (e) => {
  if (accountMenu.hidden) return;
  if (e.target.closest("#accountMenu") || e.target.closest("#learnMenu") || e.target.closest("#settingsBtn")) return;
  closeAccountMenu();
});

$("settingsNav").addEventListener("click", (e) => {
  const btn = e.target.closest(".sn-item");
  if (btn) showSettingsPage(btn.dataset.page);
});
$("openLang").addEventListener("click", openLang);
$("closeLang").addEventListener("click", closeLang);
langModal.addEventListener("click", (e) => {
  if (e.target === langModal) closeLang();
});
$("langList").addEventListener("click", (e) => {
  const btn = e.target.closest(".lang-opt");
  if (!btn) return;
  state.lang = btn.dataset.lang;
  write(LS.lang, state.lang);
  applyLang();
  toast(`界面语言：${btn.dataset.name}`);
});
$("closeShortcuts").addEventListener("click", closeShortcuts);
shortcutsModal.addEventListener("click", (e) => {
  if (e.target === shortcutsModal) closeShortcuts();
});
$("closeDoc").addEventListener("click", closeDoc);
docModal.addEventListener("click", (e) => {
  if (e.target === docModal) closeDoc();
});
$("closeChangelog").addEventListener("click", closeChangelog);
changelogModal.addEventListener("click", (e) => {
  if (e.target === changelogModal) closeChangelog();
});
// T16：产物面板入口与关闭
if (artifactBtn)
  artifactBtn.addEventListener("click", () => {
    openArtifacts();
    artifactBtn.classList.add("active");
    chatSeg?.classList.remove("active");
  });
$("closeArtifact").addEventListener("click", closeArtifacts);
artifactModal.addEventListener("click", (e) => {
  if (e.target === artifactModal) closeArtifacts();
});
cfgKind.addEventListener("change", () => {
  if (cfgKind.value !== "mock" && cfgKind.value !== "custom") {
    const next = providerDefaults(cfgKind.value);
    cfgBaseUrl.value = next.url;
    cfgModel.value = next.model;
  }
  syncCfgHints();
});
toggleApiKey?.addEventListener("click", () => {
  const show = cfgApiKey.type === "password";
  cfgApiKey.type = show ? "text" : "password";
  toggleApiKey.title = show ? "隐藏密钥" : "显示密钥";
  toggleApiKey.setAttribute("aria-label", show ? "隐藏密钥" : "显示密钥");
});
$("saveConfig").addEventListener("click", saveProviderConfigForm);
$("openModelWizardBtn")?.addEventListener("click", () => {
  closeSettings();
  openModelWizard();
});

/* ---- 记忆 / 自动化 / 扩展 / 命令面板 ---- */
const memoryAddBtn = $("memoryAdd");
const syncMemoryAddState = () => {
  if (memoryAddBtn) memoryAddBtn.disabled = !memoryInput.value.trim();
};
memoryInput.addEventListener("input", syncMemoryAddState);
syncMemoryAddState();
memoryAddBtn.addEventListener("click", () => void addMemory());
$("memoryClear").addEventListener("click", async () => {
  if (!window.confirm("确定清空所有长期记忆？")) return;
  await rpc("memory/clear", {}).catch(() => {});
  toast("已清空记忆");
  void loadMemory();
});
$("schAdd").addEventListener("click", () => void addSchedule());
$("pluginReload").addEventListener("click", async () => {
  await rpc("plugin/reload", {}).catch(() => {});
  toast("插件已重新加载");
  void loadPlugins();
});
$("saClose").addEventListener("click", () => {
  subagentPanel.hidden = true;
  subagents.clear();
});
$("mcpAdd").addEventListener("click", () => void addMcp());
$("mcpReload").addEventListener("click", async () => {
  await rpc("mcp/reload", {}).catch(() => {});
  toast("已重新连接 MCP");
  void loadMcp();
});
/* ---- 扩展页三 tab / 市场 / 计划模式（T05） ---- */
extTabsEl?.querySelectorAll("[data-ext-tab]").forEach((btn) => {
  btn.addEventListener("click", () => showExtTab(btn.dataset.extTab));
});
$("marketSync")?.addEventListener("click", () => void marketSync());
$("marketValidate")?.addEventListener("click", () => void marketValidateDir());
$("marketInstall")?.addEventListener("click", () => {
  const target = marketPathEl?.value.trim();
  if (!target) {
    if (marketHintEl) marketHintEl.textContent = "请先填写本地扩展目录。";
    return;
  }
  void marketInstall({ path: target });
});
marketQueryEl?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    void loadMarket();
  }
});
modeToggleEl?.addEventListener("click", toggleMode);
renderModeLabel();
$("shortcutReset").addEventListener("click", resetShortcuts);
$("checkUpdate").addEventListener("click", () => void checkUpdate());
$("refreshPrompt")?.addEventListener("click", () => void refreshPrompt());
optAutoCompress.addEventListener("change", () => {
  state.autoCompress = Number(optAutoCompress.value) || 0;
  write(LS.autoCompress, String(state.autoCompress));
  updateContextMeter();
  toast(state.autoCompress ? "自动压缩阈值已更新" : "已关闭自动压缩");
});
if (optInstructions) {
  let instructionsTimer = 0;
  optInstructions.addEventListener("input", () => {
    clearTimeout(instructionsTimer);
    instructionsTimer = setTimeout(() => {
      state.instructions = optInstructions.value.slice(0, 4000);
      write(LS.instructions, state.instructions);
    }, 300);
  });
}
optAutoLaunch.addEventListener("change", () => {
  void saveAppSetting({ autoLaunch: optAutoLaunch.checked });
  toast(optAutoLaunch.checked ? "已开启开机启动" : "已关闭开机启动");
});
optMinimizeToTray.addEventListener("change", () => {
  void saveAppSetting({ minimizeToTray: optMinimizeToTray.checked });
  toast(optMinimizeToTray.checked ? "关闭窗口将最小化到托盘" : "关闭窗口将退出 Q");
});
optZoom.addEventListener("change", () => {
  const zoom = Number(optZoom.value) || 100;
  void saveAppSetting({ zoom });
  void api.setZoom?.(zoom);
});
optDensity.addEventListener("change", () => {
  state.density = optDensity.value === "compact" ? "compact" : "comfortable";
  write(LS.density, state.density);
  applyDisplay();
});
optWrapCode.addEventListener("change", () => {
  state.wrapCode = optWrapCode.checked;
  write(LS.wrapCode, state.wrapCode ? "1" : "0");
  applyDisplay();
});
optSendKey.addEventListener("change", () => {
  state.sendKey = optSendKey.value === "ctrl" ? "ctrl" : "enter";
  write(LS.sendKey, state.sendKey);
});
optRestore.addEventListener("change", () => {
  state.restoreSession = optRestore.checked;
  write(LS.restore, state.restoreSession ? "1" : "0");
});
optNotifyDone.addEventListener("change", () => {
  void saveAppSetting({ notifyDone: optNotifyDone.checked });
  if (optNotifyBackground) optNotifyBackground.disabled = !optNotifyDone.checked;
  toast(optNotifyDone.checked ? "已开启任务完成通知" : "已关闭任务完成通知");
});
optNotifyBackground.addEventListener("change", () => {
  void saveAppSetting({ notifyBackground: optNotifyBackground.checked });
  toast(optNotifyBackground.checked ? "已开启仅后台通知" : "已关闭仅后台通知");
});
$("exportAll").addEventListener("click", async () => {
  const payload = { version: 1, exportedAt: new Date().toISOString(), conversations: state.convs };
  const content = JSON.stringify(payload, null, 2);
  const res = await api.exportFile?.({
    defaultName: `Q-chats-${new Date().toISOString().slice(0, 10)}.json`,
    content,
  });
  if (res?.saved) toast(`已导出 ${state.convs.length} 个对话`);
});
$("importChats").addEventListener("click", async () => {
  let res;
  try {
    res = await api.importChats?.();
  } catch (err) {
    toast(`导入失败：${err.message}`);
    return;
  }
  if (!res || res.canceled) return;
  if (!res.ok) {
    toast(`导入失败：${res.error || "无法读取文件"}`);
    return;
  }
  const data = res.data;
  const list = Array.isArray(data?.conversations) ? data.conversations : Array.isArray(data) ? data : null;
  if (!list) {
    toast("导入失败：文件里没有 conversations 数组");
    return;
  }
  const byId = new Map(state.convs.map((c) => [c.id, c]));
  let added = 0;
  let updated = 0;
  for (const conv of sanitizeConvs(list)) {
    const old = byId.get(conv.id);
    if (!old) {
      byId.set(conv.id, conv);
      added++;
    } else if ((conv.updatedAt || 0) > (old.updatedAt || 0)) {
      byId.set(conv.id, conv);
      updated++;
    }
  }
  state.convs = [...byId.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)).slice(0, 40);
  write(LS.convs, JSON.stringify(state.convs));
  renderConvList();
  renderDataUsage();
  saveNow();
  toast(`已导入：新增 ${added}，更新 ${updated}`);
});
$("openDataDir").addEventListener("click", async () => {
  const res = await api.openDataDir?.();
  if (res && res.ok === false) toast(`打开失败：${res.error || "未知原因"}`);
  else toast("已打开数据目录");
});
$("wsBtn").addEventListener("click", () => void chooseWorkspace());
paletteInput.addEventListener("input", () => buildPalette(paletteInput.value));
paletteInput.addEventListener("keydown", (e) => {
  if (e.key === "ArrowDown") {
    e.preventDefault();
    paletteIndex = Math.min(paletteIndex + 1, Math.max(0, paletteNodes.length - 1));
    highlightPalette();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    paletteIndex = Math.max(paletteIndex - 1, 0);
    highlightPalette();
  } else if (e.key === "Enter") {
    e.preventDefault();
    paletteNodes[paletteIndex]?.click();
  } else if (e.key === "Escape") {
    e.preventDefault();
    closePalette();
  }
});
paletteModal.addEventListener("click", (e) => {
  if (e.target === paletteModal) closePalette();
});

$("closeSettings").addEventListener("click", closeSettings);
settingsModal.addEventListener("click", (e) => {
  if (e.target === settingsModal) closeSettings();
});
themeSeg.addEventListener("click", (e) => {
  const btn = e.target.closest("[data-theme-choice]");
  if (!btn) return;
  setTheme(btn.dataset.themeChoice);
});
settingsModel.addEventListener("change", () => setModel(settingsModel.value));
settingsApproval.addEventListener("change", () => {
  state.approval = settingsApproval.value;
  write(LS.approval, state.approval);
  renderApprovalChip();
  renderApprovalDetail();
  toast("审批策略已更新");
});
$("clearConvs").addEventListener("click", () => {
  if (!state.convs.length) {
    toast("没有可清除的对话");
    return;
  }
  if (!window.confirm("确定清除所有本地对话？此操作不可撤销。")) return;
  state.convs = [];
  state.drafts = {};
  write(LS.drafts, "{}");
  runtimeSessions.clear();
  activeConv = null;
  state.activeId = "";
  sessionId = null;
  clearChat();
  refreshEmpty();
  updateHeader();
  renderConvList();
  saveNow();
  closeSettings();
  toast("已清除所有对话");
});

searchEl.addEventListener("input", renderConvList);
pickFolderBtn?.addEventListener("click", () => void chooseWorkspace());
// 审批策略浮层
approvalBtnEl?.addEventListener("click", (e) => {
  e.stopPropagation();
  if (approvalPop && !approvalPop.hidden) {
    closeApprovalPop();
  } else {
    closeCtxPop();
    openApprovalPop();
  }
});
approvalPop?.querySelectorAll(".ap-opt").forEach((btn) => {
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    state.approval = btn.dataset.approval;
    write(LS.approval, state.approval);
    renderApprovalChip();
    if (settingsApproval) settingsApproval.value = state.approval;
    closeApprovalPop();
    toast(`审批策略：${APPROVAL_LABELS[state.approval] || "自动审批"}`);
  });
});
$("approvalLearn")?.addEventListener("click", (e) => {
  e.stopPropagation();
  closeApprovalPop();
  openSettings("approval");
});

// 上下文用量圆环与浮层
ctxMeter?.addEventListener("click", (e) => {
  e.stopPropagation();
  if (ctxPop && !ctxPop.hidden) {
    closeCtxPop();
  } else {
    closeApprovalPop();
    openCtxPop();
  }
});
$("ctxPopClose")?.addEventListener("click", (e) => {
  e.stopPropagation();
  closeCtxPop();
});
cpSizeRange?.addEventListener("input", () => {
  const size = CTX_SIZES[Number(cpSizeRange.value)] || 128000;
  state.autoCompress = size;
  write(LS.autoCompress, String(size));
  renderCtxPop();
  updateContextMeter();
});
// 点击空白处关闭浮层
document.addEventListener("click", (e) => {
  if (ctxPop && !ctxPop.hidden && !ctxPop.contains(e.target) && !ctxMeter?.contains(e.target)) closeCtxPop();
  if (approvalPop && !approvalPop.hidden && !approvalPop.contains(e.target) && !approvalBtnEl?.contains(e.target)) {
    closeApprovalPop();
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    closeCtxPop();
    closeApprovalPop();
  }
});
chatSeg?.addEventListener("click", () => {
  closeArtifacts();
  chatSeg.classList.add("active");
  artifactBtn?.classList.remove("active");
  inputEl.focus();
});
settingsSearchEl?.addEventListener("input", () => filterSettingsNav(settingsSearchEl.value));
$("setupBannerAction")?.addEventListener("click", () => openModelWizard());
$("setupBannerClose")?.addEventListener("click", () => {
  write(LS.setupDismissed, "1");
  if (setupBanner) setupBanner.hidden = true;
});
// 连接模型向导的事件
$("closeModelWizard")?.addEventListener("click", closeModelWizard);
modelWizard?.addEventListener("click", (e) => {
  if (e.target === modelWizard) closeModelWizard();
});
mwTestBtn?.addEventListener("click", () => void testWizardConnection());
mwDetectBtn?.addEventListener("click", () => void detectLocalModels());
mwSaveBtn?.addEventListener("click", () => void saveWizardConfig());
[mwBaseUrl, mwApiKey, mwModel].forEach((field) => {
  field?.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      void saveWizardConfig();
    }
  });
});
scrollBottomBtn?.addEventListener("click", () => {
  scrollBottom();
  inputEl.focus();
});
chatEl.addEventListener("scroll", () => {
  if (!scrollBottomBtn) return;
  const hasContent = !!messagesEl.querySelector(".msg, .tool-card, .notice");
  scrollBottomBtn.hidden = !hasContent || nearBottom();
});
$("projectsNav")?.addEventListener("click", () => void chooseWorkspace());
$("customizeNav")?.addEventListener("click", () => openSettings("plugins"));
$("moreNav")?.addEventListener("click", () => openAccountMenu());
deepToggle.addEventListener("click", () => {
  state.deep = !state.deep;
  write(LS.deep, state.deep ? "1" : "0");
  deepToggle.classList.toggle("on", state.deep);
  toast(state.deep ? "已开启深度思考" : "已关闭深度思考");
});
attachBtn.addEventListener("click", () => fileInput.click());
/** 读取并附加文本文件（拖拽与文件选择共用）。 */
async function addAttachedFiles(files) {
  for (const file of files) {
    if (state.attachments.length >= 3) {
      toast("最多附加 3 个文件");
      break;
    }
    if (file.size > 120 * 1024) {
      toast(`${file.name} 超过 120KB，已跳过`);
      continue;
    }
    try {
      const content = await file.text();
      state.attachments.push({ name: file.name, content });
    } catch {
      toast(`无法读取 ${file.name}`);
    }
  }
  renderFileChips();
}
fileInput.addEventListener("change", async () => {
  await addAttachedFiles(Array.from(fileInput.files || []));
  fileInput.value = "";
});

// 桌面端：把文件直接拖进窗口即可附加为上下文。
let dragDepth = 0;
appEl.addEventListener("dragenter", (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  dragDepth++;
  appEl.classList.add("dragging");
});
appEl.addEventListener("dragover", (e) => {
  if (!e.dataTransfer?.types?.includes("Files")) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = "copy";
});
appEl.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) appEl.classList.remove("dragging");
});
appEl.addEventListener("drop", async (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  dragDepth = 0;
  appEl.classList.remove("dragging");
  await addAttachedFiles(Array.from(e.dataTransfer.files));
  inputEl.focus();
});

modelBtn.addEventListener("click", (e) => {
  e.stopPropagation();
  modelMenu.hidden = !modelMenu.hidden;
  if (!modelMenu.hidden) startEffortLoop();
});
document.addEventListener("click", (e) => {
  if (!modelMenu.hidden && !modelMenu.contains(e.target) && !modelBtn.contains(e.target)) {
    modelMenu.hidden = true;
  }
});

messagesEl.addEventListener("click", (e) => {
  const codeCopy = e.target.closest("[data-code-copy]");
  if (codeCopy) {
    const code = codeCopy.closest(".code-block")?.querySelector("code")?.textContent || "";
    void copyText(code).then(() => toast("代码已复制"));
    return;
  }
  const action = e.target.closest("[data-action]");
  if (action) {
    const row = action.closest(".msg");
    if (action.dataset.action === "copy") {
      void copyText(row?._raw || "").then(() => toast("已复制"));
    } else if (action.dataset.action === "retry") {
      retry();
    }
    return;
  }
  const link = e.target.closest("a[data-external]");
  if (link) {
    e.preventDefault();
    api.openExternal(link.getAttribute("href"));
  }
});

document.addEventListener("keydown", (e) => {
  // 录制新组合键：接管本次按键，Esc 取消。
  if (state.recordingShortcut) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      state.recordingShortcut = "";
      renderShortcutSettings();
      return;
    }
    const combo = comboOf(e);
    if (!combo || (!combo.includes("+") && combo !== "Esc")) return;
    // 同一组合键只保留给最新绑定的动作。
    for (const key of Object.keys(state.shortcuts)) {
      if (state.shortcuts[key] === combo) state.shortcuts[key] = "";
    }
    state.shortcuts[state.recordingShortcut] = combo;
    write(LS.shortcuts, JSON.stringify(state.shortcuts));
    state.recordingShortcut = "";
    renderShortcutSettings();
    toast(`快捷键已设为 ${combo}`);
    return;
  }

  // Shift+Tab：切换普通 / 计划模式（T05，设计 §5c）。
  if (e.key === "Tab" && e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
    e.preventDefault();
    toggleMode();
    return;
  }

  const combo = comboOf(e);
  const action = Object.keys(state.shortcuts).find((k) => state.shortcuts[k] === combo);  if (action === "newChat") {
    e.preventDefault();
    newChat();
    return;
  }
  if (action === "palette") {
    e.preventDefault();
    openPalette();
    return;
  }
  if (action === "sidebar") {
    e.preventDefault();
    toggleSidebar();
    return;
  }
  if (action === "settings") {
    e.preventDefault();
    openSettings();
    return;
  }
  if (action === "shortcuts") {
    e.preventDefault();
    openShortcuts();
    return;
  }
  if (action === "stop" && busy) {
    e.preventDefault();
    void cancelTurn();
    return;
  }

  if (e.key === "Escape") {
    if (!paletteModal.hidden) closePalette();
    else if (!langModal.hidden) closeLang();
    else if (!docModal.hidden) closeDoc();
    else if (!shortcutsModal.hidden) closeShortcuts();
    else if (!changelogModal.hidden) closeChangelog();
    else if (!artifactModal.hidden) closeArtifacts();
    else if (!settingsModal.hidden) closeSettings();
    if (!modelMenu.hidden) modelMenu.hidden = true;
    if (appMenu && !appMenu.hidden) appMenu.hidden = true;
    if (!accountMenu.hidden) closeAccountMenu();
  }
});

/* ================= 长期记忆 / 自动化 / 扩展 / 命令面板 ================= */
async function loadMemory() {
  let items = [];
  try {
    items = (await rpc("memory/list", {})) || [];
  } catch {
    items = [];
  }
  if (memoryCountEl) memoryCountEl.textContent = String(items.length);
  const memoryClearBtn = $("memoryClear");
  if (memoryClearBtn) memoryClearBtn.disabled = items.length === 0;
  memoryListEl.textContent = "";
  if (!items.length) {
    const empty = el("div", "list-empty");
    empty.textContent = "还没有记忆。添加后会自动注入相关对话。";
    memoryListEl.appendChild(empty);
    return;
  }
  for (const m of items) {
    const row = el("div", "mem-item");
    const text = el("div", "m-text");
    text.textContent = m.text;
    const del = el("button", "m-del");
    del.type = "button";
    del.title = "删除";
    del.appendChild(svgIcon("#i-trash"));
    del.addEventListener("click", async () => {
      await rpc("memory/remove", { id: m.id }).catch(() => {});
      toast("已删除记忆");
      void loadMemory();
    });
    row.append(text, del);
    memoryListEl.appendChild(row);
  }
}
async function addMemory() {
  const text = memoryInput.value.trim();
  if (!text) return;
  try {
    await rpc("memory/add", { text });
    memoryInput.value = "";
    syncMemoryAddState();
    toast("已记住");
    void loadMemory();
  } catch (err) {
    toast(`保存失败：${err.message}`);
  }
}

function fmtTime(ts) {
  try {
    return new Date(ts).toLocaleString();
  } catch {
    return "";
  }
}
async function loadSchedules() {
  let list = [];
  try {
    list = (await rpc("schedule/list", {})) || [];
  } catch {
    list = [];
  }
  schListEl.textContent = "";
  if (!list.length) {
    const empty = el("div", "list-empty");
    empty.textContent = "还没有定时任务。";
    schListEl.appendChild(empty);
    return;
  }
  for (const s of list) {
    const row = el("div", "sch-item");
    const top = el("div", "sch-top");
    const name = el("span", "sch-name");
    name.textContent = s.name;
    const badge = el("span", `badge ${s.enabled ? "ok" : "warn"}`);
    badge.textContent = s.enabled ? "启用" : "停用";
    const actions = el("div", "sch-actions");
    const run = el("button", "mini-btn");
    run.type = "button";
    run.textContent = "运行";
    run.addEventListener("click", async () => {
      try {
        const r = await rpc("schedule/run", { id: s.id });
        toast(r?.ok ? `已运行：${String(r.text).slice(0, 40)}` : `失败：${String(r?.text ?? "")}`);
      } catch (err) {
        toast(`执行失败：${err.message}`);
      }
      void loadSchedules();
    });
    const toggle = el("button", "mini-btn");
    toggle.type = "button";
    toggle.textContent = s.enabled ? "停用" : "启用";
    toggle.addEventListener("click", async () => {
      await rpc("schedule/toggle", { id: s.id, enabled: !s.enabled }).catch(() => {});
      void loadSchedules();
    });
    const del = el("button", "mini-btn danger");
    del.type = "button";
    del.textContent = "删除";
    del.addEventListener("click", async () => {
      await rpc("schedule/remove", { id: s.id }).catch(() => {});
      void loadSchedules();
    });
    actions.append(run, toggle, del);
    top.append(name, badge, actions);
    const meta = el("div", "sch-meta");
    meta.textContent = `每 ${s.everyMinutes} 分钟 · 下次 ${fmtTime(s.nextRunAt)}`;
    row.append(top, meta);
    if (s.lastRun) {
      const body = el("div", "sch-body");
      body.textContent = `上次（${fmtTime(s.lastRun.at)}）${s.lastRun.ok ? "" : "失败"}：${String(s.lastRun.text).slice(0, 240)}`;
      row.appendChild(body);
    }
    schListEl.appendChild(row);
  }
}
async function addSchedule() {
  const prompt = schPrompt.value.trim();
  if (!prompt) {
    toast("请填写任务内容");
    return;
  }
  try {
    await rpc("schedule/create", {
      name: schName.value.trim(),
      prompt,
      everyMinutes: Number(schEvery.value) || 60,
    });
    schName.value = "";
    schPrompt.value = "";
    toast("定时任务已创建");
    void loadSchedules();
  } catch (err) {
    toast(`创建失败：${err.message}`);
  }
}

async function loadPlugins() {
  let list = [];
  try {
    list = (await rpc("plugin/list", {})) || [];
  } catch {
    list = [];
  }
  pluginListEl.textContent = "";
  for (const p of list) {
    const row = el("div", "plugin-item");
    const top = el("div", "plugin-top");
    const name = el("span", "plugin-name");
    name.textContent = p.name;
    const badge = el("span", `badge ${p.enabled ? "ok" : ""}`);
    badge.textContent = p.enabled ? "已启用" : "未启用";
    const actions = el("div", "plugin-actions");
    if (p.source === "user") {
      const btn = el("button", "mini-btn");
      btn.type = "button";
      btn.textContent = p.enabled ? "停用" : "启用";
      btn.addEventListener("click", async () => {
        await rpc("plugin/set", { id: p.id, enabled: !p.enabled }).catch(() => {});
        void loadPlugins();
      });
      actions.appendChild(btn);
    }
    top.append(name, badge, actions);
    const desc = el("div", "plugin-desc");
    desc.textContent = `${p.description} · v${p.version}${p.source === "builtin" ? " · 内置" : ""}${p.error ? ` · ${p.error}` : ""}`;
    row.append(top, desc);
    pluginListEl.appendChild(row);
  }
  void probeRuntime();
}
/* ================= 扩展市场（market/*，T05） ================= */
let marketSnapshot = { items: [], source: { kind: "empty" }, stale: false, lastSyncAt: "", errors: [] };

/** 扩展页三 tab 切换（已安装 / 市场 / 来源）。 */
function showExtTab(name) {
  const target = ["installed", "market", "source"].includes(name) ? name : "installed";
  extTabsEl?.querySelectorAll("[data-ext-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.extTab === target);
  });
  document.querySelectorAll("[data-ext-panel]").forEach((p) => {
    p.hidden = p.dataset.extPanel !== target;
  });
  if (target === "market" || target === "source") void loadMarket();
}

/** 拉取市场列表（列表与来源面板共用同一份快照，避免两次请求不一致）。 */
async function loadMarket() {
  if (!marketListEl) return;
  try {
    const query = marketQueryEl?.value.trim();
    marketSnapshot = (await rpc("market/list", query ? { query } : {})) || marketSnapshot;
  } catch (err) {
    marketSnapshot = { items: [], source: { kind: "empty" }, stale: false, lastSyncAt: "", errors: [{ itemId: "#request", code: "request_failed", message: err.message }] };
  }
  renderMarket();
  renderMarketSources();
}

function extTag(text, cls) {
  const tag = el("span", `ext-retag${cls ? ` ${cls}` : ""}`);
  tag.textContent = text;
  return tag;
}

function renderMarket() {
  if (!marketListEl) return;
  marketListEl.textContent = "";
  const { items, errors, source, stale } = marketSnapshot;
  if (!items.length) {
    const empty = el("div", "list-empty");
    if (source?.kind === "empty") {
      empty.textContent = "索引为空：同步 Q 资料库即可看到技能与 MCP，或用下方「本地安装」装本地目录。";
      const quick = el("button", "mini-btn");
      quick.type = "button";
      quick.textContent = "同步 Q 资料库";
      quick.style.marginTop = "8px";
      quick.addEventListener("click", () => {
        if (marketSourceUrlEl) marketSourceUrlEl.value = Q_LIBRARY_URL;
        void marketSync();
      });
      empty.appendChild(quick);
    } else {
      empty.textContent = "没有匹配的扩展。";
    }
    marketListEl.appendChild(empty);
  }
  for (const item of items) {
    const row = el("div", "ext-row");
    const main = el("div", "ext-main");
    const title = el("div", "ext-title");
    const name = el("span");
    name.textContent = item.id;
    title.append(name, extTag(item.type), extTag(`v${item.version || "-"}`));
    if (item.installed) title.append(extTag(item.enabled ? "已启用" : "已安装未启用", item.enabled ? "on" : "warn"));
    if (item.installed && item.installedVersion && item.version && item.installedVersion !== item.version) {
      title.append(extTag("可更新", "warn"));
    }
    const desc = el("div", "ext-desc");
    desc.textContent = item.description || item.name || "";
    main.append(title, desc);
    if (item.error) {
      const err = el("div", "ext-err");
      err.textContent = item.error;
      main.appendChild(err);
    }

    const actions = el("div", "ext-actions");
    if (!item.installed) {
      const install = el("button", "mini-btn");
      install.type = "button";
      install.textContent = "安装";
      install.addEventListener("click", () => void marketInstall({ id: item.id }));
      actions.appendChild(install);
    } else {
      const toggle = el("button", "mini-btn");
      toggle.type = "button";
      toggle.textContent = item.enabled ? "停用" : "启用";
      toggle.addEventListener("click", () => void marketSet(item.id, !item.enabled));
      const remove = el("button", "mini-btn");
      remove.type = "button";
      remove.textContent = "卸载";
      remove.addEventListener("click", () => void marketRemove(item.id));
      actions.append(toggle, remove);
    }
    row.append(main, actions);
    marketListEl.appendChild(row);
  }
  for (const e of errors || []) {
    const row = el("div", "ext-row");
    const main = el("div", "ext-main");
    const title = el("div", "ext-title");
    title.append(extTag("索引问题", "warn"));
    const desc = el("div", "ext-desc");
    desc.textContent = `${e.itemId}: ${e.code} · ${e.message}`;
    main.append(title, desc);
    row.appendChild(main);
    marketListEl.appendChild(row);
  }
  if (marketHintEl) {
    marketHintEl.textContent = `来源 ${source?.kind || "empty"}${source?.path ? ` (${source.path})` : ""}${stale ? " · 索引可能过期" : ""}`;
  }
}

/** 来源 tab：如实展示 RPC 报告的索引来源 + 约定路径（不猜绝对路径）。 */
function renderMarketSources() {
  if (!marketSourcesEl || !sourcePathsEl) return;
  const { source, stale, lastSyncAt } = marketSnapshot;
  marketSourcesEl.textContent = "";
  const rows = [
    ["当前生效来源", `${source?.kind || "empty"}${source?.path ? ` · ${source.path}` : ""}`],
    ["优先级", "工作区 .q/market.json > 数据目录 market/index.json > 空"],
    ["最近同步", lastSyncAt || "（未同步）"],
    ["新鲜度", stale ? "可能过期（已降级使用缓存）" : "正常"],
  ];
  for (const [label, value] of rows) {
    const row = el("div", "ext-row");
    const main = el("div", "ext-main");
    const title = el("div", "ext-title");
    title.textContent = label;
    const desc = el("div", "ext-desc");
    desc.textContent = value;
    main.append(title, desc);
    row.appendChild(main);
    marketSourcesEl.appendChild(row);
  }

  sourcePathsEl.textContent = "";
  const paths = [
    ["已安装扩展", "数据目录 / market/items/<id>/"],
    ["启停事实源", "数据目录 / market/installed.json"],
    ["数据目录技能", "数据目录 / skills/<id>/SKILL.md"],
    ["工作区技能", "工作区 / .q/skills/<id>/SKILL.md（优先）"],
    ["计划文件", "工作区 / .q/plan.json（与 update_plan 共用）"],
  ];
  for (const [label, value] of paths) {
    const row = el("div", "ext-row");
    const main = el("div", "ext-main");
    const title = el("div", "ext-title");
    title.textContent = label;
    const desc = el("div", "ext-desc");
    desc.textContent = value;
    main.append(title, desc);
    row.appendChild(main);
    sourcePathsEl.appendChild(row);
  }
}

async function marketInstall(params) {
  if (marketHintEl) marketHintEl.textContent = "安装中…";
  try {
    const res = await rpc("market/install", params);
    if (!res?.ok) throw new Error(`${res?.error?.code || "install_failed"}：${res?.error?.message || ""}`);
    toast(`已安装 ${res.item?.id || ""}（未启用）`);
    if (res.requiresNewSession) toast("运行时已重连，请开启新会话以使用新扩展");
  } catch (err) {
    toast(`安装失败：${err.message}`);
    if (marketHintEl) marketHintEl.textContent = `安装失败：${err.message}`;
    return;
  }
  void loadMarket();
  void loadPlugins();
}

async function marketSet(id, enabled) {
  try {
    const res = await rpc("market/set", { id, enabled });
    if (!res?.ok) throw new Error(`${res?.error?.code || "set_failed"}：${res?.error?.message || ""}`);
    toast(`${enabled ? "已启用" : "已停用"} ${id}`);
  } catch (err) {
    toast(`操作失败：${err.message}`);
    return;
  }
  void loadMarket();
  void loadPlugins();
  void loadMcp();
}

async function marketRemove(id) {
  try {
    const res = await rpc("market/remove", { id });
    if (!res?.ok) throw new Error(`${res?.error?.code || "remove_failed"}：${res?.error?.message || ""}`);
    toast(`已卸载 ${id}`);
  } catch (err) {
    toast(`卸载失败：${err.message}`);
    return;
  }
  void loadMarket();
  void loadPlugins();
}

async function marketSync() {
  const url = marketSourceUrlEl?.value.trim() || "";
  if (marketSourceHintEl) marketSourceHintEl.textContent = "同步中…";
  try {
    const res = await rpc("market/sync", url ? { url } : {});
    if (!res?.ok) throw new Error(`${res?.error?.code || "sync_failed"}：${res?.error?.message || ""}`);
    if (url) {
      try {
        localStorage.setItem(MARKET_SOURCE_KEY, url);
      } catch {
        /* 忽略存储不可用 */
      }
    }
    if (marketSourceHintEl) {
      marketSourceHintEl.textContent = `已同步 ${res.imported ?? 0} 条 · ${new Date().toLocaleTimeString()}`;
    }
    toast(`资料库已同步（${res.imported ?? 0} 条）`);
  } catch (err) {
    if (marketSourceHintEl) marketSourceHintEl.textContent = `同步失败：${err.message}`;
    toast(`同步失败：${err.message}`);
  }
  void loadMarket();
}

async function marketValidateDir() {
  const target = marketPathEl?.value.trim();
  if (!target) {
    if (marketHintEl) marketHintEl.textContent = "先填写要校验的本地目录。";
    return;
  }
  try {
    const res = await rpc("market/validate", { path: target });
    const summary = `校验结果：ok=${res?.ok} items=${res?.items?.length ?? 0} errors=${res?.errors?.length ?? 0}`;
    if (marketHintEl) marketHintEl.textContent = summary;
    toast(summary);
  } catch (err) {
    toast(`校验失败：${err.message}`);
  }
}

async function probeRuntime() {
  const dshStatus = $("dshStatus");
  if (!dshStatus) return;
  try {
    const r = await api.probeDsh?.();
    if (!r || !r.installed) {
      dshStatus.textContent = "未安装（可选）";
      return;
    }
    dshStatus.textContent = `已安装${r.version ? " · " + r.version : ""}`;
  } catch {
    dshStatus.textContent = "检测失败";
  }
}

/* ---------- 快捷键设置 ---------- */
function comboOf(e) {
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  let key = e.key;
  if (key === "Escape") key = "Esc";
  else if (key === " ") key = "Space";
  else if (key === "ArrowUp") key = "Up";
  else if (key === "ArrowDown") key = "Down";
  else if (key === "ArrowLeft") key = "Left";
  else if (key === "ArrowRight") key = "Right";
  else if (key.length === 1) key = key.toUpperCase();
  if (["Control", "Meta", "Alt", "Shift"].includes(key)) return parts.join("+");
  parts.push(key);
  return parts.join("+");
}
function renderShortcutSettings() {
  if (!shortcutListEl) return;
  shortcutListEl.textContent = "";
  for (const action of SHORTCUT_ACTIONS) {
    const row = el("div", "shortcut-row");
    const label = el("span", "sc-label");
    label.textContent = action.label;
    const btn = el("button", "sc-btn");
    btn.type = "button";
    const recording = state.recordingShortcut === action.id;
    btn.classList.toggle("recording", recording);
    btn.textContent = recording ? "按下新组合…" : state.shortcuts[action.id] || "未设置";
    btn.addEventListener("click", () => {
      state.recordingShortcut = recording ? "" : action.id;
      renderShortcutSettings();
    });
    row.append(label, btn);
    shortcutListEl.appendChild(row);
  }
}
function resetShortcuts() {
  state.shortcuts = Object.fromEntries(SHORTCUT_ACTIONS.map((a) => [a.id, a.def]));
  write(LS.shortcuts, JSON.stringify(state.shortcuts));
  state.recordingShortcut = "";
  renderShortcutSettings();
  toast("已恢复默认快捷键");
}

/* ---------- MCP 管理 ---------- */
async function loadMcp() {
  if (!mcpListEl) return;
  let list = [];
  try {
    list = (await rpc("mcp/list", {})) || [];
  } catch {
    list = [];
  }
  mcpListEl.textContent = "";
  if (!list.length) {
    const empty = el("div", "list-empty");
    empty.textContent = "还没有 MCP server。填写下方表单即可接入。";
    mcpListEl.appendChild(empty);
    return;
  }
  for (const s of list) {
    const row = el("div", "plugin-item mcp-item");
    const top = el("div", "plugin-top");
    const name = el("span", "plugin-name");
    name.textContent = s.name;
    const badge = el("span", `badge ${s.connected ? "ok" : "warn"}`);
    badge.textContent = s.connected ? `已连接 · ${s.toolCount} 工具` : "未连接";
    const actions = el("div", "plugin-actions");
    const test = el("button", "mini-btn");
    test.type = "button";
    test.textContent = "测试";
    test.addEventListener("click", async () => {
      toast("正在测试连接…");
      try {
        const r = await rpc("mcp/test", { name: s.name });
        toast(r?.ok ? `连接成功：${(r.tools || []).length} 个工具` : `连接失败：${r?.error || "未知错误"}`);
      } catch (err) {
        toast(`测试失败：${err.message}`);
      }
    });
    const del = el("button", "mini-btn danger");
    del.type = "button";
    del.textContent = "移除";
    del.addEventListener("click", async () => {
      await rpc("mcp/remove", { name: s.name }).catch(() => {});
      toast("已移除 MCP server");
      void loadMcp();
    });
    actions.append(test, del);
    top.append(name, badge, actions);
    const cmd = el("div", "mcp-cmd");
    cmd.textContent = `${s.command} ${(s.args || []).join(" ")}`.trim() + (s.error && !s.connected ? ` · ${s.error}` : "");
    row.append(top, cmd);
    mcpListEl.appendChild(row);
  }
}
async function addMcp() {
  const name = $("mcpName").value.trim();
  const command = $("mcpCommand").value.trim();
  const rawArgs = $("mcpArgs").value.trim();
  if (!name || !command) {
    toast("请填写名称与命令");
    return;
  }
  try {
    const r = await rpc("mcp/add", { name, command, args: rawArgs ? rawArgs.split(/\s+/) : [] });
    toast(r?.ok ? `已连接 ${name}` : `已保存，但连接失败：${r?.error || "未知错误"}`);
    $("mcpName").value = "";
    $("mcpCommand").value = "";
    $("mcpArgs").value = "";
    void loadMcp();
  } catch (err) {
    toast(`添加失败：${err.message}`);
  }
}

/* ---------- 桌面设置 / 版本 ---------- */
async function loadAppSettings() {
  try {
    state.appSettings = (await api.getAppSettings?.()) || state.appSettings;
  } catch {
    /* 保留默认值 */
  }
  const s = state.appSettings || {};
  if (optAutoLaunch) optAutoLaunch.checked = !!s.autoLaunch;
  if (optMinimizeToTray) optMinimizeToTray.checked = !!s.minimizeToTray;
  const zoom = [90, 100, 110, 125].includes(Number(s.zoom)) ? Number(s.zoom) : 100;
  if (optZoom) optZoom.value = String(zoom);
  if (optNotifyDone) optNotifyDone.checked = !!s.notifyDone;
  if (optNotifyBackground) {
    optNotifyBackground.checked = s.notifyBackground !== false;
    optNotifyBackground.disabled = !s.notifyDone;
  }
  // 启动时把持久化的缩放真正应用一次（主进程也会在 loadFile 后应用，双保险）。
  void api.setZoom?.(zoom);
}
async function saveAppSetting(patch) {
  state.appSettings = { ...state.appSettings, ...patch };
  try {
    const saved = await api.saveAppSettings?.(state.appSettings);
    if (saved) state.appSettings = saved;
  } catch {
    /* 保存失败时静默降级 */
  }
}
/** 数据页：本地对话数量与大致占用（localStorage 的粗略字节数）。 */
function renderDataUsage() {
  if (!dataUsageEl) return;
  let bytes = 0;
  try {
    bytes = new Blob([JSON.stringify(state.convs)]).size;
  } catch {
    bytes = JSON.stringify(state.convs).length;
  }
  const kb = Math.max(1, Math.round(bytes / 1024));
  dataUsageEl.textContent = `${state.convs.length} 个对话 · 约 ${kb} KB`;
  if (typeof window.__refreshUsageDashboard === "function") {
    void window.__refreshUsageDashboard();
  }
}
async function loadAppInfo() {
  try {
    const info = await api.getAppInfo?.();
    if (!info) return;
    const versionEl = $("appVersion");
    if (versionEl) versionEl.textContent = info.version;
    const electronEl = $("appElectron");
    if (electronEl) electronEl.textContent = info.electron;
  } catch {
    /* 忽略 */
  }
}
/* ---------- 提示词来源 / 版本（薄桥接内核 prompt/get、prompt/refresh） ---------- */
function promptSourceLabel(source) {
  return { server: "服务端下发", cache: "本地缓存", embedded: "内嵌" }[source] || String(source || "未知");
}
function renderPromptInfo(r) {
  if (!r) return;
  if (promptVersionEl) {
    promptVersionEl.textContent = translateString(`来源：${promptSourceLabel(r.source)} · 版本：${r.version || "—"}`);
  }
}
async function loadPromptInfo() {
  try {
    renderPromptInfo(await api.getPromptInfo?.());
  } catch {
    /* 内核未就绪时保留占位，不打断设置页 */
  }
}
async function refreshPrompt() {
  if (!promptStatusEl) return;
  promptStatusEl.textContent = "刷新中…";
  try {
    const r = await api.refreshPrompt?.();
    if (!r) {
      promptStatusEl.textContent = "检查失败";
      return;
    }
    renderPromptInfo(r);
    promptStatusEl.textContent = translateString(
      `已刷新：来源 ${promptSourceLabel(r.source)} · 版本 ${r.version || "—"}`,
    );
  } catch (err) {
    promptStatusEl.textContent = translateString(`刷新失败：${(err && err.message) || "检查失败"}`);
  }
}

async function checkUpdate() {
  if (!updateStatusEl) return;
  updateStatusEl.textContent = "检查中…";
  try {
    const r = await api.checkUpdate?.();
    if (!r) {
      updateStatusEl.textContent = "检查失败";
      return;
    }
    if (r.hasUpdate) {
      updateStatusEl.textContent = translateString(`发现新版本 ${r.latest}`);
      if (r.url) api.openExternal(r.url);
    } else if (r.offline) {
      // 没有本地更新清单时不能断言"已是最新"，明确标注离线语义。
      updateStatusEl.textContent = translateString(`离线状态下无法检查更新，当前显示的是本地版本（${r.current}）`);
    } else {
      updateStatusEl.textContent = translateString(`已是最新版本（${r.current}）`);
    }
  } catch {
    updateStatusEl.textContent = "检查失败";
  }
}

/* ---------- 工作区与导出 ---------- */
function baseName(p) {
  return String(p || "").split(/[\\/]/).filter(Boolean).pop() || String(p || "");
}
function applyWorkspace() {
  const label = $("wsLabel");
  const btn = $("wsBtn");
  if (!label || !btn) return;
  if (state.workspace) {
    label.textContent = baseName(state.workspace);
    btn.title = state.workspace;
  } else {
    // 仿 Claude：「本机」表示当前没有绑定文件夹。
    label.textContent = "本机";
    btn.title = "选择工作文件夹";
  }
}
async function chooseWorkspace() {
  try {
    const r = await api.pickWorkspace?.();
    if (r?.path) {
      state.workspace = r.path;
      write(LS.workspace, r.path);
      applyWorkspace();
      toast(`工作区：${baseName(r.path)}`);
    }
  } catch (err) {
    toast(`选择失败：${err.message}`);
  }
}
async function exportMarkdown() {
  if (!activeConv || !activeConv.items.length) {
    toast("当前没有可导出的对话");
    return;
  }
  const lines = [`# ${activeConv.title}`, ""];
  for (const item of activeConv.items) {
    if (item.type === "user") lines.push(`**用户**\n\n${item.text}\n`);
    else if (item.type === "assistant" && item.text) lines.push(`**Q**\n\n${item.text}\n`);
    else if (item.type === "summary") lines.push(`> ${item.text}\n`);
    else if (item.type === "tool") lines.push(`> 工具调用：${item.name} \`${JSON.stringify(item.args)}\`\n`);
    else if (item.type === "result") {
      const body = String(item.content ?? "").replace(/\n/g, "\n> ");
      lines.push(`> 工具结果（${item.name}）：\n>\n> ${body}\n`);
    }
  }
  const safe = activeConv.title.replace(/[\\/:*?"<>|]/g, "_").slice(0, 40) || "Q-对话";
  try {
    const r = await api.exportFile?.({ defaultName: `${safe}.md`, content: lines.join("\n") });
    if (r?.saved) toast("已导出对话");
  } catch (err) {
    toast(`导出失败：${err.message}`);
  }
}

/* ---------- 命令面板 ---------- */
const PALETTE_ACTIONS = [
  { id: "new", label: "新对话", icon: "#i-plus", run: () => newChat() },
  { id: "settings", label: "打开设置", icon: "#i-gear", run: () => openSettings() },
  { id: "memory", label: "长期记忆", icon: "#i-spark", run: () => openSettings("memory") },
  { id: "automation", label: "自动化 / 定时任务", icon: "#i-branch", run: () => openSettings("automation") },
  { id: "plugins", label: "扩展 / 插件", icon: "#i-cube", run: () => openSettings("plugins") },
  { id: "mcp", label: "MCP 服务器", icon: "#i-cube", run: () => openSettings("plugins") },
  { id: "shortcutSettings", label: "快捷键设置", icon: "#i-edit", run: () => openSettings("shortcuts") },
  { id: "pin", label: "置顶 / 取消置顶当前对话", icon: "#i-pin", run: () => activeConv && togglePin(activeConv.id) },
  { id: "lang", label: "切换语言", icon: "#i-globe", run: () => openLang() },
  { id: "theme", label: "切换深色 / 浅色", icon: "#i-moon", run: () => setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark") },
  { id: "compress", label: "压缩当前上下文", icon: "#i-cube", run: () => void compressActive() },
  { id: "archive", label: "归档 / 取消归档当前对话", icon: "#i-file", run: () => toggleArchive() },
  { id: "showArchived", label: "显示 / 隐藏已归档对话", icon: "#i-panel", run: () => toggleShowArchived() },
  { id: "workspace", label: "选择工作文件夹", icon: "#i-folder", run: () => void chooseWorkspace() },
  { id: "export", label: "导出当前对话（Markdown）", icon: "#i-file", run: () => void exportMarkdown() },
  { id: "changelog", label: "查看更新日志", icon: "#i-file", run: () => openChangelog() },
  { id: "shortcuts", label: "键盘快捷键", icon: "#i-info", run: () => openShortcuts() },
];
let paletteIndex = 0;
let paletteNodes = [];
function openPalette() {
  paletteModal.hidden = false;
  paletteInput.value = "";
  buildPalette("");
  setTimeout(() => paletteInput.focus(), 0);
}
function closePalette() {
  paletteModal.hidden = true;
}
function buildPalette(query) {
  paletteList.textContent = "";
  paletteNodes = [];
  const q = query.trim().toLowerCase();
  const acts = PALETTE_ACTIONS.filter((a) => !q || a.label.toLowerCase().includes(q));
  const convs = state.convs
    .filter((c) => !q || c.title.toLowerCase().includes(q))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 8);
  if (acts.length) {
    const g = el("div", "palette-group");
    g.textContent = "命令";
    paletteList.appendChild(g);
  }
  for (const a of acts) {
    const b = el("button", "palette-item");
    b.type = "button";
    b.append(svgIcon(a.icon));
    const s = el("span");
    s.textContent = a.label;
    b.appendChild(s);
    b.addEventListener("click", () => {
      closePalette();
      a.run();
    });
    paletteList.appendChild(b);
    paletteNodes.push(b);
  }
  const savedModels = loadSavedModels().filter((m) => !q || m.model.toLowerCase().includes(q));
  if (savedModels.length) {
    const g = el("div", "palette-group");
    g.textContent = "切换模型";
    paletteList.appendChild(g);
    for (const m of savedModels.slice(0, 6)) {
      const b = el("button", "palette-item");
      b.type = "button";
      b.append(svgIcon("#i-spark"));
      const s = el("span");
      s.textContent = m.model;
      const sub = el("span", "p-sub");
      sub.textContent = state.providerConfig?.model === m.model ? "当前" : m.kind || "";
      b.append(s, sub);
      b.addEventListener("click", () => {
        closePalette();
        void switchSavedModel(m);
      });
      paletteList.appendChild(b);
      paletteNodes.push(b);
    }
  }
  if (convs.length) {
    const g = el("div", "palette-group");
    g.textContent = "对话";
    paletteList.appendChild(g);
    for (const c of convs) {
      const b = el("button", "palette-item");
      b.type = "button";
      b.append(svgIcon("#i-file"));
      const s = el("span");
      s.textContent = c.title;
      const sub = el("span", "p-sub");
      sub.textContent = c.archived ? "已归档" : "";
      b.append(s, sub);
      b.addEventListener("click", () => {
        closePalette();
        selectConversation(c.id);
      });
      paletteList.appendChild(b);
      paletteNodes.push(b);
    }
  }
  const msgHits = [];
  if (q) {
    for (const c of state.convs) {
      for (const item of c.items || []) {
        const t = item.type === "user" || item.type === "assistant" ? String(item.text || "") : "";
        const pos = t.toLowerCase().indexOf(q);
        if (pos !== -1) {
          msgHits.push({ conv: c, snippet: t.slice(Math.max(0, pos - 16), pos + 48) });
          break;
        }
      }
      if (msgHits.length >= 6) break;
    }
  }
  if (msgHits.length) {
    const g = el("div", "palette-group");
    g.textContent = "消息";
    paletteList.appendChild(g);
    for (const hit of msgHits) {
      const b = el("button", "palette-item");
      b.type = "button";
      b.append(svgIcon("#i-file"));
      const s = el("span");
      s.textContent = hit.conv.title;
      const sub = el("span", "p-sub");
      sub.textContent = hit.snippet;
      b.append(s, sub);
      b.addEventListener("click", () => {
        closePalette();
        selectConversation(hit.conv.id);
      });
      paletteList.appendChild(b);
      paletteNodes.push(b);
    }
  }
  if (!paletteNodes.length) {
    const empty = el("div", "palette-empty");
    empty.textContent = "没有匹配结果";
    paletteList.appendChild(empty);
  }
  paletteIndex = 0;
  highlightPalette();
}
function highlightPalette() {
  paletteNodes.forEach((b, i) => b.classList.toggle("active", i === paletteIndex));
  paletteNodes[paletteIndex]?.scrollIntoView({ block: "nearest" });
}

/* ---------- 斜杠命令 ---------- */
const SLASH_HELP = [
  "/status — 内核 / 模型 / 记忆 / 定时任务状态",
  "/compress — 压缩当前对话上下文",
  "/remember <内容> — 写入长期记忆",
  "/permissions auto|ask|deny — 切换审批策略",
  "/thinking on|off — 深度思考",
  "/clear — 清空当前对话",
  "/archive — 归档 / 取消归档当前对话",
  "/settings [memory|automation|plugins|shortcuts] — 打开设置",
  "/review [目标] — 架构耦合、性能瓶颈与边界安全评审",
  "/fix [问题] — 定位根因 → 最小修复 → 运行校验闭环",
  "/report [主题] — 生成结构化工作总结/周报",
  "/help — 显示本帮助",
].join("\n");

async function handleSlash(raw) {
  const body = raw.slice(1);
  const space = body.search(/\s/);
  const cmd = (space === -1 ? body : body.slice(0, space)).toLowerCase();
  const arg = space === -1 ? "" : body.slice(space + 1).trim();
  switch (cmd) {
    case "help":
      addNotice(`可用命令：\n${SLASH_HELP}`);
      break;
    case "status": {
      const s = await rpc("status/get", {}).catch(() => null);
      const turns = activeConv ? activeConv.items.filter((i) => i.type === "user").length : 0;
      addNotice(
        s
          ? `内核：${s.provider} · 模型：${s.model}\n当前对话：${turns} 轮 · 记忆 ${s.memoryCount} 条 · 定时任务 ${s.scheduleCount} 个 · 工具 ${s.tools.length} 个`
          : "内核状态不可用",
      );
      break;
    }
    case "compress":
      await compressActive();
      break;
    case "remember":
      if (!arg) {
        addNotice("用法：/remember 要记住的内容");
        break;
      }
      try {
        await rpc("memory/add", { text: arg });
        toast("已记住");
      } catch (err) {
        toast(`保存失败：${err.message}`);
      }
      break;
    case "permissions": {
      const v = arg.toLowerCase();
      if (!["auto", "ask", "deny"].includes(v)) {
        addNotice("用法：/permissions auto|ask|deny");
        break;
      }
      state.approval = v;
      write(LS.approval, v);
      syncSettings();
      renderApprovalChip();
      toast(`审批策略：${v}`);
      break;
    }
    case "thinking": {
      const v = arg.toLowerCase();
      state.deep = v ? v === "on" : !state.deep;
      write(LS.deep, state.deep ? "1" : "0");
      deepToggle.classList.toggle("on", state.deep);
      toast(state.deep ? "已开启深度思考" : "已关闭深度思考");
      break;
    }
    case "clear":
      if (!activeConv) {
        toast("当前没有对话");
        break;
      }
      activeConv.items = [];
      clearChat();
      refreshEmpty();
      saveNow();
      updateHeader();
      updateContextMeter();
      toast("已清空当前对话");
      break;
    case "archive":
      toggleArchive();
      break;
    case "settings":
      openSettings(arg || "general");
      break;
    case "memory":
      openSettings("memory");
      break;
    case "schedule":
      openSettings("automation");
      break;
    case "plugins":
      openSettings("plugins");
      break;
    case "review":
    case "fix":
    case "report": {
      const target = arg || "当前工作区核心改动";
      const prompts = {
        review: `请对「${target}」做全面评审：\n1. 架构耦合与潜在 Bug\n2. 性能瓶颈与内存隐患\n3. 边界安全与异常处理\n请先只读检查相关文件再给出可执行改进清单。`,
        fix: `请排查并修复「${target}」：\n1. 定位精确根因\n2. 给出最小化安全改动\n3. 运行对应类型检查或测试验证通过。`,
        report: `请基于「${target}」整理一份结构化工作总结/周报：\n- 本周核心交付与量化结果\n- 关键技术决策与风险\n- 下一步推进计划`,
      };
      inputEl.value = prompts[cmd];
      autoGrow();
      updateCharCount();
      updateSendState();
      inputEl.focus();
      return;
    }
    default:
      addNotice(`未知命令：/${cmd}\n${SLASH_HELP}`);
  }
  inputEl.value = "";
  inputEl.style.height = "auto";
  updateCharCount();
  clearDraftFor(draftKey());
  updateSendState();
  inputEl.focus();
}

/* ---------- 上下文压缩 / 归档 ---------- */
async function compressActive() {
  if (!activeConv) {
    toast("当前没有对话");
    return;
  }
  const msgs = collectCompressMsgs();
  if (msgs.length <= 6) {
    toast("上下文还较短，无需压缩");
    return;
  }
  try {
    const res = await rpc("context/compress", { messages: msgs, keep: 6 });
    applyCompression(res, msgs);
    toast(`已压缩 ${res.originalChars} → ${res.summaryChars} 字符`);
  } catch (err) {
    toast(`压缩失败：${err.message}`);
  }
}
function toggleArchive() {
  if (!activeConv) {
    toast("当前没有对话");
    return;
  }
  activeConv.archived = !activeConv.archived;
  activeConv.updatedAt = Date.now();
  saveNow();
  renderConvList();
  toast(activeConv.archived ? "已归档，可在命令面板中搜索" : "已取消归档");
}
function toggleShowArchived() {
  state.showArchived = !state.showArchived;
  renderConvList();
  toast(state.showArchived ? "显示已归档对话" : "隐藏已归档对话");
}

/* ================= 启动 ================= */
function setConn(ok) {
  connDot.classList.toggle("ok", ok);
  connEl.textContent = ok ? "内核已连接" : "内核未连接";
}

// 内核崩溃恢复：主进程自动重启后，清空失效会话并重新握手。
api.onKernelEvent?.((payload) => {
  if (payload?.type === "restarting") {
    sessionId = null;
    runtimeSessions.clear();
    setConn(false);
    toast("内核中断，正在自动恢复…");
    setTimeout(() => {
      rpc("debug/schema")
        .then(() => setConn(true))
        .catch(() => {});
    }, 1500);
  } else if (payload?.type === "fatal") {
    setConn(false);
    addNotice("内核多次异常退出，请重启应用或查看日志。");
  }
});

/* 渲染层兜底：未捕获异常给出可见提示，避免界面静默失效。 */
let lastUiErrorAt = 0;
function reportUiError(err) {
  const msg = typeof err === "string" ? err : err?.message || String(err || "未知错误");
  const now = Date.now();
  if (now - lastUiErrorAt < 4000) return;
  lastUiErrorAt = now;
  console.error("[ui]", err);
  toast(`界面异常：${msg.slice(0, 80)}`);
}
window.addEventListener("error", (e) => reportUiError(e.error || e.message));
window.addEventListener("unhandledrejection", (e) => reportUiError(e.reason));

// 退出或切到后台前立即落盘，避免最后一条消息/草稿丢失。
window.addEventListener("beforeunload", () => {
  saveNow();
  saveDraftNow();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    saveNow();
    saveDraftNow();
  }
});

function init() {
  applySidebar();
  applyTheme();
  applyDisplay();
  applyLang();
  updateModelUI();
  buildSettings();
  syncSettings();
  if (optAutoCompress) optAutoCompress.value = String(state.autoCompress);
  renderShortcutSettings();
  updateContextMeter();
  void loadProviderConfig();
  void loadAppSettings();
  void loadAppInfo();
  applyWorkspace();
  void api.getWorkspace?.()
    .then((r) => {
      if (r?.path && !state.workspace) {
        state.workspace = r.path;
        write(LS.workspace, r.path);
        applyWorkspace();
      }
    })
    .catch(() => {});
  deepToggle.classList.toggle("on", state.deep);
  renderFileChips();
  updateSendState();
  renderApprovalChip();
  applyWorkspace();
  renderConvList();
  renderDataUsage();
  if (activeConv) {
    replay(activeConv);
    updateHeader();
  } else {
    refreshEmpty();
    updateHeader();
  }
  restoreDraft();
  inputEl.focus();

  rpc("debug/schema")
    .then(() => setConn(true))
    .catch(() => setConn(false));
}

init();

// 演示自检：以 #demo 启动时自动发一条消息，验证 UI → 内核 → 工具 → 结果全链路。
if (location.hash === "#demo") {
  inputEl.value = "用 echo 工具回显：UI 连通性测试";
  autoGrow();
  updateCharCount();
  void send();
}

/* ============ v1.0 Phase 1：隐私锁 / Checkpoint 时光倒流 / Quick Bar 接续 ============ */
(() => {
  const privacyBtn = $("privacyBtn");
  const privacyLabel = $("privacyLabel");
  const cpModal = $("cpModal");
  const cpSummary = $("cpSummary");
  const cpDiffBox = $("cpDiffBox");
  const cpRestoreOnlyBtn = $("cpRestoreOnlyBtn");
  const cpRestoreAllBtn = $("cpRestoreAllBtn");
  const closeCpModal = $("closeCpModal");
  let localOnlyState = false;
  let activeCp = null;

  function renderPrivacyBtn() {
    if (!privacyBtn) return;
    privacyBtn.classList.toggle("active", localOnlyState);
    privacyBtn.setAttribute("aria-pressed", String(localOnlyState));
    if (privacyLabel) privacyLabel.textContent = localOnlyState ? "本地锁·开" : "本地锁";
  }

  privacyBtn?.addEventListener("click", async () => {
    try {
      const res = await rpc("privacy/set", { localOnly: !localOnlyState });
      localOnlyState = Boolean(res?.localOnly);
      renderPrivacyBtn();
      toast(localOnlyState ? "Local-Only 隐私锁已开启：外网模型与联网搜索已阻断" : "已关闭 Local-Only 隐私锁");
    } catch (err) {
      toast(`切换隐私锁失败：${err.message}`);
    }
  });

  rpc("privacy/get", {})
    .then((res) => {
      localOnlyState = Boolean(res?.localOnly);
      renderPrivacyBtn();
    })
    .catch(() => {});

  window.attachCheckpointPill = function attachCheckpointPill(cp) {
    if (!cp || !chatEl) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cp-pill";
    const n = Array.isArray(cp.files) ? cp.files.length : 0;
    btn.textContent = `↺ 检查点 ${cp.checkpointId} · ${n} 文件 · 预览/回滚`;
    btn.addEventListener("click", () => void openCheckpointModal(cp));
    chatEl.appendChild(btn);
    chatEl.scrollTop = chatEl.scrollHeight;
  };

  async function openCheckpointModal(cp) {
    if (!cpModal) return;
    activeCp = cp;
    cpModal.hidden = false;
    cpSummary.textContent = `检查点 ${cp.checkpointId}（涉及 ${(cp.files || []).length} 个文件）`;
    cpDiffBox.textContent = "正在计算文件差异…";
    try {
      const diffRes = await rpc("checkpoint/diff", { checkpointId: cp.checkpointId });
      const files = diffRes?.files || [];
      if (!files.length) {
        cpDiffBox.textContent = "暂无可回滚差异。";
        return;
      }
      cpDiffBox.textContent = files
        .map((f) => `[${f.status}] ${f.path} (+${f.added} / -${f.removed})\n${f.preview || "(无行差异)"}`)
        .join("\n\n");
    } catch (err) {
      cpDiffBox.textContent = `获取差异失败：${err.message}`;
    }
  }

  async function doRestore(refillPrompt) {
    if (!activeCp) return;
    try {
      const res = await rpc("checkpoint/restore", { checkpointId: activeCp.checkpointId });
      cpModal.hidden = true;
      if (refillPrompt && res?.prompt && inputEl) {
        inputEl.value = res.prompt;
        autoGrow();
        updateCharCount();
        inputEl.focus();
      }
      toast(`已回滚至 ${activeCp.checkpointId}（可再恢复 Redo: ${res?.redoCheckpointId || "-"}）`);
    } catch (err) {
      toast(`回滚失败：${err.message}`);
    }
  }

  cpRestoreOnlyBtn?.addEventListener("click", () => void doRestore(false));
  cpRestoreAllBtn?.addEventListener("click", () => void doRestore(true));
  closeCpModal?.addEventListener("click", () => {
    if (cpModal) cpModal.hidden = true;
  });
  cpModal?.addEventListener("click", (e) => {
    if (e.target === cpModal) cpModal.hidden = true;
  });

  window.fusion?.onQuickBarPromoted?.((payload) => {
    const prompt = typeof payload?.prompt === "string" ? payload.prompt.trim() : "";
    if (!prompt || !inputEl) return;
    inputEl.value = prompt;
    autoGrow();
    updateCharCount();
    inputEl.focus();
    toast("已从 Quick Bar 展开至主工作台");
  });
})();

/* ============ v1.0 Phase 1：@ 上下文选择器 & Artifact 沙箱实时预览 ============ */
(() => {
  const atMenu = $("atMenu");
  const sidePanel = $("sidePanel");
  const spTitle = $("spTitle");
  const spBody = $("spBody");
  let atItems = [];
  let atIndex = 0;
  let atRange = null;
  let cachedFiles = null;

  async function getWorkspaceFiles() {
    if (cachedFiles) return cachedFiles;
    try {
      const list = await window.fusion?.listWorkspace?.();
      if (Array.isArray(list)) {
        cachedFiles = list
          .map((item) => (typeof item === "string" ? item : item?.path || item?.name || ""))
          .filter(Boolean)
          .slice(0, 80);
        return cachedFiles;
      }
    } catch {}
    return [];
  }

  function closeAtMenu() {
    if (atMenu) atMenu.hidden = true;
    atItems = [];
    atRange = null;
  }

  function renderAtMenu() {
    if (!atMenu) return;
    atMenu.textContent = "";
    if (!atItems.length) {
      atMenu.hidden = true;
      return;
    }
    atItems.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `at-item${idx === atIndex ? " active" : ""}`;
      btn.setAttribute("role", "option");
      const label = document.createElement("span");
      label.textContent = item.label;
      const tag = document.createElement("span");
      tag.className = "at-tag";
      tag.textContent = item.tag;
      btn.append(label, tag);
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        applyAtItem(item);
      });
      atMenu.appendChild(btn);
    });
    atMenu.hidden = false;
  }

  function applyAtItem(item) {
    if (!inputEl || !atRange) return;
    const val = inputEl.value;
    const before = val.slice(0, atRange.start);
    const after = val.slice(atRange.end);
    const insert = `${item.insert} `;
    inputEl.value = before + insert + after;
    const pos = before.length + insert.length;
    inputEl.setSelectionRange(pos, pos);
    autoGrow();
    updateCharCount();
    closeAtMenu();
    inputEl.focus();
  }

  inputEl?.addEventListener("input", async () => {
    const pos = inputEl.selectionStart ?? inputEl.value.length;
    const textBefore = inputEl.value.slice(0, pos);
    const m = /(?:^|\s)@([^\s@]*)$/.exec(textBefore);
    if (!m) {
      closeAtMenu();
      return;
    }
    const q = (m[1] || "").toLowerCase();
    const start = pos - m[1].length - 1;
    atRange = { start, end: pos };
    const builtins = [
      { label: "@kb", tag: "本地知识库混合检索", insert: "@kb" },
      { label: "@git-diff", tag: "当前工作区 Git 变更", insert: "@git-diff" },
      { label: "@memory", tag: "检索长期记忆", insert: "@memory" },
      { label: "@folder", tag: "工作区目录结构", insert: "@folder" },
    ];
    const files = (await getWorkspaceFiles()).map((f) => ({
      label: `@${f}`,
      tag: "文件",
      insert: `@${f}`,
    }));
    atItems = [...builtins, ...files].filter((it) => it.label.toLowerCase().includes(q)).slice(0, 12);
    atIndex = 0;
    renderAtMenu();
  });

  inputEl?.addEventListener("keydown", (e) => {
    if (!atMenu || atMenu.hidden || !atItems.length) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      atIndex = (atIndex + 1) % atItems.length;
      renderAtMenu();
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      atIndex = (atIndex - 1 + atItems.length) % atItems.length;
      renderAtMenu();
    } else if (e.key === "Enter" || e.key === "Tab") {
      e.preventDefault();
      e.stopImmediatePropagation();
      applyAtItem(atItems[atIndex]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      closeAtMenu();
    }
  }, true);

  // Artifact 沙箱实时预览（安全隔离 allow-scripts，禁同源与 Node 权限）
  window.openArtifactPreview = function openArtifactPreview(title, content, lang = "html") {
    if (!sidePanel || !spBody) return;
    sidePanel.hidden = false;
    if (spTitle) spTitle.textContent = title || "沙箱实时预览";
    spBody.textContent = "";

    const bar = document.createElement("div");
    bar.style.cssText = "display:flex;gap:8px;margin-bottom:10px;";
    const btnPreview = document.createElement("button");
    btnPreview.type = "button";
    btnPreview.className = "mini-btn";
    btnPreview.textContent = "实时预览";
    const btnCode = document.createElement("button");
    btnCode.type = "button";
    btnCode.className = "mini-btn";
    btnCode.textContent = "查看源码";

    const frame = document.createElement("iframe");
    frame.className = "sp-sandbox-frame";
    frame.setAttribute("sandbox", "allow-scripts");
    const doc =
      lang === "svg"
        ? `<!doctype html><html><body style="margin:0;display:grid;place-items:center;min-height:100vh;">${content}</body></html>`
        : String(content || "");
    frame.srcdoc = doc;

    const pre = document.createElement("pre");
    pre.className = "sp-pre";
    pre.hidden = true;
    pre.textContent = String(content || "");

    btnPreview.addEventListener("click", () => {
      frame.hidden = false;
      pre.hidden = true;
    });
    btnCode.addEventListener("click", () => {
      frame.hidden = true;
      pre.hidden = false;
    });

    bar.append(btnPreview, btnCode);
    spBody.append(bar, frame, pre);
  };

  // 多模型同屏对比（Compare Mode）
  const compareBtn = $("compareBtn");
  window.__compareMode = false;
  compareBtn?.addEventListener("click", () => {
    window.__compareMode = !window.__compareMode;
    compareBtn.classList.toggle("active", window.__compareMode);
    compareBtn.setAttribute("aria-pressed", String(window.__compareMode));
    toast(window.__compareMode ? "已开启多模型同屏对比模式" : "已关闭对比模式");
  });

  window.runCompareTurn = async function runCompareTurn(prompt, models) {
    if (!chatEl || !prompt) return null;
    const saved = loadSavedModels();
    const list = Array.isArray(models) && models.length
      ? models.slice(0, 3)
      : saved.length >= 2
        ? saved.slice(0, 2)
        : [state.providerConfig?.model || "model-a", state.providerConfig?.model || "model-b"];

    const grid = document.createElement("div");
    grid.className = "compare-grid";
    const cards = list.map((m) => {
      const mObj = typeof m === "string" ? { model: m } : m;
      const mName = mObj.model || "模型";
      const card = document.createElement("div");
      card.className = "compare-card";
      const head = document.createElement("div");
      head.className = "compare-head";
      head.textContent = mName;
      const body = document.createElement("div");
      body.className = "compare-body";
      body.textContent = "并行推理中…";
      const foot = document.createElement("div");
      foot.className = "compare-foot";
      const stat = document.createElement("span");
      stat.textContent = "等待首字";
      const adopt = document.createElement("button");
      adopt.type = "button";
      adopt.className = "compare-adopt-btn";
      adopt.textContent = "采纳此回答";
      adopt.addEventListener("click", () => {
        if (activeConv) {
          const txt = body.textContent || "";
          activeConv.items.push({ type: "assistant", text: txt });
          addAssistantMessage(txt);
          scheduleSave();
        }
        toast(`已采纳 ${mName} 的回答并入主线`);
      });
      foot.append(stat, adopt);
      card.append(head, body, foot);
      grid.appendChild(card);
      return { model: mName, body, stat, startedAt: Date.now(), ttftMs: 0, text: "" };
    });
    chatEl.appendChild(grid);
    chatEl.scrollTop = chatEl.scrollHeight;

    await Promise.all(
      cards.map(async (c) => {
        try {
          const res = await rpc("turn/start", { input: prompt, model: c.model, approvalPolicy: "ask" });
          const tid = res?.turnId;
          if (res?.finalText) {
            c.body.textContent = res.finalText;
            c.stat.textContent = `完成 · ${Date.now() - c.startedAt}ms`;
            return;
          }
          if (!tid) {
            c.stat.textContent = `已启动 · ${Date.now() - c.startedAt}ms`;
            return;
          }
          await new Promise((done) => {
            compareTurnMap.set(tid, (method, p) => {
              if (method === "turn/delta") {
                if (!c.ttftMs) c.ttftMs = Date.now() - c.startedAt;
                c.text += p.text || "";
                c.body.textContent = c.text;
                c.stat.textContent = `TTFT ${c.ttftMs}ms · 生成中`;
              } else if (method === "turn/done") {
                if (p.finalText && !c.text) c.text = p.finalText;
                c.body.textContent = c.text || "（空响应）";
                const total = Date.now() - c.startedAt;
                c.stat.textContent = c.ttftMs ? `TTFT ${c.ttftMs}ms · 总 ${total}ms` : `完成 · ${total}ms`;
                compareTurnMap.delete(tid);
                done();
              } else if (method === "turn/error") {
                c.body.textContent = `错误：${p.message || "调用失败"}`;
                c.stat.textContent = "失败";
                compareTurnMap.delete(tid);
                done();
              }
            });
          });
        } catch (err) {
          c.body.textContent = `调用失败：${err.message}`;
          c.stat.textContent = "失败";
        }
      }),
    );
    return grid;
  };

  // Agent Mission Control 多任务指挥台
  const missionBtn = $("missionBtn");
  const missionModal = $("missionModal");
  const closeMissionModal = $("closeMissionModal");
  const missionGrid = $("missionGrid");
  const missionTasksInput = $("missionTasksInput");
  const missionFanoutBtn = $("missionFanoutBtn");

  async function refreshMissionGrid() {
    if (!missionGrid) return;
    try {
      const res = await rpc("mission/list", {});
      const tasks = res?.tasks || [];
      missionGrid.textContent = "";
      if (!tasks.length) {
        const empty = document.createElement("div");
        empty.style.cssText = "color:var(--text-3);font-size:13px;padding:12px 0;";
        empty.textContent = "暂无多代理任务。在上方输入多行子任务即可并行扇出执行。";
        missionGrid.appendChild(empty);
        return;
      }
      for (const t of tasks) {
        const card = document.createElement("div");
        card.className = "mission-card";
        const head = document.createElement("div");
        head.className = "mission-card-head";
        const left = document.createElement("span");
        const dot = document.createElement("span");
        dot.className = `mission-dot ${t.status}`;
        left.append(dot, document.createTextNode(t.task.slice(0, 28) + (t.task.length > 28 ? "…" : "")));
        head.appendChild(left);
        if (t.status === "running") {
          const cancel = document.createElement("button");
          cancel.type = "button";
          cancel.className = "mini-btn";
          cancel.textContent = "取消";
          cancel.addEventListener("click", async () => {
            await rpc("mission/cancel", { taskId: t.taskId }).catch(() => {});
            void refreshMissionGrid();
          });
          head.appendChild(cancel);
        }
        const meta = document.createElement("div");
        meta.className = "mission-meta";
        const dur = t.endedAt ? `${Math.max(0, t.endedAt - t.startedAt)}ms` : "运行中";
        meta.textContent = `${t.status} · steps=${t.steps} · ${dur}`;
        const sum = document.createElement("div");
        sum.className = "mission-sum";
        sum.textContent = t.summary || t.error || "执行中…";
        card.append(head, meta, sum);
        missionGrid.appendChild(card);
      }
    } catch (err) {
      missionGrid.textContent = `加载指挥台失败：${err.message}`;
    }
  }

  function openMissionModal() {
    if (!missionModal) return;
    missionModal.hidden = false;
    void refreshMissionGrid();
  }

  missionBtn?.addEventListener("click", openMissionModal);
  closeMissionModal?.addEventListener("click", () => {
    if (missionModal) missionModal.hidden = true;
  });
  missionModal?.addEventListener("click", (e) => {
    if (e.target === missionModal) missionModal.hidden = true;
  });

  missionFanoutBtn?.addEventListener("click", async () => {
    const lines = String(missionTasksInput?.value || "")
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (!lines.length) {
      toast("请至少输入一行子任务");
      return;
    }
    missionFanoutBtn.disabled = true;
    try {
      await rpc("subagent/fanout", {
        tasks: lines.map((task) => ({ task })),
        maxConcurrency: 3,
      });
      await refreshMissionGrid();
      toast(`已完成 ${lines.length} 个并行子任务`);
    } catch (err) {
      toast(`并行派发失败：${err.message}`);
    } finally {
      missionFanoutBtn.disabled = false;
    }
  });

  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "m") {
      e.preventDefault();
      if (missionModal?.hidden) openMissionModal();
      else if (missionModal) missionModal.hidden = true;
    }
  });

  /* ============ 设置页世界级升级：全项瞬时搜索 / 状态健康条 / 自动保存反馈 ============ */
  const settingsBack = $("settingsBack");
  const settingsSaveState = $("settingsSaveState");
  const settingsSearchEl = $("settingsSearch");
  const settingsSearchHits = $("settingsSearchHits");
  const settingsPanelEl = $("settingsPanel");
  const shModelDot = $("shModelDot");
  const shModelText = $("shModelText");
  const shPrivacyDot = $("shPrivacyDot");
  const shPrivacyText = $("shPrivacyText");
  const shRagText = $("shRagText");
  const optLocalOnly = $("optLocalOnly");
  const ragStatsValue = $("ragStatsValue");
  const ragIndexBtn = $("ragIndexBtn");
  const ragClearBtn = $("ragClearBtn");

  let savePillTimer = null;
  function flashSaved() {
    if (!settingsSaveState) return;
    settingsSaveState.classList.add("show");
    if (savePillTimer) clearTimeout(savePillTimer);
    savePillTimer = setTimeout(() => settingsSaveState.classList.remove("show"), 1600);
  }

  settingsBack?.addEventListener("click", () => closeSettings());
  settingsPanelEl?.addEventListener("change", () => flashSaved());

  async function refreshSettingsOverview() {
    const ready = providerReady();
    const mName = ready ? state.providerConfig?.model || "已配置" : "未连接";
    if (shModelDot) shModelDot.classList.toggle("off", !ready);
    if (shModelText) shModelText.textContent = `模型：${mName}`;

    try {
      const pRes = await rpc("privacy/get", {});
      const on = Boolean(pRes?.localOnly);
      if (optLocalOnly) optLocalOnly.checked = on;
      if (shPrivacyDot) shPrivacyDot.classList.toggle("off", !on);
      if (shPrivacyText) shPrivacyText.textContent = on ? "隐私锁：已开启" : "隐私锁：未开启";
    } catch {}

    try {
      const rRes = await rpc("rag/stats", {});
      const files = Number(rRes?.files) || 0;
      const chunks = Number(rRes?.chunks) || 0;
      if (shRagText) shRagText.textContent = `本地知识库：${files} 文件`;
      if (ragStatsValue) ragStatsValue.textContent = `${files} 文件 · ${chunks} 分块`;
    } catch {}
  }

  $("settingsBtn")?.addEventListener("click", () => {
    setTimeout(() => void refreshSettingsOverview(), 30);
  });

  optLocalOnly?.addEventListener("change", async () => {
    try {
      const next = Boolean(optLocalOnly.checked);
      await rpc("privacy/set", { localOnly: next });
      if (privacyBtn) {
        privacyBtn.classList.toggle("active", next);
        privacyBtn.setAttribute("aria-pressed", String(next));
      }
      if (privacyLabel) privacyLabel.textContent = next ? "本地锁·开" : "本地锁";
      void refreshSettingsOverview();
      flashSaved();
    } catch (err) {
      toast(`切换隐私锁失败：${err.message}`);
    }
  });

  ragIndexBtn?.addEventListener("click", async () => {
    ragIndexBtn.disabled = true;
    try {
      const res = await rpc("rag/index", {});
      toast(`知识库索引完成：新增 ${res?.indexedFiles ?? 0}，跳过 ${res?.skippedFiles ?? 0}`);
      await refreshSettingsOverview();
    } catch (err) {
      toast(`索引失败：${err.message}`);
    } finally {
      ragIndexBtn.disabled = false;
    }
  });

  ragClearBtn?.addEventListener("click", async () => {
    try {
      await rpc("rag/clear", {});
      toast("已清空本地知识库索引");
      await refreshSettingsOverview();
    } catch (err) {
      toast(`清空失败：${err.message}`);
    }
  });

  // 全项级瞬时搜索：索引每一条具体设置行与关键词，点击直达并脉冲高亮
  function buildSettingSearchIndex() {
    const entries = [];
    document.querySelectorAll("[data-page-panel]").forEach((pageEl) => {
      const page = pageEl.getAttribute("data-page-panel") || "general";
      const pageTitle = pageEl.querySelector("h2")?.textContent?.trim() || page;
      pageEl.querySelectorAll(".sp-section").forEach((sec) => {
        const secKw = sec.getAttribute("data-keywords") || "";
        const secTitle = sec.querySelector("h4")?.textContent?.trim() || "";
        const rows = sec.querySelectorAll(".sp-row, .sp-field");
        if (rows.length) {
          rows.forEach((row) => {
            const label =
              row.querySelector(".sp-label")?.textContent?.trim() ||
              row.querySelector("label")?.textContent?.trim() ||
              secTitle;
            if (!label) return;
            entries.push({
              page,
              pageTitle,
              label,
              haystack: `${pageTitle} ${secTitle} ${label} ${secKw}`.toLowerCase(),
              el: row,
            });
          });
        } else if (secTitle) {
          entries.push({
            page,
            pageTitle,
            label: secTitle,
            haystack: `${pageTitle} ${secTitle} ${secKw}`.toLowerCase(),
            el: sec,
          });
        }
      });
    });
    return entries;
  }

  let settingIndexCache = null;
  settingsSearchEl?.addEventListener("input", () => {
    if (!settingsSearchHits) return;
    const q = String(settingsSearchEl.value || "").trim().toLowerCase();
    if (!q) {
      settingsSearchHits.hidden = true;
      settingsSearchHits.textContent = "";
      return;
    }
    if (!settingIndexCache) settingIndexCache = buildSettingSearchIndex();
    const hits = settingIndexCache.filter((it) => it.haystack.includes(q)).slice(0, 7);
    settingsSearchHits.textContent = "";
    if (!hits.length) {
      settingsSearchHits.hidden = true;
      return;
    }
    for (const h of hits) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sn-hit";
      const t = document.createElement("span");
      t.className = "sn-hit-title";
      t.textContent = h.label;
      const s = document.createElement("span");
      s.className = "sn-hit-sub";
      s.textContent = h.pageTitle;
      btn.append(t, s);
      btn.addEventListener("click", () => {
        openSettings(h.page);
        settingsSearchHits.hidden = true;
        setTimeout(() => {
          h.el.scrollIntoView({ behavior: "smooth", block: "center" });
          h.el.classList.remove("sp-highlight");
          void h.el.offsetWidth;
          h.el.classList.add("sp-highlight");
        }, 40);
      });
      settingsSearchHits.appendChild(btn);
    }
    settingsSearchHits.hidden = false;
  });

  window.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f" && settingsModal && !settingsModal.hidden) {
      e.preventDefault();
      settingsSearchEl?.focus();
      settingsSearchEl?.select();
    }
  });

  /* ============ Token 消耗热力图（贪吃蛇动效）与 6 大可视化组件 ============ */
  const usageDashEl = $("usageDashboard");
  const openHeatmapFromCtx = $("openHeatmapFromCtx");
  openHeatmapFromCtx?.addEventListener("click", () => {
    const ctxPop = $("ctxPop");
    if (ctxPop) ctxPop.hidden = true;
    openSettings("data");
  });

  const USAGE_SNAKE_PREF = "q.usageSnake.on";
  const MODEL_MIX_COLORS = ["#d97757", "#6aa8e8", "#5fbf7f", "#e6b450", "#a688e0", "#9b998f"];
  let usageDays = 180;
  let usageModelFilter = "";
  let usageSelectedDay = "";
  let snakeEnabled = localStorage.getItem(USAGE_SNAKE_PREF) !== "0";
  let snakeRaf = 0;
  let hmTooltipEl = null;

  function formatCompactNum(n) {
    const v = Number(n) || 0;
    if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(2)}M`;
    if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
    return String(v);
  }

  function stopSnakeLoop() {
    if (snakeRaf) {
      cancelAnimationFrame(snakeRaf);
      snakeRaf = 0;
    }
  }

  function showHmTooltip(cell, htmlText) {
    if (!hmTooltipEl) {
      hmTooltipEl = document.createElement("div");
      hmTooltipEl.className = "hm-tooltip";
      hmTooltipEl.hidden = true;
      document.body.appendChild(hmTooltipEl);
    }
    hmTooltipEl.textContent = "";
    const lines = String(htmlText).split("\n");
    lines.forEach((line, i) => {
      if (i > 0) hmTooltipEl.appendChild(document.createElement("br"));
      hmTooltipEl.appendChild(document.createTextNode(line));
    });
    const rect = cell.getBoundingClientRect();
    hmTooltipEl.hidden = false;
    hmTooltipEl.style.left = `${Math.min(window.innerWidth - 220, Math.max(8, rect.left - 20))}px`;
    hmTooltipEl.style.top = `${Math.max(8, rect.top - 52)}px`;
  }

  function hideHmTooltip() {
    if (hmTooltipEl) hmTooltipEl.hidden = true;
  }

  function startSnakeAnimation(canvas, cols, cells, levels, cellSize = 13, cellGap = 3) {
    stopSnakeLoop();
    if (!snakeEnabled || !canvas || !cols) return;

    const SIZE = cellSize;
    const GAP = cellGap;
    const STEP = SIZE + GAP;
    const rows = 7;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = cols * STEP - GAP;
    const h = rows * STEP - GAP;
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const activeTargets = () => {
      const list = [];
      for (let c = 0; c < cols; c++) {
        for (let r = 0; r < rows; r++) {
          const idx = c * rows + r;
          if (levels[idx] > 0 && !cells[idx]?.classList.contains("eaten")) {
            list.push({ c, r, idx, lv: levels[idx] });
          }
        }
      }
      return list;
    };

    const startLen = Math.min(6, Math.max(4, Math.floor(cols / 4)));
    let snake = Array.from({ length: startLen }, (_, i) => ({ c: Math.max(0, startLen - 1 - i), r: 3 }));
    let prevSnake = snake.map((s) => ({ ...s }));
    let dir = { dc: 1, dr: 0 };
    const particles = [];
    const ripples = [];
    const STEP_MS = 135;
    let lastStepAt = performance.now();
    let startedAt = lastStepAt;
    let patrolStepsLeft = 0;

    function bfsNext(head) {
      const targets = activeTargets();
      if (!targets.length) return null;
      const targetSet = new Set(targets.map((t) => `${t.c},${t.r}`));
      const bodySet = new Set(snake.slice(0, -1).map((s) => `${s.c},${s.r}`));
      const queue = [[head]];
      const visited = new Set([`${head.c},${head.r}`]);
      const dirs = [
        [1, 0],
        [0, 1],
        [-1, 0],
        [0, -1],
      ];
      while (queue.length) {
        const path = queue.shift();
        const cur = path[path.length - 1];
        const key = `${cur.c},${cur.r}`;
        if (path.length > 1 && targetSet.has(key)) {
          return path[1];
        }
        for (const [dc, dr] of dirs) {
          const nc = cur.c + dc;
          const nr = cur.r + dr;
          const nk = `${nc},${nr}`;
          if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
          if (visited.has(nk) || bodySet.has(nk)) continue;
          visited.add(nk);
          queue.push([...path, { c: nc, r: nr }]);
        }
      }
      for (const [dc, dr] of dirs) {
        const nc = head.c + dc;
        const nr = head.r + dr;
        if (nc >= 0 && nc < cols && nr >= 0 && nr < rows && !bodySet.has(`${nc},${nr}`)) {
          return { c: nc, r: nr };
        }
      }
      return { c: (head.c + 1) % cols, r: head.r };
    }

    function patrolNext(head) {
      const bodySet = new Set(snake.slice(0, -1).map((s) => `${s.c},${s.r}`));
      const candidates = [
        { dc: dir.dc, dr: dir.dr },
        { dc: -dir.dr, dr: dir.dc },
        { dc: dir.dr, dr: -dir.dc },
        { dc: -dir.dc, dr: -dir.dr },
      ];
      // 偶尔自然转向，让游动路线更灵动
      if (Math.random() < 0.14) {
        const turn = candidates[1];
        candidates[1] = candidates[0];
        candidates[0] = turn;
      }
      for (const d of candidates) {
        const nc = head.c + d.dc;
        const nr = head.r + d.dr;
        if (nc >= 0 && nc < cols && nr >= 0 && nr < rows && !bodySet.has(`${nc},${nr}`)) {
          return { c: nc, r: nr };
        }
      }
      return { c: (head.c + 1) % cols, r: (head.r + 1) % rows };
    }

    function stepSnake() {
      prevSnake = snake.map((s) => ({ ...s }));
      const targets = activeTargets();
      let next;

      if (patrolStepsLeft > 0) {
        patrolStepsLeft--;
        if (patrolStepsLeft === 0) {
          cells.forEach((el, idx) => {
            setTimeout(() => el?.classList.remove("eaten"), Math.floor(idx / 7) * 10);
          });
          if (snake.length > startLen + 2) snake = snake.slice(0, startLen);
        }
        next = patrolNext(snake[0]);
      } else if (!targets.length) {
        const hadAny = levels.some((v) => v > 0);
        if (hadAny) {
          // 吃完所有亮格后优雅巡游 12 步，再柔和重生，永不停滞
          patrolStepsLeft = 12;
        }
        next = patrolNext(snake[0]);
      } else {
        next = bfsNext(snake[0]);
      }
      if (!next) return;
      dir = { dc: Math.sign(next.c - snake[0].c), dr: Math.sign(next.r - snake[0].r) };
      snake.unshift(next);

      const hitIdx = next.c * rows + next.r;
      if (levels[hitIdx] > 0 && cells[hitIdx] && !cells[hitIdx].classList.contains("eaten")) {
        cells[hitIdx].classList.add("eaten");
        if (snake.length > 14) snake.pop();
        const px = next.c * STEP + SIZE / 2;
        const py = next.r * STEP + SIZE / 2;
        ripples.push({ x: px, y: py, r: SIZE * 0.4, life: 1 });
        for (let k = 0; k < 6; k++) {
          const ang = (Math.PI * 2 * k) / 6 + Math.random() * 0.4;
          const spd = 0.75 + Math.random() * 0.7;
          particles.push({ x: px, y: py, vx: Math.cos(ang) * spd, vy: Math.sin(ang) * spd, life: 1 });
        }
      } else {
        snake.pop();
      }
    }

    function tick(now) {
      const modalEl = $("settingsModal");
      if (!canvas.isConnected || (now - startedAt > 200 && modalEl?.hidden)) {
        stopSnakeLoop();
        return;
      }
      if (now - lastStepAt >= STEP_MS) {
        lastStepAt = now;
        stepSnake();
      }
      const t = Math.min(1, Math.max(0, (now - lastStepAt) / STEP_MS));

      ctx.clearRect(0, 0, w, h);

      // 绘制吃格扩散涟漪
      for (let i = ripples.length - 1; i >= 0; i--) {
        const rp = ripples[i];
        rp.r += 0.65;
        rp.life -= 0.045;
        if (rp.life <= 0) {
          ripples.splice(i, 1);
          continue;
        }
        ctx.strokeStyle = `rgba(217, 119, 87, ${(rp.life * 0.65).toFixed(2)})`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.arc(rp.x, rp.y, rp.r, 0, Math.PI * 2);
        ctx.stroke();
      }

      // 绘制吃格星火粒子
      for (let i = particles.length - 1; i >= 0; i--) {
        const pt = particles[i];
        pt.x += pt.vx;
        pt.y += pt.vy;
        pt.vx *= 0.96;
        pt.vy *= 0.96;
        pt.life -= 0.04;
        if (pt.life <= 0) {
          particles.splice(i, 1);
          continue;
        }
        ctx.fillStyle = `rgba(217, 119, 87, ${pt.life.toFixed(2)})`;
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, 1.9 * pt.life + 0.6, 0, Math.PI * 2);
        ctx.fill();
      }

      // 60fps 平滑插值绘制渐变蛇身
      for (let i = snake.length - 1; i >= 0; i--) {
        const cur = snake[i];
        const prev = prevSnake[Math.min(i, prevSnake.length - 1)] || cur;
        // 避免跨边界瞬移时的拉伸
        const jump = Math.abs(cur.c - prev.c) > 1 || Math.abs(cur.r - prev.r) > 1;
        const ic = jump ? cur.c : prev.c + (cur.c - prev.c) * t;
        const ir = jump ? cur.r : prev.r + (cur.r - prev.r) * t;

        const ratio = 1 - i / Math.max(1, snake.length);
        const alpha = 0.24 + ratio * 0.74;
        const pad = i === 0 ? 0.2 : (1 - ratio) * 2.1 + 0.6;
        const x = ic * STEP + pad;
        const y = ir * STEP + pad;
        const s = Math.max(4, SIZE - pad * 2);

        if (i === 0) {
          ctx.save();
          ctx.shadowColor = "rgba(217, 119, 87, 0.55)";
          ctx.shadowBlur = 7;
          ctx.fillStyle = "#d97757";
          ctx.beginPath();
          ctx.roundRect(x, y, s, s, 4);
          ctx.fill();
          ctx.restore();

          // 灵动小眼睛
          ctx.fillStyle = "#ffffff";
          const ex = x + s / 2 + dir.dc * 2.2;
          const ey = y + s / 2 + dir.dr * 2.2;
          ctx.beginPath();
          ctx.arc(ex - dir.dr * 2.1, ey - dir.dc * 2.1, 1.25, 0, Math.PI * 2);
          ctx.arc(ex + dir.dr * 2.1, ey + dir.dc * 2.1, 1.25, 0, Math.PI * 2);
          ctx.fill();
        } else {
          ctx.fillStyle = `rgba(217, 119, 87, ${alpha.toFixed(2)})`;
          ctx.beginPath();
          ctx.roundRect(x, y, s, s, 3);
          ctx.fill();
        }
      }
      snakeRaf = requestAnimationFrame(tick);
    }

    snakeRaf = requestAnimationFrame(tick);
  }

  async function renderDayDetailPanel(container, day) {
    container.textContent = "";
    if (!day) {
      const hint = document.createElement("div");
      hint.className = "sp-desc";
      hint.textContent = "点击热力图中的任意日期，查看当日模型与会话明细。";
      container.appendChild(hint);
      return;
    }
    try {
      const res = await rpc("usage/day-detail", { day, model: usageModelFilter || undefined });
      const items = res?.items || [];
      if (!items.length) {
        const empty = document.createElement("div");
        empty.className = "sp-desc";
        empty.textContent = `${day} 暂无消耗记录`;
        container.appendChild(empty);
        return;
      }
      for (const it of items.slice(0, 12)) {
        const row = document.createElement("div");
        row.className = "day-detail-item";
        const t = document.createElement("span");
        t.className = "day-detail-title";
        t.textContent = `${it.convTitle || "对话"} · ${it.model}`;
        const m = document.createElement("span");
        m.className = "day-detail-meta";
        m.textContent = `${formatCompactNum(it.input + it.output)} tok`;
        row.append(t, m);
        container.appendChild(row);
      }
    } catch (err) {
      container.textContent = `加载失败：${err.message}`;
    }
  }

  async function refreshUsageDashboard() {
    if (!usageDashEl) return;
    stopSnakeLoop();
    let data;
    try {
      data = await rpc("usage/heatmap", { days: usageDays, model: usageModelFilter || undefined });
    } catch {
      return;
    }
    usageDashEl.textContent = "";

    // 1. 顶部控制栏
    const toolbar = document.createElement("div");
    toolbar.className = "usage-toolbar";
    const leftCtl = document.createElement("div");
    leftCtl.className = "usage-controls";
    for (const d of [90, 180, 365]) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mini-btn";
      if (usageDays === d) b.style.borderColor = "var(--brand)";
      b.textContent = d === 365 ? "全年" : `${d} 天`;
      b.addEventListener("click", () => {
        usageDays = d;
        void refreshUsageDashboard();
      });
      leftCtl.appendChild(b);
    }
    if (usageModelFilter) {
      const clr = document.createElement("button");
      clr.type = "button";
      clr.className = "mini-btn";
      clr.textContent = `筛选：${usageModelFilter} ×`;
      clr.addEventListener("click", () => {
        usageModelFilter = "";
        void refreshUsageDashboard();
      });
      leftCtl.appendChild(clr);
    }

    const rightCtl = document.createElement("div");
    rightCtl.className = "usage-controls";
    const snakeBtn = document.createElement("button");
    snakeBtn.type = "button";
    snakeBtn.className = "mini-btn";
    snakeBtn.textContent = snakeEnabled ? "贪吃蛇：开" : "贪吃蛇：关";
    snakeBtn.addEventListener("click", () => {
      snakeEnabled = !snakeEnabled;
      localStorage.setItem(USAGE_SNAKE_PREF, snakeEnabled ? "1" : "0");
      void refreshUsageDashboard();
    });
    const csvBtn = document.createElement("button");
    csvBtn.type = "button";
    csvBtn.className = "mini-btn";
    csvBtn.textContent = "导出 CSV";
    csvBtn.addEventListener("click", async () => {
      const r = await rpc("usage/export-csv", { days: usageDays, model: usageModelFilter || undefined });
      const blob = new Blob([r.csv], { type: "text/csv;charset=utf-8" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = r.filename || "token-usage.csv";
      a.click();
      URL.revokeObjectURL(a.href);
    });
    rightCtl.append(snakeBtn, csvBtn);
    toolbar.append(leftCtl, rightCtl);
    usageDashEl.appendChild(toolbar);

    // 2. KPI 概览条（含 Cache 省钱双弧仪表盘）
    const kpi = data.kpi || {};
    const kpiGrid = document.createElement("div");
    kpiGrid.className = "usage-kpi-grid";

    const addKpi = (label, val, sub) => {
      const box = document.createElement("div");
      box.className = "usage-kpi";
      const l = document.createElement("span");
      l.className = "uk-label";
      l.textContent = label;
      const v = document.createElement("span");
      v.className = "uk-val";
      v.textContent = val;
      const s = document.createElement("span");
      s.className = "uk-sub";
      s.textContent = sub;
      box.append(l, v, s);
      kpiGrid.appendChild(box);
    };

    addKpi("总消耗 Token", formatCompactNum(kpi.totalTokens), `输入 ${formatCompactNum(kpi.inputTokens)} · 输出 ${formatCompactNum(kpi.outputTokens)}`);

    // Cache 省钱环形仪表盘卡片（百分比居中，右侧单行利落不挤竖排）
    const cacheCard = document.createElement("div");
    cacheCard.className = "usage-kpi usage-kpi-cache";
    const pct = Math.max(0, Math.min(100, Math.round((kpi.cacheHitRate || 0) * 100)));
    const circ = 2 * Math.PI * 18;
    const svgNS = "http://www.w3.org/2000/svg";
    const ringWrap = document.createElement("div");
    ringWrap.className = "cache-ring-wrap";
    const ring = document.createElementNS(svgNS, "svg");
    ring.setAttribute("viewBox", "0 0 46 46");
    ring.setAttribute("class", "cache-ring");
    const cBg = document.createElementNS(svgNS, "circle");
    cBg.setAttribute("cx", "23");
    cBg.setAttribute("cy", "23");
    cBg.setAttribute("r", "18");
    cBg.setAttribute("class", "cache-ring-bg");
    const cFg = document.createElementNS(svgNS, "circle");
    cFg.setAttribute("cx", "23");
    cFg.setAttribute("cy", "23");
    cFg.setAttribute("r", "18");
    cFg.setAttribute("class", "cache-ring-fg");
    cFg.setAttribute("stroke", "var(--brand)");
    cFg.setAttribute("stroke-dasharray", String(circ));
    cFg.setAttribute("stroke-dashoffset", String(circ * (1 - pct / 100)));
    ring.append(cBg, cFg);
    const ringPct = document.createElement("span");
    ringPct.className = "cache-ring-pct";
    ringPct.textContent = `${pct}%`;
    ringWrap.append(ring, ringPct);

    const cacheInfo = document.createElement("div");
    cacheInfo.className = "cache-info";
    const cl = document.createElement("span");
    cl.className = "uk-label";
    cl.textContent = "缓存命中";
    const cv = document.createElement("span");
    cv.className = "uk-val";
    cv.textContent = formatCompactNum(kpi.cacheReadTokens);
    const cs = document.createElement("span");
    cs.className = "uk-sub";
    cs.textContent = "已节省输入";
    cacheInfo.append(cl, cv, cs);
    cacheCard.append(ringWrap, cacheInfo);
    kpiGrid.appendChild(cacheCard);

    addKpi("累计对话轮次", String(kpi.turns || 0), `活跃 ${kpi.activeDays || 0} 天`);
    addKpi("连续活跃 Streak", `${kpi.streakDays || 0} 天`, "本地 SQLite 实时记账");
    usageDashEl.appendChild(kpiGrid);

    // 3. 核心热力图（月份轴 + 星期轴 + 自适应饱满格宽）+ 60fps 贪吃蛇 Canvas
    const hmCard = document.createElement("div");
    hmCard.className = "hm-card";
    const scroll = document.createElement("div");
    scroll.className = "hm-scroll";

    const dayMap = new Map((data.daily || []).map((d) => [d.day, d]));
    const nonZero = (data.daily || []).map((d) => d.total).filter((v) => v > 0).sort((a, b) => a - b);
    const q = (p) => (nonZero.length ? nonZero[Math.min(nonZero.length - 1, Math.floor(nonZero.length * p))] : 0);
    const p25 = q(0.25);
    const p50 = q(0.5);
    const p75 = q(0.75);

    const cols = Math.ceil(usageDays / 7);
    const cellSize = usageDays <= 90 ? 18 : usageDays <= 180 ? 15 : 10;
    const cellGap = usageDays <= 180 ? 4 : 3;
    const stepPx = cellSize + cellGap;

    const layout = document.createElement("div");
    layout.className = "hm-layout";
    layout.style.setProperty("--hm-cell", `${cellSize}px`);
    layout.style.setProperty("--hm-gap", `${cellGap}px`);

    const monthsBar = document.createElement("div");
    monthsBar.className = "hm-months";
    monthsBar.style.width = `${cols * stepPx - cellGap}px`;

    const weekdays = document.createElement("div");
    weekdays.className = "hm-weekdays";
    ["", "一", "", "三", "", "五", ""].forEach((lbl) => {
      const sp = document.createElement("span");
      sp.textContent = lbl;
      weekdays.appendChild(sp);
    });

    const stage = document.createElement("div");
    stage.className = "hm-stage";
    const grid = document.createElement("div");
    grid.className = "hm-grid";

    const totalCells = cols * 7;
    const today = new Date();
    const startOffset = totalCells - 1 - ((today.getDay() + 6) % 7 === 6 ? 6 : today.getDay());
    const cells = [];
    const levels = [];
    const detailPanel = document.createElement("div");
    detailPanel.className = "day-detail-list";
    let lastMonth = -1;

    for (let i = 0; i < totalCells; i++) {
      const dt = new Date(today.getTime() - (totalCells - 1 - i) * 86400 * 1000);
      if (i % 7 === 0) {
        const m = dt.getMonth();
        if (m !== lastMonth) {
          lastMonth = m;
          const colIdx = Math.floor(i / 7);
          const ml = document.createElement("span");
          ml.className = "hm-month-lbl";
          ml.style.left = `${colIdx * stepPx}px`;
          ml.textContent = `${m + 1}月`;
          monthsBar.appendChild(ml);
        }
      }
      const dayStr = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
      const rec = dayMap.get(dayStr);
      const val = rec?.total || 0;
      const lv = val === 0 ? 0 : val <= p25 ? 1 : val <= p50 ? 2 : val <= p75 ? 3 : 4;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "hm-cell" + (usageSelectedDay === dayStr ? " selected" : "");
      btn.dataset.level = String(lv);
      btn.setAttribute("aria-label", `${dayStr} 消耗 ${val} Token`);
      btn.addEventListener("mouseenter", () => {
        const desc = rec
          ? `${dayStr}\n总计 ${formatCompactNum(rec.total)} (${rec.turns} 轮)\n主力：${rec.topModel || "-"}`
          : `${dayStr}\n无消耗记录`;
        showHmTooltip(btn, desc);
      });
      btn.addEventListener("mouseleave", hideHmTooltip);
      btn.addEventListener("click", () => {
        usageSelectedDay = dayStr;
        cells.forEach((c) => c.classList.remove("selected"));
        btn.classList.add("selected");
        void renderDayDetailPanel(detailPanel, dayStr);
      });
      grid.appendChild(btn);
      cells.push(btn);
      levels.push(lv);
    }

    const snakeCanvas = document.createElement("canvas");
    snakeCanvas.className = "hm-snake-layer";
    stage.append(grid, snakeCanvas);
    layout.append(monthsBar, weekdays, stage);
    scroll.appendChild(layout);
    hmCard.appendChild(scroll);

    const hmFoot = document.createElement("div");
    hmFoot.className = "hm-foot";
    const footHint = document.createElement("span");
    footHint.textContent = startOffset >= 0 ? "点击任意日期格可下钻当日对话明细" : "";
    const legend = document.createElement("span");
    legend.className = "hm-legend";
    legend.appendChild(document.createTextNode("少"));
    for (let lv = 0; lv <= 4; lv++) {
      const dot = document.createElement("i");
      dot.style.background = `var(--hm-${lv})`;
      legend.appendChild(dot);
    }
    legend.appendChild(document.createTextNode("多"));
    hmFoot.append(footHint, legend);
    hmCard.appendChild(hmFoot);
    usageDashEl.appendChild(hmCard);

    // 4. 中下部双栏：24 小时心流脉冲 + 多模型胶囊堆栈条 / 单日下钻
    const subGrid = document.createElement("div");
    subGrid.className = "usage-subgrid";

    // 左：24 小时心流脉冲分时图
    const hourPanel = document.createElement("div");
    hourPanel.className = "usage-panel";
    const byHour = data.byHour || [];
    const maxHour = Math.max(1, ...byHour);
    const peakHour = byHour.indexOf(Math.max(...byHour));
    const hpTitle = document.createElement("div");
    hpTitle.className = "usage-panel-title";
    hpTitle.innerHTML = `<span>24 小时心流脉冲</span><span style="color:var(--brand);font-weight:500;">${Math.max(...byHour) > 0 ? `高峰 ${String(peakHour).padStart(2, "0")}:00` : "暂无"}</span>`;
    const hourBars = document.createElement("div");
    hourBars.className = "hour-bars";
    byHour.forEach((v, hr) => {
      const bar = document.createElement("div");
      bar.className = "hour-bar" + (v > 0 && hr === peakHour ? " peak" : "");
      bar.style.height = `${Math.max(5, Math.round((v / maxHour) * 100))}%`;
      bar.title = `${String(hr).padStart(2, "0")}:00 · ${formatCompactNum(v)} Token`;
      hourBars.appendChild(bar);
    });
    const hourLabels = document.createElement("div");
    hourLabels.className = "hour-labels";
    ["00:00", "06:00", "12:00", "18:00", "23:00"].forEach((t) => {
      const s = document.createElement("span");
      s.textContent = t;
      hourLabels.appendChild(s);
    });
    hourPanel.append(hpTitle, hourBars, hourLabels);
    subGrid.appendChild(hourPanel);

    // 右：多模型胶囊堆栈条 + 点击联动过滤
    const modelPanel = document.createElement("div");
    modelPanel.className = "usage-panel";
    const mpTitle = document.createElement("div");
    mpTitle.className = "usage-panel-title";
    mpTitle.textContent = "模型消耗占比（点击过滤）";
    const mixBar = document.createElement("div");
    mixBar.className = "model-mix-bar";
    const mixList = document.createElement("div");
    mixList.className = "model-mix-list";
    const models = (data.byModel || []).slice(0, 5);
    if (!models.length) {
      const empty = document.createElement("div");
      empty.className = "sp-desc";
      empty.textContent = "发起对话后这里会自动展示各模型占比与平均耗时。";
      mixList.appendChild(empty);
    } else {
      models.forEach((m, idx) => {
        const color = MODEL_MIX_COLORS[idx % MODEL_MIX_COLORS.length];
        const seg = document.createElement("div");
        seg.className = "model-mix-seg";
        seg.style.width = `${Math.max(4, Math.round(m.share * 100))}%`;
        seg.style.background = color;
        mixBar.appendChild(seg);

        const row = document.createElement("button");
        row.type = "button";
        row.className = "model-mix-row" + (usageModelFilter === m.model ? " active" : "");
        const left = document.createElement("span");
        left.style.display = "inline-flex";
        left.style.alignItems = "center";
        left.style.gap = "6px";
        const dot = document.createElement("span");
        dot.className = "model-mix-dot";
        dot.style.background = color;
        left.append(dot, document.createTextNode(m.model));
        const right = document.createElement("span");
        right.textContent = `${Math.round(m.share * 100)}% · ${formatCompactNum(m.total)}${m.avgMs ? ` · ${(m.avgMs / 1000).toFixed(1)}s` : ""}`;
        row.append(left, right);
        row.addEventListener("click", () => {
          usageModelFilter = usageModelFilter === m.model ? "" : m.model;
          void refreshUsageDashboard();
        });
        mixList.appendChild(row);
      });
    }
    modelPanel.append(mpTitle, mixBar, mixList);
    subGrid.appendChild(modelPanel);
    usageDashEl.appendChild(subGrid);

    // 5. 单日下钻面板
    const detailWrap = document.createElement("div");
    detailWrap.className = "usage-panel";
    const dtTitle = document.createElement("div");
    dtTitle.className = "usage-panel-title";
    dtTitle.textContent = usageSelectedDay ? `${usageSelectedDay} 会话明细` : "当日消耗明细";
    detailWrap.append(dtTitle, detailPanel);
    usageDashEl.appendChild(detailWrap);
    void renderDayDetailPanel(detailPanel, usageSelectedDay);

    startSnakeAnimation(snakeCanvas, cols, cells, levels, cellSize, cellGap);
  }

  window.__refreshUsageDashboard = refreshUsageDashboard;
  $("closeSettings")?.addEventListener("click", stopSnakeLoop);
})();

/* ================= 全局定制下拉框（零侵入增强所有 <select>） ================= */
(function initCustomSelectMenus() {
  let activeSelect = null;
  let popEl = null;
  let highlightIdx = -1;

  function closePop(restoreFocus = false) {
    const prev = activeSelect;
    if (popEl) {
      popEl.remove();
      popEl = null;
    }
    if (activeSelect) {
      activeSelect.classList.remove("q-select-open");
      activeSelect.setAttribute("aria-expanded", "false");
      activeSelect = null;
    }
    highlightIdx = -1;
    if (restoreFocus && prev && prev.isConnected) {
      prev.focus();
    }
  }

  function getEnabledOptionButtons() {
    if (!popEl) return [];
    return Array.from(popEl.querySelectorAll(".q-select-opt:not(:disabled)"));
  }

  function setHighlight(idx) {
    const btns = getEnabledOptionButtons();
    if (!btns.length) return;
    highlightIdx = (idx + btns.length) % btns.length;
    btns.forEach((b, i) => b.classList.toggle("active", i === highlightIdx));
    btns[highlightIdx].scrollIntoView({ block: "nearest" });
  }

  function commitOption(selectEl, value) {
    const changed = selectEl.value !== value;
    selectEl.value = value;
    closePop(true);
    if (changed) {
      selectEl.dispatchEvent(new Event("input", { bubbles: true }));
      selectEl.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  function openPop(selectEl) {
    if (!selectEl || selectEl.disabled) return;
    if (activeSelect === selectEl && popEl) {
      closePop(false);
      return;
    }
    closePop(false);

    const opts = Array.from(selectEl.options || []);
    if (!opts.length) return;

    activeSelect = selectEl;
    selectEl.classList.add("q-select-open");
    selectEl.setAttribute("aria-expanded", "true");

    const pop = document.createElement("div");
    pop.className = "q-select-pop";
    pop.setAttribute("role", "listbox");

    opts.forEach((opt) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "q-select-opt" + (opt.selected ? " selected" : "");
      btn.disabled = !!opt.disabled;
      btn.dataset.val = opt.value;
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", opt.selected ? "true" : "false");

      const label = document.createElement("span");
      label.className = "q-select-opt-label";
      label.textContent = opt.textContent || "";

      const check = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      check.setAttribute("class", "ico q-select-check");
      check.setAttribute("aria-hidden", "true");
      const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
      use.setAttribute("href", "#i-check");
      check.appendChild(use);

      btn.append(label, check);
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!btn.disabled) commitOption(selectEl, opt.value);
      });
      pop.appendChild(btn);
    });

    document.body.appendChild(pop);
    popEl = pop;

    const rect = selectEl.getBoundingClientRect();
    const minW = Math.max(rect.width, 148);
    pop.style.minWidth = `${Math.round(minW)}px`;
    pop.style.maxWidth = `${Math.min(Math.max(rect.width + 120, 260), window.innerWidth - 16)}px`;

    const popRect = pop.getBoundingClientRect();
    const spaceBelow = window.innerHeight - rect.bottom - 10;
    const spaceAbove = rect.top - 10;
    const openUp = spaceBelow < popRect.height && spaceAbove > spaceBelow;

    let left = rect.left;
    if (left + popRect.width > window.innerWidth - 8) {
      left = Math.max(8, window.innerWidth - popRect.width - 8);
    }
    const top = openUp
      ? Math.max(8, rect.top - popRect.height - 6)
      : Math.min(window.innerHeight - popRect.height - 8, rect.bottom + 6);

    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;

    const enabled = getEnabledOptionButtons();
    const curIdx = enabled.findIndex((b) => b.classList.contains("selected"));
    if (curIdx >= 0) {
      highlightIdx = curIdx;
      enabled[curIdx].scrollIntoView({ block: "nearest" });
    }
  }

  document.addEventListener(
    "mousedown",
    (e) => {
      if (e.button !== 0) return;
      const target = e.target;
      if (target instanceof HTMLSelectElement) {
        if (target.multiple || target.size > 1) return;
        e.preventDefault();
        target.focus();
        openPop(target);
        return;
      }
      if (popEl && !(target instanceof Node && popEl.contains(target))) {
        closePop(false);
      }
    },
    true,
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (popEl && activeSelect) {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closePop(true);
          return;
        }
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHighlight(highlightIdx < 0 ? 0 : highlightIdx + 1);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHighlight(highlightIdx < 0 ? 0 : highlightIdx - 1);
          return;
        }
        if (e.key === "Enter" || e.key === " ") {
          const btns = getEnabledOptionButtons();
          if (btns[highlightIdx]) {
            e.preventDefault();
            commitOption(activeSelect, btns[highlightIdx].dataset.val ?? "");
          }
          return;
        }
        if (e.key === "Tab") {
          closePop(false);
          return;
        }
      } else if (e.target instanceof HTMLSelectElement) {
        if (e.target.multiple || e.target.size > 1) return;
        if (e.key === " " || e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          openPop(e.target);
        }
      }
    },
    true,
  );

  window.addEventListener("resize", () => closePop(false));
  window.addEventListener("blur", () => closePop(false));
  document.addEventListener(
    "scroll",
    (e) => {
      if (popEl && !(e.target instanceof Node && popEl.contains(e.target))) {
        closePop(false);
      }
    },
    true,
  );
})();
