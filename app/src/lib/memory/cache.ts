/**
 * 记忆的 Web 侧缓存（**缓存，不是主存**）。
 *
 * 主存永远是 filesDir/fishmemory（经 shellMemory 桥）；localStorage 里的
 * `sg-memory-cache` 只用来「秒开 + 断网可看」，可随时丢弃重建（spec §11）。
 * `sg-memory-settings` 是用户设置，不算缓存，丢了会回到默认值，但仍可接受。
 */
import type { DayMemory, EventBlock, MemoryProfile, MemorySettings } from '@/types/memory'

/** 事件块/日记忆/画像的本地缓存键（可丢可重建） */
export const MEMORY_CACHE_KEY = 'sg-memory-cache'
/** 记忆设置键（spec §11 新增设置键） */
export const MEMORY_SETTINGS_KEY = 'sg-memory-settings'

export interface MemoryCache {
  blocks: Record<string, EventBlock>
  days: Record<string, DayMemory>
  profile: MemoryProfile | null
  lastSyncAt: string | null
  /** 事件块 id → 内容 hash：避免向原生 append-only 文件重复写入同一版本 */
  blockHashes: Record<string, string>
  /** 拉取游标（frames / results 两条流） */
  cursors: { frames: string; results: string }
  updatedAt: string
}

export function emptyMemoryCache(): MemoryCache {
  return {
    blocks: {},
    days: {},
    profile: null,
    lastSyncAt: null,
    blockHashes: {},
    cursors: { frames: '', results: '' },
    updatedAt: new Date().toISOString(),
  }
}

/** 读缓存；损坏/不存在返回 null（调用方从空态开始，不影响主存） */
export function readMemoryCache(): MemoryCache | null {
  try {
    const raw = localStorage.getItem(MEMORY_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<MemoryCache>
    const base = emptyMemoryCache()
    return {
      blocks: parsed.blocks && typeof parsed.blocks === 'object' ? parsed.blocks : base.blocks,
      days: parsed.days && typeof parsed.days === 'object' ? parsed.days : base.days,
      profile: parsed.profile ?? null,
      lastSyncAt: typeof parsed.lastSyncAt === 'string' ? parsed.lastSyncAt : null,
      blockHashes: parsed.blockHashes && typeof parsed.blockHashes === 'object' ? parsed.blockHashes : {},
      cursors: {
        frames: typeof parsed.cursors?.frames === 'string' ? parsed.cursors.frames : '',
        results: typeof parsed.cursors?.results === 'string' ? parsed.cursors.results : '',
      },
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : base.updatedAt,
    }
  } catch {
    return null
  }
}

/** 写缓存；失败（配额满）静默——缓存可以丢，不能因此打断用户操作 */
export function writeMemoryCache(cache: MemoryCache): void {
  try {
    localStorage.setItem(MEMORY_CACHE_KEY, JSON.stringify({ ...cache, updatedAt: new Date().toISOString() }))
  } catch {
    /* 缓存写失败不影响主流程 */
  }
}

export function clearMemoryCache(): void {
  try {
    localStorage.removeItem(MEMORY_CACHE_KEY)
  } catch {
    /* ignore */
  }
}

/** 读记忆设置（只返回存在的字段，调用方与 DEFAULT_MEMORY_SETTINGS 合并） */
export function readMemorySettings(): Partial<MemorySettings> | null {
  try {
    const raw = localStorage.getItem(MEMORY_SETTINGS_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object') return null
    return parsed as Partial<MemorySettings>
  } catch {
    return null
  }
}

export function writeMemorySettings(settings: MemorySettings): void {
  try {
    localStorage.setItem(MEMORY_SETTINGS_KEY, JSON.stringify(settings))
  } catch {
    /* ignore */
  }
}
