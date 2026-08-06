import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'

/** 全局 UI 状态：knowledgeCardMode 持久化；paletteOpen 为瞬时状态 */
interface UIState {
  paletteOpen: boolean
  setPaletteOpen: (open: boolean) => void
  togglePalette: () => void
  /** 知识库中栏卡片显示模式：卡片 / 文件（手动切换，跨会话保留） */
  knowledgeCardMode: 'card' | 'file'
  setKnowledgeCardMode: (mode: 'card' | 'file') => void
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      paletteOpen: false,
      setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
      togglePalette: () => set((s) => ({ paletteOpen: !s.paletteOpen })),
      knowledgeCardMode: 'card',
      setKnowledgeCardMode: (knowledgeCardMode) => set({ knowledgeCardMode }),
    }),
    { name: 'sg-ui', storage: createThrottledStorage() },
  ),
)
