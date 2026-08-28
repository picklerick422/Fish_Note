/**
 * 采集调度器 — 定时截图采集（M档：原生定时 + Web 压图 + 双配额）
 * 原生可用时：ArkTS setInterval -> __fishNativeCapturePush -> processAndStore
 * 浏览器/旧壳：Web setInterval -> captureScreen -> processAndStore
 */
import { classify } from '@/lib/classifier'
import { captureScreen } from '@/lib/screenCapture'
import { useCaptureStore } from '@/store/useCaptureStore'
import { getAIProvider } from '@/ai'
import { getCurrentFocus } from '@/lib/focusTracker'
import { enqueueAI } from '@/lib/aiQueue'

/** 从 location.hash 解析当前路由（file:// 下 location.pathname 是完整文件路径，不可用） */
function deriveRoute(): string {
  try {
    const hash = window.location.hash.replace(/^#\/?/, '')
    return hash.split('/')[0] || 'home'
  } catch {
    return 'home'
  }
}

let intervalId: number | null = null
let lastCaptureAt: string | null = null
let isRunning = false
let nativeHookInstalled = false

// ===== 保活状态机（原生心跳驱动）=====
/** 原生模式：采集由 ArkTS 定时器驱动（相对 Web 定时，后台也能跑） */
let nativeMode = false
/** 最近一次收到原生心跳的时间戳（__fishNativeHeartbeat），null = 尚未收到 */
let lastNativeHeartbeatAt: number | null = null
/** 连续心跳丢失轮数（>3 → 判定保活失效） */
let degradedStreak = 0
let keepaliveWatchdogId: number | null = null
let lastEmittedKeepalive: KeepaliveStatus | null = null

export type KeepaliveStatus = 'web' | 'ok' | 'degraded' | 'dead'

/** 心跳丢失超过该时长判定保活异常（原生心跳 30s 一次，90s 未收到即怀疑被清） */
const HEARTBEAT_STALE_MS = 90_000
/** 自愈尝试轮数上限：超过则判定 dead */
const SELF_HEAL_MAX_ROUNDS = 3

export function getKeepaliveStatus(): KeepaliveStatus {
  if (!nativeMode) return 'web'
  if (lastNativeHeartbeatAt === null) return 'ok' // 尚未收到心跳，给宽限期
  const age = Date.now() - lastNativeHeartbeatAt
  if (age <= HEARTBEAT_STALE_MS) {
    if (degradedStreak !== 0) degradedStreak = 0
    return 'ok'
  }
  return degradedStreak > SELF_HEAL_MAX_ROUNDS ? 'dead' : 'degraded'
}

function emitKeepalive(status: KeepaliveStatus): void {
  if (status === lastEmittedKeepalive) return
  lastEmittedKeepalive = status
  try {
    window.dispatchEvent(new CustomEvent('fishnote:keepalive', { detail: status }))
  } catch { /* ignore */ }
}

/** 订阅保活状态变化，返回取消函数 */
export function onKeepaliveChange(cb: (s: KeepaliveStatus) => void): () => void {
  const h = () => { cb(getKeepaliveStatus()) }
  window.addEventListener('fishnote:keepalive', h)
  return () => window.removeEventListener('fishnote:keepalive', h)
}

/** 手工自愈：重置状态并整体重启采集（重新注册后台任务 + 原生定时） */
export function restartKeepalive(): void {
  console.info('[capture] restartKeepalive manual')
  degradedStreak = 0
  lastNativeHeartbeatAt = null
  stopCollector()
  if (isEnabled()) startCollector()
}

export type CaptureInterval = 30 | 60 | 300

const INTERVAL_STORAGE_KEY = 'sg-capture-interval'
const ENABLED_STORAGE_KEY = 'sg-capture-enabled'
const THUMB_ENABLED_KEY = 'sg-capture-thumb-enabled'
const THUMB_MAX_EDGE = 512

export function getCaptureInterval(): CaptureInterval {
  try {
    const v = Number(localStorage.getItem(INTERVAL_STORAGE_KEY))
    if (v === 30 || v === 60 || v === 300) return v as CaptureInterval
  } catch { /* ignore */ }
  return 60
}
export function setCaptureInterval(sec: CaptureInterval) {
  try { localStorage.setItem(INTERVAL_STORAGE_KEY, String(sec)) } catch { /* ignore */ }
  if (isEnabled()) restartCollector()
}
export function isEnabled(): boolean {
  try { return localStorage.getItem(ENABLED_STORAGE_KEY) === '1' } catch { return false }
}
export function setEnabled(v: boolean) {
  try { localStorage.setItem(ENABLED_STORAGE_KEY, v ? '1' : '0') } catch { /* ignore */ }
  if (v) startCollector()
  else stopCollector()
}
export function isThumbEnabled(): boolean {
  try {
    const v = localStorage.getItem(THUMB_ENABLED_KEY)
    if (v === null) return true // B方案默认开启
    return v === '1'
  } catch { return true }
}
export function setThumbEnabled(v: boolean) {
  try { localStorage.setItem(THUMB_ENABLED_KEY, v ? '1' : '0') } catch { /* ignore */ }
}

function getFishShell(): Record<string, unknown> | undefined {
  return (window as unknown as { fishNoteShell?: Record<string, unknown> }).fishNoteShell
}

/** 原图 -> 缩略图 JPEG 0.6 / 最长边512 */
async function toThumb(dataUrl: string): Promise<string | undefined> {
  if (!isThumbEnabled()) return undefined
  try {
    const img = new Image()
    // @ts-ignore
    img.decoding = 'async'
    // 避免 taint：dataUrl 无跨域问题
    const loaded = new Promise<void>((res, rej) => {
      img.onload = () => res()
      img.onerror = () => rej(new Error('thumb load failed'))
    })
    img.src = dataUrl
    await loaded
    let w = img.naturalWidth || img.width
    let h = img.naturalHeight || img.height
    if (!w || !h) return undefined
    const scale = Math.min(1, THUMB_MAX_EDGE / Math.max(w, h))
    w = Math.max(1, Math.round(w * scale))
    h = Math.max(1, Math.round(h * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.drawImage(img, 0, 0, w, h)
    // JPEG 0.6 大幅缩体积（PNG 全屏 2-4MB -> thumb ~80-150KB）
    return canvas.toDataURL('image/jpeg', 0.6)
  } catch {
    return undefined
  }
}

/**
 * 压缩 Vision 输出为单行短摘要（去引导语/列表尾巴，限长），
 * 避免原始多行长文污染日报时间线（"无混乱无效信息"）。
 */
export function compactVisionSummary(s: string, maxLen = 90): string {
  let t = s
    .replace(/根据当前屏幕内容[，,、]?\s*/g, '')
    .replace(/^\s*当前正在\s*/, '')
    .replace(/具体操作包括[：:].*$/s, '')
    .replace(/[#*`>\-]\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (t.length > maxLen) {
    const cut = t.slice(0, maxLen)
    t = cut.replace(/[。；;，,、][^。；;，,、]*$/, '') + '…'
  }
  return t || s.slice(0, maxLen)
}

async function processAndStore(
  dataUrl: string,
  capSource: string,
  capErr: string,
  trigger: 'screenshot' | 'manual',
): Promise<void> {
  const startedAt = lastCaptureAt ?? new Date().toISOString()
  const endedAt = new Date().toISOString()
  const focus = getCurrentFocus()
  // 注意：鸿蒙壳 file:// 下 location.pathname 是完整文件路径，绝不 fallback 到它
  const app = focus.key ?? deriveRoute()
  const title = focus.label || document.title || '鱼记'
  let summary = ''
  let provider = 'mock'
  let model = 'mock-vision'
  try {
    const ai = getAIProvider()
    // 串行队列：Vision 与日报 AI 总结共用一把锁，避免并发轰炸供应商触发限流
    const res = await enqueueAI(() => ai.analyzeScreenshot({ dataUrl, app, windowTitle: title }))
    summary = compactVisionSummary(res.summary)
    provider = res.provider
    model = res.model
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    console.warn('[capture] Vision fallback:', msg)
    const lower = `${app} ${title}`.toLowerCase()
    if (/code|vscode|idea|terminal|git|github/i.test(lower)) summary = `正在 ${app} 中进行代码开发/调试相关工作（Vision 暂不可用，本地生成）。`
    else if (/微信|飞书|钉钉|slack|mail/i.test(lower)) summary = `正在 ${app} 内处理工作沟通事项，已脱敏（Vision 暂不可用）。`
    else summary = `正在 ${app} 中处理「${title.slice(0, 16) || '日常工作'}」相关任务（Vision 暂不可用，本地生成）。`
    provider = 'local-fallback'
    model = 'heuristic'
  }
  const category = classify(summary)
  const confidence = 0.8
  const last = useCaptureStore.getState().records.slice(-1)[0]
  if (last && last.summary === summary && Date.now() - new Date(last.endedAt).getTime() < 120_000) {
    lastCaptureAt = endedAt
    return
  }
  let thumb: string | undefined
  // 仅当需要预览且配额允许时才生成缩略图（避免无意义压图）
  if (isThumbEnabled()) {
    thumb = await toThumb(dataUrl)
  }
  useCaptureStore.getState().addRecord({
    startedAt,
    endedAt,
    category,
    summary,
    confidence,
    source: trigger,
    screenshotDataUrl: undefined,
    screenshotThumb: thumb,
    details: JSON.stringify({ provider, model, app, windowTitle: title, captureSource: capSource, captureErr: capErr }),
  })
  console.info(`[capture] source=${capSource} err=${capErr} thumb=${thumb ? `${Math.round(thumb.length/1024)}KB` : 'none'} app=${app} summary=${summary.slice(0, 32)}`)
  lastCaptureAt = endedAt
}

async function runOnce(source: 'screenshot' | 'manual' = 'screenshot'): Promise<void> {
  if (isRunning) return
  isRunning = true
  try {
    const cap = await captureScreen()
    const capSource = (cap as unknown as { source?: string }).source ?? 'unknown'
    const capErr = (cap as unknown as { err?: string }).err ?? ''
    // 原生已静默丢弃 1400003，这里仅处理 Web 回退的 placeholder 情况
    if (capSource === 'placeholder') throw new Error(capErr || 'placeholder')
    await processAndStore(cap.dataUrl, capSource, capErr, source)
  } catch (e) {
    console.warn('[capture] failed', e)
    if (source === 'manual') throw e
  } finally {
    isRunning = false
  }
}

function installNativeHook(): void {
  if (nativeHookInstalled || typeof window === 'undefined') return
  nativeHookInstalled = true
  // 原生保活心跳：ArkTS 每 30s push 一次，证明原生采集链路存活
  ;(window as unknown as Record<string, unknown>).__fishNativeHeartbeat = (ts: number) => {
    lastNativeHeartbeatAt = typeof ts === 'number' && ts > 0 ? ts : Date.now()
    degradedStreak = 0
    emitKeepalive(getKeepaliveStatus())
  }
  // 回到前台立即做一次健康检查（后台被清时第一时间发现并自愈/提示）
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') void keepaliveTick(true)
  })
  // 原生推送入口：ArkTS runJavaScript("window.__fishNativeCapturePush(JSON.parse(payload))")
  ;(window as unknown as Record<string, unknown>).__fishNativeCapturePush = (payload: unknown) => {
    try {
      // 原生推的是 {dataUrl, source, err} 对象或 JSON 字符串
      let data: { dataUrl?: string; source?: string; err?: string } | null = null
      if (typeof payload === 'string') {
        try { data = JSON.parse(payload) as { dataUrl?: string; source?: string; err?: string } } catch { data = null }
      } else if (payload && typeof payload === 'object') {
        data = payload as { dataUrl?: string; source?: string; err?: string }
        // 兼容原生二次 stringify：payload 可能是字符串化的 JSON 套字符串
        if (typeof (data as unknown as { dataUrl?: unknown }).dataUrl === 'string' && (data.dataUrl as string).startsWith('{')) {
          try { const inner = JSON.parse(data.dataUrl as string) as { dataUrl?: string; source?: string; err?: string }; if (inner.dataUrl) data = inner } catch { /* ignore */ }
        }
      }
      if (!data?.dataUrl || !data.dataUrl.startsWith('data:image')) {
        console.warn('[capture] native push invalid', payload)
        return
      }
      // 只丢弃占位图；component 回退（即使带 1400003 err）仍入库保留证据，与壳侧 pushNativeCapture 保持一致
      if (data.source === 'placeholder') {
        console.info('[capture] native placeholder dropped')
        return
      }
      void processAndStore(data.dataUrl, data.source ?? 'system', data.err ?? '', 'screenshot')
    } catch (e) {
      console.warn('[capture] native push handler failed', e)
    }
  }
}

export function startCollector() {
  installNativeHook()
  if (intervalId !== null) return
  const sec = getCaptureInterval()
  const shell = getFishShell()
  // 优先原生定时（M档）
  if (shell && typeof shell['startNativeCollector'] === 'function' && typeof shell['requestBackgroundRunning'] === 'function') {
    try {
      // 请求常驻（失败自动降级短时；保活看门狗在原生侧持续自愈续签）
      void (shell['requestBackgroundRunning'] as () => Promise<boolean>)().then((ok) => {
        console.info('[capture] requestBackgroundRunning', ok)
      }).catch(() => {})
      void (shell['startNativeCollector'] as (n: number) => Promise<boolean>)(sec).then((ok) => {
        if (ok) {
          nativeMode = true
          lastNativeHeartbeatAt = null
          degradedStreak = 0
          console.info('[capture] native collector started', sec)
          ensureKeepaliveWatchdog()
          emitKeepalive(getKeepaliveStatus())
          return
        }
        // 原生启动失败，回退 Web 定时
        fallbackWeb(sec)
      }).catch(() => fallbackWeb(sec))
      return
    } catch {
      // 回退
    }
  }
  fallbackWeb(sec)
}

function fallbackWeb(sec: number): void {
  nativeMode = false
  stopKeepaliveWatchdog()
  lastNativeHeartbeatAt = null
  degradedStreak = 0
  emitKeepalive('web')
  if (intervalId !== null) return
  void runOnce('screenshot')
  intervalId = window.setInterval(() => { void runOnce('screenshot') }, sec * 1000) as unknown as number
  console.info('[capture] web collector started', sec)
}

export function stopCollector() {
  const shell = getFishShell()
  if (shell) {
    try {
      if (typeof shell['stopNativeCollector'] === 'function') (shell['stopNativeCollector'] as () => void)()
      if (typeof shell['stopBackgroundRunning'] === 'function') void (shell['stopBackgroundRunning'] as () => Promise<void>)().catch(()=>{})
    } catch {}
  }
  if (intervalId !== null) {
    clearInterval(intervalId)
    intervalId = null
  }
  nativeMode = false
  stopKeepaliveWatchdog()
  lastNativeHeartbeatAt = null
  degradedStreak = 0
  emitKeepalive('web')
  console.info('[capture] stopped')
}

/** 保活看门狗：15s 一轮，检查原生心跳；超时后先自愈（重启采集），连续失败标记 dead */
function ensureKeepaliveWatchdog(): void {
  if (keepaliveWatchdogId !== null) return
  keepaliveWatchdogId = window.setInterval(() => { void keepaliveTick(false) }, 15_000) as unknown as number
}

function stopKeepaliveWatchdog(): void {
  if (keepaliveWatchdogId !== null) {
    clearInterval(keepaliveWatchdogId)
    keepaliveWatchdogId = null
  }
}

async function keepaliveTick(immediate: boolean): Promise<void> {
  if (!isEnabled() || !nativeMode) return
  if (lastNativeHeartbeatAt === null) {
    // 原生刚启动，给 90s 宽限等首个心跳
    emitKeepalive(getKeepaliveStatus())
    return
  }
  const age = Date.now() - lastNativeHeartbeatAt
  if (age > HEARTBEAT_STALE_MS) {
    degradedStreak += 1
    if (degradedStreak <= SELF_HEAL_MAX_ROUNDS) {
      console.warn(`[capture] keepalive degraded (${degradedStreak}/${SELF_HEAL_MAX_ROUNDS}), self-healing`)
      // 自愈：整体重启采集（重新注册后台任务 + 原生定时），心跳恢复后自动回 ok
      void restartCollector()
    } else {
      console.error('[capture] keepalive dead: 后台保活已失效，自动记录可能已停止')
    }
  }
  emitKeepalive(getKeepaliveStatus())
  if (immediate) console.info('[capture] keepalive check on visible', getKeepaliveStatus())
}

export function restartCollector() {
  stopCollector()
  if (isEnabled()) startCollector()
}

export async function manualCapture(): Promise<void> {
  installNativeHook()
  await runOnce('manual')
}

// ===== 日报调度：草稿每 10 分钟刷新 + 截稿时间定稿 =====
const DEADLINE_KEY = 'sg-capture-deadline'
const DRAFT_REFRESH_MS = 10 * 60_000

/** 截稿时间（小时 20~23，默认 22） */
export function getDeadlineHour(): number {
  try {
    const v = Number(localStorage.getItem(DEADLINE_KEY))
    if ([20, 21, 22, 23].includes(v)) return v
  } catch { /* ignore */ }
  return 22
}
export function setDeadlineHour(h: number) {
  try { localStorage.setItem(DEADLINE_KEY, String(h)) } catch { /* ignore */ }
}

let dailyTickTimer: number | null = null
let lastDraftRefreshAt = 0
let finalizeDone = false
let tickDay = ''

/**
 * 日报调度：每分钟 tick 一次（常驻，跨天自动重置）——
 * - 未到截稿时间：每 10 分钟触发一次 onRefresh()（草稿增量刷新）
 * - 到达截稿时间：触发一次 onFinalize()（生成固定最终版，当日不再刷新）
 * 启动时立即刷新一版草稿（有记录则创建今日草稿）。
 * 返回停止函数（应用内调用方一般不主动停止）。
 */
export function scheduleDailyReport(onRefresh: () => void, onFinalize: () => void): () => void {
  if (dailyTickTimer !== null) {
    clearInterval(dailyTickTimer)
    dailyTickTimer = null
  }
  finalizeDone = false
  lastDraftRefreshAt = 0
  tickDay = ''
  const tick = () => {
    try {
      const now = new Date()
      const day = now.toDateString()
      // 跨天：重置当日截稿状态与刷新节奏
      if (day !== tickDay) {
        tickDay = day
        finalizeDone = false
        lastDraftRefreshAt = 0
      }
      const deadline = getDeadlineHour()
      // 已过截稿时间：当日定稿一次（幂等），不再刷新草稿
      if (now.getHours() >= deadline) {
        if (!finalizeDone) {
          finalizeDone = true
          onFinalize()
        }
        return
      }
      // 未截稿：每 10 分钟刷新一次草稿
      if (now.getTime() - lastDraftRefreshAt >= DRAFT_REFRESH_MS) {
        lastDraftRefreshAt = now.getTime()
        onRefresh()
      }
    } catch { /* ignore */ }
  }
  // 启动立即刷一版草稿（应用 22:00 后启动则直接走定稿分支）
  lastDraftRefreshAt = Date.now()
  try { tick() } catch { /* ignore */ }
  dailyTickTimer = window.setInterval(tick, 60_000) as unknown as number
  return () => { if (dailyTickTimer !== null) { clearInterval(dailyTickTimer); dailyTickTimer = null } }
}
