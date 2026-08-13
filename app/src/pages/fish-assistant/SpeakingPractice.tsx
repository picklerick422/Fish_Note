import { useEffect, useRef, useState } from 'react'
import type { RefObject } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { ArrowRight, Clock, Lightbulb, ListOrdered, Loader2, RefreshCw, Sparkles, X } from 'lucide-react'
import type { SpeakingAssistInput, SpeakingQuestion } from '@/types'
import { getAIProvider } from '@/ai'
import { isAbortError } from '@/ai/provider'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useAIReady } from '@/store/useSettingsStore'
import { useClickOutside } from '@/hooks/use-click-outside'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { ActionButton, CardHead, EASE, FeatureCard, fieldClass } from './ui'
import { PART_LABELS } from './speaking'

/** 口语页强调色：开口说 = 绿 */
const A = 'ok' as const

/** AI 辅助类型：思路提示（中文主导 + 英文词句）/ 答题大纲（英文骨架 + 中文注释） */
type AssistKind = 'hint' | 'outline'

interface SpeakingPracticeProps {
  group: SpeakingQuestion[]
  index: number
  answers: Record<string, string>
  /** 评分提交中（禁用操作并显示 loading） */
  submitting: boolean
  onAnswerChange: (questionId: string, text: string) => void
  onNext: () => void
  onSubmit: () => void
  onEarlySubmit: () => void
}

/** 组题连答的练习视图：题目 + 作答框 + 进度；Part 2 附话题卡要点与参考计时 */
export default function SpeakingPractice({
  group,
  index,
  answers,
  submitting,
  onAnswerChange,
  onNext,
  onSubmit,
  onEarlySubmit,
}: SpeakingPracticeProps) {
  const q = group[index]
  const total = group.length
  const isLast = index === total - 1
  const text = q ? (answers[q.id] ?? '') : ''
  const canAdvance = text.trim().length > 0
  // 提前提交可用：已有非空作答（当前或之前的题）
  const hasContent = Object.values(answers).some((a) => a.trim())

  // Part 2 参考计时：进入本题时清零起算，仅展示不锁定（elapsed 由 interval 驱动，渲染期不读时钟）
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    setElapsed(0)
  }, [q?.id])
  useEffect(() => {
    if (q?.part !== 'part2') return
    const i = setInterval(() => setElapsed((e) => e + 1), 1000)
    return () => clearInterval(i)
  }, [q?.part])

  /* ── AI 辅助（思路提示 / 答题大纲）── */
  const { record } = useRecordInteraction()
  const aiReady = useAIReady()
  // 生成结果按题缓存：本次练习内反复打开秒开；切题不丢，退出/提交后组件卸载自动清空
  const [hints, setHints] = useState<Record<string, string>>({})
  const [outlines, setOutlines] = useState<Record<string, string>>({})
  const [assistOpen, setAssistOpen] = useState<AssistKind | null>(null)
  const [generating, setGenerating] = useState<AssistKind | null>(null)
  const assistBoxRef = useRef<HTMLDivElement>(null)
  const abortRef = useRef<AbortController | null>(null)

  // 切题：关闭弹窗并中止未完成的生成，避免结果错挂到别的题上
  useEffect(() => {
    setAssistOpen(null)
    abortRef.current?.abort()
    abortRef.current = null
    setGenerating(null)
  }, [q?.id])

  useClickOutside(assistBoxRef, () => setAssistOpen(null))

  const runAssist = async (kind: AssistKind) => {
    if (!q || generating) return
    // 先开弹窗（有缓存立即展示；无缓存先显示「生成中…」）
    setAssistOpen(kind)
    const cached = kind === 'hint' ? hints[q.id] : outlines[q.id]
    if (cached) return
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setGenerating(kind)
    try {
      const input: SpeakingAssistInput = { part: q.part, topic: q.topic, question: q.question, prompts: q.prompts }
      const output = await record(
        'ielts_speak',
        `AI ${kind === 'hint' ? '思路提示' : '答题大纲'} · ${q.question.slice(0, 20)}`,
        kind === 'hint'
          ? getAIProvider().speakingHint(input, { signal: ctrl.signal })
          : getAIProvider().speakingOutline(input, { signal: ctrl.signal }),
      )
      if (kind === 'hint') setHints((m) => ({ ...m, [q.id]: output }))
      else setOutlines((m) => ({ ...m, [q.id]: output }))
    } catch (err) {
      if (!isAbortError(err)) {
        setAssistOpen(null)
        notify.error(`AI ${kind === 'hint' ? '提示' : '大纲'}生成失败，请稍后重试`)
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null
      setGenerating(null)
    }
  }

  /** 重新生成：清掉当前题缓存后重新调用 */
  const regenerate = (kind: AssistKind) => {
    if (!q) return
    if (kind === 'hint') setHints((m) => { const n = { ...m }; delete n[q.id]; return n })
    else setOutlines((m) => { const n = { ...m }; delete n[q.id]; return n })
    void runAssist(kind)
  }

  if (!q) return null

  const mm = String(Math.floor(elapsed / 60)).padStart(2, '0')
  const ss = String(elapsed % 60).padStart(2, '0')
  const assistContent = assistOpen === 'hint' ? hints[q.id] : outlines[q.id]

  return (
    <FeatureCard span="col-span-12 xl:col-span-10 xl:col-start-2" index={0}>
      <CardHead
        title={`${PART_LABELS[q.part]} · ${q.topic}`}
        desc={`第 ${index + 1} / ${total} 题${q.part === 'part2' ? ' · 建议陈述 2 分钟（参考，不限制）' : ''}`}
        aside={
          q.part === 'part2' && (
            <span className="flex items-center gap-1.5 rounded-full bg-ok-soft px-2.5 py-1 text-xs font-medium text-ok tabular-nums">
              <Clock size={12} />
              {mm}:{ss}
            </span>
          )
        }
      />

      {/* 进度条 */}
      <div className="mt-4 flex h-1 w-full gap-1">
        {group.map((_, i) => (
          <div
            key={i}
            className={`h-full flex-1 rounded-full transition-colors duration-300 ${i <= index ? 'bg-ok' : 'bg-subtle'}`}
          />
        ))}
      </div>

      {/* 题目（AI 提示/大纲按钮与题文同行，长题自动换行到题文下方） */}
      <motion.div
        key={q.id}
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: EASE }}
        className="mt-5"
      >
        <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
          <p className="min-w-0 flex-1 text-lg font-semibold leading-7 text-ink-900">{q.question}</p>
          <div className="relative shrink-0">
            <div className="flex items-center gap-1.5">
              <span title={aiReady ? undefined : '配置 AI 后可用'} className={cn(!aiReady && 'cursor-not-allowed')}>
                <ActionButton
                  size="sm"
                  variant="soft"
                  accent={A}
                  icon={<Lightbulb size={13} />}
                  disabled={!aiReady || generating !== null}
                  onClick={(e) => {
                    // 阻止冒泡：弹窗已挂载，事件再冒到 document 会触发 useClickOutside 点外关闭
                    e.stopPropagation()
                    void runAssist('hint')
                  }}
                >
                  AI 提示
                </ActionButton>
              </span>
              <span title={aiReady ? undefined : '配置 AI 后可用'} className={cn(!aiReady && 'cursor-not-allowed')}>
                <ActionButton
                  size="sm"
                  accent={A}
                  icon={<ListOrdered size={13} />}
                  disabled={!aiReady || generating !== null}
                  onClick={(e) => {
                    e.stopPropagation()
                    void runAssist('outline')
                  }}
                >
                  AI 大纲
                </ActionButton>
              </span>
            </div>
            {/* AI 辅助弹窗（对齐首页「AI 完善」弹窗样式） */}
            <AnimatePresence>
              {assistOpen && (
                <AssistPopover
                  kind={assistOpen}
                  content={assistContent}
                  generating={generating === assistOpen}
                  onRegenerate={() => regenerate(assistOpen)}
                  onClose={() => setAssistOpen(null)}
                  boxRef={assistBoxRef}
                />
              )}
            </AnimatePresence>
          </div>
        </div>
        {q.prompts && q.prompts.length > 0 && (
          <div className="mt-3 rounded-lg border border-line bg-subtle p-4">
            <span className="flex items-center gap-1.5 text-sm font-medium text-ink-600">
              <Sparkles size={13} className="text-ok" />
              展开提示要点
            </span>
            <ul className="mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-2">
              {q.prompts.map((p, i) => (
                <li key={i} className="flex items-start gap-2 text-body text-ink-600">
                  <span className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
                  {p}
                </li>
              ))}
            </ul>
          </div>
        )}
      </motion.div>

      {/* 作答框 */}
      <textarea
        value={text}
        onChange={(e) => onAnswerChange(q.id, e.target.value)}
        placeholder={q.part === 'part2' ? '用英语写下你的陈述（打字作答，练表达与句式）…' : '用英语回答（打字作答，练表达与句式）…'}
        rows={7}
        className={`${fieldClass(A)} mt-4 resize-y leading-relaxed`}
      />

      {/* 操作行 */}
      <div className="mt-4 flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onEarlySubmit}
          disabled={!hasContent || submitting}
          className="text-sm font-medium text-ink-400 transition-colors hover:text-ink-600 disabled:pointer-events-none disabled:opacity-40"
        >
          提前结束并评分
        </button>
        <div className="flex items-center gap-3">
          <span className="text-sm tabular-nums text-ink-300">{text.length} 字符</span>
          {isLast ? (
            <ActionButton accent={A} onClick={onSubmit} disabled={!canAdvance || submitting} icon={submitting ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}>
              {submitting ? '评分中…' : '提交评分'}
            </ActionButton>
          ) : (
            <ActionButton accent={A} onClick={onNext} disabled={!canAdvance || submitting} icon={<ArrowRight size={16} />}>
              下一题
            </ActionButton>
          )}
        </div>
      </div>
    </FeatureCard>
  )
}

/* ═══ AI 辅助弹窗（锚定气泡：Sparkles 头部 + 关闭/重新生成 + 可滚动内容区） ═══ */
function AssistPopover({
  kind,
  content,
  generating,
  onRegenerate,
  onClose,
  boxRef,
}: {
  kind: AssistKind
  content?: string
  generating: boolean
  onRegenerate: () => void
  onClose: () => void
  boxRef: RefObject<HTMLDivElement | null>
}) {
  return (
    <motion.div
      ref={boxRef}
      initial={{ opacity: 0, scale: 0.96, y: -6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -6 }}
      transition={{ duration: 0.18, ease: EASE }}
      style={{ transformOrigin: 'top right' }}
      className="absolute right-0 top-full z-30 mt-2 w-[380px] max-w-[80vw] rounded-lg border border-line bg-surface shadow-lg"
    >
      {/* 头部 */}
      <div className="flex items-center justify-between border-b border-line px-4 py-3">
        <div className="flex items-center gap-2">
          <Sparkles size={14} className="text-ok" />
          <span className="text-body font-medium text-ink-700">
            {kind === 'hint' ? 'AI 思路提示' : 'AI 答题大纲'}
          </span>
          <span className="rounded-full bg-subtle px-2 py-0.5 text-xs text-ink-400">本次练习内可反复查看</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            onClick={onRegenerate}
            disabled={generating}
            aria-label="重新生成"
            title="重新生成"
            className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900 disabled:pointer-events-none disabled:opacity-40"
          >
            <RefreshCw size={13} />
          </button>
          <button onClick={onClose} aria-label="关闭" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
            <X size={14} />
          </button>
        </div>
      </div>

      {/* 内容区 */}
      <div className="max-h-[320px] overflow-y-auto px-4 py-3">
        {generating ? (
          <p className="flex items-center gap-1.5 text-sm text-ink-400">
            <Sparkles size={12} className="animate-pulse text-ok" />
            {kind === 'hint' ? '正在生成思路提示…' : '正在生成答题大纲…'}
          </p>
        ) : content ? (
          <MarkdownRenderer>{content}</MarkdownRenderer>
        ) : null}
      </div>
    </motion.div>
  )
}
