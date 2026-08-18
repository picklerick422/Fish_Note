# 实现计划：雅思模式「AI 完善英语表达」悬浮小窗

Date: `2026-08-18`
Parent spec: `docs/aegis/specs/2026-08-18-ielts-polish-floating-window-brief.md`（用户已审阅通过）
Status: `ready-to-execute`

## Goal

按已批准 spec 实现：雅思模式下全局顶栏按钮唤起可拖动、常驻最上层的润色悬浮小窗；输入英文段落 → 防抖自动分析出 3~4 个动态方向 chip → 点 chip（或自定义指令）→ 整段润色 + 可折叠中文点评 + 复制整段；交互记录 `ielts_polish` 入 History。验收 = spec §8 五条。

## Architecture

- 新组件 `app/src/components/IELTSPolishWindow.tsx`（z-[200] fixed 浮层，内部读取 `useUIStore.polishOpen/polishPos` 与 `useIELTSStore.enabled`，不满足即 return null）
- `Layout.tsx`：header actions 加全局「润色」按钮（仅 `ieltsEnabled`），NotePreviewLayer 之后挂载窗口
- `AIProvider` 新增 `suggestPolishDirections`（轻量方向分析）与 `polishText`（整段润色）；openai 走 JSON 代码块解析，mock 走规则引擎
- 会话模型：首轮确定 subject（段落），后续轮为指令；对话仅组件本地 state，关窗即清

## Tech Stack

React 19 + TypeScript（`erasableSyntaxOnly` + `verbatimModuleSyntax`）、zustand persist（`createThrottledStorage`）、framer-motion、Tailwind 语义 token（`bg-surface/border-line/text-ink-*`/`ai-*`）、`copyText`/`notify`/`uid` 等现有工具。无测试框架。

## Baseline / Authority Refs

- AGENTS.md（AIProvider 双实现、`sg-*` 持久化、中文文案、TS 约束、构建验证命令）
- Parent spec（交互契约表 §2、架构决策 §3、AI 契约 §4、错误处理 §6、兼容 §7、验收 §8）
- 初始基线 `docs/aegis/baseline/2026-08-18-initial-baseline.md`（§5.1 owner、§9 兼容边界）
- 参考实现：`TodayPlanRefinePopover.tsx`（UI 骨架/多轮消息/放弃按钮）、`mockEngine.refinePlanItem`（mock 模式）、`openaiProvider.refinePlanItem`（JSON 代码块解析模式）

## Compatibility Boundary

- `sg-ui` 纯增量字段（zustand persist 合并旧态）；**不 bump** `migrate.ts` `DATA_VERSION`
- `InteractionCategory` 联合类型**只增** `'ielts_polish'`；既有记录不受影响（未知类别已有降级显示）
- `AIProvider` 既有方法签名零改动；新增方法必须 mock/openai 双实现（否则 tsc 编译失败）
- `harmony/` 壳零改动；窗口 `z-[200]`（高于 CommandPalette 90 / 移动端兜底 100，与 NotePreviewLayer 同级且 DOM 靠后）
- ADR 信号（来自 spec §7 追加）：加法契约扩展，实施完成后把新 owner 登记进基线 §6（见 Task 8）

## TDD Route

```text
TDD Route:
- Mode: off
- Decision: skipped
- Strict authority: not applicable（项目无测试运行器，AGENTS.md 规定 build+lint 为验证手段）
- Test posture: post-change verification（npm run build 类型级验证 + 手动交互清单）
- Reason: 仓库无测试框架；spec §8 验收 = 可观测手工流程 + 构建通过
- Verification: 每 Task `npm run build && npm run lint`；Task 8 全量手动清单
```

## Verification（全局）

```bash
cd app && npm run build && npm run lint
```

（dev 验证：`cd app && npm run dev`，浏览器打开 `http://127.0.0.1:3000`，mock 模式即可全流程验收；涉及产物同步时在仓库根执行 `bash scripts/sync-webapp.sh`。）

---

## Task 1：类型与 AIProvider 契约

**Files**
- modify `app/src/types/index.ts`（`InteractionCategory` 加 `'ielts_polish'`）
- modify `app/src/ai/provider.ts`（新增 4 个接口 + 2 个方法签名）

**Why**：记录类型与 AI 能力先落契约，双实现才有编译期约束（AGENTS.md 硬约定）。

**Change Necessity**：非代码路径无法提供新 AI 能力与历史类别；最小变更边界 = 契约文件 + 类型文件。

**Impact/Compatibility**：纯加法，零破坏；`provider.ts` 工作区已有无关 WIP，编辑时只增不改既有行。

**Verification**：`cd app && npm run build`（此时 mock/openai 未实现新方法 → 预期 tsc 报缺方法错误，属 RED 中间态，Task 3 完成后转绿）

**Steps**
1. `app/src/types/index.ts`：`InteractionCategory` 联合类型中 `| 'ielts_speak'` 之后加一行 `| 'ielts_polish'`。
2. `app/src/ai/provider.ts`：在 `RefinePlanItemResult` 接口之后、`AIProvider` 接口之前插入：

```ts
/** 雅思句子润色：方向建议输入（打字防抖自动分析，轻量） */
export interface SuggestPolishDirectionsInput {
  /** 待润色的英文段落 */
  text: string
}

/** 雅思句子润色：方向建议结果（3~4 个中文优化方向标签） */
export interface SuggestPolishDirectionsResult {
  directions: string[]
}

/** 雅思句子润色输入（多轮对话；点方向 chip 或自定义指令） */
export interface PolishTextInput {
  /** 会话 subject：待润色的英文段落（会话内固定，后续轮仍是它在润色） */
  text: string
  /** 方向标签（如「更学术」）或自由输入指令 */
  instruction: string
  /** 前序对话历史（不含本轮；首轮为空数组） */
  history: AIChatMessage[]
}

/** 雅思句子润色结果 */
export interface PolishTextResult {
  /** 润色后的整段英文 */
  polishedText: string
  /** 中文点评（可选；只针对实际改动点，1~3 条） */
  comment?: string
}
```

3. `app/src/ai/provider.ts`：`AIProvider` 接口内、`refinePlanItem` 声明之后插入：

```ts
  /** 雅思句子润色：方向建议（打字防抖自动分析，轻量；mock 用关键词规则） */
  suggestPolishDirections(input: SuggestPolishDirectionsInput, opts?: StreamOptions): Promise<SuggestPolishDirectionsResult>

  /** 雅思句子润色：整段润色（多轮对话；保留原意，中等改写自由度） */
  polishText(input: PolishTextInput, opts?: StreamOptions): Promise<PolishTextResult>
```

4. 运行验证命令，确认仅「MockEngine 缺方法」类错误。

## Task 2：mockEngine 双方法实现

**Files**
- modify `app/src/ai/mockEngine.ts`

**Why**：无 API Key 也能演示全流程（AGENTS.md：mock 离线可演示全部 AI 功能）。

**Change Necessity**：契约已定，实现方必须补齐，否则 tsc 失败。

**Impact/Compatibility**：纯新增方法；`mockEngine.ts` 已有无关 WIP，只增不改既有行。

**Verification**：`cd app && npm run build && npm run lint`

**Steps**
1. `app/src/ai/mockEngine.ts` 顶部 `import type { ... } from './provider'` 块中追加：`PolishTextInput, PolishTextResult, SuggestPolishDirectionsInput, SuggestPolishDirectionsResult,`。
2. 在 `refinePlanItem` 方法之后插入两个方法（与现有方法同风格：`sleep` + `throwIfAborted` + `streamText` + `recordTokens`）：

```ts
  /* ---------------- 雅思句子润色：方向建议 + 整段润色（规则模拟） ---------------- */

  async suggestPolishDirections(
    input: SuggestPolishDirectionsInput,
    opts?: StreamOptions,
  ): Promise<SuggestPolishDirectionsResult> {
    await sleep(500)
    throwIfAborted(opts?.signal)
    const text = input.text.trim()
    const directions: string[] = []
    if (text.length >= 8) {
      if (/very|really|\bso\b|quite|in order to/i.test(text)) directions.push('更简洁')
      if (/\b(get|got|do|make|thing|stuff|good|bad|nice)\b/i.test(text)) directions.push('更地道')
      if (text.split(/[.!?。！？]+/).some((s) => s.trim().split(/\s+/).length > 22)) directions.push('拆长句')
      if (!/(however|moreover|furthermore|consequently|demonstrate|significant|essential|crucial|beneficial)/i.test(text)) {
        directions.push('更学术')
      }
      if (directions.length === 0) directions.push('更自然', '更正式')
    }
    const out = directions.slice(0, 4)
    await streamText(`方向：${out.join('、')}`, opts, 30)
    recordTokens(input.text, out.join('、'))
    return { directions: out }
  }

  async polishText(input: PolishTextInput, opts?: StreamOptions): Promise<PolishTextResult> {
    await sleep(800)
    throwIfAborted(opts?.signal)
    const text = input.text
    const instruction = input.instruction
    const changes: string[] = []
    let polished = text
    if (/简洁/.test(instruction)) {
      polished = polished.replace(/\bin order to\b/gi, 'to').replace(/\bvery\b|\breally\b/gi, '').replace(/\s{2,}/g, ' ').trim()
      changes.push('删去口头冗余 very/really，in order to → to')
    }
    if (/学术/.test(instruction)) {
      polished = polished
        .replace(/\bget\b/gi, 'obtain')
        .replace(/\bgood\b/gi, 'beneficial')
        .replace(/\bbut\b/gi, 'however')
      changes.push('get → obtain、good → beneficial、but → however')
    } else if (/地道|自然/.test(instruction)) {
      polished = polished.replace(/\ba lot of\b/gi, 'plenty of').replace(/\bin my opinion\b/gi, 'from my perspective')
      changes.push('a lot of → plenty of')
    }
    if (/正式/.test(instruction)) {
      polished = polished.replace(/don't/gi, 'do not').replace(/can't/gi, 'cannot')
      changes.push("don't → do not、can't → cannot")
    }
    if (/长句/.test(instruction)) {
      const segs = text
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
      if (segs.length > 1) {
        polished = segs.map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('. ')
        changes.push('长句按句意切分为短句')
      }
    }
    if (polished === text || changes.length === 0) {
      polished = polished.replace(/\bvery\b/gi, 'remarkably').replace(/\bbut\b/gi, 'however')
      changes.push('口头词汇轻度升级（very → remarkably）')
    }
    const comment = `（离线演示）已按「${instruction}」方向调整：${changes.join('；')}。配置 AI 供应商后可获得真实润色与逐点点评。`
    await streamText(polished, opts, 30)
    recordTokens(`${input.text}｜${input.instruction}`, polished)
    return { polishedText: polished, comment }
  }
```

3. 运行验证命令。注意：此时 `openaiProvider` 尚未实现新方法，tsc 仍会报缺方法错误——属预期中间态，Task 3 完成后全绿。

## Task 3：openaiProvider 双方法实现

**Files**
- modify `app/src/ai/openaiProvider.ts`

**Why**：真实 AI 能力（远端 OpenAI 兼容 API），spec §4 的 JSON 代码块契约。

**Change Necessity**：契约已定；页面层不得自行拼 prompt（AGENTS.md 约定 AI 能力进 provider）。

**Impact/Compatibility**：纯新增方法 + 1 个 store 导入（openaiProvider 已导入 useSettingsStore/useStatsStore，读 `useIELTSStore` 属同构操作）；`openaiProvider.ts` 已有无关 WIP，只增不改既有行。

**Verification**：`cd app && npm run build && npm run lint`

**Steps**
1. 顶部 `import type { ... } from './provider'` 块追加：`PolishTextInput, PolishTextResult, SuggestPolishDirectionsInput, SuggestPolishDirectionsResult,`；另加 `import { useIELTSStore } from '@/store/useIELTSStore'`。
2. 在 `refinePlanItem` 方法（约 486 行）之后插入：

```ts
  /* ---------------- 雅思句子润色：方向建议 + 整段润色 ---------------- */

  async suggestPolishDirections(
    input: SuggestPolishDirectionsInput,
    opts?: StreamOptions,
  ): Promise<SuggestPolishDirectionsResult> {
    const systemPrompt = `你是 IELTS 表达教练。用户会输入一段自己写的英文（写作/口语练习中的表达）。请分析这段文字，给出 3~4 个最贴合它的优化方向。
要求：
1. 每个方向为中文标签，2~6 个字，例如：更学术、更地道、更简洁、更正式、词汇升级、拆长句
2. 方向之间不得同义重复，只挑真正对这段文字有意义的优化点
3. 段落过短（不足 8 个字符）或没有明显优化空间时，directions 返回空数组
返回 JSON 包裹在 \`\`\`polish-dir 代码块中：
{
  "directions": ["更学术", "更地道"]
}`
    const reply = await callChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input.text },
      ],
      opts,
    )
    return this._parsePolishDirections(reply)
  }

  /** 解析方向建议：去重 + 限幅 3~4 个；解析失败静默降级为空数组 */
  private _parsePolishDirections(reply: string): SuggestPolishDirectionsResult {
    try {
      const m = reply.match(/```polish-dir\s*\n([\s\S]*?)```/)
      if (m) {
        const parsed = JSON.parse(m[1].trim())
        const raw: unknown[] = Array.isArray(parsed?.directions) ? parsed.directions : []
        const unique: string[] = []
        for (const d of raw) {
          if (typeof d !== 'string') continue
          const t = d.trim().slice(0, 8)
          if (t && !unique.includes(t)) unique.push(t)
          if (unique.length >= 4) break
        }
        return { directions: unique }
      }
    } catch {
      /* 解析失败静默降级，前端隐藏 chip */
    }
    return { directions: [] }
  }

  async polishText(input: PolishTextInput, opts?: StreamOptions): Promise<PolishTextResult> {
    const target = useIELTSStore.getState().targetScore
    const targetNote = target > 0
      ? `\n用户雅思目标分为 ${target}，词汇/句式升级请朝该分数段水平靠拢（例如 6.5→7 的重点是句式多样性与衔接词）。`
      : ''
    const historyText = input.history
      .map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${m.content}`)
      .join('\n')
    const systemPrompt =
      `你是 IELTS 表达教练。对用户输入的英文段落进行整段润色。\n` +
      `规则（必须全部遵守）：\n` +
      `1. 保留原意与全部信息点，禁止添加原文没有的事实、结论或细节\n` +
      `2. 中等改写自由度：允许句式重组、拆分长句、合并短句、更换连接词、升级词汇；不得改变逻辑顺序与立场\n` +
      `3. polishedText 输出润色后的完整英文段落，覆盖原文全部信息点\n` +
      `4. comment 为中文点评：只针对实际改动点，1~3 条要点，每条 30 字内；几乎无改动时可省略\n` +
      targetNote +
      (historyText ? `\n对话历史（供连贯参考；润色对象始终是用户首次给出的段落）：\n${historyText}` : '') +
      `\n返回 JSON 包裹在 \`\`\`polish-text 代码块中：\n{\n  "polishedText": "润色后的整段英文",\n  "comment": "中文点评（可选）"\n}\n只输出上述格式。`
    const reply = await callChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `段落：${input.text}\n\n方向/指令：${input.instruction}` },
      ],
      opts,
    )
    return this._parsePolishText(reply)
  }

  /** 解析润色结果；无有效 JSON/空 polishedText 时抛错（前端 toast，不落记录） */
  private _parsePolishText(reply: string): PolishTextResult {
    try {
      const m = reply.match(/```polish-text\s*\n([\s\S]*?)```/)
      if (m) {
        const parsed = JSON.parse(m[1].trim())
        const polished = typeof parsed?.polishedText === 'string' ? parsed.polishedText.trim() : ''
        if (polished) {
          return {
            polishedText: polished,
            comment: typeof parsed?.comment === 'string' ? parsed.comment.trim() : undefined,
          }
        }
      }
    } catch {
      /* fallthrough */
    }
    throw new Error('AI 未返回有效的润色结果，请重试或换一种说法')
  }
```

3. 运行验证命令。

## Task 4：useUIStore 扩展

**Files**
- modify `app/src/store/useUIStore.ts`

**Why**：小窗打开状态与位置跨会话保留（spec 契约 Q6-A），且不新建 store（保持 owner 稳定）。

**Change Necessity**：持久化状态必须进现有 `sg-ui` 持久化切片；裸 localStorage 违反 AGENTS.md。

**Impact/Compatibility**：`sg-ui` 增量字段（zustand persist 自动合并旧态）；不 bump `DATA_VERSION`。

**Verification**：`cd app && npm run build`

**Steps**
1. 将整个文件替换为（保持既有字段不动，仅追加）：

```ts
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'

/** 全局 UI 状态：knowledgeCardMode/polishOpen/polishPos 持久化；paletteOpen 为瞬时状态 */
interface UIState {
  paletteOpen: boolean
  setPaletteOpen: (open: boolean) => void
  togglePalette: () => void
  /** 知识库中栏卡片显示模式：卡片 / 文件（手动切换，跨会话保留） */
  knowledgeCardMode: 'card' | 'file'
  setKnowledgeCardMode: (mode: 'card' | 'file') => void
  /** 雅思润色悬浮小窗：打开状态（跨会话保留；雅思模式关闭时窗口不渲染但不写回） */
  polishOpen: boolean
  /** 雅思润色悬浮小窗：左上角坐标；null = 默认右上角 */
  polishPos: { x: number; y: number } | null
  setPolishOpen: (open: boolean) => void
  setPolishPos: (pos: { x: number; y: number } | null) => void
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      paletteOpen: false,
      setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
      togglePalette: () => set((s) => ({ paletteOpen: !s.paletteOpen })),
      knowledgeCardMode: 'card',
      setKnowledgeCardMode: (knowledgeCardMode) => set({ knowledgeCardMode }),
      polishOpen: false,
      polishPos: null,
      setPolishOpen: (polishOpen) => set({ polishOpen }),
      setPolishPos: (polishPos) => set({ polishPos }),
    }),
    { name: 'sg-ui', storage: createThrottledStorage() },
  ),
)
```

2. 运行验证命令。

## Task 5：IELTSPolishWindow 组件（核心）

**Files**
- create `app/src/components/IELTSPolishWindow.tsx`

**Why**：悬浮小窗本体——拖动、常驻最上层、防抖方向 chip、多轮对话、折叠点评、复制整段（spec §5）。

**Change Necessity**：新组件是 spec 方案 1 的最小交付面；不新增全局 state owner（对话仅本地 state）。

**Impact/Compatibility**：仅新增文件；内部国产逻辑全部复用现有 hook/工具（`useAIReady`/`useRecordInteraction`/`copyText`/`notify`/`uid`/`isAbortError`）。

**Verification**：`cd app && npm run build && npm run lint`（组件在 Task 6 挂载前不参与渲染，build 通过即可）

**Steps**
1. 创建文件，完整内容：

```tsx
import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Check, ChevronDown, Loader2, RefreshCw, Send, Sparkles, X } from 'lucide-react'
import type { AIChatMessage } from '@/ai/provider'
import { getAIProvider, isAbortError } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useUIStore } from '@/store/useUIStore'
import { useAIReady } from '@/store/useSettingsStore'
import { cn, uid } from '@/lib/utils'
import { COPY_FAIL_HINT, copyText } from '@/lib/clipboard'
import { notify } from '@/lib/toast'

/** 消息模型：首轮 user 消息带方向标签；AI 回复附带润色结果 */
interface PolishMsg {
  id: string
  role: 'user' | 'assistant'
  text: string
  /** 首轮 user 消息的方向标签 */
  direction?: string
  /** AI 回复的润色结果 */
  result?: { polishedText: string; comment?: string }
}

const WINDOW_W = 420
const EDGE = 16
const MAX_WORDS = 500

function wordCount(s: string): number {
  return s.trim().split(/\s+/).filter(Boolean).length
}

/** 默认位置：视口右上角（header 下方） */
function defaultPos(): { x: number; y: number } {
  return { x: Math.max(EDGE, window.innerWidth - WINDOW_W - EDGE - 24), y: 72 }
}

function clampPos(pos: { x: number; y: number }): { x: number; y: number } {
  return {
    x: Math.min(Math.max(EDGE, pos.x), Math.max(EDGE, window.innerWidth - WINDOW_W - EDGE)),
    y: Math.min(Math.max(EDGE, pos.y), Math.max(EDGE, window.innerHeight - 120)),
  }
}

/** 单条 AI 回复气泡：润色整段 + 可折叠中文点评 + 复制整段/放弃 */
function PolishBubble({
  msg,
  onCopy,
  onDiscard,
}: {
  msg: PolishMsg
  onCopy: (text: string) => void
  onDiscard: () => void
}) {
  const [commentOpen, setCommentOpen] = useState(false)
  if (msg.role === 'user') {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-md bg-ai-100 px-3 py-2 text-sm leading-5 text-ink-900">
          {msg.direction && (
            <span className="mb-1 inline-block rounded-full bg-ai-500 px-1.5 py-0.5 text-[10px] font-medium text-white">
              方向：{msg.direction}
            </span>
          )}
          <p className="whitespace-pre-wrap">{msg.text}</p>
        </div>
      </div>
    )
  }
  const result = msg.result
  return (
    <div className="flex justify-start">
      <div className="max-w-[85%] rounded-md border border-line bg-subtle px-3 py-2">
        {result ? (
          <>
            <p className="whitespace-pre-wrap text-sm leading-5 text-ink-700">{result.polishedText}</p>
            {result.comment && (
              <div className="mt-2 border-t border-line pt-2">
                <button
                  onClick={() => setCommentOpen((v) => !v)}
                  className="flex items-center gap-1 text-xs text-ink-400 transition-colors hover:text-ai-600"
                >
                  <ChevronDown size={12} className={cn('transition-transform', commentOpen && 'rotate-180')} />
                  中文点评
                </button>
                {commentOpen && (
                  <p className="mt-1.5 whitespace-pre-wrap text-xs leading-5 text-ink-500">{result.comment}</p>
                )}
              </div>
            )}
            <div className="mt-2 flex justify-end gap-1.5 border-t border-line pt-2">
              <button
                onClick={onDiscard}
                className="rounded-sm px-2 py-1 text-xs text-ink-400 transition-colors hover:bg-surface"
              >
                放弃
              </button>
              <button
                onClick={() => onCopy(result.polishedText)}
                className="flex items-center gap-1 rounded-sm bg-ai-500 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-ai-600"
              >
                <Check size={11} />
                复制整段
              </button>
            </div>
          </>
        ) : (
          <p className="whitespace-pre-wrap text-sm leading-5 text-ink-700">{msg.text}</p>
        )}
      </div>
    </div>
  )
}

/**
 * 雅思模式「AI 润色」悬浮小窗：可拖动、常驻最上层（z-[200]）。
 * 首轮输入英文段落 → 防抖自动分析方向 chip → 点 chip / 自定义指令 → 整段润色。
 * 打开状态与位置存 useUIStore（跨会话保留）；对话仅本地 state，关窗即清。
 */
export default function IELTSPolishWindow() {
  const ieltsEnabled = useIELTSStore((s) => s.enabled)
  const polishOpen = useUIStore((s) => s.polishOpen)
  const setPolishOpen = useUIStore((s) => s.setPolishOpen)
  const polishPos = useUIStore((s) => s.polishPos)
  const setPolishPos = useUIStore((s) => s.setPolishPos)
  const aiReady = useAIReady()
  const { record } = useRecordInteraction()

  const [subject, setSubject] = useState<string | null>(null)
  const [messages, setMessages] = useState<PolishMsg[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  const [chips, setChips] = useState<string[]>([])
  const [analyzing, setAnalyzing] = useState(false)

  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const suggestAbortRef = useRef<AbortController | null>(null)
  const polishAbortRef = useRef<AbortController | null>(null)
  const dragRef = useRef<{ dx: number; dy: number } | null>(null)

  const over500 = !subject && wordCount(input) > MAX_WORDS

  /* ---- 方向分析（防抖 800ms；subject 确定后不再自动分析） ---- */
  const requestDirections = (text: string, immediate: boolean) => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    suggestAbortRef.current?.abort()
    const ctrl = new AbortController()
    suggestAbortRef.current = ctrl
    setAnalyzing(true)
    const run = () => {
      getAIProvider()
        .suggestPolishDirections({ text }, { signal: ctrl.signal })
        .then((r) => {
          if (!ctrl.signal.aborted) setChips(r.directions.slice(0, 4))
        })
        .catch((err) => {
          if (!isAbortError(err)) setChips([])
        })
        .finally(() => {
          if (suggestAbortRef.current === ctrl) {
            setAnalyzing(false)
            suggestAbortRef.current = null
          }
        })
    }
    if (immediate) run()
    else timerRef.current = setTimeout(run, 800)
  }

  useEffect(() => {
    if (subject) return
    const text = input.trim()
    if (text.length < 8 || wordCount(text) > MAX_WORDS) {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
      suggestAbortRef.current?.abort()
      setChips([])
      setAnalyzing(false)
      return
    }
    requestDirections(text, false)
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = null
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [input, subject])

  /* ---- 关闭（Escape） ---- */
  useEffect(() => {
    if (!polishOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPolishOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [polishOpen, setPolishOpen])

  /* ---- 窗口 resize 时钳制位置 ---- */
  useEffect(() => {
    if (!polishPos) return
    const onResize = () => setPolishPos(clampPos(polishPos))
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [polishPos, setPolishPos])

  /* ---- 卸载/关窗：清理计时器与在途请求 ---- */
  useEffect(
    () => () => {
      if (timerRef.current) clearTimeout(timerRef.current)
      suggestAbortRef.current?.abort()
      polishAbortRef.current?.abort()
    },
    [],
  )

  /* ---- 新消息后滚动到底部 ---- */
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, loading])

  /* ---- 发送：首轮确定 subject；后续轮为指令 ---- */
  const send = async (rawInstruction?: string) => {
    if (loading) return
    const currentSubject = subject ?? input.trim()
    if (!currentSubject) return
    if (wordCount(currentSubject) > MAX_WORDS) {
      notify.error('段落过长，请精简到 500 词以内')
      return
    }
    const instruction = (rawInstruction ?? input).trim() || '整体润色，保持原意'
    const history: AIChatMessage[] = messages.map((m) => ({
      role: m.role,
      content:
        m.role === 'user'
          ? (m.direction ? `[方向：${m.direction}] ${m.text}` : m.text)
          : `${m.text}（结果：${m.result?.polishedText.slice(0, 100) ?? ''}）`,
    }))
    setSubject(currentSubject)
    setInput('')
    setChips([])
    setMessages((msgs) => [
      ...msgs,
      { id: uid('pm'), role: 'user', text: currentSubject, direction: rawInstruction ?? undefined },
    ])
    setLoading(true)
    polishAbortRef.current?.abort()
    const ctrl = new AbortController()
    polishAbortRef.current = ctrl
    try {
      const polishPromise = getAIProvider().polishText(
        { text: currentSubject, instruction, history },
        { signal: ctrl.signal },
      )
      const res = await record(
        'ielts_polish',
        `${currentSubject}\n方向：${instruction}`,
        polishPromise.then((r) => ({ direction: instruction, ...r })),
      )
      setMessages((msgs) => [
        ...msgs,
        {
          id: uid('pm'),
          role: 'assistant',
          text: `已按「${instruction}」润色`,
          result: { polishedText: res.polishedText, comment: res.comment },
        },
      ])
    } catch (err) {
      if (!isAbortError(err)) notify.error(err instanceof Error ? err.message : '润色失败，请稍后重试')
    } finally {
      if (polishAbortRef.current === ctrl) polishAbortRef.current = null
      setLoading(false)
    }
  }

  const copy = async (text: string) => {
    const ok = await copyText(text)
    if (ok) notify.success('已复制整段')
    else notify.error(COPY_FAIL_HINT)
  }

  /* ---- 拖动（header 指针捕获；按钮区不触发） ---- */
  const startDrag = (e: React.PointerEvent<HTMLElement>) => {
    if ((e.target as HTMLElement).closest('button')) return
    e.preventDefault()
    const pos = polishPos ?? defaultPos()
    dragRef.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y }
    e.currentTarget.setPointerCapture(e.pointerId)
  }
  const onDragMove = (e: React.PointerEvent<HTMLElement>) => {
    if (!dragRef.current) return
    setPolishPos(clampPos({ x: e.clientX - dragRef.current.dx, y: e.clientY - dragRef.current.dy }))
  }
  const endDrag = () => {
    dragRef.current = null
  }

  if (!ieltsEnabled || !polishOpen) return null
  const pos = polishPos ?? defaultPos()

  return (
    <motion.div
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      className="fixed z-[200] flex max-h-[70dvh] w-[420px] flex-col overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
      style={{ left: pos.x, top: pos.y, width: WINDOW_W }}
    >
      {/* 头部（拖动把手） */}
      <header
        onPointerDown={startDrag}
        onPointerMove={onDragMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        className="flex cursor-move select-none items-center justify-between border-b border-line px-4 py-3"
      >
        <div className="flex items-center gap-2">
          <Sparkles size={14} className="text-ai-500" />
          <span className="text-body font-medium text-ink-700">AI 润色</span>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-xs text-ink-400">雅思表达</span>
        </div>
        <button
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => setPolishOpen(false)}
          aria-label="关闭"
          className="rounded-sm p-0.5 text-ink-400 transition-colors hover:text-ink-900"
        >
          <X size={14} />
        </button>
      </header>

      {/* 消息区 */}
      <div ref={listRef} className="max-h-[40dvh] flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
        {messages.length === 0 ? (
          <p className="text-sm leading-5 text-ink-400">
            <Sparkles size={14} className="mr-1 inline text-ai-500" />
            输入英文段落，小鱼会自动给出优化方向
          </p>
        ) : (
          <AnimatePresence initial={false}>
            {messages.map((m) => (
              <motion.div
                key={m.id}
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.16 }}
              >
                <PolishBubble
                  msg={m}
                  onCopy={(t) => void copy(t)}
                  onDiscard={() => setMessages((msgs) => msgs.filter((x) => x.id !== m.id))}
                />
              </motion.div>
            ))}
          </AnimatePresence>
        )}
        {loading && (
          <motion.p
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="flex items-center gap-1.5 text-sm text-ink-400"
          >
            <Loader2 size={12} className="animate-spin text-ai-500" />
            润色中…
          </motion.p>
        )}
      </div>

      {/* 方向 chip 区（仅首轮；分析中/超长提示/结果三态） */}
      {!subject && (analyzing || chips.length > 0 || over500) && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-4 py-2.5">
          {analyzing ? (
            <span className="flex items-center gap-1.5 text-xs text-ink-400">
              <Loader2 size={11} className="animate-spin" />
              分析方向中…
            </span>
          ) : over500 ? (
            <span className="text-xs text-red">段落过长，请精简到 500 词以内</span>
          ) : (
            chips.length > 0 && (
              <>
                {chips.map((c) => (
                  <button
                    key={c}
                    onClick={() => void send(c)}
                    disabled={loading}
                    className="rounded-full border border-ai-400 bg-ai-100 px-2.5 py-1 text-xs text-ai-600 transition-colors hover:bg-ai-500 hover:text-white disabled:opacity-40"
                  >
                    {c}
                  </button>
                ))}
                <button
                  onClick={() => requestDirections(input.trim(), true)}
                  title="重新分析"
                  aria-label="重新分析"
                  className="rounded-full p-1 text-ink-300 transition-colors hover:text-ai-500"
                >
                  <RefreshCw size={12} />
                </button>
              </>
            )
          )}
        </div>
      )}

      {/* 输入区 */}
      <div className="flex items-end gap-2 border-t border-line px-4 py-3">
        {aiReady ? (
          <>
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault()
                  void send()
                }
              }}
              rows={subject ? 1 : 2}
              autoFocus
              placeholder={
                subject
                  ? '输入新指令，如「再正式一点」…（Enter 发送）'
                  : '输入英文段落，小鱼会自动给出优化方向…'
              }
              className="max-h-24 min-w-0 flex-1 resize-none bg-transparent text-sm leading-5 text-ink-900 outline-none placeholder:text-ink-300"
            />
            <button
              onClick={() => void send()}
              disabled={loading || !input.trim() || over500}
              aria-label="发送"
              className="rounded-sm bg-ai-500 p-1.5 text-white transition-colors hover:bg-ai-600 disabled:opacity-40"
            >
              <Send size={13} />
            </button>
          </>
        ) : (
          <p className="text-sm text-ink-400">配置 AI 供应商后可用（设置 → AI 供应商）</p>
        )}
      </div>
    </motion.div>
  )
}
```

2. 运行验证命令。注意：`text-red` 在 tailwind 语义 token 中是否可用——若项目用 `text-red`（dialog 用 `bg-red`，`text-ink-*` 为主）无法确认存在时改 `text-red` 为 `text-ink-400` 或查 `tailwind.config.js` 自定义色板后统一（实现时按项目既有用法核对，见 Task 8 手动清单第 13 条）。

## Task 6：Layout 集成（全局按钮 + 挂载）

**Files**
- modify `app/src/components/Layout.tsx`

**Why**：雅思模式下所有页面可见的顶栏入口 + 窗口全局挂载（spec §3）。

**Change Necessity**：入口与挂载点只有 Layout 能满足"跨页面常驻"；已有 `NotePreviewLayer` 同层先例。

**Impact/Compatibility**：Layout 增加两个 store 订阅（雅思开关、小窗状态）；`header?.actions` 与 ImportProgressPill 不变。

**Verification**：`cd app && npm run build && npm run lint`

**Steps**
1. import 区新增：

```tsx
import { Languages } from 'lucide-react'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useUIStore } from '@/store/useUIStore'
import IELTSPolishWindow from './IELTSPolishWindow'
```

2. `Layout` 组件内、`setHeaderCb` 之后新增：

```tsx
  const ieltsEnabled = useIELTSStore((s) => s.enabled)
  const polishOpen = useUIStore((s) => s.polishOpen)
  const setPolishOpen = useUIStore((s) => s.setPolishOpen)
```

3. header actions 区 `ImportProgressPill` 之后插入：

```tsx
              {ieltsEnabled && (
                <button
                  type="button"
                  onClick={() => setPolishOpen(!polishOpen)}
                  aria-pressed={polishOpen}
                  title={polishOpen ? '关闭润色小窗' : 'AI 润色悬浮小窗'}
                  className={`flex h-7 items-center gap-1.5 rounded-sm px-3 text-sm font-medium transition-colors hover:bg-subtle ${
                    polishOpen ? 'text-ai-600' : 'text-ink-500 hover:text-ink-900'
                  }`}
                >
                  <Languages size={14} />
                  润色
                </button>
              )}
```

4. `NotePreviewLayer` 之后插入挂载：

```tsx
        {/* 雅思润色悬浮小窗（全局常驻；组件内部按 雅思模式+打开状态 自裁） */}
        <IELTSPolishWindow />
```

5. 运行验证命令。

## Task 7：History 页「润色」过滤标签

**Files**
- modify `app/src/pages/History.tsx`

**Why**：`ielts_polish` 记录在历史页可按类型查看（spec 契约 Q7）。

**Change Necessity**：新类别必须可读；缺标签会降级显示原始字符串（现状兜底）。

**Impact/Compatibility**：纯增量；不动旧类别与合并逻辑（`allRecords` 无需改，category 字段透传）。

**Verification**：`cd app && npm run build && npm run lint`

**Steps**
1. lucide import 块新增 `Wand2,`。
2. `CATEGORY_OPTIONS` 中 `{ value: 'ielts_chat', label: '雅思对话', icon: MessageSquare },` 之后插入：

```tsx
  { value: 'ielts_polish', label: '润色', icon: Wand2 },
```

3. 运行验证命令。

## Task 8：全量验证 + 基线登记

**Files**
- `docs/aegis/baseline/2026-08-18-initial-baseline.md`（§6 表格加一行润色小窗 owner）
- 无源码改动

**Why**：spec 验收 + 架构登记闭环（ADR 信号落地）。

**Change Necessity**：Git 提交记录 + 基线 §6 登记是本工作的收尾面；无代码变更。

**Verification / Steps**
1. `cd app && npm run build && npm run lint` ✅ 必须通过。
2. 手动验收清单（mock 模式，`npm run dev`，浏览器 `http://127.0.0.1:3000`，或 `http://<hostname -I>:3000` 供真机）：
   1. 关闭雅思模式 → 顶栏无「润色」按钮
   2. 小鱼助手页打开雅思模式 → 所有页面顶栏出现「润色」按钮
   3. 点击按钮 → 窗口出现在右上角；再次点击 / X / Escape → 关闭
   4. 输入 ≥8 字符英文段落 → 停顿 800ms 后出现 2~4 个方向 chip + 重新分析按钮
   5. 点 chip → 用户气泡带「方向：xxx」，AI 回复润色整段；「中文点评」默认收起、点击展开
   6. 「复制整段」→ toast「已复制整段」；粘贴验证内容一致；「放弃」删除该气泡
   7. 首轮直接 Enter（不点 chip）→ 按「整体润色，保持原意」输出
   8. 后续轮输入「再正式一点」→ 多轮基于同一段落继续润色
   9. 输入 >500 词 → chip 区显示「段落过长，请精简到 500 词以内」，发送禁用
   10. 拖动窗口任意移动 → 松手位置保留；刷新页面 → 窗口位置与打开状态恢复；关窗再开 → 对话为空
   11. 雅思模式关闭 → 窗口消失；润色中关闭 → 无报错
   12. 历史页 → 出现「润色」类别与记录（含输入/方向/输出 JSON）；防抖分析不产生记录
   13. 核对 `text-red` 是否存在于 `tailwind.config.js` 语义 token 色板；不存在则将 T5 中 `text-red` 统一改为 `text-ink-400` 并重新 `npm run build`
3. `docs/aegis/baseline/2026-08-18-initial-baseline.md` §6 表格追加：

```markdown
| 雅思润色悬浮小窗（UI/入口/持久化） | `IELTSPolishWindow.tsx` + `Layout.tsx` + `useUIStore` |
```

4. 按仓库要求执行 `bash scripts/sync-webapp.sh`（Web 产物同步鸿蒙壳；需要用户真机构建验证时再跑，本任务只需跑通脚本）。
5. 提交：见下方 Git 策略说明。

---

## Git 策略（重要：工作区已有无关 WIP）

`git status` 显示 `app/src/ai/provider.ts`、`mockEngine.ts`、`openaiProvider.ts`、`types/index.ts` 等**已存在与本任务无关的未提交改动**。Task 1/2/3/7 修改了这些文件，直接 `git add <file>` 会把无关 WIP 一并提交。

**执行策略**：每个 Task 完成后用 `git add -p` 只暂存本任务的 hunk（interactive 或 `git add -p <file>` 后逐块选择）；无法干净切分时**停下来询问用户**（他们的 WIP，如何归属由用户决定）。新文件（`IELTSPolishWindow.tsx`）与 `useUIStore.ts`（纯整文件替换）可直接整文件暂存。

## Risks

| 风险 | 缓解 |
| --- | --- |
| 工作区 WIP 混入提交 | 上述 Git 策略；必要时暂停询问用户 |
| write/edit 工具在 virtiofs 上 EPERM（原子写失败） | 用 bash heredoc 写零替换场景；小改动用 edit 工具，失败即转 bash |
| `text-red` 等 token 不确定 | Task 8 验证清单第 7 条核对 tailwind.config.js 色板后统一 |
| 防抖 800ms/8 字符体感不佳 | 参数集中在组件常量区（一个函数内），后续按反馈微调 |
| 动态 chip 重复/跑偏 | openai 端 prompt 约束 + `_parsePolishDirections` 去重限幅兜底 |
| Escape 与 CommandPalette 等全局键冲突 | 窗口内 keydown 仅在 `polishOpen` 且组件挂载时生效，行为独立 |

## Retirement

- 本功能为纯新增，无旧路径淘汰；回滚 = 逆序 revert 各 Task 提交（`sg-ui` 增量字段与 `ielts_polish` 类别对旧数据无害，无需迁移清理）。
- 未来若做「润色历史持久化」再评估独立 store，当前不预建。

---

## 计划期检查（紧凑记录）

```text
BaselineUsageDraft:
- Required baseline refs: spec brief、initial-baseline、AGENTS.md、TodayPlanRefinePopover/mockEngine/openaiProvider 参考实现
- Delivered context refs: （host 注入：AGENTS.md/CLAUDE.md 已注入会话）
- Acknowledged before plan refs: spec brief（用户审阅通过）、AGENTS.md 硬约定
- Cited in plan refs: spec §2~§8、基线 §5.1/§9、AGENTS.md 命令/约定节
- Missing refs: 无
- Decision: continue

Existence Check:
- Proposed new surface: IELTSPolishWindow.tsx 组件文件；AIProvider 两个新方法；InteractionCategory 新成员
- Existing owner / reuse candidate: Layout 全局浮层点（NotePreviewLayer 先例）、useUIStore（持久化）、provider 双实现模式、History CATEGORY_OPTIONS 模式
- Why existing surface is insufficient: 组件 UI 需独立文件承载（约 370 行，塞 Layout 会膨胀）；AI 能力必须按约定进 provider；记录类别必须新增成员
- Creation proof: spec §3/§4/§7 用户逐项批准；契约扩展为加法、无退役面
- Entropy / retirement impact: 低——全部复用既有 owner，无新 store/无新适配层；回滚 = 逆序 revert
- Decision: add-with-proof（组件文件）/ reuse-existing（其余全部走既有 owner）

Architecture Integrity Lens:
- Invariant: AI 能力只经 AIProvider 暴露；持久化只走 sg-* 节流 store；页面层不得拼 prompt
- Canonical owner / contract: provider.ts = AI 契约 owner；useUIStore = 全局 UI 状态 owner；Layout = 全局浮层挂载 owner
- Responsibility overlap: 与 correctWriting（整篇打分+逐句建议）无重叠——本功能是句子级多轮润色；与 TodayPlanRefinePopover 仅 UI 风格同源，无逻辑共享
- Higher-level simplification: 无（对话状态关窗即清是 spec 决策，不引入持久化耦合）
- Verdict: aligned，无新增重复 owner

Plan-Time Complexity Check:
- Target files: 1 新建（~370 行）+ 7 修改（provider/types/mock/openai/uiStore/Layout/History，均为小增量）
- Existing size / shape signals: provider.ts 168 行、useUIStore 26 行、Layout 188 行——低压力
- Budget result: within-budget（medium 偏低）
- Recommendation: edit-in-place；组件独立文件不拆子目录（单文件单元，内部子组件同文件）
```

## Execution Readiness View

- **Intent Lock**: spec `2026-08-18-ielts-polish-floating-window-brief.md` §2 交互契约逐条已由用户拍板；本计划不新增契约
- **Scope Fence**: 不做 spec §9 非目标（逐句 diff/历史持久化/系统级悬浮/新句子按钮/联网搜索）
- **Baseline Lock**: AGENTS.md（双实现/持久化/验证）+ 初始基线 §9 兼容边界
- **Approved Behavior**: 首轮防抖出 chip → 点即发送 → 整段润色 + 折叠点评 + 复制整段；记录 `ielts_polish`
- **Owner / Contract Constraints**: AIProvider 只增不改；页面层只用 `getAIProvider()`；`sg-` 前缀持久化
- **Compatibility Boundary**: `sg-ui` 增量、`InteractionCategory` 只增、`DATA_VERSION` 不动、`harmony/` 零改动
- **Retirement Boundary**: 纯新增；回滚 = 逆序 revert；旧数据无迁移负担
- **Task Batches**: T1 契约 → T2/T3 双实现 → T4 store → T5 组件 → T6 Layout → T7 History → T8 验证
- **Test Obligations**: 无测试框架；每 Task `npm run build && npm run lint` + T8 手动清单
- **Review Gates**: 每 Task 验证通过后提交一次；T5/T6 为行为面，提交前自查 spec §5/§8 对照
- **Drift / Rewind Rules**: 任何 Task 验证失败 → 只修该 Task，不回改已批准 spec；确需改 spec → 停下问用户
- **Evidence Required Before Completion**: T8 构建/lint 通过 + 手动清单 12 项全过 + 基线 §6 登记提交
- **Advisory Boundary**: 本视图为执行引导；完成权归属用户验收，不产生自动授权
