/**
 * smoke-v1-ui：真实 Electron 进程端到端验证 v1.0 Phase 1 新能力：
 *   1. Local-Only 隐私锁按钮（#privacyBtn）点击切换并同步状态；
 *   2. Checkpoint 检查点徽标（.cp-pill）渲染与预览弹窗（#cpModal）打开/关闭；
 *   3. Quick Bar（quickbar.html）独立窗口加载与 promoteFromQuickBar 接续到主工作台。
 *
 * 运行：npm run smoke:v1-ui
 */
const path = require("path");
const { app, BrowserWindow, ipcMain } = require("electron");

const ROOT = path.resolve(__dirname, "..");
const INDEX = path.join(ROOT, "apps/desktop/renderer/index.html");
const QUICKBAR = path.join(ROOT, "apps/desktop/renderer/quickbar.html");
const PRELOAD = path.join(ROOT, "apps/desktop/preload.cjs");

let failed = 0;
const lines = [];
function check(ok, label, extra) {
  lines.push(`${ok ? "OK" : "FAIL"}: ${label}${ok || extra === undefined ? "" : ` → ${JSON.stringify(extra)}`}`);
  if (!ok) failed++;
}

app.whenReady().then(async () => {
  let localOnly = false;
  const win = new BrowserWindow({
    width: 1120,
    height: 760,
    show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false },
  });
  const qbWin = new BrowserWindow({
    width: 640,
    height: 400,
    show: false,
    webPreferences: { preload: PRELOAD, contextIsolation: true, nodeIntegration: false },
  });

  // 最小化 stub：只响应本用例用到的 IPC 与 RPC
  ipcMain.handle("provider-config:get", () => ({ provider: "mock", model: "mock-echo-1", baseUrl: "" }));
  ipcMain.handle("workspace:get", () => ROOT);
  ipcMain.handle("workspace:list", () => ["package.json", "src/cli.ts"]);
  ipcMain.handle("app-settings:get", () => ({ minimizeToTray: false, autoLaunch: false, zoom: 100, notifyDone: false, notifyBackground: true }));
  ipcMain.handle("app-info:get", () => ({ version: "0.9.0", electron: process.versions.electron, platform: process.platform }));
  ipcMain.handle("runtime:probe", () => ({ installed: false }));
  ipcMain.handle("quickbar:promote", (_e, payload) => {
    win.webContents.send("quickbar:promoted", payload || {});
    return { promoted: true };
  });
  ipcMain.handle("quickbar:hide", () => ({ visible: false }));
  ipcMain.on("rpc", (event, raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const reply = (result) => event.sender.send("rpc-line", JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    if (msg.method === "privacy/get") return reply({ localOnly });
    if (msg.method === "privacy/set") {
      localOnly = Boolean(msg.params?.localOnly);
      return reply({ localOnly });
    }
    if (msg.method === "checkpoint/diff") {
      return reply({
        checkpointId: msg.params?.checkpointId || "cp_test",
        files: [{ path: "demo.txt", status: "modified", added: 2, removed: 1, preview: "- old\n+ new" }],
      });
    }
    if (msg.method === "subagent/fanout") {
      return reply({
        results: (msg.params?.tasks || []).map((t, i) => ({
          taskId: `sub_${i + 1}`,
          turnId: "turn_1",
          task: t.task,
          status: "done",
          steps: 1,
          toolsUsed: ["read_file"],
          summary: `完成：${t.task}`,
          startedAt: 1000,
          endedAt: 1050,
        })),
      });
    }
    if (msg.method === "mission/list") {
      return reply({
        tasks: [
          {
            taskId: "sub_1",
            turnId: "turn_1",
            task: "并发任务 A",
            status: "done",
            steps: 1,
            toolsUsed: ["read_file"],
            summary: "完成：并发任务 A",
            startedAt: 1000,
            endedAt: 1050,
          },
          {
            taskId: "sub_2",
            turnId: "turn_1",
            task: "并发任务 B",
            status: "done",
            steps: 2,
            toolsUsed: ["list_files"],
            summary: "完成：并发任务 B",
            startedAt: 1000,
            endedAt: 1080,
          },
        ],
      });
    }
    if (msg.method === "harness/list") {
      return reply({
        harnesses: [
          { id: "codex", name: "Codex CLI", vendor: "OpenAI", installed: true, builtin: true, transport: "cli-ndjson", version: "1.0.0" },
          { id: "claude", name: "Claude Code", vendor: "Anthropic", installed: true, builtin: true, transport: "cli-ndjson", version: "2.0.0", models: ["claude-opus-4-5", "claude-sonnet-4-5"] },
          { id: "antigravity", name: "Antigravity", vendor: "Google", installed: true, builtin: true, transport: "python-sdk", version: "44.9.1 (桌面端)", models: ["Gemini 4 Neon", "Gemini 4 Carbon", "Gemini 4 Hydrogen", "Claude Opus 5.5", "Claude Sonnet 5.5"] },
          { id: "trae", name: "TRAE", vendor: "ByteDance", installed: true, builtin: true, transport: "cli-text", version: "1.0.0" },
          { id: "workbuddy", name: "WorkBuddy", vendor: "Tencent", installed: true, builtin: true, transport: "cli-text", version: "1.0.0" },
          { id: "kimi", name: "Kimi", vendor: "Moonshot AI", installed: true, builtin: true, transport: "cli-ndjson", version: "1.0.0" },
          { id: "gemini", name: "Gemini CLI", vendor: "Google", installed: false, builtin: true, transport: "cli-ndjson", setupHint: "npm i -g @google/gemini-cli" },
        ],
      });
    }
    if (msg.method === "harness/register") {
      return reply({
        id: msg.params?.id || "custom-acp",
        name: msg.params?.name || "Custom ACP",
        vendor: "Custom",
        installed: true,
        builtin: false,
        transport: msg.params?.transport || "acp",
      });
    }
    return reply({});
  });

  await win.loadFile(INDEX);
  await qbWin.loadFile(QUICKBAR);

  const mainRes = await win.webContents.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const q = (s) => document.querySelector(s);
    const btn = q("#privacyBtn");
    const beforePressed = btn?.getAttribute("aria-pressed");
    btn?.click();
    await sleep(60);
    const afterPressed = btn?.getAttribute("aria-pressed");

    window.attachCheckpointPill?.({ checkpointId: "cp_demo01", files: [{ path: "demo.txt", existedBefore: true }] });
    await sleep(30);
    const pill = q(".cp-pill");
    pill?.click();
    await sleep(60);
    const modalVisible = !q("#cpModal")?.hidden;
    const diffText = q("#cpDiffBox")?.textContent || "";
    q("#closeCpModal")?.click();
    await sleep(30);
    const modalClosed = Boolean(q("#cpModal")?.hidden);

    return {
      hasBtn: Boolean(btn),
      beforePressed,
      afterPressed,
      hasPill: Boolean(pill),
      modalVisible,
      hasDiffText: diffText.includes("+ new"),
      modalClosed,
    };
  })()`);

  check(mainRes.hasBtn, "主窗口存在 #privacyBtn 隐私锁按钮");
  check(mainRes.beforePressed === "false" && mainRes.afterPressed === "true", "点击 #privacyBtn 切换 Local-Only 状态", mainRes);
  check(mainRes.hasPill, "Checkpoint 检查点徽标渲染成功");
  check(mainRes.modalVisible && mainRes.hasDiffText && mainRes.modalClosed, "Checkpoint 差异预览弹窗打开与关闭正常", mainRes);

  const qbRes = await qbWin.webContents.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const input = document.querySelector("#qbInput");
    const promote = document.querySelector("#qbPromote");
    if (!input || !promote) return { ok: false };
    input.value = "来自 Quick Bar 的测试任务";
    promote.click();
    await sleep(60);
    return { ok: true };
  })()`);
  check(qbRes.ok, "Quick Bar 窗口加载并触发主工作台展开");

  const promotedVal = await win.webContents.executeJavaScript(`document.querySelector("#input")?.value || ""`);
  check(promotedVal === "来自 Quick Bar 的测试任务", "主工作台成功接收 Quick Bar 提升的输入内容", { promotedVal });

  const phase2Ui = await win.webContents.executeJavaScript(`(async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const q = (s) => document.querySelector(s);
    const input = q("#input");
    input.value = "@git";
    input.setSelectionRange(4, 4);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await sleep(60);
    const atVisible = !q("#atMenu")?.hidden;
    const firstAt = q("#atMenu .at-item");
    if (firstAt) firstAt.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    await sleep(30);
    const afterAtVal = input.value;

    window.openArtifactPreview?.("沙箱测试", "<h1>Hello Q</h1>", "html");
    await sleep(40);
    const frame = q(".sp-sandbox-frame");
    const sandboxAttr = frame?.getAttribute("sandbox");
    const sideOpen = !q("#sidePanel")?.hidden;

    const cmpBtn = q("#compareBtn");
    cmpBtn?.click();
    await sleep(30);
    const cmpPressed = cmpBtn?.getAttribute("aria-pressed");
    await window.runCompareTurn?.("对比测试问题", ["claude-sonnet", "gpt-4o"]);
    await sleep(50);
    const cmpCards = document.querySelectorAll(".compare-card").length;

    q("#missionBtn")?.click();
    await sleep(60);
    const missionOpen = !q("#missionModal")?.hidden;
    const missionInput = q("#missionTasksInput");
    if (missionInput) missionInput.value = "并发任务 A\\n并发任务 B";
    q("#missionFanoutBtn")?.click();
    await sleep(80);
    const missionCards = document.querySelectorAll(".mission-card").length;
    q("#closeMissionModal")?.click();
    await sleep(30);
    const missionClosed = Boolean(q("#missionModal")?.hidden);

    const noHarnessBtn = !q("#harnessBtn");
    const noHarnessModal = !q("#harnessModal");
    localStorage.setItem("q.savedModels.v1", JSON.stringify([
      { kind: "openai", baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-test", model: "deepseek-chat", maxTokens: 16384 },
      { kind: "openai", baseUrl: "https://api.deepseek.com/v1", apiKey: "sk-test", model: "deepseek-reasoner", maxTokens: 16384 },
    ]));
    q("#modelBtn")?.click();
    await sleep(40);
    const modelOptsCount = document.querySelectorAll("#modelMenu .model-opt").length;
    const hasEffortSlider = (q("#modelMenu")?.textContent || "").includes("推理强度");

    return { atVisible, afterAtVal, sideOpen, hasFrame: Boolean(frame), sandboxAttr, cmpPressed, cmpCards, missionOpen, missionCards, missionClosed, noHarnessBtn, noHarnessModal, modelOptsCount, hasEffortSlider };
  })()`);

  check(phase2Ui.atVisible && phase2Ui.afterAtVal.includes("@git-diff"), "@ 上下文胶囊菜单触发与选中插入正常", phase2Ui);
  check(phase2Ui.sideOpen && phase2Ui.hasFrame && phase2Ui.sandboxAttr === "allow-scripts", "Artifact 沙箱实时预览挂载与隔离属性正常", phase2Ui);
  check(phase2Ui.cmpPressed === "true" && phase2Ui.cmpCards === 2, "Compare Mode 多模型同屏对比卡片渲染正常", phase2Ui);
  check(phase2Ui.missionOpen && phase2Ui.missionCards === 2 && phase2Ui.missionClosed, "Agent Mission Control 指挥台打开、派发与任务卡片渲染正常", phase2Ui);
  check(phase2Ui.noHarnessBtn && phase2Ui.noHarnessModal && phase2Ui.modelOptsCount >= 1 && phase2Ui.hasEffortSlider, "已移除外部驱动入口、多自配模型菜单与推理强度滑块正常", phase2Ui);

  console.log(lines.join("\n"));
  if (failed > 0) {
    console.error(`\nFAIL: smoke:v1-ui 有 ${failed} 条断言未通过`);
    app.exit(1);
  } else {
    console.log("\nOK: smoke:v1-ui 全部通过");
    app.exit(0);
  }
});
