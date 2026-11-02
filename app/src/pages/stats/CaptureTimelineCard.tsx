import { useMemo } from 'react'
import { motion } from 'framer-motion'
import { INNER_DURATION, INNER_OFFSET, MOTION_EASE } from '@/lib/motion'
import { Camera, Sparkles } from 'lucide-react'
import { useCaptureStore } from '@/store/useCaptureStore'
import { CATEGORY_COLOR } from '@/lib/classifier'
import type { DateRange } from './range'

interface CaptureTimelineCardProps {
  range: DateRange
  baseDelay?: number
}

/** 活动时间线（自动记录的活动时间线） */
export default function CaptureTimelineCard({ range, baseDelay = 0 }: CaptureTimelineCardProps) {
  const records = useCaptureStore((s) => s.records)
  const data = useMemo(() => {
    const start = range.start || undefined
    const end = range.end || undefined
    const list = records.filter((r) => {
      const day = r.startedAt.slice(0, 10)
      if (start && day < start) return false
      if (end && day > end) return false
      return true
    }).sort((a, b) => a.startedAt.localeCompare(b.startedAt)).slice(-12).reverse()
    return list
  }, [records, range.start, range.end])

  return (
    <motion.section
      initial={{ y: INNER_OFFSET, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: baseDelay, duration: INNER_DURATION, ease: MOTION_EASE }}
      className="col-span-12 rounded-xl border border-line bg-surface p-6 shadow-card"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="flex items-center gap-2 text-xl font-semibold leading-6 text-ink-900">
          <Camera size={18} className="text-brand-500" />
          活动时间线
          <span className="rounded-full bg-subtle px-2 py-0.5 text-xs font-medium text-ink-500">{data.length} 条</span>
        </h3>
        <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">自动记录 · AI 视觉摘要</span>
      </div>

      {data.length === 0 ? (
        <div className="mt-4 flex h-[160px] flex-col items-center justify-center gap-2 rounded-md border border-dashed border-line-strong px-4 text-center">
          <Sparkles size={18} className="text-ink-300" />
          <span className="text-body text-ink-400">暂无记录 · 去设置页开启“自动记录”或点“手动记录一次”</span>
          <span className="text-sm text-ink-300">定时截屏 → 视觉摘要 → 自动分类</span>
        </div>
      ) : (
        <div className="mt-4 max-h-[320px] overflow-y-auto rounded-md border border-line">
          {data.map((r) => (
            <div key={r.id} className="flex items-start gap-3 border-b border-line px-3 py-3 last:border-b-0">
              <span className="shrink-0 text-xs tabular-nums text-ink-400">
                {new Date(r.startedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}
              </span>
              <span
                className="shrink-0 rounded px-1.5 py-0.5 text-xs font-medium text-white"
                style={{ background: (CATEGORY_COLOR as unknown as Record<string, string>)[r.category] ?? '#94a3b8' }}
              >
                {r.category}
              </span>
              <span className="min-w-0 flex-1 text-body leading-[18px] text-ink-700">{r.summary}</span>
              <span className="hidden shrink-0 text-xs text-ink-300 sm:block">{r.source === 'manual' ? '手动' : '自动'}</span>
            </div>
          ))}
        </div>
      )}
    </motion.section>
  )
}
