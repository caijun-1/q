# 增量 PRD：插件市场基础设施 + P1 自主性四件事

> 版本：v0.1（增量）
> 基线：Q v0.4.0（M1–M6 已通过）
> 定位：**只描述本次变更**。已实现能力（8 内置工具、26 个 RPC 方法、7 个通知、18 提示词变体、MCP 客户端、插件宿主、Policy、stdio/WebSocket 传输、Electron 壳）不重复描述，仅在"改造点"处引用。
> 上游依据：《产品设计需求与功能策划.md》第 4 章对标、第 5 章 MoSCoW；用户原话："等之后我会在 GitHub 上面创建一个插件市场（skill、mcp 的），现在先在软件上面创建这些"。

---

## 1. 背景与目标

Q 的工程底座已经能跑（对话、工具循环、Policy 审批、MCP、插件、桌面壳），但存在两个结构性缺口：
一是**能力无法扩展**——第三方能力只能靠用户手动把 `*.mjs` 丢进数据目录，没有一个"能看见、能装、能关掉"的入口，也没有为将来的 GitHub 市场预留契约；
二是**自主性没有产品化**——"先给计划再动手""拆给子代理""复用技能""改完能提交"目前要么完全没有，要么只有提示词层面的约定（`spawn_subagent` 仅在 `rpc.ts` 内联注册，`policy.ts` 有对应风险 case 但工具定义极简）。

本次增量的三条目标（互不重叠）：

| # | 目标 | 一句话衡量 |
|---|---|---|
| G1 | **能力可扩展** | 用户能在 Q 内完成「找 → 装 → 启停 → 卸」三类扩展（plugin / skill / mcp），索引格式可直接托管在 GitHub，将来只改一个 URL 就切到远程 |
| G2 | **自主性闭环** | 计划先行、子代理、技能库、git 提交四件事成为**可审批、可观测、可回滚**的产品能力，而不是模型自觉 |
| G3 | **本地不降级** | 断网、无 git、无外部依赖时，已安装扩展与已装技能仍可管理、可使用；任何远程失败只降级不阻断 |

**本期不做**：远程 PR、Computer Use、多模型自动路由、办公产物生成（见《策划书》第 5 章 Could/Won't）。

---

## 2. 用户故事

### 2.1 开发者（主要用户：写代码、跑仓库）

| # | 故事 | 价值 |
|---|---|---|
| D1 | 作为开发者，我想把一个现成的 MCP server 或 skill 从本地目录"装进"Q，这样我不用再手写 `mcp.json` / 猜插件目录规范 | 降低接入成本 |
| D2 | 作为开发者，我想让 Q 在改代码前先给一份**可批准的计划**，这样我能在它动手前砍掉错误方向 | 减少无用人审与误改 |
| D3 | 作为开发者，我想让 Q 把"查依赖树""跑测试"这类脏活丢给子代理并在主会话只看到摘要，这样上下文不被噪声撑爆 | 长任务不乱 |
| D4 | 作为开发者，我想让 Q 改完后自己 `git status / diff / commit`，我只看 commit message 决定要不要 | 形成最小工程闭环 |

### 2.2 知识工作者（不写代码，用 Q 处理文档/资料/数据）

| # | 故事 | 价值 |
|---|---|---|
| K1 | 作为知识工作者，我想在"扩展"页里像应用商店一样浏览、一键启用「PDF 提取」「表格整理」这类技能，这样我不用理解什么是 MCP | 门槛下探 |
| K2 | 作为知识工作者，我想在 Q 提议做五件事时，直接删掉其中三件再让它继续，而不是只能全盘接受或重开对话 | 可控感 |
| K3 | 作为知识工作者，我想在断网环境（飞机/内网）仍能使用已装好的技能，也不想看到一堆报错 | 可靠 |

### 2.3 团队（多人共享同一套能力配置）

| # | 故事 | 价值 |
|---|---|---|
| T1 | 作为团队负责人，我想把团队的 skill / MCP 索引提交到一个 GitHub repo，成员在 Q 里填这个 URL 就获得同一套能力 | 配置即代码 |
| T2 | 作为团队成员，我想让 Q 的提交遵循团队约定（先 diff 再写 message，只提交已跟踪改动，不乱 `add -A`） | 避免污染仓库 |
| T3 | 作为团队评审者，我想从 Q 导出的 commit message / 变更摘要里直接看懂这次改了什么 | 评审前置 |

---

## 3. 现状基线（增量前提）

> 以下每一项均已在代码中核实；标"待架构师核实"的为不确定项，请勿当作既成事实。

| 模块 | 现状（已核实） | 对本次增量的意义 |
|---|---|---|
| `src/kernel/plugins.ts`（199 行） | `PluginHost` 扫描 `<dataDir>/plugins/*.mjs|*.js`（**不递归、无子目录**）；启用态存 `<dataDir>/plugins.json` 的 `{enabled: string[]}`；内置 4 条（core-tools/mcp/code-mode/providers）不可禁用；`list()` 已返回 `tools[]`、`error` | 已有"启停 + 列举"原语，缺"安装/卸载/校验/来源"，且**只能扫平铺目录** |
| `src/kernel/mcp.ts`（240 行） | `McpClient`（stdio NDJSON JSON-RPC，protocol 2024-11-05，10s 超时）+ `McpManager.connectAll` + `toolAdapters()` 生成 `mcp__<server>__<tool>`；配置 `<dataDir>/mcp.json`，读兼容 `servers`/`mcpServers`，写统一 `servers`；`loadMcpConfig` 坏文件返回空配置 | MCP 条目安装 = 往 `servers` 里写一条 + 重连；**无 per-server 启用开关**（`McpServerDTO.enabled` 恒为 true） |
| `src/protocol/index.ts` | 26 methods + 7 notifications，单源 + `PROTOCOL_SCHEMA`；已有 `mcp/*`(5)、`plugin/*`(3)、`subagent/update` 通知 | **无** `market/*`、`skill/*`、`plan/*`、`git/*`；本次扩协议须同步 `PROTOCOL_SCHEMA` |
| `src/kernel/tools.ts`（767 行） | 8 内置工具；`update_plan` 落盘 `.q/plan.json`（`{step,status}`，status 仅 pending/in_progress/done）；`buildToolPreview` 仅覆盖 `shell`/`apply_patch`/`write_file` | plan 已有存储原语（但无"计划→批准"流程）；git 三工具需新增且需扩预览 |
| `src/kernel/session.ts`（212 行） | `TurnState = idle/assembling/streaming/executing_tools/done/error`；`MAX_STEPS = 8`；每步重取工具列表（供 tool_search 动态注册）；`ask` 走 `onApprovalRequired`，未提供则视为拒绝 | Plan-first 需插入 `planning` / `awaiting_approval` 两态；只读阶段靠工具集裁剪 + Policy 双保险 |
| `src/kernel/policy.ts`（424 行） | 规则分 + 可选模型分（只升不降）+ 云端复核；`spawn_subagent` 有 case（40 分），`remember` 有 case，**无 `git_*` case**；`mcp__*` 恒 ask；路径越界升 90；`deny` 模式优先级最高 | 需新增 git 工具风险档；plan 模式需"强制只读"决策入口 |
| `src/kernel/rpc.ts`（612 行） | `createTools(depth)` 在 `depth=0` 才注入 `spawn_subagent`（防递归）；子代理实现**仅 `task` 一个参数**、强制 `approvalPolicy: "auto"`、返回全文而非摘要、无工具/模型限制；`remember` 亦在 rpc 内联 | 子代理"存在但极简"，本次是**升级**不是新建；`auto` 透传是安全缺口须收口 |
| `src/kernel/features.ts` | 5 flags：`mcp/tool_search/code_mode/policy_model_score/cloud_review`，env 两级覆盖 | 本次新增能力是否要 flag 灰度，待架构师定（建议 `market` 与 `plan_mode` 各加一档） |
| `src/kernel/project.ts` | 自动读 `AGENTS.md/Q.md/CLAUDE.md`（上溯 3 层，8000 字上限）+ `searchProjectTool` | 技能"生效"可复用这套注入机制；工作区级技能有先例可循 |
| `src/cli.ts` | `run` / `app-server`（stdio + `--transport ws`）/ `debug schema|models|prompt-input|refresh-prompt`；**无** plugin/mcp/skill/market/git 子命令 | CLI 触点全部新增 |
| `apps/desktop` | 设置页 9 个：general/inference/approval/shortcuts/memory/automation/**plugins**/data/about；plugins 页已有 `pluginList`+`mcpList`+`mcpAdd`+`pluginReload`；**已有子代理面板**（监听 `subagent/update`）；无 plan 卡片、无 git 卡片 | 扩展页 = 改造现有 plugins 页；plan/git 卡片为新增 |
| 打包脚本 | 14 个 smoke 脚本，`smoke:m6` 覆盖 MCP；无 market/plan/git smoke | 每条 P0 必须配 smoke（验收底线） |
| 数据目录 | `resolveDataDir()` = `FUSION_DATA_DIR` 或 `cwd/.fusion-data` | market 目录宜挂在此处（见待确认 Q2） |

---

## 4. 需求池

### 4.1 P0（本期必须，缺一不可用）

| # | 需求 | 说明 | 验收标准（怎样算可用） |
|---|---|---|---|
| **P0-1** | 市场索引与本地 catalog | 定义 `market/index.json` 格式（见 §6.1）；`market/list` 返回「索引条目 + 本机安装态」合并视图；加载时逐条校验 manifest | ① 四条坏样例（`id` 非法、`type` 非法、`entry` 越出条目目录、`version` 空）被逐条拒绝并返回 `itemId + reason`，**其余条目仍正常列出**（单条坏不拖垮整表）；② 索引文件缺失/整体非法时返回空列表 + `error`，不抛异常；③ `npm run smoke:market` 断言上述 4 坏 1 好 + `typecheck` 0 错误 |
| **P0-2** | 条目安装与卸载（本地目录源） | `market/install`：源为本地目录（含 `manifest.json` 的条目目录），按 type 分派落盘；`market/remove` 卸载并清理运行时注册 | ① 三类条目各装一次成功：plugin → 出现在 `plugin/list` 且可启用；skill → 出现在 `skill/list`；mcp → 写进 `mcp.json` 并重连成功；② 安装失败（目录不存在、manifest 缺失、id 冲突）时**本机状态零变更**并返回可读原因；③ 目标目录已存在同名条目时按版本策略处理（同版本→提示已安装，异版本→需显式 `force`），不得静默覆盖 |
| **P0-3** | 已装条目启停 | 一个开关控制"是否加载"，三类条目行为一致：plugin 走 `PluginHost.setEnabled`、mcp 走配置移除+重连（或 per-server 开关）、skill 走启用态 | ① 停用后：plugin 工具从 `tools/list` 消失、mcp 工具消失、对应 skill 从 `skill/list` 的 `available` 变 `disabled`；② 重新启用后无需重启进程即恢复；③ 启用态**只有一个事实来源**（见待确认 Q1），重启应用后状态不丢、不互相覆盖 |
| **P0-4** | 技能库骨架（运行时侧） | skill = 目录 + `SKILL.md`（front-matter + Markdown 正文，见 §6.3）；`skill/list` 列举；技能对 agent 生效有两条路径：**自动注入摘要清单** + **按需读取正文**（新建 `skill_use` 工具） | ① 启用 3 个技能后，系统提示词中出现「技能清单」（仅 name+description，不含全文，字数可控）；② agent 调用 `skill_use(name)` 拿到正文指令后能照做，工具白名单生效（技能声明之外的工具调用被拒）；③ 技能 front-matter 非法（缺 name/description）时该技能标记 `error` 且不注入，其余技能正常 |
| **P0-5** | 计划先行模式（Plan-first） | `turn/start` 支持 `mode: "plan"`；进入 `planning`（只读）→ 产出结构化计划 → 通知 `plan/proposed` → `awaiting_approval`；支持 `plan/approve`（可带编辑后的步骤）、`plan/replan`（继续规划）、`plan/cancel` | ① plan 模式下 `write_file/apply_patch/shell/git_commit` 等写类调用**双重拦截**（工具集不含 + Policy 强制 deny，reason 含 `plan_mode_readonly`），日志可查；② 批准后在同一 `turnId` 内继续执行，**不重放上下文**；③ 用户编辑步骤后执行阶段严格按编辑后的步骤走（步骤数变化也不报错）；④ `plan/cancel` 后 turn 干净结束（`stopReason=cancelled`），无残留工具调用；⑤ 只读阶段至少有一次 `read_file`/`list_files` 探索才允许出计划（纯空计划被拒） |
| **P0-6** | 子代理编排升级 | 把 `rpc.ts` 内联的极简 `spawn_subagent` 升级为正式工具：参数 `task`（必填）、`tools?`（工具白名单）、`model?`、`maxSteps?`；输出结构化摘要；事件扩展 | ① 子代理拥有独立 Session（不复用父 messages），主会话只收到**结构化摘要**（`ok/summary/steps/toolsUsed/filesTouched`）而非全文；② 白名单外的工具调用被子代理拒绝，父会话可读该拒绝记录；③ 子代理**不能再 spawn 子代理**（`depth≥1` 移除该工具，沿用现有机制）；④ 子代理内的写操作在无交互审批的情况下**默认拒绝**（现状是强制 `auto`，必须改），且该决策在事件里可见；⑤ `subagent/update` 至少覆盖 running/done/error 三态并带 `steps`；⑥ 子代理超 `maxSteps` 时返回部分结果 + 明确超限说明，不静默截断 |
| **P0-7** | git 提交闭环 | 新增三工具：`git_status`、`git_diff`、`git_commit`；`git_commit` 过 Policy（写操作），禁止 `push`/`reset --hard`/`rebase`/`--amend`（第一期） | ① `git_status` 返回分支 + 变更文件清单（含 untracked 标记）；`git_diff` 支持 `path`/`staged`/`stat`，超大 diff 截断并标记 `truncated`；② `git_commit` 缺 `message` 直接报错（不做隐式生成）；③ 提交范围默认 `git add -u`（仅已跟踪改动），新增文件必须显式给 `paths`——**验收方式**：造一个"新增文件 + 修改文件"场景，默认提交只进修改的那个；④ 非 git 仓库/无 git 可执行文件时返回可读错误且不崩溃（降级）；⑤ Policy：`git_commit` 风险 ≥45（`ask` 模式必须弹审批），`ask` 被拒后**不得落库**（`git status` 复查无新 commit）；⑥ diff 预览复用 `buildToolPreview`（commit 前展示将要提交的文件清单） |

### 4.2 P1（应当，本期尽量）

| # | 需求 | 验收标准 |
|---|---|---|
| **P1-1** | 远程索引同步（GitHub 托管友好） | `market/sync` 拉取远程 `index.json`（配置项一个 URL）；成功则落 `index.cache.json` + 记 `lastSyncAt`/`etag`；失败则保留缓存并标 `stale:true`，**已装条目管理完全不受影响**；超时（建议 5s）不阻塞 UI |
| **P1-2** | git 源安装 | 条目 `source.kind="git"` 时 `market/install` 先 clone 到临时目录再校验再落位；clone 失败/超时/校验不过时临时目录清理干净，本机状态零变更 |
| **P1-3** | 市场检索与详情 | 支持关键词（name/description/tags）+ 类型筛选；列表按"已安装优先、名称序"稳定排序；详情面板展示来源、版本、权限声明（需要哪些工具/是否联网） |
| **P1-4** | 安装后自检 | 安装完成后自动跑一次轻量自检：mcp → `McpClient.connect` + `tools/list`（复用 `mcp/test` 能力）；plugin → 尝试 import 检查 `register` 导出；skill → front-matter 解析。自检失败=安装成功但标 `error`，并给出修复提示，不自动卸载 |
| **P1-5** | 计划落盘与跨轮续跑 | 计划写入 `.q/plan.json` 并复用 `update_plan` 的步骤状态；下一轮对话能读到"上次未完成计划"并询问是否续跑；plan 结构向后兼容现有 `{step,status}`（新增字段只能是可选的） |
| **P1-6** | 子代理可取消与进度 | 父 turn 取消时子代理一并终止；`subagent/update` 增加 `toolsUsed`/`summary`/`error` 可选字段（向后兼容）；桌面子代理面板显示摘要而非空 |

### 4.3 P2（可选，进 backlog）

| # | 需求 | 说明 |
|---|---|---|
| **P2-1** | git push / PR 描述导出 | 仅本地生成 PR 描述文案 + 可选 `push`（默认关）；远端 PR 调用不做 |
| **P2-2** | 市场可信标记 | 官方标记、作者签名、下载量；本期只留字段不实现校验 |
| **P2-3** | 批量更新与升级提示 | 已装版本 vs 索引版本对比 + 一键升级 |
| **P2-4** | 技能携带脚本的沙箱执行 | skill 目录内 `scripts/` 的执行边界（是否复用 `code_mode`，待架构师评估） |
| **P2-5** | 子代理并行 fan-out | 多子代理并行 + 结果合并；依赖 P0-6 落地后再评估 token 成本 |
| **P2-6** | 团队共享导出 | 把本机已装 skill 导出为可提交 repo 的目录结构（一键"打包给团队"） |

**计数：P0 7 条 / P1 6 条 / P2 6 条 = 19 条。**

---

## 5. 与现有模块的增量关系

| 文件 / 模块 | 变更类型 | 增量内容 | 风险与注意 |
|---|---|---|---|
| `src/kernel/market.ts`（新） | 新增 | 索引加载/校验/合并安装态；`install/remove/setEnabled/sync` | 不把"安装态"写进索引文件（远程同步会覆盖），见 §6.2 |
| `src/kernel/skills.ts`（新） | 新增 | `SKILL.md` 解析、技能注册表、提示词清单注入、`skill_use` 工具 | 注入必须限字数，避免挤占上下文 |
| `src/kernel/git.ts`（新） | 新增 | 三个 git 命令的封装（`execFile` 直调，不经 shell） | 只读命令与写命令分开导出，便于 Policy 区分 |
| `src/kernel/plan.ts`（新） | 新增 | 计划结构、只读工具白名单、计划→消息的渲染 | 与 `update_plan` 的 `.q/plan.json` 复用，不新造第二份存储 |
| `src/kernel/plugins.ts` | **改造** | ① 支持二级来源（市场安装目录，当前只扫平铺 `plugins/*.mjs`）；② 启用态支持外部数据源（见待确认 Q1）；③ 暴露 `register` 导出检测供 P1-4 自检 | 内置 4 条仍不可禁用，行为不变 |
| `src/kernel/mcp.ts` | **改造** | ① per-server 启用开关（`McpServerDTO.enabled` 目前恒 true）；② 新增 `addServer/removeServer` 供 market 调用（rpc 内联逻辑上收，避免两处写 `mcp.json`） | 保持 `loadMcpConfig` 坏文件容错语义不变 |
| `src/kernel/session.ts` | **改造** | ① `TurnState` 增加 `planning` / `awaiting_approval`；② `TurnOptions` 增加 `mode: "normal"\|"plan"`；③ 计划批准后的续跑分支（同 turnId） | 现有 6 态语义与 `MAX_STEPS=8` 不变；子代理复用同一 `Session`，勿破坏 `depth` 语义 |
| `src/kernel/policy.ts` | **改造** | ① 新增 `git_status/git_diff/git_commit/skill_use` case（含风险分档）；② 新增 plan 模式强制只读（`plan_mode_readonly`） | 云端复核白名单不变（不得新增外发字段）；`deny` 模式优先级保持最高 |
| `src/protocol/index.ts` | **改造** | 新增 methods：`market/list|install|remove|set|sync|validate`、`skill/list|get`、`plan/approve|replan|cancel`（`mcp/*`、`plugin/*` 已存在，不重复加）；新增 notifications：`plan/proposed`（`subagent/update`、`schedule/event` 已存在，仅扩 payload 可选字段）；同步 `PROTOCOL_SCHEMA` | 单一事实来源，禁止在 rpc 里硬编码方法名；扩 payload 必须向后兼容 |
| `src/kernel/rpc.ts` | **改造** | ① 新方法路由；② `spawn_subagent` 从内联迁到独立模块并以新签名注册（旧 `task` 单参调用保持可用）；③ `createTools` 增加技能感知（注入 `skill_use`） | `createTools(depth)` 是子代理隔离的关键，改动后必须回归防递归 |
| `src/kernel/tools.ts` | **改造** | ① 工厂函数注册 git 三工具（默认可关）；② `buildToolPreview` 增加 `git_commit` 预览（待提交文件清单） | 现有 8 工具行为不变 |
| `src/kernel/features.ts` | **改造（小）** | 建议新增 `market`、`plan_mode` 两个 flag 便于灰度 | 默认值待架构师定；`FUSION_FEATURES` 白名单语义不变 |
| `src/cli.ts` | **改造** | 新增 `market` / `skill` / `git` 子命令组；`run --mode plan` | 保持 `parseArgs` 现有风格，不引入新依赖 |
| `apps/desktop/renderer/*` | **改造 + 新增** | ① plugins 页改造为「扩展」页（三 tab）；② 新增 Plan 卡片；③ 新增 Git 提交卡片；④ 子代理面板改显示摘要 | 现有 `pluginList/mcpList/mcpAdd/pluginReload` 元素 id 尽量保留，减少回归面 |
| `scripts/smoke-market.ts`、`smoke-plan.ts`、`smoke-git.ts`、`smoke-skill.ts`（新） | 新增 | 每条 P0 至少一个 smoke | 必须断言真实行为，禁止空跑 |
| 不动 | — | 提示词装配（assembler/source）、Provider 适配、传输层、记忆、定时任务、云端复核 | 本次不碰，避免叠加风险 |

---

## 6. UI / CLI 触点

### 6.1 桌面端

| 位置 | 改动 | 内容 |
|---|---|---|
| 侧边栏 / 工具栏 | 新增 | **模式切换器**：自动 / 计划（键盘 `Shift+Tab` 循环，与现有快捷键体系一致） |
| 设置 → 扩展（原"插件"页改名） | 改造 | 三 tab：**已安装 / 市场 / 来源**；顶部搜索框 + 类型筛选 + 同步按钮 + 离线 `stale` 徽标；卡片显示名称/类型/版本/来源/启用开关/卸载；详情抽屉显示权限声明 |
| 设置 → 扩展 → 来源 | 新增 | 索引来源配置（本地路径 / 远程 URL），显示 `lastSyncAt` 与上次错误 |
| 会话流 | 新增 | **Plan 卡片**：步骤列表（可勾选/删除/改文字）+ 三个按钮「批准执行 / 继续规划 / 取消」；approved 后原地折叠为"已批准计划" |
| 会话流 | 新增（增强） | **子代理卡片**：阶段/步骤数/工具数/摘要，可展开；已有面板改显示摘要 |
| 会话流 | 新增 | **Git 提交卡片**：变更文件清单 + diff 摘要 + commit message 输入框 + 「提交」按钮（走审批弹窗，与现有 `tool/approve` 一致） |
| 审批弹窗 | 复用 | git_commit 走现有审批通道，不新造弹窗 |

### 6.2 CLI（对应 `src/cli.ts`）

| 命令 | 说明 | 备注 |
|---|---|---|
| `q market list [--type skill\|plugin\|mcp]` | 列索引 + 安装态 | 输出人读表格 + `--json` |
| `q market install <本地目录\|id> [--force]` | 安装 | 失败退出码非 0，stderr 带原因 |
| `q market remove <id>` / `q market enable|disable <id>` | 卸载 / 启停 | 与桌面端同一 RPC |
| `q market sync [--index <url>]` | 同步索引 | 失败仅告警，退出码 0（降级） |
| `q skill list` / `q skill show <id>` | 技能列举 / 看正文 | 便于排查注入问题 |
| `q run --mode plan "<任务>"` | 单轮计划模式 | 终端打印计划后询问 `y/N/e(编辑)`，复用现有 `makeApprovalHandler` 的 readline 风格 |
| `q git status|diff|commit -m "<msg>"` | 直接操作 | 便于不启动 UI 时验证与救急 |
| `q debug schema` | 已存在 | 必须反映全部新方法/通知（验收点） |

---

## 7. 数据与文件格式草案

> 仅定义**产品契约**（字段与语义），具体 IO/并发/校验实现由架构师定。

### 7.1 目录布局

```
<dataDir>/                       # resolveDataDir(): FUSION_DATA_DIR 或 cwd/.fusion-data
├── plugins/                     # 已存在：平铺 *.mjs（保持兼容）
├── plugins.json                 # 已存在：{enabled: string[]}（见 Q1）
├── mcp.json                     # 已存在：{servers: {...}}
├── market/
│   ├── index.json               # 当前生效索引（本地提供或远程同步写入）
│   ├── index.cache.json         # 远程同步缓存（P1-1）
│   ├── index.meta.json          # {sourceUrl, lastSyncAt, etag, stale}
│   ├── installed.json           # 本机安装态（唯一事实来源，见 §7.2）
│   └── items/<id>/              # 安装落盘：manifest.json + entry 文件
└── skills/                      # 技能库（启用后可见）
    └── <id>/SKILL.md
```

### 7.2 市场索引 `market/index.json`

```json
{
  "schemaVersion": 1,
  "name": "Q Marketplace",
  "updatedAt": "2026-11-30T00:00:00.000Z",
  "items": [
    {
      "id": "pdf-extract",
      "name": "PDF 提取",
      "type": "skill",
      "version": "1.0.0",
      "description": "从 PDF 提取正文与表格，输出 Markdown",
      "author": "team-q",
      "tags": ["pdf", "doc"],
      "source": { "kind": "local-dir", "path": "./items/pdf-extract" },
      "entry": "SKILL.md",
      "minAppVersion": "0.4.0",
      "permissions": { "tools": ["read_file", "write_file"], "network": false },
      "checksum": "sha256:..."
    }
  ]
}
```

字段约束（校验时必须逐条判定）：
- `id`：`^[a-z0-9][a-z0-9._-]{1,63}$`，全局唯一（同一 `id` 不同 `type` 也视为冲突）
- `type`：`plugin | skill | mcp`（枚举外拒绝）
- `version`：非空；同 `id` 重复时按"安装态优先展示索引版本"处理
- `source.kind`：`local-dir | git | builtin`；`git` 需 `url`（+ 可选 `ref`）
- `entry`：相对路径，**解析后必须仍在条目目录内**（拒绝 `..` 与绝对路径）
- `permissions`：仅声明用途，本期不强制校验（P2 才考虑执行）

### 7.3 安装态 `market/installed.json`

```json
{
  "schemaVersion": 1,
  "items": [
    {
      "id": "pdf-extract",
      "type": "skill",
      "version": "1.0.0",
      "path": "market/items/pdf-extract",
      "source": { "kind": "local-dir", "path": "D:/skills/pdf-extract" },
      "installedAt": "2026-11-30T03:00:00.000Z",
      "enabled": true,
      "checksum": "sha256:...",
      "error": null
    }
  ]
}
```

关键原则：**索引是"可被远程替换的目录"，安装态是"本机事实"**，二者物理分离——远程同步/索引损坏不会抹掉本机安装记录。

### 7.4 技能 `SKILL.md`

```markdown
---
id: pdf-extract
name: PDF 提取
version: 1.0.0
description: 从 PDF 提取正文与表格，输出 Markdown（一句话，用于提示词清单）
tools: [read_file, write_file]      # 白名单，缺省=只读工具
model: inherit                      # inherit | 具体 slug
tags: [pdf, doc]
---

## 何时使用
用户要求从 PDF 提取内容时使用本技能。

## 步骤
1. 用 read_file 读取目标文件...
2. 输出结构化 Markdown，保留表格...
```

- 与 Codex / Claude Skills 的"目录 + SKILL.md"形态一致，可直接放 GitHub repo。
- `tools` 缺省为只读子集；声明外的工具调用被拒（P0-4 验收③）。
- 注入策略：仅注入 `name + description` 清单（建议 ≤200 字/条，总计 ≤2000 字），正文由 `skill_use` 按需读取。

### 7.5 mcp 条目 `manifest.json`（`type="mcp"`）

```json
{
  "id": "filesystem-mcp",
  "name": "Filesystem MCP",
  "type": "mcp",
  "version": "0.1.0",
  "server": {
    "name": "filesystem",
    "command": "npx",
    "args": ["-y", "@modelcontextprotocol/server-filesystem", "{workspace}"],
    "env": {}
  }
}
```

- 安装 = 把 `server` 合并进 `mcp.json` 的 `servers.<name>` 并重连（与现有 `mcp/add` 等价）。
- `{workspace}` 为占位符（安装时替换为当前工作目录）；`env` 是否允许携带密钥见待确认 Q6。

### 7.6 计划结构（`plan/proposed` 通知 payload）

```json
{
  "turnId": "…",
  "planId": "plan_xxx",
  "mode": "plan",
  "steps": [{ "step": "读取 src/kernel/session.ts", "status": "pending" }],
  "explored": ["read_file:src/kernel/session.ts", "list_files:src/kernel"],
  "readonly": true
}
```

---

## 8. 落地顺序建议（供架构师与排期参考）

1. **先定契约**：§7 三个格式 + §5 协议新增方法签名（阻塞项，其它都依赖）
2. **市场最小闭环**：P0-1 → P0-2 → P0-3（同步改动 plugins.ts / mcp.ts）
3. **技能运行时**：P0-4（依赖 P0-1/2 的分发侧，但可并行做解析与注入）
4. **自主性三件**：P0-5（session 状态机）→ P0-6（子代理收口）→ P0-7（git，最独立可并行）
5. **P1 按此顺序**：P1-4 自检 → P1-1 远程同步 → P1-3 检索 → P1-2 git 安装 → P1-5 / P1-6

对应《策划书》里程碑：P0 覆盖 M7（计划先行 + 子代理）+ M8 的 skill 与 git 部分；市场基础设施为策划书未列的新增范围（建议记为 M7 的并行"横向能力"）。

---

## 9. 待确认问题（需主理人拍板）

| # | 问题 | 选项与建议 |
|---|---|---|
| **Q1** | **启用态的唯一事实来源**：现在 plugin 的启用态在 `plugins.json`，新增 `installed.json` 会形成双源 | A) 收敛到 `installed.json`，`plugins.json` 仅兼容读取 + 一次性迁移（**建议**）；B) 保持 `plugins.json` 为主、`installed.json` 只记安装；C) 两处都写并做一致性校验（复杂，不推荐） |
| **Q2** | **索引的权威位置**：放应用数据目录还是工作区 | A) 仅 `<dataDir>/market/`（简单，但团队共享需手工分发）；B) 支持工作区优先级：`<cwd>/.q/market.json` > `<dataDir>/market/index.json` > 内嵌空索引（**建议**，团队场景才成立）；C) 只认远程 URL（与"本地优先"冲突，不推荐） |
| **Q3** | **Plan 批准后是否复用同一 turn** | A) 复用同一 `turnId` 继续（上下文不丢，但状态机与取消语义更复杂，**建议**）；B) 新起 turn，把计划作为 history 带入（可观测更清晰，代价是上下文重放 + 双 turn 计数） |
| **Q4** | **子代理内的写操作审批边界**：现状是强制 `approvalPolicy="auto"`（等于无审批放行写操作） | A) 无交互审批 → 写操作默认 deny、只读放行（**建议**，安全优先）；B) 继承父会话策略（父为 auto 时仍隐式放行，风险高）；C) 子代理写操作排队回父会话等人工审批（体验重，P1 再议） |
| **Q5** | **`git_commit` 的默认提交范围与禁用项** | 建议：默认 `git add -u`（仅已跟踪改动），新增文件必须显式 `paths`；第一期禁用 `push` / `reset --hard` / `rebase` / `--amend`。请确认是否允许 `--amend`（团队常见但会改写历史） |
| **Q6** | **MCP/Skill 条目携带 `env`（可能含 API key）与占位符** | A) 允许 `env` 但落盘时对 `*_KEY/*_TOKEN/*_SECRET` 键在 UI 显示为掩码，索引文件里不落明文（**建议**）；B) 条目禁止携带 `env`，一律由用户在设置里手填；C) 不限制（有泄漏风险，不推荐） |
| **Q7**（补充） | 对外文案是否直接叫「插件市场」 | 建议 UI 用「扩展 / Extensions」，市场 tab 叫「市场」；"插件市场"作为内部/宣传用语，避免用户误以为只有 plugin。请确认品牌口径 |

---

## 10. 验收底线（沿用《策划书》§6.2，本期同样适用）

一条需求算「可用」必须同时满足：① 有真实实现（非 mock/占位）；② 有 smoke 断言真实行为且 `typecheck` 零错误；③ 有降级路径（断网/无 git/命令缺失不崩溃）；④ 有可观测入口（`turn/tool_call` 事件或 `debug schema` 可查）。

**本期额外两条**：
- 桌面端 Plan 卡片、Git 卡片、扩展页三处 GUI 交互在无 GUI 环境无法实测，须如实标注"待人工验收"，不得宣称通过。
- 所有新增方法必须出现在 `q debug schema` 输出中（协议单源不容许旁路）。
