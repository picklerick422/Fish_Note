import { useId } from 'react'
import { motion } from 'framer-motion'
import { cn } from '@/lib/utils'

interface SegmentedControlProps<T extends string> {
  options: Array<{ value: T; label: string }>
  value: T
  onChange: (value: T) => void
  size?: 'sm' | 'md'
  className?: string
}

/** 分段控件：灰底胶囊容器 + 白色滑块（layoutId 弹簧动画） */
export default function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  className,
}: SegmentedControlProps<T>) {
  const id = useId()
  // 单选切换语义：radio 组 + 方向键循环。此前用 role="tab" 却无 tab 键盘协议，
  // 读屏听到「标签页」却无法用方向键切换。改 radio 后键盘用户可直接用 ←/→ 换值。
  const move = (i: number, dir: -1 | 1) => {
    const next = options[(i + dir + options.length) % options.length]
    onChange(next.value)
  }
  return (
    <div className={cn('inline-flex items-center rounded-full bg-subtle p-[3px]', className)} role="radiogroup">
      {options.map((opt, i) => {
        const active = opt.value === value
        return (
          <button
            key={opt.value}
            type="button"
            role="radio"
            aria-checked={active}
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
            {active && (
              <motion.span
                layoutId={`seg-${id}`}
                className="absolute inset-0 rounded-full bg-surface shadow-card"
                transition={{ type: 'spring', stiffness: 500, damping: 35 }}
              />
            )}
            <span className="relative z-10">{opt.label}</span>
          </button>
        )
      })}
    </div>
  )
}
