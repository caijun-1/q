<div align="center">
  <img src="apps/desktop/renderer/assets/logo-128.png" width="84" height="84" alt="Q Logo" />
  <h1>Q</h1>
  <p><strong>本地优先的桌面智能体 — 融合优雅对话体验与工程级执行内核</strong></p>

  <p>
    <a href="https://github.com/caijun-1/q/releases/latest">
      <img src="https://img.shields.io/badge/release-v1.0.0-d97757?style=flat-square" alt="Release v1.0.0" />
    </a>
    <img src="https://img.shields.io/badge/platform-Windows%20x64-3d3b39?style=flat-square" alt="Platform Windows" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-2f7a52?style=flat-square" alt="Node >=20" />
    <a href="./LICENSE">
      <img src="https://img.shields.io/badge/license-MIT-66645e?style=flat-square" alt="MIT License" />
    </a>
  </p>
</div>

---

## 产品概述

**Q** 是一款面向开发者与高频知识工作者的本地优先（Local-First）桌面智能体，采用 **Electron 桌面壳 + stdio NDJSON JSON-RPC 工程内核** 的双进程架构。所有会话记录、长期记忆、本地知识库索引、Token 消耗统计与 API 密钥均完全保存在本机，不经过任何第三方中转服务器。

## 核心特性

| 维度 | 核心能力 |
| --- | --- |
| **多模型与对比** | 支持 Anthropic、OpenAI 兼容（DeepSeek 等）、OpenAI Responses、自定义端点及本机 Ollama / LM Studio；支持多模型同屏对比（Compare Mode）与一键采纳。 |
| **Token 洞察与热力图** | 内置 SQLite WAL 持久化用量记账，提供 5 级暖陶土热力图、60fps 贪吃蛇动画、缓存命中圆环、24 小时高峰分布、模型占比联动筛选与单日会话下钻。 |
| **本地工程内核** | 支持结构化代码/文档分块与 RRF 混合知识库检索（RAG）、Skill 自动路由、大输出 CAS 落盘读取、计划握手与纯创作任务空回复自愈。 |
| **安全与可控审批** | 提供手动审批、自动审批与完全访问三档策略；写入前展示 Unified Diff 变更预览；支持检查点回滚与 Local-Only 离线隐私锁。 |
| **桌面原生体验** | 完整 Markdown（表格、引用、任务列表、代码块）、自定义暖陶土下拉框与开关、中英双语切换、全局快捷栏（`Alt+Space`）、高清系统托盘与专属浅色超清安装/卸载向导。 |

---

## 快速开始

### 方式一：下载 Windows 安装包（推荐）

前往 [GitHub Releases](https://github.com/caijun-1/q/releases/latest) 下载 `Q-Setup-1.0.0-x64.exe`，双击即可完成安装（无需管理员权限，默认白天主题，卸载默认保留本机对话与配置）。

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

构建完成后，单文件安装包输出至 `release/Q-Setup-1.0.0-x64.exe`。

---

## 目录结构

```text
Q/
├── apps/desktop/          # Electron 桌面主进程、预加载桥与渲染层 UI
├── src/
│   ├── kernel/            # stdio JSON-RPC 内核、会话状态机、工具、RAG、Skill、用量统计
│   ├── providers/         # Anthropic / OpenAI / Responses / Custom 模型适配器
│   └── prompts/           # 行为约束与系统提示词组装
├── skills/                # 内置技能清单（DOCX / XLSX / PPTX / PDF / Frontend Design 等）
├── installer-ui/          # 原生 Per-Monitor V2 高清无边框安装与卸载向导（WPF）
├── scripts/               # 内核预编译、打包脚本、自动化评估门禁与 UI 冒烟测试
├── site/                  # 资料库与更新日志静态站点源码
└── docs/                  # 更新手册、发布说明与架构设计文档
```

---

## 质量校验与发布门禁

项目内置完整的类型检查、检索与安全评估门禁以及真机 Electron UI 冒烟测试：

```bash
npm run typecheck          # TypeScript 类型检查
npm run release:gate       # typecheck + 内核预编译 + eval:gate + 桌面冷启性能基准
npm run smoke:all          # 全量内核与桌面 UI 冒烟测试
```

---

## 相关文档

- [更新手册](docs/更新手册.md) — 版本号规范、5 处同步检查清单与发版验收流程
- [发布说明与 GitHub 指南](docs/发布说明.md) — Release 正文模板与发版操作流程
- [GitHub 连接方式说明](docs/GitHub连接方式说明.md) — 凭据与安全约定

## 许可证

本项目基于 [MIT License](LICENSE) 开源。
