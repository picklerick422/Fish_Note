/**
 * AI 智能整理（工作段合并）—— 提示词之外的「框架侧」。
 *
 * 分工（spec docs/aegis/specs/2026-10-28-ai-smart-merge.md）：
 * - **大模型**负责判断「哪些块属于同一件事」，输出工作段与段间关系；
 * - **框架**负责边界：块必须覆盖且不重复、引用不许虚构、物理融合必须过「五条件 + 二次校验」、
 *   关联默认不落块、任何结果都可撤销、超预算/超时/解析失败一律不写半成品。
 *
 * 本文件只做纯计算与调用编排，不碰 zustand / 不写主存（落盘在 useMemoryStore 的 action 里），
 * 这样 node 下也能直接跑（和 episodes.ts 口径一致，只允许相对 import）。
 */
import type { AISettings } from '@/types'
import type {
  AiFocusChain,
  AiMergeDayResult,
  AiMergeFuseConditions,
  AiMergeOp,
  AiRelation,
  AiMergeRelationType,
  AiRelationRef,
  AiWorkSegment,
  DayMemory,
  EventBlock,
  MemoryProfile,
  MemorySettings,
  RhythmBaseline,
} from '@/types/memory'
import type {
  AiMergeBlockLine,
  AiMergeContextDay,
  AiMergeFuseCandidateLine,
  AiMergePromptInput,
  AiMergeSegmentLine,
} from '@/ai/memoryPrompts'
import {
  AI_MERGE_PROMPT_VERSION,
  AI_MERGE_VERIFY_PROMPT_VERSION,
  MEMORY_CATEGORIES,
  buildAiMergePrompt,
  buildAiMergeUserPrompt,
  buildAiMergeVerifyPrompt,
  buildAiMergeVerifyUserPrompt,
} from '@/ai/memoryPrompts'
import { BLOCK_TITLE_MAX, truncateText } from './ai'
import { requestAiMergeJson } from './ai'
import { compactStamp } from './aggregate'
import { buildEpisodesForDay } from './episodes'
import { shortHash, stableHash } from './hash'
import { isMemoryAIUsable } from './config'
import { TAG_MAX_LEN, truncateTag } from './tag'
import type { Episode } from '@/types/memory'
import type { WorkCategory } from '@/lib/classifier'

/* ============================== 常量 ============================== */

/** 少于这个块数不跑 AI（C10：信息不足时宁可少判，手工合并更划算） */
export const AI_MERGE_MIN_BLOCKS = 3
/** 单批最多送多少块：JSON 输出在部分供应商上会被截断，32 比 48 稳 */
export const AI_MERGE_MAX_BLOCKS = 32
/** 融合允许的最大空隙（分钟） */
export const FUSE_MAX_GAP_MIN = 20
/** 定向回溯的最远天数 */
export const AI_MERGE_LOOKBACK_DAYS = 30
/** 定向回溯最多带几段 */
export const AI_MERGE_LOOKBACK_SEGMENTS = 6
/** Stage A（分段）预算：输出可能上千 token，别用段级的 700 */
export const AI_MERGE_STAGE_A = { maxTokens: 2400, timeoutMs: 90_000 } as const
/** Stage B（融合校验）预算：只回几条 verdict */
export const AI_MERGE_STAGE_B = { maxTokens: 600, timeoutMs: 45_000 } as const

const RELATION_TYPES: AiMergeRelationType[] = ['same-line', 'continued', 'parallel', 'interrupted']

/** AI 警告里不该让人看到的内部话术（批次/序号/证据强弱这些是我们的实现细节） */
const INTERNAL_WARNING_PATTERNS: RegExp[] = [
  /本批/,
  /批次/,
  /仅覆盖/,
  /continuations/i,
  /序号/,
  /未提供/,
  /其余缺口/,
  /证据较弱/,
  /缺口属/,
]

function normName(text: string): string {
  return text.replace(/[\s·・\-—_，,。.、:：/]+/g, '')
}

function clipOverview(text: string, max = 120): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** 多批概述拼成一句：去重、去尾标点，太重样就不重复 */
function joinOverviews(list: string[]): string {
  const parts: string[] = []
  for (const raw of list) {
    const text = raw.replace(/[；;。.\s]+$/g, '').trim()
    if (!text) continue
    const last = parts[parts.length - 1]
    if (last && (normName(last) === normName(text) || normName(text).startsWith(normName(last)))) continue
    parts.push(text)
  }
  return parts.join('；')
}

function sanitizeUserWarnings(list: string[]): string[] {
  const out: string[] = []
  for (const item of list) {
    const text = item.trim()
    if (!text) continue
    if (INTERNAL_WARNING_PATTERNS.some((re) => re.test(text))) continue
    if (out.includes(text)) continue
    out.push(text)
  }
  return out
}

/* ============================== 小工具 ============================== */

function nowIso(): string {
  return new Date().toISOString()
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

function byStartAsc(a: { startAt: string }, b: { startAt: string }): number {
  return a.startAt.localeCompare(b.startAt)
}

function minutesOf(startAt: string, endAt: string): number {
  const ms = Date.parse(endAt) - Date.parse(startAt)
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.max(1, Math.round(ms / 60_000))
}

/** 与 store 的 hashBlock 保持完全一致（stale 判定靠它） */
export function mergeBlockHash(block: EventBlock): string {
  return stableHash(JSON.stringify(block))
}

/** 当天待整理块：未失效、未否决，按开始时间升序 */
export function activeBlocksOfDay(list: EventBlock[], dateKey: string): EventBlock[] {
  return list
    .filter((b) => b.dateKey === dateKey && !b.invalidAt && b.review !== 'rejected')
    .sort(byStartAsc)
}

function toCategory(raw: string, fallback: WorkCategory): WorkCategory {
  return MEMORY_CATEGORIES.includes(raw as WorkCategory) ? (raw as WorkCategory) : fallback
}

/** 主题词收敛：≤16 字、去空白；空串时退回标题 */
function normTopic(raw: string, title: string): string {
  const t = truncateText((raw || '').trim(), 16)
  return t || truncateText(title, 16)
}

function hashOfBlocks(blockIds: string[]): string {
  return shortHash(blockIds.slice().sort().join('|'), 6)
}

/* ============================== 本地知识：命名词典 / 判例 / 预算 ==============================
 * 用 localStorage 存「可丢可重建」的收敛素材（spec §7：结构化沉淀，不是训练）。
 * 丢了只会让下一次整理少一点先验，不影响记忆真相。
 */

const KNOWLEDGE_KEY = 'sg-memory-aimerge-knowledge'

export interface AiMergeLexiconEntry {
  /** 采用名（topic） */
  name: string
  /** 历史叫法（用户改过/模型用过的别名） */
  aliases: string[]
  count: number
  updatedAt: string
}

export interface AiMergeCaseEntry {
  id: string
  /** same = 确认为同一件事；parallel = 确认为并行；distinct = 明确不是同一件事 */
  kind: 'same' | 'parallel' | 'distinct'
  a: string
  b: string
  dateKey: string
  at: string
}

export interface AiMergeKnowledge {
  lexicon: AiMergeLexiconEntry[]
  cases: AiMergeCaseEntry[]
  /** 当天已用调用数（与捕获预算分开记账） */
  budget: { dateKey: string; calls: number }
  updatedAt: string
}

const LEXICON_MAX = 200
const CASES_MAX = 120

function emptyKnowledge(): AiMergeKnowledge {
  return { lexicon: [], cases: [], budget: { dateKey: '', calls: 0 }, updatedAt: nowIso() }
}

export function readAiMergeKnowledge(): AiMergeKnowledge {
  try {
    const raw = localStorage.getItem(KNOWLEDGE_KEY)
    if (!raw) return emptyKnowledge()
    const parsed = JSON.parse(raw) as Partial<AiMergeKnowledge>
    const base = emptyKnowledge()
    return {
      lexicon: Array.isArray(parsed.lexicon) ? parsed.lexicon.filter((e) => !!e && typeof e.name === 'string') : base.lexicon,
      cases: Array.isArray(parsed.cases) ? parsed.cases.filter((e) => !!e && typeof e.a === 'string') : base.cases,
      budget: {
        dateKey: typeof parsed.budget?.dateKey === 'string' ? parsed.budget.dateKey : '',
        calls: Number.isFinite(parsed.budget?.calls) ? Math.max(0, Math.round(parsed.budget?.calls as number)) : 0,
      },
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : base.updatedAt,
    }
  } catch {
    return emptyKnowledge()
  }
}

function writeAiMergeKnowledge(k: AiMergeKnowledge): void {
  try {
    localStorage.setItem(KNOWLEDGE_KEY, JSON.stringify({ ...k, updatedAt: nowIso() }))
  } catch {
    /* 收敛素材丢失不影响主流程 */
  }
}

export function aiMergeCallsToday(dateKey: string): number {
  const k = readAiMergeKnowledge()
  return k.budget.dateKey === dateKey ? k.budget.calls : 0
}

/** 记录一次 Stage A 调用（Stage B 不算一次完整整理，不单独计） */
export function bumpAiMergeCall(dateKey: string): number {
  const k = readAiMergeKnowledge()
  const calls = (k.budget.dateKey === dateKey ? k.budget.calls : 0) + 1
  writeAiMergeKnowledge({ ...k, budget: { dateKey, calls } })
  return calls
}

/** 今天还剩几次（0 = 不限，返回 Infinity 方便比较） */
export function aiMergeBudgetLeft(settings: MemorySettings, dateKey: string): number {
  const limit = settings.aiMergeDailyCalls ?? 12
  if (limit <= 0) return Number.POSITIVE_INFINITY
  return Math.max(0, limit - aiMergeCallsToday(dateKey))
}

/** 记录一个被采用的命名（topic）——下次整理优先复用它 */
export function recordMergeLexicon(topic: string): void {
  const name = truncateText(topic.trim(), 16)
  if (!name) return
  const k = readAiMergeKnowledge()
  const hit = k.lexicon.find((e) => e.name === name)
  const next: AiMergeLexiconEntry = hit
    ? { ...hit, count: hit.count + 1, updatedAt: nowIso() }
    : { name, aliases: [], count: 1, updatedAt: nowIso() }
  const lexicon = [next, ...k.lexicon.filter((e) => e.name !== name)].slice(0, LEXICON_MAX)
  writeAiMergeKnowledge({ ...k, lexicon })
}

/** 记录一条人工判例（拒绝融合/拒绝并行/采用融合时调用） */
export function recordMergeCase(
  kind: AiMergeCaseEntry['kind'],
  a: string,
  b: string,
  dateKey: string,
): void {
  const left = truncateText(a.trim(), 24)
  const right = truncateText(b.trim(), 24)
  if (!left || !right) return
  const k = readAiMergeKnowledge()
  const id = `case_${stableHash(`${kind}|${left}|${right}`).slice(0, 8)}`
  const entry: AiMergeCaseEntry = { id, kind, a: left, b: right, dateKey, at: nowIso() }
  const cases = [entry, ...k.cases.filter((c) => c.id !== id)].slice(0, CASES_MAX)
  writeAiMergeKnowledge({ ...k, cases })
}

/* ============================== 基线工作段（本地 L1.5） ============================== */

function episodeToSegment(ep: Episode, _blocksById: Map<string, EventBlock>): AiWorkSegment {
  return {
    id: ep.id,
    title: ep.title,
    topic: normTopic(ep.topic, ep.title),
    blockIds: ep.blockIds.slice(),
    startAt: ep.startAt,
    endAt: ep.endAt,
    minutes: ep.minutes,
    spanMinutes: ep.spanMinutes,
    category: ep.category,
    relations: [],
    confidence: ep.confidence,
    basis: [],
    opIds: [],
    source: 'local',
  }
}

/**
 * 本地基线工作段：直接用 episodes.ts 的纯规则结果（和 TimelineView 的分组同一口径）。
 * 规则派生失败时退化为「按 20 分钟空隙切分」的兜底段，保证 AI 有参照物。
 */
export function buildBaseSegments(dayBlocks: EventBlock[], dateKey: string): AiWorkSegment[] {
  const list = dayBlocks.filter((b) => b.dateKey === dateKey && !b.invalidAt).sort(byStartAsc)
  if (list.length === 0) return []
  const byId = new Map(list.map((b) => [b.id, b]))
  try {
    const episodes = buildEpisodesForDay(list, dateKey)
    if (episodes.length > 0) return episodes.map((ep) => episodeToSegment(ep, byId))
  } catch {
    /* 派生失败走兜底 */
  }
  const groups: EventBlock[][] = []
  let cur: EventBlock[] = []
  for (const b of list) {
    const last = cur[cur.length - 1]
    if (last && Date.parse(b.startAt) - Date.parse(last.endAt) > FUSE_MAX_GAP_MIN * 60_000) {
      groups.push(cur)
      cur = []
    }
    cur.push(b)
  }
  if (cur.length > 0) groups.push(cur)
  return groups.map((g) => {
    const startAt = g[0].startAt
    const endAt = g[g.length - 1].endAt
    const minutes = g.reduce((sum, b) => sum + minutesOf(b.startAt, b.endAt), 0)
    return {
      id: `ep_fb_${compactStamp(startAt)}`,
      title: truncateText(g[0].title, BLOCK_TITLE_MAX),
      topic: normTopic(g[0].topic ?? '', g[0].title),
      blockIds: g.map((b) => b.id),
      startAt,
      endAt,
      minutes,
      spanMinutes: Math.max(1, Math.round((Date.parse(endAt) - Date.parse(startAt)) / 60_000)),
      category: g[0].category,
      relations: [],
      confidence: 0.4,
      basis: ['本地规则兜底分段'],
      opIds: [],
      source: 'local' as const,
    }
  })
}

/* ============================== 输入构建 ============================== */

function segmentLine(seg: AiWorkSegment): AiMergeSegmentLine {
  return {
    ref: seg.id,
    startAt: seg.startAt,
    endAt: seg.endAt,
    minutes: seg.minutes,
    spanMinutes: seg.spanMinutes,
    title: seg.title,
    topic: seg.topic,
    category: seg.category,
    blockIds: seg.blockIds,
  }
}

function blockLine(b: EventBlock): AiMergeBlockLine {
  return {
    id: b.id,
    startAt: b.startAt,
    endAt: b.endAt,
    minutes: minutesOf(b.startAt, b.endAt),
    title: truncateText(b.title || '（未识别）', BLOCK_TITLE_MAX + 8),
    topic: b.topic ? truncateText(b.topic, 16) : undefined,
    category: b.category,
    tags: b.tags.slice(0, 3).map((t) => truncateTag(t, TAG_MAX_LEN)),
    outputs: b.outputs.slice(0, 2).map((o) => truncateText(o.name, 24)),
    keyActions: b.keyActions.slice(0, 2).map((a) => truncateText(a, 20)),
  }
}

/** 画像摘要：只给「命名与判断任务线需要」的几行，别把整份画像灌进去 */
export function profileSummaryText(profile: MemoryProfile | null): string {
  if (!profile) return ''
  const lines: string[] = []
  const threads = (profile.threads ?? []).filter((t) => t.status === 'active').slice(0, 6)
  if (threads.length > 0) {
    lines.push(`- 近期项目线：${threads.map((t) => `${t.name}（${t.progress.length > 0 ? '有进展' : '进行中'}）`).join('、')}`)
  }
  const rhythm: RhythmBaseline | undefined = profile.rhythm
  if (rhythm) {
    const parts = [
      `专注中位 ${rhythm.focusMedianMinutes} 分钟`,
      `每小时切换 ${round2(rhythm.switchRatePerHour)} 次`,
      `会议占比 ${Math.round((rhythm.meetingRatio ?? 0) * 100)}%`,
      `沟通占比 ${Math.round((rhythm.communicationRatio ?? 0) * 100)}%`,
    ]
    lines.push(`- 节奏基线：${parts.join('，')}`)
  }
  const facts = (profile.facts ?? []).filter((f) => !f.invalidAt).slice(0, 4)
  if (facts.length > 0) lines.push(`- 长期事实：${facts.map((f) => f.text).join('；')}`)
  return lines.join('\n')
}

function lexiconLines(): string {
  const k = readAiMergeKnowledge()
  return k.lexicon
    .slice()
    .sort((a, b) => b.count - a.count)
    .slice(0, 20)
    .map((e) => `- ${e.name}${e.aliases.length > 0 ? `（曾用：${e.aliases.slice(0, 2).join('、')}）` : ''}`)
    .join('\n')
}

function caseLines(): string {
  const k = readAiMergeKnowledge()
  return k.cases
    .slice(0, 12)
    .map((c) => {
      const label = c.kind === 'same' ? '同一件事' : c.kind === 'parallel' ? '并行' : '不是同一件事'
      return `- ${c.dateKey}「${c.a}」与「${c.b}」判为${label}`
    })
    .join('\n')
}

/** 前后时间线：只给段行，不给块（控制 token） */
function contextDay(blocks: EventBlock[], dateKey: string, label: string): AiMergeContextDay | null {
  const list = activeBlocksOfDay(blocks, dateKey)
  if (list.length === 0) return null
  const segs = buildBaseSegments(list, dateKey)
  if (segs.length === 0) return null
  return { dateKey, label, segments: segs.map(segmentLine) }
}

function shiftDayKey(dateKey: string, deltaDays: number): string {
  const d = new Date(`${dateKey}T00:00:00`)
  if (Number.isNaN(d.getTime())) return dateKey
  d.setDate(d.getDate() + deltaDays)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

/** 定向回溯：更早的天里 topic 与本天基线重合的段（最多 3 天 / 6 段） */
function lookedBackDays(blocks: EventBlock[], dateKey: string, baseTopics: Set<string>): AiMergeContextDay[] {
  if (baseTopics.size === 0) return []
  const out: AiMergeContextDay[] = []
  let segmentBudget = AI_MERGE_LOOKBACK_SEGMENTS
  for (let delta = 2; delta <= AI_MERGE_LOOKBACK_DAYS; delta++) {
    if (out.length >= 3 || segmentBudget <= 0) break
    const dk = shiftDayKey(dateKey, -delta)
    const list = activeBlocksOfDay(blocks, dk)
    if (list.length === 0) continue
    const segs = buildBaseSegments(list, dk).filter((s) => baseTopics.has(s.topic))
    if (segs.length === 0) continue
    const take = segs.slice(0, Math.min(segmentBudget, 3))
    segmentBudget -= take.length
    out.push({
      dateKey: dk,
      label: `${dk}（${delta} 天前）`,
      segments: take.map(segmentLine),
    })
  }
  return out
}

/** 数据缺口：相邻块之间 ≥15 分钟的空窗（首块前 / 末块后不算，交给 warnings 语义） */
function gapLines(dayBlocks: EventBlock[]): string[] {
  const list = dayBlocks.filter((b) => !b.invalidAt).sort(byStartAsc)
  const lines: string[] = []
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1]
    const cur = list[i]
    const gapMin = Math.round((Date.parse(cur.startAt) - Date.parse(prev.endAt)) / 60_000)
    if (gapMin >= 15) {
      const pad = (iso: string): string => {
        const d = new Date(iso)
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      }
      lines.push(`${pad(prev.endAt)}-${pad(cur.startAt)} 无记录（${gapMin} 分钟）`)
    }
    if (lines.length >= 6) break
  }
  return lines
}

function dayLabelOf(dateKey: string): string {
  const d = new Date(`${dateKey}T00:00:00`)
  if (Number.isNaN(d.getTime())) return ''
  const week = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'][d.getDay()]
  return week
}

function buildPromptInput(
  dateKey: string,
  dayBlocks: EventBlock[],
  baseSegments: AiWorkSegment[],
  chunkSegments: AiWorkSegment[],
  allBlocks: EventBlock[],
  profile: MemoryProfile | null,
  notes: string[],
): AiMergePromptInput {
  const chunkBlockIds = new Set(chunkSegments.flatMap((s) => s.blockIds))
  const chunkBlocks = dayBlocks.filter((b) => chunkBlockIds.has(b.id))
  const baseTopics = new Set(baseSegments.map((s) => s.topic))
  const inputNotes = notes.slice()
  if (baseSegments.length > chunkSegments.length) {
    inputNotes.push(`本次只整理了其中 ${chunkBlocks.length} 个块（共 ${dayBlocks.length} 个），缺口属于其他批次`)
  }
  return {
    dateKey,
    dayLabel: dayLabelOf(dateKey),
    profileText: profileSummaryText(profile),
    lexiconText: lexiconLines(),
    casesText: caseLines(),
    prevDay: contextDay(allBlocks, shiftDayKey(dateKey, -1), '前一天') ?? undefined,
    nextDay: contextDay(allBlocks, shiftDayKey(dateKey, 1), '后一天') ?? undefined,
    lookedBack: lookedBackDays(allBlocks, dateKey, baseTopics),
    baseSegments: chunkSegments.map(segmentLine),
    blocks: chunkBlocks.map(blockLine),
    gaps: chunkSegments === baseSegments ? gapLines(chunkBlocks) : [],
    notes: inputNotes,
  }
}

/** 按基线段切批：单批 ≤48 块，绝不把一段拆到两个批次（Episode 单段 ≤40 块，安全） */
function chunkBaseSegments(baseSegments: AiWorkSegment[]): AiWorkSegment[][] {
  const chunks: AiWorkSegment[][] = []
  let cur: AiWorkSegment[] = []
  let count = 0
  for (const seg of baseSegments) {
    if (cur.length > 0 && count + seg.blockIds.length > AI_MERGE_MAX_BLOCKS) {
      chunks.push(cur)
      cur = []
      count = 0
    }
    cur.push(seg)
    count += seg.blockIds.length
  }
  if (cur.length > 0) chunks.push(cur)
  return chunks
}

/* ============================== AI 输出收敛 ============================== */

interface RawSegment {
  key: string
  title: string
  topic: string
  category: WorkCategory
  blockIds: string[]
  confidence: number
  basis: string[]
}

interface RawRelation {
  type: AiMergeRelationType
  aKey: string
  bKey: string
  switches?: number
  evidence: string[]
  confidence: number
}

interface CoercedOutput {
  overview: string
  narrative: string
  segments: RawSegment[]
  relations: RawRelation[]
  continuations: { segKey: string; from: string; evidence: string[] }[]
  focusChains: AiFocusChain[]
  warnings: string[]
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function strArray(v: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== 'string') continue
    const t = truncateText(item, maxLen)
    if (t && !out.includes(t)) out.push(t)
    if (out.length >= maxItems) break
  }
  return out
}

function clamp01(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return 0.5
  return Math.min(1, Math.max(0, n))
}

/**
 * 输出校验（spec §6.3 E7）：任何一条不满足就「整条丢弃」，绝不做尽量解析。
 * - 段：只接受输入里出现过的块 id；每块只能出现在一段；空段丢弃。
 * - 关系：两端段 key 必须存在，枚举合法，自环丢弃。
 * - 跨天接续：from 必须是「日期#段序号」且能映射回上下文段（段 id 由调用方传 refMap）。
 */
function coerceOutput(
  raw: unknown,
  knownBlockIds: Set<string>,
  refMap: Map<string, string>,
  baseTitleByBlock: Map<string, string>,
): CoercedOutput | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const rawSegments = Array.isArray(rec.segments) ? rec.segments : []
  const segments: RawSegment[] = []
  const claimed = new Set<string>()
  const keyMap = new Map<string, string>()
  const fallbackTitleByBlock = baseTitleByBlock

  for (const item of rawSegments.slice(0, 12)) {
    const s = asRecord(item)
    if (!s) continue
    const rawKey = typeof s.key === 'string' ? s.key.trim() : ''
    const key = rawKey || `s${segments.length + 1}`
    if (keyMap.has(key)) continue
    const rawBlocks = Array.isArray(s.blocks) ? s.blocks : []
    const blockIds: string[] = []
    for (const bid of rawBlocks) {
      if (typeof bid !== 'string' || !knownBlockIds.has(bid)) continue
      if (claimed.has(bid)) continue
      claimed.add(bid)
      blockIds.push(bid)
    }
    if (blockIds.length === 0) continue
    const title = truncateText(typeof s.title === 'string' ? s.title.trim() : '', BLOCK_TITLE_MAX)
    if (!title) continue
    const fallbackTitle = fallbackTitleByBlock.get(blockIds[0]) ?? title
    const category = toCategory(typeof s.category === 'string' ? s.category : '', '其他')
    segments.push({
      key,
      title,
      topic: normTopic(typeof s.topic === 'string' ? s.topic : '', title || fallbackTitle),
      category,
      blockIds,
      confidence: clamp01(s.confidence),
      basis: [],
    })
    keyMap.set(key, key)
  }
  if (segments.length === 0) return null

  // 覆盖补齐：AI 漏掉的块按时间就近并进同分类/相邻段，实在并不进去就单独成段
  const leftover = [...knownBlockIds].filter((id) => !claimed.has(id))
  if (leftover.length > 0) {
    fillCoverage(segments, leftover, baseTitleByBlock)
  }

  const relations: RawRelation[] = []
  const rawRelations = Array.isArray(rec.relations) ? rec.relations : []
  for (const item of rawRelations.slice(0, 16)) {
    const r = asRecord(item)
    if (!r) continue
    const type = typeof r.type === 'string' ? r.type : ''
    if (!RELATION_TYPES.includes(type as AiMergeRelationType)) continue
    const aKey = typeof r.a === 'string' ? r.a : ''
    const bKey = typeof r.b === 'string' ? r.b : ''
    if (!keyMap.has(aKey) || !keyMap.has(bKey) || aKey === bKey) continue
    relations.push({
      type: type as AiMergeRelationType,
      aKey,
      bKey,
      switches: Number.isFinite(r.switches) ? Math.max(0, Math.round(Number(r.switches))) : undefined,
      evidence: strArray(r.evidence, 3, 40),
      confidence: clamp01(r.confidence),
    })
  }

  const continuations: CoercedOutput['continuations'] = []
  const rawContinuations = Array.isArray(rec.continuations) ? rec.continuations : []
  for (const item of rawContinuations.slice(0, 6)) {
    const c = asRecord(item)
    if (!c) continue
    const segKey = typeof c.seg === 'string' ? c.seg : ''
    const from = typeof c.from === 'string' ? c.from.trim() : ''
    if (!keyMap.has(segKey) || !refMap.has(from)) continue
    continuations.push({ segKey, from, evidence: strArray(c.evidence, 2, 40) })
  }

  const focusChains: AiFocusChain[] = []
  const rawChains = Array.isArray(rec.focusChains) ? rec.focusChains : []
  for (const item of rawChains.slice(0, 2)) {
    const c = asRecord(item)
    if (!c) continue
    const title = truncateText(typeof c.title === 'string' ? c.title.trim() : '', BLOCK_TITLE_MAX)
    const blocks = strArray(c.blocks, 40, 40).filter((id) => knownBlockIds.has(id) && claimed.has(id))
    if (!title || blocks.length === 0) continue
    focusChains.push({
      id: `fc_${focusChains.length + 1}`,
      title,
      topic: typeof c.topic === 'string' ? normTopic(c.topic, title) : undefined,
      blockIds: blocks,
      kind: c.kind === 'side' ? 'side' : 'main',
      summary: typeof c.summary === 'string' ? truncateText(c.summary, 60) : undefined,
    })
  }

  const overview = typeof rec.overview === 'string' ? truncateText(rec.overview, 80) : ''
  const narrative = typeof rec.narrative === 'string' ? truncateText(rec.narrative, 200) : ''
  return {
    overview: overview || segments[0].title,
    narrative,
    segments,
    relations,
    continuations,
    focusChains,
    warnings: strArray(rec.warnings, 5, 60),
  }
}

/** 把漏掉的块塞进最合适的一段：优先同分类且时间相邻的段，否则单块成段 */
function fillCoverage(
  segments: RawSegment[],
  leftover: string[],
  baseTitleByBlock: Map<string, string>,
): void {
  for (const id of leftover) {
    const title = truncateText(baseTitleByBlock.get(id) ?? '', BLOCK_TITLE_MAX) || '未归类片段'
    // 单块成段风险最低（不篡改 AI 的分段意图），交给后续「碎块合并」逻辑处理
    segments.push({
      key: `fill_${id.slice(-6)}`,
      title,
      topic: normTopic('', title),
      category: '其他',
      blockIds: [id],
      confidence: 0.3,
      basis: ['AI 未覆盖，框架补齐'],
    })
  }
}

/* ============================== 融合判定（五条件 + 交替证据） ============================== */

interface Piece {
  baseId: string
  base: AiWorkSegment
  blockIds: string[]
  whole: boolean
  startAt: string
  endAt: string
  minutes: number
}

interface DraftFinal {
  key: string
  title: string
  topic: string
  category: WorkCategory
  blockIds: string[]
  confidence: number
  basis: string[]
  pieces: Piece[]
  /** 仅当 pieces ≥2 且本地条件通过、Stage B 也通过时才有值 */
  fuse?: AiMergeFuseConditions
}

function piecesOfDraft(blockIds: string[], baseSegments: AiWorkSegment[], byId: Map<string, EventBlock>): Piece[] {
  const wanted = new Set(blockIds)
  const pieces: Piece[] = []
  for (const base of baseSegments) {
    const hit = base.blockIds.filter((id) => wanted.has(id))
    if (hit.length === 0) continue
    const blocks = hit.map((id) => byId.get(id)).filter((b): b is EventBlock => !!b).sort(byStartAsc)
    if (blocks.length === 0) continue
    const startAt = blocks[0].startAt
    const endAt = blocks[blocks.length - 1].endAt
    pieces.push({
      baseId: base.id,
      base,
      blockIds: hit,
      whole: hit.length === base.blockIds.length,
      startAt,
      endAt,
      minutes: blocks.reduce((sum, b) => sum + minutesOf(b.startAt, b.endAt), 0),
    })
  }
  return pieces.sort(byStartAsc)
}

/** 两条线在时间轴上交替的次数（≥2 即并行证据；同一时刻不重复计） */
function alternationCount(a: EventBlock[], b: EventBlock[]): number {
  const tagged = [
    ...a.map((x) => ({ t: Date.parse(x.startAt), line: 'a' as const })),
    ...b.map((x) => ({ t: Date.parse(x.startAt), line: 'b' as const })),
  ].sort((x, y) => x.t - y.t)
  let switches = 0
  let last: 'a' | 'b' | null = null
  for (const item of tagged) {
    if (last && item.line !== last) switches++
    last = item.line
  }
  return switches
}

/** 五条件（spec §3.2）：全部满足才允许「落盘级融合」 */
function computeFuseConditions(
  pieces: Piece[],
  draftBlockIds: Set<string>,
  dayBlocks: EventBlock[],
  byId: Map<string, EventBlock>,
): AiMergeFuseConditions & { allowed: boolean } {
  if (pieces.length < 2) {
    return { sameDay: true, gapMinutes: 0, noBlocksInGap: false, sameTask: false, noParallel: false, allowed: false }
  }
  let maxGapMin = 0
  let blocksInGap = 0
  for (let i = 1; i < pieces.length; i++) {
    const prev = pieces[i - 1]
    const cur = pieces[i]
    const gapMs = Date.parse(cur.startAt) - Date.parse(prev.endAt)
    maxGapMin = Math.max(maxGapMin, Math.max(0, Math.round(gapMs / 60_000)))
    const gapStart = Date.parse(prev.endAt)
    const gapEnd = Date.parse(cur.startAt)
    for (const b of dayBlocks) {
      if (draftBlockIds.has(b.id)) continue
      const t = Date.parse(b.startAt)
      if (t >= gapStart && t < gapEnd) blocksInGap++
    }
  }
  // 并行证据：任意两段成员块在时间上交替 ≥2 次
  let switches = 0
  for (let i = 0; i < pieces.length; i++) {
    for (let j = i + 1; j < pieces.length; j++) {
      const a = pieces[i].blockIds.map((id) => byId.get(id)).filter((b): b is EventBlock => !!b)
      const b = pieces[j].blockIds.map((id) => byId.get(id)).filter((x): x is EventBlock => !!x)
      switches = Math.max(switches, alternationCount(a, b))
    }
  }
  const sameDay = pieces.every((p) => p.blockIds.every((id) => (byId.get(id)?.dateKey ?? '') === (byId.get(pieces[0].blockIds[0])?.dateKey ?? '')))
  const conditions: AiMergeFuseConditions & { allowed: boolean } = {
    sameDay,
    gapMinutes: maxGapMin,
    noBlocksInGap: blocksInGap === 0,
    sameTask: true,
    noParallel: switches < 2,
    allowed: sameDay && maxGapMin <= FUSE_MAX_GAP_MIN && blocksInGap === 0 && switches < 2,
  }
  return conditions
}

/** Stage B 候选行：相邻两段（同一融合候选的相邻 piece） */
function fuseCandidateLines(pieces: Piece[], byId: Map<string, EventBlock>): AiMergeFuseCandidateLine[] {
  const out: AiMergeFuseCandidateLine[] = []
  for (let i = 1; i < pieces.length; i++) {
    const a = pieces[i - 1]
    const b = pieces[i]
    const aBlocks = a.blockIds.map((id) => byId.get(id)).filter((x): x is EventBlock => !!x)
    const bBlocks = b.blockIds.map((id) => byId.get(id)).filter((x): x is EventBlock => !!x)
    const outputs = new Set(a.base.blockIds.flatMap((id) => (byId.get(id)?.outputs ?? []).map((o) => o.name)))
    const shared = b.base.blockIds
      .flatMap((id) => (byId.get(id)?.outputs ?? []).map((o) => o.name))
      .filter((name) => outputs.has(name))
    out.push({
      aRef: a.base.id,
      bRef: b.base.id,
      aTitle: a.base.title,
      bTitle: b.base.title,
      gapMinutes: Math.max(0, Math.round((Date.parse(b.startAt) - Date.parse(a.endAt)) / 60_000)),
      blocksInGap: 0,
      switches: alternationCount(aBlocks, bBlocks),
      categorySame: a.base.category === b.base.category,
      sharedOutputs: [...new Set(shared)].slice(0, 3),
    })
  }
  return out
}

/** 调 Stage B：返回 label → 是否可融合（key = `aRef|bRef`）；校验不可用返回 null（保守不融合） */
async function verifyFuseCandidates(
  ai: AISettings,
  candidates: AiMergeFuseCandidateLine[],
  dateKey: string,
  settings: MemorySettings,
): Promise<Map<string, { sameTask: boolean; parallel: boolean; reason: string }> | null> {
  if (candidates.length === 0) return new Map()
  if (aiMergeBudgetLeft(settings, dateKey) <= 0) return null
  const raw = await requestAiMergeJson(ai, buildAiMergeVerifyPrompt(), buildAiMergeVerifyUserPrompt(candidates), {
    ...AI_MERGE_STAGE_B,
    // 「AI 交互记录」里区分 Stage B 融合校验
    kind: 'merge-verify',
  })
  if (!raw) return null
  const rec = asRecord(raw)
  const list = rec && Array.isArray(rec.verdicts) ? rec.verdicts : []
  const out = new Map<string, { sameTask: boolean; parallel: boolean; reason: string }>()
  for (const item of list) {
    const v = asRecord(item)
    if (!v) continue
    const a = typeof v.a === 'string' ? v.a : ''
    const b = typeof v.b === 'string' ? v.b : ''
    if (!a || !b) continue
    out.set(`${a}|${b}`, {
      sameTask: v.sameTask === true,
      parallel: v.parallel === true,
      reason: typeof v.reason === 'string' ? truncateText(v.reason, 40) : '',
    })
  }
  return out
}


/* ============================== 段/op 装配 ============================== */

interface FinalizeOutcome {
  segments: AiWorkSegment[]
  ops: AiMergeOp[]
  relations: AiRelation[]
  parallelGroups: string[][]
}

const RELATION_REASON: Record<AiMergeRelationType, string> = {
  'same-line': '同一件事的两段（被间隔/被打断），只关联不融合',
  continued: '跨天接续',
  parallel: '并行推进的两条任务线',
  interrupted: '一段被另一段打断',
}

/**
 * 草稿 → 最终段 + 操作清单 + 关联。
 *
 * 装配规则（spec §3）：
 * - 一个基线段被 AI 拆成多片 → 第一片沿用基线 id（保留"原段"语义），其余片生成 `sp_*`，
 *   每片产出一条 split op；
 * - 多段合成一段（且已过五条件 + Stage B）→ 生成 `m_*`，产出一条 fuse op；
 * - 单段原样保留但标题/主题变了 → rename op；
 * - 关联产物只挂 relations，不动块归属。
 */
function finalizeDrafts(
  drafts: DraftFinal[],
  baseSegments: AiWorkSegment[],
  relationsRaw: RawRelation[],
  continuationsRaw: CoercedOutput['continuations'],
  dateKey: string,
  refMap: Map<string, string>,
): FinalizeOutcome {
  let opSeq = 0
  const nextOpId = () => `op${++opSeq}`
  const ops: AiMergeOp[] = []
  const usedIds = new Set<string>()

  // 1) 基线段 → 片段引用（按时间排序，记录片段在其基线段内的序号）
  const entriesByBase = new Map<string, { draftKey: string; piece: Piece }[]>()
  for (const draft of drafts) {
    for (const piece of draft.pieces) {
      const list = entriesByBase.get(piece.baseId) ?? []
      list.push({ draftKey: draft.key, piece })
      entriesByBase.set(piece.baseId, list)
    }
  }
  const idxByPiece = new Map<Piece, number>()
  for (const list of entriesByBase.values()) {
    list.sort((x, y) => byStartAsc(x.piece, y.piece))
    list.forEach((e, i) => idxByPiece.set(e.piece, i))
  }

  // 2) 片段 id：同一基线段按时间，第一片沿用基线 id，其余生成
  const pieceIdsByBase = new Map<string, string[]>()
  for (const base of baseSegments) {
    const list = entriesByBase.get(base.id) ?? []
    pieceIdsByBase.set(
      base.id,
      list.map((e, i) => (i === 0 ? base.id : `sp_${compactStamp(e.piece.startAt)}_${hashOfBlocks(e.piece.blockIds)}`)),
    )
  }
  const pieceIdOf = (draftKey: string, piece: Piece): string => {
    const list = entriesByBase.get(piece.baseId) ?? []
    const idx = list.findIndex((e) => e.draftKey === draftKey && e.piece === piece)
    const ids = pieceIdsByBase.get(piece.baseId) ?? []
    return ids[idx < 0 ? 0 : idx] ?? piece.baseId
  }

  // 3) 草稿 → 最终段 + split/fuse/rename
  const finalIds = new Map<string, string>()
  /** 同一基线段的多个 AI 片 → 聚合为一条 split op（避免「A 拆出 A」刷屏） */
  const splitGroups = new Map<string, { blockIds: string[]; titles: string[]; ids: string[]; confidence: number }>()
  const segments: AiWorkSegment[] = []
  for (const draft of drafts) {
    const bases = new Set(draft.pieces.map((p) => p.baseId))
    const multiBase = bases.size > 1
    const pieceIds = draft.pieces.map((p) => pieceIdOf(draft.key, p))
    const first = draft.pieces[0]
    const last = draft.pieces[draft.pieces.length - 1]
    let sid: string
    if (multiBase) sid = `m_${compactStamp(first.startAt)}_${hashOfBlocks(draft.blockIds)}`
    else if (draft.pieces.length === 1) sid = pieceIds[0]
    else sid = draft.pieces[0].baseId
    if (usedIds.has(sid)) sid = `${sid}_${shortHash(draft.key, 4)}`
    usedIds.add(sid)
    finalIds.set(draft.key, sid)

    segments.push({
      id: sid,
      title: draft.title,
      topic: draft.topic,
      blockIds: draft.blockIds.slice(),
      startAt: first.startAt,
      endAt: last.endAt,
      minutes: Math.round(draft.pieces.reduce((sum, p) => sum + p.minutes, 0)),
      spanMinutes: minutesOf(first.startAt, last.endAt),
      category: draft.category,
      relations: [],
      confidence: draft.confidence,
      basis: draft.basis,
      opIds: [],
      source: multiBase ? 'merged' : draft.pieces[0].whole ? 'local' : 'ai',
    })

    // split：该片不是基线段的第一个片（第一片沿用基线 id，视为"原段剩余部分"）
    if (draft.pieces.length === 1) {
      const piece = draft.pieces[0]
      const idx = idxByPiece.get(piece) ?? 0
      if (idx > 0) {
        const group = splitGroups.get(piece.baseId) ?? { blockIds: [], titles: [], ids: [], confidence: 0 }
        group.blockIds.push(...piece.blockIds)
        group.titles.push(draft.title)
        group.ids.push(sid)
        group.confidence = Math.max(group.confidence, draft.confidence)
        splitGroups.set(piece.baseId, group)
      } else if (piece.whole && (draft.title !== piece.base.title || draft.topic !== piece.base.topic)) {
        ops.push({
          id: nextOpId(),
          op: 'rename',
          reason: `AI 按内容给了更准确的叫法（原「${piece.base.title}」）`,
          confidence: draft.confidence,
          segment: sid,
          title: draft.title,
          topic: draft.topic,
        })
      }
    }

    // fuse：跨基线段的合成（条件在上游已校验，缺 fuse 说明上游漏了，这里直接跳过不写）
    if (multiBase && draft.fuse) {
      ops.push({
        id: nextOpId(),
        op: 'fuse',
        reason: `同一件事被间隔开，条件满足（空隙 ${draft.fuse.gapMinutes} 分钟、交替 ${draft.fuse.noParallel ? '无' : '有'} 并行证据），合并为「${draft.title}」`,
        confidence: draft.confidence,
        segments: pieceIds,
        newSegmentId: sid,
        title: draft.title,
        topic: draft.topic,
        conditions: draft.fuse,
      })
    }
  }

  // 3.5) 拆分聚合：一个基线段的多个 AI 片只产出一条可采纳的操作
  for (const [baseId, group] of splitGroups) {
    const baseSeg = baseSegments.find((seg) => seg.id === baseId)
    if (!baseSeg) continue
    const names: string[] = []
    for (const rawTitle of group.titles) {
      const name = rawTitle.trim()
      if (!name) continue
      if (normName(name) === normName(baseSeg.title)) continue
      if (names.includes(name)) continue
      names.push(name)
    }
    const count = group.ids.length + 1
    const distinct = names.length > 0
    ops.push({
      id: nextOpId(),
      op: 'split',
      reason: distinct
        ? `AI 判定「${baseSeg.title}」里混着 ${count} 件不同的事，按内容拆开`
        : `AI 把这 ${group.blockIds.length} 块按时间切成 ${count} 段，仍是同一件事（只关联、不融合）`,
      confidence: round2(group.confidence),
      from: baseId,
      blockIds: [...new Set(group.blockIds)],
      newSegmentId: group.ids[0],
      title: distinct ? names.join(' / ') : baseSeg.title,
      topic: baseSeg.topic,
      summary: distinct
        ? `拆成 ${count} 段：${names.join(' / ')}`
        : `按时间切成 ${count} 段（任务名不变，只做分段与关联）`,
    })
  }

  // 4) 关联（虚拟层：不动物理块）
  const segById = new Map(segments.map((s) => [s.id, s]))
  const pushRef = (sid: string, ref: AiRelationRef) => {
    const seg = segById.get(sid)
    if (seg) seg.relations.push(ref)
  }
  const relations: AiRelation[] = []
  const parallelGroups: string[][] = []
  let relSeq = 0
  const createdAt = nowIso()

  for (const raw of relationsRaw) {
    const aId = finalIds.get(raw.aKey)
    const bId = finalIds.get(raw.bKey)
    if (!aId || !bId || aId === bId) continue
    const id = `rel${++relSeq}`
    const switches = raw.type === 'parallel' ? Math.max(0, raw.switches ?? 0) : raw.switches
    const reason = raw.evidence.join('；') || RELATION_REASON[raw.type]
    relations.push({
      id,
      a: { segmentId: aId, dateKey },
      b: { segmentId: bId, dateKey },
      type: raw.type,
      switches,
      reason,
      confidence: raw.confidence,
      createdAt,
    })
    pushRef(aId, { relationId: id, type: raw.type, otherSegmentId: bId, switches })
    pushRef(bId, { relationId: id, type: raw.type, otherSegmentId: aId, switches })
    ops.push({
      id: nextOpId(),
      op: 'relate',
      reason,
      confidence: raw.confidence,
      a: aId,
      b: bId,
      aKind: 'segment',
      bKind: 'segment',
      relation: raw.type,
      switches,
      evidence: raw.evidence,
    })
    if (raw.type === 'parallel') parallelGroups.push([aId, bId])
  }

  for (const cont of continuationsRaw) {
    const aId = finalIds.get(cont.segKey)
    const bSegId = refMap.get(cont.from)
    const bDateKey = cont.from.split('#')[0]
    if (!aId || !bSegId || !bDateKey || bDateKey === dateKey) continue
    const id = `rel${++relSeq}`
    const reason = cont.evidence.join('；') || RELATION_REASON.continued
    relations.push({
      id,
      a: { segmentId: aId, dateKey },
      b: { segmentId: bSegId, dateKey: bDateKey },
      type: 'continued',
      reason,
      confidence: 0.7,
      createdAt,
    })
    pushRef(aId, { relationId: id, type: 'continued', otherSegmentId: bSegId, otherDateKey: bDateKey })
    ops.push({
      id: nextOpId(),
      op: 'relate',
      reason,
      confidence: 0.7,
      a: aId,
      b: `${bDateKey}#${bSegId}`,
      aKind: 'segment',
      bKind: 'segment',
      relation: 'continued',
      evidence: cont.evidence,
    })
  }

  // 5) 段 ← opIds 回填（撤销/埋点需要知道某段是哪个操作产出的）
  for (const op of ops) {
    const targets: string[] = []
    if (op.op === 'fuse' || op.op === 'split') targets.push(op.newSegmentId)
    else if (op.op === 'rename') targets.push(op.segment)
    else {
      targets.push(op.a)
      if (op.bKind === 'segment' && !op.b.includes('#')) targets.push(op.b)
    }
    for (const sid of targets) {
      const seg = segById.get(sid)
      if (seg && !seg.opIds.includes(op.id)) seg.opIds.push(op.id)
    }
  }

  return { segments, ops, relations, parallelGroups }
}

/* ============================== AI 草稿构建 ============================== */

/** 把框架补齐的碎段并回最合适的草稿：优先同一本地工作段，其次时间最近 */
function buildDrafts(
  coerced: CoercedOutput,
  chunkBlocks: EventBlock[],
  baseSegments: AiWorkSegment[],
  byId: Map<string, EventBlock>,
  keyPrefix: string,
): DraftFinal[] {
  const aiSegs = coerced.segments.filter((s) => !s.key.startsWith('fill_'))
  const drafts: DraftFinal[] = aiSegs.map((s) => ({
    key: `${keyPrefix}${s.key}`,
    title: s.title,
    topic: s.topic,
    category: s.category,
    blockIds: s.blockIds.slice(),
    confidence: s.confidence,
    basis: ['AI 判定同类工作'],
    pieces: [],
  }))
  if (drafts.length === 0) return drafts

  const baseOfBlock = new Map<string, string>()
  for (const base of baseSegments) for (const id of base.blockIds) baseOfBlock.set(id, base.id)
  const claimed = new Set(drafts.flatMap((d) => d.blockIds))
  const leftover = chunkBlocks.filter((b) => !claimed.has(b.id)).map((b) => b.id)
  const ctx = buildRefMapFromBase(baseSegments)
  for (const id of leftover) {
    const baseId = baseOfBlock.get(id) ?? ''
    let target = drafts.find((d) => d.blockIds.some((bid) => baseOfBlock.get(bid) === baseId))
    if (!target) {
      const t = Date.parse(byId.get(id)?.startAt ?? '')
      let best: { d: DraftFinal; gap: number } | null = null
      for (const d of drafts) {
        for (const bid of d.blockIds) {
          const gap = Math.abs(Date.parse(byId.get(bid)?.startAt ?? '') - t)
          if (!best || gap < best.gap) best = { d, gap }
        }
      }
      target = best?.d
    }
    if (target) {
      target.blockIds.push(id)
      target.basis.push('AI 漏块由框架并回')
    } else {
      drafts.push({
        key: `${keyPrefix}fill_${id.slice(-6)}`,
        title: truncateText(ctx.get(id) ?? '', BLOCK_TITLE_MAX) || '未归类片段',
        topic: normTopic('', '未归类片段'),
        category: '其他',
        blockIds: [id],
        confidence: 0.3,
        basis: ['AI 未覆盖，单块成段'],
        pieces: [],
      })
    }
  }

  // 计算片段（AI 的段 → 落在哪些本地工作段上）
  for (const draft of drafts) {
    draft.pieces = piecesOfDraft(draft.blockIds, baseSegments, byId)
  }
  return drafts.filter((d) => d.pieces.length > 0)
}

/** 基线段的「块 id → 基线段标题」，给缺块兜底命名 */
function buildRefMapFromBase(baseSegments: AiWorkSegment[]): Map<string, string> {
  const map = new Map<string, string>()
  for (const seg of baseSegments) for (const id of seg.blockIds) map.set(id, seg.title)
  return map
}

/** 拆开：AI 想融合但条件/校验没过 → 按片还原，并记一条 same-line 关联 */
function explodeDraft(draft: DraftFinal, reason: string): { drafts: DraftFinal[]; relations: RawRelation[] } {
  const drafts = draft.pieces.map((piece) => ({
    key: `${draft.key}__${piece.baseId}`,
    title: piece.base.title,
    topic: piece.base.topic,
    category: piece.base.category,
    blockIds: piece.blockIds.slice(),
    confidence: round2(draft.confidence * 0.9),
    basis: [reason],
    pieces: [piece],
  }))
  const relations: RawRelation[] = []
  for (let i = 1; i < drafts.length; i++) {
    relations.push({
      type: 'same-line',
      aKey: drafts[i - 1].key,
      bKey: drafts[i].key,
      evidence: [reason],
      confidence: round2(draft.confidence * 0.9),
    })
  }
  return { drafts, relations }
}

/* ============================== 主入口 ============================== */

export interface AiMergeAnalyzeParams {
  dateKey: string
  /** 当前已持有的事件块（含历史，用来取前后天上下文） */
  blocks: Record<string, EventBlock>
  profile: MemoryProfile | null
  settings: MemorySettings
  ai: AISettings
}

export type AiMergeSkipReason = 'too-few-blocks' | 'no-ai' | 'base-empty' | 'budget' | 'ai-failed'

export interface AiMergeAnalyzeOutcome {
  ok: boolean
  result?: AiMergeDayResult
  skipped?: AiMergeSkipReason
  message?: string
}

/**
 * 分析一天：本地基线 → Stage A 分段 → 五条件 + Stage B 校验 → 装配段/op/关联。
 * 任何一步失败都不返回半成品（调用方只会拿到 ok=false 或完整 result）。
 */
export async function analyzeDayWithAI(p: AiMergeAnalyzeParams): Promise<AiMergeAnalyzeOutcome> {
  const allBlocks = Object.values(p.blocks)
  const dayBlocks = activeBlocksOfDay(allBlocks, p.dateKey).sort(byStartAsc)
  if (dayBlocks.length < AI_MERGE_MIN_BLOCKS) {
    return { ok: false, skipped: 'too-few-blocks', message: `当天只有 ${dayBlocks.length} 个事件块，用「合并」手工整理更合适` }
  }
  if (!isMemoryAIUsable(p.ai)) return { ok: false, skipped: 'no-ai', message: '尚未配置 AI（设置 → AI 与接口）' }
  if (aiMergeBudgetLeft(p.settings, p.dateKey) <= 0) {
    return { ok: false, skipped: 'budget', message: '今日 AI 整理次数已用完（可在设置里调）' }
  }

  const base = buildBaseSegments(dayBlocks, p.dateKey)
  if (base.length === 0) return { ok: false, skipped: 'base-empty', message: '本地还聚不出工作段，请先同步记录' }

  const byId = new Map(dayBlocks.map((b) => [b.id, b]))
  const chunks = chunkBaseSegments(base)
  const drafts: DraftFinal[] = []
  const relationsAll: RawRelation[] = []
  const continuationsAll: CoercedOutput['continuations'] = []
  const focusChains: AiFocusChain[] = []
  const warnings = new Set<string>()
  const overviews: string[] = []
  const narratives: string[] = []
  let failedChunks = 0
  let failedBlocks = 0
  let chunkSeq = chunks.length
  const refMap = new Map<string, string>()

  /**
   * 跑一批（一批 = 若干基线工作段，合计 ≤ AI_MERGE_MAX_BLOCKS 个块）。
   * 返回本批覆盖的块数；失败返回 null（由调用方决定是否拆半重试）。
   */
  const processChunk = async (chunk: AiWorkSegment[], seq: number): Promise<number | null> => {
    const chunkBlockIds = chunk.flatMap((s) => s.blockIds)
    if (aiMergeBudgetLeft(p.settings, p.dateKey) <= 0) {
      warnings.add('今日 AI 整理调用次数已用完，后面的时段还没整理（可在设置里调高上限）')
      return null
    }
    const input = buildPromptInput(p.dateKey, dayBlocks, base, chunk, allBlocks, p.profile, [])
    const prevDay = input.prevDay
    const nextDay = input.nextDay
    for (const day of [prevDay, nextDay, ...input.lookedBack]) {
      if (!day) continue
      day.segments.forEach((s, i) => refMap.set(`${day.dateKey}#${i + 1}`, s.ref))
    }
    bumpAiMergeCall(p.dateKey)
    const raw = await requestAiMergeJson(p.ai, buildAiMergePrompt(), buildAiMergeUserPrompt(input), {
      ...AI_MERGE_STAGE_A,
      // 「AI 交互记录」里区分 Stage A 智能整理
      kind: 'merge',
    })
    if (!raw) return null
    const knownIds = new Set(chunkBlockIds)
    const coerced = coerceOutput(raw, knownIds, refMap, buildRefMapFromBase(base))
    if (!coerced) return null
    overviews.push(coerced.overview)
    if (coerced.narrative) narratives.push(coerced.narrative)
    for (const w of coerced.warnings) warnings.add(w)
    const prefix = `c${seq}_`
    const chunkBlocks = dayBlocks.filter((b) => knownIds.has(b.id))
    const chunkBase = base.filter((s) => chunk.includes(s))
    drafts.push(...buildDrafts(coerced, chunkBlocks, chunkBase, byId, prefix))
    for (const rel of coerced.relations) {
      relationsAll.push({ ...rel, aKey: `${prefix}${rel.aKey}`, bKey: `${prefix}${rel.bKey}` })
    }
    for (const cont of coerced.continuations) {
      continuationsAll.push({ ...cont, segKey: `${prefix}${cont.segKey}` })
    }
    for (const chain of coerced.focusChains) {
      focusChains.push({ ...chain, blockIds: chain.blockIds.filter((id) => knownIds.has(id)) })
    }
    return chunkBlockIds.length
  }

  for (let ci = 0; ci < chunks.length; ci++) {
    const chunk = chunks[ci]
    const total = chunk.reduce((n, s) => n + s.blockIds.length, 0)
    const done = await processChunk(chunk, ci)
    if (done !== null) continue
    // 失败的批次拆半再试一次：长 JSON 在部分供应商上会被截断，小批更稳
    if (chunk.length > 1) {
      const half = Math.ceil(chunk.length / 2)
      const halves = [chunk.slice(0, half), chunk.slice(half)]
      let recovered = 0
      for (const part of halves) {
        const partTotal = part.reduce((n, s) => n + s.blockIds.length, 0)
        const partDone = await processChunk(part, chunkSeq++)
        if (partDone !== null) recovered += partTotal
      }
      if (recovered < total) {
        failedChunks++
        failedBlocks += total - recovered
      }
      continue
    }
    failedChunks++
    failedBlocks += total
  }

  if (failedBlocks > 0) {
    warnings.add(
      `有 ${failedBlocks} 个记录这次没整理出结果（${failedChunks} 批没返回），这部分先按本地分段展示，可重试`,
    )
  }

  if (drafts.length === 0) {
    return {
      ok: false,
      skipped: 'ai-failed',
      message: failedChunks > 0 ? 'AI 没返回可用结果（可能是网络或额度问题），本次未整理' : 'AI 没给出可用的工作段，本次未整理',
    }
  }

  // 融合候选：先过五条件，再过 Stage B（校验不可用 → 保守不融合）
  const candidates: { draft: DraftFinal; lines: AiMergeFuseCandidateLine[]; cond: AiMergeFuseConditions }[] = []
  const ready: DraftFinal[] = []
  for (const draft of drafts) {
    if (draft.pieces.length < 2) {
      ready.push(draft)
      continue
    }
    const cond = computeFuseConditions(draft.pieces, new Set(draft.blockIds), dayBlocks, byId)
    if (!cond.allowed) {
      const exploded = explodeDraft(draft, `不满足融合条件（空隙 ${cond.gapMinutes} 分钟 / 穿插 ${cond.noParallel ? '无' : '有'} / 中间有记录 ${cond.noBlocksInGap ? '无' : '有'}）`)
      ready.push(...exploded.drafts)
      relationsAll.push(...exploded.relations)
      continue
    }
    candidates.push({ draft, lines: fuseCandidateLines(draft.pieces, byId), cond })
  }

  if (candidates.length > 0) {
    const verdicts = await verifyFuseCandidates(
      p.ai,
      candidates.flatMap((c) => c.lines),
      p.dateKey,
      p.settings,
    )
    if (!verdicts) warnings.add('融合二次校验不可用，已保守降级为关联')
    for (const cand of candidates) {
      let ok = verdicts !== null
      let why = verdicts === null ? '二次校验不可用，保守不融合' : ''
      for (const line of cand.lines) {
        const v = verdicts?.get(`${line.aRef}|${line.bRef}`)
        if (!v) {
          ok = false
          why = '二次校验未覆盖该候选，保守不融合'
          break
        }
        if (!v.sameTask || v.parallel) {
          ok = false
          why = v.reason ? `二次校验判为不同事：${v.reason}` : '二次校验判为不同事'
          break
        }
      }
      if (ok) {
        cand.draft.fuse = { ...cand.cond, sameTask: true }
        ready.push(cand.draft)
      } else {
        const exploded = explodeDraft(cand.draft, why)
        ready.push(...exploded.drafts)
        relationsAll.push(...exploded.relations)
      }
    }
  }

  const final = finalizeDrafts(ready, base, relationsAll, continuationsAll, p.dateKey, refMap)

  // 覆盖度：分批有失败时，用一句人话说清「哪些没整理到」，不暴露内部批次话术
  const coveredIds = new Set(final.segments.flatMap((s) => s.blockIds))
  const uncovered = dayBlocks.filter((b) => !coveredIds.has(b.id)).length
  if (uncovered > 0) {
    warnings.add(`还有 ${uncovered} 个记录没被这次整理覆盖，可点「重新分析」补上`)
  }

  const blockHashes: Record<string, string> = {}
  for (const b of dayBlocks) blockHashes[b.id] = mergeBlockHash(b)
  const confSum = final.segments.reduce((sum, s) => sum + (Number.isFinite(s.confidence) ? s.confidence : 0), 0)
  const confidence = round2(confSum / Math.max(1, final.segments.length))
  const result: AiMergeDayResult = {
    dateKey: p.dateKey,
    promptVer: `${AI_MERGE_PROMPT_VERSION}/${AI_MERGE_VERIFY_PROMPT_VERSION}`,
    model: p.ai.model,
    analyzedAt: nowIso(),
    batchId: `am_${shortHash(`${p.dateKey}${Date.now()}`, 8)}`,
    scope: { blockIds: dayBlocks.map((b) => b.id), blockHashes, range: 'day' },
    baseSegments: base,
    segments: final.segments,
    ops: final.ops,
    relations: final.relations,
    focusChains,
    analysis: {
      overview: clipOverview(joinOverviews(overviews)) || `今日 ${final.segments.length} 个工作段`,
      narrative: truncateText(narratives.join(' '), 220) || undefined,
      warnings: sanitizeUserWarnings([...warnings]).slice(0, 5),
      parallelGroups: final.parallelGroups,
    },
    confidence,
    status: 'fresh',
    acceptedOps: [],
  }
  return { ok: true, result }
}

/* ============================== 派生与落盘辅助 ============================== */

/** 结果是否已过期：成员块增删/改过一律 stale（spec §6.3 E8） */
export function isAiMergeStale(result: AiMergeDayResult, dayBlocks: EventBlock[]): boolean {
  if (result.status === 'stale') return true
  if (result.scope.blockIds.length !== dayBlocks.length) return true
  const map = new Map(dayBlocks.map((b) => [b.id, b]))
  for (const id of result.scope.blockIds) {
    const block = map.get(id)
    if (!block) return true
    if ((result.scope.blockHashes[id] ?? '') !== mergeBlockHash(block)) return true
  }
  return false
}

/**
 * 跨日/重生成时把前一份整理结果带过去（避免重算一天把整天的结果清空）：
 * 块没变 → 原样保留；块变了 → 标记 stale 等用户重整理。
 */
export function carryOverAiMerge(prev: { aiMerge?: AiMergeDayResult } | undefined, next: DayMemory, dayBlocks: EventBlock[]): void {
  const result = prev?.aiMerge
  if (!result) return
  if (isAiMergeStale(result, dayBlocks)) {
    next.aiMerge = { ...result, status: 'stale', staleReason: 'blocks-changed' }
  } else {
    next.aiMerge = result
  }
}

/** 融合落盘后，把结果里仍指向旧块 id 的段成员替换成新块（时间线呈现不断链） */
export function remapResultAfterFuse(result: AiMergeDayResult, op: AiMergeOp, newBlockId: string): AiMergeDayResult {
  if (op.op !== 'fuse') return result
  const oldIds = new Set(op.segments.flatMap((sid) => result.segments.find((s) => s.id === sid)?.blockIds ?? []))
  if (oldIds.size === 0) return result
  const segments = result.segments.map((seg) => {
    if (!seg.blockIds.some((id) => oldIds.has(id))) return seg
    const kept = seg.blockIds.filter((id) => !oldIds.has(id))
    if (kept.length === seg.blockIds.length) return seg
    return { ...seg, blockIds: kept.length > 0 ? [...kept, newBlockId] : [newBlockId] }
  })
  return { ...result, segments }
}
