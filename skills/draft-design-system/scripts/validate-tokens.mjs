#!/usr/bin/env node
/**
 * validate-tokens.mjs — 设计 token 的完整性校验。
 *
 * 校验的意义在于把"约定"变成可执行的检查：分组没漏、颜色写得出来、缓动是合法曲线、
 * 层级是整数。每条错误都带上具体路径和原因，因为"invalid tokens"这种提示没法修。
 *
 * 用法：node validate-tokens.mjs tokens.json
 * 退出码：0 全部通过；1 存在问题（或文件读不了 / JSON 坏了）。
 */
import { promises as fs } from "node:fs";

/** 缺少任何一组，下游生成 CSS 或写组件时就会出现"这个值从哪来"的空洞。 */
const REQUIRED_GROUPS = [
  "color",
  "space",
  "radius",
  "fontSize",
  "lineHeight",
  "fontFamily",
  "fontWeight",
  "shadow",
  "motion",
  "zIndex",
];

const REQUIRED_COLOR_GROUPS = ["brand", "neutral", "semantic"];

const HEX_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const COLOR_FUNC_RE = /^(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\(/i;
const COLOR_KEYWORDS = new Set(["transparent", "currentcolor", "inherit", "none"]);
const LENGTH_RE = /^-?(?:\d+|\d*\.\d+)(px|rem|em|%|vh|vw|vmin|vmax|ch|ex|pt|cm|mm|in)$/i;
const DURATION_RE = /^(?:\d+|\d*\.\d+)(ms|s)$/i;
const EASING_KEYWORDS = new Set([
  "linear",
  "ease",
  "ease-in",
  "ease-out",
  "ease-in-out",
  "step-start",
  "step-end",
]);

const problems = [];

function add(pathSegments, reason) {
  problems.push({ path: pathSegments.join("."), reason });
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 取出叶子的实际值：兼容裸值与 {value, description} 两种写法；返回 path 后缀。 */
function readLeaf(node, pathSegments) {
  if (isPlainObject(node)) {
    if (!Object.prototype.hasOwnProperty.call(node, "value")) {
      add(pathSegments, "缺少 value 字段（要么直接写值，要么写成 { value, description }）");
      return { ok: false };
    }
    return { ok: true, value: node.value, path: [...pathSegments, "value"] };
  }
  return { ok: true, value: node, path: pathSegments };
}

function describeType(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "数组";
  if (typeof value === "number") return `数字 ${value}`;
  if (typeof value === "string") return `字符串 "${value}"`;
  return typeof value;
}

/** 颜色：hex / rgb(a) / hsl(a) / oklch / oklab / lab / lch / color() / 少量关键字。 */
function checkColor(value, pathSegments) {
  if (typeof value !== "string") {
    add(pathSegments, `不是合法颜色（需要一个字符串，收到 ${describeType(value)}）`);
    return;
  }
  const text = value.trim();
  if (!text) {
    add(pathSegments, "不是合法颜色（空字符串）");
    return;
  }
  if (COLOR_KEYWORDS.has(text.toLowerCase())) return;
  if (text.startsWith("#")) {
    if (!HEX_RE.test(text)) {
      add(pathSegments, `"${text}" 不是合法颜色（十六进制只能是 3/4/6/8 位十六进制数字）`);
    }
    return;
  }
  const match = COLOR_FUNC_RE.exec(text);
  if (!match) {
    add(pathSegments, `"${text}" 不是合法颜色（需要 #rrggbb、rgb()、hsl()、oklch() 等）`);
    return;
  }
  if (!text.endsWith(")")) {
    add(pathSegments, `"${text}" 不是合法颜色（${match[1]}() 缺少右括号）`);
    return;
  }
  const inner = text.slice(text.indexOf("(") + 1, -1).trim();
  if (!inner) add(pathSegments, `"${text}" 不是合法颜色（${match[1]}() 参数为空）`);
}

/** 尺寸：数字（按分组补单位）或带单位的字符串。 */
function checkLength(value, pathSegments, group, { allowZero = true, positive = false } = {}) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      add(pathSegments, `不是合法尺寸（${value} 不是有限数字）`);
      return;
    }
    if (positive ? value <= 0 : value < 0) {
      add(pathSegments, `不是合法尺寸（${group} 要求${positive ? "大于 0" : "不小于 0"}，收到 ${value}）`);
    }
    return;
  }
  if (typeof value === "string") {
    const text = value.trim();
    if (text === "0" && allowZero) return;
    if (LENGTH_RE.test(text)) return;
    add(pathSegments, `"${text}" 不是合法尺寸（需要数字，或带单位的字符串如 16px / 1.25rem）`);
    return;
  }
  add(pathSegments, `不是合法尺寸（收到 ${describeType(value)}）`);
}

function checkEasing(value, pathSegments) {
  if (typeof value !== "string") {
    add(pathSegments, `不是合法缓动（需要字符串，收到 ${describeType(value)}）`);
    return;
  }
  const text = value.trim();
  if (EASING_KEYWORDS.has(text)) return;

  const cubic = /^cubic-bezier\(([^()]*)\)$/.exec(text);
  if (cubic) {
    const parts = cubic[1].split(",").map((part) => part.trim());
    if (parts.length !== 4) {
      add(pathSegments, `"${text}" 不是合法缓动（cubic-bezier 需要 4 个参数）`);
      return;
    }
    const nums = parts.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) {
      add(pathSegments, `"${text}" 不是合法缓动（cubic-bezier 的 4 个参数必须都是数字）`);
      return;
    }
    if (nums[0] < 0 || nums[0] > 1 || nums[2] < 0 || nums[2] > 1) {
      add(pathSegments, `"${text}" 不是合法缓动（cubic-bezier 第 1、3 个参数是 x 轴，必须在 0 到 1 之间）`);
    }
    return;
  }

  const steps = /^steps\(\s*(\d+)\s*(?:,\s*(jump-start|jump-end|jump-none|jump-both|start|end)\s*)?\)$/.exec(text);
  if (steps) {
    if (Number(steps[1]) < 1) add(pathSegments, `"${text}" 不是合法缓动（steps 的步数必须 ≥ 1）`);
    return;
  }

  add(
    pathSegments,
    `"${text}" 不是合法缓动（需要关键字 linear/ease/ease-in/ease-out/ease-in-out/step-start/step-end、cubic-bezier(4 个数字) 或 steps(整数)）`,
  );
}

function validateColorGroup(color) {
  for (const name of REQUIRED_COLOR_GROUPS) {
    if (!isPlainObject(color[name])) {
      add(["color", name], `缺少 ${name} 色组（brand / neutral / semantic 三组都必须存在）`);
      continue;
    }
    const tokens = color[name];
    const keys = Object.keys(tokens).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
    if (!keys.length) add(["color", name], "色组为空，至少需要一个颜色");
    for (const key of keys) {
      const leaf = readLeaf(tokens[key], ["color", name, key]);
      if (leaf.ok) checkColor(leaf.value, leaf.path);
    }
  }
}

function validateSpaceLike(group, value, { positive = false } = {}) {
  const keys = Object.keys(value).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
  if (!keys.length) add([group], "分组为空，至少需要一个值");
  for (const key of keys) {
    const leaf = readLeaf(value[key], [group, key]);
    if (leaf.ok) checkLength(leaf.value, leaf.path, group, { positive });
  }
}

function validateLineHeight(lineHeight) {
  const keys = Object.keys(lineHeight).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
  if (!keys.length) add(["lineHeight"], "分组为空，至少需要一个值");
  for (const key of keys) {
    const leaf = readLeaf(lineHeight[key], ["lineHeight", key]);
    if (!leaf.ok) continue;
    const raw = leaf.value;
    if (typeof raw === "number") {
      if (!Number.isFinite(raw) || raw <= 0) {
        add(leaf.path, `不是合法行高（无单位数字必须大于 0，收到 ${raw}）`);
      }
      continue;
    }
    if (typeof raw === "string" && LENGTH_RE.test(raw.trim())) continue;
    add(leaf.path, `不是合法行高（需要大于 0 的数字，或 1.5 / 150% 这类字符串，收到 ${describeType(raw)}）`);
  }
}

function validateFontFamily(fontFamily) {
  const keys = Object.keys(fontFamily).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
  if (!keys.length) add(["fontFamily"], "分组为空，至少需要一个字体栈");
  for (const key of keys) {
    const leaf = readLeaf(fontFamily[key], ["fontFamily", key]);
    if (!leaf.ok) continue;
    if (typeof leaf.value !== "string" || !leaf.value.trim()) {
      add(leaf.path, `不是合法字体栈（需要非空字符串，收到 ${describeType(leaf.value)}）`);
    }
  }
}

function validateFontWeight(fontWeight) {
  const keys = Object.keys(fontWeight).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
  if (!keys.length) add(["fontWeight"], "分组为空，至少需要一个字重");
  for (const key of keys) {
    const leaf = readLeaf(fontWeight[key], ["fontWeight", key]);
    if (!leaf.ok) continue;
    const raw = leaf.value;
    if (!Number.isInteger(raw) || raw < 1 || raw > 1000) {
      add(leaf.path, `不是合法字重（需要 1–1000 的整数，如 400 / 600，收到 ${describeType(raw)}）`);
    }
  }
}

function validateShadow(shadow) {
  const keys = Object.keys(shadow).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
  if (!keys.length) add(["shadow"], "分组为空，至少需要一个阴影");
  for (const key of keys) {
    const node = shadow[key];
    const base = ["shadow", key];
    if (typeof node === "string") {
      if (!node.trim()) add(base, "阴影是空字符串");
      continue;
    }
    // 数组表示多层阴影，逐层校验；路径带下标，便于定位是哪一层写错
    const layers = Array.isArray(node) ? node : [node];
    if (!layers.length) add(base, "阴影数组为空");
    layers.forEach((layer, index) => {
      const at = Array.isArray(node) ? [...base, String(index)] : base;
      if (!isPlainObject(layer)) {
        add(at, `阴影必须是对象 { offsetX, offsetY, blur, spread, color } 或字符串，收到 ${describeType(layer)}`);
        return;
      }
      for (const field of ["offsetX", "offsetY", "blur"]) {
        if (typeof layer[field] !== "number" || !Number.isFinite(layer[field])) {
          add([...at, field], "缺少或不是数字（阴影必须写清偏移与模糊半径，不要依赖隐含默认值）");
        }
      }
      if (layer.spread !== undefined && (typeof layer.spread !== "number" || !Number.isFinite(layer.spread))) {
        add([...at, "spread"], `不是数字（收到 ${describeType(layer.spread)}）`);
      }
      if (layer.color === undefined) {
        add([...at, "color"], "缺少 color（必须显式写颜色与透明度）");
      } else {
        checkColor(layer.color, [...at, "color"]);
      }
    });
  }
}

function validateMotion(motion) {
  if (!isPlainObject(motion.duration)) {
    add(["motion", "duration"], "缺少 duration 分组");
  } else {
    const keys = Object.keys(motion.duration).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
    if (!keys.length) add(["motion", "duration"], "分组为空，至少需要一个时长");
    for (const key of keys) {
      const leaf = readLeaf(motion.duration[key], ["motion", "duration", key]);
      if (!leaf.ok) continue;
      const raw = leaf.value;
      if (typeof raw === "number") {
        if (!Number.isFinite(raw) || raw < 0) {
          add(leaf.path, `不是合法时长（毫秒数必须不小于 0，收到 ${raw}）`);
        }
        continue;
      }
      if (typeof raw === "string" && DURATION_RE.test(raw.trim())) continue;
      add(leaf.path, `不是合法时长（需要毫秒数字如 200，或 "200ms" / "0.3s"，收到 ${describeType(raw)}）`);
    }
  }

  if (!isPlainObject(motion.easing)) {
    add(["motion", "easing"], "缺少 easing 分组");
  } else {
    const keys = Object.keys(motion.easing).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
    if (!keys.length) add(["motion", "easing"], "分组为空，至少需要一条缓动曲线");
    for (const key of keys) {
      const leaf = readLeaf(motion.easing[key], ["motion", "easing", key]);
      if (leaf.ok) checkEasing(leaf.value, leaf.path);
    }
  }
}

function validateZIndex(zIndex) {
  const keys = Object.keys(zIndex).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
  if (!keys.length) add(["zIndex"], "分组为空，至少需要一个层级");
  for (const key of keys) {
    const leaf = readLeaf(zIndex[key], ["zIndex", key]);
    if (!leaf.ok) continue;
    const raw = leaf.value;
    if (!Number.isInteger(raw)) {
      add(leaf.path, `不是合法层级（必须是整数，例如 1000，收到 ${describeType(raw)}）`);
    }
  }
}

function validate(tokens) {
  if (!isPlainObject(tokens)) {
    add([], "顶层必须是对象");
    return;
  }

  for (const group of REQUIRED_GROUPS) {
    if (!Object.prototype.hasOwnProperty.call(tokens, group)) {
      add([group], `缺少必填分组 ${group}`);
      continue;
    }
    if (!isPlainObject(tokens[group])) {
      add([group], `分组必须是对象，收到 ${describeType(tokens[group])}`);
      continue;
    }
    // 分组存在但内容为空，等同没定义
    const keys = Object.keys(tokens[group]).filter((key) => !key.startsWith("$") && !key.startsWith("_"));
    if (!keys.length) add([group], "分组为空，至少需要一个值");
  }

  if (isPlainObject(tokens.color)) validateColorGroup(tokens.color);
  if (isPlainObject(tokens.space)) validateSpaceLike("space", tokens.space);
  if (isPlainObject(tokens.radius)) validateSpaceLike("radius", tokens.radius);
  if (isPlainObject(tokens.fontSize)) validateSpaceLike("fontSize", tokens.fontSize, { positive: true });
  if (isPlainObject(tokens.lineHeight)) validateLineHeight(tokens.lineHeight);
  if (isPlainObject(tokens.fontFamily)) validateFontFamily(tokens.fontFamily);
  if (isPlainObject(tokens.fontWeight)) validateFontWeight(tokens.fontWeight);
  if (isPlainObject(tokens.shadow)) validateShadow(tokens.shadow);
  if (isPlainObject(tokens.motion)) validateMotion(tokens.motion);
  if (isPlainObject(tokens.zIndex)) validateZIndex(tokens.zIndex);
}

/** 统计叶子令牌数量，只用于成功提示，不参与校验。 */
function countLeaves(node) {
  if (!isPlainObject(node)) return 1;
  if (Object.prototype.hasOwnProperty.call(node, "value")) return 1;
  let total = 0;
  for (const [key, child] of Object.entries(node)) {
    if (key.startsWith("$") || key.startsWith("_")) continue;
    total += countLeaves(child);
  }
  return total;
}

async function main(argv) {
  const input = argv.find((arg) => !arg.startsWith("-"));
  if (!input) {
    process.stderr.write("用法: node validate-tokens.mjs <tokens.json>\n");
    return 2;
  }

  let tokens;
  try {
    tokens = JSON.parse(await fs.readFile(input, "utf8"));
  } catch (error) {
    process.stderr.write(`无法读取或解析 ${input}：${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }

  validate(tokens);

  if (problems.length) {
    process.stderr.write(`token 校验未通过，共 ${problems.length} 处问题：\n`);
    for (const problem of problems) {
      process.stderr.write(`  - ${problem.path || "<根>"}: ${problem.reason}\n`);
    }
    return 1;
  }

  process.stdout.write(`token 校验通过：${REQUIRED_GROUPS.length} 个分组，${countLeaves(tokens)} 个叶子令牌\n`);
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code ?? 0;
  })
  .catch((error) => {
    process.stderr.write(`validate-tokens 异常：${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
