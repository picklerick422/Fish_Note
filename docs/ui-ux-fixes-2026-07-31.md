# UI / UX 缺陷修复清单（2026-07-31）

覆盖评审提出的 24 项问题（U1–U10 视觉、X1–X14 体验），另含修复过程中实证发现的 2 项高危缺陷。

> **验证方式说明**：本机 `app/node_modules` 是一个失效的符号链接（属主 `file_manager`，
> 不可读），`tsc` / `vite build` / `npx` 均无法执行，`git` 也未安装。因此采用
> **静态验证 + 构建产物实证**：
> 1. 用导入图解析器全量检查本地 `import`（0 处断裂）；
> 2. 用已发布的构建产物 `harmony/.../assets/index-BaeXWOif.css` 反查类名实际产出的 CSS，
>    实证了 U1 与色板类两个缺陷（详见下文）；
> 3. `node --check` 校验 `tailwind.config.js` 语法；
> 4. 正则残留扫描确认旧写法归零。

---

## 一、高危：两处「类名撞名」缺陷（构建产物实证）

### U1 双圆角标尺 —— 实际后果比评审描述严重

`tailwind.config.js` 中并存两套：shadcn 的 `xs/sm/md/lg/xl`（由 `--radius` 推导）
与设计稿的 `r-sm/r-md/r-lg/r-xl/r-pill`。问题在于 **`rounded-r-md` 会同时命中**
自定义键 `r-md` 和 Tailwind 内置的 `rounded-r-{size}`（只圆右侧），且内置规则
在产出 CSS 中排在后面，覆盖右侧圆角。从构建产物中提取到的实际规则：

| 类名 | 产出规则 1 | 产出规则 2（后者胜出，覆盖右侧） | 实际渲染 |
|---|---|---|---|
| `rounded-r-md` | `border-radius:12px` | 右侧 `calc(var(--radius) - 2px)` | 左 12 / **右 10** |
| `rounded-r-lg` | `border-radius:16px` | 右侧 `var(--radius)` | 左 16 / **右 12** |
| `rounded-r-xl` | `border-radius:20px` | 右侧 `calc(var(--radius) + 4px)` | 左 20 / **右 16** |
| `rounded-r-sm` | `border-radius:8px` | 右侧 `8px` | 8（巧合相等，无可见缺陷） |
| `rounded-r-pill` | `border-radius:999px` | —（无内置 `pill` 尺寸） | 正常 |

即全站 **147 个元素长期左右圆角不对称**。

**修复**：合并为单一标尺，全部改用标准类名。

- `tailwind.config.js`：`borderRadius` 重写为 `xs:6 / sm:8 / md:12 / lg:16 / xl:20 / 2xl:24`，
  删除 `r-*` 平行键；配置中留下坑位说明注释。
- 全量替换 **371 处 / 66 个文件**：
  `rounded-r-sm→rounded-sm`、`rounded-r-md→rounded-md`、`rounded-r-lg→rounded-lg`、
  `rounded-r-xl→rounded-xl`、`rounded-r-pill→rounded-full`、`rounded-r-2xl→rounded-xl`。
- `components/ui/*`（死代码）中的 `rounded-l-md` 等是**真实的侧向圆角需求**，未动。
- `docs/theme-mist-blue.md` §九 圆角表同步更正，并写入「禁止新增以侧向前缀开头的圆角键」。

### 额外发现：40 处引用了不存在的色板层级

`ink` 只有 900/700/500/400/300，`ai` 只有 50/100/400/500/600，但代码里大量出现
`text-ink-600`（24 处）、`border-ai-200`、`bg-ai-300`、`text-ai-700` 等。
构建产物中这些类**根本没有生成任何 CSS** —— 元素实际是无样式的（颜色回退到继承值）。
另有 `blue-*` / `red-*` / `amber-*` 数字档落到了 Tailwind 原生调色板
（如 `text-blue-600` = `rgb(37 99 235)`），偏离品牌雾蓝 `#4A6FA5`。

**修复**（共 40 处）：

| 原类名 | 修正为 | 处数 |
|---|---|---|
| `ink-600` | `ink-700` | 24 |
| `ink-800` | `ink-900` | 1 |
| `ai-200` / `ai-300` | `ai-400` | 4 |
| `ai-700` | `ai-600` | 1 |
| `red-500` / `red-50` | `red` / `red-soft` | 3 |
| `amber-50` | `amber-soft` | 1 |
| `blue-600/500/400/200/50` | `brand-600/500/500/200/50` | 6 |

---

## 二、UI 视觉（U2–U10）

| 编号 | 问题 | 修复 |
|---|---|---|
| U2 | `Notes.tsx` 用 `-mx-8 -mb-8 w-[calc(100%+64px)]` 硬编码反向出血，与实际 padding 不匹配 | 改为 CSS 变量驱动：`marginInline: calc(var(--gutter-x)*-1)`、`width: calc(100% + var(--gutter-x)*2)`、`height: calc(100dvh - var(--system-btn-height,44px) - var(--gutter-y))` |
| U3 | 导轨宽 `clamp(56px,5vw,80px)`、内容区 `pl-[5vw]`，768–1120px 视口下 `5vw < 56px`，导轨压住内容 | 新增 `--rail-w` / `--gutter-x` / `--gutter-y`，`SidebarRail` 与 `Layout` 同源引用 |
| U4 | Toast 固定浅色，暗色主题下刺眼 | `index.css` 增加 `--toast-bg/fg/border`（明暗两套）；`App.tsx` 的 `<Toaster>` 传 `theme` 并用变量着色 |
| U5 | `EmptyState` 标题 `ink-500`、描述 `ink-400`，对比度不足 | 提升为 `ink-700` / `ink-500` |
| U6 | 遮罩与 tooltip 颜色散落硬编码（`rgba(23,26,23,.32)` 等） | 抽出 `--overlay` / `--tooltip-bg` / `--tooltip-fg`，替换 `controls.tsx`、`ConfirmDialog`、`ReportReader`、`SourceDrawer`、`CommandPalette`、`Heatmap`、`GenerateModal` |
| U7 | `ThemePreview` 内联两份 hex 主题色，与真实令牌脱钩 | `index.css` 把浅色令牌抽成 `:root, .theme-light` 双选择器（与 `.dark` 对称）；预览图外层套作用域类，内部一律读 `var(--bg-base)` 等真实令牌。布局类全局变量仍留在 `:root`，避免嵌套作用域遮蔽 ArkWeb 动态注入值 |
| U8 | 591 处字号全是 `text-[Npx]` 任意值，标准标尺零使用 | `tailwind.config.js` 新增 `fontSize` 标尺（`2xs`10 / `xs`11 / `sm`12 / **`body`13** / `md`14 / `lg`15 / `xl`16 / `2xl`18 / `3xl`20 / `4xl`24 / `5xl`28 / `6xl`32 / `7xl`36），迁移 **584 处 / 69 个文件**。<br>刻意只定义 font-size 不带 line-height，保证渲染与原任意值完全一致。<br>正文键取名 `body` 而非 `base`——色板已有 `base`，否则 `text-base` 会同时产出 font-size 和 color（与 U1 同类的撞名陷阱）。<br>展示型一次性字号 17/22/26/56px（共 7 处）保留任意值，不入标尺 |
| U9 | 激活指示条 `-left-[13px] lg:-left-[17px]` 写死，与 `--rail-w` 无关 | 改为 `left: calc((var(--rail-w) - 2.75rem) / -2)`，随导轨宽度自适应 |
| U10 | 重复 / 未使用组件 | 见下节死代码清理 |

---

## 三、UX 体验（X1–X14）

| 编号 | 问题 | 修复 |
|---|---|---|
| X1 | 主题状态双源：`SidebarRail` 与 `PreferencesSection` 各自 `useState` + `useEffect` 同步，互相覆盖导致闪烁 | `localPrefs.ts` 重写为「模块级缓存 + 监听器」模型，新增 `saveLocalPrefs` / `onLocalPrefsChange` / `useLocalPrefsValue`（`useSyncExternalStore`）；`App.tsx` 统一注册 system 主题监听，两个组件的本地副本全部移除 |
| X2 | 快速切换便签时，上一篇的草稿会 flush 进新便签 | `EditorPane` 新增 `loadedId` ref 守卫，flush 后重置 `dirty` 并按新 `noteId` 重建 `latest.current` |
| X3 | 直接调 `navigator.clipboard`，非安全上下文下抛异常且无提示 | 新增 `lib/clipboard.ts`（三级降级：`writeText` → 离屏 textarea + `execCommand` → 返回 false，保留原选区，绝不抛出）；`ReportCard`、`AssistantMessage`、`History` 全部改用并给出失败提示 |
| X4 | 路由懒加载无 fallback，切页白屏 | 新增 `shared/RouteFallback.tsx`（180ms 延迟出现，`role="status" aria-live="polite"`）；`App.tsx` 与 `Layout.tsx` 各包一层 `<Suspense>` |
| X5 | `StreamingText` 每来一个 token 就重建定时器，打字机忽快忽慢 | 改用 `targetRef` + 递归 `setTimeout`，`caughtUp`/`startedRef` 守卫，token 到达不再重置节奏 |
| X6 | 流式生成时每 token 全量重解析 Markdown，主线程卡顿 | `GenerateModal` 增加 `useThrottled`（≈8fps）；`stage==='done'` 时才用未节流的完整文本 |
| X7 | `History` 靠 `interactions.some(r => r.id === ...)` 反推记录归属，两库 id 相同即误删 | 合并列表时写入显式 `source: 'interaction' \| 'daily'`，删除 / 重编辑均按 `source` 分派 |
| X8 | 报告生成失败后停在「生成中」，已生成内容丢失 | 新增 `error` 状态：保留已流式内容、显示 `AlertCircle` 错误条、按钮变「重试生成」 |
| X9 | 设置页锚点跳转触发两次滚动，视觉抖动 | `selfNavRef` 标记自身 hash 跳转，`useEffect([location.hash])` 跳过重复滚动；导航按钮补 `aria-current` |
| X10 | 键盘可达性不足 | 设置项补 `aria-label`；头像按钮加 `aria-label` + `onFocus/onBlur`（键盘也能唤出用户卡）；`G` 快捷键序列补 `,`→设置、`y`→历史 |
| X11 | 死代码 `useIsMobile` | 见下节 |
| X12 | 手写弹窗无焦点陷阱，Tab 会跑到背景内容 | 新增 `hooks/useFocusTrap.ts`（Tab 循环、打开时聚焦首元素、关闭时归还焦点）；接入 `GenerateModal` |
| X13 | 死代码 `Memory.tsx` / `toggleTheme` | 见下节 |
| X14 | 保存状态永远显示「已保存 · 刚刚」 | 改为 `已保存 · {relTime(note.updatedAt)}` |

---

## 四、死代码清理（U10 / X11 / X13）

用「从 `main.tsx` 出发的导入图可达性分析」确认（169 个模块，122 个可达）。
删除的文件**移动到 `.workbuddy/removed-2026-07-31/` 备份**，未硬删除。

| 文件 | 依据 |
|---|---|
| `pages/Memory.tsx` | 无路由指向（`/memory` 已重定向到 `/fish-assistant`）。**注意**：其子目录 `pages/memory/*` 仍被 `pages/fish-assistant/index.tsx` 使用，只删了这一个文件 |
| `hooks/use-mobile.ts` + `components/ui/sidebar.tsx` | 唯一引用者互为对方，整体不可达 |
| `components/ui/{kbd,empty,progress,sonner,spinner}.tsx` | 与 `components/shared/` 下的实际实现重复；入边为 0 |
| `store/useSettingsStore.ts` 的 `toggleTheme` | 接口声明 + 实现均无调用方，已删除（主题意图由 `localPrefs.themeMode` 表达） |

**保留**：`CountUp` 与 `RollingNumber` 看似重复，实际分别被不同页面使用，均未删除。
其余 39 个未使用的 `components/ui/*` 是 shadcn 脚手架，彼此有交叉依赖，
本次未动（删除需保证依赖闭包一致，否则 `tsc` 会报错）。

---

## 五、新增文件

| 文件 | 用途 |
|---|---|
| `src/lib/clipboard.ts` | 剪贴板三级降级封装（X3） |
| `src/components/shared/RouteFallback.tsx` | 路由懒加载占位（X4） |
| `src/hooks/useFocusTrap.ts` | 弹窗焦点陷阱（X12） |

## 六、遗留事项

1. **未执行类型检查 / 构建**：`node_modules` 不可用。恢复依赖后请务必跑一次
   `npx tsc --noEmit && npx vite build`，重点确认字号 / 圆角标尺替换后无残留类名。
2. **`--radius` 变量已失去作用**：`index.css` 仍定义 `--radius: 12px`，但
   `tailwind.config.js` 的 `borderRadius` 不再引用它。仅 `components/ui/*`（死代码）间接相关，可择机移除。
3. **`components/ui/*` 剩余 39 个未使用文件**：建议后续按依赖闭包整体清理，或改为按需 `shadcn add`。
