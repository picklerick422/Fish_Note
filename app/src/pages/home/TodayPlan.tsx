import { useCallback, useMemo, useRef, useState } from 'react'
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
import type { PlanItem, PlanPeriod, PlanPriority } from '@/types'
import { cn, uid } from '@/lib/utils'
import { PLAN_PRIORITY_UI } from '@/lib/plan'
import { useNotesStore } from '@/store/useNotesStore'
import { useIELTSStore, findIELTSPlanNote, findIELTSGroupByItemId } from '@/store/useIELTSStore'
import { useAIReady } from '@/store/useSettingsStore'
import { notify } from '@/lib/toast'
import RefinePopover from './TodayPlanRefinePopover'
import AutoLink from '@/components/shared/AutoLink'
import { useClickOutside } from '@/hooks/use-click-outside'
import { format } from 'date-fns'

const PRIORITY_CONFIG = PLAN_PRIORITY_UI

/* ---- 时段 tag：今日计划条目在优先级旁显示所在时段（不做分组排序） ---- */
const PERIOD_META: Record<PlanPeriod, { label: string; icon: string }> = {
  morning: { label: '上午', icon: '☀️' },
  afternoon: { label: '下午', icon: '🌤' },
  evening: { label: '晚上', icon: '🌙' },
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
  const [period, setPeriod] = useState<PlanPeriod | undefined>(item.period)
  const [dueDate, setDueDate] = useState(item.dueDate ?? '')
  const [note, setNote] = useState(item.note)
  const boxRef = useRef<HTMLDivElement>(null)

  // 点击弹窗外部关闭
  useClickOutside(boxRef, onClose)

  return (
    <motion.div
      ref={boxRef}
      initial={{ opacity: 0, scale: 0.96, y: -6 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.96, y: -6 }}
      transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
      style={{ transformOrigin: 'top right' }}
      className="absolute right-0 top-full z-20 mt-1 w-[320px] rounded-lg border border-line bg-surface p-4 shadow-lg transition-shadow duration-200 hover:shadow-ai"
    >
      <div className="mb-3 flex items-center justify-between">
        <span className="text-body font-medium text-ink-700">编辑计划</span>
        <button onClick={onClose} aria-label="关闭编辑" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
          <X size={14} />
        </button>
      </div>

      <label className="mb-1.5 block text-sm text-ink-400">内容</label>
      <textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Escape') onClose()
        }}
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
                ? 'border border-current text-white'
                : 'border border-line bg-surface text-ink-500 hover:bg-subtle',
            )}
            style={priority === p ? { backgroundColor: PRIORITY_CONFIG[p].color, borderColor: PRIORITY_CONFIG[p].color } : {}}
          >
            {PRIORITY_CONFIG[p].label}
          </button>
        ))}
      </div>

      <label className="mb-1.5 block text-sm text-ink-400">时段（再次点击已选时段可取消）</label>
      <div className="mb-3 flex gap-2">
        {(['morning', 'afternoon', 'evening'] as PlanPeriod[]).map((p) => (
          <button
            key={p}
            onClick={() => setPeriod(period === p ? undefined : p)}
            className={cn(
              'rounded-sm px-3 py-1 text-sm font-medium transition-colors',
              period === p
                ? 'border border-current text-white'
                : 'border border-line bg-surface text-ink-500 hover:bg-subtle',
            )}
            style={
              period === p
                ? // 选中色按时段语义：上午=amber（晨光）、下午=品牌蓝、晚上=主题紫
                  { backgroundColor: p === 'morning' ? 'var(--amber)' : p === 'afternoon' ? 'var(--brand-500)' : 'var(--ai-500)' }
                : {}
            }
          >
            {PERIOD_META[p].icon} {PERIOD_META[p].label}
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

      <label className="mb-1.5 block text-sm text-ink-400">到期日（可选，IELTS 任务填了会在当天出现在「雅思 · 今日任务」组）</label>
      <input
        type="date"
        value={dueDate}
        onChange={(e) => setDueDate(e.target.value)}
        className="mb-3 w-full rounded-sm border border-line bg-surface px-2.5 py-1.5 text-body text-ink-900 outline-none placeholder:text-ink-300 focus:border-ai-500"
      />

      <div className="flex justify-end gap-2">
        <button
          onClick={onClose}
          className="rounded-sm px-3 py-1.5 text-sm text-ink-400 hover:bg-subtle"
        >
          取消
        </button>
        <button
          onClick={() => {
            onSave({ text: text.trim() || item.text, priority, period, note: note.trim(), dueDate: dueDate || undefined })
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
  aiReady,
  contextItems,
  fullPlanMarkdown,
  overdue,
  onToggle,
  onEdit,
  onDelete,
  onMoveUp,
  onMoveDown,
  onAiApply,
}: {
  item: PlanItem
  index: number
  total: number
  aiReady: boolean
  contextItems: PlanItem[]
  /** 今日计划完整笔记 Markdown（供 AI 整体理解当天计划） */
  fullPlanMarkdown?: string
  /** 已过期标记（仅 IELTS 到期条目显示：dueDate 早于今天且未完成） */
  overdue?: boolean
  onToggle: () => void
  onEdit: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  onDelete: () => void
  onMoveUp: () => void
  onMoveDown: () => void
  onAiApply: (newItems: PlanItem[]) => void
}) {
  const [editing, setEditing] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [noteOpen, setNoteOpen] = useState(false)

  const p = PRIORITY_CONFIG[item.priority]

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

        <div className="mt-0.5 flex items-center gap-2">
          {/* Priority badge */}
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium"
            style={{ backgroundColor: p.bg, color: p.color }}
          >
            <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: p.dot }} />
            {p.label}
          </span>

          {/* Period tag：紧随优先级旁，仅含 period 的条目（今日计划）显示 */}
          {item.period && (
            <span className="inline-flex items-center gap-1 rounded-full bg-subtle px-2 py-0.5 text-xs font-medium text-ink-500">
              {PERIOD_META[item.period].icon} {PERIOD_META[item.period].label}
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
          disabled={index === 0}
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
          disabled={index === total - 1}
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
export default function TodayPlan() {
  const notes = useNotesStore((s) => s.notes)
  const togglePlanItem = useNotesStore((s) => s.togglePlanItem)
  const updatePlanItem = useNotesStore((s) => s.updatePlanItem)
  const deletePlanItem = useNotesStore((s) => s.deletePlanItem)
  const addPlanItem = useNotesStore((s) => s.addPlanItem)
  const reorderPlanItems = useNotesStore((s) => s.reorderPlanItems)
  const replacePlanItem = useNotesStore((s) => s.replacePlanItem)
  const aiReady = useAIReady()

  // IELTS 计划 store：今日任务组条目的操作全量桥接回 studyPlans（权威数据），保证与雅思中心一致
  const studyPlans = useIELTSStore((s) => s.studyPlans)
  const updateIeltsItem = useIELTSStore((s) => s.updatePlanItem)
  const deleteIeltsItem = useIELTSStore((s) => s.deletePlanItem)
  const moveIeltsItem = useIELTSStore((s) => s.movePlanItem)
  const replaceIeltsItems = useIELTSStore((s) => s.replacePlanItems)

  const todayStr = useMemo(() => format(new Date(), 'yyyy-MM-dd'), [])

  // 每日计划便签：今天创建的 plan 便签，排除 IELTS 计划便签（长周期计划另设「雅思 · 今日任务」组）
  const dailyNote = useMemo(() => {
    const ieltsId = findIELTSPlanNote(notes)?.id
    return notes.find(
      (n) =>
        n.kind === 'plan' &&
        !n.deletedAt &&
        format(new Date(n.createdAt), 'yyyy-MM-dd') === todayStr &&
        n.id !== ieltsId,
    )
  }, [notes, todayStr])

  // IELTS 计划便签：最近一张（不限今天创建，跨天后过期任务仍可见）
  const ieltsNote = useMemo(() => findIELTSPlanNote(notes), [notes])

  // 今日 IELTS 任务：dueDate <= 今天 且未完成（勾选完成即消失），按 order 排序
  const ieltsDueItems = useMemo(() => {
    if (!ieltsNote?.planItems) return []
    return [...ieltsNote.planItems]
      .filter((pi) => pi.planType === 'ielts' && !!pi.dueDate && pi.dueDate <= todayStr && !pi.done)
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
  }, [ieltsNote?.planItems, todayStr])

  // 排序：done 的沉底，按 order 正序
  const sortedItems = useMemo(() => {
    if (!dailyNote?.planItems) return []
    return [...dailyNote.planItems].sort((a, b) => {
      if (a.done !== b.done) return a.done ? 1 : -1
      return a.order - b.order
    })
  }, [dailyNote?.planItems])

  // 双列按列填充（左列从上到下排完，再排右列），而非逐行左右交替；
  // 手动切片而不是 CSS columns：multi-column 会等高分栏且与 layout 动画不兼容
  const planColumns = useMemo(() => {
    const half = Math.ceil(sortedItems.length / 2)
    return [sortedItems.slice(0, half), sortedItems.slice(half)]
  }, [sortedItems])

  // IELTS 任务组同样双列按列填充（与每日计划一致）
  const ieltsColumns = useMemo(() => {
    const half = Math.ceil(ieltsDueItems.length / 2)
    return [ieltsDueItems.slice(0, half), ieltsDueItems.slice(half)]
  }, [ieltsDueItems])

  const handleAdd = useCallback(
    (item: PlanItem) => {
      if (!dailyNote) return
      addPlanItem(dailyNote.id, { ...item, order: dailyNote.planItems?.length ?? 0 })
    },
    [dailyNote, addPlanItem],
  )

  const handleMove = useCallback(
    (fromIdx: number, toIdx: number) => {
      if (!dailyNote) return
      reorderPlanItems(dailyNote.id, fromIdx, toIdx)
    },
    [dailyNote, reorderPlanItems],
  )

  const handleAiApply = useCallback(
    (itemId: string, newItems: PlanItem[]) => {
      if (!dailyNote) return
      replacePlanItem(dailyNote.id, itemId, newItems)
      notify.success('计划已更新')
    },
    [dailyNote, replacePlanItem],
  )

  // 单行渲染（平铺双列与分组区块共用），gIdx 为 sortedItems 中的全局索引；
  // 仅在渲染分支（dailyNote 非空）中被调用，此处守卫仅为满足 TS 收窄
  const renderRow = useCallback(
    (item: PlanItem, gIdx: number) => {
      if (!dailyNote) return null
      return (
        <PlanRow
          key={item.id}
          item={item}
          index={gIdx}
          total={sortedItems.length}
          aiReady={aiReady}
          contextItems={sortedItems}
          fullPlanMarkdown={dailyNote.contentMarkdown}
          onToggle={() => togglePlanItem(dailyNote.id, item.id)}
          onEdit={(patch) => updatePlanItem(dailyNote.id, item.id, patch)}
          onDelete={() => deletePlanItem(dailyNote.id, item.id)}
          onMoveUp={() => handleMove(gIdx, gIdx - 1)}
          onMoveDown={() => handleMove(gIdx, gIdx + 1)}
          onAiApply={(newItems) => handleAiApply(item.id, newItems)}
        />
      )
    },
    [sortedItems, aiReady, dailyNote, togglePlanItem, updatePlanItem, deletePlanItem, handleMove, handleAiApply],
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
          index={idx}
          total={ieltsDueItems.length}
          aiReady={aiReady}
          contextItems={ieltsDueItems}
          fullPlanMarkdown={ieltsNote?.contentMarkdown}
          overdue={item.dueDate ? item.dueDate < todayStr : false}
          onToggle={() => updateIeltsItem(group.id, item.id, { done: !item.done })}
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
    [studyPlans, ieltsDueItems, ieltsNote, aiReady, todayStr, updateIeltsItem, deleteIeltsItem, moveIeltsItem, replaceIeltsItems],
  )

  const activeCount = sortedItems.filter((i) => !i.done).length
  const doneCount = sortedItems.filter((i) => i.done).length
  const dailyHasItems = dailyNote ? sortedItems.length > 0 : false

  return (
    <motion.section
      id="today-plan"
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: 0.52, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="col-span-12 rounded-xl border border-line bg-surface p-6 shadow-card"
    >
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-baseline gap-3">
          <h3 className="flex items-center gap-2 text-xl font-semibold leading-6 text-ink-900">
            <ListTodo size={18} className="text-brand-500" />
            今日计划
          </h3>
          <span className="text-sm tracking-[0.02em] text-ink-400">
            {format(new Date(), 'M月d日')}
          </span>
        </div>
        <div className="flex items-center gap-3">
          {doneCount > 0 && (
            <span className="text-sm text-ink-400">
              已完成 {doneCount} 项
            </span>
          )}
          {activeCount > 0 && (
            <span className="rounded-full bg-brand-50 px-2.5 py-0.5 text-sm font-medium text-brand-600">
              {activeCount} 项待完成
            </span>
          )}
        </div>
      </div>

      {/* Plan items：整卡空态仅在两组都空时出现 */}
      {!dailyHasItems && ieltsDueItems.length === 0 ? (
        <div className="mt-6 flex flex-col items-center gap-3 py-8">
          <span className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-line-strong">
            <Flag size={20} className="text-ink-300" />
          </span>
          <p className="text-body text-ink-400">
            还没有今日计划，在快速记录中选「计划」生成一份吧{' '}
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
        <>
          {/* 每日计划组：平铺双列（时段仅作 tag 提示），顺序由 done 沉底 + order 决定，可手动上下移动 */}
          {dailyHasItems && (
            <div className="mt-4 grid grid-cols-1 gap-x-6 xl:grid-cols-2">
              {planColumns.map((colItems, ci) => (
                <div key={ci} className="min-w-0 divide-y divide-line">
                  <AnimatePresence initial={false}>
                    {colItems.map((item, idx) => {
                      // 全局索引（用于上下移动与禁用判断）：左列为自身索引，右列接左列长度
                      const gIdx = ci === 0 ? idx : planColumns[0].length + idx
                      return renderRow(item, gIdx)
                    })}
                  </AnimatePresence>
                </div>
              ))}
            </div>
          )}

          {/* 雅思 · 今日任务组：最近一张 IELTS 计划便签中到期/已过期未完成的条目；操作桥接雅思中心 */}
          {ieltsNote && (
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
        </>
      )}

      {/* Add new item（仅每日计划便签存在时，IELTS 任务在雅思中心添加） */}
      {dailyNote && (
        <div className="mt-2 border-t border-line pt-1">
          <AddPlanRow onAdd={handleAdd} />
        </div>
      )}
    </motion.section>
  )
}
