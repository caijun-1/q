#!/usr/bin/env node
// PDF → 文本/JSON。全部自实现：xref（表与流）、对象流、Flate+预测器、ToUnicode、内容流文本操作符。
// 能力边界：不处理加密与 OCR；没有 ToUnicode 的 CJK 字形输出占位符并计数，绝不静默返回空。
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { openPdf, extractPageText, PdfError } from "./pdf-core.mjs";

function parsePageSpec(spec, total) {
  const indexes = [];
  for (const part of spec.split(",")) {
    const match = /^\s*(\d+)\s*(?:-\s*(\d*))?\s*$/.exec(part);
    if (!match) throw new PdfError("invalid_pages", `无法解析页范围 ${JSON.stringify(part)}（示例：1-5,8）`);
    const start = Number(match[1]);
    // "3" 表示单页；"3-" 表示到末页；"3-5" 表示闭区间。
    const end = match[2] === undefined ? start : match[2] === "" ? total : Number(match[2]);
    if (start < 1 || end < start || end > total) {
      throw new PdfError("invalid_pages", `页范围 ${part} 超出 1-${total}`);
    }
    for (let page = start; page <= end; page++) indexes.push(page);
  }
  return indexes;
}

function round2(value) {
  return Math.round(value * 100) / 100;
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  let spec;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") continue;
    if (arg === "--pages") {
      spec = args[++i];
      continue;
    }
    if (arg.startsWith("--pages=")) {
      spec = arg.slice("--pages=".length);
      continue;
    }
    if (!arg.startsWith("--")) positional.push(arg);
  }
  const file = positional[0];
  if (!file) {
    console.error("用法: node readpdf.mjs <file.pdf> [--json] [--pages 1-5]");
    process.exit(2);
  }

  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (err) {
    throw new PdfError("read_failed", `无法读取文件 ${file}: ${err.message}`);
  }

  const doc = openPdf(buffer, file);
  if (doc.encrypted) {
    throw new PdfError("pdf_encrypted", `${file} 已加密，无法解密（本技能不提供破解）`);
  }

  const allPages = doc.pages();
  const indexes = spec ? parsePageSpec(spec, allPages.length) : allPages.map((page) => page.index);
  const pages = indexes.map((index) => {
    const page = allPages[index - 1];
    const size = doc.pageSize(page);
    const result = extractPageText(doc, page);
    return {
      index,
      width: round2(size.width),
      height: round2(size.height),
      text: result.text,
      ...(result.unmappedGlyphs > 0 ? { unmappedGlyphs: result.unmappedGlyphs } : {}),
    };
  });

  const meta = doc.info();
  if (asJson) {
    process.stdout.write(
      `${JSON.stringify({ pageCount: allPages.length, pages, meta }, null, 2)}\n`,
    );
    return;
  }

  const chunks = [];
  if (meta.Title) chunks.push(`标题: ${meta.Title}`);
  for (const page of pages) {
    chunks.push(`--- 第 ${page.index} 页 ---`, page.text);
    if (page.unmappedGlyphs) chunks.push(`（本页有 ${page.unmappedGlyphs} 个字形未能映射）`);
  }
  process.stdout.write(`${chunks.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`readpdf 失败: ${err.message}`);
    process.exit(1);
  }
}
