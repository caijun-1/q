#!/usr/bin/env node
// 最小 PDF 生成器：纯文本页，A4，经典 xref 表。
// ASCII 页用标准 Helvetica；含中文的页用 Type0 + Identity-H + ToUnicode（不嵌入字体文件，
// 阅读器会替换字体，文本抽取不受影响——这是明确的能力边界）。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { PdfWriter, pdfName, pdfRef, pdfString, PdfError } from "./pdf-core.mjs";

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 56;

function utf16beBytes(text) {
  const parts = [Buffer.from([0xfe, 0xff])];
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    parts.push(Buffer.from([(code >> 8) & 0xff, code & 0xff]));
  }
  return Buffer.concat(parts);
}

function isAsciiOnly(text) {
  return /^[\x09\x0a\x0d\x20-\x7e]*$/.test(text);
}

function hex4(code) {
  return code.toString(16).padStart(4, "0");
}

function toUnicodeCmap(codes) {
  const entries = [...codes].map((code) => `<${hex4(code)}> <${hex4(code)}>`).join("\n");
  return (
    "/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n" +
    "/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n" +
    "/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n" +
    "1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n" +
    `${[...codes].length} beginbfchar\n${entries}\nendbfchar\n` +
    "endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend\n"
  );
}

/** 把一段文本拆成内容流 draw 指令；每行独立 BT/ET，读取侧能稳定还原换行。 */
function contentStream(lines, cjk) {
  const hex = (line) => {
    if (cjk) {
      const bytes = [];
      for (let i = 0; i < line.length; i++) {
        const code = line.charCodeAt(i);
        bytes.push((code >> 8) & 0xff, code & 0xff);
      }
      return Buffer.from(bytes).toString("hex");
    }
    return Buffer.from(line.replace(/\t/g, "    "), "latin1").toString("hex");
  };

  const size = cjk ? 14 : 12;
  const step = cjk ? 24 : 20;
  let y = PAGE_HEIGHT - MARGIN;
  let out = "";
  for (const line of lines) {
    if (line.length) out += `BT /F1 ${size} Tf ${MARGIN} ${y} Td <${hex(line)}> Tj ET\n`;
    y -= step;
    if (y < MARGIN) break; // 超出单页的内容截断，避免画到纸外
  }
  return out;
}

/** 输入 JSON → PDF Buffer。 */
export function buildPdf(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new PdfError("pdf_invalid_input", "输入必须是 JSON 对象");
  if (!Array.isArray(input.pages) || input.pages.length === 0) throw new PdfError("pdf_invalid_input", "输入缺少非空 pages 数组");

  const pages = input.pages.map((page, index) => {
    const text = typeof page === "string" ? page : page?.text;
    if (typeof text !== "string") throw new PdfError("pdf_invalid_input", `pages[${index}] 缺少 text 字符串`);
    return text.replace(/\r\n?/g, "\n");
  });

  const writer = new PdfWriter();
  const catalogNum = writer.alloc();
  const pagesNum = writer.alloc();

  const cjkCodes = new Set();
  for (const text of pages) {
    if (isAsciiOnly(text)) continue;
    for (let i = 0; i < text.length; i++) cjkCodes.add(text.charCodeAt(i));
  }

  let asciiFontNum;
  if (pages.some((text) => isAsciiOnly(text))) {
    asciiFontNum = writer.alloc();
    writer.set(
      asciiFontNum,
      new Map([
        ["Type", pdfName("Font")],
        ["Subtype", pdfName("Type1")],
        ["BaseFont", pdfName("Helvetica")],
        ["Encoding", pdfName("WinAnsiEncoding")],
      ]),
    );
  }

  let cjkFontNum;
  if (cjkCodes.size) {
    const descriptorNum = writer.alloc();
    const descendantNum = writer.alloc();
    cjkFontNum = writer.alloc();
    const toUnicodeNum = writer.alloc();

    writer.set(
      descriptorNum,
      new Map([
        ["Type", pdfName("FontDescriptor")],
        ["FontName", pdfName("SimSun")],
        ["Flags", 4],
        ["FontBBox", [-177, -137, 1000, 859]],
        ["ItalicAngle", 0],
        ["Ascent", 880],
        ["Descent", -120],
        ["CapHeight", 700],
        ["StemV", 80],
      ]),
    );
    writer.set(
      descendantNum,
      new Map([
        ["Type", pdfName("Font")],
        ["Subtype", pdfName("CIDFontType2")],
        ["BaseFont", pdfName("SimSun")],
        ["CIDSystemInfo", new Map([["Registry", pdfString("Adobe")], ["Ordering", pdfString("Identity")], ["Supplement", 0]])],
        ["FontDescriptor", pdfRef(descriptorNum)],
        ["DW", 1000],
        ["CIDToGIDMap", pdfName("Identity")],
      ]),
    );
    const cmap = Buffer.from(toUnicodeCmap(cjkCodes), "latin1");
    writer.set(toUnicodeNum, { t: "stream", dict: new Map([["Length", cmap.length]]), raw: cmap });
    writer.set(
      cjkFontNum,
      new Map([
        ["Type", pdfName("Font")],
        ["Subtype", pdfName("Type0")],
        ["BaseFont", pdfName("SimSun")],
        ["Encoding", pdfName("Identity-H")],
        ["DescendantFonts", [pdfRef(descendantNum)]],
        ["ToUnicode", pdfRef(toUnicodeNum)],
      ]),
    );
  }

  const pageRefs = [];
  pages.forEach((text, index) => {
    const cjk = !isAsciiOnly(text);
    const fontNum = cjk ? cjkFontNum : asciiFontNum;
    const content = Buffer.from(contentStream(text.split("\n"), cjk), "latin1");
    const contentNum = writer.alloc();
    writer.set(contentNum, { t: "stream", dict: new Map([["Length", content.length]]), raw: content });

    const pageNum = writer.alloc();
    writer.set(
      pageNum,
      new Map([
        ["Type", pdfName("Page")],
        ["Parent", pdfRef(pagesNum)],
        ["MediaBox", [0, 0, PAGE_WIDTH, PAGE_HEIGHT]],
        ["Resources", new Map([["Font", new Map([["F1", pdfRef(fontNum)]])]])],
        ["Contents", pdfRef(contentNum)],
      ]),
    );
    pageRefs.push(pdfRef(pageNum));
    void index;
  });

  writer.set(
    pagesNum,
    new Map([
      ["Type", pdfName("Pages")],
      ["Kids", pageRefs],
      ["Count", pageRefs.length],
    ]),
  );
  writer.set(
    catalogNum,
    new Map([
      ["Type", pdfName("Catalog")],
      ["Pages", pdfRef(pagesNum)],
    ]),
  );

  let infoNum;
  if (typeof input.title === "string" && input.title.trim()) {
    infoNum = writer.alloc();
    writer.set(
      infoNum,
      new Map([
        ["Title", { t: "str", bytes: utf16beBytes(input.title) }],
        ["Producer", pdfString("Q pdf skill")],
      ]),
    );
  }

  return writer.build(catalogNum, infoNum);
}

function main() {
  const [, , inputPath, outputPath] = process.argv;
  if (!inputPath || !outputPath) {
    console.error("用法: node mkpdf.mjs <input.json> <output.pdf>");
    process.exit(2);
  }
  let input;
  try {
    input = JSON.parse(fs.readFileSync(inputPath, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new PdfError("pdf_invalid_input", `读取/解析输入 JSON 失败: ${err.message}`);
  }
  const buffer = buildPdf(input);
  fs.mkdirSync(path.dirname(path.resolve(outputPath)), { recursive: true });
  fs.writeFileSync(outputPath, buffer);
  process.stdout.write(`已生成 ${outputPath}（${buffer.length} 字节，${input.pages.length} 页）\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`mkpdf 失败: ${err.message}`);
    process.exit(1);
  }
}
