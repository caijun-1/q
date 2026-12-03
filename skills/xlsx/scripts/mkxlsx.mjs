#!/usr/bin/env node
// 为什么手写 OOXML：Excel 只认这套 XML，而 SheetJS / exceljs 都要装包。
// 覆盖「JSON → 表格」的常用子集：多 sheet、列宽、表头加粗、公式缓存值、共享字符串。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeZip } from "./zip.mjs";

const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** XML 文本/属性转义；控制字符会让 Excel 判包损坏，先剔除。 */
function esc(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** 1 → A，26 → Z，27 → AA。单元格引用超过 26 列时必须进位，否则整张表错位。 */
function columnName(index) {
  let name = "";
  let n = index;
  while (n > 0) {
    const rem = (n - 1) % 26;
    name = String.fromCharCode(65 + rem) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** 数字不能变成 1200.0：整型直接输出，小数走 JS 最短表示（3.5 → "3.5"）。 */
function numberText(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`无效数字: ${JSON.stringify(value)}`);
  }
  return String(value);
}

/** 共享字符串表：同文本只存一次，count 记总引用数，uniqueCount 记去重数。 */
function createSharedStrings() {
  const order = [];
  const index = new Map();
  return {
    add(text) {
      if (!index.has(text)) {
        index.set(text, order.length);
        order.push(text);
      }
      return index.get(text);
    },
    get count() {
      return index.size;
    },
    toXml(references) {
      const items = order
        .map((text) => `<si><t xml:space="preserve">${esc(text)}</t></si>`)
        .join("");
      return (
        `${XML_HEAD}\n<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
        `count="${references}" uniqueCount="${order.length}">${items}</sst>`
      );
    },
  };
}

/** 单元格 → XML。null 也写空 <c>，这样列位置和 JSON 行长度能原样还原。 */
function cellXml(ref, value, styleIndex, shared) {
  const style = styleIndex ? ` s="${styleIndex}"` : "";
  if (value === null || value === undefined) return `<c r="${ref}"${style}/>`;
  if (typeof value === "number") return `<c r="${ref}"${style}><v>${numberText(value)}</v></c>`;
  if (typeof value === "boolean") return `<c r="${ref}"${style} t="b"><v>${value ? 1 : 0}</v></c>`;
  if (typeof value === "string") {
    return `<c r="${ref}"${style} t="s"><v>${shared.add(value)}</v></c>`;
  }
  if (typeof value === "object" && typeof value.formula === "string") {
    const formula = `<f>${esc(value.formula)}</f>`;
    if (value.value === null || value.value === undefined) return `<c r="${ref}"${style}>${formula}</c>`;
    // 公式结果若是字符串，必须标 t="str"，否则 Excel 会按数字解析缓存值。
    if (typeof value.value === "string") {
      return `<c r="${ref}"${style} t="str">${formula}<v>${esc(value.value)}</v></c>`;
    }
    return `<c r="${ref}"${style}>${formula}<v>${numberText(value.value)}</v></c>`;
  }
  throw new Error(`不支持的单元格值（${ref}）：${JSON.stringify(value)}`);
}

const INVALID_SHEET_CHARS = /[\\/?*[\]:]/;

function validateSheetName(name, seen) {
  if (typeof name !== "string" || !name.trim()) throw new Error("sheet.name 必须是非空字符串");
  if (name.length > 31) throw new Error(`工作表名超过 31 字：${name}`);
  if (INVALID_SHEET_CHARS.test(name)) throw new Error(`工作表名含 Excel 禁用字符（\\ / ? * [ ] :）：${name}`);
  const key = name.toLowerCase();
  if (seen.has(key)) throw new Error(`工作表名重复：${name}`);
  seen.add(key);
}

function buildSheet({ name, columns, rows }, shared, counters) {
  const sheetRows = Array.isArray(rows) ? rows : [];
  const colDefs = Array.isArray(columns) ? columns : [];
  let maxCol = Math.max(colDefs.length, ...sheetRows.map((row) => (Array.isArray(row) ? row.length : 0)), 1);
  let stringRefs = 0;

  const rowXmlList = [];
  for (let r = 0; r < sheetRows.length; r++) {
    const row = Array.isArray(sheetRows[r]) ? sheetRows[r] : [];
    maxCol = Math.max(maxCol, row.length);
    const cells = [];
    for (let c = 0; c < row.length; c++) {
      const ref = `${columnName(c + 1)}${r + 1}`;
      const value = row[c];
      if (typeof value === "string") stringRefs += 1;
      // 第一行视为表头：样式 1 = 加粗 + 浅灰底，方便阅读。
      cells.push(cellXml(ref, value, r === 0 ? 1 : 0, shared));
    }
    rowXmlList.push(`<row r="${r + 1}">${cells.join("")}</row>`);
  }

  const colsXml = colDefs.length
    ? `<cols>${colDefs
        .map((col, i) => {
          const width = Number(col?.width);
          if (!Number.isFinite(width) || width <= 0 || width > 255) {
            throw new Error(`columns[${i}].width 必须是 0-255 之间的数字`);
          }
          return `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`;
        })
        .join("")}</cols>`
    : "";

  counters.stringRefs += stringRefs;
  const lastRow = Math.max(sheetRows.length, 1);
  const dimension = `A1:${columnName(maxCol)}${lastRow}`;

  const xml =
    `${XML_HEAD}\n<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<dimension ref="${dimension}"/>` +
    '<sheetViews><sheetView workbookViewId="0"/></sheetViews>' +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    colsXml +
    `<sheetData>${rowXmlList.join("")}</sheetData>` +
    "</worksheet>";

  return { name, xml, sheetId: counters.sheetId++ };
}

/** Excel 对 fills 有硬约束：0=无填充、1=gray125 必须存在，否则提示修复文件。 */
const STYLES_XML =
  `${XML_HEAD}\n<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  '<fonts count="2">' +
  '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' +
  "</fonts>" +
  '<fills count="3">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF2F2F2"/><bgColor indexed="64"/></patternFill></fill>' +
  "</fills>" +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="2">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1"/>' +
  "</cellXfs>" +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  "</styleSheet>";

const ROOT_RELS =
  `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
  "</Relationships>";

const CONTENT_TYPES_HEAD =
  `${XML_HEAD}\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
  '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
  '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>';

/** 输入 JSON → xlsx Buffer。先整体校验再打包，避免留下半成品。 */
export function buildXlsx(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("输入必须是 JSON 对象");
  if (!Array.isArray(input.sheets) || input.sheets.length === 0) throw new Error("输入缺少非空 sheets 数组");

  const shared = createSharedStrings();
  const counters = { sheetId: 1, stringRefs: 0 };
  const seenNames = new Set();
  const sheets = input.sheets.map((sheet) => {
    if (!sheet || typeof sheet !== "object") throw new Error("sheets 的每一项必须是对象");
    validateSheetName(sheet.name, seenNames);
    return buildSheet(sheet, shared, counters);
  });

  const sheetTags = sheets
    .map((sheet) => `<sheet name="${esc(sheet.name)}" sheetId="${sheet.sheetId}" r:id="rId${sheet.sheetId}"/>`)
    .join("");
  const workbookXml =
    `${XML_HEAD}\n<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ` +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<sheets>${sheetTags}</sheets></workbook>`;

  const stylesRelId = `rId${sheets.length + 1}`;
  const sharedRelId = `rId${sheets.length + 2}`;
  const relItems = sheets
    .map(
      (sheet) =>
        `<Relationship Id="rId${sheet.sheetId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${sheet.sheetId}.xml"/>`,
    )
    .join("");
  const workbookRels =
    `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    relItems +
    `<Relationship Id="${stylesRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="${sharedRelId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    "</Relationships>";

  const contentTypes =
    CONTENT_TYPES_HEAD +
    sheets
      .map(
        (sheet) =>
          `<Override PartName="/xl/worksheets/sheet${sheet.sheetId}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join("") +
    "</Types>";

  const entries = [
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(ROOT_RELS, "utf8") },
    { name: "xl/workbook.xml", data: Buffer.from(workbookXml, "utf8") },
    { name: "xl/_rels/workbook.xml.rels", data: Buffer.from(workbookRels, "utf8") },
    { name: "xl/styles.xml", data: Buffer.from(STYLES_XML, "utf8") },
    { name: "xl/sharedStrings.xml", data: Buffer.from(shared.toXml(counters.stringRefs), "utf8") },
  ];
  for (const sheet of sheets) {
    entries.push({ name: `xl/worksheets/sheet${sheet.sheetId}.xml`, data: Buffer.from(sheet.xml, "utf8") });
  }
  return writeZip(entries);
}

function main() {
  const [, , inputPath, outputPath] = process.argv;
  if (!inputPath || !outputPath) {
    console.error("用法: node mkxlsx.mjs <input.json> <output.xlsx>");
    process.exit(2);
  }
  let input;
  try {
    input = JSON.parse(fs.readFileSync(inputPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`读取/解析输入 JSON 失败: ${err.message}`);
  }
  const buffer = buildXlsx(input);
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  process.stdout.write(`已生成 ${outputPath}（${buffer.length} 字节，${input.sheets.length} 个工作表）\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`mkxlsx 失败: ${err.message}`);
    process.exit(1);
  }
}
