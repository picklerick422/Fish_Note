import { Fragment } from 'react'
import { ArrowRight, MapPin } from 'lucide-react'
import { Bar, BarChart, CartesianGrid, Cell, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { WritingTopicChart } from '@/types'
import { ChartTooltip } from '@/pages/stats/format'

/**
 * Task 1 配图系列色板：与 ScoreTrendCard 同一套高 chroma 色（dataviz 校验 light/dark 双模式），
 * 第 5 槽用无彩色 ink-400 兜底，避免第 5 条线与主题色混淆。
 */
const PALETTE = ['var(--ai-500)', 'var(--red)', 'var(--amber)', 'var(--ok)', 'var(--ink-400)', 'var(--ink-600)']
const colorAt = (i: number) => PALETTE[i % PALETTE.length]

/** 各图表类型的卡片标题 */
const KIND_LABEL: Record<WritingTopicChart['kind'], string> = {
  line: '折线图（示意数据）',
  bar: '柱状图（示意数据）',
  pie: '饼图（示意数据）',
  table: '数据表（示意数据）',
  process: '流程示意图',
  map: '地图变化要点',
}

/** 数值展示：整数原样、小数留一位（表格单元格用） */
function fmt(v: number | undefined): string {
  if (v === undefined || !Number.isFinite(v)) return '-'
  return Number.isInteger(v) ? String(v) : v.toFixed(1)
}

/** 图表数据结构防御：历史记录里的旧数据/被截断数据不合法时不渲染（布局侧也用它决定是否留出图位） */
export function isRenderable(chart: WritingTopicChart): boolean {
  if (chart.kind === 'process' || chart.kind === 'map') {
    return Array.isArray(chart.steps) && chart.steps.filter((s) => s.trim()).length >= 2
  }
  return (
    Array.isArray(chart.categories) &&
    chart.categories.length >= 2 &&
    Array.isArray(chart.series) &&
    chart.series.length > 0 &&
    chart.series.every((s) => Array.isArray(s.values))
  )
}

interface TopicChartProps {
  /** 要渲染的图表示意数据（出题时由 AI 同步生成） */
  chart: WritingTopicChart
}

/** IELTS Task 1 出题配图：折线/柱状/饼图/表格/流程图/地图要点六类（题干旁展示） */
export default function TopicChart({ chart }: TopicChartProps) {
  if (!isRenderable(chart)) return null

  const axisTick = { fontSize: 11, fill: 'var(--ink-400)' }
  const gridStroke = 'var(--border)'
  const categories = chart.categories ?? []
  const series = chart.series ?? []
  const steps = (chart.steps ?? []).map((s) => s.trim()).filter(Boolean)
  const isDataKind = chart.kind !== 'process' && chart.kind !== 'map'

  /* recharts 表格式：每行为 { category, s0, s1, ... } */
  const rows = categories.map((cat, i) => {
    const row: Record<string, string | number> = { category: cat }
    series.forEach((s, si) => {
      row[`s${si}`] = Number.isFinite(s.values[i]) ? s.values[i] : 0
    })
    return row
  })

  return (
    <div className="flex h-full min-h-0 flex-col rounded-md border border-line bg-surface p-3">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-ink-500">{KIND_LABEL[chart.kind]}</span>
        {chart.unit && isDataKind && <span className="text-2xs text-ink-400">单位:{chart.unit}</span>}
      </div>

      <div className="mt-2 min-h-0 flex-1">
        {/* 折线 / 柱状 */}
        {(chart.kind === 'line' || chart.kind === 'bar') && (
          <ResponsiveContainer width="100%" height="100%">
            {chart.kind === 'line' ? (
              <LineChart data={rows} margin={{ top: 8, right: 12, bottom: 0, left: -18 }} style={{ overflow: 'visible' }}>
                <CartesianGrid vertical={false} stroke={gridStroke} strokeDasharray="4 4" />
                <XAxis dataKey="category" tickLine={false} axisLine={false} tick={axisTick} dy={6} />
                <YAxis tickLine={false} axisLine={false} tick={axisTick} width={40} />
                <Tooltip
                  cursor={{ stroke: 'var(--ink-300)', strokeWidth: 1, strokeDasharray: '3 3' }}
                  content={({ active, payload, label }) => {
                    if (!active || !payload || payload.length === 0) return null
                    return (
                      <ChartTooltip
                        active
                        label={String(label ?? '')}
                        lines={payload.map((p) => ({
                          name: series[Number(p.dataKey)]?.name ?? String(p.dataKey),
                          value: String(p.value),
                          color: p.color,
                        }))}
                      />
                    )
                  }}
                />
                {series.map((s, i) => (
                  <Line
                    key={`${s.name}-${i}`}
                    type="monotone"
                    dataKey={`s${i}`}
                    name={s.name}
                    stroke={colorAt(i)}
                    strokeWidth={2}
                    dot={{ r: 3, fill: colorAt(i), stroke: 'var(--surface)', strokeWidth: 1.5 }}
                    activeDot={{ r: 4.5, fill: colorAt(i), stroke: 'var(--surface)', strokeWidth: 2 }}
                    animationDuration={500}
                  />
                ))}
              </LineChart>
            ) : (
              <BarChart data={rows} margin={{ top: 8, right: 12, bottom: 0, left: -18 }} style={{ overflow: 'visible' }}>
                <CartesianGrid vertical={false} stroke={gridStroke} strokeDasharray="4 4" />
                <XAxis dataKey="category" tickLine={false} axisLine={false} tick={axisTick} dy={6} />
                <YAxis tickLine={false} axisLine={false} tick={axisTick} width={40} />
                <Tooltip
                  cursor={{ fill: 'var(--subtle)' }}
                  content={({ active, payload, label }) => {
                    if (!active || !payload || payload.length === 0) return null
                    return (
                      <ChartTooltip
                        active
                        label={String(label ?? '')}
                        lines={payload.map((p) => ({
                          name: series[Number(p.dataKey)]?.name ?? String(p.dataKey),
                          value: String(p.value),
                          color: p.color,
                        }))}
                      />
                    )
                  }}
                />
                {series.map((s, i) => (
                  <Bar key={`${s.name}-${i}`} dataKey={`s${i}`} name={s.name} fill={colorAt(i)} radius={[3, 3, 0, 0]} maxBarSize={36} animationDuration={500} />
                ))}
              </BarChart>
            )}
          </ResponsiveContainer>
        )}

        {/* 饼图：每个 series 一张小饼（如两年对比 = 两张并排） */}
        {chart.kind === 'pie' && (
          <div className="flex h-full flex-wrap items-center justify-center gap-2">
            {series.map((s, si) => (
              <div key={`${s.name}-${si}`} className="flex h-full min-w-[45%] flex-1 flex-col">
                {series.length > 1 && (
                  <span className="text-center text-xs font-medium text-ink-600">{s.name}</span>
                )}
                <div className="min-h-[120px] flex-1">
                  <ResponsiveContainer width="100%" height="100%">
                    <PieChart>
                      <Pie
                        data={categories.map((c, ci) => ({ name: c, value: Number.isFinite(s.values[ci]) ? s.values[ci] : 0 }))}
                        dataKey="value"
                        nameKey="name"
                        innerRadius="42%"
                        outerRadius="78%"
                        paddingAngle={2}
                        animationDuration={500}
                      >
                        {categories.map((_c, ci) => (
                          <Cell key={ci} fill={colorAt(ci)} stroke="var(--surface)" strokeWidth={1.5} />
                        ))}
                      </Pie>
                      <Tooltip
                        content={({ active, payload }) => {
                          const p = payload?.[0]
                          if (!active || !p) return null
                          const idx = categories.findIndex((c) => c === p.name)
                          return (
                            <ChartTooltip
                              active
                              label={String(p.name ?? '')}
                              lines={[{ name: s.name, value: String(p.value), color: colorAt(idx >= 0 ? idx : 0) }]}
                            />
                          )
                        }}
                      />
                    </PieChart>
                  </ResponsiveContainer>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* 表格：行=类别标签，列=数据系列 */}
        {chart.kind === 'table' && (
          <div className="h-full overflow-auto rounded-sm border border-line">
            <table className="w-full border-collapse text-md">
              <thead>
                <tr>
                  <th className="sticky top-0 border-b border-line bg-subtle px-2 py-1.5 text-left text-xs font-medium text-ink-400">#</th>
                  {series.map((s, si) => (
                    <th key={`${s.name}-${si}`} className="sticky top-0 border-b border-line bg-subtle px-2 py-1.5 text-left text-xs font-semibold text-ink-600">
                      {s.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {categories.map((c, ci) => (
                  <tr key={`${c}-${ci}`} className={ci % 2 === 1 ? 'bg-subtle/40' : undefined}>
                    <td className="border-b border-line px-2 py-1.5 font-medium text-ink-800">{c}</td>
                    {series.map((s, si) => (
                      <td key={si} className="tnum border-b border-line px-2 py-1.5 text-ink-600">
                        {fmt(s.values[ci])}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* 流程图：编号步骤芯片 + 箭头串联（可换行、可滚动） */}
        {chart.kind === 'process' && (
          <div className="flex h-full flex-wrap content-center items-center gap-x-1 gap-y-2 overflow-y-auto p-1">
            {steps.map((s, i) => (
              <Fragment key={`${i}-${s.slice(0, 8)}`}>
                {i > 0 && <ArrowRight size={13} className="shrink-0 text-ai-500" />}
                <span className="inline-flex items-start gap-1.5 rounded-md border border-line bg-subtle px-2 py-1.5 text-sm leading-snug text-ink-700">
                  <span className="tnum font-display text-xs font-bold text-ai-600">{i + 1}</span>
                  {s}
                </span>
              </Fragment>
            ))}
          </div>
        )}

        {/* 地图题：变化要点清单（真题无法画真实地图，以要点卡呈现两时期主要变化） */}
        {chart.kind === 'map' && (
          <ul className="flex h-full flex-col justify-center gap-2 overflow-y-auto">
            {steps.map((s, i) => (
              <li key={`${i}-${s.slice(0, 8)}`} className="flex items-start gap-2 rounded-md border border-line bg-subtle px-2.5 py-2 text-sm leading-snug text-ink-700">
                <MapPin size={14} className="mt-0.5 shrink-0 text-red" />
                <span>
                  <span className="tnum mr-1.5 text-xs font-semibold text-ink-400">{i + 1}</span>
                  {s}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* 图例：line/bar 列出系列名，pie 列出扇区名；table/process/map 无需图例 */}
      {isDataKind && chart.kind !== 'table' && (
        <div className="mt-2 flex flex-wrap justify-center gap-x-3 gap-y-1">
          {(chart.kind === 'pie' ? categories : series.map((s) => s.name)).map((name, i) => (
            <span key={`${name}-${i}`} className="flex items-center gap-1.5 text-xs text-ink-500">
              <span className="h-2 w-2 rounded-sm" style={{ background: colorAt(i) }} />
              {name}
            </span>
          ))}
        </div>
      )}
    </div>
  )
}
