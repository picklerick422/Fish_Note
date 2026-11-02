/**
 * 记忆层 AI 调用（段级综合 / 日记忆概述 / 画像事实抽取）。
 *
 * 与捕获链路的差别：
 * - 纯文本模型，不传图（图在原生侧分析，Web 只拿到帧卡）；
 * - 输出必须过本地校验：字段类型 / 枚举 / 长度全部收敛，任何一项不合法就整条丢弃
 *   （spec §5.5「不符合 schema 原生丢弃」的 Web 侧等价物），绝不做「尽量解析」；
 * - 失败返回 null，由 aggregate 回退本地模板 —— AI 不可用不影响记录。
 * - 所有调用走 enqueueAI 串行队列，避免打开页面时和捕获分析抢并发/预算。
 */
import { TAG_MAX_LEN, truncateTag } from './tag'
import type { AISettings } from '@/types'
import type {
  DayMemory,
  EventBlock,
  EventOutput,
  EventOutputType,
  FrameAnalysis,
  L0Frame,
  ProfileFactKind,
  ProjectThread,
} from '@/types/memory'
import type { WorkCategory } from '@/lib/classifier'
import {
  buildDaySummaryPrompt,
  buildDaySummaryUserPrompt,
  buildProfilePrompt,
  buildProfileUserPrompt,
  buildProjectSummaryPrompt,
  buildProjectSummaryUserPrompt,
  buildSegmentPrompt,
  buildSegmentUserPrompt,
  EVENT_OUTPUT_TYPES,
  MEMORY_CATEGORIES,
} from '@/ai/memoryPrompts'
import type { SegmentPrevBlock } from '@/ai/memoryPrompts'
import { enqueueAI } from '@/lib/aiQueue'
import { formatModelOutput, logAICall, logAIFailure } from '@/lib/aiLog'
import { buildAIHeaders } from '@/ai/opencodeSession'
import { isMemoryAIUsable } from '@/lib/memory/config'

/** 单次记忆 AI 调用超时：段级/日记忆都是短输出，45s 足够，超时即回退模板 */
export const MEMORY_AI_TIMEOUT_MS = 45_000
/** 失败重试次数（spec §12：非 JSON / schema 不符重试 1 次） */
const MEMORY_AI_ATTEMPTS = 2

/**
 * 记忆 AI 调用的 kind：写进「AI 交互记录」的分类标签，
 * History 里据此显示「记忆整理 · 智能整理/融合校验/段级综合…」并重建当时的提示词类别。
 */
export type MemoryAICallKind = 'segment' | 'day' | 'profile' | 'project' | 'merge' | 'merge-verify'

/** kind → 中文标签（记录 input 首行、History 展示用） */
const MEMORY_AI_KIND_LABEL: Record<MemoryAICallKind, string> = {
  segment: '段级综合',
  day: '日记忆概述',
  profile: '画像事实抽取',
  project: '项目线总结',
  merge: '智能整理',
  'merge-verify': '融合校验',
}

/** 段级 AI 输出（EventBlock 草稿字段，id/时间/状态由 aggregate 补） */
export interface SegmentDraft {
  title: string
  summary: string
  category: WorkCategory
  tags: string[]
  keyActions: string[]
  outputs: EventOutput[]
  /** ≤16 字，稳定主题词（做什么的宾语、不带动词）；模型缺字段时为空串 */
  topic: string
  /** true = 本块与最近一个前序块是同一件事的延续 */
  continued: boolean
  confidence: number
}

/** 日记忆概述输出 */
export interface DaySummaryDraft {
  overview: string
  highlights: string[]
}

/** 画像事实草稿（证据由调用方校验，这里只保证结构） */
export interface ProfileFactDraft {
  kind: ProfileFactKind
  text: string
  evidence: { dayKey: string; blockId?: string }[]
}

/** 项目线周报总结草稿（详情抽屉「让 AI 总结这一段」） */
export interface ProjectSummaryDraft {
  progress: string[]
  nextActions: string[]
  questions: string[]
}

/* ============================== 基础工具 ============================== */

/** 按码点截断（避免截断代理对产生乱码） */
export function truncateText(text: string, max: number): string {
  const chars = Array.from(text.trim())
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function asStringArray(
  v: unknown,
  maxItems: number,
  maxLen: number,
  truncate: (text: string, max: number) => string = truncateText,
): string[] {
  if (!Array.isArray(v)) return []
  const out: string[] = []
  for (const item of v) {
    if (typeof item !== 'string') continue
    const t = truncate(item, maxLen)
    if (t && !out.includes(t)) out.push(t)
    if (out.length >= maxItems) break
  }
  return out
}

function clampConfidence(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return 0.5
  return Math.min(Math.max(n, 0), 1)
}

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/

/* ============================== JSON 解析与调用 ============================== */

/** 从模型输出里抠 JSON：先去 ``` 围栏，再退化为「首个 { 到末个 }」 */
function parseJsonLoose(text: string): unknown {
  const trimmed = text.trim()
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```$/i, '')
    .trim()
  try {
    return JSON.parse(unfenced)
  } catch {
    const start = unfenced.indexOf('{')
    const end = unfenced.lastIndexOf('}')
    if (start >= 0 && end > start) {
      return JSON.parse(unfenced.slice(start, end + 1))
    }
    throw new Error('记忆 AI 输出不是合法 JSON')
  }
}

interface ChatCompletionResp {
  choices?: { message?: { content?: string; reasoning_content?: string } }[]
  error?: { message?: string }
}

/** callMemoryModel 的单次调用参数 */
interface MemoryModelCallOptions {
  maxTokens?: number
  timeoutMs?: number
  /** 调用类型（写入「AI 交互记录」的 kind） */
  kind: MemoryAICallKind
}

/** 单次 chat/completions 调用，返回原始文本（不含解析） */
async function callMemoryModel(
  ai: AISettings,
  system: string,
  user: string,
  opts: MemoryModelCallOptions,
): Promise<string> {
  const baseURL = ai.baseURL.trim().replace(/\/+$/, '')
  const maxTokens = opts.maxTokens ?? 700
  const timeoutMs = opts.timeoutMs ?? MEMORY_AI_TIMEOUT_MS
  // 「AI 交互记录」：后台记忆链路每次模型请求都留痕（重试的每次请求各记一条，便于排查重试原因）
  const logInput = [
    `【记忆整理 · ${MEMORY_AI_KIND_LABEL[opts.kind]}】`,
    `模型：${ai.model}｜max_tokens：${maxTokens}`,
    `用户输入摘要：${user.slice(0, 700)}`,
  ].join('\n')
  const logMeta = { source: 'memory-ai', kind: opts.kind, promptKind: `memory-${opts.kind}` }
  const startedAt = Date.now()
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const resp = await fetch(`${baseURL}/chat/completions`, {
      method: 'POST',
      headers: buildAIHeaders(baseURL, ai.apiKey, 'memory'),
      body: JSON.stringify({
        model: ai.model,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
        temperature: Math.min(Math.max(ai.temperature, 0), 0.6),
        max_tokens: maxTokens,
        stream: false,
      }),
      signal: controller.signal,
    })
    if (!resp.ok) throw new Error(`记忆 AI 请求失败（${resp.status}）`)
    const data = (await resp.json()) as ChatCompletionResp
    const content = data.choices?.[0]?.message?.content
    if (!content || !content.trim()) throw new Error('记忆 AI 返回为空')
    logAICall({
      category: 'memory_ai',
      input: logInput,
      output: formatModelOutput(content),
      metadata: { ...logMeta, maxTokens },
      durationMs: Date.now() - startedAt,
    })
    return content
  } catch (err) {
    // 超时是我们自己 abort 的（不是用户取消）：换成可读错误再记失败，History 里不能被当成主动取消跳过
    const failure = controller.signal.aborted
      ? new Error(`记忆 AI 超时（超过 ${Math.round(timeoutMs / 1000)}s）`)
      : err
    logAIFailure('memory_ai', logInput, failure, { ...logMeta, timeout: controller.signal.aborted }, Date.now() - startedAt)
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/** 带重试的 JSON 调用：失败重试 1 次，仍失败返回 null（调用方回退模板） */
async function runMemoryJson(
  ai: AISettings,
  system: string,
  user: string,
  kind: MemoryAICallKind,
): Promise<unknown | null> {
  if (!isMemoryAIUsable(ai)) return null
  for (let attempt = 0; attempt < MEMORY_AI_ATTEMPTS; attempt++) {
    try {
      const text = await enqueueAI(() => callMemoryModel(ai, system, user, { kind }))
      return parseJsonLoose(text)
    } catch {
      // 最后一次失败返回 null；中途失败继续重试
    }
  }
  return null
}

/* ============================== 段级：EventBlock 草稿 ============================== */

function coerceSegmentDraft(raw: unknown): SegmentDraft | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const title = typeof rec.title === 'string' ? truncateText(rec.title, 20) : ''
  if (!title) return null
  const categoryRaw = typeof rec.category === 'string' ? rec.category : ''
  if (!MEMORY_CATEGORIES.includes(categoryRaw as WorkCategory)) return null
  const summary = typeof rec.summary === 'string' ? truncateText(rec.summary, 80) : title
  const outputs: EventOutput[] = []
  if (Array.isArray(rec.outputs)) {
    for (const item of rec.outputs.slice(0, 3)) {
      const o = asRecord(item)
      if (!o) continue
      const name = typeof o.name === 'string' ? truncateText(o.name, 24) : ''
      const type = typeof o.type === 'string' ? o.type : ''
      if (!name || !EVENT_OUTPUT_TYPES.includes(type as EventOutputType)) continue
      outputs.push({ type: type as EventOutputType, name })
    }
  }
  return {
    title,
    summary: summary || title,
    category: categoryRaw as WorkCategory,
    // 标签走专用截断（词边界回退 + 24 码点上限），别再用 truncateText 硬切 12
    tags: asStringArray(rec.tags, 4, TAG_MAX_LEN, truncateTag),
    keyActions: asStringArray(rec.keyActions, 5, 20),
    outputs,
    // topic/continued 是 L1.5 工作段合并的键：缺字段按「无主题词 / 非延续」处理（旧数据兼容）
    topic: typeof rec.topic === 'string' ? truncateText(rec.topic, 16) : '',
    continued: rec.continued === true,
    confidence: clampConfidence(rec.confidence),
  }
}

/**
 * 把一组帧卡综合成事件块草稿；AI 不可用/输出不合法返回 null。
 *
 * @param prevBlocks 前序块（当前块之前最近的 2–3 个块，按 startAt 升序）：
 *   段级 AI 靠它判断「本块是不是上一件事的延续」，从而逐字复用 topic、输出 continued。
 */
export async function requestSegmentDraft(
  ai: AISettings,
  frames: L0Frame[],
  prevBlocks: SegmentPrevBlock[] = [],
): Promise<SegmentDraft | null> {
  if (!isMemoryAIUsable(ai) || frames.length === 0) return null
  const raw = await runMemoryJson(ai, buildSegmentPrompt(), buildSegmentUserPrompt(frames, prevBlocks), 'segment')
  return coerceSegmentDraft(raw)
}

/* ============================== 日记忆：概述 + 亮点 ============================== */

function coerceDaySummary(raw: unknown): DaySummaryDraft | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const overview = typeof rec.overview === 'string' ? truncateText(rec.overview, 80) : ''
  const highlights = asStringArray(rec.highlights, 5, 30)
  if (!overview && highlights.length === 0) return null
  return { overview, highlights }
}

/** 生成日记忆概述；AI 不可用/输出不合法返回 null */
export async function requestDaySummary(
  ai: AISettings,
  dateKeyValue: string,
  blocks: EventBlock[],
  local: Pick<DayMemory, 'focusMinutes' | 'switches'>,
): Promise<DaySummaryDraft | null> {
  if (!isMemoryAIUsable(ai) || blocks.length === 0) return null
  const raw = await runMemoryJson(
    ai,
    buildDaySummaryPrompt(),
    buildDaySummaryUserPrompt(dateKeyValue, blocks, local),
    'day',
  )
  return coerceDaySummary(raw)
}

/* ============================== L4 画像：事实抽取 ============================== */

function coerceProfileFacts(raw: unknown): ProfileFactDraft[] | null {
  const rec = Array.isArray(raw) ? { facts: raw } : asRecord(raw)
  if (!rec || !Array.isArray(rec.facts)) return null
  const out: ProfileFactDraft[] = []
  for (const item of rec.facts.slice(0, 8)) {
    const f = asRecord(item)
    if (!f) continue
    const kindRaw = typeof f.kind === 'string' ? f.kind : ''
    if (kindRaw !== 'thread' && kindRaw !== 'rhythm' && kindRaw !== 'preference') continue
    const text = typeof f.text === 'string' ? truncateText(f.text, 60) : ''
    if (!text) continue
    if (!Array.isArray(f.evidence)) continue
    const evidence: { dayKey: string; blockId?: string }[] = []
    for (const ev of f.evidence) {
      const e = asRecord(ev)
      if (!e) continue
      const dayKey = typeof e.dayKey === 'string' ? e.dayKey : ''
      if (!DAY_KEY_RE.test(dayKey)) continue
      const blockId = typeof e.blockId === 'string' && e.blockId ? e.blockId : undefined
      evidence.push(blockId ? { dayKey, blockId } : { dayKey })
    }
    // 红线：证据不足 2 条的事实一律丢弃
    if (evidence.length < 2) continue
    out.push({ kind: kindRaw, text, evidence })
    if (out.length >= 8) break
  }
  return out
}

/** 抽取画像事实草稿；AI 不可用/输出不合法返回 null（注意：合法但无事实返回 []） */
export async function requestProfileFacts(
  ai: AISettings,
  days: DayMemory[],
  blocks: EventBlock[],
): Promise<ProfileFactDraft[] | null> {
  if (!isMemoryAIUsable(ai) || days.length === 0) return null
  const raw = await runMemoryJson(ai, buildProfilePrompt(), buildProfileUserPrompt(days, blocks), 'profile')
  return coerceProfileFacts(raw)
}

/* ============================== 项目线：周报体总结 ============================== */

function coerceProjectSummary(raw: unknown): ProjectSummaryDraft | null {
  const rec = asRecord(raw)
  if (!rec) return null
  const progress = asStringArray(rec.progress, 4, 80)
  const nextActions = asStringArray(rec.nextActions, 3, 60)
  const questions = asStringArray(rec.questions, 2, 60)
  if (progress.length === 0 && nextActions.length === 0 && questions.length === 0) return null
  return { progress, nextActions, questions }
}

/** 项目线总结：AI 不可用/输出不合法返回 null，由调用方回退本地模板 */
export async function requestProjectSummary(
  ai: AISettings,
  thread: ProjectThread,
  blocks: EventBlock[],
): Promise<ProjectSummaryDraft | null> {
  if (!isMemoryAIUsable(ai) || blocks.length === 0) return null
  const raw = await runMemoryJson(
    ai,
    buildProjectSummaryPrompt(),
    buildProjectSummaryUserPrompt(thread, blocks),
    'project',
  )
  return coerceProjectSummary(raw)
}

/* ============================== AI 智能整理：分段 + 融合校验 ============================== */

/** 智能整理调用参数（Stage A 输出长、Stage B 输出短，预算分开给） */
export interface AiMergeRequestOptions {
  maxTokens: number
  timeoutMs: number
  attempts?: number
  /** 调用类型：Stage A 为 merge，Stage B 融合校验为 merge-verify（缺省按 merge 记） */
  kind?: MemoryAICallKind
}

/**
 * 智能整理的 JSON 调用：失败重试 1 次仍失败返回 null（调用方整批放弃，不写半成品）。
 * 与 runMemoryJson 的差别只有 token/超时预算 —— 整理输出可能上千 token，700 不够。
 */
export async function requestAiMergeJson(
  ai: AISettings,
  system: string,
  user: string,
  opts: AiMergeRequestOptions,
): Promise<unknown | null> {
  if (!isMemoryAIUsable(ai)) return null
  const attempts = Math.max(1, opts.attempts ?? 2)
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const text = await enqueueAI(() =>
        callMemoryModel(ai, system, user, {
          maxTokens: opts.maxTokens,
          timeoutMs: opts.timeoutMs,
          kind: opts.kind ?? 'merge',
        }),
      )
      return parseJsonLoose(text)
    } catch {
      // 最后一次失败返回 null；中途失败继续重试
    }
  }
  return null
}

/* ============================== 长度约束常量（聚合层复用） ============================== */

/** 帧级标题/细节上限（与 types/memory.ts FrameAnalysis 注释一致） */
export const FRAME_TITLE_MAX = 16
export const FRAME_DETAIL_MAX = 40
/** 事件块标题/摘要上限 */
export const BLOCK_TITLE_MAX = 20
export const BLOCK_SUMMARY_MAX = 80

/** 帧分析对象是否可用（analyzed 且标题非空优先；这里只做结构判定） */
export function hasUsableAnalysis(frame: L0Frame): frame is L0Frame & { frame: FrameAnalysis } {
  return frame.state === 'analyzed' && !!frame.frame
}
