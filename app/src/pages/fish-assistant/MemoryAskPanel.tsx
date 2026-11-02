import { useCallback, useEffect, useRef, useState } from 'react'
import { Link, useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import { ArrowRight, Loader2, Search, SendHorizontal, Square, TriangleAlert } from 'lucide-react'

import { isAbortError } from '@/ai'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { planDateLabel } from '@/lib/date'
import { askMemory, describeMemoryIntent, type MemoryIntent } from '@/lib/memory/retrieve'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useAIReady } from '@/store/useSettingsStore'
import { useMemoryStore } from '@/store/useMemoryStore'
import type { DayMemory, EventBlock } from '@/types/memory'

/**
 * 记忆检索面板（M6 / spec §8.5）。
 *
 * 与小助手对话页的分工：回忆书对话（useChatStore）回答的是「便签里写了什么」，
 * 这里回答的是「我实际做过什么」——只检索自动记录产出的 L1 事件块与**已确认**的 L2 日记忆。
 * 问答历史不持久化：面板关掉即清空，避免和回忆书对话的历史混淆。
 */
interface AskItem {
  id: string
  question: string
  intent: MemoryIntent
  answer: string
  sources: EventBlock[]
  days: DayMemory[]
  /** 因上下文预算被省略的块数 */
  truncatedBlocks: number
  status: 'streaming' | 'done' | 'error' | 'aborted'
}

/** 空意图占位：检索完成前先渲染问句，完成后再回填真实意图 */
const EMPTY_INTENT: MemoryIntent = {
  from: '',
  to: '',
  categories: [],
  projects: [],
  keywords: [],
  raw: '',
  timeLabel: '',
}

const SUGGESTIONS = ['今天做了什么', '上周有哪些会议', '昨天写了什么文档', '最近一个月都做了什么']

interface AskCardProps {
  item: AskItem
  onOpenDate: (dateKey: string) => void
}

/** 单条问答：问句 + 检索条件回显 + 回答 + 来源 chips */
function AskCard({ item, onOpenDate }: AskCardProps) {
  const empty = item.status === 'done' && item.sources.length === 0 && item.days.length === 0

  return (
    <article className="rounded-xl border border-line bg-surface p-4 shadow-card">
      <div className="flex items-start gap-2">
        <span className="mt-[3px] shrink-0 rounded-sm bg-brand-50 px-1.5 py-0.5 text-sm font-medium leading-[18px] text-brand-700">
          问
        </span>
        <p className="min-w-0 flex-1 text-body leading-[22px] text-ink-900">{item.question}</p>
      </div>

      {item.status === 'done' && (
        <p className="mt-1.5 pl-8 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
          {item.intent.from} 至 {item.intent.to} · {describeMemoryIntent(item.intent)}
          {item.truncatedBlocks > 0 ? `｜上下文已省略较早的 ${item.truncatedBlocks} 条` : ''}
        </p>
      )}

      {item.status === 'streaming' && !item.answer && (
        <p className="mt-3 flex items-center gap-2 pl-8 text-sm leading-[18px] text-ink-400">
          <Loader2 size={13} className="animate-spin" />
          正在检索记忆…
        </p>
      )}

      {empty ? (
        <div className="mt-3 ml-8 rounded-md border border-dashed border-line-strong bg-subtle px-3 py-2.5">
          <p className="text-body text-ink-700">这段时间没有已确认的记忆。</p>
          <p className="mt-1 text-sm leading-[18px] text-ink-500">
            可能是这几天的日记忆还没确认，也可能范围里确实没有记录。确认后在时间线里就能被检索到。
          </p>
          <Link
            to={`/memory?date=${item.intent.to}`}
            className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-brand-600 hover:underline"
          >
            打开时间线
            <ArrowRight size={12} />
          </Link>
        </div>
      ) : (
        item.answer && (
          <div className="mt-3 ml-8">
            <MarkdownRenderer highlight={false}>{item.answer}</MarkdownRenderer>
          </div>
        )
      )}

      {item.status === 'aborted' && <p className="mt-2 ml-8 text-sm leading-[18px] text-ink-400">（已停止生成）</p>}
      {item.status === 'error' && <p className="mt-2 ml-8 text-sm leading-[18px] text-red">检索失败，请重试。</p>}

      {(item.sources.length > 0 || item.days.length > 0) && (
        <div className="mt-3 ml-8">
          <p className="text-sm font-medium tracking-[0.06em] text-ink-400">来源</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {item.sources.map((block) => (
              <button
                key={block.id}
                type="button"
                onClick={() => onOpenDate(block.dateKey)}
                title={`${block.title}｜${block.category}`}
                className="inline-flex h-6 max-w-[300px] items-center gap-1.5 rounded-full border border-line bg-subtle px-2.5 text-sm font-medium text-ink-500 transition-colors duration-150 hover:border-brand-300 hover:bg-brand-50 hover:text-brand-700"
              >
                <span className="shrink-0 text-ink-400">{planDateLabel(block.dateKey)}</span>
                <span className="truncate">{block.title}</span>
              </button>
            ))}
            {item.days.map((day) => (
              <button
                key={day.dateKey}
                type="button"
                onClick={() => onOpenDate(day.dateKey)}
                title={day.overview}
                className="inline-flex h-6 max-w-[300px] items-center gap-1.5 rounded-full border border-ai-100 bg-ai-50 px-2.5 text-sm font-medium text-ai-600 transition-colors duration-150 hover:border-ai-300 hover:bg-ai-100"
              >
                <span className="shrink-0">日记忆</span>
                <span className="shrink-0">{planDateLabel(day.dateKey)}</span>
              </button>
            ))}
          </div>
        </div>
      )}
    </article>
  )
}

/**
 * 记忆检索面板：输入框 + 最近问答 + 来源 chips。
 * 数据面：只读 useMemoryStore 的快照（blocks / days / profile），检索与上下文构建都在 retrieve.ts。
 */
export default function MemoryAskPanel() {
  const navigate = useNavigate()
  const aiReady = useAIReady()
  const [input, setInput] = useState('')
  const [focused, setFocused] = useState(false)
  const [busy, setBusy] = useState(false)
  const [items, setItems] = useState<AskItem[]>([])
  const abortRef = useRef<AbortController | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const endRef = useRef<HTMLDivElement>(null)

  // 自动增高（1~5 行，行高 22px）
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 22), 110)}px`
  }, [input])

  // 面板卸载时中止在途请求
  useEffect(() => () => abortRef.current?.abort(), [])

  // 新增问答后滚到最新一条（流式追加不重复滚动，避免打断阅读）
  useEffect(() => {
    if (!items.length) return
    endRef.current?.scrollIntoView({ block: 'nearest' })
  }, [items.length])

  const canSend = aiReady && !busy && input.trim().length > 0

  const run = useCallback(async (question: string) => {
    const q = question.trim()
    if (!q || abortRef.current) return
    const controller = new AbortController()
    abortRef.current = controller
    setInput('')
    setBusy(true)

    const itemId = `ask_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`
    setItems((prev) => [
      ...prev,
      {
        id: itemId,
        question: q,
        intent: { ...EMPTY_INTENT, raw: q },
        answer: '',
        sources: [],
        days: [],
        truncatedBlocks: 0,
        status: 'streaming',
      },
    ])
    const patch = (next: Partial<AskItem>) =>
      setItems((prev) => prev.map((item): AskItem => (item.id === itemId ? { ...item, ...next } : item)))

    try {
      // 取当前快照：store 只存有效版本块，days 里 pending 的会在 retrieve 层被排除
      const snapshot = useMemoryStore.getState()
      const result = await askMemory(q, snapshot, {
        signal: controller.signal,
        onToken: (_chunk, fullText) => patch({ answer: fullText }),
      })
      patch({
        intent: result.intent,
        answer: result.answer,
        sources: result.sources,
        days: result.days,
        truncatedBlocks: result.truncatedBlocks,
        status: 'done',
      })
    } catch (err) {
      if (isAbortError(err)) {
        setItems((prev) =>
          prev.map((item): AskItem =>
            item.id === itemId ? { ...item, status: 'aborted', answer: item.answer || '（已停止生成）' } : item,
          ),
        )
      } else {
        setItems((prev) =>
          prev.map((item): AskItem =>
            item.id === itemId ? { ...item, status: 'error', answer: '记忆检索失败，请稍后重试。' } : item,
          ),
        )
        notify.error('记忆检索失败，请稍后重试')
      }
    } finally {
      abortRef.current = null
      setBusy(false)
    }
  }, [])

  const ask = useCallback(() => {
    if (!canSend) return
    void run(input)
  }, [canSend, input, run])

  const stop = useCallback(() => abortRef.current?.abort(), [])

  const openDate = useCallback((dateKey: string) => navigate(`/memory?date=${dateKey}`), [navigate])

  return (
    <div className="col-span-12 flex flex-col gap-4">
      {/* 说明 + 输入 */}
      <section className="rounded-xl border border-line bg-surface p-4 shadow-card">
        <div className="flex items-start gap-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ai-50 text-ai-500">
            <Search size={15} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-body font-semibold text-ink-900">问记忆</h3>
            <p className="mt-0.5 text-sm leading-[18px] text-ink-500">
              从自动记录里检索近 30 天的事件块与已确认的日记忆；未确认的日记忆不会出现在回答里。
            </p>
          </div>
        </div>

        {/* AI 未配置：禁用输入并引导去设置 */}
        {!aiReady && (
          <div className="mt-3 flex items-center gap-2 rounded-md border border-amber bg-amber-soft px-3 py-2 text-sm leading-[18px] text-ink-700">
            <TriangleAlert size={14} className="shrink-0 text-amber" />
            <span>
              记忆检索需要真实 AI 服务 ·{' '}
              <Link to="/settings" className="font-medium text-amber hover:underline">
                去设置里配置 →
              </Link>
            </span>
          </div>
        )}

        <div
          className={cn(
            'mt-3 rounded-xl border-[1.5px] bg-surface px-4 pb-2.5 pt-3 shadow-card transition-all duration-200',
            focused && aiReady ? '-translate-y-0.5 border-ai-500 shadow-ai' : 'border-line-strong',
          )}
        >
          <textarea
            ref={textareaRef}
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            rows={1}
            disabled={!aiReady || busy}
            aria-label="向记忆提问"
            placeholder={aiReady ? '例如：上周有哪些会议？（Enter 发送，Shift+Enter 换行）' : 'AI 服务未配置，暂不能提问'}
            className="block w-full resize-none bg-transparent text-md leading-[22px] text-ink-900 outline-none placeholder:text-ink-400 disabled:cursor-not-allowed"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                if (!canSend) return
                e.preventDefault()
                ask()
              }
            }}
          />
          <div className="mt-2 flex items-center justify-between border-t border-line pt-2.5">
            <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              回答只依据检索到的记忆，并标注来源
            </span>
            {busy ? (
              <motion.button
                type="button"
                aria-label="停止生成"
                onClick={stop}
                whileHover={{ scale: 1.06 }}
                whileTap={{ scale: 0.94 }}
                className="flex h-9 w-9 items-center justify-center rounded-full bg-red text-white shadow-btn"
              >
                <Square size={13} fill="currentColor" />
              </motion.button>
            ) : (
              <motion.button
                type="button"
                aria-label="发送"
                onClick={ask}
                disabled={!canSend}
                whileHover={canSend ? { scale: 1.06 } : undefined}
                whileTap={canSend ? { scale: 0.94 } : undefined}
                className="flex h-9 w-9 items-center justify-center rounded-full text-white shadow-btn transition-opacity duration-150 disabled:cursor-not-allowed disabled:opacity-40"
                style={{
                  backgroundImage: canSend ? 'var(--ai-gradient)' : undefined,
                  backgroundColor: canSend ? undefined : 'var(--ink-300)',
                }}
              >
                <SendHorizontal size={16} />
              </motion.button>
            )}
          </div>
        </div>

        {/* 推荐问法：只在还没问过时给引导 */}
        {items.length === 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className="text-sm leading-[18px] text-ink-400">试试：</span>
            {SUGGESTIONS.map((suggestion) => (
              <button
                key={suggestion}
                type="button"
                onClick={() => void run(suggestion)}
                disabled={!aiReady || busy}
                className="inline-flex h-6 items-center rounded-full bg-subtle px-2.5 text-sm font-medium text-ink-500 transition-colors duration-150 hover:bg-brand-50 hover:text-brand-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                {suggestion}
              </button>
            ))}
          </div>
        )}
      </section>

      {/* 最近问答（不持久化，关掉面板即清空） */}
      {items.length > 0 && (
        <section className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold tracking-[0.06em] text-ink-400">本次检索</h3>
          {items.map((item) => (
            <AskCard key={item.id} item={item} onOpenDate={openDate} />
          ))}
          <div ref={endRef} />
        </section>
      )}
    </div>
  )
}
