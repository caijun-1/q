---
name: pptx
description: 创建、读取 PowerPoint 演示文稿/幻灯片（.pptx/.potx/模板）时使用；支持标题页、要点页、多级项目符号、16:9 与 4:3 尺寸，并能提取每页标题、正文与备注，纯 Node 零依赖。
version: 1.0.0
tools: [read_file, write_file, list_files, shell]
tags: [presentation, powerpoint, pptx]
---

# pptx 技能

用两个自带脚本生成与读取演示文稿。零依赖，直接 `node` 运行，不需要 install，也不需要 Office。

## 适用场景

- 把大纲、要点、汇报内容快速变成可播放的 `.pptx`。
- 读取用户给的幻灯片，抽取每页标题/正文/备注做总结或改稿。
- 需要 16:9 或 4:3 的标准画布，标题页 + 要点页的常见汇报结构。
- 交付「能被 PowerPoint 直接打开」的文件，而不是 Markdown 大纲。

## 不适用场景

- 图表、SmartArt、动画、切换效果、演讲者视图设置：当前不生成。
- 母版级品牌定制（企业模板替换）：只生成内置的标题页/要点页版式。
- `.ppt` 旧二进制格式不解析；先转成 `.pptx`。
- 图片、视频、表格页：需要图片/媒体时请改用人工制作或其它工具。

## 两个脚本

路径相对项目根目录。

### 1. 生成：mkpptx.mjs

```bash
node skills/pptx/scripts/mkpptx.mjs input.json output.pptx
```

`input.json`：

```json
{
  "size": "16:9",
  "slides": [
    { "layout": "title", "title": "季度总结", "subtitle": "2026 Q3" },
    { "layout": "bullets", "title": "关键进展", "items": ["收入增长 20%", "客户数破千", ["华东区超额", "华南区达标"]] }
  ]
}
```

规则：

- `size` 支持 `"16:9"`（默认，12192000×6858000 EMU）与 `"4:3"`（9144000×6858000）。
- `layout: "title"` 用标题页版式（居中大标题 + 副标题）。
- `layout: "bullets"` 用标题 + 内容版式；`items` 里字符串是一级要点，字符串数组是二级要点。
- 每页标题 36pt、正文 24pt（二级 20pt），中文字体为微软雅黑。
- 至少一页；未知 `layout`、`size` 或非字符串条目会直接报错，不产半成品。

### 2. 读取：readpptx.mjs

```bash
node skills/pptx/scripts/readpptx.mjs deck.pptx          # 纯文本大纲
node skills/pptx/scripts/readpptx.mjs deck.pptx --json   # 结构化 JSON
```

- `--json` 输出 `{ "size": {"cx":..., "cy":...}, "slides": [{ "layout", "title", "subtitle", "items", "notes" }] }`。
- 纯文本模式：每页一段，标题加 `#`，一级要点 `-`，二级缩进 `  -`，备注以 `备注:` 开头。
- 能读外部生成的 pptx：占位符（title/ctrTitle/subTitle/body）、分组形状、幻灯片内表格、备注页。
- 读不到 `ppt/presentation.xml` 会抛清晰错误（常见于把 `.ppt` 改名成 `.pptx`）。

## 典型流程

1. `readpptx --json` 读原稿，拿标题与要点。
2. 改写标题/要点，必要时补 `subtitle` 或二级数组。
3. 写 input.json，`mkpptx` 生成新 deck。
4. 再 `readpptx --json` 读回，核对页数与每页文字。

## 常见坑

- PPT 的 XML 对部件完整性很敏感：`presentation.xml`、母版、版式、主题、每页的 `.rels` 缺一个，PowerPoint 就会提示修复。脚本已内置完整最小集，不要手工删部件。
- `sldId` 必须从 256 起且唯一；版式的 `type` 只能用规范值（本实现用 `title` / `obj`）。
- 文本里的 `& < >` 会转义；段内换行写成 `<a:br/>`，不要塞 `\n` 到单个 `<a:t>` 里。
- 中文字体通过 `a:ea` 指定为微软雅黑，删掉可能回退成方块或少见字形。
- 生成的文件不含备注页；备注只能从外部 pptx 读取。
- 文件被 PowerPoint 占用时写盘会失败，先让用户关闭再重试。
