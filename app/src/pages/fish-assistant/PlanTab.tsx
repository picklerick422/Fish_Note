import { useCallback, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Check, ChevronDown, ChevronUp, Clock, Calendar, Loader2, Pencil, Plus, Sparkles, Trash2, X } from 'lucide-react'
import type { PlanItem, PlanPriority, StudyPlanGroup } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { cn, uid } from '@/lib/utils'
import { studyPlanGroupsToMarkdown } from '@/lib/plan'
import { useIELTSStore, findIELTSPlanNote } from '@/store/useIELTSStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useAIReady } from '@/store/useSettingsStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useClickOutside } from '@/hooks/use-click-outside'
import { format } from 'date-fns'
import EmptyState from '@/components/shared/EmptyState'
import RefinePopover from '@/pages/home/TodayPlanRefinePopover'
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
  const updateNote = useNotesStore((s) => s.updateNote)
  const notes = useNotesStore((s) => s.notes)
  const { record } = useRecordInteraction()
  const aiReady = useAIReady()

  const [generating, setGenerating] = useState(false)
  const [showProfile, setShowProfile] = useState(false)

  const hasPlans = studyPlans.length > 0

  /* 便签是勾选状态的权威（首页也可勾选），渲染时合并避免 PlanTab 显示漂移 */
  const planNote = useMemo(() => findIELTSPlanNote(notes), [notes])
  const doneMap = useMemo(() => {
    const m = new Map<string, boolean>()
    for (const pi of planNote?.planItems ?? []) m.set(pi.id, pi.done)
    return m
  }, [planNote?.planItems])
  const fullPlanMarkdown = planNote?.contentMarkdown ?? (hasPlans ? studyPlanGroupsToMarkdown(studyPlans) : undefined)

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
      const contentMarkdown = studyPlanGroupsToMarkdown(plans)
      // 重新生成：覆盖今天的 IELTS 计划便签（更新正文与条目），避免首页重复堆积旧计划
      const existing = findIELTSPlanNote(useNotesStore.getState().notes)
      if (existing) {
        updateNote(existing.id, { title, contentMarkdown, planItems: allItems })
      } else {
        addNote({
          title,
          contentMarkdown,
          kind: 'plan',
          notebookId: 'nb-plan',
          tags: ['IELTS', '学习计划'],
          aiGenerated: true,
          planItems: allItems,
        })
      }
      notify.success(`计划已生成并同步到首页 · 共 ${allItems.length} 项`)
      setShowProfile(false)
    } catch {
      notify.error('计划生成失败')
    } finally {
      setGenerating(false)
    }
  }, [currentScore, targetScore, examDate, weeklyHours, setStudyPlans, addNote, updateNote, record])

  /* ═══ 概览统计 ═══ */
  const stats = useMemo(() => {
    const totalTasks = studyPlans.reduce((a, g) => a + g.items.length, 0)
    const doneTasks = studyPlans.reduce(
      (a, g) => a + g.items.filter((i) => doneMap.get(i.id) ?? i.done).length,
      0,
    )
    const completion = totalTasks > 0 ? Math.round((doneTasks / totalTasks) * 100) : 0
    return { groups: studyPlans.length, totalTasks, doneTasks, completion }
  }, [studyPlans, doneMap])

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
          <ActionButton
            accent={A}
            icon={generating ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
            disabled={generating}
            onClick={handleGenerate}
            size="md"
            className="disabled:opacity-60"
          >
            {generating ? '生成中…' : '生成计划'}
          </ActionButton>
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

      {/* 左：配置（self-start：内容自然高度，不与右侧长栏底部对齐拉伸） */}
      <FeatureCard span="col-span-12 xl:col-span-4" index={4} className="self-start">
        <CardHead title="学习计划配置" desc="调整目标后重新生成" />
        <PlanConfigFields />
        <div className="mt-5">
          <ActionButton
            accent={A}
            icon={generating ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
            disabled={generating}
            onClick={handleGenerate}
            size="md"
            className="disabled:opacity-60"
          >
            {generating ? '生成中…' : '重新生成计划'}
          </ActionButton>
        </div>
      </FeatureCard>

      {/* 右：计划组 */}
      <FeatureCard span="col-span-12 xl:col-span-8" index={5}>
        <CardHead
          title="分阶段计划"
          desc="可编辑阶段与条目，勾选项目可联动打卡"
          aside={<CountPill tone={A}>{studyPlans.length} 阶段</CountPill>}
        />
        <div className="mt-4 space-y-4">
          {studyPlans.map((group, gi) => (
            <PlanGroupCard
              key={group.id}
              group={group}
              index={gi}
              doneMap={doneMap}
              fullPlanMarkdown={fullPlanMarkdown}
              aiReady={aiReady}
            />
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

/* ═══ 阶段编辑弹窗 ═══ */
function EditGroupPopover({
  group,
  onSave,
  onClose,
}: {
  group: StudyPlanGroup
  onSave: (patch: Partial<Pick<StudyPlanGroup, 'title' | 'description'>>) => void
  onClose: () => void
}) {
  const [title, setTitle] = useState(group.title)
  const [description, setDescription] = useState(group.description)
  const boxRef = useRef<HTMLDivElement>(null)
  useClickOutside(boxRef, onClose)

  return (
    <motion.div
      ref={boxRef}
      initial={{ opacity: 0, scale: 0.96, y: -6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -6 }}
      transition={{ duration: 0.18, ease: EASE }}
      style={{ transformOrigin: 'top right' }}
      className="absolute right-0 top-full z-30 mt-1 w-[320px] rounded-lg border border-line bg-surface p-4 shadow-lg"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-body font-medium text-ink-700">编辑阶段</span>
        <button onClick={onClose} aria-label="关闭" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>
      <FieldLabel htmlFor="group-title">阶段标题</FieldLabel>
      <input
        id="group-title"
        value={title}
        onChange={(e) => setTitle(e.target.value)}
        className={cn(fieldClass('brand'), 'mb-3 h-9 text-sm')}
      />
      <FieldLabel htmlFor="group-desc">描述</FieldLabel>
      <textarea
        id="group-desc"
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        rows={2}
        className={cn(fieldClass('brand'), 'mb-3 resize-none text-sm')}
      />
      <div className="flex justify-end gap-2">
        <button onClick={onClose} className="rounded-sm px-3 py-1.5 text-sm text-ink-400 hover:bg-subtle">
          取消
        </button>
        <button
          onClick={() => {
            onSave({ title: title.trim() || group.title, description: description.trim() })
            onClose()
          }}
          className="rounded-sm bg-brand-500 px-4 py-1.5 text-sm font-medium text-white hover:bg-brand-600"
        >
          保存
        </button>
      </div>
    </motion.div>
  )
}

/* ═══ 条目编辑弹窗 ═══ */
function EditItemPopover({
  item,
  onSave,
  onClose,
}: {
  item: PlanItem
  onSave: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onClose: () => void
}) {
  const [text, setText] = useState(item.text)
  const [priority, setPriority] = useState<PlanPriority>(item.priority)
  const [category, setCategory] = useState(item.category)
  const [duration, setDuration] = useState(item.durationMinutes ? String(item.durationMinutes) : '')
  const [dueDate, setDueDate] = useState(item.dueDate ?? '')
  const [note, setNote] = useState(item.note)
  const boxRef = useRef<HTMLDivElement>(null)
  useClickOutside(boxRef, onClose)

  const save = () => {
    onSave({
      text: text.trim() || item.text,
      priority,
      category,
      durationMinutes: duration ? Math.max(1, Number(duration)) : undefined,
      dueDate: dueDate || undefined,
      note: note.trim(),
    })
    onClose()
  }

  return (
    <motion.div
      ref={boxRef}
      initial={{ opacity: 0, scale: 0.96, y: -6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -6 }}
      transition={{ duration: 0.18, ease: EASE }}
      style={{ transformOrigin: 'top right' }}
      className="absolute right-0 top-full z-30 mt-1 w-[320px] rounded-lg border border-line bg-surface p-4 shadow-lg"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-body font-medium text-ink-700">编辑计划</span>
        <button onClick={onClose} aria-label="关闭编辑" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>
      <FieldLabel htmlFor="item-text">内容</FieldLabel>
      <textarea
        id="item-text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        className={cn(fieldClass('brand'), 'mb-3 resize-none text-sm')}
      />
      <FieldLabel>优先级</FieldLabel>
      <ChipGroup
        accent="brand"
        value={priority}
        onChange={setPriority}
        options={(['high', 'medium', 'low'] as PlanPriority[]).map((p) => ({ value: p, label: PRIORITY_CONFIG[p].label }))}
      />
      <div className="mt-3">
        <FieldLabel>分类</FieldLabel>
        <ChipGroup
          accent="brand"
          value={category ?? 'general'}
          onChange={(v) => setCategory(v as PlanItem['category'])}
          options={Object.entries(CATEGORY_LABELS).map(([value, label]) => ({ value, label }))}
        />
      </div>
      <div className="mt-3">
        <FieldLabel htmlFor="item-duration">耗时（分钟，可选）</FieldLabel>
        <input
          id="item-duration"
          type="number"
          min={1}
          value={duration}
          onChange={(e) => setDuration(e.target.value)}
          placeholder="如 30"
          className={cn(fieldClass('brand'), 'h-9 text-sm')}
        />
      </div>
      <div className="mt-3">
        <FieldLabel htmlFor="item-note">备注</FieldLabel>
        <input
          id="item-note"
          value={note}
          onChange={(e) => setNote(e.target.value)}
          placeholder="预估耗时、补充说明…"
          className={cn(fieldClass('brand'), 'h-9 text-sm')}
        />
      </div>
      <div className="mt-3">
        <FieldLabel htmlFor="item-due">到期日（可选，填了会出现在首页「今日计划」）</FieldLabel>
        <input
          id="item-due"
          type="date"
          value={dueDate}
          onChange={(e) => setDueDate(e.target.value)}
          className={cn(fieldClass('brand'), 'h-9 text-sm')}
        />
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onClose} className="rounded-sm px-3 py-1.5 text-sm text-ink-400 hover:bg-subtle">
          取消
        </button>
        <button onClick={save} className="rounded-sm bg-brand-500 px-4 py-1.5 text-sm font-medium text-white hover:bg-brand-600">
          保存
        </button>
      </div>
    </motion.div>
  )
}

/* ═══ 组内添加条目 ═══ */
function AddItemRow({ onAdd }: { onAdd: (item: PlanItem) => void }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')

  const handleSubmit = () => {
    const t = text.trim()
    if (!t) return
    onAdd({ id: uid('pi'), text: t, done: false, order: 0, priority: 'medium', note: '', planType: 'ielts' })
    setText('')
    setOpen(false)
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2 rounded-sm px-2 py-2 text-body text-ink-400 transition-colors hover:bg-surface hover:text-ink-700"
      >
        <Plus size={15} />
        添加任务
      </button>
    )
  }

  return (
    <motion.div
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: 'auto' }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.15 }}
      className="flex items-start gap-2.5 px-2 py-2"
    >
      <span className="mt-1.5 h-5 w-5 shrink-0 rounded-full border-2 border-dashed border-line-strong" />
      <input
        type="text"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') handleSubmit()
          if (e.key === 'Escape') setOpen(false)
        }}
        placeholder="输入新任务…"
        autoFocus
        className="min-w-0 flex-1 bg-transparent text-md leading-6 text-ink-900 outline-none placeholder:text-ink-300"
      />
      <button
        onClick={handleSubmit}
        disabled={!text.trim()}
        className="rounded-sm px-3 py-1 text-sm font-medium text-brand-600 hover:bg-surface disabled:opacity-40"
      >
        添加
      </button>
      <button onClick={() => setOpen(false)} aria-label="取消添加" className="rounded-sm p-1 text-ink-300 hover:text-ink-700">
        <X size={14} />
      </button>
    </motion.div>
  )
}

/* ═══ 计划组卡片 ═══ */
function PlanGroupCard({
  group,
  index,
  doneMap,
  fullPlanMarkdown,
  aiReady,
}: {
  group: StudyPlanGroup
  index: number
  doneMap: Map<string, boolean>
  fullPlanMarkdown?: string
  aiReady: boolean
}) {
  const updatePlanGroup = useIELTSStore((s) => s.updatePlanGroup)
  const deletePlanGroup = useIELTSStore((s) => s.deletePlanGroup)
  const updatePlanItem = useIELTSStore((s) => s.updatePlanItem)
  const deletePlanItem = useIELTSStore((s) => s.deletePlanItem)
  const addPlanItem = useIELTSStore((s) => s.addPlanItem)
  const movePlanItem = useIELTSStore((s) => s.movePlanItem)
  const replacePlanItems = useIELTSStore((s) => s.replacePlanItems)

  const [groupEditing, setGroupEditing] = useState(false)

  /** 勾选状态以便签为准（首页也可勾选），便签缺失时回退到 store */
  const isDone = (i: PlanItem) => doneMap.get(i.id) ?? i.done

  const sorted = useMemo(() => {
    return [...group.items].sort((a, b) => {
      const ad = doneMap.get(a.id) ?? a.done
      const bd = doneMap.get(b.id) ?? b.done
      if (ad !== bd) return ad ? 1 : -1
      return a.order - b.order
    })
  }, [group.items, doneMap])

  const doneCount = sorted.filter((i) => isDone(i)).length
  const progress = sorted.length > 0 ? Math.round((doneCount / sorted.length) * 100) : 0

  return (
    <motion.div
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: index * 0.06, duration: 0.32, ease: EASE }}
      className="group relative rounded-lg bg-subtle p-4"
    >
      {/* Header */}
      <div className="mb-3 flex items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <h4 className="min-w-0 flex-1 truncate text-lg font-semibold leading-6 text-ink-900" title={group.title}>
              {group.title}
            </h4>
            <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
              <button
                onClick={() => setGroupEditing((v) => !v)}
                aria-label="编辑阶段"
                className="rounded-sm p-1 text-ink-400 hover:bg-surface hover:text-ink-700"
              >
                <Pencil size={13} />
              </button>
              <button
                onClick={() => deletePlanGroup(group.id)}
                aria-label="删除阶段"
                className="rounded-sm p-1 text-ink-400 hover:bg-surface hover:text-red"
              >
                <Trash2 size={13} />
              </button>
            </div>
          </div>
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
          const done = isDone(item)
          const idx = group.items.findIndex((i) => i.id === item.id)
          return (
            <PlanRow
              key={item.id}
              item={item}
              done={done}
              canMoveUp={idx > 0}
              canMoveDown={idx >= 0 && idx < group.items.length - 1}
              catLabel={catLabel}
              priorityCfg={p}
              aiReady={aiReady}
              contextItems={group.items}
              fullPlanMarkdown={fullPlanMarkdown}
              onToggle={() => updatePlanItem(group.id, item.id, { done: !done })}
              onEdit={(patch) => updatePlanItem(group.id, item.id, patch)}
              onDelete={() => deletePlanItem(group.id, item.id)}
              onMove={(dir) => movePlanItem(group.id, item.id, dir)}
              onAiApply={(newItems) => {
                // 新条目继承原条目的到期日，避免完善后从首页「今日计划」消失
                replacePlanItems(group.id, item.id, newItems.map((pi) => ({ ...pi, dueDate: item.dueDate })))
                notify.success('计划已更新')
              }}
            />
          )
        })}
      </RowList>

      {/* 添加条目 */}
      <AddItemRow onAdd={(item) => addPlanItem(group.id, item)} />

      {/* 阶段编辑弹窗 */}
      <AnimatePresence>
        {groupEditing && (
          <EditGroupPopover
            group={group}
            onSave={(patch) => updatePlanGroup(group.id, patch)}
            onClose={() => setGroupEditing(false)}
          />
        )}
      </AnimatePresence>
    </motion.div>
  )
}

/* ═══ 单条计划行（编辑 / AI 完善 / 移动 / 删除）═══ */
function PlanRow({
  item,
  done,
  canMoveUp,
  canMoveDown,
  catLabel,
  priorityCfg,
  aiReady,
  contextItems,
  fullPlanMarkdown,
  onToggle,
  onEdit,
  onDelete,
  onMove,
  onAiApply,
}: {
  item: PlanItem
  done: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  catLabel: string | null
  priorityCfg: { label: string; color: string; bg: string; dot: string }
  aiReady: boolean
  contextItems: PlanItem[]
  fullPlanMarkdown?: string
  onToggle: () => void
  onEdit: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onDelete: () => void
  onMove: (dir: -1 | 1) => void
  onAiApply: (newItems: PlanItem[]) => void
}) {
  const [editing, setEditing] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)

  return (
    <motion.div
      initial={{ opacity: 0, x: -6 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: 0.1 + 0.06, duration: 0.24 }}
      className={cn('group relative flex items-center gap-2.5 px-2 py-2.5 transition-colors hover:bg-surface', done && 'opacity-50')}
    >
      {/* 圆形 checkbox */}
      <button
        aria-label={done ? `标记「${item.text}」为未完成` : `标记「${item.text}」为完成`}
        onClick={onToggle}
        className={cn(
          'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
          done ? 'border-brand-500 bg-brand-500 text-white' : 'border-line-strong hover:border-brand-400',
        )}
      >
        {done && <Check size={11} strokeWidth={3} />}
      </button>

      <span
        className={cn(
          'min-w-0 flex-1 text-md leading-6 [overflow-wrap:anywhere]',
          done ? 'text-ink-400 line-through decoration-ink-300' : 'text-ink-900',
        )}
      >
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
          style={{ backgroundColor: priorityCfg.bg, color: priorityCfg.color }}
        >
          <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: priorityCfg.dot }} />
          {priorityCfg.label}
        </span>
      </div>

      {/* 行内操作：上移/下移/AI 完善/编辑/删除 */}
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button
          onPointerDown={(e) => {
            e.preventDefault()
            onMove(-1)
          }}
          disabled={!canMoveUp}
          aria-label="上移"
          className="rounded-sm p-1 text-ink-300 hover:text-ink-700 disabled:opacity-30"
        >
          <ChevronUp size={13} />
        </button>
        <button
          onPointerDown={(e) => {
            e.preventDefault()
            onMove(1)
          }}
          disabled={!canMoveDown}
          aria-label="下移"
          className="rounded-sm p-1 text-ink-300 hover:text-ink-700 disabled:opacity-30"
        >
          <ChevronDown size={13} />
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation()
            setEditing(false)
            setAiOpen((v) => !v)
          }}
          disabled={!aiReady}
          aria-label="AI 完善"
          title={aiReady ? 'AI 完善' : '配置 AI 后可用'}
          className="rounded-sm p-1 text-ink-300 hover:text-brand-500 disabled:opacity-30"
        >
          <Sparkles size={13} />
        </button>
        <button
          onClick={(e) => {
            e.stopPropagation()
            setAiOpen(false)
            setEditing(true)
          }}
          aria-label="编辑"
          className="rounded-sm p-1 text-ink-300 hover:text-ink-700"
        >
          <Pencil size={13} />
        </button>
        <button onClick={onDelete} aria-label="删除" className="rounded-sm p-1 text-ink-300 hover:text-red">
          <Trash2 size={13} />
        </button>
      </div>

      {/* AI 完善气泡（复用首页今日计划组件） */}
      <AnimatePresence>
        {aiOpen && (
          <RefinePopover
            item={item}
            contextItems={contextItems}
            fullPlanMarkdown={fullPlanMarkdown}
            aiReady={aiReady}
            onApply={(newItems) => {
              onAiApply(newItems)
              setAiOpen(false)
            }}
            onClose={() => setAiOpen(false)}
          />
        )}
      </AnimatePresence>

      {/* 编辑弹窗 */}
      <AnimatePresence>
        {editing && (
          <EditItemPopover
            item={item}
            onSave={(patch) => {
              onEdit(patch)
              setEditing(false)
            }}
            onClose={() => setEditing(false)}
          />
        )}
      </AnimatePresence>
    </motion.div>
  )
}
