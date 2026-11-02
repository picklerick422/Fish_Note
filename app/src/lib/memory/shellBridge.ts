/**
 * 壳侧记忆桥（Web 侧入口）
 *
 * 原生 ArkTS 侧在状态变化时用 runJavaScript 调这三个全局函数（见
 * harmony/entry/src/main/ets/pages/Index.ets 的 forwardMemoryToWeb）：
 *   window.__fishMemoryEvent(payloadJson)    引擎事件：analyzed / failed / pause / resume / error
 *   window.__fishMemoryStats(payloadJson)    引擎统计（MemoryNativeStats）
 *   window.__fishMemoryDeepLink(url)         悬浮窗操作：fishnote://confirm | openMemory | pause
 *
 * 这个模块把「悬浮窗按钮」和「新分析结果」接回前端：悬浮窗的确认/打开必须真的落到
 * 记忆页对应视图，否则用户点了按钮只是把应用窗口拉到前台（真机踩过）。
 * 浏览器里没有这些回调，install 后也只会安静地挂着，不影响 Web 端独立运行。
 */
import { notify } from '@/lib/toast'
import { useMemoryStore } from '@/store/useMemoryStore'

/** 新分析结果落库后，等一小会儿再拉取：同批帧通常连续到达，合并成一次同步 */
const SYNC_DEBOUNCE_MS = 6000
/** 悬浮窗操作触发的同步（确认今日记忆需要最新数据，缩短去抖） */
const DEEPLINK_SYNC_DELAY_MS = 300

type JsonRecord = Record<string, unknown>

function parseJsonObject(raw: unknown): JsonRecord | null {
  if (typeof raw !== 'string' || raw === '') return null
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as JsonRecord
    return null
  } catch {
    return null
  }
}

function strOf(rec: JsonRecord, key: string): string {
  const value = rec[key]
  return typeof value === 'string' ? value : ''
}

/** fishnote://confirm?date=YYYY-MM-DD → { action, date, minutes } */
function parseDeepLink(url: string): { action: string; date: string; minutes: number } {
  const out = { action: '', date: '', minutes: 0 }
  const match = /^fishnote:\/\/([a-zA-Z]+)(?:\?(.*))?$/.exec(url)
  if (!match) return out
  out.action = match[1] ?? ''
  const query = new URLSearchParams(match[2] ?? '')
  out.date = query.get('date') ?? ''
  const minutes = Number.parseInt(query.get('minutes') ?? '', 10)
  out.minutes = Number.isFinite(minutes) ? minutes : 0
  return out
}

/**
 * 安装全局回调。返回卸载函数（HMR / 路由重挂时调用）。
 * @param navigate 前端路由跳转（HashRouter 的 navigate）
 */
export function installMemoryShellBridge(navigate: (to: string) => void): () => void {
  const shared = window as unknown as Record<string, unknown>
  let syncTimer: number | undefined

  const scheduleSync = (delay: number) => {
    if (syncTimer !== undefined) window.clearTimeout(syncTimer)
    syncTimer = window.setTimeout(() => {
      syncTimer = undefined
      const state = useMemoryStore.getState()
      if (!state.settings.enabled || !state.initialized) return
      void state.syncNow({ force: false }).catch(() => undefined)
    }, delay)
  }

  /** 引擎事件：分析成功/失败后安排一次轻同步，让时间线与悬浮窗角标跟上 */
  const onEvent = (payload: unknown) => {
    const rec = parseJsonObject(payload)
    if (!rec) return
    const type = strOf(rec, 'type')
    if (type === 'analyzed' || type === 'failed') scheduleSync(SYNC_DEBOUNCE_MS)
  }

  /** 引擎统计：目前只用于诊断，前端按需同步时自己拉，不在这里重复请求 */
  const onStats = () => {
    /* 预留：状态栏/角标需要更实时时可在这里写 store */
  }

  /** 悬浮窗操作：确认今日记忆 / 打开记忆 / 暂停 */
  const onDeepLink = (payload: unknown) => {
    const url = typeof payload === 'string' ? payload : ''
    if (url === '') return
    const link = parseDeepLink(url)
    if (link.action === 'confirm') {
      const suffix = link.date ? `&date=${encodeURIComponent(link.date)}` : ''
      navigate(`/memory?tab=backlog${suffix}`)
      scheduleSync(DEEPLINK_SYNC_DELAY_MS)
      return
    }
    if (link.action === 'openMemory' || link.action === 'open') {
      const suffix = link.date ? `&date=${encodeURIComponent(link.date)}` : ''
      navigate(`/memory?tab=timeline${suffix}`)
      return
    }
    if (link.action === 'pause') {
      const minutes = link.minutes > 0 ? link.minutes : 60
      notify.info(`已暂停自动记录 ${minutes} 分钟`)
      scheduleSync(DEEPLINK_SYNC_DELAY_MS)
    }
  }

  shared.__fishMemoryEvent = onEvent
  shared.__fishMemoryStats = onStats
  shared.__fishMemoryDeepLink = onDeepLink

  return () => {
    if (syncTimer !== undefined) window.clearTimeout(syncTimer)
    delete shared.__fishMemoryEvent
    delete shared.__fishMemoryStats
    delete shared.__fishMemoryDeepLink
  }
}
