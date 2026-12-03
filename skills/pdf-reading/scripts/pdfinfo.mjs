#!/usr/bin/env node
// 「先看看这是什么」：版本/页数/尺寸/加密/表单/附件/书签/元数据。
// 加密文件不尝试解密，但结构信息（页数、尺寸）仍尽量给出。
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { openPdf, PdfError } from "./pdf-core.mjs";

function main() {
  const args = process.argv.slice(2);
  const asJson = args.includes("--json");
  const file = args.find((arg) => !arg.startsWith("--"));
  if (!file) {
    console.error("用法: node pdfinfo.mjs <file.pdf> [--json]");
    process.exit(2);
  }

  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch (err) {
    throw new PdfError("read_failed", `无法读取文件 ${file}: ${err.message}`);
  }

  const doc = openPdf(buffer, file);
  let pages = [];
  let pageCount = 0;
  let pageError;
  try {
    pages = doc.pages().map((page) => {
      const size = doc.pageSize(page);
      return {
        index: page.index,
        width: Math.round(size.width * 100) / 100,
        height: Math.round(size.height * 100) / 100,
        widthMm: Math.round((size.width * 25.4) / 72 * 10) / 10,
        heightMm: Math.round((size.height * 25.4) / 72 * 10) / 10,
      };
    });
    pageCount = pages.length;
  } catch (err) {
    pageError = err.message;
  }

  const info = {
    version: doc.version,
    pageCount,
    encrypted: doc.encrypted,
    hasForm: doc.hasForm(),
    hasAttachments: doc.hasAttachments(),
    hasOutline: doc.hasOutline(),
    meta: doc.encrypted ? {} : doc.info(),
    pages,
    ...(pageError ? { pageError } : {}),
  };

  if (asJson) {
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    return;
  }

  const lines = [
    `文件: ${file}`,
    `PDF 版本: ${info.version}`,
    `页数: ${info.pageCount}${pageError ? "（页面树解析失败）" : ""}`,
    `加密: ${info.encrypted ? "是（无法抽取文本）" : "否"}`,
    `表单: ${info.hasForm ? "有" : "无"}`,
    `附件: ${info.hasAttachments ? "有" : "无"}`,
    `书签: ${info.hasOutline ? "有" : "无"}`,
  ];
  if (info.meta && Object.keys(info.meta).length) {
    lines.push("元数据:");
    for (const [key, value] of Object.entries(info.meta)) lines.push(`  ${key}: ${value}`);
  }
  if (pages.length) {
    lines.push("页面尺寸:");
    for (const page of pages.slice(0, 12)) {
      lines.push(`  ${page.index}: ${page.width} x ${page.height} pt (${page.widthMm} x ${page.heightMm} mm)`);
    }
    if (pages.length > 12) lines.push(`  …… 其余 ${pages.length - 12} 页略`);
  }
  process.stdout.write(`${lines.join("\n")}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`pdfinfo 失败: ${err.message}`);
    process.exit(1);
  }
}
