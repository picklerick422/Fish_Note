import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'

/** 雅思对话子页（ChatTab）的单条消息 */
export interface IELTSChatMsg {
  id: string
  role: 'user' | 'assistant'
  content: string
}

interface IELTSChatState {
  messages: IELTSChatMsg[]
  addMessages: (msgs: IELTSChatMsg[]) => void
  /** 流式更新单条消息内容 */
  updateMessage: (id: string, content: string) => void
  clearMessages: () => void
}

/**
 * 雅思对话（ChatTab）独立消息流，持久化到 localStorage。
 * 与主页「回忆书」对话（useChatStore）区分——雅思对话是聚焦 IELTS 的子功能，
 * 离开页面/刷新后仍保留，避免本地 state 随组件卸载丢失。
 */
export const useIELTSChatStore = create<IELTSChatState>()(
  persist(
    (set) => ({
      messages: [],
      addMessages: (msgs) => set((s) => ({ messages: [...s.messages, ...msgs] })),
      updateMessage: (id, content) =>
        set((s) => ({
          messages: s.messages.map((m) => (m.id === id ? { ...m, content } : m)),
        })),
      clearMessages: () => set({ messages: [] }),
    }),
    { name: 'sg-ielts-chat', version: 1, storage: createThrottledStorage() },
  ),
)
