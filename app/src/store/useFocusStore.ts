import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'
import { uid } from '@/lib/utils'

export interface FocusSession {
  id: string
  key: string // 归一化键：route 或 notebookId 或 category
  label: string // 展示名
  startedAt: string // ISO
  endedAt: string // ISO
  durationSec: number
  createdAt: string
}

interface FocusState {
  sessions: FocusSession[]
  pushSession: (key: string, label: string, startedAt: string, endedAt: string, durationSec: number) => void
  clearOld: (keepDays?: number, maxCount?: number) => number
  usageByKey: (startDate?: string, endDate?: string) => Array<{ key: string; label: string; totalSec: number; count: number }>
}

export const useFocusStore = create<FocusState>()(
  persist(
    (set, get) => ({
      sessions: [],
      pushSession: (key, label, startedAt, endedAt, durationSec) => {
        if (durationSec < 5) return // 忽略极短切换（同小黑阈值）
        const sess: FocusSession = {
          id: uid('focus'),
          key,
          label: label || key,
          startedAt,
          endedAt,
          durationSec: Math.round(durationSec),
          createdAt: new Date().toISOString(),
        }
        set((s) => ({ sessions: [...s.sessions, sess] }))
      },
      clearOld: (keepDays = 7, maxCount = 2000) => {
        const cutoff = Date.now() - keepDays * 86400000
        const before = get().sessions.length
        let kept = get().sessions.filter((sess) => new Date(sess.startedAt).getTime() >= cutoff)
        if (kept.length > maxCount) kept = kept.slice(kept.length - maxCount)
        const removed = before - kept.length
        if (removed > 0) set({ sessions: kept })
        return removed
      },
      usageByKey: (startDate, endDate) => {
        const map = new Map<string, { key: string; label: string; totalSec: number; count: number }>()
        for (const s of get().sessions) {
          const day = s.startedAt.slice(0, 10)
          if (startDate && day < startDate) continue
          if (endDate && day > endDate) continue
          const cur = map.get(s.key) ?? { key: s.key, label: s.label, totalSec: 0, count: 0 }
          cur.totalSec += s.durationSec
          cur.count += 1
          map.set(s.key, cur)
        }
        return [...map.values()].sort((a, b) => b.totalSec - a.totalSec)
      },
    }),
    { name: 'sg-focus', version: 1, storage: createThrottledStorage() },
  ),
)
