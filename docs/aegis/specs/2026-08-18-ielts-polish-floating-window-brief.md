# Spec Brief：雅思模式「AI 完善英语表达」悬浮小窗

Date: `2026-08-18`
Status: `approved-by-user (grilling session + design sections)` — 待实现
Kind: `spec-brief`（medium 复杂度：AIProvider 契约扩展 + 跨模块全局浮层 + 持久化增量）

## 1. 背景与目标

雅思模式下用户高频需要"随手润色一句英语表达"。现状：润色能力只有整篇写作批改（`correctWriting`），没有轻量句子润色入口；雅思模式开关虽全局持久化，但顶栏（全局 PageHeader）没有任何全局入口。本功能提供：全局顶栏按钮唤起一个可拖动、常驻最上层的悬浮小窗，输入英文段落 → 自动分析给出多个优化方向 → 选择方向后 AI 整段润色 + 可折叠中文点评 + 复制整段。

UI 参考：首页今日计划栏目的 AI 完善弹窗（`app/src/pages/home/TodayPlanRefinePopover.tsx`）。

## 2. 交互契约（Grilling Session 逐项拍板）

| # | 决策 | 结论 |
| --- | --- | --- |
| Q1 | 交互模型 | 对话式（复用今日计划弹窗骨架）+ 打字中自动生成方向 chip |
| Q2 | chip 触发 | 防抖 800ms 且文本 ≥8 字符后自动分析；输入变化取消在途请求；提供「重新分析」手动兜底 |
| Q2b | chip 内容 | AI 动态生成 3~4 个方向标签（中文 2~6 字，如：更学术/更地道/更简洁），前端去重限幅；不固定选项 |
| Q3 | 输入范围 | textarea 多行段落（1~N 句）；AI 返回**整段**润色 |
| Q4 | 复制 | 每条 AI 回复带「复制整段」按钮（复制整段润色文本） |
| Q5 | 点评 | 回复 = 润色整段 + 可折叠中文点评（≤3 条，仅针对实际改动点；默认收起，chevron 展开） |
| Q6 | 持久化 | 小窗打开状态 + 位置持久化（`sg-ui`）；**对话关窗即清**，不持久化 |
| Q7 | 交互记录 | 每次实际润色记录 `ielts_polish` 到交互历史（History 页加过滤标签）；防抖分析不记录 |
| Q8 | chip 点击 | 点即发送（chip 文本即方向指令），不先填入输入框 |
| Q9 | 改写自由度 | 中等：允许句式重组/拆长句/换连接词/词汇升级；**保留原意与全部信息点，禁止添加原文没有的事实** |
| — | 删除项 | 不带「联网搜索」开关（润色场景无用）；「应用」按钮语义不适用 → 用「复制」；不做逐句 diff 清单；不做最小化/折叠 |

## 3. 架构决策（方案 1，用户已选）

1. **挂载**：新组件 `app/src/components/IELTSPolishWindow.tsx` 挂到 `Layout.tsx`（`NotePreviewLayer` 之后）；顶栏按钮在 header actions 区、`ImportProgressPill` 旁条件渲染（仅 `ieltsEnabled`，所有页面可见）。渲染条件 `ieltsEnabled && polishOpen`；雅思模式关闭 → 窗口消失（不写回 `polishOpen`）。
2. **持久化**：扩展 `useUIStore`（`sg-ui`）——`polishOpen: boolean`、`polishPos: {x,y} | null`（null = 默认右上角）+ setter × 2。zustand persist 合并旧态，向后兼容，**不 bump `migrate.ts` `DATA_VERSION`**。
3. **AI 契约**：`AIProvider` 扩展两个方法（下节），openai + mock 双实现（项目硬约定）。
4. **记录**：`InteractionCategory` 加 `'ielts_polish'`；`History.tsx` `CATEGORY_OPTIONS` 加一项（lucide `Wand2`，label「润色」）。

## 4. AI 契约（`app/src/ai/provider.ts` + `types/index.ts`）

```ts
/** 方向建议（防抖自动分析专用，token 最省） */
interface SuggestPolishDirectionsInput { text: string }
interface SuggestPolishDirectionsResult { directions: string[] } // 3~4 个中文标签

/** 润色（点 chip / 自定义指令时调用；多轮上下文） */
interface PolishTextInput {
  text: string              // 会话 subject：待润色的英文段落（会话内固定）
  instruction: string       // 方向标签或自由输入指令
  history: AIChatMessage[]  // 前序轮次（不含本轮；首轮 []）
}
interface PolishTextResult {
  polishedText: string      // 润色后的整段英文
  comment?: string          // 中文点评，≤3 条、只针对实际改动点，可省略
}
```

方法签名：`suggestPolishDirections(input, opts?): Promise<SuggestPolishDirectionsResult>` 与 `polishText(input, opts?): Promise<PolishTextResult>`（均透传 `StreamOptions`；UI 首版不逐字流式展示）。

**openai 实现**（沿用 `refinePlanItem` 的 JSON 代码块解析模式）：
- `suggestPolishDirections`：system prompt“IELTS 表达教练；给 3~4 个最贴合本段落的优化方向（中文 2~6 字），去重、不得同义重复；段落过短/不值得润色返回空数组”→ 解析 ```` ```polish-dir {directions:[...]} ``` ````，失败静默返回空数组（前端隐藏 chip）。
- `polishText`：system prompt 含三条硬规则——①保留原意与全部信息点、禁止添加原文没有的事实结论；②中等改写自由度；③若 `useIELTSStore.targetScore` 有值则注入（词汇升级指向目标分水平）→ 解析 ```` ```polish-text {polishedText, comment} ``` ````；解析失败抛错（前端 toast）。

**mock 实现**：
- `suggestPolishDirections`：关键词规则（含 very/really/in fact → 更简洁；get/do/make/thing → 更地道；段落含 >25 词长句 → 拆长句；无明显学术词 → 更学术）；不足 8 字符返回空数组。
- `polishText`：方向驱动的规则替换（very→remarkably、but→however、in order to→to、缩写展开等），comment 模板生成一句；保证离线全流程可演示。

## 5. 组件结构与 UI 细节

```
fixed z-[200] w-[420px] max-h-[70dvh] rounded-lg border border-line bg-surface shadow-lg
├─ 头部（拖动把手）：Sparkles + 「AI 润色」 + 关闭 X（Escape 也可关闭）
├─ 消息区（滚动，空态显示「输入英文段落，小鱼会给出优化方向」）
│    user 气泡：首轮「[方向：更学术]」标签 + 原文段落；后续轮 = 指令文本
│    AI 气泡：润色整段（whitespace-pre-wrap）+ 可折叠点评（chevron 展开）
│            + 底部操作行 [复制整段] [放弃]（放弃 = 删除该条 AI 气泡）
├─ chip 区（首轮、文本 ≥8 字符时）：3~4 个方向 chip + 「重新分析」；分析中显示「分析中…」
└─ 输入区：textarea（Enter 发送 / Shift+Enter 换行）+ 发送按钮；
     aiReady=false 时显示「配置 AI 供应商后可用（设置 → AI 供应商）」
```

- **拖动**：header `onPointerDown` + `setPointerCapture`；拖动实时写 `polishPos`；结束 + `window resize` 时钳制视口内（各边距 ≥ 16px）。
- **会话模型**：subject 由首轮发送确定（点 chip → `[方向] + 段落`；无 chip 直接 Enter → 默认指令「整体润色，保持原意」）；后续轮 textarea 为指令输入，`polishText(subject, 指令, history)`，history 由前序消息转 `AIChatMessage[]`（AI 回复附带结果摘要取 polishedText 前 100 字）。关闭窗口清空全部本地状态；不做「新句子」按钮（关窗重开即新会话）。
- **记录**：仅润色轮次 `record('ielts_polish', `${subject}\n方向：${instruction}`, polishPromise)`，输出存 `{direction, polishedText, comment}` JSON。

## 6. 错误处理与边界

| 场景 | 处理 |
| --- | --- |
| 防抖分析失败/超时 | 静默隐藏 chip，保留「重新分析」兜底（对齐今日计划弹窗的静默降级） |
| 润色失败 | `notify.error(err.message)`；进行中禁发、防重复提交 |
| 关闭窗口 / 雅思模式关闭 | unmount effect abort 在途请求 |
| 段落 >500 词 | 分析/发送前拦截：「段落过长，请精简到 500 词以内」，不发起调用 |
| 复制 | `copyText(polishedText)` + `notify.success('已复制整段')`；失败走 `COPY_FAIL_HINT` |
| aiReady=false | 顶栏按钮与窗口仍可用，输入区显示配置提示，不触发分析（mock 计为 ready，沿用 `useAIReady` 语义） |
| 移出视口 | 拖动 + resize 双钳制 |
| AI 回复解析失败 | 抛错 → toast；不落记录 |

## 7. 兼容性边界

- `sg-ui` 纯增量字段；`InteractionCategory` 联合类型加成员；**不改** `migrate.ts`、不动历史数据、不改既有 `AIProvider` 方法签名。
- 窗口 `z-[200]`（= `NotePreviewLayer` 同级且 DOM 顺序靠后；高于 CommandPalette 90 / 移动端兜底 100）。
- `harmony/` 壳侧零改动。
- ADR 信号记录：`AIProvider` 接口扩展为向后兼容的加法契约（只增不改既有签名），项目暂无 ADR 设施；如需固化为架构记忆，后续以独立 ADR 记录，本 spec 不承担该角色。

## 8. 验收标准

1. mock + openai 双实现下：首轮输入 → 防抖出 chip → 点 chip → 整段润色 + 可折叠点评（默认收起）→ 复制整段，全流程可用；无 chip 直接发送走默认「整体润色」。
2. 顶栏「润色」按钮仅雅思模式开启时出现，且所有页面可见；点击开/关小窗。
3. 小窗可拖动，刷新后位置与打开状态恢复；关窗再开对话为空；关闭窗口/关雅思模式中断在途请求。
4. History 页出现 `ielts_polish` 记录，可按「润色」类型过滤；防抖分析不产生记录。
5. `npm run build && npm run lint` 通过；雅思模式关闭时窗口消失。

## 9. 非目标（明确不做）

- 逐句 diff / 改动高亮清单（默认纯文本整段，后续按需升级）
- 润色对话历史持久化、「新句子」按钮、方向 chip 自定义编辑
- 系统级悬浮窗（鸿蒙壳外）、最小化/折叠窗口
- 联网搜索、多轮跨会话上下文

## 10. 影响面清单

| 文件 | 变更 |
| --- | --- |
| `app/src/components/IELTSPolishWindow.tsx` | 新增：悬浮小窗组件 |
| `app/src/components/Layout.tsx` | 顶栏按钮 + 窗口挂载 |
| `app/src/store/useUIStore.ts` | 扩展 `polishOpen` / `polishPos` + setter |
| `app/src/ai/provider.ts` | 接口 + 输入输出类型 |
| `app/src/types/index.ts` | `InteractionCategory` + 'ielts_polish'；(AI 输入输出类型随 provider.ts 或本文件，跟随现有惯例) |
| `app/src/ai/openaiProvider.ts` | 双方法实现 |
| `app/src/ai/mockEngine.ts` | 双方法实现 |
| `app/src/pages/History.tsx` | `CATEGORY_OPTIONS` 加「润色」 |

验证：`npm run build && npm run lint` + 手动全流程（mock 优先）+ 后续 `bash scripts/sync-webapp.sh` 同步鸿蒙壳（Web 端改动完成后执行）。
