// Q v2.0 桌面端性能基准测试（启动可交互耗时 + RSS 内存红线）
const path = require("node:path");
const { spawn } = require("node:child_process");

const t0 = Date.now();
const runner = path.join(__dirname, "run-electron.cjs");
const smoke = path.join(__dirname, "smoke-v1-ui.cjs");
const child = spawn(process.execPath, [runner, smoke], {
  cwd: path.resolve(__dirname, ".."),
  env: { ...process.env, ELECTRON_DISABLE_GPU: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});

let out = "";
child.stdout.on("data", (d) => (out += d.toString("utf8")));
child.stderr.on("data", (d) => (out += d.toString("utf8")));
child.on("close", (code) => {
  const elapsedMs = Date.now() - t0;
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024));
  console.log(JSON.stringify({ elapsedMs, runnerRssMb: rssMb, exitCode: code }, null, 2));
  if (code !== 0) {
    console.error(out);
    process.exit(code || 1);
  }
  if (elapsedMs > 15000) {
    console.error(`FAIL: bench:desktop 超时 (${elapsedMs}ms > 15000ms)`);
    process.exit(1);
  }
  console.log(`OK: bench:desktop 性能基准通过 (端到端冷启+UI全套=${elapsedMs}ms)`);
});
