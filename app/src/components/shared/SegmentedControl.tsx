import { cn } from '@/lib/utils'
import { useSlidingPill } from '@/lib/useSlidingPill'

interface SegmentedControlProps<T extends string> {
  options: Array<{ value: T; label: string }>
  value: T
  onChange: (value: T) => void
  size?: 'sm' | 'md'
  className?: string
  'aria-label'?: string
}

/** 分段控件：灰底胶囊容器 + 白色滑块（实测 + CSS 过渡滑动，见 lib/useSlidingPill） */
export default function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  className,
  'aria-label': ariaLabel,
}: SegmentedControlProps<T>) {
  // 白色滑块：一条常驻元素 + 过渡。用 layoutId 时每次挂载都会触发 framer 的布局投影批次，
  // 而投影批次会强制整页布局（页面越大越贵），实测是页面进入卡顿的主要来源之一。
  const { containerRef, pillStyle } = useSlidingPill(value)
  // 单选切换语义：radio 组 + 方向键循环。此前用 role="tab" 却无 tab 键盘协议，
  // 读屏听到「标签页」却无法用方向键切换。改 radio 后键盘用户可直接用 ←/→ 换值。
  const move = (i: number, dir: -1 | 1) => {
    const next = options[(i + dir + options.length) % options.length]
    onChange(next.value)
  }
  return (
    <div
      ref={containerRef}
      className={cn('relative inline-flex items-center rounded-full bg-subtle p-[3px]', className)}
      role="radiogroup"
      aria-label={ariaLabel}
    >
      <span aria-hidden className="pointer-events-none absolute rounded-full bg-surface shadow-btn" style={pillStyle} />
      {options.map((opt, i) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
            data-pill-active={active || undefined}
            onClick={() => onChange(opt.value)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowRight' || e.key === 'ArrowDown') { e.preventDefault(); move(i, 1) }
              else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') { e.preventDefault(); move(i, -1) }
            }}
            className={cn(
              'relative rounded-full font-medium transition-colors duration-150',
              size === 'sm' ? 'h-6 px-2.5 text-sm' : 'h-7 px-3 text-body',
              active ? 'text-ink-900' : 'text-ink-500 hover:text-ink-700',
            )}
          >
            <span className="relative z-10">{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}
