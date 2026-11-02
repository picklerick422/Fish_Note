/**
 * 采集调度器 — 定时截图采集（M档：原生定时 + Web 压图 + 双配额）
 * 原生可用时：ArkTS setInterval -> __fishNativeCapturePush -> processAndStore
 * 浏览器/旧壳：Web setInterval -> captureScreen -> processAndStore
 */
import { classify } from '@/lib/classifier'
import { captureScreen, inHarmonyShell, shellBridge } from '@/lib/screenCapture'
import { useCaptureStore } from '@/store/useCaptureStore'
import { getAIProvider } from '@/ai'
import type { AnalyzeScreenshotInput, AnalyzeScreenshotResult } from '@/ai/provider'
import { getCurrentFocus } from '@/lib/focusTracker'
import { enqueueAI } from '@/lib/aiQueue'
import { formatModelOutput, logAICall } from '@/lib/aiLog'
import { format } from 'date-fns'

/**
 * 送 Vision 的尝试次数（含首次）与退避间隔。
 * 必要性：真机上偶发 `TypeError: Failed to fetch`（网络抖动 / 网关瞬时不可达 / 连接被中断），
 * 一次失败就落「⚠ 未分析画面」兜底摘要，等于这张图的画面信息永久丢失。
 * 这三类错误重投同一张图基本都能成功，所以必须重试而不是直接放弃。
 */
const VISION_ATTEMPTS = 3
const VISION_RETRY_BACKOFF_MS = [1500, 5000]
/**
 * 单张图的重试总时间预算。
 * 必要性：Vision 单次硬超时是 45s（VISION_TIMEOUT_MS），若每次失败都重试满 3 次，
 * 一张图最坏要占 2 分多钟，而采集间隔只有 30/60s —— 队列会越排越长，记录时间轴跟着整体后移。
 * 所以按「瞬时错误重试、慢性超时只再试一次」来控：快速失败（Failed to fetch 几乎立即返回）
 * 能跑满 3 次，慢速超时会在预算耗尽后立刻收手。
 */
const VISION_RETRY_BUDGET_MS = 60_000

/**
 * 这次 Vision 失败值不值得把**同一张图**重新投送。
 *
 * 可重试 = 瞬时性：网络层错误（Failed to fetch / NetworkError）、超时、408/425、429 限流、5xx、
 * 网关返回 HTML 错误页（→「返回非 JSON」）。
 * 不重试 = 确定性：400 参数/图片格式、401 Key、403、404 模型或 Base URL、413 图太大、
 * 「返回空正文」（多半是推理 token 用尽）—— 重投只会重复失败，还会白烧配额。
 */
export function isVisionRetryable(msg: string): boolean {
  // ⚠ 先看 HTTP 状态码：错误信息里带上了供应商原始响应体，正文可能恰好含「网络」等字样，
  // 若先跑下面的通用文本匹配，会把 400/401 这类确定性错误误判成可重试。
  const m = /Vision 请求失败（(\d{3})）/.exec(msg)
  if (m) {
    const code = Number(m[1])
    return code === 408 || code === 425 || code === 429 || code >= 500
  }
  // 网关返回 HTML 错误页/被中间层改写 ⇒ 解析不出 JSON，多半是瞬时的
  if (/Vision\s*返回非 JSON/i.test(msg)) return true
  if (/Failed to fetch|NetworkError|Load failed|net::ERR|network\s*error|ECONNRESET|ECONNREFUSED|socket|terminated|中断|网络/i.test(msg)) return true
  if (/超时|timeout|timed out|aborted/i.test(msg)) return true
  return false
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { window.setTimeout(resolve, ms) })
}

/** Vision 分析（带重试）。返回结果里附上实际尝试次数，供落库诊断 */
async function analyzeVisionWithRetry(
  input: AnalyzeScreenshotInput,
): Promise<{ res: AnalyzeScreenshotResult; tries: number }> {
  const ai = getAIProvider()
  let lastErr: unknown = new Error('Vision 未执行')
  const startedAt = Date.now()
  for (let attempt = 0; attempt < VISION_ATTEMPTS; attempt++) {
    try {
      // 每次都重新入队：退避期间把队列让给别的任务，而不是整把锁干等
      const res = await enqueueAI(() => ai.analyzeScreenshot(input))
      return { res, tries: attempt + 1 }
    } catch (e) {
      lastErr = e
      const msg = e instanceof Error ? e.message : String(e)
      const retryable = isVisionRetryable(msg)
      const last = attempt === VISION_ATTEMPTS - 1
      const overBudget = Date.now() - startedAt > VISION_RETRY_BUDGET_MS
      console.warn(`[capture] Vision 第 ${attempt + 1}/${VISION_ATTEMPTS} 次${retryable ? '（可重试）' : '（不重试）'}失败：${msg}`)
      if (!retryable || last) break
      if (overBudget) {
        console.warn(`[capture] Vision 重试超预算（${VISION_RETRY_BUDGET_MS / 1000}s），停止重投本次画面`)
        break
      }
      await sleep(VISION_RETRY_BACKOFF_MS[Math.min(attempt, VISION_RETRY_BACKOFF_MS.length - 1)])
    }
  }
  throw lastErr
}

/** 从 location.hash 解析当前路由（file:// 下 location.pathname 是完整文件路径，不可用） */
function deriveRoute(): string {
  try {
    const hash = window.location.hash.replace(/^#\/?/, '')
    // HashRouter 会把页面内二级锚点也塞进同一个 hash（如 #/settings#capture），
    // 只取第一段路径，否则会得到 settings#capture 这种伪「应用名」
    return hash.split('/')[0].split('#')[0] || 'home'
  } catch {
    return 'home'
  }
}

let intervalId: number | null = null
let isRunning = false
let nativeHookInstalled = false

// ===== 保活状态机（原生心跳驱动）=====
/** 原生模式：采集由 ArkTS 定时器驱动（相对 Web 定时，后台也能跑） */
let nativeMode = false
/** 最近一次收到原生心跳的时间戳（__fishNativeHeartbeat），null = 尚未收到 */
let lastNativeHeartbeatAt: number | null = null
/**
 * 进入原生模式的时刻。用途：从未收到过心跳时的心跳基线 ——
 * 若只用 lastNativeHeartbeatAt === null 表示「宽限期」，那么一次失败的自愈重启会让它永久停在
 * null，宽限期永不结束，自愈计数再也涨不上去（'dead' 分支实现上不可达）。
 */
let nativeModeStartedAt = 0
/** 连续心跳丢失轮数（>SELF_HEAL_MAX_ROUNDS → 判定 dead）；只在真正收到心跳或用户手动重启时归零 */
let degradedStreak = 0
let keepaliveWatchdogId: number | null = null
let lastEmittedKeepalive: KeepaliveStatus | null = null

export type KeepaliveStatus = 'web' | 'ok' | 'degraded' | 'dead'

/** 心跳丢失超过该时长判定保活异常（原生心跳 30s 一次，90s 未收到即怀疑被清） */
const HEARTBEAT_STALE_MS = 90_000
/** 自愈尝试轮数上限：超过则判定 dead */
const SELF_HEAL_MAX_ROUNDS = 3

/** 最近一次原生链路失败原因（设置页诊断用） */
let nativeLastError = ''
/** 壳侧长时任务是否注册成功 */
let nativeBackgroundRunning = false

export function getNativeError(): string {
  return nativeLastError
}

/** 壳侧长时任务（后台保活）是否注册成功 */
export function isBackgroundRunning(): boolean {
  return nativeBackgroundRunning
}

export function getKeepaliveStatus(): KeepaliveStatus {
  if (!nativeMode) return 'web'
  // 页面不可见时 Web JS 会被系统冻结，收不到心跳属正常现象，不判定异常
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return 'ok'
  const base = lastNativeHeartbeatAt ?? nativeModeStartedAt
  if (!base) return 'ok' // 尚未进入原生模式，给宽限期
  const age = Date.now() - base
  if (age <= HEARTBEAT_STALE_MS) return 'ok'
  return degradedStreak > SELF_HEAL_MAX_ROUNDS ? 'dead' : 'degraded'
}

/** 壳侧保活实时状态（原生定时 / 长时任务 / 待补传队列） */
export interface NativeKeepaliveState {
  nativeCollecting: boolean
  continuousRunning: boolean
  lastErr: string
  queueLen: number
  intervalSec: number
  /** 当前长时任务类型：'taskKeeping'（2in1 计算任务）| 'dataTransfer'（降级）| '' */
  continuousMode: string
  /** 最近一次长时任务被系统取消的原因（reason=… id=…） */
  cancelReason: string
  /** 原生侧识别到的「系统休眠/挂起后恢复」次数 */
  resumeHealCount: number
  /** 最近一次休眠/挂起造成的时间跳变（ms） */
  sleepGapMs: number
  /** 置顶小胶囊（前台锚）窗口是否已创建 */
  capsule: boolean
  /** 胶囊是否正在屏幕上显示。只有 true 时「前台锚」才真正生效 */
  capsuleVisible: boolean
  /** 胶囊创建/显示失败原因（未声明 SYSTEM_FLOAT_WINDOW / 设备非 PC·2in1 / ACL 未生效） */
  capsuleErr: string
  /** 胶囊窗口 ID，-1 表示未创建 */
  capsuleWindowId: number
  /** 胶囊窗口实际生效的矩形（px，形如 `488x88@120,900`）。排查文案被截断用 */
  capsuleRect: string
  /** 壳侧当前是否启用了胶囊功能（与设置页开关对齐；关掉 ⇒ 退后台不再出现） */
  capsuleEnabled: boolean
}

/**
 * 壳侧控制面调用：统一走 URL scheme 桥。
 * javaScriptProxy 注入的 async 方法在真机 ArkWeb 上不稳定（返回非字符串或直接抛
 * non-injected object），因此采集控制与截屏保持一致，全部走 fishnote:// 通道；
 * 任一环节失败返回 null，由调用方降级到 Web 定时。
 */
async function shellControl<T = Record<string, unknown>>(
  action: string,
  params?: Record<string, string | number>,
  timeoutMs = 8000,
): Promise<T | null> {
  if (!inHarmonyShell()) return null
  try {
    return await shellBridge<T>(action, params, timeoutMs)
  } catch (e) {
    nativeLastError = `${action}: ${e instanceof Error ? e.message : String(e)}`
    console.warn('[capture] shellControl failed', action, e)
    return null
  }
}

/** 读取壳侧保活实时状态（设置页每 5s 轮询） */
export async function fetchNativeState(): Promise<NativeKeepaliveState | null> {
  const s = await shellControl<Partial<NativeKeepaliveState>>('getKeepaliveState', undefined, 4000)
  if (!s) return null
  return {
    nativeCollecting: s.nativeCollecting === true,
    continuousRunning: s.continuousRunning === true,
    lastErr: typeof s.lastErr === 'string' ? s.lastErr : '',
    queueLen: typeof s.queueLen === 'number' ? s.queueLen : 0,
    intervalSec: typeof s.intervalSec === 'number' ? s.intervalSec : 0,
    continuousMode: typeof s.continuousMode === 'string' ? s.continuousMode : '',
    cancelReason: typeof s.cancelReason === 'string' ? s.cancelReason : '',
    resumeHealCount: typeof s.resumeHealCount === 'number' ? s.resumeHealCount : 0,
    sleepGapMs: typeof s.sleepGapMs === 'number' ? s.sleepGapMs : 0,
    capsule: s.capsule === true,
    capsuleVisible: s.capsuleVisible === true,
    capsuleErr: typeof s.capsuleErr === 'string' ? s.capsuleErr : '',
    capsuleWindowId: typeof s.capsuleWindowId === 'number' ? s.capsuleWindowId : -1,
    capsuleRect: typeof s.capsuleRect === 'string' ? s.capsuleRect : '',
    capsuleEnabled: s.capsuleEnabled !== false,
  }
}

/** 给 Promise 套超时：壳侧无响应时返回 null，避免调用方永久挂起 */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  return new Promise<T | null>((resolve) => {
    let done = false
    const timer = window.setTimeout(() => {
      if (!done) { done = true; resolve(null) }
    }, ms)
    p.then(
      (v) => { if (!done) { done = true; clearTimeout(timer); resolve(v) } },
      () => { if (!done) { done = true; clearTimeout(timer); resolve(null) } },
    )
  })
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
  nativeLastError = ''
  stopCollector()
  if (isEnabled()) startCollector()
}

export type CaptureInterval = 30 | 60 | 300

const INTERVAL_STORAGE_KEY = 'sg-capture-interval'
const ENABLED_STORAGE_KEY = 'sg-capture-enabled'
const THUMB_ENABLED_KEY = 'sg-capture-thumb-enabled'
const THUMB_MAX_EDGE = 512
/** 送 Vision 的图片最长边（多模态模型常规上限 1568px 左右，超过既无收益又易被拒收） */
const VISION_MAX_EDGE = 1568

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

/**
 * 置顶小胶囊开关（sg-capsule-enabled，默认开启）。
 *
 * 语义是「功能级开关」，不是「显示一次」：打开后壳侧会预建胶囊并在**应用退到后台时自动显示**，
 * 回前台自动收起；关掉则销毁，且不再自动出现。它的作用是「前台锚」——
 * 胶囊可见 ⇒ 系统判定进程仍在前台 ⇒ ArkWeb 的 JS 不被冻结 ⇒ 采集定时器切走了也继续跑。
 * 因此关掉它等于放弃后台持续记录（切走即停），设置页要把这个代价说清楚。
 */
const CAPSULE_ENABLED_KEY = 'sg-capsule-enabled'

export function isCapsuleEnabled(): boolean {
  try {
    const v = localStorage.getItem(CAPSULE_ENABLED_KEY)
    if (v === null) return true // 默认开启：它是后台持续记录的前提
    return v === '1'
  } catch { return true }
}

/** 开/关胶囊功能（幂等；壳侧未就绪时静默失败，下次启动采集时会再同步一次） */
export async function setCapsuleEnabled(v: boolean): Promise<void> {
  try { localStorage.setItem(CAPSULE_ENABLED_KEY, v ? '1' : '0') } catch { /* ignore */ }
  if (!inHarmonyShell()) return
  const r = await shellControl<{ ok?: boolean; err?: string }>('setCapsuleEnabled', { on: v ? 1 : 0 }, 12000)
  if (r?.ok !== true) {
    nativeLastError = `setCapsuleEnabled: ${r?.err ?? '失败'}`
    console.warn('[capture] setCapsuleEnabled failed', nativeLastError)
  }
}

/** 把当前开关值同步给壳侧（供外部在需要时主动对齐；正常路径已随 startNativeCollector 一起下发） */
export async function syncCapsuleEnabled(): Promise<void> {
  if (!inHarmonyShell()) return
  await shellControl('setCapsuleEnabled', { on: isCapsuleEnabled() ? 1 : 0 }, 8000)
}

/**
 * 手动显示置顶小胶囊（前台锚）。正常由壳侧在 startNativeCollector 里自动创建，
 * 这里只用于在设置页当场验证受限权限 SYSTEM_FLOAT_WINDOW 是否真的生效
 * （PC/2in1 + ACL 签名），不必等一个完整的后台周期。
 */
/**
 * 立即让胶囊显示一次（设置页「立即验证」用）。
 * 正常路径**不需要**这个按钮：开关打开后，应用一退到后台壳侧就会自动显示胶囊。
 * 保留它只是为了在设置页当场验证受限权限 SYSTEM_FLOAT_WINDOW 是否真的生效
 * （PC/2in1 + ACL 签名），不必等一个完整的后台周期。
 */
export async function showCapsule(): Promise<{ ok: boolean; err?: string; rect?: string }> {
  if (!inHarmonyShell()) return { ok: false, err: 'not in harmony shell' }
  const r = await shellControl<{ ok?: boolean; err?: string; rect?: string }>('showCapsule', undefined, 12000)
  if (r?.ok === true) {
    console.info('[capture] capsule shown', r.rect ?? '')
    return { ok: true, rect: r.rect }
  }
  const err = r?.err ?? 'showCapsule 失败'
  nativeLastError = `showCapsule: ${err}`
  console.warn('[capture] capsule show failed', err)
  return { ok: false, err }
}

function getFishShell(): Record<string, unknown> | undefined {
  return (window as unknown as { fishNoteShell?: Record<string, unknown> }).fishNoteShell
}

/**
 * 等比缩放到最长边 maxEdge 并编码为 JPEG（失败返回 undefined，由调用方决定回退）。
 * dataUrl 同源无跨域问题，不会污染 canvas。
 */
async function resizeToJpeg(dataUrl: string, maxEdge: number, quality: number): Promise<string | undefined> {
  try {
    const img = new Image()
    // @ts-ignore
    img.decoding = 'async'
    const loaded = new Promise<void>((res, rej) => {
      img.onload = () => res()
      img.onerror = () => rej(new Error('image load failed'))
    })
    img.src = dataUrl
    await loaded
    let w = img.naturalWidth || img.width
    let h = img.naturalHeight || img.height
    if (!w || !h) return undefined
    const scale = Math.min(1, maxEdge / Math.max(w, h))
    w = Math.max(1, Math.round(w * scale))
    h = Math.max(1, Math.round(h * scale))
    const canvas = document.createElement('canvas')
    canvas.width = w
    canvas.height = h
    const ctx = canvas.getContext('2d')
    if (!ctx) return undefined
    ctx.drawImage(img, 0, 0, w, h)
    return canvas.toDataURL('image/jpeg', quality)
  } catch {
    return undefined
  }
}

/** 原图 -> 缩略图 JPEG 0.6 / 最长边512（PNG 全屏 2-4MB -> thumb ~80-150KB） */
async function toThumb(dataUrl: string): Promise<string | undefined> {
  if (!isThumbEnabled()) return undefined
  return resizeToJpeg(dataUrl, THUMB_MAX_EDGE, 0.6)
}

/**
 * 送 Vision 前的压缩图（JPEG 0.8 / 最长边 1568）。
 * 壳侧全屏截图是 PNG quality100 原图，2in1 上 base64 常 3–8MB，直接塞进 image_url
 * 会被多数供应商按单图上限拒收（400/413），也让每次上传慢到超时。
 */
async function toVisionImage(dataUrl: string): Promise<string> {
  return (await resizeToJpeg(dataUrl, VISION_MAX_EDGE, 0.8)) ?? dataUrl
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
  capturedAt?: number,
): Promise<void> {
  /**
   * 采集时刻（**点时刻**，不是区间）。
   *
   * 历史 bug（2026-09-13 真机现象：补传回来后 9 条记录显示同一个时间）：
   * 原先写的是 `startedAt = lastCaptureAt ?? nowIso`，即「上一条的结束时间」当本条的起点。
   * 在页内定时器时代它是串行的所以看着还行；但补传队列是**一次回推 N 条**（间隔 150ms），
   * 而每个 processAndStore 一上来就 await 压图 —— N 个调用全都读到了同一个**批前**的
   * lastCaptureAt，于是整批记录的 startedAt 完全相同，看起来就像「这些图是同一时刻一起去处理的」。
   * 现在统一用本条自己的采集时间：UI 上「09/13 14:34」就是**屏幕确实长这样的那一刻**，诚实且稳定。
   */
  const capturedIso = capturedAt && capturedAt > 0 ? new Date(capturedAt).toISOString() : new Date().toISOString()
  const startedAt = capturedIso
  const endedAt = capturedIso
  const focus = getCurrentFocus()
  const route = deriveRoute()
  /**
   * 只把「确实知道的活跃应用」交给 Vision。
   *
   * 早先这里是 `app = focus.key ?? deriveRoute()` + `title = focus.label || document.title`
   * 直接把 Fish Note 自己的路由和 HTML title 当作【当前活跃应用/窗口标题】喂给模型
   * （典型输出：`正在 settings#capture 中处理「鱼记 FishNote」相关任务`）。
   * focusTracker 只跟踪应用内路由、且 flush() 在 pagehide 会清空焦点，所以这个值几乎永远是
   * 鱼记自身 —— 等于对模型谎报，摘要自然全是错的。宁可不说，也不能说错：
   * 焦点未知时传空串，让 prompt 退化成「请分析这张屏幕截图」。
   */
  const focusKnown = !!focus.key || !!focus.label
  const visionApp = focusKnown ? (focus.key ?? focus.label ?? '') : ''
  const visionTitle = focusKnown ? (focus.label ?? '') : ''
  /** 入库用的上下文标签（诊断/UI 展示）：未知时诚实标注为鱼记自身页面 */
  const appLabel = focusKnown ? (focus.label || focus.key || route) : `鱼记自身页面 ${route}`
  let summary = ''
  let provider = 'mock'
  let model = 'mock-vision'
  /** Vision 失败原因：必须落库，否则「全部异常」时无从排查 */
  let visionErr = ''
  let visionFailed = false
  /** 实际尝试次数（含重试），落库供诊断「是网络抖了一下还是彻底不可用」 */
  let visionTries = 1
  /** Vision 原始文本：AI 交互记录里保留模型原话，而不是只有压缩后的摘要 */
  let rawVisionText = ''
  const visionStartedAt = Date.now()
  try {
    // 发送前压图：原图过大是 Vision 被供应商拒收的头号原因
    const visionUrl = await toVisionImage(dataUrl)
    // 串行队列（enqueueAI）+ 内部重试：瞬时网络错误会把**同一张图**重新投送，
    // 而不是直接落「未分析画面」兜底摘要（那等于这张图的画面信息永久丢失）
    const r = await analyzeVisionWithRetry({ dataUrl: visionUrl, app: visionApp, windowTitle: visionTitle })
    visionTries = r.tries
    rawVisionText = r.res.summary
    summary = compactVisionSummary(r.res.summary)
    provider = r.res.provider
    model = r.res.model
  } catch (e) {
    visionFailed = true
    visionErr = e instanceof Error ? e.message : String(e)
    console.warn('[capture] Vision fallback:', visionErr)
    /**
     * 兜底摘要必须一眼看出「没有画面信息」。
     * 原实现按 app/title 关键字拼出「正在 X 中处理「Y」相关任务（Vision 暂不可用，本地生成）」
     * 这类完整句式，在日报时间线里和真实 Vision 结果混在一起根本分不清哪条是真的；
     * 而 app/title 又恰恰是鱼记自身的路由，内容本身就是错的。
     */
    const errHint = visionErr.replace(/^Vision\s*/, '').split(/[：:]/)[0].trim().slice(0, 40)
    summary = `⚠ 未分析画面 · ${errHint || '视觉不可用'}`
    provider = 'local-fallback'
    model = 'heuristic'
  }
  const category = classify(summary)
  // 兜底摘要不含任何画面信息，置信度必须显著低于真实 Vision 结果，避免两者在 UI 上无法区分
  const confidence = visionFailed ? 0.3 : 0.8
  const last = useCaptureStore.getState().records.slice(-1)[0]
  if (last && last.summary === summary && Date.now() - new Date(last.endedAt).getTime() < 120_000) {
    return
  }
  let thumb: string | undefined
  // 仅当需要预览且配额允许时才生成缩略图（避免无意义压图）
  if (isThumbEnabled()) {
    thumb = await toThumb(dataUrl)
  }
  const captureRecord = useCaptureStore.getState().addRecord({
    startedAt,
    endedAt,
    category,
    summary,
    confidence,
    source: trigger,
    screenshotDataUrl: undefined,
    screenshotThumb: thumb,
    details: JSON.stringify({ provider, model, app: appLabel, windowTitle: visionTitle, captureSource: capSource, captureErr: capErr, visionFailed, visionErr, visionTries }),
  })
  /**
   * 写入「AI 交互记录」：自动记录的图像识别分析同样是一次大模型交互，必须留痕。
   * 原始模型输出（含失败现场与重试次数）都记下来，便于在设置页排查
   * 「自动记录为什么没有画面内容」；提示词全文由 History 按 promptKind 现场展开。
   */
  logAICall({
    category: 'vision',
    input: [
      `【自动记录 · 画面识别】${format(new Date(startedAt), 'yyyy-MM-dd HH:mm:ss')}`,
      `模型：${visionFailed ? '—' : model}｜尝试：${visionTries} 次｜采集：${capSource}${capErr ? `（${capErr}）` : ''}`,
      `应用上下文：${appLabel}${visionTitle && visionTitle !== appLabel ? `（${visionTitle}）` : ''}`,
      '提示词：截屏视觉分析',
    ].join('\n'),
    output: visionFailed
      ? `⚠ 画面识别失败：${visionErr}\n\n（本帧已退化为本地兜底摘要：${summary}）`
      : formatModelOutput(rawVisionText || summary),
    metadata: {
      provider: visionFailed ? 'local-fallback' : provider,
      model: visionFailed ? 'heuristic' : model,
      source: 'auto-capture',
      kind: 'screenshot-vision',
      captureId: captureRecord.id,
      captureSource: capSource,
      captureErr: capErr || undefined,
      tries: visionTries,
      app: appLabel,
      windowTitle: visionTitle || undefined,
      promptKind: 'screenshot',
      ok: !visionFailed,
      error: visionErr || undefined,
    },
    durationMs: Date.now() - visionStartedAt,
    ok: !visionFailed,
    error: visionErr || undefined,
  })
  console.info(`[capture] source=${capSource} err=${capErr} thumb=${thumb ? `${Math.round(thumb.length/1024)}KB` : 'none'} app=${appLabel} vision=${visionFailed ? `FAILED(${visionTries}次: ${visionErr.slice(0, 60)})` : `${provider}(${visionTries}次)`} summary=${summary.slice(0, 32)}`)
}

async function runOnce(source: 'screenshot' | 'manual' = 'screenshot'): Promise<void> {
  if (isRunning) return
  isRunning = true
  try {
    const cap = await captureScreen()
    const capSource = (cap as unknown as { source?: string }).source ?? 'unknown'
    const capErr = (cap as unknown as { err?: string }).err ?? ''
    // 壳侧的 placeholder = 这一拍没取到整屏（201/401/1400003），跳过即可；下个周期会重试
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
  /**
   * 前后台切换：
   * - 告知壳侧页面可见性——不可见时壳把采集结果先缓存，不往冻结的 WebView 里推；
   * - 回到可见时壳自动批量补传积压记录，随后立即做一次保活体检（后台被清可第一时间自愈）。
   */
  document.addEventListener('visibilitychange', () => {
    const visible = document.visibilityState === 'visible'
    void shellControl('setPageVisible', { visible: visible ? 1 : 0 }, 4000)
    if (visible) void keepaliveTick(true)
  })
  // 原生推送入口：ArkTS runJavaScript("window.__fishNativeCapturePush(JSON.parse(payload))")
  ;(window as unknown as Record<string, unknown>).__fishNativeCapturePush = (payload: unknown) => {
    try {
      // 原生推的是 {dataUrl, source, err, ts} 对象或 JSON 字符串
      let data: { dataUrl?: string; source?: string; err?: string; ts?: number } | null = null
      if (typeof payload === 'string') {
        try { data = JSON.parse(payload) as { dataUrl?: string; source?: string; err?: string; ts?: number } } catch { data = null }
      } else if (payload && typeof payload === 'object') {
        data = payload as { dataUrl?: string; source?: string; err?: string; ts?: number }
        // 兼容原生二次 stringify：payload 可能是字符串化的 JSON 套字符串
        if (typeof (data as unknown as { dataUrl?: unknown }).dataUrl === 'string' && (data.dataUrl as string).startsWith('{')) {
          try { const inner = JSON.parse(data.dataUrl as string) as { dataUrl?: string; source?: string; err?: string; ts?: number }; if (inner.dataUrl) data = inner } catch { /* ignore */ }
        }
      }
      if (!data?.dataUrl || !data.dataUrl.startsWith('data:image')) {
        console.warn('[capture] native push invalid', payload)
        return
      }
      // 只丢弃占位图（= 这一拍没取到整屏）。壳侧已不再用「鱼记自己的窗口」去顶替失败的整屏截图，
      // 所以 placeholder 就是「这一拍跳过」，而不是「没别的办法了」。
      if (data.source === 'placeholder') {
        console.info('[capture] native placeholder dropped')
        return
      }
      void processAndStore(data.dataUrl, data.source ?? 'system', data.err ?? '', 'screenshot', data.ts)
    } catch (e) {
      console.warn('[capture] native push handler failed', e)
    }
  }
}

/**
 * 兼容旧壳：走 javaScriptProxy 启动原生采集。
 * 新壳一律走 URL scheme（shellControl），这里只为未更新的壳保留一条退路。
 */
async function startNativeViaProxy(sec: number): Promise<boolean> {
  const shell = getFishShell()
  if (!shell) return false
  const start = shell['startNativeCollector'] as ((n: number) => Promise<boolean>) | undefined
  if (typeof start !== 'function') return false
  try {
    const ok = await withTimeout(start.call(shell, sec), 8000)
    if (ok === true) {
      nativeMode = true
      lastNativeHeartbeatAt = null
      nativeModeStartedAt = Date.now()
      nativeLastError = ''
      ensureKeepaliveWatchdog()
      emitKeepalive(getKeepaliveStatus())
      console.info('[capture] native collector started via proxy', sec)
      return true
    }
    nativeLastError = 'startNativeCollector 返回 false'
  } catch (e) {
    nativeLastError = `startNativeCollector: ${e instanceof Error ? e.message : String(e)}`
    console.warn('[capture] native proxy start failed', e)
  }
  return false
}

/** 进入原生模式后的公共收尾 */
function enterNativeMode(sec: number, via: string): void {
  nativeMode = true
  lastNativeHeartbeatAt = null
  // 不重置 degradedStreak：自愈重启会走这条路径，重置会让「连续失败 → dead」永远不可达
  nativeModeStartedAt = Date.now()
  nativeLastError = ''
  ensureKeepaliveWatchdog()
  emitKeepalive(getKeepaliveStatus())
  console.info(`[capture] native collector started via ${via}`, sec)
}

export function startCollector() {
  installNativeHook()
  // 已在原生模式或已有 Web 定时，避免重复启动
  if (nativeMode || intervalId !== null) return
  const sec = getCaptureInterval()
  if (!inHarmonyShell()) {
    fallbackWeb(sec)
    return
  }
  void (async () => {
    // 1) 长时任务保活（失败不致命：短时挂起兜底 + 壳侧看门狗每 60s 自愈续签）
    const bg = await shellControl<{ ok?: boolean }>('requestBackgroundRunning')
    if (bg) {
      nativeBackgroundRunning = bg.ok === true
      console.info('[capture] requestBackgroundRunning', nativeBackgroundRunning)
    }
    // 2) 原生定时采集（ArkTS setInterval，不受 Web 冻结/节流影响）。
    //    胶囊开关随请求一起下发，避免用户已关闭胶囊却又先建出来再销毁的闪烁。
    const r = await shellControl<{ ok?: boolean }>('startNativeCollector', { sec, capsule: isCapsuleEnabled() ? 1 : 0 })
    if (r?.ok === true) {
      enterNativeMode(sec, 'scheme')
      return
    }
    // 3) 旧壳退路：javaScriptProxy
    if (await startNativeViaProxy(sec)) return
    // 4) 仍然失败 → 降级到页面内 Web 定时（后台/锁屏即暂停）
    fallbackWeb(sec)
  })()
}

function fallbackWeb(sec: number): void {
  nativeMode = false
  stopKeepaliveWatchdog()
  lastNativeHeartbeatAt = null
  nativeModeStartedAt = 0
  degradedStreak = 0
  emitKeepalive('web')
  if (intervalId !== null) return
  void runOnce('screenshot')
  intervalId = window.setInterval(() => { void runOnce('screenshot') }, sec * 1000) as unknown as number
  console.warn(`[capture] 降级为页面内 Web 定时（后台/锁屏即暂停）${nativeLastError ? `，原因：${nativeLastError}` : ''}`, sec)
}

/**
 * 停止采集。
 * @param keepStreak 自愈路径专用：保留 degradedStreak，让「连续失败 → dead」判定成立。
 *   直接清零会让 keepaliveTick 的计数永远停在 1（历史 bug：15s 一轮无意义重启 churn）
 */
export function stopCollector(keepStreak = false) {
  // 优先 URL scheme（真机 javaScriptProxy 调用不稳定），失败再退 proxy
  if (inHarmonyShell()) {
    void shellControl('stopNativeCollector')
    void shellControl('stopBackgroundRunning')
  }
  const shell = getFishShell()
  if (shell) {
    try {
      if (typeof shell['stopNativeCollector'] === 'function') (shell['stopNativeCollector'] as () => void)()
      if (typeof shell['stopBackgroundRunning'] === 'function') void (shell['stopBackgroundRunning'] as () => Promise<void>)().catch(()=>{})
    } catch {}
  }
  nativeBackgroundRunning = false
  if (intervalId !== null) {
    clearInterval(intervalId)
    intervalId = null
  }
  nativeMode = false
  stopKeepaliveWatchdog()
  lastNativeHeartbeatAt = null
  nativeModeStartedAt = 0
  // 自愈路径（keepStreak=true）必须保留计数：一旦在这里清零，
  // keepaliveTick 的自愈计数永远停在 1，dead 分支不可达（历史 bug：15s 一轮无意义重启 churn）
  if (!keepStreak) degradedStreak = 0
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
  // 页面不可见时 Web JS 被系统冻结，心跳收不到属正常，此时不做自愈判定（回前台再体检）
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
  const base = lastNativeHeartbeatAt ?? nativeModeStartedAt
  if (!base) {
    // 原生刚启动，给 90s 宽限等首个心跳
    emitKeepalive(getKeepaliveStatus())
    return
  }
  const age = Date.now() - base
  if (age > HEARTBEAT_STALE_MS) {
    // 回到前台时先问壳侧真实状态：原生侧现在会自己检测休眠/挂起并自愈，
    // 心跳缺失可能只是 Web JS 被冻结漏了几拍。能自证健康就不要盲目重启——
    // 原先每次从后台回来都无条件 stop+start，伴随 15s 一轮的重启churn。
    if (immediate) {
      const st = await fetchNativeState()
      if (st?.nativeCollecting && st.continuousRunning) {
        lastNativeHeartbeatAt = Date.now()
        degradedStreak = 0
        emitKeepalive('ok')
        console.info('[capture] keepalive ok：壳侧自证采集与长时任务均在跑，跳过重启')
        return
      }
    }
    degradedStreak += 1
    if (degradedStreak <= SELF_HEAL_MAX_ROUNDS) {
      console.warn(`[capture] keepalive degraded (${degradedStreak}/${SELF_HEAL_MAX_ROUNDS}), self-healing`)
      // 自愈：整体重启采集（重新注册后台任务 + 原生定时），心跳恢复后自动回 ok
      void restartCollector()
    } else {
      console.error('[capture] keepalive dead: 后台保活已失效，自动记录可能已停止')
    }
  } else if (degradedStreak !== 0) {
    degradedStreak = 0
  }
  emitKeepalive(getKeepaliveStatus())
  if (immediate) console.info('[capture] keepalive check on visible', getKeepaliveStatus())
}

export function restartCollector() {
  // keepStreak：把「自愈轮数」跨越 stop/start 保留下来，否则 dead 判定不可达
  stopCollector(true)
  // 壳侧 stop/start 都在 UI 线程串行处理，留一拍避免极端时序下 start 早于 stop 落地
  if (inHarmonyShell()) {
    window.setTimeout(() => { if (isEnabled()) startCollector() }, 300)
    return
  }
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
