// 极简 YAML front-matter 解析（零依赖，~120 行）。
// 只支持 SKILL.md 场景需要的子集：`--- ... ---` 包裹、`key: value`、
// 行内数组 `[a, b]`、引号、注释（`#`）、空值。**不抛错**：解析失败返回结构化的 error。
//
// 设计边界（有意不做）：嵌套对象、多行块（`|` / `>`）、锚点、多文档。

/** front-matter 解析错误（code 为机器可读，message 面向用户）。 */
export interface FrontMatterError {
  /** frontmatter_missing：没有 `---` 包裹；frontmatter_invalid：内部行语法错误 */
  code: "frontmatter_missing" | "frontmatter_invalid";
  message: string;
  /** 出错行号（1-based，指向原文文件行；仅 frontmatter_invalid 时有值） */
  line?: number;
}

/** 解析结果：data 为键值表（值可能是字符串或字符串数组），body 为 front-matter 之后的正文。 */
export interface FrontMatter {
  data: Record<string, string | string[]>;
  body: string;
  error?: FrontMatterError;
}

const DELIMITER = "---";

/** 去掉每行末尾的 ` # 注释`（引号内的 `#` 不处理：技能 front-matter 里极少出现）。 */
function stripComment(line: string): string {
  const index = line.indexOf("#");
  if (index < 0) return line;
  // 行首即注释 → 整个丢弃
  if (line.slice(0, index).trim() === "") return "";
  return line.slice(0, index);
}

/** 去引号：`"x"` / `'x'` → x；其它原样返回。 */
function unquote(value: string): string {
  const text = value.trim();
  if (text.length >= 2) {
    const first = text[0];
    const last = text[text.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      const inner = text.slice(1, -1);
      return first === '"' ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : inner.replace(/''/g, "'");
    }
  }
  return text;
}

/** 行内数组：`[a, b]` → ["a","b"]（空项丢弃，支持引号）。 */
function parseInlineArray(value: string): string[] {
  const inner = value.trim().replace(/^\[/, "").replace(/\]$/, "");
  if (!inner.trim()) return [];
  return inner
    .split(",")
    .map((item) => unquote(item))
    .filter((item) => item.length > 0);
}

/** 单个值：数组 / 引号字符串 / 裸字符串 / 空串。 */
function parseValue(raw: string): string | string[] {
  const value = raw.trim();
  if (value.startsWith("[") && value.endsWith("]")) return parseInlineArray(value);
  return unquote(value);
}

/**
 * 解析 Markdown 文本的 front-matter。
 * - 无 front-matter：返回 `{data:{}, body:全文, error:{code:"frontmatter_missing"}}`
 * - 有 front-matter 但内部行非法：返回已解析的 data（尽力）+ `frontmatter_invalid`
 * - 正常：返回 data + body，无 error
 */
export function parseFrontMatter(text: string): FrontMatter {
  const source = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const lines = source.split("\n");
  if (!lines.length || lines[0].trim() !== DELIMITER) {
    return {
      data: {},
      body: source,
      error: { code: "frontmatter_missing", message: "缺少 front-matter（首行必须是 ---）" },
    };
  }
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === DELIMITER);
  if (endIndex < 0) {
    return {
      data: {},
      body: source,
      error: { code: "frontmatter_invalid", message: "front-matter 未闭合（缺少结束的 ---）", line: 1 },
    };
  }

  const data: Record<string, string | string[]> = {};
  let firstError: FrontMatterError | undefined;
  for (let i = 1; i < endIndex; i++) {
    const rawLine = lines[i];
    const line = stripComment(rawLine).trim();
    if (!line) continue;
    const colon = line.indexOf(":");
    if (colon <= 0) {
      if (!firstError) {
        firstError = {
          code: "frontmatter_invalid",
          message: `第 ${i + 1} 行不是合法的 key: value：${rawLine.trim()}`,
          line: i + 1,
        };
      }
      continue;
    }
    const key = line.slice(0, colon).trim().toLowerCase();
    if (!/^[a-z_][a-z0-9_-]*$/.test(key)) {
      if (!firstError) {
        firstError = {
          code: "frontmatter_invalid",
          message: `第 ${i + 1} 行的键名非法：${key}`,
          line: i + 1,
        };
      }
      continue;
    }
    data[key] = parseValue(line.slice(colon + 1));
  }

  const body = lines.slice(endIndex + 1).join("\n").replace(/^\n+/, "");
  return firstError ? { data, body, error: firstError } : { data, body };
}

/** 取标量字段：数组值取第一个元素（front-matter 写错形态时尽量宽容）。 */
export function scalar(data: Record<string, string | string[]>, key: string): string | undefined {
  const value = data[key];
  if (typeof value === "string") return value.trim() || undefined;
  if (Array.isArray(value)) return value.length ? value[0].trim() || undefined : undefined;
  return undefined;
}

/** 取数组字段：兼容 `[a, b]` 与 `a, b` 两种写法。 */
export function stringArray(
  data: Record<string, string | string[]>,
  key: string,
): string[] | undefined {
  const value = data[key];
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
  const text = value.trim();
  if (!text) return undefined;
  return text
    .split(",")
    .map((v) => unquote(v))
    .filter(Boolean);
}
