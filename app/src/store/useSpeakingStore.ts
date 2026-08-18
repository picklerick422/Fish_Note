import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { SpeakingRecord, SpeakingDraft, SpeakingFeedback, SpeakingCriteria } from '@/types'
import { createThrottledStorage } from '@/lib/persistStorage'

interface SpeakingState {
  /** 练习历史（最新在前） */
  records: SpeakingRecord[]
  addRecord: (r: SpeakingRecord) => void
  deleteRecord: (id: string) => void
  clearRecords: () => void
  /** 「根据反馈重写」复查：向指定题追加一轮反馈 */
  appendFeedback: (recordId: string, questionId: string, fb: SpeakingFeedback) => void
  /** 「重新评分」：对新一轮 AI 评分结果覆盖记录的整体点评/总分/四项子分（逐题反馈不变） */
  updateScore: (recordId: string, score: { overall: string; bandHint: string; criteria: SpeakingCriteria[] }) => void

  /** 未完成练习草稿（组题答到一半退出时自动保存；提交评分时清除） */
  draft: SpeakingDraft | null
  setDraft: (d: SpeakingDraft | null) => void

  /** AI 出题历史（题干全文，出题避重用） */
  topicHistory: string[]
  addTopicHistory: (question: string) => void
}

export const useSpeakingStore = create<SpeakingState>()(
  persist(
    (set) => ({
      records: [],
      addRecord: (r) => set((s) => ({ records: [r, ...s.records] })),
      deleteRecord: (id) => set((s) => ({ records: s.records.filter((r) => r.id !== id) })),
      clearRecords: () => set({ records: [] }),
      appendFeedback: (recordId, questionId, fb) =>
        set((s) => ({
          records: s.records.map((r) =>
            r.id !== recordId
              ? r
              : {
                  ...r,
                  items: r.items.map((it) =>
                    it.questionId === questionId ? { ...it, feedbacks: [...it.feedbacks, fb] } : it,
                  ),
                },
          ),
        })),
      updateScore: (recordId, score) =>
        set((s) => ({
          records: s.records.map((r) => (r.id !== recordId ? r : { ...r, ...score })),
        })),

      draft: null,
      setDraft: (d) => set({ draft: d }),

      topicHistory: [],
      addTopicHistory: (question) =>
        set((s) => ({ topicHistory: s.topicHistory.includes(question) ? s.topicHistory : [...s.topicHistory, question] })),
    }),
    { name: 'sg-speaking', version: 1, storage: createThrottledStorage() },
  ),
)
