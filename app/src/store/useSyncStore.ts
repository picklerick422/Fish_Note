import { create } from 'zustand'
import type { SyncViewState } from '@/sync/client'
import type { SyncConflict, SyncDiagnostics } from '@/sync/types'

/**
 * 增量同步的瞬时 UI 状态（**不持久化**，避免新增 sg- 键污染同步域）。
 * 真正的同步内核状态在 `src/sync/client.ts`，本 store 只是它的 UI 镜像。
 */
interface SyncUIState {
  /** 是否运行在鸿蒙壳内（浏览器里直接打开时为 false，入口隐藏） */
  inShell: boolean
  view: SyncViewState | null
  conflicts: SyncConflict[]
  diagnostics: SyncDiagnostics | null
  conflictCenterOpen: boolean
  busy: boolean

  setInShell: (value: boolean) => void
  setView: (view: SyncViewState | null) => void
  setConflicts: (list: SyncConflict[]) => void
  setDiagnostics: (diagnostics: SyncDiagnostics | null) => void
  setBusy: (busy: boolean) => void
  openConflictCenter: () => void
  closeConflictCenter: () => void
}

export const useSyncStore = create<SyncUIState>()((set) => ({
  inShell: false,
  view: null,
  conflicts: [],
  diagnostics: null,
  conflictCenterOpen: false,
  busy: false,

  setInShell: (value) => set({ inShell: value }),
  setView: (view) => set({ view }),
  setConflicts: (list) => set({ conflicts: list }),
  setDiagnostics: (diagnostics) => set({ diagnostics }),
  setBusy: (busy) => set({ busy }),
  openConflictCenter: () => set({ conflictCenterOpen: true }),
  closeConflictCenter: () => set({ conflictCenterOpen: false }),
}))
