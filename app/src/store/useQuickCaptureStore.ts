/**
 * 首页「快速记录」草稿状态（持久化）：
 * 输入内容与生成选项跨页面/会话保留——离开首页再回来，还没清空的内容和
 * 上次设置的生成选项原样恢复；保存成功后仅清空内容，选项保留。
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'
import type { DailyStyle, PlanScenario, PlanTimeRange } from '@/types'

export type QuickCaptureTarget = 'daily' | 'memo' | 'plan' | 'book'

interface QuickCaptureState {
  text: string
  target: QuickCaptureTarget
  dailyStyle: DailyStyle
  planTimeRange: PlanTimeRange
  planScenario: PlanScenario
  /** 读书笔记模式：选中的书架书内部 id */
  bookId: string
  setText: (v: string) => void
  setTarget: (t: QuickCaptureTarget) => void
  setDailyStyle: (s: DailyStyle) => void
  setPlanTimeRange: (r: PlanTimeRange) => void
  setPlanScenario: (s: PlanScenario) => void
  setBookId: (id: string) => void
}

export const useQuickCaptureStore = create<QuickCaptureState>()(
  persist(
    (set) => ({
      text: '',
      target: 'daily',
      dailyStyle: 'concise',
      planTimeRange: 'today',
      planScenario: 'work',
      bookId: '',
      setText: (text) => set({ text }),
      setTarget: (target) => set({ target }),
      setDailyStyle: (dailyStyle) => set({ dailyStyle }),
      setPlanTimeRange: (planTimeRange) => set({ planTimeRange }),
      setPlanScenario: (planScenario) => set({ planScenario }),
      setBookId: (bookId) => set({ bookId }),
    }),
    { name: 'sg-quick-capture', storage: createThrottledStorage() },
  ),
)
