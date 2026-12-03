// 预加载脚本：只暴露最小 RPC 桥，渲染进程无 Node 权限。
const { contextBridge, ipcRenderer } = require("electron");

// 提示词与通用方法走内核 JSON-RPC；在此做 Promise 桥，渲染层无需自行维护请求 id。
let promptSeq = 0;
function promptRpc(method, params) {
  return new Promise((resolve, reject) => {
    const id = `prompt-${++promptSeq}`;
    const settle = (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return false;
      }
      if (msg.id !== id) return false;
      ipcRenderer.removeListener("rpc-line", onLine);
      ipcRenderer.removeListener("rpc-batch", onBatch);
      if (msg.error) reject(new Error(msg.error.message || "RPC error"));
      else resolve(msg.result);
      return true;
    };
    const onLine = (_event, line) => settle(line);
    const onBatch = (_event, lines) => {
      if (!Array.isArray(lines)) return;
      for (const line of lines) {
        if (settle(line)) break;
      }
    };
    ipcRenderer.on("rpc-line", onLine);
    ipcRenderer.on("rpc-batch", onBatch);
    ipcRenderer.send("rpc", JSON.stringify({ jsonrpc: "2.0", id, method, params }));
  });
}

contextBridge.exposeInMainWorld("fusion", {
  send: (line) => ipcRenderer.send("rpc", line),
  onLine: (cb) => {
    ipcRenderer.on("rpc-line", (_event, line) => cb(line));
    ipcRenderer.on("rpc-batch", (_event, lines) => {
      if (!Array.isArray(lines)) return;
      for (const line of lines) cb(line);
    });
  },
  rpc: (method, params) => promptRpc(method, params),
  toggleQuickBar: () => ipcRenderer.invoke("quickbar:toggle"),
  hideQuickBar: () => ipcRenderer.invoke("quickbar:hide"),
  promoteFromQuickBar: (payload) => ipcRenderer.invoke("quickbar:promote", payload),
  onQuickBarShown: (cb) => ipcRenderer.on("quickbar:shown", (_event, data) => cb(data)),
  onQuickBarPromoted: (cb) => ipcRenderer.on("quickbar:promoted", (_event, data) => cb(data)),
  copyText: (text) => ipcRenderer.invoke("clipboard:write", text),
  openExternal: (url) => ipcRenderer.send("open-external", url),
  setTitleBarTheme: (theme) => ipcRenderer.send("titlebar-theme", theme),
  minimize: () => ipcRenderer.send("win-min"),
  toggleMaximize: () => ipcRenderer.send("win-max"),
  close: () => ipcRenderer.send("win-close"),
  getProviderConfig: () => ipcRenderer.invoke("provider-config:get"),
  saveProviderConfig: (cfg) => ipcRenderer.invoke("provider-config:save", cfg),
  testProvider: (cfg) => ipcRenderer.invoke("provider:test", cfg),
  detectLocalModels: () => ipcRenderer.invoke("provider:detect-local"),
  probeDsh: () => ipcRenderer.invoke("runtime:probe"),
  getWorkspace: () => ipcRenderer.invoke("workspace:get"),
  pickWorkspace: () => ipcRenderer.invoke("workspace:pick"),
  exportFile: (payload) => ipcRenderer.invoke("file:export", payload),
  // T16：产物卡片的「打开」与「在文件夹中显示」（相对路径由主进程按工作区解析）。
  openPath: (target) => ipcRenderer.invoke("file:open", target),
  revealPath: (target) => ipcRenderer.invoke("file:reveal", target),
  // 工作台：绝对路径（网页预览）、终端命令、git 变更。
  pathOf: (target) => ipcRenderer.invoke("file:abs", target),
  listWorkspace: () => ipcRenderer.invoke("workspace:list"),
  runCommand: (command) => ipcRenderer.invoke("term:run", command),
  gitChanges: () => ipcRenderer.invoke("git:changes"),
  gitDiff: (file) => ipcRenderer.invoke("git:diff", file),
  getAppSettings: () => ipcRenderer.invoke("app-settings:get"),
  saveAppSettings: (next) => ipcRenderer.invoke("app-settings:save", next),
  setZoom: (value) => ipcRenderer.invoke("window:set-zoom", value),
  notifyDone: (payload) => ipcRenderer.invoke("notify:show", payload),
  importChats: () => ipcRenderer.invoke("data:import"),
  openDataDir: () => ipcRenderer.invoke("data:open-dir"),
  getAppInfo: () => ipcRenderer.invoke("app-info:get"),
  checkUpdate: () => ipcRenderer.invoke("update:check"),
  getPromptInfo: (model) => promptRpc("prompt/get", model ? { model } : {}),
  refreshPrompt: (model) => promptRpc("prompt/refresh", model ? { model } : {}),
  onKernelEvent: (cb) => ipcRenderer.on("kernel-event", (_event, payload) => cb(payload)),
});
