import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Check, Search, Send, Sparkles, X } from 'lucide-react'
import type { PlanItem } from '@/types'
import type { AIChatMessage } from '@/ai/provider'
import { getAIProvider } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { PLAN_PRIORITY_UI } from '@/lib/plan'
import { cn, uid } from '@/lib/utils'
import { notify } from '@/lib/toast'
import { useClickOutside } from '@/hooks/use-click-outside'
import AutoLink from '@/components/shared/AutoLink'

interface ChatMsg {
  id: string
  role: 'user' | 'assistant'
  text: string
  /** AI 回复附带的修改结果（1~N 条），可逐条应用 */
  planItems?: PlanItem[]
}

/**
 * 今日计划单条 AI 完善气泡：多轮对话，每条 AI 回复带独立「应用/放弃」。
 * 应用后由父组件 replacePlanItem 替换原条目。
 */
export default function RefinePopover({
  item,
  contextItems,
  fullPlanMarkdown,
  aiReady,
  onApply,
  onClose,
}: {
  item: PlanItem
  contextItems: PlanItem[]
  /** 今日计划完整笔记 Markdown（供 AI 整体理解当天计划） */
  fullPlanMarkdown?: string
  aiReady: boolean
  onApply: (newItems: PlanItem[]) => void
  onClose: () => void
}) {
  const { record } = useRecordInteraction()
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [input, setInput] = useState('')
  const [loading, setLoading] = useState(false)
  // 联网搜索默认开启：找资料/文章场景是主用法，手动关闭反而少见
  const [webSearchOn, setWebSearchOn] = useState(true)
  const [suggestion, setSuggestion] = useState<string | null>(null)
  const [suggesting, setSuggesting] = useState(false)
  const listRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)

  // 打开时自动生成贴合当前条目的例句（同一会话只生成一次；mock 引擎跳过，失败静默隐藏）
  useEffect(() => {
    const provider = getAIProvider()
    if (provider.name === 'mock') return
    const ctrl = new AbortController()
    setSuggesting(true)
    record(
      'plan',
      `AI 生成计划完善示例 · ${item.text}`,
      provider.chat(
        [
          {
            role: 'system',
            content:
              '你是计划完善指令示例生成器。下面是一条「今日计划」条目，请输出 1 条用户最可能对它说的完善指令（可朝拆解步骤、补充耗时、调整优先级、丰富细节等方向），不超过 12 个字，直接输出指令本身：不要引号、不要前缀、不要解释。',
          },
          { role: 'user', content: item.note ? `${item.text}（备注：${item.note}）` : item.text },
        ],
        { signal: ctrl.signal },
      ),
      { kind: 'refine-suggestion' },
    )
      .then((s) =>
        setSuggestion(
          s
            .trim()
            .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
            .slice(0, 24),
        ),
      )
      .catch(() => {
        /* 生成失败静默隐藏例句，不打扰用户 */
      })
      .finally(() => setSuggesting(false))
    return () => ctrl.abort()
  }, [item.text, item.note, record])

  // 点击气泡外部关闭
  useClickOutside(boxRef, onClose)

  // 新消息后滚动到底部
  useEffect(() => {
    const el = listRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [messages, loading])

  const send = async () => {
    const text = input.trim()
    if (!text || loading) return
    // 前序对话转为 provider 消息历史（AI 回复附带其结果摘要，供多轮连贯）
    const history: AIChatMessage[] = messages.map((m) => ({
      role: m.role,
      content: m.planItems ? `${m.text}（结果：${m.planItems.map((p) => p.text).join('；')}）` : m.text,
    }))
    setMessages((msgs) => [...msgs, { id: uid('cm'), role: 'user', text }])
    setInput('')
    setLoading(true)
    try {
      const result = await record(
        'plan',
        `${item.text}\n完善指令：${text}`,
        getAIProvider().refinePlanItem({
          item,
          context: contextItems,
          fullPlanMarkdown,
          instruction: text,
          history,
          search: webSearchOn,
        }),
      )
      setMessages((msgs) => [
        ...msgs,
        { id: uid('cm'), role: 'assistant', text: result.reply, planItems: result.planItems },
      ])
    } catch (err) {
      // 搜索失败/无桥等明确错误直接透传给用户
      notify.error(err instanceof Error ? err.message : 'AI 完善失败，请稍后重试')
    } finally {
      setLoading(false)
    }
  }

  return (
    <motion.div
      ref={boxRef}
      initial={{ opacity: 0, scale: 0.96, y: -6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -6 }}
      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      style={{ transformOrigin: 'top right' }}
      className="absolute right-0 top-full z-30 mt-1 w-[380px] rounded-lg border border-line bg-surface shadow-lg transition-shadow duration-200 hover:shadow-ai"
    >
      {/* 头部 */}
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <Sparkles size={14} className="text-ai-500" />
          <span className="text-body font-medium text-ink-700">AI 完善</span>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-xs text-ink-400">修改后替换原条目</span>
        </div>
        <button onClick={onClose} aria-label="关闭" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>

      {/* 消息区 */}
      <div ref={listRef} className="max-h-[264px] space-y-2.5 overflow-y-auto px-4 py-3">
        {messages.length === 0 && (
          <div className="text-sm leading-5 text-ink-400">
            <p>对「{item.text}」说点什么</p>
            {suggesting ? (
              <p className="mt-1 flex items-center gap-1.5 text-xs text-ink-300">
                <Sparkles size={11} className="animate-pulse text-ai-500" />
                正在生成示例指令…
              </p>
            ) : (
              suggestion && (
                <button
                  onClick={() => {
                    setInput(suggestion)
                    inputRef.current?.focus()
                  }}
                  className="mt-1.5 block w-full rounded-sm bg-subtle px-2.5 py-1.5 text-left text-ink-500 transition-colors hover:bg-ai-100 hover:text-ai-600"
                >
                  例如：「{suggestion}」
                </button>
              )
            )}
          </div>
        )}
        <AnimatePresence initial={false}>
          {messages.map((m) => (
            <motion.div
              key={m.id}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.16 }}
              className={cn('flex', m.role === 'user' ? 'justify-end' : 'justify-start')}
            >
              {m.role === 'assistant' ? (
                <div className="max-w-[85%] rounded-md border border-line bg-subtle px-3 py-2">
                  <p className="whitespace-pre-wrap text-sm leading-5 text-ink-700">
                    <AutoLink text={m.text} />
                  </p>
                  {m.planItems && m.planItems.length > 0 && (
                    <>
                      <ul className="mt-2 space-y-1.5">
                        {m.planItems.map((pi) => {
                          const p = PLAN_PRIORITY_UI[pi.priority]
                          return (
                            <li key={pi.id} className="flex items-start gap-1.5 text-sm leading-5 text-ink-900">
                              <span className="mt-1 h-3.5 w-3.5 shrink-0 rounded-full border-[1.5px] border-line-strong" />
                              <span className="min-w-0 flex-1">
                                <AutoLink text={pi.text} className="block" />
                                {pi.note && (
                                  <span className="block text-xs text-ink-400">
                                    <AutoLink text={`备注：${pi.note}`} />
                                  </span>
                                )}
                              </span>
                              <span
                                className="mt-0.5 inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-[10px] font-medium"
                                style={{ backgroundColor: p.bg, color: p.color }}
                              >
                                <span className="h-1 w-1 rounded-full" style={{ backgroundColor: p.dot }} />
                                {p.label}
                              </span>
                            </li>
                          )
                        })}
                      </ul>
                      <div className="mt-2 flex justify-end gap-1.5 border-t border-line pt-2">
                        <button
                          onClick={() => setMessages((msgs) => msgs.filter((x) => x.id !== m.id))}
                          className="rounded-sm px-2 py-1 text-xs text-ink-400 hover:bg-surface"
                        >
                          放弃
                        </button>
                        <button
                          onClick={() => onApply(m.planItems!)}
                          className="rounded-sm bg-ai-500 px-2.5 py-1 text-xs font-medium text-white hover:bg-ai-600"
                        >
                          <Check size={11} className="mr-0.5 inline" />
                          应用
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div className="max-w-[85%] rounded-md bg-ai-100 px-3 py-2 text-sm leading-5 text-ink-900">{m.text}</div>
              )}
            </motion.div>
          ))}
        </AnimatePresence>
        {loading && (
          <motion.p
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            className="flex items-center gap-1.5 text-sm text-ink-400"
          >
            <Sparkles size={12} className="animate-pulse text-ai-500" />
            {webSearchOn ? '联网搜索中…' : '思考中…'}
          </motion.p>
        )}
      </div>

      {/* 输入区 */}
      <div className="flex items-center gap-2 border-t border-line px-4 py-3">
        {aiReady ? (
          <>
            <button
              onClick={() => setWebSearchOn((v) => !v)}
              aria-label="联网搜索"
              aria-pressed={webSearchOn}
              title="联网搜索（仅鸿蒙应用内可用）：开启后本轮先搜索再回答"
              className={cn(
                'inline-flex items-center justify-center rounded-full border p-1.5 transition-all duration-150',
                webSearchOn
                  ? // 开启：整个按钮实心紫色 + 发光，一眼可辨
                    'border-ai-500 bg-ai-500 text-white shadow-ai hover:bg-ai-600'
                  : 'border-line-strong text-ink-400 hover:border-ai-400 hover:bg-ai-100 hover:text-ai-500',
              )}
            >
              <Search size={13} />
            </button>
            <input
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void send()
                if (e.key === 'Escape') onClose()
              }}
              placeholder="输入指令，Enter 发送…"
              autoFocus
              className="min-w-0 flex-1 bg-transparent text-sm text-ink-900 outline-none placeholder:text-ink-300"
            />
            <button
              onClick={() => void send()}
              disabled={!input.trim() || loading}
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
