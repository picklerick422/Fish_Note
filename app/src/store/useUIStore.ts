import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'

/** 全局 UI 状态：knowledgeCardMode/polishOpen/polishPos 持久化；paletteOpen 为瞬时状态 */
interface UIState {
  paletteOpen: boolean
  setPaletteOpen: (open: boolean) => void
  togglePalette: () => void
  /** 知识库中栏卡片显示模式：卡片 / 文件（手动切换，跨会话保留） */
  knowledgeCardMode: 'card' | 'file'
  setKnowledgeCardMode: (mode: 'card' | 'file') => void
  /** 雅思润色悬浮小窗：打开状态（跨会话保留；雅思模式关闭时窗口不渲染但不写回） */
  polishOpen: boolean
  /** 雅思润色悬浮小窗：左上角坐标；null = 默认右上角 */
  polishPos: { x: number; y: number } | null
  setPolishOpen: (open: boolean) => void
  setPolishPos: (pos: { x: number; y: number } | null) => void
}

export const useUIStore = create<UIState>()(
  persist(
    (set) => ({
      paletteOpen: false,
      setPaletteOpen: (paletteOpen) => set({ paletteOpen }),
      togglePalette: () => set((s) => ({ paletteOpen: !s.paletteOpen })),
      knowledgeCardMode: 'card',
      setKnowledgeCardMode: (knowledgeCardMode) => set({ knowledgeCardMode }),
      polishOpen: false,
      polishPos: null,
      setPolishOpen: (polishOpen) => set({ polishOpen }),
      setPolishPos: (polishPos) => set({ polishPos }),
    }),
    { name: 'sg-ui', storage: createThrottledStorage() },
  ),
)