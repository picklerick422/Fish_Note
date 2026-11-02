import { useMemo } from 'react'
import { CATEGORY_COLOR } from '@/lib/classifier'
import { segmentSummary, segmentTitle } from '@/lib/dailyCaptureReport'
import type { TimelineSegment } from '@/lib/dailyCaptureReport'

/**
 * 日报内的可视化活动时间线（参考小黑日报助手）：
 * - 顶部 24h 横向色条：每段按开始/结束时间比例占位，颜色 = 分类色
 * - 下方纵向列表：时间区间 + 分类徽章 + 标题 + 概要
 */
function parseHHMM(s: string | undefined): number {
  if (!s) return NaN
  const m = s.match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return NaN
  return Number(m[1]) * 60 + Number(m[2])
}

function fmtMinute(total: number): string {
  const h = Math.floor(total / 60) % 24
  const m = Math.round(total % 60)
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

export default function ReportTimeline({ segments }: { segments: TimelineSegment[] }) {
  const sorted = useMemo(() => [...segments].sort((a, b) => parseHHMM(a.start) - parseHHMM(b.start)), [segments])

  if (sorted.length === 0) return null

  const DAY_START = 0 // 00:00 起算，一天 1440 分钟
  const DAY_END = 1440
  const span = Math.max(DAY_END - DAY_START, 1)

  // 小时刻度（每 6 小时：06:00 / 12:00 / 18:00 / 24:00→00:00）
  const ticks = [360, 720, 1080, 1440]

  const row = (s: TimelineSegment) => {
    const color = CATEGORY_COLOR[s.category] ?? '#94a3b8'
    // 兼容旧数据：历史版本把标题硬截成 24 字（与概要开头重复、且停在半句话中间），
    // 渲染时按分句重取标题，并把概要去掉标题已覆盖的开头。新数据标题与概要不重复，走原样。
    const rawTitle = s.title ?? ''
    const rawSummary = s.summary ?? ''
    const staleTitle =
      !!rawTitle &&
      (rawSummary.startsWith(rawTitle) || /[，,、：:]$/.test(rawTitle)) &&
      !/[。；;！!？?]$/.test(rawTitle)
    const title = staleTitle ? segmentTitle(rawSummary || rawTitle) : rawTitle
    // 旧数据的概要在写入时就被硬截过（末字可能是半个词），渲染时补省略号表明「这里本来还有内容」
    const cleanSummary = staleTitle ? segmentSummary(rawSummary, title) : rawSummary
    const summary = cleanSummary && !/[。；;！!？?…]$/.test(cleanSummary) ? `${cleanSummary}…` : cleanSummary
    return (
      <div key={`${s.start}-${s.end}-${s.title}`} className="flex items-start gap-2.5">
        <div className="shrink-0 w-[94px] pt-0.5 text-right text-xs tabular-nums text-ink-400">
          {s.start} – {s.end}
        </div>
        <div className="relative flex min-w-0 flex-1 flex-col gap-1 pb-3 pl-4">
          {/* 竖向轴线 */}
          <span className="absolute left-0 top-1 bottom-0 w-px bg-line-strong" />
          <span className="absolute left-[-3px] top-[5px] h-[7px] w-[7px] rounded-full" style={{ background: color }} />
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="rounded px-1.5 py-0.5 text-[11px] font-medium leading-none text-white" style={{ background: color }}>
              {s.category}
            </span>
            {s.minutes !== undefined && s.minutes > 0 && (
              <span className="rounded bg-subtle px-1.5 py-0.5 text-[11px] text-ink-500">{s.minutes}min</span>
            )}
            {s.count !== undefined && s.count > 1 && (
              <span className="rounded bg-subtle px-1.5 py-0.5 text-[11px] text-ink-500">{s.count} 条</span>
            )}
          </div>
          {title && <div className="text-body font-medium leading-[18px] text-ink-800">{title}</div>}
          {summary && <div className="text-sm leading-[18px] text-ink-500">{summary}</div>}
        </div>
      </div>
    )
  }

  return (
    <div className="rounded-xl border border-line bg-surface p-4" style={{ whiteSpace: 'normal', fontFamily: 'inherit' }}>
      {/* 24h 横向色条：用内联绝对定位（规避 markdown 容器样式干扰） */}
      <div>
        <div className="relative h-7 w-full overflow-hidden rounded-md bg-subtle">
          {sorted.map((s, i) => {
            const st = parseHHMM(s.start)
            const en = parseHHMM(s.end)
            const from = Number.isNaN(st) ? DAY_START : Math.max(DAY_START, Math.min(DAY_END, st))
            const to = Number.isNaN(en) ? Math.min(DAY_END, from + 60) : Math.max(from + 1, Math.min(DAY_END, en))
            const left = ((from - DAY_START) / span) * 100
            const width = Math.max(((to - from) / span) * 100, 1.2)
            return (
              <div
                key={i}
                className="rounded-sm opacity-80"
                style={{ position: 'absolute', top: 0, height: '100%', left: `${left}%`, width: `${width}%`, background: CATEGORY_COLOR[s.category] ?? '#94a3b8' }}
                title={`${s.start}–${s.end} ${s.category}${s.title ? ' ' + s.title : ''}`}
              />
            )
          })}
        </div>
        <div className="relative mt-1 h-4 text-[10px] text-ink-400">
          {ticks.map((t) => (
            <span
              key={t}
              className="whitespace-nowrap"
              style={{ position: 'absolute', left: `${((t - DAY_START) / span) * 100}%`, transform: 'translateX(-50%)' }}
            >
              {fmtMinute(t)}
            </span>
          ))}
        </div>
      </div>

      {/* 纵向时间线列表 */}
      <div className="mt-5 flex flex-col gap-3">{sorted.map(row)}</div>
    </div>
  )
}
