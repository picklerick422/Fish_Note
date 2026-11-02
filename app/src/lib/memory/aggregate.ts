/**
 * L0 帧卡 → L1 事件块 → L2 日记忆 → L4 画像 的纯函数聚合层（交付 D）。
 *
 * 设计原则：
 * - 纯同步、可重放：同样的帧卡输入永远得到同样的块/日记忆（id 由起始时间派生，
 *   便于增量同步与幂等写入；AI 只做「改写文案」，不决定结构）；
 * - 一切 AI 都是可选的：AI 不可用/输出不合法就回退本地模板，记录链路不阻塞；
 * - 只描述事实，不输出评价（画像事实尤其：每条必须带 ≥2 条证据、含数字/时间）。
 *
 * 调用关系：
 *   buildEventBlocks(frames)                  → L1 模板块（同步，store 在 syncNow 里调）
 *   refineBlocksWithAI(ai, blocks, frames)    → 用段级 AI 改写标题/摘要（可选，失败保持模板）
 *   buildDayMemory(dateKey, blocks, frames)   → L2 草稿（同步）
 *   buildDayMemoryWithAI(ai, ...)             → L2 草稿 + AI 概述（失败回退模板）
 *   recomputeProfile(days, blocks, prev)      → L4 候选画像（facts 进 pendingDiff，等用户确认）
 */
import { truncateTag } from './tag'
import { THREAD_SCHEMA } from './threads'
import { addDaysToKey, dateKey } from '@/lib/date'
import type { AISettings } from '@/types'
import type { WorkCategory } from '@/lib/classifier'
import type {
  DayMemory,
  DayReview,
  EventBlock,
  EventOutput,
  EventOutputType,
  FrameActivity,
  FrameAnalysis,
  L0Frame,
  MemoryDistribution,
  MemoryGap,
  MemoryGapReason,
  MemoryProfile,
  ProfileDiff,
  ProfileFact,
  ProfileFactKind,
  ProjectThread,
  RhythmBaseline,
} from '@/types/memory'
import { DAY_SUMMARY_PROMPT_VERSION } from '@/ai/memoryPrompts'
import {
  BLOCK_SUMMARY_MAX,
  BLOCK_TITLE_MAX,
  requestDaySummary,
  requestProfileFacts,
  requestSegmentDraft,
  truncateText,
} from '@/lib/memory/ai'
import type { ProfileFactDraft } from '@/lib/memory/ai'
import { isMemoryAIUsable } from '@/lib/memory/config'
import { shortHash } from '@/lib/memory/hash'
import type { MemoryResultRow } from '@/lib/shellMemory'

/* ============================== 常量 ============================== */

/** 空闲 ≥5min 断开事件块 */
const IDLE_BREAK_MS = 5 * 60_000
/** 单块最长 15min，超出即切窗口（避免「上午一整个块」这种粒度） */
const BLOCK_WINDOW_MS = 15 * 60_000
/** 每轮同步最多调用多少次段级 AI（成本闸门；超出的块保留模板文案） */
export const MAX_AI_SEGMENT_CALLS_PER_SYNC = 6
/** 日记忆最多保留多少条时间缺口（防极端数据把 L2 撑爆） */
const MAX_DAY_GAPS = 60

/** 活动类型 → 中文短语（本地模板拼标题用） */
const ACTIVITY_LABEL: Record<FrameActivity, string> = {
  coding: '写代码',
  writing: '写文档',
  reading: '阅读资料',
  meeting: '会议',
  communication: '沟通',
  design: '做设计',
  research: '调研',
  browsing: '浏览资料',
  media: '看媒体',
  idle: '空闲',
  other: '其他活动',
}

/** 文件后缀 → 产物类型 */
const FILE_OUTPUT_TYPE: Record<string, EventOutputType> = {
  ts: 'code',
  tsx: 'code',
  js: 'code',
  jsx: 'code',
  py: 'code',
  java: 'code',
  kt: 'code',
  ets: 'code',
  go: 'code',
  rs: 'code',
  json: 'code',
  yaml: 'code',
  md: 'doc',
  txt: 'doc',
  doc: 'doc',
  docx: 'doc',
  pdf: 'doc',
  ppt: 'doc',
  pptx: 'doc',
  png: 'design',
  jpg: 'design',
  jpeg: 'design',
  svg: 'design',
  fig: 'design',
  sketch: 'design',
  xlsx: 'data',
  xls: 'data',
  csv: 'data',
  sql: 'data',
  msg: 'message',
}

type AnalyzedFrame = L0Frame & { frame: FrameAnalysis }

/* ============================== 小工具 ============================== */

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** ISO → 本地紧凑时间戳（yyyyMMdd'T'HHmm），用于派生稳定的块 id */
export function compactStamp(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '19700101T0000'
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}T${pad2(d.getHours())}${pad2(d.getMinutes())}`
}

/** 事件块 id：由起始时刻派生（同一段画面重复聚合得到的 id 不变，便于幂等） */
export function blockIdFor(startAt: string): string {
  return `e_${compactStamp(startAt)}`
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function dayKeyOf(iso: string): string {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso.slice(0, 10) : dateKey(d)
}

function byStart(a: EventBlock, b: EventBlock): number {
  return a.startAt.localeCompare(b.startAt)
}

function byTs(a: L0Frame, b: L0Frame): number {
  return a.ts.localeCompare(b.ts)
}

function daysBetween(aKey: string, bKey: string): number {
  const a = Date.parse(`${aKey}T00:00:00`)
  const b = Date.parse(`${bKey}T00:00:00`)
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 0
  return Math.round((b - a) / 86_400_000)
}

/** 事件块时长（分钟，向上取整至少 1） */
export function blockMinutes(block: EventBlock): number {
  const start = Date.parse(block.startAt)
  const end = Date.parse(block.endAt)
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 1
  return Math.max(1, Math.round((end - start) / 60_000))
}

/** 有效块（未被合并/否决/无效化的历史版本） */
export function isBlockActive(block: EventBlock): boolean {
  return !block.invalidAt && block.review !== 'rejected'
}

/** 从 block map 里挑某天的有效块 */
export function blocksOfDay(blocks: Record<string, EventBlock>, dateKeyValue: string): EventBlock[] {
  return Object.values(blocks)
    .filter((b) => b.dateKey === dateKeyValue && isBlockActive(b))
    .sort(byStart)
}

/* ============================== 结果合并 ============================== */

/**
 * 把原生 results 队列补回帧卡：帧卡还没分析、但 results 里已有结果的，就地补上。
 * 已经 analyzed 的帧保持原样（避免队列重放导致状态抖动）。
 */
export function mergeResultsIntoFrames(frames: L0Frame[], results: MemoryResultRow[]): L0Frame[] {
  if (results.length === 0) return frames
  const byFrameId = new Map<string, MemoryResultRow>()
  for (const r of results) {
    if (r && typeof r.frameId === 'string') byFrameId.set(r.frameId, r)
  }
  return frames.map((f) => {
    const r = byFrameId.get(f.id)
    if (!r) return f
    if (f.state === 'analyzed' && f.frame) return f
    const analysis = r.analysis ?? f.frame
    const state = r.state ?? (analysis ? 'analyzed' : 'failed')
    const skipReason =
      state === 'skipped'
        ? analysis?.sensitivity && analysis.sensitivity !== 'none'
          ? analysis.sensitivity
          : f.skipReason ?? 'private'
        : f.skipReason ?? null
    return {
      ...f,
      frame: analysis,
      model: r.model ?? f.model,
      state,
      skipReason,
      err: r.err ?? f.err ?? null,
    }
  })
}

/** 追加式版本文件 → 当前有效块（同 id 取 validFrom 最新的一条，invalidAt 的不返回） */
export function normalizeBlockVersions(records: EventBlock[]): EventBlock[] {
  const latest = new Map<string, EventBlock>()
  for (const rec of records) {
    if (!rec || typeof rec.id !== 'string') continue
    const prev = latest.get(rec.id)
    if (!prev) {
      latest.set(rec.id, rec)
      continue
    }
    const prevT = Date.parse(prev.validFrom) || 0
    const curT = Date.parse(rec.validFrom) || 0
    // 文件顺序在前的旧记录不覆盖新记录；同 validFrom 时后写（带 invalidAt）胜出
    if (curT >= prevT) latest.set(rec.id, rec)
  }
  return [...latest.values()].filter((b) => !b.invalidAt && b.review !== 'rejected').sort(byStart)
}

/* ============================== L1：帧卡 → 事件块 ============================== */

/** 连续帧分组：activity 切换 / category 变化 / 空闲 ≥5min / 跨 15min 窗口 / 边界帧 都断开 */
function groupFrames(frames: AnalyzedFrame[]): AnalyzedFrame[][] {
  const groups: AnalyzedFrame[][] = []
  let cur: AnalyzedFrame[] | null = null
  for (const f of frames) {
    if (!cur) {
      cur = [f]
      groups.push(cur)
      continue
    }
    const prev = cur[cur.length - 1]
    const start = cur[0]
    const gapMs = Date.parse(f.ts) - Date.parse(prev.ts)
    const spanMs = Date.parse(f.ts) - Date.parse(start.ts)
    const broke =
      f.kind === 'boundary' ||
      gapMs >= IDLE_BREAK_MS ||
      f.frame.activity !== prev.frame.activity ||
      f.frame.category !== prev.frame.category ||
      spanMs >= BLOCK_WINDOW_MS
    if (broke) {
      cur = [f]
      groups.push(cur)
    } else {
      cur.push(f)
    }
  }
  return groups
}

function dominantCategory(analyses: FrameAnalysis[]): WorkCategory {
  const counts = new Map<WorkCategory, number>()
  for (const a of analyses) counts.set(a.category, (counts.get(a.category) ?? 0) + 1)
  let best: WorkCategory = analyses[0]?.category ?? '其他'
  let bestCount = -1
  for (const [cat, n] of counts) {
    if (n > bestCount) {
      best = cat
      bestCount = n
    }
  }
  return best
}

function pickTitle(analyses: FrameAnalysis[]): string {
  const counts = new Map<string, number>()
  for (const a of analyses) {
    const t = a.title.trim()
    if (!t) continue
    counts.set(t, (counts.get(t) ?? 0) + 1)
  }
  let best = ''
  let bestCount = 0
  for (const [t, n] of counts) {
    if (n > bestCount || (n === bestCount && t.length > best.length)) {
      best = t
      bestCount = n
    }
  }
  if (best) return truncateText(best, BLOCK_TITLE_MAX)
  // 标题全空（识别不出）：用「活动 + 分类」拼一个可指认的短语，绝不编造内容
  const a = analyses[0]
  return truncateText(`${ACTIVITY_LABEL[a.activity]}（${a.category}）`, BLOCK_TITLE_MAX)
}

function pickSummary(analyses: FrameAnalysis[], title: string): string {
  const details: string[] = []
  for (const a of analyses) {
    const d = a.detail.trim()
    if (!d || d === title || details.includes(d)) continue
    details.push(d)
    if (details.length >= 3) break
  }
  if (details.length > 0) return truncateText(details.join('；'), BLOCK_SUMMARY_MAX)
  const titles: string[] = []
  for (const a of analyses) {
    const t = a.title.trim()
    if (t && !titles.includes(t)) titles.push(t)
    if (titles.length >= 2) break
  }
  return truncateText(`记录到 ${analyses.length} 个画面：${titles.length > 0 ? titles.join('、') : title}`, BLOCK_SUMMARY_MAX)
}

function pickTags(analyses: FrameAnalysis[]): string[] {
  const tags: string[] = []
  for (const a of analyses) {
    for (const e of a.entities) {
      // 标签走专用截断（24 码点 + 词边界回退）；这里原来硬切 12，英文项目名必被切半
      const t = truncateTag(e)
      if (t && !tags.includes(t)) tags.push(t)
      if (tags.length >= 4) return tags
    }
  }
  return tags
}

function pickKeyActions(analyses: FrameAnalysis[], title: string): string[] {
  const actions: string[] = []
  if (title) actions.push(truncateText(title, BLOCK_TITLE_MAX))
  for (const a of analyses) {
    const t = truncateText(a.title, BLOCK_TITLE_MAX)
    if (t && !actions.includes(t)) actions.push(t)
    if (actions.length >= 5) break
  }
  return actions
}

function pickOutputs(analyses: FrameAnalysis[]): EventOutput[] {
  const outputs: EventOutput[] = []
  for (const a of analyses) {
    for (const e of a.entities) {
      const name = truncateText(e, 24)
      if (!name || outputs.some((o) => o.name === name)) continue
      const dot = name.lastIndexOf('.')
      if (dot <= 0 || dot === name.length - 1) continue
      const ext = name.slice(dot + 1).toLowerCase()
      const type = FILE_OUTPUT_TYPE[ext]
      if (!type) continue
      outputs.push({ type, name })
      if (outputs.length >= 3) return outputs
    }
  }
  return outputs
}

/** 由一个连续帧组生成事件块（模板文案；AI 改写见 refineBlocksWithAI） */
function makeBlock(group: AnalyzedFrame[], next?: AnalyzedFrame[]): EventBlock {
  const first = group[0]
  const last = group[group.length - 1]
  const startAt = first.ts
  const intervalMs = Math.max(30, last.intervalSec || 60) * 1000
  let endMs = Date.parse(last.ts) + intervalMs
  if (next && next.length > 0) {
    const nextStart = Date.parse(next[0].ts)
    if (Number.isFinite(nextStart) && endMs > nextStart) endMs = nextStart
  }
  if (!Number.isFinite(endMs) || endMs <= Date.parse(last.ts)) endMs = Date.parse(last.ts) + 60_000
  const endAt = new Date(endMs).toISOString()

  const analyses = group.map((f) => f.frame)
  const title = pickTitle(analyses)
  const confidence = round2(
    analyses.reduce((sum, a) => sum + (Number.isFinite(a.confidence) ? a.confidence : 0.5), 0) /
      Math.max(1, analyses.length),
  )
  return {
    id: blockIdFor(startAt),
    dateKey: dayKeyOf(startAt),
    startAt,
    endAt,
    title,
    summary: pickSummary(analyses, title),
    category: dominantCategory(analyses),
    tags: pickTags(analyses),
    keyActions: pickKeyActions(analyses, title),
    outputs: pickOutputs(analyses),
    frameIds: group.map((f) => f.id),
    confidence,
    review: 'unreviewed',
    source: 'auto',
    validFrom: endAt,
  }
}

/**
 * L0 帧卡 → L1 事件块（同步、纯模板）。
 * 跳过空闲帧与未分析/敏感帧；块 id 由起始时刻派生，重复聚合幂等。
 */
export function buildEventBlocks(frames: L0Frame[]): EventBlock[] {
  const usable: AnalyzedFrame[] = frames
    .filter((f): f is AnalyzedFrame => !!f && f.state === 'analyzed' && !!f.frame)
    .filter((f) => f.frame.activity !== 'idle')
    .sort(byTs)
  const groups = groupFrames(usable)
  const blocks: EventBlock[] = []
  const usedIds = new Set<string>()
  groups.forEach((group, i) => {
    const block = makeBlock(group, groups[i + 1])
    // 同一分钟两组（理论上不会，但边界帧可能造成）→ 追加序号，保证 id 唯一
    if (usedIds.has(block.id)) {
      let n = 2
      while (usedIds.has(`${block.id}_${n}`)) n++
      block.id = `${block.id}_${n}`
    }
    usedIds.add(block.id)
    blocks.push(block)
  })
  return blocks
}

function mergeTags(first: string[], second: string[]): string[] {
  const out: string[] = []
  for (const t of [...first, ...second]) {
    const v = truncateTag(t)
    if (v && !out.includes(v)) out.push(v)
    if (out.length >= 4) break
  }
  return out
}

/**
 * 用段级 AI 改写块文案（可选步骤）。
 * 只改写「内容字段」，结构字段（id/时间/frameIds/状态）一律保留；
 * AI 不可用/不合法就保持模板文案；单轮调用次数有上限（成本闸门）。
 *
 * v2：逐块调用时带上「前序块」= 同一批 blocks 里当前块之前最近的 3 个块（按 startAt 升序），
 * 段级 AI 据此判断「是不是上一件事的延续」并逐字复用 topic；结果里的 topic/continued
 * 一并写进块（hashBlock 走 JSON.stringify，新字段进 hash 是预期的）。
 */
export async function refineBlocksWithAI(
  ai: AISettings,
  blocks: EventBlock[],
  frames: L0Frame[],
  maxCalls = MAX_AI_SEGMENT_CALLS_PER_SYNC,
): Promise<EventBlock[]> {
  if (!isMemoryAIUsable(ai) || blocks.length === 0 || maxCalls <= 0) return blocks
  const frameById = new Map(frames.map((f) => [f.id, f]))
  // 前序块上下文只给最近 3 个（再多对「上一件事是什么」几乎无增益，只烧 token）
  const PREV_CONTEXT_LIMIT = 3
  // blocks 的输入顺序不保证按时间排（调用方多来自 buildEventBlocks，但这里不假设）：
  // 另排一份按 startAt 升序的用于取前序；输出仍保持输入顺序，不改变既有行为。
  const orderedBlocks = [...blocks].sort(byStart)
  const orderedIndex = new Map(orderedBlocks.map((b, i) => [b.id, i]))
  // 已改写的块按 id 暂存：让后一块看到前一块刚拿到的 topic，形成「同一件事沿链复用」
  const refinedById = new Map<string, EventBlock>()
  const out: EventBlock[] = []
  let calls = 0
  for (const block of blocks) {
    const orderedAt = orderedIndex.get(block.id) ?? -1
    const prevBlocks: EventBlock[] =
      orderedAt > 0
        ? orderedBlocks
            .slice(Math.max(0, orderedAt - PREV_CONTEXT_LIMIT), orderedAt)
            .map((b) => refinedById.get(b.id) ?? b)
        : []
    if (calls >= maxCalls || block.frameIds.length < 2) {
      out.push(block)
      continue
    }
    const group: L0Frame[] = []
    for (const id of block.frameIds) {
      const f = frameById.get(id)
      if (f) group.push(f)
    }
    if (group.length === 0) {
      out.push(block)
      continue
    }
    calls++
    const draft = await requestSegmentDraft(ai, group, prevBlocks)
    if (!draft) {
      out.push(block)
      continue
    }
    const refined: EventBlock = {
      ...block,
      title: draft.title,
      summary: draft.summary || block.summary,
      category: draft.category,
      tags: mergeTags(draft.tags, block.tags),
      keyActions: draft.keyActions.length > 0 ? draft.keyActions : block.keyActions,
      outputs: draft.outputs.length > 0 ? draft.outputs : block.outputs,
      // topic 为空（模型没给）时不覆盖已有值；continued 一定是布尔，false 也要覆盖旧值
      topic: draft.topic || block.topic,
      continued: draft.continued,
      confidence: draft.confidence,
    }
    refinedById.set(refined.id, refined)
    out.push(refined)
  }
  return out
}

/* ============================== L2：日记忆 ============================== */

export interface DayBuildOptions {
  /** AI 生成的概述（≤80）；缺省用本地模板 */
  overview?: string
  /** AI 生成的亮点（≤5）；缺省用本地模板 */
  highlights?: string[]
  aiModel?: string
  promptVer?: string
  review?: DayReview
  confirmedAt?: string
  confirmMode?: 'user' | 'bulk' | 'auto_n'
}

function dayBounds(dateKeyValue: string): { startMs: number; endMs: number } {
  const start = new Date(`${dateKeyValue}T00:00:00`)
  const startMs = Number.isNaN(start.getTime()) ? Date.now() : start.getTime()
  return { startMs, endMs: startMs + 86_400_000 - 1 }
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString()
}

function computeDistribution(blocks: EventBlock[]): MemoryDistribution[] {
  const map = new Map<WorkCategory, number>()
  for (const b of blocks) map.set(b.category, (map.get(b.category) ?? 0) + blockMinutes(b))
  return [...map.entries()]
    .map(([category, minutes]) => ({ category, minutes }))
    .sort((a, b) => b.minutes - a.minutes)
}

/**
 * 最长连续专注（分钟）：块与块之间空档 <5min 视为同一段连续工作；
 * 生活类块（吃饭/休息）不计入专注，也不打断连续段（它是空档的边界）。
 */
function computeFocusMinutes(blocks: EventBlock[]): number {
  let best = 0
  let current = 0
  let prevEnd: number | null = null
  for (const b of blocks) {
    const start = Date.parse(b.startAt)
    const end = Date.parse(b.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end)) continue
    const work = b.category !== '生活'
    if (prevEnd !== null) {
      if (start - prevEnd >= IDLE_BREAK_MS) current = 0
    }
    if (work) {
      current += blockMinutes(b)
      best = Math.max(best, current)
    }
    prevEnd = end
  }
  return best
}

/** 任务切换次数：相邻块 category 变化计数 */
function computeSwitches(blocks: EventBlock[]): number {
  let n = 0
  for (let i = 1; i < blocks.length; i++) {
    if (blocks[i].category !== blocks[i - 1].category) n++
  }
  return n
}

interface Interval {
  startAt: string
  endAt: string
  reason: MemoryGapReason
}

function overlapsAny(ms: number, list: { startMs: number; endMs: number }[]): boolean {
  return list.some((r) => ms >= r.startMs && ms <= r.endMs)
}

function rangesOf(gaps: Interval[]): { startMs: number; endMs: number }[] {
  return gaps.map((g) => ({ startMs: Date.parse(g.startAt), endMs: Date.parse(g.endAt) }))
}

/**
 * 时间缺口（idle / paused / sensitive / no-data）：
 * - 敏感帧：state=skipped 的连续区间 → sensitive（不含图，只留时间事实）；
 * - 空闲帧：activity=idle 的连续区间 → idle；
 * - 帧间断档 ≥5min：紧随边界帧 → paused；<45min → idle；≥45min → no-data；
 * - 当天完全没有帧：整天 no-data（占位，让日报能显示「这天没有记录」）。
 */
function computeGaps(dateKeyValue: string, frames: L0Frame[], blocks: EventBlock[]): MemoryGap[] {
  const { startMs, endMs } = dayBounds(dateKeyValue)
  const inDay = frames.filter((f) => dayKeyOf(f.ts) === dateKeyValue).sort(byTs)
  const gaps: Interval[] = []

  const pushGap = (start: string, end: string, reason: MemoryGapReason): void => {
    const s = Math.max(startMs, Date.parse(start))
    const e = Math.min(endMs, Date.parse(end))
    if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return
    const last = gaps[gaps.length - 1]
    if (last && last.reason === reason && Math.abs(Date.parse(last.endAt) - s) <= 60_000) {
      last.endAt = isoAt(Math.max(Date.parse(last.endAt), e))
      return
    }
    gaps.push({ startAt: isoAt(s), endAt: isoAt(e), reason })
    if (gaps.length >= MAX_DAY_GAPS) gaps.sort((a, b) => a.startAt.localeCompare(b.startAt))
  }

  if (inDay.length === 0) {
    if (blocks.length === 0) pushGap(isoAt(startMs), isoAt(endMs), 'no-data')
    return gaps.sort((a, b) => a.startAt.localeCompare(b.startAt))
  }

  const intervalMs = (f: L0Frame): number => Math.max(30, f.intervalSec || 60) * 1000
  const dateKeyOfFrame = (f: L0Frame): number => Date.parse(f.ts)

  // 1) 敏感跳过区间（同 skipReason、帧间隔 ≤10min 视为一段）
  const sensitive: Interval[] = []
  const skipped = inDay.filter((f) => f.state === 'skipped')
  for (const f of skipped) {
    const start = isoAt(dateKeyOfFrame(f) - intervalMs(f))
    const end = isoAt(dateKeyOfFrame(f) + intervalMs(f))
    const last = sensitive[sensitive.length - 1]
    if (last && dateKeyOfFrame(f) - Date.parse(last.endAt) <= 10 * 60_000) {
      last.endAt = end
    } else {
      sensitive.push({ startAt: start, endAt: end, reason: 'sensitive' })
    }
  }
  const sensitiveRanges = rangesOf(sensitive)

  // 2) 空闲帧区间（activity=idle）
  const idleFrames = inDay.filter((f) => f.state === 'analyzed' && f.frame?.activity === 'idle')
  const idle: Interval[] = []
  for (const f of idleFrames) {
    const start = isoAt(dateKeyOfFrame(f) - intervalMs(f))
    const end = isoAt(dateKeyOfFrame(f) + intervalMs(f))
    const last = idle[idle.length - 1]
    if (last && dateKeyOfFrame(f) - Date.parse(last.endAt) <= Math.max(5 * 60_000, 2 * intervalMs(f))) {
      last.endAt = end
    } else {
      idle.push({ startAt: start, endAt: end, reason: 'idle' })
    }
  }
  const idleRanges = rangesOf(idle)

  // 3) 帧间断档
  const breaks: Interval[] = []
  for (let i = 1; i < inDay.length; i++) {
    const prev = inDay[i - 1]
    const cur = inDay[i]
    const gapMs = dateKeyOfFrame(cur) - dateKeyOfFrame(prev)
    if (gapMs < IDLE_BREAK_MS) continue
    if (overlapsAny(dateKeyOfFrame(prev) + 1, sensitiveRanges) || overlapsAny(dateKeyOfFrame(cur) - 1, sensitiveRanges)) continue
    if (overlapsAny(dateKeyOfFrame(prev) + 1, idleRanges) || overlapsAny(dateKeyOfFrame(cur) - 1, idleRanges)) continue
    const reason: MemoryGapReason =
      cur.kind === 'boundary' ? 'paused' : gapMs >= 45 * 60_000 ? 'no-data' : 'idle'
    breaks.push({
      startAt: isoAt(dateKeyOfFrame(prev) + intervalMs(prev)),
      endAt: isoAt(dateKeyOfFrame(cur)),
      reason,
    })
  }

  // 4) 当天首帧前 / 末帧后的空白（设备关机/未唤醒）
  const first = inDay[0]
  const last = inDay[inDay.length - 1]
  const preGap = dateKeyOfFrame(first) - startMs
  if (preGap >= 30 * 60_000) breaks.push({ startAt: isoAt(startMs), endAt: isoAt(dateKeyOfFrame(first) - intervalMs(first)), reason: 'no-data' })
  const postGap = endMs - dateKeyOfFrame(last)
  if (postGap >= 30 * 60_000) breaks.push({ startAt: isoAt(dateKeyOfFrame(last) + intervalMs(last)), endAt: isoAt(endMs), reason: 'no-data' })

  for (const s of sensitive) gaps.push(s)
  for (const i of idle) gaps.push(i)
  for (const b of breaks) gaps.push(b)
  gaps.sort((a, b) => a.startAt.localeCompare(b.startAt))
  return gaps.slice(0, MAX_DAY_GAPS)
}

function templateOverview(blocks: EventBlock[], distribution: MemoryDistribution[], focusMinutes: number): string {
  if (blocks.length === 0) return '当天没有可确认的事件块。'
  const cats = distribution.slice(0, 3).map((d) => d.category)
  return truncateText(
    `共 ${blocks.length} 个事件块，覆盖${cats.join('、')}；最长连续专注 ${focusMinutes} 分钟。`,
    BLOCK_SUMMARY_MAX,
  )
}

function templateHighlights(blocks: EventBlock[]): string[] {
  const sorted = [...blocks].sort((a, b) => blockMinutes(b) - blockMinutes(a))
  const rows: string[] = []
  for (const b of sorted) {
    const output = b.outputs[0]?.name
    const text = truncateText(output ? `${b.title}（${output}）` : b.title, 30)
    if (text && !rows.includes(text)) rows.push(text)
    if (rows.length >= 5) break
  }
  return rows
}

/**
 * L2 日记忆草稿（同步、模板）。
 * @param frames 当天 L0 帧卡（用于算 idle/sensitive/no-data 缺口；不传则只按块间空档推断）
 */
export function buildDayMemory(
  dateKeyValue: string,
  blocks: EventBlock[],
  frames: L0Frame[] = [],
  opts: DayBuildOptions = {},
): DayMemory {
  const valid = blocks.filter(isBlockActive).sort(byStart)
  const distribution = computeDistribution(valid)
  const focusMinutes = computeFocusMinutes(valid)
  const switches = computeSwitches(valid)
  const gaps = computeGaps(dateKeyValue, frames, valid)
  const day: DayMemory = {
    dateKey: dateKeyValue,
    overview: opts.overview ? truncateText(opts.overview, BLOCK_SUMMARY_MAX) : templateOverview(valid, distribution, focusMinutes),
    highlights:
      opts.highlights && opts.highlights.length > 0
        ? opts.highlights.slice(0, 5).map((h) => truncateText(h, 30))
        : templateHighlights(valid),
    blockIds: valid.map((b) => b.id),
    distribution,
    focusMinutes,
    switches,
    gaps,
    review: opts.review ?? 'pending',
  }
  if (opts.aiModel) day.aiModel = opts.aiModel
  if (opts.promptVer) day.promptVer = opts.promptVer
  if (opts.confirmedAt) day.confirmedAt = opts.confirmedAt
  if (opts.confirmMode) day.confirmMode = opts.confirmMode
  return day
}

/** L2 日记忆（带 AI 概述，失败回退本地模板） */
export async function buildDayMemoryWithAI(
  ai: AISettings,
  dateKeyValue: string,
  blocks: EventBlock[],
  frames: L0Frame[] = [],
): Promise<DayMemory> {
  const base = buildDayMemory(dateKeyValue, blocks, frames)
  if (!isMemoryAIUsable(ai)) return base
  const merged = blocks.filter(isBlockActive).sort(byStart)
  if (merged.length === 0) return base
  const summary = await requestDaySummary(ai, dateKeyValue, merged, {
    focusMinutes: base.focusMinutes,
    switches: base.switches,
  })
  if (!summary) return base
  return buildDayMemory(dateKeyValue, blocks, frames, {
    overview: summary.overview || base.overview,
    highlights: summary.highlights.length > 0 ? summary.highlights : base.highlights,
    aiModel: ai.model,
    promptVer: DAY_SUMMARY_PROMPT_VERSION,
  })
}

/* ============================== L4：画像 ============================== */

/**
 * 旧数据自愈：2026-10-28 之前的版本把标签按 12 码点硬切（deepseek-harness → deepseek-har），
 * 截断值已经落进 blocks，改规则也补不回来。若同一批标签/产出里同时存在
 * 「12 码点的短形式」与「以它为前缀的更长形式」，聚类时统一用长形式，短形式保留为别名。
 * 只在短形式恰好 12 码点时生效（旧截断的指纹），避免误并正常的 12 字标签。
 */
function canonicalTokenMap(all: string[]): Map<string, string> {
  const map = new Map<string, string>()
  const longerFirst = [...new Set(all)].sort(
    (a, b) => Array.from(b).length - Array.from(a).length,
  )
  for (const short of all) {
    if (map.has(short)) continue
    if (Array.from(short).length !== 12) continue
    const hit = longerFirst.find((t) => t !== short && t.startsWith(short))
    if (hit) map.set(short, hit)
  }
  return map
}

/** 项目线聚类：按 tags / outputs 名词聚类，出现 ≥2 次才算一条线；最近活跃优先 */
function buildThreads(blocks: EventBlock[], today: string): ProjectThread[] {
  const allTokens: string[] = []
  for (const b of blocks) {
    for (const t of b.tags) {
      const v = t.trim()
      if (v) allTokens.push(v)
    }
    for (const o of b.outputs) {
      const v = o.name.trim()
      if (v) allTokens.push(v)
    }
  }
  const canonical = canonicalTokenMap(allTokens)
  const byToken = new Map<string, EventBlock[]>()
  for (const b of blocks) {
    const tokens = new Set<string>()
    for (const t of b.tags) {
      const k = t.trim()
      if (k) tokens.add(canonical.get(k) ?? k)
    }
    for (const o of b.outputs) {
      const k = o.name.trim()
      if (k) tokens.add(canonical.get(k) ?? k)
    }
    for (const k of tokens) {
      const arr = byToken.get(k)
      if (arr) arr.push(b)
      else byToken.set(k, [b])
    }
  }
  const threads: ProjectThread[] = []
  for (const [name, list] of byToken) {
    if (list.length < 2) continue
    const sorted = [...list].sort(byStart)
    const aliases: string[] = []
    for (const b of sorted) {
      for (const t of b.tags) {
        const v = t.trim()
        if (v && v !== name && !aliases.includes(v)) aliases.push(v)
      }
    }
    const lastSeen = sorted[sorted.length - 1].dateKey
    const gap = daysBetween(lastSeen, today)
    const status: ProjectThread['status'] = gap <= 2 ? 'active' : gap <= 13 ? 'paused' : 'done'
    threads.push({
      id: `pt_${shortHash(name, 10)}`,
      // 不再截断：名字是搜索/筛选/合并的键，短名会在卡片上被 line-clamp 处理
      name,
      aliases: aliases.slice(0, 8),
      firstSeen: sorted[0].dateKey,
      lastSeen,
      status,
      progress: sorted
        .slice(-3)
        .reverse()
        .map((b) => b.id),
      evidenceBlockIds: sorted.slice(-80).map((b) => b.id),
    })
  }
  threads.sort((a, b) => b.lastSeen.localeCompare(a.lastSeen) || b.evidenceBlockIds.length - a.evidenceBlockIds.length)
  return threads.slice(0, 12)
}

function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid]
}

/** 节奏基线：24h 活跃分钟分布、专注中位数、切换频率、会议/沟通占比、连续记录天数 */
function buildRhythm(days: DayMemory[], blocks: EventBlock[]): RhythmBaseline {
  const activeMinutes = Array.from({ length: 24 }, () => 0)
  let totalMinutes = 0
  for (const b of blocks) {
    const start = Date.parse(b.startAt)
    const end = Date.parse(b.endAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue
    totalMinutes += (end - start) / 60_000
    let cursor = start
    let guard = 0
    while (cursor < end && guard < 48) {
      guard++
      const cur = new Date(cursor)
      const hour = cur.getHours()
      const hourEnd = new Date(cur)
      hourEnd.setMinutes(60, 0, 0)
      const segEnd = Math.min(end, hourEnd.getTime())
      if (segEnd <= cursor) break
      activeMinutes[hour] += (segEnd - cursor) / 60_000
      cursor = segEnd
    }
  }
  const today = dateKey()
  const daySet = new Set(days.map((d) => d.dateKey))
  let cursorKey = daySet.has(today) ? today : addDaysToKey(today, -1)
  let streakDays = 0
  while (daySet.has(cursorKey) && streakDays < 366) {
    streakDays++
    cursorKey = addDaysToKey(cursorKey, -1)
  }
  const totalSwitches = days.reduce((sum, d) => sum + (Number.isFinite(d.switches) ? d.switches : 0), 0)
  const hours = totalMinutes / 60
  const minutesOfKind = (cat: WorkCategory): number =>
    blocks.filter((b) => b.category === cat).reduce((sum, b) => sum + blockMinutes(b), 0)
  return {
    window: 'month',
    activeHours: activeMinutes.map((minutes, hour) => ({ hour, minutes: Math.round(minutes) })),
    focusMedianMinutes: median(days.map((d) => d.focusMinutes).filter((m) => m > 0)),
    switchRatePerHour: hours > 0 ? round2(totalSwitches / hours) : 0,
    meetingRatio: totalMinutes > 0 ? round2(minutesOfKind('会议') / totalMinutes) : 0,
    communicationRatio: totalMinutes > 0 ? round2(minutesOfKind('沟通') / totalMinutes) : 0,
    streakDays,
    generatedAt: new Date().toISOString(),
  }
}

interface FactDraftInternal {
  kind: ProfileFactKind
  text: string
  evidence: { dayKey: string; blockId?: string }[]
  confidence: number
}

function evidenceFromBlocks(blocks: EventBlock[], max = 3): { dayKey: string; blockId?: string }[] {
  const out: { dayKey: string; blockId?: string }[] = []
  const daySeen = new Set<string>()
  for (const b of blocks) {
    if (daySeen.has(b.dateKey)) continue
    daySeen.add(b.dateKey)
    out.push({ dayKey: b.dateKey, blockId: b.id })
    if (out.length >= max) break
  }
  return out
}

function factId(kind: ProfileFactKind, text: string): string {
  return `pf_${shortHash(`${kind}|${text}`, 12)}`
}

/** 本地事实抽取（AI 失败时仍能产出合规事实；与 AI 结果在 recomputeProfile 里合并去重） */
function buildLocalFacts(
  threads: ProjectThread[],
  rhythm: RhythmBaseline,
  days: DayMemory[],
  blocks: EventBlock[],
): FactDraftInternal[] {
  const facts: FactDraftInternal[] = []
  const blockById = new Map(blocks.map((b) => [b.id, b]))
  const pushFact = (f: FactDraftInternal): void => {
    if (facts.length >= 8) return
    if (f.evidence.length < 2) return
    if (facts.some((x) => x.text === f.text)) return
    facts.push(f)
  }

  // 项目线事实：≥2 个不同日期有证据才算「持续在做的线」
  for (const t of threads.slice(0, 6)) {
    const evBlocks = t.evidenceBlockIds.map((id) => blockById.get(id)).filter((b): b is EventBlock => !!b)
    const evidence = evidenceFromBlocks(evBlocks)
    if (evidence.length < 2) continue
    pushFact({
      kind: 'thread',
      text: truncateText(`「${t.name}」在 ${evidence.length} 个日期出现，累计 ${evBlocks.length} 个事件块`, 60),
      evidence,
      confidence: 0.7,
    })
  }

  // 活跃时段事实：取 24h 分布里最忙的连续 2 小时窗口
  let peakStart = 0
  let peakMinutes = 0
  for (let h = 0; h < 24; h++) {
    const m = rhythm.activeHours[h].minutes + rhythm.activeHours[(h + 1) % 24].minutes
    if (m > peakMinutes) {
      peakMinutes = m
      peakStart = h
    }
  }
  if (peakMinutes >= 30 && days.length >= 2) {
    const inWindow = blocks.filter((b) => {
      const h = new Date(b.startAt).getHours()
      return h === peakStart || h === peakStart + 1
    })
    const evidence = evidenceFromBlocks(inWindow)
    if (evidence.length >= 2) {
      const endHour = (peakStart + 2) % 24
      pushFact({
        kind: 'rhythm',
        text: truncateText(`近 30 天活跃时段集中在 ${pad2(peakStart)}:00–${pad2(endHour)}:00，累计 ${peakMinutes} 分钟`, 60),
        evidence,
        confidence: 0.65,
      })
    }
  }

  // 专注中位数事实
  if (rhythm.focusMedianMinutes > 0 && days.length >= 2) {
    const evidence = days
      .filter((d) => d.focusMinutes > 0)
      .slice(-3)
      .map((d) => ({ dayKey: d.dateKey }))
    if (evidence.length >= 2) {
      pushFact({
        kind: 'rhythm',
        text: truncateText(`${days.length} 个有记录日期的最长连续专注中位数为 ${rhythm.focusMedianMinutes} 分钟`, 60),
        evidence,
        confidence: 0.7,
      })
    }
  }

  // 切换频率事实
  if (rhythm.switchRatePerHour > 0 && days.length >= 2) {
    const switches: EventBlock[] = []
    for (let i = 1; i < blocks.length && switches.length < 3; i++) {
      if (blocks[i].category !== blocks[i - 1].category) {
        switches.push(blocks[i])
        if (switches.length < 3) switches.push(blocks[i - 1])
      }
    }
    const evidence = evidenceFromBlocks(switches)
    if (evidence.length >= 2) {
      pushFact({
        kind: 'rhythm',
        text: truncateText(`平均每小时切换任务 ${rhythm.switchRatePerHour} 次`, 60),
        evidence,
        confidence: 0.6,
      })
    }
  }

  // 会议 / 沟通占比事实（比例 ≥10% 才值得记）
  const ratioFact = (ratio: number, category: WorkCategory, kind: ProfileFactKind): void => {
    if (ratio < 0.1 || days.length < 2) return
    const evidence = evidenceFromBlocks(blocks.filter((b) => b.category === category))
    if (evidence.length < 2) return
    pushFact({
      kind,
      text: truncateText(`${category}类事件占记录时长的 ${Math.round(ratio * 100)}%`, 60),
      evidence,
      confidence: 0.6,
    })
  }
  ratioFact(rhythm.meetingRatio, '会议', 'rhythm')
  ratioFact(rhythm.communicationRatio, '沟通', 'preference')

  return facts
}

/** 画像事实草稿 → ProfileFact（补 id/validFrom） */
function draftToFact(draft: FactDraftInternal): ProfileFact {
  return {
    id: draft.kind === 'thread' && draft.text.includes('「')
      ? `pf_${shortHash(`${draft.kind}|${draft.text}`, 12)}`
      : factId(draft.kind, draft.text),
    kind: draft.kind,
    text: draft.text,
    evidence: draft.evidence,
    confidence: draft.confidence,
    validFrom: new Date().toISOString(),
  }
}

/**
 * 重算画像（候选态）：
 * - threads / rhythm 是派生聚合，直接更新；
 * - facts 走「确认门」：新算出的 fact 放进 pendingDiff.added，
 *   旧 facts 里不再有证据支撑的放进 pendingDiff.invalidated，
 *   用户 accept/reject 后才真正落地（spec §6.4 / §7）。
 */
export function recomputeProfile(
  days: DayMemory[],
  blocks: EventBlock[],
  prev: MemoryProfile | null = null,
): MemoryProfile {
  const confirmedDays = days.filter((d) => d.review !== 'pending').slice().sort((a, b) => a.dateKey.localeCompare(b.dateKey))
  const today = dateKey()
  const windowStart = addDaysToKey(today, -29)
  const recentDays = confirmedDays.filter((d) => d.dateKey >= windowStart)
  const recentBlocks = blocks.filter((b) => isBlockActive(b) && b.dateKey >= windowStart).sort(byStart)

  const threads = buildThreads(recentBlocks, today)
  const rhythm = buildRhythm(recentDays, recentBlocks)
  const localFacts = buildLocalFacts(threads, rhythm, recentDays, recentBlocks).map(draftToFact)

  const accepted = (prev?.facts ?? []).filter((f) => !f.invalidAt)
  const acceptedIds = new Set(accepted.map((f) => f.id))
  const computedIds = new Set(localFacts.map((f) => f.id))
  const added = localFacts.filter((f) => !acceptedIds.has(f.id))
  const invalidated = accepted.filter((f) => !computedIds.has(f.id)).map((f) => f.id)
  const pendingDiff: ProfileDiff | undefined =
    added.length > 0 || invalidated.length > 0
      ? { added, invalidated, generatedAt: new Date().toISOString() }
      : undefined
  return {
    version: prev?.version ?? 0,
    threadSchema: THREAD_SCHEMA,
    threads,
    // 人工编辑（改名/合并/置顶/备注…）不参与派生，重算时原样带过去
    ...(prev?.threadOverrides ? { threadOverrides: prev.threadOverrides } : {}),
    rhythm,
    facts: accepted,
    ...(pendingDiff ? { pendingDiff } : {}),
  }
}

/**
 * 只重算项目线（纯本地、不调 AI）。用于：
 * - 旧画像 `threadSchema` 落后 → 前端自动升级一次（`ensureThreadSchema`）；
 * - 同步到新事件块 / 重新生成某天之后，让画像网格跟上。
 * 人工覆盖（threadOverrides）与 facts / rhythm 一概不动。
 */
export function rebuildThreads(
  days: DayMemory[],
  blocks: EventBlock[],
  prev: MemoryProfile | null,
): MemoryProfile {
  const today = dateKey()
  const windowStart = addDaysToKey(today, -29)
  const recentBlocks = blocks.filter((b) => isBlockActive(b) && b.dateKey >= windowStart).sort(byStart)
  const threads = buildThreads(recentBlocks, today)
  if (!prev) {
    const confirmedDays = days
      .filter((d) => d.review !== 'pending')
      .slice()
      .sort((a, b) => a.dateKey.localeCompare(b.dateKey))
    return {
      version: 0,
      threadSchema: THREAD_SCHEMA,
      threads,
      rhythm: buildRhythm(confirmedDays.filter((d) => d.dateKey >= windowStart), recentBlocks),
      facts: [],
    }
  }
  return { ...prev, threadSchema: THREAD_SCHEMA, threads }
}

/**
 * 用 AI 事实补强本地画像（可选）：AI 事实同样进 pendingDiff，不直接落地。
 * 与本地事实按 id 去重；AI 不可用/不合法原样返回。
 */
export async function enrichProfileWithAI(
  ai: AISettings,
  profile: MemoryProfile,
  days: DayMemory[],
  blocks: EventBlock[],
): Promise<MemoryProfile> {
  if (!isMemoryAIUsable(ai)) return profile
  const confirmedDays = days.filter((d) => d.review !== 'pending')
  const recent = blocks.filter(isBlockActive)
  const drafts: ProfileFactDraft[] | null = await requestProfileFacts(ai, confirmedDays, recent)
  if (!drafts || drafts.length === 0) return profile
  const pending = profile.pendingDiff ?? { added: [] as ProfileFact[], invalidated: [] as string[], generatedAt: new Date().toISOString() }
  const existing = new Set([...profile.facts.map((f) => f.id), ...pending.added.map((f) => f.id)])
  const added: ProfileFact[] = [...pending.added]
  for (const d of drafts) {
    const fact = draftToFact({ kind: d.kind, text: d.text, evidence: d.evidence, confidence: 0.75 })
    if (existing.has(fact.id)) continue
    existing.add(fact.id)
    added.push(fact)
    if (added.length >= 12) break
  }
  return { ...profile, pendingDiff: { added, invalidated: pending.invalidated, generatedAt: pending.generatedAt } }
}

/** 接受画像 diff：ids 里属于 added 的落地成 facts，属于 invalidated 的从 facts 移除 */
export function acceptProfileDiff(profile: MemoryProfile, ids: string[]): MemoryProfile {
  const pending = profile.pendingDiff
  if (!pending) return profile
  const idSet = new Set(ids)
  const now = new Date().toISOString()
  const acceptedAdded = pending.added
    .filter((f) => idSet.has(f.id))
    .map((f) => ({ ...f, validFrom: now }))
  const invalidatedSet = new Set(pending.invalidated.filter((id) => idSet.has(id)))
  const keptFacts = profile.facts.filter((f) => !invalidatedSet.has(f.id))
  const facts = [...keptFacts]
  for (const f of acceptedAdded) if (!facts.some((x) => x.id === f.id)) facts.push(f)
  const remainingAdded = pending.added.filter((f) => !idSet.has(f.id))
  const remainingInvalidated = pending.invalidated.filter((id) => !idSet.has(id))
  const rest: ProfileDiff | undefined =
    remainingAdded.length > 0 || remainingInvalidated.length > 0
      ? { added: remainingAdded, invalidated: remainingInvalidated, generatedAt: pending.generatedAt }
      : undefined
  return { ...profile, version: profile.version + 1, facts, ...(rest ? { pendingDiff: rest } : { pendingDiff: undefined }) }
}

/** 拒绝画像 diff：不落地，只从待确认列表里移除（失效建议被拒绝 = 旧事实继续保留） */
export function rejectProfileDiff(profile: MemoryProfile, ids: string[]): MemoryProfile {
  const pending = profile.pendingDiff
  if (!pending) return profile
  const idSet = new Set(ids)
  const remainingAdded = pending.added.filter((f) => !idSet.has(f.id))
  const remainingInvalidated = pending.invalidated.filter((id) => !idSet.has(id))
  const rest: ProfileDiff | undefined =
    remainingAdded.length > 0 || remainingInvalidated.length > 0
      ? { added: remainingAdded, invalidated: remainingInvalidated, generatedAt: pending.generatedAt }
      : undefined
  return { ...profile, version: profile.version + 1, ...(rest ? { pendingDiff: rest } : { pendingDiff: undefined }) }
}

/* ============================== 统计辅助 ============================== */

/** 今天未审块数（胶囊/日报角标） */
export function countPendingBlocks(blocks: Record<string, EventBlock>, dateKeyValue: string): number {
  return Object.values(blocks).filter(
    (b) => b.dateKey === dateKeyValue && isBlockActive(b) && b.review === 'unreviewed',
  ).length
}

/** 积压天数：有 pending 日记忆且超过 autoConfirmAfterDays 的天数（降级为「积压记忆」用） */
export function countBacklogDays(days: Record<string, DayMemory>, today: string, autoConfirmAfterDays: number): number {
  return Object.values(days).filter(
    (d) => d.review === 'pending' && daysBetween(d.dateKey, today) >= Math.max(1, autoConfirmAfterDays),
  ).length
}
