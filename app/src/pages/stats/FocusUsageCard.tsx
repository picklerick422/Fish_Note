import { useMemo } from 'react'
import { motion } from 'framer-motion'
import { INNER_DURATION, INNER_OFFSET, MOTION_EASE } from '@/lib/motion'
import { Clock3 } from 'lucide-react'
import { useFocusStore } from '@/store/useFocusStore'
import type { DateRange } from './range'

interface FocusUsageCardProps {
  range: DateRange
  baseDelay?: number
}

function fmtSec(sec: number): string {
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  if (m < 60) return `${m}min`
  const h = Math.floor(m / 60)
  const rm = m % 60
  return rm ? `${h}h ${rm}min` : `${h}h`
}

/** 专注时长排行 */
export default function FocusUsageCard({ range, baseDelay = 0 }: FocusUsageCardProps) {
  const sessions = useFocusStore((s) => s.sessions)
  const usage = useFocusStore((s) => s.usageByKey)

  const data = useMemo(() => {
    void sessions // 显式依赖：sessions 变化时重算（usage 为 stable selector）
    const start = range.start || undefined
    const end = range.end || undefined
    return usage(start, end).slice(0, 6)
  }, [usage, range.start, range.end, sessions])

  const totalSec = useMemo(() => data.reduce((sum, d) => sum + d.totalSec, 0), [data])
  const maxSec = data[0]?.totalSec ?? 1

  return (
    <motion.section
      initial={{ y: INNER_OFFSET, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: baseDelay, duration: INNER_DURATION, ease: MOTION_EASE }}
      className="col-span-12 rounded-xl border border-line bg-surface p-6 shadow-card xl:col-span-6"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-2 text-xl font-semibold leading-6 text-ink-900">
          <Clock3 size={18} className="text-brand-500" />
          专注时长
        </h3>
        {totalSec > 0 ? (
          <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
            共 <span className="tnum font-medium text-ink-700">{fmtSec(totalSec)}</span> · Top {data.length}
          </span>
        ) : (
          <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">页面停留自动记录</span>
        )}
      </div>

      {data.length === 0 ? (
        <div className="mt-4 flex h-[200px] flex-col items-center justify-center gap-2 rounded-md border border-dashed border-line-strong px-4 text-center">
          <span className="text-body text-ink-400">多逛逛不同页面，这里会长出你的专注足迹</span>
          <span className="text-sm text-ink-300">数据来自 60s 心跳切片，切换页面/标签可见性自动记录</span>
        </div>
      ) : (
        <ul className="mt-4 flex flex-col gap-[13px]">
          {data.map((d, i) => (
            <motion.li key={d.key} whileHover={{ x: 3 }} transition={{ duration: 0.15 }}>
              <div className="flex w-full items-center gap-3">
                <span className="w-[88px] shrink-0 truncate text-left text-body font-medium leading-5 text-ink-700" title={d.label}>
                  {d.label}
                </span>
                <span className="h-[10px] min-w-0 flex-1 overflow-hidden rounded-full bg-subtle">
                  <motion.span
                    className="block h-full rounded-full"
                    style={{ background: 'linear-gradient(90deg, var(--brand-200), var(--brand-500))' }}
                    initial={{ width: 0 }}
                    animate={{ width: `${Math.max((d.totalSec / maxSec) * 100, 6)}%` }}
                    transition={{ delay: baseDelay + 0.15 + i * 0.07, duration: 0.8, ease: [0.16, 1, 0.3, 1] }}
                  />
                </span>
                <span className="tnum w-[64px] shrink-0 text-right font-display text-body font-semibold leading-5 text-ink-900">
                  {fmtSec(d.totalSec)}
                </span>
                <span className="tnum w-10 shrink-0 text-right text-sm leading-5 text-ink-400">{d.count}段</span>
              </div>
            </motion.li>
          ))}
        </ul>
      )}
    </motion.section>
  )
}
