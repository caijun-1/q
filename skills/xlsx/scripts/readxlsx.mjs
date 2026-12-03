#!/usr/bin/env node
// 为什么自己解析：读外部 xlsx 只需要「工作表 → 行 → 单元格」这层语义，
// 但共享字符串 / 富文本 run / 内联字符串 / 合并单元格都不能让程序崩，所以写了宽容的小解析器。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { readZip } from "./zip.mjs";

/* ---------------- 极简 XML 解析（与 docx 技能同源，但保持各技能自包含） ---------------- */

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

function textOf(node) {
  if (typeof node === "string") return node;
  return node.children.map(textOf).join("");
}

/* ---------------- xlsx 语义提取 ---------------- */

function readRels(parts, partPath) {
  const map = new Map();
  const raw = parts.get(partPath);
  if (!raw) return map;
  const relationships = findEl(parseXml(raw.toString("utf8")), "relationships");
  if (!relationships) return map;
  for (const rel of childEls(relationships, "relationship")) {
    if (rel.attrs.id && rel.attrs.target) map.set(rel.attrs.id, rel.attrs.target);
  }
  return map;
}

/** rels 里的 Target 相对 xl/ 目录；绝对路径（/xl/...）在部分生成器里也会出现。 */
function resolveSheetPath(target) {
  if (target.startsWith("/")) return target.slice(1);
  return path.posix.normalize(`xl/${target}`);
}

function readSharedStrings(parts) {
  const raw = parts.get("xl/sharedStrings.xml");
  if (!raw) return [];
  const sst = findEl(parseXml(raw.toString("utf8")), "sst");
  if (!sst) return [];
  return childEls(sst, "si").map((si) => richText(si));
}

/** 富文本由多个 run 拼成；rPh 是拼音注音，不属于单元格内容。 */
function richText(node) {
  let out = "";
  const walk = (n) => {
    if (!isEl(n)) return;
    if (n.name === "rph" || n.name === "phoneticpr") return;
    if (n.name === "t") {
      out += textOf(n);
      return;
    }
    for (const child of n.children) walk(child);
  };
  walk(node);
  return out;
}

function columnIndex(letters) {
  let n = 0;
  for (const ch of letters.toUpperCase()) {
    const code = ch.charCodeAt(0);
    if (code < 65 || code > 90) return -1;
    n = n * 26 + (code - 64);
  }
  return n;
}

function cellValue(cell, shared) {
  const type = (cell.attrs.t || "").toLowerCase();
  const vEl = firstEl(cell, "v");
  const fEl = firstEl(cell, "f");
  const raw = vEl ? textOf(vEl) : undefined;

  let value;
  if (type === "s") {
    const idx = Number(raw);
    value = Number.isInteger(idx) && idx >= 0 ? (shared[idx] ?? null) : (raw ?? null);
  } else if (type === "inlinestr") {
    const isEl2 = firstEl(cell, "is");
    value = isEl2 ? richText(isEl2) : (raw ?? null);
  } else if (type === "str") {
    value = raw ?? null;
  } else if (type === "b") {
    value = raw === "1" ? true : raw === "0" ? false : null;
  } else if (type === "e") {
    value = raw ?? null; // #DIV/0! 之类的错误值按文本保留
  } else if (raw === undefined) {
    value = null;
  } else {
    const num = Number(raw);
    value = Number.isFinite(num) ? num : raw;
  }

  if (fEl) return { formula: textOf(fEl), value };
  return value;
}

function readSheetXml(xml, shared) {
  const worksheet = findEl(parseXml(xml), "worksheet");
  const sheetData = worksheet ? findEl(worksheet, "sheetdata") : undefined;
  const rows = [];
  if (!sheetData) return rows;

  const rowMap = new Map();
  let maxRow = 0;
  let lastRowNumber = 0;
  for (const rowEl of childEls(sheetData, "row")) {
    let rowNumber = Number(rowEl.attrs.r);
    if (!Number.isInteger(rowNumber) || rowNumber < 1) rowNumber = lastRowNumber + 1;
    lastRowNumber = rowNumber;
    maxRow = Math.max(maxRow, rowNumber);

    const cells = new Map();
    let lastColumn = 0;
    for (const cell of childEls(rowEl, "c")) {
      const ref = cell.attrs.r || "";
      const match = /^([A-Za-z]+)\d*$/.exec(ref);
      let col = match ? columnIndex(match[1]) : -1;
      if (col < 1) col = lastColumn + 1;
      lastColumn = col;
      cells.set(col, cellValue(cell, shared));
    }
    if (cells.size) rowMap.set(rowNumber, cells);
  }

  for (let r = 1; r <= maxRow; r++) {
    const cells = rowMap.get(r);
    if (!cells) {
      rows.push([]);
      continue;
    }
    const maxCol = Math.max(...cells.keys());
    const row = new Array(maxCol).fill(null);
    for (const [col, value] of cells) row[col - 1] = value;
    rows.push(row);
  }
  return rows;
}

/** 按 workbook.xml 的 sheet 顺序返回 [{name, rows}]。 */
function readWorkbook(parts) {
  const raw = parts.get("xl/workbook.xml");
  if (!raw) {
    throw new Error("xlsx_missing_workbook: 包内没有 xl/workbook.xml（可能是 .xls 旧格式或文件已损坏）");
  }
  const workbook = findEl(parseXml(raw.toString("utf8")), "workbook");
  if (!workbook) throw new Error("xl/workbook.xml 结构异常：找不到 <workbook>");
  const sheetsEl = findEl(workbook, "sheets");
  const rels = readRels(parts, "xl/_rels/workbook.xml.rels");
  const shared = readSharedStrings(parts);

  const result = [];
  for (const sheet of childEls(sheetsEl ?? workbook, "sheet")) {
    const name = sheet.attrs.name ?? `sheet${result.length + 1}`;
    const target = rels.get(sheet.attrs.id ?? "");
    const partPath = target ? resolveSheetPath(target) : `xl/worksheets/sheet${result.length + 1}.xml`;
    const sheetPart = parts.get(partPath);
    // 工作表关系缺失时不应整份失败：给空表并在文本里仍显示表名。
    result.push({ name, rows: sheetPart ? readSheetXml(sheetPart.toString("utf8"), shared) : [] });
  }
  return result;
}

function cellToText(value) {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "object") return cellToText(value.value);
  return String(value);
}

function toPlainText(sheets) {
  return sheets
    .map((sheet) => {
      const lines = [`## ${sheet.name}`];
      for (const row of sheet.rows) lines.push(row.map(cellToText).join("\t"));
      return lines.join("\n");
    })
    .join("\n\n");
}

/** 供测试/其它脚本调用：xlsx Buffer → {sheets:[{name, rows}]}。 */
export function readXlsxBuffer(buffer, options = {}) {
  const parts = readZip(buffer);
  let sheets = readWorkbook(parts);
  if (options.sheet !== undefined) {
    const wanted = options.sheet;
    const hit = sheets.find((sheet) => sheet.name === wanted);
    if (!hit) throw new Error(`sheet_not_found: 没有名为 ${wanted} 的工作表`);
    sheets = [hit];
  }
  return { sheets };
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  let sheetName;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") continue;
    if (arg === "--sheet") {
      sheetName = args[++i];
      continue;
    }
    if (arg.startsWith("--sheet=")) {
      sheetName = arg.slice("--sheet=".length);
      continue;
    }
    if (!arg.startsWith("--")) positional.push(arg);
  }
  const file = positional[0];
  if (!file) {
    console.error("用法: node readxlsx.mjs <file.xlsx> [--json] [--sheet 名称]");
    process.exit(2);
  }
  if (!sheetName && args.includes("--sheet")) throw new Error("--sheet 需要一个工作表名");

  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (err) {
    throw new Error(`无法读取文件 ${file}: ${err.message}`);
  }

  const doc = readXlsxBuffer(buffer, sheetName === undefined ? {} : { sheet: sheetName });
  process.stdout.write(asJson ? `${JSON.stringify(doc, null, 2)}\n` : `${toPlainText(doc.sheets)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`readxlsx 失败: ${err.message}`);
    process.exit(1);
  }
}
