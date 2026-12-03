---
name: docx
description: 创建、读取、编辑 Word 文档（.docx/.dotx/模板）时使用；支持生成标题层级、段落、列表、表格、代码块与分页，并能把已有 docx 解析为结构化 JSON 或纯文本。纯 Node 实现，无需安装依赖。
version: 1.0.0
tools: [read_file, write_file, list_files, shell]
tags: [document, word, docx]
---

# docx 技能

用三个自带脚本完成 Word 文档的读写。全部零依赖，直接 `node` 运行，不需要 npm install，也不需要 Python 或 Office。

## 适用场景

- 用户要把结构化内容导出成 Word（报告、方案、会议纪要、简历）。
- 用户要把已有 `.docx` 读成文本或 JSON，用于总结、改写、核对。
- 用户给了 Word 模板（`.dotx`/`.docx`），需要在其基础上替换正文或新增章节。
- 需要交付「能直接双击打开」的 `.docx`，而不是 Markdown 或 HTML。

## 不适用场景

- 纯 PDF 的读取或生成：先确认文件后缀，PDF 不要走本技能。
- 复杂 Excel 表格：`.xlsx` 属于表格技能。
- 只输出代码或纯文本：直接写文件即可，生成 docx 是多余开销。
- 需要精确还原排版（页眉页脚、批注、目录域、合并单元格）：当前实现只覆盖常用结构。

## 三个脚本

脚本都在 `skills/docx/scripts/` 下，路径相对项目根目录。

### 1. 生成文档：mkdocx.mjs

```bash
node skills/docx/scripts/mkdocx.mjs input.json output.docx
```

`input.json` 结构：

```json
{
  "title": "文档标题（可选，使用 Title 样式）",
  "blocks": [
    { "type": "heading", "level": 1, "text": "一级标题" },
    { "type": "paragraph", "text": "正文段落" },
    { "type": "list", "ordered": false, "items": ["要点一", "要点二"] },
    { "type": "table", "header": ["列A", "列B"], "rows": [["a1", "b1"]] },
    { "type": "code", "text": "const x = 1;" },
    { "type": "pagebreak" }
  ]
}
```

规则：

- `heading.level` 取 1–6；1–3 对应 Word 的大纲 1–3 级。
- `list.ordered` 省略时按无序列表处理；每个 list 块独立编号，从 1 开始。
- `table.header` 可省略；单元格建议统一用字符串。
- `code.text` 里可以有 `\n`，会保留为多行。
- 未知 `type` 会直接报错并退出，不会产出半成品。

### 2. 读取文档：readdocx.mjs

```bash
node skills/docx/scripts/readdocx.mjs report.docx          # 纯文本
node skills/docx/scripts/readdocx.mjs report.docx --json   # 结构化 JSON
```

- 纯文本：标题加 `#`，表格行用 `|` 分隔，代码块用三重反引号包裹，分页输出 `---`。
- `--json`：`{ "title"?: string, "blocks": [...] }`，块字段与 mkdocx 的输入一致，可直接改完再喂回 mkdocx。
- 能读外部生成的 docx：宽容处理命名空间前缀、内容控件 `<w:sdt>`、超链接文本与嵌套表格。
- 读不到 `word/document.xml` 会抛清晰错误（常见于把 `.doc` 改名成 `.docx`）。

### 3. ZIP 工具：zip.mjs

不是给人用的 CLI，供其它脚本 `import { readZip, writeZip }`。用 `node:zlib` 实现 deflate，CRC32 自带查表，生成的包可被系统 `unzip -l/-t` 校验。

## 典型流程

1. 用 `read_file` 读素材，整理成 blocks 数组。
2. 用 `write_file` 把 JSON 写到临时目录。
3. `shell` 执行 mkdocx 生成 docx。
4. 可选：`readdocx --json` 读回自检，确认标题层级和表格行列数正确。

## 常见坑

- 中文排版：样式里已指定 `w:eastAsia="宋体"`、标题用黑体；不要手工删掉 `w:rFonts`，否则部分查看器把中文渲染成方块。
- 全角标点与连续空格：文本会做 XML 转义并加 `xml:space="preserve"`，原样保留；不要自己提前转 `&amp;`，脚本会二次转义。
- 表格合并单元格、页眉页脚、脚注暂不支持；需要时先告知用户限制。
- 大文件：整个 docx 会读进内存，超过约 50MB 的文档请分块处理。
- 生成的文档如果被 Word 提示「内容有问题」，先跑 `unzip -t` 看包是否完整，再检查输入里是否混入了控制字符。
