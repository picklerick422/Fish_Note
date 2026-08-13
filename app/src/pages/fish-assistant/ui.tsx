// 本文件是「设计系统基元」模块：同时导出组件（FeatureCard/CardHead/...）
// 与非组件值（ACCENT/EASE 令牌、fieldClass/focusRingStyle 工具函数）。
// 这是有意为之的单一来源，不符合 fast-refresh「仅导出组件」约定，故整文件禁用。
import { type ReactNode, type CSSProperties, type ComponentProps } from 'react'
import { motion } from 'framer-motion'
import { cn } from '@/lib/utils'

/**
 * 雅思子页共享 UI 基元。
 *
 * 存在的理由：四个子页此前各写各的卡片、按钮、输入框、胶囊与进度环
 * （4 套主按钮、3 套聚焦环、3 份进度环实现），视觉互相打架且与
 * Stats/Home 的既有设计语言脱节。这里把「卡片 / 标题 / 表单 / 按钮 /
 * 进度环」收敛成单一来源，取值全部对齐全站约定：
 *
 *   卡片   rounded-xl border border-line bg-surface p-6 shadow-card
 *   标题   text-xl font-semibold leading-6 text-ink-900
 *   附注   text-sm leading-[18px] tracking-[0.02em] text-ink-400
 *   栅格   grid grid-cols-12 gap-6
 *   入场   y:14→0 · 0.32s · ease [.16,1,.3,1] · stagger 0.06
 *
 * 颜色只允许使用设计令牌（brand / ai / amber / red / blue / ok / ink），
 * 不得出现 tailwind 裸色板——裸色没有深色主题映射。
 */

/* ══════════════ 强调色 ══════════════ */

/** 每个子页有一个主强调色，用于图标、聚焦环、主按钮与进度环 */
export type Accent = 'brand' | 'ai' | 'blue' | 'amber' | 'ok'

interface AccentTokens {
  /** 图标底色块 */
  chip: string
  /** 主按钮 */
  solid: string
  /** 弱化按钮 / 选中胶囊 */
  soft: string
  /** 聚焦环（CSS 变量名） */
  ring: string
  /** SVG stroke 用的 CSS 变量 */
  stroke: string
  /** 纯文字色 */
  text: string
}

export const ACCENT: Record<Accent, AccentTokens> = {
  /* hover 阴影/光晕随 accent 走：一般 accent 用 --shadow-btn-hover 黑色投影，
     ok（正向绿）用 --ok-glow 绿色光晕，见 ActionButton */
  brand: {
    chip: 'bg-brand-50 text-brand-600',
    solid: 'bg-brand-500 text-white hover:bg-brand-600 hover:shadow-btn-hover',
    soft: 'bg-brand-50 text-brand-700 ring-1 ring-inset ring-brand-200 hover:shadow-btn-hover',
    ring: 'var(--brand-100)',
    stroke: 'var(--brand-500)',
    text: 'text-brand-600',
  },
  ai: {
    chip: 'bg-ai-50 text-ai-500',
    solid: 'bg-ai-500 text-white hover:bg-ai-600 hover:shadow-btn-hover',
    soft: 'bg-ai-50 text-ai-600 ring-1 ring-inset ring-ai-400 hover:shadow-btn-hover',
    ring: 'var(--ai-100)',
    stroke: 'var(--ai-500)',
    text: 'text-ai-600',
  },
  blue: {
    chip: 'bg-blue-soft text-blue',
    solid: 'bg-blue text-white hover:bg-brand-600 hover:shadow-btn-hover',
    soft: 'bg-blue-soft text-blue ring-1 ring-inset ring-brand-200 hover:shadow-btn-hover',
    ring: 'var(--brand-100)',
    stroke: 'var(--blue)',
    text: 'text-blue',
  },
  amber: {
    chip: 'bg-amber-soft text-amber',
    solid: 'bg-amber text-white hover:bg-amber hover:shadow-btn-hover',
    soft: 'bg-amber-soft text-amber ring-1 ring-inset ring-amber hover:shadow-btn-hover',
    ring: 'var(--amber-soft)',
    stroke: 'var(--amber)',
    text: 'text-amber',
  },
  ok: {
    chip: 'bg-ok-soft text-ok',
    // hover 用透明度加深/提亮（--ok 深浅色各一套，color-mix 双模式适配）+ 绿色光晕。
    // 注意：必须用 [box-shadow:...] 任意属性语法——shadow-[var(--ok-glow)] 会被 Tailwind
    // 当作「阴影颜色」处理（--tw-shadow-color），光晕不生效
    solid: 'bg-ok text-white hover:bg-ok/90 hover:[box-shadow:var(--ok-glow)]',
    soft: 'bg-ok-soft text-ok ring-1 ring-inset ring-ok hover:bg-ok/10 hover:[box-shadow:var(--ok-glow)]',
    ring: 'var(--ok-soft)',
    stroke: 'var(--ok)',
    text: 'text-ok',
  },
}

/** 全站统一的入场缓动（显式 4 元组，可直接喂给 framer-motion 的 ease） */
export const EASE: [number, number, number, number] = [0.16, 1, 0.3, 1]

/* ══════════════ 卡片 ══════════════ */

interface FeatureCardProps {
  children: ReactNode
  /** 12 栅格跨度类，如 'col-span-12 xl:col-span-8' */
  span?: string
  /** 入场序号，用于 60ms stagger */
  index?: number
  /** 紧凑卡片用 p-5，默认 p-6（对齐 Stats 大卡） */
  compact?: boolean
  className?: string
  style?: CSSProperties
}

/** 标准卡片容器：与 Stats/Home 的 motion.section 卡片完全同构 */
export function FeatureCard({
  children,
  span = 'col-span-12',
  index = 0,
  compact = false,
  className,
  style,
}: FeatureCardProps) {
  return (
    <motion.section
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: index * 0.06, duration: 0.32, ease: EASE }}
      style={style}
      className={cn(
        'rounded-xl border border-line bg-surface shadow-card',
        compact ? 'p-5' : 'p-6',
        span,
        className,
      )}
    >
      {children}
    </motion.section>
  )
}

interface CardHeadProps {
  title: string
  /** 标题下方的一行说明 */
  desc?: string
  /** 标题右侧区域（计数、分段控件、按钮等） */
  aside?: ReactNode
  className?: string
}

/**
 * 卡片标题行。
 * 全站约定是「纯文字 h3 + 右侧附注」，不带图标色块——子页此前额外加了
 * 8×8 图标块并把标题降到 text-lg，是与其他页面最直观的割裂点。
 */
export function CardHead({ title, desc, aside, className }: CardHeadProps) {
  return (
    <div className={cn('flex items-start justify-between gap-3', className)}>
      <div className="min-w-0">
        <h3 className="text-xl font-semibold leading-6 text-ink-900">{title}</h3>
        {desc && <p className="mt-1 text-sm leading-[18px] tracking-[0.02em] text-ink-400">{desc}</p>}
      </div>
      {aside && <div className="flex shrink-0 items-center gap-2">{aside}</div>}
    </div>
  )
}

/** 计数徽标：卡片标题旁的「12 篇 / 8 词」 */
export function CountPill({ children, tone = 'muted' }: { children: ReactNode; tone?: 'muted' | Accent }) {
  return (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-xs font-medium tabular-nums',
        tone === 'muted' ? 'bg-subtle text-ink-500' : ACCENT[tone].soft,
      )}
    >
      {children}
    </span>
  )
}

/* ══════════════ 表单 ══════════════ */

/** 表单字段标签：传入 htmlFor 可关联控件（否则为纯文本，读屏无法将标签关联到输入框） */
export function FieldLabel({ children, aside, htmlFor }: { children: ReactNode; aside?: ReactNode; htmlFor?: string }) {
  return (
    <div className="mb-1.5 flex items-center justify-between gap-2">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="text-body font-medium text-ink-700">{children}</label>
      ) : (
        <span className="text-body font-medium text-ink-700">{children}</span>
      )}
      {aside}
    </div>
  )
}

/** 输入框 / 文本域的统一类名（聚焦环跟随强调色） */
export function fieldClass(accent: Accent, extra?: string) {
  return cn(
    'w-full rounded-md border border-line bg-surface px-3.5 py-2.5 text-md text-ink-700',
    'outline-none transition-[border-color,box-shadow] duration-150',
    'placeholder:text-ink-300',
    accent === 'ai'
      ? 'focus:border-ai-400 focus:shadow-[0_0_0_3px_var(--ai-100)]'
      : accent === 'amber'
        ? 'focus:border-amber focus:shadow-[0_0_0_3px_var(--amber-soft)]'
        : accent === 'ok'
          ? 'focus:border-ok focus:shadow-[0_0_0_3px_var(--ok-soft)]'
          : 'focus:border-brand-400 focus:shadow-[0_0_0_3px_var(--brand-100)]',
    extra,
  )
}

/** 聚焦环内联样式（Tailwind 无法用变量拼 box-shadow，统一走 style） */
export function focusRingStyle(accent: Accent): CSSProperties {
  return { ['--tw-ring-color']: ACCENT[accent].ring } as CSSProperties
}

interface ChipOption<T> {
  value: T
  label: string
}

interface ChipGroupProps<T extends string | number> {
  options: Array<ChipOption<T>>
  value: T
  onChange: (v: T) => void
  accent?: Accent
  className?: string
}

/**
 * 胶囊单选组。
 * 此前 PlanTab（×3）、VocabTab、原番茄钟 Tab 各自内联了一份几乎相同的实现，
 * 但选中态边框/底色互不相同。统一为 ring-inset，避免选中时因多出 1px
 * 边框导致胶囊尺寸跳动。
 */
export function ChipGroup<T extends string | number>({
  options,
  value,
  onChange,
  accent = 'brand',
  className,
}: ChipGroupProps<T>) {
  return (
    <div className={cn('flex flex-wrap gap-1.5', className)} role="radiogroup">
      {options.map((o) => {
        const active = o.value === value
        return (
          <button
            key={String(o.value)}
            type="button"
            role="radio"
            aria-checked={active}
            onClick={() => onChange(o.value)}
            className={cn(
              'rounded-full px-3 py-1 text-sm font-medium transition-colors duration-150',
              active ? ACCENT[accent].soft : 'bg-subtle text-ink-500 hover:bg-line hover:text-ink-700',
            )}
          >
            {o.label}
          </button>
        )
      })}
    </div>
  )
}

/* ══════════════ 按钮 ══════════════ */

interface ActionButtonProps extends ComponentProps<'button'> {
  accent?: Accent
  variant?: 'solid' | 'soft' | 'ghost'
  size?: 'sm' | 'md'
  icon?: ReactNode
}

/** 统一动作按钮：尺寸/圆角/阴影/禁用态一致，只有强调色不同 */
export function ActionButton({
  accent = 'brand',
  variant = 'solid',
  size = 'md',
  icon,
  children,
  className,
  ...rest
}: ActionButtonProps) {
  return (
    <button
      type="button"
      {...rest}
      className={cn(
        'inline-flex shrink-0 items-center justify-center gap-2 rounded-md font-semibold',
        'transition-[background-color,box-shadow,color,transform] duration-150',
        'active:scale-[0.98]',
        'disabled:pointer-events-none disabled:opacity-40',
        size === 'sm' ? 'h-8 px-3.5 text-body' : 'h-10 px-5 text-md',
        // hover 语言统一：hover 阴影/光晕由各 accent token 自带（ok 为绿色光晕，其余黑色投影），
        // solid 常驻 --shadow-btn 投影（深色下呈「白边框」，按钮专用纯黑系见 index.css）
        variant === 'solid' && cn(ACCENT[accent].solid, 'shadow-btn'),
        variant === 'soft' && cn(ACCENT[accent].soft),
        variant === 'ghost' && cn('bg-transparent hover:bg-subtle hover:shadow-btn-hover', ACCENT[accent].text),
        className,
      )}
    >
      {icon}
      {children}
    </button>
  )
}

/* ══════════════ 进度环 ══════════════ */

interface ProgressRingProps {
  /** 0–1 */
  value: number
  size: number
  strokeWidth: number
  /** CSS 变量或色值 */
  color: string
  /** 环内内容 */
  children?: ReactNode
  delay?: number
  className?: string
}

/**
 * 通用进度环。
 * 写作总分环（r=34）、计划组进度环（r=18）、番茄钟计时环（r=122）
 * 此前是三份复制粘贴的 SVG，参数与动画时长各不相同。
 */
export function ProgressRing({
  value,
  size,
  strokeWidth,
  color,
  children,
  delay = 0,
  className,
}: ProgressRingProps) {
  const r = (size - strokeWidth) / 2 - 1
  const circ = 2 * Math.PI * r
  const clamped = Math.min(Math.max(value, 0), 1)
  return (
    <div className={cn('relative flex shrink-0 items-center justify-center', className)} style={{ width: size, height: size }}>
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} className="-rotate-90" aria-hidden>
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--bg-subtle)" strokeWidth={strokeWidth} />
        <motion.circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          fill="none"
          stroke={color}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circ}
          initial={{ strokeDashoffset: circ }}
          animate={{ strokeDashoffset: circ * (1 - clamped) }}
          transition={{ duration: 0.8, delay, ease: EASE }}
        />
      </svg>
      {children && <div className="absolute inset-0 flex flex-col items-center justify-center">{children}</div>}
    </div>
  )
}

/* ══════════════ 统计条目 ══════════════ */

interface StatProps {
  label: string
  value: ReactNode
  unit?: string
  foot?: ReactNode
}

/** 小统计块：对齐 Stats 大数字卡的排版（标签在上、数字 text-6xl） */
export function Stat({ label, value, unit, foot }: StatProps) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">{label}</span>
      <span className="text-6xl font-bold leading-none text-ink-900 tabular-nums">
        {value}
        {unit && <span className="ml-1 font-sans text-body font-normal text-ink-400">{unit}</span>}
      </span>
      {foot && <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">{foot}</span>}
    </div>
  )
}

/** 卡片内的分隔列表行容器 */
export function RowList({ children, className }: { children: ReactNode; className?: string }) {
  return <div className={cn('divide-y divide-line', className)}>{children}</div>
}
