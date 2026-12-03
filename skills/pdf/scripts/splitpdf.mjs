#!/usr/bin/env node
// 抽页：真正重建对象表与 xref，不是改 /Count。
// 只复制选中页可达的对象；/Parent 重指新 Pages，/Annots 丢弃（避免指向未复制页面产生悬空引用）。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openPdf, PdfWriter, createImporter, pdfRef, pdfName, PdfError } from "./pdf-core.mjs";

function parsePageSpec(spec, total) {
  const indexes = [];
  for (const part of spec.split(",")) {
    const match = /^\s*(\d+)\s*(?:-\s*(\d*))?\s*$/.exec(part);
    if (!match) throw new PdfError("invalid_pages", `无法解析页范围 ${JSON.stringify(part)}`);
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : match[2] === "" ? total : Number(match[2]);
    if (start < 1 || end < start || end > total) throw new PdfError("invalid_pages", `页范围 ${part} 超出 1-${total}`);
    for (let page = start; page <= end; page++) indexes.push(page);
  }
  if (!indexes.length) throw new PdfError("invalid_pages", "没有选中任何页面");
  return indexes;
}

function main() {
  const args = process.argv.slice(2);
  let spec;
  let out;
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--pages") spec = args[++i];
    else if (arg.startsWith("--pages=")) spec = arg.slice("--pages=".length);
    else if (arg === "--out") out = args[++i];
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length);
    else if (!arg.startsWith("--")) positional.push(arg);
  }
  const file = positional[0];
  if (!file || !spec || !out) {
    console.error("用法: node splitpdf.mjs <in.pdf> --pages 1-3,5 --out out.pdf");
    process.exit(2);
  }

  const doc = openPdf(fs.readFileSync(file), file);
  if (doc.encrypted) throw new PdfError("pdf_encrypted", `${file} 已加密，无法拆分`);
  const pages = doc.pages();
  const indexes = parsePageSpec(spec, pages.length);
  const selected = indexes.map((index) => pages[index - 1]);

  const writer = new PdfWriter();
  const pagesNum = writer.alloc();
  const importer = createImporter(doc, writer);
  const refs = selected.map((page) => importer.copyPage(page, pdfRef(pagesNum)));
  writer.set(
    pagesNum,
    new Map([
      ["Type", pdfName("Pages")],
      ["Kids", refs],
      ["Count", refs.length],
    ]),
  );
  const catalogNum = writer.alloc();
  writer.set(
    catalogNum,
    new Map([
      ["Type", pdfName("Catalog")],
      ["Pages", pdfRef(pagesNum)],
    ]),
  );

  const buffer = writer.build(catalogNum);
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, buffer);
  process.stdout.write(`已生成 ${out}（${buffer.length} 字节，${refs.length} 页：${indexes.join(",")}）\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`splitpdf 失败: ${err.message}`);
    process.exit(1);
  }
}
