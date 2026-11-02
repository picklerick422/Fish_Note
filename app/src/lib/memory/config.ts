/**
 * 记忆配置构建与下发（交付 B）。
 *
 * - buildMemoryConfig：把 Web 侧的 MemorySettings + AISettings 组装成原生可消费的 MemoryConfig，
 *   prompt/schema 整段内嵌（原生不硬编码文案，见 spec §10.1）；
 * - version = 配置内容的稳定 hash，原生比对后可跳过写入；
 * - pushMemoryConfig：经 shellMemory 桥分片下发；浏览器 dev 环境由 shellMemory 的 mock 适配器
 *   落到 localStorage（同一份代码路径），另外再写一份 sg-memory-config-cache 方便诊断/回填。
 */
import type { AISettings } from '@/types'
import type { MemoryConfig, MemorySettings } from '@/types/memory'
import {
  buildFramePrompt,
  buildFrameSchema,
  buildSegmentPrompt,
  buildSegmentSchema,
} from '@/ai/memoryPrompts'
import { buildAIHeaders } from '@/ai/opencodeSession'
import { pushConfig as pushBridgeConfig } from '@/lib/shellMemory'
import { stableHash } from '@/lib/memory/hash'

/** dev 环境缓存最近一次下发的配置（仅诊断/回填用，可丢） */
export const MEMORY_CONFIG_CACHE_KEY = 'sg-memory-config-cache'

/** 段级 / 日记忆 JSON 输出都不长，700 token 足够且省预算 */
export const MEMORY_AI_MAX_TOKENS = 700

/**
 * 原生侧敏感词预过滤（命中即跳过上传，不发模型）。
 * 只做粗筛，真正的语义判定由帧级 prompt 的 sensitivity 字段负责。
 */
export const DEFAULT_SENSITIVE_KEYWORDS: readonly string[] = [
  '支付',
  '付款',
  '收款',
  '银行',
  '余额',
  '转账',
  '密码',
  '验证码',
  '身份证',
  '健康',
  '病历',
  '体检',
  '诊断',
  '处方',
  '用药',
  '相册',
  '私密',
  '工资',
  '合同金额',
]

function clamp(n: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(n)) return fallback
  return Math.min(Math.max(n, min), max)
}

/** AI 是否真的可用（mock Provider 或没填 key 时原生只能记 pending，别下发假 key） */
export function isMemoryAIUsable(ai: AISettings): boolean {
  return ai.provider === 'openai' && ai.apiKey.trim().length > 0 && ai.baseURL.trim().length > 0
}

/**
 * 构建 MemoryConfig。
 *
 * @param settings 记忆设置
 * @param ai       AI 设置（帧/段级模型参数都从这里派生）
 * @param pauseUntil 暂停到某时刻（ISO）；传 null/undefined 表示不暂停
 */
export function buildMemoryConfig(
  settings: MemorySettings,
  ai: AISettings,
  pauseUntil: string | null = null,
): MemoryConfig {
  const usable = isMemoryAIUsable(ai)
  // 帧级 / 段级可用不同模型；空串表示沿用全局 ai.model
  const model = settings.frameModel?.trim() || ai.model?.trim() || 'gpt-4o-mini'
  const draft: Omit<MemoryConfig, 'version'> = {
    enabled: settings.enabled,
    intervalSec: Math.round(clamp(settings.intervalSec, 15, 3600, 60)),
    stillEverySec: Math.round(clamp(settings.stillEverySec, 30, 3600, 300)),
    adaptive: settings.adaptive,
    hashThreshold: Math.round(clamp(settings.hashThreshold, 0, 64, 6)),
    ai: {
      baseURL: usable ? ai.baseURL.trim().replace(/\/+$/, '') : '',
      apiKey: usable ? ai.apiKey.trim() : '',
      model: usable ? model : 'mock',
      temperature: clamp(ai.temperature, 0, 1, 0.3),
      maxTokens: MEMORY_AI_MAX_TOKENS,
      prompts: {
        frame: buildFramePrompt(),
        segment: buildSegmentPrompt(),
      },
      schema: {
        frame: buildFrameSchema(),
        segment: buildSegmentSchema(),
      },
      // 与 Web 侧 AI 出网保持同一套头（Authorization / opencode 会话头）：
      // 原生自己再补 Content-Type 与 Authorization，这里只负责网关要求的额外头
      headers: usable ? JSON.stringify(buildAIHeaders(ai.baseURL.trim(), ai.apiKey.trim(), 'capture')) : '',
    },
    budget: {
      dailyCalls: Math.max(0, Math.round(settings.dailyCalls)),
      dailyTokens: Math.max(0, Math.round(settings.dailyTokens)),
    },
    privacy: {
      sensitiveDefault: settings.skipSensitive,
      keywords: [...DEFAULT_SENSITIVE_KEYWORDS],
    },
    // 时段限制：原生按本地时间判断（跨零点区间也要支持）；关掉时显式下发 null
    schedule: settings.schedule && settings.schedule.enabled
      ? { enabled: true, start: settings.schedule.start, end: settings.schedule.end }
      : null,
    keepFramesDays: Math.max(0, Math.round(settings.keepFramesDays)),
  }
  // 稳定 key 顺序：暂停字段最后附加，保证同设置同 hash
  const withPause: Omit<MemoryConfig, 'version'> = pauseUntil ? { ...draft, pauseUntil } : draft
  return { version: stableHash(JSON.stringify(withPause)), ...withPause }
}

/** 配置缓存的读写（dev/诊断用；真实来源永远是内存里的 settings + ai） */
export function readCachedConfig(): MemoryConfig | null {
  try {
    const raw = localStorage.getItem(MEMORY_CONFIG_CACHE_KEY)
    if (!raw) return null
    return JSON.parse(raw) as MemoryConfig
  } catch {
    return null
  }
}

function writeCachedConfig(config: MemoryConfig): void {
  try {
    localStorage.setItem(MEMORY_CONFIG_CACHE_KEY, JSON.stringify(config))
  } catch {
    /* 缓存失败不影响主流程 */
  }
}

export function clearCachedConfig(): void {
  try {
    localStorage.removeItem(MEMORY_CONFIG_CACHE_KEY)
  } catch {
    /* ignore */
  }
}

/**
 * 下发配置到原生（分片）。
 * 浏览器 dev 环境：shellMemory 已降级 mock，会把 config 写进 sg-memory-mock-config，
 * 这里额外落一份 sg-memory-config-cache，方便设置页/诊断面板回读。
 */
export async function pushMemoryConfig(config: MemoryConfig): Promise<void> {
  await pushBridgeConfig(config)
  writeCachedConfig(config)
}

/** 判断配置是否处于暂停期（pauseUntil 未到） */
export function isPausedByConfig(config: MemoryConfig | null, now = Date.now()): boolean {
  if (!config?.pauseUntil) return false
  const until = Date.parse(config.pauseUntil)
  return Number.isFinite(until) && until > now
}
