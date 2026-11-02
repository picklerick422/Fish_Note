import { useCallback, useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { innerEnter } from '@/lib/motion'
import {
  Check,
  ChevronDown,
  ChevronUp,
  Flag,
  ListTodo,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import type { PlanItem } from '@/types'
import { cn, uid } from '@/lib/utils'
import {
  PLAN_PRIORITY_UI,
  collectOverduePlanItems,
  collectPlanItemsOnDate,
  planItemDate,
  planItemRangeLabel,
} from '@/lib/plan'
import type { DatedPlanItem } from '@/lib/plan'
import { dateKey, parseDateKey } from '@/lib/date'
import { useNotesStore } from '@/store/useNotesStore'
import { useIELTSStore, findIELTSPlanNote, findIELTSGroupByItemId } from '@/store/useIELTSStore'
import { useAIReady } from '@/store/useSettingsStore'
import { notify } from '@/lib/toast'
import RefinePopover from './TodayPlanRefinePopover'
import DateSwitcher from './DateSwitcher'
import AutoLink from '@/components/shared/AutoLink'
import PlanItemFields, { PERIOD_META } from '@/components/shared/PlanItemFields'
import { useClickOutside } from '@/hooks/use-click-outside'
import { format } from 'date-fns'

const PRIORITY_CONFIG = PLAN_PRIORITY_UI

/* ---- 步骤勾选语义（父项完成状态 = 全部步骤的完成状态） ---- */

/** 勾选父条目：有步骤时整组同勾/同取消；无步骤时只改自身 done */
function parentTogglePatch(item: PlanItem): Partial<Omit<PlanItem, 'id'>> {
  const steps = item.steps ?? []
  const done = !item.done
  return steps.length ? { done, steps: steps.map((s) => ({ ...s, done })) } : { done }
}

/** 勾选单个步骤：全部勾上 → 父项自动完成；任一取消 → 父项自动取消 */
function stepTogglePatch(item: PlanItem, stepId: string): Partial<Omit<PlanItem, 'id'>> {
  const steps = item.steps ?? []
  const nextSteps = steps.map((s) => (s.id === stepId ? { ...s, done: !s.done } : s))
  return { steps: nextSteps, done: nextSteps.length > 0 && nextSteps.every((s) => s.done) }
}

/* ---- 编辑弹窗：字段区复用 PlanItemFields（内容/优先级/时段/起止日期/备注/子计划） ---- */
function EditPopover({
  item,
  initialDate,
  showDate,
  showDueDate,
  onSave,
  onClose,
}: {
  item: PlanItem
  /** 条目当前的有效日期（planDate ?? 便签创建日），日期控件初值 */
  initialDate: string
  /** 是否展示「归属日期」起止区间（雅思条目用到期日体系，不显示） */
  showDate: boolean
  /** 是否展示「到期日」字段（仅雅思任务使用） */
  showDueDate: boolean
  onSave: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onClose: () => void
}) {
  // 本地草稿：所有字段修改先落到草稿，点「保存」才一次性写回 store
  const [draft, setDraft] = useState<PlanItem>(() => ({
    ...item,
    note: item.note ?? '',
    // 历史条目没有 planDate 时用有效日期初始化，避免日期控件显示空占位
    planDate: item.planDate ?? initialDate,
  }))
  const boxRef = useRef<HTMLDivElement>(null)

  // 点击弹窗外部关闭（与原实现一致：外部点击不保存）
  useClickOutside(boxRef, onClose)

  const handleSave = () => {
    const patch: Partial<Omit<PlanItem, 'id'>> = {
      text: draft.text.trim() || item.text,
      priority: draft.priority,
      period: draft.period,
      note: (draft.note ?? '').trim(),
      steps: draft.steps,
    }
    // 雅思条目只写到期日，不碰归属日期/区间，避免把 dueDate 体系的条目挪走
    if (showDate) {
      patch.planDate = draft.planDate
      patch.planDateEnd = draft.planDateEnd
    }
    if (showDueDate) patch.dueDate = draft.dueDate || undefined
    // 有子计划时父项完成状态 = 全部步骤的完成状态（新增未完成步骤会让父项回到未完成）
    if (patch.steps && patch.steps.length > 0) patch.done = patch.steps.every((s) => s.done)
    onSave(patch)
    onClose()
  }

  return (
    <motion.div
      ref={boxRef}
      initial={{ opacity: 0, scale: 0.96, y: -6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -6 }}
      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      style={{ transformOrigin: 'top right' }}
      onKeyDown={(e) => {
        // 日期面板的 Esc 在 DatePicker 内部已 stopPropagation，这里只兜底关闭弹窗
        if (e.key === 'Escape') onClose()
      }}
      className="absolute right-0 top-full z-20 mt-1 w-96 rounded-lg border border-line bg-surface p-4 shadow-lg transition-shadow duration-200 hover:shadow-ai"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-body font-medium text-ink-700">编辑计划</span>
        <button onClick={onClose} aria-label="关闭编辑" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>

      <PlanItemFields
        item={draft}
        onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
        dateValue={initialDate}
        showText
        showDate={showDate}
        showDueDate={showDueDate}
        compact
      />

      <div className="mt-3 flex justify-end gap-2">
        <button
          onClick={onClose}
          className="rounded-sm px-3 py-1.5 text-sm text-ink-400 hover:bg-subtle"
        >
          取消
        </button>
        <button
          onClick={handleSave}
          className="rounded-sm bg-ai-500 px-4 py-1.5 text-sm font-medium text-white hover:bg-ai-600"
        >
          保存
        </button>
      </div>
    </motion.div>
  )
}

/* ---- 单条计划 ---- */
function PlanRow({
  item,
  dateBadge,
  rangeLabel,
  aiReady,
  contextItems,
  fullPlanMarkdown,
  overdue,
  initialDate,
  showDate,
  showDueDate,
  canMoveUp,
  canMoveDown,
  onToggle,
  onToggleStep,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
  onAiApply,
}: {
  item: PlanItem
  /** 跨日显示时的日期徽章文案（逾期组用「来自 M月d日」；当天组不传） */
  dateBadge?: string
  /** 跨天区间的行内徽章文案（单日条目不传，如 10.27–10.28） */
  rangeLabel?: string
  aiReady: boolean
  contextItems: PlanItem[]
  /** 所属计划便签的完整 Markdown（供 AI 整体理解当天的计划） */
  fullPlanMarkdown?: string
  /** 已过期标记（仅 IELTS 到期条目显示：dueDate 早于今天且未完成） */
  overdue?: boolean
  /** 编辑弹窗里日期输入初值（有效日期） */
  initialDate: string
  /** 编辑弹窗是否显示「归属日期」起止区间（雅思条目隐藏，改用到期日） */
  showDate: boolean
  /** 编辑弹窗是否显示「到期日」（仅雅思条目） */
  showDueDate: boolean
  canMoveUp: boolean
  canMoveDown: boolean
  onToggle: () => void
  /** 勾选单个子步骤（父项完成状态由宿主按「全部步骤」推导后写回） */
  onToggleStep: (stepId: string) => void
  onEdit: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onDelete: () => void
  onMoveUp: () => void
  onMoveDown: () => void
  onAiApply: (newItems: PlanItem[]) => void
}) {
  const [editing, setEditing] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [noteOpen, setNoteOpen] = useState(false)
  // 子计划默认收起：进度 chip 是入口，避免每天打开首页就被步骤列表占满
  const [stepsOpen, setStepsOpen] = useState(false)

  const p = PRIORITY_CONFIG[item.priority]
  const periodMeta = item.period ? PERIOD_META[item.period] : null
  const steps = item.steps ?? []
  const stepDoneCount = steps.filter((s) => s.done).length

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      // 不做退场动画（瞬时移除）：双列各自独立 AnimatePresence，条目跨列移动时若
      // 旧列退场 + 新列入场重叠，同一计划会短暂出现两份（「复制出多项」）且易残留幽灵行
      transition={{
        default: { duration: 0.2 },
        layout: { duration: 0.24, ease: [0.25, 0.1, 0.25, 1] },
      }}
      className={cn(
        'group relative flex items-start gap-2.5 rounded-sm px-2 py-2 transition-[color,background-color,opacity] hover:bg-subtle',
        item.done && 'opacity-50',
      )}
    >
      {/* Checkbox */}
      <button
        onClick={onToggle}
        className={cn(
          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
          item.done
            ? 'border-brand-500 bg-brand-500 text-white'
            : 'border-line-strong hover:border-brand-400',
        )}
      >
        {item.done && (
          <motion.span
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ type: 'spring', stiffness: 520, damping: 26 }}
          >
            <Check size={11} strokeWidth={3} />
          </motion.span>
        )}
      </button>

      {/* Content */}
      <div className="min-w-0 flex-1">
        {/* 标题多行完整显示（不省略）；overflow-wrap:anywhere 保证长 URL 也能断行 */}
        <AutoLink
          text={item.text}
          className={cn(
            'block text-md leading-6 text-ink-900 [overflow-wrap:anywhere]',
            item.done && 'line-through decoration-ink-300',
          )}
        />

        <div className="mt-0.5 flex flex-wrap items-center gap-2">
          {/* Priority badge */}
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
            style={{ backgroundColor: p.bg, color: p.color }}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.dot }} />
            {p.label}
          </span>

          {/* Period tag：ins 风淡色胶囊（令牌配色，深浅色自动适配），紧随优先级旁 */}
          {periodMeta && (
            <span
              className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium"
              style={{ backgroundColor: periodMeta.bg, color: periodMeta.fg }}
            >
              {periodMeta.label}
            </span>
          )}

          {/* 区间徽章：跨天条目才显示（如 10.27–10.28），单日条目不重复显示日期 */}
          {rangeLabel && (
            <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-xs font-medium text-ink-500">
              {rangeLabel}
            </span>
          )}

          {/* 子计划进度：点 chip 展开/收起缩进步骤列表 */}
          {steps.length > 0 && (
            <button
              onClick={() => setStepsOpen((v) => !v)}
              aria-expanded={stepsOpen}
              aria-label={stepsOpen ? '收起子计划' : '展开子计划'}
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium text-ink-500 transition-colors hover:bg-subtle',
                stepsOpen && 'bg-subtle',
              )}
            >
              <ListTodo size={11} />
              步骤 {stepDoneCount}/{steps.length}
              {stepsOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
            </button>
          )}

          {/* 日期徽章：只在跨日展示时出现（逾期组带「来自 M月d日」），当天组每条都同一天不重复显示 */}
          {dateBadge && (
            <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-xs font-medium text-ink-500">
              {dateBadge}
            </span>
          )}

          {/* IELTS 标记：区分「雅思 · 今日任务」组条目与每日计划条目 */}
          {item.planType === 'ielts' && (
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
              style={{ backgroundColor: 'var(--ai-50)', color: 'var(--ai-600)' }}
            >
              雅思
            </span>
          )}

          {/* 已过期标记：dueDate 早于今天且未完成 */}
          {overdue && (
            <span
              className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
              style={{ backgroundColor: 'var(--red-soft)', color: 'var(--red)' }}
            >
              已过期
            </span>
          )}

          {/* Note indicator */}
          {item.note && (
            <button
              onClick={() => setNoteOpen((v) => !v)}
              className={cn(
                'flex items-center gap-1 text-xs text-ink-400 transition-colors hover:text-ink-700',
                noteOpen && 'text-ink-700',
              )}
            >
              {noteOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              备注
            </button>
          )}
        </div>

        {/* 子计划展开：缩进列表，每步可单独勾选；全部勾上 → 父项自动完成，任一取消 → 父项取消 */}
        <AnimatePresence initial={false}>
          {stepsOpen && steps.length > 0 && (
            <motion.div
              initial={{ height: 0 }}
              animate={{ height: 'auto' }}
              exit={{ height: 0, transition: { height: { duration: 0.16 } } }}
              transition={{ height: { duration: 0.2, ease: [0.25, 0.1, 0.25, 1] } }}
              className="overflow-hidden"
            >
              <motion.ul
                initial={{ opacity: 0, y: -3 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: { opacity: { duration: 0.14, delay: 0.12 }, y: { duration: 0.14, delay: 0.12 } },
                }}
                exit={{ opacity: 0, y: -3, transition: { duration: 0.1 } }}
                className="mt-1.5 space-y-0.5 border-l border-line pl-2"
              >
                {steps.map((st) => (
                  <li key={st.id}>
                    <button
                      onClick={() => onToggleStep(st.id)}
                      className="flex w-full items-start gap-2 rounded-xs px-1 py-0.5 text-left transition-colors hover:bg-subtle"
                    >
                      <span
                        className={cn(
                          'mt-0.5 flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border transition-colors',
                          st.done ? 'border-brand-500 bg-brand-500 text-white' : 'border-line-strong',
                        )}
                      >
                        {st.done && <Check size={8} strokeWidth={3.5} />}
                      </span>
                      <span
                        className={cn(
                          'min-w-0 flex-1 text-sm leading-5 text-ink-700 [overflow-wrap:anywhere]',
                          st.done && 'text-ink-400 line-through',
                        )}
                      >
                        {st.text}
                      </span>
                    </button>
                  </li>
                ))}
              </motion.ul>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Note expand：外层容器做高度展开（裁剪），内层内容错峰淡入/淡出——文字不随容器被挤压拉伸 */}
        <AnimatePresence>
          {noteOpen && item.note && (
            <motion.div
              initial={{ height: 0 }}
              animate={{ height: 'auto' }}
              exit={{ height: 0, transition: { height: { duration: 0.16 } } }}
              transition={{ height: { duration: 0.2, ease: [0.25, 0.1, 0.25, 1] } }}
              className="overflow-hidden"
            >
              <motion.div
                initial={{ opacity: 0, y: -3 }}
                animate={{
                  opacity: 1,
                  y: 0,
                  transition: { opacity: { duration: 0.14, delay: 0.15 }, y: { duration: 0.14, delay: 0.15 } },
                }}
                exit={{ opacity: 0, y: 3, transition: { opacity: { duration: 0.1 }, y: { duration: 0.1 } } }}
                className="mt-1 rounded-sm bg-subtle px-2.5 py-1.5 text-sm leading-5 text-ink-500"
              >
                <AutoLink text={item.note} />
              </motion.div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Inline actions */}
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button
          onPointerDown={(e) => {
            // pointerdown 触发 + preventDefault：移动立即生效；行让位 layout 动画期间元素位移
            // 会导致 click 判定失败（连点无效），且 preventDefault 阻止后续 click 生成（避免重复移动）
            e.preventDefault()
            onMoveUp()
          }}
          disabled={!canMoveUp}
          title={canMoveUp ? '上移' : '与上一条不在同一张计划便签，不能直接移动'}
          aria-label="上移"
          className="rounded-sm p-1 text-ink-300 hover:text-ink-700 disabled:opacity-30"
        >
          <ChevronUp size={14} />
        </button>
        <button
          onPointerDown={(e) => {
            e.preventDefault()
            onMoveDown()
          }}
          disabled={!canMoveDown}
          title={canMoveDown ? '下移' : '与下一条不在同一张计划便签，不能直接移动'}
          aria-label="下移"
          className="rounded-sm p-1 text-ink-300 hover:text-ink-700 disabled:opacity-30"
        >
          <ChevronDown size={14} />
        </button>
        <button
          onClick={(e) => {
            // stopPropagation：React 对 click 同步 flush，同轮事件会继续冒泡到 document 触发
            // click-outside 关闭刚打开的 popover；互斥保证两个 popover 不会同时打开
            e.stopPropagation()
            setEditing(false)
            setAiOpen((v) => !v)
          }}
          disabled={!aiReady}
          aria-label="AI 完善"
          title={aiReady ? 'AI 完善' : '配置 AI 后可用'}
          className="rounded-sm p-1 text-ink-300 hover:text-ai-500 disabled:opacity-30"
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
        <button
          onClick={onDelete}
          aria-label="删除"
          className="rounded-sm p-1 text-ink-300 hover:text-red"
        >
          <Trash2 size={13} />
        </button>
      </div>

      {/* AI 完善气泡 */}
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

      {/* Edit popover */}
      <AnimatePresence>
        {editing && (
          <EditPopover
            item={item}
            initialDate={initialDate}
            showDate={showDate}
            showDueDate={showDueDate}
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

/* ---- 添加新条目 ---- */
function AddPlanRow({ onAdd }: { onAdd: (item: PlanItem) => void }) {
  const [open, setOpen] = useState(false)
  const [text, setText] = useState('')

  const handleSubmit = () => {
    const t = text.trim()
    if (!t) return
    onAdd({
      id: uid('pi'),
      text: t,
      done: false,
      order: Date.now(),
      priority: 'medium',
      note: '',
    })
    setText('')
    setOpen(false)
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2 rounded-sm px-2 py-2 text-body text-ink-400 transition-colors hover:bg-subtle hover:text-ink-700"
      >
        <Plus size={15} />
        添加计划
      </button>
    )
  }

  return (
    <AnimatePresence>
      <motion.div
        key="add-form"
        initial={{ opacity: 0, height: 0 }}
        animate={{ opacity: 1, height: 'auto' }}
        exit={{ opacity: 0, height: 0 }}
        transition={{ duration: 0.15 }}
        className="flex items-start gap-3 px-2 py-2"
      >
        <span className="mt-1.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 border-dashed border-line-strong" />
        <div className="min-w-0 flex-1">
          <input
            type="text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') handleSubmit()
              if (e.key === 'Escape') setOpen(false)
            }}
            placeholder="输入新计划…"
            autoFocus
            className="w-full bg-transparent text-md leading-6 text-ink-900 outline-none placeholder:text-ink-300"
          />
        </div>
        <button
          onClick={handleSubmit}
          disabled={!text.trim()}
          className="rounded-sm px-3 py-1 text-sm font-medium text-brand-600 hover:bg-subtle disabled:opacity-40"
        >
          添加
        </button>
        <button
          onClick={() => setOpen(false)}
          className="rounded-sm p-1 text-ink-300 hover:text-ink-700"
        >
          <X size={14} />
        </button>
      </motion.div>
    </AnimatePresence>
  )
}

/* ---- 主卡片 ---- */
interface TodayPlanProps {
  /** 查看日期（yyyy-MM-dd 本地日期键，由 Home 持有并与摘要卡共享） */
  date: string
  onChangeDate: (d: string) => void
}

export default function TodayPlan({ date, onChangeDate }: TodayPlanProps) {
  const notes = useNotesStore((s) => s.notes)
  const togglePlanItem = useNotesStore((s) => s.togglePlanItem)
  const updatePlanItem = useNotesStore((s) => s.updatePlanItem)
  const deletePlanItem = useNotesStore((s) => s.deletePlanItem)
  const addPlanItem = useNotesStore((s) => s.addPlanItem)
  const addNote = useNotesStore((s) => s.addNote)
  const reorderPlanItems = useNotesStore((s) => s.reorderPlanItems)
  const replacePlanItem = useNotesStore((s) => s.replacePlanItem)
  const aiReady = useAIReady()

  // IELTS 计划 store：今日任务组条目的操作全量桥接回 studyPlans（权威数据），保证与雅思中心一致
  const studyPlans = useIELTSStore((s) => s.studyPlans)
  const updateIeltsItem = useIELTSStore((s) => s.updatePlanItem)
  const deleteIeltsItem = useIELTSStore((s) => s.deletePlanItem)
  const moveIeltsItem = useIELTSStore((s) => s.movePlanItem)
  const replaceIeltsItems = useIELTSStore((s) => s.replacePlanItems)

  const today = dateKey()

  // 当天条目：跨所有「通用计划便签」按 planDate 汇总；历史条目没有 planDate 时回退到便签创建日。
  // 雅思学习计划便签不参与（它有自己的「今日任务」组与学习中心）
  const dayItems = useMemo(() => collectPlanItemsOnDate(notes, date), [notes, date])
  // 逾期未完成只在「今天」汇总：切到历史日期时应看到那一天的条目，而不是拿今天的逾期去污染历史视图
  const overdueItems = useMemo(
    () => (date === today ? collectOverduePlanItems(notes, today) : []),
    [date, notes, today],
  )

  // 雅思计划便签：最近一张（不限今天创建）；「今日任务」组只在查看今天时出现
  const ieltsNote = useMemo(() => findIELTSPlanNote(notes), [notes])
  const ieltsDueItems = useMemo(() => {
    if (date !== today || !ieltsNote?.planItems) return []
    return [...ieltsNote.planItems]
      .filter((pi) => pi.planType === 'ielts' && !!pi.dueDate && pi.dueDate <= today && !pi.done)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  }, [date, ieltsNote?.planItems, today])

  // 排序：done 沉底，其余保持 collect 顺序（便签创建时间 → order；Array.sort 稳定）
  const sortedDayItems = useMemo(() => {
    const arr = [...dayItems]
    arr.sort((a, b) => {
      if (a.item.done !== b.item.done) return a.item.done ? 1 : -1
      return 0
    })
    return arr
  }, [dayItems])

  // 双列按列填充（左列从上到下排完，再排右列），而非逐行左右交替；
  // 手动切片而不是 CSS columns：multi-column 会等高分栏且与 layout 动画不兼容
  const planColumns = useMemo(() => {
    const half = Math.ceil(sortedDayItems.length / 2)
    return [sortedDayItems.slice(0, half), sortedDayItems.slice(half)]
  }, [sortedDayItems])
  const ieltsColumns = useMemo(() => {
    const half = Math.ceil(ieltsDueItems.length / 2)
    return [ieltsDueItems.slice(0, half), ieltsDueItems.slice(half)]
  }, [ieltsDueItems])

  /**
   * 同便签内上/下移：跨便签汇总后「相邻」可能属于另一张便签，此时不允许移动 ——
   * reorderPlanItems 只能在单张便签内部按真实下标重排，硬传跨便签的全局下标会错位。
   */
  const moveTarget = useCallback((list: DatedPlanItem[], idx: number, dir: -1 | 1) => {
    const from = list[idx]
    const to = list[idx + dir]
    if (!from || !to || from.note.id !== to.note.id) return null
    const raw = from.note.planItems ?? []
    const fromRaw = raw.findIndex((pi) => pi.id === from.item.id)
    const toRaw = raw.findIndex((pi) => pi.id === to.item.id)
    if (fromRaw < 0 || toRaw < 0) return null
    return { noteId: from.note.id, from: fromRaw, to: toRaw }
  }, [])

  // 所选日期还没有任何条目时新建一张计划便签 —— 否则「添加计划」无处可写。
  // 首页添加的日期必须显式写进 planDate，不然会掉回便签创建日、在所选日期上看不到
  const handleAdd = useCallback(
    (item: PlanItem) => {
      const withItems = collectPlanItemsOnDate(notes, date)
      const targetNote = withItems.length > 0 ? withItems[withItems.length - 1].note : null
      if (targetNote) {
        addPlanItem(targetNote.id, { ...item, planDate: date, order: targetNote.planItems?.length ?? 0 })
        return
      }
      addNote({
        title: `计划 ${format(parseDateKey(date), 'M月d日')}`,
        contentMarkdown: '',
        kind: 'plan',
        notebookId: 'nb-plan',
        tags: ['计划'],
        aiGenerated: false,
        planItems: [{ ...item, planDate: date }],
      })
    },
    [notes, date, addPlanItem, addNote],
  )

  const handleAiApply = useCallback(
    (d: DatedPlanItem, newItems: PlanItem[]) => {
      // 新条目继承原条目日期：AI 返回里没带 planDate 时不能掉回便签创建日
      const dated = newItems.map((pi) => ({ ...pi, planDate: pi.planDate ?? planItemDate(d.note, d.item) }))
      replacePlanItem(d.note.id, d.item.id, dated)
      notify.success('计划已更新')
    },
    [replacePlanItem],
  )

  // 单行渲染（当天组与逾期组共用）：逾期组不允许上下移（要调顺序先移回原日期编辑）
  const renderRow = useCallback(
    (d: DatedPlanItem, gIdx: number, list: DatedPlanItem[], canMove: boolean, dateBadge?: string) => {
      const up = canMove ? moveTarget(list, gIdx, -1) : null
      const down = canMove ? moveTarget(list, gIdx, 1) : null
      return (
        <PlanRow
          key={d.item.id}
          item={d.item}
          dateBadge={dateBadge}
          rangeLabel={planItemRangeLabel(d.note, d.item)}
          aiReady={aiReady}
          contextItems={list.map((x) => x.item)}
          fullPlanMarkdown={d.note.contentMarkdown}
          initialDate={planItemDate(d.note, d.item)}
          showDate={d.item.planType !== 'ielts'}
          showDueDate={d.item.planType === 'ielts'}
          canMoveUp={!!up}
          canMoveDown={!!down}
          onToggle={() => {
            // 无步骤 → 沿用轻量 toggle；有步骤 → 父项勾选联动全部步骤（全勾/全取消）
            if ((d.item.steps ?? []).length === 0) togglePlanItem(d.note.id, d.item.id)
            else updatePlanItem(d.note.id, d.item.id, parentTogglePatch(d.item))
          }}
          onToggleStep={(stepId) => updatePlanItem(d.note.id, d.item.id, stepTogglePatch(d.item, stepId))}
          onEdit={(patch) => updatePlanItem(d.note.id, d.item.id, patch)}
          onDelete={() => deletePlanItem(d.note.id, d.item.id)}
          onMoveUp={() => {
            if (up) reorderPlanItems(up.noteId, up.from, up.to)
          }}
          onMoveDown={() => {
            if (down) reorderPlanItems(down.noteId, down.from, down.to)
          }}
          onAiApply={(newItems) => handleAiApply(d, newItems)}
        />
      )
    },
    [aiReady, moveTarget, handleAiApply, togglePlanItem, updatePlanItem, deletePlanItem, reorderPlanItems],
  )

  // IELTS 任务行：操作桥接回 useIELTSStore（studyPlans 是权威数据，卡片操作后雅思中心同步）；
  // 组内顺序是「到期/已过期」过滤视图，上下移按 itemId 作用于 store 数组，与雅思中心顺序联动
  const renderIeltsRow = useCallback(
    (item: PlanItem, idx: number) => {
      const group = findIELTSGroupByItemId(studyPlans, item.id)
      if (!group) return null
      return (
        <PlanRow
          key={item.id}
          item={item}
          aiReady={aiReady}
          contextItems={ieltsDueItems}
          fullPlanMarkdown={ieltsNote?.contentMarkdown}
          overdue={item.dueDate ? item.dueDate < today : false}
          initialDate={item.dueDate ?? today}
          showDate={false}
          showDueDate
          canMoveUp={idx > 0}
          canMoveDown={idx < ieltsDueItems.length - 1}
          onToggle={() => updateIeltsItem(group.id, item.id, parentTogglePatch(item))}
          onToggleStep={(stepId) => updateIeltsItem(group.id, item.id, stepTogglePatch(item, stepId))}
          onEdit={(patch) => updateIeltsItem(group.id, item.id, patch)}
          onDelete={() => deleteIeltsItem(group.id, item.id)}
          onMoveUp={() => moveIeltsItem(group.id, item.id, -1)}
          onMoveDown={() => moveIeltsItem(group.id, item.id, 1)}
          onAiApply={(newItems) => {
            // 新条目继承原条目到期日，避免完善后从今日任务组消失
            replaceIeltsItems(group.id, item.id, newItems.map((pi) => ({ ...pi, dueDate: item.dueDate })))
            notify.success('计划已更新')
          }}
        />
      )
    },
    [studyPlans, ieltsDueItems, ieltsNote, aiReady, today, updateIeltsItem, deleteIeltsItem, moveIeltsItem, replaceIeltsItems],
  )

  const activeCount = sortedDayItems.filter((d) => !d.item.done).length
  const doneCount = sortedDayItems.filter((d) => d.item.done).length
  const dailyHasItems = sortedDayItems.length > 0
  const allEmpty = !dailyHasItems && overdueItems.length === 0 && ieltsDueItems.length === 0

  return (
    <motion.section
      id="today-plan"
      {...innerEnter(3)}
      className="col-span-12 rounded-xl border border-line bg-surface p-6 shadow-card"
    >
      {/* Header：日期切换与摘要卡共享同一个查看日期（Home 持有 viewDate） */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <h3 className="flex items-center gap-2 text-xl font-semibold leading-6 text-ink-900">
            <ListTodo size={18} className="text-brand-500" />
            计划
          </h3>
          <DateSwitcher date={date} onChange={onChangeDate} />
        </div>
        <div className="flex items-center gap-3">
          {doneCount > 0 && <span className="text-sm text-ink-400">已完成 {doneCount} 项</span>}
          {activeCount > 0 && (
            <span className="rounded-full bg-brand-50 px-2.5 py-0.5 text-sm font-medium text-brand-600">
              {activeCount} 项待完成
            </span>
          )}
        </div>
      </div>

      {/* 整卡空态：当天无条目、无逾期、无雅思任务时才出现 */}
      {allEmpty ? (
        <div className="mt-6 flex flex-col items-center gap-3 py-8">
          <span className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-line-strong">
            <Flag size={20} className="text-ink-300" />
          </span>
          <p className="text-body text-ink-400">
            {date === today
              ? '这一天还没有计划，在快速记录中选「计划」生成一份吧 '
              : `${format(parseDateKey(date), 'M月d日')}还没有计划，点下方「添加计划」排一份吧 `}
            <Sparkles size={13} className="inline text-ai-500" />
          </p>
          <button
            onClick={() => {
              document.getElementById('quick-capture-input')?.focus()
              document.getElementById('quick-capture')?.scrollIntoView({ behavior: 'smooth' })
            }}
            className="rounded-sm bg-ai-500 px-4 py-1.5 text-body font-medium text-white hover:bg-ai-600"
          >
            去快速记录
          </button>
        </div>
      ) : (
        /* key=date：切换日期时内容淡入，明确「已经换了一天」；方向感由头部日期控件承担 */
        <motion.div
          key={date}
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
        >
          {/* 当天计划：平铺双列（时段仅作 tag 提示），顺序由 done 沉底 + 汇总顺序决定，可在同便签内上下移动 */}
          {dailyHasItems && (
            <div className="mt-4 grid grid-cols-1 gap-x-6 xl:grid-cols-2">
              {planColumns.map((colItems, ci) => (
                <div key={ci} className="min-w-0 divide-y divide-line">
                  <AnimatePresence initial={false}>
                    {colItems.map((d, idx) => {
                      // 全局索引（用于上下移动判断）：左列为自身索引，右列接左列长度
                      const gIdx = ci === 0 ? idx : planColumns[0].length + idx
                      return renderRow(d, gIdx, sortedDayItems, true)
                    })}
                  </AnimatePresence>
                </div>
              ))}
            </div>
          )}

          {/* 逾期未完成：只在今天卡片汇总（勾选完成即从此组消失，planDate 保留历史日期） */}
          {overdueItems.length > 0 && (
            <div className="mt-5 border-t border-line pt-4">
              <div className="mb-1 flex items-baseline gap-2">
                <span className="text-body font-medium text-ink-700">逾期未完成</span>
                <span className="text-sm text-ink-400">{overdueItems.length} 项 · 来自更早的日期</span>
              </div>
              <div className="mt-1 divide-y divide-line">
                {overdueItems.map((d, idx) =>
                  renderRow(
                    d,
                    idx,
                    overdueItems,
                    false,
                    `来自 ${format(parseDateKey(planItemDate(d.note, d.item)), 'M月d日')}`,
                  ),
                )}
              </div>
            </div>
          )}

          {/* 雅思 · 今日任务组：最近一张 IELTS 计划便签中到期/已过期未完成的条目；只在查看今天时出现 */}
          {date === today && ieltsNote && (
            <div className="mt-5 border-t border-line pt-4">
              <div className="mb-1 flex items-baseline gap-2">
                <span className="text-body font-medium text-ink-700">雅思 · 今日任务</span>
                {ieltsDueItems.length === 0 ? (
                  <span className="text-sm text-ink-400">今日无到期任务</span>
                ) : (
                  <span className="text-sm text-ink-400">{ieltsDueItems.length} 项</span>
                )}
              </div>
              {ieltsDueItems.length > 0 && (
                <div className="mt-3 grid grid-cols-1 gap-x-6 xl:grid-cols-2">
                  {ieltsColumns.map((colItems, ci) => (
                    <div key={ci} className="min-w-0 divide-y divide-line">
                      <AnimatePresence initial={false}>
                        {colItems.map((item, idx) => {
                          const gIdx = ci === 0 ? idx : ieltsColumns[0].length + idx
                          return renderIeltsRow(item, gIdx)
                        })}
                      </AnimatePresence>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}
        </motion.div>
      )}

      {/* 添加计划：始终可用；所选日期还没有计划便签时会自动新建一张（planDate 显式写入所选日期） */}
      <div className="mt-2 border-t border-line pt-1">
        <AddPlanRow onAdd={handleAdd} />
      </div>
    </motion.section>
  )
}
