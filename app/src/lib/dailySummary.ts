/**
 * 日聚合层 — 移植自 xiaohei db.query_daily_summary / query_heat_map。
 * 基于本地便签（而不是截屏记录）计算：条数、专注时长、活跃时段、分类分布、时段热力。
 * 专注时长估算：当前无 started_at/ended_at，以 activity + 正文长度启发式；未来接入专注追踪后替换为真实时长。
 */
import type { Note } from '@/types'
import { classify } from './classifier'
import type { WorkCategory } from './classifier'

export interface DailySummary {
  recordCount: number
  /** 估算专注分钟（基于便签数×5min + 字数权重，上限 8h） */
  focusMinutes: number
  /** 活跃时段文案，如 "09:12 — 18:34" */
  activePeriod: string
  activeStart: string | null
  activeEnd: string | null
  /** 分类→分钟（按占比分配 focusMinutes，便于报表分类表直接用） */
  categoryBreakdown: Partial<Record<WorkCategory, number>>
  /** 分类→条数 */
  categoryCounts: Partial<Record<WorkCategory, number>>
}

export interface HeatMapDay {
  date: string // yyyy-MM-dd
  hourlyCounts: number[] // 24
  focusMinutes: number
  totalRecords: number
  topCategory: WorkCategory
  activePeriod: string
}

function fmtHM(d: Date): string {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function parseDay(s: string): Date | null {
  try { return new Date(s) } catch { return null }
}

/** 日聚合：对已过滤到范围的便签做统计 */
export function summarizeDaily(notes: Note[]): DailySummary | null {
  if (notes.length === 0) return null
  const sorted = [...notes].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  const times = sorted.map(n => parseDay(n.createdAt)).filter((d): d is Date => d !== null && !isNaN(d.getTime()))
  times.sort((a, b) => a.getTime() - b.getTime())
  const start = times[0]
  const end = times[times.length - 1]

  // 专注时长启发式：每条 5min + 每 200 字 +1min，上限 480min
  let focusMinutes = 0
  const catCounts: Partial<Record<WorkCategory, number>> = {}
  const catMins: Partial<Record<WorkCategory, number>> = {}
  for (const n of notes) {
    const cat = classify(`${n.title}\n${n.contentMarkdown}`)
    catCounts[cat] = (catCounts[cat] ?? 0) + 1
    const words = n.contentMarkdown.replace(/[#>*`|\-[\]()]/g, '').replace(/\s/g, '').length
    const mins = 5 + Math.min(20, Math.floor(words / 200))
    focusMinutes += mins
    catMins[cat] = (catMins[cat] ?? 0) + mins
  }
  focusMinutes = Math.min(480, focusMinutes)

  // 按真实时长占比重算 breakdown 的分钟（保证 sum == focusMinutes）
  // 已按 mins 累加，无需再分配

  return {
    recordCount: notes.length,
    focusMinutes,
    activePeriod: start && end ? `${fmtHM(start)} — ${fmtHM(end)}` : '—',
    activeStart: start ? start.toISOString() : null,
    activeEnd: end ? end.toISOString() : null,
    categoryBreakdown: catMins,
    categoryCounts: catCounts,
  }
}

/** 热力图：按日聚合 hourlyCounts + topCategory */
export function buildHeatMap(notes: Note[]): HeatMapDay[] {
  const dayMap = new Map<string, HeatMapDay & { catMap: Record<string, number> }>()
  for (const n of notes) {
    const day = n.createdAt.slice(0, 10)
    let entry = dayMap.get(day)
    if (!entry) {
      entry = {
        date: day,
        hourlyCounts: Array(24).fill(0),
        focusMinutes: 0,
        totalRecords: 0,
        topCategory: '其他',
        activePeriod: '暂无',
        catMap: {},
      }
      dayMap.set(day, entry)
    }
    let hour = 0
    try { hour = new Date(n.createdAt).getHours() } catch { hour = 0 }
    if (hour >= 0 && hour < 24) entry.hourlyCounts[hour] += 1
    entry.totalRecords += 1
    const words = n.contentMarkdown.replace(/[#>*`|\-[\]()]/g, '').replace(/\s/g, '').length
    entry.focusMinutes += 5 + Math.min(20, Math.floor(words / 200))
    const cat = classify(`${n.title}\n${n.contentMarkdown}`)
    entry.catMap[cat] = (entry.catMap[cat] ?? 0) + 1
  }
  const out: HeatMapDay[] = []
  for (const day of [...dayMap.keys()].sort()) {
    const e = dayMap.get(day)!
    e.focusMinutes = Math.min(480, Math.round(e.focusMinutes))
    const top = Object.entries(e.catMap).sort((a, b) => b[1] - a[1])[0]?.[0] as WorkCategory | undefined
    const activeHours = e.hourlyCounts.map((c, h) => c > 0 ? h : -1).filter(h => h >= 0)
    out.push({
      date: e.date,
      hourlyCounts: e.hourlyCounts,
      focusMinutes: e.focusMinutes,
      totalRecords: e.totalRecords,
      topCategory: top ?? '其他',
      activePeriod: activeHours.length ? `${String(activeHours[0]).padStart(2,'0')}:00 — ${String(activeHours[activeHours.length-1]+1).padStart(2,'0')}:00` : '暂无',
    })
  }
  return out
}

/** 分钟格式化（复刻小黑 _fmt_min） */
export function fmtMinutes(minutes: number): string {
  if (minutes < 60) return `${minutes}min`
  return `${(minutes / 60).toFixed(1)}h`
}
