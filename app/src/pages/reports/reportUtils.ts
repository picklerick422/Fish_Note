/**
 * 报告中心工具函数：日期范围预设、数据源收集、标题/摘要/TOC 提取、导出。
 * 对应 reports.md：日报=当天随手记/日报便签；周报=范围内日报便签；月报=本月周报便签。
 */
import {
  endOfMonth,
  endOfWeek,
  format,
  getISOWeek,
  startOfMonth,
  startOfWeek,
  subDays,
  subMonths,
  subWeeks,
} from 'date-fns'
import { downloadBlob } from '@/lib/download'
import { CATEGORY_RULES, classify } from '@/lib/classifier'
import { summarizeDaily, fmtMinutes } from '@/lib/dailySummary'
import { WEEKDAYS_CN } from '@/lib/date'
import type { WorkCategory } from '@/lib/classifier'
import type { TimelineSegment } from '@/lib/dailyCaptureReport'
import type { Note, NoteKind, Report, ReportType } from '@/types'
import type { TagType } from '@/components/shared/Tag'

export interface DateRange {
  start: string
  end: string
}

export interface TypeMeta {
  label: string
  /** Tag 组件类型（日报绿 / 周报蓝 / 月报紫） */
  tag: TagType
  /** 数据源便签 kind */
  sourceKinds: NoteKind[]
  /** 数据计量名词，如「基于 5 篇日报」 */
  sourceNoun: string
  /** 生成所需最少数据源篇数 */
  minSources: number
  /** 配置阶段类型卡描述 */
  desc: string
}

export const TYPE_META: Record<ReportType, TypeMeta> = {
  daily: {
    label: '日报',
    tag: 'daily',
    sourceKinds: ['memo', 'daily'],
    sourceNoun: '篇便签',
    minSources: 1,
    desc: '汇总当天随手记与日报，整理为结构化日报',
  },
  weekly: {
    label: '周报',
    tag: 'weekly',
    sourceKinds: ['daily'],
    sourceNoun: '篇日报',
    minSources: 3,
    desc: '基于所选周的日报便签，织出一周脉络',
  },
  monthly: {
    label: '月报',
    tag: 'monthly',
    sourceKinds: ['weekly'],
    sourceNoun: '篇周报',
    minSources: 1,
    desc: '基于本月的周报便签，沉淀月度复盘',
  },
}

const dayKey = (d: Date) => format(d, 'yyyy-MM-dd')

/* ---------------- 日期范围预设 ---------------- */

export interface RangePreset {
  key: string
  label: string
  getRange: () => DateRange
}

const WEEK_OPTS = { weekStartsOn: 1 as const }

function weekRange(offset: number): DateRange {
  const ref = subWeeks(new Date(), offset)
  return { start: dayKey(startOfWeek(ref, WEEK_OPTS)), end: dayKey(endOfWeek(ref, WEEK_OPTS)) }
}

function monthRange(offset: number): DateRange {
  const ref = subMonths(new Date(), offset)
  return { start: dayKey(startOfMonth(ref)), end: dayKey(endOfMonth(ref)) }
}

export const RANGE_PRESETS: Record<ReportType, RangePreset[]> = {
  daily: [
    { key: 'today', label: '今天', getRange: () => ({ start: dayKey(new Date()), end: dayKey(new Date()) }) },
    {
      key: 'yesterday',
      label: '昨天',
      getRange: () => ({ start: dayKey(subDays(new Date(), 1)), end: dayKey(subDays(new Date(), 1)) }),
    },
  ],
  weekly: [
    { key: 'this-week', label: '本周', getRange: () => weekRange(0) },
    { key: 'last-week', label: '上周', getRange: () => weekRange(1) },
  ],
  monthly: [
    { key: 'this-month', label: '本月', getRange: () => monthRange(0) },
    { key: 'last-month', label: '上月', getRange: () => monthRange(1) },
  ],
}

/* ---------------- 数据源收集 ---------------- */

/** 按类型与日期范围收集参与生成的便签（按创建时间升序） */
export function collectSources(type: ReportType, range: DateRange, notes: Note[]): Note[] {
  const kinds = TYPE_META[type].sourceKinds
  return notes
    .filter((n) => {
      if (n.deletedAt || !kinds.includes(n.kind)) return false
      const day = format(new Date(n.createdAt), 'yyyy-MM-dd')
      return day >= range.start && day <= range.end
    })
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
}

/* ---------------- 标题 / 范围文案 ---------------- */

/** 生成报告标题：5月19日 · 日报 / 第 21 周周报 / 5 月月报 */
export function reportTitle(type: ReportType, range: DateRange): string {
  if (type === 'daily') return `${format(new Date(range.end + 'T00:00:00'), 'M月d日')} · 日报`
  // 周报：用范围末日期取 ISO 周（周一~周日范围内 end 必属同一周，且兼容种子数据的周日起点）
  if (type === 'weekly') return `第 ${getISOWeek(new Date(range.end + 'T00:00:00'))} 周周报`
  return `${format(new Date(range.start + 'T00:00:00'), 'M')} 月月报`
}

/** 日期范围展示：日报单日；周报/月报「5月12日 – 5月18日」 */
export function formatRange(range: DateRange): string {
  const s = new Date(range.start + 'T00:00:00')
  const e = new Date(range.end + 'T00:00:00')
  if (range.start === range.end) return format(s, 'M月d日')
  return `${format(s, 'M月d日')} – ${format(e, 'M月d日')}`
}

/* ---------------- 摘要 / TOC / 字数 ---------------- */

/** 卡片用 AI 摘要：优先取前两条列表项，其次首段正文 */
export function extractSummary(markdown: string, maxLen = 90): string {
  const items: string[] = []
  let firstPara = ''
  for (const raw of markdown.split('\n')) {
    const line = raw.trim()
    if (!line || line.startsWith('#') || line.startsWith('>')) continue
    const li = line.match(/^[-*]\s+(?:\[[ xX]\]\s*)?(.+)$/)
    if (li) {
      if (items.length < 2 && !/^(暂无|无)/.test(li[1])) items.push(li[1].trim())
    } else if (!firstPara) {
      firstPara = line
    }
    if (items.length >= 2) break
  }
  const text = items.length > 0 ? items.join('；') : firstPara
  const clean = text.replace(/[#>*`|[\]()]/g, '').replace(/\s+/g, ' ').trim()
  return clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean
}

export interface TocItem {
  id: string
  depth: 2 | 3
  text: string
}

/** TOC 锚点 id：与 ReportMarkdown 中按行号生成的 id 一致 */
export const tocId = (line: number) => `mdh-${line}`

/** 从 Markdown 提取 h2/h3 目录（行号即锚点依据） */
export function extractToc(markdown: string): TocItem[] {
  const items: TocItem[] = []
  const lines = markdown.split('\n')
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = line.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/)
    if (m) {
      const text = m[2]
        .replace(/\*\*(.+?)\*\*/g, '$1')
        .replace(/`(.+?)`/g, '$1')
        .replace(/\[(.+?)\]\(.+?\)/g, '$1')
        .trim()
      items.push({ id: tocId(i + 1), depth: m[1].length as 2 | 3, text })
    }
  }
  return items
}

/** 千分位数字 */
export const fmtNum = (n: number) => n.toLocaleString('en-US')

/* ---------------- 自动记录日报（收录） ---------------- */

/**
 * 自动记录通道的报告：status 有值即由自动日报管线创建（手动报告从不写 status，历史数据也没有）。
 * 收录的判定一律用「status 是否存在」，不引 origin 字段 —— 见 types/index.ts Report.status。
 */
export function isAutoReport(report: Report): boolean {
  return report.status === 'draft' || report.status === 'final'
}

/** 收录按「当天」排序（新 → 旧） */
export function sortAutoDays(reports: Report[]): Report[] {
  return [...reports].sort((a, b) => b.dateRange.start.localeCompare(a.dateRange.start))
}

export const autoDayKey = (report: Report) => report.dateRange.start

/** 本地时区的今天（yyyy-MM-dd，与 dateRange 的 date-fns 口径一致；不要用 ISO 的 UTC 口径） */
export function todayKey(): string {
  return format(new Date(), 'yyyy-MM-dd')
}

/** 卡面/正文标题：10月26日 · 周一 */
export function autoDayLabel(day: string): string {
  const d = new Date(`${day}T00:00:00`)
  return `${format(d, 'M月d日')} · ${WEEKDAYS_CN[d.getDay()]}`
}

/** 日期索引行：10月26日 */
export function autoDayShort(day: string): string {
  return format(new Date(`${day}T00:00:00`), 'M月d日')
}

export interface AutoMonthGroup {
  key: string
  label: string
  days: Report[]
}

/** 收录按月分组（月份 / 月内日期均为新 → 旧） */
export function groupAutoByMonth(reports: Report[]): AutoMonthGroup[] {
  const map = new Map<string, Report[]>()
  for (const r of sortAutoDays(reports)) {
    const key = r.dateRange.start.slice(0, 7)
    const list = map.get(key)
    if (list) list.push(r)
    else map.set(key, [r])
  }
  return [...map.entries()]
    .map(([key, days]) => ({ key, label: format(new Date(`${key}-01T00:00:00`), 'yyyy 年 M 月'), days }))
    .sort((a, b) => b.key.localeCompare(a.key))
}

/** 报告内的 ```timeline 代码块（自动日报的活动时间线，见 lib/dailyCaptureReport） */
export function parseTimelineBlock(markdown: string): TimelineSegment[] {
  const m = markdown.match(/```timeline\s*\n([\s\S]*?)```/)
  if (!m) return []
  try {
    const list: unknown = JSON.parse(m[1].trim())
    if (!Array.isArray(list)) return []
    return list.filter((s): s is TimelineSegment => {
      if (!s || typeof s !== 'object') return false
      const o = s as Record<string, unknown>
      return typeof o.start === 'string' && typeof o.end === 'string'
    })
  } catch {
    return []
  }
}

/** 取 `## heading` 小节内的行（到下一个 `## ` 标题为止） */
function sectionLines(markdown: string, heading: string): string[] {
  const lines = markdown.split('\n')
  const start = lines.findIndex((l) => l.trim() === `## ${heading}`)
  if (start < 0) return []
  const out: string[] = []
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i])) break
    out.push(lines[i])
  }
  return out
}

export interface AutoDailyMeta {
  /** 卡面两行概要：最终版取「今日概要」的总览段；草稿（没有总览）退化为时间线前两段 */
  summary: string
  /** 记录条数（概要区的「记录条数」） */
  records: number | null
  /** 活动时间线（```timeline 代码块） */
  segments: TimelineSegment[]
  /** 分类分布（按条数降序） */
  categories: Array<{ category: WorkCategory; count: number }>
}

const VALID_CATEGORY = new Set(CATEGORY_RULES.map((r) => r.category))

/** 解析自动日报正文（草稿/最终版同一套结构）：卡面概要、条数、时间线、分类分布 */
export function parseAutoDaily(markdown: string): AutoDailyMeta {
  const recordsMatch = markdown.match(/^[-*]\s*\*\*记录条数\*\*[：:]\s*(\d+)/m)
  const records = recordsMatch ? Number(recordsMatch[1]) : null

  const segments = parseTimelineBlock(markdown)

  const categories: Array<{ category: WorkCategory; count: number }> = []
  for (const line of sectionLines(markdown, '分类分布')) {
    const m = line.trim().match(/^\|\s*([^|]+?)\s*\|\s*(\d+)\s*\|$/)
    if (!m) continue
    const category = m[1] as WorkCategory
    if (!VALID_CATEGORY.has(category)) continue
    categories.push({ category, count: Number(m[2]) })
  }
  categories.sort((a, b) => b.count - a.count)

  // 总览段：跳过标题/列表/表格/代码围栏后的第一段正文（最终版才有）
  let summary = ''
  for (const line of [...sectionLines(markdown, '今日概要'), ...sectionLines(markdown, '概要')]) {
    const t = line.trim()
    if (!t || t.startsWith('#') || t.startsWith('|') || t.startsWith('- ') || t.startsWith('*') || t.startsWith('```')) continue
    summary = t
    break
  }
  // 草稿没有总览段：用当日时间线前两段兜底（「08:53 调试截图分析；10:12 整理日报」）
  if (!summary && segments.length > 0) {
    summary = segments
      .slice(0, 2)
      .map((s) => `${s.start} ${(s.title || s.summary || '').slice(0, 18)}`.trim())
      .join('；')
  }
  return { summary, records, segments, categories }
}

/* ---------------- 导出 ---------------- */

/** Markdown 日报模板：概要 + 分类分布 + 时间线 */
export function generateReportMarkdown(notes: ReturnType<typeof collectSources>, _range: DateRange, title: string): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const summary = summarizeDaily(notes as any)
  const lines: string[] = []
  lines.push(`# ${title}`)
  lines.push('')
  if (summary) {
    lines.push('## 概要')
    lines.push('')
    lines.push(`- **记录条数**：${summary.recordCount}`)
    lines.push(`- **专注时长**：${fmtMinutes(summary.focusMinutes)}`)
    lines.push(`- **活跃时段**：${summary.activePeriod}`)
    lines.push('')
    const cats = summary.categoryBreakdown
    const entries = Object.entries(cats).sort((a,b)=> (b[1] as number)-(a[1] as number))
    if (entries.length) {
      lines.push('## 分类时长分布')
      lines.push('')
      lines.push('| 分类 | 时长 | 占比 | 条数 |')
      lines.push('|------|------|------|------|')
      for (const [cat, mins] of entries) {
        const c = cat as WorkCategory
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const count = (summary.categoryCounts as any)[c] ?? 0
        const pct = summary.focusMinutes ? Math.round(((mins as number)/summary.focusMinutes)*100) : 0
        lines.push(`| ${c} | ${fmtMinutes(mins as number)} | ${pct}% | ${count} |`)
      }
      lines.push('')
    }
  } else {
    lines.push('## 概要')
    lines.push('')
    lines.push('该时段无便签记录。')
    lines.push('')
  }
  if (notes.length) {
    lines.push('## 活动时间线')
    lines.push('')
    const sorted = [...notes].sort((a,b)=> a.createdAt.localeCompare(b.createdAt))
    for (const n of sorted) {
      const t = new Date(n.createdAt).toLocaleTimeString('zh-CN', { hour:'2-digit', minute:'2-digit', second:'2-digit' })
      const cat = classify(`${n.title}\n${n.contentMarkdown}`)
      const tag = n.kind === 'knowledge' ? '知识' : n.kind
      lines.push(`### ${t} [${cat}] · ${tag} — ${n.title}`)
      lines.push('')
      const excerpt = n.contentMarkdown.slice(0, 200).replace(/\n/g, ' ').trim()
      lines.push(excerpt || '（无正文）')
      lines.push('')
    }
  } else {
    lines.push('## 活动时间线')
    lines.push('')
    lines.push('该时段无工作记录。')
    lines.push('')
  }
  lines.push('---')
  lines.push(`*由鱼记自动生成 · ${new Date().toLocaleString('zh-CN')}*`)
  lines.push('')
  return lines.join('\n')
}

/** 下载 .md 文件（统一走 lib/download：鸿蒙壳内自动切原生桥） */
export function downloadMarkdown(title: string, markdown: string) {
  const safe = title.replace(/[\\/:*?"<>|\s]+/g, '')
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
  void downloadBlob(`${safe || '报告'}.md`, blob)
}
