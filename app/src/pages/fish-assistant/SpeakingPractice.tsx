import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { ArrowRight, Clock, Loader2, Sparkles } from 'lucide-react'
import type { SpeakingQuestion } from '@/types'
import { ActionButton, CardHead, EASE, FeatureCard, fieldClass } from './ui'
import { PART_LABELS } from './speaking'

/** 口语页强调色：开口说 = 绿 */
const A = 'ok' as const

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

  if (!q) return null

  const mm = String(Math.floor(elapsed / 60)).padStart(2, '0')
  const ss = String(elapsed % 60).padStart(2, '0')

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

      {/* 题目 */}
      <motion.div
        key={q.id}
        initial={{ opacity: 0, y: 10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.3, ease: EASE }}
        className="mt-5"
      >
        <p className="text-lg font-semibold leading-7 text-ink-900">{q.question}</p>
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
