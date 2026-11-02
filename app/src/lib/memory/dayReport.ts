/**
 * 记忆日报（M7）—— L2 日记忆 → Report 内容转换、草稿刷新与定稿写入。
 *
 * 设计文档：docs/aegis/specs/2026-10-27-auto-record-redesign.md §7（确认门）/ §8.4（日报）
 *
 * 职责边界：
 * - 只消费 useMemoryStore 的 MemoryStoreApi 与 useReportsStore，不写记忆数据本身；
 * - 日报状态仍走 Report.status（draft / final）判据体系 reportUtils.isAutoReport，
 *   与旧截图日报管线（lib/dailyCaptureReport.ts）互斥：记忆可用时由本文件接管，
 *   记忆不可用时 App 回退旧管线；
 * - 草稿（draft）明确标注「待确认」，定稿（final）= 确认记忆 + 生成评语（+ 一键动作）。
 */
import { format } from 'date-fns'
import { getAIProvider, isAIReady } from '@/ai'
import { enqueueAI } from '@/lib/aiQueue'
import { formatModelOutput, logAICall, logAIFailure, truncateForLog } from '@/lib/aiLog'
import type { WorkCategory } from '@/lib/classifier'
import { fmtMinutes } from '@/lib/dailySummary'
import { addDaysToKey, dateKey as resolveDateKey, planDateLabel } from '@/lib/date'
import { autoDayLabel, isAutoReport, reportTitle, todayKey } from '@/pages/reports/reportUtils'
import { useMemoryStore } from '@/store/useMemoryStore'
import { useReportsStore } from '@/store/useReportsStore'
import {
  buildEpisodes,
  buildEpisodesForDay,
  continuedEpisodes,
  episodeTimeLine,
  repeatedWork,
  totalEpisodeMinutes,
} from './episodes'
import type { Report } from '@/types'
import type { DayMemory, Episode, EventBlock, MemoryDistribution, MemoryGap } from '@/types/memory'

/** AI 评语超时（超出回退本地模板） */
const AI_TIMEOUT_MS = 20_000
/** 空白时段最多展示条数 */
const GAP_LIMIT = 8
/** 工作段清单最多展示条数（其余交给时间线） */

/** memory-core 在契约之外追加的运行时方法（按能力探测，缺失即降级） */
interface MemoryStoreExtras {
  initialized?: boolean
  hydrate?: () => Promise<void>
  recomputeProfile?: () => Promise<void>
}

function memoryState(): ReturnType<typeof useMemoryStore.getState> {
  return useMemoryStore.getState()
}

async function ensureMemoryReady(): Promise<void> {
  const s = memoryState() as ReturnType<typeof memoryState> & MemoryStoreExtras
  if (s.settings.enabled && s.initialized === false && typeof s.hydrate === 'function') {
    try {
      await s.hydrate()
    } catch {
      /* 水合失败按无数据处理 */
    }
  }
}

/* ---------------- 基础工具 ---------------- */

/** 本地 HH:MM（与记忆块时间同源，不用 UTC） */
function hhmm(iso: string): string {
  return format(new Date(iso), 'HH:mm')
}

function minutesBetween(startAt: string, endAt: string): number {
  const ms = new Date(endAt).getTime() - new Date(startAt).getTime()
  return Math.max(0, Math.round(ms / 60_000))
}

/** 当天有效块（不含被合并/否决；按开始时间升序） */
export function dayBlocks(day: string): EventBlock[] {
  return Object.values(memoryState().blocks)
    .filter((b) => b.dateKey === day && !b.invalidAt && b.review !== 'rejected')
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
}

export function isDayConfirmed(day: string): boolean {
  const review = memoryState().days[day]?.review
  return review === 'confirmed' || review === 'auto_confirmed'
}

/** 当天待审块数（unreviewed + edited） */
export function pendingBlocksOf(day: string): number {
  return dayBlocks(day).filter((b) => b.review === 'unreviewed' || b.review === 'edited').length
}

function activeSpan(blocks: EventBlock[]): string {
  if (blocks.length === 0) return '—'
  return `${hhmm(blocks[0].startAt)} — ${hhmm(blocks[blocks.length - 1].endAt)}`
}

/** 分类分布：优先 L2 已确认数据，缺失时按 L1 块时长兜底 */
function distributionOf(day: DayMemory | null, blocks: EventBlock[]): MemoryDistribution[] {
  const source: MemoryDistribution[] =
    day && day.distribution.length > 0
      ? day.distribution
      : (() => {
          const map = new Map<WorkCategory, number>()
          for (const b of blocks) {
            map.set(b.category, (map.get(b.category) ?? 0) + minutesBetween(b.startAt, b.endAt))
          }
          return [...map.entries()].map(([category, minutes]) => ({ category, minutes }))
        })()
  return [...source].filter((d) => d.minutes > 0).sort((a, b) => b.minutes - a.minutes)
}

/**
 * 当天工作段（L1.5 派生层，纯本地规则、不落盘）。
 * 把 1–2 分钟的碎块按主题/文件/时间邻近聚成「一件事」；跨天接续需要前一天的工作段作参照，
 * 因此额外读一次昨天的块（只读，不写 store）。
 */
function episodesOf(day: string, blocks: EventBlock[]): Episode[] {
  if (blocks.length === 0) return []
  const prevDate = new Date(`${day}T00:00:00`)
  prevDate.setDate(prevDate.getDate() - 1)
  const prevDay = format(prevDate, 'yyyy-MM-dd')
  const prevBlocks = Object.values(memoryState().blocks).filter(
    (b) => b.dateKey === prevDay && !b.invalidAt && b.review !== 'rejected',
  )
  const prevEpisodes = prevBlocks.length > 0 ? buildEpisodes(prevBlocks) : []
  return buildEpisodesForDay(blocks, day, prevEpisodes)
}

/** 时间线分段：由工作段映射（一个工作段 = 一件事，count = 覆盖的原始记录条数） */
interface ReportSegment {
  start: string
  end: string
  category: WorkCategory
  title: string
  summary: string
  count?: number
}

function segmentsOf(episodes: Episode[], blockById: Map<string, EventBlock>): ReportSegment[] {
  return episodes.map((ep) => {
    let records = 0
    for (const id of ep.blockIds) records += blockById.get(id)?.frameIds.length ?? 0
    return {
      start: hhmm(ep.startAt),
      end: hhmm(ep.endAt),
      category: ep.category,
      title: ep.title,
      summary: ep.summary,
      count: Math.max(1, records || ep.count),
      minutes: ep.minutes,
    }
  })
}

const GAP_REASON_LABEL: Record<MemoryGap['reason'], string> = {
  idle: '空闲',
  paused: '暂停采集',
  sensitive: '敏感跳过',
  'no-data': '无采集数据',
}

function gapLines(gaps: MemoryGap[] | undefined): string[] {
  if (!gaps || gaps.length === 0) return []
  return gaps
    .slice()
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .slice(0, GAP_LIMIT)
    .map((g) => `- ${hhmm(g.startAt)}–${hhmm(g.endAt)} ${GAP_REASON_LABEL[g.reason] ?? '空白'}`)
}

/* ---------------- 内容渲染 ---------------- */

interface RenderContext {
  day: string
  dayMemory: DayMemory | null
  blocks: EventBlock[]
  confirmed: boolean
  /** 已生成评语 → 定稿；否则草稿 */
  comment?: string
}

function dailyHeading(ctx: RenderContext): string {
  return reportTitle('daily', { start: ctx.day, end: ctx.day })
}

function renderBody(ctx: RenderContext): string {
  const { day, dayMemory, blocks, confirmed, comment } = ctx
  const dist = distributionOf(dayMemory, blocks)
  const episodes = episodesOf(day, blocks)
  const blockById = new Map(blocks.map((b) => [b.id, b]))
  const segments = segmentsOf(episodes, blockById)
  // 「最长连续专注」沿用 L2 口径（块间隔 ≥5min 才中断，累加块时长而不是钟表跨度），不虚增
  const focus = dayMemory?.focusMinutes ?? 0
  const focusLine = focus > 0 ? fmtMinutes(focus) : '—'
  // 「累计投入」= 工作段内实际工作分钟数之和，反映今天真正干了多久
  const invested =
    totalEpisodeMinutes(episodes) ||
    blocks.reduce((sum, b) => sum + minutesBetween(b.startAt, b.endAt), 0)
  const insists = repeatedWork(episodes)
  // 重复投入次数 = 同一件事被拆成多段做的额外次数（回看/返工/被打断的证据）
  const repeatCount = insists.reduce((sum, g) => sum + (g.count - 1), 0)

  const lines: string[] = []
  // 标题：草稿 / 最终版（沿用旧管线文案形态，ArchiveView 与列表卡一致）
  lines.push(`# ${dailyHeading(ctx)}${comment ? '（最终版）' : '（草稿）'}`)
  lines.push('')

  if (!confirmed) {
    const pendingCount = blocks.filter((b) => b.review === 'unreviewed' || b.review === 'edited').length
    lines.push(
      `> 记忆待确认：以下内容由鱼记在${planDateLabel(day)}自动整理，尚有 ${pendingCount} 块未确认，确认后日报会更新为已确认版本。`,
    )
    lines.push('')
  } else if (!comment) {
    lines.push('> 记忆已确认，等待生成定稿评语。')
    lines.push('')
  }

  // 概览：记录条数 / 专注时长 / 活跃时段 / 任务切换（栏名兼容旧管线解析）
  lines.push(`## ${confirmed ? '今日概要' : '概要'}`)
  lines.push(`- **记录条数**：${blocks.length}`)
  lines.push(`- **工作段**：${episodes.length} 段（同类碎块已合并）`)
  lines.push(`- **最长连续专注**：${focusLine}`)
  if (invested > 0) lines.push(`- **累计投入**：${fmtMinutes(invested)}`)
  lines.push(`- **活跃时段**：${activeSpan(blocks)}`)
  if (repeatCount > 0) lines.push(`- **重复投入**：${insists.length} 件事分多次做（回看 ${repeatCount} 次）`)
  if (dayMemory?.confirmMode === 'auto_n') lines.push('- **确认方式**：连续多日未确认，已降级为自动确认记忆')
  lines.push('')
  if (dayMemory?.overview) {
    lines.push(dayMemory.overview)
    lines.push('')
  }

  // 定稿评语（仅最终版）
  if (comment) {
    lines.push('## 今日评语')
    lines.push(comment)
    lines.push('')
  }

  // 工作段清单：把碎块聚成「今天做了哪几件事」，人读的一层
  // 重复投入：同一件事一天里反复开合，是「被打断」还是「持续推进」的证据
  const repeats = repeatedWork(episodes).slice(0, 6)
  if (repeats.length > 0) {
    lines.push('## 重复投入')
    for (const g of repeats) {
      const spans = g.episodes.slice(0, 4).map((e) => episodeTimeLine(e)).join('、')
      const suffix = g.episodes.length > 4 ? ' 等' : ''
      lines.push(`- 「${g.topic}」分 ${g.count} 段、共 ${g.minutes}min：${spans}${suffix}`)
    }
    lines.push('')
  }

  // 跨天延续：昨天没做完的事今天接着做，是个人数字记忆里最值得保留的线索
  const carried = continuedEpisodes(episodes).slice(0, 5)
  if (carried.length > 0) {
    lines.push('## 延续线索')
    for (const ep of carried) {
      if (!ep.continuedFrom) continue
      lines.push(
        `- ${episodeTimeLine(ep)}「${ep.title}」接着 ${ep.continuedFrom.dateKey} 的「${ep.continuedFrom.title}」继续`,
      )
    }
    lines.push('')
  }

  // 分类分布（两列表，兼容 reportUtils.parseAutoDaily 的解析口径：第二列为整数）
  lines.push('## 分类分布')
  lines.push('| 分类 | 条数 |')
  lines.push('| --- | --- |')
  if (dist.length === 0) {
    lines.push('| 其他 | 0 |')
  } else {
    for (const d of dist) lines.push(`| ${d.category} | ${d.minutes} |`)
  }
  lines.push('')

  // 亮点（已确认 L2 才有）
  if (confirmed && dayMemory && dayMemory.highlights.length > 0) {
    lines.push('## 重点事项')
    for (const h of dayMemory.highlights) lines.push(`- ${h}`)
    lines.push('')
  }

  // 时间线分段
  lines.push('## 活动时间线')
  lines.push('```timeline')
  lines.push(JSON.stringify(segments))
  lines.push('```')
  lines.push('')

  // 空白时段（隐私保留：只写区间与原因，不写内容）
  const gaps = gapLines(dayMemory?.gaps)
  if (gaps.length > 0) {
    lines.push('## 空白时段')
    for (const line of gaps) lines.push(line)
    lines.push('')
  }

  lines.push('---')
  if (comment) {
    const t = format(new Date(), 'HH:mm')
    lines.push(
      `*由鱼记记忆整理（已确认${dayMemory?.aiModel ? ` · ${dayMemory.aiModel}` : ''}）· ${t} 定稿 · 每个事件块均可回溯到时间线证据*`,
    )
  } else if (confirmed) {
    lines.push('*草稿 · 记忆已确认，生成评语后定稿*')
  } else {
    const pendingCount = blocks.filter((b) => b.review === 'unreviewed' || b.review === 'edited').length
    lines.push(`*草稿 · 记忆待确认（${pendingCount} 块）· 确认后自动更新为已确认版本*`)
  }
  return `${lines.join('\n')}\n`
}

/**
 * 构造某天的日报对象（不落库）。标题/正文随确认状态变化：
 * - 日记忆未确认 → 草稿，正文顶部标注「记忆待确认」；
 * - 已确认但未生成评语 → 草稿，正文用 L2 概览/亮点/时间线；
 * - 评语在 finalizeDayReport 内生成 → 最终版。
 */
export function buildDayReport(day: string, dayMemory: DayMemory | null, blocks: EventBlock[]): Report {
  const confirmed = dayMemory ? dayMemory.review === 'confirmed' || dayMemory.review === 'auto_confirmed' : false
  const ctx: RenderContext = { day, dayMemory, blocks, confirmed }
  const now = new Date().toISOString()
  return {
    id: `day-${day}`,
    type: 'daily',
    title: `${dailyHeading(ctx)}（草稿）`,
    contentMarkdown: renderBody(ctx),
    dateRange: { start: day, end: day },
    createdAt: now,
    sources: [],
    status: 'draft',
  }
}

function buildFinalReport(day: string, dayMemory: DayMemory | null, blocks: EventBlock[], comment: string): Report {
  const ctx: RenderContext = { day, dayMemory, blocks, confirmed: true, comment }
  const now = new Date().toISOString()
  return {
    id: `day-${day}`,
    type: 'daily',
    title: `${dailyHeading(ctx)}（最终版）`,
    contentMarkdown: renderBody(ctx),
    dateRange: { start: day, end: day },
    createdAt: now,
    sources: [],
    status: 'final',
  }
}

/* ---------------- 存储读写 ---------------- */

function findDayReport(day: string): Report | undefined {
  return useReportsStore
    .getState()
    .reports.find((r) => r.type === 'daily' && r.dateRange.start === day && isAutoReport(r))
}

function writeReport(day: string, report: Report): string {
  const reports = useReportsStore.getState()
  const existing = findDayReport(day)
  if (existing) {
    reports.updateReport(existing.id, {
      title: report.title,
      contentMarkdown: report.contentMarkdown,
      sources: [],
      status: report.status,
      dateRange: report.dateRange,
    })
    return existing.id
  }
  return reports.addReport({
    type: 'daily',
    title: report.title,
    contentMarkdown: report.contentMarkdown,
    dateRange: report.dateRange,
    sources: [],
    status: report.status,
  }).id
}

/* ---------------- AI 评语 ---------------- */

const COMMENT_SYSTEM = `你是鱼记的日报评语助手。根据用户已确认的当日记忆，写一段 80–140 字的中文评语。
要求：
1. 必须引用具体事件块（时间 + 做了什么），不能只写空泛评价；
2. 用第二人称「你」；
3. 不编造未提供的信息，不评价人格；
4. 只输出评语正文，不要标题、不要列表、不要 markdown 围栏。`

function commentInputText(day: string, dayMemory: DayMemory | null, blocks: EventBlock[]): string {
  const lines: string[] = []
  lines.push(`日期：${autoDayLabel(day)}`)
  if (dayMemory?.overview) lines.push(`概览：${dayMemory.overview}`)
  if (dayMemory && dayMemory.highlights.length > 0) lines.push(`亮点：${dayMemory.highlights.join('；')}`)

  // 有工作段时喂工作段（一件事一行），比逐块流水更能让评语说中「做了什么」
  const episodes = episodesOf(day, blocks)
  if (episodes.length > 0) {
    lines.push(`工作段（同类碎块已合并，共 ${episodes.length} 段）：`)
    for (const ep of episodes) {
      lines.push(`- ${episodeTimeLine(ep)} [${ep.category}] ${ep.title}：${ep.summary}（${ep.minutes}min）`)
    }
    const repeats = repeatedWork(episodes).slice(0, 3)
    if (repeats.length > 0) {
      lines.push(`重复投入：${repeats.map((g) => `${g.topic} ${g.count} 段 / ${g.minutes}min`).join('；')}`)
    }
    const carried = continuedEpisodes(episodes)
      .filter((ep) => ep.continuedFrom)
      .slice(0, 3)
    if (carried.length > 0) {
      lines.push(`跨天延续：${carried.map((ep) => `${ep.title}（接着 ${ep.continuedFrom?.dateKey}）`).join('；')}`)
    }
  } else {
    lines.push('事件块：')
    for (const b of blocks) {
      lines.push(`- ${hhmm(b.startAt)}–${hhmm(b.endAt)} [${b.category}] ${b.title}：${b.summary}`)
    }
  }

  const focus = dayMemory?.focusMinutes ?? 0
  const invested = episodes.length > 0
    ? totalEpisodeMinutes(episodes)
    : blocks.reduce((sum, b) => sum + minutesBetween(b.startAt, b.endAt), 0)
  lines.push(`最长连续专注：${focus} 分钟；累计投入：${invested} 分钟；工作段：${episodes.length} 段`)
  return lines.join('\n')
}

async function aiComment(day: string, dayMemory: DayMemory | null, blocks: EventBlock[]): Promise<string> {
  if (!isAIReady()) return ''
  const provider = getAIProvider()
  const inputText = commentInputText(day, dayMemory, blocks)
  // 「AI 交互记录」：记忆日报定稿评语是一次大模型交互；超时/失败也记录（调用方仍按原语义回退本地评语）
  const logInput = truncateForLog(inputText, 1500)
  const logMeta = { source: 'memory-day-report', kind: 'day-comment' }
  const startedAt = Date.now()
  try {
    const promise = enqueueAI(() =>
      provider.chat([
        { role: 'system', content: COMMENT_SYSTEM },
        { role: 'user', content: inputText },
      ]),
    )
    const text = await Promise.race([
      promise,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('AI 评语超时')), AI_TIMEOUT_MS)),
    ])
    logAICall({
      category: 'daily_report',
      input: logInput,
      output: formatModelOutput(String(text)),
      metadata: logMeta,
      durationMs: Date.now() - startedAt,
    })
    const clean = String(text)
      .replace(/^```[a-z]*\n?/i, '')
      .replace(/```$/, '')
      .trim()
    return clean.length > 0 && clean.length <= 400 ? clean : ''
  } catch (err) {
    logAIFailure('daily_report', logInput, err, logMeta, Date.now() - startedAt)
    throw err
  }
}

/** 本地评语兜底：引用首末工作段，绝不空泛。 */
function localComment(day: string, dayMemory: DayMemory | null, blocks: EventBlock[]): string {
  const episodes = episodesOf(day, blocks)
  if (episodes.length === 0) return `今天（${planDateLabel(day)}）没有可用的记忆块。`
  const first = episodes[0]
  const last = episodes[episodes.length - 1]
  const top = distributionOf(dayMemory, blocks)[0]
  const highlight = dayMemory?.highlights[0]
  const repeat = repeatedWork(episodes)[0]
  const parts: string[] = [`今天你从 ${hhmm(first.startAt)} 的「${first.title}」开始`]
  if (top) parts.push(`在${top.category}上投入最多（约 ${fmtMinutes(top.minutes)}）`)
  if (repeat) parts.push(`「${repeat.topic}」分 ${repeat.count} 段推进（共 ${repeat.minutes}min）`)
  parts.push(`到 ${hhmm(last.endAt)} 的「${last.title}」收尾`)
  if (highlight) parts.push(`值得记住的是：${highlight.replace(/[。；]$/, '')}`)
  return `${parts.join('，')}。`
}

/* ---------------- 对外动作 ---------------- */

export interface RefreshResult {
  reportId: string | null
  /** 记忆是否接管日报（false 时调用方回退旧截图管线） */
  handled: boolean
}

/**
 * 刷新某天日报草稿（每 10 分钟调度 / 确认后 / 手动刷新调用）。
 * 记忆未启用或当天无有效块时返回 handled=false，由调用方回退旧管线。
 * 已定稿（final）的日报不会被覆盖。
 */
export async function refreshDayDraft(day: string = todayKey()): Promise<RefreshResult> {
  await ensureMemoryReady()
  const store = memoryState()
  if (!store.settings.enabled) return { reportId: null, handled: false }
  const blocks = dayBlocks(day)
  if (blocks.length === 0) return { reportId: null, handled: false }
  const existing = findDayReport(day)
  if (existing?.status === 'final') return { reportId: existing.id, handled: true }
  const report = buildDayReport(day, store.days[day] ?? null, blocks)
  return { reportId: writeReport(day, report), handled: true }
}

export interface FinalizeResult {
  reportId: string | null
  aiOk: boolean
  /** 未确认时返回待确认块数（调用方据此决定是否保持草稿） */
  pendingBlocks: number
}

/**
 * 定稿：确认当日记忆（confirm=true 时）+ 生成评语 → status='final'。
 * 记忆未启用 / 当天无块 → reportId=null, pendingBlocks=0，调用方可回退旧管线；
 * 记忆存在但用户未确认 → reportId=null, pendingBlocks>0，保持草稿（绝不代用户确认）。
 */
export async function finalizeDayReport(
  day: string = todayKey(),
  opts: { useAI?: boolean; confirm?: boolean } = {},
): Promise<FinalizeResult> {
  const { useAI = true, confirm = false } = opts
  await ensureMemoryReady()
  const store = memoryState()
  if (!store.settings.enabled) return { reportId: null, aiOk: false, pendingBlocks: 0 }
  const blocks = dayBlocks(day)
  if (blocks.length === 0) return { reportId: null, aiOk: false, pendingBlocks: 0 }

  let dayMemory = store.days[day] ?? null
  const pending = blocks.filter((b) => b.review === 'unreviewed' || b.review === 'edited').length
  if (!dayMemory || dayMemory.review === 'pending') {
    if (!confirm) return { reportId: null, aiOk: false, pendingBlocks: pending }
    await store.confirmDay(day, 'user')
    dayMemory = memoryState().days[day] ?? dayMemory
  }

  let comment = ''
  let aiOk = false
  if (useAI) {
    try {
      comment = await aiComment(day, dayMemory, blocks)
      aiOk = comment.length > 0
    } catch {
      aiOk = false
    }
  }
  if (!comment) comment = localComment(day, dayMemory, blocks)

  const report = buildFinalReport(day, dayMemory, blocks, comment)
  const reportId = writeReport(day, report)
  try {
    await memoryState().refreshStats()
  } catch {
    /* 统计刷新失败不影响定稿 */
  }
  return { reportId, aiOk, pendingBlocks: 0 }
}

export interface ApproveAllResult {
  approved: number
  reportId: string | null
  handled: boolean
}

/**
 * 一键全收：把当天所有待审块标为 approved + 确认日记忆 + 刷新日报草稿。
 * 用于 MemoryPage 顶部状态条与日报顶部待确认条。
 */
export async function approveAllToday(day: string = todayKey()): Promise<ApproveAllResult> {
  await ensureMemoryReady()
  const store = memoryState()
  if (!store.settings.enabled) return { approved: 0, reportId: null, handled: false }

  const targets = dayBlocks(day).filter((b) => b.review === 'unreviewed' || b.review === 'edited')
  let approved = 0
  for (const b of targets) {
    try {
      await store.approveBlock(b.id)
      approved++
    } catch {
      /* 单块失败继续，最后统一确认 */
    }
  }
  // L2 草稿尚未生成时先同步一次，否则 confirmDay 无内容可确认
  if (!memoryState().days[day]) {
    try {
      await store.syncNow()
    } catch {
      /* 同步失败保留待确认态 */
    }
  }
  try {
    if (memoryState().days[day]) await memoryState().confirmDay(day, 'bulk')
  } catch {
    /* 未确认时保留草稿，调用方提示重试 */
  }
  const { reportId } = await refreshDayDraft(day)
  return { approved, reportId, handled: true }
}

/** 确认某日并刷新日报草稿（记忆页日头「确认本日」） */
export async function confirmDayWithReport(day: string, mode: 'user' | 'bulk' = 'user'): Promise<string | null> {
  await memoryState().confirmDay(day, mode)
  const { reportId } = await refreshDayDraft(day)
  return reportId
}

/** 重算画像（设置页「重算画像」/ 画像页空态）：优先走 memory-core 的 recomputeProfile */
export async function recomputeProfileSafe(): Promise<boolean> {
  const store = memoryState() as ReturnType<typeof memoryState> & MemoryStoreExtras
  if (typeof store.recomputeProfile === 'function') {
    try {
      await store.recomputeProfile()
      return true
    } catch {
      return false
    }
  }
  try {
    await memoryState().syncNow({ force: true })
    return true
  } catch {
    return false
  }
}

/**
 * 启动 / 打开日报页时对齐历史草稿：
 * - 已自动确认（auto_confirmed）的旧草稿 → 本地评语直接定稿（不代用户确认、不耗 AI 预算）；
 * - 已确认的旧草稿 → 用 L2 内容刷新（保留草稿，等用户定稿）。
 */
export async function reconcileDayReports(daysBack = 7): Promise<number> {
  await ensureMemoryReady()
  const store = memoryState()
  if (!store.settings.enabled) return 0
  const today = todayKey()
  const earliest = addDaysToKey(today, -daysBack)
  const drafts = useReportsStore
    .getState()
    .reports.filter((r) => r.type === 'daily' && r.status === 'draft' && isAutoReport(r))
    .filter((r) => r.dateRange.start >= earliest)
  let touched = 0
  for (const r of drafts) {
    const day = r.dateRange.start
    if (day >= today) continue
    const dayMemory = store.days[day]
    if (!dayMemory) continue
    if (dayMemory.review === 'auto_confirmed') {
      try {
        await finalizeDayReport(day, { useAI: false })
        touched++
      } catch {
        /* 单日失败跳过 */
      }
    } else if (dayMemory.review === 'confirmed') {
      try {
        await refreshDayDraft(day)
        touched++
      } catch {
        /* 单日失败跳过 */
      }
    }
  }
  return touched
}

/** 供 UI 直接使用的「今天」日期键（统一口径） */
export const memoryToday = (): string => resolveDateKey()
