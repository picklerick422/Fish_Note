import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import { INNER_DURATION, INNER_OFFSET, MOTION_EASE } from '@/lib/motion'
import { useNotesStore } from '@/store/useNotesStore'
import { scopeIncludesNote, useStatsStore } from '@/store/useStatsStore'
import type { DateRange } from './range'

interface TopTagsCardProps {
  range: DateRange
  baseDelay?: number
}

/** R4 右 · 高频标签 Top 8（渐变横条，点击跳便签页过滤，stats.md R4） */
export default function TopTagsCard({ range, baseDelay = 0 }: TopTagsCardProps) {
  const navigate = useNavigate()
  const scope = useStatsStore((s) => s.statsScope)
  const notes = useNotesStore((s) => s.notes)

  const tags = useMemo(() => {
    const freq = new Map<string, number>()
    for (const note of notes) {
      if (note.deletedAt || !scopeIncludesNote(scope, note)) continue
      const day = note.createdAt.slice(0, 10)
      if (range.start && day < range.start) continue
      if (range.end && day > range.end) continue
      for (const t of note.tags) freq.set(t, (freq.get(t) ?? 0) + 1)
    }
    return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  }, [notes, scope, range])

  const max = tags.length ? tags[0][1] : 1

  return (
    <motion.section
      initial={{ y: INNER_OFFSET, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: baseDelay, duration: INNER_DURATION, ease: MOTION_EASE }}
      className="col-span-12 rounded-xl border border-line bg-surface p-6 shadow-card xl:col-span-6"
    >
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-xl font-semibold leading-6 text-ink-900">高频标签</h3>
        <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">Top {tags.length}</span>
      </div>

      {tags.length === 0 ? (
        <div className="mt-4 flex h-[200px] items-center justify-center rounded-md border border-dashed border-line-strong">
          <span className="text-body text-ink-400">给便签加上 #标签，这里就会热闹起来</span>
        </div>
      ) : (
        <ul className="mt-4 flex flex-col gap-[13px]">
          {tags.map(([tag, count], i) => (
            <motion.li key={tag} whileHover={{ x: 3 }} transition={{ duration: 0.15 }}>
              <button
                type="button"
                onClick={() => navigate(`/notes?tag=${encodeURIComponent(tag)}`)}
                className="group flex w-full items-center gap-3"
              >
                <span className="w-[72px] shrink-0 truncate text-left text-body font-medium leading-5 text-ink-700 transition-colors group-hover:text-brand-700">
                  #{tag}
                </span>
                <span className="h-[10px] min-w-0 flex-1 overflow-hidden rounded-full bg-subtle">
                  <motion.span
                    className="block h-full rounded-full"
                    style={{ backgroundImage: 'linear-gradient(90deg, var(--brand-200), var(--brand-500))' }}
                    initial={{ width: 0 }}
                    animate={{ width: `${Math.max((count / max) * 100, 6)}%` }}
                    transition={{ delay: baseDelay + 0.15 + i * 0.07, duration: 0.8, ease: [0.16, 1, 0.3, 1] }}
                  />
                </span>
                <span className="tnum w-9 shrink-0 text-right font-display text-body font-semibold leading-5 text-ink-900">
                  {count}
                </span>
              </button>
            </motion.li>
          ))}
        </ul>
      )}
    </motion.section>
  )
}
