/**
 * AI 交互记录（设置 → AI 交互记录）的统一落库入口。
 *
 * 目标：**所有与大模型的交互都留痕** —— 页面里的显式调用、后台自动链路（自动记录的画面识别、
 * 记忆整理、记忆问答、自动日报、读书助手、翻译、行内补全、连接测试……），成功与失败都记录。
 *
 * 三条接入方式：
 * - 页面内（React）：`const { record } = useRecordInteraction()`，`await record(category, input, aiPromise, metadata)`
 * - 任意异步调用：`await runWithInteractionLog(category, input, () => ai.xxx(...), { metadata })`
 * - 后台链路已拿到结果 / 失败现场：`logAICall(...)` / `logAIFailure(...)`
 *
 * 约定：
 * - 用户主动取消（AbortError）不产生记录，避免刷屏；
 * - 输入/输出按上限截断、metadata 里的长字符串压缩，控制 localStorage 体积（store 侧还有总预算）；
 * - `metadata.promptKind` 用于 History 里重建「当时用的提示词」：'screenshot'（截屏视觉分析）、
 *   'frame'（原生帧级图像分析）等，由展示层按需取用，无需把整段提示词存进每条记录。
 */
import { isAbortError } from '@/ai/provider'
import { DEFAULT_AI_SETTINGS, useSettingsStore } from '@/store/useSettingsStore'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import type { InteractionCategory } from '@/types'

/** 单条记录输入上限（字符） */
export const LOG_INPUT_MAX = 2000
/** 单条记录输出上限（字符） */
export const LOG_OUTPUT_MAX = 6000

/** metadata 中单个字符串上限 */
const META_STRING_MAX = 300
/** metadata 中嵌套对象的序列化上限（超出转为截断字符串） */
const META_NESTED_MAX = 800
/** metadata 整体序列化上限（二次保险） */
const META_TOTAL_MAX = 5000

export function truncateForLog(text: string, max: number = LOG_OUTPUT_MAX): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n\n…（输出过长已截断，原始长度 ${text.length} 字）`
}

/** 把任意返回值转成可读字符串：字符串原样，对象美化 JSON 输出 */
export function stringifyForLog(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

/** 模型输出常是 JSON 文本：能解析就格式化成 json 代码块，方便 History 里阅读 */
export function formatModelOutput(text: string): string {
  const trimmed = text.trim()
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return text
  const fence = (value: unknown) => '```json\n' + JSON.stringify(value, null, 2) + '\n```'
  try {
    return fence(JSON.parse(trimmed))
  } catch {
    const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n?```$/i)
    if (fenced) {
      try {
        return fence(JSON.parse(fenced[1]))
      } catch {
        return text
      }
    }
    return text
  }
}

/** 当前 AI 配置的抓手（provider / 模型名），写入每条记录的 metadata */
export function currentAIMeta(): { provider: string; model: string } {
  const { ai } = useSettingsStore.getState()
  if (ai.provider === 'openai') {
    return { provider: 'openai', model: ai.model?.trim() || DEFAULT_AI_SETTINGS.model }
  }
  return { provider: 'mock', model: '内置演示引擎' }
}

function compactMetadata(meta: Record<string, unknown>): Record<string, unknown> | undefined {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || value === null || value === '') continue
    if (typeof value === 'string') {
      out[key] = value.length > META_STRING_MAX ? value.slice(0, META_STRING_MAX) + '…' : value
      continue
    }
    if (typeof value === 'object') {
      let json = ''
      try {
        json = JSON.stringify(value)
      } catch {
        continue
      }
      out[key] = json.length > META_NESTED_MAX ? json.slice(0, META_NESTED_MAX) + '…' : value
      continue
    }
    out[key] = value
  }
  if (Object.keys(out).length === 0) return undefined
  try {
    const json = JSON.stringify(out)
    if (json.length > META_TOTAL_MAX) return { raw: json.slice(0, META_TOTAL_MAX) }
  } catch {
    /* 循环引用等异常元数据直接丢弃 */
    return undefined
  }
  return out
}

export interface AILogEntry {
  category: InteractionCategory
  input: string
  output: string
  metadata?: Record<string, unknown>
  durationMs?: number
  /** false 表示这次交互失败（History 会显示失败徽章） */
  ok?: boolean
  error?: string
}

/** 写入一条 AI 交互记录（成功/失败均可） */
export function logAICall(entry: AILogEntry): void {
  const meta = currentAIMeta()
  const metadata: Record<string, unknown> = {
    ...meta,
    ...(entry.durationMs !== undefined ? { durationMs: Math.max(0, Math.round(entry.durationMs)) } : {}),
    ...entry.metadata,
  }
  if (entry.ok === false || entry.error) {
    metadata.ok = false
    if (entry.error) metadata.error = entry.error.slice(0, 800)
  }
  // metadata 里显式给了 provider/model（如原生帧分析的模型）时，以显式值为准
  useInteractionHistoryStore.getState().addRecord({
    category: entry.category,
    input: truncateForLog(entry.input, LOG_INPUT_MAX),
    output: truncateForLog(entry.output, LOG_OUTPUT_MAX),
    metadata: compactMetadata(metadata),
  })
}

/** 记录一次失败调用（用户主动取消不记录） */
export function logAIFailure(
  category: InteractionCategory,
  input: string,
  error: unknown,
  metadata?: Record<string, unknown>,
  durationMs?: number,
): void {
  if (isAbortError(error)) return
  const message = error instanceof Error ? error.message : String(error)
  logAICall({
    category,
    input,
    output: `⚠ 调用失败：${message}\n\n（本次调用没有产生可用输出）`,
    metadata: { ...metadata, ok: false },
    error: message,
    durationMs,
    ok: false,
  })
}

export interface InteractionLogOptions<T> {
  metadata?: Record<string, unknown>
  /** 自定义输出序列化（默认：字符串原样、对象美化 JSON，JSON 文本转代码块） */
  serialize?: (value: T) => string
}

/**
 * 包裹一次 AI 调用：成功记成功（含耗时、provider/model），失败记失败并原样抛出。
 * 用于 lib 层（不能使用 React Hook）的 AI 调用点。
 */
export async function runWithInteractionLog<T>(
  category: InteractionCategory,
  input: string,
  run: () => Promise<T>,
  opts: InteractionLogOptions<T> = {},
): Promise<T> {
  const startedAt = Date.now()
  try {
    const value = await run()
    logAICall({
      category,
      input,
      output: opts.serialize ? opts.serialize(value) : formatModelOutput(stringifyForLog(value)),
      metadata: opts.metadata,
      durationMs: Date.now() - startedAt,
    })
    return value
  } catch (err) {
    logAIFailure(category, input, err, opts.metadata, Date.now() - startedAt)
    throw err
  }
}
