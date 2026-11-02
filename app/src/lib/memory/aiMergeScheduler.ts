/**
 * AI 智能整理的后台调度（定时自动整理）。
 *
 * 目标：AI 整理一次要几十秒，不该让用户等在手点按钮上。App 挂载后每分钟看一眼
 * 「今天」有没有值得整理的变化，有就静默跑一遍，结果落进 `days[dateKey].aiMerge`；
 * 打开时间线时直接看结果，点击只用来「重新分析/确认融合」。
 *
 * 与 spec 的约定：
 * - 只在自动整理开着（settings.aiMergeAuto）、记忆已初始化、当前没有整理任务时动；
 * - 只整理今天（过去日期按需手动整理，避免一次跑很多天烧预算）；
 * - 已有结果时，只有「新增块 ≥ MIN_FRESH_BLOCKS」且「距上次分析 ≥ aiMergeIntervalMin」
 *   才重跑，避免记录一动就重复分析、结论反复横跳；
 * - 静默失败：后台任务失败不弹 toast，等用户手动点「重新分析」时再提示；
 * - 融合仍不自动应用，后台只更新「建议」，物理合并始终等用户确认。
 */
import { dateKeyOfTs } from '@/lib/shellMemory'
import { useMemoryStore } from '@/store/useMemoryStore'

const TICK_MS = 60_000
/** 启动后先等一会再跑第一次：避开首屏回灌/同步高峰 */
const FIRST_RUN_DELAY_MS = 20_000
/** 上次分析之后新增多少块，才值得重跑一次（太少则结论基本不变，白烧 token） */
const MIN_FRESH_BLOCKS = 6

let tickHandle: number | null = null
let startHandle: number | null = null

export function scheduleAiMerge(): () => void {
  stopAiMergeScheduler()
  startHandle = window.setTimeout(() => void aiMergeTick(), FIRST_RUN_DELAY_MS)
  tickHandle = window.setInterval(() => void aiMergeTick(), TICK_MS)
  return stopAiMergeScheduler
}

export function stopAiMergeScheduler(): void {
  if (tickHandle !== null) {
    window.clearInterval(tickHandle)
    tickHandle = null
  }
  if (startHandle !== null) {
    window.clearTimeout(startHandle)
    startHandle = null
  }
}

async function aiMergeTick(): Promise<void> {
  const state = useMemoryStore.getState()
  if (!state.initialized || state.hydrating) return
  if (!state.settings.enabled) return
  if (state.settings.aiMergeAuto === false) return
  if (state.aiMergeBusyDay) return

  const day = dateKeyOfTs(new Date().toISOString())
  const blocks = Object.values(state.blocks).filter(
    (b) => b.dateKey === day && !b.invalidAt && b.review !== 'rejected',
  )
  if (blocks.length < 3) return

  const prev = state.days[day]?.aiMerge
  if (prev) {
    const covered = new Set(prev.scope.blockIds)
    const fresh = blocks.filter((b) => !covered.has(b.id)).length
    if (fresh < MIN_FRESH_BLOCKS) return
    const intervalMin = state.settings.aiMergeIntervalMin ?? 60
    const ageMs = Date.now() - Date.parse(prev.analyzedAt)
    if (Number.isFinite(ageMs) && ageMs < intervalMin * 60_000) return
  }
  await state.runAiMerge(day, { silent: true })
}
