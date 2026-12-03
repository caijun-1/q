---
name: pdf-reading
description: 只读 PDF：盘点页数与元数据、抽取逐页文本、导出书签目录，不做任何写入。适合快速读懂、摘录、核对一份 .pdf；加密或扫描件会明确报错。
version: 1.0.0
tools: [read_file, write_file, list_files, shell]
tags: [document, pdf, read-only]
---

# pdf-reading 技能

只读子集，专门用来「看懂一份 PDF 里有什么」。不生成、不拆分、不合并，因此脚本更少、副作用为零——执行后磁盘上不会多出任何 PDF。

## 适用场景

- 用户丢来一份 PDF：想知道多少页、多大、谁生成的、有没有书签。
- 需要把某几页的文字摘出来做摘要、比对、翻译。
- 需要先判断「这到底是不是扫描件」，再决定值不值得走 OCR。
- 在只读环境里工作，不希望任何写盘操作。

## 不适用场景

- 合并、拆分、生成 PDF：用 `pdf` 技能。
- 编辑正文、填表单、加批注：任何技能都不支持。
- 图片 OCR：不支持，图片页会得到空文本并明确提示。

## 能力边界

与 `pdf` 技能同一套解析核心，边界一致：

- 支持经典 xref、xref 流、`/Prev` 增量、`/ObjStm` 对象流。
- 支持 FlateDecode / ASCIIHexDecode / ASCII85Decode，其它过滤器报 `unsupported_filter`。
- 中文能还原的前提是字体带 `/ToUnicode`；缺映射会输出占位符并在 JSON 中计入 `unmappedGlyphs`，纯文本页尾也会提示「本页有 N 个字形未能映射」。
- 加密 PDF 报 `pdf_encrypted`，不做口令解密。
- 无文字层的扫描件：`text` 为空是事实，会明确说明，**绝不假装读到了内容**。

## 三个脚本

脚本在 `skills/pdf-reading/scripts/` 下，与 `pdf` 技能各自独立、互不引用。

### 1. 文档信息：pdfinfo.mjs

```bash
node skills/pdf-reading/scripts/pdfinfo.mjs doc.pdf [--json]
```

版本、页数、加密、表单/附件/书签有无、元数据、每页 pt 与 mm 尺寸。

### 2. 抽取文本：readpdf.mjs

```bash
node skills/pdf-reading/scripts/readpdf.mjs doc.pdf
node skills/pdf-reading/scripts/readpdf.mjs doc.pdf --pages 2-4 --json
```

纯文本按 `--- 第 N 页 ---` 分页；`--json` 给 `{ pageCount, pages:[{index,width,height,text,unmappedGlyphs?}], meta }`。

### 3. 书签目录：outline.mjs

```bash
node skills/pdf-reading/scripts/outline.mjs doc.pdf
node skills/pdf-reading/scripts/outline.mjs doc.pdf --json
```

按层级打印书签（`-`/缩进表示层级）；没有书签时明确输出「此文档无书签」。`--json` 给 `{ outlines: [{ title, children: [...] }] }`。

## 典型流程

1. `pdfinfo` 摸底：页数、是否加密、有没有书签。
2. `outline` 拿目录，快速建立对文档结构的认知。
3. `readpdf --pages` 只取需要的页，控制上下文体积。
4. 若首屏文本为空，立刻判断为图片页并如实告知用户，不要反复重试。

## 常见坑

- 「读出来是空的」先看 `pdfinfo` 的页数是否正常：页数正常但文本为空，基本就是扫描件。
- 书签很多的大纲不会卡死：内部对交叉引用做了去重和深度上限，异常文档最多截断，不会无限递归。
- 页面尺寸单位：`pt` 是 PDF 原生单位，`mm` 是换算值，报「A4」时以 210×297mm 为准。
- 同一个 PDF 在 `pdf` 与 `pdf-reading` 下结果一致；选择哪个只看是否需要写盘。
