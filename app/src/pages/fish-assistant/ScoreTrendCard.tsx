import { useMemo } from 'react'
import { CartesianGrid, Legend, Line, LineChart, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { WritingEssay } from '@/types'
import { CardHead, CountPill, FeatureCard } from './ui'
import { ChartTooltip } from '@/pages/stats/format'

/** 最多展示的批改篇数（时间正序，最新在右） */
const MAX_POINTS = 20

/**
 * 四维线色（高 chroma 色板，经 dataviz 验证器校验 light/dark 双模式：
 * 相邻槽位 ai↔red、red↔amber、amber↔ok 均 ≥6.1；amber/ok 对比度 WARN
 * 由图例 + tooltip + 端点标签做 secondary encoding 兜底）。
 * 槽位顺序即 TR↔GRA、GRA↔CC、CC↔LR 的相邻关系，不可交换。
 */
const DIM_COLORS: Record<'tr' | 'cc' | 'lr' | 'gra', string> = {
  tr: 'var(--ai-500)',
  gra: 'var(--red)',
  cc: 'var(--amber)',
  lr: 'var(--ok)',
}
/** 总分线：无彩色粗线（明度对比），light/dark 均由 --ink-900 令牌自适应 */
const TOTAL_COLOR = 'var(--ink-900)'

interface TrendPoint {
  id: string
  date: string
  full: string
  total: number
  tr: number
  cc: number
  lr: number
  gra: number
}

interface ScoreTrendCardProps {
  /** 全部批改记录（新在前），内部取最近 MAX_POINTS 篇 */
  essays: WritingEssay[]
  targetScore: number
  /** 点击数据点打开对应批改结果 */
  onPick: (id: string) => void
  span: string
  index: number
}

/** 编辑态右栏的分数趋势卡：总分粗线 + 四维细线 + 目标分参考线 */
export default function ScoreTrendCard({ essays, targetScore, onPick, span, index }: ScoreTrendCardProps) {
  const points = useMemo<TrendPoint[]>(() => {
    return essays
      .slice(0, MAX_POINTS)
      .reverse()
      .map((e) => ({
        id: e.id,
        date: e.createdAt.slice(5, 10),
        full: `${e.createdAt.slice(5, 7)}月${e.createdAt.slice(8, 10)}日`,
        total: e.score.total,
        tr: e.score.tr,
        cc: e.score.cc,
        lr: e.score.lr,
        gra: e.score.gra,
      }))
  }, [essays])

  const tooSparse = points.length < 2

  return (
    <FeatureCard span={span} index={index}>
      <CardHead
        title="分数趋势"
        desc={targetScore > 0 ? `虚线为目标分 ${targetScore}，点击数据点查看批改` : '点击数据点查看批改'}
        aside={<CountPill tone="ai">{Math.min(essays.length, MAX_POINTS)} 篇</CountPill>}
      />
      <div className="mt-4 h-[240px] [&_svg]:!overflow-visible">
        {tooSparse ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 rounded-md border border-dashed border-line-strong">
            <span className="text-body text-ink-400">
              {points.length === 0 ? '批改一篇作文后这里会显示分数趋势' : '再批改一篇就能看到分数趋势'}
            </span>
          </div>
        ) : (
          <ResponsiveContainer width="100%" height="100%">
            <LineChart
              data={points}
              margin={{ top: 8, right: 12, bottom: 0, left: -18 }}
              style={{ overflow: 'visible' }}
              onClick={(state) => {
                const p = state?.activePayload?.[0]?.payload as TrendPoint | undefined
                if (p) onPick(p.id)
              }}
            >
              <CartesianGrid vertical={false} stroke="var(--border)" strokeDasharray="4 4" />
              <XAxis
                dataKey="date"
                tickLine={false}
                axisLine={false}
                interval="preserveStartEnd"
                minTickGap={28}
                tick={{ fontSize: 11, fill: 'var(--ink-400)' }}
                dy={6}
              />
              <YAxis
                domain={[0, 9]}
                ticks={[0, 3, 6, 9]}
                tickLine={false}
                axisLine={false}
                tick={{ fontSize: 11, fill: 'var(--ink-400)' }}
              />
              <Tooltip
                cursor={{ stroke: 'var(--ink-300)', strokeWidth: 1, strokeDasharray: '3 3' }}
                content={({ active, payload }) => {
                  const p = payload?.[0]?.payload as TrendPoint | undefined
                  if (!active || !p) return null
                  return (
                    <ChartTooltip
                      active
                      label={p.full}
                      lines={[
                        { name: '总分', value: p.total.toFixed(1), color: 'var(--ink-600)' },
                        { name: 'TR', value: p.tr.toFixed(1), color: DIM_COLORS.tr },
                        { name: 'CC', value: p.cc.toFixed(1), color: DIM_COLORS.cc },
                        { name: 'LR', value: p.lr.toFixed(1), color: DIM_COLORS.lr },
                        { name: 'GRA', value: p.gra.toFixed(1), color: DIM_COLORS.gra },
                      ]}
                    />
                  )
                }}
              />
              {/* 目标分参考线：阈值标注，用虚线区分于网格 */}
              {targetScore > 0 && (
                <ReferenceLine
                  y={targetScore}
                  stroke="var(--ink-400)"
                  strokeDasharray="4 4"
                  label={{
                    value: `目标 ${targetScore}`,
                    position: 'insideTopRight',
                    fill: 'var(--ink-400)',
                    fontSize: 11,
                  }}
                />
              )}
              {/* 四维细线：线型 1.75px，无圆点（数据密度高时点会糊） */}
              {(['tr', 'cc', 'lr', 'gra'] as const).map((k) => (
                <Line
                  key={k}
                  type="monotone"
                  dataKey={k}
                  name={k.toUpperCase()}
                  stroke={DIM_COLORS[k]}
                  strokeWidth={1.75}
                  dot={false}
                  activeDot={{ r: 3.5, fill: DIM_COLORS[k], stroke: 'var(--surface)', strokeWidth: 2 }}
                  isAnimationActive
                  animationDuration={500}
                />
              ))}
              {/* 总分粗线：3px + 圆点标记，数据点可点击打开批改 */}
              <Line
                type="monotone"
                dataKey="total"
                name="总分"
                stroke={TOTAL_COLOR}
                strokeWidth={3}
                dot={{ r: 4, fill: TOTAL_COLOR, stroke: 'var(--surface)', strokeWidth: 2 }}
                activeDot={{ r: 5, fill: TOTAL_COLOR, stroke: 'var(--surface)', strokeWidth: 2 }}
                isAnimationActive
                animationDuration={500}
              />
              <Legend
                wrapperStyle={{ paddingTop: 6, fontSize: 12 }}
                content={({ payload }) => (
                  <div className="flex flex-wrap justify-center gap-x-3 gap-y-1">
                    {(payload ?? []).map((p) => (
                      <span key={String(p.value)} className="flex items-center gap-1.5 text-xs text-ink-500">
                        <span
                          className="h-0.5 w-4 rounded-full"
                          style={{ background: p.color ?? 'var(--ink-400)' }}
                        />
                        {p.value}
                      </span>
                    ))}
                  </div>
                )}
              />
            </LineChart>
          </ResponsiveContainer>
        )}
      </div>
    </FeatureCard>
  )
}
