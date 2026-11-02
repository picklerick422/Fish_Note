import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { AISettings, Theme } from '@/types'
import { createThrottledStorage } from '@/lib/persistStorage'
import { useChatStore } from './useChatStore'
import { useNotesStore } from './useNotesStore'
import { useReportsStore } from './useReportsStore'
import { useStatsStore } from './useStatsStore'
import { usePomodoroStore } from './usePomodoroStore'
import { useVocabStore } from './useVocabStore'
import { useIELTSStore } from './useIELTSStore'
import { useInteractionHistoryStore } from './useInteractionHistoryStore'

interface SettingsState {
  theme: Theme
  /** 注：主题「意图」由 localPrefs.themeMode 决定，此处只存解析后的实际主题 */
  setTheme: (theme: Theme) => void

  /** 当前用户昵称（问候语、头像） */
  userName: string
  setUserName: (name: string) => void

  ai: AISettings
  updateAI: (patch: Partial<AISettings>) => void

  /** 微信读书官方 Skill API Key（wrk-…，读书模块同步数据源） */
  wereadKey: string
  setWereadKey: (key: string) => void

  /** 微信读书 Skill 自动更新（默认开）：同步前按 TTL 检查官方包，失败静默沿用本地版本 */
  wereadAutoUpdate: boolean
  setWereadAutoUpdate: (v: boolean) => void

  /** 首页欢迎层是否已展示 */
  welcomed: boolean
  setWelcomed: (v: boolean) => void

  /** 一键清空全部业务数据（设置页「数据管理」用） */
  resetAllData: () => void
}

export const DEFAULT_AI_SETTINGS: AISettings = {
  provider: 'mock',
  baseURL: 'https://api.openai.com/v1',
  apiKey: '',
  model: 'gpt-4o-mini',
  temperature: 0.7,
  mockEnabled: true,
}

export const useSettingsStore = create<SettingsState>()(
  persist(
    (set) => ({
      theme: 'light',
      setTheme: (theme) => set({ theme }),

      userName: '',
      setUserName: (userName) => set({ userName }),

      ai: DEFAULT_AI_SETTINGS,
      updateAI: (patch) => set((s) => ({ ai: { ...s.ai, ...patch } })),

      wereadKey: '',
      setWereadKey: (wereadKey) => set({ wereadKey }),

      wereadAutoUpdate: true,
      setWereadAutoUpdate: (wereadAutoUpdate) => set({ wereadAutoUpdate }),

      welcomed: false,
      setWelcomed: (welcomed) => set({ welcomed }),

      resetAllData: () => {
        // 兑现文案承诺「保留外观与 AI 设置」：清空全部业务数据，
        // 但保留 sg-settings（主题/用户名/AI 配置）与 sg-local-prefs（主题偏好）
        for (const store of [useNotesStore, useReportsStore, useChatStore, useStatsStore, usePomodoroStore, useVocabStore, useIELTSStore, useInteractionHistoryStore]) {
          store.persist.clearStorage()
        }
        const KEEP = new Set(['sg-settings', 'sg-local-prefs'])
        // 清理非 store 的杂项 key（sg-ai-completion / sg-stats-badge-seen / sg-data-version 等）
        for (const key of Object.keys(localStorage)) {
          if (key.startsWith('sg-') && !KEEP.has(key)) localStorage.removeItem(key)
        }
        location.reload()
      },
    }),
    { name: 'sg-settings', version: 1, storage: createThrottledStorage() },
  ),
)

/** AI 是否可用：openai 需填 apiKey；mock 需开启模拟引擎 */
export const selectAIReady = (s: Pick<SettingsState, 'ai'>): boolean =>
  s.ai.provider === 'openai' ? Boolean(s.ai.apiKey.trim()) : s.ai.mockEnabled

export const useAIReady = (): boolean => useSettingsStore(selectAIReady)
