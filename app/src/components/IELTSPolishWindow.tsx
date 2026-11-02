import { useCallback, useEffect, useRef, useState } from 'react'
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

/** 消息模型：首轮 user 消息显示段落（可带方向标签）；后续轮显示指令文本；AI 回复附带润色结果 */
interface PolishMsg {
  id: string
  role: 'user' | 'assistant'
  text: string
  /** 首轮 user 消息的方向标签 */
  direction?: string
  /** 后续轮 user 消息：展示用户实际输入的指令而非重复首段 */
  isInstruction?: boolean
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

function clampPos(pos: { x: number; y: number }, h = 320): { x: number; y: number } {
  const x = Math.min(Math.max(EDGE, pos.x), Math.max(EDGE, window.innerWidth - WINDOW_W - EDGE))
  const y = Math.min(Math.max(EDGE, pos.y), Math.max(EDGE, window.innerHeight - h - EDGE))
  // 未越界时返回原引用，避免触发多余的状态写入/重渲染
  if (x === pos.x && y === pos.y) return pos
  return { x, y }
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
          {msg.isInstruction ? (
            <span className="mb-1 inline-block rounded-full bg-ai-500 px-1.5 py-0.5 text-[10px] font-medium text-white">
              指令
            </span>
          ) : (
            msg.direction && (
              <span className="mb-1 inline-block rounded-full bg-ai-500 px-1.5 py-0.5 text-[10px] font-medium text-white">
                方向：{msg.direction}
              </span>
            )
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
  const winRef = useRef<HTMLDivElement>(null)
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
      record(
        'ielts_polish',
        `润色方向建议\n${text.slice(0, 160)}`,
        getAIProvider().suggestPolishDirections({ text }, { signal: ctrl.signal }),
        { kind: 'directions' },
      )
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
  }, [input, subject])

  /* ---- 输入框随内容自适应高度（上限见 CSS max-h，超过后内部滚动） ---- */
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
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

  /* ---- 清空会话：关窗/关闭雅思模式时执行（spec：对话关窗即清，重开即新会话）；「新段落」按钮手动触发 ---- */
  const clearSession = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = null
    }
    suggestAbortRef.current?.abort()
    polishAbortRef.current?.abort()
    setSubject(null)
    setMessages([])
    setInput('')
    setChips([])
    setLoading(false)
  }, [])
  const windowHidden = !ieltsEnabled || !polishOpen
  useEffect(() => {
    if (windowHidden) clearSession()
  }, [windowHidden, clearSession])

  /* ---- 窗口高度变化（内容增减/视口 resize）时钳制位置，保证底边不越出视口 ---- */
  useEffect(() => {
    const el = winRef.current
    if (!el) return
    const onResize = () => {
      const p = useUIStore.getState().polishPos
      if (!p) return
      setPolishPos(clampPos(p, el.offsetHeight))
    }
    const ro = new ResizeObserver(onResize)
    ro.observe(el)
    window.addEventListener('resize', onResize)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', onResize)
    }
    // 仅随窗口开合重建 observer；位置每次从 store 读最新值，避免重建触发初始回调形成写入循环
  }, [polishOpen, ieltsEnabled, setPolishPos])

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
    // 首轮：用户气泡 = 段落（chips 时带方向标签）；后续轮：气泡 = 用户实际输入的指令
    const isFirstRound = !subject
    setSubject(currentSubject)
    setInput('')
    setChips([])
    setMessages((msgs) => [
      ...msgs,
      isFirstRound
        ? { id: uid('pm'), role: 'user', text: currentSubject, direction: rawInstruction ?? undefined }
        : { id: uid('pm'), role: 'user', text: instruction, isInstruction: true },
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
    const h = winRef.current?.offsetHeight ?? 320
    setPolishPos(clampPos({ x: e.clientX - dragRef.current.dx, y: e.clientY - dragRef.current.dy }, h))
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
      ref={winRef}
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
      <div ref={listRef} className="max-h-[40dvh] min-h-0 flex-1 space-y-2.5 overflow-y-auto px-4 py-3">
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

      {/* 已锁定段落：提示可继续发指令，或另起新段落 */}
      {subject && (
        <div className="flex items-center gap-2 border-t border-line px-4 py-2">
          <span className="min-w-0 flex-1 truncate text-xs text-ink-400" title={subject}>
            锁定段落：{subject}
          </span>
          <button
            onClick={clearSession}
            className="shrink-0 rounded-full border border-line bg-subtle px-2.5 py-1 text-xs text-ink-500 transition-colors hover:border-ai-400 hover:text-ai-600"
          >
            新段落
          </button>
        </div>
      )}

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
              className="max-h-[30dvh] min-w-0 flex-1 resize-none overflow-y-auto bg-transparent text-sm leading-5 text-ink-900 outline-none placeholder:text-ink-300"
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
