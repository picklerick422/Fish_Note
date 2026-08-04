/**
 * 计划便签编辑器（notes.md）：清单主视图 + 折叠 Markdown 说明区。
 * 与首页 TodayPlan 卡片共享同一份 Note 数据（planItems），双向实时同步。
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
import type { PlanItem, PlanPriority } from '@/types'
import { cn, uid } from '@/lib/utils'
import { useNotesStore } from '@/store/useNotesStore'
import AutoLink from '@/components/shared/AutoLink'
import type { Note } from '@/types'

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
      className="absolute right-0 top-full z-20 mt-1 w-[320px] rounded-lg border border-line bg-surface p-4 shadow-lg"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-body font-medium text-ink-700">编辑计划</span>
        <button onClick={onClose} className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>

      <label className="mb-1.5 block text-sm text-ink-400">内容</label>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={2}
        className="mb-3 w-full resize-none rounded-sm border border-line bg-surface px-2.5 py-1.5 text-body text-ink-900 outline-none focus:border-ai-500"
      />

      <label className="mb-1.5 block text-sm text-ink-400">优先级</label>
      <div className="mb-3 flex gap-2">
        {(['high', 'medium', 'low'] as PlanPriority[]).map((p) => (
          <button
            key={p}
            onClick={() => setPriority(p)}
            className={cn(
              'rounded-sm px-3 py-1 text-sm font-medium transition-colors',
              priority === p
                ? 'text-white'
                : 'border border-line bg-surface text-ink-500 hover:bg-subtle',
            )}
            style={priority === p ? { backgroundColor: PRIORITY_CONFIG[p].color } : {}}
          >
            {PRIORITY_CONFIG[p].label}
          </button>
        ))}
      </div>

      <label className="mb-1.5 block text-sm text-ink-400">备注</label>
      <input
        type="text"
        value={note}
        onChange={(e) => setNote(e.target.value)}
        placeholder="预估耗时、补充说明…"
        className="mb-3 w-full rounded-sm border border-line bg-surface px-2.5 py-1.5 text-body text-ink-900 outline-none placeholder:text-ink-300 focus:border-ai-500"
      />

      <div className="flex justify-end gap-2">
        <button onClick={onClose} className="rounded-sm px-3 py-1.5 text-sm text-ink-400 hover:bg-subtle">
          取消
        </button>
        <button
          onClick={() => {
            onSave({ text: text.trim() || item.text, priority, note: note.trim() })
            onClose()
          }}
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
      exit={{ opacity: 0, height: 0 }}
      transition={{ duration: 0.2 }}
      className={cn(
        'group relative flex items-start gap-3 rounded-sm px-2 py-2 transition-colors hover:bg-subtle',
        item.done && 'opacity-50',
      )}
    >
      <button
        onClick={onToggle}
        className={cn(
          'mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
          item.done ? 'border-brand-500 bg-brand-500 text-white' : 'border-line-strong hover:border-brand-400',
        )}
      >
        {item.done && <Check size={11} strokeWidth={3} />}
      </button>

      <div className="min-w-0 flex-1">
        <AutoLink
          text={item.text}
          className={cn(
            'block text-md leading-6 text-ink-900 [overflow-wrap:anywhere]',
            item.done && 'line-through decoration-ink-300',
          )}
        />
        <div className="mt-0.5 flex items-center gap-2">
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
            style={{ backgroundColor: p.bg, color: p.color }}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.dot }} />
            {p.label}
          </span>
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
        <button onClick={() => setOpen(false)} className="rounded-sm p-1 text-ink-300 hover:text-ink-700">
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
      if (a.done !== b.done) return a.done ? 1 : -1
      return a.order - b.order
    })
  }, [note.planItems])

  const handleAdd = useCallback(
    (item: PlanItem) => {
      addPlanItem(note.id, { ...item, order: note.planItems?.length ?? 0 })
    },
    [note.id, note.planItems?.length, addPlanItem],
  )

  const handleMove = useCallback(
    (fromIdx: number, toIdx: number) => {
      reorderPlanItems(note.id, fromIdx, toIdx)
    },
    [note.id, reorderPlanItems],
  )

  const activeCount = sortedItems.filter((i) => !i.done).length
  const doneCount = sortedItems.filter((i) => i.done).length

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
          {doneCount > 0 && <span className="text-sm text-ink-400">已完成 {doneCount} 项</span>}
          {activeCount > 0 && (
            <span className="rounded-full bg-brand-50 px-2.5 py-0.5 text-sm font-medium text-brand-600">
              {activeCount} 项待完成
            </span>
          )}
        </div>
      </div>

      {/* AI 说明区（折叠） */}
      {note.contentMarkdown && note.contentMarkdown.trim() && (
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
                  <div dangerouslySetInnerHTML={{ __html: note.contentMarkdown.replace(/\n/g, '<br/>') }} />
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
              {sortedItems.map((item, idx) => (
                <PlanRow
                  key={item.id}
                  item={item}
                  index={idx}
                  total={sortedItems.length}
                  onToggle={() => togglePlanItem(note.id, item.id)}
                  onEdit={(patch) => updatePlanItem(note.id, item.id, patch)}
                  onDelete={() => deletePlanItem(note.id, item.id)}
                  onMoveUp={() => handleMove(idx, idx - 1)}
                  onMoveDown={() => handleMove(idx, idx + 1)}
                />
              ))}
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
