/**
 * 记忆页的 store 适配层：MemoryStoreApi 的选择器 + 视图派生数据（无 JSX）。
 *
 * memory-core 在 MemoryStoreApi 之外追加的运行时能力（initialized / hydrate /
 * pauseUntil / pauseMemory / recomputeProfile / loadDay / seedDemoData）在这里声明为
 * 可选字段：UI 按能力探测使用，store 尚未落地时也能按契约类型编译。
 */
import { useEffect } from 'react'
import { useMemoryStore } from '@/store/useMemoryStore'
import { CATEGORY_COLOR, type WorkCategory } from '@/lib/classifier'
import type { DayMemory, DayReview, EventBlock, MemoryStoreApi } from '@/types/memory'
import { blockMinutes } from './shared'

/** memory-core 追加能力（可选） */
export interface MemoryExtras {
  initialized?: boolean
  pauseUntil?: string | null
  lastErr?: string | null
  hydrate?: () => Promise<void>
  pauseMemory?: (until: string | null) => Promise<void>
  recomputeProfile?: () => Promise<void>
  loadDay?: (dateKey: string) => Promise<void>
  seedDemoData?: () => Promise<void>
}

export type MemoryUiState = MemoryStoreApi & MemoryExtras

/** 带追加能力的 zustand 选择器（组件内使用，保持 hook 语义） */
export const useMemory = useMemoryStore as unknown as <T>(selector: (state: MemoryUiState) => T) => T

export const memoryState = (): MemoryUiState => useMemoryStore.getState() as unknown as MemoryUiState

/** 首屏水合：memory-core 落地后 initialized 为 false 时拉一次文件层数据 */
export function useHydrateMemory(): void {
  const initialized = useMemory((s) => s.initialized)
  useEffect(() => {
    if (initialized === false) {
      const state = memoryState()
      void state.hydrate?.().catch(() => undefined)
    }
  }, [initialized])
}

/* ---------------- 视图派生数据 ---------------- */

/** 当前有效块（store 已滤 invalidAt，这里只做防御性过滤 + 排序） */
export function validBlocks(blocks: Record<string, EventBlock>): EventBlock[] {
  return Object.values(blocks)
    .filter((b) => !b.invalidAt)
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
}

export interface DayGroup {
  day: string
  blocks: EventBlock[]
  minutes: number
  /** 待审块（unreviewed + edited） */
  pending: number
  distribution: Array<{ category: WorkCategory; minutes: number }>
}

/** 按天分组（新 → 旧）；块已按开始时间升序。默认剔除已否决块（时间线「已否决」筛选时显式纳入） */
export function groupBlocksByDay(
  blocks: Record<string, EventBlock>,
  opts: { includeRejected?: boolean } = {},
): DayGroup[] {
  const map = new Map<string, EventBlock[]>()
  for (const b of validBlocks(blocks)) {
    if (b.review === 'rejected' && !opts.includeRejected) continue
    const list = map.get(b.dateKey)
    if (list) list.push(b)
    else map.set(b.dateKey, [b])
  }
  return [...map.entries()]
    .sort((a, b) => b[0].localeCompare(a[0]))
    .map(([day, list]) => {
      const distMap = new Map<WorkCategory, number>()
      let minutes = 0
      let pending = 0
      for (const b of list) {
        const m = blockMinutes(b.startAt, b.endAt)
        minutes += m
        distMap.set(b.category, (distMap.get(b.category) ?? 0) + m)
        if (b.review === 'unreviewed' || b.review === 'edited') pending++
      }
      const distribution = [...distMap.entries()]
        .map(([category, mm]) => ({ category, minutes: mm }))
        .sort((a, b) => b.minutes - a.minutes)
      return { day, blocks: list, minutes, pending, distribution }
    })
}

export function dayDistribution(blocks: EventBlock[]): Array<{ category: WorkCategory; minutes: number }> {
  const map = new Map<WorkCategory, number>()
  for (const b of blocks) {
    map.set(b.category, (map.get(b.category) ?? 0) + blockMinutes(b.startAt, b.endAt))
  }
  return [...map.entries()].map(([category, minutes]) => ({ category, minutes })).sort((a, b) => b.minutes - a.minutes)
}

export function dayReviewOf(days: Record<string, DayMemory>, day: string): DayReview | undefined {
  return days[day]?.review
}

/** 全部项目标签（画像项目线卡 / 时间线项目筛选共用） */
export function collectTags(blocks: Record<string, EventBlock>): string[] {
  const counts = new Map<string, number>()
  for (const b of Object.values(blocks)) {
    for (const t of b.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t)
}

export function findBlock(blocks: Record<string, EventBlock>, id: string | undefined): EventBlock | undefined {
  if (!id) return undefined
  return blocks[id]
}

/** 分类分布（L2 优先，缺失时按 L1 兜底；供分布微条与画像页共用） */
export function distributionOfDay(dayMemory: DayMemory | null | undefined, blocks: EventBlock[]) {
  if (dayMemory && dayMemory.distribution.length > 0) return dayMemory.distribution
  return dayDistribution(blocks)
}

/** 分类主题色（chip / 微条同源，集中在这里避免页面各自取色） */
export function categoryColor(category: WorkCategory): string {
  return CATEGORY_COLOR[category]
}
