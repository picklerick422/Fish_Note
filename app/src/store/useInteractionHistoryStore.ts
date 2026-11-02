import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { InteractionRecord, InteractionCategory } from '@/types'
import { uid } from '@/lib/utils'
import { createThrottledStorage } from '@/lib/persistStorage'

/** 记录条数上限（超出从最旧开始清理） */
export const MAX_INTERACTION_RECORDS = 1200
/** 记录总字符预算（input+output 合计，控制 localStorage 体积） */
export const MAX_INTERACTION_CHARS = 900_000

function totalChars(records: InteractionRecord[]): number {
  let total = 0
  for (const r of records) total += r.input.length + r.output.length
  return total
}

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
        set((s) => {
          const records = [record, ...s.records]
          let trimTo = records.length
          let chars = totalChars(records)
          // 超出条数或字符预算时，从最旧一条开始裁，直到两者都满足
          while (trimTo > 1 && (trimTo > MAX_INTERACTION_RECORDS || chars > MAX_INTERACTION_CHARS)) {
            const last = records[trimTo - 1]
            chars -= last.input.length + last.output.length
            trimTo -= 1
          }
          return { records: trimTo === records.length ? records : records.slice(0, trimTo) }
        })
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
