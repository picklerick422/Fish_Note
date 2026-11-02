/**
 * 计划草稿编辑器（首页快速记录 · 计划模式的「确认前预览」）。
 *
 * AI 生成的结果不直接落库：解析出的条目先放进这里，用户可以逐行改文字、
 * 调优先级/时段/起止日期/备注/子计划、增删条目与上下移，点「确认添加」才写便签。
 * 所有修改都通过 onChange 交给宿主写入 useQuickCaptureStore.planDraft（并标记 edited）。
 *
 * 视觉：容器 bg-ai-50，列表区 max-h-[420px] 内部滚动；行内渐进披露 ——
 * 默认只露「文字 + 一行压缩字段」，点任一枚章展开 PlanItemFields 编辑块。
 */
import { useEffect, useMemo, useRef, useState, type Ref } from 'react'
import { format } from 'date-fns'
import { ArrowDown, ArrowUp, Plus, RefreshCw, Sparkles, Trash2 } from 'lucide-react'
import type { PlanItem } from '@/types'
import PlanItemFields, { PERIOD_META } from '@/components/shared/PlanItemFields'
import { Button } from '@/components/ui/button'
import { PLAN_PRIORITY_UI, PLAN_STEPS_MAX, planRangeLabel } from '@/lib/plan'
import { WEEKDAYS_CN, addDaysToKey, dateKey, diffDaysByKey, parseDateKey } from '@/lib/date'
import { cn, uid } from '@/lib/utils'

/** 组头相对日期词：只给今天/明天/后天（与 spec 的 ±1 天口径一致，后天是「明后两天」的终点） */
const REL_DAYS: Record<number, string> = { 0: '今天', 1: '明天', 2: '后天' }

/** 草稿条目的开始日（草稿未入库，planDate 缺失时按今天兜底） */
function itemStart(item: PlanItem, today: string): string {
  return item.planDate ?? today
}

/** 草稿条目的结束日：planDateEnd 不早于开始日时生效，否则视为单日 */
function itemEnd(item: PlanItem, today: string): string {
  const start = itemStart(item, today)
  return item.planDateEnd && item.planDateEnd > start ? item.planDateEnd : start
}

interface PlanDraftEditorProps {
  /** 草稿条目（按数组顺序作为同一日期组内的展示顺序） */
  items: PlanItem[]
  /** 草稿变更：宿主负责写回 store 并把 edited 置 true */
  onChange: (items: PlanItem[]) => void
  /** 今天日期键（缺省取本地今天） */
  todayKey?: string
  /** 是否被手工编辑过：决定「重新整理」要不要行内二次确认 */
  edited?: boolean
  onConfirm: () => void
  onRegenerate: () => void
  onCancel: () => void
  /** 「确认添加」按钮的 ref：宿主用它的位置作为 sg:gain 飞行动效起点 */
  confirmRef?: Ref<HTMLButtonElement>
}

export default function PlanDraftEditor({
  items,
  onChange,
  todayKey,
  edited = false,
  onConfirm,
  onRegenerate,
  onCancel,
  confirmRef,
}: PlanDraftEditorProps) {
  const today = todayKey ?? dateKey()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editText, setEditText] = useState('')
  const [expandedId, setExpandedId] = useState<string | null>(null)
  /** 「重新整理」的行内二次确认（草稿被手工改过时才需要） */
  const [confirmRegenerate, setConfirmRegenerate] = useState(false)
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  // 按开始日分组（升序）；组内保持草稿数组顺序，上下移只改这个顺序
  const groups = useMemo(() => {
    const map = new Map<string, PlanItem[]>()
    for (const item of items) {
      const key = itemStart(item, today)
      const arr = map.get(key)
      if (arr) arr.push(item)
      else map.set(key, [item])
    }
    return [...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))
  }, [items, today])

  // 涉及天数：把区间条目覆盖的每一天都算进去（单日条目就是 1 天）
  const dayCount = useMemo(() => {
    const days = new Set<string>()
    for (const item of items) {
      const start = itemStart(item, today)
      const end = itemEnd(item, today)
      let cursor = start
      // 跨度已由 normalizePlanItemDates 限制在 14 天内，这里再加一道保险防止死循环
      for (let i = 0; i < 31; i++) {
        days.add(cursor)
        if (cursor >= end) break
        cursor = addDaysToKey(cursor, 1)
      }
    }
    return days.size
  }, [items, today])

  // 条目被删除/外部替换后清掉悬空的行内状态，避免状态指向不存在的条目
  useEffect(() => {
    if (editingId && !items.some((it) => it.id === editingId)) setEditingId(null)
    if (expandedId && !items.some((it) => it.id === expandedId)) setExpandedId(null)
  }, [items, editingId, expandedId])

  // 文字编辑框随内容自动增高
  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
  }, [editingId, editText])

  const patchItem = (id: string, patch: Partial<Omit<PlanItem, 'id'>>) => {
    onChange(items.map((it) => (it.id === id ? { ...it, ...patch } : it)))
  }

  const startEdit = (item: PlanItem) => {
    setEditingId(item.id)
    setExpandedId(null)
    setEditText(item.text)
  }

  /** Esc / 失焦保存：空文本不写回（还原原值），避免草稿出现空条目 */
  const commitEdit = () => {
    if (!editingId) return
    const next = editText.trim()
    const prev = items.find((it) => it.id === editingId)?.text
    if (next && next !== prev) patchItem(editingId, { text: next })
    setEditingId(null)
  }

  /** 同一日期组内上移/下移：跨日期组不移动（改日期请展开字段改） */
  const move = (id: string, dir: -1 | 1) => {
    const idx = items.findIndex((it) => it.id === id)
    if (idx < 0) return
    const start = itemStart(items[idx], today)
    let target = -1
    for (let i = idx + dir; i >= 0 && i < items.length; i += dir) {
      if (itemStart(items[i], today) === start) {
        target = i
        break
      }
    }
    if (target < 0) return
    const next = [...items]
    const picked = next[idx]
    next[idx] = next[target]
    next[target] = picked
    onChange(next.map((it, i) => ({ ...it, order: i })))
  }

  const remove = (id: string) => {
    onChange(items.filter((it) => it.id !== id).map((it, i) => ({ ...it, order: i })))
  }

  /** 新增一条空计划：默认今天、中优、无步骤，并直接进入文字编辑态 */
  const addItem = () => {
    const item: PlanItem = {
      id: uid('pi'),
      text: '',
      done: false,
      order: items.length,
      priority: 'medium',
      note: '',
      planDate: today,
    }
    onChange([...items, item])
    setExpandedId(null)
    setEditingId(item.id)
    setEditText('')
  }

  /** 该条目在同日期组内是否还有可交换的邻居（决定上移/下移按钮可用性） */
  const hasSibling = (item: PlanItem, dir: -1 | 1): boolean => {
    const idx = items.findIndex((it) => it.id === item.id)
    if (idx < 0) return false
    const start = itemStart(item, today)
    for (let i = idx + dir; i >= 0 && i < items.length; i += dir) {
      if (itemStart(items[i], today) === start) return true
    }
    return false
  }

  const filled = items.filter((it) => it.text.trim()).length

  return (
    <div className="rounded-md bg-ai-50 p-4">
      {/* 顶部：条数 + 涉及天数 + 保存时机提示 */}
      <div className="flex flex-wrap items-center gap-2">
        <Sparkles size={14} className="text-ai-500" />
        <span className="text-body font-medium text-ai-600">待添加计划</span>
        <span className="tnum rounded-full bg-surface px-2 py-0.5 text-xs text-ink-400">
          {filled} 条 · 涉及 {dayCount} 天
        </span>
        <span className="ml-auto text-sm text-ink-400">确认后才会保存</span>
      </div>

      {/* 列表区：默认内部滚动，避免多天草稿把首页撑长；
          展开字段时改为溢出可见，否则 DatePicker 的浮层会被滚动容器裁掉 */}
      <div
        className={cn(
          'mt-3 space-y-3 pr-1',
          expandedId ? 'overflow-visible' : 'max-h-[420px] overflow-y-auto',
        )}
      >
        {groups.map(([day, dayItems]) => {
          const rel = REL_DAYS[diffDaysByKey(day, today)]
          return (
            <div key={day}>
              <div className="mb-1 flex items-center gap-1.5 px-2">
                <span className="text-sm font-medium text-ink-700">
                  {format(parseDateKey(day), 'M月d日')} {WEEKDAYS_CN[parseDateKey(day).getDay()]}
                </span>
                {rel && (
                  <span className="rounded-full bg-ai-100 px-1.5 py-0.5 text-xs text-ai-600">{rel}</span>
                )}
              </div>

              <ul className="space-y-0.5">
                {dayItems.map((item) => {
                  const start = itemStart(item, today)
                  const end = itemEnd(item, today)
                  const crossDay = end > start
                  const priorityUi = PLAN_PRIORITY_UI[item.priority] ?? PLAN_PRIORITY_UI.medium
                  const periodMeta = item.period ? PERIOD_META[item.period] : undefined
                  const steps = item.steps ?? []
                  const stepDone = steps.filter((st) => st.done).length
                  const note = (item.note ?? '').trim()
                  const expanded = expandedId === item.id
                  return (
                    <li
                      key={item.id}
                      className="group rounded-xs px-2 py-1.5 transition-colors hover:bg-surface"
                    >
                      <div className="flex items-start gap-2">
                        <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-ai-400" />

                        <div className="min-w-0 flex-1">
                          {editingId === item.id ? (
                            <textarea
                              ref={textareaRef}
                              autoFocus
                              rows={1}
                              value={editText}
                              onChange={(e) => setEditText(e.target.value)}
                              onBlur={commitEdit}
                              onKeyDown={(e) => {
                                // Esc 保存并退出（与失焦同义）
                                if (e.key === 'Escape') {
                                  e.preventDefault()
                                  commitEdit()
                                }
                              }}
                              aria-label="计划内容"
                              className="w-full resize-none overflow-hidden rounded-xs border border-ai-500 bg-surface px-1.5 py-0.5 text-body leading-5 text-ink-900 outline-none"
                            />
                          ) : (
                            <button
                              type="button"
                              onClick={() => startEdit(item)}
                              className={cn(
                                'block w-full whitespace-pre-wrap text-left text-body leading-5 transition-colors hover:text-ai-600',
                                item.text.trim() ? 'text-ink-900' : 'text-ink-300',
                              )}
                            >
                              {item.text.trim() || '（未填写内容）'}
                            </button>
                          )}

                          {/* 压缩字段行：点任一枚章展开 PlanItemFields 编辑块 */}
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            {crossDay && (
                              <span className="rounded-full bg-ai-100 px-2 py-0.5 text-xs font-medium text-ai-600">
                                {planRangeLabel(start, end)}
                              </span>
                            )}
                            <button
                              type="button"
                              aria-expanded={expanded}
                              onClick={() => setExpandedId(expanded ? null : item.id)}
                              title="展开编辑字段"
                              className="inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium transition-colors hover:brightness-95"
                              style={{ backgroundColor: priorityUi.bg, color: priorityUi.color }}
                            >
                              {priorityUi.label}
                            </button>
                            <button
                              type="button"
                              aria-expanded={expanded}
                              onClick={() => setExpandedId(expanded ? null : item.id)}
                              title="展开编辑字段"
                              className={cn(
                                'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium transition-colors hover:brightness-95',
                                !periodMeta && 'border border-line text-ink-400',
                              )}
                              style={periodMeta ? { backgroundColor: periodMeta.bg, color: periodMeta.fg } : undefined}
                            >
                              {periodMeta ? periodMeta.label : '时段'}
                            </button>
                            <button
                              type="button"
                              aria-expanded={expanded}
                              onClick={() => setExpandedId(expanded ? null : item.id)}
                              title={`${start}${crossDay ? ` → ${end}` : ''}`}
                              className="inline-flex items-center rounded-full border border-line px-2 py-0.5 text-xs text-ink-500 transition-colors hover:bg-surface"
                            >
                              日期
                            </button>
                            {note && (
                              <button
                                type="button"
                                aria-expanded={expanded}
                                onClick={() => setExpandedId(expanded ? null : item.id)}
                                title={note}
                                className="inline-flex max-w-[180px] items-center truncate rounded-full border border-line px-2 py-0.5 text-xs text-ink-500 transition-colors hover:bg-surface"
                              >
                                备注 {note.length > 8 ? `${note.slice(0, 8)}…` : note}
                              </button>
                            )}
                            {steps.length > 0 && (
                              <button
                                type="button"
                                aria-expanded={expanded}
                                onClick={() => setExpandedId(expanded ? null : item.id)}
                                title="展开编辑子计划"
                                className="inline-flex items-center rounded-full border border-line px-2 py-0.5 text-xs text-ink-500 transition-colors hover:bg-surface"
                              >
                                步骤 {stepDone}/{steps.length}
                              </button>
                            )}
                          </div>

                          {/* 渐进披露：展开区复用三处共用的字段编辑块（内容行由本组件自己渲染） */}
                          {expanded && (
                            <div className="mt-2 rounded-sm bg-surface px-3 py-2.5">
                              <PlanItemFields
                                item={item}
                                onChange={(patch) => patchItem(item.id, patch)}
                                dateValue={start}
                                showText={false}
                                showDate
                                maxSteps={PLAN_STEPS_MAX}
                                compact
                              />
                            </div>
                          )}
                        </div>

                        {/* 行尾 hover 操作：上移 / 下移 / 删除（不做拖拽与完成勾选） */}
                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100">
                          <button
                            type="button"
                            aria-label="上移"
                            disabled={!hasSibling(item, -1)}
                            onClick={() => move(item.id, -1)}
                            className="rounded-xs p-1 text-ink-300 transition-colors hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-30"
                          >
                            <ArrowUp size={13} />
                          </button>
                          <button
                            type="button"
                            aria-label="下移"
                            disabled={!hasSibling(item, 1)}
                            onClick={() => move(item.id, 1)}
                            className="rounded-xs p-1 text-ink-300 transition-colors hover:text-ink-900 disabled:cursor-not-allowed disabled:opacity-30"
                          >
                            <ArrowDown size={13} />
                          </button>
                          <button
                            type="button"
                            aria-label="删除条目"
                            onClick={() => remove(item.id)}
                            className="rounded-xs p-1 text-ink-300 transition-colors hover:text-red"
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </div>
                    </li>
                  )
                })}
              </ul>
            </div>
          )
        })}

        {items.length === 0 && (
          <p className="px-2 py-3 text-sm text-ink-400">还没有条目，点下方「添加一条计划」手动加一条</p>
        )}
      </div>

      <button
        type="button"
        onClick={addItem}
        className="mt-3 flex w-full items-center justify-center gap-1 rounded-sm border border-dashed border-ai-100 py-1.5 text-sm text-ink-400 transition-colors hover:border-ai-400 hover:text-ai-600"
      >
        <Plus size={13} />
        添加一条计划
      </button>

      {/* 操作行：确认添加 / 重新整理（编辑过则先二次确认）/ 取消 */}
      <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-ai-100 pt-3">
        <Button ref={confirmRef} className="h-9 rounded-sm" onClick={onConfirm} disabled={filled === 0}>
          确认添加 {filled} 条
        </Button>
        {confirmRegenerate ? (
          <span className="flex items-center gap-1 text-sm text-ink-500">
            会覆盖当前修改
            <button
              type="button"
              onClick={() => {
                setConfirmRegenerate(false)
                onRegenerate()
              }}
              className="rounded-xs px-1.5 py-0.5 text-red transition-colors hover:bg-surface"
            >
              确认重新整理
            </button>
            <button
              type="button"
              onClick={() => setConfirmRegenerate(false)}
              className="rounded-xs px-1.5 py-0.5 text-ink-500 transition-colors hover:bg-surface"
            >
              继续编辑
            </button>
          </span>
        ) : (
          <Button
            variant="ghost"
            className="h-9 rounded-sm text-ink-500"
            onClick={() => (edited ? setConfirmRegenerate(true) : onRegenerate())}
          >
            <RefreshCw size={14} className="mr-1" />
            重新整理
          </Button>
        )}
        <Button variant="ghost" className="h-9 rounded-sm text-ink-500" onClick={onCancel}>
          取消
        </Button>
      </div>
    </div>
  )
}
