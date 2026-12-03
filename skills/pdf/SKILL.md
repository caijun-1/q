---
name: pdf
description: 读取与抽取 PDF 文本和文档信息，按页拆分、多文件合并，也能生成简单 PDF。适用 .pdf 盘点、逐页取文本、合并、拆分、表单与附件探测；加密或扫描件会明确报错并给出能力边界。
version: 1.0.0
tools: [read_file, write_file, list_files, shell]
tags: [document, pdf]
---

# pdf 技能

四个自带脚本完成 PDF 的读、查、拆、合，外加一个生成脚本。全部零依赖，只用 `node:zlib` 解压流，不调用外部程序、不装 npm 包。

## 适用场景

- 用户要 PDF 的第一段文本、逐页文本、某几页内容，用于总结或核对。
- 用户要合并多个 PDF，或按页码范围拆分出一个新 PDF。
- 用户问「这份 PDF 多少页、多大、有没有表单/附件/书签、谁生成的」。
- 需要产出一个能正常打开的简单 PDF（纯文本排版，A4）。

## 不适用场景

- 扫描件 OCR：图片型 PDF 没有文字层，本技能只能识别到「无文本」，不会假装读出内容。
- 复杂版式还原：多栏、表格、公式、图注顺序不作为保证，提取文本按内容流顺序。
- 编辑已有 PDF 的正文、填写或生成表单字段、加批注/签名：均不支持。
- 加密 PDF：不解密，直接报 `pdf_encrypted`。

## 能力边界（务必先读）

| 能力 | 支持情况 |
| --- | --- |
| 经典 xref 表、xref 流（PDF 1.5+）、`/Prev` 增量更新、对象流 `/ObjStm` | 支持 |
| 流过滤器 | 支持 FlateDecode、ASCIIHexDecode、ASCII85Decode；其它过滤器报 `unsupported_filter: 名称` |
| PNG / TIFF 预测器 | 支持（15/12/11/10 及 2） |
| 中文字形 | 依赖字体 `/ToUnicode` 映射；有映射则还原，无映射则输出占位符并计数 |
| 加密（含仅限权限口令） | 不支持，报 `pdf_encrypted` |
| 表单字段写入、注释、书签编辑、数字签名 | 不支持 |
| OCR / 图片文字识别 | 不支持，图片页只会得到空文本 |
| 生成 PDF 的中文字体 | 不嵌入字体（用 Identity-H + 非嵌入宋体描述），本机有宋体即可正常显示 |

> 重要：文本抽取**不会静默返回空字符串**。某页抽不到字时，JSON 里该页 `text` 为空且 `unmappedGlyphs` 给出未能映射的字形数量；纯文本模式会在页尾打印「（本页有 N 个字形未能映射）」。整页无文字层时，报告里会明确说这是图片页。

## 五个脚本

脚本都在 `skills/pdf/scripts/` 下。

### 1. 抽取文本：readpdf.mjs

```bash
node skills/pdf/scripts/readpdf.mjs doc.pdf                  # 纯文本，逐页分隔
node skills/pdf/scripts/readpdf.mjs doc.pdf --pages 1-5      # 只取 1–5 页
node skills/pdf/scripts/readpdf.mjs doc.pdf --json           # 机器可读
```

- `--pages` 支持 `3`、`3-`（到末尾）、`3-5`、`1,4,7-9`。
- 纯文本页间用 `--- 第 N 页 ---` 分隔。
- `--json` 输出 `{ pageCount, pages: [{ index, width, height, text, unmappedGlyphs? }], meta }`。
- 页码非法报 `invalid_pages`；文件读不了报 `read_failed`；加密报 `pdf_encrypted`。

### 2. 文档信息：pdfinfo.mjs

```bash
node skills/pdf/scripts/pdfinfo.mjs doc.pdf [--json]
```

给出 PDF 版本、页数、是否加密、是否有表单/附件/书签、元数据（Title/Author/Producer/CreationDate），以及每页尺寸（pt 与 mm）。页树损坏时不崩，返回 `pageError`。

### 3. 拆分：splitpdf.mjs

```bash
node skills/pdf/scripts/splitpdf.mjs in.pdf --pages 1-3,5 --out out.pdf
```

按页重建对象表（不是只改 `/Count`），输出的是真正只含所选页的新文件。

### 4. 合并：mergepdf.mjs

```bash
node skills/pdf/scripts/mergepdf.mjs a.pdf b.pdf c.pdf --out out.pdf
```

逐份导入页面，重编号对象、重命名冲突的资源名。**注意**：合并结果只保留页面内容，源文件的书签、表单、注释不会带过去（已在能力边界声明）。

### 5. 生成：mkpdf.mjs

```bash
node skills/pdf/scripts/mkpdf.mjs input.json out.pdf
```

`input.json`：`{ "title": "可选标题", "pages": [{ "text": "第一页" }, "第二页"] }`。每页 A4，ASCII 用 Helvetica，含中文时自动切到 Type0 + Identity-H 并生成 ToUnicode。

## 典型流程

1. `pdfinfo` 先摸底：页数、是否加密、有无文字层（结合 `readpdf` 首屏）。
2. `readpdf --pages` 按需取文本，避免整本大文件全量抽出。
3. 需要交付子集：`splitpdf`；需要合订：`mergepdf`。
4. 合并/拆分后建议 `pdfinfo` 复核页数，再 `readpdf` 抽查一两页文本。

## 常见坑

- 中文变乱码或大面积占位符：源 PDF 没有 `/ToUnicode`，这是文件本身缺信息，不是脚本 bug；换导出方式（如「打印为 PDF」并勾选嵌入字体）重试。
- 扫描件返回空文本属正常，报告里要直接说明「该 PDF 为图片页，需 OCR，本技能不支持」。
- 加密 PDF 一律报错；若用户知道口令，也需外部工具先解密，本技能不做口令校验。
- 大文件会整个读进内存，数百 MB 的 PDF 建议先拆分再处理。
- 生成 PDF 时若目标机器没有宋体，中文可能显示为方框；正式交付优先让用户用 Word/LaTeX 排版，本脚本适合做草稿或占位。
