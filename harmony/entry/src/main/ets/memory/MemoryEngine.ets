/**
 * 鱼记自动记忆 · 原生执行器（MemoryEngine）
 * ============================================
 * 职责（对齐 docs/aegis/specs/2026-10-27-auto-record-redesign.md §5 / §12）：
 *  - 采集循环：screenshot.capture 全屏 → 最长边 1280 / JPEG q82 单次编码 → dHash(32×32 灰度 64bit)
 *    + 均值差变化检测 → 静止帧按 stillEverySec 落 still 帧卡、连续静止自适应降频、唤醒/边界帧 boundary；
 *  - 敏感关键词本地 OCR 跳过（命中不落原图，只写 skipped 帧卡与 reason）；
 *  - OpenAI 兼容 chat/completions 调用：prompt / schema / model / baseURL / apiKey / maxTokens 全部
 *    来自 filesDir/fishmemory/config.json（Web 下发），本文件不出现任何硬编码 prompt；
 *  - 结果写 queue/results-<date>.jsonl、帧卡写 l0/<date>.jsonl、原图写 frames/<date>/<HHmmss>.jpg；
 *  - meta.json 维护 cursor / callsToday / tokensToday / pauseUntil / lastErr 等运行期事实；
 *  - 长时任务：2in1 用 MODE_TASK_KEEPING(9) 免 ACL，失败降级 MODE_DATA_TRANSFER(1) 且 8 分钟续签；
 *    注册 continuousTaskCancel / Suspend / Active 回调自愈；
 *  - 生命周期自愈：前/后台切换与 tick 迟到 > 3×interval 视为唤醒，立即补一拍 boundary 帧；
 *  - 悬浮窗状态由本文件写 AppStorage（fishCapsuleSnapshot），页面只渲染（见 pages/FloatCapsule.ets）。
 *
 * 状态口径（与 spec §5.4 一致）：
 *  - 变化帧先写 state:pending 帧卡（带原图 + 缩略图）再入 AI 队列；分析完成后**追加**同 id 的
 *    state:analyzed/failed 帧卡（消费者按 id 去重、后写覆盖），同时写结果队列供 Web 增量合并；
 *  - 超预算/离线时保留 pending 帧卡，联网/次日预算恢复后由 pending 扫描补分析；
 *  - still 帧不调模型、不存原图，仅存 96px 缩略图，state 记 analyzed（时间线占位，非模型结论）。
 */
import { display, screenshot } from '@kit.ArkUI'
import { image } from '@kit.ImageKit'
import { http } from '@kit.NetworkKit'
import { util } from '@kit.ArkTS'
import { common, wantAgent } from '@kit.AbilityKit'
import type { WantAgent } from '@kit.AbilityKit'
import { backgroundTaskManager } from '@kit.BackgroundTasksKit'
import { BusinessError, deviceInfo } from '@kit.BasicServicesKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { textRecognition } from '@kit.CoreVisionKit'
import {
  createCapsule,
  destroyCapsule,
  hideCapsule,
  showCapsule,
  isCapsuleCreated,
  isCapsuleShowing,
  getCapsuleRectText,
  updateCapsuleSnapshot
} from '../window/FloatCapsule'
import {
  MEMORY_STORE_VERSION,
  FRAME_ACTIVITIES,
  FRAME_CATEGORIES,
  FRAME_SENSITIVITIES,
  defaultMemoryMeta,
  readMemoryMeta,
  writeMemoryMeta,
  ensureMemoryDirs,
  dateKeyOf,
  timeKeyOf,
  frameIdOf,
  isoLocalOf,
  frameRelPath,
  memoryFramesDir,
  memoryL0Path,
  memoryL1Path,
  memoryL2Path,
  memoryResultPath,
  listResultFileNames,
  isDateKey,
  pathExists,
  deletePathRecursive,
  joinPath,
  appendL0Frame,
  readPendingFrames,
  appendMemoryResult,
  pullL0Page,
  pullResultsPage,
  writeL1Blocks,
  writeL2,
  readProfileRaw,
  writeProfile,
  clearMemoryRange,
  cleanupFrames,
  cleanupL0,
  cleanupQueue,
  clearThumbPayloads,
  clearAllFrameImages,
  collectMemoryStats,
  parseMemoryConfig,
  readMemoryConfig,
  writeMemoryConfigAtomic,
  configHashOf,
  parseJsonObject,
  readLines,
  stringArrayHas,
  normalizeDateKey,
  ensureDir,
  writeBytesSync,
  readBytes
} from './MemoryStore'
import type {
  MemoryConfig,
  MemorySchedule,
  MemoryMeta,
  L0Frame,
  FrameAnalysis,
  FrameModelMeta,
  MemoryResultRecord,
  FrameJsonSchema,
  FrameSchemaProperty,
  MemoryFileStats,
  MemoryPage,
  MemoryClearResult
} from './MemoryStore'

const DOMAIN: number = 0x0000
const TAG: string = 'FishNoteMemoryEngine'
/** 引擎实现版本（写进 stats.version，端到端排查用） */
const ENGINE_VERSION: string = 'memory-engine-v1'

// 采集/编码参数
const CAPTURE_MAX_EDGE: number = 1280
const FRAME_JPEG_QUALITY: number = 82
const THUMB_MAX_EDGE: number = 96
const THUMB_JPEG_QUALITY: number = 60
/** dHash 灰度网格边长（32×32，取水平相邻采样比较出 64bit） */
const HASH_GRID: number = 32
/** 静止判定：汉明距离 ≤ hashThreshold 且 均值差 < 2.5（spec §5.2） */
const MEAN_DIFF_STILL: number = 2.5
/** 连续静止帧数达到该值后采集间隔翻倍（上限 120s） */
const STILL_RUN_FOR_SLOWDOWN: number = 4
const SLOWDOWN_MAX_INTERVAL: number = 120

// AI 调用
/** 网络失败重试次数（除首次外再试 2 次，退避 2s/6s，spec §5.7） */
const AI_NETWORK_RETRIES: number = 2
const AI_RETRY_DELAYS: number[] = [2000, 6000]
/** 内容层（非 JSON / schema 不符）重试 1 次（spec §12） */
const AI_CONTENT_RETRIES: number = 1
/** 连续 schema 失败阈值，达到即上报「模型不可用」 */
const SCHEMA_FAIL_LIMIT: number = 3
const CONNECT_TIMEOUT_MS: number = 15000
const READ_TIMEOUT_MS: number = 60000

// 长时任务
/** DATA_TRANSFER 续签（进度首更限 10 分钟）；2in1 的 TASK_KEEPING 不做周期续签（续签会重启通知） */
const CONTINUOUS_REFRESH_MS: number = 8 * 60_000
/** 系统取消后的重申请退避：按次数线性增长，上限 10 分钟（官方违规边界：取消后不得立即再次申请） */
const CONTINUOUS_RETRY_BASE_MS: number = 60_000
const CONTINUOUS_RETRY_MAX_MS: number = 10 * 60_000
/** 同一会话内系统取消的重申请上限，超过即停止自动重申请并报错 */
const CONTINUOUS_RETRY_LIMIT: number = 3
/** 长时任务健康运行超过该时长后清零重试计数 */
const CONTINUOUS_HEALTHY_MS: number = 10 * 60_000
const WATCHDOG_MS: number = 60_000
/** 短时任务（transient task）：退后台瞬间争取一次最长 3 分钟的缓冲 */
const TRANSIENT_TASK_REASON: string = '自动记录后台收尾'
/** 胶囊显示自愈：看门狗每拍检查的间隔与次数上限 */
const CAPSULE_HEAL_INTERVAL_MS: number = 30_000
const CAPSULE_HEAL_MAX_TRIES: number = 5
/** tick 迟到超过 3×interval 视为系统唤醒（spec §12） */
const WAKE_GAP_FACTOR: number = 3
/** pending 帧补分析扫描周期 */
const PENDING_SCAN_MS: number = 5 * 60_000
/** 周期清理间隔 */
const CLEANUP_INTERVAL_MS: number = 30 * 60_000
/** 存储上限（spec §12：>200MB 依次清缩略图 → 清原图 → 停采集提示） */
const STORAGE_LIMIT_BYTES: number = 200 * 1024 * 1024
/** 单帧最长保留分析窗口：超过 24h 未分析的 pending 帧不再补析（§12） */
const PENDING_MAX_AGE_MS: number = 24 * 60 * 60 * 1000
/** AI 内存队列上限（防止模型极慢时无限堆积，超出保留 pending 帧卡待补析） */
const AI_QUEUE_LIMIT: number = 8
/** 每次 pending 扫描最多补排的任务数 */
const PENDING_SCAN_LIMIT: number = 4

// AppStorage 键（页面/壳/Web 共享）
/** 悬浮窗快照（JSON 字符串，页面对应 @StorageProp） */
const K_CAPSULE_SNAPSHOT: string = 'fishCapsuleSnapshot'
/** 引擎事件（JSON 字符串，Index 转发给 Web window.__fishMemoryEvent） */
const K_MEMORY_EVENT: string = 'fishMemoryEvent'
/** 原生统计（JSON 字符串，Index 转发给 Web window.__fishMemoryStats） */
const K_MEMORY_STATS: string = 'fishMemoryStats'

// ---------------------------------------------------------------------------
// 与 Web 交换的结构（字段名对齐 app/src/types/memory.ts）
// ---------------------------------------------------------------------------

/** 悬浮窗快照：engine 写、pages/FloatCapsule.ets 读 */
export interface CapsuleRecentItem {
  title: string
  time: string
  category: string
}

export interface CapsuleSnapshot {
  state: string
  label: string
  startedAt: number
  count: number
  pending: number
  activity: string
  activityMeta: string
  recent: CapsuleRecentItem[]
  /** Web 补充：今天待确认事件块数（与原生 pending=待分析帧数分开，互不覆盖） */
  webPending: number
  /** Web 补充：最近事件块标题（原生识别不出可用它兜底） */
  webActivity: string
  /** Web 补充：最近事件块分类 */
  webActivityMeta: string
  /** 今日已分析帧数（页面据此区分「还没开始分析」与「已有记录」） */
  analyzed: number
  /** 最近一次错误（页面在 state=error 时展示，形如 http_404 / auth_401 / offline:…） */
  lastErr: string
}

/** 引擎事件：Index 通过 AppStorage 监听后转发 window.__fishMemoryEvent(json) */
interface MemoryEvent {
  type: string
  at: number
  frameId: string
  state: string
  msg: string
}

/** 原生统计（对齐 MemoryNativeStats；Web 侧 MemoryStats 在此基础上补 blocksToday 等字段） */
interface MemoryNativeStats {
  running: boolean
  taskMode: string
  framesToday: number
  analyzedToday: number
  callsToday: number
  tokensToday: number
  pendingFrames: number
  queueBytes: number
  cursor: string
  lastErr: string
  lastErrAt: string
  capsuleRect: string
  version: string
  storageBytes: number
  // ---- 以下为 Web 探针字段（fishnote://memoryStats 即使引擎未启动也必须可读） ----
  enabled: boolean
  intervalSec: number
  paused: boolean
  pausedUntil: string
  queueFiles: number
  configVersion: string
  lastCaptureAt: number
  lastError: string
  capsuleVisible: boolean
  /** 当日在 schedule 时段外跳过的拍数（Web 设置页诊断用） */
  scheduleSkippedToday: number
  // ---- 保活诊断（对齐 03-audit.md §2 P0/P1 字段） ----
  /** 长时任务真实注册态与类型（进程内布尔，看门狗每拍校验） */
  continuousRunning: boolean
  continuousMode: string
  cancelReason: string
  cancelAt: number
  suspendState: boolean
  suspendReason: string
  suspendAt: number
  continuousRetryCount: number
  continuousRetryAt: number
  userStopped: boolean
  transientTaskActive: boolean
  transientQuotaMs: number
  capsuleShowFailCount: number
  screenOffSkips: number
}

/** AI 队列任务 */
interface AiTask {
  frameId: string
  tsMs: number
  iso: string
  kind: string
  hash: string
  intervalSec: number
  dateKey: string
  imgRel: string
  thumb: string
  dataUrl: string
  fromPending: boolean
}

/** 一次模型调用的结果分类 */
interface AiOutcome {
  kind: string
  httpCode: number
  tokens: number
  analysis?: FrameAnalysis
  err: string
}

/** schema 校验结果 */
interface AnalysisCheck {
  ok: boolean
  err: string
  analysis?: FrameAnalysis
}

/** dHash + 均值签名 */
interface FrameSignature {
  hash: string
  mean: number
}

/** HTTP 响应摘要 */
interface ChatHttpResult {
  code: number
  text: string
  tokens: number
}

// ---------------------------------------------------------------------------
// 运行时状态（模块级单例；定时器/回调都在 UI 线程，无需加锁）
// ---------------------------------------------------------------------------

/* ---------------------------------------------------------------------------
 * JSON 回包类型（ArkTS 的 arkts-no-untyped-obj-literals：对象字面量必须对应显式
 * 声明的 class/interface，`Record<string, Object> = { ok: true }` 会被拒绝）
 * ------------------------------------------------------------------------- */
interface PauseReply {
  ok: boolean
  pauseUntil: string
  running: boolean
}

interface ConfigReply {
  ok: boolean
  enabled: boolean
  running: boolean
  err: string
  configVersion?: string
}

interface FramesReply {
  ok: boolean
  dateKey: string
  items: Object[]
  next: string
  hasMore: boolean
  err?: string
}

interface ResultsReply {
  ok: boolean
  items: Object[]
  next: string
  hasMore: boolean
  err?: string
}

interface PutBlocksReply {
  ok: boolean
  dateKey: string
  count: number
  err?: string
}

interface PutDayReply {
  ok: boolean
  dateKey: string
  err?: string
}

interface OkReply {
  ok: boolean
  err?: string
}

interface ClearReply {
  ok: boolean
  range: string
  removedFrames: number
  removedL0: number
  removedL1: number
  removedL2: number
  removedL4: number
  removedQueue: number
  bytes: number
}

interface ClearDateReply {
  ok: boolean
  date: string
  removed: number
}

interface EngineStateReply {
  running: boolean
  taskMode: string
  pauseUntil: string
  lastErr: string
  lastErrAt: string
  wakeCount: number
  aiQueue: number
  capsuleReady: boolean
  capsuleVisible: boolean
  taskCancelled: boolean
  cancelReason: string
  cancelAt: number
  suspendReason: string
  suspendState: boolean
  suspendAt: number
  continuousRetryCount: number
  continuousRetryAt: number
  userStopped: boolean
  transientTaskActive: boolean
  transientQuotaMs: number
  capsuleShowFailCount: number
  screenOffSkips: number
  intervalSec: number
  baseIntervalSec: number
}

let engineCtx: common.Context | undefined = undefined
let engineRunning: boolean = false
let engineStarting: boolean = false
let engineCfg: MemoryConfig | undefined = undefined
let engineMeta: MemoryMeta = defaultMemoryMeta()
let captureTimer: number | undefined = undefined
let captureBusy: boolean = false
/** 唤醒标记：由前台恢复 / tick 迟到 / 长时任务回调置位，下一拍消费为 boundary 帧 */
let pendingWake: boolean = false

let lastTickAt: number = 0
let baseIntervalSec: number = 60
let effectiveIntervalSec: number = 60
let lastHash: string = ''
let lastMean: number = -1
let stillRun: number = 0
let lastStillCardAt: number = 0
let lastCleanupAt: number = 0
/** 时段外跳过时的最小落盘间隔（避免每拍都写 meta） */
let lastSchedulePersistAt: number = 0
let lastPendingScanAt: number = 0
let lastStatsPushAt: number = 0
let lastMetaWriteAt: number = 0
let lastFrameTs: number = 0

let pageVisible: boolean = true
let capsuleFeatureEnabled: boolean = true
let capsuleReady: boolean = false
let capsuleVisibleNow: boolean = false

let aiQueue: AiTask[] = []
let aiRunning: boolean = false
let schemaFailStreak: number = 0

// 长时任务
let continuousRunning: boolean = false
let continuousMode: string = ''
let continuousBound: boolean = false
let continuousStopAt: number = 0
let continuousReRegisterCount: number = 0
let continuousUserCancelled: boolean = false
let lastRenewAt: number = 0
let cancelReason: string = ''
let suspendReason: string = ''
let watchdogTimer: number | undefined = undefined
let watchdogBusy: boolean = false
let lastWatchdogTickAt: number = 0
/** 当前引擎正在跑的配置版本：config 内容不变时不做 stop+start（每次同步都重启会闪胶囊/抖长时任务） */
let runningConfigVersion: string = ''
/** 长时任务健康运行起点（用于清零重试计数） */
let continuousStartedAt: number = 0
/** 系统取消/申请失败后的下次重申请时间点（0=无待重试） */
let continuousRetryAt: number = 0
/** 申请中的互斥标记，避免看门狗与启动路径并发申请 */
let continuousStarting: boolean = false
/** 系统挂起（continuousTaskSuspend 判定「未执行业务」）时暂停采集 */
let engineSuspended: boolean = false
let suspendAt: number = 0
let cancelAt: number = 0
/** 用户停止（划掉长时任务通知/主动关）后不自动申请，需用户显式恢复 */
let userStopped: boolean = false
/** 短时任务请求 id（-1=未持有）与剩余配额 */
let transientRequestId: number = -1
let transientQuotaMs: number = 0
let transientStartedAt: number = 0
/** 胶囊显示自愈计数 */
let capsuleShowFailCount: number = 0
let lastCapsuleHealAt: number = 0
/** 因屏幕关闭（锁屏/息屏）跳过的采集拍数 */
let screenOffSkips: number = 0

// 暂停与错误
let pauseUntilMs: number = 0
// config.pauseUntil 引入的暂停时间点（用于识别 Web 是否取消了暂停，避免误清胶囊手动暂停）
let configPauseUntilMs: number = 0
let lastErr: string = ''
let lastErrAt: string = ''

// 悬浮窗快照缓存
let startedAt: number = 0
let capState: string = 'paused'
let capLabel: string = '已暂停'
let capCount: number = 0
let capPending: number = 0
let capActivity: string = ''
let capActivityMeta: string = ''
let capRecent: CapsuleRecentItem[] = []
let capLastPushAt: number = 0
// Web 通过 memoryCapsule op 补充的「待确认数 / 当前活动」：与原生 pending/activity 分字段存，绝不互相覆盖
let capWebPending: number = 0
let capWebActivity: string = ''
let capWebActivityMeta: string = ''

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function logInfo(msg: string): void {
  hilog.info(DOMAIN, TAG, '%{public}s', msg)
}

function logWarn(msg: string): void {
  hilog.warn(DOMAIN, TAG, '%{public}s', msg)
}

function errText(e: Object): string {
  const err = e as BusinessError
  if (err !== undefined && err.code !== undefined) {
    return err.code.toString() + ':' + (err.message ?? '')
  }
  return String(e)
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(() => {
      resolve()
    }, ms)
  })
}

function asRecord(v: Object | undefined): Record<string, Object> | undefined {
  if (v === undefined || v === null) {
    return undefined
  }
  if (typeof v !== 'object') {
    return undefined
  }
  return v as Record<string, Object>
}

function recStr(rec: Record<string, Object>, key: string, def: string): string {
  const v: Object = rec[key]
  if (typeof v === 'string') {
    return v as string
  }
  return def
}

function recNum(rec: Record<string, Object>, key: string, def: number): number {
  const v: Object = rec[key]
  if (typeof v === 'number') {
    const n: number = v as number
    return Number.isNaN(n) ? def : n
  }
  return def
}

/** 字符串按字符截断（ArkTS 下用 Array.from 会引入 any，这里按 UTF-16 长度截，中文场景够用） */
function clipText(text: string, max: number): string {
  if (max <= 0 || text.length <= max) {
    return text
  }
  return text.substring(0, max)
}

function parseTimeMs(text: string): number {
  if (text === '') {
    return 0
  }
  const t: number = new Date(text).getTime()
  return Number.isNaN(t) ? 0 : t
}

function nowIso(ts: number): string {
  return isoLocalOf(ts)
}

/** 本地时间 → 当日分钟数（0–1439） */
function minutesOfDay(ts: number): number {
  const d: Date = new Date(ts)
  return d.getHours() * 60 + d.getMinutes()
}

/** HH:mm → 当日分钟数；非法返回 -1 */
function hhmmToMinutes(v: string): number {
  if (v.length !== 5 || v.charAt(2) !== ':') {
    return -1
  }
  const h: number = parseInt(v.substring(0, 2), 10)
  const m: number = parseInt(v.substring(3, 5), 10)
  if (Number.isNaN(h) || Number.isNaN(m)) {
    return -1
  }
  if (h < 0 || h > 23 || m < 0 || m > 59) {
    return -1
  }
  return h * 60 + m
}

/**
 * 时段判断：schedule 未启用/未配置 = 全天（true）。
 * 支持 start > end 的跨零点区间（如 22:00–06:00 表示 cur>=22:00 或 cur<06:00）。
 */
function isWithinSchedule(cfg: MemoryConfig, ts: number): boolean {
  const schedule: MemorySchedule | null | undefined = cfg.schedule
  if (schedule === undefined || schedule === null || !schedule.enabled) {
    return true
  }
  const start: number = hhmmToMinutes(schedule.start)
  const end: number = hhmmToMinutes(schedule.end)
  if (start < 0 || end < 0 || start === end) {
    return true
  }
  const cur: number = minutesOfDay(ts)
  if (start < end) {
    return cur >= start && cur < end
  }
  return cur >= start || cur < end
}

/**
 * 从桥游标里解析日期：
 * - 原生旧格式 `<dateKey>#<line>`；
 * - Web 契约格式 `f_YYYYMMDDT…`（frameId，来自 L0 帧卡 id）；
 * - 纯 `YYYY-MM-DD`。
 * 解析不出来返回空串（调用方据此跳过清理，绝不误删）。
 */
function cursorDateKey(cursor: string): string {
  if (cursor === '') {
    return ''
  }
  const hashAt: number = cursor.indexOf('#')
  const head: string = hashAt >= 0 ? cursor.substring(0, hashAt) : cursor
  if (head.startsWith('f_')) {
    if (head.length >= 10) {
      const compact: string = head.substring(2, 10)
      if (/^[0-9]{8}$/.test(compact)) {
        const key: string = compact.substring(0, 4) + '-' + compact.substring(4, 6) + '-' + compact.substring(6, 8)
        return isDateKey(key) ? key : ''
      }
    }
    return ''
  }
  return isDateKey(head) ? head : ''
}

// ---------------------------------------------------------------------------
// 事件 / 统计 / 悬浮窗快照推送
// ---------------------------------------------------------------------------

/** 通知 Web（Index 监听 AppStorage 后转 window.__fishMemoryEvent） */
function notifyEvent(type: string, frameId: string, state: string, msg: string): void {
  const event: MemoryEvent = {
    type: type,
    at: Date.now(),
    frameId: frameId,
    state: state,
    msg: msg
  }
  try {
    AppStorage.setOrCreate<string>(K_MEMORY_EVENT, JSON.stringify(event))
  } catch (e) {
    // AppStorage 不可用时静默（不影响采集）
  }
}

/** 推送悬浮窗快照（节流 400ms，避免高频 setOrCreate） */
function pushCapsule(force: boolean): void {
  const now = Date.now()
  if (!force && now - capLastPushAt < 400) {
    return
  }
  capLastPushAt = now
  const snapshot: CapsuleSnapshot = {
    state: capState,
    label: capLabel,
    startedAt: startedAt,
    count: capCount,
    pending: capPending,
    activity: capActivity,
    activityMeta: capActivityMeta,
    recent: capRecent,
    webPending: capWebPending,
    webActivity: capWebActivity,
    webActivityMeta: capWebActivityMeta,
    analyzed: engineMeta.analyzedToday,
    lastErr: lastErr
  }
  try {
    updateCapsuleSnapshot(JSON.stringify(snapshot))
  } catch (e) {
    logWarn('pushCapsule failed ' + errText(e))
  }
}

function setCapsuleState(state: string, label: string): void {
  if (capState === state && capLabel === label) {
    return
  }
  capState = state
  capLabel = label
  pushCapsule(false)
}

/** 错误码 → 悬浮窗上的短标签（胶囊宽度有限，最多约 9 个汉字；详情仍在 expanded 里） */
function capErrorLabel(reason: string): string {
  const r: string = reason.toLowerCase()
  if (r.indexOf('auth') >= 0 || r.indexOf('401') >= 0 || r.indexOf('403') >= 0) {
    return 'Key 需重填'
  }
  if (r.indexOf('404') >= 0) {
    return '接口地址错'
  }
  if (r.indexOf('429') >= 0) {
    return '调用太频繁'
  }
  if (r.indexOf('400') >= 0 || r.indexOf('422') >= 0) {
    return '模型不支持图'
  }
  if (r.indexOf('missing_baseurl') >= 0 || r.indexOf('config') >= 0) {
    return '配置未下发'
  }
  if (r.indexOf('timeout') >= 0 || r.indexOf('socket') >= 0) {
    return '网络超时'
  }
  if (r.indexOf('schema') >= 0) {
    return '返回格式错'
  }
  if (r.indexOf('empty') >= 0) {
    return '模型无返回'
  }
  if (r.indexOf('img_missing') >= 0) {
    return '截图不可用'
  }
  if (r.indexOf('screenshot') >= 0) {
    return '截图无权限'
  }
  if (r.indexOf('continuous') >= 0) {
    return '保活失败'
  }
  return '异常'
}

function setCapError(msg: string): void {
  lastErr = msg
  lastErrAt = nowIso(Date.now())
  engineMeta.lastErr = lastErr
  engineMeta.lastErrAt = lastErrAt
  capState = 'error'
  capLabel = capErrorLabel(msg)
  pushCapsule(true)
  notifyEvent('error', '', 'error', msg)
}

function setCapRecent(title: string, time: string, category: string): void {
  const item: CapsuleRecentItem = { title: title, time: time, category: category }
  capRecent = [item].concat(capRecent)
  if (capRecent.length > 2) {
    capRecent = capRecent.slice(0, 2)
  }
}

/** 统计对象（MemoryNativeStats） */
function buildStats(): MemoryNativeStats {
  let stats: MemoryFileStats = {
    framesToday: 0,
    analyzedToday: 0,
    pendingFrames: 0,
    resultLines: 0,
    frameFiles: 0,
    queueBytes: 0,
    storageBytes: 0
  }
  const ctx = engineCtx
  if (ctx !== undefined) {
    try {
      stats = collectMemoryStats(ctx, dateKeyOf(Date.now()))
    } catch (e) {
      logWarn('collectMemoryStats failed ' + errText(e))
    }
  }
  // 探针字段：引擎未启动时也要能回答「enabled/intervalSec/paused」等，供 Web 判断桥是否可用
  const nowTs: number = Date.now()
  let cfgForStats: MemoryConfig | undefined = engineCfg
  const ctx0: common.Context | undefined = engineCtx
  if (cfgForStats === undefined && ctx0 !== undefined) {
    try {
      cfgForStats = readMemoryConfig(ctx0)
    } catch (e) {
      logWarn('buildStats readMemoryConfig failed ' + errText(e))
    }
  }
  let pausedNow: boolean = false
  let pausedUntilText: string = engineMeta.pauseUntil
  if (pauseUntilMs > 0) {
    pausedNow = pauseUntilMs > nowTs
    pausedUntilText = isoLocalOf(pauseUntilMs)
  } else if (pausedUntilText !== '') {
    pausedNow = parseTimeMs(pausedUntilText) > nowTs
  }
  let queueFiles: number = 0
  if (ctx0 !== undefined) {
    try {
      queueFiles = listResultFileNames(ctx0).length
    } catch (e) {
      logWarn('buildStats listResultFileNames failed ' + errText(e))
    }
  }
  let capVisibleNow: boolean = false
  try {
    capVisibleNow = isCapsuleShowing()
  } catch (e) {
    capVisibleNow = false
  }
  const out: MemoryNativeStats = {
    running: engineRunning,
    taskMode: continuousMode === 'taskKeeping' ? 'keeping' : (continuousMode === 'dataTransfer' ? 'dataTransfer' : 'none'),
    framesToday: engineMeta.framesToday,
    analyzedToday: engineMeta.analyzedToday,
    callsToday: engineMeta.callsToday,
    tokensToday: engineMeta.tokensToday,
    pendingFrames: stats.pendingFrames,
    queueBytes: stats.queueBytes,
    cursor: engineMeta.cursor,
    lastErr: lastErr,
    lastErrAt: lastErrAt,
    capsuleRect: getCapsuleRectText(),
    version: ENGINE_VERSION + ':' + MEMORY_STORE_VERSION,
    storageBytes: stats.storageBytes,
    enabled: cfgForStats !== undefined && cfgForStats.enabled,
    intervalSec: cfgForStats !== undefined ? cfgForStats.intervalSec : 60,
    paused: pausedNow,
    pausedUntil: pausedUntilText,
    queueFiles: queueFiles,
    configVersion: engineMeta.configVersion,
    lastCaptureAt: engineMeta.lastFrameAt,
    lastError: lastErr,
    capsuleVisible: capVisibleNow,
    scheduleSkippedToday: engineMeta.skippedBySchedule,
    continuousRunning: continuousRunning,
    continuousMode: continuousMode,
    cancelReason: cancelReason,
    cancelAt: cancelAt,
    suspendState: engineSuspended,
    suspendReason: suspendReason,
    suspendAt: suspendAt,
    continuousRetryCount: continuousReRegisterCount,
    continuousRetryAt: continuousRetryAt,
    userStopped: userStopped,
    transientTaskActive: transientRequestId >= 0,
    transientQuotaMs: transientQuotaMs,
    capsuleShowFailCount: capsuleShowFailCount,
    screenOffSkips: screenOffSkips
  }
  return out
}

/** 周期推送统计（10s 节流，供悬浮窗/Web 展示） */
function maybePushStats(force: boolean): void {
  const now = Date.now()
  if (!force && now - lastStatsPushAt < 10_000) {
    return
  }
  lastStatsPushAt = now
  try {
    AppStorage.setOrCreate<string>(K_MEMORY_STATS, JSON.stringify(buildStats()))
  } catch (e) {
    // 忽略
  }
}

// ---------------------------------------------------------------------------
// meta.json 持久化 / 跨天归零
// ---------------------------------------------------------------------------

/** 跨天归零（callsToday/tokensToday/framesToday/analyzedToday 按日重置） */
function ensureDayRollover(): void {
  const today: string = dateKeyOf(Date.now())
  if (engineMeta.dayKey === today) {
    return
  }
  engineMeta.dayKey = today
  engineMeta.callsToday = 0
  engineMeta.tokensToday = 0
  engineMeta.framesToday = 0
  engineMeta.analyzedToday = 0
  engineMeta.skippedBySchedule = 0
  schemaFailStreak = 0
  lastStillCardAt = 0
  capCount = 0
  capPending = 0
  logInfo('day rollover ' + today)
}

/** 写 meta（节流：非强制时 5s 一次） */
function persistMeta(force: boolean): void {
  const ctx = engineCtx
  if (ctx === undefined) {
    return
  }
  const now = Date.now()
  if (!force && now - lastMetaWriteAt < 5000) {
    return
  }
  lastMetaWriteAt = now
  engineMeta.lastFrameAt = lastFrameTs
  engineMeta.taskMode = continuousMode === 'taskKeeping' ? 'keeping' : (continuousMode === 'dataTransfer' ? 'dataTransfer' : 'none')
  engineMeta.schemaFailStreak = schemaFailStreak
  try {
    writeMemoryMeta(ctx, engineMeta)
  } catch (e) {
    logWarn('writeMemoryMeta failed ' + errText(e))
  }
}

/** 暂停状态判定；顺带处理暂停到期自动恢复 */
function isPaused(now: number): boolean {
  if (pauseUntilMs <= 0) {
    return false
  }
  if (now < pauseUntilMs) {
    return true
  }
  // 到期自动恢复
  pauseUntilMs = 0
  engineMeta.pauseUntil = ''
  setCapsuleState('recording', '记录中')
  notifyEvent('resume', '', 'recording', '')
  persistMeta(true)
  return false
}

/** 预算是否还有余量 */
function hasBudget(cfg: MemoryConfig): boolean {
  ensureDayRollover()
  if (engineMeta.callsToday >= cfg.budget.dailyCalls) {
    return false
  }
  if (engineMeta.tokensToday >= cfg.budget.dailyTokens) {
    return false
  }
  return true
}

// ---------------------------------------------------------------------------
// 悬浮窗生命周期（窗口本身由 window/FloatCapsule.ets 管理）
// ---------------------------------------------------------------------------

async function ensureCapsule(show: boolean): Promise<void> {
  const ctx = engineCtx
  if (ctx === undefined || !capsuleFeatureEnabled) {
    return
  }
  if (isCapsuleCreated()) {
    capsuleReady = true
    capsuleVisibleNow = isCapsuleShowing()
    return
  }
  try {
    capsuleReady = await createCapsule(ctx, show)
    capsuleVisibleNow = show && capsuleReady
    logInfo('capsule created show=' + show.toString() + ' ok=' + capsuleReady.toString())
  } catch (e) {
    logWarn('createCapsule failed ' + errText(e))
    capsuleReady = false
  }
}

async function showEngineCapsule(): Promise<void> {
  if (!capsuleFeatureEnabled) {
    return
  }
  try {
    await ensureCapsule(true)
  } catch (e) {
    capsuleShowFailCount += 1
    logWarn('ensureCapsule failed ' + errText(e))
    return
  }
  if (capsuleReady && !capsuleVisibleNow) {
    try {
      const ok: boolean = await showCapsule()
      capsuleVisibleNow = ok
      if (!ok) {
        capsuleShowFailCount += 1
        logWarn('showCapsule returned false count=' + capsuleShowFailCount.toString())
      }
    } catch (e2) {
      capsuleShowFailCount += 1
      logWarn('showCapsule failed ' + errText(e2))
    }
  }
}

async function hideEngineCapsule(): Promise<void> {
  if (!capsuleReady || !capsuleVisibleNow) {
    return
  }
  try {
    await hideCapsule()
    capsuleVisibleNow = false
  } catch (e) {
    logWarn('hideCapsule failed ' + errText(e))
  }
}

/** 外部（Index 旧桥 showCapsule 等）显式控制 */
export async function showMemoryCapsule(): Promise<boolean> {
  await showEngineCapsule()
  return capsuleVisibleNow
}

export async function hideMemoryCapsule(): Promise<void> {
  await hideEngineCapsule()
}

export function setMemoryCapsuleEnabled(enabled: boolean): void {
  capsuleFeatureEnabled = enabled
}

// ===========================================================================
// 图像处理：JPEG 编码 / dHash 指纹 / 缩略图 / 原图读回
// ===========================================================================

/** JPEG 编码（packer 用完即释放）；失败返回 undefined（调用方记 err，不伪造帧） */
async function encodeJpeg(pm: image.PixelMap, quality: number): Promise<ArrayBuffer | undefined> {
  const packer: image.ImagePacker = image.createImagePacker()
  try {
    const opts: image.PackingOption = { format: 'image/jpeg', quality: quality }
    const buf: ArrayBuffer = await packer.packToData(pm, opts)
    return buf
  } catch (e) {
    logWarn('encodeJpeg failed ' + errText(e))
    return undefined
  } finally {
    packer.release()
  }
}

/** 缩略图 dataURL（最长边 96 / JPEG 60）：只给帧卡预览，不进模型 */
async function makeThumbDataUrl(pm: image.PixelMap): Promise<string> {
  try {
    const info: image.ImageInfo = pm.getImageInfoSync()
    const w: number = info.size.width
    const h: number = info.size.height
    const longEdge: number = w > h ? w : h
    if (longEdge > THUMB_MAX_EDGE && longEdge > 0) {
      const scale: number = THUMB_MAX_EDGE / longEdge
      await pm.scale(scale, scale)
    }
    const jpg: ArrayBuffer | undefined = await encodeJpeg(pm, THUMB_JPEG_QUALITY)
    if (jpg === undefined) {
      return ''
    }
    const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(jpg))
    return 'data:image/jpeg;base64,' + b64
  } catch (e) {
    logWarn('makeThumb failed ' + errText(e))
    return ''
  }
}

/** 把磁盘上的原图读成 dataURL（pending 帧补分析用；捕获时内存里已有 dataURL 直接用） */
function loadFrameDataUrl(ctx: common.Context, task: AiTask): string {
  const slash: number = task.imgRel.lastIndexOf('/')
  const name: string = slash >= 0 ? task.imgRel.substring(slash + 1) : task.imgRel
  const path: string = joinPath(memoryFramesDir(ctx, task.dateKey), name)
  const buf: ArrayBuffer | undefined = readBytes(path)
  if (buf === undefined || buf.byteLength === 0) {
    return ''
  }
  const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
  return 'data:image/jpeg;base64,' + b64
}

const NIBBLE_HEX: string = '0123456789abcdef'

/**
 * 32×32 灰度网格上的 dHash：最近邻采样出 9×8 网格，逐行比较水平相邻像素，
 * 得到 8×8=64bit（16 个十六进制字符）。32×32 输入网格是 spec §5.2 的口径。
 */
function dHash64Of(gray: number[]): string {
  let hex: string = ''
  let nibble: number = 0
  let bits: number = 0
  for (let row = 0; row < 8; row++) {
    const y: number = Math.floor(row * HASH_GRID / 8)
    for (let col = 0; col < 8; col++) {
      const x1: number = Math.floor(col * HASH_GRID / 9)
      const x2: number = Math.floor((col + 1) * HASH_GRID / 9)
      const a: number = gray[y * HASH_GRID + x1]
      const b: number = gray[y * HASH_GRID + x2]
      const bit: number = b > a ? 1 : 0
      nibble = (nibble << 1) | bit
      bits += 1
      if (bits === 4) {
        hex += NIBBLE_HEX.charAt(nibble)
        nibble = 0
        bits = 0
      }
    }
  }
  return hex
}

/**
 * 计算指纹：入参 PixelMap 会被原地缩放到 32×32（调用方传的是截图 clone，不影响原图）。
 * 读 RGBA_8888 像素 → BT.601 灰度 → 64bit dHash + 全图均值（均值差用于静止判定）。
 */
async function computeSignature(pm: image.PixelMap): Promise<FrameSignature | undefined> {
  try {
    const info: image.ImageInfo = pm.getImageInfoSync()
    const w: number = info.size.width
    const h: number = info.size.height
    if (w <= 0 || h <= 0) {
      return undefined
    }
    await pm.scale(HASH_GRID / w, HASH_GRID / h)
    const byteCount: number = pm.getPixelBytesNumber()
    const need: number = HASH_GRID * HASH_GRID * 4
    if (byteCount < need) {
      return undefined
    }
    const buf: ArrayBuffer = new ArrayBuffer(byteCount)
    await pm.readPixelsToBuffer(buf)
    const px: Uint8Array = new Uint8Array(buf)
    const gray: number[] = []
    let sum: number = 0
    const total: number = HASH_GRID * HASH_GRID
    for (let i = 0; i < total; i++) {
      const o: number = i * 4
      const g: number = (px[o] * 299 + px[o + 1] * 587 + px[o + 2] * 114) / 1000
      gray.push(g)
      sum += g
    }
    const sig: FrameSignature = { hash: dHash64Of(gray), mean: sum / total }
    return sig
  } catch (e) {
    logWarn('computeSignature failed ' + errText(e))
    return undefined
  }
}

/** 两个 hex 指纹的汉明距离（长度不一致视为完全不同） */
function hashDistance(a: string, b: string): number {
  if (a === '' || b === '' || a.length !== b.length) {
    return 64
  }
  let dist: number = 0
  for (let i = 0; i < a.length; i++) {
    const x: number = parseInt(a.charAt(i), 16) ^ parseInt(b.charAt(i), 16)
    dist += (x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1)
  }
  return dist
}

/** 是否发生画面变化：汉明距离 > hashThreshold 或 均值差 ≥ 2.5（spec §5.2） */
function isChanged(sig: FrameSignature): boolean {
  if (lastHash === '') {
    return true
  }
  const cfg: MemoryConfig | undefined = engineCfg
  const limit: number = cfg !== undefined ? cfg.hashThreshold : 6
  const dist: number = hashDistance(lastHash, sig.hash)
  const meanDiff: number = lastMean < 0 ? 99 : Math.abs(sig.mean - lastMean)
  return dist > limit || meanDiff >= MEAN_DIFF_STILL
}

/** 静止帧：累计静止次数 → 自适应降频（连续 4 帧静止间隔 ×2，上限 120s） */
function onStillFrame(sig: FrameSignature): void {
  lastHash = sig.hash
  lastMean = sig.mean
  stillRun += 1
  const cfg: MemoryConfig | undefined = engineCfg
  if (cfg === undefined || !cfg.adaptive) {
    return
  }
  if (stillRun < STILL_RUN_FOR_SLOWDOWN) {
    return
  }
  const level: number = Math.floor(stillRun / STILL_RUN_FOR_SLOWDOWN)
  let target: number = baseIntervalSec
  for (let i = 0; i < level; i++) {
    target = Math.min(SLOWDOWN_MAX_INTERVAL, target * 2)
  }
  if (target > effectiveIntervalSec) {
    effectiveIntervalSec = target
    logInfo('still slowdown -> ' + effectiveIntervalSec.toString() + 's')
  }
}

// ===========================================================================
// 敏感关键词本地扫描（OCR；命中即丢弃原图，只写 skipped 帧卡）
// ===========================================================================

const PAYMENT_HINTS: string[] = ['支付', '付款', '收款', '转账', '银行', '账单', '余额', '密码', '验证码',
  'pay', 'bank', 'wallet', 'password', 'otp']
const HEALTH_HINTS: string[] = ['健康', '病历', '诊断', '处方', '医院', '体检', '药品', '化验', 'health', 'medical']
const CHAT_HINTS: string[] = ['聊天', '私信', '微信', 'qq', 'telegram', 'whatsapp', 'chat', 'message']
const PRIVATE_HINTS: string[] = ['私密', '相册', '日记', '私人', '证件', '身份证', '护照', 'private', 'secret']

function matchAnyKeyword(text: string, arr: string[]): boolean {
  for (let i = 0; i < arr.length; i++) {
    if (text.indexOf(arr[i]) >= 0) {
      return true
    }
  }
  return false
}

/** 关键词 → SensitivityTag（契约枚举 none/chat/payment/health/private） */
function classifySensitive(keyword: string): string {
  const k: string = keyword.toLowerCase()
  if (matchAnyKeyword(k, PAYMENT_HINTS)) {
    return 'payment'
  }
  if (matchAnyKeyword(k, HEALTH_HINTS)) {
    return 'health'
  }
  if (matchAnyKeyword(k, CHAT_HINTS)) {
    return 'chat'
  }
  if (matchAnyKeyword(k, PRIVATE_HINTS)) {
    return 'private'
  }
  return 'private'
}

/**
 * 本地敏感扫描：整屏 OCR 后匹配 Web 下发的 privacy.keywords。
 * 宁可跳过不误记；OCR 失败不阻断采集（由模型侧 sensitivity 兜底）。
 */
async function scanSensitive(pm: image.PixelMap, keywords: string[]): Promise<string> {
  try {
    const visionInfo: textRecognition.VisionInfo = { pixelMap: pm }
    const config: textRecognition.TextRecognitionConfiguration = { isDirectionDetectionSupported: false }
    const res = await textRecognition.recognizeText(visionInfo, config)
    const text: string = res.value ?? ''
    if (text === '') {
      return ''
    }
    const lower: string = text.toLowerCase()
    for (let i = 0; i < keywords.length; i++) {
      const raw: string = keywords[i].trim()
      if (raw.length < 2) {
        continue
      }
      if (lower.indexOf(raw.toLowerCase()) >= 0) {
        logInfo('sensitive keyword hit, frame skipped (len=' + raw.length.toString() + ')')
        return classifySensitive(raw)
      }
    }
    return ''
  } catch (e) {
    logWarn('scanSensitive failed ' + errText(e))
    return ''
  }
}

// ===========================================================================
// AI 调用：OpenAI 兼容 chat/completions（prompt/schema/model/baseURL/apiKey 全来自 config）
// ===========================================================================

interface ChatParsed {
  tokens: number
  content: string
}

/** 解析 chat/completions 响应：usage.total_tokens + choices[0].message.content（兼容数组分段） */
function parseChatResponse(text: string): ChatParsed {
  const empty: ChatParsed = { tokens: 0, content: '' }
  const obj: Object | undefined = parseJsonObject(text)
  const rec: Record<string, Object> | undefined = asRecord(obj)
  if (rec === undefined) {
    return empty
  }
  let tokens: number = 0
  const usage: Record<string, Object> | undefined = asRecord(rec['usage'])
  if (usage !== undefined) {
    tokens = recNum(usage, 'total_tokens', recNum(usage, 'prompt_tokens', 0) + recNum(usage, 'completion_tokens', 0))
  }
  let content: string = ''
  const choices: Object | undefined = rec['choices']
  if (Array.isArray(choices)) {
    const arr: Object[] = choices as Object[]
    if (arr.length > 0) {
      const first: Record<string, Object> | undefined = asRecord(arr[0])
      if (first !== undefined) {
        const msg: Record<string, Object> | undefined = asRecord(first['message'])
        if (msg !== undefined) {
          const c: Object | undefined = msg['content']
          if (typeof c === 'string') {
            content = c as string
          } else if (Array.isArray(c)) {
            const parts: Object[] = c as Object[]
            const buf: string[] = []
            for (let i = 0; i < parts.length; i++) {
              const part: Record<string, Object> | undefined = asRecord(parts[i])
              if (part === undefined) {
                continue
              }
              if (recStr(part, 'type', '') === 'text') {
                buf.push(recStr(part, 'text', ''))
              }
            }
            content = buf.join('')
          }
        }
      }
    }
  }
  const out: ChatParsed = { tokens: tokens, content: content }
  return out
}

/** 从模型文本里抠出 JSON 对象（去 ```json 围栏 + 截取首尾花括号） */
function extractJsonObjectText(content: string): string {
  let text: string = content.trim()
  const fenceStart: number = text.indexOf('```')
  if (fenceStart >= 0) {
    text = text.substring(fenceStart + 3)
    if (text.startsWith('json')) {
      text = text.substring(4)
    }
    const fenceEnd: number = text.indexOf('```')
    if (fenceEnd >= 0) {
      text = text.substring(0, fenceEnd)
    }
    text = text.trim()
  }
  const first: number = text.indexOf('{')
  const last: number = text.lastIndexOf('}')
  if (first >= 0 && last > first) {
    text = text.substring(first, last + 1)
  }
  return text
}

function stringsOfRec(rec: Record<string, Object>, key: string): string[] {
  const out: string[] = []
  const v: Object | undefined = rec[key]
  if (!Array.isArray(v)) {
    return out
  }
  const arr: Object[] = v as Object[]
  for (let i = 0; i < arr.length; i++) {
    if (typeof arr[i] === 'string') {
      out.push(arr[i] as string)
    }
  }
  return out
}

/**
 * schema 校验：必填字段 + FrameJsonSchema 里声明的 type/enum/maxLength + 契约枚举收敛。
 * 任何不满足都返回 ok=false（调用方记 schema_mismatch 并丢弃该次结果，绝不编造帧内容）。
 */
function checkAnalysis(rec: Record<string, Object>, schema: FrameJsonSchema): AnalysisCheck {
  const bad = (err: string): AnalysisCheck => {
    const r: AnalysisCheck = { ok: false, err: err }
    return r
  }
  // 1) 必填字段
  const required: string[] = schema.required
  for (let i = 0; i < required.length; i++) {
    const key: string = required[i]
    const v: Object | undefined = rec[key]
    if (v === undefined || v === null) {
      return bad('missing_' + key)
    }
  }
  // 2) schema.properties 声明的类型/枚举/maxLength（配置即契约）
  const propKeys: string[] = Object.keys(schema.properties)
  for (let i = 0; i < propKeys.length; i++) {
    const key: string = propKeys[i]
    const prop: FrameSchemaProperty = schema.properties[key]
    if (prop === undefined) {
      continue
    }
    const v: Object | undefined = rec[key]
    if (v === undefined || v === null) {
      continue
    }
    if (prop.type === 'string') {
      if (typeof v !== 'string') {
        return bad('type_' + key)
      }
      const s: string = v as string
      if (prop.enumValues !== undefined && prop.enumValues.length > 0 && !stringArrayHas(prop.enumValues, s)) {
        return bad('enum_' + key)
      }
    } else if (prop.type === 'number') {
      if (typeof v !== 'number') {
        return bad('type_' + key)
      }
    } else if (prop.type === 'boolean') {
      if (typeof v !== 'boolean') {
        return bad('type_' + key)
      }
    } else if (prop.type === 'array') {
      if (!Array.isArray(v)) {
        return bad('type_' + key)
      }
    }
  }
  // 3) 契约枚举（memory.ts 的 FrameActivity/WorkCategory/SensitivityTag）
  const activity: string = recStr(rec, 'activity', '')
  if (!stringArrayHas(FRAME_ACTIVITIES, activity)) {
    return bad('enum_activity')
  }
  const category: string = recStr(rec, 'category', '')
  if (!stringArrayHas(FRAME_CATEGORIES, category)) {
    return bad('enum_category')
  }
  const sensitivity: string = recStr(rec, 'sensitivity', 'none')
  if (!stringArrayHas(FRAME_SENSITIVITIES, sensitivity)) {
    return bad('enum_sensitivity')
  }
  // 4) 字段长度/条数按契约收敛（title≤16 detail≤40 entities≤3 confidence 0–1）
  const title: string = clipText(recStr(rec, 'title', ''), 16)
  if (title === '') {
    return bad('empty_title')
  }
  const detail: string = clipText(recStr(rec, 'detail', ''), 40)
  const rawEntities: string[] = stringsOfRec(rec, 'entities')
  const entities: string[] = []
  for (let i = 0; i < rawEntities.length && i < 3; i++) {
    entities.push(clipText(rawEntities[i], 24))
  }
  let confidence: number = recNum(rec, 'confidence', 0)
  if (confidence > 1) {
    confidence = 1
  }
  if (confidence < 0) {
    confidence = 0
  }
  const analysis: FrameAnalysis = {
    activity: activity,
    category: category,
    title: title,
    detail: detail,
    entities: entities,
    sensitivity: sensitivity,
    confidence: confidence
  }
  const ok: AnalysisCheck = { ok: true, err: '', analysis: analysis }
  return ok
}

/**
 * 解析 chat/completions 完整地址。
 * ⚠ 这里必须补 `/chat/completions`：Web 侧下发的 baseURL 是「API 根」（如 https://api.openai.com/v1），
 * 与 app/src/ai/openaiProvider.ts 的 `fetch(`${baseURL}/chat/completions`)` 保持同一约定。
 * 曾经直接 request(baseURL) ⇒ POST 到 /v1 根路径 ⇒ 404，表现为「一直无记录 / 已分析 0」。
 */
function resolveChatUrl(baseURL: string): string {
  let base: string = baseURL.trim()
  while (base.length > 0 && base.charAt(base.length - 1) === '/') {
    base = base.substring(0, base.length - 1)
  }
  if (base.endsWith('/chat/completions')) {
    return base
  }
  return base + '/chat/completions'
}

/**
 * 请求头：Content-Type + Authorization + Web 下发的额外头（JSON）。
 * 额外头用于 opencode 网关的 x-opencode-session（缺失会被网关 400 拒绝）。
 */
function buildRequestHeaders(cfg: MemoryConfig): Record<string, string> {
  const header: Record<string, string> = { 'Content-Type': 'application/json' }
  const extra: string = cfg.ai.headers === undefined ? '' : cfg.ai.headers
  if (extra !== '') {
    try {
      const parsed: Object | undefined = parseJsonObject(extra)
      const rec: Record<string, Object> | undefined = asRecord(parsed)
      if (rec !== undefined) {
        const keys: string[] = Object.keys(rec)
        for (let i = 0; i < keys.length; i++) {
          const key: string = keys[i]
          const val: Object = rec[key]
          if (typeof val === 'string') {
            header[key] = val as string
          }
        }
      }
    } catch (e) {
      logWarn('parse ai.headers failed ' + errText(e))
    }
  }
  if (cfg.ai.apiKey !== '') {
    header['Authorization'] = 'Bearer ' + cfg.ai.apiKey
  }
  return header
}

/** 单次模型调用（不含重试）：任何 HTTP 2xx 都计入预算；网络异常/超时不占预算 */
async function callModelOnce(cfg: MemoryConfig, dataUrl: string): Promise<AiOutcome> {
  const request: http.HttpRequest = http.createHttp()
  try {
    // 手工拼 JSON：prompt 可能含引号/换行，用 JSON.stringify 转义；图片 dataURL 直接内联
    const body: string = '{"model":' + JSON.stringify(cfg.ai.model) +
      ',"temperature":' + cfg.ai.temperature.toString() +
      ',"max_tokens":' + cfg.ai.maxTokens.toString() +
      ',"messages":[{"role":"user","content":[{"type":"text","text":' + JSON.stringify(cfg.ai.prompts.frame) +
      '},{"type":"image_url","image_url":{"url":' + JSON.stringify(dataUrl) + '}}]}]}'
    const options: http.HttpRequestOptions = {
      method: http.RequestMethod.POST,
      header: buildRequestHeaders(cfg),
      extraData: body,
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: CONNECT_TIMEOUT_MS,
      readTimeout: READ_TIMEOUT_MS,
      usingCache: false
    }
    const resp: http.HttpResponse = await request.request(resolveChatUrl(cfg.ai.baseURL), options)
    const code: number = resp.responseCode as number
    let text: string = ''
    if (typeof resp.result === 'string') {
      text = resp.result as string
    }
    const out: AiOutcome = { kind: 'http', httpCode: code, tokens: 0, err: '' }
    if (code === 401 || code === 403) {
      out.kind = 'auth'
      out.err = 'auth_' + code.toString()
      return out
    }
    if (code < 200 || code >= 300) {
      out.kind = 'http'
      out.err = 'http_' + code.toString()
      return out
    }
    // HTTP 成功即计入预算（即使内容不合 schema）
    const parsed: ChatParsed = parseChatResponse(text)
    out.tokens = parsed.tokens
    engineMeta.callsToday += 1
    engineMeta.tokensToday += parsed.tokens
    if (parsed.content === '') {
      out.kind = 'empty'
      out.err = 'empty_content'
      return out
    }
    const jsonText: string = extractJsonObjectText(parsed.content)
    if (jsonText === '') {
      out.kind = 'badjson'
      out.err = 'no_json'
      return out
    }
    const parsedObj: Object | undefined = parseJsonObject(jsonText)
    const rec: Record<string, Object> | undefined = asRecord(parsedObj)
    if (rec === undefined) {
      out.kind = 'badjson'
      out.err = 'json_parse_failed'
      return out
    }
    const check: AnalysisCheck = checkAnalysis(rec, cfg.ai.schema.frame)
    if (!check.ok || check.analysis === undefined) {
      out.kind = 'schema'
      out.err = check.err
      return out
    }
    out.kind = 'ok'
    out.analysis = check.analysis
    return out
  } catch (e) {
    const out: AiOutcome = { kind: 'network', httpCode: -1, tokens: 0, err: errText(e) }
    return out
  } finally {
    request.destroy()
  }
}

/** 网络层重试（2s / 6s，最多再试 2 次）；非网络类结果立即返回 */
async function callModelWithRetry(cfg: MemoryConfig, dataUrl: string): Promise<AiOutcome> {
  let attempt: number = 0
  let last: AiOutcome = { kind: 'network', httpCode: -1, tokens: 0, err: 'not_started' }
  while (attempt <= AI_NETWORK_RETRIES) {
    last = await callModelOnce(cfg, dataUrl)
    if (last.kind !== 'network') {
      return last
    }
    if (attempt < AI_NETWORK_RETRIES) {
      const idx: number = Math.min(attempt, AI_RETRY_DELAYS.length - 1)
      const delay: number = AI_RETRY_DELAYS[idx]
      logWarn('model network retry ' + (attempt + 1).toString() + ' in ' + delay.toString() + 'ms')
      await sleep(delay)
    }
    attempt += 1
  }
  return last
}

// ===========================================================================
// 帧卡构造 / AI 队列 / 分析收尾
// ===========================================================================

function hhmmOf(ts: number): string {
  const d: Date = new Date(ts)
  const h: number = d.getHours()
  const m: number = d.getMinutes()
  const hs: string = h < 10 ? '0' + h.toString() : h.toString()
  const ms: string = m < 10 ? '0' + m.toString() : m.toString()
  return hs + ':' + ms
}

function buildFrameCard(task: AiTask, state: string, skipReason: string | null, err: string | null): L0Frame {
  const card: L0Frame = {
    id: task.frameId,
    ts: task.iso,
    kind: task.kind,
    hash: task.hash,
    app: '',
    appSource: 'none',
    title: '',
    intervalSec: task.intervalSec,
    state: state,
    skipReason: skipReason,
    err: err
  }
  if (task.imgRel !== '') {
    card.img = task.imgRel
  }
  if (task.thumb !== '') {
    card.thumb = task.thumb
  }
  return card
}

function finalizeAnalyzed(ctx: common.Context, cfg: MemoryConfig, task: AiTask, analysis: FrameAnalysis,
  tokens: number, latency: number): void {
  const model: FrameModelMeta = { name: cfg.ai.model, ms: latency, tokens: tokens, promptVer: cfg.version }
  const finalCard: L0Frame = buildFrameCard(task, 'analyzed', null, null)
  finalCard.frame = analysis
  finalCard.model = model
  appendL0Frame(ctx, finalCard)
  const record: MemoryResultRecord = {
    frameId: task.frameId,
    ts: task.iso,
    analysis: analysis,
    model: model,
    latency: latency,
    state: 'analyzed'
  }
  appendMemoryResult(ctx, record)
  engineMeta.analyzedToday += 1
  capPending = Math.max(0, capPending - 1)
  capActivity = analysis.title
  capActivityMeta = hhmmOf(task.tsMs) + ' · ' + analysis.category
  setCapRecent(analysis.title, hhmmOf(task.tsMs), analysis.category)
  setCapsuleState('recording', '记录中')
  notifyEvent('analyzed', task.frameId, 'analyzed', analysis.activity)
  pushCapsule(true)
  maybePushStats(true)
  persistMeta(false)
}

function finalizeFailed(ctx: common.Context, cfg: MemoryConfig, task: AiTask, reason: string,
  tokens: number, latency: number): void {
  const model: FrameModelMeta = { name: cfg.ai.model, ms: latency, tokens: tokens, promptVer: cfg.version }
  const card: L0Frame = buildFrameCard(task, 'failed', null, reason)
  card.model = model
  appendL0Frame(ctx, card)
  const record: MemoryResultRecord = {
    frameId: task.frameId,
    ts: task.iso,
    analysis: null,
    model: model,
    latency: latency,
    state: 'failed'
  }
  appendMemoryResult(ctx, record)
  capPending = Math.max(0, capPending - 1)
  lastErr = reason
  lastErrAt = nowIso(Date.now())
  engineMeta.lastErr = lastErr
  engineMeta.lastErrAt = lastErrAt
  notifyEvent('failed', task.frameId, 'failed', reason)
  if (reason.indexOf('auth') === 0 || reason.indexOf('model') === 0 || reason.indexOf('http_') === 0) {
    // 认证 / 模型 / HTTP 状态码错误都属配置级问题：必须让悬浮窗显示「异常」，
    // 否则会一直停在「记录中 + 暂无记录」，用户看不出是调用失败（真机 404 事故的教训）。
    setCapError(reason)
  } else {
    setCapsuleState('recording', '记录中')
  }
  pushCapsule(true)
  persistMeta(true)
}

/** 分析单个任务：预算检查 → 内容层重试 1 次 → 成功/失败收尾（网络失败保留 pending） */
async function analyzeTask(task: AiTask): Promise<void> {
  const ctx: common.Context | undefined = engineCtx
  const cfg: MemoryConfig | undefined = engineCfg
  if (ctx === undefined || cfg === undefined) {
    return
  }
  ensureDayRollover()
  if (isPaused(Date.now())) {
    notifyEvent('pending', task.frameId, 'pending', 'paused')
    return
  }
  if (!hasBudget(cfg)) {
    capPending += 1
    setCapsuleState('pending', '待确认')
    notifyEvent('budget', task.frameId, 'pending', 'daily_budget_exceeded')
    pushCapsule(true)
    persistMeta(false)
    return
  }
  setCapsuleState('analyzing', '分析中')
  let dataUrl: string = task.dataUrl
  if (dataUrl === '') {
    dataUrl = loadFrameDataUrl(ctx, task)
  }
  if (dataUrl === '') {
    finalizeFailed(ctx, cfg, task, 'img_missing', 0, 0)
    return
  }
  let contentAttempt: number = 0
  while (contentAttempt <= AI_CONTENT_RETRIES) {
    const startAt: number = Date.now()
    const outcome: AiOutcome = await callModelWithRetry(cfg, dataUrl)
    const latency: number = Date.now() - startAt
    if (outcome.kind === 'ok' && outcome.analysis !== undefined) {
      schemaFailStreak = 0
      finalizeAnalyzed(ctx, cfg, task, outcome.analysis, outcome.tokens, latency)
      return
    }
    if (outcome.kind === 'auth') {
      finalizeFailed(ctx, cfg, task, outcome.err, outcome.tokens, latency)
      return
    }
    if (outcome.kind === 'network') {
      // 离线：保留 pending 帧卡（有图未分析），联网后由 pending 扫描补析，不写 failed
      capPending += 1
      lastErr = 'offline:' + outcome.err
      lastErrAt = nowIso(Date.now())
      notifyEvent('pending', task.frameId, 'pending', lastErr)
      setCapsuleState('pending', '待确认')
      pushCapsule(true)
      persistMeta(true)
      return
    }
    if (outcome.kind === 'http') {
      finalizeFailed(ctx, cfg, task, outcome.err, outcome.tokens, latency)
      return
    }
    // schema / badjson / empty：内容层重试 1 次
    contentAttempt += 1
    logWarn('model content retry ' + contentAttempt.toString() + ' err=' + outcome.err)
  }
  schemaFailStreak += 1
  if (schemaFailStreak >= SCHEMA_FAIL_LIMIT) {
    setCapError('model_unavailable')
    notifyEvent('model_unavailable', '', 'error', 'schema_mismatch_x' + schemaFailStreak.toString())
  } else {
    notifyEvent('schema_mismatch', task.frameId, 'failed', 'schema_mismatch')
  }
  finalizeFailed(ctx, cfg, task, 'schema_mismatch', 0, 0)
}

/** AI 串行 worker：一次只跑一个请求（避免并发打爆额度/内存） */
async function aiWorkerLoop(): Promise<void> {
  if (aiRunning) {
    return
  }
  aiRunning = true
  try {
    while (engineRunning) {
      const task: AiTask | undefined = aiQueue.shift()
      if (task === undefined) {
        break
      }
      await analyzeTask(task)
    }
  } catch (e) {
    logWarn('aiWorkerLoop failed ' + errText(e))
  } finally {
    aiRunning = false
  }
}

/** pending 补分析：从 l0 帧卡里捞有图未分析的帧，重建任务入队（限 24h 内） */
function scanPendingFrames(): void {
  const ctx: common.Context | undefined = engineCtx
  const cfg: MemoryConfig | undefined = engineCfg
  if (ctx === undefined || cfg === undefined || aiRunning || aiQueue.length >= AI_QUEUE_LIMIT) {
    return
  }
  const dateKey: string = dateKeyOf(Date.now())
  let frames: L0Frame[] = []
  try {
    frames = readPendingFrames(ctx, dateKey)
  } catch (e) {
    logWarn('readPendingFrames failed ' + errText(e))
    return
  }
  if (frames.length === 0) {
    return
  }
  const queued: string[] = []
  for (let i = 0; i < aiQueue.length; i++) {
    queued.push(aiQueue[i].frameId)
  }
  const now: number = Date.now()
  let added: number = 0
  for (let i = 0; i < frames.length && added < PENDING_SCAN_LIMIT; i++) {
    const frame: L0Frame = frames[i]
    if (frame.id === '' || stringArrayHas(queued, frame.id)) {
      continue
    }
    const tsMs: number = parseTimeMs(frame.ts)
    if (tsMs <= 0 || now - tsMs > PENDING_MAX_AGE_MS) {
      continue
    }
    if (frame.img === undefined || frame.img === '') {
      continue
    }
    const task: AiTask = {
      frameId: frame.id,
      tsMs: tsMs,
      iso: frame.ts,
      kind: frame.kind,
      hash: frame.hash,
      intervalSec: frame.intervalSec,
      dateKey: dateKey,
      imgRel: frame.img,
      thumb: frame.thumb ?? '',
      dataUrl: '',
      fromPending: true
    }
    aiQueue.push(task)
    added += 1
  }
  if (added > 0) {
    logInfo('pending scan queued ' + added.toString())
    void aiWorkerLoop()
  }
}

// ===========================================================================
// 采集循环（captureOnce / 调度 / 周期维护）
// ===========================================================================

/** 屏幕是否处于关闭/息屏状态（拿不到状态时按「亮屏」处理，绝不因此丢采集） */
function isScreenOffNow(): boolean {
  try {
    const d = display.getDefaultDisplaySync()
    return d.state === display.DisplayState.STATE_OFF
  } catch (e) {
    return false
  }
}

/** 单拍：截图 → 缩放 → 指纹 → (静止|敏感跳过|变化帧) → 落盘入队 */
async function captureOnce(isWake: boolean): Promise<void> {
  const ctx: common.Context | undefined = engineCtx
  const cfg: MemoryConfig | undefined = engineCfg
  if (ctx === undefined || cfg === undefined || captureBusy) {
    return
  }
  captureBusy = true
  const ts: number = Date.now()
  // 锁屏/息屏：截到的是锁屏或无意义画面，跳过这一拍（省电/省写 IO/避免模型误判）
  if (isScreenOffNow()) {
    screenOffSkips += 1
    setCapsuleState('paused', '屏幕已关闭')
    captureBusy = false
    return
  }
  // 从「屏幕已关闭」恢复：开始新一拍前把状态改回记录中，避免胶囊长期停在灰态
  if (capState === 'paused' && capLabel === '屏幕已关闭') {
    setCapsuleState('recording', '记录中')
  }
  // 系统判定「未执行相应业务」而挂起时暂停采集，等 Active 回调再恢复
  if (engineSuspended) {
    captureBusy = false
    return
  }
  let pm: image.PixelMap | undefined = undefined
  let hashPm: image.PixelMap | undefined = undefined
  try {
    // 1) 全屏截图（screenshot.capture 只支持整屏；displayId=0 主屏）
    const capOpt: screenshot.CaptureOption = { displayId: 0 }
    pm = await screenshot.capture(capOpt)
    if (pm === undefined) {
      setCapError('capture_null')
      return
    }
    const info: image.ImageInfo = pm.getImageInfoSync()
    const w: number = info.size.width
    const h: number = info.size.height
    if (w <= 0 || h <= 0) {
      setCapError('capture_bad_size')
      return
    }
    // 2) 原地缩到最长边 1280（JPEG/缩略图/OCR 共用，避免二次编码）
    const longEdge: number = w > h ? w : h
    if (longEdge > CAPTURE_MAX_EDGE) {
      const scale: number = CAPTURE_MAX_EDGE / longEdge
      await pm.scale(scale, scale)
    }
    // 3) 指纹：clone 后缩放，避免破坏原图分辨率
    hashPm = await pm.clone()
    const sig: FrameSignature | undefined = await computeSignature(hashPm)
    if (sig === undefined) {
      setCapError('hash_failed')
      return
    }
    const changed: boolean = isChanged(sig) || isWake
    const dateKey: string = dateKeyOf(ts)
    const timeKey: string = timeKeyOf(ts)
    const frameId: string = frameIdOf(ts)
    // 4) 静止帧：不调模型；到 stillEverySec 才落一张占位帧卡（不存原图）
    if (!changed) {
      onStillFrame(sig)
      const stillDue: boolean = lastStillCardAt <= 0 || (ts - lastStillCardAt >= cfg.stillEverySec * 1000)
      if (stillDue) {
        const thumb: string = await makeThumbDataUrl(pm)
        lastStillCardAt = ts
        lastFrameTs = ts
        const stillCard: L0Frame = {
          id: frameId,
          ts: isoLocalOf(ts),
          kind: 'still',
          hash: sig.hash,
          app: '',
          appSource: 'none',
          title: '',
          intervalSec: effectiveIntervalSec,
          state: 'analyzed',
          skipReason: null,
          err: null
        }
        if (thumb !== '') {
          stillCard.thumb = thumb
        }
        appendL0Frame(ctx, stillCard)
        engineMeta.framesToday += 1
        capCount = engineMeta.framesToday
        notifyEvent('still', frameId, 'analyzed', '')
        persistMeta(false)
        maybePushStats(false)
      }
      return
    }
    // 5) 变化 / 唤醒边界帧：重置自适应降频
    stillRun = 0
    effectiveIntervalSec = baseIntervalSec
    // 6) 本地敏感扫描（仅变化帧，降开销；命中即丢弃原图）
    let sensitive: string = ''
    if (cfg.privacy.sensitiveDefault && cfg.privacy.keywords.length > 0) {
      sensitive = await scanSensitive(pm, cfg.privacy.keywords)
    }
    if (sensitive !== '') {
      lastHash = sig.hash
      lastMean = sig.mean
      lastFrameTs = ts
      const skippedCard: L0Frame = {
        id: frameId,
        ts: isoLocalOf(ts),
        kind: 'change',
        hash: sig.hash,
        app: '',
        appSource: 'none',
        title: '',
        intervalSec: effectiveIntervalSec,
        state: 'skipped',
        skipReason: sensitive,
        err: null
      }
      appendL0Frame(ctx, skippedCard)
      engineMeta.framesToday += 1
      capCount = engineMeta.framesToday
      notifyEvent('skipped', frameId, 'skipped', sensitive)
      pushCapsule(true)
      persistMeta(true)
      maybePushStats(false)
      return
    }
    const kind: string = isWake ? 'boundary' : 'change'
    // 7) 单次 JPEG 编码（1280 / q82），随后生成缩略图（顺序固定：缩略图会原地缩放）
    const jpg: ArrayBuffer | undefined = await encodeJpeg(pm, FRAME_JPEG_QUALITY)
    if (jpg === undefined) {
      setCapError('encode_failed')
      return
    }
    const thumb: string = await makeThumbDataUrl(pm)
    const dataUrl: string = 'data:image/jpeg;base64,' + new util.Base64Helper().encodeToStringSync(new Uint8Array(jpg))
    // 8) 落原图 frames/<dateKey>/<HHmmss>.jpg
    const framesDir: string = memoryFramesDir(ctx, dateKey)
    if (!ensureDir(framesDir)) {
      setCapError('mkdir_failed')
      return
    }
    const imgName: string = timeKey + '.jpg'
    if (!writeBytesSync(joinPath(framesDir, imgName), jpg)) {
      setCapError('write_frame_failed')
      return
    }
    const imgRel: string = frameRelPath(dateKey, timeKey)
    lastHash = sig.hash
    lastMean = sig.mean
    lastFrameTs = ts
    // 9) 先落 pending 帧卡（有图未分析），分析完成后追加 analyzed/failed 同 id 卡
    const pendingCard: L0Frame = {
      id: frameId,
      ts: isoLocalOf(ts),
      kind: kind,
      hash: sig.hash,
      app: '',
      appSource: 'none',
      title: '',
      intervalSec: effectiveIntervalSec,
      state: 'pending',
      skipReason: null,
      err: null
    }
    pendingCard.img = imgRel
    if (thumb !== '') {
      pendingCard.thumb = thumb
    }
    appendL0Frame(ctx, pendingCard)
    engineMeta.framesToday += 1
    capCount = engineMeta.framesToday
    // 10) 预算/队列上限：保留 pending，等联网/次日补析
    if (!hasBudget(cfg)) {
      capPending += 1
      setCapsuleState('pending', '待确认')
      notifyEvent('budget', frameId, 'pending', 'daily_budget_exceeded')
      pushCapsule(true)
      persistMeta(true)
      return
    }
    if (aiQueue.length >= AI_QUEUE_LIMIT) {
      capPending += 1
      setCapsuleState('pending', '待确认')
      notifyEvent('queue_full', frameId, 'pending', 'ai_queue_full')
      persistMeta(false)
      return
    }
    const task: AiTask = {
      frameId: frameId,
      tsMs: ts,
      iso: isoLocalOf(ts),
      kind: kind,
      hash: sig.hash,
      intervalSec: effectiveIntervalSec,
      dateKey: dateKey,
      imgRel: imgRel,
      thumb: thumb,
      dataUrl: dataUrl,
      fromPending: false
    }
    aiQueue.push(task)
    void aiWorkerLoop()
    notifyEvent('frame', frameId, 'pending', kind)
    pushCapsule(false)
    persistMeta(false)
    maybePushStats(false)
  } catch (e) {
    const err = e as BusinessError
    const code: number = err.code ?? -1
    const msg: string = err.message ?? String(e)
    lastErr = code.toString() + ':' + msg
    lastErrAt = nowIso(Date.now())
    engineMeta.lastErr = lastErr
    engineMeta.lastErrAt = lastErrAt
    notifyEvent('capture_error', '', 'error', lastErr)
    // 201 权限 / 401 参数 / 801 不支持：明确异常态，等用户处理；其余（1400003 等瞬时故障）下拍自然重试
    if (code === 201 || code === 401 || code === 801) {
      setCapError('screenshot_' + code.toString())
    } else if (code === 1400003) {
      // 显示管理服务瞬时异常（熄屏/休眠/合成抖动）：只计数，不污染错误态
      screenOffSkips += 1
      logWarn('capture screen unavailable ' + lastErr)
    } else {
      logWarn('capture failed (transient) ' + lastErr)
    }
    persistMeta(false)
  } finally {
    if (hashPm !== undefined) {
      try {
        hashPm.release()
      } catch (e2) {
        // 忽略释放失败
      }
    }
    if (pm !== undefined) {
      try {
        pm.release()
      } catch (e3) {
        // 忽略释放失败
      }
    }
    captureBusy = false
  }
}

/** 定时器封装：先清旧 timer，engineRunning=false 时不排下一拍 */
function scheduleNext(delayMs: number): void {
  if (captureTimer !== undefined) {
    clearTimeout(captureTimer)
    captureTimer = undefined
  }
  if (!engineRunning) {
    return
  }
  const wait: number = Math.max(500, delayMs)
  captureTimer = setTimeout(() => {
    captureTimer = undefined
    void runTick('timer')
  }, wait) as number
}

/** 标记唤醒并重置自适应（去重 5s）；返回是否新标记 */
function markWake(reason: string): boolean {
  const now: number = Date.now()
  if (now - engineMeta.lastWakeAt < 5000) {
    return false
  }
  engineMeta.lastWakeAt = now
  engineMeta.wakeCount += 1
  effectiveIntervalSec = baseIntervalSec
  stillRun = 0
  lastHash = ''
  lastMean = -1
  lastStillCardAt = 0
  logInfo('wake detected: ' + reason)
  notifyEvent('wake', '', 'recording', reason)
  persistMeta(false)
  return true
}

/** 外部唤醒（前台切回 / 长时任务恢复 / watchdog 迟到）：置标记并立刻补一拍 */
function onWakeDetected(reason: string): void {
  if (!markWake(reason)) {
    return
  }
  pendingWake = true
  if (engineRunning) {
    scheduleNext(800)
  }
}

/** 周期维护：清理 + 存储超限降级（spec §9 / §12） */
function runPeriodicCleanup(): void {
  const ctx: common.Context | undefined = engineCtx
  if (ctx === undefined) {
    return
  }
  const cfg: MemoryConfig | undefined = engineCfg
  const keepFramesDays: number = cfg === undefined ? 1 : cfg.keepFramesDays
  const now: number = Date.now()
  try {
    cleanupFrames(ctx, now, keepFramesDays)
    cleanupL0(ctx, now)
    cleanupQueue(ctx, engineMeta.cursor, now)
  } catch (e) {
    logWarn('cleanup failed ' + errText(e))
  }
  try {
    let stats: MemoryFileStats = collectMemoryStats(ctx, dateKeyOf(now))
    if (stats.storageBytes > STORAGE_LIMIT_BYTES) {
      logWarn('storage over limit bytes=' + stats.storageBytes.toString())
      clearThumbPayloads(ctx)
      stats = collectMemoryStats(ctx, dateKeyOf(now))
      if (stats.storageBytes > STORAGE_LIMIT_BYTES) {
        clearAllFrameImages(ctx)
        pauseUntilMs = now + 60 * 60 * 1000
        engineMeta.pauseUntil = isoLocalOf(pauseUntilMs)
        setCapsuleState('paused', '存储已满')
        notifyEvent('storage_full', '', 'error', 'storage_over_limit')
        persistMeta(true)
      }
    }
  } catch (e2) {
    logWarn('storage check failed ' + errText(e2))
  }
  persistMeta(true)
}

/** 主循环一拍：暂停检查 → 截图 → 周期维护 → 排下一拍 */
async function runTick(reason: string): Promise<void> {
  if (!engineRunning) {
    return
  }
  const cfg: MemoryConfig | undefined = engineCfg
  const ctx: common.Context | undefined = engineCtx
  if (cfg === undefined || ctx === undefined) {
    scheduleNext(60_000)
    return
  }
  if (captureBusy) {
    scheduleNext(2000)
    return
  }
  ensureDayRollover()
  const now: number = Date.now()
  const gap: number = lastTickAt > 0 ? now - lastTickAt : 0
  let isWake: boolean = pendingWake
  pendingWake = false
  // tick 迟到 > 3×interval ⇒ 系统休眠/后台调度延迟，视为唤醒，立即补一拍 boundary
  if (gap > WAKE_GAP_FACTOR * effectiveIntervalSec * 1000 && gap > 0) {
    if (markWake('tick_gap_' + gap.toString())) {
      isWake = true
    }
  }
  capCount = engineMeta.framesToday
  if (isPaused(now)) {
    setCapsuleState('paused', '已暂停')
    maybePushStats(false)
    persistMeta(false)
    scheduleNext(effectiveIntervalSec * 1000)
    return
  }
  // 时段限制：区间外跳过这一拍（不截图、不消耗调用、不写帧、不报错），只累计跳过次数
  if (!isWithinSchedule(cfg, now)) {
    if (capState !== 'paused') {
      setCapsuleState('paused', '时段外')
    }
    engineMeta.skippedBySchedule += 1
    if (now - lastSchedulePersistAt >= 60_000) {
      lastSchedulePersistAt = now
      persistMeta(false)
      maybePushStats(false)
    }
    scheduleNext(effectiveIntervalSec * 1000)
    return
  }
  setCapsuleState('recording', '记录中')
  await captureOnce(isWake)
  if (now - lastCleanupAt >= CLEANUP_INTERVAL_MS) {
    lastCleanupAt = now
    runPeriodicCleanup()
  }
  if (now - lastPendingScanAt >= PENDING_SCAN_MS) {
    lastPendingScanAt = now
    scanPendingFrames()
  }
  maybePushStats(false)
  scheduleNext(effectiveIntervalSec * 1000)
}

// ===========================================================================
// 长时任务（TASK_KEEPING 免 ACL；失败降级 DATA_TRANSFER + 8 分钟续签）
// ===========================================================================

function bindEngineContinuousListeners(): void {
  if (continuousBound) {
    return
  }
  continuousBound = true
  try {
    backgroundTaskManager.on('continuousTaskCancel', (info: backgroundTaskManager.ContinuousTaskCancelInfo) => {
      cancelReason = 'reason=' + info.reason.toString() + ' id=' + info.id.toString()
      cancelAt = Date.now()
      logWarn('continuousTaskCancel ' + cancelReason)
      if (cancelAt - continuousStopAt < 2000) {
        return
      }
      continuousRunning = false
      continuousMode = ''
      continuousStartedAt = 0
      if (info.reason === backgroundTaskManager.ContinuousTaskCancelReason.USER_CANCEL ||
        info.reason === backgroundTaskManager.ContinuousTaskCancelReason.USER_CANCEL_REMOVE_NOTIFICATION) {
        // 用户主动取消（含划掉通知）：语义是「别再记录」，不自动拉起，等用户显式恢复
        userStopped = true
        continuousUserCancelled = true
        continuousRetryAt = 0
        setCapsuleState('paused', '已暂停')
        notifyEvent('task_cancelled', '', 'paused', 'user')
        persistMeta(true)
        return
      }
      // 系统回收：按次数长退避重申请（官方违规边界：取消后不得立即再次申请）
      if (!continuousUserCancelled && engineRunning) {
        scheduleContinuousRetry('system_cancel_' + info.reason.toString())
      }
    })
    backgroundTaskManager.on('continuousTaskSuspend', (info: backgroundTaskManager.ContinuousTaskSuspendInfo) => {
      suspendReason = 'id=' + info.continuousTaskId.toString() + ' state=' + info.suspendState.toString() +
        ' reason=' + info.suspendReason.toString()
      suspendAt = Date.now()
      logWarn('continuousTaskSuspend ' + suspendReason)
      // 系统判定「未执行相应业务」：先暂停采集，等 Active 回调再恢复，避免继续消耗配额/写入
      if (info.suspendState) {
        engineSuspended = true
        setCapsuleState('paused', '系统暂停中')
      } else {
        engineSuspended = false
        setCapsuleState('recording', '记录中')
      }
      notifyEvent('task_suspend', '', 'paused', suspendReason)
    })
    backgroundTaskManager.on('continuousTaskActive', (info: backgroundTaskManager.ContinuousTaskActiveInfo) => {
      logInfo('continuousTaskActive id=' + info.id.toString())
      engineSuspended = false
      suspendReason = ''
      setCapsuleState('recording', '记录中')
      onWakeDetected('continuous_active')
    })
  } catch (e) {
    logWarn('bindEngineContinuousListeners failed ' + errText(e))
  }
}

async function tryStartEngineContinuous(mode: string): Promise<boolean> {
  const ctx: common.Context | undefined = engineCtx
  if (ctx === undefined) {
    return false
  }
  try {
    const wantAgentInfo: wantAgent.WantAgentInfo = {
      wants: [{ bundleName: ctx.applicationInfo.name, abilityName: 'EntryAbility' }],
      actionType: wantAgent.OperationType.START_ABILITY,
      requestCode: 0,
      wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
    }
    const wa: WantAgent = await wantAgent.getWantAgent(wantAgentInfo)
    const bgMode: backgroundTaskManager.BackgroundMode = mode === 'taskKeeping'
      ? backgroundTaskManager.BackgroundMode.TASK_KEEPING
      : backgroundTaskManager.BackgroundMode.DATA_TRANSFER
    await backgroundTaskManager.startBackgroundRunning(ctx, bgMode, wa)
    return true
  } catch (e) {
    logWarn('startBackgroundRunning(' + mode + ') failed ' + errText(e))
    return false
  }
}

/** 申请长时任务：2in1 只用 TASK_KEEPING（免 ACL/无进度约束）；其它设备按 keeping→dataTransfer 降级 */
async function ensureContinuousTask(): Promise<void> {
  const ctx: common.Context | undefined = engineCtx
  if (ctx === undefined || !engineRunning || continuousUserCancelled || userStopped) {
    return
  }
  bindEngineContinuousListeners()
  if (continuousRunning || continuousStarting) {
    return
  }
  continuousStarting = true
  try {
    // 先停掉可能残留的旧任务（旧自动记录链路/上次进程），避免 start 冲突
    try {
      await backgroundTaskManager.stopBackgroundRunning(ctx)
    } catch (e) {
      // 没有正在运行的任务时会报错，忽略
    }
    // 2in1 上 TASK_KEEPING 有官方免 ACL 保障，不再尝试 dataTransfer（截屏+AI 不属于数据传输业务）
    const is2in1: boolean = deviceInfo.deviceType === '2in1'
    const modes: string[] = is2in1 ? ['taskKeeping'] : ['taskKeeping', 'dataTransfer']
    for (let i = 0; i < modes.length; i++) {
      const ok: boolean = await tryStartEngineContinuous(modes[i])
      if (ok) {
        continuousRunning = true
        continuousMode = modes[i]
        continuousStartedAt = Date.now()
        continuousRetryAt = 0
        continuousReRegisterCount = 0
        userStopped = false
        engineSuspended = false
        lastRenewAt = Date.now()
        setCapsuleState('recording', '记录中')
        notifyEvent('task_started', '', 'recording', modes[i])
        persistMeta(true)
        ensureWatchdog()
        logInfo('continuous task mode=' + modes[i])
        return
      }
    }
    continuousRunning = false
    continuousMode = ''
    scheduleContinuousRetry('start_failed')
  } finally {
    continuousStarting = false
  }
}

/** 系统取消/申请失败后的退避重试：60s×次数，上限 10 分钟；超过上限停止并报错 */
function scheduleContinuousRetry(reason: string): void {
  continuousReRegisterCount += 1
  if (continuousReRegisterCount > CONTINUOUS_RETRY_LIMIT) {
    continuousRetryAt = 0
    setCapError('continuous_retry_exhausted')
    notifyEvent('task_failed', '', 'error', 'retry_exhausted:' + reason)
    persistMeta(true)
    logWarn('continuous retry exhausted (' + reason + ')')
    return
  }
  const delay: number = Math.min(CONTINUOUS_RETRY_MAX_MS, CONTINUOUS_RETRY_BASE_MS * continuousReRegisterCount)
  continuousRetryAt = Date.now() + delay
  logWarn('continuous task retry #' + continuousReRegisterCount.toString() + ' in ' + delay.toString() +
    'ms (' + reason + ')')
}

/** 停止长时任务（permanent=true 时同时关掉看门狗，引擎停止场景用） */
async function stopEngineContinuous(permanent: boolean): Promise<void> {
  continuousStopAt = Date.now()
  const ctx: common.Context | undefined = engineCtx
  if (ctx !== undefined && continuousRunning) {
    try {
      await backgroundTaskManager.stopBackgroundRunning(ctx)
    } catch (e) {
      logWarn('stopBackgroundRunning failed ' + errText(e))
    }
  }
  continuousRunning = false
  continuousMode = ''
  continuousStartedAt = 0
  continuousRetryAt = 0
  if (permanent) {
    continuousUserCancelled = true
    cancelTransientTask()
    stopWatchdog()
  }
}

function ensureWatchdog(): void {
  if (watchdogTimer !== undefined) {
    return
  }
  lastWatchdogTickAt = Date.now()
  watchdogTimer = setInterval(() => {
    void keepaliveTick()
  }, WATCHDOG_MS) as number
}

function stopWatchdog(): void {
  if (watchdogTimer !== undefined) {
    clearInterval(watchdogTimer)
    watchdogTimer = undefined
  }
}

// ---------------------------------------------------------------------------
// 短时任务（transient task）：退后台瞬间的缓冲，官方单次最长 3 分钟、日配额 10 分钟
// ---------------------------------------------------------------------------

/** 申请短时任务（幂等）：只在退后台、且尚未持有时申请一次 */
function requestTransientTask(): void {
  if (transientRequestId >= 0) {
    return
  }
  try {
    const info: backgroundTaskManager.DelaySuspendInfo = backgroundTaskManager.requestSuspendDelay(
      TRANSIENT_TASK_REASON,
      () => {
        // 官方在超时前 ~6 秒回调，必须在这里取消，否则超时会被挂起/终止
        logWarn('transient task timeout callback')
        cancelTransientTask()
        notifyEvent('transient_timeout', '', 'paused', '')
      })
    transientRequestId = info.requestId
    transientStartedAt = Date.now()
    transientQuotaMs = info.actualDelayTime
    notifyEvent('transient_started', '', 'recording', 'id=' + info.requestId.toString())
    logInfo('transient task id=' + info.requestId.toString() + ' delay=' + info.actualDelayTime.toString())
  } catch (e) {
    transientRequestId = -1
    transientQuotaMs = 0
    logWarn('requestSuspendDelay failed ' + errText(e))
  }
}

/** 取消短时任务（回前台/停引擎/超时回调都必须调用） */
function cancelTransientTask(): void {
  if (transientRequestId < 0) {
    return
  }
  const id: number = transientRequestId
  transientRequestId = -1
  transientQuotaMs = 0
  transientStartedAt = 0
  try {
    backgroundTaskManager.cancelSuspendDelay(id)
  } catch (e) {
    logWarn('cancelSuspendDelay failed ' + errText(e))
  }
}

/**
 * 看门狗（60s）：
 *  - 自身迟到 > 3×最大间隔 ⇒ 视为系统休眠苏醒，补一拍；
 *  - 长时任务掉线 ⇒ 按退避重申请（官方边界：取消后不得立即再次申请）；
 *  - 只有 DATA_TRANSFER 需要 8 分钟续签（进度首更限 10 分钟）；TASK_KEEPING 不再周期续签；
 *  - 退后台且胶囊不在显示 ⇒ 自愈重试（可见窗口是「进程前台状态」与 2in1 拉起豁免的唯一来源）。
 */
async function keepaliveTick(): Promise<void> {
  if (!engineRunning || watchdogBusy) {
    return
  }
  const now: number = Date.now()
  const gap: number = lastWatchdogTickAt > 0 ? now - lastWatchdogTickAt : 0
  lastWatchdogTickAt = now
  if (gap > WAKE_GAP_FACTOR * SLOWDOWN_MAX_INTERVAL * 1000) {
    onWakeDetected('watchdog_gap_' + gap.toString())
  }
  watchdogBusy = true
  try {
    if (!continuousUserCancelled && !userStopped) {
      if (continuousRunning) {
        if (continuousStartedAt > 0 && now - continuousStartedAt > CONTINUOUS_HEALTHY_MS &&
          continuousReRegisterCount > 0) {
          continuousReRegisterCount = 0
        }
        if (continuousMode === 'dataTransfer' && now - lastRenewAt > CONTINUOUS_REFRESH_MS) {
          logInfo('dataTransfer continuous task renew')
          await stopEngineContinuous(false)
          await ensureContinuousTask()
        }
      } else if (continuousRetryAt > 0) {
        if (now >= continuousRetryAt) {
          continuousRetryAt = 0
          await ensureContinuousTask()
        }
      } else if (!continuousStarting && continuousReRegisterCount < CONTINUOUS_RETRY_LIMIT) {
        // 未注册且没有待重试计划：启动期失败或系统静默清理，补一次申请（仍受重试上限约束）
        await ensureContinuousTask()
      }
    }
    await healCapsuleIfNeeded(now)
  } finally {
    watchdogBusy = false
  }
}

/** 退后台时胶囊必须可见；看门狗每 30s 尝试自愈，最多 5 次/会话，避免日志刷屏 */
async function healCapsuleIfNeeded(now: number): Promise<void> {
  if (pageVisible || !capsuleFeatureEnabled || !capsuleReady || capsuleVisibleNow) {
    return
  }
  if (capsuleShowFailCount >= CAPSULE_HEAL_MAX_TRIES) {
    return
  }
  if (now - lastCapsuleHealAt < CAPSULE_HEAL_INTERVAL_MS) {
    return
  }
  lastCapsuleHealAt = now
  await showEngineCapsule()
}

// ===========================================================================
// 生命周期：启动 / 停止 / 暂停 / 前后台
// ===========================================================================

function clampInterval(sec: number): number {
  if (!(sec > 0) || Number.isNaN(sec)) {
    return 60
  }
  if (sec < 10) {
    return 10
  }
  if (sec > 600) {
    return 600
  }
  return sec
}

/** 启动引擎（幂等）：需先通过 applyMemoryConfig 写入 config.json */
export async function startMemoryEngine(ctx: common.Context): Promise<boolean> {
  engineCtx = ctx
  let cfg: MemoryConfig | undefined = engineCfg
  if (cfg === undefined) {
    cfg = readMemoryConfig(ctx)
    engineCfg = cfg
  }
  if (cfg === undefined) {
    lastErr = 'config_missing'
    lastErrAt = nowIso(Date.now())
    setCapError('config_missing')
    notifyEvent('config_missing', '', 'error', '')
    return false
  }
  if (!cfg.enabled) {
    await stopMemoryEngine(ctx)
    return false
  }
  if (engineRunning) {
    return true
  }
  if (engineStarting) {
    return false
  }
  engineStarting = true
  try {
    ensureMemoryDirs(ctx)
    engineMeta = readMemoryMeta(ctx)
    ensureDayRollover()
    baseIntervalSec = clampInterval(cfg.intervalSec)
    effectiveIntervalSec = baseIntervalSec
    pauseUntilMs = parseTimeMs(cfg.pauseUntil ?? '')
    configPauseUntilMs = pauseUntilMs
    if (pauseUntilMs > 0 && pauseUntilMs <= Date.now()) {
      pauseUntilMs = 0
      configPauseUntilMs = 0
      engineMeta.pauseUntil = ''
    }
    engineRunning = true
    continuousUserCancelled = false
    continuousReRegisterCount = 0
    startedAt = Date.now()
    capState = 'recording'
    capLabel = '记录中'
    capCount = engineMeta.framesToday
    capPending = 0
    aiQueue = []
    schemaFailStreak = 0
    lastHash = ''
    lastMean = -1
    stillRun = 0
    lastStillCardAt = 0
    lastCleanupAt = 0
    lastPendingScanAt = 0
    lastTickAt = 0
    pageVisible = true
    await ensureCapsule(!pageVisible)
    await ensureContinuousTask()
    runningConfigVersion = engineMeta.configVersion
    pushCapsule(true)
    notifyEvent('started', '', 'recording', '')
    persistMeta(true)
    maybePushStats(true)
    logInfo('engine started interval=' + baseIntervalSec.toString() + 's still=' + cfg.stillEverySec.toString() + 's')
    scheduleNext(600)
    return true
  } catch (e) {
    lastErr = 'start_failed:' + errText(e)
    logWarn('startMemoryEngine failed ' + lastErr)
    engineRunning = false
    return false
  } finally {
    engineStarting = false
  }
}

/** 停止引擎：清定时器/AI 队列/长时任务/悬浮窗，落 meta */
export async function stopMemoryEngine(ctx: common.Context): Promise<void> {
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  engineRunning = false
  captureBusy = false
  pendingWake = false
  if (captureTimer !== undefined) {
    clearTimeout(captureTimer)
    captureTimer = undefined
  }
  aiQueue = []
  cancelTransientTask()
  await stopEngineContinuous(true)
  try {
    await hideEngineCapsule()
  } catch (e) {
    logWarn('hide capsule failed ' + errText(e))
  }
  try {
    await destroyCapsule()
  } catch (e2) {
    logWarn('destroy capsule failed ' + errText(e2))
  }
  runningConfigVersion = ''
  capsuleReady = false
  capsuleVisibleNow = false
  setCapsuleState('paused', '已暂停')
  pushCapsule(true)
  notifyEvent('stopped', '', 'paused', '')
  persistMeta(true)
  maybePushStats(true)
  logInfo('engine stopped')
}

/** 暂停 minutes 分钟（<=0 表示取消暂停）；返回 JSON {ok,pauseUntil,running} */
export function pauseMemoryEngine(ctx: common.Context, minutes: number): string {
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  const now: number = Date.now()
  if (minutes <= 0) {
    pauseUntilMs = 0
    engineMeta.pauseUntil = ''
    if (engineRunning) {
      setCapsuleState('recording', '记录中')
    }
    notifyEvent('resumed', '', 'recording', '')
  } else {
    pauseUntilMs = now + minutes * 60_000
    engineMeta.pauseUntil = isoLocalOf(pauseUntilMs)
    setCapsuleState('paused', '已暂停')
    notifyEvent('paused', '', 'paused', 'minutes_' + minutes.toString())
  }
  persistMeta(true)
  pushCapsule(true)
  const out: PauseReply = {
    ok: true,
    pauseUntil: engineMeta.pauseUntil,
    running: engineRunning
  }
  return JSON.stringify(out)
}

/** 前后台联动（Index 的 AppStorage 监听调用）：退后台显示悬浮窗，回前台隐藏并补一拍 */
export function setMemoryPageVisible(ctx: common.Context, visible: boolean): void {
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  pageVisible = visible
  if (!engineRunning) {
    return
  }
  if (!visible) {
    persistMeta(true)
    void showEngineCapsule()
    // 退后台瞬间先申请短时任务，给长时任务注册/系统切换留出最长 3 分钟缓冲
    requestTransientTask()
  } else {
    cancelTransientTask()
    capsuleShowFailCount = 0
    lastCapsuleHealAt = 0
    void hideEngineCapsule()
    onWakeDetected('foreground')
  }
}

// ===========================================================================
// 桥接口（Index.ets 的 fishnote://memory* op 调这里；返回 JSON 字符串）
// ===========================================================================

/** 上次由监督器尝试拉起引擎的时间（避免 start 失败时每 20s 猛重试） */
let lastSuperviseStartAt: number = 0

/** 周期监督（Index 页面每 20s 调一次）：引擎停了就拉起，胶囊丢了就补显，长时任务掉了就重注册 */
export async function superviseMemoryEngine(ctx: common.Context): Promise<void> {
  engineCtx = ctx
  let cfg: MemoryConfig | undefined = engineCfg
  if (cfg === undefined) {
    cfg = readMemoryConfig(ctx)
  }
  if (cfg === undefined) {
    return
  }
  engineCfg = cfg
  if (!cfg.enabled) {
    return
  }
  if (!engineRunning) {
    // 引擎被停止（崩溃/配置异常/系统回收）但用户配置仍是启用：拉起来（失败也不每 20s 猛重试）
    if (Date.now() - lastSuperviseStartAt > 60_000) {
      lastSuperviseStartAt = Date.now()
      await startMemoryEngine(ctx)
    }
    return
  }
  if (!pageVisible && capsuleFeatureEnabled) {
    // 后台态必须保持胶囊可见：它同时是「进程前台」凭证和用户看到异常的窗口
    await showEngineCapsule()
  }
  if (!continuousRunning && !continuousUserCancelled && !userStopped) {
    await ensureContinuousTask()
  }
}

/** 回前台自愈：配置启用而引擎没跑就拉起；在跑则只体检长时任务/胶囊/统计（不重启） */
export async function resumeMemoryEngine(ctx: common.Context): Promise<boolean> {
  engineCtx = ctx
  let cfg: MemoryConfig | undefined = engineCfg
  if (cfg === undefined) {
    cfg = readMemoryConfig(ctx)
    engineCfg = cfg
  }
  if (cfg === undefined || !cfg.enabled) {
    return false
  }
  if (!engineRunning) {
    const ok: boolean = await startMemoryEngine(ctx)
    logInfo('resumeMemoryEngine started=' + ok.toString())
    return ok
  }
  if (!continuousRunning && !continuousUserCancelled && !userStopped) {
    await ensureContinuousTask()
  }
  pushCapsule(true)
  maybePushStats(true)
  return true
}

/** 接收 Web 下发的 config：原子替换 + 按 enabled 启停引擎；返回 JSON */
export async function applyMemoryConfig(ctx: common.Context, raw: string): Promise<string> {
  engineCtx = ctx
  const result: ConfigReply = {
    ok: false,
    enabled: false,
    running: false,
    err: ''
  }
  ensureMemoryDirs(ctx)
  const cfg: MemoryConfig | undefined = parseMemoryConfig(raw)
  if (cfg === undefined) {
    result.err = 'config_invalid'
    return JSON.stringify(result)
  }
  if (!writeMemoryConfigAtomic(ctx, raw)) {
    result.err = 'config_write_failed'
    return JSON.stringify(result)
  }
  engineCfg = cfg
  engineMeta = readMemoryMeta(ctx)
  const incomingVersion: string = configHashOf(raw)
  engineMeta.configVersion = incomingVersion
  writeMemoryMeta(ctx, engineMeta)
  // 配置内容没变、引擎也在跑：直接返回，绝不 stop+start。
  // 以前每次 Web 同步（回前台 / analyzed 事件 / 健康检查）都会 stop→start 一遍，
  // 表现为胶囊闪一下甚至消失、长时任务反复注销重注册、记录模式抖动。
  if (cfg.enabled && engineRunning && runningConfigVersion === incomingVersion) {
    result.ok = true
    result.enabled = true
    result.running = true
    result.configVersion = incomingVersion
    logInfo('config unchanged v=' + incomingVersion + ', skip restart')
    return JSON.stringify(result)
  }
  if (!cfg.enabled) {
    await stopMemoryEngine(ctx)
    result.ok = true
    result.enabled = false
    result.running = false
    return JSON.stringify(result)
  }
  const cfgPause: string = cfg.pauseUntil === undefined ? '' : cfg.pauseUntil
  if (cfgPause !== '') {
    const untilMs: number = parseTimeMs(cfgPause)
    if (untilMs > Date.now()) {
      pauseUntilMs = untilMs
      configPauseUntilMs = untilMs
      engineMeta.pauseUntil = cfgPause
    }
  } else if (configPauseUntilMs > 0 && pauseUntilMs === configPauseUntilMs) {
    // 新配置显式取消暂停（且当前暂停正是上次配置带来的）：恢复采集，不误清胶囊手动暂停
    pauseUntilMs = 0
    configPauseUntilMs = 0
    engineMeta.pauseUntil = ''
  }
  if (engineRunning) {
    await stopMemoryEngine(ctx)
  }
  const started: boolean = await startMemoryEngine(ctx)
  result.ok = started
  result.enabled = true
  result.running = engineRunning
  result.configVersion = engineMeta.configVersion
  if (!started && lastErr !== '') {
    result.err = lastErr
  }
  return JSON.stringify(result)
}

/** 拉取某天 L0 帧卡（分页，cursor=<dateKey>#<line>） */
export function pullFramesJson(ctx: common.Context, dateKey: string, cursor: string, limit: number): string {
  const day: string = normalizeDateKey(dateKey)
  const page: MemoryPage = pullL0Page(ctx, day, cursor, limit)
  const out: FramesReply = {
    ok: true,
    dateKey: day,
    items: page.items,
    next: page.next,
    hasMore: page.hasMore
  }
  return JSON.stringify(out)
}

/** 拉取结果队列（跨文件分页，cursor=<dateKey>#<line>） */
/**
 * 结果文件名 → 日期键（results-YYYY-MM-DD.jsonl）。
 * 说明：MemoryStore 里的同名内部函数未导出，这里复刻一份，避免破坏 Store 的封装。
 */
function resultFileDateKey(name: string): string {
  if (name.length !== 'results-YYYY-MM-DD.jsonl'.length) {
    return ''
  }
  if (!name.startsWith('results-') || !name.endsWith('.jsonl')) {
    return ''
  }
  const key: string = name.substring('results-'.length, name.length - '.jsonl'.length)
  return isDateKey(key) ? key : ''
}

/**
 * Web 契约里 results 游标是「最后一条 frameId」，而 Store 的分页游标是 `<dateKey>#<line>`。
 * 这里做一次翻译：frameId → 该 frameId 在结果文件中的下一行；找不到就跳到当天末尾，避免重复回读。
 * 已是内部游标（含 '#'）时原样返回。
 */
function resolveResultsCursor(ctx: common.Context, cursor: string): string {
  if (cursor === '') {
    return ''
  }
  if (cursor.indexOf('#') >= 0) {
    return cursor
  }
  const targetDay: string = cursorDateKey(cursor)
  if (targetDay === '') {
    return ''
  }
  let names: string[] = []
  try {
    names = listResultFileNames(ctx)
  } catch (e) {
    return ''
  }
  if (names.length === 0) {
    return ''
  }
  for (let i = 0; i < names.length; i++) {
    const day: string = resultFileDateKey(names[i])
    if (day === '') {
      continue
    }
    if (day < targetDay) {
      continue
    }
    if (day > targetDay) {
      return day + '#0'
    }
    if (cursor.startsWith('f_')) {
      let lines: string[] = []
      try {
        lines = readLines(memoryResultPath(ctx, day))
      } catch (e2) {
        lines = []
      }
      for (let j = 0; j < lines.length; j++) {
        const obj: Object | undefined = parseJsonObject(lines[j])
        if (obj === undefined) {
          continue
        }
        const rec: Record<string, Object> | undefined = asRecord(obj)
        if (rec !== undefined && recStr(rec, 'frameId', '') === cursor) {
          return day + '#' + (j + 1).toString()
        }
      }
      // 当天找不到该 frameId：整天空页跳过，避免把已处理结果重复下发
      return day + '#' + lines.length.toString()
    }
    return day + '#0'
  }
  const lastDay: string = resultFileDateKey(names[names.length - 1])
  return lastDay === '' ? '' : lastDay + '#999999'
}

export function pullResultsJson(ctx: common.Context, cursor: string, limit: number): string {
  const internalCursor: string = resolveResultsCursor(ctx, cursor)
  const page: MemoryPage = pullResultsPage(ctx, internalCursor, limit)
  const out: ResultsReply = {
    ok: true,
    items: page.items,
    next: page.next,
    hasMore: page.hasMore
  }
  return JSON.stringify(out)
}

/** Web 处理完回写游标（kind=frames|results） */
export function ackMemoryCursor(ctx: common.Context, kind: string, cursor: string): boolean {
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  if (!engineRunning) {
    try {
      engineMeta = readMemoryMeta(ctx)
    } catch (e) {
      // meta 读失败时用内存值兜底
    }
  }
  if (kind === 'frames') {
    engineMeta.framesCursor = cursor
  } else {
    engineMeta.cursor = cursor
  }
  persistMeta(true)
  if (kind !== 'frames') {
    // Web 契约的 cursor 是「最后一条 frameId」，不能直接喂给 cleanupQueue（它要 `<dateKey>#<line>`）
    const ackDay: string = cursorDateKey(engineMeta.cursor)
    if (ackDay !== '') {
      try {
        cleanupQueue(ctx, ackDay + '#0', Date.now())
      } catch (e2) {
        logWarn('cleanupQueue failed ' + errText(e2))
      }
    }
  }
  maybePushStats(true)
  return true
}

/** 写入 L1 事件块（Web 聚合成功后回写，原生只落盘） */
export function putMemoryEventBlocks(ctx: common.Context, dateKey: string, jsonText: string): string {
  const day: string = normalizeDateKey(dateKey)
  const count: number = writeL1Blocks(ctx, day, jsonText)
  const out: PutBlocksReply = {
    ok: count >= 0,
    dateKey: day,
    count: count < 0 ? 0 : count
  }
  if (count < 0) {
    out.err = 'invalid_json_array'
  }
  return JSON.stringify(out)
}

/** 写入某天 L2 日记忆（仅 accepted/confirmed 后由 Web 下发） */
export function putMemoryL2(ctx: common.Context, dateKey: string, jsonText: string): string {
  const day: string = normalizeDateKey(dateKey)
  const ok: boolean = writeL2(ctx, day, jsonText)
  const out: PutDayReply = { ok: ok, dateKey: day }
  if (!ok) {
    out.err = 'invalid_json'
  }
  return JSON.stringify(out)
}

/** 读取 L4 画像（不存在时返回 {}） */
export function getMemoryProfileJson(ctx: common.Context): string {
  const raw: string = readProfileRaw(ctx)
  return raw === '' ? '{}' : raw
}

/** 写入 L4 画像 */
export function putMemoryProfileJson(ctx: common.Context, jsonText: string): string {
  const ok: boolean = writeProfile(ctx, jsonText)
  const out: OkReply = { ok: ok }
  if (!ok) {
    out.err = 'invalid_json'
  }
  return JSON.stringify(out)
}

/** 清除记忆（range=today|7d|all），同时复位游标 */
export function clearMemoryJson(ctx: common.Context, range: string): string {
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  const r: string = range === 'today' || range === '7d' || range === 'all' ? range : 'today'
  const result: MemoryClearResult = clearMemoryRange(ctx, r)
  engineMeta.cursor = ''
  engineMeta.framesCursor = ''
  capRecent = []
  capActivity = ''
  capActivityMeta = ''
  if (r === 'all') {
    engineMeta.framesToday = 0
    engineMeta.analyzedToday = 0
    engineMeta.callsToday = 0
    engineMeta.tokensToday = 0
  }
  persistMeta(true)
  pushCapsule(true)
  maybePushStats(true)
  const out: ClearReply = {
    ok: true,
    range: r,
    removedFrames: result.removedFrames,
    removedL0: result.removedL0,
    removedL1: result.removedL1,
    removedL2: result.removedL2,
    removedL4: result.removedL4,
    removedQueue: result.removedQueue,
    bytes: result.bytes
  }
  return JSON.stringify(out)
}

/** 清除某一天的记忆（Web 契约 memoryClear {date}）：l0/l1/l2/queue 对应文件 + 当天原图目录 */
export function clearMemoryForDate(ctx: common.Context, dateKey: string): string {
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  ensureMemoryDirs(ctx)
  const day: string = normalizeDateKey(dateKey)
  let removed: number = 0
  const files: string[] = [
    memoryL0Path(ctx, day),
    memoryL1Path(ctx, day),
    memoryL2Path(ctx, day),
    memoryResultPath(ctx, day)
  ]
  for (let i = 0; i < files.length; i++) {
    if (pathExists(files[i])) {
      deletePathRecursive(files[i])
      removed += 1
    }
  }
  const frameDir: string = memoryFramesDir(ctx, day)
  if (pathExists(frameDir)) {
    deletePathRecursive(frameDir)
    removed += 1
  }
  if (day === dateKeyOf(Date.now())) {
    engineMeta.framesToday = 0
    engineMeta.analyzedToday = 0
    engineMeta.callsToday = 0
    engineMeta.tokensToday = 0
  }
  persistMeta(true)
  pushCapsule(true)
  maybePushStats(true)
  const out: ClearDateReply = {
    ok: true,
    date: day,
    removed: removed
  }
  return JSON.stringify(out)
}

/** 暂停到指定时间（Web 契约 memoryPause {until}）；until 为空/过期则取消暂停 */
export function pauseMemoryUntil(ctx: common.Context, untilIso: string): string {
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  const now: number = Date.now()
  const until: number = parseTimeMs(untilIso)
  if (until > now) {
    pauseUntilMs = until
    engineMeta.pauseUntil = untilIso
    setCapsuleState('paused', '已暂停')
    notifyEvent('paused', '', 'paused', 'until')
  } else {
    pauseUntilMs = 0
    engineMeta.pauseUntil = ''
    if (engineRunning) {
      setCapsuleState('recording', '记录中')
    }
    notifyEvent('resumed', '', 'recording', '')
  }
  persistMeta(true)
  pushCapsule(true)
  const out: PauseReply = {
    ok: true,
    pauseUntil: engineMeta.pauseUntil,
    running: engineRunning
  }
  return JSON.stringify(out)
}

/** 原生统计（对齐 MemoryNativeStats，Web 侧补齐 blocksToday 等字段） */
/**
 * memoryStats 探针缓存：Web 端要求 4s 内返回（超时降级 mock），
 * 而 collectMemoryStats 要递归统计目录字节数，目录大时会变慢，这里缓存 3s。
 */
let statsJsonCache: string = ''
let statsJsonCacheAt: number = 0

export function getMemoryStatsJson(ctx: common.Context): string {
  const cacheNow: number = Date.now()
  if (statsJsonCache !== '' && cacheNow - statsJsonCacheAt < 3000) {
    return statsJsonCache
  }
  if (engineCtx === undefined) {
    engineCtx = ctx
  }
  if (!engineRunning) {
    try {
      engineMeta = readMemoryMeta(ctx)
    } catch (e) {
      // 读失败用内存值
    }
    if (engineCfg === undefined) {
      try {
        engineCfg = readMemoryConfig(ctx)
      } catch (e2) {
        // config 不存在时保持 undefined，统计里 enabled=false
      }
    }
  }
  ensureDayRollover()
  const stats: MemoryNativeStats = buildStats()
  statsJsonCache = JSON.stringify(stats)
  statsJsonCacheAt = cacheNow
  return statsJsonCache
}

/** 引擎内部状态（getKeepaliveState 扩展字段用，便于 Web 诊断） */
/**
 * Web 通过 fishnote://memoryCapsule?pending=N&activity=..&activityMeta=.. 推送的「待确认数/当前活动」。
 * 状态本体仍由原生维护；这里只并入快照的 web* 字段：
 * - webPending = 今天待确认事件块数（Web 聚合结果）；
 * - 原生 pending = 已落盘但尚未分析/待补析的帧数，两者语义不同，互不覆盖。
 */
export function applyMemoryCapsule(ctx: common.Context, pending: number, activity: string, activityMeta: string): string {
  let safePending: number = pending
  if (!(safePending >= 0)) {
    safePending = 0
  }
  capWebPending = Math.floor(safePending)
  capWebActivity = activity
  capWebActivityMeta = activityMeta
  pushCapsule(true)
  return '{"ok":true}'
}

export function getMemoryEngineStateJson(): string {
  const out: EngineStateReply = {
    running: engineRunning,
    taskMode: continuousMode,
    pauseUntil: engineMeta.pauseUntil,
    lastErr: lastErr,
    lastErrAt: lastErrAt,
    wakeCount: engineMeta.wakeCount,
    aiQueue: aiQueue.length,
    capsuleReady: capsuleReady,
    capsuleVisible: capsuleVisibleNow,
    taskCancelled: continuousUserCancelled,
    cancelReason: cancelReason,
    cancelAt: cancelAt,
    suspendReason: suspendReason,
    suspendState: engineSuspended,
    suspendAt: suspendAt,
    continuousRetryCount: continuousReRegisterCount,
    continuousRetryAt: continuousRetryAt,
    userStopped: userStopped,
    transientTaskActive: transientRequestId >= 0,
    transientQuotaMs: transientQuotaMs,
    capsuleShowFailCount: capsuleShowFailCount,
    screenOffSkips: screenOffSkips,
    intervalSec: effectiveIntervalSec,
    baseIntervalSec: baseIntervalSec
  }
  return JSON.stringify(out)
}

export function isMemoryEngineRunning(): boolean {
  return engineRunning
}
