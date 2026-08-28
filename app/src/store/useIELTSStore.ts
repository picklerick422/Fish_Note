import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Note, PlanItem, WritingEssay, WritingTopic, WritingTopicRecord, StudyPlanGroup, ModelEssayAnalysisRecord } from '@/types'
import { uid } from '@/lib/utils'
import { studyPlanGroupsToMarkdown } from '@/lib/plan'
import { useNotesStore } from './useNotesStore'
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
  /** 局部更新一篇批改记录（如双语对照懒生成的中文翻译落盘） */
  updateEssay: (id: string, patch: Partial<Omit<WritingEssay, 'id' | 'createdAt'>>) => void

  /** 范文解析历史（与批改记录同级别，历史列表切换查看） */
  analysisRecords: ModelEssayAnalysisRecord[]
  addAnalysisRecord: (record: ModelEssayAnalysisRecord) => void
  deleteAnalysisRecord: (id: string) => void
  /** 局部更新一条范文解析记录（如双语对照翻译落盘） */
  updateAnalysisRecord: (id: string, patch: Partial<Omit<ModelEssayAnalysisRecord, 'id' | 'createdAt'>>) => void

  /** 写作出题历史（最新在前，随机出题避重 + 可回顾复用） */
  writingTopics: WritingTopicRecord[]
  addWritingTopic: (topic: WritingTopic) => void
  /** 删除一条出题历史（createdAt 为记录键） */
  deleteWritingTopic: (createdAt: string) => void

  /** 学习计划 */
  studyPlans: StudyPlanGroup[]
  setStudyPlans: (plans: StudyPlanGroup[]) => void
  /** 编辑阶段（标题/描述）；变更后同步重建便签 */
  updatePlanGroup: (groupId: string, patch: Partial<Pick<StudyPlanGroup, 'title' | 'description'>>) => void
  /** 删除阶段（含其中全部条目）；变更后同步重建便签 */
  deletePlanGroup: (groupId: string) => void
  /** 编辑单条计划；变更后同步重建便签 */
  updatePlanItem: (groupId: string, itemId: string, patch: Partial<Omit<PlanItem, 'id'>>) => void
  /** 删除单条计划；变更后同步重建便签 */
  deletePlanItem: (groupId: string, itemId: string) => void
  /** 阶段内追加条目；变更后同步重建便签 */
  addPlanItem: (groupId: string, item: PlanItem) => void
  /** 阶段内上移/下移；变更后同步重建便签 */
  movePlanItem: (groupId: string, itemId: string, dir: -1 | 1) => void
  /** AI 完善：用 1~N 条新条目替换原条目（id 重新生成）；变更后同步重建便签 */
  replacePlanItems: (groupId: string, itemId: string, newItems: PlanItem[]) => void

  /** 导航视图：hub（功能卡片）/ feature（子页面） */
  ieltsView: 'hub' | 'feature'
  setIELTSView: (view: 'hub' | 'feature') => void

  /** 当前活跃的功能子页面 */
  activeFeature: string | null
  setActiveFeature: (feature: string | null) => void

  /** 全局划选高亮文本（会话级，不持久化） */
  highlights: string[]
  addHighlight: (text: string) => void
  removeHighlight: (text: string) => void
  toggleHighlight: (text: string) => void
}

/** 定位最近一张未删除的 IELTS 计划便签（重新生成时覆盖、编辑时同步、首页取今日任务的目标）。
 *  不限「今天创建」：跨天后编辑/查看过期任务仍能定位到当前生效的计划。 */
export function findIELTSPlanNote(notes: Note[]): Note | undefined {
  // notes 数组新在前，首个匹配即最近一张
  return notes.find(
      (n) =>
        n.kind === 'plan' &&
        !n.deletedAt &&
        (n.tags?.includes('IELTS') || n.planItems?.some((pi) => pi.planType === 'ielts')),
    )
}

/** 从 IELTS 计划条目 id 反查所属阶段组（首页今日计划桥接编辑操作时定位） */
export function findIELTSGroupByItemId(plans: StudyPlanGroup[], itemId: string): StudyPlanGroup | undefined {
  return plans.find((g) => g.items.some((i) => i.id === itemId))
}

export const useIELTSStore = create<IELTSState>()(
  persist(
    (set, get) => {
      /** 应用计划变更后同步重建便签（planItems 平铺 + 阶段结构 Markdown），保证首页/便签页一致 */
      const syncPlanNote = (groups: StudyPlanGroup[]) => {
        const note = findIELTSPlanNote(useNotesStore.getState().notes)
        if (!note) return
        useNotesStore.getState().updateNote(note.id, {
          planItems: groups.flatMap((g) => g.items),
          contentMarkdown: studyPlanGroupsToMarkdown(groups),
        })
      }
      return {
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
      updateEssay: (id, patch) =>
        set((s) => ({ essays: s.essays.map((e) => (e.id === id ? { ...e, ...patch } : e)) })),

      analysisRecords: [],
      addAnalysisRecord: (record) =>
        set((s) => ({ analysisRecords: [record, ...s.analysisRecords] })),
      deleteAnalysisRecord: (id) =>
        set((s) => ({ analysisRecords: s.analysisRecords.filter((r) => r.id !== id) })),
      updateAnalysisRecord: (id, patch) =>
        set((s) => ({ analysisRecords: s.analysisRecords.map((r) => (r.id === id ? { ...r, ...patch } : r)) })),

      writingTopics: [],
      addWritingTopic: (topic) =>
        set((s) => ({ writingTopics: [{ ...topic, createdAt: new Date().toISOString() }, ...s.writingTopics] })),
      deleteWritingTopic: (createdAt) =>
        set((s) => ({ writingTopics: s.writingTopics.filter((t) => t.createdAt !== createdAt) })),

      studyPlans: [],
      setStudyPlans: (plans) => set({ studyPlans: plans }),

      updatePlanGroup: (groupId, patch) => {
        const groups = get().studyPlans.map((g) => (g.id === groupId ? { ...g, ...patch, id: g.id } : g))
        syncPlanNote(groups)
        set({ studyPlans: groups })
      },

      deletePlanGroup: (groupId) => {
        const groups = get().studyPlans.filter((g) => g.id !== groupId)
        syncPlanNote(groups)
        set({ studyPlans: groups })
      },

      updatePlanItem: (groupId, itemId, patch) => {
        const groups = get().studyPlans.map((g) =>
          g.id !== groupId ? g : { ...g, items: g.items.map((i) => (i.id === itemId ? { ...i, ...patch, id: i.id } : i)) },
        )
        syncPlanNote(groups)
        set({ studyPlans: groups })
      },

      deletePlanItem: (groupId, itemId) => {
        const groups = get().studyPlans.map((g) =>
          g.id !== groupId ? g : { ...g, items: g.items.filter((i) => i.id !== itemId) },
        )
        syncPlanNote(groups)
        set({ studyPlans: groups })
      },

      addPlanItem: (groupId, item) => {
        const groups = get().studyPlans.map((g) =>
          g.id !== groupId ? g : { ...g, items: [...g.items, { ...item, order: g.items.length }] },
        )
        syncPlanNote(groups)
        set({ studyPlans: groups })
      },

      movePlanItem: (groupId, itemId, dir) => {
        const groups = get().studyPlans.map((g) => {
          if (g.id !== groupId) return g
          const idx = g.items.findIndex((i) => i.id === itemId)
          const to = idx + dir
          if (idx < 0 || to < 0 || to >= g.items.length) return g
          const items = [...g.items]
          const [moved] = items.splice(idx, 1)
          items.splice(to, 0, moved)
          return { ...g, items: items.map((i, n) => ({ ...i, order: n })) }
        })
        syncPlanNote(groups)
        set({ studyPlans: groups })
      },

      replacePlanItems: (groupId, itemId, newItems) => {
        const groups = get().studyPlans.map((g) => {
          if (g.id !== groupId) return g
          const idx = g.items.findIndex((i) => i.id === itemId)
          if (idx === -1) return g
          // 模型回显 id 不可信，一律重新生成，避免多条共用同一 key 导致勾选/删除异常
          const items = [
            ...g.items.slice(0, idx),
            ...newItems.map((pi, i) => ({ ...pi, id: uid('pi'), order: idx + i })),
            ...g.items.slice(idx + 1),
          ].map((i, n) => ({ ...i, order: n }))
          return { ...g, items }
        })
        syncPlanNote(groups)
        set({ studyPlans: groups })
      },

      ieltsView: 'hub',
      setIELTSView: (view) => set({ ieltsView: view }),

      activeFeature: null,
      setActiveFeature: (feature) => set({ activeFeature: feature }),

      // 全局划选高亮（会话级，不持久化）
      highlights: [],
      addHighlight: (text) =>
        set((s) => {
          if (s.highlights.includes(text)) return s
          return { highlights: [...s.highlights, text] }
        }),
      removeHighlight: (text) =>
        set((s) => ({ highlights: s.highlights.filter((h) => h !== text) })),
      toggleHighlight: (text) =>
        set((s) => {
          const idx = s.highlights.indexOf(text)
          if (idx >= 0) return { highlights: s.highlights.filter((_, i) => i !== idx) }
          return { highlights: [...s.highlights, text] }
        }),
      }
    },
    {
      name: 'sg-ielts',
      version: 1,
      storage: createThrottledStorage(),
      // highlights 为会话级状态，不持久化到 localStorage
      partialize: (s) => {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        const { highlights, ...rest } = s
        return rest
      },
    },
  ),
)
