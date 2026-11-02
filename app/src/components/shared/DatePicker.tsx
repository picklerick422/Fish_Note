/**
 * 令牌化日期选择器：替代原生 `input[type=date]`。
 *
 * 原生日历面板由浏览器/系统绘制，不随站点主题走（深色下一定是白底），
 * 所以这里自绘月历——配色全部走 design tokens，深浅色自动适配。
 *
 * 交互：点触发按钮开合；‹ › 切换月份；「今天」回今天；提供 onClear 时才显示「清除」。
 * 键盘：方向键移动焦点日、Enter 选中、Esc 关闭。
 */
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react'
import { addDays, format } from 'date-fns'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { addDaysToKey, dateKey, parseDateKey } from '@/lib/date'
import { useClickOutside } from '@/hooks/use-click-outside'
import { cn } from '@/lib/utils'

/** 周一为一周起点（与项目周计划口径一致） */
const WEEK_LABELS = ['一', '二', '三', '四', '五', '六', '日']
const CELL_COUNT = 42

/** 面板近似尺寸（42 格固定布局）：用于打开时判断上下/左右放不放得下 */
const PANEL_WIDTH = 248
const PANEL_HEIGHT = 292

const DEFAULT_TRIGGER =
  'inline-flex h-8 items-center gap-1.5 rounded-sm border border-line bg-surface px-2.5 text-body text-ink-900 transition-colors hover:border-line-strong disabled:opacity-40'

interface DatePickerProps {
  /** 当前值（yyyy-MM-dd）；空 = 未选 */
  value?: string
  /** 选中某天 */
  onChange: (v: string) => void
  /** 提供时显示「清除」按钮（清空回调由宿主决定怎么写回） */
  onClear?: () => void
  /** 触发按钮上的文案（不传则显示 value / placeholder） */
  label?: ReactNode
  /** 触发按钮样式（表单字段 / 纯文本按钮由宿主决定） */
  triggerClassName?: string
  placeholder?: string
  ariaLabel?: string
  /** 面板对齐：默认左对齐 */
  align?: 'left' | 'right'
  /** 面板展开方向：表单在滚动容器底部时传 top */
  side?: 'bottom' | 'top'
  disabled?: boolean
  className?: string
}

/** 触发按钮的默认文案：今年只显示月日，跨年补年份（原始 yyyy-MM-dd 放 title 里） */
function displayLabel(value: string): string {
  const d = parseDateKey(value)
  return d.getFullYear() === new Date().getFullYear()
    ? format(d, 'M月d日')
    : format(d, 'yyyy年M月d日')
}

/** 该日期所在月的 1 号日期键（面板视图锚点） */
function monthStartKey(dayKey: string): string {
  const d = parseDateKey(dayKey)
  return dateKey(new Date(d.getFullYear(), d.getMonth(), 1))
}

/** 平铺一整月（含上下月补位，共 42 格，周一起） */
function buildMonthDays(monthKey: string): string[] {
  const first = parseDateKey(monthKey)
  const offset = (first.getDay() + 6) % 7 // 周一 = 0
  const start = addDays(first, -offset)
  return Array.from({ length: CELL_COUNT }, (_, i) => dateKey(addDays(start, i)))
}

export default function DatePicker({
  value,
  onChange,
  onClear,
  label,
  triggerClassName,
  placeholder = '选择日期',
  ariaLabel = '选择日期',
  align = 'left',
  side = 'bottom',
  disabled,
  className,
}: DatePickerProps) {
  const [open, setOpen] = useState(false)
  // 实际展开方向/对齐：打开时按视口空间自动翻转（底部卡片/表格最右列都不会被裁到屏幕外）
  const [placement, setPlacement] = useState<{ side: 'top' | 'bottom'; align: 'left' | 'right' }>({ side, align })
  const [viewMonth, setViewMonth] = useState(() => monthStartKey(value || dateKey()))
  const [focusKey, setFocusKey] = useState<string>(value || dateKey())
  const boxRef = useRef<HTMLDivElement>(null)
  useClickOutside(boxRef, () => setOpen(false))

  const today = dateKey()
  const days = useMemo(() => buildMonthDays(viewMonth), [viewMonth])
  const viewDate = parseDateKey(viewMonth)
  const viewYear = viewDate.getFullYear()
  const viewMonthNo = viewDate.getMonth()

  // 打开时视图对齐到当前值（或今天），并按视口空间决定面板往上还是往下、左对齐还是右对齐。
  // 屏幕底部附近的触发器若仍然往下展开，面板下半部分会落到视口外：那里根本点不到（键盘方向键却能选中）。
  useEffect(() => {
    if (!open) return
    setViewMonth(monthStartKey(value || today))
    setFocusKey(value || today)

    const el = boxRef.current
    if (el) {
      const r = el.getBoundingClientRect()
      const gap = 8
      const below = window.innerHeight - r.bottom - gap
      const above = r.top - gap
      const nextSide: 'top' | 'bottom' = below >= PANEL_HEIGHT || below >= above ? 'bottom' : 'top'
      const nextAlign: 'left' | 'right' =
        r.left + PANEL_WIDTH + gap <= window.innerWidth ? 'left' : r.right - PANEL_WIDTH - gap >= 0 ? 'right' : align
      setPlacement((prev) => (prev.side === nextSide && prev.align === nextAlign ? prev : { side: nextSide, align: nextAlign }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  const stepMonth = (delta: number) => {
    const d = parseDateKey(viewMonth)
    setViewMonth(dateKey(new Date(d.getFullYear(), d.getMonth() + delta, 1)))
  }

  const select = (key: string) => {
    onChange(key)
    setOpen(false)
  }

  /**
   * 「按下即生效」：鼠标/触摸优先走 pointerdown。
   *
   * 只在 click 上选日期时，外面套着的弹窗（编辑弹窗、useClickOutside、Radix 浮层、
   * ArkWeb 特有的合成事件时序）可能在 click 派发前就把面板关掉或重渲染替换节点，
   * 表现为「点了没反应、键盘却能选」。pointerdown 更早、且不受这条链路影响。
   */
  const press = (run: () => void, preventDefault = true) => ({
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.button !== 0 || !e.isPrimary) return
      // 触发按钮不接管聚焦（否则鼠标开面板后方向键无处可去），日期格里则顺手阻止聚焦抖动
      if (preventDefault) e.preventDefault()
      run()
    },
  })

  /** 只接受键盘/辅助技术触发的 click（detail===0），避免鼠标点击被 pointerdown 和 click 各触发一次 */
  const keyboardPress = (run: () => void) => (e: ReactMouseEvent) => {
    if (e.detail === 0) run()
  }

  const handleKeyDown = (e: ReactKeyboardEvent) => {
    if (!open) return
    if (e.key === 'Escape') {
      e.stopPropagation()
      setOpen(false)
      return
    }
    const shift =
      e.key === 'ArrowLeft' ? -1
        : e.key === 'ArrowRight' ? 1
          : e.key === 'ArrowUp' ? -7
            : e.key === 'ArrowDown' ? 7
              : 0
    if (shift) {
      e.preventDefault()
      const next = addDaysToKey(focusKey, shift)
      setFocusKey(next)
      if (monthStartKey(next) !== viewMonth) setViewMonth(monthStartKey(next))
      return
    }
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      select(focusKey)
    }
  }

  return (
    <div ref={boxRef} className={cn('relative inline-flex', className)} onKeyDown={handleKeyDown}>
      <button
        type="button"
        aria-label={ariaLabel}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={disabled}
        {...press(() => setOpen((v) => !v), false)}
        onClick={keyboardPress(() => setOpen((v) => !v))}
        className={cn(DEFAULT_TRIGGER, triggerClassName)}
      >
        {label ?? (value ? displayLabel(value) : <span className="text-ink-300">{placeholder}</span>)}
      </button>

      {open && (
        <div
          role="dialog"
          aria-label={ariaLabel}
          className={cn(
            'absolute z-[300] w-[248px] rounded-md border border-line bg-surface p-2.5 shadow-pop',
            placement.side === 'top' ? 'bottom-full mb-1' : 'top-full mt-1',
            placement.align === 'right' ? 'right-0' : 'left-0',
          )}
        >
          {/* 年月切换 */}
          <div className="mb-1 flex items-center justify-between">
            <button
              type="button"
              aria-label="上个月"
              {...press(() => stepMonth(-1))}
              onClick={keyboardPress(() => stepMonth(-1))}
              className="flex h-6 w-6 items-center justify-center rounded-xs text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900"
            >
              <ChevronLeft size={14} />
            </button>
            <span className="tnum text-body font-medium text-ink-900">
              {viewYear}年{viewMonthNo + 1}月
            </span>
            <button
              type="button"
              aria-label="下个月"
              {...press(() => stepMonth(1))}
              onClick={keyboardPress(() => stepMonth(1))}
              className="flex h-6 w-6 items-center justify-center rounded-xs text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900"
            >
              <ChevronRight size={14} />
            </button>
          </div>

          {/* 星期表头 */}
          <div className="grid grid-cols-7 gap-0.5 pb-0.5">
            {WEEK_LABELS.map((w) => (
              <span key={w} className="flex h-6 items-center justify-center text-xs text-ink-300">
                {w}
              </span>
            ))}
          </div>

          {/* 日期网格 */}
          <div className="grid grid-cols-7 gap-0.5">
            {days.map((key) => {
              const d = parseDateKey(key)
              const inMonth = d.getMonth() === viewMonthNo
              const selected = value === key
              const isToday = key === today
              return (
                <button
                  key={key}
                  type="button"
                  {...press(() => select(key))}
                  onClick={keyboardPress(() => select(key))}
                  aria-label={`${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`}
                  aria-current={selected ? 'date' : undefined}
                  className={cn(
                    'tnum flex h-7 w-7 items-center justify-center rounded-xs text-sm transition-colors',
                    selected
                      ? 'bg-brand-500 font-medium text-white'
                      : isToday
                        ? 'border border-line-strong text-brand-600 hover:bg-subtle'
                        : inMonth
                          ? 'text-ink-900 hover:bg-subtle'
                          : 'text-ink-300 hover:bg-subtle',
                    !selected && focusKey === key && 'ring-1 ring-brand-400',
                  )}
                >
                  {d.getDate()}
                </button>
              )
            })}
          </div>

          {/* 快捷动作 */}
          <div className="mt-2 flex items-center justify-between border-t border-line pt-2">
            {onClear ? (
              <button
                type="button"
                {...press(() => {
                  onClear()
                  setOpen(false)
                })}
                onClick={keyboardPress(() => {
                  onClear()
                  setOpen(false)
                })}
                className="rounded-xs px-1.5 py-0.5 text-sm text-ink-500 transition-colors hover:bg-subtle hover:text-ink-900"
              >
                清除
              </button>
            ) : (
              <span />
            )}
            <button
              type="button"
              {...press(() => select(today))}
              onClick={keyboardPress(() => select(today))}
              className="rounded-xs px-1.5 py-0.5 text-sm text-brand-600 transition-colors hover:bg-subtle"
            >
              今天
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
