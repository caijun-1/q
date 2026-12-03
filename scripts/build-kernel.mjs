// 使用 esbuild 将 src/cli.ts 预编译为单文件 ESM（dist/cli.mjs），
// 生产/桌面端启动时无需经由 tsx 运行时转译，显著降低冷启动耗时。
import { build } from "esbuild";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

await build({
  entryPoints: [path.join(ROOT, "src/cli.ts")],
  outfile: path.join(ROOT, "dist/cli.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  sourcemap: false,
  minify: false,
  external: ["electron", "node:sqlite"],
  banner: {
    js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);',
  },
});

console.log("OK: dist/cli.mjs 预编译完成");
