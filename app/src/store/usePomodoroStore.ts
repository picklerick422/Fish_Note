import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { PomodoroSession } from '@/types'
import { uid } from '@/lib/utils'
import { createThrottledStorage } from '@/lib/persistStorage'

/** 计算会话当前实际已过秒数（running 时基于 startedAt 动态计算） */
export function getElapsedSeconds(session: PomodoroSession): number {
  if (session.status === 'running' && session.startedAt) {
    const since = (Date.now() - new Date(session.startedAt).getTime()) / 1000
    return session.elapsedSeconds + Math.max(0, since)
  }
  return session.elapsedSeconds
}

interface PomodoroState {
  sessions: PomodoroSession[]
  activeSessionId: string | null

  /** 首页卡片上次设置的专注时长（分钟），刷新后保留 */
  defaultMinutes: number
  setDefaultMinutes: (m: number) => void
  /** 首页卡片上次填写的任务名（可选） */
  lastTaskName: string
  setLastTaskName: (n: string) => void

  createSession: (taskName: string, targetMinutes: number, planItemId?: string) => PomodoroSession
  startSession: (id: string) => void
  pauseSession: (id: string) => void
  resumeSession: (id: string) => void
  completeSession: (id: string) => void
  cancelSession: (id: string) => void
  getActiveSession: () => PomodoroSession | undefined
  getTodaySessions: () => PomodoroSession[]
  clearCompleted: () => void
  /** 检查运行中的会话是否到点，到点自动标记完成。返回本次新完成的会话（供通知），无则 null */
  checkAndComplete: () => PomodoroSession | null
}

export const usePomodoroStore = create<PomodoroState>()(
  persist(
    (set, get) => ({
      sessions: [],
      activeSessionId: null,

      defaultMinutes: 25,
      setDefaultMinutes: (m) => set({ defaultMinutes: m }),
      lastTaskName: '',
      setLastTaskName: (n) => set({ lastTaskName: n }),

      createSession: (taskName, targetMinutes, planItemId?) => {
        const session: PomodoroSession = {
          id: uid('pomo'),
          taskName,
          targetMinutes,
          elapsedSeconds: 0,
          status: 'idle',
          startedAt: null,
          completedAt: null,
          planItemId,
          createdAt: new Date().toISOString(),
        }
        set((s) => ({ sessions: [session, ...s.sessions] }))
        return session
      },

      startSession: (id) =>
        set((s) => ({
          sessions: s.sessions.map((ses) =>
            ses.id === id
              ? { ...ses, status: 'running' as const, startedAt: new Date().toISOString(), elapsedSeconds: 0 }
              : ses,
          ),
          activeSessionId: id,
        })),

      pauseSession: (id) =>
        set((s) => ({
          sessions: s.sessions.map((ses) => {
            if (ses.id !== id) return ses
            // 将运行时间累积到 elapsedSeconds
            const extra = ses.startedAt
              ? (Date.now() - new Date(ses.startedAt).getTime()) / 1000
              : 0
            return { ...ses, status: 'paused' as const, elapsedSeconds: ses.elapsedSeconds + Math.max(0, extra), startedAt: null }
          }),
        })),

      resumeSession: (id) =>
        set((s) => ({
          sessions: s.sessions.map((ses) =>
            ses.id === id
              ? { ...ses, status: 'running' as const, startedAt: new Date().toISOString() }
              : ses,
          ),
          activeSessionId: id,
        })),

      completeSession: (id) =>
        set((s) => ({
          sessions: s.sessions.map((ses) => {
            if (ses.id !== id) return ses
            const extra = ses.startedAt
              ? (Date.now() - new Date(ses.startedAt).getTime()) / 1000
              : 0
            return {
              ...ses,
              status: 'completed' as const,
              elapsedSeconds: ses.elapsedSeconds + Math.max(0, extra),
              startedAt: null,
              completedAt: new Date().toISOString(),
            }
          }),
          activeSessionId: s.activeSessionId === id ? null : s.activeSessionId,
        })),

      cancelSession: (id) =>
        set((s) => ({
          sessions: s.sessions.map((ses) =>
            ses.id === id ? { ...ses, status: 'cancelled' as const, startedAt: null } : ses,
          ),
          activeSessionId: s.activeSessionId === id ? null : s.activeSessionId,
        })),

      getActiveSession: () => get().sessions.find((s) => s.id === get().activeSessionId),

      getTodaySessions: () => {
        const now = new Date()
        const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
        return get().sessions.filter((s) => s.createdAt.slice(0, 10) === today)
      },

      clearCompleted: () =>
        set((s) => ({
          sessions: s.sessions.filter((ses) => ses.status !== 'completed' && ses.status !== 'cancelled'),
        })),

      checkAndComplete: () => {
        const s = get()
        const active = s.sessions.find((ses) => ses.id === s.activeSessionId && ses.status === 'running')
        if (!active) return null
        if (getElapsedSeconds(active) >= active.targetMinutes * 60) {
          s.completeSession(active.id)
          return { ...active, status: 'completed' as const }
        }
        return null
      },
    }),
    { name: 'sg-pomodoro', version: 2, storage: createThrottledStorage() },
  ),
)
