import { useState, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Sparkles, Trash2, ChevronDown, ChevronUp, PenLine, Target, FileText } from 'lucide-react'
import type { WritingEssay, WritingSuggestion } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { cn } from '@/lib/utils'
import { uid } from '@/lib/utils'

const DIMENSION_LABELS: Record<string, string> = {
  tr: 'Task Response',
  cc: 'Coherence & Cohesion',
  lr: 'Lexical Resource',
  gra: 'Grammatical Range',
}
const DIMENSION_KEYS = ['tr', 'cc', 'lr', 'gra'] as const

const SEVERITY_STYLES: Record<string, string> = {
  minor: 'border-l-[3px] border-l-blue/40 bg-blue-soft/20',
  major: 'border-l-[3px] border-l-amber/40 bg-amber-soft/20',
  critical: 'border-l-[3px] border-l-red/40 bg-red-soft/20',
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

  const scoreRingR = 34
  const scoreRingCirc = 2 * Math.PI * scoreRingR

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-col gap-5 pb-6"
    >
      {/* ═══ 编辑区 ═══ */}
      <AnimatePresence mode="wait">
        {!activeEssay || !showResult ? (
          <motion.div
            key="editor"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.28 }}
            className="rounded-r-xl border border-line bg-surface p-5 shadow-card"
          >
            <div className="mb-4 flex items-center gap-3">
              <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-ai-50 text-ai-500">
                <PenLine size={16} />
              </span>
              <div>
                <h3 className="text-[15px] font-semibold text-ink-900">IELTS 写作批改</h3>
                <p className="text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
                  AI 将根据四项评分标准为你的作文打分并提供逐句建议
                </p>
              </div>
            </div>

            <label className="mb-1.5 block text-[13px] font-medium text-ink-700">作文题目</label>
            <input
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              placeholder="输入 IELTS 写作题目…"
              className="mb-4 w-full rounded-r-md border border-line bg-surface px-3.5 py-2.5 text-[14px] text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-400 focus:shadow-[0_0_0_3px_var(--ai-100)]"
            />

            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-[13px] font-medium text-ink-700">作文内容</label>
              <span className={cn(
                'rounded-r-pill px-2 py-0.5 text-[11px] font-medium',
                wordCount >= 250
                  ? 'bg-emerald-50 text-emerald-600'
                  : wordCount >= 150
                    ? 'bg-amber-soft text-amber'
                    : 'bg-subtle text-ink-400',
              )}>
                {wordCount} 词{wordCount < 150 ? '（建议 ≥ 150 词）' : wordCount >= 250 ? ' ✓' : ''}
              </span>
            </div>
            <textarea
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={12}
              placeholder="在此输入你的作文…"
              className="mb-4 w-full resize-y rounded-r-md border border-line bg-surface px-3.5 py-2.5 text-[14px] leading-relaxed text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-400 focus:shadow-[0_0_0_3px_var(--ai-100)]"
            />

            <button
              onClick={handleSubmit}
              disabled={correcting || !topic.trim() || !content.trim()}
              className="flex items-center gap-2 rounded-r-lg bg-ai-500 px-5 py-2.5 text-[14px] font-semibold text-white shadow-card transition-all hover:bg-ai-600 hover:shadow-hover disabled:opacity-40"
            >
              <Sparkles size={15} />
              {correcting ? '批改中…' : 'AI 批改'}
            </button>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {/* ═══ 批改结果 ═══ */}
      <AnimatePresence mode="wait">
        {activeEssay && showResult && (
          <motion.div
            key="result"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.28 }}
            className="flex flex-col gap-4"
          >
            {/* 总分卡片 */}
            <div className="rounded-r-xl border border-line bg-surface p-5 shadow-card">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-4">
                  {/* SVG 分数环 */}
                  <div className="relative flex items-center justify-center">
                    <svg width="80" height="80" viewBox="0 0 80 80" className="-rotate-90">
                      <circle cx="40" cy="40" r={scoreRingR} fill="none" stroke="var(--bg-subtle)" strokeWidth="4.5" />
                      <motion.circle
                        cx="40" cy="40" r={scoreRingR} fill="none"
                        stroke={activeEssay.score.total >= 7 ? 'var(--ai-500)' : activeEssay.score.total >= 6 ? 'var(--brand-500)' : 'var(--amber)'}
                        strokeWidth="4.5" strokeLinecap="round"
                        strokeDasharray={scoreRingCirc}
                        initial={{ strokeDashoffset: scoreRingCirc }}
                        animate={{ strokeDashoffset: scoreRingCirc * (1 - activeEssay.score.total / 9) }}
                        transition={{ duration: 0.8, ease: 'easeOut', delay: 0.1 }}
                      />
                    </svg>
                    <span className="absolute text-[28px] font-bold text-ink-900 tabular-nums">
                      {activeEssay.score.total.toFixed(1)}
                    </span>
                  </div>
                  <div>
                    <div className="text-[16px] font-semibold leading-6 text-ink-900">总分 / 9.0</div>
                    <div className="text-[13px] text-ink-400">{activeEssay.title}</div>
                    {activeEssay.generalFeedback && (
                      <p className="mt-1 max-w-md text-[13px] leading-relaxed text-ink-500 line-clamp-2">
                        {activeEssay.generalFeedback}
                      </p>
                    )}
                  </div>
                </div>
                <button
                  onClick={() => { setActiveEssayId(null); setShowResult(false) }}
                  className="shrink-0 rounded-r-md px-3 py-1.5 text-[13px] font-medium text-ai-600 transition-colors hover:bg-ai-50"
                >
                  写新作文
                </button>
              </div>
            </div>

            {/* 四维度评分 */}
            <div className="rounded-r-xl border border-line bg-surface p-5 shadow-card">
              <h4 className="mb-4 flex items-center gap-2 text-[13px] font-semibold text-ink-700">
                <Target size={14} className="text-ai-500" />各维度评分
              </h4>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {DIMENSION_KEYS.map((key, i) => (
                  <div key={key} className="flex items-center gap-2.5 rounded-r-md bg-subtle px-3 py-2.5">
                    <span className="w-28 text-[12px] font-medium text-ink-600 xl:w-auto xl:min-w-[100px]">{DIMENSION_LABELS[key]}</span>
                    <div className="h-2 flex-1 overflow-hidden rounded-r-pill bg-line">
                      <motion.div
                        className="h-full rounded-r-pill bg-ai-500"
                        initial={{ width: 0 }}
                        animate={{ width: `${(activeEssay.score[key] / 9) * 100}%` }}
                        transition={{ duration: 0.6, ease: 'easeOut', delay: 0.15 + i * 0.1 }}
                      />
                    </div>
                    <span className="w-8 text-right text-[14px] font-bold text-ink-900 tabular-nums">
                      {activeEssay.score[key].toFixed(1)}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* 总体反馈 */}
            {activeEssay.generalFeedback && (
              <div className="rounded-r-md border border-ai-200/50 bg-ai-50/60 px-4 py-3">
                <p className="text-[13px] leading-relaxed text-ink-600 italic">
                  💡 {activeEssay.generalFeedback}
                </p>
              </div>
            )}

            {/* 逐句建议 */}
            {activeEssay.suggestions.length > 0 && (
              <div className="rounded-r-xl border border-line bg-surface p-5 shadow-card">
                <h4 className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-ink-700">
                  逐句建议
                  <span className="rounded-r-pill bg-subtle px-2 py-0.5 text-[11px] font-medium text-ink-500">
                    {activeEssay.suggestions.length} 条
                  </span>
                </h4>
                <div className="space-y-2">
                  {activeEssay.suggestions.map((sug, i) => (
                    <SuggestionCard key={i} suggestion={sug} index={i} />
                  ))}
                </div>
              </div>
            )}

            {/* AI 润色版本 */}
            {activeEssay.correctedContent && (
              <div className="rounded-r-xl border border-line bg-surface p-5 shadow-card">
                <details className="group">
                  <summary className="flex cursor-pointer items-center gap-2 text-[13px] font-semibold text-ai-600 list-none">
                    <FileText size={14} />
                    AI 润色版本
                    <ChevronDown size={14} className="transition-transform group-open:rotate-180" />
                  </summary>
                  <div className="mt-3 max-h-72 overflow-y-auto whitespace-pre-wrap rounded-r-md bg-subtle p-4 text-[13px] leading-relaxed text-ink-600">
                    {activeEssay.correctedContent}
                  </div>
                </details>
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {/* ═══ 批改历史 ═══ */}
      {essays.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.28, delay: 0.08 }}
          className="rounded-r-xl border border-line bg-surface p-5 shadow-card"
        >
          <h4 className="mb-1 flex items-center gap-2 text-[13px] font-semibold text-ink-700">
            批改历史
            <span className="rounded-r-pill bg-subtle px-2 py-0.5 text-[11px] font-medium text-ink-500">
              {essays.length} 篇
            </span>
          </h4>
          <div className="divide-y divide-line">
            {essays.slice(0, 10).map((e) => (
              <div
                key={e.id}
                className="group flex h-12 items-center gap-3 rounded-r-md px-2 transition-colors hover:bg-subtle"
              >
                {/* 分数 badge */}
                <span className={cn(
                  'shrink-0 rounded-r-pill px-2 py-0.5 text-[11px] font-medium',
                  e.score.total >= 7 ? 'bg-ai-50 text-ai-600' : e.score.total >= 6 ? 'bg-brand-50 text-brand-600' : 'bg-amber-soft text-amber',
                )}>
                  {e.score.total > 0 ? `${e.score.total.toFixed(1)} 分` : '-'}
                </span>
                <button
                  onClick={() => { setActiveEssayId(e.id); setShowResult(true) }}
                  className="flex flex-1 items-center gap-2 text-left"
                >
                  <span className="truncate text-[14px] font-medium text-ink-900">{e.title}</span>
                  <span className="shrink-0 text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
                    {e.createdAt.slice(0, 10)}
                  </span>
                </button>
                <button
                  onClick={() => { deleteEssay(e.id); if (activeEssayId === e.id) { setActiveEssayId(null); setShowResult(false) } }}
                  className="shrink-0 rounded-r-sm p-1.5 text-ink-300 opacity-0 transition-opacity hover:bg-red-50 hover:text-red group-hover:opacity-100"
                  title="删除"
                >
                  <Trash2 size={14} />
                </button>
              </div>
            ))}
          </div>
        </motion.div>
      )}
    </motion.div>
  )
}

function SuggestionCard({ suggestion, index }: { suggestion: WritingSuggestion; index: number }) {
  const [open, setOpen] = useState(false)
  const styles = SEVERITY_STYLES[suggestion.severity] || ''

  return (
    <motion.div
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: 0.1 + index * 0.04, duration: 0.25 }}
      className={cn('rounded-r-md p-3.5 text-[13px]', styles)}
    >
      <div className="mb-1.5 flex items-center gap-2">
        <span className="rounded-r-pill bg-surface px-2 py-0.5 text-[10px] font-semibold uppercase text-ink-500">
          {suggestion.category}
        </span>
        <span className={cn(
          'rounded-r-pill px-1.5 py-0.5 text-[10px] font-medium',
          suggestion.severity === 'critical'
            ? 'bg-red-soft text-red'
            : suggestion.severity === 'major'
              ? 'bg-amber-soft text-amber'
              : 'bg-subtle text-ink-500',
        )}>
          {suggestion.severity}
        </span>
      </div>
      <p className="line-through opacity-50 text-[12px]">{suggestion.original}</p>
      <p className="mt-1 font-medium text-ink-800">{suggestion.suggestion}</p>
      <button
        onClick={() => setOpen(!open)}
        className="mt-1.5 flex items-center gap-1 text-[11px] text-ink-400 transition-colors hover:text-ink-600"
      >
        {open ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
        详细说明
      </button>
      {open && (
        <motion.p
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          className="mt-1.5 text-[12px] leading-relaxed text-ink-500"
        >
          {suggestion.explanation}
        </motion.p>
      )}
    </motion.div>
  )
}
