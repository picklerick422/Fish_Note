import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { VocabItem, VocabDifficulty } from '@/types'
import { createThrottledStorage } from '@/lib/persistStorage'

interface VocabState {
  vocabList: VocabItem[]

  addVocabItems: (items: VocabItem[]) => void
  updateVocabItem: (id: string, patch: Partial<Omit<VocabItem, 'id' | 'createdAt'>>) => void
  removeVocabItem: (id: string) => void
  toggleStar: (id: string) => void
  getItemsByDifficulty: (d: VocabDifficulty) => VocabItem[]
  getItemsForReview: () => VocabItem[]
  reviewItem: (id: string, correct: boolean) => void
  clearAll: () => void
}

/** 根据掌握度和回答正确与否，计算下次复习间隔（天） */
function nextReviewDays(mastery: number, correct: boolean): number {
  if (correct) {
    // 间隔翻倍：1 → 2 → 4 → 8 → 16 → 32 天
    return Math.pow(2, Math.min(mastery + 1, 5))
  }
  // 错误：从 1 天重新开始
  return 1
}

export const useVocabStore = create<VocabState>()(
  persist(
    (set, get) => ({
      vocabList: [],

      addVocabItems: (items) =>
        set((s) => {
          // 去重：不添加已存在的单词
          const existing = new Set(s.vocabList.map((v) => v.word.toLowerCase()))
          const fresh = items.filter((item) => !existing.has(item.word.toLowerCase()))
          return { vocabList: [...fresh, ...s.vocabList] }
        }),

      updateVocabItem: (id, patch) =>
        set((s) => ({
          vocabList: s.vocabList.map((v) =>
            v.id === id ? { ...v, ...patch } : v,
          ),
        })),

      removeVocabItem: (id) =>
        set((s) => ({
          vocabList: s.vocabList.filter((v) => v.id !== id),
        })),

      toggleStar: (id) =>
        set((s) => ({
          vocabList: s.vocabList.map((v) =>
            v.id === id ? { ...v, starred: !v.starred } : v,
          ),
        })),

      getItemsByDifficulty: (d) =>
        get().vocabList.filter((v) => v.difficulty === d),

      getItemsForReview: () => {
        const now = new Date().toISOString()
        return get()
          .vocabList.filter((v) => v.nextReview <= now)
          .sort((a, b) => a.nextReview.localeCompare(b.nextReview))
      },

      reviewItem: (id, correct) =>
        set((s) => ({
          vocabList: s.vocabList.map((v) => {
            if (v.id !== id) return v
            const newMastery = correct ? Math.min(5, v.mastery + 1) : Math.max(0, v.mastery - 1)
            const days = nextReviewDays(v.mastery, correct)
            const nextReview = new Date(Date.now() + days * 86400000).toISOString()
            return { ...v, mastery: newMastery, nextReview }
          }),
        })),

      clearAll: () => set({ vocabList: [] }),
    }),
    { name: 'sg-vocab', version: 1, storage: createThrottledStorage() },
  ),
)
