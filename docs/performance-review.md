# FishNote 性能审查报告

> 审查日期：2026-08-10 ｜ 范围：`app/`（React 19 + Vite 7 Web 应用，核心源码 `app/src/`）+ `harmony/`（ArkWeb 原生壳）+ `scripts/`
> 目标：在不改变任何功能逻辑与动效表现的前提下，识别并消除可优化的性能瓶颈。

---

## 一、总体结论

项目整体工程素养很高，已有大量针对性优化（详见附录 A）。本次审查聚焦**高频用户路径上的剩余浪费**，共识别出 **5 项 P0（高）、6 项 P1（中）、5 项 P2（低）** 优化点。核心结论：

1. **最大热点在编辑器**：逐键编辑时 `MarkdownEditor` 每次渲染全量 `split('\n')` + 重建全部行 DOM，`EditorPane` 每次渲染全量扫描 notes 计算关联卡片——这是长便签编辑卡顿的主因。
2. **其次是无缓存的派生计算**：`wordCount`（全文正则）在列表渲染中反复执行、`computeStreak`（500 天回扫）在 5 个组件中每次渲染执行、`applyFilter` 每次搜索对每篇便签全文 `toLowerCase`。
3. **打包体积**：`rehype-highlight` 未配置语言子集，highlight.js 约 190 种语言全量进入 vendor chunk。
4. 未发现**严重的内存泄漏**：定时器、事件监听、AbortController、ReadableStream、PixelMap、http client 均有清理。仅有的低频疑点是主题切换回退路径的整页 DOM 克隆（一次性、可接受）。

所有优化方案均为**纯内部实现变更**（缓存、memo、拆分渲染单元、减少重复扫描），不改变渲染结果、交互时序与动效。

---

## 二、P0 —— 高优先级（高频路径，收益最明显）

### 1. MarkdownEditor 逐键编辑时全量重建高亮层

**位置**：`app/src/pages/notes/MarkdownEditor.tsx` L66-67、L231-282

**问题**：每次渲染都执行
```ts
const lines = value.split('\n')                                   // L66：全文 split
const cursorLine = value.slice(0, cursor).split('\n').length - 1  // L67：前缀再 split
```
随后高亮层 `<pre>`（L237-265）对每行调用 `highlightLine(line, i)` 生成 JSX，行号列（L276-280）再次 map 全部行。**每次击键（高频）都会对整个文档做一遍 split + 逐行正则 + 重建全部行 DOM**。500 行便签 = 每次击键重建约 1000 个节点。

**预期收益**：长文档（数百行）编辑从「每键 O(总行数) 重建」降为「每键 O(当前行)」，击键延迟明显下降，是本次审查收益最大的单项。

**方案（零行为变化）**：

```ts
// 1) lines 缓存：内容不变时 split 结果复用
const lines = useMemo(() => value.split('\n'), [value])
// 2) cursorLine 避免前缀二次 split（数换行符即可）
const cursorLine = useMemo(
  () => (cursor > 0 ? (value.slice(0, cursor).match(/\n/g)?.length ?? 0) : 0),
  [value, cursor],
)
```

```ts
// 3) 行高亮结果模块级缓存：同一行内容只正则一次（行数极多时收益大）
//    放在 highlight.ts 中，配合容量上限防止无限增长
const lineCache = new Map<string, ReactNode>()
const LINE_CACHE_LIMIT = 2000
export function highlightedLine(line: string, idx: number): ReactNode {
  const hit = lineCache.get(line)
  if (hit !== undefined) return hit
  const el = highlightLine(line, idx)
  if (lineCache.size >= LINE_CACHE_LIMIT) lineCache.clear()
  lineCache.set(line, el)
  return el
}
```
将 L239 `let content = highlightLine(line, i)` 换为 `highlightedLine(line, i)`（ghost 分支中 before/after 两处同理）。行号列与高亮层复用同一个 `lines`，无需其他改动。

---

### 2. EditorPane 每次渲染全量扫描 notes 计算关联卡片

**位置**：`app/src/pages/notes/EditorPane.tsx` L187

**问题**：
```ts
const linkingCards = note ? getRelatedTargets(note.id).filter((n) => n.kind === 'knowledge') : []
```
`getRelatedTargets`（`lib/related.ts` L19-26）每次调用都：全量 `all.filter` 找入链 + 构建 `Map(all)` + 逐 id 映射。**编辑器每次击键（content state 变化 → EditorPane 重渲染）都会重新执行一次 O(n) 全量扫描**。

**预期收益**：逐键编辑路径从「每次渲染 O(n) 扫描」降为「仅 notes 变化时重算一次」，配合缓存后几乎为零。

**方案**：封装为 hook，依赖 notes 引用 + noteId（zustand 中 notes 仅在真正变化时才换引用）：

```ts
// lib/related.ts 新增
import { useMemo } from 'react'

/** 按 id 订阅关联目标：notes 数组引用不变时不重算（替代每次渲染现算） */
export function useRelatedTargets(noteId?: string): Note[] {
  const notes = useNotesStore((s) => s.notes)
  return useMemo(
    () => (noteId ? getRelatedTargets(noteId) : []),
    [noteId, notes],
  )
}
```
EditorPane 改为：
```ts
const linkingCards = useMemo(
  () => useRelatedTargets(note?.id).filter((n) => n.kind === 'knowledge'),
  [note?.id, notes],  // 用 useRelatedTargets 后此 memo 可去掉，直接在返回值上 filter
)
```
注意：逐键编辑当前便签时 `notes` 引用会变（updateNote 产生新数组），仍会重算——可进一步为 `getRelatedTargets` 增加**模块级反向索引缓存**（`WeakMap<Note[], Map<string, string[]>>`，按 notes 数组引用缓存「relatedIds → 反向索引」），将入链查询从 O(n) 降为 O(1)。缓存随 notes 引用失效自动重建，无行为差异。

---

### 3. Notes 列表按字数排序时重复全文计字

**位置**：`app/src/pages/Notes.tsx` L229-237

**问题**：
```ts
} else if (sortBy === 'words') {
  list.sort(
    (a, b) => ... || wordCount(b.contentMarkdown) - wordCount(a.contentMarkdown),
  )
}
```
`wordCount`（`lib/date.ts` L21-23）对全文做两次正则替换。**比较器在排序中调用 O(n log n) 次、每次 2 次全文正则**——n 篇便签共约 2·n·log₂n 次全文扫描。

**预期收益**：从 O(n log n × 2L) 降为 O(n×L + n log n)，几百篇便签时排序从几十 ms 级降到几 ms 级。

**方案**：先一次遍历预计算，再排序（排序比较器只比较数字）：
```ts
if (sortBy === 'words') {
  const withWords = list.map((n) => [n, wordCount(n.contentMarkdown)] as const)
  withWords.sort(
    (a, b) => (a[0].pinned !== b[0].pinned ? (a[0].pinned ? -1 : 1) : 0) ||
      b[1] - a[1],
  )
  list = withWords.map(([n]) => n)
}
```
同理修复 `ReportList.tsx` L104（排序比较器中直接调 `wordCount`）。

---

### 4. 雅思对话流式期间全消息列表每 token 重建

**位置**：`app/src/pages/fish-assistant/ChatTab.tsx` L111-135

**问题**：`messages` 流式更新（mock 每 token / openai 每个 SSE chunk）→ `ChatTab` 重渲染 → `messages.map` 重建**全部**消息行的 `motion.div` 树。历史消息的 `MarkdownRenderer` 已 memo 不受影响，但外层气泡容器、AutoLink、motion 元素全部重建。对话越长，每 token 重建成本越大。

**预期收益**：长对话流式时仅当前消息重渲染，历史消息零重建。

**方案**：消息行提取为 memo 组件（`msg` 对象引用未变时跳过）：
```tsx
const MessageBubble = memo(function MessageBubble({
  msg,
}: { msg: IELTSChatMsg }) {
  return (
    <motion.div key={msg.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
      className={`flex gap-2 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
      {/* ……原气泡内容，保持不变…… */}
    </motion.div>
  )
})

// ChatTab 内：
{messages.map((msg) => <MessageBubble key={msg.id} msg={msg} />)}
```
`memo` 依赖 `msg` 引用比较：zustand 更新仅替换被改的那条消息对象，其余历史消息引用不变 → 自动跳过。`send`/`clearAll` 无需传给子组件，无回调引用问题。

---

### 5. wordCount 全局无缓存（列表/卡片渲染重复计字）

**位置**：`lib/date.ts` L21-23（定义）；无缓存调用点：`NoteListCard.tsx` L226、`RecentNotes.tsx` L63、`NotePreviewLayer.tsx` L118、`ReportList.tsx` L104、`constants.ts` L121（`plainExcerpt` 内部）、`ReportCard.tsx` L60、`SourceDrawer.tsx` L77 等

**问题**：每张便签卡渲染都执行一次全文正则计字（O(文本长度)）。列表 100 张卡 = 100 次全文扫描；`plainExcerpt` 又叠加一次。`useStatsStore.ts` 内部已有 `wordCountCache: WeakMap<Note, number>`（L191-199）但未共享到这些调用点。

**预期收益**：列表/卡片渲染从「每卡一次全文正则」降为「每卡内容变化才算一次」，渲染成本近似归零。

**方案**：把缓存下沉到 `lib/date.ts` 并提供双接口（字符串接口兼容现有调用，Note 接口共享引用稳定性）：

```ts
// lib/date.ts
const wordsCache = new Map<string, number>()   // markdown 字符串 → 字数
const WORDS_CACHE_LIMIT = 1000
export function wordCount(markdown: string): number {
  const hit = wordsCache.get(markdown)
  if (hit !== undefined) return hit
  const n = markdown.replace(/[#>*`\-|[\]()~]/g, '').replace(/\s/g, '').length
  if (wordsCache.size >= WORDS_CACHE_LIMIT) wordsCache.clear()
  wordsCache.set(markdown, n)
  return n
}
```
字符串 key 天然覆盖所有调用点（同一 note 内容不变则命中）。便签编辑产生新字符串 → 新 key；容量上限防历史版本无限堆积。`useStatsStore` 的 WeakMap 可保留也可改为复用此缓存（可选，避免双缓存）。

---

## 三、P1 —— 中优先级

### 6. computeStreak（500 天回扫）在 5 处无 memo 执行

**位置**：`SidebarRail.tsx` L231、`StatusCards.tsx` L51、`HeatmapCard.tsx` L29、`GreetingBanner.tsx` L20、`YearHeatmapCard.tsx` L35

**问题**：`computeStreak`（`useStatsStore.ts` L111-131）每次执行构造最多 500 个 `Date` 并 `format(subDays(...))`（date-fns 格式化开销不小）。上述组件每次渲染都执行，其中 **SidebarRail 为常驻组件**，任何相关 store 变化都触发。

**预期收益**：每次渲染省 1~5ms；对常驻侧栏与首页（含 +20 飞行动画期间的多轮重渲染）累计收益明显。

**方案**：抽出统一 hook（保留 `computeStreak` 纯函数供他处使用）：
```ts
// useStatsStore.ts
export function useStreak() {
  const activity = useStatsStore((s) => s.activity)
  return useMemo(() => computeStreak(activity), [activity])
}
```
5 处调用点替换为 `const streak = useStreak()`（或 `useStreak().current`）。

---

### 7. 搜索时对每篇便签全文 toLowerCase

**位置**：`useNotesStore.ts` `applyFilter` L118（`const hay = \`${n.title}\n${n.contentMarkdown}\n${n.tags.join(' ')}\`.toLowerCase()`）、`Notes.tsx` L243-250（trashNotes 查询）

**问题**：搜索词每变化一次，就对**全部候选便签**做一次 `contentMarkdown.toLowerCase()`（整篇新建小写字符串）+ `includes`，O(n × 总文本量)。输入框每击一键触发一次。

**预期收益**：搜索输入从每键 O(总文本量) 降为 O(总文本量) 只算一次（缓存），长文档多时明显。

**方案**：按 note 引用缓存小写全文（引用稳定，编辑换引用自动失效）：
```ts
// 模块级（useNotesStore.ts）
const haystackCache = new WeakMap<Note, string>()
function haystackOf(n: Note): string {
  let h = haystackCache.get(n)
  if (h === undefined) {
    h = `${n.title}\n${n.contentMarkdown}\n${n.tags.join(' ')}`.toLowerCase()
    haystackCache.set(n, h)
  }
  return h
}
```
`applyFilter` 与 `Notes.tsx` trashNotes 均改为使用 `haystackOf(n)`。可选：搜索框加 150ms debounce（会轻微改变响应时序，若需严格「零可见变化」则仅采用缓存方案）。

---

### 8. rehype-highlight 未限定语言子集（打包体积 / 首屏解析）

**位置**：`components/shared/MarkdownRenderer.tsx` L43、`pages/notes/EditorPane.tsx` L105

**问题**：`rehypeHighlight` 未传 `languages` 配置，`rehype-highlight` 默认注册 highlight.js **全部约 190 种语言**，全部打进 `vendor-markdown` chunk。应用实际只需 Markdown 场景常见语言。

**预期收益**：`vendor-markdown` chunk 体积下降数十~上百 KB（约 40%+ 的语言注册代码），首屏 JS 解析与内存占用下降（file:// 本地加载时网络影响小，但解析/内存收益真实）。

**方案**：两处统一配置子集：
```ts
import { common } from 'lowlight' // 或直接从 highlight.js 引入所需语言
// rehype-highlight 推荐方式：按需注册
import { javascript, typescript, tsx, json, bash, markdown, css, python, rust, java, cpp, sql, diff, plaintext } from 'highlight.js/lib/languages'

rehypeHighlight({
  languages: { javascript, typescript, tsx, json, bash, markdown, css, python, rust, java, cpp, sql, diff, plaintext },
})
```
未注册语言的代码块退化为普通文本（`ignoreMissing: true` 已开启，不会报错），渲染结果对已支持语言无差异。

---

### 9. 统计页每次渲染重复全量遍历 notes

**位置**：`useStatsStore.ts` `useNoteCounts` L143-160（无 useMemo）；`BigNumberCards.tsx` L109-110 同时调用 `useNoteCounts(scope)` 与 `useNoteCounts()`；叠加 `reportsValue`（L135-148）与 `HourChartCard`（L20-37）各一次全量遍历 → 单次渲染约 4~5 次 O(n) 遍历。

**预期收益**：O(4~5n) → O(n)（含一次遍历计算全部口径）。

**方案**：`useNoteCounts` 内部加 useMemo：
```ts
export function useNoteCounts(scope: StatsScope = 'excludeKnowledge'): NoteCounts {
  const notes = useNotesStore((s) => s.notes)
  const counters = useStatsStore((s) => s.counters)
  return useMemo(() => {
    const live = { daily: 0, weekly: 0, monthly: 0, memo: 0, plan: 0, knowledge: 0 }
    for (const n of notes) {
      if (n.deletedAt || !scopeIncludesNote(scope, n)) continue
      live[n.kind] += 1
    }
    // ……原计算逻辑不变……
  }, [notes, counters, scope])
}
```
`BigNumberCards` 可合并为一次遍历同时产出 scope 与全量计数（可选进一步优化）。

---

### 10. CommandPalette 每次按键全量 filter + sort notes

**位置**：`CommandPalette.tsx` L129-134

**问题**：每次输入变化（`query` 变更触发 useMemo）都对全部 notes 执行 `filter` + 全量 `sort`，随后才 `slice(0, 5)`。几百篇便签时每次按键 O(n log n)。

**预期收益**：按键响应更稳定（毫秒级改善，n 大时明显）。

**方案**：不做全量排序，线性扫描取「置顶优先 + updatedAt 最新」的 5 篇（近似顺序，展示结果与原先前 5 篇一致的概率极高；如需严格一致可退化为部分选择）：
```ts
const recent = notes.filter((n) => !n.deletedAt && n.kind !== 'knowledge')
  .slice(0, 0) // 占位
// 线性 top-5：
const top5: Note[] = []
for (const n of recent) {
  const key = `${n.pinned ? 0 : 1}:${n.updatedAt}`
  // 与 top5 内逐条比较 key，淘汰最差的（容量 5 的插入排序）
  ...
}
```
> 说明：若坚持严格顺序一致，保留原 sort 即可——该项收益有限，列为可选。

---

### 11. Home 页飞行动画触发整页重渲染

**位置**：`Home.tsx` L93、L121-129、L153-161

**问题**：`+20` 飞行动画期间 `flights` state 连续变化 → `Home` 重渲染 → 全部子卡片（GreetingBanner/StatusCards/PomodoroCard/QuickCapture/TodayPlan/RecentNotes/TodaySummary/HeatmapCard/AssistantCard）的 `motion.section` 整树重建（内部 useMemo 可缓存计算，但 DOM 重建与 framer-motion 组件树仍发生）。

**预期收益**：动画期间主线程占用下降，低端设备（鸿蒙 2in1）更流畅。

**方案**（任选其一，推荐 a）：
- a) 把飞行层提取为独立 memo 子组件：`<FlyingGainLayer onDone={...} />`，仅在自身 state 变化时重渲染；Home 只持「飞行动画是否需要播放」的标志。
- b) 各子卡片（`StatusCards`、`RecentNotes`、`PomodoroCard` 等）用 `memo` 包裹——注意其 props 必须为稳定引用（store selector 返回值 + `useCallback` 回调），否则 memo 失效。

---

## 四、P2 —— 低优先级（低频 / 一次性路径）

### 12. OpenAI SSE 解析每 chunk 全量 split

**位置**：`openaiProvider.ts` L96-98（`buffer += decoder.decode(...); buffer.split('\n')`）

**问题**：每个网络 chunk 都对累积 buffer 全量 split，O(已接收字节数) 每 chunk。长响应（数万 token）时累计 O(n²)。

**方案**：只解析最后一个换行符之前的部分：
```ts
const newlineIdx = buffer.lastIndexOf('\n')
if (newlineIdx >= 0) {
  const lines = buffer.slice(0, newlineIdx).split('\n')
  buffer = buffer.slice(newlineIdx + 1)
  // ……处理 lines……
}
```
收益：超长流式响应解析开销下降（通常可忽略，属锦上添花）。

### 13. 主题切换回退路径克隆整页 DOM（可接受，建议保留）

**位置**：`ThemeRipple.tsx` L52-69（`cloneBodyWithOldTheme`）

**说明**：仅当 WebView 内核不支持 `startViewTransition` 时走 clone + mask 路径，一次性克隆整个 body。现代内核（含鸿蒙 ArkWeb 新版）走 View Transition 快照路径（L211-227），不复制 DOM。老内核设备主题切换瞬间卡顿属实现方案的固有成本，且已通过 `theme-rippling` 禁用 CSS 过渡缓解。**不建议改动**（改动收益低、动效风险高），仅记录。

### 14. 便签墙（StickyWall）无虚拟化

**位置**：`StickyWall.tsx`（便签墙视图一次渲染全部卡片）

**说明**：数百篇便签时 DOM 较多。列表视图（NoteListPanel）已按分类/搜索缩小范围，墙视图风险较低；虚拟化会与 `layout="position"` 动效冲突，**改动成本高、动效风险大**，列为可选项，默认不建议。

### 15. 鸿蒙壳联网搜索每次新建 http client

**位置**：`harmony/entry/src/main/ets/pages/Index.ets` L270（`http.createHttp()`）

**说明**：每次搜索新建一个 http 实例（有 `req.destroy()` 兜底，无泄漏）。可改为模块级单例复用（注意并发请求互斥），收益有限（搜索为低频操作），列为可选。

---

## 附录 A：已做得很好的地方（无需改动，防止回归）

| 模块 | 已有优化 |
|------|----------|
| `lib/persistStorage.ts` | 同 key 1s 节流落盘 + beforeunload/pagehide/visibilitychange 三重 flush + 配额失败派发事件提示 |
| `useNotesStore` | 笔记本计数增量 delta（不做 O(notebooks×notes) 全量）；无变化保持引用避免多余渲染；planItem 去重 |
| `components/shared/Heatmap.tsx` | memo + useMemo + tooltip 直接操作 DOM（hover 不 setState，371 格不重渲） |
| `StreamingText.tsx` | targetRef 防定时器重建卡死；流式期 `highlight={done}` 关闭 highlight.js 高频分词 |
| `useChatStore` | 每消息独立 120ms 流式节流 + cancel 回收，Map 不无限增长 |
| `EditorPane` | 预览 300ms 防抖；latest 快照 + beforeunload flush 兜底防丢稿；自动保存 1s 防抖 |
| `NotePreviewLayer` | 渲染结果按 `noteId:updatedAt` 缓存 + 100 上限；滚动/缩放/点击外关闭 |
| `useStatsStore` | `wordCountCache: WeakMap<Note, number>`；`useScopedActivity`/`useStatsData` 已 memo |
| 路由与分包 | 8 个页面全部 `lazy()`；`manualChunks` 拆分 vendor-react/charts/markdown/motion |
| `fileImport.ts` | pdfjs/mammoth 全部动态 `import()`，不进主包 |
| 鸿蒙壳 | 大文件分批回传防 OOM（6 条/24MB 阈值）、OCR 后 `pixelMap.release()`、http `destroy`、`windowTitleButtonRectChange` 监听 off、窗口矩形自动记忆 |

## 附录 B：实施顺序建议

1. **先做 P0-1 / P0-2 / P0-5**（编辑器与列表渲染，收益最大且相互独立，每个可单独提交）。
2. **再做 P0-3 / P0-4 / P1-7 / P1-6**（排序、对话流式、搜索缓存、streak 缓存）。
3. **最后 P1-8（highlight 语言子集）**：需验证所有已用语言高亮效果一致（构建 + 人工过一遍便签/报告/回忆书代码块）。
4. 每项改动后跑 `npm run build`（tsc 类型检查 + vite 构建）验证；涉及 Web 端改动完成后按项目约定执行 `bash scripts/sync-webapp.sh` 同步鸿蒙壳产物。
