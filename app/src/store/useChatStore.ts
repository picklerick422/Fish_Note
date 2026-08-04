import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { ChatMessage } from '@/types'
import { uid } from '@/lib/utils'
import { createThrottledStorage } from '@/lib/persistStorage'
import { seedChatMessages } from './seed'

export interface NewChatMessageInput {
  role: ChatMessage['role']
  content: string
  thinkingSteps?: ChatMessage['thinkingSteps']
  sources?: ChatMessage['sources']
}

type UpdateMessageFn = (id: string, patch: Partial<Omit<ChatMessage, 'id' | 'timestamp'>>) => void

/** 节流后的函数类型：原函数 + cancel（丢弃未执行的尾随调用） */
type Throttled<A extends unknown[]> = ((...args: A) => void) & { cancel: () => void }

/** 流式更新节流：wait 窗口内多次调用只执行最后一次，避免每 token 全量 set+persist */
function throttleArgs<A extends unknown[]>(fn: (...args: A) => void, wait: number): Throttled<A> {
  let timer: ReturnType<typeof setTimeout> | null = null
  let lastArgs: A | null = null
  const wrapped = (...args: A) => {
    lastArgs = args
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      if (lastArgs) fn(...lastArgs)
      lastArgs = null
    }, wait)
  }
  /** 丢弃未执行的尾随调用（最终落库前调用，防止过期内容覆盖最终文本） */
  wrapped.cancel = () => {
    if (timer) clearTimeout(timer)
    timer = null
    lastArgs = null
  }
  return wrapped
}

type UpdateArgs = Parameters<UpdateMessageFn>

/**
 * 每条消息独立节流：并发流式多条消息时互不干扰。
 * 旧实现是单一模块级节流——两条消息同时流式时，120ms 窗口内的更新会被合并，
 * 只有最后一条消息的 lastArgs 落库，另一条消息的更新被静默丢弃。
 */
const throttledUpdaters = new Map<string, Throttled<UpdateArgs>>()

function getThrottledUpdater(id: string): Throttled<UpdateArgs> {
  let updater = throttledUpdaters.get(id)
  if (!updater) {
    updater = throttleArgs<UpdateArgs>((mid, patch) => {
      useChatStore.getState().updateMessageNow(mid, patch)
    }, 120)
    throttledUpdaters.set(id, updater)
  }
  return updater
}

interface ChatState {
  /** 回忆书对话历史（时间正序） */
  messages: ChatMessage[]
  addMessage: (input: NewChatMessageInput) => ChatMessage
  /** 流式生成时增量更新 AI 消息内容（120ms 节流，仅用于流式期间的逐 token 更新） */
  updateMessage: UpdateMessageFn
  /** 原始立即更新：流式结束/中断等最终落库必须用它，保证内容完整 */
  updateMessageNow: UpdateMessageFn
  clearMessages: () => void
}

export const useChatStore = create<ChatState>()(
  persist(
    (set) => ({
      messages: seedChatMessages(),

      addMessage: (input) => {
        const message: ChatMessage = { id: uid('msg'), timestamp: Date.now(), ...input }
        set((s) => ({ messages: [...s.messages, message] }))
        return message
      },

      updateMessage: (id, patch) => getThrottledUpdater(id)(id, patch),

      updateMessageNow: (id, patch) => {
        // 取消该消息未执行的节流尾随调用，防止过期流式内容覆盖最终文本；并回收节流器避免 Map 无限增长
        const updater = throttledUpdaters.get(id)
        if (updater) {
          updater.cancel()
          throttledUpdaters.delete(id)
        }
        set((s) => ({
          messages: s.messages.map((m) => (m.id === id ? { ...m, ...patch, id: m.id, timestamp: m.timestamp } : m)),
        }))
      },

      clearMessages: () => set({ messages: [] }),
    }),
    { name: 'sg-chat', version: 1, storage: createThrottledStorage() },
  ),
)
