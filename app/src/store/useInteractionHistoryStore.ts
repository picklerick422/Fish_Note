import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { InteractionRecord, InteractionCategory } from '@/types'
import { uid } from '@/lib/utils'
import { createThrottledStorage } from '@/lib/persistStorage'

export interface AddInteractionInput {
  category: InteractionCategory
  input: string
  output: string
  metadata?: Record<string, unknown>
}

interface InteractionHistoryState {
  records: InteractionRecord[]

  addRecord: (input: AddInteractionInput) => InteractionRecord
  markSaved: (id: string) => void
  deleteRecord: (id: string) => void
  getRecordsByCategory: (cat: InteractionCategory) => InteractionRecord[]
  searchRecords: (query: string) => InteractionRecord[]
  clearAll: () => void
}

export const useInteractionHistoryStore = create<InteractionHistoryState>()(
  persist(
    (set, get) => ({
      records: [],

      addRecord: (input) => {
        const record: InteractionRecord = {
          id: uid('ir'),
          category: input.category,
          input: input.input,
          output: input.output,
          metadata: input.metadata,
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

      getRecordsByCategory: (cat) =>
        get().records.filter((r) => r.category === cat),

      searchRecords: (query) => {
        const q = query.toLowerCase()
        return get().records.filter(
          (r) =>
            r.input.toLowerCase().includes(q) ||
            r.output.toLowerCase().includes(q),
        )
      },

      clearAll: () => set({ records: [] }),
    }),
    { name: 'sg-interactions', version: 1, storage: createThrottledStorage() },
  ),
)
