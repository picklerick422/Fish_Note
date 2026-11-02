/**
 * 每日自动报告 — 两段式：草稿增量 + 最终版截稿
 *
 * 草稿（draft）：全天每 10 分钟用本地模板全量重建一次，把最新记录补充进日报
 *   （概要/分类分布/活动时间线），标题带「草稿」标记，内容精炼、不逐条罗列。
 * 最终版（final）：到截稿时间（默认 22:00，设置页可自定义）生成一版固定不变、
 *   结构清晰的完整日报：AI 对当日全部记录做二次总结（overview/重点事项/聚合时间线），
 *   无 AI 时退化为本地精炼模板。最终版生成后不再被草稿刷新覆盖。
 * 提前截稿：应用退出时若当日只有草稿，则用本地模板立即定稿（等不起异步 AI）。
 *
 * 时间线以 ```timeline JSON 代码块输出，报告渲染端（ReportMarkdownBody）绘制为可视化时间轴。
 */
import { format } from 'date-fns'
import { useCaptureStore, type CaptureRecord } from '@/store/useCaptureStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useReportsStore } from '@/store/useReportsStore'
import { useFocusStore } from '@/store/useFocusStore'
import { reportTitle, type DateRange } from '@/pages/reports/reportUtils'
import { getAIProvider, isAIReady } from '@/ai'
import { enqueueAI } from '@/lib/aiQueue'
import { formatModelOutput, logAICall, logAIFailure } from '@/lib/aiLog'
import { getDeadlineHour } from '@/lib/captureCollector'
import type { WorkCategory } from '@/lib/classifier'
import type { Report } from '@/types'

/** 本地聚合时相邻记录合并为一段的最大间隔（15 分钟） */
const MERGE_GAP_MS = 15 * 60_000
/** AI 总结超时（超出放弃，回退本地模板） */
const AI_TIMEOUT_MS = 25_000

export interface TimelineSegment {
  /** 24 小时制 HH:MM */
  start: string
  /** 24 小时制 HH:MM */
  end: string
  category: WorkCategory
  /** 短标题（8-20 字） */
  title: string
  /** 该时间段工作内容概括（30-80 字） */
  summary: string
  /** 聚合的记录条数 */
  count?: number
  /** 这段实际投入的分钟数（记忆层的「工作段」才有；旧数据缺省） */
  minutes?: number
}

function todayRange(): DateRange {
  const d = format(new Date(), 'yyyy-MM-dd')
  return { start: d, end: d }
}

function fmtTime(iso: string): string {
  try { return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false }) } catch { return '' }
}

function formatDuration(totalSec: number): string {
  if (totalSec < 60) return `${Math.round(totalSec)}s`
  const min = Math.round(totalSec / 60)
  if (min < 60) return `${min}min`
  const h = min / 60
  return `${h >= 10 ? Math.round(h) : h.toFixed(1)}h`
}

/** 今日专注时长（focusTracker 会话累计） */
function focusSecondsToday(): number {
  const range = todayRange()
  return useFocusStore.getState().sessions
    .filter((s) => s.startedAt.slice(0, 10) === range.start)
    .reduce((acc, s) => acc + s.durationSec, 0)
}

/** 分类条数分布（降序） */
function categoryBreakdown(caps: CaptureRecord[]): Array<[WorkCategory, number]> {
  const map = new Map<WorkCategory, number>()
  for (const r of caps) map.set(r.category, (map.get(r.category) ?? 0) + 1)
  return [...map.entries()].sort((a, b) => b[1] - a[1])
}

function modeCategory(cats: WorkCategory[]): WorkCategory {
  const map = new Map<WorkCategory, number>()
  for (const c of cats) map.set(c, (map.get(c) ?? 0) + 1)
  let best: WorkCategory = cats[0] ?? '其他'
  let bestN = 0
  for (const [c, n] of map) { if (n > bestN) { best = c; bestN = n } }
  return best
}

/**
 * 在分句边界处截断文本：优先取第一句（。；！？），其次按逗号/顿号累积，
 * 都取不到时才硬截并补省略号 —— 避免把标题切成「…暂无具体」这种半句话。
 */
export function clipAtClause(text: string, maxLen: number): string {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!t || t.length <= maxLen) return t
  const head = t.slice(0, maxLen + 1)
  // 1) 句末标点：截到标点后（至少保留一半长度，避免只剩很短一截）
  const sentence = head.match(/^[\s\S]*?[。；;！!？?]/)
  if (sentence && sentence[0].length >= Math.max(6, Math.floor(maxLen / 2))) return sentence[0].trim()
  // 2) 逗号/顿号/冒号：按分句累积到不超过 maxLen
  const parts = head.split(/(?<=[，,、：:])/)
  let acc = ''
  for (const p of parts) {
    if (acc && (acc + p).length > maxLen) break
    acc += p
  }
  acc = acc.replace(/[，,、：:\s]+$/, '').trim()
  if (acc.length >= Math.max(4, Math.floor(maxLen / 4))) return acc
  // 3) 兜底：硬截 + 省略号
  return t.slice(0, maxLen).replace(/[，,、：:；;。\s]+$/, '') + '…'
}

/** 时间线短标题：按分句取，保证语义完整（不会再出现半句话） */
export function segmentTitle(text: string, maxLen = 22): string {
  return clipAtClause(text, maxLen)
}

/** 时间线概要：先去掉已被标题覆盖的开头（避免标题与概要先重复一遍），再按分句截断 */
export function segmentSummary(text: string, title: string, maxLen = 96): string {
  let rest = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (title && rest.startsWith(title)) rest = rest.slice(title.length).replace(/^[。；;，,、：:\s]+/, '')
  return clipAtClause(rest, maxLen)
}

/** 本地聚合：相邻记录间隔 ≤15min 合并为一段，段内取众数分类 + 最长摘要做标题 */
function buildLocalSegments(caps: CaptureRecord[]): TimelineSegment[] {
  type Cur = { start: string; end: string; cats: WorkCategory[]; sums: string[] }
  let cur: Cur | null = null
  const segs: Cur[] = []
  for (const r of caps) {
    if (!cur) {
      cur = { start: r.startedAt, end: r.endedAt, cats: [r.category], sums: [r.summary] }
      continue
    }
    const gap = new Date(r.startedAt).getTime() - new Date(cur.end).getTime()
    if (gap > MERGE_GAP_MS) {
      segs.push(cur)
      cur = { start: r.startedAt, end: r.endedAt, cats: [r.category], sums: [r.summary] }
    } else {
      cur.end = r.endedAt
      cur.cats.push(r.category)
      cur.sums.push(r.summary)
    }
  }
  if (cur) segs.push(cur)
  return segs.map((s) => {
    // 段内容：去重后按出现顺序取 2 条最有代表性的摘要（各截 40 字），不堆叠全部记录
    const uniq = [...new Set(s.sums)]
    const reps = [...uniq]
      .sort((a, b) => b.length - a.length)
      .slice(0, 2)
      .sort((a, b) => uniq.indexOf(a) - uniq.indexOf(b))
    const top = reps[0] ?? ''
    // 标题按分句取（旧实现是 top.slice(0,24) 的硬截，会把标题切成「…暂无具体」这种半句话）；
    // 概要去掉标题已覆盖的开头，避免标题与概要先重复一遍。
    const title = segmentTitle(top)
    const summary = segmentSummary(reps.join('；'), title)
    return {
      start: fmtTime(s.start),
      end: fmtTime(s.end),
      category: modeCategory(s.cats),
      title,
      summary,
      count: s.sums.length,
    }
  })
}

/** 本地模板（无 AI / AI 失败）：基于聚合段生成要点 */
function localHighlights(segs: TimelineSegment[]): string[] {
  return [...segs]
    .sort((a, b) => (b.count ?? 0) - (a.count ?? 0))
    .slice(0, 4)
    .map((s) => `${s.start} ${s.category}：${s.summary.slice(0, 32)}`)
}

const AI_CATEGORIES = ['开发', '会议', '沟通', '文档', '测试', '设计', '数据分析', '学习', '管理', '产品', '生活', '其他'].join('、')

const DAILY_REPORT_SYSTEM = `你是日报整理助手。用户一天内通过定时屏幕截图自动识别产生了若干工作记录（按时间排序、已脱敏），下面还会给出当天便签标题（可能有）。请结合上下文把相邻记录归纳成连贯的工作段落，输出一份结构清晰、无冗余信息的最终版日报。

要求：
1. 不要逐条复述记录，同一任务的连续记录要合并归纳成一段。
2. 不要编造记录中未出现的信息；保持脱敏，不引入身份/账号/密钥等敏感内容。
3. 只输出一个 JSON 对象（不要 markdown 代码块围栏、不要额外解释），字段：
{
  "overview": "今日工作总览，2-3 句话概括主要任务方向与整体进展",
  "highlights": ["重点事项1", "重点事项2", "重点事项3"],
  "segments": [{"start":"09:12","end":"10:40","category":"开发","title":"调试截图分析功能","summary":"该时间段内做的事情，30-60字概括","count":5}]
}
4. highlights 3-5 条，每条不超过 40 字，按重要性排序。
5. segments 覆盖当天全部工作时段，最多 12 段；相邻记录间隔超过 15 分钟应分段。
6. start/end 为 24 小时制 HH:MM。
7. category 只能从以下取值，取该时段主要类别：${AI_CATEGORIES}。`

function buildRecordLines(caps: CaptureRecord[]): string {
  const lines = caps.map((r) => `${fmtTime(r.startedAt)} [${r.category}] ${r.summary}`)
  if (lines.length > 100) {
    return lines.slice(0, 90).join('\n') + `\n…（共 ${caps.length} 条，其余从略）`
  }
  return lines.join('\n')
}

/** 宽容解析 AI 返回的 JSON（容忍围栏/前后杂文本） */
function parseAIJson(text: string): { overview: string; highlights: string[]; segments: TimelineSegment[] } | null {
  try {
    const t = text.trim()
    const fenced = t.match(/```(?:json)?\s*([\s\S]*?)```/)
    const raw = (fenced ? fenced[1] : t).trim()
    const start = raw.indexOf('{')
    const end = raw.lastIndexOf('}')
    if (start < 0 || end <= start) return null
    const obj = JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>
    const overview = typeof obj.overview === 'string' ? obj.overview.slice(0, 500) : ''
    const highlights = Array.isArray(obj.highlights)
      ? (obj.highlights as unknown[]).filter((h): h is string => typeof h === 'string').map((h) => h.slice(0, 60)).slice(0, 6)
      : []
    const segs = Array.isArray(obj.segments) ? obj.segments as Array<Record<string, unknown>> : []
    const segments: TimelineSegment[] = segs
      .filter((s) => typeof s.start === 'string' && typeof s.end === 'string')
      .slice(0, 12)
      .map((s) => ({
        start: String(s.start).slice(0, 5),
        end: String(s.end).slice(0, 5),
        category: (AI_CATEGORIES.includes(String(s.category)) ? String(s.category) : '其他') as WorkCategory,
        title: typeof s.title === 'string' ? segmentTitle(s.title, 30) : '',
        summary: typeof s.summary === 'string' ? clipAtClause(s.summary, 120) : '',
        count: typeof s.count === 'number' ? s.count : undefined,
      }))
    if (segments.length === 0 && !overview) return null
    return { overview, highlights, segments }
  } catch { return null }
}

/** AI 二次总结（串行队列 + 超时保护），失败返回 null */
async function aiSummarize(caps: CaptureRecord[], noteTitles: string[]): Promise<{ overview: string; highlights: string[]; segments: TimelineSegment[] } | null> {
  const stats = [
    `记录条数：${caps.length}`,
    `活跃时段：${fmtTime(caps[0].startedAt)} — ${fmtTime(caps[caps.length - 1].endedAt)}`,
  ].join(' · ')
  const notesPart = noteTitles.length ? `\n\n【当天便签标题】\n${noteTitles.slice(0, 20).join('\n')}` : ''
  const userText = `${stats}\n\n【工作记录】\n${buildRecordLines(caps)}${notesPart}`
  // 「AI 交互记录」：自动日报的总览增补是一次后台大模型交互，成功/失败/超时都留痕
  const logInput = `自动记录日报 · AI 总览增补（${caps.length} 条记录 / ${noteTitles.length} 条便签）\n${stats}`
  const logMeta = { source: 'auto-capture-report', kind: 'day-report-ai' }
  const startedAt = Date.now()
  try {
    const ai = getAIProvider()
    const promise = enqueueAI(() => ai.chat([
      { role: 'system', content: DAILY_REPORT_SYSTEM },
      { role: 'user', content: userText },
    ]))
    const text = await Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('AI 总结超时')), AI_TIMEOUT_MS)),
    ])
    const parsed = parseAIJson(text)
    logAICall({
      category: 'daily_report',
      input: logInput,
      output: formatModelOutput(text),
      metadata: parsed ? logMeta : { ...logMeta, note: '输出无法解析为 JSON，已回退本地模板' },
      durationMs: Date.now() - startedAt,
    })
    return parsed
  } catch (err) {
    logAIFailure('daily_report', logInput, err, logMeta, Date.now() - startedAt)
    return null
  }
}

/** 时间线代码块：报告渲染端识别 language-timeline 并绘制 */
function timelineBlock(segs: TimelineSegment[]): string {
  if (segs.length === 0) return ''
  return `\`\`\`timeline\n${JSON.stringify(segs)}\n\`\`\``
}

/** 今日自动日报（draft 或 final，仅其一） */
export function findTodayDaily(): Report | undefined {
  const range = todayRange()
  return useReportsStore.getState().reports.find((r) => r.type === 'daily' && r.dateRange.start === range.start && (r.status === 'draft' || r.status === 'final'))
}

/** 公共概要块：记录条数 / 专注时长 / 活跃时段 */
function statsLines(caps: CaptureRecord[], focusSec: number): string[] {
  const lines: string[] = []
  lines.push(`- **记录条数**：${caps.length}`)
  if (focusSec > 0) lines.push(`- **专注时长**：${formatDuration(focusSec)}`)
  lines.push(`- **活跃时段**：${fmtTime(caps[0].startedAt)} — ${fmtTime(caps[caps.length - 1].endedAt)}`)
  return lines
}

/** 分类分布表 */
function breakdownTable(breakdown: Array<[WorkCategory, number]>): string[] {
  const lines: string[] = ['## 分类分布', '', '| 分类 | 条数 |', '|------|------|']
  for (const [c, n] of breakdown) lines.push(`| ${c} | ${n} |`)
  return lines
}

/**
 * 补定稿：过去日期遗留的草稿就地定稿。
 * 调度只处理「今天」（scheduleDailyReport 的定稿只对 today 生效），当天应用没运行到截稿时间就会留下
 * 永远不再刷新的 draft —— 卡面却写着「草稿 · 自动刷新中」，是假话。这里只改状态/标题/页脚，
 * 不重新聚合、不调 AI：当日内容在最后一次刷新时已经聚合完，且记录会被 clearOld 清掉，重建反而会丢细节。
 * 幂等，返回补定稿的篇数。
 */
export function reconcileAutoReports(): number {
  const today = format(new Date(), 'yyyy-MM-dd')
  const drafts = useReportsStore
    .getState()
    .reports.filter((r) => r.status === 'draft' && r.dateRange.start < today)
  if (drafts.length === 0) return 0
  const update = useReportsStore.getState().updateReport
  for (const r of drafts) {
    const title = r.title.replace('（草稿）', '（最终版）')
    const contentMarkdown = r.contentMarkdown
      .split('\n')
      .map((line) =>
        /^\*草稿 · 每 10 分钟自动刷新/.test(line.trim())
          ? '*由鱼记自动生成 · 补定稿（当日未触发截稿，内容为当日最后一次刷新）*'
          : line,
      )
      .join('\n')
    update(r.id, { title, contentMarkdown, status: 'final' })
  }
  return drafts.length
}

/**
 * 草稿增量刷新：用最新记录全量重建草稿版日报（本地模板，无 AI 成本）。
 * 若当日已有 final 则不再更新；返回报告 id 或 null（无数据）。
 */
export async function refreshDailyReport(): Promise<string | null> {
  reconcileAutoReports()
  const range = todayRange()
  const caps = useCaptureStore.getState().query(range.start, range.end)
  if (caps.length === 0) return null
  const existing = findTodayDaily()
  if (existing?.status === 'final') return existing.id

  const deadline = getDeadlineHour()
  const now = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const breakdown = categoryBreakdown(caps)
  const focusSec = focusSecondsToday()
  const segments = buildLocalSegments(caps)

  const lines: string[] = [`# ${reportTitle('daily', range)}（草稿）`, '', '## 概要', '']
  lines.push(...statsLines(caps, focusSec))
  lines.push('', ...breakdownTable(breakdown))
  const tb = timelineBlock(segments)
  if (tb) lines.push('', '## 活动时间线', '', tb)
  lines.push('', '---', `*草稿 · 每 10 分钟自动刷新（更新于 ${now}），${String(deadline).padStart(2, '0')}:00 生成最终版*`)
  const md = lines.join('\n')
  const title = `${reportTitle('daily', range)}（草稿）`

  if (existing) {
    useReportsStore.getState().updateReport(existing.id, { title, contentMarkdown: md, status: 'draft' })
    return existing.id
  }
  const report = useReportsStore.getState().addReport({ type: 'daily', title, contentMarkdown: md, dateRange: range, sources: [], status: 'draft' })
  return report.id
}

/**
 * 截稿定稿：在草稿内容基础上优化一版固定不变的最終日报——
 * 结构保持与草稿一致（概要/分类分布/活动时间线），AI 只负责生成「总览」与「重点事项」两个增补节，
 * 时间线与分类统计始终用本地聚合（不引入 AI 编造/改写内容，不新增无效内容）。
 * AI 失败或未配置时退化为本地模板（总览用本地概述、重点事项用时段 Top）。
 * 已有 final 则直接返回（幂等）。useAI=false 供退出前兜底（本地模板，不调用 AI）。
 */
export async function finalizeDailyReport(useAI = true): Promise<string | null> {
  reconcileAutoReports()
  const range = todayRange()
  const caps = useCaptureStore.getState().query(range.start, range.end)
  if (caps.length === 0) return null
  const existing = findTodayDaily()
  if (existing?.status === 'final') return existing.id

  const deadline = getDeadlineHour()
  const notes = useNotesStore.getState().notes
  const noteTitles = notes
    .filter((n) => !n.deletedAt && n.createdAt.slice(0, 10) === range.start)
    .map((n) => n.title)
    .filter(Boolean)
    .slice(0, 20)
  const breakdown = categoryBreakdown(caps)
  const focusSec = focusSecondsToday()

  // 时间线：始终用本地聚合（可复现、与草稿一致、不新增无效内容）
  const segments = buildLocalSegments(caps)
  const top = breakdown.slice(0, 3).map(([c, n]) => `${c}${n}条`).join('、')

  // AI 只增补总览与重点事项；失败/未配置用本地概述与时段 Top
  let overview = `今日共记录 ${caps.length} 条工作活动（Top：${top}），活跃时段 ${fmtTime(caps[0].startedAt)} — ${fmtTime(caps[caps.length - 1].endedAt)}${noteTitles.length ? `，当日便签 ${noteTitles.length} 条` : ''}。`
  let highlights: string[] = localHighlights(segments)
  let aiOk = false
  if (useAI && isAIReady()) {
    const ai = await aiSummarize(caps, noteTitles)
    if (ai && ai.highlights.length > 0) {
      highlights = ai.highlights
      if (ai.overview) overview = ai.overview
      aiOk = true
    }
  }

  const stale = new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  const lines: string[] = [`# ${reportTitle('daily', range)}（最终版）`, '', '## 今日概要', '']
  lines.push(...statsLines(caps, focusSec))
  lines.push('')
  lines.push(overview)
  lines.push('', ...breakdownTable(breakdown))
  lines.push('', '## 重点事项', '')
  for (const h of highlights) lines.push(`- ${h}`)
  const tb = timelineBlock(segments)
  if (tb) lines.push('', '## 活动时间线', '', tb)
  lines.push('', '---', `*由鱼记自动生成${aiOk ? '（AI 总结）' : ''} · 截稿 ${String(deadline).padStart(2, '0')}:00 · ${stale}*`)
  const md = lines.join('\n')
  const title = `${reportTitle('daily', range)}（最终版）`

  if (existing) {
    useReportsStore.getState().updateReport(existing.id, { title, contentMarkdown: md, status: 'final' })
    // 定稿后清理旧记录（保留 3 天）
    try { useCaptureStore.getState().clearOld(3, 2000) } catch { /* ignore */ }
    return existing.id
  }
  const report = useReportsStore.getState().addReport({ type: 'daily', title, contentMarkdown: md, dateRange: range, sources: [], status: 'final' })
  // 定稿后清理旧记录（保留 3 天）
  try { useCaptureStore.getState().clearOld(3, 2000) } catch { /* ignore */ }
  return report.id
}