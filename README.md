<div align="center">
  <br />
  <img src="apps/desktop/renderer/assets/logo-128.png" width="88" height="88" alt="Q Logo" />
  <h1>Q</h1>
  <p><strong>A Local-First Desktop AI Agent</strong><br />Combining refined conversational craft with a deterministic local engineering kernel.</p>

  <p>
    <a href="./README.md"><strong>English</strong></a>
    &nbsp;·&nbsp;
    <a href="./README.zh-CN.md">简体中文</a>
    &nbsp;·&nbsp;
    <a href="https://github.com/caijun-1/q/releases/latest">Download v1.0.0</a>
    &nbsp;·&nbsp;
    <a href="https://caijun-1.github.io/q-site/">Docs &amp; Site</a>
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

## Overview

**Q** is a local-first desktop AI agent built for developers and power users. It pairs an **Electron desktop shell** with a **stdio NDJSON JSON-RPC engineering kernel**. All conversations, long-term memory, SQLite knowledge base indexes, token usage analytics, and API keys stay strictly on your machine — no relay server required.

---

## Key Capabilities

<table>
  <tr>
    <td width="50%" valign="top">
      <strong>Multi-Model &amp; Compare Mode</strong><br />
      Bring your own keys for Anthropic, OpenAI-compatible APIs (DeepSeek, etc.), OpenAI Responses, custom relays, or local Ollama / LM Studio. Run models side by side and adopt the best response in one click.
    </td>
    <td width="50%" valign="top">
      <strong>Token Heatmap &amp; Analytics</strong><br />
      Local SQLite WAL accounting with a 5-level terracotta heatmap, 60fps contribution snake animation, cache-hit savings ring, 24-hour activity peaks, model breakdown filters, and per-day session drill-down.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Deterministic Local Kernel</strong><br />
      Structured code &amp; Markdown chunking with RRF hybrid RAG search, automatic skill routing, content-addressed large output offloading, plan handshakes, and automatic empty-reply self-healing.
    </td>
    <td width="50%" valign="top">
      <strong>Granular Approvals &amp; Privacy Lock</strong><br />
      Three approval tiers (Manual / Auto / Full Access), unified diff previews before file writes, checkpoint rollback, and a Local-Only privacy lock that blocks external network models and web tools.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <strong>Native Desktop Craft</strong><br />
      Full GFM Markdown (tables, blockquotes, task lists, code blocks), custom terracotta controls, bilingual UI (EN / 简体中文), global Quick Bar (<code>Alt+Space</code>), high-DPI tray, and a custom frameless installer/uninstaller.
    </td>
    <td width="50%" valign="top">
      <strong>Extensible Ecosystem</strong><br />
      First-class stdio MCP server management, local plugin loading, built-in office &amp; design skills (DOCX / XLSX / PPTX / PDF / Frontend Design), and unattended scheduled automations.
    </td>
  </tr>
</table>

---

## Architecture

```mermaid
flowchart LR
  UI["Electron Desktop Shell<br/>Frameless UI · Quick Bar · High-DPI Tray"]
  IPC["Preload Bridge &amp;<br/>16ms Frame Batching"]
  Kernel["Q Engineering Kernel<br/>stdio NDJSON JSON-RPC"]
  Providers["Model Providers<br/>Anthropic · OpenAI · Responses · Ollama"]
  Store["Local SQLite WAL<br/>RAG Index · Token Usage · Memory"]
  Tools["Tool Runtime<br/>Diff Guard · Checkpoints · MCP · Skills"]

  UI <--> IPC
  IPC <--> Kernel
  Kernel <--> Providers
  Kernel <--> Store
  Kernel <--> Tools
```

---

## Quick Start

### Option 1 — Windows Installer (Recommended)

Download **`Q-Setup-1.0.0-x64.exe`** from [GitHub Releases](https://github.com/caijun-1/q/releases/latest) and run it directly:

- No administrator privileges required (per-user install)
- Clean light theme by default with Per-Monitor V2 high-DPI rendering
- Uninstaller preserves local chats, token history, and API keys unless explicitly cleared

### Option 2 — Run from Source

Requires **Node.js >= 20**.

```bash
git clone https://github.com/caijun-1/q.git
cd q
npm install
npm run build:kernel
npm run desktop
```

### Build Windows Installer

```bash
npm run dist:win
```

Output: `release/Q-Setup-1.0.0-x64.exe`

---

## Quality Gates & Verification

```bash
npm run typecheck      # TypeScript strict type checking
npm run release:gate   # typecheck + kernel bundle + RAG/Skill/Security eval + cold-start benchmark
npm run smoke:all      # Full kernel and headless Electron UI smoke suite
```

<details>
<summary><strong>Project Structure</strong></summary>

```text
Q/
├── apps/desktop/          # Electron main process, preload bridge, renderer UI & design tokens
├── src/
│   ├── kernel/            # JSON-RPC kernel, session state machine, tools, RAG, skills, usage store
│   ├── providers/         # Anthropic, OpenAI, Responses, and custom endpoint adapters
│   └── prompts/           # Behavior rules and prompt assembly
├── skills/                # Built-in skills (DOCX, XLSX, PPTX, PDF, Frontend Design)
├── installer-ui/          # Native Per-Monitor V2 high-DPI frameless WPF installer & uninstaller
├── scripts/               # Kernel bundler, installer builder, eval gate, and smoke tests
├── site/                  # Documentation & changelog site
└── docs/                  # Release handbook, GitHub publishing guide, and architecture docs
```

</details>

<details>
<summary><strong>Keyboard Shortcuts</strong></summary>

| Shortcut | Action |
| --- | --- |
| `Ctrl+N` | New chat |
| `Ctrl+K` | Command palette &amp; chat search |
| `Ctrl+B` | Toggle sidebar |
| `Ctrl+Shift+B` | Toggle right workbench panel |
| `Ctrl+Shift+M` | Open Mission Control (parallel tasks) |
| `Alt+Space` | Global Quick Bar |
| `Ctrl+,` | Open settings |
| `Esc` | Close modal / stop generation |

</details>

---

## Documentation

- [Release Handbook (更新手册)](./docs/更新手册.md)
- [Release Notes &amp; GitHub Guide (发布说明)](./docs/发布说明.md)
- [GitHub Credential Guide (连接方式说明)](./docs/GitHub连接方式说明.md)

## License

Licensed under the [MIT License](./LICENSE).
