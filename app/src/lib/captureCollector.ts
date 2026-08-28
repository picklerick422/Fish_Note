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
    summary = res.summary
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
      // 请求常驻（失败自动降级短时）
      void (shell['requestBackgroundRunning'] as () => Promise<boolean>)().then((ok) => {
        console.info('[capture] requestBackgroundRunning', ok)
      }).catch(() => {})
      void (shell['startNativeCollector'] as (n: number) => Promise<boolean>)(sec).then((ok) => {
        if (ok) {
          console.info('[capture] native collector started', sec)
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
  console.info('[capture] stopped')
}

export function restartCollector() {
  stopCollector()
  if (isEnabled()) startCollector()
}

export async function manualCapture(): Promise<void> {
  installNativeHook()
  await runOnce('manual')
}

/** 每日 18:00 自动报告钩子（Web 侧用 setTimeout 兜底） */
let dailyTimer: number | null = null
export function scheduleDailyReport(generate: () => void) {
  if (dailyTimer) clearTimeout(dailyTimer)
  const now = new Date()
  const next = new Date(now)
  next.setHours(18, 0, 0, 0)
  if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
  const ms = next.getTime() - now.getTime()
  dailyTimer = window.setTimeout(() => {
    try { generate() } catch { /* ignore */ }
    scheduleDailyReport(generate)
  }, ms) as unknown as number
}
