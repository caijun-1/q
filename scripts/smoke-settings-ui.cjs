/**
 * smoke-settings-ui：真实 Electron 渲染层验证新增的实用设置。
 *
 * 覆盖：界面缩放、消息密度、代码换行、发送键、启动恢复、桌面通知开关、
 * 数据占用 / 导出 / 导入 / 打开目录。主进程 IPC 用桩实现，不碰真实用户数据。
 *
 * 运行：npm run smoke:settings-ui
 */
const path = require("path");
const { app, BrowserWindow, ipcMain } = require("electron");

const ROOT = path.resolve(__dirname, "..");
const INDEX = path.join(ROOT, "apps/desktop/renderer/index.html");
const PRELOAD = path.join(ROOT, "apps/desktop/preload.cjs");

let failed = 0;
const lines = [];
function check(ok, label, extra) {
  lines.push(`${ok ? "OK" : "FAIL"}: ${label}${ok || extra === undefined ? "" : ` → ${JSON.stringify(extra)}`}`);
  if (!ok) failed++;
}

/* ---------------- 主进程桩 ---------------- */
let saved = { minimizeToTray: false, autoLaunch: false, zoom: 100, notifyDone: false, notifyBackground: true };
let zoomApplied = 0;
let notifyCount = 0;
let exportPayload = null;
let openDirCount = 0;

ipcMain.handle("app-settings:get", () => saved);
ipcMain.handle("app-settings:save", (_e, next) => {
  saved = { ...saved, ...(next || {}) };
  return saved;
});
ipcMain.handle("window:set-zoom", (_e, value) => {
  zoomApplied = Number(value) || 0;
  return { zoom: zoomApplied };
});
ipcMain.handle("notify:show", () => {
  notifyCount++;
  return { shown: true };
});
ipcMain.handle("file:export", (_e, payload) => {
  exportPayload = payload;
  return { saved: true, path: "C:/tmp/mock.json" };
});
ipcMain.handle("data:import", () => ({
  ok: true,
  data: {
    conversations: [
      { id: "imported-1", title: "导入的对话", createdAt: 1, updatedAt: 2, items: [] },
    ],
  },
}));
ipcMain.handle("data:open-dir", () => {
  openDirCount++;
  return { ok: true };
});
ipcMain.handle("provider-config:get", () => ({ kind: "mock" }));
ipcMain.handle("app-info:get", () => ({ version: "0.4.0", electron: "45" }));
ipcMain.handle("workspace:get", () => ({ path: "" }));

const CASES = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const change = (node) => node.dispatchEvent(new Event("change", { bubbles: true }));
  const has = (id) => !!document.getElementById(id);

  q('.lang-opt[data-lang="zh-CN"]').click();
  await sleep(60);

  const controls = ["optZoom", "optDensity", "optWrapCode", "optSendKey", "optRestore", "optNotifyDone", "optNotifyBackground", "exportAll", "importChats", "openDataDir", "dataUsage"].map(has);

  // 布局回归：行内下拉框不能被全局 select{width:100%} 撑满，标签必须单行。
  openSettings("general");
  await sleep(40);
  const layout = Array.from(document.querySelectorAll('[data-page-panel="general"] .sp-row > select')).map((s) => {
    const row = s.closest(".sp-row");
    const label = row ? row.querySelector(".sp-label") : null;
    return {
      w: Math.round(s.getBoundingClientRect().width),
      lh: label ? Math.round(label.getBoundingClientRect().height) : -1,
    };
  });

  // 密度 / 代码换行：立即生效并持久化
  const density = q("#optDensity");
  density.value = "compact";
  change(density);
  const compact = { body: document.body.classList.contains("compact"), stored: localStorage.getItem("q.density") };

  const wrap = q("#optWrapCode");
  wrap.checked = true;
  change(wrap);
  const wrapState = { body: document.body.classList.contains("wrap-code"), stored: localStorage.getItem("q.wrapCode") };

  // 发送键：状态 + 快捷键弹窗提示
  const sendKey = q("#optSendKey");
  sendKey.value = "ctrl";
  change(sendKey);
  openShortcuts();
  const shortRows = Array.from(document.querySelectorAll("#shortcutsModal .short-row"));
  const sendHint = shortRows.length ? shortRows[shortRows.length - 1].querySelector("kbd").textContent.trim() : null;
  closeShortcuts();
  const sendStored = localStorage.getItem("q.sendKey");

  // 启动恢复
  const restore = q("#optRestore");
  restore.checked = false;
  change(restore);
  const restoreStored = localStorage.getItem("q.restore");

  // 缩放：走 IPC 桩
  const zoom = q("#optZoom");
  zoom.value = "125";
  change(zoom);
  await sleep(40);

  // 通知：开启后「仅后台」可编辑；再关闭后台限制
  const notify = q("#optNotifyDone");
  notify.checked = true;
  change(notify);
  await sleep(40);
  const bgEnabled = !q("#optNotifyBackground").disabled;
  const bg = q("#optNotifyBackground");
  bg.checked = false;
  change(bg);
  await sleep(40);

  // 数据占用
  state.convs = [
    { id: "local-1", title: "本地对话", createdAt: 1, updatedAt: 2, pinned: false, archived: false, items: [{ type: "user", text: "hi" }] },
  ];
  renderDataUsage();
  const usage = q("#dataUsage").textContent.trim();

  // 导入：按 ID 合并
  q("#importChats").click();
  await sleep(80);
  const afterImport = state.convs.map((c) => c.id);

  // 导出：把 payload 交给主进程
  q("#exportAll").click();
  await sleep(60);

  // 打开数据目录
  q("#openDataDir").click();
  await sleep(40);

  // 通知触发：显式关闭「仅后台」限制，避免受窗口可见性影响
  state.appSettings = { ...state.appSettings, notifyDone: true, notifyBackground: false };
  maybeNotifyDone();

  // 新增文案也要能切换英文（走真实语言项，验证标记/翻译通道）
  q('.lang-opt[data-lang="en-US"]').click();
  await sleep(60);
  const enGeneral = document.querySelector('[data-page-panel="general"]').textContent;
  q('.lang-opt[data-lang="zh-CN"]').click();
  await sleep(40);

  return {
    controls,
    compact,
    wrapState,
    sendHint,
    sendStored,
    restoreStored,
    bgEnabled,
    usage,
    afterImport,
    enHasScale: enGeneral.includes("UI scale"),
    enHasDensity: enGeneral.includes("Message density"),
    layout,
  };
})()`;

app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-gpu");

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    width: 1280,
    height: 860,
    webPreferences: {
      preload: PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  win.webContents.on("console-message", () => {});

  try {
    await win.loadFile(INDEX);
    await new Promise((r) => setTimeout(r, 900));
    const res = await win.webContents.executeJavaScript(CASES, true);
    if (!res) {
      console.error("FAIL: 用例脚本无返回值");
      app.exit(1);
      return;
    }

    check(res.controls.every(Boolean), "全部新增控件存在", res.controls);
    check(res.layout.length === 4, "通用页 4 个行内下拉框都被测到", res.layout.length);
    check(
      res.layout.every((r) => r.w > 0 && r.w <= 220),
      "行内下拉框固定宽度、未被撑满",
      res.layout,
    );
    check(
      res.layout.every((r) => r.lh > 0 && r.lh <= 28),
      "设置项标签保持单行（不再竖排）",
      res.layout,
    );
    check(res.compact.body === true, "紧凑密度立即生效");
    check(res.compact.stored === "compact", "密度写入 localStorage", res.compact.stored);
    check(res.wrapState.body === true, "代码块换行立即生效");
    check(res.wrapState.stored === "1", "换行偏好已持久化", res.wrapState.stored);
    check(res.sendHint === "Ctrl+Enter", "快捷键弹窗同步发送键", res.sendHint);
    check(res.sendStored === "ctrl", "发送键已持久化", res.sendStored);
    check(res.restoreStored === "0", "启动恢复开关已持久化", res.restoreStored);
    check(zoomApplied === 125, "缩放通过 IPC 应用", zoomApplied);
    check(saved.zoom === 125, "缩放写入应用设置", saved.zoom);
    check(saved.notifyDone === true, "完成通知开关写入设置", saved.notifyDone);
    check(res.bgEnabled === true, "开启通知后「仅后台」可编辑");
    check(saved.notifyBackground === false, "仅后台通知写入设置", saved.notifyBackground);
    check(res.usage.includes("1 个对话"), "数据页显示对话数量与占用", res.usage);
    check(res.afterImport.includes("imported-1") && res.afterImport.includes("local-1"), "导入按 ID 合并", res.afterImport);
    check(exportPayload && String(exportPayload.content).includes("conversations"), "导出内容包含 conversations");
    check(String(exportPayload?.defaultName || "").endsWith(".json"), "导出默认为 JSON 文件", exportPayload?.defaultName);
    check(openDirCount === 1, "打开数据目录调用主进程");
    check(notifyCount === 1, "后台完成任务触发系统通知", notifyCount);
    check(res.enHasScale === true, "EN：界面缩放文案已翻译");
    check(res.enHasDensity === true, "EN：消息密度文案已翻译");

    console.log(lines.join("\n"));
    if (failed) {
      console.error(`\nFAIL: 设置页冒烟有 ${failed} 条断言未通过`);
      app.exit(1);
    } else {
      console.log("\nOK: 实用设置冒烟全部通过（外观 / 发送键 / 启动恢复 / 缩放 / 通知 / 数据备份）。");
      app.exit(0);
    }
  } catch (err) {
    console.error(`FAIL: ${err && err.stack ? err.stack : err}`);
    app.exit(1);
  }
});
