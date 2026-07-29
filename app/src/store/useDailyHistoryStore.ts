import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { DailyRecord, DailyStyle } from '@/types'
import { uid } from '@/lib/utils'
import { createThrottledStorage } from '@/lib/persistStorage'

export interface AddRecordInput {
  input: string
  output: string
  style?: DailyStyle
}

interface DailyHistoryState {
  records: DailyRecord[]
  addRecord: (input: AddRecordInput) => DailyRecord
  markSaved: (id: string) => void
  deleteRecord: (id: string) => void
  getRecords: () => DailyRecord[]
}

export const useDailyHistoryStore = create<DailyHistoryState>()(
  persist(
    (set, get) => ({
      records: [],

      addRecord: (input) => {
        const record: DailyRecord = {
          id: uid('dr'),
          input: input.input,
          output: input.output,
          style: input.style,
          saved: false,
          createdAt: new Date().toISOString(),
        }
        set((s) => ({ records: [record, ...s.records] }))
        return record
      },

      markSaved: (id) =>
        set((s) => ({
          records: s.records.map((r) =>
            r.id === id ? { ...r, saved: true } : r,
          ),
        })),

      deleteRecord: (id) =>
        set((s) => ({
          records: s.records.filter((r) => r.id !== id),
        })),

      getRecords: () => {
        return [...get().records].sort(
          (a, b) =>
            new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
        )
      },
    }),
    { name: 'sg-daily-history', version: 1, storage: createThrottledStorage() },
  ),
)
