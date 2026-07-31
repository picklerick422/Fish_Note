import { useCallback, useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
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
import type { PlanItem, PlanPriority } from '@/types'
import { cn, uid } from '@/lib/utils'
import { useNotesStore } from '@/store/useNotesStore'
import { format } from 'date-fns'

const PRIORITY_CONFIG: Record<PlanPriority, { label: string; color: string; bg: string; dot: string }> = {
  high: { label: '高优', color: 'var(--red)', bg: 'var(--red-soft)', dot: 'var(--red)' },
  medium: { label: '中优', color: 'var(--amber)', bg: 'var(--amber-soft)', dot: 'var(--amber)' },
  low: { label: '低优', color: 'var(--ink-500)', bg: 'var(--bg-subtle)', dot: 'var(--ink-300)' },
}

/* ---- 编辑弹窗 ---- */
function EditPopover({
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
  const [note, setNote] = useState(item.note)

  return (
    <motion.div
      initial={{ opacity: 0, scale: 0.95, y: -4 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.95, y: -4 }}
      transition={{ duration: 0.16 }}
      className="absolute right-0 top-full z-20 mt-1 w-[320px] rounded-r-lg border border-line bg-surface p-4 shadow-lg"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-[13px] font-medium text-ink-700">编辑计划</span>
        <button onClick={onClose} className="rounded-r-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>

      <label className="mb-1.5 block text-[12px] text-ink-400">内容</label>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        className="mb-3 w-full resize-none rounded-r-sm border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink-900 outline-none focus:border-ai-500"
      />

      <label className="mb-1.5 block text-[12px] text-ink-400">优先级</label>
      <div className="mb-3 flex gap-2">
        {(['high', 'medium', 'low'] as PlanPriority[]).map((p) => (
          <button
            key={p}
            onClick={() => setPriority(p)}
            className={cn(
              'rounded-r-sm px-3 py-1 text-[12px] font-medium transition-colors',
              priority === p
                ? 'border border-current text-white'
                : 'border border-line bg-surface text-ink-500 hover:bg-subtle',
            )}
            style={priority === p ? { backgroundColor: PRIORITY_CONFIG[p].color, borderColor: PRIORITY_CONFIG[p].color } : {}}
          >
            {PRIORITY_CONFIG[p].label}
          </button>
        ))}
      </div>

      <label className="mb-1.5 block text-[12px] text-ink-400">备注</label>
      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="预估耗时、补充说明…"
        className="mb-3 w-full rounded-r-sm border border-line bg-surface px-2.5 py-1.5 text-[13px] text-ink-900 outline-none placeholder:text-ink-300 focus:border-ai-500"
      />

      <div className="flex justify-end gap-2">
        <button
          onClick={onClose}
          className="rounded-r-sm px-3 py-1.5 text-[12px] text-ink-400 hover:bg-subtle"
        >
          取消
        </button>
        <button
          onClick={() => {
            onSave({ text: text.trim() || item.text, priority, note: note.trim() })
            onClose()
          }}
          className="rounded-r-sm bg-ai-500 px-4 py-1.5 text-[12px] font-medium text-white hover:bg-ai-600"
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
  index,
  total,
  onToggle,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
}: {
  item: PlanItem
  index: number
  total: number
  onToggle: () => void
  onEdit: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onDelete: () => void
  onMoveUp: () => void
  onMoveDown: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [noteOpen, setNoteOpen] = useState(false)

  const p = PRIORITY_CONFIG[item.priority]

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, height: 0, marginBottom: 0 }}
      transition={{ duration: 0.2 }}
      className={cn(
        'group relative flex items-start gap-2.5 rounded-r-sm px-2 py-2 transition-colors hover:bg-subtle',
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
        {item.done && <Check size={11} strokeWidth={3} />}
      </button>

      {/* Content */}
      <div className="min-w-0 flex-1">
        <span
          className={cn(
            'block truncate text-[14px] leading-6 text-ink-900',
            item.done && 'line-through decoration-ink-300',
          )}
          title={item.text}
        >
          {item.text}
        </span>

        <div className="mt-0.5 flex items-center gap-2">
          {/* Priority badge */}
          <span
            className="inline-flex items-center gap-1 rounded-r-pill px-2 py-0.5 text-[11px] font-medium"
            style={{ backgroundColor: p.bg, color: p.color }}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.dot }} />
            {p.label}
          </span>

          {/* Note indicator */}
          {item.note && (
            <button
              onClick={() => setNoteOpen((v) => !v)}
              className={cn(
                'flex items-center gap-1 text-[11px] text-ink-400 transition-colors hover:text-ink-600',
                noteOpen && 'text-ink-600',
              )}
            >
              {noteOpen ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
              备注
            </button>
          )}
        </div>

        {/* Note expand */}
        <AnimatePresence>
          {noteOpen && item.note && (
            <motion.p
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="mt-1 overflow-hidden rounded-r-sm bg-subtle px-2.5 py-1.5 text-[12px] leading-5 text-ink-500"
            >
              {item.note}
            </motion.p>
          )}
        </AnimatePresence>
      </div>

      {/* Inline actions */}
      <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
        <button
          onClick={onMoveUp}
          disabled={index === 0}
          className="rounded-r-sm p-1 text-ink-300 hover:text-ink-600 disabled:opacity-30"
        >
          <ChevronUp size={14} />
        </button>
        <button
          onClick={onMoveDown}
          disabled={index === total - 1}
          className="rounded-r-sm p-1 text-ink-300 hover:text-ink-600 disabled:opacity-30"
        >
          <ChevronDown size={14} />
        </button>
        <button
          onClick={() => setEditing(true)}
          className="rounded-r-sm p-1 text-ink-300 hover:text-ink-600"
        >
          <Pencil size={13} />
        </button>
        <button
          onClick={onDelete}
          className="rounded-r-sm p-1 text-ink-300 hover:text-red-500"
        >
          <Trash2 size={13} />
        </button>
      </div>

      {/* Edit popover */}
      <AnimatePresence>
        {editing && (
          <EditPopover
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
        className="flex w-full items-center gap-2 rounded-r-sm px-2 py-2 text-[13px] text-ink-400 transition-colors hover:bg-subtle hover:text-ink-600"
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
            className="w-full bg-transparent text-[14px] leading-6 text-ink-900 outline-none placeholder:text-ink-300"
          />
        </div>
        <button
          onClick={handleSubmit}
          disabled={!text.trim()}
          className="rounded-r-sm px-3 py-1 text-[12px] font-medium text-brand-600 hover:bg-subtle disabled:opacity-40"
        >
          添加
        </button>
        <button
          onClick={() => setOpen(false)}
          className="rounded-r-sm p-1 text-ink-300 hover:text-ink-600"
        >
          <X size={14} />
        </button>
      </motion.div>
    </AnimatePresence>
  )
}

/* ---- 主卡片 ---- */
export default function TodayPlan() {
  const notes = useNotesStore((s) => s.notes)
  const togglePlanItem = useNotesStore((s) => s.togglePlanItem)
  const updatePlanItem = useNotesStore((s) => s.updatePlanItem)
  const deletePlanItem = useNotesStore((s) => s.deletePlanItem)
  const addPlanItem = useNotesStore((s) => s.addPlanItem)
  const reorderPlanItems = useNotesStore((s) => s.reorderPlanItems)

  // 查找今日计划 Note
  const planNote = useMemo(() => {
    const today = format(new Date(), 'yyyy-MM-dd')
    return notes.find(
      (n) =>
        n.kind === 'plan' &&
        !n.deletedAt &&
        format(new Date(n.createdAt), 'yyyy-MM-dd') === today,
    )
  }, [notes])

  // 排序：done 的沉底，按 order 正序
  const sortedItems = useMemo(() => {
    if (!planNote?.planItems) return []
    return [...planNote.planItems].sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1
      return a.order - b.order
    })
  }, [planNote?.planItems])

  const handleAdd = useCallback(
    (item: PlanItem) => {
      if (!planNote) return
      addPlanItem(planNote.id, { ...item, order: planNote.planItems?.length ?? 0 })
    },
    [planNote, addPlanItem],
  )

  const handleMove = useCallback(
    (fromIdx: number, toIdx: number) => {
      if (!planNote) return
      reorderPlanItems(planNote.id, fromIdx, toIdx)
    },
    [planNote, reorderPlanItems],
  )

  const activeCount = sortedItems.filter((i) => !i.done).length
  const doneCount = sortedItems.filter((i) => i.done).length

  return (
    <motion.section
      id="today-plan"
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: 0.52, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="col-span-12 rounded-r-xl border border-line bg-surface p-6 shadow-card"
    >
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-baseline gap-3">
          <h3 className="flex items-center gap-2 text-[16px] font-semibold leading-6 text-ink-900">
            <ListTodo size={18} className="text-brand-500" />
            今日计划
          </h3>
          <span className="text-[12px] tracking-[0.02em] text-ink-400">
            {format(new Date(), 'M月d日')}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {doneCount > 0 && (
            <span className="text-[12px] text-ink-400">
              已完成 {doneCount} 项
            </span>
          )}
          {activeCount > 0 && (
            <span className="rounded-r-pill bg-brand-50 px-2.5 py-0.5 text-[12px] font-medium text-brand-600">
              {activeCount} 项待完成
            </span>
          )}
        </div>
      </div>

      {/* Plan items */}
      {!planNote || sortedItems.length === 0 ? (
        <div className="mt-6 flex flex-col items-center gap-3 py-8">
          <span className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-line-strong">
            <Flag size={20} className="text-ink-300" />
          </span>
          <p className="text-[13px] text-ink-400">
            还没有今日计划，在快速记录中选「计划」生成一份吧{' '}
            <Sparkles size={13} className="inline text-ai-500" />
          </p>
          <button
            onClick={() => {
              document.getElementById('quick-capture-input')?.focus()
              document.getElementById('quick-capture')?.scrollIntoView({ behavior: 'smooth' })
            }}
            className="rounded-r-sm bg-ai-500 px-4 py-1.5 text-[13px] font-medium text-white hover:bg-ai-600"
          >
            去快速记录
          </button>
        </div>
      ) : (
        <div className="mt-4 grid grid-cols-1 divide-y divide-line xl:grid-cols-2 xl:divide-y-0 xl:gap-x-6">
          <AnimatePresence initial={false}>
            {sortedItems.map((item, idx) => (
              <PlanRow
                key={item.id}
                item={item}
                index={idx}
                total={sortedItems.length}
                onToggle={() => togglePlanItem(planNote.id, item.id)}
                onEdit={(patch) => updatePlanItem(planNote.id, item.id, patch)}
                onDelete={() => deletePlanItem(planNote.id, item.id)}
                onMoveUp={() => handleMove(idx, idx - 1)}
                onMoveDown={() => handleMove(idx, idx + 1)}
              />
            ))}
          </AnimatePresence>
        </div>
      )}

      {/* Add new item */}
      {planNote && (
        <div className="mt-2 border-t border-line pt-1">
          <AddPlanRow onAdd={handleAdd} />
        </div>
      )}
    </motion.section>
  )
}
