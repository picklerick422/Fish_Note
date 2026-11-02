/**
 * 计划条目字段编辑块：内容 / 优先级 / 时段 / 起止日期 / 备注 / 子计划。
 *
 * 三个宿主共用同一套字段控件，避免出现三份手感不一致的编辑 UI：
 * - 首页快速记录的「待添加计划」草稿行（展开区，PlanDraftEditor）
 * - 首页计划卡的编辑弹窗（TodayPlan）
 * - 计划便签编辑器的编辑弹窗（PlanNoteEditor）
 */
import type { PlanItem, PlanPeriod, PlanPriority, PlanStep } from '@/types'
import { Plus, Trash2 } from 'lucide-react'
import DatePicker from './DatePicker'
import { PLAN_PRIORITY_UI, PLAN_STEPS_MAX } from '@/lib/plan'
import { cn, uid } from '@/lib/utils'

/** 时段顺序与配色令牌（ins 风低饱和；深浅两套令牌由主题自动切换） */
export const PERIOD_ORDER: PlanPeriod[] = ['morning', 'afternoon', 'evening']
export const PERIOD_META: Record<PlanPeriod, { label: string; bg: string; fg: string }> = {
  morning: { label: '上午', bg: 'var(--period-morning-bg)', fg: 'var(--period-morning-fg)' },
  afternoon: { label: '下午', bg: 'var(--period-afternoon-bg)', fg: 'var(--period-afternoon-fg)' },
  evening: { label: '晚上', bg: 'var(--period-evening-bg)', fg: 'var(--period-evening-fg)' },
}

const PRIORITY_ORDER: PlanPriority[] = ['high', 'medium', 'low']

const FIELD_TRIGGER = 'h-8 w-[118px] justify-between rounded-sm border border-line bg-surface px-2 text-body text-ink-900'
const CHIP_BASE = 'rounded-full px-2 py-0.5 text-xs font-medium transition-colors'

interface PlanItemFieldsProps {
  item: PlanItem
  /** 字段补丁回调（宿主负责写回 store / 草稿） */
  onChange: (patch: Partial<Omit<PlanItem, 'id'>>) => void
  /** 条目当前有效开始日（历史数据回退后的值），日期控件初值 */
  dateValue: string
  /** 是否显示内容输入（宿主自己已有内容框时传 false） */
  showText?: boolean
  /** 是否显示归属日期（雅思条目走 dueDate 体系时传 false） */
  showDate?: boolean
  /** 是否显示 IELTS 到期日 */
  showDueDate?: boolean
  dueDateValue?: string
  /** 子计划条数上限（默认 PLAN_STEPS_MAX = 8） */
  maxSteps?: number
  /** 紧凑模式（预览行内展开区，间距更小） */
  compact?: boolean
  className?: string
}

export default function PlanItemFields({
  item,
  onChange,
  dateValue,
  showText = false,
  showDate = true,
  showDueDate = false,
  dueDateValue,
  maxSteps = PLAN_STEPS_MAX,
  compact = false,
  className,
}: PlanItemFieldsProps) {
  const steps = item.steps ?? []
  const setSteps = (next: PlanStep[]) => onChange({ steps: next.length ? next : undefined })
  const updateStep = (id: string, patch: Partial<PlanStep>) =>
    setSteps(steps.map((s) => (s.id === id ? { ...s, ...patch } : s)))
  const removeStep = (id: string) => setSteps(steps.filter((s) => s.id !== id))
  const addStep = () => {
    if (steps.length >= maxSteps) return
    setSteps([...steps, { id: uid('ps'), text: '', done: false }])
  }

  return (
    <div className={cn(compact ? 'space-y-2' : 'space-y-3', className)}>
      {showText && (
        <div>
          <span className="mb-1 block text-sm text-ink-400">内容</span>
          <textarea
            value={item.text}
            onChange={(e) => onChange({ text: e.target.value })}
            rows={2}
            className="w-full resize-none rounded-sm border border-line bg-surface px-2.5 py-1.5 text-body text-ink-900 outline-none focus:border-ai-500"
          />
        </div>
      )}

      {/* 优先级 + 时段 */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-1">
          <span className="text-sm text-ink-400">优先级</span>
          {PRIORITY_ORDER.map((p) => {
            const active = item.priority === p
            const ui = PLAN_PRIORITY_UI[p]
            return (
              <button
                key={p}
                type="button"
                aria-pressed={active}
                onClick={() => onChange({ priority: p })}
                className={cn(CHIP_BASE, !active && 'border border-line text-ink-500 hover:bg-subtle')}
                style={active ? { backgroundColor: ui.bg, color: ui.color } : undefined}
              >
                {ui.label}
              </button>
            )
          })}
        </div>

        <div className="flex items-center gap-1">
          <span className="text-sm text-ink-400">时段</span>
          {PERIOD_ORDER.map((p) => {
            const meta = PERIOD_META[p]
            const active = item.period === p
            return (
              <button
                key={p}
                type="button"
                aria-pressed={active}
                title={active ? '再点一次清除时段' : undefined}
                onClick={() => onChange({ period: active ? undefined : p })}
                className={cn(CHIP_BASE, !active && 'border border-line text-ink-500 hover:bg-subtle')}
                style={active ? { backgroundColor: meta.bg, color: meta.fg } : undefined}
              >
                {meta.label}
              </button>
            )
          })}
        </div>
      </div>

      {/* 起止日期：终点留空 = 单日 */}
      {showDate && (
        <div className="flex items-center gap-2">
          <span className="text-sm text-ink-400">日期</span>
          <DatePicker
            value={item.planDate ?? dateValue}
            onChange={(v) => onChange({ planDate: v })}
            ariaLabel="开始日期"
            triggerClassName={FIELD_TRIGGER}
          />
          <span className="text-sm text-ink-300">→</span>
          <DatePicker
            value={item.planDateEnd}
            onChange={(v) => onChange({ planDateEnd: v })}
            onClear={() => onChange({ planDateEnd: undefined })}
            placeholder="单日"
            ariaLabel="结束日期"
            triggerClassName={FIELD_TRIGGER}
          />
        </div>
      )}

      {showDueDate && (
        <div className="flex items-center gap-2">
          <span className="text-sm text-ink-400">到期日</span>
          <DatePicker
            value={item.dueDate ?? dueDateValue}
            onChange={(v) => onChange({ dueDate: v })}
            onClear={() => onChange({ dueDate: undefined })}
            placeholder="未设置"
            ariaLabel="到期日"
            triggerClassName={FIELD_TRIGGER}
          />
        </div>
      )}

      {/* 备注 */}
      <div>
        <span className="mb-1 block text-sm text-ink-400">备注</span>
        <input
          type="text"
          value={item.note}
          onChange={(e) => onChange({ note: e.target.value })}
          placeholder="预估耗时、补充说明…"
          className="w-full rounded-sm border border-line bg-surface px-2.5 py-1.5 text-body text-ink-900 outline-none placeholder:text-ink-300 focus:border-ai-500"
        />
      </div>

      {/* 子计划 */}
      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-sm text-ink-400">子计划</span>
          <button
            type="button"
            disabled={steps.length >= maxSteps}
            onClick={addStep}
            className="flex items-center gap-0.5 rounded-xs px-1.5 py-0.5 text-sm text-ai-600 transition-colors hover:bg-subtle disabled:opacity-40"
          >
            <Plus size={12} />
            添加步骤
          </button>
        </div>
        {steps.length === 0 ? (
          <p className="text-sm text-ink-300">暂无步骤（详细档 AI 会补；也可手动添加）</p>
        ) : (
          <ul className="space-y-1">
            {steps.map((st) => (
              <li key={st.id} className="group flex items-center gap-1.5">
                <span className="h-1 w-1 shrink-0 rounded-full bg-ink-300" />
                <input
                  type="text"
                  value={st.text}
                  onChange={(e) => updateStep(st.id, { text: e.target.value })}
                  placeholder="步骤内容"
                  className="min-w-0 flex-1 rounded-xs border border-transparent bg-transparent px-1 py-0.5 text-body text-ink-900 outline-none placeholder:text-ink-300 hover:border-line focus:border-ai-500"
                />
                <button
                  type="button"
                  aria-label="删除步骤"
                  onClick={() => removeStep(st.id)}
                  className="rounded-xs p-0.5 text-ink-300 opacity-0 transition-opacity hover:text-red group-hover:opacity-100 focus:opacity-100"
                >
                  <Trash2 size={12} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
