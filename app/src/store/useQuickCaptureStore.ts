/**
 * 首页「快速记录」草稿状态（持久化）：
 * 输入内容与生成选项跨页面/会话保留——离开首页再回来，还没清空的内容和
 * 上次设置的生成选项原样恢复；保存成功后仅清空内容，选项保留。
 *
 * v2（2026-10-26）：计划改为「生成 → 可编辑草稿 → 确认才落库」。
 * `planDraft` 持久化未确认的计划草稿（含手工编辑），确认/取消时清空；
 * 旧的 planTimeRange / planScenario 已移除（persist 里的残留键自动忽略）。
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'
import type { DailyStyle, PlanItem } from '@/types'

export type QuickCaptureTarget = 'daily' | 'memo' | 'plan' | 'book'

/** 未确认的计划草稿（预览编辑器的数据源） */
export interface PlanDraft {
  /** 草稿条目（含 planDate/planDateEnd/steps） */
  items: PlanItem[]
  /** AI 输出里清单之前的头部（详细档的一句摘要）：确认时拼回便签正文；随草稿持久化 */
  head?: string
  /** 生成时刻（展示用） */
  generatedAt: number
  /** 生成时用的详略档 */
  style: DailyStyle
  /** 是否被手工编辑过：决定「重新整理」是否需要二次确认 */
  edited: boolean
}

interface QuickCaptureState {
  text: string
  target: QuickCaptureTarget
  dailyStyle: DailyStyle
  /** 计划模式的详略档（简洁 = 只保留条目；详细 = 可补子步骤/备注/摘要） */
  planStyle: DailyStyle
  /** 计划草稿：AI 生成后、确认添加前的可编辑预览 */
  planDraft: PlanDraft | null
  /** 读书笔记模式：选中的书架书内部 id */
  bookId: string
  setText: (v: string) => void
  setTarget: (t: QuickCaptureTarget) => void
  setDailyStyle: (s: DailyStyle) => void
  setPlanStyle: (s: DailyStyle) => void
  setPlanDraft: (d: PlanDraft | null) => void
  setBookId: (id: string) => void
}

export const useQuickCaptureStore = create<QuickCaptureState>()(
  persist(
    (set) => ({
      text: '',
      target: 'daily',
      dailyStyle: 'concise',
      planStyle: 'concise',
      planDraft: null,
      bookId: '',
      setText: (text) => set({ text }),
      setTarget: (target) => set({ target }),
      setDailyStyle: (dailyStyle) => set({ dailyStyle }),
      setPlanStyle: (planStyle) => set({ planStyle }),
      setPlanDraft: (planDraft) => set({ planDraft }),
      setBookId: (bookId) => set({ bookId }),
    }),
    { name: 'sg-quick-capture', storage: createThrottledStorage() },
  ),
)
