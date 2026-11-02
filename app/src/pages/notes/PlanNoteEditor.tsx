/**
 * 计划便签编辑器（notes.md）：清单主视图 + 折叠 Markdown 说明区。
 * 与首页「计划」卡片共享同一份 Note 数据（planItems）。
 * v2 起条目带归属日期（planDate）：一张便签可以跨多天（一次快速记录生成多天计划），
 * 跨天时每行显示日期徽章；历史条目没有 planDate 时按便签创建日回退（见 lib/plan.ts planItemDate）。
 * v3 起条目可带区间（planDateEnd）与子步骤（steps）：行内显示范围 chip 与「n/N」步骤进度，
 * 步骤可单独勾选，父项完成状态由步骤派生（与首页计划卡同一套规则）。
 */
import { useCallback, useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import {
  Check,
  ChevronDown,
  ChevronUp,
  ListTodo,
  Pencil,
  Plus,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import type { Note, PlanItem, PlanPriority } from '@/types'
import { cn, uid } from '@/lib/utils'
import { addDaysToKey, dateKey, planDateLabel } from '@/lib/date'
import { planItemDate, planItemEnd, planItemRangeLabel } from '@/lib/plan'
import { useNotesStore } from '@/store/useNotesStore'
import AutoLink from '@/components/shared/AutoLink'
import PlanItemFields from '@/components/shared/PlanItemFields'

const PRIORITY_CONFIG: Record<PlanPriority, { label: string; color: string; bg: string; dot: string }> = {
  high: { label: '高优', color: 'var(--red)', bg: 'var(--red-soft)', dot: 'var(--red)' },
  medium: { label: '中优', color: 'var(--amber)', bg: 'var(--amber-soft)', dot: 'var(--amber)' },
  low: { label: '低优', color: 'var(--ink-500)', bg: 'var(--bg-subtle)', dot: 'var(--ink-300)' },
}

/**
 * 条目的完成状态：有子步骤时由「全部步骤完成」派生，否则就是父项自己的勾选状态。
 * 与首页计划卡的派生规则保持一致（父项 = 全部步骤完成状态）。
 */
function isItemDone(item: PlanItem): boolean {
  const steps = item.steps ?? []
  return steps.length > 0 ? steps.every((st) => st.done) : item.done
}

/* ---- 编辑弹窗 ---- */
function EditPopover({
  item,
  initialDate,
  showDate,
  onSave,
  onClose,
}: {
  item: PlanItem
  /** 条目当前的有效日期（planDate ?? 便签创建日），日期字段的初值 */
  initialDate: string
  /** 是否展示「日期」字段：雅思条目用自己的到期日体系，不显示归属日期 */
  showDate: boolean
  onSave: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onClose: () => void
}) {
  // 草稿：字段改动先落本地，点「保存」才一次性写回便签（取消不留痕）
  const [draft, setDraft] = useState<PlanItem>(() => ({ ...item, planDate: item.planDate ?? initialDate }))

  const save = () => {
    // 步骤去掉空白项；有步骤时父项完成状态 = 全部步骤完成（与首页派生规则一致）
    const keptSteps = (draft.steps ?? [])
      .map((st) => ({ ...st, text: st.text.trim() }))
      .filter((st) => st.text)
    const steps = keptSteps.length > 0 ? keptSteps : undefined
    onSave({
      text: draft.text.trim() || item.text,
      priority: draft.priority,
      period: draft.period,
      note: draft.note.trim(),
      ...(showDate ? { planDate: draft.planDate, planDateEnd: draft.planDateEnd } : {}),
      steps,
      ...(steps ? { done: steps.every((st) => st.done) } : {}),
    })
    onClose()
  }

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.95, y: -4 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.95, y: -4 }}
      transition={{ duration: 0.16 }}
      className="absolute right-0 top-full z-20 mt-1 w-[360px] rounded-lg border border-line bg-surface p-4 shadow-lg"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-body font-medium text-ink-700">编辑计划</span>
        <button onClick={onClose} aria-label="关闭" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>

      {/* 字段控件与首页编辑弹窗、快速记录草稿行共用同一份实现 */}
      <PlanItemFields
        item={draft}
        dateValue={initialDate}
        showText
        showDate={showDate}
        onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
      />

      <div className="mt-4 flex justify-end gap-2">
        <button onClick={onClose} className="rounded-sm px-3 py-1.5 text-sm text-ink-400 hover:bg-subtle">
          取消
        </button>
        <button onClick={save} className="rounded-sm bg-ai-500 px-4 py-1.5 text-sm font-medium text-white hover:bg-ai-600">
          保存
        </button>
      </div>
    </motion.div>
  )
}

/* ---- 单条计划 ---- */
function PlanRow({
  item,
  done,
  index,
  total,
  dateLabel,
  initialDate,
  showDate,
  onToggle,
  onToggleStep,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
}: {
  item: PlanItem
  /** 派生后的完成状态（有步骤时 = 全部步骤完成） */
  done: boolean
  index: number
  total: number
  /** 日期徽章文案：跨天条目优先显示区间（10.27–10.28），跨天便签里的单日条目显示归属日 */
  dateLabel?: string
  /** 编辑弹窗里日期字段的初值（有效日期） */
  initialDate: string
  /** 是否展示日期字段（雅思条目走自己的到期日体系） */
  showDate: boolean
  onToggle: () => void
  onToggleStep: (stepId: string) => void
  onEdit: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onDelete: () => void
  onMoveUp: () => void
  onMoveDown: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [noteOpen, setNoteOpen] = useState(false)
  const [stepsOpen, setStepsOpen] = useState(false)
  const steps = item.steps ?? []
  const doneSteps = steps.filter((st) => st.done).length
  const p = PRIORITY_CONFIG[item.priority]

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.2 }}
      className={cn(
        'group relative flex items-start gap-3 rounded-sm px-2 py-2 transition-colors hover:bg-subtle',
        done && 'opacity-50',
      )}
    >
      <button
        onClick={onToggle}
        aria-label={done ? '取消完成' : '标记完成'}
        className={cn(
          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
          done ? 'border-brand-500 bg-brand-500 text-white' : 'border-line-strong hover:border-brand-400',
        )}
      >
        {done && <Check size={11} strokeWidth={3} />}
      </button>

      <div className="min-w-0 flex-1">
        <AutoLink
          text={item.text}
          className={cn(
            'block text-md leading-6 text-ink-900 [overflow-wrap:anywhere]',
            done && 'line-through decoration-ink-300',
          )}
        />
        <div className="mt-0.5 flex flex-wrap items-center gap-2">
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
            style={{ backgroundColor: p.bg, color: p.color }}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.dot }} />
            {p.label}
          </span>
          {dateLabel && (
            <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-xs font-medium text-ink-500">
              {dateLabel}
            </span>
          )}
          {steps.length > 0 && (
            <button
              onClick={() => setStepsOpen((v) => !v)}
              aria-expanded={stepsOpen}
              aria-label={stepsOpen ? '收起步骤' : '展开步骤'}
              className={cn(
                'flex items-center gap-1 text-xs text-ink-400 transition-colors hover:text-ink-700',
                stepsOpen && 'text-ink-700',
              )}
            >
              <ChevronDown size={12} className={cn('transition-transform', stepsOpen && 'rotate-180')} />
              步骤 {doneSteps}/{steps.length}
            </button>
          )}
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
        <AnimatePresence>
          {noteOpen && item.note && (
            <motion.p
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="mt-1 overflow-hidden rounded-sm bg-subtle px-2.5 py-1.5 text-sm leading-5 text-ink-500"
            >
              <AutoLink text={item.note} />
            </motion.p>
          )}
        </AnimatePresence>
        {/* 子步骤：缩进列表，逐条可勾选；勾选状态由父组件按派生规则写回便签 */}
        <AnimatePresence initial={false}>
          {stepsOpen && steps.length > 0 && (
            <motion.ul
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="mt-1 space-y-0.5 overflow-hidden border-l border-line pl-3"
            >
              {steps.map((st) => (
                <li key={st.id}>
                  <button
                    type="button"
                    onClick={() => onToggleStep(st.id)}
                    aria-label={st.done ? `取消完成步骤「${st.text}」` : `标记步骤「${st.text}」完成`}
                    className="flex w-full items-start gap-2 rounded-sm py-0.5 text-left"
                  >
                    <span
                      className={cn(
                        'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border transition-colors',
                        st.done
                          ? 'border-brand-500 bg-brand-500 text-white'
                          : 'border-line-strong hover:border-brand-400',
                      )}
                    >
                      {st.done && <Check size={9} strokeWidth={3} />}
                    </span>
                    <span
                      className={cn(
                        'text-body leading-5 [overflow-wrap:anywhere]',
                        st.done ? 'text-ink-400 line-through decoration-ink-300' : 'text-ink-700',
                      )}
                    >
                      {st.text}
                    </span>
                  </button>
                </li>
              ))}
            </motion.ul>
          )}
        </AnimatePresence>
      </div>

      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button onClick={onMoveUp} disabled={index === 0} aria-label="上移" className="rounded-sm p-1 text-ink-300 hover:text-ink-700 disabled:opacity-30">
          <ChevronUp size={14} />
        </button>
        <button onClick={onMoveDown} disabled={index === total - 1} aria-label="下移" className="rounded-sm p-1 text-ink-300 hover:text-ink-700 disabled:opacity-30">
          <ChevronDown size={14} />
        </button>
        <button onClick={() => setEditing(true)} aria-label="编辑" className="rounded-sm p-1 text-ink-300 hover:text-ink-700">
          <Pencil size={13} />
        </button>
        <button onClick={onDelete} aria-label="删除" className="rounded-sm p-1 text-ink-300 hover:text-red">
          <Trash2 size={13} />
        </button>
      </div>

      <AnimatePresence>
        {editing && (
          <EditPopover
            item={item}
            initialDate={initialDate}
            showDate={showDate}
            onSave={(patch) => { onEdit(patch); setEditing(false) }}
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
    onAdd({ id: uid('pi'), text: t, done: false, order: Date.now(), priority: 'medium', note: '' })
    setText('')
    setOpen(false)
  }

  if (!open) {
    return (
      <button
        onClick={() => setOpen(true)}
        className="flex w-full items-center gap-2 rounded-sm px-2 py-2 text-body text-ink-400 transition-colors hover:bg-subtle hover:text-ink-700"
      >
        <Plus size={15} />添加计划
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
          className="min-w-0 flex-1 bg-transparent text-md leading-6 text-ink-900 outline-none placeholder:text-ink-300"
        />
        <button onClick={handleSubmit} disabled={!text.trim()} className="rounded-sm px-3 py-1 text-sm font-medium text-brand-600 hover:bg-subtle disabled:opacity-40">
          添加
        </button>
        <button onClick={() => setOpen(false)} aria-label="取消添加" className="rounded-sm p-1 text-ink-300 hover:text-ink-700">
          <X size={14} />
        </button>
      </motion.div>
    </AnimatePresence>
  )
}

/* ---- 主组件 ---- */
interface PlanNoteEditorProps {
  note: Note
}

export default function PlanNoteEditor({ note }: PlanNoteEditorProps) {
  const togglePlanItem = useNotesStore((s) => s.togglePlanItem)
  const updatePlanItem = useNotesStore((s) => s.updatePlanItem)
  const deletePlanItem = useNotesStore((s) => s.deletePlanItem)
  const addPlanItem = useNotesStore((s) => s.addPlanItem)
  const reorderPlanItems = useNotesStore((s) => s.reorderPlanItems)

  const [summaryOpen, setSummaryOpen] = useState(true)

  const sortedItems = useMemo(() => {
    if (!note.planItems) return []
    return [...note.planItems].sort((a, b) => {
      const ad = isItemDone(a)
      const bd = isItemDone(b)
      if (ad !== bd) return ad ? 1 : -1
      return a.order - b.order
    })
  }, [note.planItems])

  // 这张便签覆盖了哪些日期：区间条目把 [planDate, planDateEnd] 里的每一天都算进去，
  // 历史条目回退到创建日。跨天时每行显示日期徽章，单日不显示避免噪音
  const distinctDates = useMemo(() => {
    const set = new Set<string>()
    for (const item of note.planItems ?? []) {
      const start = planItemDate(note, item)
      const end = planItemEnd(note, item)
      // 防御性上限：即使数据里的区间异常长，也不会在这里空转
      let cursor = start
      let guard = 0
      while (cursor <= end && guard < 366) {
        set.add(cursor)
        cursor = addDaysToKey(cursor, 1)
        guard++
      }
    }
    return set
  }, [note])
  const multiDay = distinctDates.size > 1

  // 在便签编辑器里新增条目：继承这张便签里最晚的计划日期（没有条目时用创建日）。
  // 日期必须显式给：首页卡片按日期取条目，缺 planDate 的新条目会掉回创建日、在所选日期上看不到
  const addDefaultDate = useMemo(() => {
    const dates = [...distinctDates].sort()
    return dates[dates.length - 1] ?? dateKey(new Date(note.createdAt))
  }, [distinctDates, note.createdAt])

  const handleAdd = useCallback(
    (item: PlanItem) => {
      addPlanItem(note.id, { ...item, order: note.planItems?.length ?? 0, planDate: addDefaultDate })
    },
    [note.id, note.planItems?.length, addDefaultDate, addPlanItem],
  )

  const handleMove = useCallback(
    (fromIdx: number, toIdx: number) => {
      reorderPlanItems(note.id, fromIdx, toIdx)
    },
    [note.id, reorderPlanItems],
  )

  /** 父项勾选：有步骤时全部勾选 / 全部取消；无步骤沿用 togglePlanItem */
  const handleToggle = useCallback(
    (item: PlanItem) => {
      const steps = item.steps ?? []
      if (steps.length === 0) {
        togglePlanItem(note.id, item.id)
        return
      }
      const nextDone = !isItemDone(item)
      updatePlanItem(note.id, item.id, {
        done: nextDone,
        steps: steps.map((st) => ({ ...st, done: nextDone })),
      })
    },
    [note.id, togglePlanItem, updatePlanItem],
  )

  /** 单个步骤勾选：步骤全勾 → 父项完成；任一取消 → 父项取消 */
  const handleToggleStep = useCallback(
    (item: PlanItem, stepId: string) => {
      const steps = item.steps ?? []
      const nextSteps = steps.map((st) => (st.id === stepId ? { ...st, done: !st.done } : st))
      updatePlanItem(note.id, item.id, {
        steps: nextSteps,
        done: nextSteps.length > 0 && nextSteps.every((st) => st.done),
      })
    },
    [note.id, updatePlanItem],
  )

  /**
   * AI 说明区只展示清单之前的头部（详细档的一句摘要）。
   * 简洁档正文就是纯清单，再整段渲染一遍会和下面的条目列表重复。
   */
  const summaryHead = useMemo(
    () => (note.contentMarkdown ?? '').split(/^\s*[-*]\s+\[[ xX]\]\s+/m)[0].replace(/\s+$/, '').trim(),
    [note.contentMarkdown],
  )

  const activeCount = sortedItems.filter((i) => !isItemDone(i)).length
  const doneCount = sortedItems.filter((i) => isItemDone(i)).length

  return (
    <div className="flex h-full flex-col bg-surface">
      {/* Header */}
      <div className="flex shrink-0 items-center justify-between border-b border-line px-6 py-4">
        <div className="flex items-baseline gap-3">
          <h2 className="flex items-center gap-2 text-2xl font-semibold text-ink-900">
            <ListTodo size={20} className="text-brand-500" />
            {note.title}
          </h2>
        </div>
        <div className="flex items-center gap-3">
          {multiDay && <span className="text-sm text-ink-400">跨 {distinctDates.size} 天</span>}
          {doneCount > 0 && <span className="text-sm text-ink-400">已完成 {doneCount} 项</span>}
          {activeCount > 0 && (
            <span className="rounded-full bg-brand-50 px-2.5 py-0.5 text-sm font-medium text-brand-600">
              {activeCount} 项待完成
            </span>
          )}
        </div>
      </div>

      {/* AI 说明区（折叠）：没有头部（纯清单）时不显示，避免与条目列表重复 */}
      {summaryHead && (
        <div className="shrink-0 border-b border-line">
          <button
            onClick={() => setSummaryOpen((v) => !v)}
            className="flex w-full items-center gap-2 px-6 py-2 text-body font-medium text-ink-500 transition-colors hover:bg-subtle"
          >
            <Sparkles size={13} className="text-ai-500" />
            AI 生成说明
            <ChevronDown
              size={14}
              className={cn('transition-transform', summaryOpen && 'rotate-180')}
            />
          </button>
          <AnimatePresence>
            {summaryOpen && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                transition={{ duration: 0.2 }}
                className="overflow-hidden"
              >
                <div className="markdown-body px-6 pb-3 text-body text-ink-700">
                  <div dangerouslySetInnerHTML={{ __html: summaryHead.replace(/\n/g, '<br/>') }} />
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      )}

      {/* Plan items list */}
      <div className="flex-1 overflow-y-auto">
        {sortedItems.length === 0 ? (
          <div className="flex flex-col items-center gap-3 py-12">
            <span className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-line-strong">
              <ListTodo size={20} className="text-ink-300" />
            </span>
            <p className="text-body text-ink-400">暂无计划项，点击下方按钮添加</p>
          </div>
        ) : (
          <div className="divide-y divide-line py-2">
            <AnimatePresence initial={false}>
              {sortedItems.map((item, idx) => {
                const effectiveDate = planItemDate(note, item)
                const rangeLabel = planItemRangeLabel(note, item)
                return (
                  <PlanRow
                    key={item.id}
                    item={item}
                    done={isItemDone(item)}
                    index={idx}
                    total={sortedItems.length}
                    dateLabel={rangeLabel ?? (multiDay ? planDateLabel(effectiveDate) : undefined)}
                    initialDate={effectiveDate}
                    showDate={item.planType !== 'ielts'}
                    onToggle={() => handleToggle(item)}
                    onToggleStep={(stepId) => handleToggleStep(item, stepId)}
                    onEdit={(patch) => updatePlanItem(note.id, item.id, patch)}
                    onDelete={() => deletePlanItem(note.id, item.id)}
                    onMoveUp={() => handleMove(idx, idx - 1)}
                    onMoveDown={() => handleMove(idx, idx + 1)}
                  />
                )
              })}
            </AnimatePresence>
          </div>
        )}
      </div>

      {/* Bottom add row */}
      <div className="shrink-0 border-t border-line px-4 py-1">
        <AddPlanRow onAdd={handleAdd} />
      </div>
    </div>
  )
}
