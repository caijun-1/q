#!/usr/bin/env node
// 为什么手写 OOXML：Word 只认这一套 XML，而模板库（docxtemplater 等）都需要装包。
// 这里只覆盖「从结构化 JSON 生成文档」的最小可信子集，生成的包必须能被 Word / LibreOffice 直接打开。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { writeZip } from "./zip.mjs";

const W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';

/** XML 文本转义；同时剔除 XML 1.0 不允许的控制字符，避免整包被 Word 判为损坏。 */
function esc(value) {
  return String(value ?? "")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/**
 * 文本 → 若干 run。内嵌换行必须落成 <w:br/>（单元格/代码块都靠它保留多行）。
 * xml:space="preserve" 是为了连续空格不被消费方折叠。
 */
function runsXml(text, opts = {}) {
  const value = String(text ?? "");
  if (!value) return "";
  const rPr = [];
  // OOXML 对 rPr 子元素顺序敏感：rFonts 必须排在 b 之前。
  if (opts.mono) rPr.push('<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="宋体" w:cs="Consolas"/>');
  if (opts.bold) rPr.push("<w:b/>");
  const rPrXml = rPr.length ? `<w:rPr>${rPr.join("")}</w:rPr>` : "";
  return value
    .split("\n")
    .map((line, i) => `<w:r>${rPrXml}${i > 0 ? '<w:br/>' : ""}<w:t xml:space="preserve">${esc(line)}</w:t></w:r>`)
    .join("");
}

function paragraphXml({ text = "", style, pPrExtra = "", runOpts } = {}) {
  const props = `${style ? `<w:pStyle w:val="${style}"/>` : ""}${pPrExtra}`;
  const pPr = props ? `<w:pPr>${props}</w:pPr>` : "";
  return `<w:p>${pPr}${runsXml(text, runOpts)}</w:p>`;
}

function listItemXml(text, numId) {
  const pPr =
    `<w:pPr><w:pStyle w:val="ListParagraph"/><w:numPr>` +
    `<w:ilvl w:val="0"/><w:numId w:val="${numId}"/></w:numPr></w:pPr>`;
  return `<w:p>${pPr}${runsXml(text)}</w:p>`;
}

/** 表格：列宽按可用宽度均分；首行标 tblHeader，跨页时会自动重复表头。 */
function tableXml(block) {
  const header = Array.isArray(block.header) ? block.header : [];
  const rows = Array.isArray(block.rows) ? block.rows : [];
  const cols = Math.max(header.length, ...rows.map((r) => (Array.isArray(r) ? r.length : 0)), 1);
  const cellWidth = Math.floor(9000 / cols);

  const grid = `<w:tblGrid>${Array.from({ length: cols }, () => `<w:gridCol w:w="${cellWidth}"/>`).join("")}</w:tblGrid>`;
  const cellXml = (value, isHeader) =>
    `<w:tc><w:tcPr><w:tcW w:w="${cellWidth}" w:type="dxa"/>` +
    `${isHeader ? '<w:shd w:val="clear" w:color="auto" w:fill="F2F2F2"/>' : ""}</w:tcPr>` +
    `${paragraphXml({ text: value, runOpts: { bold: isHeader } })}</w:tc>`;
  const rowXml = (cells, isHeader) =>
    `<w:tr>${isHeader ? "<w:trPr><w:tblHeader/></w:trPr>" : ""}` +
    `${Array.from({ length: cols }, (_, i) => cellXml(cells?.[i] ?? "", isHeader)).join("")}</w:tr>`;

  return (
    `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/>` +
    `<w:tblLook w:val="04A0"/></w:tblPr>${grid}` +
    `${header.length ? rowXml(header, true) : ""}` +
    `${rows.map((row) => rowXml(Array.isArray(row) ? row : [], false)).join("")}</w:tbl>` +
    // 表格紧邻另一个表格或文档结尾时 Word 会「贴边」，补一个空段落最稳；读取侧会忽略空段落。
    "<w:p/>"
  );
}

/** 生成 document.xml；numbering 由调用方先分配好 numId。 */
function documentXml(input) {
  const parts = [];
  if (typeof input.title === "string" && input.title.trim()) {
    parts.push(paragraphXml({ text: input.title, style: "Title" }));
  }

  let numId = 0;
  const listNums = [];
  for (const block of input.blocks) {
    switch (block.type) {
      case "heading": {
        const level = block.level;
        if (!Number.isInteger(level) || level < 1 || level > 6) {
          throw new Error("heading.level 必须是 1-6 的整数");
        }
        parts.push(paragraphXml({ text: block.text, style: `Heading${level}` }));
        break;
      }
      case "paragraph":
        parts.push(paragraphXml({ text: block.text }));
        break;
      case "list": {
        const items = Array.isArray(block.items) ? block.items : [];
        const ordered = block.ordered === true;
        numId += 1;
        listNums.push({ numId, abstractId: ordered ? 0 : 1 });
        for (const item of items) parts.push(listItemXml(item, numId));
        break;
      }
      case "table":
        parts.push(tableXml(block));
        break;
      case "code":
        parts.push(paragraphXml({ text: block.text, style: "CodeBlock", runOpts: { mono: true } }));
        break;
      case "pagebreak":
        parts.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
        break;
      default:
        throw new Error(`未知 block 类型: ${JSON.stringify(block.type)}`);
    }
  }

  const sectPr =
    '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>' +
    '<w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="851" w:footer="992" w:gutter="0"/>' +
    "</w:sectPr>";
  return (
    `${XML_HEAD}\n<w:document xmlns:w="${W_NS}" xmlns:r="${R_NS}"><w:body>` +
    `${parts.join("")}${sectPr}</w:body></w:document>`
  );
}

/** 样式表：Heading1-6 / Title / TableGrid 必须在这里定义，否则 Word 里没有大纲层级和边框。 */
function stylesXml() {
  const headingSizes = [32, 28, 24, 22, 22, 22];
  const headingSpacing = [240, 200, 160, 120, 120, 120];
  const headings = headingSizes
    .map(
      (size, index) => {
        const level = index + 1;
        return (
          `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/>` +
          `<w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>` +
          `<w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="${headingSpacing[index]}" w:after="120"/>` +
          `<w:outlineLvl w:val="${index}"/></w:pPr>` +
          `<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="黑体"/><w:b/>` +
          `<w:sz w:val="${size}"/><w:szCs w:val="${size}"/></w:rPr></w:style>`
        );
      },
    )
    .join("");

  const borders = ["top", "left", "bottom", "right", "insideH", "insideV"]
    .map((side) => `<w:${side} w:val="single" w:sz="4" w:space="0" w:color="auto"/>`)
    .join("");

  return (
    `${XML_HEAD}\n<w:styles xmlns:w="${W_NS}">` +
    "<w:docDefaults><w:rPrDefault><w:rPr>" +
    '<w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="宋体" w:cs="Times New Roman"/>' +
    '<w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/>' +
    "</w:rPr></w:rPrDefault>" +
    '<w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault>' +
    "</w:docDefaults>" +
    '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>' +
    '<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/>' +
    '<w:next w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="240" w:after="240"/>' +
    '<w:jc w:val="center"/><w:outlineLvl w:val="0"/></w:pPr>' +
    '<w:rPr><w:rFonts w:ascii="Calibri Light" w:hAnsi="Calibri Light" w:eastAsia="黑体"/><w:b/>' +
    '<w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>' +
    headings +
    '<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/>' +
    '<w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style>' +
    '<w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/>' +
    '<w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:shd w:val="clear" w:color="auto" w:fill="F5F5F5"/>' +
    '<w:spacing w:before="60" w:after="60" w:line="240" w:lineRule="auto"/></w:pPr>' +
    '<w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="宋体"/><w:sz w:val="18"/>' +
    "<w:szCs w:val=\"18\"/></w:rPr></w:style>" +
    '<w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/>' +
    '<w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar>' +
    '<w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/>' +
    '<w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/>' +
    "</w:tblCellMar></w:tblPr></w:style>" +
    '<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/>' +
    '<w:basedOn w:val="TableNormal"/><w:pPr><w:spacing w:after="0"/></w:pPr>' +
    `<w:tblPr><w:tblBorders>${borders}</w:tblBorders></w:tblPr></w:style>` +
    "</w:styles>"
  );
}

/** numbering.xml：两个抽象列表（十进制 / 圆点），每个 list 块各分配一个 numId 以便有序列表重新从 1 开始。 */
function numberingXml(listNums) {
  const levels = (kind) =>
    Array.from({ length: 9 }, (_, lvl) => {
      const fmt = kind === "bullet" ? "bullet" : "decimal";
      const lvlText = kind === "bullet" ? "•" : `%${lvl + 1}.`;
      return (
        `<w:lvl w:ilvl="${lvl}"><w:start w:val="1"/><w:numFmt w:val="${fmt}"/>` +
        `<w:lvlText w:val="${lvlText}"/><w:lvlJc w:val="left"/>` +
        `<w:pPr><w:ind w:left="${720 * (lvl + 1)}" w:hanging="360"/></w:pPr></w:lvl>`
      );
    }).join("");

  const abstractXml =
    `<w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels("decimal")}</w:abstractNum>` +
    `<w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels("bullet")}</w:abstractNum>`;
  const numsXml = listNums
    .map(
      (item) =>
        `<w:num w:numId="${item.numId}"><w:abstractNumId w:val="${item.abstractId}"/></w:num>`,
    )
    .join("");

  return `${XML_HEAD}\n<w:numbering xmlns:w="${W_NS}">${abstractXml}${numsXml}</w:numbering>`;
}

const CONTENT_TYPES =
  `${XML_HEAD}\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>' +
  '<Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/>' +
  "</Types>";

const ROOT_RELS =
  `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  "</Relationships>";

const DOC_RELS =
  `${XML_HEAD}\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
  '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>' +
  "</Relationships>";

/** 输入 JSON → docx Buffer。校验在生成期间完成，未知块直接抛错，不产出半成品。 */
export function buildDocx(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("输入必须是 JSON 对象");
  }
  if (!Array.isArray(input.blocks)) throw new Error("输入缺少 blocks 数组");

  const body = documentXml(input);
  // 重新走一遍列表分配，拿到与 document.xml 一致的 numId 映射。
  const listNums = [];
  let numId = 0;
  for (const block of input.blocks) {
    if (block?.type !== "list") continue;
    numId += 1;
    listNums.push({ numId, abstractId: block.ordered === true ? 0 : 1 });
  }

  return writeZip([
    { name: "[Content_Types].xml", data: Buffer.from(CONTENT_TYPES, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(ROOT_RELS, "utf8") },
    { name: "word/document.xml", data: Buffer.from(body, "utf8") },
    { name: "word/styles.xml", data: Buffer.from(stylesXml(), "utf8") },
    { name: "word/numbering.xml", data: Buffer.from(numberingXml(listNums), "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(DOC_RELS, "utf8") },
  ]);
}

function main() {
  const [, , inputPath, outputPath] = process.argv;
  if (!inputPath || !outputPath) {
    console.error("用法: node mkdocx.mjs <input.json> <output.docx>");
    process.exit(2);
  }
  let input;
  try {
    // Windows 工具写出的 JSON 常带 BOM，JSON.parse 会直接报错，这里先剥掉。
    input = JSON.parse(fs.readFileSync(inputPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(`读取/解析输入 JSON 失败: ${err.message}`);
  }
  const buffer = buildDocx(input);
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  process.stdout.write(`已生成 ${outputPath}（${buffer.length} 字节，${input.blocks.length} 个块）\n`);
}

// 只有被直接执行时才跑 CLI；被 smoke / 其它脚本 import 时不应退出进程。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`mkdocx 失败: ${err.message}`);
    process.exit(1);
  }
}
