#!/usr/bin/env node
// 合并多个 PDF：每个源文档独立做对象重编号，引用随之改写；资源字典按页复制，
// 因此不同文档里的 /F1 不会互相串（它们指向各自被重编号的字体对象）。
// 限制：不保留书签、表单、页面注释（/Annots 丢弃）。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openPdf, PdfWriter, createImporter, pdfRef, pdfName, PdfError } from "./pdf-core.mjs";

function main() {
  const args = process.argv.slice(2);
  let out;
  const inputs = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--out") out = args[++i];
    else if (arg.startsWith("--out=")) out = arg.slice("--out=".length);
    else if (!arg.startsWith("--")) inputs.push(arg);
  }
  if (!inputs.length || !out) {
    console.error("用法: node mergepdf.mjs <a.pdf> <b.pdf> [...] --out out.pdf");
    process.exit(2);
  }

  const writer = new PdfWriter();
  const pagesNum = writer.alloc();
  const refs = [];

  for (const input of inputs) {
    const doc = openPdf(fs.readFileSync(input), input);
    if (doc.encrypted) throw new PdfError("pdf_encrypted", `${input} 已加密，无法合并`);
    const importer = createImporter(doc, writer);
    for (const page of doc.pages()) {
      refs.push(importer.copyPage(page, pdfRef(pagesNum)));
    }
  }

  if (!refs.length) throw new PdfError("pdf_invalid", "输入文档没有可合并的页面");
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
  process.stdout.write(`已生成 ${out}（${buffer.length} 字节，合并 ${inputs.length} 个文档共 ${refs.length} 页）\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`mergepdf 失败: ${err.message}`);
    process.exit(1);
  }
}
