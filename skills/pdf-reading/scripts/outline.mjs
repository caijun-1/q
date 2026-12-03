#!/usr/bin/env node
// 抽书签（/Outlines）树。没有书签时明确提示，不返回空数组假装成功。
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { openPdf, PdfError } from "./pdf-core.mjs";

function render(items, depth, lines) {
  for (const item of items) {
    lines.push(`${"  ".repeat(depth)}- ${item.title || "(无标题)"}`);
    if (item.children.length) render(item.children, depth + 1, lines);
  }
}

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const file = args.find((arg) => !arg.startsWith("--"));
  if (!file) {
    console.error("用法: node outline.mjs <file.pdf> [--json]");
    process.exit(2);
  }

  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (err) {
    throw new PdfError("read_failed", `无法读取文件 ${file}: ${err.message}`);
  }

  const doc = openPdf(buffer, file);
  if (doc.encrypted) throw new PdfError("pdf_encrypted", `${file} 已加密，无法读取书签`);

  const outlines = doc.outline();
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ outlines }, null, 2)}\n`);
    return;
  }
  if (!outlines.length) {
    process.stdout.write("此文档无书签\n");
    return;
  }
  const lines = [];
  render(outlines, 0, lines);
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`outline 失败: ${err.message}`);
    process.exit(1);
  }
}
