/**
 * 记忆模块共享视觉单元。
 * 颜色只取 FishNote 语义令牌；分类色与统计页同源。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
  type TransitionEvent,
} from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import {
  BookOpen,
  CheckCircle2,
  CircleDashed,
  PencilLine,
  RefreshCw,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'
import { CATEGORY_COLOR, type WorkCategory } from '@/lib/classifier'
import { fmtMinutes } from '@/lib/dailySummary'
import { innerEnter, MOTION_EASE } from '@/lib/motion'
import type { DayReview, ReviewState } from '@/types/memory'

export type MemoryTab = 'timeline' | 'profile' | 'backlog'

export const MEMORY_TABS: Array<{ value: MemoryTab; label: string }> = [
  { value: 'timeline', label: '时间线' },
  { value: 'profile', label: '长期画像' },
  { value: 'backlog', label: '待确认' },
]

export const WORK_CATEGORIES = Object.keys(CATEGORY_COLOR) as WorkCategory[]

export function fmtClock(iso: string): string {
  const d = new Date(iso)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function blockMinutes(startAt: string, endAt: string): number {
  const ms = new Date(endAt).getTime() - new Date(startAt).getTime()
  return Math.max(1, Math.round(ms / 60_000))
}

export function fmtDuration(minutes: number): string {
  return fmtMinutes(minutes)
}

const REVIEW_META: Record<ReviewState, { label: string; className: string; icon: LucideIcon }> = {
  unreviewed: { label: '待确认', className: 'bg-amber-soft text-amber', icon: CircleDashed },
  edited: { label: '已修改', className: 'bg-blue-soft text-blue', icon: PencilLine },
  approved: { label: '已确认', className: 'bg-ok-soft text-ok', icon: CheckCircle2 },
  rejected: { label: '已否决', className: 'bg-red-soft text-red', icon: XCircle },
}

export function ReviewBadge({ review, className }: { review: ReviewState; className?: string }) {
  const meta = REVIEW_META[review]
  const Icon = meta.icon
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-xs px-1.5 text-xs font-medium leading-none',
        meta.className,
        className,
      )}
    >
      <Icon size={10} strokeWidth={2.2} aria-hidden />
      {meta.label}
    </span>
  )
}

const DAY_REVIEW_META: Record<DayReview, { label: string; className: string }> = {
  pending: { label: '待确认', className: 'bg-amber-soft text-amber' },
  confirmed: { label: '已确认', className: 'bg-ok-soft text-ok' },
  auto_confirmed: { label: '自动确认', className: 'bg-blue-soft text-blue' },
}

export function DayReviewBadge({ review, className }: { review: DayReview; className?: string }) {
  const meta = DAY_REVIEW_META[review]
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center rounded-xs px-1.5 text-xs font-medium leading-none',
        meta.className,
        className,
      )}
    >
      {meta.label}
    </span>
  )
}

export function CategoryChip({ category, className }: { category: WorkCategory; className?: string }) {
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1.5 rounded-xs bg-subtle px-1.5 text-xs font-medium text-ink-700',
        className,
      )}
    >
      <span
        aria-hidden
        className="inline-block size-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: CATEGORY_COLOR[category] }}
      />
      {category}
    </span>
  )
}

export function SourceFlag({ source, className }: { source: 'auto' | 'manual'; className?: string }) {
  if (source === 'manual') return <span className={cn('text-xs text-ink-400', className)}>手动记录</span>
  return (
    <span className={cn('inline-flex items-center gap-1 text-xs text-ink-400', className)}>
      <RefreshCw size={10} strokeWidth={2} aria-hidden />
      自动识别
    </span>
  )
}

export function TagChips({ tags, max = 4, className }: { tags: string[]; max?: number; className?: string }) {
  if (tags.length === 0) return null
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-2', className)}>
      {tags.slice(0, max).map((tag) => (
        <span key={tag} className="max-w-[180px] truncate text-xs text-ink-400" title={tag}>
          #{tag}
        </span>
      ))}
    </span>
  )
}

export function DistributionBar({
  items,
  className,
}: {
  items: Array<{ category: WorkCategory; minutes: number }>
  className?: string
}) {
  const reduceMotion = useReducedMotion()
  const total = items.reduce((acc, item) => acc + item.minutes, 0)
  if (total <= 0) return <div className={cn('h-1 rounded-full bg-subtle', className)} aria-hidden />
  return (
    <div className={cn('flex h-1 overflow-hidden rounded-full bg-subtle', className)} aria-hidden>
      {items.map((item) => (
        <motion.span
          key={item.category}
          initial={{ scaleX: 0 }}
          animate={{ scaleX: 1 }}
          transition={{ duration: reduceMotion ? 0 : 0.35, ease: MOTION_EASE }}
          className="h-full origin-left"
          style={{ width: `${(item.minutes / total) * 100}%`, backgroundColor: CATEGORY_COLOR[item.category] }}
          title={`${item.category} ${fmtDuration(item.minutes)}`}
        />
      ))}
    </div>
  )
}

const HEAT_BG = ['bg-heat-0', 'bg-heat-1', 'bg-heat-2', 'bg-heat-3', 'bg-heat-4'] as const

export function HourBars({
  hours,
  className,
}: {
  hours: Array<{ hour: number; minutes: number }>
  className?: string
}) {
  const reduceMotion = useReducedMotion()
  const max = Math.max(1, ...hours.map((hour) => hour.minutes))
  return (
    <div className={cn('flex h-8 items-end gap-[3px]', className)} role="img" aria-label="24 小时活跃分布">
      {hours.map((item) => {
        const level = item.minutes <= 0 ? 0 : Math.min(4, Math.max(1, Math.round((item.minutes / max) * 4)))
        return (
          <motion.span
            key={item.hour}
            initial={{ scaleY: 0, opacity: 0.4 }}
            animate={{ scaleY: 1, opacity: 1 }}
            transition={{ delay: reduceMotion ? 0 : Math.min(item.hour, 12) * 0.012, duration: reduceMotion ? 0 : 0.3, ease: MOTION_EASE }}
            className={cn('flex-1 origin-bottom rounded-[2px]', HEAT_BG[level])}
            style={{ height: `${Math.max(6, (item.minutes / max) * 100)}%` }}
            title={`${item.hour}:00 · ${item.minutes} 分钟`}
            aria-hidden
          />
        )
      })}
    </div>
  )
}

export function CategorySelect({
  value,
  onChange,
  className,
  'aria-label': ariaLabel = '分类',
}: {
  value: WorkCategory | 'all'
  onChange: (value: WorkCategory | 'all') => void
  className?: string
  'aria-label'?: string
}) {
  return (
    <Select value={value} onValueChange={(value) => onChange(value as WorkCategory | 'all')}>
      <SelectTrigger aria-label={ariaLabel} className={cn('h-9 w-[132px] rounded-md border-line bg-surface text-body', className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">全部分类</SelectItem>
        {WORK_CATEGORIES.map((category) => (
          <SelectItem key={category} value={category}>{category}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function TagSelect({
  value,
  onChange,
  options,
  className,
}: {
  value: string
  onChange: (value: string) => void
  options: string[]
  className?: string
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label="项目筛选" className={cn('h-9 w-[132px] rounded-md border-line bg-surface text-body', className)}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="all">全部项目</SelectItem>
        {options.map((tag) => (
          <SelectItem key={tag} value={tag}>{tag}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

const INPUT_CLASS =
  'h-9 w-full rounded-md border border-line bg-surface px-3 text-body text-ink-900 outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-ink-300 hover:border-line-strong focus:border-brand-400 focus:ring-2 focus:ring-brand-100'

export function MemoryInput({
  value,
  onChange,
  placeholder,
  maxLength,
  className,
  'aria-label': ariaLabel,
}: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  maxLength?: number
  className?: string
  'aria-label'?: string
}) {
  return (
    <input
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
      maxLength={maxLength}
      aria-label={ariaLabel}
      className={cn(INPUT_CLASS, className)}
    />
  )
}

export function MemoryTextarea({
  value,
  onChange,
  placeholder,
  maxLength,
  rows = 2,
  className,
  'aria-label': ariaLabel,
}: {
  value: string
  onChange: (value: string) => void
  placeholder?: string
  maxLength?: number
  rows?: number
  className?: string
  'aria-label'?: string
}) {
  return (
    <textarea
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
      maxLength={maxLength}
      rows={rows}
      aria-label={ariaLabel}
      className={cn(INPUT_CLASS, 'h-auto resize-none py-2 leading-5', className)}
    />
  )
}

const BUTTON_VARIANTS = {
  primary: 'border border-brand-500 bg-brand-500 text-white shadow-btn hover:border-brand-600 hover:bg-brand-600 hover:shadow-btn-hover',
  secondary: 'border border-line bg-surface text-ink-700 shadow-btn hover:border-line-strong hover:bg-subtle hover:shadow-btn-hover',
  ghost: 'border border-transparent text-ink-500 hover:bg-subtle hover:text-ink-900',
  danger: 'border border-transparent text-red hover:bg-red-soft',
} as const

type MemoryButtonProps = Omit<ComponentPropsWithoutRef<'button'>, 'children'> & {
  children: ReactNode
  variant?: keyof typeof BUTTON_VARIANTS
  size?: 'sm' | 'md'
}

const FOLD_MS = 200
const FOLD_EASE = `cubic-bezier(${MOTION_EASE.join(',')})`
const FOLD_TRANSITION = `height ${FOLD_MS}ms ${FOLD_EASE}`

type MemoryFoldProps = {
  open: boolean
  children: ReactNode
  className?: string
  contentClassName?: string
  persist?: boolean
  /**
   * 大段内容（如一天几十个事件块）使用测量高度折叠：
   * 动画期间把内容绝对定位，父级只改变自身高度，避免整棵子树逐帧重排。
   */
  measured?: boolean
}

/** 所有折叠共用同一套时长与曲线；仅实现方式按内容规模分流。 */
export function MemoryFold(props: MemoryFoldProps) {
  return props.measured ? <MeasuredFold {...props} /> : <GridFold {...props} />
}

/**
 * 小段内容：CSS Grid 行高 + transform/opacity 完成开合，可中途取消。
 */
function GridFold({ open, children, className, contentClassName, persist = false }: MemoryFoldProps) {
  const reduceMotion = useReducedMotion()
  const animate = !reduceMotion
  const [mounted, setMounted] = useState(open)
  const [shown, setShown] = useState(open)

  useEffect(() => {
    if (open) {
      setMounted(true)
      if (!animate) {
        setShown(true)
        return
      }
      // 首帧先保持收起，下一帧再打开，浏览器才会执行这段过渡。
      const frame = window.requestAnimationFrame(() => setShown(true))
      return () => window.cancelAnimationFrame(frame)
    }

    setShown(false)
    if (!animate || persist) {
      if (!persist) setMounted(false)
      return
    }
    const timer = window.setTimeout(() => setMounted(false), FOLD_MS)
    return () => window.clearTimeout(timer)
  }, [open, animate, persist])

  if (!mounted) return null
  const expanded = open && shown
  return (
    <div
      className={cn('grid', className)}
      style={{
        gridTemplateRows: animate ? (expanded ? '1fr' : '0fr') : open ? '1fr' : '0fr',
        transition: animate ? `grid-template-rows ${FOLD_MS}ms ${FOLD_EASE}` : undefined,
      }}
    >
      <div className="min-h-0 overflow-hidden">
        <div
          className={contentClassName}
          inert={!open}
          style={
            animate
              ? {
                  opacity: expanded ? 1 : 0,
                  transform: expanded ? 'translate3d(0, 0, 0)' : 'translate3d(0, -4px, 0)',
                  transition: `opacity ${FOLD_MS}ms ${FOLD_EASE}, transform ${FOLD_MS}ms ${FOLD_EASE}`,
                }
              : undefined
          }
          aria-hidden={!open}
        >
          {children}
        </div>
      </div>
    </div>
  )
}

function sealMeasuredFold(content: HTMLDivElement, open: boolean): void {
  content.inert = !open
  if (open) content.removeAttribute('aria-hidden')
  else content.setAttribute('aria-hidden', 'true')
}

function settleMeasuredFold(
  wrapper: HTMLDivElement,
  content: HTMLDivElement,
  open: boolean,
  persist: boolean,
  setMounted: (mounted: boolean) => void,
): void {
  wrapper.style.transition = 'none'
  wrapper.style.height = open ? 'auto' : '0px'
  // 收起后不留 2px 的边框/阴影残线：高度归零时边框与投影仍会画出来。
  wrapper.style.borderWidth = open ? '' : '0px'
  wrapper.style.boxShadow = open ? '' : 'none'
  if (open || !persist) {
    sealMeasuredFold(content, open)
  } else {
    // 收起后的可访问性封口是整棵子树的一次样式重算，放到空闲时段，别压在动画尾帧上。
    const seal = () => sealMeasuredFold(content, false)
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(() => seal(), { timeout: 400 })
    } else {
      window.setTimeout(seal, 80)
    }
  }
  if (!open && !persist) setMounted(false)
}

/**
 * 长列表折叠：外层只做 height 过渡，内容留在正常文档流里被 overflow 裁切。
 * 子节点自身尺寸不依赖父级高度，因此逐帧只需重绘外层，几十个事件块不会被反复排版；
 * 结束后高度恢复 auto，窗口尺寸变化仍能自适应。
 */
function MeasuredFold({ open, children, className, contentClassName, persist = false }: MemoryFoldProps) {
  const reduceMotion = useReducedMotion()
  const wrapperRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const firstRenderRef = useRef(true)
  const [mounted, setMounted] = useState(open)

  useLayoutEffect(() => {
    if (open && !mounted) {
      // 首次展开：先挂载，下一次布局阶段再按首次渲染收紧高度。
      setMounted(true)
      return
    }
    const wrapper = wrapperRef.current
    const content = contentRef.current
    if (!wrapper || !content) return

    if (firstRenderRef.current || reduceMotion) {
      firstRenderRef.current = false
      settleMeasuredFold(wrapper, content, open, persist, setMounted)
      return
    }

    const startHeight = wrapper.getBoundingClientRect().height
    const endHeight = open ? content.offsetHeight : 0

    // 展开瞬间恢复可交互与卡片边框，收起则在动画结束后再封死（settle 里处理）。
    if (open) {
      content.inert = false
      content.removeAttribute('aria-hidden')
      wrapper.style.borderWidth = ''
      wrapper.style.boxShadow = ''
    }

    // 先写入起始高度并强制一次样式计算，再启用过渡，避免同帧被合并成跳变。
    wrapper.style.transition = 'none'
    wrapper.style.height = `${startHeight}px`
    void wrapper.offsetHeight
    wrapper.style.transition = FOLD_TRANSITION
    wrapper.style.height = `${endHeight}px`

    const timer = window.setTimeout(() => {
      settleMeasuredFold(wrapper, content, open, persist, setMounted)
    }, FOLD_MS + 60)
    return () => window.clearTimeout(timer)
  }, [open, reduceMotion, persist, mounted])

  const handleTransitionEnd = (event: TransitionEvent<HTMLDivElement>) => {
    if (event.target !== wrapperRef.current || event.propertyName !== 'height') return
    const wrapper = wrapperRef.current
    const content = contentRef.current
    if (!wrapper || !content) return
    settleMeasuredFold(wrapper, content, open, persist, setMounted)
  }

  if (!mounted) return null
  return (
    <div
      ref={wrapperRef}
      onTransitionEnd={handleTransitionEnd}
      data-memory-fold="measured"
      className={cn('relative overflow-hidden', className)}
    >
      <div ref={contentRef} className={contentClassName}>
        {children}
      </div>
    </div>
  )
}

export function MemoryButton({
  children,
  variant = 'secondary',
  size = 'md',
  className,
  type = 'button',
  ...props
}: MemoryButtonProps) {
  return (
    /* 用 CSS 的 active:scale 代替 framer 的 whileTap：时间线一屏可达上百个按钮，
       每个 motion.button 都会建一个 VisualElement（挂载/测量成本都不小），
       而按下缩放是纯视觉反馈，交给合成层就能做到同样的手感。 */
    <button
      type={type}
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md font-medium transition-[color,background-color,border-color,box-shadow,transform] duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 disabled:active:scale-100',
        size === 'sm' ? 'h-8 px-2.5 text-body' : 'h-9 px-3.5 text-md',
        BUTTON_VARIANTS[variant],
        className,
      )}
      {...props}
    >
      {children}
    </button>
  )
}

export function MemoryEmptyState({
  icon: Icon = BookOpen,
  title,
  description,
  action,
  className,
}: {
  icon?: LucideIcon
  title: string
  description: string
  action?: ReactNode
  className?: string
}) {
  return (
    <motion.section
      {...innerEnter(0)}
      className={cn('flex min-h-[360px] flex-col items-center justify-center rounded-xl border border-dashed border-line bg-surface px-6 py-12 text-center', className)}
    >
      <div className="relative mb-5 flex size-12 items-center justify-center rounded-xl border border-line bg-subtle text-brand-500">
        <Icon size={22} strokeWidth={1.7} aria-hidden />
        <span className="absolute -right-1 -top-1 size-2.5 rounded-full border-2 border-surface bg-brand-300" aria-hidden />
      </div>
      <h2 className="text-xl font-semibold leading-7 text-ink-900">{title}</h2>
      <p className="mt-2 max-w-[420px] text-md leading-6 text-ink-500">{description}</p>
      {action && <div className="mt-6 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </motion.section>
  )
}

export function MemorySkeleton({ days = 2 }: { days?: number }) {
  return (
    <div className="flex flex-col gap-8" aria-busy="true" aria-label="记忆加载中" role="status">
      {Array.from({ length: days }).map((_, day) => (
        <div key={day} className="grid gap-4 xl:grid-cols-[160px_minmax(0,1fr)]">
          <div className="space-y-3">
            <Skeleton className="h-7 w-28" />
            <Skeleton className="h-4 w-24" />
            <Skeleton className="h-8 w-20" />
          </div>
          <div className="overflow-hidden rounded-xl border border-line bg-surface px-5">
            {Array.from({ length: 3 }).map((_, index) => (
              <div key={index} className="flex gap-5 border-b border-line py-5 last:border-0">
                <Skeleton className="h-4 w-[82px] shrink-0" />
                <div className="flex-1 space-y-3">
                  <Skeleton className="h-5 w-2/5" />
                  <Skeleton className="h-4 w-4/5" />
                  <Skeleton className="h-4 w-1/3" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}
