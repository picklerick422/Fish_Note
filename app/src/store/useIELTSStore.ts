import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { WritingEssay, WritingTopic, WritingTopicRecord, StudyPlanGroup } from '@/types'
import { createThrottledStorage } from '@/lib/persistStorage'

interface IELTSState {
  /** 雅思模式开关 */
  enabled: boolean
  setEnabled: (v: boolean) => void

  /** 用户雅思配置 */
  currentScore: number
  targetScore: number
  examDate: string
  weeklyHours: number

  setProfile: (patch: Partial<Pick<IELTSState, 'currentScore' | 'targetScore' | 'examDate' | 'weeklyHours'>>) => void

  /** 写作批改历史 */
  essays: WritingEssay[]
  addEssay: (essay: WritingEssay) => void
  deleteEssay: (id: string) => void

  /** 写作出题历史（最新在前，随机出题避重 + 可回顾复用） */
  writingTopics: WritingTopicRecord[]
  addWritingTopic: (topic: WritingTopic) => void

  /** 学习计划 */
  studyPlans: StudyPlanGroup[]
  setStudyPlans: (plans: StudyPlanGroup[]) => void

  /** 导航视图：hub（功能卡片）/ feature（子页面） */
  ieltsView: 'hub' | 'feature'
  setIELTSView: (view: 'hub' | 'feature') => void

  /** 当前活跃的功能子页面 */
  activeFeature: string | null
  setActiveFeature: (feature: string | null) => void
}

export const useIELTSStore = create<IELTSState>()(
  persist(
    (set) => ({
      enabled: false,
      setEnabled: (v) => set({ enabled: v }),

      currentScore: 6.0,
      targetScore: 7.5,
      examDate: new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10),
      weeklyHours: 10,

      setProfile: (patch) => set(patch),

      essays: [],
      addEssay: (essay) =>
        set((s) => ({ essays: [essay, ...s.essays] })),
      deleteEssay: (id) =>
        set((s) => ({ essays: s.essays.filter((e) => e.id !== id) })),

      writingTopics: [],
      addWritingTopic: (topic) =>
        set((s) => ({ writingTopics: [{ ...topic, createdAt: new Date().toISOString() }, ...s.writingTopics] })),

      studyPlans: [],
      setStudyPlans: (plans) => set({ studyPlans: plans }),

      ieltsView: 'hub',
      setIELTSView: (view) => set({ ieltsView: view }),

      activeFeature: null,
      setActiveFeature: (feature) => set({ activeFeature: feature }),
    }),
    { name: 'sg-ielts', version: 1, storage: createThrottledStorage() },
  ),
)
