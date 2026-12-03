/**
 * run-electron：以「真正的 GUI 模式」拉起 electron 执行指定主进程脚本。
 *
 * 为什么需要它：某些环境（含部分 IDE / 沙箱 / CI）会设置 ELECTRON_RUN_AS_NODE=1，
 * 此时 electron 二进制退化成 node，require("electron") 变成路径字符串、app 为
 * undefined，任何窗口相关脚本都会在启动瞬间崩掉。这里显式剔除该变量再 spawn，
 * 让 `npm run smoke:i18n` 在任意环境下都能跑。
 *
 * 用法：node scripts/run-electron.cjs scripts/smoke-i18n.cjs
 */
const { spawnSync } = require("node:child_process");
const electronPath = require("electron");

const args = process.argv.slice(2);
if (!args.length) {
  console.error("用法：node scripts/run-electron.cjs <electron-主进程脚本> [参数...]");
  process.exit(2);
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(electronPath, args, { stdio: "inherit", env });
if (result.error) {
  console.error(`启动 electron 失败：${result.error.message}`);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
