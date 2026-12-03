#!/usr/bin/env node
/**
 * tokens2css.mjs — 把嵌套的 design tokens 拍平成 CSS 自定义属性。
 *
 * 为什么要做这一步：设计系统里 token 是唯一事实来源，但样式层只认 CSS 变量。
 * 两边手工同步一定会漂移（改了 token 忘了改 CSS），所以用一次机械转换把它们绑死：
 * token 变了就重新生成，生成物不手改。
 *
 * 用法：
 *   node tokens2css.mjs tokens.json
 *   node tokens2css.mjs tokens.json --selector :root --out tokens.css
 *   node tokens2css.mjs tokens.json --json
 *
 * 命名规则：color.brand.primary → --color-brand-primary；fontSize.500 → --font-size-500。
 * 键名里的 camelCase 会转成 kebab-case，数字段原样保留（500 就是 500，不做补零）。
 * 以 $ 或 _ 开头的键视为注释/元信息，不生成变量。
 */
import { promises as fs } from "node:fs";
import path from "node:path";

/** 这些分组里的裸数字要补 px，其余分组（lineHeight/fontWeight/zIndex）必须保持无单位。 */
const PX_GROUPS = new Set(["space", "radius", "fontSize", "borderWidth"]);

/** camelCase / snake_case → kebab-case。数字与短横线原样通过。 */
function kebab(key) {
  return String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
    .replace(/_/g, "-")
    .replace(/[\s.]+/g, "-")
    .toLowerCase();
}

/** 纯对象（排除 null 与数组）：数组在阴影里表示多层，不能当普通容器递归。 */
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 带 value 字段的对象是叶子（{value, description} 形态）。 */
function isLeafObject(value) {
  return isPlainObject(value) && Object.prototype.hasOwnProperty.call(value, "value");
}

function fail(message) {
  throw new Error(message);
}

/**
 * 单值渲染：字符串原样透传（允许 "16px" / "1.25rem"），数字按分组补单位。
 * 这里宁可报错也不输出空值——一个 `--space-4: ;` 的变量会让整段样式静默失效，
 * 比直接失败难查得多。
 */
function renderScalar(value, pathSegments) {
  const group = pathSegments[0];
  const where = pathSegments.join(".");

  if (typeof value === "string") {
    const text = value.trim();
    if (!text) fail(`令牌 ${where} 的值为空字符串`);
    return text;
  }

  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail(`令牌 ${where} 不是有限数字：${value}`);
    if (PX_GROUPS.has(group)) return `${value}px`;
    // 动效时长按毫秒输出，否则 transition 会把它当成秒，动画慢 1000 倍
    if (group === "motion" && pathSegments[1] === "duration") return `${value}ms`;
    return String(value);
  }

  if (typeof value === "boolean") {
    fail(`令牌 ${where} 是布尔值，无法转成 CSS 值`);
  }
  fail(`令牌 ${where} 的类型不受支持：${Array.isArray(value) ? "array" : typeof value}`);
}

/** 单个阴影层 → `0 2px 6px 0 rgba(...)`；spread 缺省按 0 处理，inset 可选。 */
function renderShadowLayer(layer, where) {
  if (typeof layer === "string") {
    const text = layer.trim();
    if (!text) fail(`阴影 ${where} 的值为空字符串`);
    return text;
  }
  if (!isPlainObject(layer)) fail(`阴影 ${where} 必须是对象或字符串`);

  const offsetX = layer.offsetX ?? 0;
  const offsetY = layer.offsetY ?? 0;
  const blur = layer.blur ?? 0;
  const spread = layer.spread ?? 0;
  const color = layer.color;
  for (const [name, num] of Object.entries({ offsetX, offsetY, blur, spread })) {
    if (typeof num !== "number" || !Number.isFinite(num)) {
      fail(`阴影 ${where} 的 ${name} 必须是数字`);
    }
  }
  if (typeof color !== "string" || !color.trim()) {
    fail(`阴影 ${where} 缺少 color（必须写清颜色与透明度，不要依赖默认值）`);
  }
  const inset = layer.inset ? "inset " : "";
  return `${inset}${offsetX}px ${offsetY}px ${blur}px ${spread}px ${color.trim()}`;
}

/** 阴影可以是单层对象，也可以是层数组（多层阴影按逗号拼接）。 */
function renderShadow(value, where) {
  if (Array.isArray(value)) {
    if (!value.length) fail(`阴影 ${where} 是空数组`);
    return value.map((layer, index) => renderShadowLayer(layer, `${where}[${index}]`)).join(", ");
  }
  return renderShadowLayer(value, where);
}

/**
 * 递归拍平。返回 [{ name, value, comment, group }]，顺序与 JSON 书写顺序一致
 * （保证多次生成的结果可 diff，不会因为遍历顺序变化产生噪音）。
 */
function flatten(node, pathSegments = [], out = []) {
  // 阴影是复合值，必须在进入递归前拦下，否则会被拆成 --shadow-sm-offset-x 这种碎变量
  if (pathSegments[0] === "shadow" && pathSegments.length >= 2) {
    out.push({
      name: `--${pathSegments.map(kebab).join("-")}`,
      value: renderShadow(node, pathSegments.join(".")),
      comment: "",
      group: pathSegments[0],
    });
    return out;
  }

  if (isPlainObject(node) && !isLeafObject(node)) {
    for (const [key, child] of Object.entries(node)) {
      if (key.startsWith("$") || key.startsWith("_")) continue;
      flatten(child, [...pathSegments, key], out);
    }
    return out;
  }

  if (isLeafObject(node)) {
    out.push({
      name: `--${pathSegments.map(kebab).join("-")}`,
      value: renderScalar(node.value, pathSegments),
      comment: typeof node.description === "string" ? node.description.trim() : "",
      group: pathSegments[0],
    });
    return out;
  }

  out.push({
    name: `--${pathSegments.map(kebab).join("-")}`,
    value: renderScalar(node, pathSegments),
    comment: "",
    group: pathSegments[0],
  });
  return out;
}

/** 生成 CSS 文本；按顶层分组插注释，方便人读，也方便按组搜索。 */
function renderCss(items, selector, sourceName) {
  const lines = [
    `/* 由 tokens2css.mjs 生成，源文件 ${sourceName}。改 token 后重新生成，不要手改本文件。 */`,
    `${selector} {`,
  ];
  let currentGroup = null;
  for (const item of items) {
    if (item.group !== currentGroup) {
      currentGroup = item.group;
      if (lines.length > 2) lines.push("");
      lines.push(`  /* ===== ${currentGroup} ===== */`);
    }
    const comment = item.comment ? ` /* ${item.comment} */` : "";
    lines.push(`  ${item.name}: ${item.value};${comment}`);
  }
  lines.push("}");
  return `${lines.join("\n")}\n`;
}

function usage() {
  return [
    "用法: node tokens2css.mjs <tokens.json> [--selector :root] [--out file.css] [--json]",
    "",
    "  --selector <sel>   外层选择器，默认 :root",
    "  --out <file>       写入 CSS 文件；不传则打印到 stdout",
    "  --json             只输出 { \"--变量名\": \"值\" } 映射表，便于测试与比对",
  ].join("\n");
}

async function main(argv) {
  const positional = [];
  let selector = ":root";
  let outFile = null;
  let jsonOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--selector") {
      selector = argv[++i];
      if (!selector) fail("--selector 后面缺少值");
    } else if (arg === "--out") {
      outFile = argv[++i];
      if (!outFile) fail("--out 后面缺少文件路径");
    } else if (arg === "--json") {
      jsonOnly = true;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(`${usage()}\n`);
      return 0;
    } else if (arg.startsWith("-")) {
      fail(`未知参数：${arg}\n${usage()}`);
    } else {
      positional.push(arg);
    }
  }

  const input = positional[0];
  if (!input) fail(`缺少 tokens.json 路径\n${usage()}`);

  const text = await fs.readFile(input, "utf8");
  let tokens;
  try {
    tokens = JSON.parse(text);
  } catch (error) {
    fail(`无法解析 ${input}：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isPlainObject(tokens)) fail(`${input} 的顶层必须是对象`);

  const items = flatten(tokens);
  if (!items.length) fail(`${input} 里没有可转换的令牌`);

  if (jsonOnly) {
    const mapping = {};
    for (const item of items) mapping[item.name] = item.value;
    process.stdout.write(`${JSON.stringify(mapping, null, 2)}\n`);
    return 0;
  }

  const css = renderCss(items, selector, path.basename(input));
  if (outFile) {
    await fs.mkdir(path.dirname(path.resolve(outFile)), { recursive: true });
    await fs.writeFile(outFile, css, "utf8");
    process.stdout.write(`已写入 ${outFile}（${items.length} 个变量）\n`);
    return 0;
  }

  process.stdout.write(css);
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    process.stderr.write(`tokens2css 失败：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
