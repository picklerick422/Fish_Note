/**
 * 记忆系统状态（交付 E）—— 严格实现 app/src/types/memory.ts 的 MemoryStoreApi。
 *
 * 数据分层：
 * - **主存**：filesDir/fishmemory（经 shellMemory 桥；浏览器 dev 自动降级为 sg-memory-mock-* 适配器）；
 * - **缓存**：localStorage `sg-memory-cache`（可丢可重建，秒开用）；`sg-memory-settings` 存用户设置。
 * - 所有写操作：先改内存态（乐观）→ 写主存 → 成功才更新缓存；失败回滚内存态并 toast。
 *
 * 同步管线（syncNow）：
 *   拉 frames + results → mergeResultsIntoFrames → buildEventBlocks（模板）+ 段级 AI 改写（可选）
 *   → 幂等写回 l1（用户编辑过的块永不被覆盖）→ 生成/刷新未确认天的 L2 草稿（已确认天不动）
 *   → 按周/手动重算 L4（facts 走 pendingDiff 确认门）→ 刷新统计与缓存。
 *
 * 双时态：编辑/合并/拆分/否决都写「新版本」（同 id 新 validFrom、旧版本 invalidAt），
 * l1 是 append-only，历史不物理删除；内存态只保留当前有效版本。
 */
import { TAG_MAX_LEN, truncateTag } from '@/lib/memory/tag'
import { create } from 'zustand'
import type { AISettings } from '@/types'
import type {
  AiMergeDayResult,
  AiMergeOp,
  AiWorkSegment,
  DayMemory,
  EventBlock,
  L0Frame,
  MemoryConfig,
  MemoryNativeStats,
  MemoryProfile,
  MemorySettings,
  MemoryStats,
  MemoryStoreApi,
  MemorySyncResult,
} from '@/types/memory'
import { DEFAULT_MEMORY_SETTINGS } from '@/types/memory'
import type { WorkCategory } from '@/lib/classifier'
import { addDaysToKey, dateKey } from '@/lib/date'
import { logNativeFrameAnalyses } from '@/lib/memory/visionLog'
import { notify } from '@/lib/toast'
import { useSettingsStore } from '@/store/useSettingsStore'
import {
  ackCursor,
  clearMemory as clearMemoryBridge,
  dateKeyOfTs,
  getDay,
  getEventBlocks,
  getProfile,
  getStats,
  isMockMode,
  pullFrames,
  pullResults,
  putDay,
  putEventBlocks,
  putProfile,
  pushCapsuleInfo,
  seedMockDemoFrames,
} from '@/lib/shellMemory'
import {
  acceptProfileDiff as acceptDiffOnProfile,
  blocksOfDay,
  buildDayMemory,
  buildDayMemoryWithAI,
  buildEventBlocks,
  compactStamp,
  countBacklogDays,
  countPendingBlocks,
  enrichProfileWithAI,
  isBlockActive,
  mergeResultsIntoFrames,
  normalizeBlockVersions,
  recomputeProfile as buildProfileCandidate,
  rebuildThreads,
  refineBlocksWithAI,
  rejectProfileDiff as rejectDiffOnProfile,
} from '@/lib/memory/aggregate'
import {
  analyzeDayWithAI,
  carryOverAiMerge,
  recordMergeCase,
  recordMergeLexicon,
  remapResultAfterFuse,
} from '@/lib/memory/aiMerge'
import { THREAD_SCHEMA } from '@/lib/memory/threads'
import { buildMemoryConfig, pushMemoryConfig } from '@/lib/memory/config'
import { shortHash, stableHash } from '@/lib/memory/hash'
import { truncateText } from '@/lib/memory/ai'
import {
  readMemoryCache,
  readMemorySettings,
  writeMemoryCache,
  writeMemorySettings,
} from '@/lib/memory/cache'

/* ============================== 常量与工具 ============================== */

/** 非强制同步的最小间隔（回前台/多组件挂载时避免重复拉取） */
const MIN_SYNC_GAP_MS = 30_000
/** 撤销确认的时间窗（spec §7.2：确认后 7 天内可撤销） */
const UNCONFIRM_WINDOW_MS = 7 * 86_400_000
/** 画像重算周期（spec §7.3：每周一次；手动「重算画像」不受限） */
const PROFILE_REFRESH_DAYS = 7
/** 从原生主存回灌的最近天数（秒开缓存之外的兜底） */
const HYDRATE_DAYS = 7

function nowIso(): string {
  return new Date().toISOString()
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/** 事件块内容 hash：避免向 append-only l1 重复写同一版本 */
function hashBlock(block: EventBlock): string {
  return stableHash(JSON.stringify(block))
}

/** AI 融合：把若干块合成一个（与 mergeBlocks 同口径），标题/主题用 AI 判定结果 */
function buildFusedBlock(list: EventBlock[], title: string, topic: string): EventBlock {
  const first = list[0]
  const last = list[list.length - 1]
  const now = nowIso()
  const categoryCount = new Map<WorkCategory, number>()
  for (const b of list) categoryCount.set(b.category, (categoryCount.get(b.category) ?? 0) + 1)
  let category: WorkCategory = first.category
  let best = -1
  for (const [c, n] of categoryCount) {
    if (n > best) {
      category = c
      best = n
    }
  }
  return {
    id: `e_${compactStamp(first.startAt)}_m${list.length}_${shortHash(list.map((b) => b.id).join('|'), 4)}`,
    dateKey: first.dateKey,
    startAt: first.startAt,
    endAt: last.endAt,
    title: truncateText(title?.trim() || `${first.title}等${list.length}项`, 20),
    summary: truncateText(list.map((b) => b.summary || b.title).join('；'), 80),
    category,
    tags: dedupeStrings(list.flatMap((b) => b.tags), 4, TAG_MAX_LEN, truncateTag),
    keyActions: dedupeStrings(list.flatMap((b) => b.keyActions), 5, 20),
    outputs: list.flatMap((b) => b.outputs).slice(0, 3),
    frameIds: [...new Set(list.flatMap((b) => b.frameIds))],
    topic: truncateText(topic ?? '', 16) || undefined,
    confidence: round2(list.reduce((sum, b) => sum + b.confidence, 0) / list.length),
    review: 'edited',
    editedFields: ['merged'],
    source: 'manual',
    mergedFrom: list.map((b) => b.id),
    validFrom: now,
  }
}

/** 日记忆草稿被作废时暂存 AI 整理结果，重建当天时再挂回去（避免白花 token） */
const aiMergeCarry = new Map<string, AiMergeDayResult>()
/** 整理中标记：手动/后台同时只允许跑一个（避免重复烧 token 与结果互相覆盖） */
let aiMergeInFlight = false

function sameIds(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  const setA = new Set(a)
  return b.every((id) => setA.has(id))
}

/** 是否已过当天的确认提醒时间（HH:mm） */
function afterConfirmAt(confirmAt: string): boolean {
  const m = /^(\d{1,2}):(\d{2})$/.exec(confirmAt.trim())
  if (!m) return true
  const now = new Date()
  return now.getHours() * 60 + now.getMinutes() >= Number(m[1]) * 60 + Number(m[2])
}

function profileDue(generatedAt: string): boolean {
  const t = Date.parse(generatedAt)
  if (!Number.isFinite(t)) return true
  return Date.now() - t >= PROFILE_REFRESH_DAYS * 86_400_000
}

function emptyNativeStats(): MemoryNativeStats {
  return {
    running: false,
    taskMode: 'none',
    framesToday: 0,
    analyzedToday: 0,
    callsToday: 0,
    tokensToday: 0,
    pendingFrames: 0,
    queueBytes: 0,
    cursor: '',
    lastErr: null,
    lastErrAt: null,
    capsuleRect: '',
    version: 'web',
    storageBytes: 0,
  }
}

function deriveStats(
  native: MemoryNativeStats | null,
  blocks: Record<string, EventBlock>,
  days: Record<string, DayMemory>,
  settings: MemorySettings,
): MemoryStats {
  const today = dateKey()
  return {
    ...(native ?? emptyNativeStats()),
    blocksToday: Object.values(blocks).filter((b) => b.dateKey === today && isBlockActive(b)).length,
    unreviewedToday: countPendingBlocks(blocks, today),
    backlogDays: countBacklogDays(days, today, settings.autoConfirmAfterDays),
  }
}

/** 设置输入的边界收敛：非法值不让它进原生（否则间隔 0 会把电池烧穿） */
function sanitizeSettings(next: MemorySettings): MemorySettings {
  const allowedIntervals = [30, 60, 120]
  const intervalSec = allowedIntervals.includes(next.intervalSec) ? next.intervalSec : 60
  const confirmAt = /^([01]\d|2[0-3]):[0-5]\d$/.test(next.confirmAt) ? next.confirmAt : '21:30'
  return {
    ...next,
    intervalSec,
    stillEverySec: Math.round(Math.min(1800, Math.max(60, next.stillEverySec || 300))),
    hashThreshold: Math.round(Math.min(64, Math.max(0, next.hashThreshold))),
    dailyCalls: Math.round(Math.max(0, next.dailyCalls)),
    dailyTokens: Math.round(Math.max(0, next.dailyTokens)),
    confirmAt,
    autoConfirmAfterDays: Math.round(Math.min(30, Math.max(1, next.autoConfirmAfterDays || 3))),
    keepFramesDays: Math.round(Math.min(30, Math.max(1, next.keepFramesDays || 1))),
    frameModel: next.frameModel?.trim() || undefined,
    segmentModel: next.segmentModel?.trim() || undefined,
    aiMergeAuto: next.aiMergeAuto !== false,
    aiMergeDailyCalls: Math.round(Math.min(50, Math.max(0, next.aiMergeDailyCalls ?? 12))),
  }
}

/** 某个清理范围覆盖的日期键集合（all 返回 null 表示全部） */
function dateKeysInRange(range: 'today' | '7d' | 'all'): Set<string> | null {
  if (range === 'all') return null
  const today = dateKey()
  const days = range === 'today' ? 1 : 7
  const set = new Set<string>()
  for (let i = 0; i < days; i++) set.add(addDaysToKey(today, -i))
  return set
}

/** 块被编辑/合并/否决后，受影响且未确认的日记忆草稿作废（下次同步重建） */
function dropPendingDays(days: Record<string, DayMemory>, affected: string[]): Record<string, DayMemory> {
  const out = { ...days }
  for (const k of affected) {
    const draft = out[k]
    if (draft && draft.review === 'pending') {
      if (draft.aiMerge) aiMergeCarry.set(k, draft.aiMerge)
      delete out[k]
    }
  }
  return out
}

function dedupeStrings(
  values: string[],
  max: number,
  maxLen: number,
  truncate: (text: string, max: number) => string = truncateText,
): string[] {
  const out: string[] = []
  for (const value of values) {
    const v = truncate(value, maxLen)
    if (v && !out.includes(v)) out.push(v)
    if (out.length >= max) break
  }
  return out
}

/* ============================== 模块级缓存（非 React 状态） ============================== */

const initialCache = readMemoryCache()
const initialStoredSettings = readMemorySettings()
const initialSettings: MemorySettings = sanitizeSettings({
  ...DEFAULT_MEMORY_SETTINGS,
  ...(initialStoredSettings ?? {}),
})

/** 事件块 id → 已写入原生的内容 hash（防 append 重复版本） */
let blockHashes: Record<string, string> = { ...(initialCache?.blockHashes ?? {}) }
/** 拉取游标（frames / results 两条流分开记） */
let cursors: { frames: string; results: string } = {
  frames: initialCache?.cursors?.frames ?? '',
  results: initialCache?.cursors?.results ?? '',
}
/** frameId → ts（拆块时按时间分帧用；内存缓存，丢了就按比例兜底） */
const frameTs: Record<string, string> = {}
/** 是否已从原生主存回灌过一次 */
let nativeLoaded = false
/** 最近一次真正执行的同步时刻（节流用） */
let lastSyncRunAt = 0
/** 回前台/设置变化时的配置下发防抖 */
let configPushTimer: ReturnType<typeof setTimeout> | null = null
/** 上次推给悬浮窗的（待确认数 + 当前活动）指纹，避免重复推送 */
let lastCapsuleKey = ''

/* ============================== 状态类型 ============================== */

export interface MemoryState extends MemoryStoreApi {
  /** 是否完成过缓存/原生主存回灌 */
  initialized: boolean
  /** 是否正在回灌 */
  hydrating: boolean
  /** 暂停到某时刻（ISO）；null = 未暂停。契约外的追加字段 */
  pauseUntil: string | null
  /** 最近一次错误（诊断用） */
  lastErr: string | null
  /** 正在后台/手动整理哪一天（null = 空闲；用来在时间线上显示「整理中」） */
  aiMergeBusyDay: string | null
  /** 从原生主存回灌（内存缓存 → 原生近 7 天 + 画像）；幂等 */
  hydrate(): Promise<void>
  /** 暂停采集（ISO 时刻）或恢复（null） */
  pauseMemory(until: string | null): Promise<void>
  /** 手动重算画像（设置页「重算画像」用），产出 pendingDiff */
  recomputeProfile(): Promise<void>
  /** 精确读取某天（时间线翻旧日期用） */
  loadDay(dateKeyValue: string): Promise<void>
  /** 浏览器 mock 模式注入演示数据并同步（仅 dev；真机无效） */
  seedDemoData(): Promise<void>
}

interface Snapshot {
  blocks: Record<string, EventBlock>
  days: Record<string, DayMemory>
  profile: MemoryProfile | null
}

function currentAi(): AISettings {
  return useSettingsStore.getState().ai
}

/**
 * 悬浮窗收起态的「待确认数 + 当前活动」由 Web 补充（spec §8.1：状态本体原生维护）。
 * 只在指纹变化时推一次，失败静默（展示信息，不影响记忆真相）。
 */
function pushCapsuleSafe(blocks: Record<string, EventBlock>): void {
  const today = dateKey()
  const pending = countPendingBlocks(blocks, today)
  const todayBlocks = Object.values(blocks)
    .filter((b) => b.dateKey === today && !b.invalidAt && b.review !== 'rejected')
    .sort((a, b) => a.endAt.localeCompare(b.endAt))
  const latest = todayBlocks.length > 0 ? todayBlocks[todayBlocks.length - 1] : null
  const activity = latest ? latest.title : ''
  const activityMeta = latest ? latest.category : ''
  const key = `${pending}|${activity}|${activityMeta}`
  if (key === lastCapsuleKey) return
  lastCapsuleKey = key
  void pushCapsuleInfo({ pending, activity, activityMeta }).catch(() => {
    /* 悬浮窗补充失败不影响主流程 */
  })
}

function buildCurrentConfig(): MemoryConfig {
  const s = useMemoryStore.getState()
  return buildMemoryConfig(s.settings, currentAi(), s.pauseUntil)
}

/* ============================== Store ============================== */

export const useMemoryStore = create<MemoryState>()((set, get) => {
  /** 把当前内存态写进缓存（主存写成功后调用） */
  const persist = (): void => {
    const s = get()
    writeMemoryCache({
      blocks: s.blocks,
      days: s.days,
      profile: s.profile,
      lastSyncAt: s.lastSyncAt,
      blockHashes,
      cursors,
      updatedAt: nowIso(),
    })
    // 顺带把悬浮窗收起态信息同步给原生（指纹去重，失败静默）
    pushCapsuleSafe(s.blocks)
  }

  const snapshot = (): Snapshot => {
    const s = get()
    return { blocks: s.blocks, days: s.days, profile: s.profile }
  }

  const restore = (snap: Snapshot): void => {
    set({
      blocks: snap.blocks,
      days: snap.days,
      profile: snap.profile,
      pendingCount: countPendingBlocks(snap.blocks, dateKey()),
    })
    persist()
  }

  const patchPendingCount = (blocks: Record<string, EventBlock>): void => {
    set({ pendingCount: countPendingBlocks(blocks, dateKey()) })
  }

  /**
   * 本地重算项目线（不调 AI、不动 facts）：事件块变过之后让画像网格跟上。
   * 人工覆盖（改名/合并/置顶/备注…）在 threadOverrides 里，rebuildThreads 原样保留。
   */
  const refreshThreadsLocal = async (): Promise<void> => {
    const s = get()
    if (!s.profile) return
    const next = rebuildThreads(
      Object.values(s.days),
      Object.values(s.blocks).filter(isBlockActive),
      s.profile,
    )
    if (
      next.threadSchema === s.profile.threadSchema &&
      JSON.stringify(next.threads) === JSON.stringify(s.profile.threads)
    ) {
      return
    }
    set({ profile: next })
    try {
      await putProfile(next)
      persist()
    } catch {
      /* 派生数据写盘失败不阻断主流程，下次同步/重算会再写 */
    }
  }

  return {
    /* ------------------------------ 初始态 ------------------------------ */
    blocks: initialCache?.blocks ?? {},
    days: initialCache?.days ?? {},
    profile: initialCache?.profile ?? null,
    settings: initialSettings,
    stats: null,
    syncing: false,
    lastSyncAt: initialCache?.lastSyncAt ?? null,
    pendingCount: countPendingBlocks(initialCache?.blocks ?? {}, dateKey()),
    initialized: false,
    hydrating: false,
    pauseUntil: null,
    lastErr: null,
    aiMergeBusyDay: null,

    /* ------------------------------ 回灌 ------------------------------ */
    hydrate: async () => {
      if (nativeLoaded || get().hydrating) return
      set({ hydrating: true })
      const today = dateKey()
      const keys = new Set<string>()
      for (let i = 0; i < HYDRATE_DAYS; i++) keys.add(addDaysToKey(today, -i))
      for (const k of Object.keys(get().days)) keys.add(k)
      const nextBlocks: Record<string, EventBlock> = { ...get().blocks }
      const nextDays: Record<string, DayMemory> = { ...get().days }
      let nextProfile = get().profile
      for (const key of [...keys].sort()) {
        try {
          const records = await getEventBlocks(key)
          for (const b of normalizeBlockVersions(records)) {
            const old = nextBlocks[b.id]
            if (!old || (Date.parse(b.validFrom) || 0) >= (Date.parse(old.validFrom) || 0)) {
              nextBlocks[b.id] = b
              blockHashes[b.id] = hashBlock(b)
            }
          }
          const day = await getDay(key)
          if (day) nextDays[key] = day
        } catch {
          /* 单天读取失败不影响其余日期 */
        }
      }
      try {
        const profile = await getProfile()
        if (profile) nextProfile = profile
      } catch {
        /* 画像读取失败保持缓存值 */
      }
      nativeLoaded = true
      set({
        blocks: nextBlocks,
        days: nextDays,
        profile: nextProfile,
        initialized: true,
        hydrating: false,
        pendingCount: countPendingBlocks(nextBlocks, today),
      })
      persist()
      // 旧画像的项目线是按旧规则算的：本地重算一次（不调 AI，人工覆盖保留）
      void get().ensureThreadSchema()
    },

    /* ------------------------------ 同步 ------------------------------ */
    syncNow: async (opts): Promise<MemorySyncResult> => {
      const force = opts?.force === true
      if (get().syncing) {
        return { framesPulled: 0, blocksBuilt: 0, daysUpdated: [], errors: ['同步正在进行中'] }
      }
      const startedAt = Date.now()
      if (!force && lastSyncRunAt > 0 && startedAt - lastSyncRunAt < MIN_SYNC_GAP_MS) {
        return { framesPulled: 0, blocksBuilt: 0, daysUpdated: [], errors: [] }
      }
      lastSyncRunAt = startedAt
      set({ syncing: true, lastErr: null })
      const errors: string[] = []
      const snap = snapshot()
      const hashesSnap = { ...blockHashes }
      const cursorsSnap = { ...cursors }
      try {
        if (!nativeLoaded) await get().hydrate()

        // 1) 配置下发（失败不阻断拉取，原生会沿用上一份）
        try {
          await pushMemoryConfig(buildCurrentConfig())
        } catch (e) {
          errors.push(`配置下发失败：${errMsg(e)}`)
        }

        // 2) 拉帧卡 + 分析结果
        const s0 = get()
        const sinceDate = addDaysToKey(dateKey(), -Math.max(1, Math.min(3, s0.settings.keepFramesDays)))
        const framesPull = await pullFrames({ sinceDate, cursor: cursors.frames })
        const resultsPull = await pullResults({ cursor: cursors.results })
        const frames = mergeResultsIntoFrames(framesPull.frames, resultsPull.results)
        for (const f of frames) frameTs[f.id] = f.ts

        // 2.5) 自动记录的画面识别（原生帧级图像分析）→ AI 交互记录
        //      原生引擎直接调模型、绕过 Web Provider，这里按同步回来的结果补记
        try {
          logNativeFrameAnalyses(frames)
        } catch (e) {
          console.warn('[memory] 画面识别交互记录写入失败', e)
        }

        // 3) L1 聚合（按天；用户编辑/确认过的块永不被覆盖）
        const framesByDay = new Map<string, L0Frame[]>()
        for (const f of frames) {
          const k = dateKeyOfTs(f.ts)
          const list = framesByDay.get(k)
          if (list) list.push(f)
          else framesByDay.set(k, [f])
        }
        const nextBlocks: Record<string, EventBlock> = { ...get().blocks }
        const writes = new Map<string, EventBlock[]>()
        let blocksBuilt = 0
        for (const [dayKey, dayFrames] of framesByDay) {
          const built = await refineBlocksWithAI(currentAi(), buildEventBlocks(dayFrames), dayFrames)
          blocksBuilt += built.length
          const touched: EventBlock[] = []
          for (const block of built) {
            const old = nextBlocks[block.id]
            // 用户动过（edited/approved）的块：聚合结果绝不能覆盖
            if (old && (old.review === 'edited' || old.review === 'approved')) continue
            if (old && hashBlock(old) === hashBlock(block)) continue
            nextBlocks[block.id] = block
            touched.push(block)
          }
          if (touched.length > 0) writes.set(dayKey, touched)
        }
        for (const [dayKey, list] of writes) {
          await putEventBlocks(dayKey, list)
          for (const b of list) blockHashes[b.id] = hashBlock(b)
        }
        try {
          await ackCursor(framesPull.cursor, 'frames')
          cursors.frames = framesPull.cursor
        } catch (e) {
          errors.push(`帧游标回写失败：${errMsg(e)}`)
        }
        try {
          await ackCursor(resultsPull.cursor, 'results')
          cursors.results = resultsPull.cursor
        } catch (e) {
          errors.push(`结果游标回写失败：${errMsg(e)}`)
        }

        // 4) L2 日记忆（已确认的不动；未确认的块集变化才重建）
        const daysUpdated: string[] = []
        let nextDays: Record<string, DayMemory> = { ...get().days }
        const dayKeys = new Set<string>([...framesByDay.keys(), ...Object.keys(nextDays)])
        for (const dayKey of [...dayKeys].sort()) {
          const dayBlocks = Object.values(nextBlocks)
            .filter((b) => b.dateKey === dayKey && isBlockActive(b))
            .sort((a, b) => a.startAt.localeCompare(b.startAt))
          const existing = nextDays[dayKey]
          if (existing && (existing.review === 'confirmed' || existing.review === 'auto_confirmed')) continue
          if (dayBlocks.length === 0) continue
          const aiAllowed = force || dayKey !== dateKey() || afterConfirmAt(get().settings.confirmAt)
          const sameSet = !!existing && sameIds(existing.blockIds, dayBlocks.map((b) => b.id))
          const needsAI = aiAllowed && !existing?.aiModel
          if (existing && existing.review === 'pending' && sameSet && !needsAI && !force) continue
          const dayFrames = framesByDay.get(dayKey) ?? []
          const day = aiAllowed
            ? await buildDayMemoryWithAI(currentAi(), dayKey, dayBlocks, dayFrames)
            : buildDayMemory(dayKey, dayBlocks, dayFrames)
          const carried = aiMergeCarry.get(dayKey) ?? existing?.aiMerge
          if (carried) {
            carryOverAiMerge({ aiMerge: carried }, day, dayBlocks)
            aiMergeCarry.delete(dayKey)
          }
          await putDay(day)
          nextDays = { ...nextDays, [dayKey]: day }
          daysUpdated.push(dayKey)
        }

        // 5) L4 画像（每周一次 / 手动 / 首次；facts 走 pendingDiff 确认门）
        const allDays = Object.values(nextDays)
        const allBlocks = Object.values(nextBlocks).filter(isBlockActive)
        let nextProfile = get().profile
        const hasConfirmed = allDays.some((d) => d.review !== 'pending')
        const due = !nextProfile || force || profileDue(nextProfile.rhythm.generatedAt)
        if (hasConfirmed && due) {
          let candidate = buildProfileCandidate(allDays, allBlocks, nextProfile)
          candidate = await enrichProfileWithAI(currentAi(), candidate, allDays, allBlocks)
          await putProfile(candidate)
          nextProfile = candidate
        }
        // 5.5) 项目线跟随新事件块（纯本地重算，不调 AI；人工覆盖原样保留）
        if (nextProfile) {
          const rebuilt = rebuildThreads(allDays, allBlocks, nextProfile)
          if (JSON.stringify(rebuilt.threads) !== JSON.stringify(nextProfile.threads)) {
            await putProfile(rebuilt)
          }
          nextProfile = rebuilt
        }

        // 6) 统计 + 落缓存
        let nativeStats: MemoryNativeStats | null = null
        try {
          nativeStats = await getStats()
        } catch {
          /* 统计失败不阻断同步 */
        }
        nativeLoaded = true
        set({
          blocks: nextBlocks,
          days: nextDays,
          profile: nextProfile,
          stats: deriveStats(nativeStats, nextBlocks, nextDays, get().settings),
          lastSyncAt: nowIso(),
          pendingCount: countPendingBlocks(nextBlocks, dateKey()),
        })
        persist()
        return { framesPulled: frames.length, blocksBuilt, daysUpdated, errors }
      } catch (e) {
        blockHashes = hashesSnap
        cursors = cursorsSnap
        restore(snap)
        set({ lastErr: errMsg(e) })
        notify.error(`记忆同步失败：${errMsg(e)}`)
        return { framesPulled: 0, blocksBuilt: 0, daysUpdated: [], errors: [...errors, errMsg(e)] }
      } finally {
        set({ syncing: false })
      }
    },

    /* ------------------------------ L1 编辑 ------------------------------ */
    updateBlock: async (id, patch) => {
      const cur = get().blocks[id]
      if (!cur) throw new Error('事件块不存在或已被否决')
      const next: EventBlock = { ...cur }
      const edited: string[] = []
      if (patch.title !== undefined) {
        next.title = truncateText(patch.title, 20)
        edited.push('title')
      }
      if (patch.summary !== undefined) {
        next.summary = truncateText(patch.summary, 80)
        edited.push('summary')
      }
      if (patch.category !== undefined) {
        next.category = patch.category
        edited.push('category')
      }
      if (patch.tags !== undefined) {
        next.tags = dedupeStrings(patch.tags, 4, TAG_MAX_LEN, truncateTag)
        edited.push('tags')
      }
      if (patch.keyActions !== undefined) {
        next.keyActions = dedupeStrings(patch.keyActions, 5, 20)
        edited.push('keyActions')
      }
      if (patch.outputs !== undefined) {
        next.outputs = patch.outputs.slice(0, 3)
        edited.push('outputs')
      }
      if (patch.startAt !== undefined) {
        next.startAt = patch.startAt
        edited.push('startAt')
      }
      if (patch.endAt !== undefined) {
        next.endAt = patch.endAt
        edited.push('endAt')
      }
      if (patch.confidence !== undefined) {
        next.confidence = Math.min(1, Math.max(0, patch.confidence))
        edited.push('confidence')
      }
      if (patch.interruptedBy !== undefined) {
        next.interruptedBy = patch.interruptedBy.slice(0, 3)
        edited.push('interruptedBy')
      }
      if (edited.length === 0) return
      next.review = 'edited'
      next.editedFields = [...new Set([...(cur.editedFields ?? []), ...edited])]
      next.validFrom = nowIso()
      delete next.invalidAt

      const snap = snapshot()
      const nextBlocks = { ...snap.blocks, [id]: next }
      const nextDays = dropPendingDays(snap.days, [cur.dateKey])
      set({ blocks: nextBlocks, days: nextDays })
      patchPendingCount(nextBlocks)
      try {
        await putEventBlocks(cur.dateKey, [next])
        blockHashes[id] = hashBlock(next)
        persist()
      } catch (e) {
        restore({ ...snap, days: snap.days })
        notify.error(`保存事件块失败：${errMsg(e)}`)
        throw e
      }
    },

    mergeBlocks: async (ids, title) => {
      const unique = [...new Set(ids)]
      const list = unique
        .map((id) => get().blocks[id])
        .filter((b): b is EventBlock => !!b)
        .sort((a, b) => a.startAt.localeCompare(b.startAt))
      if (list.length < 2) throw new Error('至少选择两个有效事件块才能合并')
      const first = list[0]
      const last = list[list.length - 1]
      const now = nowIso()
      const categoryCount = new Map<WorkCategory, number>()
      for (const b of list) categoryCount.set(b.category, (categoryCount.get(b.category) ?? 0) + 1)
      let category: WorkCategory = first.category
      let categoryBest = -1
      for (const [c, n] of categoryCount) {
        if (n > categoryBest) {
          category = c
          categoryBest = n
        }
      }
      const mergedId = `e_${compactStamp(first.startAt)}_m${list.length}_${shortHash(unique.join('|'), 4)}`
      const merged: EventBlock = {
        id: mergedId,
        dateKey: first.dateKey,
        startAt: first.startAt,
        endAt: last.endAt,
        title: truncateText(title?.trim() || `${first.title}等${list.length}项`, 20),
        summary: truncateText(list.map((b) => b.summary || b.title).join('；'), 80),
        category,
        tags: dedupeStrings(list.flatMap((b) => b.tags), 4, TAG_MAX_LEN, truncateTag),
        keyActions: dedupeStrings(list.flatMap((b) => b.keyActions), 5, 20),
        outputs: list.flatMap((b) => b.outputs).slice(0, 3),
        frameIds: [...new Set(list.flatMap((b) => b.frameIds))],
        confidence: round2(list.reduce((sum, b) => sum + b.confidence, 0) / list.length),
        review: 'edited',
        editedFields: ['merged'],
        source: 'manual',
        mergedFrom: unique,
        validFrom: now,
      }
      const invalidated = list.map((b) => ({ ...b, invalidAt: now }))
      const snap = snapshot()
      const nextBlocks = { ...snap.blocks }
      for (const id of unique) delete nextBlocks[id]
      nextBlocks[mergedId] = merged
      const nextDays = dropPendingDays(snap.days, [...new Set(list.map((b) => b.dateKey))])
      set({ blocks: nextBlocks, days: nextDays })
      patchPendingCount(nextBlocks)
      try {
        const writesByDay = new Map<string, EventBlock[]>()
        const pushWrite = (b: EventBlock): void => {
          const arr = writesByDay.get(b.dateKey)
          if (arr) arr.push(b)
          else writesByDay.set(b.dateKey, [b])
        }
        invalidated.forEach(pushWrite)
        pushWrite(merged)
        for (const [dayKey, records] of writesByDay) await putEventBlocks(dayKey, records)
        for (const id of unique) delete blockHashes[id]
        blockHashes[mergedId] = hashBlock(merged)
        persist()
        return mergedId
      } catch (e) {
        restore(snap)
        notify.error(`合并事件块失败：${errMsg(e)}`)
        throw e
      }
    },

    splitBlock: async (id, at) => {
      const cur = get().blocks[id]
      if (!cur) throw new Error('事件块不存在或已被否决')
      const atMs = Date.parse(at)
      const startMs = Date.parse(cur.startAt)
      const endMs = Date.parse(cur.endAt)
      if (!Number.isFinite(atMs) || atMs <= startMs || atMs >= endMs) {
        throw new Error('拆分点必须位于事件块时间段内')
      }
      const leftFrames: string[] = []
      const rightFrames: string[] = []
      for (const fid of cur.frameIds) {
        const ts = frameTs[fid]
        if (!ts) continue
        if (Date.parse(ts) < atMs) leftFrames.push(fid)
        else rightFrames.push(fid)
      }
      // 帧时间缓存缺失（例如重启后直接拆昨天的块）→ 按时间比例兜底分帧
      if (leftFrames.length === 0 && rightFrames.length === 0 && cur.frameIds.length > 0) {
        const ratio = (atMs - startMs) / Math.max(1, endMs - startMs)
        const cut = Math.max(1, Math.min(cur.frameIds.length - 1, Math.round(cur.frameIds.length * ratio)))
        leftFrames.push(...cur.frameIds.slice(0, cut))
        rightFrames.push(...cur.frameIds.slice(cut))
      }
      const now = nowIso()
      const suffix = shortHash(at, 4)
      const left: EventBlock = {
        ...cur,
        id: `${cur.id}_a${suffix}`,
        endAt: at,
        frameIds: leftFrames,
        review: 'edited',
        editedFields: ['endAt'],
        validFrom: now,
      }
      const right: EventBlock = {
        ...cur,
        id: `${cur.id}_b${suffix}`,
        startAt: at,
        frameIds: rightFrames,
        review: 'edited',
        editedFields: ['startAt'],
        validFrom: now,
      }
      const invalidated = { ...cur, invalidAt: now }
      const snap = snapshot()
      const nextBlocks = { ...snap.blocks }
      delete nextBlocks[cur.id]
      nextBlocks[left.id] = left
      nextBlocks[right.id] = right
      const nextDays = dropPendingDays(snap.days, [cur.dateKey])
      set({ blocks: nextBlocks, days: nextDays })
      patchPendingCount(nextBlocks)
      try {
        await putEventBlocks(cur.dateKey, [invalidated, left, right])
        delete blockHashes[cur.id]
        blockHashes[left.id] = hashBlock(left)
        blockHashes[right.id] = hashBlock(right)
        persist()
      } catch (e) {
        restore(snap)
        notify.error(`拆分事件块失败：${errMsg(e)}`)
        throw e
      }
    },

    rejectBlock: async (id, reason) => {
      const cur = get().blocks[id]
      if (!cur) throw new Error('事件块不存在或已被否决')
      const now = nowIso()
      const rejected: EventBlock = { ...cur, review: 'rejected', invalidAt: now, validFrom: now }
      const snap = snapshot()
      const nextBlocks = { ...snap.blocks }
      delete nextBlocks[id]
      const nextDays = dropPendingDays(snap.days, [cur.dateKey])
      set({ blocks: nextBlocks, days: nextDays })
      patchPendingCount(nextBlocks)
      try {
        await putEventBlocks(cur.dateKey, [rejected])
        delete blockHashes[id]
        persist()
        notify.success(reason?.trim() ? `已否决该事件块：${truncateText(reason.trim(), 12)}` : '已否决该事件块')
      } catch (e) {
        restore(snap)
        notify.error(`否决事件块失败：${errMsg(e)}`)
        throw e
      }
    },

    approveBlock: async (id) => {
      const cur = get().blocks[id]
      if (!cur) throw new Error('事件块不存在或已被否决')
      if (cur.review === 'approved') return
      const next: EventBlock = { ...cur, review: 'approved', validFrom: nowIso() }
      delete next.invalidAt
      const snap = snapshot()
      const nextBlocks = { ...snap.blocks, [id]: next }
      set({ blocks: nextBlocks })
      patchPendingCount(nextBlocks)
      try {
        await putEventBlocks(cur.dateKey, [next])
        blockHashes[id] = hashBlock(next)
        persist()
      } catch (e) {
        restore(snap)
        notify.error(`确认事件块失败：${errMsg(e)}`)
        throw e
      }
    },

    /* ------------------------------ L2 确认门 ------------------------------ */
    confirmDay: async (dateKeyValue, mode = 'user') => {
      const day = get().days[dateKeyValue]
      if (!day) throw new Error('当天还没有日记忆草稿')
      const dayBlocks = blocksOfDay(get().blocks, dateKeyValue)
      if (dayBlocks.length === 0) throw new Error('当天没有可确认的事件块')
      const now = nowIso()
      const nextDay: DayMemory = {
        ...day,
        review: 'confirmed',
        confirmedAt: now,
        confirmMode: mode,
        blockIds: dayBlocks.map((b) => b.id),
      }
      const approved = dayBlocks
        .filter((b) => b.review === 'unreviewed')
        .map((b) => ({ ...b, review: 'approved' as const, validFrom: now }))
      const snap = snapshot()
      const nextBlocks = { ...snap.blocks }
      for (const b of approved) nextBlocks[b.id] = b
      const nextDays = { ...snap.days, [dateKeyValue]: nextDay }
      set({ blocks: nextBlocks, days: nextDays })
      patchPendingCount(nextBlocks)
      try {
        if (approved.length > 0) await putEventBlocks(dateKeyValue, approved)
        for (const b of approved) blockHashes[b.id] = hashBlock(b)
        await putDay(nextDay)
        persist()
        notify.success(mode === 'bulk' ? `已确认 ${dateKeyValue} 的记忆（批量）` : `已确认 ${dateKeyValue} 的记忆`)
      } catch (e) {
        restore(snap)
        notify.error(`确认日记忆失败：${errMsg(e)}`)
        throw e
      }
    },

    unconfirmDay: async (dateKeyValue) => {
      const day = get().days[dateKeyValue]
      if (!day || (day.review !== 'confirmed' && day.review !== 'auto_confirmed')) {
        throw new Error('该日期没有处于已确认状态的日记忆')
      }
      const confirmedAt = Date.parse(day.confirmedAt ?? '')
      if (Number.isFinite(confirmedAt) && Date.now() - confirmedAt > UNCONFIRM_WINDOW_MS) {
        throw new Error('确认已超过 7 天，不能再撤销')
      }
      const nextDay: DayMemory = { ...day, review: 'pending' }
      delete nextDay.confirmedAt
      delete nextDay.confirmMode
      const snap = snapshot()
      set({ days: { ...snap.days, [dateKeyValue]: nextDay } })
      try {
        await putDay(nextDay)
        persist()
      } catch (e) {
        restore(snap)
        notify.error(`撤销确认失败：${errMsg(e)}`)
        throw e
      }
    },

    discardDay: async (dateKeyValue) => {
      const day = get().days[dateKeyValue]
      if (!day) throw new Error('当天还没有日记忆')
      const snap = snapshot()
      const nextBlocks: Record<string, EventBlock> = {}
      for (const [id, b] of Object.entries(snap.blocks)) {
        if (b.dateKey === dateKeyValue) delete blockHashes[id]
        else nextBlocks[id] = b
      }
      const nextDays = { ...snap.days }
      delete nextDays[dateKeyValue]
      set({ blocks: nextBlocks, days: nextDays })
      patchPendingCount(nextBlocks)
      try {
        await clearMemoryBridge({ date: dateKeyValue })
        persist()
        notify.info(`已丢弃 ${dateKeyValue} 的记忆`)
      } catch (e) {
        restore(snap)
        notify.error(`丢弃日记忆失败：${errMsg(e)}`)
        throw e
      }
    },

    regenerateDay: async (dateKeyValue) => {
      const day = get().days[dateKeyValue]
      if (day && (day.review === 'confirmed' || day.review === 'auto_confirmed')) {
        throw new Error('已确认的日记忆请先撤销确认，再重新生成')
      }
      // 先读帧（clear 会连带删掉 L0，所以必须先把帧拿到手）
      const pull = await pullFrames({ sinceDate: dateKeyValue, cursor: '' })
      const dayFrames = pull.frames.filter((f) => dateKeyOfTs(f.ts) === dateKeyValue)
      if (dayFrames.length === 0) throw new Error('这一天没有可用的帧卡，无法重新生成')
      for (const f of dayFrames) frameTs[f.id] = f.ts
      const snap = snapshot()
      const kept = Object.values(snap.blocks).filter(
        (b) => b.dateKey === dateKeyValue && (b.review === 'edited' || b.review === 'approved'),
      )
      const rebuilt = await refineBlocksWithAI(currentAi(), buildEventBlocks(dayFrames), dayFrames)
      const rebuiltFresh = rebuilt.filter((b) => !kept.some((k) => k.id === b.id))
      try {
        // 重写该天：先清掉旧 L1/L2，再把保留块与新块写回（避免 append-only 里旧自动块漂回来）
        await clearMemoryBridge({ date: dateKeyValue })
        const writeList = [...kept, ...rebuiltFresh]
        if (writeList.length > 0) await putEventBlocks(dateKeyValue, writeList)
        for (const b of writeList) blockHashes[b.id] = hashBlock(b)
        const newDay = await buildDayMemoryWithAI(currentAi(), dateKeyValue, writeList, dayFrames)
        carryOverAiMerge(day, newDay, writeList)
        await putDay(newDay)
        const nextBlocks: Record<string, EventBlock> = {}
        for (const [id, b] of Object.entries(snap.blocks)) if (b.dateKey !== dateKeyValue) nextBlocks[id] = b
        for (const b of writeList) nextBlocks[b.id] = b
        set({ blocks: nextBlocks, days: { ...snap.days, [dateKeyValue]: newDay } })
        patchPendingCount(nextBlocks)
        persist()
        // 事件块重写过了：项目线随之本地重算（不调 AI）
        await refreshThreadsLocal()
        notify.success(`已重新生成 ${dateKeyValue} 的记忆草稿`)
      } catch (e) {
        restore(snap)
        notify.error(`重新生成失败：${errMsg(e)}`)
        throw e
      }
    },

    /* ------------------------------ L4 画像 diff ------------------------------ */
    acceptProfileDiff: (ids) => {
      const profile = get().profile
      if (!profile) return
      const next = acceptDiffOnProfile(profile, ids)
      if (next === profile) return
      set({ profile: next })
      void putProfile(next)
        .then(() => {
          persist()
        })
        .catch((e: unknown) => {
          set({ profile })
          notify.error(`画像变更保存失败：${errMsg(e)}`)
        })
    },

    rejectProfileDiff: (ids) => {
      const profile = get().profile
      if (!profile) return
      const next = rejectDiffOnProfile(profile, ids)
      if (next === profile) return
      set({ profile: next })
      void putProfile(next)
        .then(() => {
          persist()
        })
        .catch((e: unknown) => {
          set({ profile })
          notify.error(`画像变更保存失败：${errMsg(e)}`)
        })
    },

    /* ------------------------------ 项目线人工编辑（M4 详情） ------------------------------ */
    patchThreadOverride: async (id, patch) => {
      const profile = get().profile
      if (!profile) return
      const prev = profile
      const overrides = { ...(profile.threadOverrides ?? {}) }
      if (patch === null) {
        delete overrides[id]
      } else {
        const merged: Record<string, unknown> = { ...(overrides[id] ?? {}), ...patch }
        // 显式 undefined 不落库；字段清零后不留空对象，避免 overrides 无限膨胀
        for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key]
        overrides[id] = merged as (typeof overrides)[string]
      }
      const next = { ...profile, threadOverrides: overrides }
      set({ profile: next })
      try {
        await putProfile(next)
        persist()
      } catch (e) {
        set({ profile: prev })
        notify.error(`项目线保存失败：${errMsg(e)}`)
        throw e
      }
    },

    mergeThreads: async (sourceId, targetId) => {
      if (sourceId === targetId) return
      const profile = get().profile
      if (!profile) return
      const prev = profile
      const overrides = { ...(profile.threadOverrides ?? {}) }
      overrides[sourceId] = { ...(overrides[sourceId] ?? {}), mergedInto: targetId }
      overrides[targetId] = {
        ...(overrides[targetId] ?? {}),
        mergedFrom: [...new Set([...(overrides[targetId]?.mergedFrom ?? []), sourceId])],
      }
      const next = { ...profile, threadOverrides: overrides }
      set({ profile: next })
      try {
        await putProfile(next)
        persist()
      } catch (e) {
        set({ profile: prev })
        notify.error(`合并项目线失败：${errMsg(e)}`)
        throw e
      }
    },

    unmergeThreads: async (sourceId, targetId) => {
      const profile = get().profile
      if (!profile) return
      const prev = profile
      const overrides = { ...(profile.threadOverrides ?? {}) }
      const source = overrides[sourceId]
      if (source) {
        const nextSource = { ...source }
        delete nextSource.mergedInto
        overrides[sourceId] = nextSource
      }
      const target = overrides[targetId]
      if (target?.mergedFrom) {
        overrides[targetId] = { ...target, mergedFrom: target.mergedFrom.filter((x) => x !== sourceId) }
      }
      const next = { ...profile, threadOverrides: overrides }
      set({ profile: next })
      try {
        await putProfile(next)
        persist()
      } catch (e) {
        set({ profile: prev })
        notify.error(`撤销合并失败：${errMsg(e)}`)
        throw e
      }
    },

    ensureThreadSchema: async () => {
      const s = get()
      const profile = s.profile
      if (!profile || (profile.threadSchema ?? 1) >= THREAD_SCHEMA) return
      await refreshThreadsLocal()
    },

    /* ------------------------------ 设置 / 清理 / 统计 ------------------------------ */
    updateSettings: async (patch) => {
      const prev = get().settings
      const next = sanitizeSettings({ ...prev, ...patch })
      set({ settings: next })
      writeMemorySettings(next)
      try {
        await pushMemoryConfig(buildMemoryConfig(next, currentAi(), get().pauseUntil))
      } catch (e) {
        set({ settings: prev })
        writeMemorySettings(prev)
        notify.error(`记忆设置保存失败：${errMsg(e)}`)
        throw e
      }
      await get().refreshStats()
    },

    clearMemory: async (range) => {
      const prev = snapshot()
      const keys = dateKeysInRange(range)
      const nextBlocks: Record<string, EventBlock> = {}
      for (const [id, b] of Object.entries(prev.blocks)) {
        if (keys !== null && !keys.has(b.dateKey)) nextBlocks[id] = b
        else delete blockHashes[id]
      }
      const nextDays: Record<string, DayMemory> = {}
      for (const [k, d] of Object.entries(prev.days)) {
        if (keys !== null && !keys.has(k)) nextDays[k] = d
      }
      const nextProfile = range === 'all' ? null : prev.profile
      set({ blocks: nextBlocks, days: nextDays, profile: nextProfile })
      patchPendingCount(nextBlocks)
      try {
        await clearMemoryBridge(range)
        if (range === 'all') {
          for (const id of Object.keys(blockHashes)) delete blockHashes[id]
          cursors = { frames: '', results: '' }
        }
        persist()
        await get().refreshStats()
        notify.success(range === 'all' ? '已清除全部记忆' : range === '7d' ? '已清除近 7 天记忆' : '已清除今天的记忆')
      } catch (e) {
        restore(prev)
        notify.error(`清除记忆失败：${errMsg(e)}`)
        throw e
      }
    },

    refreshStats: async () => {
      let native: MemoryNativeStats | null = null
      try {
        native = await getStats()
      } catch {
        /* 原生统计不可用时用本地推算值 */
      }
      const s = get()
      set({ stats: deriveStats(native, s.blocks, s.days, s.settings) })
    },

    ensureEngine: async (): Promise<boolean> => {
      const s = get()
      if (!s.settings.enabled) return false
      try {
        // 配置内容没变时原生会跳过重启；引擎已停时同一条配置会把它重新拉起
        await pushMemoryConfig(buildCurrentConfig())
      } catch {
        return false
      }
      await get().refreshStats()
      return get().stats?.running === true
    },

    /* ------------------------------ 追加能力 ------------------------------ */
    pauseMemory: async (until) => {
      const prev = get().pauseUntil
      set({ pauseUntil: until })
      try {
        await pushMemoryConfig(buildMemoryConfig(get().settings, currentAi(), until))
      } catch (e) {
        set({ pauseUntil: prev })
        notify.error(`同步暂停状态失败：${errMsg(e)}`)
        throw e
      }
      notify.info(until ? '已暂停自动记录' : '已恢复自动记录')
    },

    recomputeProfile: async () => {
      const s = get()
      const allDays = Object.values(s.days)
      const allBlocks = Object.values(s.blocks).filter(isBlockActive)
      if (!allDays.some((d) => d.review !== 'pending')) {
        notify.info('还没有已确认的日记忆，画像暂不可用')
        return
      }
      const prev = s.profile
      try {
        let candidate = buildProfileCandidate(allDays, allBlocks, prev)
        candidate = await enrichProfileWithAI(currentAi(), candidate, allDays, allBlocks)
        await putProfile(candidate)
        set({ profile: candidate })
        persist()
        const added = candidate.pendingDiff?.added.length ?? 0
        notify.ai(added > 0 ? `画像已重算，有 ${added} 条新事实待确认` : '画像已重算，暂无新变化')
      } catch (e) {
        set({ profile: prev })
        notify.error(`重算画像失败：${errMsg(e)}`)
        throw e
      }
    },

    loadDay: async (dateKeyValue) => {
      try {
        const records = await getEventBlocks(dateKeyValue)
        const day = await getDay(dateKeyValue)
        const nextBlocks = { ...get().blocks }
        for (const b of normalizeBlockVersions(records)) nextBlocks[b.id] = b
        const nextDays = { ...get().days }
        if (day) nextDays[dateKeyValue] = day
        set({ blocks: nextBlocks, days: nextDays })
        patchPendingCount(nextBlocks)
        persist()
      } catch (e) {
        notify.error(`读取 ${dateKeyValue} 的记忆失败：${errMsg(e)}`)
      }
    },

    /* ------------------------------ AI 智能整理 ------------------------------ */

    runAiMerge: async (dateKeyValue, opts) => {
      const silent = opts?.silent === true
      if (aiMergeInFlight) {
        if (!silent) notify.info('正在整理中，稍等它跑完')
        return null
      }
      aiMergeInFlight = true
      set({ aiMergeBusyDay: dateKeyValue })
      try {
        const state = get()
        const outcome = await analyzeDayWithAI({
          dateKey: dateKeyValue,
          blocks: state.blocks,
          profile: state.profile,
          settings: state.settings,
          ai: currentAi(),
        })
        if (!outcome.ok || !outcome.result) {
          // 块太少/没配 AI 属于正常提示；后台静默跑时不打扰
          if (!silent) notify.info(outcome.message ?? 'AI 没有返回可用的整理结果')
          return null
        }
        const result = outcome.result
        const snap = snapshot()
        const dayBlocks = Object.values(snap.blocks)
          .filter((b) => b.dateKey === dateKeyValue && !b.invalidAt && b.review !== 'rejected')
          .sort((a, b) => a.startAt.localeCompare(b.startAt))
        const existing = snap.days[dateKeyValue]
        const nextDay: DayMemory = existing
          ? { ...existing, aiMerge: result }
          : { ...buildDayMemory(dateKeyValue, dayBlocks), aiMerge: result }
        set({ days: { ...snap.days, [dateKeyValue]: nextDay } })
        try {
          await putDay(nextDay)
          persist()
          return result
        } catch (e) {
          restore(snap)
          notify.error(`保存 AI 整理结果失败：${errMsg(e)}`)
          return null
        }
      } finally {
        aiMergeInFlight = false
        set({ aiMergeBusyDay: null })
      }
    },

    applyAiMerge: async (dateKeyValue, acceptedOpIds, opts) => {
      const silent = opts?.silent === true

      const snap = snapshot()
      const day = snap.days[dateKeyValue]
      const result = day?.aiMerge
      if (!day || !result) return 0
      const accepted = new Set(acceptedOpIds)
      const ops = result.ops.filter((op) => accepted.has(op.id))
      const fuseOps = ops.filter((op): op is Extract<AiMergeOp, { op: 'fuse' }> => op.op === 'fuse')
      const now = nowIso()
      const nextBlocks = { ...snap.blocks }
      const invalidatedVersions: EventBlock[] = []
      const created: string[] = []
      const segmentOf = (sid: string): AiWorkSegment | undefined =>
        result.segments.find((x) => x.id === sid) ?? result.baseSegments.find((x) => x.id === sid)
      const titleOf = (sid: string): string => segmentOf(sid)?.title ?? ''
      let nextResult = result
      for (const op of fuseOps) {
        // 融合段可能已在结果里（含全部成员块），也可能只有基线段 → 两种都兼容
        const fused = result.segments.find((x) => x.id === op.newSegmentId)
        const ids = [...new Set(fused ? fused.blockIds : op.segments.flatMap((sid) => segmentOf(sid)?.blockIds ?? []))]
          .filter((id) => !!nextBlocks[id] && !nextBlocks[id].invalidAt)
          .sort((a, b) => nextBlocks[a].startAt.localeCompare(nextBlocks[b].startAt))
        if (ids.length < 2) continue
        const list = ids.map((id) => nextBlocks[id])
        const merged = buildFusedBlock(list, op.title, op.topic)
        invalidatedVersions.push(...list.map((b) => ({ ...b, invalidAt: now })))
        for (const id of ids) delete nextBlocks[id]
        nextBlocks[merged.id] = merged
        created.push(merged.id)
        nextResult = remapResultAfterFuse(nextResult, op, merged.id)
      }
      // 关系/拆段/改名只改呈现口径，不动块；acceptedOps 记下用户这次确认了什么
      const acceptedOps: AiMergeOp[] = ops.map((op) => op)
      const nextAiMerge: AiMergeDayResult = {
        ...nextResult,
        acceptedOps,
        applied: {
          at: now,
          batchId: result.batchId,
          opIds: ops.map((op) => op.id),
          createdBlockIds: created,
          invalidatedBlockIds: invalidatedVersions.map((b) => b.id),
          undo: { restore: invalidatedVersions, created },
        },
      }
      const nextDay: DayMemory = { ...day, aiMerge: nextAiMerge }
      const nextDays = { ...snap.days, [dateKeyValue]: nextDay }
      set({ blocks: nextBlocks, days: nextDays })
      patchPendingCount(nextBlocks)
      try {
        if (invalidatedVersions.length > 0) {
          const writesByDay = new Map<string, EventBlock[]>()
          const pushWrite = (b: EventBlock): void => {
            const arr = writesByDay.get(b.dateKey)
            if (arr) arr.push(b)
            else writesByDay.set(b.dateKey, [b])
          }
          invalidatedVersions.forEach(pushWrite)
          for (const id of created) pushWrite(nextBlocks[id])
          for (const [dayKeyValue, records] of writesByDay) await putEventBlocks(dayKeyValue, records)
          for (const b of invalidatedVersions) delete blockHashes[b.id]
          for (const id of created) blockHashes[id] = hashBlock(nextBlocks[id])
        }
        await putDay(nextDay)
        persist()
        // B 层迭代：把用户确认过的命名/判例沉淀下来（被动进，不查不推）
        for (const op of ops) {
          if (op.op === 'fuse') {
            recordMergeLexicon(op.topic)
            if (op.segments.length === 2) recordMergeCase('same', titleOf(op.segments[0]), titleOf(op.segments[1]), dateKeyValue)
          } else if (op.op === 'rename') {
            recordMergeLexicon(op.topic ?? '')
          } else if (op.op === 'relate' && op.relation === 'parallel') {
            recordMergeCase('parallel', titleOf(op.a), titleOf(op.b), dateKeyValue)
          }
        }
        if (!silent) {
          notify.success(
            created.length > 0
              ? `已应用整理结果：合并了 ${created.length} 组事件块`
              : '已应用整理结果：工作段与关联已更新',
          )
        }
        return created.length
      } catch (e) {
        restore(snap)
        notify.error(`应用整理结果失败：${errMsg(e)}`)
        throw e
      }
    },

    rejectAiMergeOp: async (dateKeyValue, opId) => {
      const state = get()
      const day = state.days[dateKeyValue]
      const result = day?.aiMerge
      if (!day || !result) return
      const op = result.ops.find((x) => x.id === opId)
      if (!op) return
      const titleOf = (sid: string): string =>
        (result.segments.find((x) => x.id === sid) ?? result.baseSegments.find((x) => x.id === sid))?.title ?? ''
      const acceptedOps = result.acceptedOps.filter((x) => x.id !== opId)
      const rejectedOps = [...(result.rejectedOps ?? []), op]
      let relations = result.relations
      let segments = result.segments
      if (op.op === 'relate') {
        const bSeg = op.b.includes('#') ? op.b.split('#')[1] : op.b
        relations = relations.filter(
          (r) => !((r.a.segmentId === op.a && r.b.segmentId === bSeg) || (r.a.segmentId === bSeg && r.b.segmentId === op.a)),
        )
        segments = segments.map((seg) => ({
          ...seg,
          relations: seg.relations.filter((ref) => ref.otherSegmentId !== op.a && ref.otherSegmentId !== bSeg),
        }))
        if (op.relation === 'parallel') recordMergeCase('distinct', titleOf(op.a), titleOf(bSeg), dateKeyValue)
      }
      if (op.op === 'fuse') recordMergeCase('distinct', titleOf(op.segments[0] ?? ''), titleOf(op.segments[1] ?? ''), dateKeyValue)
      const nextDay: DayMemory = {
        ...day,
        aiMerge: { ...result, relations, segments, acceptedOps, rejectedOps },
      }
      set({ days: { ...state.days, [dateKeyValue]: nextDay } })
      try {
        await putDay(nextDay)
        persist()
      } catch (e) {
        notify.error(`保存设置失败：${errMsg(e)}`)
      }
    },

    undoAiMerge: async (dateKeyValue) => {
      const snap = snapshot()
      const day = snap.days[dateKeyValue]
      const result = day?.aiMerge
      const applied = result?.applied
      if (!day || !result || !applied) {
        notify.info('没有可撤销的整理应用')
        return false
      }
      const nextBlocks = { ...snap.blocks }
      const restoreList: EventBlock[] = applied.undo.restore.map((b) => ({ ...b, invalidAt: undefined }))
      for (const b of restoreList) nextBlocks[b.id] = b
      for (const id of applied.undo.created) delete nextBlocks[id]
      // 段成员里的「新块 id」一并还原成旧块，否则撤销后时间线会把整段落进兜底组
      let segments = result.segments
      for (const op of result.ops) {
        if (op.op !== 'fuse' || !applied.opIds.includes(op.id)) continue
        const oldIds = op.segments.flatMap((sid) => result.baseSegments.find((seg) => seg.id === sid)?.blockIds ?? [])
        if (oldIds.length === 0) continue
        segments = segments.map((seg) => (seg.id === op.newSegmentId ? { ...seg, blockIds: oldIds } : seg))
      }
      const nextAiMerge: AiMergeDayResult = { ...result, segments, acceptedOps: [], applied: undefined }
      const nextDay: DayMemory = { ...day, aiMerge: nextAiMerge }
      set({ blocks: nextBlocks, days: { ...snap.days, [dateKeyValue]: nextDay } })
      patchPendingCount(nextBlocks)
      try {
        const writesByDay = new Map<string, EventBlock[]>()
        for (const b of restoreList) {
          const arr = writesByDay.get(b.dateKey)
          if (arr) arr.push(b)
          else writesByDay.set(b.dateKey, [b])
        }
        for (const [dayKeyValue, records] of writesByDay) await putEventBlocks(dayKeyValue, records)
        for (const b of restoreList) blockHashes[b.id] = hashBlock(b)
        for (const id of applied.undo.created) delete blockHashes[id]
        await putDay(nextDay)
        persist()
        notify.success('已撤销这次 AI 整理的应用')
        return true
      } catch (e) {
        restore(snap)
        notify.error(`撤销 AI 整理失败：${errMsg(e)}`)
        return false
      }
    },

    seedDemoData: async () => {
      if (!isMockMode()) {
        notify.info('演示数据只能在浏览器调试模式生成')
        return
      }
      const { yesterday, frames } = seedMockDemoFrames()
      nativeLoaded = true
      await get().syncNow({ force: true })
      if (get().days[yesterday] && get().days[yesterday].review === 'pending') {
        try {
          await get().confirmDay(yesterday, 'bulk')
        } catch {
          /* 演示数据确认失败不阻塞 */
        }
      }
      await get().syncNow({ force: true })
      await get().recomputeProfile()
      notify.success(`已生成演示数据：昨天 + 今天共 ${frames} 帧`)
    },
  }
})

/* ============================== 自动联动（模块级副作用，仅浏览器） ============================== */

if (typeof window !== 'undefined') {
  const queueConfigPush = (): void => {
    if (configPushTimer !== null) clearTimeout(configPushTimer)
    configPushTimer = setTimeout(() => {
      configPushTimer = null
      void pushMemoryConfig(buildCurrentConfig()).catch(() => {
        /* 配置推送失败由设置页/同步时的错误提示兜底 */
      })
    }, 800)
  }

  // AI 设置（key/model/baseURL）变化 → 重新下发记忆配置，原生无需重启
  let lastAiKey = JSON.stringify(useSettingsStore.getState().ai)
  useSettingsStore.subscribe(() => {
    const key = JSON.stringify(useSettingsStore.getState().ai)
    if (key === lastAiKey) return
    lastAiKey = key
    queueConfigPush()
  })

  // 回前台轻同步一次（记录引擎在后台仍在写主存，回前台即见）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    const s = useMemoryStore.getState()
    if (s.settings.enabled) void s.syncNow({ force: true })
  })
}

/* ----------------------- 引擎健康看门狗（自动恢复） ----------------------- */
// 原生引擎会被系统回收、被长时任务取消、被崩溃打断；Web 侧不能等用户点按钮，
// 发现「统计拿得到但 running=false」就重下发配置（内容不变时原生不会重启在跑的引擎）。
let healthTimer: ReturnType<typeof setInterval> | null = null
let lastRecoverAt = 0
let lastRecoverToastAt = 0

async function memoryHealthTick(reason: string): Promise<void> {
  try {
    if (isMockMode()) return
    const s = useMemoryStore.getState()
    if (!s.settings.enabled) return
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
    let st = s.stats
    if (!st) {
      await s.refreshStats()
      st = useMemoryStore.getState().stats
    }
    if (!st || st.running) return
    const now = Date.now()
    if (now - lastRecoverAt < 20_000) return
    lastRecoverAt = now
    console.warn(`[memory] engine not running (${reason}) → auto recover`)
    const ok = await s.ensureEngine()
    if (ok && now - lastRecoverToastAt > 60_000) {
      lastRecoverToastAt = now
      notify.success('已自动恢复原生采集')
    }
  } catch (e) {
    console.warn('[memory] health tick failed', e)
  }
}

/** 幂等启动：每 45s 一次 + 回前台立即一次（引擎被系统/崩溃打断后自动拉起） */
export function startMemoryHealthWatch(): void {
  if (typeof window === 'undefined' || healthTimer !== null) return
  healthTimer = setInterval(() => {
    void memoryHealthTick('interval')
  }, 45_000)
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void memoryHealthTick('foreground')
  })
  void memoryHealthTick('start')
}

/** 供 App/设置页调用：启动记忆自动同步（幂等；仅记忆开启时拉取） */
export async function startMemorySync(): Promise<void> {
  const s = useMemoryStore.getState()
  if (!s.initialized) await s.hydrate()
  if (s.settings.enabled) await s.syncNow({ force: false })
}
