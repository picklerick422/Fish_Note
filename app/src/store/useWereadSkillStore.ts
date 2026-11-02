/**
 * 微信读书 Skill 版本状态（内存镜像 + 轻量元信息持久化）。
 *
 * 职责边界：
 * - 包体本身（当前/上一版）以原始键 `sg-weread-skill` 为唯一真源，由
 *   `lib/wereadSkillPackage.ts` 同步原子写入/校验/回滚；本 store 启动时从该键水合，
 *   不参与它的落盘（契约要求该键不走 createThrottledStorage）。
 * - 本 store 自己的持久化 key 是 `sg-weread-skill-state`，只存轻量元信息
 *   （lastCheckAt / lastUpgradeAt / lastError / autoUpdate）。若把包体也塞进来，
 *   每次节流 flush 都要重复序列化 ~67KB，且可能与原子写主键互相覆盖。
 * - `autoUpdate` 的唯一真源是 useSettingsStore.wereadAutoUpdate（设置页开关），
 *   本 store 只是镜像，便于 UI 与编排层同步读取。
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { createThrottledStorage } from '@/lib/persistStorage'
import {
  BUNDLED_SKILL_VERSION,
  isValidVersion,
  type WereadSkillFile,
  type WereadSkillPackage,
  type WereadSkillUpgradeInfo,
} from '@/lib/wereadSkill'
import { loadInstalledEnvelope } from '@/lib/wereadSkillPackage'
import { useSettingsStore } from './useSettingsStore'

/** 更新阶段：idle → checking → downloading → validating → installing → done/failed */
export type WereadSkillStage = 'idle' | 'checking' | 'downloading' | 'validating' | 'installing' | 'done' | 'failed'
/** 触发来源：手动 / 同步前 TTL 预检 / 网关 upgrade_info 触发 */
export type WereadSkillTrigger = 'manual' | 'before-sync' | 'gateway-error'
/** 失败后待重试的业务请求（目前只有全量同步） */
export type PendingSkillRequest = 'syncAll' | null

export interface WereadSkillState {
  /** 已安装的 Skill 包（从 sg-weread-skill 水合的内存镜像） */
  current: WereadSkillPackage | null
  /** 上一版本（回滚用） */
  previous: WereadSkillPackage | null
  /** 最近一次检查（含失败）的时间戳 */
  lastCheckAt: number | null
  /** 最近一次安装成功的时间戳 */
  lastUpgradeAt: number | null
  /** 最近一次失败原因（中文，可直接展示） */
  lastError: string | null
  /** 自动更新开关（镜像 settings.wereadAutoUpdate） */
  autoUpdate: boolean

  /** 以下为 transient，不持久化 */
  upgrading: boolean
  stage: WereadSkillStage
  /** 下载进度：null / -1 表示不定，0-100 为百分比 */
  progress: number | null
  stageMessage: string
  /** 最近一次从网关/升级错误里拿到的升级提示 */
  upgradeInfo: WereadSkillUpgradeInfo | null
  pendingRequest: PendingSkillRequest

  /** 从原始键重新读取包体（启动修复：tmp 残留清理 + 完整性校验） */
  hydrateFromStorage: () => void
  /** 抢占升级锁：已在升级中返回 false */
  beginUpgrade: () => boolean
  setStage: (stage: WereadSkillStage, progress: number | null, message: string) => void
  /** 安装成功：用原始键回读结果刷新 current/previous 并清理升级状态 */
  applyInstalled: (pkg: WereadSkillPackage) => void
  failUpgrade: (message: string) => void
  setUpgradeInfo: (info: WereadSkillUpgradeInfo | null) => void
  setLastError: (message: string | null) => void
  setPendingRequest: (kind: PendingSkillRequest) => void
  setAutoUpdate: (v: boolean) => void
}

/** 持久化只保留轻量元信息（包体在 sg-weread-skill） */
interface PersistedWereadSkillState {
  lastCheckAt: number | null
  lastUpgradeAt: number | null
  lastError: string | null
  autoUpdate: boolean
}

/** 读设置页开关（防 store 尚未水合时抛错） */
function settingsAutoUpdate(): boolean {
  try {
    return useSettingsStore.getState().wereadAutoUpdate !== false
  } catch {
    return true
  }
}

export const useWereadSkillStore = create<WereadSkillState>()(
  persist(
    (set, get) => ({
      current: null,
      previous: null,
      lastCheckAt: null,
      lastUpgradeAt: null,
      lastError: null,
      autoUpdate: true,

      upgrading: false,
      stage: 'idle',
      progress: null,
      stageMessage: '',
      upgradeInfo: null,
      pendingRequest: null,

      hydrateFromStorage: () => {
        const env = loadInstalledEnvelope()
        set({ current: env.current, previous: env.previous })
      },

      beginUpgrade: () => {
        if (get().upgrading) return false
        set({ upgrading: true, stage: 'checking', progress: null, stageMessage: '正在检查 Skill 更新…', lastError: null })
        return true
      },

      setStage: (stage, progress, message) => set({ stage, progress, stageMessage: message }),

      applyInstalled: (pkg) => {
        // 以落盘结果为准（previous 由安装层按「旧 current」写入）
        const env = loadInstalledEnvelope()
        set({
          current: env.current ?? pkg,
          previous: env.previous,
          upgrading: false,
          stage: 'done',
          progress: 1,
          stageMessage: `已更新到 v${pkg.version}`,
          lastCheckAt: Date.now(),
          lastUpgradeAt: Date.now(),
          lastError: null,
          upgradeInfo: null,
        })
      },

      failUpgrade: (message) =>
        set({
          upgrading: false,
          stage: 'failed',
          progress: null,
          stageMessage: message,
          lastError: message,
          // 失败也记 lastCheckAt，避免自动更新在离线/校验失败时每次同步都重试
          lastCheckAt: Date.now(),
        }),

      setUpgradeInfo: (upgradeInfo) => set({ upgradeInfo }),
      setLastError: (lastError) => set({ lastError }),
      setPendingRequest: (pendingRequest) => set({ pendingRequest }),

      setAutoUpdate: (v) => {
        // 唯一真源写在设置 store；本 store 只镜像
        useSettingsStore.getState().setWereadAutoUpdate(v)
        set({ autoUpdate: v })
      },
    }),
    {
      name: 'sg-weread-skill-state',
      version: 1,
      storage: createThrottledStorage(),
      partialize: (s): PersistedWereadSkillState => ({
        lastCheckAt: s.lastCheckAt,
        lastUpgradeAt: s.lastUpgradeAt,
        lastError: s.lastError,
        autoUpdate: s.autoUpdate,
      }),
    },
  ),
)

/** 轻量合法性检查（完整 MD5 校验在 loadInstalledEnvelope 里做） */
function isPackageUsable(pkg: WereadSkillPackage | null): pkg is WereadSkillPackage {
  if (!pkg || !isValidVersion(pkg.version) || !Array.isArray(pkg.files)) return false
  return pkg.files.some((f: WereadSkillFile) => f?.name === 'SKILL.md')
}

/**
 * 当前生效的 Skill 版本（供 `weread.ts` 同步读取，不依赖 React）：
 * 已安装且合法 → 该版本；否则回落内置 `BUNDLED_SKILL_VERSION` 并记 lastError。
 */
export function getActiveSkillVersion(): string {
  const state = useWereadSkillStore.getState()
  let installed = state.current
  if (!installed) {
    // 首次调用早于水合（或刚被并发置空）：直接从原始键读一次
    installed = loadInstalledEnvelope().current
    if (installed) useWereadSkillStore.setState({ current: installed })
  }
  if (isPackageUsable(installed)) return installed.version
  if (installed) {
    useWereadSkillStore.setState({ lastError: '本地 Skill 包校验失败，已回落内置版本' })
  }
  return BUNDLED_SKILL_VERSION
}

/* ── 启动初始化（模块求值时执行一次） ── */

// 1) 包体从原始键水合（内存镜像；主键损坏时 loadInstalledEnvelope 会清理并返回 null）
useWereadSkillStore.getState().hydrateFromStorage()
// 2) autoUpdate 以设置页为唯一真源：先对齐，再跟随其变化（设置 store 不在本 store 里改，避免循环依赖）
useWereadSkillStore.setState({ autoUpdate: settingsAutoUpdate() })
useSettingsStore.subscribe((s, prev) => {
  if (s.wereadAutoUpdate !== prev.wereadAutoUpdate) {
    useWereadSkillStore.setState({ autoUpdate: s.wereadAutoUpdate })
  }
})
