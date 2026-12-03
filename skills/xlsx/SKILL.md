---
name: xlsx
description: 创建、读取 Excel 表格（.xlsx）时使用；覆盖 xlsx/工作表/多表、公式与缓存值、表头加粗，以及 xls/csv 数据整理导入，纯 Node 零依赖，无需安装 Excel。
version: 1.0.0
tools: [read_file, write_file, list_files, shell]
tags: [spreadsheet, excel, xlsx]
---

# xlsx 技能

用两个自带脚本读写 Excel 工作簿。零依赖，直接 `node` 运行，不需要 install，也不需要 Office。

## 适用场景

- 把结构化数据（报表、清单、对账结果）导出成 `.xlsx`。
- 读取用户给的 `.xlsx`，做汇总、比对、筛选后再生成新表。
- 需要多工作表、列宽、表头样式、简单公式（SUM/AVERAGE 等）的交付物。
- 用户提供 `.csv` 或 `.xls` 的数据，需要整理成标准 `.xlsx`（先转换再走本技能）。

## 不适用场景

- `.xls`（旧 BIFF 二进制）与 `.csv` 不是 OOXML 包，readxlsx 不直接解析；csv 可先用文本工具读成 JSON 再走 mkxlsx。
- 复杂图表、数据透视表、条件格式、宏（`.xlsm`）：当前实现不生成。
- 需要精确还原原表样式（主题色、冻结窗格、筛选器）：读取只取值和公式。
- 纯 Word 或 PPT：走对应技能。
- 海量数据（数十万行）：全量读进内存，建议先拆分。

## 两个脚本

路径相对项目根目录。

### 1. 生成：mkxlsx.mjs

```bash
node skills/xlsx/scripts/mkxlsx.mjs input.json output.xlsx
```

`input.json`：

```json
{
  "sheets": [
    {
      "name": "销售",
      "columns": [{ "width": 12 }, { "width": 18 }, { "width": 10 }],
      "rows": [
        ["产品", "金额", "单价"],
        ["苹果", 1200, 3.5],
        ["香蕉", 800, 2.0],
        ["合计", { "formula": "SUM(B2:B3)", "value": 2000 }, null]
      ]
    }
  ]
}
```

规则：

- 每个 sheet 第一行按表头处理：加粗 + 浅灰底。
- 单元格支持字符串 / 数字 / 布尔 / `null` / `{ "formula": "...", "value": ... }`。
- 公式一定要带 `value` 缓存值，否则部分查看器首次打开显示 0（Excel 会自己重算）。
- `columns[].width` 单位是字符宽度，取 1–255。
- 字符串统一进 sharedStrings（同文本只存一份），这是 Excel 的原生做法，比 inlineStr 更省体积。
- 空单元格写成空 `<c>` 而不是省略，保证读回时列位置和行长度与输入一致。
- 表名 ≤31 字，不能含 `\ / ? * [ ] :`，不能重名。

### 2. 读取：readxlsx.mjs

```bash
node skills/xlsx/scripts/readxlsx.mjs book.xlsx              # 制表符分隔文本
node skills/xlsx/scripts/readxlsx.mjs book.xlsx --json       # 结构化 JSON
node skills/xlsx/scripts/readxlsx.mjs book.xlsx --sheet 销售  # 只读一个表
```

- 文本模式：每个 sheet 一段，以 `## 表名` 开头，单元格用 `\t` 分隔。
- `--json`：`{ "sheets": [{ "name": "销售", "rows": [[...]] }] }`；数字保持 number，公式输出 `{ "formula": "...", "value": ... }`，空单元格是 `null`。
- 能读外部生成的 xlsx：共享字符串（含富文本 run）、内联字符串、合并单元格、日期序列号、错误值。
- 日期按序列号返回数字，不自动转日期；需要日期时自行按 1900 基准换算。
- 找不到 `xl/workbook.xml` 会抛清晰错误（常见于把 `.xls` 改名成 `.xlsx`）。

## 典型流程

1. `readxlsx --json` 读原表，拿到二维 rows。
2. 在内存里做计算/清洗，公式块写成 `{formula, value}`。
3. 写 input.json，`mkxlsx` 生成新表。
4. 需要核对时再 `readxlsx --json` 读回，比行列数与关键单元格。

## 常见坑

- 单元格引用必须逐列进位：27 列是 `AA`，不是 `A1`；脚本已处理，手写 XML 时别算错。
- 数字格式：整数写 `1200` 不要写 `1200.0`；脚本用 JS 最短表示，避免多余小数位。
- 字符串里的 `& < > " '` 会转义；连续空格加 `xml:space="preserve"`，不要自己预先转义。
- 合并单元格读取时只有左上角有值，其余是 `null`；写回不会恢复合并区域。
- 表头加粗依赖 styles.xml 的第二个 cellXfs 索引（s="1"），不要随便删样式表。
- 文件被 Excel 占用时写盘会失败，先让用户关闭再重试。
