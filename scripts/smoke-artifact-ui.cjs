/**
 * smoke-artifact-ui：真实 Electron 渲染层验证「产物面板」。
 *
 * 背景：artifact/list 的后端路由已有 12 条断言（smoke-artifact.ts），但桌面端
 * 卡片渲染、downloads 能力位、坏 JSON 提示与中英切换一直缺 UI 级回归。这里不再
 * 起内核，直接给 artifactState 灌 mock 数据后调用 renderArtifacts —— 与
 * smoke-i18n 同思路，只验证「用户实际看到的 DOM」。
 *
 * 运行：npm run smoke:artifact-ui
 */
const path = require("path");
const { app, BrowserWindow } = require("electron");

const ROOT = path.resolve(__dirname, "..");
const INDEX = path.join(ROOT, "apps/desktop/renderer/index.html");
const PRELOAD = path.join(ROOT, "apps/desktop/preload.cjs");

let failed = 0;
const lines = [];
function check(ok, label, extra) {
  lines.push(`${ok ? "OK" : "FAIL"}: ${label}${ok || extra === undefined ? "" : ` → ${JSON.stringify(extra)}`}`);
  if (!ok) failed++;
}

// 页面主世界执行：切语言、灌数据、走 renderArtifacts，再按选择器采样。
const CASES = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  const byId = (id) => document.getElementById(id);
  const cards = () => Array.from(document.querySelectorAll(".artifact-card"));
  const txt = (root, sel) => {
    const node = root && root.querySelector(sel);
    return node ? node.textContent.trim() : null;
  };
  const rows = (root) =>
    root ? Array.from(root.querySelectorAll(".artifact-detail .row")).map((r) => r.textContent.trim()) : [];

  // 语言持久化，先归位到中文，保证基线可重复。
  const zhOpt = q('.lang-opt[data-lang="zh-CN"]');
  if (!zhOpt) return { error: "找不到 zh-CN 语言项" };
  zhOpt.click();
  await sleep(80);

  const mock = [
    {
      key: "quarterly",
      title: "季度汇报",
      kind: "design",
      scope: "workspace",
      contract: "0.2.47",
      createdAt: "2026-11-30T10:00:00.000Z",
      files: ["project/index.html"],
      capabilities: { downloads: true, comments: true, assets: true, flags: ["bottom_toolbar"] },
    },
    {
      key: "deck",
      title: "Pitch Deck",
      kind: "slides",
      scope: "data",
      contract: "0.2.47",
      createdAt: "2026-11-29T09:00:00.000Z",
      files: [],
      capabilities: {},
    },
  ];

  // 直接设置模块级 artifactState（同一全局词法环境，executeJavaScript 可见）。
  artifactState = {
    artifacts: mock,
    errors: [{ path: "broken.json", message: "坏 JSON：Unexpected token" }],
  };
  renderArtifacts();
  byId("artifactModal").hidden = false;
  await sleep(20);

  const base = {
    count: cards().length,
    emptyHidden: byId("artifactEmpty").hidden,
    errorsHidden: byId("artifactErrors").hidden,
    errorsText: byId("artifactErrors").textContent.trim(),
    name0: txt(cards()[0], ".artifact-name"),
    kind0: txt(cards()[0], ".artifact-kind"),
    scope0: txt(cards()[0], ".artifact-scope"),
    meta0: txt(cards()[0], ".artifact-meta"),
    open0: txt(cards()[0], ".artifact-open"),
    reveal0: txt(cards()[0], ".artifact-reveal"),
    open1: txt(cards()[1], ".artifact-open"),
    unsupported1: txt(cards()[1], ".artifact-unsupported"),
    meta1: txt(cards()[1], ".artifact-meta"),
  };

  // 展开第一张：能力位、文件、契约、创建时间。
  cards()[0].click();
  await sleep(20);
  const detail0 = {
    open: cards()[0].classList.contains("open"),
    rows: rows(cards()[0]),
  };

  // 展开第二张：无文件、无能力位。
  cards()[1].click();
  await sleep(20);
  const detail1 = {
    open: cards()[1].classList.contains("open"),
    rows: rows(cards()[1]),
  };

  // 切英文：UI 文案必须翻译，业务内容（标题 / 路径 / 错误）必须原样。
  q('.lang-opt[data-lang="en-US"]').click();
  await sleep(60);
  const en = {
    title: byId("artifactModal").querySelector("h3")?.textContent.trim() || null,
    name0: txt(cards()[0], ".artifact-name"),
    kind0: txt(cards()[0], ".artifact-kind"),
    scope0: txt(cards()[0], ".artifact-scope"),
    meta0: txt(cards()[0], ".artifact-meta"),
    open0: txt(cards()[0], ".artifact-open"),
    reveal0: txt(cards()[0], ".artifact-reveal"),
    unsupported1: txt(cards()[1], ".artifact-unsupported"),
    rows1: rows(cards()[1]),
    errorsText: byId("artifactErrors").textContent.trim(),
  };

  // 英文态下展开第一张，验证能力位也是英文。
  cards()[0].click();
  await sleep(20);
  const enRows0 = rows(cards()[0]);

  // 切回中文：必须双向可逆。
  q('.lang-opt[data-lang="zh-CN"]').click();
  await sleep(60);
  const back = {
    kind0: txt(cards()[0], ".artifact-kind"),
    open0: txt(cards()[0], ".artifact-open"),
    unsupported1: txt(cards()[1], ".artifact-unsupported"),
  };

  // 空态：没有产物时显示引导文案，列表为空。
  artifactState = { artifacts: [], errors: [] };
  renderArtifacts();
  await sleep(20);
  const empty = {
    count: cards().length,
    visible: !byId("artifactEmpty").hidden,
    text: byId("artifactEmpty").textContent.trim(),
    errorsHidden: byId("artifactErrors").hidden,
  };

  return { base, detail0, detail1, en, enRows0, back, empty };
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

  // 无内核场景下启动时的 rpc 会 reject，属预期，不污染输出。
  win.webContents.on("console-message", () => {});

  try {
    await win.loadFile(INDEX);
    await new Promise((r) => setTimeout(r, 900));

    const res = await win.webContents.executeJavaScript(CASES, true);
    if (!res || res.error) {
      console.error(`FAIL: 用例脚本执行失败 → ${res && res.error}`);
      app.exit(1);
      return;
    }

    const { base, detail0, detail1, en, enRows0, back, empty } = res;

    // A) 中文基线：数量、字段、能力位分支
    check(base.count === 2, "中文：渲染 2 张产物卡片", base.count);
    check(base.emptyHidden === true, "中文：有产物时隐藏空态");
    check(base.errorsHidden === false, "中文：坏 JSON 错误区可见", base.errorsHidden);
    check(
      base.errorsText.includes("broken.json") && base.errorsText.includes("坏 JSON"),
      "中文：错误区展示路径与原因",
      base.errorsText,
    );
    check(base.name0 === "季度汇报", "中文：标题原样（业务内容不进翻译）", base.name0);
    check(base.kind0 === "设计", "中文：kind = 设计", base.kind0);
    check(base.scope0 === "工作区", "中文：scope = 工作区", base.scope0);
    check(base.meta0 === "1 个文件", "中文：文件数 = 1 个文件", base.meta0);
    check(base.open0 === "打开", "中文：downloads:true 有「打开」", base.open0);
    check(base.reveal0 === "在文件夹中显示", "中文：有「在文件夹中显示」", base.reveal0);
    check(base.open1 === null, "中文：downloads 未声明时无「打开」按钮", base.open1);
    check(base.unsupported1 === "此产物不支持导出", "中文：显示不支持导出", base.unsupported1);
    check(base.meta1 === "0 个文件", "中文：文件数 = 0 个文件", base.meta1);

    // B) 展开态：关联文件、能力位、契约
    check(detail0.open === true, "中文：点击卡片可展开");
    check(
      detail0.rows.some((r) => r.includes("project/index.html")),
      "中文：展开后列出关联文件",
      detail0.rows,
    );
    check(
      ["可导出到本地", "支持本地批注", "含预览资源", "底部工具条"].every((s) =>
        detail0.rows.some((r) => r.includes(s)),
      ),
      "中文：能力位翻译成人话",
      detail0.rows,
    );
    check(
      detail0.rows.some((r) => r.includes("契约") && r.includes("0.2.47")),
      "中文：展示契约版本",
      detail0.rows,
    );
    check(
      detail1.rows.some((r) => r.includes("未声明文件")) &&
        detail1.rows.some((r) => r.includes("无（该产物没有声明任何能力位）")),
      "中文：无文件 / 无能力位有兜底文案",
      detail1.rows,
    );

    // C) 英文：UI 翻译、业务内容不翻译
    check(en.title === "Artifacts", "EN：面板标题 = Artifacts", en.title);
    check(en.name0 === "季度汇报", "EN：标题保持原样", en.name0);
    check(en.kind0 === "Design", "EN：kind = Design", en.kind0);
    check(en.scope0 === "Workspace", "EN：scope = Workspace", en.scope0);
    check(en.meta0 === "1 file", "EN：单文件用 file", en.meta0);
    check(en.open0 === "Open", "EN：open = Open", en.open0);
    check(en.reveal0 === "Show in folder", "EN：reveal = Show in folder", en.reveal0);
    check(
      en.unsupported1 === "This artifact does not support export",
      "EN：不支持导出文案",
      en.unsupported1,
    );
    check(
      en.rows1.some((r) => r.includes("None (no capabilities declared)")) &&
        en.rows1.some((r) => r.includes("No files declared")),
      "EN：无文件 / 无能力位文案",
      en.rows1,
    );
    check(
      en.errorsText.includes("broken.json") && en.errorsText.includes("坏 JSON"),
      "EN：错误区路径与原因不被翻译",
      en.errorsText,
    );
    check(
      ["Exportable locally", "Local comments", "Preview assets", "Bottom toolbar"].every((s) =>
        enRows0.some((r) => r.includes(s)),
      ),
      "EN：能力位翻译",
      enRows0,
    );

    // D) 切回中文：双向可逆
    check(back.kind0 === "设计", "回中文：kind 还原", back.kind0);
    check(back.open0 === "打开", "回中文：open 还原", back.open0);
    check(back.unsupported1 === "此产物不支持导出", "回中文：不支持导出还原", back.unsupported1);

    // E) 空态
    check(empty.count === 0, "空态：没有卡片", empty.count);
    check(empty.visible === true, "空态：引导文案可见");
    check(empty.text.includes("还没有产物"), "空态：文案正确", empty.text);
    check(empty.errorsHidden === true, "空态：错误区隐藏");

    console.log(lines.join("\n"));
    if (failed) {
      console.error(`\nFAIL: 产物面板 UI 冒烟有 ${failed} 条断言未通过`);
      app.exit(1);
    } else {
      console.log(
        "\nOK: 产物面板 UI 冒烟全部通过（卡片数量 / kind·scope / 文件数 / downloads 分支 / 展开能力位 / 坏 JSON / 中英双向 / 空态）。",
      );
      app.exit(0);
    }
  } catch (err) {
    console.error(`FAIL: ${err && err.stack ? err.stack : err}`);
    app.exit(1);
  }
});
