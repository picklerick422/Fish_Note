import { useMemo, type ReactNode } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import CountUp from '@/components/shared/CountUp'
import ProgressBar from '@/components/shared/ProgressBar'
import { cn } from '@/lib/utils'
import { format, subDays } from 'date-fns'
import { computeStreak, useNoteCounts, useStatsStore, xpForNext } from '@/store/useStatsStore'

function StatCard({
  index,
  onClick,
  id,
  children,
}: {
  index: number
  onClick: () => void
  id?: string
  children: ReactNode
}) {
  return (
    <motion.button
      type="button"
      id={id}
      onClick={onClick}
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: index * 0.08, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      whileHover={{ y: -2, boxShadow: 'var(--shadow-hover)' }}
      className="relative col-span-12 flex h-32 flex-col justify-between rounded-r-lg border border-line bg-surface p-5 text-left sm:col-span-6 xl:col-span-3"
      style={{ boxShadow: 'var(--shadow-card)' }}
    >
      {children}
    </motion.button>
  )
}

const Caption = ({ children }: { children: ReactNode }) => (
  <span className="text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">{children}</span>
)

/** R2 · 状态卡 ×4：等级 / 灵感收益 / 累计便签 / 连续记录 */
export default function StatusCards() {
  const navigate = useNavigate()
  const level = useStatsStore((s) => s.level)
  const xp = useStatsStore((s) => s.xp)
  const inspiration = useStatsStore((s) => s.inspiration)
  const inspirationWeek = useStatsStore((s) => s.inspirationWeek)
  const activity = useStatsStore((s) => s.activity)
  const counts = useNoteCounts()
  const streak = computeStreak(activity)
  const nextXp = xpForNext(level)
  const daysToLevelUp = Math.max(1, Math.ceil((nextXp - xp) / 60))
  const last7 = useMemo(
    () => Array.from({ length: 7 }, (_, i) => (activity[format(subDays(new Date(), 6 - i), 'yyyy-MM-dd')] ?? 0) > 0),
    [activity],
  )

  return (
    <>
      {/* 卡 1 · 当前等级 + 灵感收益（+20 飞入目标 id=inspiration-card） */}
      <StatCard index={0} onClick={() => navigate('/stats')} id="inspiration-card">
        <div className="flex flex-col gap-0.5">
          <Caption>当前等级</Caption>
          <span className="tnum font-display text-[36px] font-bold leading-10 text-ink-900">
            Lv.<CountUp value={level} duration={900} separator={false} />
          </span>
        </div>
        <div className="absolute right-5 top-5 flex items-center gap-1.5 rounded-r-pill bg-brand-50 px-2.5 py-1">
          <span className="text-[11px] leading-[16px] tracking-[0.02em] text-brand-600">
            灵感 <span className="tnum font-semibold">{inspiration.toLocaleString()}</span>
          </span>
          <span className="text-[10px] text-brand-500">▲ +{inspirationWeek}</span>
        </div>
        <div>
          <ProgressBar value={xp} max={nextXp} variant="xp" delay={0.2} />
          <p className="mt-1.5 text-[12px] text-ink-400">
            <span className="tnum">{xp.toLocaleString()} / {nextXp.toLocaleString()}</span> · 再记 {daysToLevelUp} 天升级
          </p>
        </div>
      </StatCard>

      {/* 卡 2 · 累计便签 */}
      <StatCard index={1} onClick={() => navigate('/notes')}>
        <div className="flex flex-col gap-1">
          <Caption>累计便签</Caption>
          <span className="tnum font-display text-[32px] font-bold leading-9 text-ink-900">
            <CountUp value={counts.total} duration={1000} />
          </span>
        </div>
        <div className="flex gap-1.5">
          {([
            ['日报', counts.daily, 'bg-brand-50 text-brand-700'],
            ['周报', counts.weekly, 'bg-blue-soft text-blue'],
            ['月报', counts.monthly, 'bg-ai-50 text-ai-600'],
          ] as const).map(([label, n, cls], i) => (
            <motion.span
              key={label}
              initial={{ y: 6, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              transition={{ delay: 0.3 + i * 0.08, duration: 0.24 }}
              className={cn('rounded-r-pill px-2 py-0.5 text-[11px] font-medium', cls)}
            >
              {label} <span className="tnum">{n}</span>
            </motion.span>
          ))}
        </div>
      </StatCard>

      {/* 卡 3 · 连续记录 */}
      <StatCard index={2} onClick={() => navigate('/stats')}>
        <div className="flex flex-col gap-1">
          <Caption>连续记录</Caption>
          <div className="flex items-baseline gap-1">
            <span className="tnum font-display text-[32px] font-bold leading-9 text-ink-900">
              <CountUp value={streak.current} duration={1000} separator={false} />
            </span>
            <span className="text-[13px] text-ink-400">天</span>
          </div>
        </div>
        <div className="flex items-end justify-between">
          <Caption>最长纪录 {streak.longest} 天</Caption>
          <div className="flex gap-1.5">
            {last7.map((active, i) => (
              <motion.span
                key={i}
                initial={{ scale: 0 }}
                animate={{ scale: 1 }}
                transition={{ delay: 0.3 + i * 0.06, type: 'spring', stiffness: 500, damping: 20 }}
                className={cn(
                  'h-2 w-2 rounded-full',
                  active ? 'bg-brand-500' : 'border border-line-strong bg-transparent',
                )}
                style={
                  i === 6 && active
                    ? { animation: 'pulse-ring 1.6s ease-in-out infinite' }
                    : undefined
                }
              />
            ))}
          </div>
        </div>
      </StatCard>
    </>
  )
}
