# 动效规范

> 用法：复制后按产品的节奏调整时长。动效的目的只有一个——解释界面发生了什么变化。
> 任何"为了好看"加的动画，都在消耗用户的时间和设备的电量。

## 一、原则

1. **解释变化**：元素从哪来、到哪去、和谁有关。方向、起点、终点比缓动曲线更重要。
2. **快进慢出**：进入用时长的 60%，退出用 40%。用户主动关闭的东西要立刻消失。
3. **一次只动一个主角**：同一时刻最多一处主运动，其余元素保持静止或极轻微淡入。
4. **尊重系统偏好**：`prefers-reduced-motion: reduce` 时只保留透明度变化，位移与缩放全部取消。
5. **可中断**：动画进行中用户再次操作，应当从当前状态继续，而不是跳回起点。

## 二、时长表

时长与 `motion.duration` token 对应，不要手写毫秒。

| token | ms | 用途 |
| --- | --- | --- |
| `motion.duration.instant` | 80 | 按下反馈、颜色切换、勾选 |
| `motion.duration.fast` | 140 | 悬停、焦点环、tooltip 出现 |
| `motion.duration.base` | 200 | 下拉展开、标签切换、Toast 进出 |
| `motion.duration.slow` | 320 | 弹窗进出、抽屉滑入、页面局部切换 |
| `motion.duration.slower` | 480 | 整页转场、首次引导（慎用） |

经验边界：超过 400ms 的动画，用户会认为界面卡了。除非是刻意营造的转场，否则不要越过这条线。

## 三、缓动

| token | 曲线 | 什么时候用 |
| --- | --- | --- |
| `motion.easing.standard` | cubic-bezier(0.2, 0, 0, 1) | 默认值，元素在屏幕内移动 |
| `motion.easing.enter` | cubic-bezier(0, 0, 0.2, 1) | 元素出现：先快后慢，落位稳 |
| `motion.easing.exit` | cubic-bezier(0.4, 0, 1, 1) | 元素离开：先慢后快，干脆 |
| `motion.easing.emphasized` | cubic-bezier(0.34, 1.4, 0.64, 1) | 需要一点回弹的重点操作（一屏最多一次） |

不要用 `linear` 做界面过渡（进度条、加载指示器除外）；不要用弹簧参数模拟"物理感"，除非有真实拖拽交互。

## 四、按场景约定

| 场景 | 时长 | 缓动 | 属性 |
| --- | --- | --- | --- |
| 按钮按下 | instant | standard | transform: scale(0.98) |
| 悬停变色 | instant | standard | background-color |
| 焦点环 | fast | standard | box-shadow |
| 下拉/气泡出现 | fast | enter | opacity + translateY(-4px) |
| 下拉/气泡消失 | instant | exit | opacity |
| 弹窗进入 | slow | enter | opacity + scale(0.96 → 1) |
| 弹窗关闭 | base | exit | opacity + scale(1 → 0.98) |
| 抽屉滑入 | slow | enter | translateX |
| Toast 进出 | base | enter / exit | opacity + translateY |
| 骨架屏 | 1200ms 循环 | linear | background-position（唯一的循环动画） |

## 五、reduced-motion 策略

```css
@media (prefers-reduced-motion: reduce) {
  *,
  *::before,
  *::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
    scroll-behavior: auto !important;
  }
}
```

- 上面前提是"信息不依赖动画"。如果某个状态只能通过动画传达（例如进度），要提供静态替代（百分比文字）。
- 骨架屏在 reduced-motion 下改为静态色块，不要保留闪烁。
- 视差、自动轮播、背景视频在 reduced-motion 下一律停止。

## 六、不启用动效的场景

- 数据表格的排序与筛选结果刷新（用户需要立刻看到新数据，不要淡入）。
- 表单校验错误出现（延迟会让用户误以为已提交）。
- 高频重复操作：列表项勾选、快捷键触发的动作。
- 页面首屏的主体内容（首屏动画会拖慢可交互时间）。
- 任何会阻塞输入的过渡。

## 七、验收

- 用系统"减少动态效果"开关走一遍，确认没有内容消失或错位。
- 在低端设备或 4 倍速 CPU 降级下看过一遍，动画不能变成卡顿。
- 所有时长都来自 token，样式里搜不到裸写的 `0.3s` / `300ms`。
