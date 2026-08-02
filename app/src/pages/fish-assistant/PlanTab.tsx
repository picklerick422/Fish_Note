import { useState, useCallback, useMemo } from 'react'
import { motion } from 'framer-motion'
import { Sparkles, Check, Clock, Calendar } from 'lucide-react'
import type { PlanPriority, StudyPlanGroup } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { format } from 'date-fns'
import EmptyState from '@/components/shared/EmptyState'
import AISparkleButton from '@/components/shared/AISparkleButton'
import {
  ACCENT,
  ActionButton,
  CardHead,
  ChipGroup,
  CountPill,
  EASE,
  FeatureCard,
  FieldLabel,
  ProgressRing,
  RowList,
  Stat,
  fieldClass,
} from './ui'

/** 本页强调色：计划围绕「目标」展开，用品牌雾蓝 */
const A = 'brand' as const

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
  const studyPlans = useIELTSStore((s) => s.studyPlans)
  const setStudyPlans = useIELTSStore((s) => s.setStudyPlans)

  const addNote = useNotesStore((s) => s.addNote)
  const { record } = useRecordInteraction()

  const [generating, setGenerating] = useState(false)
  const [showProfile, setShowProfile] = useState(false)

  const hasPlans = studyPlans.length > 0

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

  /* ═══ 概览统计 ═══ */
  const stats = useMemo(() => {
    const totalTasks = studyPlans.reduce((a, g) => a + g.items.length, 0)
    const doneTasks = studyPlans.reduce((a, g) => a + g.items.filter((i) => i.done).length, 0)
    const completion = totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 0
    return { groups: studyPlans.length, totalTasks, doneTasks, completion }
  }, [studyPlans])

  /* ═══ 空状态（无计划且未展开配置）═══ */
  if (!hasPlans && !showProfile) {
    return (
      <FeatureCard span="col-span-12" index={0}>
        <EmptyState
          title="还没有学习计划"
          description="配置你的目标分数和可用时间，小鱼会用 AI 生成分阶段备考方案"
          action={
            <ActionButton accent={A} icon={<Sparkles size={15} />} onClick={() => setShowProfile(true)}>
              配置并生成
            </ActionButton>
          }
        />
      </FeatureCard>
    )
  }

  /* ═══ 配置态（无计划但已展开配置）═══ */
  if (!hasPlans && showProfile) {
    return (
      <FeatureCard span="col-span-12" index={0}>
        <CardHead title="学习计划配置" desc="基于你的目标和时间，AI 将生成分阶段备考计划" />
        <PlanConfigFields />
        <div className="mt-5">
          <AISparkleButton loading={generating} onClick={handleGenerate} size="md">
            {generating ? '生成中…' : '生成计划'}
          </AISparkleButton>
        </div>
      </FeatureCard>
    )
  }

  /* ═══ 已生成计划：概览 + 左配置 / 右计划 ═══ */
  return (
    <>
      <FeatureCard span="col-span-6 sm:col-span-3" index={0}>
        <Stat label="计划阶段" value={stats.groups} unit="组" />
      </FeatureCard>
      <FeatureCard span="col-span-6 sm:col-span-3" index={1}>
        <Stat label="备考任务" value={stats.totalTasks} unit="项" />
      </FeatureCard>
      <FeatureCard span="col-span-6 sm:col-span-3" index={2}>
        <Stat label="已完成" value={stats.doneTasks} unit="项" />
      </FeatureCard>
      <FeatureCard span="col-span-6 sm:col-span-3" index={3}>
        <Stat label="完成进度" value={stats.completion} unit="%" />
      </FeatureCard>

      {/* 左：配置 */}
      <FeatureCard span="col-span-12 xl:col-span-4" index={4}>
        <CardHead title="学习计划配置" desc="调整目标后重新生成" />
        <PlanConfigFields />
        <div className="mt-5">
          <AISparkleButton loading={generating} onClick={handleGenerate} size="md">
            {generating ? '生成中…' : '重新生成计划'}
          </AISparkleButton>
        </div>
      </FeatureCard>

      {/* 右：计划组 */}
      <FeatureCard span="col-span-12 xl:col-span-8" index={5}>
        <CardHead
          title="分阶段计划"
          desc="已同步到首页便签，勾选项目可联动打卡"
          aside={<CountPill tone={A}>{studyPlans.length} 阶段</CountPill>}
        />
        <div className="mt-4 space-y-4">
          {studyPlans.map((group, gi) => (
            <PlanGroupCard key={group.id} group={group} index={gi} />
          ))}
        </div>
      </FeatureCard>
    </>
  )
}

/* ═══ 配置字段（表单）═══ */
function PlanConfigFields() {
  const currentScore = useIELTSStore((s) => s.currentScore)
  const targetScore = useIELTSStore((s) => s.targetScore)
  const examDate = useIELTSStore((s) => s.examDate)
  const weeklyHours = useIELTSStore((s) => s.weeklyHours)
  const setProfile = useIELTSStore((s) => s.setProfile)

  return (
    <div className="mt-5 space-y-4">
      <div>
        <FieldLabel>当前分数</FieldLabel>
        <ChipGroup
          accent="brand"
          value={currentScore}
          onChange={(v) => setProfile({ currentScore: v })}
          options={SCORE_OPTIONS.map((s) => ({ value: s, label: `${s} 分` }))}
        />
      </div>
      <div>
        <FieldLabel>目标分数</FieldLabel>
        <ChipGroup
          accent="brand"
          value={targetScore}
          onChange={(v) => setProfile({ targetScore: v })}
          options={TARGET_OPTIONS.map((s) => ({ value: s, label: `${s}` }))}
        />
      </div>
      <div>
        <FieldLabel htmlFor="plan-exam-date">考试日期</FieldLabel>
        <div className="relative">
          <Calendar size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
          <input
            id="plan-exam-date"
            type="date"
            value={examDate}
            onChange={(e) => setProfile({ examDate: e.target.value })}
            className={cn(fieldClass('brand', 'pl-9'), 'h-10')}
          />
        </div>
      </div>
      <div>
        <FieldLabel>每周学习</FieldLabel>
        <ChipGroup
          accent="brand"
          value={weeklyHours}
          onChange={(v) => setProfile({ weeklyHours: v })}
          options={HOURS_OPTIONS.map((h) => ({ value: h, label: `${h}h` }))}
        />
      </div>
    </div>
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

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.06, duration: 0.32, ease: EASE }}
      className="rounded-lg bg-subtle p-4"
    >
      {/* Header */}
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h4 className="text-lg font-semibold leading-6 text-ink-900">{group.title}</h4>
          <p className="mt-0.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">{group.description}</p>
        </div>
        <ProgressRing value={progress / 100} size={52} strokeWidth={5} color={ACCENT.brand.stroke} delay={0.1 + index * 0.06}>
          <span className="text-md font-bold text-ink-900 tabular-nums">{progress}%</span>
        </ProgressRing>
      </div>

      {/* 进度条 */}
      <div className="mb-3 h-2 w-full overflow-hidden rounded-full bg-line">
        <motion.div
          className="h-full rounded-full"
          style={{ background: ACCENT.brand.stroke }}
          initial={{ width: 0 }}
          animate={{ width: `${progress}%` }}
          transition={{ duration: 0.6, delay: 0.1 + index * 0.06, ease: EASE }}
        />
      </div>

      {/* 任务列表 */}
      <RowList>
        {sorted.map((item) => {
          const p = PRIORITY_CONFIG[item.priority]
          const catLabel = item.category ? CATEGORY_LABELS[item.category] : null
          return (
            <motion.div
              key={item.id}
              initial={{ opacity: 0, x: -6 }}
              animate={{ opacity: 1, x: 0 }}
              transition={{ delay: 0.1 + index * 0.06, duration: 0.24 }}
              className={cn(
                'group flex items-center gap-2.5 px-2 py-2.5 transition-colors hover:bg-subtle',
                item.done && 'opacity-50',
              )}
            >
              {/* 圆形 checkbox */}
              <button
                aria-label={item.done ? `标记「${item.text}」为未完成` : `标记「${item.text}」为完成`}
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

              <span className={cn('flex-1 text-md leading-6', item.done ? 'text-ink-400 line-through decoration-ink-300' : 'text-ink-900')}>
                {item.text}
              </span>

              <div className="flex shrink-0 items-center gap-1.5">
                {catLabel && (
                  <span className="rounded-full bg-surface px-1.5 py-0.5 text-2xs text-ink-400">{catLabel}</span>
                )}
                {item.durationMinutes && (
                  <span className="flex items-center gap-1 text-xs text-ink-400">
                    <Clock size={10} />{item.durationMinutes}min
                  </span>
                )}
                <span
                  className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
                  style={{ backgroundColor: p.bg, color: p.color }}
                >
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.dot }} />
                  {p.label}
                </span>
              </div>
            </motion.div>
          )
        })}
      </RowList>
    </motion.div>
  )
}
