# 字体规范

> 用法：复制后替换字体族与阶梯数值，并让数值与 `tokens.json` 的 `fontFamily` / `fontSize` / `lineHeight` 严格一致。
> 本文档只写"用哪个、什么时候用"，不重复 token 的数值细节（数值以 tokens.json 为准）。

## 一、选型原则

1. **先看字符集，再看气质**。中文界面必须确认字体覆盖常用汉字与标点，且拉丁部分不会过窄或过宽。
2. **一个产品最多两款字体**：一款承担界面（无衬线），一款承担长文阅读（衬线或同族不同字重）。三款以上通常意味着没想清楚。
3. **优先可获得的字体**：本地已安装优先，其次自托管 woff2，最后才是公共 CDN。回退栈里必须包含中文系统字体，否则中文会掉到默认宋体。
4. **等宽字体只用于代码、ID、对齐的数字列**，不要拿来做标签。

## 二、字体栈

| 用途 | token | 栈（从前到后是优先级，最后一定有兜底） |
| --- | --- | --- |
| 界面正文 | `fontFamily.sans` | Inter → Noto Sans SC → PingFang SC → Microsoft YaHei → system-ui |
| 长文阅读 | `fontFamily.serif` | Source Serif 4 → Noto Serif SC → Georgia |
| 代码与数字 | `fontFamily.mono` | JetBrains Mono → SFMono-Regular → Consolas |

规则：样式里只写 `var(--font-family-sans)`，不允许在组件内直接写字体名。换字体时只改 token。

## 三、字号阶梯

阶梯级数控制在六级以内。级差小于 2px 的两级不要同时使用，肉眼分不出来，只会让页面变脏。

| token | px | 行高 token | 用途 |
| --- | --- | --- | --- |
| `fontSize.100` | 11 | `lineHeight.normal` | 图表刻度、极小的辅助标注（慎用，正文不该到这里） |
| `fontSize.200` | 12 | `lineHeight.normal` | 表格附注、时间戳、输入框提示 |
| `fontSize.300` | 13 | `lineHeight.normal` | 次要说明、标签、紧凑表格正文 |
| `fontSize.400` | 14 | `lineHeight.normal` | 界面正文默认值 |
| `fontSize.500` | 16 | `lineHeight.relaxed` | 长文正文、对话框内容 |
| `fontSize.600` | 18 | `lineHeight.snug` | 区块小标题、卡片标题 |
| `fontSize.700` | 22 | `lineHeight.snug` | 页面内主标题 |
| `fontSize.800` | 28 | `lineHeight.tight` | 页面大标题 |
| `fontSize.900` | 36 | `lineHeight.tight` | 首屏标题，一屏最多一处 |

## 四、字重

- 正文 400，强调 600，标题 600–700，不要用 500 做标题（在多数中文字体里和 400 几乎一样）。
- 同一段落内只允许一次字重变化。靠字重、字号、颜色三个手段同时强调，等于没强调。
- 中文不要用 300 以下字重，笔画会断。

## 五、行高与行长

- 正文行高 1.5–1.65；超过 20 字宽的行，行高往上取。
- 单行长度控制在 45–75 个拉丁字符（中文约 25–40 字）。窗口拉宽时限制内容区最大宽度，不要让文字横跨整屏。
- 标题行高 1.1–1.3；大字号标题如果行高大于 1.4，视觉上会散。

## 六、中英混排

- 中文与拉丁字母、数字之间加一个半角空格（"保存 3 个文件"）。
- 括号：中文语境用全角括号，内部是纯英文时用半角。
- 数字统一使用等宽数字（`font-variant-numeric: tabular-nums`）的场景：表格、金额、计数器、时间轴。
- 不手动加字间距来"排版"，中文加 letter-spacing 会破坏字形平衡；只有全大写英文小标题可以加 0.02em–0.04em。

## 七、禁忌

- 正文小于 12px；移动端正文小于 14px。
- 用 font-weight 300 渲染中文正文。
- 标题与正文使用同一字号，仅靠颜色区分层级。
- 同一页面出现两种不同的字号阶梯（例如某模块自己定了一套 15px/17px）。
- 用 `text-transform: uppercase` 处理中文（无效且有兼容差异）。
