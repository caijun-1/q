---
name: draft-design-system
description: 需要从零建立或补齐设计系统、品牌规范、设计规范文档时使用；产出一个可落地的文件夹，含品牌书、design tokens、字体规范、组件状态矩阵和动效规范，并带 token 转 CSS 与完整性校验脚本。
version: 1.0.0
tools: [read_file, write_file, list_files, shell]
tags: [design-system, tokens, brand, components, motion]
---

# 设计系统起草

这个技能交付的不是一张页面，而是**一个文件夹**：品牌书、token、字体、组件、动效五份文档，加上两个可重复运行的脚本。目标很实际——下次任何人做新页面，不用再问"用哪个灰、几号字、弹窗圆角多少"，查表就有答案。

## 产出结构

```
<项目>/design-system/
├─ brand-book.md      # 定位、人格、语调、视觉原则、禁忌
├─ tokens.json        # 唯一事实来源：颜色/间距/圆角/字号/行高/字体/字重/阴影/动效/层级
├─ typography.md      # 字体选型、字号阶梯、中英混排规则
├─ components.md      # 组件清单 + 八状态矩阵
└─ motion.md          # 动效原则、时长表、缓动、reduced-motion 策略
```

所有内容从本技能的 `templates/` 复制后再改，不要凭记忆重写——模板里的空字段就是需要你回答的问题。

## 工作顺序

1. **先写 brand-book**。定位、人格、语调没定，token 只能靠猜。人格那节要求"三个形容词 + 每个词的反面"（例如"专业，但不冷漠"），只有正面词等于没写。
2. **再定 tokens.json**。颜色必须写 `description`，说明用途和来源。跳过描述的颜色，后面一定被滥用。
3. **然后补 typography 与 components**。字号阶梯直接引用 token 名，不要另写一套 px；组件状态矩阵八格填满，缺的那格就是上线后会被用户撞见的坑。
4. **最后写 motion**。动效表要能回答"这个交互该多快"，而不是列一堆"丝滑""灵动"。
5. **跑脚本验收**：先 `validate-tokens.mjs`，再 `tokens2css.mjs` 生成 CSS 变量，把产物接进项目样式入口。

## 脚本用法

两个脚本都只用 Node 内置模块，Node 20+ 直接跑，不需要安装依赖。

```bash
# 校验 token 完整性：分组齐全、颜色合法、缓动合法、zIndex 是整数
node scripts/validate-tokens.mjs tokens.json

# 拍平成 CSS 变量：color.brand.primary → --color-brand-primary
node scripts/tokens2css.mjs tokens.json --selector :root --out tokens.css

# 只看映射表，方便比对或写测试
node scripts/tokens2css.mjs tokens.json --json
```

`validate-tokens.mjs` 的退出码是判断依据：0 通过，1 有问题。错误信息会指出具体路径（例如 `color.brand.primary.value`）和原因，不要绕过它改脚本，要改 token。

## tokens.json 的约定

- 叶子可以是裸值（`"space": { "4": 16 }`）或带描述的对象（`{ "value": "#2f5cff", "description": "主操作" }`）。
- 数字按分组补单位：`space`/`radius`/`fontSize` 补 `px`，`motion.duration` 补 `ms`，`lineHeight`/`fontWeight`/`zIndex` 保持无单位。已经是字符串的（`"16px"`、`"1.25rem"`）原样透传。
- 阴影写成结构化对象（offsetX/offsetY/blur/spread/color），转换脚本会拼成合法的 `box-shadow`；数组表示多层阴影，按顺序拼接。
- 键名统一 camelCase（`primaryHover`），转换时自动转 kebab-case。以 `$` 开头的键是元信息（`$meta`），不生成变量。

## 判断标准

- 一个颜色如果在 token 里找不到名字，说明它不该出现在样式里，回头补 token 或者删掉这个值。
- 间距出现非 4 的倍数，优先怀疑布局逻辑有问题，而不是网格不够细。
- 组件状态矩阵里如果 `loading` 和 `disabled` 长得一样，用户会分不清"在等我"还是"不让我点"。
- 动效时长超过 400ms 的交互，先问它是否真的需要动画。

## 不要做的事

- 不要产出一份只有形容词的规范（"年轻、活力、有温度"），那种文档没人会打开第二次。
- 不要把品牌色、语义色、中性色混在一个扁平列表里，扩色时必然冲突。
- 不要在文档里复制粘贴 token 的数值。文档引用变量名，数值只在 `tokens.json` 出现一次。
- 不要给纯后端服务或 CLI 工具做设计系统，没有界面就没有可复用的视觉决策。
