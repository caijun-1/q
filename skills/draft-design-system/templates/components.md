# 组件规范

> 用法：复制后删掉用不到的组件，补齐八个交互状态。空着的那一格，就是上线后用户会撞见的坑。
> 状态用词固定为八种：default / hover / focus / active / disabled / loading / error / empty。不要自造第九种。

## 一、组件清单

先列清单再写细节。每个组件要回答：它解决什么、什么时候不该用它。

| 组件 | 解决的问题 | 不该用的场景 |
| --- | --- | --- |
| Button | 触发一次明确动作 | 导航跳转（用 Link）、表单提交中的重复点击（用禁用态） |
| Input | 单行短文本输入 | 超过两行的内容（用 Textarea）、固定选项（用 Select） |
| Select | 从有限集合中选一个 | 选项超过 20 个（用搜索式选择）、需要多选（用 Checkbox 组） |
| Checkbox | 独立的布尔选择，可多选 | 互斥选项（用 Radio） |
| Radio | 互斥选项，全部可见 | 选项超过 7 个（用 Select） |
| Switch | 立即生效的开关 | 需要点"保存"才生效的表单（用 Checkbox） |
| Table | 多列结构化数据对比 | 只有两三个字段（用列表）、移动端主视图（用卡片列表） |
| Modal | 必须打断当前任务的确认或短表单 | 长表单（用独立页面）、非阻断提示（用 Toast） |
| Toast | 不阻断的轻量结果反馈 | 需要用户确认的信息（用 Modal）、必须留存的信息（用 Banner） |
| Tabs | 同一上下文下的视图切换 | 线性流程（用步骤条） |

## 二、状态矩阵

行是组件，列是状态。**同一行里任何两格长得一样，都算缺陷**——尤其 disabled 与 loading 必须能区分。

| 组件 | default | hover | focus | active | disabled | loading | error | empty |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Button | 主色底 + `onPrimary` 文字 | 底色换 `brand.primaryHover` | 外圈 `shadow.focusRing`，不改底色 | 底色再深 8%，位移 1px 或不位移 | 40% 透明度，`cursor: not-allowed`，不可聚焦 | 文字替换为 16px 旋转指示器，宽度锁定不跳动 | 危险操作失败：底色转 `semantic.danger`，并配 Toast | 不适用（按钮无空态） |
| Input | 1px `neutral.200` 边框，`neutral.0` 底 | 边框转 `neutral.400` | 边框转 `brand.primary` + `shadow.focusRing` | 同 focus | `neutral.100` 底，文字 `neutral.400` | 右侧内嵌 16px 指示器，输入仍可取消 | 边框 `semantic.danger`，下方 12px 错误文案，`aria-invalid` | 值为空时显示占位符（占位符不算空态设计） |
| Select | 同 Input | 同 Input | 同 Input | 展开时箭头旋转 180°，`motion.fast` | 同 Input | 骨架替换选项列表 | 同 Input | 选项为空时显示"暂无可选项"，禁用确认按钮 |
| Checkbox | 16px 方框 + `neutral.200` 边框 | 边框 `brand.primary` | 外圈 focusRing | 勾选：`brand.primary` 底 + 白勾 | 40% 透明度 | 方框内显示 12px 指示器 | 边框 `semantic.danger`，附错误文案 | 不适用 |
| Radio | 16px 圆环 | 圆环 `brand.primary` | 外圈 focusRing | 内圆填满 | 40% 透明度 | 不适用（单选用 loading 无意义） | 圆环 `semantic.danger` | 不适用 |
| Switch | 轨道 `neutral.200`，滑块白 | 轨道 `neutral.400` | 外圈 focusRing | 滑块右移，轨道 `brand.primary` | 40% 透明度 | 滑块内指示器，禁止切换 | 不适用（错误由外层表单承载） | 不适用 |
| Table | 表头 `neutral.100`，行分隔 1px | 行底色 `neutral.50` | 行内焦点环（键盘导航时） | 行选中 `brand.primarySoft` | 行文字 `neutral.400`，不可勾选 | 行内骨架，保持列宽与行高 | 单元格内错误标记 + 行首红色标识 | 空态插画 + 一句说明 + 主操作按钮 |
| Modal | 遮罩 40% 黑，`shadow.lg` | 不适用（容器无 hover） | 焦点进入第一个可交互元素并加环 | 拖拽标题栏时跟随 | 关闭按钮禁用，遮罩不可关闭 | 内容区骨架，底部按钮禁用 | 标题下方错误条，保持弹窗不关闭 | 内容为空时给说明与关闭入口 |
| Toast | 深色底 + 白字，`shadow.md` | 悬停暂停自动消失计时 | 可聚焦，focusRing | 按下轻微缩放 0.98 | 不适用 | 不适用 | 左侧 3px `semantic.danger` 竖条 | 不适用 |
| Tabs | 未选中文字 `neutral.600` | 文字转 `neutral.800` | 标签加 focusRing | 选中项底部 2px 主色条 | 40% 透明度，不可切换 | 标签文字后加 12px 指示器 | 标签旁红色圆点 + tooltip 说明 | 面板内空态，标签仍可切换 |

## 三、状态实现要点

- **focus 与 hover 必须分开画**：只改颜色的 hover 不能兼任 focus，键盘用户看不出焦点在哪。
- **disabled 不要用 `display: none`**：元素消失会让布局跳动，也让用户不知道为什么不能点。用透明度加 `aria-disabled`，并保留在 Tab 顺序外。
- **loading 必须锁定尺寸**：按钮文字换成指示器时宽度不能变，否则整行布局会抖。
- **error 要有文字**：只变红边框对色觉障碍用户无效，必须配文案，并用 `aria-describedby` 关联。
- **empty 是设计过的状态**：给一句"为什么是空的"和"下一步做什么"，不要只放一个灰色图标。

## 四、尺寸与间距

- 控件高度取 `space` 序列：紧凑 32，默认 36，舒适 40；移动端最小 44。
- 同一表单内控件高度一致；按钮与输入框并排时不强行等高，按基线对齐。
- 图标与文字间距 8；图标尺寸 16 / 20 / 24 三档，不要出现 18。
- 组件内边距用 `space.3` / `space.4`，不要写 14px。

## 五、可访问性底线

- 每个可交互元素都有可见焦点态，且焦点顺序与视觉顺序一致。
- 图标按钮必须有 `aria-label`。
- 弹窗打开时焦点移入，关闭后焦点回到触发元素。
- 颜色不是唯一的信息载体：错误有图标或文案，选中项有形状变化。
