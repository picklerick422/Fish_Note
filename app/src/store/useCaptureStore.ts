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
  details?: string // JSON.stringify({ provider, model, app, windowTitle })
  createdAt: string
}

interface CaptureState {
  records: CaptureRecord[]
  addRecord: (r: Omit<CaptureRecord, 'id' | 'createdAt'>) => CaptureRecord
  query: (startDate?: string, endDate?: string) => CaptureRecord[]
  clearOld: (keepDays?: number, maxCount?: number) => number
  remove: (id: string) => void
  clearAll: () => void
}

export const useCaptureStore = create<CaptureState>()(
  persist(
    (set, get) => ({
      records: [],
      addRecord: (input) => {
        const rec: CaptureRecord = { id: uid('cap'), createdAt: new Date().toISOString(), ...input }
        set((s) => ({ records: [...s.records, rec] }))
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
    }),
    { name: 'sg-captures', version: 1, storage: createThrottledStorage() },
  ),
)
