/**
 * smoke-i18n：真实 Electron 无头渲染，验证「卡片类动态区块」的多语言切换。
 *
 * 背景（QA Finding 3）：工具卡片 / Plan 卡片挂在消息流里，既不在 applyI18n 的容器
 * 白名单中，又会命中 translateTree 对 `.msg` 的 REJECT，导致中文环境下正常、切到
 * EN 后仍是中文。修复方案是给这类 UI 文案节点打 `data-i18n-key`，走独立标记通道。
 *
 * 本脚本用真实 renderer 走完整 UI 路径（点击 .lang-opt 触发 applyLang），而不是
 * 直接改内存里的 state，确保验证的是用户实际会遇到的路径。
 *
 * 运行：npx electron scripts/smoke-i18n.cjs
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

// 主世界（page context）执行的用例脚本。
// 只用 window 上可见的全局函数 + DOM，不触碰脚本作用域的 const/let。
const CASES = `(async () => {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const q = (s) => document.querySelector(s);
  // 页面可能已从本地存储重放了历史会话的旧卡片，必须按「工具名 / 最后一个」精确定位，
  // 否则 querySelector 会命中历史卡片，断言就测错了对象。
  const toolCard = () =>
    Array.from(document.querySelectorAll(".tool-card"))
      .filter((c) => {
        const n = c.querySelector(".tool-name");
        return n && n.textContent.trim() === "read_file";
      })
      .pop() || null;
  const planCard = () => Array.from(document.querySelectorAll(".plan-card")).pop() || null;
  const pick = (root, sel, prop) => {
    if (!root) return null;
    const el = root.querySelector(sel);
    if (!el) return null;
    return (prop ? el.getAttribute(prop) : el.textContent).trim();
  };

  // 0) 语言是持久化的（localStorage），上一次运行可能停在 EN。
  //    用例必须自带归位，否则「中文基线」会采到英文，测试不可重复。
  const zhOpt = q('.lang-opt[data-lang="zh-CN"]');
  if (!zhOpt) return { error: "找不到 zh-CN 语言项" };
  zhOpt.click();
  await sleep(80);

  // 1) 先在中文态渲染两类卡片（模拟真实运行：卡片生成时界面是中文）
  addToolCard({
    name: "read_file",
    decision: "ask",
    risk: "medium",
    args: { path: "src/a.ts" },
    callId: "smoke-i18n-1",
    turnId: "T-smoke",
  });
  addPlanCard({
    planId: "p-smoke",
    turnId: "T-smoke",
    steps: [{ step: "读文件" }, { step: "改代码" }],
    explored: ["src/a.ts"],
  });

  const sample = () => ({
    badge: pick(toolCard(), ".badge"),
    risk: pick(toolCard(), ".tool-risk"),
    approve: pick(toolCard(), ".approval .yes"),
    deny: pick(toolCard(), ".approval .no"),
    argLabel: pick(toolCard(), ".tool-label"),
    planTitle: pick(planCard(), ".plan-head > span"),
    planCount: pick(planCard(), ".plan-status"),
    planApprove: pick(planCard(), ".plan-actions .primary"),
    planAdd: pick(planCard(), ".mini-btn"),
    planNote: pick(planCard(), ".plan-note", "placeholder"),
    delTitle: pick(planCard(), ".plan-del", "title"),
  });

  const zh = sample();

  // 2) 走真实 UI 路径切到英文（点击语言项 → 委托到 langList 的 listener → applyLang）
  const enOpt = q('.lang-opt[data-lang="en-US"]');
  if (!enOpt) return { error: "找不到 en-US 语言项" };
  enOpt.click();
  await sleep(60);
  const en = sample();

  // 3) 英文态下新建一张卡片：创建即应已是英文（验证「创建时立即应用」）
  addToolCard({
    name: "write_file",
    decision: "auto",
    risk: "high",
    args: { path: "src/b.ts" },
    callId: "smoke-i18n-2",
    turnId: "T-smoke",
  });
  const newCard =
    Array.from(document.querySelectorAll(".tool-card"))
      .filter((c) => {
        const n = c.querySelector(".tool-name");
        return n && n.textContent.trim() === "write_file";
      })
      .pop() || null;
  const enNew = {
    badge: pick(newCard, ".badge"),
    risk: pick(newCard, ".tool-risk"),
    argLabel: pick(newCard, ".tool-label"),
  };

  // 4) 切回中文：必须能还原（不能出现「中文→英文后回不去」）
  q('.lang-opt[data-lang="zh-CN"]').click();
  await sleep(60);
  const backToZh = sample();

  // 5) 反面断言：消息正文绝不能被机翻。中文正文里刻意塞了字典里的词
  //    （自动 / 批准 / 拒绝 / 参数），如果标记通道漏进了 .msg 就会被替换掉。
  const ZH_TEXT = "这是一条中文消息，里面包含 自动 和 批准 与 参数 这些词。";
  const ZH_REPLY = "助手回复：已拒绝该操作；参数 未变。";
  addUserMessage(ZH_TEXT);
  addAssistantMessage(ZH_REPLY);
  await sleep(60);
  // 页面可能重放了历史会话，必须取「最后一条」才是刚加的那条
  const lastOf = (sel) => {
    const all = document.querySelectorAll(sel);
    return all.length ? all[all.length - 1] : null;
  };
  const lastAssistant = () => lastOf(".msg.assistant");
  const actionLabel = () => {
    const row = lastAssistant();
    const s = row ? row.querySelector(".msg-action span") : null;
    return s ? s.textContent.trim() : null;
  };
  const bodyZh = {
    user: (lastOf(".msg.user .bubble") || {}).textContent || null,
    reply: ((lastOf(".msg.assistant .md") || {}).textContent || "").trim() || null,
    // 消息操作按钮属于 UI，应当翻译（取该条消息的第一个按钮 = 复制）
    copy: actionLabel(),
  };

  // 切到 EN 再验一次：正文必须原样，按钮必须英文化
  q('.lang-opt[data-lang="en-US"]').click();
  await sleep(60);
  const bodyEn = {
    user: (lastOf(".msg.user .bubble") || {}).textContent || null,
    reply: ((lastOf(".msg.assistant .md") || {}).textContent || "").trim() || null,
    copy: actionLabel(),
  };

  return { zh, en, enNew, backToZh, bodyZh, bodyEn, ZH_TEXT, ZH_REPLY };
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

  // 无内核场景下 rpc 会 reject，属预期；不让它污染 stderr 输出。
  win.webContents.on("console-message", () => {});

  try {
    await win.loadFile(INDEX);
    // 等 renderer 完成首屏初始化（脚本末尾会 applyI18n / 连接内核）
    await new Promise((r) => setTimeout(r, 900));

    const res = await win.webContents.executeJavaScript(CASES, true);

    if (!res || res.error) {
      console.error(`FAIL: 用例脚本执行失败 → ${res && res.error}`);
      app.exit(1);
      return;
    }

    const { zh, en, enNew, backToZh, bodyZh, bodyEn, ZH_TEXT, ZH_REPLY } = res;

    // A) 中文基线：确认卡片本身渲染正确（避免「本来就是空的所以英文也对」）
    check(zh.badge === "待批准", "中文基线：tool badge = 待批准", zh.badge);
    check(zh.risk === "风险 中", "中文基线：tool risk = 风险 中", zh.risk);
    check(zh.approve === "批准", "中文基线：tool approve = 批准", zh.approve);
    check(zh.argLabel === "参数", "中文基线：tool label = 参数", zh.argLabel);
    check(zh.planTitle === "计划待批准", "中文基线：plan title = 计划待批准", zh.planTitle);
    check(zh.planCount === "2 步 · 探索 1 次", "中文基线：plan count = 2 步 · 探索 1 次", zh.planCount);
    check(zh.planApprove === "批准并执行", "中文基线：plan approve = 批准并执行", zh.planApprove);
    check(zh.planNote === "重新规划时给模型的反馈（可选）", "中文基线：plan note placeholder", zh.planNote);
    check(zh.delTitle === "删除该步骤", "中文基线：plan del title", zh.delTitle);

    // B) 切到英文：卡片内文案必须全部翻译（这是 Finding 3 的核心断言）
    check(en.badge === "Pending", "EN：tool badge = Pending", en.badge);
    check(en.risk === "Risk: Medium", "EN：tool risk = Risk: Medium", en.risk);
    check(en.approve === "Approve", "EN：tool approve = Approve", en.approve);
    check(en.deny === "Deny", "EN：tool deny = Deny", en.deny);
    check(en.argLabel === "Arguments", "EN：tool label = Arguments", en.argLabel);
    check(en.planTitle === "Plan awaiting approval", "EN：plan title", en.planTitle);
    check(en.planCount === "2 steps · 1 explorations", "EN：plan count（含动态数字）", en.planCount);
    check(en.planApprove === "Approve & run", "EN：plan approve", en.planApprove);
    check(en.planAdd === "＋ Add step", "EN：plan add step", en.planAdd);
    check(en.planNote === "Feedback for re-planning (optional)", "EN：plan note placeholder", en.planNote);
    check(en.delTitle === "Delete this step", "EN：plan del title（属性通道）", en.delTitle);

    // C) 英文态下新建卡片：创建即英文（验证 addToolCard 末尾的 applyI18n 生效）
    check(enNew.badge === "Auto", "EN 新建卡片：badge = Auto", enNew.badge);
    check(enNew.risk === "Risk: High", "EN 新建卡片：risk = Risk: High", enNew.risk);
    check(enNew.argLabel === "Arguments", "EN 新建卡片：label = Arguments", enNew.argLabel);

    // D) 切回中文：双向可逆，不能单向粘住
    check(backToZh.badge === "待批准", "回中文：tool badge 还原", backToZh.badge);
    check(backToZh.planTitle === "计划待批准", "回中文：plan title 还原", backToZh.planTitle);
    check(backToZh.planApprove === "批准并执行", "回中文：plan approve 还原", backToZh.planApprove);
    check(backToZh.planNote === "重新规划时给模型的反馈（可选）", "回中文：plan placeholder 还原", backToZh.planNote);

    // E) 消息正文绝不能被机翻（中文正文里刻意含字典词：自动/批准/拒绝/参数）
    check(bodyZh.user === ZH_TEXT, "中文态：用户正文原样", bodyZh.user);
    check(bodyZh.copy === "复制", "中文态：消息操作按钮 = 复制", bodyZh.copy);
    check(bodyEn.user === ZH_TEXT, "EN 态：用户正文不得被翻译", bodyEn.user);
    check(
      bodyEn.reply !== null && bodyEn.reply.startsWith("助手回复：已拒绝该操作"),
      "EN 态：助手正文不得被翻译",
      bodyEn.reply,
    );
    check(bodyEn.copy === "Copy", "EN 态：消息操作按钮 = Copy（UI 应翻译）", bodyEn.copy);

    // F) 「添加步骤」按钮必须真的能加行（T05 遗漏缺陷回归）
    const ROW_COUNT = `(function(){ const cs = document.querySelectorAll(".plan-card"); const c = cs[cs.length-1]; return c ? c.querySelectorAll(".plan-step").length : -1; })()`;
    const beforeRows = await win.webContents.executeJavaScript(ROW_COUNT, true);
    await win.webContents.executeJavaScript(
      `(function(){ const cs = document.querySelectorAll(".plan-card"); const c = cs[cs.length-1]; const b = c.querySelector(".mini-btn"); if (b) b.click(); return 0; })()`,
      true,
    );
    await new Promise((r) => setTimeout(r, 80));
    const afterRows = await win.webContents.executeJavaScript(ROW_COUNT, true);
    check(afterRows === beforeRows + 1, "点击「＋ 添加步骤」确实新增一行", { beforeRows, afterRows });

    console.log(lines.join("\n"));
    if (failed) {
      console.error(`\nFAIL: i18n 冒烟有 ${failed} 条断言未通过`);
      app.exit(1);
    } else {
      console.log(
        "\nOK: i18n 冒烟全部通过（工具卡片 / Plan 卡片 / 动态数字 / 属性通道 / 双向可逆 / 正文不被误翻 / 操作按钮 / 添加步骤）。",
      );
      app.exit(0);
    }
  } catch (err) {
    console.error(`FAIL: ${err && err.stack ? err.stack : err}`);
    app.exit(1);
  }
});
