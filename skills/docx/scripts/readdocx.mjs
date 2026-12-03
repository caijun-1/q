#!/usr/bin/env node
// 为什么自己解析 XML：读外部 docx 不能假设结构和前缀，但只需要「段落 / 表格 / 列表」这层语义，
// 所以写一个宽容的小解析器（跳过声明/注释/CDATA、任意命名空间前缀），比背 DOM 依赖更可控。
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { readZip } from "./zip.mjs";

/* ---------------- 极简 XML 解析 ---------------- */

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (match, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return ENTITIES[body] ?? match;
  });
}

/** 找标签结束的 `>`，跳过属性引号内的 `>`。 */
function findTagEnd(text, from) {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return i;
    }
  }
  return text.length;
}

/** 属性名去前缀并小写，这样 w:val / ns0:val 都能用 attrs.val 取到。 */
function parseAttrs(text) {
  const attrs = {};
  const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m;
  while ((m = re.exec(text))) {
    const rawKey = m[1].toLowerCase();
    const key = rawKey.includes(":") ? rawKey.slice(rawKey.lastIndexOf(":") + 1) : rawKey;
    attrs[key] = decodeEntities(m[3] !== undefined ? m[3] : (m[4] ?? ""));
  }
  return attrs;
}

function localName(raw) {
  const idx = raw.lastIndexOf(":");
  return (idx < 0 ? raw : raw.slice(idx + 1)).toLowerCase();
}

/** 返回虚拟根节点；元素形如 {name(小写本地名), attrs, children}，文本是 string。 */
function parseXml(xml) {
  const root = { name: "#root", attrs: {}, children: [] };
  const stack = [root];
  let i = 0;
  const pushText = (value, decode = true) => {
    if (value) stack[stack.length - 1].children.push(decode ? decodeEntities(value) : value);
  };

  while (i < xml.length) {
    const lt = xml.indexOf("<", i);
    if (lt < 0) {
      pushText(xml.slice(i));
      break;
    }
    if (lt > i) pushText(xml.slice(i, lt));

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      const raw = end < 0 ? xml.slice(lt + 9) : xml.slice(lt + 9, end);
      pushText(raw, false);
      i = end < 0 ? xml.length : end + 3;
      continue;
    }
    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end < 0 ? xml.length : end + 2;
      continue;
    }
    if (xml.startsWith("<!", lt)) {
      const end = xml.indexOf(">", lt + 2);
      i = end < 0 ? xml.length : end + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    let inner = xml.slice(lt + 1, gt);
    i = gt + 1;
    if (inner.startsWith("/")) {
      if (stack.length > 1) stack.pop();
      continue;
    }
    const selfClosing = inner.endsWith("/");
    if (selfClosing) inner = inner.slice(0, -1);
    const boundary = inner.search(/[\s/]/);
    const rawTag = boundary < 0 ? inner : inner.slice(0, boundary);
    const attrText = boundary < 0 ? "" : inner.slice(boundary);
    if (!rawTag) continue;

    const el = { name: localName(rawTag), attrs: parseAttrs(attrText), children: [] };
    stack[stack.length - 1].children.push(el);
    if (!selfClosing) stack.push(el);
  }
  return root;
}

const isEl = (node) => typeof node !== "string" && !!node && typeof node.name === "string";

function childEls(node, name) {
  return node.children.filter((child) => isEl(child) && child.name === name);
}

function firstEl(node, name) {
  return isEl(node) ? node.children.find((child) => isEl(child) && child.name === name) : undefined;
}

function findEl(node, name) {
  if (!isEl(node)) return undefined;
  if (node.name === name) return node;
  for (const child of node.children) {
    if (isEl(child)) {
      const hit = findEl(child, name);
      if (hit) return hit;
    }
  }
  return undefined;
}

/* ---------------- 语义提取 ---------------- */

/** 从段落里抽文本：w:t 拼接、w:tab 转 \t、w:br 转换行；跳过 pPr 与修订删除内容。 */
function readParagraph(p) {
  let text = "";
  let pageBreak = false;

  const walk = (node) => {
    if (!isEl(node)) return;
    switch (node.name) {
      case "ppr":
        return;
      case "t":
        text += node.children.filter((child) => typeof child === "string").join("");
        return;
      case "tab":
        text += "\t";
        return;
      case "br":
        if ((node.attrs.type || "").toLowerCase() === "page") pageBreak = true;
        else text += "\n";
        return;
      case "cr":
        text += "\n";
        return;
      case "nobreakhyphen":
        text += "\u2011";
        return;
      case "deltext": // 修订里被删除的文字不算正文
      case "instrtext": // 域代码不是可见文本
        return;
      case "del":
      case "movefrom":
        return;
      default:
        for (const child of node.children) walk(child);
    }
  };
  for (const child of p.children) walk(child);

  const pPr = firstEl(p, "ppr");
  const styleEl = pPr ? firstEl(pPr, "pstyle") : undefined;
  const numPr = pPr ? firstEl(pPr, "numpr") : undefined;
  const numIdEl = numPr ? firstEl(numPr, "numid") : undefined;
  const ilvlEl = numPr ? firstEl(numPr, "ilvl") : undefined;

  return {
    text,
    pageBreak,
    style: styleEl?.attrs.val,
    numId: numIdEl?.attrs.val,
    ilvl: ilvlEl?.attrs.val,
  };
}

/** 只取直属子元素；sdt 是透明包装，需要钻进去继续找（Word 常把行/单元格包进内容控件）。 */
function directEls(node, name) {
  const out = [];
  for (const child of node.children) {
    if (!isEl(child)) continue;
    if (child.name === name) out.push(child);
    else if (child.name === "sdt") {
      for (const content of childEls(child, "sdtcontent")) out.push(...directEls(content, name));
    }
  }
  return out;
}

/** 单元格文本：把内部所有段落按行拼接；嵌套表格的段落也会被摊平进来（有意为之，读比丢好）。 */
function cellText(tc) {
  const lines = [];
  const walk = (node) => {
    if (!isEl(node)) return;
    if (node.name === "p") {
      lines.push(readParagraph(node).text);
      return;
    }
    for (const child of node.children) walk(child);
  };
  for (const child of tc.children) walk(child);
  return lines.join("\n").replace(/\n+$/, "");
}

function readTable(tbl) {
  const rows = directEls(tbl, "tr").map((tr) => directEls(tr, "tc").map(cellText));
  if (!rows.length) return { type: "table", header: [], rows: [] };
  const [header, ...body] = rows;
  return { type: "table", header, rows: body };
}

/** numbering.xml：numId → 是否有序。取 ilvl=0 的 numFmt 判断 bullet/none。 */
function readNumbering(parts) {
  const result = new Map();
  const raw = parts.get("word/numbering.xml");
  if (!raw) return result;
  const numbering = findEl(parseXml(raw.toString("utf8")), "numbering");
  if (!numbering) return result;

  const fmtByAbstract = new Map();
  for (const abs of childEls(numbering, "abstractnum")) {
    const id = abs.attrs.abstractnumid;
    if (id === undefined) continue;
    const levels = childEls(abs, "lvl");
    const lvl0 = levels.find((lvl) => (lvl.attrs.ilvl ?? "0") === "0") ?? levels[0];
    const fmtEl = lvl0 ? firstEl(lvl0, "numfmt") : undefined;
    if (fmtEl) fmtByAbstract.set(id, (fmtEl.attrs.val || "").toLowerCase());
  }
  for (const num of childEls(numbering, "num")) {
    const numId = num.attrs.numid;
    if (numId === undefined) continue;
    const absEl = firstEl(num, "abstractnumid");
    const fmt = absEl ? fmtByAbstract.get(absEl.attrs.val) : undefined;
    // 认不出编号格式时按有序处理：外部文档里无序列表几乎都会显式写 bullet。
    result.set(numId, fmt ? fmt !== "bullet" && fmt !== "none" : true);
  }
  return result;
}

/** styles.xml：styleId → 样式名（小写）。Word 的 Heading 可能叫 "heading 1" 而不是 ID Heading1。 */
function readStyleNames(parts) {
  const result = new Map();
  const raw = parts.get("word/styles.xml");
  if (!raw) return result;
  const styles = findEl(parseXml(raw.toString("utf8")), "styles");
  if (!styles) return result;
  for (const style of childEls(styles, "style")) {
    const id = style.attrs.styleid;
    if (!id) continue;
    const nameEl = firstEl(style, "name");
    result.set(id.toLowerCase(), (nameEl?.attrs.val || id).toLowerCase());
  }
  return result;
}

function headingLevel(styleId, styleNames) {
  const id = (styleId || "").toLowerCase();
  if (!id) return 0;
  const name = styleNames.get(id) ?? id;
  const match = /^(?:heading|标题)\s*([1-9])$/.exec(name) || /^heading([1-9])$/.exec(id);
  return match ? Number(match[1]) : 0;
}

function isTitleStyle(styleId, styleNames) {
  const id = (styleId || "").toLowerCase();
  if (!id) return false;
  return id === "title" || styleNames.get(id) === "title";
}

function isCodeStyle(styleId, styleNames) {
  const id = (styleId || "").toLowerCase();
  if (!id) return false;
  const name = styleNames.get(id) ?? id;
  return id === "codeblock" || name === "code block" || name === "code";
}

/** 产出 {title?, blocks}；列表按 numId 合并，分页段落独立成块。 */
function extract(docXml, parts) {
  const root = parseXml(docXml);
  const body = findEl(root, "body");
  if (!body) throw new Error("word/document.xml 结构异常：找不到 <w:body>");

  const numbered = readNumbering(parts);
  const styleNames = readStyleNames(parts);
  const blocks = [];
  let title;
  let pendingList;

  const flushList = () => {
    if (!pendingList) return;
    blocks.push({ type: "list", ordered: pendingList.ordered, items: pendingList.items });
    pendingList = undefined;
  };

  const visit = (container) => {
    for (const element of container.children) {
      if (!isEl(element)) continue;
      switch (element.name) {
        case "p": {
          const info = readParagraph(element);
          if (info.numId !== undefined) {
            if (!pendingList || pendingList.numId !== info.numId) {
              flushList();
              pendingList = { numId: info.numId, ordered: numbered.get(info.numId) ?? true, items: [] };
            }
            pendingList.items.push(info.text);
            break;
          }
          flushList();
          if (info.pageBreak && !info.text) {
            blocks.push({ type: "pagebreak" });
            break;
          }
          const level = headingLevel(info.style, styleNames);
          if (level) {
            blocks.push({ type: "heading", level, text: info.text });
          } else if (isCodeStyle(info.style, styleNames)) {
            blocks.push({ type: "code", text: info.text });
          } else if (isTitleStyle(info.style, styleNames)) {
            if (title === undefined) title = info.text;
            else blocks.push({ type: "paragraph", text: info.text });
          } else if (info.text.trim()) {
            blocks.push({ type: "paragraph", text: info.text });
          }
          break;
        }
        case "tbl":
          flushList();
          blocks.push(readTable(element));
          break;
        case "sdt": {
          const content = firstEl(element, "sdtcontent");
          if (content) visit(content);
          break;
        }
        case "customxml":
        case "smarttag":
        case "ins":
        case "moveto":
          visit(element);
          break;
        default:
          // sectPr / bookmark / proofErr 等与正文无关，直接忽略
          break;
      }
    }
  };
  visit(body);
  flushList();

  return title === undefined ? { blocks } : { title, blocks };
}

/** 纯文本视图：标题 / 标题层级 / 列表 / 表格 / 代码块 / 分页 都有可读表示。 */
function toPlainText(doc) {
  const chunks = [];
  if (doc.title !== undefined) chunks.push(`# ${doc.title}`);
  for (const block of doc.blocks) {
    switch (block.type) {
      case "heading":
        chunks.push(`${"#".repeat(Math.min(block.level + 1, 6))} ${block.text}`);
        break;
      case "paragraph":
        chunks.push(block.text);
        break;
      case "list":
        block.items.forEach((item, index) => {
          chunks.push(block.ordered ? `${index + 1}. ${item}` : `- ${item}`);
        });
        break;
      case "code":
        chunks.push("```", block.text, "```");
        break;
      case "table": {
        const rows = block.header.length ? [block.header, ...block.rows] : block.rows;
        for (const row of rows) chunks.push(`| ${row.join(" | ")} |`);
        break;
      }
      case "pagebreak":
        chunks.push("---");
        break;
      default:
        break;
    }
  }
  return chunks.join("\n");
}

/** 供测试/其它脚本直接调用：传入 docx Buffer，返回结构化文档。 */
export function readDocxBuffer(buffer) {
  const parts = readZip(buffer);
  const docXml = parts.get("word/document.xml");
  if (!docXml) {
    throw new Error("docx_missing_document: 包内没有 word/document.xml（可能是 .doc 旧格式或文件已损坏）");
  }
  return extract(docXml.toString("utf8"), parts);
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const file = args.find((arg) => !arg.startsWith("--"));
  if (!file) {
    console.error("用法: node readdocx.mjs <file.docx> [--json]");
    process.exit(2);
  }

  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (err) {
    throw new Error(`无法读取文件 ${file}: ${err.message}`);
  }

  const doc = readDocxBuffer(buffer);
  process.stdout.write((asJson ? `${JSON.stringify(doc, null, 2)}\n` : `${toPlainText(doc)}\n`));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`readdocx 失败: ${err.message}`);
    process.exit(1);
  }
}
