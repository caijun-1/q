<div align="center">
  <br />
  <img src="apps/desktop/renderer/assets/logo-128.png" width="88" height="88" alt="Q Logo" />
  <h1>Q</h1>
  <p><strong>本地优先的桌面智能体</strong><br />融合优雅对话体验与工程级本地执行内核</p>

  <p>
    <a href="./README.md">English</a>
    &nbsp;·&nbsp;
    <a href="./README.zh-CN.md"><strong>简体中文</strong></a>
    &nbsp;·&nbsp;
    <a href="https://github.com/caijun-1/q/releases/latest">下载 v1.0.0</a>
    &nbsp;·&nbsp;
    <a href="https://caijun-1.github.io/q-site/">文档站点</a>
  </p>

  <p>
    <a href="https://github.com/caijun-1/q/releases/latest">
      <img src="https://img.shields.io/badge/release-v1.0.0-d97757?style=flat-square" alt="Release v1.0.0" />
    </a>
    <a href="https://github.com/caijun-1/q/releases">
      <img src="https://img.shields.io/github/downloads/caijun-1/q/total?style=flat-square&color=3d3b39&label=downloads" alt="Downloads" />
    </a>
    <img src="https://img.shields.io/badge/platform-Windows%20x64-3d3b39?style=flat-square" alt="Platform Windows x64" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-2f7a52?style=flat-square" alt="Node >=20" />
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/license-MIT-66645e?style=flat-square" alt="MIT License" />
    </a>
  </p>
</div>

<br />

## 产品概述

**Q** 是一款面向开发者与高频知识工作者的本地优先（Local-First）桌面智能体，采用 **Electron 桌面壳 + stdio NDJSON JSON-RPC 工程内核** 的双进程架构。所有会话记录、长期记忆、本地知识库索引、Token 消耗统计与 API 密钥均严格保存在本机，无需任何中转服务器。

---

## 核心特性

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>多模型自由配置与同屏对比</strong><br />
      支持 Anthropic、OpenAI 兼容（DeepSeek 等）、OpenAI Responses、自定义端点及本机 Ollama / LM Studio；支持多模型同屏对比（Compare Mode）并一键采纳最佳回复。
    </td>
    <td width="50%" valign="top">
      <strong>Token 贪吃蛇热力图与多维洞察</strong><br />
      内置 SQLite WAL 持久化记账，提供 5 级暖陶土热力图、60fps 贪吃蛇动画、缓存命中圆环、24 小时高峰分布、模型占比联动过滤与单日会话下钻。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>确定性本地工程内核</strong><br />
      支持代码与文档结构化分块及 RRF 混合知识库检索（RAG）、Skill 自动路由、大输出内容寻址落盘读取、计划握手以及独立创作任务空回复自愈。
    </td>
    <td width="50%" valign="top">
      <strong>细粒度审批与离线隐私锁</strong><br />
      提供手动审批、自动审批与完全访问三档策略；写入前提供 Unified Diff 变更预览；支持检查点回滚与 Local-Only 离线隐私锁（阻断外网模型与联网工具）。
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>桌面级原生交互与排版</strong><br />
      完整 GFM Markdown（表格、引用块、任务列表、代码块）、专属暖陶土下拉框与开关、中英双语切换、全局快捷栏（<code>Alt+Space</code>）、高分屏托盘与专属浅色超清安装/卸载向导。
    </td>
    <td width="50%" valign="top">
      <strong>可扩展能力生态</strong><br />
      原生支持 stdio MCP 服务器管理、本地插件加载、内置办公与设计技能（DOCX / XLSX / PPTX / PDF / Frontend Design）以及无人值守定时自动化任务。
    </td>
  </tr>
</table>

---

## 系统架构

```mermaid
flowchart LR
  UI["Electron 桌面壳<br/>无边框界面 · 快捷栏 · 高分屏托盘"]
  IPC["Preload 桥接与<br/>16ms 帧聚合通道"]
  Kernel["Q 工程内核<br/>stdio NDJSON JSON-RPC"]
  Providers["多模型适配器<br/>Anthropic · OpenAI · Responses · Ollama"]
  Store["本机 SQLite WAL<br/>混合知识库 · 用量记账 · 长期记忆"]
  Tools["工具运行时<br/>Diff 审批 · 检查点 · MCP · 技能路由"]

  UI <--> IPC
  IPC <--> Kernel
  Kernel <--> Providers
  Kernel <--> Store
  Kernel <--> Tools
```

---

## 快速开始

### 方式一：下载 Windows 安装包（推荐）

前往 [GitHub Releases](https://github.com/caijun-1/q/releases/latest) 下载 **`Q-Setup-1.0.0-x64.exe`**，双击即可安装：

- 无需管理员权限，支持自定义安装目录
- 默认清爽白天主题，内置 Per-Monitor V2 高分屏超清向导
- 卸载时默认安全保留本机对话记录、Token 统计与模型配置

### 方式二：从源码运行

前置要求：**Node.js >= 20**

```bash
git clone https://github.com/caijun-1/q.git
cd q
npm install
npm run build:kernel
npm run desktop
```

### 构建 Windows 安装包

```bash
npm run dist:win
```

打包产物位于 `release/Q-Setup-1.0.0-x64.exe`。

---

## 质量校验与发布门禁

```bash
npm run typecheck      # TypeScript 严格类型检查
npm run release:gate   # typecheck + 内核预编译 + RAG/Skill/安全评估 + 冷启性能基准
npm run smoke:all      # 全量内核与无头 Electron 真机 UI 冒烟测试
```

<details>
<summary><strong>目录结构</strong></summary>

```text
Q/
├── apps/desktop/          # Electron 桌面主进程、预加载桥、渲染层 UI 与设计令牌
├── src/
│   ├── kernel/            # JSON-RPC 内核、会话状态机、工具、RAG、技能、用量统计
│   ├── providers/         # Anthropic / OpenAI / Responses / 自定义端点适配器
│   └── prompts/           # 行为约束与系统提示词组装
├── skills/                # 内置技能清单（DOCX / XLSX / PPTX / PDF / Frontend Design）
├── installer-ui/          # 原生 Per-Monitor V2 高清无边框安装与卸载向导（WPF）
├── scripts/               # 内核预编译、打包脚本、自动化评估门禁与 UI 冒烟测试
├── site/                  # 资料库与更新日志静态站点源码
└── docs/                  # 更新手册、发布说明与架构设计文档
```

</details>

<details>
<summary><strong>常用快捷键</strong></summary>

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+N` | 新建对话 |
| `Ctrl+K` | 命令面板与全量对话搜索 |
| `Ctrl+B` | 收起 / 展开侧边栏 |
| `Ctrl+Shift+B` | 展开 / 收起右侧工作台 |
| `Ctrl+Shift+M` | 打开多任务指挥台 |
| `Alt+Space` | 全局悬浮快捷提问 |
| `Ctrl+,` | 打开设置 |
| `Esc` | 关闭弹窗 / 停止生成 |

</details>

---

## 相关文档

- [更新手册](./docs/更新手册.md) — 版本号规范、5 处同步清单与发版验收流程
- [发布说明与 GitHub 指南](./docs/发布说明.md) — Release 正文规范与发版步骤
- [GitHub 连接方式说明](./docs/GitHub连接方式说明.md) — 凭据与安全约定

## 许可证

本项目基于 [MIT License](./LICENSE) 开源。
