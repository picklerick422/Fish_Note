import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'
import { uid } from '@/lib/utils'
import type { WorkCategory } from '@/lib/classifier'

export interface CaptureRecord {
  id: string
  startedAt: string
  endedAt: string
  category: WorkCategory
  summary: string
  confidence: number
  source: 'screenshot' | 'manual'
  screenshotDataUrl?: string // 可选，PRESERVE=true 时保留（注意配额）
  /** 缩略图（JPEG 0.6 / 512px 边），按 B 方案持久化，最多 12 张（auto 8 + manual 4） */
  screenshotThumb?: string
  details?: string // JSON.stringify({ provider, model, app, windowTitle, captureSource, captureErr })
  createdAt: string
}

interface CaptureState {
  records: CaptureRecord[]
  addRecord: (r: Omit<CaptureRecord, 'id' | 'createdAt'>) => CaptureRecord
  query: (startDate?: string, endDate?: string) => CaptureRecord[]
  clearOld: (keepDays?: number, maxCount?: number) => number
  remove: (id: string) => void
  clearAll: () => void
  clearThumbs: () => number
}

export const useCaptureStore = create<CaptureState>()(
  persist(
    (set, get) => ({
      records: [],
      addRecord: (input) => {
        const rec: CaptureRecord = { id: uid('cap'), createdAt: new Date().toISOString(), ...input }
        let next = [...get().records, rec]
        // 缩略图配额：总额 12，张内 auto 8 + manual 4（B方案）
        const withThumb = next.filter((r) => !!r.screenshotThumb)
        if (withThumb.length > 12) {
          // 按类型统计
          const autoThumbs = withThumb.filter((r) => r.source === 'screenshot')
          const manualThumbs = withThumb.filter((r) => r.source === 'manual')
          let toEvict: CaptureRecord | undefined
          if (autoThumbs.length > 8) toEvict = autoThumbs[0] // 最旧 auto
          else if (manualThumbs.length > 4) toEvict = manualThumbs[0]
          else toEvict = withThumb[0] // 总额超限，踢最旧
          if (toEvict) {
            next = next.map((r) => (r.id === toEvict!.id ? { ...r, screenshotThumb: undefined } : r))
          }
        }
        set({ records: next })
        return rec
      },
      query: (start, end) => {
        const all = get().records
        if (!start && !end) return [...all].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
        return all
          .filter((r) => {
            const day = r.startedAt.slice(0, 10)
            if (start && day < start) return false
            if (end && day > end) return false
            return true
          })
          .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
      },
      clearOld: (keepDays = 7, maxCount = 200) => {
        const cutoff = Date.now() - keepDays * 86400000
        const before = get().records.length
        let kept = get().records.filter((r) => new Date(r.startedAt).getTime() >= cutoff)
        if (kept.length > maxCount) kept = kept.slice(kept.length - maxCount)
        const removed = before - kept.length
        if (removed > 0) set({ records: kept })
        return removed
      },
      remove: (id) => set((s) => ({ records: s.records.filter((r) => r.id !== id) })),
      clearAll: () => set({ records: [] }),
      clearThumbs: () => {
        const before = get().records.filter((r) => !!r.screenshotThumb).length
        if (before === 0) return 0
        set((s) => ({ records: s.records.map((r) => (r.screenshotThumb ? { ...r, screenshotThumb: undefined } : r)) }))
        return before
      },
    }),
    { name: 'sg-captures', version: 1, storage: createThrottledStorage() },
  ),
)
