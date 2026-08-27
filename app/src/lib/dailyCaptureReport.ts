/**
 * 每日自动报告 — 移植小黑 report.py generate_and_save + main.py 18:00 cron + 退出前落盘
 * Web 侧：18:00 定时 + beforeunload 时各生成一次，落盘到 sg-reports（Reports  store），并清理旧截屏记录
 */
import { format } from 'date-fns'
import { useCaptureStore } from '@/store/useCaptureStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useReportsStore } from '@/store/useReportsStore'
import { generateReportMarkdown, reportTitle, type DateRange } from '@/pages/reports/reportUtils'
import { collectSources } from '@/pages/reports/reportUtils'

function todayRange(): DateRange {
  const d = format(new Date(), 'yyyy-MM-dd')
  return { start: d, end: d }
}

function captureStatsBlock(): string {
  const range = todayRange()
  const caps = useCaptureStore.getState().query(range.start, range.end)
  if (caps.length === 0) return ''
  const lines: string[] = ['## 自动截屏时间线', '']
  for (const r of caps) {
    const t = new Date(r.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
    lines.push(`### ${t} [${r.category}]`)
    lines.push('')
    lines.push(r.summary)
    lines.push('')
  }
  return lines.join('\n')
}

/** 生成并保存今日日报（本地模板，无 AI 时也可用），返回报告 id 或 null（无数据） */
export function generateAndSaveDailyReport(): string | null {
  const range = todayRange()
  const notes = useNotesStore.getState().notes
  const sources = collectSources('daily', range, notes)
  const caps = useCaptureStore.getState().query(range.start, range.end)
  // 无任何素材则不生成
  if (sources.length === 0 && caps.length === 0) return null
  const title = reportTitle('daily', range)
  let md = ''
  if (sources.length > 0) {
    md = generateReportMarkdown(sources as unknown as never, range, title)
  } else {
    // 无便签但有截屏时，基于截屏生成极简报告
    const lines: string[] = [`# ${title}`, '', '## 概要', '', `- **记录条数**：${caps.length}`, `- **活跃时段**：${caps.length ? `${new Date(caps[0].startedAt).toLocaleTimeString('zh-CN')} — ${new Date(caps[caps.length - 1].endedAt).toLocaleTimeString('zh-CN')}` : '—'}`, '']
    // 分类分布
    const catMap = new Map<string, number>()
    for (const c of caps) catMap.set(c.category, (catMap.get(c.category) ?? 0) + 1)
    if (catMap.size) {
      lines.push('## 分类分布', '', '| 分类 | 条数 |', '|------|------|')
      for (const [k, v] of [...catMap.entries()].sort((a, b) => b[1] - a[1])) lines.push(`| ${k} | ${v} |`)
      lines.push('')
    }
    md = lines.join('\n')
  }
  const extra = captureStatsBlock()
  if (extra) {
    // 若已含“活动时间线”，则把截屏线追加到末尾；否则直接拼
    md += `\n\n${extra}\n\n---\n*由鱼记自动生成 · ${new Date().toLocaleString('zh-CN')}*`
  }
  // 去重：若今日已有一篇同标题日报，则覆盖更新而非新增
  const existing = useReportsStore.getState().reports.find((r) => r.title === title && r.type === 'daily' && r.dateRange.start === range.start)
  if (existing) {
    useReportsStore.getState().updateReport(existing.id, { title, contentMarkdown: md, dateRange: range, sources: sources.map((n) => n.id) })
    return existing.id
  }
  const report = useReportsStore.getState().addReport({ type: 'daily', title, contentMarkdown: md, dateRange: range, sources: sources.map((n) => n.id) })
  // 报告落盘后清理旧截屏（小黑 keep_days=3）
  try { useCaptureStore.getState().clearOld(3, 2000) } catch { /* ignore */ }
  return report.id
}
