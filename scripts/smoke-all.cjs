/**
 * smoke-all：顺序执行 package.json 里所有 `smoke:*` 脚本，输出汇总表。
 *
 * 用途：交付 / 回归时一条命令拿到全局绿灯结论，避免漏跑某条 smoke。
 * 每条独立子进程，互不污染环境（尤其 smoke:i18n 需要清掉 ELECTRON_RUN_AS_NODE）。
 *
 * 运行：npm run smoke:all
 */
const { spawnSync } = require("node:child_process");
const pkg = require("../package.json");

const SELF = "smoke:all";
const names = Object.keys(pkg.scripts).filter((k) => k.startsWith("smoke") && k !== SELF && k !== "smoke");

if (!names.length) {
  console.error("没有可执行的 smoke:* 脚本");
  process.exit(2);
}

const pass = [];
const fail = [];

for (const name of names) {
  process.stdout.write(`\n=== ${name} ===\n`);
  const r = spawnSync("npm", ["run", "-s", name], { stdio: "inherit", shell: true });
  if (r.status === 0) {
    pass.push(name);
  } else {
    fail.push({ name, status: r.status, signal: r.signal });
  }
}

console.log("\n================ SMOKE 汇总 ================");
for (const n of pass) console.log(`PASS  ${n}`);
for (const f of fail) console.log(`FAIL  ${f.name} (exit=${f.status}${f.signal ? `, signal=${f.signal}` : ""})`);
console.log(`--------------------------------------------`);
console.log(`合计 ${names.length} 条：通过 ${pass.length}，失败 ${fail.length}`);

if (fail.length) {
  console.error(`\nFAIL: ${fail.map((f) => f.name).join(", ")} 未通过`);
  process.exit(1);
}
console.log("\nOK: 全部 smoke 通过。");
