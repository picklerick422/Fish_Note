import { useState } from 'react'
import { motion } from 'framer-motion'
import { INNER_DURATION, INNER_OFFSET, MOTION_EASE } from '@/lib/motion'
import { Cell, Pie, PieChart, ResponsiveContainer, Sector, Tooltip } from 'recharts'
import { useNoteCounts, scopeIncludesNote, useStatsStore } from '@/store/useStatsStore'
import { useNotesStore } from '@/store/useNotesStore'
import { classify, CATEGORY_COLOR } from '@/lib/classifier'
import SegmentedControl from '@/components/shared/SegmentedControl'
import { cn } from '@/lib/utils'
import { ChartTooltip, CompactCountUp } from './format'

interface Slice {
  name: string
  value: number
  color: string
}

/** 扇区 hover 时放大 4%（recharts activeShape） */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const renderActive = (props: any) => (
  <Sector {...props} outerRadius={props.outerRadius * 1.04} cornerRadius={4} />
)

interface CategoryDonutCardProps {
  baseDelay?: number
}

/** R3 右 · 分类分布环形图（日报/周报/月报/随手记，stats.md R3） */
export default function CategoryDonutCard({ baseDelay = 0 }: CategoryDonutCardProps) {
  const counts = useNoteCounts()
  const [mode, setMode] = useState<'kind' | 'work'>('kind')
  const [activeIdx, setActiveIdx] = useState<number | null>(null)
  const notes = useNotesStore((s) => s.notes)
  const scope = useStatsStore((s) => s.statsScope)

  const workSlices: Slice[] = (() => {
    const map = new Map<string, number>()
    for (const n of notes) {
      if (n.deletedAt || !scopeIncludesNote(scope, n)) continue
      const cat = (n.autoCategory as string) || classify(`${n.title}\n${n.contentMarkdown}`)
      map.set(cat, (map.get(cat) ?? 0) + 1)
    }
    return [...map.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 8)
      .map(([name, value]) => ({ name, value, color: (CATEGORY_COLOR as Record<string, string>)[name] ?? '#d1d5db' }))
      .filter((s) => s.value > 0)
  })()

  const kindSlices: Slice[] = [
    { name: '日报', value: counts.daily, color: 'var(--brand-500)' },
    { name: '随手记', value: counts.memo, color: '#94A3B8' },
    { name: '周报', value: counts.weekly, color: 'var(--blue)' },
    { name: '月报', value: counts.monthly, color: 'var(--ai-500)' },
    { name: '计划', value: counts.plan, color: 'var(--amber)' },
  ].filter((s) => s.value > 0)

  const slices = mode === 'work' ? workSlices : kindSlices
  const total = mode === 'work' ? workSlices.reduce((a, b) => a + b.value, 0) : counts.total

  return (
    <motion.section
      initial={{ y: INNER_OFFSET, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: baseDelay, duration: INNER_DURATION, ease: MOTION_EASE }}
      className="col-span-12 rounded-xl border border-line bg-surface p-6 shadow-card xl:col-span-4"
    >
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xl font-semibold leading-6 text-ink-900">分类分布</h3>
        <SegmentedControl
          value={mode}
          onChange={(v) => setMode(v as 'kind' | 'work')}
          options={[
            { value: 'kind', label: '按类型' },
            { value: 'work', label: '按工作' },
          ]}
          size="sm"
        />
      </div>

      <div className="mt-2 flex items-center">
        <div className="relative h-[190px] w-[55%] shrink-0 [&_svg]:!overflow-visible">
          <ResponsiveContainer width="100%" height="100%">
            <PieChart style={{ overflow: 'visible' }}>
              <Tooltip
                content={({ active, payload }) => {
                  const p = payload?.[0]
                  if (!p) return null
                  return (
                    <ChartTooltip
                      active={active}
                      lines={[{ name: String(p.name ?? ''), value: `${p.value} 条`, color: (p.payload as Slice).color }]}
                    />
                  )
                }}
              />
              <Pie
                data={slices}
                dataKey="value"
                nameKey="name"
                innerRadius="62%"
                outerRadius="92%"
                paddingAngle={2}
                cornerRadius={4}
                startAngle={90}
                endAngle={-270}
                isAnimationActive
                animationDuration={700}
                activeIndex={activeIdx ?? undefined}
                activeShape={renderActive}
                onMouseEnter={(_, i) => setActiveIdx(i)}
                onMouseLeave={() => setActiveIdx(null)}
                stroke="var(--surface)"
                strokeWidth={2}
              >
                {slices.map((s) => (
                  <Cell key={s.name} fill={s.color} />
                ))}
              </Pie>
            </PieChart>
          </ResponsiveContainer>
          {/* 中心大数字 */}
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center">
            <CompactCountUp
              value={total}
              duration={1000}
              delay={baseDelay + 0.3}
              className="text-[26px] font-bold leading-8 text-ink-900"
            />
            <span className="mt-0.5 text-sm tracking-[0.02em] text-ink-400">总便签</span>
          </div>
        </div>

        {/* 图例列 */}
        <div className="flex min-w-0 flex-1 flex-col gap-2.5">
          {slices.map((s, i) => {
            const pct = total > 0 ? Math.round((s.value / total) * 100) : 0
            return (
              <button
                key={s.name}
                type="button"
                onMouseEnter={() => setActiveIdx(i)}
                onMouseLeave={() => setActiveIdx(null)}
                className={cn(
                  'flex items-center gap-2 rounded-sm px-2 py-1.5 text-left transition-colors duration-150',
                  activeIdx === i ? 'bg-subtle' : 'hover:bg-subtle',
                )}
              >
                <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: s.color }} />
                <span className="text-body leading-5 text-ink-700">{s.name}</span>
                <span className="tnum ml-auto text-body font-medium leading-5 text-ink-900">{s.value}</span>
                <span className="tnum w-9 text-right text-sm leading-5 text-ink-400">{pct}%</span>
              </button>
            )
          })}
        </div>
      </div>
    </motion.section>
  )
}
