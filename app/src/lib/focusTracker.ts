/**
 * 前台专注追踪 — Web 版 app_tracker.ts
 * 移植小黑 `tick()/flush()` 思路：记录在各「焦点」停留的时长
 * 焦点 key：路由（/notes, /knowledge…）+ 笔记本/分类（notebook:xxx / category:开发）
 * 触发：路由变化、便签选中变化、visibilityChange、60s 心跳
 */
import { useFocusStore } from '@/store/useFocusStore'

let currentKey: string | null = null
let currentLabel: string | null = null
let currentStart: Date | null = null
let heartbeatTimer: number | null = null

function nowIso(d = new Date()) { return d.toISOString() }

export function getCurrentFocus(): { key: string | null; label: string | null; startedAt: string | null } {
  return { key: currentKey, label: currentLabel, startedAt: currentStart ? nowIso(currentStart) : null }
}

/** 切换焦点：记录上一段，开启新一段 */
export function setFocusKey(key: string, label?: string) {
  const now = new Date()
  if (key === currentKey) return
  // 收尾上一段
  if (currentKey && currentStart) {
    const duration = (now.getTime() - currentStart.getTime()) / 1000
    try { useFocusStore.getState().pushSession(currentKey, currentLabel ?? currentKey, nowIso(currentStart), nowIso(now), duration) } catch { /* ignore */ }
  }
  currentKey = key
  currentLabel = label ?? key
  currentStart = now
}

/** 心跳：同小黑 tick() 的 max_instances=1 语义，60s 兜底冲正（即使用户不切换页面，也能产生时长） */
function heartbeatTick() {
  if (!currentKey || !currentStart) return
  const now = new Date()
  const elapsed = (now.getTime() - currentStart.getTime()) / 1000
  // 超过 60s 未切换，切片为 60s 一段并续期，避免单段过长（小黑 interval=60s）
  if (elapsed >= 60) {
    const splitEnd = new Date(currentStart.getTime() + 60000)
    try { useFocusStore.getState().pushSession(currentKey, currentLabel ?? currentKey, nowIso(currentStart), nowIso(splitEnd), 60) } catch { /* ignore */ }
    currentStart = splitEnd
    // 若已过去多个 60s 周期（如标签页后台 10 分钟），循环切片
    let remaining = (now.getTime() - splitEnd.getTime()) / 1000
    while (remaining >= 60) {
      if (!currentStart) break
      const segStart: Date = currentStart
      const segEnd: Date = new Date(segStart.getTime() + 60000)
      try { useFocusStore.getState().pushSession(currentKey, currentLabel ?? currentKey, nowIso(segStart), nowIso(segEnd), 60) } catch { /* ignore */ }
      currentStart = segEnd
      remaining -= 60
    }
  }
}

export function tick(): void { heartbeatTick() }

export function flush(): void {
  if (!currentKey || !currentStart) return
  const now = new Date()
  const duration = (now.getTime() - currentStart.getTime()) / 1000
  try { useFocusStore.getState().pushSession(currentKey, currentLabel ?? currentKey, nowIso(currentStart), nowIso(now), duration) } catch { /* ignore */ }
  currentKey = null
  currentLabel = null
  currentStart = null
}

export function startFocusTracker() {
  if (heartbeatTimer !== null) return
  // 启动时按当前路由初始化（App 会首次调用 setFocusKey）
  heartbeatTimer = window.setInterval(heartbeatTick, 60_000) as unknown as number
  document.addEventListener('visibilitychange', onVisibility)
  window.addEventListener('beforeunload', onBeforeUnload)
  window.addEventListener('pagehide', onBeforeUnload)
}

export function stopFocusTracker() {
  if (heartbeatTimer !== null) { clearInterval(heartbeatTimer); heartbeatTimer = null }
  document.removeEventListener('visibilitychange', onVisibility)
  window.removeEventListener('beforeunload', onBeforeUnload)
  window.removeEventListener('pagehide', onBeforeUnload)
}

function onVisibility() {
  if (document.visibilityState === 'hidden') {
    heartbeatTick()
  } else {
    // 回到前台：以当前 key 重新计时，避免把后台时长算进去
    if (currentKey) currentStart = new Date()
  }
}
function onBeforeUnload() { flush() }

/** 清理旧会话（启动时调用，复刻小黑 keep_days=7 / max=2000） */
export function cleanupFocus(keepDays = 7, maxCount = 2000): number {
  try { return useFocusStore.getState().clearOld(keepDays, maxCount) } catch { return 0 }
}
