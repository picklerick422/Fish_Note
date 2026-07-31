import { useCallback, useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Sparkles, Check, Target, Clock, ChevronRight, Layers, Calendar } from 'lucide-react'
import type { PlanPriority, StudyPlanGroup } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { format } from 'date-fns'

const PRIORITY_CONFIG: Record<PlanPriority, { label: string; color: string; bg: string; dot: string }> = {
  high: { label: '高优', color: 'var(--red)', bg: 'var(--red-soft)', dot: 'var(--red)' },
  medium: { label: '中优', color: 'var(--amber)', bg: 'var(--amber-soft)', dot: 'var(--amber)' },
  low: { label: '低优', color: 'var(--ink-500)', bg: 'var(--bg-subtle)', dot: 'var(--ink-300)' },
}

const CATEGORY_LABELS: Record<string, string> = {
  listening: '听力', reading: '阅读', writing: '写作', speaking: '口语', vocabulary: '词汇', general: '综合',
}

const SCORE_OPTIONS = [4.0, 4.5, 5.0, 5.5, 6.0, 6.5, 7.0]
const TARGET_OPTIONS = [6.0, 6.5, 7.0, 7.5, 8.0, 8.5, 9.0]
const HOURS_OPTIONS = [5, 8, 10, 15, 20, 25, 30]

export default function PlanTab() {
  const currentScore = useIELTSStore((s) => s.currentScore)
  const targetScore = useIELTSStore((s) => s.targetScore)
  const examDate = useIELTSStore((s) => s.examDate)
  const weeklyHours = useIELTSStore((s) => s.weeklyHours)
  const setProfile = useIELTSStore((s) => s.setProfile)
  const studyPlans = useIELTSStore((s) => s.studyPlans)
  const setStudyPlans = useIELTSStore((s) => s.setStudyPlans)

  const addNote = useNotesStore((s) => s.addNote)
  const { record } = useRecordInteraction()

  const [generating, setGenerating] = useState(false)
  const [showProfile, setShowProfile] = useState(!studyPlans.length)

  const handleGenerate = useCallback(async () => {
    setGenerating(true)
    try {
      const ai = getAIProvider()
      const plans = await record(
        'ielts_plan',
        `当前 ${currentScore} → 目标 ${targetScore}，${examDate} 考试，每周 ${weeklyHours}h`,
        ai.generateStudyPlan({ currentScore, targetScore, examDate, weeklyHours }),
      )
      setStudyPlans(plans)
      const title = `📋 IELTS 备考计划 ${format(new Date(), 'M月d日')}`
      const allItems = plans.flatMap((g) => g.items)
      const noteContent = plans
        .map((g) => `## ${g.title}\n> ${g.description}\n\n${g.items.map((i) => `- [ ] ${i.text} ${i.note ? `_(${i.note})_` : ''}`).join('\n')}`)
        .join('\n\n')
      addNote({
        title,
        contentMarkdown: noteContent,
        kind: 'plan',
        notebookId: 'nb-plan',
        tags: ['IELTS', '学习计划'],
        aiGenerated: true,
        planItems: allItems,
      })
      notify.success(`计划已生成并同步到首页 · 共 ${allItems.length} 项`)
      setShowProfile(false)
    } catch {
      notify.error('计划生成失败')
    } finally {
      setGenerating(false)
    }
  }, [currentScore, targetScore, examDate, weeklyHours, setStudyPlans, addNote, record])

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-col gap-5 pb-6"
    >
      {/* ═══ 配置表单 ═══ */}
      <AnimatePresence>
        {showProfile && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="rounded-r-xl border border-line bg-surface p-5 shadow-card">
              <div className="mb-4 flex items-center gap-3">
                <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-brand-50 text-brand-600">
                  <Target size={16} />
                </span>
                <div>
                  <h3 className="text-[15px] font-semibold text-ink-900">学习计划配置</h3>
                  <p className="text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
                    基于你的目标和时间，AI 将生成分阶段备考计划
                  </p>
                </div>
              </div>

              {/* 表单字段 */}
              <div className="mb-4 grid grid-cols-2 gap-3 lg:grid-cols-4">
                {/* 当前分数 */}
                <div className="rounded-r-md border border-line bg-surface px-3.5 py-3">
                  <label className="mb-2 block text-[12px] font-medium text-ink-500">当前分数</label>
                  <div className="flex flex-wrap gap-1.5">
                    {SCORE_OPTIONS.map((s) => (
                      <button
                        key={s}
                        onClick={() => setProfile({ currentScore: s })}
                        className={cn(
                          'rounded-r-pill px-2.5 py-1 text-[12px] font-medium transition-colors',
                          currentScore === s
                            ? 'bg-brand-50 text-brand-700 border border-brand-200'
                            : 'bg-subtle text-ink-500 hover:bg-line',
                        )}
                      >
                        {s} 分
                      </button>
                    ))}
                  </div>
                </div>

                {/* 目标分数 */}
                <div className="rounded-r-md border border-line bg-surface px-3.5 py-3">
                  <label className="mb-2 block text-[12px] font-medium text-ink-500">目标分数</label>
                  <div className="flex flex-wrap gap-1.5">
                    {TARGET_OPTIONS.map((s) => (
                      <button
                        key={s}
                        onClick={() => setProfile({ targetScore: s })}
                        className={cn(
                          'rounded-r-pill px-2.5 py-1 text-[12px] font-medium transition-colors',
                          targetScore === s
                            ? 'bg-brand-50 text-brand-700 border border-brand-200'
                            : 'bg-subtle text-ink-500 hover:bg-line',
                        )}
                      >
                        {s}
                      </button>
                    ))}
                  </div>
                </div>

                {/* 考试日期 */}
                <div className="rounded-r-md border border-line bg-surface px-3.5 py-3">
                  <label className="mb-2 block text-[12px] font-medium text-ink-500">考试日期</label>
                  <div className="relative">
                    <Calendar size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
                    <input
                      type="date"
                      value={examDate}
                      onChange={(e) => setProfile({ examDate: e.target.value })}
                      className="h-10 w-full rounded-r-md border border-line bg-surface pl-9 pr-3 text-[14px] text-ink-700 outline-none transition-colors focus:border-brand-400 focus:shadow-[0_0_0_3px_var(--brand-100)]"
                    />
                  </div>
                </div>

                {/* 每周时间 */}
                <div className="rounded-r-md border border-line bg-surface px-3.5 py-3">
                  <label className="mb-2 block text-[12px] font-medium text-ink-500">每周学习</label>
                  <div className="flex flex-wrap gap-1.5">
                    {HOURS_OPTIONS.map((h) => (
                      <button
                        key={h}
                        onClick={() => setProfile({ weeklyHours: h })}
                        className={cn(
                          'rounded-r-pill px-2.5 py-1 text-[12px] font-medium transition-colors',
                          weeklyHours === h
                            ? 'bg-brand-50 text-brand-700 border border-brand-200'
                            : 'bg-subtle text-ink-500 hover:bg-line',
                        )}
                      >
                        {h}h
                      </button>
                    ))}
                  </div>
                </div>
              </div>

              <button
                onClick={handleGenerate}
                disabled={generating}
                className="flex items-center gap-2 rounded-r-lg bg-brand-500 px-5 py-2.5 text-[14px] font-semibold text-white shadow-card transition-all hover:bg-brand-600 hover:shadow-hover disabled:opacity-40"
              >
                <Sparkles size={15} />
                {generating ? '生成中…' : '生成计划'}
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ═══ 计划列表 ═══ */}
      {studyPlans.length > 0 && (
        <>
          <button
            onClick={() => setShowProfile(!showProfile)}
            className="flex items-center gap-1.5 self-start text-[13px] font-medium text-brand-600 transition-colors hover:text-brand-700"
          >
            {showProfile ? '收起配置' : '调整配置 + 重新生成'}
            <ChevronRight size={13} className={cn('transition-transform', showProfile && 'rotate-90')} />
          </button>

          <AnimatePresence>
            {studyPlans.map((group, gi) => (
              <PlanGroupCard key={group.id} group={group} index={gi} />
            ))}
          </AnimatePresence>
        </>
      )}

      {/* ═══ 空状态 ═══ */}
      {studyPlans.length === 0 && !showProfile && (
        <div className="flex flex-col items-center py-12 text-center">
          <span className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-line-strong">
            <Layers size={20} className="text-ink-300" />
          </span>
          <p className="mt-3 text-[14px] font-medium text-ink-500">还没有学习计划</p>
          <p className="mt-1 text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
            配置你的目标和时间，AI 将生成分阶段备考方案
          </p>
          <button
            onClick={() => setShowProfile(true)}
            className="mt-4 rounded-r-sm bg-brand-500 px-4 py-2 text-[13px] font-medium text-white transition-colors hover:bg-brand-600"
          >
            配置并生成
          </button>
        </div>
      )}
    </motion.div>
  )
}

/* ═══ 计划组卡片 ═══ */
function PlanGroupCard({ group, index }: { group: StudyPlanGroup; index: number }) {
  const sorted = useMemo(() => {
    return [...group.items].sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1
      return a.order - b.order
    })
  }, [group.items])

  const doneCount = sorted.filter((i) => i.done).length
  const progress = sorted.length > 0 ? Math.round((doneCount / sorted.length) * 100) : 0

  const ringR = 18
  const ringCirc = 2 * Math.PI * ringR

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.08, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="rounded-r-xl border border-line bg-surface p-5 shadow-card"
    >
      {/* Header */}
      <div className="mb-3 flex items-start justify-between">
        <div className="min-w-0 flex-1">
          <h4 className="text-[16px] font-semibold leading-6 text-ink-900">{group.title}</h4>
          <p className="mt-0.5 text-[13px] leading-5 text-ink-400">{group.description}</p>
        </div>
        {/* 迷你进度环 */}
        <div className="relative ml-3 flex shrink-0 items-center justify-center">
          <svg width="44" height="44" viewBox="0 0 44 44" className="-rotate-90">
            <circle cx="22" cy="22" r={ringR} fill="none" stroke="var(--bg-subtle)" strokeWidth="3" />
            <motion.circle
              cx="22" cy="22" r={ringR} fill="none"
              stroke="var(--brand-500)" strokeWidth="3" strokeLinecap="round"
              strokeDasharray={ringCirc}
              initial={{ strokeDashoffset: ringCirc }}
              animate={{ strokeDashoffset: ringCirc * (1 - progress / 100) }}
              transition={{ duration: 0.7, delay: index * 0.08 + 0.2, ease: 'easeOut' }}
            />
          </svg>
          <span className="absolute text-[10px] font-bold text-ink-700 tabular-nums">
            {progress}
          </span>
        </div>
      </div>

      {/* 进度条 */}
      <div className="mb-4 h-2 w-full overflow-hidden rounded-r-pill bg-subtle">
        <motion.div
          className="h-full rounded-r-pill bg-brand-500"
          initial={{ width: 0 }}
          animate={{ width: `${progress}%` }}
          transition={{ duration: 0.6, delay: index * 0.08 + 0.2, ease: 'easeOut' }}
        />
      </div>

      {/* 任务列表 */}
      <div className="space-y-1">
        {sorted.map((item) => {
          const p = PRIORITY_CONFIG[item.priority]
          const catLabel = item.category ? CATEGORY_LABELS[item.category] : null
          return (
            <motion.div
              key={item.id}
              initial={{ opacity: 0, x: -6 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: index * 0.08 + 0.1, duration: 0.24 }}
              className={cn(
                'group flex items-center gap-2.5 rounded-r-sm px-2 py-2 transition-colors hover:bg-subtle',
                item.done && 'opacity-50',
              )}
            >
              {/* 圆形 checkbox */}
              <button
                onClick={() => {
                  const notes = useNotesStore.getState().notes
                  const togglePlanItem = useNotesStore.getState().togglePlanItem
                  for (const n of notes) {
                    if (n.planItems?.some((pi) => pi.id === item.id)) {
                      togglePlanItem(n.id, item.id)
                      break
                    }
                  }
                }}
                className={cn(
                  'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
                  item.done
                    ? 'border-brand-500 bg-brand-500 text-white'
                    : 'border-line-strong hover:border-brand-400',
                )}
              >
                {item.done && <Check size={11} strokeWidth={3} />}
              </button>

              <span className={cn('flex-1 text-[14px] leading-6', item.done ? 'text-ink-400 line-through decoration-ink-300' : 'text-ink-900')}>
                {item.text}
              </span>

              <div className="flex shrink-0 items-center gap-1.5">
                {catLabel && (
                  <span className="rounded-r-pill bg-subtle px-1.5 py-0.5 text-[10px] text-ink-400">{catLabel}</span>
                )}
                {item.durationMinutes && (
                  <span className="flex items-center gap-1 text-[11px] text-ink-400">
                    <Clock size={10} />{item.durationMinutes}min
                  </span>
                )}
                <span
                  className="inline-flex items-center gap-1 rounded-r-pill px-2 py-0.5 text-[11px] font-medium"
                  style={{ backgroundColor: p.bg, color: p.color }}
                >
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.dot }} />
                  {p.label}
                </span>
              </div>
            </motion.div>
          )
        })}
      </div>
    </motion.div>
  )
}
