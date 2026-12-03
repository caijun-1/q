/**
 * smoke-composer-ui：真实 Electron 渲染层验证输入区（composer）的视觉与状态。
 *
 * 覆盖：发送按钮空态禁用 / 输入后启用 / 生成中变停止、圆形主色按钮、
 * 模型胶囊、上下文计量、工具栏不溢出容器。
 *
 * 运行：npm run smoke:composer-ui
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

const CASES = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  q('.lang-opt[data-lang="zh-CN"]').click();
  await sleep(60);

  const send = q("#send");
  const input = q("#input");
  // 冒烟复用真实 userData：先清掉上次遗留的草稿，保证从空输入开始断言。
  localStorage.removeItem("q.drafts");
  state.drafts = {};
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const style = getComputedStyle(send);
  const base = {
    disabled: send.disabled,
    radius: style.borderRadius,
    background: style.backgroundColor,
  };

  // 输入内容后按钮应可点
  input.value = "hello";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const typed = { disabled: send.disabled };

  // 清空后回到禁用
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  const cleared = { disabled: send.disabled };

  // 生成中：按钮必须是可点的「停止」
  setBusy(true);
  const busy = {
    disabled: send.disabled,
    stopIcon: !!send.querySelector('use[href="#i-stop"]'),
  };
  setBusy(false);

  // 模型选择是带描边的胶囊
  const model = q("#modelBtn");
  const modelStyle = getComputedStyle(model);
  const modelBox = model.getBoundingClientRect();

  // 上下文：圆环指示器 + 点击浮层
  const meter = q("#ctxMeter");
  const meterBox = meter.getBoundingClientRect();
  const ring = q(".ctx-donut");
  const ringBox = ring.getBoundingClientRect();
  lastMeterAt = 0;
  updateContextMeter();
  const dashoffset = parseFloat(q("#ctxFill").style.strokeDashoffset || "94.25");
  openCtxPop();
  const ctxPopOpen = q("#ctxPop").hidden === false;
  const ctxLegendRows = document.querySelectorAll("#cpLegend .cp-row").length;
  const ctxPct = q("#cpPct").textContent;
  const ctxStackBars = document.querySelectorAll("#cpStack i").length;
  closeCtxPop();
  const ctxPopClosed = q("#ctxPop").hidden === true;

  // 审批：浮层三个选项，选择「完全访问」后文案与状态同步
  openApprovalPop();
  const apprOpen = q("#approvalPop").hidden === false;
  const apprOptions = document.querySelectorAll("#approvalPop .ap-opt").length;
  q('#approvalPop .ap-opt[data-approval="full"]').click();
  const apprFull = { label: q("#approvalLabel").textContent, state: state.approval, closed: q("#approvalPop").hidden === true };
  state.approval = "auto";
  write(LS.approval, "auto");
  renderApprovalChip();

  // 模型菜单只展示当前配置的模型 + 连接入口
  renderModelMenu();
  const modelRows = Array.from(document.querySelectorAll("#modelMenu .model-opt"))
    .filter((b) => !b.classList.contains("model-connect"))
    .map((b) => b.textContent.trim());

  // 工具栏不溢出输入框内边界；底部工具条左右控件需同一水平线
  const wrap = q(".composer").getBoundingClientRect();
  const attach = q("#attachBtn").getBoundingClientRect();
  const barLeft = q("#wsBtn").getBoundingClientRect();
  const sendBox = send.getBoundingClientRect();
  const layout = {
    insideLeft: attach.left >= wrap.left + 8,
    insideRight: sendBox.right <= wrap.right - 8,
    alignY: Math.abs(barLeft.top + barLeft.height / 2 - (sendBox.top + sendBox.height / 2)) < 3,
  };
  const entry = {
    plusInside: !!q(".composer-input #attachBtn"),
    pickFolder: !!q("#pickFolderBtn"),
    approval: q("#approvalLabel")?.textContent.trim() || "",
    segments: document.querySelectorAll(".view-switch .vs-btn").length,
  };

  // 深度思考是可见的激活态
  q("#deepToggle").click();
  const deepOn = q("#deepToggle").classList.contains("on");
  q("#deepToggle").click();

  // 设置搜索：输入「通知」应只剩通用页（通知分组在通用页内）
  openSettings("general");
  const setSearch = q("#settingsSearch");
  const totalNav = document.querySelectorAll("#settingsNav .sn-item").length;
  setSearch.value = "通知";
  setSearch.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(40);
  const visibleNav = Array.from(document.querySelectorAll("#settingsNav .sn-item")).filter((b) => !b.hidden).length;
  const activePage = q(".sn-item.active")?.dataset.page;
  setSearch.value = "";
  setSearch.dispatchEvent(new Event("input", { bubbles: true }));

  // 长期指令：输入后落盘
  const ins = q("#optInstructions");
  ins.value = "测试长期指令";
  ins.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(400);
  const instructionsSaved = localStorage.getItem("q.instructions");
  closeSettings();

  // 草稿保护：输入后切换/新建会话，内容应保留；清空后草稿删除
  localStorage.removeItem("q.drafts");
  state.drafts = {};
  input.value = "草稿内容";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(450);
  const draftPersisted = Object.values(JSON.parse(localStorage.getItem("q.drafts") || "{}")).includes("草稿内容");
  newChat();
  const draftRestored = input.value === "草稿内容";
  input.value = "";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await sleep(450);
  const draftCleared = !Object.values(JSON.parse(localStorage.getItem("q.drafts") || "{}")).includes("草稿内容");

  // 未接入模型：标签显示「连接模型」，发送不会产生回显消息，而是打开连接向导
  state.providerConfig = { kind: "mock" };
  updateModelUI();
  const notReadyLabel = q("#modelLabel").textContent.trim();
  const msgBefore = document.querySelectorAll("#messages .msg").length;
  input.value = "测试未连接";
  input.dispatchEvent(new Event("input", { bubbles: true }));
  await window.send();
  const msgAfter = document.querySelectorAll("#messages .msg").length;
  const guardOpened = q("#modelWizard").hidden === false;
  closeModelWizard();

  // 配置引导条：mock 时展示，关闭后记住
  localStorage.removeItem("q.setupDismissed");
  state.providerConfig = { kind: "mock" };
  updateSetupBanner();
  const bannerShown = q("#setupBanner").hidden === false;
  q("#setupBannerClose").click();
  const bannerDismissed = q("#setupBanner").hidden === true && localStorage.getItem("q.setupDismissed") === "1";

  // 连接模型向导：可打开、预设可切换、字段可回填、模型菜单有入口
  openModelWizard();
  const wizard = {
    visible: q("#modelWizard").hidden === false,
    presets: document.querySelectorAll("#mwProviders .mw-provider").length,
    baseUrl: q("#mwBaseUrl").value,
  };
  const openaiBtn = Array.from(document.querySelectorAll("#mwProviders .mw-provider")).find(
    (b) => b.querySelector(".mp-name")?.textContent === "OpenAI",
  );
  openaiBtn?.click();
  const afterPick = { baseUrl: q("#mwBaseUrl").value, model: q("#mwModel").value };
  closeModelWizard();
  const wizardClosed = q("#modelWizard").hidden === true;
  const connectEntry = !!q("#modelMenu .model-connect");

  // 回到底部按钮：上翻时出现，点击后收起
  const tall = document.createElement("div");
  tall.className = "msg";
  tall.style.height = "1600px";
  q("#messages").appendChild(tall);
  const chat = q("#chat");
  chat.scrollTop = 0;
  chat.dispatchEvent(new Event("scroll"));
  await sleep(30);
  const scrollShown = q("#scrollBottomBtn").hidden === false;
  q("#scrollBottomBtn").click();
  await sleep(30);
  const scrollHidden = q("#scrollBottomBtn").hidden === true;
  tall.remove();

  // 用量统计：助手消息下方展示 token 与耗时
  addAssistantMessage("统计测试");
  attachTurnStats({ inputTokens: 1234, outputTokens: 56, cacheReadTokens: 1000, elapsedMs: 1234, steps: 2 });
  const statsText = document.querySelector(".msg.assistant .msg-stats")?.textContent || "";

  localStorage.removeItem("q.drafts");
  localStorage.removeItem("q.instructions");
  localStorage.removeItem("q.setupDismissed");
  state.drafts = {};
  state.instructions = "";

  return {
    base,
    typed,
    cleared,
    busy,
    model: {
      borderWidth: modelStyle.borderTopWidth,
      height: Math.round(modelBox.height),
      radius: modelStyle.borderTopLeftRadius,
    },
    meter: {
      height: Math.round(meterBox.height),
      ringWidth: Math.round(ringBox.width),
      dashoffset,
      ctxPopOpen,
      ctxLegendRows,
      ctxStackBars,
      ctxPct,
      ctxPopClosed,
    },
    approvalPop: { apprOpen, apprOptions, apprFull },
    modelRows,
    layout,
    entry,
    search: { totalNav, visibleNav, activePage },
    instructionsSaved,
    draft: { draftPersisted, draftRestored, draftCleared },
    banner: { bannerShown, bannerDismissed },
    guard: { notReadyLabel, msgBefore, msgAfter, guardOpened },
    wizard: { ...wizard, afterPick, wizardClosed, connectEntry },
    scroll: { scrollShown, scrollHidden },
    statsText,
    deepOn,
  };
})()`;

// 渲染层启动会读取这些配置；用最小桩避免控制台噪声。
ipcMain.handle("provider-config:get", () => ({ kind: "mock" }));
ipcMain.handle("app-settings:get", () => ({ minimizeToTray: false, autoLaunch: false, zoom: 100, notifyDone: false, notifyBackground: true }));
ipcMain.handle("app-settings:save", (_e, next) => next || {});
ipcMain.handle("app-info:get", () => ({ version: "0.4.0", electron: "45" }));
ipcMain.handle("workspace:get", () => ({ path: "" }));
ipcMain.handle("window:set-zoom", () => ({ zoom: 100 }));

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

    check(res.base.disabled === true, "空输入时发送按钮禁用");
    check(res.base.radius === "50%" || parseInt(res.base.radius, 10) >= 15, "发送按钮为圆形", res.base.radius);
    check(res.typed.disabled === false, "输入内容后发送按钮可点");
    check(res.cleared.disabled === true, "清空后发送按钮恢复禁用");
    check(res.busy.disabled === false && res.busy.stopIcon === true, "生成中按钮变为可点的停止");
    // 系统缩放会让 1px 渲染成 0.8px，这里只要求描边真实存在。
    check(parseFloat(res.model.borderWidth) > 0, "模型选择有胶囊描边", res.model.borderWidth);
    check(res.model.height === 30, "模型胶囊高度 30px", res.model.height);
    check(res.meter.height >= 28 && res.meter.height <= 34, "上下文为圆环按钮且尺寸收敛", res.meter);
    check(res.meter.ringWidth >= 20 && res.meter.ringWidth <= 28, "上下文圆环 SVG 尺寸正确", res.meter.ringWidth);
    check(res.meter.dashoffset < 94.25, "圆环按已用量回填", res.meter.dashoffset);
    check(
      res.meter.ctxPopOpen && res.meter.ctxLegendRows === 5 && res.meter.ctxStackBars === 5 && /%$/.test(res.meter.ctxPct),
      "点击圆环显示分项用量浮层",
      res.meter,
    );
    check(res.meter.ctxPopClosed, "上下文浮层可关闭", res.meter);
    check(res.approvalPop.apprOpen && res.approvalPop.apprOptions === 3, "审批浮层含三个选项", res.approvalPop);
    check(
      res.approvalPop.apprFull.label === "完全访问" && res.approvalPop.apprFull.state === "full" && res.approvalPop.apprFull.closed,
      "选择完全访问后同步文案并关闭",
      res.approvalPop,
    );
    check(
      res.modelRows.length === 1 && /未连接模型|当前配置|未连接/.test(res.modelRows[0]) && !/本地演示/.test(res.modelRows.join(" ")),
      "模型菜单只显示配置的模型，无内置演示项",
      res.modelRows,
    );
    check(res.layout.insideLeft && res.layout.insideRight, "工具栏未溢出输入框", res.layout);
    check(res.layout.alignY === true, "左右控件垂直居中对齐", res.layout);
    check(res.entry.plusInside === true, "加号位于输入框内左侧");
    check(res.entry.pickFolder === true, "「选择文件夹」按钮存在");
    check(!!res.entry.approval, "审批策略胶囊有文案", res.entry.approval);
    check(res.entry.segments === 2, "顶栏为双段视图切换", res.entry.segments);
    check(res.search.visibleNav > 0 && res.search.visibleNav < res.search.totalNav, "设置搜索能过滤导航", res.search);
    check(res.search.activePage === "general", "搜索命中后自动切到对应页", res.search.activePage);
    check(res.instructionsSaved === "测试长期指令", "长期指令写入本地", res.instructionsSaved);
    check(res.draft.draftPersisted && res.draft.draftRestored, "草稿在切换会话后保留", res.draft);
    check(res.draft.draftCleared, "发送区清空后草稿被删除", res.draft);
    check(res.banner.bannerShown, "mock Provider 显示配置引导", res.banner);
    check(res.banner.bannerDismissed, "引导条可关闭并记忆", res.banner);
    check(res.guard.notReadyLabel === "连接模型", "未接入模型时标签显示「连接模型」", res.guard);
    check(res.guard.msgAfter === res.guard.msgBefore && res.guard.guardOpened, "未接入模型时发送被拦截并打开向导", res.guard);
    check(res.wizard.visible && res.wizard.presets >= 8, "连接模型向导可打开且有服务商预设", res.wizard);
    check(/openai\.com/.test(res.wizard.afterPick.baseUrl) && /gpt/.test(res.wizard.afterPick.model), "选择预设会回填 Base URL 与模型", res.wizard.afterPick);
    check(res.wizard.wizardClosed, "连接向导可关闭", res.wizard);
    check(res.wizard.connectEntry, "模型菜单提供「连接模型…」入口", res.wizard);
    check(res.scroll.scrollShown && res.scroll.scrollHidden, "回到底部按钮随滚动显示/收起", res.scroll);
    check(
      /↑1\.2k/.test(res.statsText) && /↓56/.test(res.statsText) && /缓存 1\.0k/.test(res.statsText) && /1\.2s/.test(res.statsText),
      "助手消息展示 token 用量 / 缓存 / 耗时",
      res.statsText,
    );
    check(res.deepOn === true, "深度思考激活态可见");

    console.log(lines.join("\n"));
    if (failed) {
      console.error(`\nFAIL: 输入区冒烟有 ${failed} 条断言未通过`);
      app.exit(1);
    } else {
      console.log("\nOK: 输入区冒烟全部通过（发送态 / 圆形主按钮 / 模型胶囊 / 上下文计量 / 对齐）。");
      app.exit(0);
    }
  } catch (err) {
    console.error(`FAIL: ${err && err.stack ? err.stack : err}`);
    app.exit(1);
  }
});
