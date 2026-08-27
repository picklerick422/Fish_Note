/**
 * 采集调度器 — 对标 xiaohei collector.py + main.py APScheduler
 * 截图 → Vision → 分类 → 入库 + 专注时长心跳联动
 */
import { classify } from '@/lib/classifier'
import { captureScreen } from '@/lib/screenCapture'
import { useCaptureStore } from '@/store/useCaptureStore'
import { getAIProvider } from '@/ai'
import { getCurrentFocus } from '@/lib/focusTracker'

let intervalId: number | null = null
let lastCaptureAt: string | null = null
let isRunning = false

export type CaptureInterval = 30 | 60 | 300

const INTERVAL_STORAGE_KEY = 'sg-capture-interval'
const ENABLED_STORAGE_KEY = 'sg-capture-enabled'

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

async function runOnce(source: 'screenshot' | 'manual' = 'screenshot'): Promise<void> {
  if (isRunning) return
  isRunning = true
  const startedAt = lastCaptureAt ?? new Date().toISOString()
  const endedAt = new Date().toISOString()
  try {
    const cap = await captureScreen()
    const focus = getCurrentFocus()
    const app = (focus.key ?? location.pathname.slice(1)) || 'home'
    const title = document.title || focus.label || ''
    let summary = ''
    let provider = 'mock'
    let model = 'mock-vision'
    try {
      const ai = getAIProvider()
      const res = await ai.analyzeScreenshot({ dataUrl: cap.dataUrl, app, windowTitle: title })
      summary = res.summary
      provider = res.provider
      model = res.model
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      // 网络/CORS 失败时静默回退到本地模板，不把错误暴露为摘要（与小黑隐私规则一致：保留工作事项）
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
    // 轻量去重：与上一条摘要完全一致且 <2min 内，跳过入库（壁纸/静止画面）
    const last = useCaptureStore.getState().records.slice(-1)[0]
    if (last && last.summary === summary && Date.now() - new Date(last.endedAt).getTime() < 120_000) {
      lastCaptureAt = endedAt
      return
    }
    useCaptureStore.getState().addRecord({
      startedAt,
      endedAt,
      category,
      summary,
      confidence,
      source,
      screenshotDataUrl: undefined, // 默认不存图，省配额；需要时可开启 preserve
      details: JSON.stringify({ provider, model, app, windowTitle: title }),
    })
    lastCaptureAt = endedAt
  } catch (e) {
    console.warn('[capture] failed', e)
    lastCaptureAt = endedAt
    if (source === 'manual') throw e
  } finally {
    isRunning = false
  }
}

export function startCollector() {
  if (intervalId !== null) return
  const sec = getCaptureInterval()
  // 立即跑一次（对齐小黑 main.py 的 initial capture）
  void runOnce('screenshot')
  intervalId = window.setInterval(() => { void runOnce('screenshot') }, sec * 1000) as unknown as number
}

export function stopCollector() {
  if (intervalId !== null) {
    clearInterval(intervalId)
    intervalId = null
  }
}

export function restartCollector() {
  stopCollector()
  if (isEnabled()) startCollector()
}

export async function manualCapture(): Promise<void> {
  await runOnce('manual')
}

/** 每日 18:00 自动报告钩子（与小黑 18:00 cron 对齐，Web 侧用 setTimeout 兜底） */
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
