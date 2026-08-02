import { useState, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Sparkles, Trash2, ChevronDown, FileText, History } from 'lucide-react'
import type { WritingEssay, WritingSuggestion } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { cn, uid } from '@/lib/utils'
import EmptyState from '@/components/shared/EmptyState'
import AISparkleButton from '@/components/shared/AISparkleButton'
import {
  ACCENT,
  ActionButton,
  CardHead,
  CountPill,
  EASE,
  FeatureCard,
  FieldLabel,
  ProgressRing,
  RowList,
  fieldClass,
} from './ui'

/** 本页强调色：写作批改属于 AI 能力，用紫藤色（与首页 AI 元素一致） */
const A = 'ai' as const

const DIMENSION_LABELS: Record<string, string> = {
  tr: 'Task Response',
  cc: 'Coherence & Cohesion',
  lr: 'Lexical Resource',
  gra: 'Grammatical Range',
}
const DIMENSION_KEYS = ['tr', 'cc', 'lr', 'gra'] as const

/** 严重程度 → 左侧色条 + 底色（全部走令牌，深浅色自动适配） */
const SEVERITY_STYLES: Record<string, string> = {
  minor: 'border-l-blue/50 bg-blue-soft/30',
  major: 'border-l-amber/50 bg-amber-soft/30',
  critical: 'border-l-red/50 bg-red-soft/40',
}
const SEVERITY_LABELS: Record<string, string> = {
  minor: '轻微',
  major: '较重',
  critical: '严重',
}

/** 分数 → 语义色：≥7 优秀（ai）/ ≥6 达标（brand）/ 其余待提升（amber） */
function scoreTone(total: number) {
  if (total >= 7) return { stroke: 'var(--ai-500)', pill: 'bg-ai-50 text-ai-600' }
  if (total >= 6) return { stroke: 'var(--brand-500)', pill: 'bg-brand-50 text-brand-600' }
  return { stroke: 'var(--amber)', pill: 'bg-amber-soft text-amber' }
}

export default function WritingTab() {
  const essays = useIELTSStore((s) => s.essays)
  const addEssay = useIELTSStore((s) => s.addEssay)
  const deleteEssay = useIELTSStore((s) => s.deleteEssay)
  const { record } = useRecordInteraction()

  const [topic, setTopic] = useState('')
  const [content, setContent] = useState('')
  const [correcting, setCorrecting] = useState(false)
  const [activeEssayId, setActiveEssayId] = useState<string | null>(null)
  const [showResult, setShowResult] = useState(false)

  const activeEssay = essays.find((e) => e.id === activeEssayId) ?? null
  const wordCount = content.trim() ? content.trim().split(/\s+/).filter(Boolean).length : 0

  const handleSubmit = useCallback(async () => {
    if (!topic.trim() || !content.trim() || correcting) return
    setCorrecting(true)
    try {
      const ai = getAIProvider()
      const result = await record(
        'ielts_write',
        `题目：${topic}\n\n${content}`,
        ai.correctWriting({ topic: topic.trim(), content: content.trim() }),
      )
      const essay: WritingEssay = {
        id: uid('essay'),
        title: topic.trim().slice(0, 30),
        topic: topic.trim(),
        content: content.trim(),
        score: result.score,
        suggestions: result.suggestions,
        correctedContent: result.correctedContent,
        generalFeedback: result.generalFeedback,
        createdAt: new Date().toISOString(),
      }
      addEssay(essay)
      setActiveEssayId(essay.id)
      setShowResult(true)
      setTopic('')
      setContent('')
      notify.success('批改完成')
    } catch {
      notify.error('批改失败，请重试')
    } finally {
      setCorrecting(false)
    }
  }, [topic, content, correcting, addEssay, record])

  const openEssay = useCallback((id: string) => {
    setActiveEssayId(id)
    setShowResult(true)
  }, [])

  const closeResult = useCallback(() => {
    setActiveEssayId(null)
    setShowResult(false)
  }, [])

  const resultMode = Boolean(activeEssay && showResult)

  /* ═══ 历史列表（编辑态在右栏，结果态在底部通栏）═══ */
  const historyCard = (span: string, index: number) =>
    essays.length > 0 ? (
      <FeatureCard span={span} index={index} key="history">
        <CardHead
          title="批改历史"
          aside={<CountPill>{essays.length} 篇</CountPill>}
        />
        <RowList className="mt-3 max-h-[420px] overflow-y-auto">
          {essays.slice(0, 20).map((e) => {
            const tone = scoreTone(e.score.total)
            return (
              <div
                key={e.id}
                className={cn(
                  'group flex items-center gap-3 rounded-md px-2 py-2.5 transition-colors hover:bg-subtle',
                  activeEssayId === e.id && 'bg-subtle',
                )}
              >
                <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums', tone.pill)}>
                  {e.score.total > 0 ? e.score.total.toFixed(1) : '—'}
                </span>
                <button
                  onClick={() => openEssay(e.id)}
                  className="flex min-w-0 flex-1 flex-col items-start text-left"
                >
                  <span className="w-full truncate text-md font-medium text-ink-900">{e.title}</span>
                  <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
                    {e.createdAt.slice(0, 10)}
                  </span>
                </button>
                <button
                  onClick={() => {
                    deleteEssay(e.id)
                    if (activeEssayId === e.id) closeResult()
                  }}
                  className="shrink-0 rounded-sm p-1.5 text-ink-300 opacity-0 transition-colors hover:bg-red-soft hover:text-red focus-visible:opacity-100 group-hover:opacity-100"
                  title="删除"
                  aria-label={`删除 ${e.title}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            )
          })}
        </RowList>
      </FeatureCard>
    ) : null

  /* ═══ 编辑态 ═══ */
  if (!resultMode) {
    return (
      <>
        <FeatureCard span={cn('col-span-12', essays.length > 0 && 'xl:col-span-8')} index={0}>
          <CardHead
            title="写作批改"
            desc="AI 依据 IELTS 四项评分标准打分，并给出逐句修改建议"
          />

          <div className="mt-5">
            <FieldLabel htmlFor="write-topic">作文题目</FieldLabel>
            <input
              id="write-topic"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="输入 IELTS 写作题目…"
              className={fieldClass(A)}
            />
          </div>

          <div className="mt-4">
            <FieldLabel
              htmlFor="write-content"
              aside={
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-xs font-medium tabular-nums',
                    wordCount >= 250
                      ? 'bg-ok-soft text-ok'
                      : wordCount >= 150
                        ? 'bg-amber-soft text-amber'
                        : 'bg-subtle text-ink-400',
                  )}
                >
                  {wordCount} 词{wordCount < 150 ? ' · 建议 ≥ 150' : ''}
                </span>
              }
            >
              作文内容
            </FieldLabel>
            <textarea
              id="write-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={14}
              placeholder="在此输入你的作文…"
              className={fieldClass(A, 'resize-y leading-relaxed')}
            />
          </div>

          <div className="mt-4 flex items-center gap-3">
            <AISparkleButton
              size="md"
              loading={correcting}
              disabled={!topic.trim() || !content.trim()}
              onClick={handleSubmit}
            >
              {correcting ? '批改中…' : 'AI 批改'}
            </AISparkleButton>
            <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              评分维度：TR · CC · LR · GRA
            </span>
          </div>
        </FeatureCard>

        {historyCard('col-span-12 xl:col-span-4', 1)}
      </>
    )
  }

  /* ═══ 结果态 ═══ */
  const essay = activeEssay!
  const tone = scoreTone(essay.score.total)

  return (
    <>
      {/* 总分环 */}
      <FeatureCard span="col-span-12 xl:col-span-4" index={0}>
        <CardHead
          title="总体得分"
          aside={
            <ActionButton accent={A} variant="ghost" size="sm" onClick={closeResult}>
              写新作文
            </ActionButton>
          }
        />
        <div className="mt-4 flex items-center gap-5">
          <ProgressRing value={essay.score.total / 9} size={96} strokeWidth={6} color={tone.stroke} delay={0.1}>
            <span className="text-[28px] font-bold leading-none text-ink-900 tabular-nums">
              {essay.score.total.toFixed(1)}
            </span>
            <span className="mt-0.5 text-xs text-ink-400">/ 9.0</span>
          </ProgressRing>
          <div className="min-w-0">
            <p className="truncate text-md font-medium text-ink-900">{essay.title}</p>
            <p className="mt-0.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              {essay.createdAt.slice(0, 10)}
            </p>
            <span
              className={cn('mt-2 inline-block rounded-full px-2 py-0.5 text-xs font-medium', tone.pill)}
            >
              {essay.score.total >= 7 ? '表现优秀' : essay.score.total >= 6 ? '基本达标' : '仍需提升'}
            </span>
            {essay.generalFeedback && (
              <p className="mt-2 line-clamp-2 text-sm leading-[18px] text-ink-500">{essay.generalFeedback}</p>
            )}
          </div>
        </div>
      </FeatureCard>

      {/* 四维度 */}
      <FeatureCard span="col-span-12 xl:col-span-8" index={1}>
        <CardHead title="各维度评分" aside={<CountPill tone={A}>4 项</CountPill>} />
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {DIMENSION_KEYS.map((key, i) => (
            <div key={key} className="rounded-md bg-subtle px-3.5 py-3">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <span className="truncate text-sm font-medium text-ink-700">{DIMENSION_LABELS[key]}</span>
                <span className="shrink-0 text-md font-bold text-ink-900 tabular-nums">
                  {essay.score[key].toFixed(1)}
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-line">
                <motion.div
                  className="h-full rounded-full"
                  style={{ background: ACCENT[A].stroke }}
                  initial={{ width: 0 }}
                  animate={{ width: `${(essay.score[key] / 9) * 100}%` }}
                  transition={{ duration: 0.7, ease: EASE, delay: 0.15 + i * 0.08 }}
                />
              </div>
            </div>
          ))}
        </div>
      </FeatureCard>

      {/* 总体反馈 */}
      {essay.generalFeedback && (
        <FeatureCard span="col-span-12" index={2} compact className="border-l-[3px] border-l-ai-400">
          <div className="flex gap-3">
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-ai-50 text-ai-500">
              <Sparkles size={14} />
            </span>
            <div className="min-w-0">
              <h4 className="text-body font-semibold text-ink-900">总体点评</h4>
              <p className="mt-1 text-md leading-relaxed text-ink-700">{essay.generalFeedback}</p>
            </div>
          </div>
        </FeatureCard>
      )}

      {/* 逐句建议 */}
      {essay.suggestions.length > 0 && (
        <FeatureCard
          span={cn('col-span-12', essay.correctedContent && 'xl:col-span-7')}
          index={3}
        >
          <CardHead title="逐句建议" aside={<CountPill>{essay.suggestions.length} 条</CountPill>} />
          <div className="mt-4 space-y-2">
            {essay.suggestions.map((sug, i) => (
              <SuggestionCard key={i} suggestion={sug} index={i} />
            ))}
          </div>
        </FeatureCard>
      )}

      {/* AI 润色版本 */}
      {essay.correctedContent && (
        <FeatureCard
          span={cn('col-span-12', essay.suggestions.length > 0 && 'xl:col-span-5')}
          index={4}
        >
          <CardHead
            title="AI 润色版本"
            aside={
              <span className="flex h-7 w-7 items-center justify-center rounded-sm bg-ai-50 text-ai-500">
                <FileText size={14} />
              </span>
            }
          />
          <div className="mt-4 max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-md bg-subtle p-4 text-md leading-relaxed text-ink-700">
            {essay.correctedContent}
          </div>
        </FeatureCard>
      )}

      {/* 原文 */}
      <FeatureCard span="col-span-12" index={5}>
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <History size={15} className="text-ink-400" />
              <h3 className="text-xl font-semibold leading-6 text-ink-900">查看原文</h3>
            </div>
            <ChevronDown size={16} className="text-ink-400 transition-transform group-open:rotate-180" />
          </summary>
          <div className="mt-4">
            <p className="mb-2 text-sm leading-[18px] tracking-[0.02em] text-ink-400">题目：{essay.topic}</p>
            <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md bg-subtle p-4 text-md leading-relaxed text-ink-700">
              {essay.content}
            </div>
          </div>
        </details>
      </FeatureCard>

      {historyCard('col-span-12', 6)}
    </>
  )
}

/* ═══ 单条建议 ═══ */
function SuggestionCard({ suggestion, index }: { suggestion: WritingSuggestion; index: number }) {
  const [open, setOpen] = useState(false)

  return (
    <motion.div
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: 0.1 + index * 0.04, duration: 0.25, ease: EASE }}
      className={cn('rounded-md border-l-[3px] p-3.5', SEVERITY_STYLES[suggestion.severity])}
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="rounded-full bg-surface px-2 py-0.5 text-2xs font-semibold uppercase tracking-wide text-ink-500">
          {suggestion.category}
        </span>
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-2xs font-medium',
            suggestion.severity === 'critical'
              ? 'bg-red-soft text-red'
              : suggestion.severity === 'major'
                ? 'bg-amber-soft text-amber'
                : 'bg-subtle text-ink-500',
          )}
        >
          {SEVERITY_LABELS[suggestion.severity] ?? suggestion.severity}
        </span>
      </div>

      <p className="text-sm leading-relaxed text-ink-400 line-through">{suggestion.original}</p>
      <p className="mt-1.5 text-md font-medium leading-relaxed text-ink-900">{suggestion.suggestion}</p>

      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="mt-2 flex items-center gap-1 text-xs text-ink-400 transition-colors hover:text-ink-700"
      >
        <ChevronDown size={11} className={cn('transition-transform', open && 'rotate-180')} />
        详细说明
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2, ease: EASE }}
            className="overflow-hidden"
          >
            <p className="mt-2 text-sm leading-relaxed text-ink-500">{suggestion.explanation}</p>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

/** 无历史且未批改时的占位（保留导出以便未来在 Hub 复用） */
export function WritingEmpty({ onStart }: { onStart: () => void }) {
  return (
    <EmptyState
      title="还没有批改记录"
      description="写一篇作文，让小鱼按 IELTS 四项标准给你打分"
      action={<ActionButton accent={A} onClick={onStart}>开始写作</ActionButton>}
    />
  )
}
