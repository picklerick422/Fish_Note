# 雾蓝极简 · Mist Blue — 主题配色体系

> 来源项目：Fish_note（鱼记）
> 风格定位：克制、专业、柔和，以雾蓝灰色系为基础，营造安静专注的知识管理氛围
> 适用框架：CSS 自定义属性（Design Tokens）+ Tailwind CSS + shadcn/ui

---

## 一、设计架构

采用 **CSS 自定义属性 + Tailwind 语义映射** 的三层结构：

```
Layer 1  CSS Variables (:root / .dark)     ← 原始色值定义，浅暗两套完整色值
Layer 2  Tailwind 语义映射 (tailwind.config) ← 将变量映射为语义化类名
Layer 3  组件消费                             ← className 直接使用
```

深浅切换采用 `class` 策略（`<html class="dark">`），切换时附带 **200ms `cubic-bezier(.4,0,.2,1)`** 全局过渡动画。

---

## 二、品牌色 — Mist Blue（雾蓝）

| Token | 浅色模式 | 暗色模式 | 用途 |
|---|---|---|---|
| `--brand-50` | `#F0F4FA` | `#1A2330` | 最浅底色（标签、行内代码背景） |
| `--brand-100` | `#E1EAF4` | `#223046` | 选中态、悬浮背景 |
| `--brand-200` | `#C3D3E8` | `#2F4A73` | 次级边框 |
| `--brand-300` | `#8FB0D8` | `#4A6FA5` | 禁用态填充 |
| `--brand-400` | `#7DA2D4` | `#7DA2D4` | 悬停态、引用块左边框 |
| **`--brand-500`** 🔑 | **`#4A6FA5`** | `#7DA2D4` | **主品牌色（按钮、链接、焦点环）** |
| `--brand-600` | `#3D5D8C` | `#9FBBE0` | 悬停加深、链接文字色 |
| `--brand-700` | `#2F4A73` | `#C3D3E8` | 最深品牌色（强调文字） |

---

## 三、中性色 — Ink（墨色文字系）

| Token | 浅色 | 暗色 | 用途 |
|---|---|---|---|
| `--ink-900` | `#1D2939` | `#E4E7EC` | 标题、主要文字 |
| `--ink-700` | `#344054` | `#C0C7D1` | 正文文字 |
| `--ink-500` | `#667085` | `#98A2B3` | 辅助文字、muted 态 |
| `--ink-400` | `#98A2B3` | `#667085` | 占位符、禁用文字 |
| `--ink-300` | `#D0D5DD` | `#475467` | 最浅文字、装饰线 |

---

## 四、背景与表面色

| Token | 浅色 | 暗色 | 用途 |
|---|---|---|---|
| `--bg-base` | `#F5F6F8` | `#101418` | 页面根背景 |
| `--bg-subtle` | `#FAFBFC` | `#161B21` | 次级背景（表头、斑马纹） |
| `--surface` | `#FFFFFF` | `#1B212A` | 卡片、弹窗、面板背景 |
| `--border` | `#E4E7EC` | `#232A34` | 默认边框 |
| `--border-strong` | `#D0D5DD` | `#344054` | 输入框边框、聚焦态边框 |
| `--code-bg` | `#F2F4F7` | `#161B21` | 代码块背景 |

---

## 五、AI 功能色 — Wisteria（紫藤）

> 使用紫藤色系与雾蓝品牌色形成视觉分层，明确区分 AI 功能与常规功能。

| Token | 浅色 | 暗色 | 用途 |
|---|---|---|---|
| `--ai-50` | `#F4F1FE` | `#221D33` | AI 区域背景 |
| `--ai-100` | `#E9E3FD` | `#2D2647` | AI 悬浮态 |
| `--ai-400` | `#A78BFA` | `#A78BFA` | AI 次级色 |
| **`--ai-500`** 🔑 | **`#8B5CF6`** | `#A78BFA` | **AI 主色（按钮、指示灯）** |
| `--ai-600` | `#7C3AED` | `#BFA5FC` | AI 加深色 |
| AI 渐变 | `linear-gradient(135deg, #A78BFA 0%, #8B5CF6 45%, #6366F1 100%)` | 同左 | AI 按钮 / 卡片渐变 |

---

## 六、语义功能色

| Token | 浅色 | 暗色 | 含义 |
|---|---|---|---|
| `--amber` | `#F59E0B` | `#FBBF24` | 警告色 |
| `--amber-soft` | `#FEF3C7` | `#3A2E12` | 警告背景 |
| `--red` | `#EF4444` | `#F87171` | 错误 / 危险 |
| `--red-soft` | `#FEF2F2` | `#3B1D1D` | 错误背景 |
| `--blue` | `#4A6FA5` | `#7DA2D4` | 信息色 |
| `--blue-soft` | `#F0F4FA` | `#1A2330` | 信息背景 |

---

## 七、热力图色阶（Heatmap）

> 5 级渐变色阶，从浅灰到深蓝，与品牌色系保持一致。

| Token | 浅色 | 暗色 | 热度 |
|---|---|---|---|
| `--heat-0` | `#E4E7EC` | `#232A34` | 无活动 |
| `--heat-1` | `#C3D3E8` | `#2F4A73` | 低 |
| `--heat-2` | `#8FB0D8` | `#3D5D8C` | 中 |
| `--heat-3` | `#4A6FA5` | `#4A6FA5` | 高 |
| `--heat-4` | `#2F4A73` | `#7DA2D4` | 极高 |

---

## 八、阴影

| Token | 浅色 | 暗色 |
|---|---|---|
| `--shadow-card` | `0 1px 2px rgba(16, 24, 40, .05)` | `0 1px 2px rgba(0, 0, 0, .07)` |
| `--shadow-hover` | `0 8px 24px -8px rgba(16, 24, 40, .12)` | `0 8px 24px -8px rgba(0, 0, 0, .19)` |
| `--shadow-pop` | `0 16px 48px -12px rgba(16, 24, 40, .18)` | `0 16px 48px -12px rgba(0, 0, 0, .29)` |
| `--shadow-ai` | `0 0 0 1px rgba(139, 92, 246, .22), 0 8px 32px -8px rgba(139, 92, 246, .30)` | 同左 × 1.6 倍透明度 |

> 暗色阴影透明度为浅色的 **1.6 倍**，以补偿暗色背景下阴影感知度降低的问题。

---

## 九、圆角体系

单一标尺，全部使用 Tailwind 标准类名。

| 类名 | 值 | 用途 |
|---|---|---|
| `rounded-xs` | `6px` | 极小元素 |
| `rounded-sm` | `8px` | 小元素、输入框、图标按钮 |
| `rounded-md` | `12px` | 中等元素、按钮 |
| `rounded-lg` | `16px` | 卡片 |
| `rounded-xl` | `20px` | 弹窗、大卡片 |
| `rounded-2xl` | `24px` | 超大容器 |
| `rounded-full` | `9999px` | 胶囊 / 头像 |

> ⚠️ 历史坑：早期并存 `r-sm/r-md/r-lg/r-xl` 一套平行键。`rounded-r-md` 会同时命中
> 自定义键 `r-md` 与 Tailwind 内置的 `rounded-r-{size}`（仅右侧圆角），内置规则在产出
> CSS 中排在后面从而覆盖右侧，造成左右不对称（`rounded-r-lg` 实为左 16px / 右 12px）。
> 该套键名已移除，**不要再新增以侧向前缀（t/r/b/l/s/e/tl/tr/br/bl…）开头的圆角键**。

---

## 十、滚动条

| Token | 浅色 | 暗色 |
|---|---|---|
| `--scrollbar-thumb` | `#D0D5DD` | `#344054` |
| `--scrollbar-thumb-hover` | `#98A2B3` | `#475467` |

滚动条宽度 `6px`，轨道透明，thumb 圆角 `999px`。

---

## 十一、核心设计规则

1. **主色 `#4A6FA5`**：按钮、链接、选中态、焦点环（`outline: 2px solid var(--brand-500)`）
2. **AI 独立色 `#8B5CF6`**：紫藤色与雾蓝形成视觉分层，AI 功能有专属渐变、阴影和焦点环（`.focus-ai:focus-visible`）
3. **阴影克制**：卡片阴影极轻（5%~7% 透明度），悬浮/弹窗时才明显加深
4. **暗色背景深至 `#101418`**：比纯黑更舒适，品牌色在暗色下整体提亮一档以保持对比度
5. **`::selection`**：选中文本背景 `var(--brand-100)`，文字 `var(--ink-900)`
6. **字号基准**：正文 `14px / 22px`，标题 `h1: 22px → h4: 15px`

### 字号标尺（tailwind.config.js `fontSize`）

界面文本一律走标尺类名，不再写 `text-[13px]` 这类任意值。标尺只定义 font-size，
行高交给 `leading-*`，避免覆盖既有排版。

| 类名 | 值 | 用途 |
|---|---|---|
| `text-2xs` | `10px` | 角标、超小说明 |
| `text-xs` | `11px` | 快捷键、次级标签 |
| `text-sm` | `12px` | 辅助文案、表单标签 |
| `text-body` | `13px` | 界面正文（最常用） |
| `text-md` | `14px` | 长文正文 |
| `text-lg` | `15px` | 强调正文 / h4 |
| `text-xl` | `16px` | 小标题 |
| `text-2xl` | `18px` | 区块标题 |
| `text-3xl` | `20px` | 页面标题 |
| `text-4xl` | `24px` | 大标题 |
| `text-5xl` / `6xl` / `7xl` | `28 / 32 / 36px` | 展示标题、指标数字 |

> 正文键叫 `body` 而非 `base`：色板里已有 `base`（`var(--bg-base)`），
> 若字号也叫 `base`，`text-base` 会同时产出 font-size 与 color 两条规则。
> 展示型一次性字号（17 / 22 / 26 / 56px，共 7 处）保留任意值写法，不入标尺。

---

## 十二、完整 CSS 变量模板

可直接复制到任意项目中使用：

```css
:root {
  /* === 背景与表面 === */
  --bg-base: #F5F6F8;
  --bg-subtle: #FAFBFC;
  --surface: #FFFFFF;
  --border: #E4E7EC;
  --border-strong: #D0D5DD;

  /* === 墨色文字 === */
  --ink-900: #1D2939;
  --ink-700: #344054;
  --ink-500: #667085;
  --ink-400: #98A2B3;
  --ink-300: #D0D5DD;

  /* === 雾蓝品牌 === */
  --brand-50: #F0F4FA;
  --brand-100: #E1EAF4;
  --brand-200: #C3D3E8;
  --brand-300: #8FB0D8;
  --brand-400: #7DA2D4;
  --brand-500: #4A6FA5;   /* 主色 */
  --brand-600: #3D5D8C;
  --brand-700: #2F4A73;

  /* === AI 紫藤 === */
  --ai-50: #F4F1FE;
  --ai-100: #E9E3FD;
  --ai-400: #A78BFA;
  --ai-500: #8B5CF6;      /* AI 主色 */
  --ai-600: #7C3AED;

  /* === 热力图 === */
  --heat-0: #E4E7EC;
  --heat-1: #C3D3E8;
  --heat-2: #8FB0D8;
  --heat-3: #4A6FA5;
  --heat-4: #2F4A73;

  /* === 语义功能色 === */
  --amber: #F59E0B;
  --amber-soft: #FEF3C7;
  --red: #EF4444;
  --red-soft: #FEF2F2;
  --blue: #4A6FA5;
  --blue-soft: #F0F4FA;

  /* === 阴影 === */
  --shadow-card: 0 1px 2px rgba(16, 24, 40, .05);
  --shadow-hover: 0 8px 24px -8px rgba(16, 24, 40, .12);
  --shadow-pop: 0 16px 48px -12px rgba(16, 24, 40, .18);
  --shadow-ai: 0 0 0 1px rgba(139, 92, 246, .22), 0 8px 32px -8px rgba(139, 92, 246, .30);

  /* === 圆角 === */
  --radius: 12px;

  /* === 代码 & 滚动条 === */
  --code-bg: #F2F4F7;
  --scrollbar-thumb: #D0D5DD;
  --scrollbar-thumb-hover: #98A2B3;
}

.dark {
  /* === 背景与表面 === */
  --bg-base: #101418;
  --bg-subtle: #161B21;
  --surface: #1B212A;
  --border: #232A34;
  --border-strong: #344054;

  /* === 墨色文字 === */
  --ink-900: #E4E7EC;
  --ink-700: #C0C7D1;
  --ink-500: #98A2B3;
  --ink-400: #667085;
  --ink-300: #475467;

  /* === 雾蓝品牌 === */
  --brand-50: #1A2330;
  --brand-100: #223046;
  --brand-200: #2F4A73;
  --brand-300: #4A6FA5;
  --brand-400: #7DA2D4;
  --brand-500: #7DA2D4;   /* 暗色主色提亮 */
  --brand-600: #9FBBE0;
  --brand-700: #C3D3E8;

  /* === AI 紫藤 === */
  --ai-50: #221D33;
  --ai-100: #2D2647;
  --ai-400: #A78BFA;
  --ai-500: #A78BFA;      /* 暗色 AI 主色提亮 */
  --ai-600: #BFA5FC;

  /* === 热力图 === */
  --heat-0: #232A34;
  --heat-1: #2F4A73;
  --heat-2: #3D5D8C;
  --heat-3: #4A6FA5;
  --heat-4: #7DA2D4;

  /* === 语义功能色 === */
  --amber: #FBBF24;
  --amber-soft: #3A2E12;
  --red: #F87171;
  --red-soft: #3B1D1D;
  --blue: #7DA2D4;
  --blue-soft: #1A2330;

  /* === 阴影 === */
  --shadow-card: 0 1px 2px rgba(0, 0, 0, .07);
  --shadow-hover: 0 8px 24px -8px rgba(0, 0, 0, .19);
  --shadow-pop: 0 16px 48px -12px rgba(0, 0, 0, .29);
  --shadow-ai: 0 0 0 1px rgba(167, 139, 250, .35), 0 8px 32px -8px rgba(139, 92, 246, .48);

  /* === 代码 & 滚动条 === */
  --code-bg: #161B21;
  --scrollbar-thumb: #344054;
  --scrollbar-thumb-hover: #475467;
}
```

---

## 十三、shadcn/ui 语义映射

如果使用 shadcn/ui，以下是 Design Tokens 到 shadcn 语义色的对应关系：

| shadcn Token | 映射到 CSS 变量 | 说明 |
|---|---|---|
| `background` | `--bg-base` | 页面底色 |
| `foreground` | `--ink-900` | 前景文字 |
| `primary` | `--brand-500` | 品牌主色 |
| `primary-foreground` | `#FFFFFF` | 品牌色上的文字 |
| `secondary` | `--bg-subtle` | 次级背景 |
| `muted` | `--bg-subtle` + `--ink-500` | 弱化区域 |
| `accent` | `--brand-50` + `--brand-700` | 强调区域 |
| `destructive` | `--red` | 破坏性操作 |
| `border` | `--border` | 边框 |
| `input` | `--border-strong` | 输入框边框 |
| `ring` | `--brand-500` | 焦点环 |
| `card` / `popover` | `--surface` | 浮动表面 |

---

## 十四、文件来源

| 文件 | 说明 |
|---|---|
| `app/src/index.css` | 核心配色定义 — 所有 CSS 自定义属性（浅色 + 暗色） |
| `app/tailwind.config.js` | Tailwind 颜色扩展配置 |
| `app/src/components/ThemeRipple.tsx` | 主题切换涟漪动画（使用 `--brand-400`） |
| `harmony/entry/src/main/resources/base/element/color.json` | 原生端浅色颜色资源 |
| `harmony/entry/src/main/resources/dark/element/color.json` | 原生端暗色颜色资源 |

---

## 十五、风格衍生指南

要将此系列应用到其他项目，推荐按以下步骤操作：

1. **复制 CSS 变量模板**（第十二节）到新项目的全局样式文件
2. **保留品牌色结构**，只需替换 `--brand-*` 系列色值即可变换主题色
3. **保留 AI 色结构**（或根据项目需要替换为其他辅助色系）
4. **语义色和中性色保持不动**，它们构成了"雾蓝极简"的基调氛围
5. 如果使用 Tailwind，按第十三节映射到 shadcn 语义 Token

### 快速换肤示例

```css
/* 将雾蓝换成松石绿 */
:root {
  --brand-500: #0D9488;   /* teal-600 */
  --brand-600: #0F766E;
  --brand-700: #115E59;
  /* ... 其余色阶按 HSL 明度递减推算 */
}
```

保持所有中性色（`--bg-*`、`--ink-*`、`--border-*`）不变，即可在维持相同"极简克制"基调的前提下，获得全新的品牌配色变体。
