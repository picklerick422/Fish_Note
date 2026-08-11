import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { VocabItem, VocabDifficulty, ReviewSession } from '@/types'
import { createThrottledStorage } from '@/lib/persistStorage'

interface VocabState {
  vocabList: VocabItem[]
  /** 今日复习统计（跨天自动重置） */
  todayStats: { date: string; reviewed: number; correct: number }
  /** 进行中的复习会话（不落盘，切 tab 不丢；24h 过期清除） */
  reviewSession: ReviewSession | null

  addVocabItems: (items: VocabItem[]) => void
  updateVocabItem: (id: string, patch: Partial<Omit<VocabItem, 'id' | 'createdAt'>>) => void
  removeVocabItem: (id: string) => void
  toggleStar: (id: string) => void
  getItemsByDifficulty: (d: VocabDifficulty) => VocabItem[]
  getItemsForReview: () => VocabItem[]
  /** 记录一次判定：更新掌握度/间隔/复习次数，并计入今日统计（调用方只传首次判定） */
  reviewItem: (id: string, correct: boolean) => void
  /** 累计今日复习计数（reviewItem 内部调用，回炉判定不调用） */
  recordTodayReview: (correct: boolean) => void
  saveReviewSession: (session: ReviewSession) => void
  clearReviewSession: () => void
  clearAll: () => void
}

/** 根据掌握度和回答正确与否，计算下次复习间隔（天） */
function nextReviewDays(mastery: number, correct: boolean): number {
  if (correct) {
    // 间隔翻倍：1 → 2 → 4 → 8 → 16 → 32 天
    return Math.pow(2, Math.min(mastery + 1, 5))
  }
  // 错误：间隔减半（最小 1 天）——保留记忆痕迹，避免「错一次全部清零」的挫败感
  return Math.max(1, Math.pow(2, Math.min(mastery + 1, 5)) / 2)
}

/** 今天的日期字符串（YYYY-MM-DD，本地时区） */
function todayStr(): string {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

export const useVocabStore = create<VocabState>()(
  persist(
    (set, get) => ({
      vocabList: [],
      todayStats: { date: todayStr(), reviewed: 0, correct: 0 },
      reviewSession: null,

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
            return {
              ...v,
              mastery: newMastery,
              nextReview: new Date(Date.now() + days * 86400000).toISOString(),
              reviewCount: (v.reviewCount ?? 0) + 1,
              lastReviewedAt: new Date().toISOString(),
            }
          }),
        })),

      recordTodayReview: (correct) => {
        const today = todayStr()
        set((s) => {
          const base = s.todayStats.date === today ? s.todayStats : { date: today, reviewed: 0, correct: 0 }
          return {
            todayStats: {
              date: today,
              reviewed: base.reviewed + 1,
              correct: base.correct + (correct ? 1 : 0),
            },
          }
        })
      },

      saveReviewSession: (session) => set({ reviewSession: session }),

      clearReviewSession: () => set({ reviewSession: null }),

      clearAll: () => set({ vocabList: [], todayStats: { date: todayStr(), reviewed: 0, correct: 0 }, reviewSession: null }),
    }),
    {
      name: 'sg-vocab',
      version: 1, // 勿升版本：migrate.ts 对版本变更采取清库重播种策略
      storage: createThrottledStorage(),
      // 复习会话是瞬态快照，不落盘——刷新即视为过期
      partialize: (s) => ({ vocabList: s.vocabList, todayStats: s.todayStats }),
    },
  ),
)
