// Q 桌面壳（Electron）：拉起内核 app-server 子进程，桥接 JSON-RPC 与渲染进程。
const { app, BrowserWindow, ipcMain, Menu, Tray, nativeImage, shell, screen, dialog, Notification, globalShortcut, clipboard } = require("electron");
const { spawn, exec, execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");
// 独立的应用数据目录，避免与其他 Electron 应用共用默认目录。
app.setName("Q");
app.setPath("userData", path.join(app.getPath("appData"), "Q"));

// 未打包运行时 app.getVersion() 会退回 Electron 版本，这里显式读取项目 package.json。
const APP_VERSION = (() => {
  try {
    return require(path.join(ROOT, "package.json")).version || app.getVersion();
  } catch {
    return app.getVersion();
  }
})();

const PROVIDER_CONFIG = path.join(app.getPath("userData"), "provider.json");
const WORKSPACE_FILE = path.join(app.getPath("userData"), "workspace.json");
const APP_SETTINGS = path.join(app.getPath("userData"), "settings.json");
const WINDOW_STATE = path.join(app.getPath("userData"), "window.json");
const UPDATE_MANIFEST = path.join(app.getPath("userData"), "update.json");

/** 本机应用级设置：托盘、开机启动、缩放与通知。 */
const ZOOM_LEVELS = [90, 100, 110, 125];
function normalizeZoom(value) {
  const n = Number(value);
  return ZOOM_LEVELS.includes(n) ? n : 100;
}
function readAppSettings() {
  try {
    const parsed = JSON.parse(fs.readFileSync(APP_SETTINGS, "utf8"));
    return {
      minimizeToTray: !!parsed?.minimizeToTray,
      autoLaunch: !!parsed?.autoLaunch,
      zoom: normalizeZoom(parsed?.zoom),
      notifyDone: !!parsed?.notifyDone,
      notifyBackground: parsed?.notifyBackground !== false,
    };
  } catch {
    return { minimizeToTray: false, autoLaunch: false, zoom: 100, notifyDone: false, notifyBackground: true };
  }
}
function writeAppSettings(next) {
  const safe = {
    minimizeToTray: !!next?.minimizeToTray,
    autoLaunch: !!next?.autoLaunch,
    zoom: normalizeZoom(next?.zoom),
    notifyDone: !!next?.notifyDone,
    notifyBackground: next?.notifyBackground !== false,
  };
  fs.mkdirSync(path.dirname(APP_SETTINGS), { recursive: true });
  fs.writeFileSync(APP_SETTINGS, JSON.stringify(safe, null, 2), "utf8");
  applyAutoLaunch(safe.autoLaunch);
  return safe;
}
/** 读取上次窗口位置；跨屏幕变化后若已不可见则丢弃，避免窗口跑到屏幕外。 */
function readWindowState() {
  try {
    const p = JSON.parse(fs.readFileSync(WINDOW_STATE, "utf8"));
    if (![p.x, p.y, p.width, p.height].every(Number.isFinite)) return null;
    if (p.width < 480 || p.height < 320) return null;
    const area = screen.getDisplayMatching({ x: p.x, y: p.y, width: p.width, height: p.height }).workArea;
    const visible =
      p.x + p.width > area.x + 80 &&
      p.x < area.x + area.width - 80 &&
      p.y >= area.y - 8 &&
      p.y < area.y + area.height - 80;
    return visible ? { x: p.x, y: p.y, width: p.width, height: p.height, maximized: !!p.maximized } : null;
  } catch {
    return null;
  }
}
function saveWindowState() {
  if (!win || win.isDestroyed()) return;
  try {
    // 最大化时保存还原后的尺寸，下次取消最大化仍能回到合适大小。
    const bounds = win.isMaximized() ? win.getNormalBounds() : win.getBounds();
    fs.mkdirSync(path.dirname(WINDOW_STATE), { recursive: true });
    fs.writeFileSync(
      WINDOW_STATE,
      JSON.stringify({ ...bounds, maximized: win.isMaximized() }, null, 2),
      "utf8",
    );
  } catch (err) {
    console.error("[window-state]", err.message);
  }
}
function applyAutoLaunch(enabled) {
  try {
    app.setLoginItemSettings({
      openAtLogin: !!enabled,
      path: process.execPath,
      args: app.isPackaged ? [] : [path.join(ROOT, "apps", "desktop", "main.cjs")],
    });
  } catch (err) {
    console.error("[autolaunch]", err.message);
  }
}
function compareVersions(a, b) {
  const pa = String(a).split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b).split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  }
  return 0;
}

function readWorkspace() {
  try {
    const parsed = JSON.parse(fs.readFileSync(WORKSPACE_FILE, "utf8"));
    return typeof parsed?.path === "string" ? parsed.path : "";
  } catch {
    return "";
  }
}
function writeWorkspace(dir) {
  fs.mkdirSync(path.dirname(WORKSPACE_FILE), { recursive: true });
  fs.writeFileSync(WORKSPACE_FILE, JSON.stringify({ path: dir }, null, 2), "utf8");
}

function readProviderConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(PROVIDER_CONFIG, "utf8"));
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

let win = null;
let kernel = null;
let tray = null;
let quickBarWin = null;
let buffer = "";
let isQuitting = false;
let kernelRestarts = 0;
// 内核"稳定运行 15s 后清零重启计数"的定时器句柄，需在重启/退出时清理，
// 避免上一轮遗留的定时器误清零计数、放宽 3 次重启上限。
let resetTimer = null;

/** 16ms IPC 帧聚合：高频 turn/delta 与 turn/thinking 合并发送，非流式事件立即冲刷。 */
let rpcBatchQueue = [];
let rpcBatchTimer = null;
function flushRpcBatch() {
  if (rpcBatchTimer) {
    clearTimeout(rpcBatchTimer);
    rpcBatchTimer = null;
  }
  if (!rpcBatchQueue.length) return;
  const batch = rpcBatchQueue;
  rpcBatchQueue = [];
  if (win && !win.isDestroyed()) win.webContents.send("rpc-batch", batch);
  if (quickBarWin && !quickBarWin.isDestroyed()) quickBarWin.webContents.send("rpc-batch", batch);
}
function enqueueRpcLine(line) {
  const isStreamDelta =
    line.includes('"method":"turn/delta"') || line.includes('"method":"turn/thinking"');
  if (isStreamDelta) {
    rpcBatchQueue.push(line);
    if (!rpcBatchTimer) rpcBatchTimer = setTimeout(flushRpcBatch, 16);
  } else {
    flushRpcBatch();
    if (win && !win.isDestroyed()) win.webContents.send("rpc-line", line);
    if (quickBarWin && !quickBarWin.isDestroyed()) quickBarWin.webContents.send("rpc-line", line);
  }
}

function sendKernelEvent(payload) {
  if (win && !win.isDestroyed()) win.webContents.send("kernel-event", payload);
}
function showWindow() {
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createQuickBarWindow() {
  if (quickBarWin && !quickBarWin.isDestroyed()) return quickBarWin;
  quickBarWin = new BrowserWindow({
    width: 640,
    height: 400,
    show: false,
    frame: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    resizable: false,
    roundedCorners: true,
    hasShadow: true,
    backgroundColor: "#262624",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  quickBarWin.loadFile(path.join(__dirname, "renderer", "quickbar.html"));
  quickBarWin.on("blur", () => {
    if (quickBarWin && !quickBarWin.isDestroyed() && quickBarWin.isVisible()) {
      quickBarWin.hide();
    }
  });
  quickBarWin.on("closed", () => {
    quickBarWin = null;
  });
  return quickBarWin;
}

function toggleQuickBar() {
  const qb = createQuickBarWindow();
  if (qb.isVisible()) {
    qb.hide();
    return { visible: false };
  }
  const cursor = screen.getCursorScreenPoint();
  const area = screen.getDisplayNearestPoint(cursor).workArea;
  const [w, h] = qb.getSize();
  const x = Math.round(area.x + (area.width - w) / 2);
  const y = Math.round(area.y + Math.min(120, (area.height - h) * 0.25));
  qb.setPosition(x, y);
  qb.show();
  qb.focus();
  let clip = "";
  try {
    clip = (clipboard.readText() || "").trim().slice(0, 8000);
  } catch {}
  qb.webContents.send("quickbar:shown", { clipboardText: clip });
  return { visible: true, clipboardText: clip };
}
/**
 * T16：把渲染进程给的产物路径解析成绝对路径，并要求落点在工作区内。
 * 鼠标点一下就能打开任意本地文件是个不必要的风险面，工作区之外一律拒绝。
 */
function resolveWorkspacePath(target) {
  if (typeof target !== "string" || !target.trim()) return "";
  const base = path.resolve(readWorkspace() || ROOT);
  const abs = path.isAbsolute(target) ? path.normalize(target) : path.resolve(base, target);
  const rel = path.relative(base, abs);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return "";
  return abs;
}

/** Windows 控制台默认 GBK；按 UTF-8 解码出现替换字符时回退，避免中文乱码。 */
function decodeOutput(buf) {
  if (!buf || !buf.length) return "";
  const utf8 = buf.toString("utf8");
  if (process.platform !== "win32" || !utf8.includes("\uFFFD")) return utf8;
  try {
    return new TextDecoder("gbk").decode(buf);
  } catch {
    return utf8;
  }
}

/** 在工作区里执行一条命令（面板终端用），返回结构化结果而不抛异常。 */
function runCommand(command, cwd, timeout = 30_000) {
  return new Promise((resolve) => {
    exec(
      command,
      { cwd, timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024, encoding: "buffer" },
      (err, stdout, stderr) => {
        const rawCode = err ? (err.code === undefined ? 1 : err.code) : 0;
        resolve({
          ok: !err,
          code: typeof rawCode === "number" ? rawCode : 1,
          stdout: decodeOutput(stdout).trimEnd(),
          stderr: decodeOutput(stderr).trimEnd(),
          timedOut: !!err?.killed,
        });
      },
    );
  });
}

/** 用参数数组调用 git，避免拼接命令行时的引号问题。 */
function gitRun(args, cwd) {
  return new Promise((resolve) => {
    execFile(
      "git",
      args,
      { cwd, timeout: 20_000, windowsHide: true, maxBuffer: 8 * 1024 * 1024, encoding: "buffer" },
      (err, stdout, stderr) => {
        resolve({ ok: !err, stdout: decodeOutput(stdout), stderr: decodeOutput(stderr) });
      },
    );
  });
}

function refreshTrayMenu() {
  if (!tray) return;
  const visible = !!(win && !win.isDestroyed() && win.isVisible());
  const settings = readAppSettings();
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: visible ? "隐藏主窗口" : "显示 Q", click: () => (visible ? win?.hide() : showWindow()) },
      { label: "快捷提问 (Alt+Space)", click: () => toggleQuickBar() },
      { type: "separator" },
      {
        label: "关闭窗口时最小化到托盘",
        type: "checkbox",
        checked: !!settings.minimizeToTray,
        click: (item) => {
          writeAppSettings({ ...readAppSettings(), minimizeToTray: !!item.checked });
          refreshTrayMenu();
        },
      },
      { type: "separator" },
      {
        label: "退出 Q",
        click: () => {
          isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createTray() {
  try {
    // Windows 优先加载多分辨率原生 .ico，避免高分屏缩放发糊
    const icoPath = path.join(__dirname, "renderer", "assets", "logo.ico");
    const pngPath = path.join(__dirname, "renderer", "assets", "logo-64.png");
    const icon =
      process.platform === "win32" && fs.existsSync(icoPath)
        ? nativeImage.createFromPath(icoPath)
        : nativeImage.createFromPath(pngPath).resize({ width: 16, height: 16 });
    tray = new Tray(icon);
    tray.setToolTip(`Q v${APP_VERSION}`);
    refreshTrayMenu();
    tray.on("click", () => {
      if (win && !win.isDestroyed() && win.isVisible() && win.isFocused()) {
        win.hide();
      } else {
        showWindow();
      }
      refreshTrayMenu();
    });
    tray.on("double-click", () => {
      showWindow();
      refreshTrayMenu();
    });
    if (win) {
      win.on("show", refreshTrayMenu);
      win.on("hide", refreshTrayMenu);
    }
  } catch (err) {
    console.error("[tray]", err.message);
  }
}

function startKernel() {
  const cli = path.join(ROOT, "src", "cli.ts");
  // 崩溃时可能残留无结尾换行的半行，新进程解析必须从空缓冲开始，
  // 否则新内核首行会拼到残留内容后形成脏行，被渲染端 JSON.parse 静默丢弃。
  buffer = "";
  // 取消上一轮内核遗留的稳定计时，避免旧定时器误清零重启计数。
  if (resetTimer) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
  const packagedCli = path.join(process.resourcesPath || "", "dist", "cli.mjs");
  const devCli = path.join(ROOT, "dist", "cli.mjs");
  const prebuiltCli = app.isPackaged && fs.existsSync(packagedCli) ? packagedCli : devCli;
  const usePrebuilt = fs.existsSync(prebuiltCli);
  // 打包后 cwd 不能指向 app.asar，切到 userData 目录确保子进程稳定启动。
  const kernelCwd = app.isPackaged ? app.getPath("userData") : ROOT;
  // 优先使用 esbuild 预编译产物（dist/cli.mjs）免去 tsx 运行时转译，大幅缩短冷启动。
  const spawnArgs = usePrebuilt ? [prebuiltCli, "app-server"] : ["--import", "tsx", cli, "app-server"];
  kernel = spawn(process.execPath, spawnArgs, {
    cwd: kernelCwd,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: "1",
      // 保存的配置才是权威：仅在用户显式设置环境变量时透传，否则让内核读取 provider.json。
      ...(process.env.FUSION_PROVIDER ? { FUSION_PROVIDER: process.env.FUSION_PROVIDER } : {}),
      FUSION_CONFIG_PATH: PROVIDER_CONFIG,
      FUSION_DATA_DIR: app.getPath("userData"),
    },
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });

  kernel.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line) enqueueRpcLine(line);
    }
  });
  kernel.stderr.on("data", (d) => console.error("[kernel]", d.toString().trimEnd()));
  // 内核稳定运行一段时间后重置重启计数。
  resetTimer = setTimeout(() => {
    resetTimer = null;
    kernelRestarts = 0;
  }, 15_000);
  kernel.on("exit", (code) => {
    console.error("[kernel] exited", code);
    // 该次运行已结束，其稳定计时不应再生效（含 isQuitting 退出路径）。
    if (resetTimer) {
      clearTimeout(resetTimer);
      resetTimer = null;
    }
    if (isQuitting) return;
    if (kernelRestarts >= 3) {
      sendKernelEvent({ type: "fatal", code });
      return;
    }
    kernelRestarts++;
    sendKernelEvent({ type: "restarting" });
    // 崩溃恢复：短暂退避后自动拉起，避免快速失败循环。
    setTimeout(() => {
      if (!isQuitting) startKernel();
    }, 800);
  });
}

app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  const work = screen.getPrimaryDisplay().workArea;
  const winWidth = Math.min(1240, work.width - 80);
  const winHeight = Math.min(820, work.height - 100);
  // 最小尺寸：左侧栏(264) + 右侧工作台(≤340) + 对话区(~400) 才不至于挤压变形。
  const MIN_W = 1024;
  const MIN_H = 640;
  const savedBounds = readWindowState();
  win = new BrowserWindow({
    ...(savedBounds
      ? {
          x: savedBounds.x,
          y: savedBounds.y,
          width: Math.max(MIN_W, savedBounds.width),
          height: Math.max(MIN_H, savedBounds.height),
        }
      : { width: Math.max(MIN_W, winWidth), height: Math.max(MIN_H, winHeight) }),
    minWidth: MIN_W,
    minHeight: MIN_H,
    show: false,
    title: "Q",
    icon: path.join(__dirname, "renderer", "assets", "logo.ico"),
    backgroundColor: "#faf9f5",
    frame: false,
    roundedCorners: true,
    hasShadow: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // 兜底：应用内不允许页面被导航到外部站点，统一交给系统浏览器。
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("file://")) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });
  // 等首帧就绪后再最大化：避免 Windows 上对隐藏窗口的 maximize 被忽略，导致窗口超出屏幕。
  win.once("ready-to-show", () => {
    // 首次启动默认最大化；之后沿用上次的最大化/普通窗口状态。
    if (!savedBounds || savedBounds.maximized) win.maximize();
    win.show();
    win.focus();
  });
  // 记住窗口位置与大小，避免每次启动都重新摆放。
  let windowStateTimer = null;
  const scheduleWindowState = () => {
    clearTimeout(windowStateTimer);
    windowStateTimer = setTimeout(saveWindowState, 400);
  };
  win.on("resize", scheduleWindowState);
  win.on("move", scheduleWindowState);
  // 关闭行为：可选最小化到托盘，否则彻底退出（同时清理隐藏的 QuickBar 与托盘，杜绝僵尸托盘报错）。
  win.on("close", (event) => {
    saveWindowState();
    if (isQuitting) return;
    if (readAppSettings().minimizeToTray) {
      event.preventDefault();
      win.hide();
      return;
    }
    isQuitting = true;
  });
  win.on("closed", () => {
    win = null;
    if (quickBarWin && !quickBarWin.isDestroyed()) quickBarWin.destroy();
    if (tray && !tray.isDestroyed()) {
      tray.destroy();
      tray = null;
    }
    app.quit();
  });
  win.loadFile(
    path.join(__dirname, "renderer", "index.html"),
    process.env.FUSION_DEMO === "1" ? { hash: "demo" } : undefined,
  );
  // 启动即应用上次的界面缩放，避免首帧后再跳变。
  win.webContents.setZoomFactor(normalizeZoom(readAppSettings().zoom) / 100);
  startKernel();
  createTray();
  createQuickBarWindow();
  try {
    const accel = process.platform === "darwin" ? "Option+Space" : "Alt+Space";
    globalShortcut.register(accel, () => {
      toggleQuickBar();
    });
  } catch (err) {
    console.error("[quickbar-shortcut]", err.message);
  }
  applyAutoLaunch(readAppSettings().autoLaunch);

  ipcMain.handle("quickbar:toggle", () => toggleQuickBar());
  ipcMain.handle("quickbar:hide", () => {
    if (quickBarWin && !quickBarWin.isDestroyed()) quickBarWin.hide();
    return { visible: false };
  });
  ipcMain.handle("quickbar:promote", (_e, payload) => {
    if (quickBarWin && !quickBarWin.isDestroyed()) quickBarWin.hide();
    showWindow();
    if (win && !win.isDestroyed()) {
      win.webContents.send("quickbar:promoted", payload || {});
    }
    return { promoted: true };
  });
  ipcMain.handle("clipboard:write", (_e, text) => {
    clipboard.writeText(String(text || ""));
    return { ok: true };
  });

  ipcMain.handle("app-settings:get", () => readAppSettings());
  ipcMain.handle("app-settings:save", (_e, next) => writeAppSettings(next));
  // 界面缩放：只接受预设档位，避免渲染层传入异常值把界面缩没。
  ipcMain.handle("window:set-zoom", (_e, value) => {
    const zoom = normalizeZoom(value);
    if (win) win.webContents.setZoomFactor(zoom / 100);
    return { zoom };
  });
  // 系统通知：走主进程 Notification，渲染层无需权限申请。
  ipcMain.handle("notify:show", (_e, payload) => {
    if (!Notification.isSupported()) return { shown: false };
    const title = String(payload?.title ?? "Q").slice(0, 80);
    const body = String(payload?.body ?? "").slice(0, 200);
    new Notification({ title, body }).show();
    return { shown: true };
  });
  // 导入对话：只负责读文件与解析，合并策略留在渲染层（避免主进程碰业务数据）。
  ipcMain.handle("data:import", async () => {
    const result = await dialog.showOpenDialog(win, {
      title: "导入对话",
      properties: ["openFile"],
      filters: [{ name: "JSON", extensions: ["json"] }],
    });
    if (result.canceled || !result.filePaths.length) return { ok: false, canceled: true };
    try {
      const raw = fs.readFileSync(result.filePaths[0], "utf8");
      return { ok: true, data: JSON.parse(raw), path: result.filePaths[0] };
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle("data:open-dir", async () => {
    const error = await shell.openPath(app.getPath("userData"));
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle("app-info:get", () => ({
    version: APP_VERSION,
    electron: process.versions.electron,
    platform: process.platform,
  }));
  // 更新检查：读取用户数据目录的 update.json（离线友好，不主动联网）。
  // offline=true 表示没有可用的本地更新清单，不能据此断言"已是最新版本"。
  ipcMain.handle("update:check", () => {
    const current = APP_VERSION;
    try {
      const parsed = JSON.parse(fs.readFileSync(UPDATE_MANIFEST, "utf8"));
      const hasManifest = typeof parsed?.version === "string" && !!parsed.version;
      const latest = hasManifest ? parsed.version : current;
      return {
        current,
        latest,
        hasUpdate: hasManifest && compareVersions(latest, current) > 0,
        offline: !hasManifest,
        url: typeof parsed?.url === "string" ? parsed.url : "",
        notes: typeof parsed?.notes === "string" ? parsed.notes : "",
      };
    } catch {
      return { current, latest: current, hasUpdate: false, offline: true, url: "", notes: "" };
    }
  });

  ipcMain.on("rpc", (_e, line) => {
    if (kernel && kernel.stdin.writable) kernel.stdin.write(line + "\n");
  });

  ipcMain.on("open-external", (_e, url) => {
    if (typeof url === "string" && /^https?:\/\//i.test(url)) {
      void shell.openExternal(url);
    }
  });

  ipcMain.handle("provider-config:get", () => readProviderConfig());
  ipcMain.handle("provider-config:save", (_e, cfg) => {
    const safe = {
      kind: ["mock", "anthropic", "openai", "openai-responses", "custom"].includes(cfg?.kind) ? cfg.kind : "mock",
      baseUrl: typeof cfg?.baseUrl === "string" ? cfg.baseUrl.trim() : "",
      apiKey: typeof cfg?.apiKey === "string" ? cfg.apiKey.trim() : "",
      model: typeof cfg?.model === "string" ? cfg.model.trim() : "",
      maxTokens: Number.isFinite(Number(cfg?.maxTokens)) ? Number(cfg.maxTokens) : 16384,
    };
    fs.mkdirSync(path.dirname(PROVIDER_CONFIG), { recursive: true });
    fs.writeFileSync(PROVIDER_CONFIG, JSON.stringify(safe, null, 2), "utf8");
    return { ok: true };
  });

  /**
   * 连接测试：用用户填写的配置发一个 1-token 的最小请求。
   * 在主进程发起，避免渲染层被 CORS 拦截，并屏蔽密钥外泄。
   */
  ipcMain.handle("provider:test", async (_e, cfg) => {
    const kind = String(cfg?.kind || "mock");
    const apiKey = String(cfg?.apiKey || "").trim();
    const model = String(cfg?.model || "").trim();
    let baseUrl = String(cfg?.baseUrl || "").trim().replace(/\/+$/, "");
    if (kind === "mock") return { ok: false, error: "当前是本地演示模式，无需测试" };
    if (!baseUrl || !model) return { ok: false, error: "请先填写 Base URL 与模型" };
    // anthropic 的端点固定是 /v1/messages，允许用户误填 /v1。
    if (kind === "anthropic") baseUrl = baseUrl.replace(/\/v1$/i, "");
    const started = Date.now();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    try {
      let url;
      let headers;
      let body;
      if (kind === "anthropic") {
        url = `${baseUrl}/v1/messages`;
        headers = { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" };
        body = { model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] };
      } else if (kind === "openai-responses") {
        url = `${baseUrl}/responses`;
        headers = { "content-type": "application/json", authorization: `Bearer ${apiKey}` };
        body = { model, max_output_tokens: 16, input: "ping" };
      } else {
        url = `${baseUrl}/chat/completions`;
        headers = { "content-type": "application/json", authorization: `Bearer ${apiKey}` };
        body = { model, max_tokens: 1, messages: [{ role: "user", content: "ping" }] };
      }
      const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body), signal: ctrl.signal });
      const latency = Date.now() - started;
      const text = await res.text();
      if (!res.ok) {
        let detail = text.slice(0, 300);
        try {
          const json = JSON.parse(text);
          detail = json?.error?.message || json?.message || detail;
        } catch {
          /* 非 JSON 错误体，保留原文 */
        }
        return { ok: false, status: res.status, error: `${res.status} · ${detail}`, latency };
      }
      return { ok: true, status: res.status, latency };
    } catch (err) {
      return {
        ok: false,
        error: err?.name === "AbortError" ? "请求超时（15 秒）" : String(err?.message || err),
        latency: Date.now() - started,
      };
    } finally {
      clearTimeout(timer);
    }
  });

  /** 探测本机常见本地模型服务（Ollama / LM Studio），返回可用模型供一键接入。 */
  ipcMain.handle("provider:detect-local", async () => {
    const targets = [
      {
        id: "ollama",
        name: "Ollama",
        baseUrl: "http://127.0.0.1:11434/v1",
        listUrl: "http://127.0.0.1:11434/api/tags",
        pick: (json) => (Array.isArray(json?.models) ? json.models.map((m) => m?.name) : []),
      },
      {
        id: "lmstudio",
        name: "LM Studio",
        baseUrl: "http://127.0.0.1:1234/v1",
        listUrl: "http://127.0.0.1:1234/v1/models",
        pick: (json) => (Array.isArray(json?.data) ? json.data.map((m) => m?.id) : []),
      },
    ];
    const found = [];
    await Promise.all(
      targets.map(async (t) => {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 2500);
        try {
          const res = await fetch(t.listUrl, { signal: ctrl.signal });
          if (!res.ok) return;
          const json = await res.json();
          const models = t.pick(json).filter((m) => typeof m === "string" && m);
          found.push({ id: t.id, name: t.name, baseUrl: t.baseUrl, models });
        } catch {
          /* 未安装或未启动，忽略 */
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return { found };
  });

  ipcMain.handle("workspace:get", () => ({ path: readWorkspace() }));
  ipcMain.handle("workspace:pick", async () => {
    const result = await dialog.showOpenDialog(win, {
      title: "选择工作文件夹",
      properties: ["openDirectory", "createDirectory"],
    });
    if (result.canceled || !result.filePaths.length) return { path: "" };
    const dir = result.filePaths[0];
    writeWorkspace(dir);
    return { path: dir };
  });
  // T16：产物卡片的「打开」与「在文件夹中显示」。
  // 复用 `file:` 前缀的现有 IPC 命名风格；相对路径按当前工作区解析，并且**必须落在工作区内**
  // ——产物文件本来就是工作区里的相对路径，这个约束把渲染进程可能的越权路径挡在外面。
  ipcMain.handle("file:open", async (_e, target) => {
    const file = resolveWorkspacePath(target);
    if (!file) return { ok: false, error: "invalid_path" };
    const error = await shell.openPath(file);
    return error ? { ok: false, error } : { ok: true };
  });
  ipcMain.handle("file:reveal", (_e, target) => {
    const file = resolveWorkspacePath(target);
    if (!file) return { ok: false, error: "invalid_path" };
    shell.showItemInFolder(file);
    return { ok: true };
  });

  // 工作台：把相对产物路径解析成绝对路径（用于面板内网页预览）。
  ipcMain.handle("file:abs", (_e, target) => {
    const file = resolveWorkspacePath(target);
    return file ? { ok: true, path: file } : { ok: false, error: "invalid_path" };
  });

  // 工作台「文件」：列出工作区内的文件（两层深度，跳过依赖与构建目录）。
  ipcMain.handle("workspace:list", async () => {
    const base = path.resolve(readWorkspace() || ROOT);
    const skip = new Set([
      "node_modules", ".git", ".hg", ".svn", "dist", "out", "build", ".next",
      ".cache", ".fusion-data", ".workbuddy", "coverage", "vendor",
    ]);
    const files = [];
    const walk = (dir, depth) => {
      if (files.length >= 400 || depth > 2) return;
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files.length >= 400) break;
        if (entry.isDirectory()) {
          if (skip.has(entry.name) || entry.name.startsWith(".")) continue;
          walk(path.join(dir, entry.name), depth + 1);
        } else {
          files.push(path.relative(base, path.join(dir, entry.name)).replace(/\\/g, "/"));
        }
      }
    };
    walk(base, 0);
    return { ok: true, root: base, files };
  });

  // 工作台终端：在工作区执行命令，输出按 GBK/UTF-8 自动解码。
  ipcMain.handle("term:run", async (_e, command) => {
    if (typeof command !== "string" || !command.trim()) return { ok: false, error: "命令为空" };
    if (command.length > 4000) return { ok: false, error: "命令过长" };
    return await runCommand(command, readWorkspace() || ROOT);
  });

  // 工作台「代码变更」：读取工作区 git 状态与增删行数。
  ipcMain.handle("git:changes", async () => {
    const cwd = readWorkspace() || ROOT;
    const inside = await gitRun(["rev-parse", "--is-inside-work-tree"], cwd);
    if (!inside.ok || inside.stdout.trim() !== "true") {
      return { ok: false, repo: false, error: "当前工作区不是 Git 仓库" };
    }
    const [branch, status, unstaged, staged] = await Promise.all([
      gitRun(["rev-parse", "--abbrev-ref", "HEAD"], cwd),
      gitRun(["status", "--porcelain=v1", "-uall"], cwd),
      gitRun(["diff", "--numstat"], cwd),
      gitRun(["diff", "--cached", "--numstat"], cwd),
    ]);
    const counts = new Map();
    for (const text of [unstaged.stdout, staged.stdout]) {
      for (const line of text.split("\n")) {
        const [a, d, p] = line.split("\t");
        if (!p) continue;
        const cur = counts.get(p) || { added: 0, removed: 0 };
        cur.added += parseInt(a, 10) || 0;
        cur.removed += parseInt(d, 10) || 0;
        counts.set(p, cur);
      }
    }
    const files = [];
    for (const line of status.stdout.split("\n")) {
      if (!line.trim()) continue;
      const code = line.slice(0, 2).trim() || "?";
      let p = line.slice(3).trim().replace(/^"|"$/g, "");
      const arrow = p.indexOf(" -> ");
      if (arrow >= 0) p = p.slice(arrow + 4).replace(/^"|"$/g, "");
      const c = counts.get(p) || { added: 0, removed: 0 };
      files.push({ path: p, status: code, added: c.added, removed: c.removed });
    }
    return { ok: true, repo: true, branch: branch.stdout.trim(), files };
  });

  // 单个文件的差异；未跟踪文件直接给文本预览。
  ipcMain.handle("git:diff", async (_e, file) => {
    if (typeof file !== "string" || !file.trim()) return { ok: false, error: "路径为空" };
    const cwd = readWorkspace() || ROOT;
    const abs = resolveWorkspacePath(file);
    if (!abs) return { ok: false, error: "invalid_path" };
    const tracked = await gitRun(["ls-files", "--error-unmatch", "--", file], cwd);
    if (!tracked.ok) {
      try {
        const text = fs.readFileSync(abs, "utf8").split(/\r?\n/).slice(0, 200).join("\n");
        return { ok: true, untracked: true, diff: text };
      } catch (err) {
        return { ok: false, error: String(err?.message || err) };
      }
    }
    const [unstaged, staged] = await Promise.all([
      gitRun(["diff", "--", file], cwd),
      gitRun(["diff", "--cached", "--", file], cwd),
    ]);
    return {
      ok: true,
      diff: [staged.stdout, unstaged.stdout].filter(Boolean).join("\n") || "(无文本差异)",
    };
  });

  // 导出对话为 Markdown 等文本文件。
  ipcMain.handle("file:export", async (_e, payload) => {
    const name = typeof payload?.defaultName === "string" ? payload.defaultName : "Q-export.md";
    const content = typeof payload?.content === "string" ? payload.content : "";
    const result = await dialog.showSaveDialog(win, { title: "导出对话", defaultPath: name });
    if (result.canceled || !result.filePath) return { saved: false };
    fs.writeFileSync(result.filePath, content, "utf8");
    return { saved: true, path: result.filePath };
  });

  // DSH（DeepSeek Harness）可选运行时探测：未安装时优雅返回。
  ipcMain.handle("runtime:probe", () =>
    new Promise((resolve) => {
      exec("dsh --version", { timeout: 5000, windowsHide: true }, (err, stdout) => {
        if (err) {
          resolve({ installed: false });
          return;
        }
        const text = String(stdout || "").trim();
        const m = text.match(/(\d+\.\d+[^\s]*)/);
        resolve({ installed: true, version: m ? m[1] : text.slice(0, 40) });
      });
    }),
  );

  ipcMain.on("win-min", () => win?.minimize());
  ipcMain.on("win-max", () => {
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on("win-close", () => win?.close());

  ipcMain.on("titlebar-theme", (_e, theme) => {
    if (!win) return;
    const dark = theme === "dark";
    win.setBackgroundColor(dark ? "#262624" : "#faf9f5");
  });
});

app.on("before-quit", () => {
  isQuitting = true;
  globalShortcut.unregisterAll();
  if (rpcBatchTimer) {
    clearTimeout(rpcBatchTimer);
    rpcBatchTimer = null;
  }
  if (resetTimer) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
});

app.on("window-all-closed", () => {
  isQuitting = true;
  if (resetTimer) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
  if (kernel) kernel.kill();
  app.quit();
});
