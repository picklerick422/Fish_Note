/**
 * 鱼记 ArkWeb 壳：
 * - 通过 setPathAllowingUniversalAccess + file:// 协议加载 resfile 内置 Web 产物
 *   （resource://rawfile 协议有 CORS 限制，子资源 JS/CSS 会被拦截，故改用 resfile）
 * - javaScriptProxy 注入 window.fishNoteShell.saveFile（导出备份）
 * - onShowFileSelector 接管 <input type="file">（导入备份，过滤 .json）
 */
import { webview } from '@kit.ArkWeb'
import { fileIo as fs, picker, fileUri, type ListFileOptions, type ReadTextOptions } from '@kit.CoreFileKit'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { common, Want, wantConstant, abilityAccessCtrl, wantAgent } from '@kit.AbilityKit'
import type { WantAgent } from '@kit.AbilityKit'
import { window, UIContext, screenshot } from '@kit.ArkUI'
import { http } from '@kit.NetworkKit'
import { image } from '@kit.ImageKit'
import { textRecognition } from '@kit.CoreVisionKit'
import { backgroundTaskManager } from '@kit.BackgroundTasksKit'
import { packCaptureDataUrl } from '../capture/ImagePack'
import {
  applyMemoryCapsule,
  applyMemoryConfig,
  ackMemoryCursor,
  clearMemoryForDate,
  clearMemoryJson,
  getMemoryEngineStateJson,
  getMemoryProfileJson,
  getMemoryStatsJson,
  hideMemoryCapsule,
  isMemoryEngineRunning,
  pauseMemoryEngine,
  pauseMemoryUntil,
  pullFramesJson,
  pullResultsJson,
  putMemoryEventBlocks,
  putMemoryL2,
  putMemoryProfileJson,
  setMemoryCapsuleEnabled,
  setMemoryPageVisible,
  showMemoryCapsule,
  superviseMemoryEngine,
} from '../memory/MemoryEngine'
import {
  dateKeyOf,
  ensureDir,
  ensureMemoryDirs,
  listL0DateKeys,
  listResultFileNames,
  memoryL1Dir,
  memoryL1Path,
  memoryL2Dir,
  memoryL2Path,
  memoryL4Dir,
  memoryProfilePath,
  memoryRoot,
  normalizeDateKey,
  pathExists,
  readTextSafe,
  writeTextAtomic,
} from '../memory/MemoryStore'
import {
  createCapsule,
  destroyCapsule,
  showCapsule as showCapsuleWindow,
  hideCapsule as hideCapsuleWindow,
  isCapsuleCreated,
  isCapsuleShowing,
  getCapsuleError,
  getCapsuleWindowId,
  getCapsuleRectText,
  updateCapsuleStatus,
} from '../window/FloatCapsule'
import { SyncDaemon } from '../sync/SyncDaemon'
import type { ShellSyncDeps } from '../sync/SyncDaemon'
import { WebBridge } from '../sync/WebBridge'
import { ShellRdb } from '../sync/adapters/ShellRdb'
import { ShellCloudFs } from '../sync/adapters/ShellCloudFs'
import type { ShellEvalPort } from '../sync/ShellSyncPorts'
import {
  shellErrEnvelope,
  SHELL_ACTIONS,
  SHELL_E_BAD_REQUEST,
  SHELL_E_NOT_READY,
} from '../sync/ShellSyncTypes'

const DOMAIN = 0x0000
const TAG = 'FishNoteShell'
/** 联网搜索回调全局函数名前缀：Web 端按请求注册 __fishSearchCb_<reqId>，壳侧据此精确回调 */
const WEB_SEARCH_CB_PREFIX = '__fishSearchCb'
const CAPTURE_CB_PREFIX = '__fishCaptureCb'
const SHELL_CB_PREFIX = '__fishShellCb'
/** URL scheme 桥请求 ID 计数器（Web 端注册 __fishShellCb_<reqId> 回调） */
let shellReqCounter: number = 0
/**
 * 微信读书官方 Agent Skills 网关 skill_version —— **仅作兜底常量**：
 * 正常路径 Web 端会把「当前生效版本」（本地包 SKILL.md front-matter 或内置版本）拼进 data 原样透传，
 * 壳侧不解析 data 字段；只有 data 非法 JSON 的异常兜底请求才会用到这里的值，保持与内置版本同步即可。
 */
const WEREAD_SKILL_VERSION = '1.0.5'
/** 微信读书 Skill 包下载回调全局函数名前缀：Web 端按请求注册 __fishWereadSkillCb_<reqId> */
const WEREAD_SKILL_CB_PREFIX = '__fishWereadSkillCb'
/** Skill 包下载上限（官方包约 28KB，1MB 足够）：超出拒绝，避免 base64 过桥把内存撑爆 */
const WEREAD_SKILL_MAX_BYTES = 1024 * 1024
/** Skill 包下载允许的 host 白名单（与 Web 端 isAllowedSkillUrl 同口径） */
const WEREAD_SKILL_ALLOWED_HOSTS: string[] = ['cdn.weread.qq.com', 'weread.qq.com', 'i.weread.qq.com']
/** Skill 包下载超时：连接 15s / 读取 30s（官方 zip 约 28KB，正常远小于此） */
const WEREAD_SKILL_CONNECT_TIMEOUT_MS = 15000
const WEREAD_SKILL_READ_TIMEOUT_MS = 30000

/** 保存 base64 内容到用户选择的位置（DocumentViewPicker.save）；失败时抛出，让 Web 端感知 */
async function saveToUserFile(context: common.Context, filename: string, base64: string): Promise<void> {
  try {
    // 先解码：非法 base64 直接失败，不拉起保存框、不残留空文件
    const data: Uint8Array = await new util.Base64Helper().decode(base64)
    const saverPicker = new picker.DocumentViewPicker(context)
    const opt = new picker.DocumentSaveOptions()
    opt.newFileNames = [filename]
    const uris = await saverPicker.save(opt)
    if (!uris || uris.length === 0) {
      return // 用户取消，非错误
    }
    const file: fs.File = await fs.open(uris[0], fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
    try {
      await fs.write(file.fd, data.buffer)
    } finally {
      await fs.close(file)
    }
    hilog.info(DOMAIN, TAG, 'saved %{public}s, %{public}d bytes', filename, data.length)
  } catch (e) {
    const err = e as BusinessError
    hilog.error(DOMAIN, TAG, 'saveFile failed: %{public}d %{public}s', err.code, err.message)
    // ArkTS 限制 throw 只能抛 Error 类型（BusinessError 是接口，不能直接抛），包装为 Error 向上传播
    throw new Error(err.message)
  }
}

/** 校验搜索结果 URL：仅允许 http/https 开头，拒绝 javascript:/data: 等危险 scheme（防注入 markdown 链接） */
function sanitizeSearchUrl(raw: string): string {
  if (/^https?:\/\//i.test(raw)) {
    return raw
  }
  return ''
}

/**
 * 校验微信读书 Skill 包下载地址（安全边界见 CONTRACT 第三节）：
 * 仅 https、host 属于官方白名单、无 userinfo、端口缺省或 443；不合法返回 ''。
 * 通过后返回「用白名单字面量重拼」的 URL —— 不把入参原样交给 http 客户端，
 * 防止 host 混淆 / userinfo / 协议走私（哪怕校验与解析口径有差异也不会打到别的主机）。
 */
function normalizeWereadSkillUrl(raw: string): string {
  const target = raw.trim()
  if (!/^https:\/\//i.test(target)) {
    return ''
  }
  const rest = target.slice('https://'.length)
  let authorityEnd = rest.length
  for (let i = 0; i < rest.length; i++) {
    const ch = rest.charAt(i)
    if (ch === '/' || ch === '?' || ch === '#') {
      authorityEnd = i
      break
    }
  }
  const authority = rest.slice(0, authorityEnd)
  // authority 只接受「主机名[:端口]」：@（userinfo）、反斜杠、空白、控制字符等一律拒绝
  if (!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(authority)) {
    return ''
  }
  let host = authority
  const colon = authority.lastIndexOf(':')
  if (colon >= 0) {
    if (authority.slice(colon + 1) !== '443') {
      return ''
    }
    host = authority.slice(0, colon)
  }
  const lowered = host.toLowerCase()
  let canonical = ''
  for (const allowed of WEREAD_SKILL_ALLOWED_HOSTS) {
    if (lowered === allowed) {
      canonical = allowed
      break
    }
  }
  if (!canonical) {
    return ''
  }
  let tail = rest.slice(authorityEnd)
  const hashIdx = tail.indexOf('#')
  if (hashIdx >= 0) {
    tail = tail.slice(0, hashIdx) // fragment 不参与 HTTP 请求，去掉
  }
  if (tail.length > 0 && tail.charAt(0) !== '/') {
    tail = '/' + tail
  }
  return `https://${canonical}${tail}`
}

/**
 * 从 http 响应头里按名字取值（大小写不敏感）；缺失 / 结构异常返回 ''。
 * ArkTS 不能对 Object 按任意键取属性，故断言成 Record<string, Object> 后遍历键名。
 */
function readHttpHeader(headers: Object, name: string): string {
  try {
    const record = headers as Record<string, Object>
    const wanted = name.toLowerCase()
    for (const key of Object.keys(record)) {
      if (key.toLowerCase() !== wanted) {
        continue
      }
      const value = record[key]
      return value === undefined ? '' : String(value)
    }
  } catch (_) {
    // 头部结构异常按「缺失」处理：下载本身已成功，不能因为读头失败就丢掉结果
  }
  return ''
}

/** 壳侧持有的 UIAbility 上下文（javaScriptProxy 注册对象禁止声明属性，故置于模块级） */
let shellContext: common.Context | undefined = undefined
let uiContext: UIContext | undefined = undefined
/** 最近一次系统截屏失败原因（供 Web 诊断，成功时清空） */
let lastCaptureErr: string = ''
/** WebView 控制器（原生定时推送用） */
let webController: webview.WebviewController | undefined = undefined
/** 同步 v2 壳内守护（Index 生命周期持有；undefined = 未启动或已停止） */
let shellSyncDaemon: SyncDaemon | undefined = undefined
/** 同步 v2 桥（Web↔壳协议分发；与守护同生共死） */
let shellSyncBridge: WebBridge | undefined = undefined
/** 启动重入保护（aboutToAppear 与 Web 重试可能并发触发） */
let shellSyncStarting: boolean = false
/** 原生定时器 */
let nativeCollectorTimer: number | undefined = undefined
let nativeCollectorInterval: number = 60
/** 短时挂起延迟信息 */
let backgroundSuspendInfo: backgroundTaskManager.DelaySuspendInfo | undefined = undefined
let continuousRunning: boolean = false
/** 原生侧保活心跳定时器（30s 一次，向 Web 报告原生采集链路存活；Web 据此发现后台被清） */
let heartbeatTimer: number | undefined = undefined
/** 保活看门狗定时器（60s 周期：任务失联重连 + 周期续签常驻任务） */
let keepaliveWatchdogTimer: number | undefined = undefined
/** Web 是否请求过后台保活（看门狗据此自愈/续签） */
let keepaliveRequested: boolean = false
/** 最近一次常驻任务注册时间（周期续签用） */
let keepaliveLastRefresh: number = 0
/** 看门狗重入保护 */
let watchdogTicking: boolean = false
/**
 * 当前长时任务类型：'' | 'taskKeeping' | 'dataTransfer'。
 * TASK_KEEPING（计算任务）对 PC/2in1 开放且**没有**「进度未更新即取消」规则，
 * 是「持续截屏 + 视觉分析」这类长跑计算业务在 2in1 上的正确类型；DATA_TRANSFER 仅作降级。
 */
let continuousMode: string = ''
/** 最近一次长时任务被系统取消的原因（Web 诊断用） */
let lastContinuousCancel: string = ''
/** continuousTaskCancel 触发的重注册次数（退避用，避免与系统判定打转） */
let continuousReRegisterCount: number = 0
/** 长时任务生命周期监听是否已注册（module 级 on() 只能注册一次） */
let continuousListenerBound: boolean = false
/** 长时任务被系统取消后的重注册入口（由 FishNoteShell 首次申请时注入，避免模块级反向依赖） */
let continuousReRegister: (() => void) | undefined = undefined
/** 主动 stop 的时间戳：系统对「应用自己停任务」也可能回调 cancel，用时间窗区分 */
let continuousStopAt: number = 0
/**
 * 周期续签间隔。DATA_TRANSFER 的官方规则是「进度长时间（首次更新超过 10 分钟）未更新即取消」
 * （ContinuousTaskDetailedCancelReason.SYSTEM_CANCEL_DATA_TRANSFER_NOT_UPDATE = 12）。
 * 原实现 15min 续签 > 10min 阈值 ⇒ 每 15 分钟必然出现约 5 分钟采集空窗；这里压到 8 分钟。
 */
const CONTINUOUS_REFRESH_MS = 8 * 60_000
/** taskKeeping 无进度约束，只做一次轻量兜底续签（降低通知栏 churn） */
const TASK_KEEPING_REFRESH_MS = 30 * 60_000
/** 原生采集 tick 时间跳变阈值：超过 2.5 个采集周期即视为系统休眠/应用挂起后恢复 */
const SLEEP_GAP_FACTOR = 2.5
/** 最近一次原生采集 tick 时间（识别休眠/挂起造成的时间跳变） */
let lastNativeTickAt: number = 0
/** 最近一次保活看门狗 tick 时间（第二道休眠/挂起识别网，覆盖采集定时器被卡住的场景） */
let lastWatchdogTickAt: number = 0
/** 最近一次「休眠恢复自愈」时间（去重，避免采集定时器与看门狗同时触发重复重注册） */
let lastResumeHealAt: number = 0
/** 累计识别到的「休眠/挂起后恢复」次数（诊断用） */
let resumeHealCount: number = 0
/** 最近一次休眠/挂起的时间跳变时长 ms（诊断用） */
let lastSleepGapMs: number = 0
/** 置顶胶囊上展示的本次会话累计采集次数（每次 startNativeCollector 归零） */
let capsuleCaptureCount: number = 0
/** 胶囊拆除定时器：自愈重启会走 stop→start，宽限期内取消拆除，避免胶囊闪烁 */
let capsuleTeardownTimer: number | undefined = undefined
/**
 * 停止采集后胶囊的拆除宽限期。
 * Web 侧 restartCollector() 是「stopNativeCollector → 300ms → startNativeCollector」，
 * 若 stop 时立刻销毁胶囊，每轮自愈都会看到胶囊消失又出现。30s 足以覆盖所有自愈路径，
 * 用户主动关闭自动记录时也只需多等这么久。
 */
const CAPSULE_TEARDOWN_GRACE_MS = 30_000

/**
 * 注册长时任务生命周期监听（取消 API 15+ / 暂停与激活 API 20+）。
 * 必要性：进程内的 continuousRunning 在系统收回任务后**不会**自己变 false
 * （进程是被挂起而非被杀），只有系统回调才能在第一时间告知任务已失效并立刻重注册。
 */
function bindContinuousListeners(): void {
  if (continuousListenerBound) {
    return
  }
  continuousListenerBound = true
  try {
    backgroundTaskManager.on('continuousTaskCancel', (info: backgroundTaskManager.ContinuousTaskCancelInfo) => {
      lastContinuousCancel = `reason=${info.reason} id=${info.id}`
      hilog.warn(DOMAIN, TAG, 'continuousTaskCancel %{public}s', lastContinuousCancel)
      // 应用自己 stop 引发的回调（时间窗内）不触发自愈，否则会与周期续签互相打架
      if (Date.now() - continuousStopAt < 5000) {
        return
      }
      continuousRunning = false
      continuousMode = ''
      // 用户主动取消/移除通知 = 明确不想让它后台跑，不再自动拉起
      if (info.reason === backgroundTaskManager.ContinuousTaskCancelReason.USER_CANCEL
        || info.reason === backgroundTaskManager.ContinuousTaskCancelReason.USER_CANCEL_REMOVE_NOTIFICATION) {
        keepaliveRequested = false
        hilog.info(DOMAIN, TAG, 'continuousTaskCancel by user, keepalive disabled')
        return
      }
      if (keepaliveRequested && continuousReRegister) {
        continuousReRegisterCount += 1
        const delay = Math.min(60_000, 2000 * continuousReRegisterCount)
        hilog.info(DOMAIN, TAG, 'continuousTaskCancel: re-register in %{public}dms', delay)
        setTimeout(() => {
          if (continuousReRegister) {
            continuousReRegister()
          }
        }, delay)
      }
    })
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'on continuousTaskCancel failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
  }
  try {
    // 注册暂停回调后，系统首次判定「未执行相应业务」只会把任务标记为暂停而非直接取消；
    // 暂停态下应用退后台会被挂起、回前台自动激活 —— 比直接取消温和得多。
    backgroundTaskManager.on('continuousTaskSuspend', (info: backgroundTaskManager.ContinuousTaskSuspendInfo) => {
      hilog.warn(DOMAIN, TAG, 'continuousTaskSuspend id=%{public}d state=%{public}s reason=%{public}d',
        info.continuousTaskId, info.suspendState.toString(), info.suspendReason)
    })
    backgroundTaskManager.on('continuousTaskActive', (info: backgroundTaskManager.ContinuousTaskActiveInfo) => {
      hilog.info(DOMAIN, TAG, 'continuousTaskActive id=%{public}d', info.id)
    })
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'on continuousTaskSuspend/Active failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
  }
}
/**
 * Web 页面是否可见（Web 侧 visibilitychange 时通过 fishnote://setPageVisible 上报）。
 * 不可见时 ArkWeb 的 JS 会被系统冻结：runJavaScript 推不进去，采集结果先入缓冲队列，
 * 回到前台（Web 上报 visible=1）再批量补传，避免整段后台记录丢失。
 */
let pageVisible: boolean = true
/**
 * 置顶胶囊功能开关（用户设置页的开关，默认开启）。
 * 关闭时：startCapsule / showCapsuleOnBackground 全部短路 ⇒ 不会再自动出现，
 * 已有窗口也会被 stopCapsule() 销毁。代价是失去「前台锚」——
 * 应用退后台后 ArkWeb 的 JS 会被冻结，采集定时器随之中断。
 */
let capsuleFeatureEnabled: boolean = true
/** 待补传给 Web 的采集结果（上限 PENDING_CAPTURE_MAX，超出丢最早的） */
let pendingCaptures: string[] = []
const PENDING_CAPTURE_MAX = 30
/** 补传时丢弃过旧的结果（超过该时长的截图已无分析价值，且会污染日报时间线） */
const PENDING_STALE_MS = 30 * 60_000
/** 批量补传间隔：逐条推送，避免一次性灌爆 ArkWeb 桥 */
const PENDING_FLUSH_GAP_MS = 150

// ===== localStorage 自动快照（防「系统清理缓存」清掉 DOM Storage 导致数据全丢）=====
// 背景：ArkWeb 的 DOM Storage（localStorage）落盘在应用沙箱 cache 目录，系统「清理缓存」
// 会连同删除（官方《管理Cookie及数据存储》：Local Storage 持久化保存在应用目录，
// web 默认目录在 cache 下），且无公开 API 把它迁移到 files 目录。
// 方案：壳侧定期把 sg-* 全量拉出、写到 filesDir/fishnote-autosave（清缓存不影响 files），
// 滚动保留 AUTOSAVE_SLOTS 份；启动时若检测到 web 数据是「清空后重新播种」（数据创建时间
// 比快照新，标记由 Web 端 migrate.ts 写入 sg-data-created-at），自动注入快照恢复。
const AUTOSAVE_DIR_NAME = 'fishnote-autosave'
const AUTOSAVE_SLOTS = 5
const AUTOSAVE_PERIOD_MS = 5 * 60_000
/** 普通触发（周期/pageEnd）最小间隔；hide/background 为关键时机不节流 */
const AUTOSAVE_MIN_GAP_MS = 60_000
const AUTOSAVE_TMP_NAME = 'snapshot.tmp'
let autosaveTimer: number | undefined = undefined
/** 记忆引擎监督周期：引擎被停/胶囊被丢后，由页面定时器把它拉回来（页面定时器随进程前台状态运行） */
const MEM_SUPERVISOR_MS = 20_000
let memSupervisorTimer: number | undefined = undefined
let autosaveBusy: boolean = false
let lastAutosaveAt: number = 0

/**
 * Web 侧主动推送（`fishnote://snapshotPut`）的分片装配缓冲。
 *
 * 为什么保留这条**反向**路径（它现在仍是主路径）：壳侧的「拉」要先把桥回传的字符串
 * 解开一层 JSON 编码（见 `unwrapJsResult`）才拿得到数据，而推送**完全不依赖返回值语义**
 * —— 数据走的是 `fishnote://` URL 参数，页面 → 壳侧那条桥一直是好的。两条路互为兜底：
 * 推送失败回退拉取，拉取失败还有推送。
 */
interface PushBuffer {
  stamp: string
  total: number
  /** Web 侧声明的总字符数：集齐后必须一致，否则说明有分片被截断 */
  len: number
  at: number
  parts: string[]
}
let pushBuffer: PushBuffer | undefined = undefined
/** 分片数上限（与 Web 侧 shellAutosave.ts 的 MAX_CHUNKS 对齐） */
const PUSH_MAX_CHUNKS = 900
/**
 * 壳侧快照链路的**版本戳**。设置页会把「Web 侧版本 × 壳侧版本」并排显示 ——
 * 目的只有一个：区分「代码没改对」和「装了旧包」。这两件事在界面上长得一样，
 * 而查错方向的代价完全不同（前者要改代码，后者只要重新构建安装）。
 * ⚠ 只要动了 Index.ets 的推送/拉取/写盘逻辑或 app/src/lib/shellAutosave.ts，就把两边一起 +1。
 * ⚠⚠ **两侧必须取同一个字面量**：早先写成 `s3` / `w3` 两条不同的串，设置页的相等判断
 * 于是恒为假、每次都快「两侧不一致」——版本戳自己成了假警报源，别再用不同前缀。
 */
const SNAP_SHELL_VERSION = 'v5'
/** 半截装配缓冲的最大存活时间：超时丢弃，避免一次丢片把内存与状态一直挂着 */
const PUSH_BUFFER_TTL_MS = 120000
/** 最近一次「Web 侧推送」成功的时刻：壳侧周期拉取据此让路（内容判重也兜底，但少写一次更干净） */
let lastPushAt: number = 0
/** 本次进程内是否已尝试过恢复：无论成败只试一次，避免注入失败时 onPageEnd 反复 reload 死循环 */
let restoreAttempted: boolean = false

/**
 * 快照载荷**排除键**（与 Web 侧 `app/src/lib/snapshotPolicy.ts` 保持同步）。
 * ⚠ `sg-interactions-migrated` 刻意**不**排除：它与 `sg-interactions` 内容必须同进同出。
 * 为什么壳侧也要一份：恢复路径会读**历史版本 Web 产物写下的**载荷，那些载荷里可能仍带
 * `sg-data-version` —— 一旦逐键写回，`migrate.ts` 发现版本不符就会清空全部 `sg-*`
 * （审计 A1：升级首启「恢复旧包 → 再清库」，数据全灭）。排除项只增不改语义，两边同步改。
 */
const SNAP_EXCLUDED_KEYS: string[] = [
  'sg-data-version',
  'sg-memory-cache',
  'sg-memory-config-cache',
  'sg-memory-aimerge-knowledge',
  'sg-metrics',
  'sg-ai-completion',
  'sg-capture-deadline',
  'sg-stats-badge-seen',
  'sg-assistant-typed',
  'sg-auto-stack-hint',
  'sg-weread-skill-tmp'
]
/** 排除的键名前缀（每次会话 / 每条记录一个键的临时态） */
const SNAP_EXCLUDED_PREFIXES: string[] = ['sg-ai-session-', 'sg-memory-mock-']
/** 该键是否允许进快照载荷 / 允许被恢复写回 */
function isSnapshotKey(name: string): boolean {
  if (name.lastIndexOf('sg-', 0) !== 0) {
    return false
  }
  for (let i = 0; i < SNAP_EXCLUDED_KEYS.length; i++) {
    if (name === SNAP_EXCLUDED_KEYS[i]) {
      return false
    }
  }
  for (let i = 0; i < SNAP_EXCLUDED_PREFIXES.length; i++) {
    if (name.lastIndexOf(SNAP_EXCLUDED_PREFIXES[i], 0) === 0) {
      return false
    }
  }
  return true
}
/** 最近一次成功上云的载荷指纹：用于内容判重（审计 E1，避免同一份载荷反复写盘/上云） */
let lastCloudPayloadSig: string = ''

// ---------------------------------------------------------------------------
// 自动记忆桥（fishnote://memory*）
//
// 契约唯一真源：app/src/lib/shellMemory.ts（Web 侧已定稿）。要点：
// - 4 个写 op（memoryConfig / memoryPutEventBlocks / memoryPutL2 / memoryProfilePut）共用
//   分片协议 seq/total/len/stamp/data，**整份替换**（原子写 tmp+rename，绝不追加）；
// - 每片回执单个 JSON 字符串 {"ok":true}，失败 {"ok":false,"err":"..."}；
// - 读 op 不在这里分片：memoryQuery 由 Web 按 offset/len 自己翻页；
// - memoryStats 是 Web 探测原生桥的唯一探针：即使引擎未启动也必须能回。
// ---------------------------------------------------------------------------

interface MemoryWriteBuffer {
  op: string
  stamp: string
  total: number
  len: number
  date: string
  version: string
  at: number
  parts: string[]
}

interface MemoryFragmentAssemble {
  complete: boolean
  err: string
  data: string
  date: string
  version: string
}

/** 分片写缓冲（按 op+stamp 区分，允许不同事务交错） */
let memoryWriteBuffers: MemoryWriteBuffer[] = []
/** 分片数上限（与 Web 侧 shellMemory.ts 的 MAX_CHUNKS 对齐） */
const MEMORY_MAX_CHUNKS = 900
/** 半截缓冲存活时间：超时丢弃，避免丢片把内存一直挂着 */
const MEMORY_BUFFER_TTL_MS = 120000
/** memoryQuery 单次最多回传的字符数（防止一次 runJavaScript 字符串过大） */
const MEMORY_QUERY_MAX_CHARS = 262144
const MEMORY_RESULT_PREFIX: string = 'results-'
const MEMORY_RESULT_SUFFIX: string = '.jsonl'

/** 桥返回值可能被 JSON 二次编码：整体是 JSON 字符串字面量时剥一层（最多两层） */
function unwrapMemoryPayload(text: string): string {
  let out: string = text
  for (let i = 0; i < 2; i++) {
    const t: string = out.trim()
    if (t.length < 2 || t.charAt(0) !== '"') {
      break
    }
    try {
      const parsed: Object = JSON.parse(t) as Object
      if (typeof parsed !== 'string') {
        break
      }
      out = parsed as string
    } catch (e) {
      break
    }
  }
  return out
}

/**
 * l0 jsonl 的 compact 读取：抹掉 thumb 的 base64 载荷（Web 拉帧卡时不需要缩略图像素），
 * 其余字段原样保留并压缩成单行 JSON。transform 是确定性的，所以 offset 翻页仍然一致。
 */
function compactL0Text(text: string): string {
  const lines: string[] = text.split('\n')
  const kept: string[] = []
  for (let i = 0; i < lines.length; i++) {
    const line: string = lines[i]
    if (line.trim() === '') {
      continue
    }
    try {
      const obj: Object = JSON.parse(line) as Object
      const rec: Record<string, Object> = obj as Record<string, Object>
      if (rec['thumb'] !== undefined && rec['thumb'] !== null) {
        rec['thumb'] = ''
      }
      // compact 只服务 Web 文本聚合：原图路径也一并抹掉，避免回传无用大字段
      if (rec['img'] !== undefined && rec['img'] !== null) {
        rec['img'] = ''
      }
      kept.push(JSON.stringify(rec))
    } catch (e) {
      kept.push(line)
    }
  }
  return kept.join('\n')
}

/** compact 拉帧：剥掉每条 items[i].thumb（base64 缩略图，Web 聚合不需要），任何异常原样返回 */
function stripFramesThumb(json: string): string {
  try {
    const rec: Record<string, Object> = JSON.parse(json) as Record<string, Object>
    const itemsObj: Object = rec['items']
    if (!Array.isArray(itemsObj)) {
      return json
    }
    const items: Object[] = itemsObj as Object[]
    for (let i = 0; i < items.length; i++) {
      const item: Record<string, Object> = items[i] as Record<string, Object>
      if (item['thumb'] !== undefined) {
        item['thumb'] = ''
      }
    }
    rec['items'] = items
    return JSON.stringify(rec)
  } catch (e) {
    return json
  }
}

/** 游标 → 日期（frameId `f_YYYYMMDDT…` / `YYYY-MM-DD` / `<date>#<line>`），解析不出返回空串 */
function memoryCursorDateKey(cursor: string): string {
  if (cursor === '') {
    return ''
  }
  const hashAt: number = cursor.indexOf('#')
  const head: string = hashAt >= 0 ? cursor.substring(0, hashAt) : cursor
  if (head.startsWith('f_') && head.length >= 10) {
    const compact: string = head.substring(2, 10)
    if (/^[0-9]{8}$/.test(compact)) {
      const key: string = compact.substring(0, 4) + '-' + compact.substring(4, 6) + '-' + compact.substring(6, 8)
      if (key.length === 10) {
        return key
      }
    }
    return ''
  }
  if (head.length === 10) {
    return head
  }
  return ''
}

/**
 * 分片装配：集齐后校验 UTF-16 总长 len，不符整体作废（返回 err='len-mismatch'）。
 * ⚠ 边界用 !(x>=n) 写法：参数缺失时 parseInt 是 NaN，普通大小比较会让 NaN 混过关。
 */
function assembleMemoryFragment(op: string, seq: number, total: number, len: number,
  stamp: string, date: string, version: string, data: string): MemoryFragmentAssemble {
  const out: MemoryFragmentAssemble = { complete: false, err: '', data: '', date: date, version: version }
  if (stamp === '' || !(total > 0) || total > MEMORY_MAX_CHUNKS || !(seq >= 0) || !(seq < total)) {
    out.err = 'bad chunk meta seq=' + seq.toString() + ' total=' + total.toString()
    return out
  }
  const now: number = Date.now()
  const alive: MemoryWriteBuffer[] = []
  for (let i = 0; i < memoryWriteBuffers.length; i++) {
    if (now - memoryWriteBuffers[i].at <= MEMORY_BUFFER_TTL_MS) {
      alive.push(memoryWriteBuffers[i])
    }
  }
  memoryWriteBuffers = alive
  let idx: number = -1
  for (let i = 0; i < memoryWriteBuffers.length; i++) {
    const b: MemoryWriteBuffer = memoryWriteBuffers[i]
    if (b.op === op && b.stamp === stamp && b.total === total) {
      idx = i
      break
    }
  }
  if (idx < 0) {
    const parts: string[] = []
    for (let i = 0; i < total; i++) {
      parts.push('')
    }
    const fresh: MemoryWriteBuffer = {
      op: op, stamp: stamp, total: total, len: len, date: date, version: version, at: now, parts: parts
    }
    memoryWriteBuffers.push(fresh)
    idx = memoryWriteBuffers.length - 1
  }
  const buf: MemoryWriteBuffer = memoryWriteBuffers[idx]
  buf.parts[seq] = data
  buf.at = now
  if (date !== '') {
    buf.date = date
  }
  if (version !== '') {
    buf.version = version
  }
  let have: number = 0
  for (let i = 0; i < buf.total; i++) {
    if (buf.parts[i] === '') {
      break
    }
    have = i + 1
  }
  if (have < buf.total) {
    return out
  }
  let joined: string = ''
  for (let i = 0; i < buf.total; i++) {
    joined += buf.parts[i]
  }
  // 集齐即移除缓冲（成功失败都移除，坏事务不占内存）
  const rest: MemoryWriteBuffer[] = []
  for (let i = 0; i < memoryWriteBuffers.length; i++) {
    const b: MemoryWriteBuffer = memoryWriteBuffers[i]
    if (b.op !== buf.op || b.stamp !== buf.stamp) {
      rest.push(b)
    }
  }
  memoryWriteBuffers = rest
  if (buf.len > 0 && joined.length !== buf.len) {
    out.err = 'len-mismatch'
    return out
  }
  out.data = unwrapMemoryPayload(joined)
  out.date = buf.date
  out.version = buf.version
  out.complete = true
  return out
}

/**
 * 桥调用的硬超时。runJavaScript 的回调在页面重载 / 导航的临界点上**不保证一定会回来**，
 * 而快照用它做互斥（autosaveBusy）—— 回调不回来就会把互斥量永久占住，之后每次快照都在
 * 守卫处直接 return（早期实现连日志都没有），表现就是「快照永远 0 份，hilog 里也 grep 不到」。
 * 所以每一处 runJavaScript 都必须带超时，超时后照常走清理流程。
 */
const RUN_JS_TIMEOUT_MS = 15000

/** 单次快照尝试的结果（设置页「立即备份一次」按钮直接拿它弹提示） */
interface AutosaveAttempt {
  ok: boolean
  /** 走到哪一步：guard-* / pull-failed / write-failed / exception / ok */
  stage: string
  /** 拉回来的载荷长度（0 = 没拉到） */
  pullLen: number
  /** 落盘字节数（失败为 0） */
  bytes: number
  /** 写入槽位（失败为 -1；**0 是合法槽位**，判断必须用 >= 0） */
  slot: number
  /** 载荷怎么拿到的 + 怎么落盘的：single|chunked / rename|direct */
  via: string
  err: string
}

/**
 * 快照链路的现场记录。**这是这条链路唯一能在应用内看到的失败证据**：
 * 它失败的方式几乎都是静默的，而「没触发」和「失败了」在设置页长得一模一样
 * （都是「没有找到任何本地快照」）。把最近一次尝试的阶段与原因记下来直接显示，
 * 就不用连 hdc 捞 hilog 才能定位。
 */
interface AutosaveDiag {
  attempts: number
  okCount: number
  lastReason: string
  lastStage: string
  lastErr: string
  lastPullLen: number
  lastBytes: number
  lastSlot: number
  lastVia: string
  lastEndAt: number
}

let autosaveDiag: AutosaveDiag = {
  attempts: 0, okCount: 0, lastReason: '', lastStage: 'never', lastErr: '',
  lastPullLen: 0, lastBytes: 0, lastSlot: -1, lastVia: '', lastEndAt: 0
}

/** 记录一次尝试（失败与成功都留痕，否则「没触发」和「失败」分不开） */
function noteAutosave(reason: string, stage: string, err: string, pullLen: number,
  bytes: number, slot: number, via: string): void {
  autosaveDiag.attempts = autosaveDiag.attempts + 1
  autosaveDiag.lastReason = reason
  autosaveDiag.lastStage = stage
  autosaveDiag.lastErr = err
  autosaveDiag.lastPullLen = pullLen
  autosaveDiag.lastBytes = bytes
  autosaveDiag.lastSlot = slot
  autosaveDiag.lastVia = via
  autosaveDiag.lastEndAt = Date.now()
  if (stage === 'ok') {
    autosaveDiag.okCount = autosaveDiag.okCount + 1
  }
}

/**
 * runJavaScript 的带超时封装。用 Promise 而不是 AsyncCallback 就是为了能配合 await + 超时；
 * 无论成功、报错还是超时，调用方都会继续往下走（放掉互斥量），不会把链路锁死。
 */
function runJsWithTimeout(wc: webview.WebviewController, script: string, timeoutMs: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let done = false
    const timer = setTimeout(() => {
      if (done) {
        return
      }
      done = true
      reject(new Error('runJavaScript timeout ' + timeoutMs.toString() + 'ms'))
    }, timeoutMs)
    try {
      wc.runJavaScript(script, (err, data) => {
        if (done) {
          return
        }
        done = true
        clearTimeout(timer)
        if (err) {
          reject(err)
        } else {
          resolve(data ?? '')
        }
      })
    } catch (e) {
      if (!done) {
        done = true
        clearTimeout(timer)
        reject(e)
      }
    }
  })
}

/**
 * 拉取 web 端全部 sg-* localStorage（__k 为键名清单，其余为键值）。
 * 除键值外还带回三条**现场事实**：`__len` 存储里键总数、`__sample` 前 3 个键名（不限前缀）、
 * `__err` 脚本自身抛的异常。有了它们，「拉到空清单」才能分清是「存储里真没有」、
 * 「键名前缀不是 sg-」还是「这个上下文根本读不到 storage」—— 否则只有一句 no-keys。
 */
const AUTOSAVE_PULL_SCRIPT =
  `(function(){var o={__k:[],__len:-1,__sample:[],__err:''};try{var n=localStorage.length;o.__len=n;` +
  `for(var i=0;i<n;i++){var k=localStorage.key(i);if(i<3&&k){o.__sample.push(k);}` +
  `if(k&&k.lastIndexOf('sg-',0)===0){o.__k.push(k);o[k]=localStorage.getItem(k);}}}` +
  `catch(e){o.__err=String(e);}return JSON.stringify(o);})()`

/** 读取 web 端数据生命周期标记（migrate.ts 写入） */
const AUTOSAVE_CHECK_SCRIPT =
  `(function(){try{return JSON.stringify({cat:localStorage.getItem('sg-data-created-at')||''});}catch(e){return '{}';}})()`

/** 启动恢复检查结果 */
interface AutosaveCheck {
  cat: string
}

/**
 * 分片拉取脚本（单次拉全量的桥返回值可能有好几兆，这条路不确定；分片每次只回一个小字符串）。
 * ② 的值刻意再 JSON.stringify 一层：getItem 的原文不一定本身是合法 JSON（例如纯 ISO 日期
 * 字符串），而桥会把回传的 string 当 JSON 处理 —— 套一层引号才能保证它永远是合法 JSON。
 * 与全量脚本一样带回 `__len`/`__err`（**不要**再 `catch(e){}` 把异常吞掉）。
 */
const AUTOSAVE_KEYS_SCRIPT =
  `(function(){var o={__keys:[],__len:-1,__err:''};try{var n=localStorage.length;o.__len=n;` +
  `for(var i=0;i<n;i++){var k=localStorage.key(i);if(k&&k.lastIndexOf('sg-',0)===0){o.__keys.push(k);}}}` +
  `catch(e){o.__err=String(e);}return JSON.stringify(o);})()`

/**
 * 拉取脚本的返回结构（全量与分片共用）。
 * ⚠ 键清单只声明 `__k`/`__keys` 这两个**合法标识符**；`sg-` 键名带连字符，ArkTS 对
 * 接口下标访问的支持不明确，所以拼载荷时用 `JSON.stringify` 拼字符串而不是解析这些键。
 */
interface AutosaveProbeShape {
  __k?: Object[]
  __keys?: Object[]
  __len?: number
  __sample?: Object[]
  __err?: string
}

/** 把现场事实拼成一句可读的诊断（放进 stage 的 err 里，设置页/弹窗都能看到） */
function probeFacts(tag: string, p: AutosaveProbeShape): string {
  const len = p.__len === undefined ? -1 : p.__len
  let s = tag + '(len=' + len.toString()
  const smp = p.__sample
  if (smp !== undefined && smp.length > 0) {
    s += ' sample=' + smp.join('|')
  }
  const e = p.__err
  if (e !== undefined && e !== '') {
    s += ' err=' + e
  }
  return s + ')'
}

/** 单键取值（分片拉取第二步的返回结构；值套一层对象是为了避开 ArkTS 对基本类型断言的限制） */
interface AutosaveValue {
  v?: string
}

function autosaveValueScript(key: string): string {
  return `(function(){try{return JSON.stringify({v:localStorage.getItem(${JSON.stringify(key)})});}catch(e){return '{}';}})()`
}

/** 自动快照目录（filesDir 下，系统清理缓存不会删除） */
function autosaveDir(): string {
  const dir = (shellContext ? shellContext.filesDir : '') + '/' + AUTOSAVE_DIR_NAME
  try {
    if (!fs.accessSync(dir)) {
      fs.mkdirSync(dir, true)
    }
  } catch (_) {
    // accessSync 抛错（目录不存在等）也兜底建目录
    try { fs.mkdirSync(dir, true) } catch (e2) {
      const err2 = e2 as BusinessError
      hilog.warn(DOMAIN, TAG, 'autosave mkdir failed: %{public}d %{public}s', err2.code, err2.message)
    }
  }
  return dir
}

function snapshotSlotPath(dir: string, idx: number): string {
  return dir + '/snapshot-' + idx.toString() + '.json'
}

/** 选写入槽位：优先缺失槽，否则 mtime 最旧的槽（滚动保留最近 N 份） */
function pickVictimSlot(dir: string): number {
  let victim = 0
  let oldest = Number.MAX_VALUE
  for (let i = 0; i < AUTOSAVE_SLOTS; i++) {
    const p = snapshotSlotPath(dir, i)
    try {
      if (!fs.accessSync(p)) {
        return i
      }
      const mtime = fs.statSync(p).mtime
      if (mtime < oldest) {
        oldest = mtime
        victim = i
      }
    } catch (_) {
      return i
    }
  }
  return victim
}

/** 最近一次落盘走的路径：rename=原子写成功 direct=原子写失败后降级直写 dedup=内容未变复用旧槽位 */
let lastWriteVia: string = ''
/** 最近一次成功写入的载荷指纹 / 槽位 / 时刻（用于内容判重） */
let lastWrittenSig: string = ''
let lastWrittenSlot: number = -1
let lastWrittenAt: number = 0
/** 内容未变时允许复用同一槽位的时间窗（超过则照写一份，保留时间上的锚点） */
const SAME_PAYLOAD_REUSE_MS = 30 * 60_000

/**
 * 载荷指纹：长度 + 抽样哈希。抽样而不是全量比较，是因为载荷可能有几兆 —— 为了判重把它
 * 完整哈希两遍不值；步长带进指纹，内容一变几乎必然命中。
 */
function payloadSig(json: string): string {
  let h = 0
  const n = json.length
  const step = n > 4096 ? Math.floor(n / 4096) : 1
  for (let i = 0; i < n; i += step) {
    h = (h * 31 + json.charCodeAt(i)) | 0
  }
  return n.toString() + ':' + h.toString()
}

/**
 * 快照 JSON 落盘。返回落到的槽位号（**-1 = 失败；0 是合法槽位**，调用方必须用 >= 0 判断）。
 * 首选 tmp + rename（原子，避免读到写了一半的文件）；rename 失败则降级为直接写目标文件
 * —— 牺牲一点原子性换取「至少有一份数据」，实际走没走降级记在 lastWriteVia 里。
 *
 * ⚠ **内容判重**：载荷与上一次完全相同就不占新槽位。现在有两个写入者（壳侧定时拉取 +
 * Web 侧主动推送），同一分钟里被写两次是常态 —— 不做判重的话「滚动 5 份」的时间跨度
 * 会被同内容的副本吃掉一半（用户反复切后台时更明显）。
 */
function writeSnapshotFile(json: string): number {
  try {
    if (!shellContext) {
      lastWriteVia = ''
      return -1
    }
    const sig = payloadSig(json)
    if (sig === lastWrittenSig && lastWrittenSlot >= 0 && Date.now() - lastWrittenAt < SAME_PAYLOAD_REUSE_MS) {
      lastWriteVia = 'dedup'
      hilog.info(DOMAIN, TAG, 'autosave dedup: payload unchanged, reuse slot %{public}d', lastWrittenSlot)
      return lastWrittenSlot
    }
    const dir = autosaveDir()
    const victim = pickVictimSlot(dir)
    const target = snapshotSlotPath(dir, victim)
    const tmp = dir + '/' + AUTOSAVE_TMP_NAME
    try {
      const file = fs.openSync(tmp, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
      try {
        fs.writeSync(file.fd, json)
      } finally {
        fs.closeSync(file)
      }
      try { fs.unlinkSync(target) } catch (_) { /* 目标不存在则忽略 */ }
      fs.renameSync(tmp, target)
      lastWriteVia = 'rename'
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'autosave tmp+rename failed: %{public}d %{public}s -> direct write',
        err.code, err.message)
      const f2 = fs.openSync(target, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
      try {
        fs.writeSync(f2.fd, json)
      } finally {
        fs.closeSync(f2)
      }
      lastWriteVia = 'direct'
    }
    hilog.info(DOMAIN, TAG, 'autosave written: %{public}d bytes -> slot %{public}d via %{public}s',
      json.length, victim, lastWriteVia)
    lastWrittenSig = sig
    lastWrittenSlot = victim
    lastWrittenAt = Date.now()
    return victim
  } catch (e) {
    const err = e as BusinessError
    lastWriteVia = ''
    hilog.warn(DOMAIN, TAG, 'writeSnapshotFile failed: %{public}d %{public}s', err.code, err.message)
    return -1
  }
}

/**
 * 解开桥对**字符串返回值**额外加的一层 JSON 编码。
 *
 * ⚠⚠ **真机实证（2026-09-13）**：脚本 `return JSON.stringify(o)` 时，回调拿到的 `data`
 * **不是** `{"__k":[...]}` 原文，而是它的 **JSON 字面量形式** —— `"{\"__k\":[...]}"`
 * （外层带引号、内部引号被转义）。依据是官方那句「前端页面传到应用侧的 string 数据类型
 * 会被视为 JSON 格式的数据，需要调用 JSON.parse 反序列化」：桥把脚本结果按 JSON 序列化了一次。
 *
 * 不还原就会演化出三个**看起来完全不同**的假象，而它们其实是同一个原因：
 *   ① 大载荷被判成「不是以 `{` 开头」（实测 `single(len=895564 unparsable)` —— 数据明明回来了）；
 *   ② 分片键清单脚本解析出来的是一个**字符串**，于是 `__len`/`__err` 读不到（表现为 `len=-1` 却不报错）；
 *   ③ 启动自动恢复的 `curCat` 永远是空 ⇒ **自动恢复从来没生效过**。
 *
 * 兼容两种行为：已经是 `{...}` 就直接返回，只有「看起来是带引号的 JSON 字符串字面量」时才剥一层
 * （合法载荷以 `{` 开头，永远不会误判）。最多剥两层，防止哪天桥改成双重包装。
 */
function unwrapJsResult(raw: string): string {
  let s = raw
  for (let i = 0; i < 2; i++) {
    const t = s.trim()
    if (t.length > 1 && t.startsWith('"') && t.endsWith('"')) {
      try {
        s = String(JSON.parse(t))
      } catch (_) {
        return s
      }
    } else {
      return s
    }
  }
  return s
}

/**
 * 拉取结果 */
interface AutosavePull {
  ok: boolean
  payload: string
  via: string
  err: string
}

/**
 * 从 Web 端拉出全部 sg-* 并拼成载荷 JSON（结构：`{"__k":[键名...],键名:值...}`）。
 * ① 先用一条脚本一次拿全量（快，且是同一时刻的一致快照）；
 * ② 拿不到（null / 空 / 畸形 / 超时 / 脚本自己报错）再退化为「先列键名、再逐个取值」，
 *    每次只回一个小字符串，绕开「大返回值」这条不确定路径。
 *
 * ⚠ 两条路都会把自己的现场事实（`len`=存储里键总数、`sample`=前几个键名、`err`=脚本异常）
 * 拼进 err 里。真机实测「壳侧拉到空清单」时，正是这几条事实区分开了
 * 「存储真空」/「前缀不对」/「这个上下文读不到 storage」—— 只报一句 no-keys 是查不动的。
 */
async function pullWebStorage(wc: webview.WebviewController): Promise<AutosavePull> {
  let first = ''
  try {
    first = unwrapJsResult(await runJsWithTimeout(wc, AUTOSAVE_PULL_SCRIPT, RUN_JS_TIMEOUT_MS))
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'autosave pull single failed: %{public}d %{public}s',
      err.code ?? -1, err.message ?? String(e))
  }
  let facts = ''
  if (first.length > 2 && first.startsWith('{')) {
    let probe: AutosaveProbeShape | undefined = undefined
    try {
      probe = JSON.parse(first) as AutosaveProbeShape
    } catch (_) {
      probe = undefined
    }
    if (probe !== undefined) {
      facts = probeFacts('single', probe)
      const perr = probe.__err
      if (perr !== undefined && perr !== '') {
        // 脚本自己抛了异常（多为读不到 localStorage）：**绝不写半截数据**，直接判失败
        return { ok: false, payload: '', via: 'single', err: 'script-error ' + facts }
      }
      const ks = probe.__k
      if (ks !== undefined && ks.length > 0) {
        return { ok: true, payload: first, via: 'single', err: '' }
      }
      // 键清单为空：不写空快照（那会把 5 个滚动槽位刷成空），继续走分片做第二次独立确认
    }
  } else {
    facts = 'single(len=' + first.length.toString() + ' head=' + first.substring(0, 20) + ')'
  }
  hilog.warn(DOMAIN, TAG, 'autosave pull single unusable (%{public}s), fallback to chunked', facts)
  let keysRaw = ''
  try {
    keysRaw = unwrapJsResult(await runJsWithTimeout(wc, AUTOSAVE_KEYS_SCRIPT, RUN_JS_TIMEOUT_MS))
  } catch (e) {
    const err = e as BusinessError
    return { ok: false, payload: '', via: 'chunked', err: facts + ' chunked(keys:' + (err.code ?? -1).toString() + ')' }
  }
  const keys: string[] = []
  try {
    const parsed = JSON.parse(keysRaw) as AutosaveProbeShape
    facts += ' ' + probeFacts('chunked', parsed)
    const cerr = parsed.__err
    if (cerr !== undefined && cerr !== '') {
      return { ok: false, payload: '', via: 'chunked', err: 'script-error ' + facts }
    }
    const arr = parsed.__keys
    if (arr !== undefined) {
      for (let i = 0; i < arr.length; i++) {
        const name = String(arr[i])
        // 与 Web 侧 payload 白名单同源：版本键 / 缓存键不进载荷（旧 Web 产物仍会吐出它们）
        if (isSnapshotKey(name)) {
          keys.push(name)
        }
      }
    }
  } catch (_) {
    return { ok: false, payload: '', via: 'chunked', err: facts + ' chunked(unparsable len=' + keysRaw.length.toString() + ')' }
  }
  if (keys.length === 0) {
    return { ok: false, payload: '', via: 'chunked', err: 'no-keys ' + facts }
  }
  let out = '{"__k":['
  for (let i = 0; i < keys.length; i++) {
    out += (i > 0 ? ',' : '') + JSON.stringify(keys[i])
  }
  out += ']'
  for (let i = 0; i < keys.length; i++) {
    let vraw = ''
    try {
      vraw = unwrapJsResult(await runJsWithTimeout(wc, autosaveValueScript(keys[i]), RUN_JS_TIMEOUT_MS))
    } catch (e) {
      const err = e as BusinessError
      return { ok: false, payload: '', via: 'chunked', err: `value[${keys[i]}]:${err.code ?? -1}` }
    }
    let raw = ''
    try {
      // 脚本回传的是 {"v":值} 结构（见 autosaveValueScript 的说明）
      const parsedV = JSON.parse(vraw) as AutosaveValue
      raw = parsedV.v ?? ''
    } catch (_) {
      raw = ''
    }
    out += ',' + JSON.stringify(keys[i]) + ':' + JSON.stringify(raw)
  }
  out += '}'
  return { ok: true, payload: out, via: 'chunked', err: '' }
}

/**
 * 从 web 拉取 sg-* localStorage 并落盘快照，成功后顺手刷新上云载荷。
 * reason 仅用于日志定位：hide=页面隐藏（web JS 尚存活，最可靠） background=UIAbility 退后台
 * pageEnd=页面加载完成 periodic=5 分钟周期 manual=设置页「立即备份一次」。
 * manual=true 时忽略周期节流（用户点了就是要现在写一份）。
 *
 * ⚠ 本函数**任何分支都必须留痕**（hilog + autosaveDiag）：它是数据兜底链路的唯一入口，
 * 静默返回会让「快照 0 份」变成一个查不动的现象（历史教训）。
 */
async function snapshotWebStorage(reason: string, manual: boolean = false): Promise<AutosaveAttempt> {
  const wc = webController
  let guard = ''
  if (wc === undefined) {
    guard = 'guard-no-webview'
  } else if (shellContext === undefined) {
    guard = 'guard-no-context'
  } else if (autosaveBusy) {
    guard = 'guard-busy'
  } else if (!manual && reason === 'periodic' && Date.now() - lastAutosaveAt < AUTOSAVE_MIN_GAP_MS) {
    guard = 'guard-throttled'
  }
  if (guard !== '') {
    if (guard === 'guard-throttled') {
      // 节流是正常行为，不算一次尝试（也不能覆盖上一次的真实失败现场）
      const t: AutosaveAttempt = { ok: false, stage: guard, pullLen: 0, bytes: 0, slot: -1, via: '', err: guard }
      return t
    }
    hilog.warn(DOMAIN, TAG, 'autosave skipped(%{public}s): %{public}s', reason, guard)
    noteAutosave(reason, guard, guard, 0, 0, -1, '')
    const g: AutosaveAttempt = { ok: false, stage: guard, pullLen: 0, bytes: 0, slot: -1, via: '', err: guard }
    return g
  }
  autosaveBusy = true
  try {
    const pull = await pullWebStorage(wc as webview.WebviewController)
    if (!pull.ok) {
      hilog.warn(DOMAIN, TAG, 'autosave pull(%{public}s) failed: %{public}s', reason, pull.err)
      noteAutosave(reason, 'pull-failed', pull.err, 0, 0, -1, pull.via)
      const f: AutosaveAttempt = { ok: false, stage: 'pull-failed', pullLen: 0, bytes: 0, slot: -1, via: pull.via, err: pull.err }
      return f
    }
    const slot = writeSnapshotFile(pull.payload)
    if (slot < 0) {
      noteAutosave(reason, 'write-failed', 'writeSnapshotFile returned -1 (见 hilog)', pull.payload.length, 0, -1, pull.via)
      const f: AutosaveAttempt = { ok: false, stage: 'write-failed', pullLen: pull.payload.length, bytes: 0, slot: -1, via: pull.via, err: 'writeSnapshotFile failed' }
      return f
    }
    lastAutosaveAt = Date.now()
    // 同步刷新云备份载荷：系统备份恢复框架只会搬 fishnote-cloud/latest.json，
    // 必须与最新快照同源，否则上云的内容会落后于本地（详见「华为云空间备份」段）
    writeCloudBackup(pull.payload)
    const via = pull.via + '/' + lastWriteVia
    noteAutosave(reason, 'ok', '', pull.payload.length, pull.payload.length, slot, via)
    const okr: AutosaveAttempt = { ok: true, stage: 'ok', pullLen: pull.payload.length, bytes: pull.payload.length, slot: slot, via: via, err: '' }
    return okr
  } catch (e) {
    const err = e as BusinessError
    const msg = `${err.code ?? -1}:${err.message ?? String(e)}`
    hilog.warn(DOMAIN, TAG, 'snapshotWebStorage(%{public}s) failed: %{public}s', reason, msg)
    noteAutosave(reason, 'exception', msg, 0, 0, -1, '')
    const f: AutosaveAttempt = { ok: false, stage: 'exception', pullLen: 0, bytes: 0, slot: -1, via: '', err: msg }
    return f
  } finally {
    autosaveBusy = false
  }
}

/** fishnote://snapshotNow?req=xxx → 立刻写一份快照（设置页「立即备份一次」，兼作链路诊断） */
async function snapshotNowJson(): Promise<string> {
  return JSON.stringify(await snapshotWebStorage('manual', true))
}

/** 读取数据创建时间早于 curCat 的快照中 mtime 最新的那份（无则返回 ''） */
function readRestoreSnapshot(curCat: string): string {
  try {
    const dir = autosaveDir()
    let newestPath = ''
    let newestMtime = -1
    for (let i = 0; i < AUTOSAVE_SLOTS; i++) {
      const p = snapshotSlotPath(dir, i)
      try {
        if (!fs.accessSync(p)) {
          continue
        }
        const st = fs.statSync(p)
        if (st.mtime <= newestMtime) {
          continue
        }
        const opt: ReadTextOptions = { length: Math.max(st.size, 1) }
        const raw = fs.readTextSync(p, opt)
        // 过滤掉与当前数据同一生命周期的快照（恢复只针对「清空后重新播种」）
        let snapCat = ''
        try {
          const snap = JSON.parse(raw) as Record<string, Object>
          const v = snap['sg-data-created-at']
          if (typeof v === 'string') {
            snapCat = String(v)
          }
        } catch (_) {
          continue // 快照损坏，跳过
        }
        if (!snapCat || snapCat >= curCat) {
          continue
        }
        newestMtime = st.mtime
        newestPath = p
      } catch (_) {
        continue
      }
    }
    if (!newestPath) {
      return ''
    }
    const st2 = fs.statSync(newestPath)
    const opt2: ReadTextOptions = { length: Math.max(st2.size, 1) }
    return fs.readTextSync(newestPath, opt2)
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'readRestoreSnapshot failed: %{public}d %{public}s', err.code, err.message)
    return ''
  }
}

/**
 * 启动时检测并自动恢复：
 * sg-data-created-at（web 数据生命周期起点）比快照里的新 ⇒ 当前数据是清空后重新播种的
 * ⇒ 把快照内全部 sg-* 写回 localStorage 并 reload。同一生命周期内（cat 相等）绝不恢复，
 * 避免用旧快照覆盖正在使用的真实数据。
 */
async function restoreAutosaveIfNeeded(): Promise<void> {
  const wc = webController
  if (restoreAttempted || !wc || !shellContext) {
    return
  }
  restoreAttempted = true
  try {
    const checkRaw = unwrapJsResult(await runJsWithTimeout(wc, AUTOSAVE_CHECK_SCRIPT, RUN_JS_TIMEOUT_MS))
    let curCat = ''
    try {
      const check = JSON.parse(checkRaw) as AutosaveCheck
      curCat = check.cat ?? ''
    } catch (_) { /* 保持空串 */ }
    if (!curCat) {
      // 老版本 web（无 created-at 标记）或读取异常：不自动恢复，避免误覆盖
      hilog.info(DOMAIN, TAG, 'autosave restore skip: no curCat')
      return
    }
    // 两个恢复源：① 本机滚动的自动快照 ② 系统「云备份 / 数据克隆」还原回来的云备份载荷。
    // 优先本机快照（同源更新的那份通常一样新，保持既有行为不变）。
    let snapRaw = readRestoreSnapshot(curCat)
    let fromCloud = false
    if (!snapRaw) {
      snapRaw = readCloudRestoreSnapshot(curCat)
      fromCloud = snapRaw !== ''
    }
    if (!snapRaw) {
      hilog.info(DOMAIN, TAG, 'autosave restore skip: no older snapshot')
      return
    }
    // 注入恢复：整包 JSON 作为 JS 字符串字面量传入（天然转义），逐键写回后 reload。
    // 云备份来源额外留一个一次性提示键，让 Web 端 reload 后能弹一次「已从云空间恢复」。
    const mark = fromCloud
      ? `localStorage.setItem('${CLOUD_JUST_RESTORED_KEY}',JSON.stringify({source:'cloud',keys:ks.length,at:Date.now()}));`
      : ''
    // 排除键清单编成 JS 字面量注入：**旧载荷里的 sg-data-version 必须在写回前丢掉**，
    // 否则 migrate.ts 版本不符会清空全部数据（A1）。判定逻辑与 isSnapshotKey 等价。
    const skipKeysJs = JSON.stringify(SNAP_EXCLUDED_KEYS)
    const skipPrefixesJs = JSON.stringify(SNAP_EXCLUDED_PREFIXES)
    const inject =
      `(function(){try{var d=JSON.parse(${JSON.stringify(snapRaw)});var ks=d.__k||[];` +
      `var sk=${skipKeysJs};var sp=${skipPrefixesJs};` +
      `for(var i=0;i<ks.length;i++){var k=ks[i];if(sk.indexOf(k)>=0){continue;}var hit=false;` +
      `for(var j=0;j<sp.length;j++){if(k.lastIndexOf(sp[j],0)===0){hit=true;break;}}if(hit){continue;}` +
      `var v=d[k];if(typeof v==='string'){localStorage.setItem(k,v);}}` +
      mark +
      `}catch(e){return 'err:'+e;}location.reload();return 'ok';})()`
    await runJsWithTimeout(wc, inject, RUN_JS_TIMEOUT_MS)
    if (fromCloud) {
      // 消费掉这次「外部还原」信号，避免设置页反复提示有待恢复的备份
      syncCloudMetaFromDisk()
    }
    hilog.info(DOMAIN, TAG, 'autosave restored: snapCat < curCat, cloud=%{public}s, reloaded',
      fromCloud.toString())
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'restoreAutosaveIfNeeded failed: %{public}d %{public}s',
      err.code ?? -1, err.message ?? String(e))
  }
}

/**
 * 清除全部自动快照（Web 端「清空全部数据」时经 fishnote://purgeAutosave 调用）。
 *
 * ⚠ 必须**连同云备份载荷一起清**：云载荷（fishnote-cloud/latest.json）也是启动自动恢复的
 * 一个来源，若只清 fishnote-autosave，用户点完「清空全部数据」重启后，壳侧照样会按
 * 「当前数据比备份新」的判据把旧数据从云载荷倒灌回来 —— 清空功能将形同虚设。
 * （这正是 Web 侧调用本桥的原因，见 DataSection.tsx 的 doReset。）
 */
function purgeAutosaveDir(): void {
  try {
    const dir = autosaveDir()
    for (let i = 0; i < AUTOSAVE_SLOTS; i++) {
      try { fs.unlinkSync(snapshotSlotPath(dir, i)) } catch (_) { /* 不存在则忽略 */ }
    }
    try { fs.unlinkSync(dir + '/' + AUTOSAVE_TMP_NAME) } catch (_) { /* 忽略 */ }
    // 云备份载荷 + 本机指纹：一并清掉，避免清空后被自动恢复抵消
    try { fs.unlinkSync(cloudDir() + '/' + CLOUD_LATEST_FILE) } catch (_) { /* 忽略 */ }
    try { fs.unlinkSync(cloudDir() + '/latest.tmp') } catch (_) { /* 忽略 */ }
    try { fs.unlinkSync(cloudStateDir() + '/' + CLOUD_META_FILE) } catch (_) { /* 忽略 */ }
    // 端云文件协同副本也要撤下：否则用户「清空全部数据」后，云空间那份还会同步回来
    const syncDir = cloudSyncDir()
    if (syncDir) {
      try { fs.unlinkSync(syncDir + '/' + CLOUD_LATEST_FILE) } catch (_) { /* 忽略 */ }
      try { fs.unlinkSync(syncDir + '/' + CLOUD_LATEST_FILE + '.tmp') } catch (_) { /* 忽略 */ }
    }
    lastAutosaveAt = 0
    hilog.info(DOMAIN, TAG, 'autosave + cloud backup + cloud sync copy purged (intentional reset)')
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'purgeAutosaveDir failed: %{public}d %{public}s', err.code, err.message)
  }
}

// ===== 快照查看 / 手动恢复（设置页「从本地快照恢复」）=====
// 动机：自动恢复只在「当前数据是清空后重新播种」时触发，且快照若缺 sg-data-created-at
// 会被判定为不可用而跳过。数据出事后必须有一个不依赖启发式的、用户自己按得动的恢复入口。

/** 单个快照槽位元信息 */
interface SnapshotSlotInfo {
  idx: number
  mtime: number
  size: number
  /** 快照包含的 sg-* 键数量（0 = 无 __k 键清单，老版本 web 写入） */
  keys: number
  /** JSON 可解析（可恢复） */
  valid: boolean
}

/** 快照清单返回值 */
interface SnapshotListResult {
  ok: boolean
  dir: string
  count: number
  slots: SnapshotSlotInfo[]
  err: string
  /**
   * 链路现场（见 AutosaveDiag）。设置页直接把它显示成一行诊断 ——
   * 「一个槽位都没有」时，这一行才说得清是没触发、被守卫拦下、拉取失败还是写盘失败。
   */
  diag: AutosaveDiag
  /** 上下文 / 控制器是否就绪（任一为 false，快照一定写不出来） */
  ctxReady: boolean
  webviewReady: boolean
  /** filesDir 实际路径（排查「到底写到哪儿去了」最直接的一条） */
  ctxDir: string
  /** 壳侧快照链路版本戳（与 Web 侧 SNAP_WEB_VERSION 对照 ⇒ 判断装的是不是新包） */
  ver: string
}

/**
 * 快照 JSON 里我们真正要用到的字段。
 * ⚠ 只声明 `__k` 这一个**合法标识符**属性：数据生命周期标记 `sg-data-created-at`
 * 带连字符必须用下标访问（`snap['sg-data-created-at']`），而 ArkTS 对带连字符键名的
 * 接口下标访问支持不明确，索性不解析它——恢复是用户显式点的，本来就不需要这个判据。
 */
interface SnapshotProbe {
  /** 快照包含的 sg-* 键名清单 */
  __k?: Object[]
}

/** 解析快照取出键清单；解析失败返回 null */
function probeSnapshot(raw: string): SnapshotProbe | null {
  try {
    return JSON.parse(raw) as SnapshotProbe
  } catch (_) {
    return null
  }
}

/** 读取指定槽位原文（不存在/空/读取失败返回 ''） */
function readSnapshotSlotRaw(idx: number): string {
  if (idx < 0 || idx >= AUTOSAVE_SLOTS) {
    return ''
  }
  try {
    const p = snapshotSlotPath(autosaveDir(), idx)
    if (!fs.accessSync(p)) {
      return ''
    }
    const st = fs.statSync(p)
    if (st.size <= 2) {
      return ''
    }
    const opt: ReadTextOptions = { length: st.size }
    return fs.readTextSync(p, opt)
  } catch (_) {
    return ''
  }
}

/** 列出壳侧全部本地快照（含损坏槽位，便于判断「到底有没有备份」） */
function listAutosaveSnapshots(): string {
  const slots: SnapshotSlotInfo[] = []
  let dir = ''
  let errMsg = ''
  try {
    dir = autosaveDir()
    for (let i = 0; i < AUTOSAVE_SLOTS; i++) {
      const p = snapshotSlotPath(dir, i)
      try {
        if (!fs.accessSync(p)) {
          continue
        }
        const st = fs.statSync(p)
        const raw = readSnapshotSlotRaw(i)
        let keys = 0
        let valid = false
        const snap = probeSnapshot(raw)
        if (snap !== null) {
          const ks = snap.__k
          if (ks !== undefined) {
            keys = ks.length
          }
          valid = true
        }
        const info: SnapshotSlotInfo = { idx: i, mtime: st.mtime > 1e12 ? st.mtime : Math.round(st.mtime * 1000), size: st.size, keys: keys, valid: valid }
        slots.push(info)
      } catch (_) {
        continue
      }
    }
  } catch (e) {
    const err = e as BusinessError
    errMsg = `${err.code}:${err.message}`
    hilog.warn(DOMAIN, TAG, 'listAutosaveSnapshots failed: %{public}s', errMsg)
  }
  const result: SnapshotListResult = {
    ok: errMsg === '',
    dir: dir,
    count: slots.length,
    slots: slots,
    err: errMsg,
    diag: autosaveDiag,
    ctxReady: shellContext !== undefined,
    webviewReady: webController !== undefined,
    ctxDir: shellContext ? shellContext.filesDir : '',
    ver: SNAP_SHELL_VERSION
  }
  return JSON.stringify(result)
}

/**
 * 用指定槽位快照覆盖 Web 端 localStorage 并 reload。
 * 与启动时的自动恢复不同：这是用户显式操作，**不做「生命周期新旧」判断**——用户点了就是要这一份。
 */
async function restoreSnapshotSlot(idx: number): Promise<string> {
  const wc = webController
  if (!wc) {
    return JSON.stringify({ ok: false, err: 'webview not ready' })
  }
  const raw = readSnapshotSlotRaw(idx)
  if (!raw) {
    return JSON.stringify({ ok: false, err: 'snapshot missing or unreadable' })
  }
  let keys = 0
  const probe = probeSnapshot(raw)
  if (probe === null) {
    return JSON.stringify({ ok: false, err: 'snapshot corrupted' })
  }
  const probeKs = probe.__k
  if (probeKs !== undefined) {
    keys = probeKs.length
  }
  // 整包作为 JS 字面量传入（JSON.stringify 天然转义）；写回后延迟 reload，确保回调先送达 Web
  const inject =
    `(function(){try{var d=JSON.parse(${JSON.stringify(raw)});var ks=d.__k||[];` +
    `for(var i=0;i<ks.length;i++){var k=ks[i];var v=d[k];if(typeof v==='string'){localStorage.setItem(k,v);}}}` +
    `catch(e){return 'err:'+e;}setTimeout(function(){location.reload();},400);return 'ok';})()`
  try {
    await runJsWithTimeout(wc, inject, RUN_JS_TIMEOUT_MS)
    hilog.info(DOMAIN, TAG, 'snapshot slot %{public}d restored, keys=%{public}d', idx, keys)
    return JSON.stringify({ ok: true, keys: keys })
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'restoreSnapshotSlot failed: %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
    return JSON.stringify({ ok: false, err: `${err.code}:${err.message}` })
  }
}

// ===== 华为云空间备份（系统「备份恢复框架」）=====
// 路线：走**系统备份恢复框架**（ets/backup/BackupExtension.ets + backup_config.json +
// module.json5 注册）。用户在「设置 > 云空间 > 云备份」打开开关后，系统即把鱼记的数据
// 一起备份上云；数据克隆 / 换机迁移走的也是同一套框架。
//
// 为什么不走「端云同步」（app.json5 的 cloudStructuredDataSyncEnabled）：它要求数据存在
// ArkData 关系型数据库里，且必须在 AGC 建容器、逐字段配置类型、区分开发/生产两套环境
// （一经部署字段不可增删改）。鱼记的数据全在 ArkWeb 的 localStorage，走那条路等于先把
// 持久层整体重写一遍，收益远不抵成本。
//
// 载荷设计：只备份**一个文件** fishnote-cloud/latest.json，而不是把 fishnote-autosave/
// 的 5 份滚动快照整目录带走——同样的内容体积只有 1/5，且恢复源唯一、无需挑槽位。
//
// ⚠ 关键约束（它决定了本段代码的形状）：ArkWeb 的 localStorage 落盘在应用沙箱 **cache**
// 目录，而 backup_config.json 的 includes 白名单只允许 database / base/files /
// preferences / distributedfiles，cache 不在其中，且没有公开 API 能改 Web 数据的落盘位置。
// ⇒ 云备份**不可能直接搬 localStorage**，只能搬一份由壳侧桥导出的副本。这正是既有「自动
// 快照」机制的价值所在：localStorage →（runJavaScript 拉全量）→ filesDir，云备份再搬 filesDir。
const CLOUD_DIR_NAME = 'fishnote-cloud'
/** 本机写入指纹目录。**刻意不写进 backup_config.json 的 includes**：它不会被上云、也不会
 *  被还原，于是「盘上 latest.json 与本机指纹对不上」才能可靠地表示「这是外部还原回来的」。 */
const CLOUD_STATE_DIR_NAME = 'fishnote-state'
const CLOUD_LATEST_FILE = 'latest.json'
/** 覆盖前保留的上一份载荷（仅本机 filesDir，一份、可覆盖）：写坏/误覆盖时的人工回捞点 */
const CLOUD_PREV_FILE = 'latest.prev.json'
const CLOUD_META_FILE = 'cloud-meta.json'
/**
 * 端云文件协同目录（`cloudFileDir` 下的子目录）。
 *
 * 为什么除备份载荷外还要写这一份：`fishnote-cloud/` 那份只会被系统**备份恢复框架**搬运
 * （云备份 / 数据克隆 / 换机迁移），而它在「设置 > 云空间」里**不会**产生任何应用级开关 ——
 * 官方文档里「在设置-云空间内即可看到应用开关」这句话只出现在 `cloudStructuredDataSyncEnabled`
 * （端云同步）与 `cloudFileSyncEnabled`（端云文件协同）两处，用户要找的那个开关属于后者。
 *
 * 而 `cloudFileDir`（= `/data/storage/el2/cloud`）是端云协同服务的托管目录：文件写入成功即
 * 自动触发上云。因此把同一份载荷再写一份到这里，用户就能在云空间里看到并管理鱼记的开关。
 */
const CLOUD_SYNC_DIR_NAME = 'fishnote'
/** Web 端「刚恢复完」的一次性提示键。**刻意不带 sg- 前缀** ⇒ 不会被自动快照采集；
 *  Web 端读取后立即删除，只用于 reload 之后弹一次 toast。 */
const CLOUD_JUST_RESTORED_KEY = 'fishnote-just-restored'

/** 本机对 latest.json 的写入指纹（时间/大小/键数/数据生命周期），用于识别外部还原 */
interface CloudMetaRecord {
  writtenAt: number
  mtime: number
  size: number
  keys: number
  cat: string
}

/** 盘上 latest.json 的实测信息 */
interface CloudLatestInfo {
  exists: boolean
  mtime: number
  size: number
  keys: number
  cat: string
  /** true = 与本机指纹一致（确是我们自己写的）；false = 被外部还原替换过，或指纹缺失 */
  ours: boolean
  /** 本机上次写入 latest.json 的时刻（无指纹记录为 0） */
  writtenAt: number
}

/**
 * 端云文件协同副本的状态。
 * `location` 语义取自官方《端云文件协同适配指导》：1=仅本地（尚未上云）2=仅云端 3=本地+云端。
 * 本地新建文件**上云成功后为 3**，所以「3」就是「已同步到华为云空间」的判据。
 */
interface CloudSyncInfo {
  /** 设备是否暴露了 cloudFileDir（API 12+；拿不到则为 false，功能降级） */
  supported: boolean
  exists: boolean
  /** 1=仅本地 2=仅云端 3=本地+云端（0=文件不存在） */
  location: number
  size: number
  mtime: number
  /** 实际使用的云文件目录（便于在设置页排错） */
  dir: string
}

/**
 * 最近一次刷新上云载荷的现场。设置页用它回答「② 那一路为什么没有文件」——
 * 是设备不支持（cloudFileDir 拿不到）、filesDir 那份写失败，还是 cloudFileDir 那份写失败。
 */
interface CloudWriteDiag {
  /** 最近一次刷新的时刻（0 = 进程起来后**从未刷新过** ⇒ 快照链路没成功过） */
  at: number
  /** filesDir/fishnote-cloud/latest.json 写成功 */
  latestOk: boolean
  /** cloudFileDir/fishnote/latest.json 写成功 */
  syncOk: boolean
  /** 实际使用的云文件目录（'' = 设备/版本不支持端云文件协同） */
  syncDir: string
  /** 脱敏后的载荷字节数 */
  bytes: number
  err: string
}

let cloudWriteDiag: CloudWriteDiag = { at: 0, latestOk: false, syncOk: false, syncDir: '', bytes: 0, err: 'never' }

/** 云备份状态返回值（Web 端设置页展示用） */
interface CloudStatusResult {
  ok: boolean
  /** 系统「备份恢复框架」的载荷（fishnote-cloud/latest.json） */
  latest: CloudLatestInfo
  /** 端云文件协同的副本（cloudFileDir/fishnote/latest.json） */
  sync: CloudSyncInfo
  /** 最近一次刷新载荷的现场（见 CloudWriteDiag） */
  write: CloudWriteDiag
  err: string
}

/** statSync 的 mtime 在不同版本/机型上有「秒」和「毫秒」两种量纲，统一归一到毫秒 */
function normMtime(raw: number): number {
  return raw > 1e12 ? raw : Math.round(raw * 1000)
}

/** 确保目录存在（失败只记日志，不抛——调用方多为定时/生命周期路径，不该因目录问题中断） */
function ensureDirSync(dir: string): boolean {
  try {
    if (!fs.accessSync(dir)) {
      fs.mkdirSync(dir, true)
    }
    return true
  } catch (_) {
    try {
      fs.mkdirSync(dir, true)
      return true
    } catch (e2) {
      const err2 = e2 as BusinessError
      hilog.warn(DOMAIN, TAG, 'ensureDirSync failed: %{public}d %{public}s', err2.code, err2.message)
      return false
    }
  }
}

function cloudDir(): string {
  return (shellContext ? shellContext.filesDir : '') + '/' + CLOUD_DIR_NAME
}

function cloudStateDir(): string {
  return (shellContext ? shellContext.filesDir : '') + '/' + CLOUD_STATE_DIR_NAME
}

/**
 * 端云文件协同目录（`/data/storage/el2/cloud/fishnote`）。
 * `cloudFileDir` 自 API 12 起可用；为拿不到时返回 ''，调用方据此降级为「本机不支持」。
 * 走 `UIAbilityContext` 而非基类 `Context`，是因为文档明确 UIAbilityContext 提供 `el2/cloud/`。
 */
function cloudSyncDir(): string {
  if (!shellContext) {
    return ''
  }
  try {
    const ctx = shellContext as common.UIAbilityContext
    const base = ctx.cloudFileDir
    if (!base) {
      return ''
    }
    return base + '/' + CLOUD_SYNC_DIR_NAME
  } catch (_) {
    return ''
  }
}

/** 原子写：先写 tmp 再 rename（避免读到半截内容，也避免上云服务搬走写了一半的文件） */
function writeFileAtomic(dir: string, name: string, content: string): boolean {
  try {
    if (!ensureDirSync(dir)) {
      return false
    }
    const tmp = dir + '/' + name + '.tmp'
    const file = fs.openSync(tmp, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
    try {
      fs.writeSync(file.fd, content)
    } finally {
      fs.closeSync(file)
    }
    const target = dir + '/' + name
    try {
      // 先直接 rename：POSIX rename 会覆盖已存在目标，避免「unlink 之后、rename 之前崩溃 ⇒ 目标文件消失」的窗口
      fs.renameSync(tmp, target)
    } catch (_) {
      // 个别文件系统不覆盖目标：退回「先删再改名」兜底（与旧行为一致）
      try { fs.unlinkSync(target) } catch (_) { /* 目标不存在则忽略 */ }
      fs.renameSync(tmp, target)
    }
    return true
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'writeFileAtomic(%{public}s/%{public}s) failed: %{public}d %{public}s',
      dir, name, err.code, err.message)
    return false
  }
}

// ===== 上云载荷脱敏 =====
// `sg-settings` 里存着用户填的 AI API Key。本地自动快照保留它（本地恢复要能直接用），
// 但**云侧的副本不应该带**：那份数据会离开应用沙箱的加密边界，落到华为云空间的存储里，
// 而 API Key 是可计费、可冒用的凭据 —— 凭证不进备份是通行做法。
// 恢复正常（会因此丢 Key）由 Web 端在恢复后提示重新填写，见 cloudBackup.ts 的恢复提示。

/** sg-settings 的 zustand persist 信封（只声明本函数要动的分支） */
interface SettingsEnvelope {
  state?: SettingsStateShape
  version?: number
}

/** sg-settings.state */
interface SettingsStateShape {
  ai?: SettingsAiShape
}

/** sg-settings.state.ai */
interface SettingsAiShape {
  apiKey?: string
}

/**
 * 生成「上云用」的载荷：抹掉 `sg-settings.state.ai.apiKey`。
 * 解析失败/结构不符时**原样返回**——脱敏失败宁可少删，不能把载荷弄坏。
 */
function redactCloudSecrets(raw: string): string {
  try {
    const bag = JSON.parse(raw) as Record<string, Object>
    const settingsVal = bag['sg-settings']
    if (settingsVal === undefined) {
      return raw
    }
    const env = JSON.parse(String(settingsVal)) as SettingsEnvelope
    const st = env.state
    if (st === undefined) {
      return raw
    }
    const ai = st.ai
    if (ai === undefined || ai.apiKey === undefined || ai.apiKey === '') {
      return raw
    }
    ai.apiKey = ''
    bag['sg-settings'] = JSON.stringify(env)
    return JSON.stringify(bag)
  } catch (_) {
    return raw
  }
}

/** 把（已脱敏的）载荷写入端云文件协同目录 ⇒ 系统自动上云，并在「设置 > 云空间」可管 */
function writeCloudSyncCopy(payload: string): CloudSyncInfo {
  const dir = cloudSyncDir()
  if (!dir) {
    return { supported: false, exists: false, location: 0, size: 0, mtime: 0, dir: '' }
  }
  // 直接写文件不建目录也能成，但显式建一次便于排错（失败只记日志）
  ensureDirSync(dir)
  writeFileAtomic(dir, CLOUD_LATEST_FILE, payload)
  return cloudSyncInfo()
}

/** 读取端云文件协同副本的状态（含 location ⇒ 是否已上云） */
function cloudSyncInfo(): CloudSyncInfo {
  const dir = cloudSyncDir()
  const empty: CloudSyncInfo = { supported: dir !== '', exists: false, location: 0, size: 0, mtime: 0, dir: dir }
  if (!dir) {
    return empty
  }
  try {
    const path = dir + '/' + CLOUD_LATEST_FILE
    if (!fs.accessSync(path)) {
      return empty
    }
    const st = fs.statSync(path)
    // location: 1=仅本地 2=仅云端 3=本地+云端（本地新建文件上云成功后为 3）
    const info: CloudSyncInfo = {
      supported: true,
      exists: true,
      location: st.location,
      size: st.size,
      mtime: normMtime(st.mtime),
      dir: dir
    }
    return info
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'cloudSyncInfo failed: %{public}d %{public}s', err.code, err.message)
    return empty
  }
}

/** 从快照原文里取「数据生命周期起点」（migrate.ts 写入；缺失/损坏返回 ''） */
function snapshotCat(raw: string): string {
  try {
    const snap = JSON.parse(raw) as Record<string, Object>
    const v = snap['sg-data-created-at']
    return typeof v === 'string' ? String(v) : ''
  } catch (_) {
    return ''
  }
}

/** 快照包含的 sg-* 键数量（0 = 无键清单/不可解析） */
function snapshotKeyCount(raw: string): number {
  const probe = probeSnapshot(raw)
  if (probe === null) {
    return 0
  }
  const ks = probe.__k
  return ks === undefined ? 0 : ks.length
}

/** 读取云备份载荷原文（不存在/空/读取失败返回 ''） */
function readCloudLatestRaw(): string {
  try {
    const path = cloudDir() + '/' + CLOUD_LATEST_FILE
    if (!fs.accessSync(path)) {
      return ''
    }
    const st = fs.statSync(path)
    if (st.size <= 2) {
      return ''
    }
    const opt: ReadTextOptions = { length: st.size }
    return fs.readTextSync(path, opt)
  } catch (_) {
    return ''
  }
}

/** 读取本机写入指纹（无记录/损坏返回 null ⇒ 会被判定为「外部还原」） */
function readCloudMeta(): CloudMetaRecord | null {
  try {
    const path = cloudStateDir() + '/' + CLOUD_META_FILE
    if (!fs.accessSync(path)) {
      return null
    }
    const st = fs.statSync(path)
    const opt: ReadTextOptions = { length: Math.max(st.size, 1) }
    return JSON.parse(fs.readTextSync(path, opt)) as CloudMetaRecord
  } catch (_) {
    return null
  }
}

/** 写入本机指纹文件（底层原语，不做任何读取） */
function writeCloudMetaFile(rec: CloudMetaRecord): void {
  try {
    const sdir = cloudStateDir()
    if (!ensureDirSync(sdir)) {
      return
    }
    const f = fs.openSync(sdir + '/' + CLOUD_META_FILE,
      fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
    try {
      fs.writeSync(f.fd, JSON.stringify(rec))
    } finally {
      fs.closeSync(f)
    }
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'writeCloudMetaFile failed: %{public}d %{public}s', err.code, err.message)
  }
}

/**
 * 从盘上读回 latest.json、实测各字段后重写指纹。两个用途：
 * ① 标记「这份备份是我们自己写的」；② **消费掉一次外部还原信号**——用户已确认恢复、
 * 或启动时的自动恢复已经采用过它之后，就不该再在设置页提示「有一份待恢复的备份」。
 *
 * 注意：这是**冷路径**（外部还原之后才走），必须从盘读；热路径（每次快照刷载荷）
 * 用 writeCloudBackup 里手中已有的内容算指纹，避免把刚写下的多兆 JSON 再读回来一遍。
 */
function syncCloudMetaFromDisk(): void {
  if (!shellContext) {
    return
  }
  try {
    const path = cloudDir() + '/' + CLOUD_LATEST_FILE
    if (!fs.accessSync(path)) {
      return
    }
    const st = fs.statSync(path)
    const raw = readCloudLatestRaw()
    const rec: CloudMetaRecord = {
      writtenAt: Date.now(),
      mtime: normMtime(st.mtime),
      size: st.size,
      keys: snapshotKeyCount(raw),
      cat: snapshotCat(raw)
    }
    writeCloudMetaFile(rec)
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'syncCloudMetaFromDisk failed: %{public}d %{public}s', err.code, err.message)
  }
}

/**
 * 刷新上云载荷。调用点**只有一处**：writeSnapshotFile 成功之后 —— 两者必须同源，
 * 否则上云的内容会落后于本地快照。写两个位置：
 *   ① `filesDir/fishnote-cloud/latest.json` —— 供系统「备份恢复框架」搬运（云备份 / 数据克隆）
 *   ② `cloudFileDir/fishnote/latest.json`   —— 供端云文件协同上云，即「设置 > 云空间」里
 *      那个开关管辖的副本（见 CLOUD_SYNC_DIR_NAME 的说明）
 * 两份**共用同一份内容**，且都先经 redactCloudSecrets 脱敏（AI API Key 不上云）。
 * 指纹用脱敏后的载荷算（盘上是什么就记什么，否则 ours 判据会永远为 false）。
 */
function writeCloudBackup(json: string): void {
  if (!shellContext) {
    cloudWriteDiag = { at: Date.now(), latestOk: false, syncOk: false, syncDir: '', bytes: 0, err: 'shellContext not ready' }
    return
  }
  try {
    const payload = redactCloudSecrets(json)
    // 内容判重（审计 E1）：载荷没变就既不重写本地也不重写云副本 —— 原来 5 分钟一次无条件双写，
    // 288 次/日 × 2 文件 × ~1.5MB 的写放大既费电又让「最近备份时间」失去意义。
    const sig = payloadSig(payload)
    if (sig !== '' && sig === lastCloudPayloadSig) {
      hilog.info(DOMAIN, TAG, 'cloud payload unchanged (sig=%{public}s), skip write', sig)
      return
    }
    // ===== 写前读：绝不用「种子 / 较小的载荷」覆盖盘上更完整的真实数据（审计 A2 / A3）=====
    // 判据只在「盘上载荷的数据生命周期 ≠ 本机载荷」时生效：
    //   · 生命周期相同 ⇒ 就是本机在增量写，不必拦（否则正常的「删了很多数据」也会被拦）；
    //   · 生命周期不同 / 指纹缺失 ⇒ 盘上那份来自另一台设备或系统还原，此时它明显更大就不覆盖。
    // 读盘只在「外部来源」这条冷路径上发生，热路径（同一生命周期）只读 1KB 的 meta 指纹。
    const payloadCat = snapshotCat(payload)
    let skipReason = ''
    try {
      const meta = readCloudMeta()
      const external = meta === null || meta.cat === '' || (payloadCat !== '' && meta.cat !== payloadCat)
      if (external) {
        const candidates: string[] = [cloudDir() + '/' + CLOUD_LATEST_FILE]
        const sdProbe = cloudSyncDir()
        if (sdProbe !== '') {
          candidates.push(sdProbe + '/' + CLOUD_LATEST_FILE)
        }
        for (let i = 0; i < candidates.length; i++) {
          const p = candidates[i]
          if (!fs.accessSync(p)) {
            continue
          }
          const stc = fs.statSync(p)
          const optc: ReadTextOptions = { length: Math.max(stc.size, 1) }
          const existing = fs.readTextSync(p, optc)
          if (existing !== payload && existing.length > payload.length * 1.5 && existing.length > 200000) {
            skipReason = '盘上已有更大载荷（' + existing.length.toString() + ' > ' +
              Math.floor(payload.length * 1.5).toString() + ' 字符，' +
              (i === 0 ? 'filesDir/fishnote-cloud' : 'cloudFileDir/fishnote') +
              '），本轮跳过覆盖：疑似其他设备数据或恢复未完成'
            break
          }
        }
      }
    } catch (_) { /* 读失败就不拦，保持原有写入行为 */ }
    if (skipReason !== '') {
      // 记住这份载荷的指纹：同样内容不必每轮重复读盘；内容一变化指纹就变，写入随即恢复
      lastCloudPayloadSig = sig
      cloudWriteDiag = {
        at: Date.now(), latestOk: false, syncOk: false, syncDir: cloudSyncDir(),
        bytes: payload.length, err: skipReason
      }
      hilog.warn(DOMAIN, TAG, 'cloud write skipped: %{public}s', skipReason)
      return
    }
    // 覆盖前留上一份（best-effort）：先写 tmp 再覆盖目标，万一新载荷有问题还能从 prev 回捞
    try {
      const latestPath = cloudDir() + '/' + CLOUD_LATEST_FILE
      if (fs.accessSync(latestPath)) {
        fs.copyFileSync(latestPath, cloudDir() + '/' + CLOUD_PREV_FILE)
      }
    } catch (_) { /* prev 是尽力而为，失败不影响主写 */ }
    if (!writeFileAtomic(cloudDir(), CLOUD_LATEST_FILE, payload)) {
      cloudWriteDiag = {
        at: Date.now(), latestOk: false, syncOk: false, syncDir: cloudSyncDir(),
        bytes: payload.length, err: 'filesDir/fishnote-cloud 写入失败（详见 hilog writeFileAtomic）'
      }
      return
    }
    const st = fs.statSync(cloudDir() + '/' + CLOUD_LATEST_FILE)
    const rec: CloudMetaRecord = {
      writtenAt: Date.now(),
      mtime: normMtime(st.mtime),
      size: st.size,
      keys: snapshotKeyCount(payload),
      cat: payloadCat
    }
    writeCloudMetaFile(rec)
    const sync = writeCloudSyncCopy(payload)
    const sd = cloudSyncDir()
    cloudWriteDiag = {
      at: rec.writtenAt,
      latestOk: true,
      syncOk: sync.exists,
      syncDir: sd,
      bytes: payload.length,
      err: sync.exists ? '' : (sd === '' ? '设备/系统不支持端云文件协同（拿不到 cloudFileDir）' : 'cloudFileDir 写入失败（详见 hilog）')
    }
    lastCloudPayloadSig = sig
    hilog.info(DOMAIN, TAG,
      'cloud payload refreshed: %{public}d bytes (raw %{public}d), sync supported=%{public}s location=%{public}d',
      payload.length, json.length, sync.supported.toString(), sync.location)
  } catch (e) {
    const err = e as BusinessError
    cloudWriteDiag = {
      at: Date.now(), latestOk: false, syncOk: false, syncDir: cloudSyncDir(), bytes: 0,
      err: `写载荷抛错 ${err.code}:${err.message}`
    }
    hilog.warn(DOMAIN, TAG, 'writeCloudBackup failed: %{public}d %{public}s', err.code, err.message)
  }
}

/** 组装云备份状态（Web 端设置页「华为云空间备份」区读取） */
function cloudStatusJson(): string {
  const empty: CloudLatestInfo = {
    exists: false, mtime: 0, size: 0, keys: 0, cat: '', ours: false, writtenAt: 0
  }
  let info: CloudLatestInfo = empty
  let errMsg = ''
  try {
    const path = cloudDir() + '/' + CLOUD_LATEST_FILE
    if (fs.accessSync(path)) {
      const st = fs.statSync(path)
      const raw = readCloudLatestRaw()
      const mtime = normMtime(st.mtime)
      const meta = readCloudMeta()
      let ours = false
      let writtenAt = 0
      if (meta !== null) {
        writtenAt = meta.writtenAt
        // 三要素全中 ⇒ 就是我们自己写的那份；任一不符 ⇒ 被外部（系统还原）替换过
        ours = meta.mtime === mtime && meta.size === st.size && meta.cat === snapshotCat(raw)
      }
      info = {
        exists: true,
        mtime: mtime,
        size: st.size,
        keys: snapshotKeyCount(raw),
        cat: snapshotCat(raw),
        ours: ours,
        writtenAt: writtenAt
      }
    }
  } catch (e) {
    const err = e as BusinessError
    errMsg = `${err.code}:${err.message}`
    hilog.warn(DOMAIN, TAG, 'cloudStatusJson failed: %{public}s', errMsg)
  }
  const result: CloudStatusResult = {
    ok: errMsg === '', latest: info, sync: cloudSyncInfo(), write: cloudWriteDiag, err: errMsg
  }
  return JSON.stringify(result)
}

/**
 * 云备份作为**第二个恢复源**（第一个是本机滚动快照），判据与自动快照完全一致：
 * 备份里的数据生命周期起点早于当前 ⇒ 当前数据是「清空后重新播种」的。
 *
 * 换机 / 卸载重装的主场景恰好落在这里：新装首次启动时 migrate.ts 播种会写入「现在」的
 * sg-data-created-at，必然晚于云备份里那个旧值 ⇒ 自动恢复，用户打开应用就看到自己的数据。
 * 反过来，若备份并不比当前数据旧（用户把旧备份恢复到了更新的本机数据上），这里**不**动手，
 * 交给设置页的显式按钮 + 用户判断。
 */
function readCloudRestoreSnapshot(curCat: string): string {
  try {
    const raw = readCloudLatestRaw()
    if (!raw) {
      return ''
    }
    const cat = snapshotCat(raw)
    if (!cat || cat >= curCat) {
      return ''
    }
    hilog.info(DOMAIN, TAG, 'cloud backup eligible: cat=%{public}s < cur=%{public}s', cat, curCat)
    return raw
  } catch (_) {
    return ''
  }
}

/**
 * 用户显式点击的「从华为云空间备份恢复」：**不做生命周期新旧判断**——用户点了就是要这一份。
 * 顺序刻意是「注入数据 → 更新指纹 → 延迟 reload」：指纹必须在 reload 前落盘（reload 后
 * 本次 JS 上下文就没了），而注入失败时并未真正覆盖任何东西，指纹写早了也不会误伤。
 */
async function restoreCloudBackup(): Promise<string> {
  const wc = webController
  if (!wc) {
    return JSON.stringify({ ok: false, err: 'webview not ready' })
  }
  const raw = readCloudLatestRaw()
  if (!raw) {
    return JSON.stringify({ ok: false, err: 'cloud backup missing or unreadable' })
  }
  if (probeSnapshot(raw) === null) {
    return JSON.stringify({ ok: false, err: 'cloud backup corrupted' })
  }
  const keys = snapshotKeyCount(raw)
  // 整包作为 JS 字面量传入（JSON.stringify 天然转义）
  const inject =
    `(function(){try{var d=JSON.parse(${JSON.stringify(raw)});var ks=d.__k||[];` +
    `for(var i=0;i<ks.length;i++){var k=ks[i];var v=d[k];if(typeof v==='string'){localStorage.setItem(k,v);}}` +
    `localStorage.setItem('${CLOUD_JUST_RESTORED_KEY}',JSON.stringify({source:'cloud',keys:ks.length,at:Date.now()}));}` +
    `catch(e){return 'err:'+e;}setTimeout(function(){location.reload();},400);return 'ok';})()`
  try {
    await runJsWithTimeout(wc, inject, RUN_JS_TIMEOUT_MS)
    syncCloudMetaFromDisk()
    hilog.info(DOMAIN, TAG, 'cloud backup restored by user, keys=%{public}d', keys)
    return JSON.stringify({ ok: true, keys: keys })
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'restoreCloudBackup failed: %{public}d %{public}s',
      err.code ?? -1, err.message ?? String(e))
    return JSON.stringify({ ok: false, err: `${err.code}:${err.message}` })
  }
}

/** 联网搜索结果项（webSearch 返回给 Web 端的结构） */
interface WebSearchItem {
  title: string
  url: string
  summary: string
}

/** 文件管理器候选（bundle/ability 因设备而异，依序尝试） */
interface FileManagerCandidate {
  bundle: string
  ability: string
}

/** 截屏溯源 JSON */
interface CaptureMeta {
  dataUrl: string
  source: string
  err: string
  /** 采集时刻（ms）。补传队列回推时 Web 用它做记录时间戳，避免把旧记录标成「现在」 */
  ts: number
}

/** 权限请求扩展结果（用于日志，不依赖 unknown） */
interface PermissionRequestDetail {
  dialogShownResults?: boolean[]
  errorReasons?: string[]
}

/** 权限诊断详情（显式类型规避 arkts-no-untyped-obj-literals） */
interface PermissionDetailInfo {
  selfCapture: number
  tokenId: number
  tokenCapture: number
  lastErr: string
}

interface ErrorDetailInfo {
  error: string
  lastErr: string
}

/** 知识库文件选择回调项（pickFiles/pickDirectory 返回给 Web 端；图片走壳侧 OCR 直接给 text，其余给 base64） */
interface PickFileItem {
  name: string
  mimeType: string
  size: number
  base64?: string
  text?: string
  /** 文件夹导入时 listFileSync 返回的相对路径（以 / 开头） */
  path?: string
  /** 源文件所在文件夹 URI（卡片跳转源位置用） */
  dirUri?: string
  /** 源文件真实 URI（「打开源文件」跳转用） */
  uri?: string
}

/** 单个二进制文件读取上限：超出只读前部，避免超大文件把 base64 塞爆 ArkWeb 桥 */
const MAX_PICK_BYTES = 20 * 1024 * 1024
/**
 * 回传分批阈值：文件多/大时若把全部 base64 一次性 JSON.stringify 给 Web 端，
 * 单个超 400MB 的大字符串会触发共享堆 OOM（真机复现：MateBook 导入大文件夹崩溃）。
 * 达到「条数或累计 base64 字节」即回调一次，末尾补 { done: true } 结束标记。
 */
const PICK_BATCH_FILES = 6
const PICK_BATCH_BYTES = 24 * 1024 * 1024
/** 文本类扩展名：壳侧直接读 UTF-8 文本（不走 base64，省桥内存）；其余（pdf/docx）走 base64 交 Web 解析 */
const TEXT_EXT = /\.(txt|md|markdown|csv|json|log)$/i
/** 文本类单文件读取上限（AI 提炼只需前段，足够） */
const MAX_TEXT_BYTES = 1024 * 1024

/** 是否图片类型（走系统 textRecognition OCR） */
function isImageName(name: string): boolean {
  return /\.(png|jpe?g|webp|bmp)$/i.test(name)
}

/** 文件 URI → 父目录 URI（文本级裁剪最后一个 '/'；URI 已编码，原样保留） */
function parentUriOf(uri: string): string {
  const i = uri.lastIndexOf('/')
  return i > 0 ? uri.slice(0, i) : uri
}

/**
 * 顶层目录 URI + 相对路径（如 /B/C/file.pdf）→ 文件真实父目录 URI。
 * rel 为 listFileSync 返回的解码后相对路径，目录段逐段 encodeURIComponent 拼回
 * （URI 已编码体系，中文/空格文件夹名不能直接拼接）。
 */
function subDirUri(baseUri: string, relPath: string): string {
  const segs = relPath.split('/').filter((s) => s.length > 0)
  segs.pop() // 去掉文件名段
  let u = baseUri.replace(/\/+$/, '')
  for (const seg of segs) {
    u += '/' + encodeURIComponent(seg)
  }
  return u
}

/** 扩展名 → mime 类型（壳侧补全，供 Web 端展示/解析分派） */
function mimeOf(name: string): string {
  const ext = name.toLowerCase().slice(name.lastIndexOf('.') + 1)
  switch (ext) {
    case 'pdf': return 'application/pdf'
    case 'docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case 'doc': return 'application/msword'
    case 'md':
    case 'markdown': return 'text/markdown'
    case 'txt': return 'text/plain'
    case 'csv': return 'text/csv'
    case 'json': return 'application/json'
    case 'log': return 'text/plain'
    case 'png': return 'image/png'
    case 'jpg':
    case 'jpeg': return 'image/jpeg'
    case 'webp': return 'image/webp'
    case 'bmp': return 'image/bmp'
    default: return 'application/octet-stream'
  }
}

/** 解析必应国内站搜索结果 HTML（<li class="b_algo"> 块，兼容 b_algo 多 class 写法）；页面结构变动或反爬时返回空数组 */
function parseBingResults(html: string, limit: number): WebSearchItem[] {
  const items: WebSearchItem[] = []
  const blocks = html.match(/<li class="[^"]*b_algo[\s\S]*?<\/li>/g)
  if (!blocks) {
    return items
  }
  const clean = (s: string): string =>
    s.replace(/<[^>]+>/g, '').replace(/&[^;]+;/g, ' ').replace(/\s+/g, ' ').trim()
  for (const b of blocks.slice(0, limit)) {
    const href = b.match(/<h2[^>]*><a[^>]*href="([^"]+)"/)
    const title = b.match(/<h2[^>]*><a[^>]*>([\s\S]*?)<\/a>/)
    const snip = b.match(/<p[^>]*>([\s\S]*?)<\/p>/)
    if (!href || !title) {
      continue
    }
    // URL 消毒：只保留 http/https，拒绝 javascript:/data: 等危险 scheme
    const url = sanitizeSearchUrl(href[1])
    if (!url) {
      continue
    }
    items.push({
      title: clean(title[1]).slice(0, 80),
      url: url,
      summary: snip ? clean(snip[1]).slice(0, 150) : '',
    })
  }
  return items
}

/** 微信读书 Skill 包下载回调载荷（Web 端 __fishWereadSkillCb_<req> 收到，字段名与 app/src/lib/weread.ts 约定一致） */
interface WereadSkillResult {
  /** 0 = 壳侧失败（见 error）；否则为 HTTP 状态码（Web 端只接受 2xx） */
  status: number
  /** zip 原始字节的 base64（仅 2xx 且体积合规时返回） */
  bodyBase64?: string
  contentType?: string
  etag?: string
  lastModified?: string
  /** 优先取响应头 content-length；头缺失时回填实际字节数，供 Web 端做长度一致性校验 */
  contentLength?: number
  error?: string
}

/** 注入到网页 window.fishNoteShell 的原生桥（只声明方法，不声明属性） */
/**
 * 壳 → Web 的 JS 求值端口：把 runJavaScript 包装成 Promise。
 * 超时/异常按失败处理（推送帧丢失不是致命错误，Web 侧还有 syncPull 兜底）。
 */
class ShellEvalForWebview implements ShellEvalPort {
  private controller: webview.WebviewController | undefined = undefined
  private timeoutMs: number = 8000

  constructor(controller: webview.WebviewController) {
    this.controller = controller
  }

  evalScript(script: string): Promise<boolean> {
    const ctl: webview.WebviewController | undefined = this.controller
    if (ctl === undefined) {
      return Promise.resolve(false)
    }
    return new Promise<boolean>((resolve: (ok: boolean) => void) => {
      let settled: boolean = false
      const timer: number = setTimeout(() => {
        if (!settled) {
          settled = true
          resolve(false)
        }
      }, this.timeoutMs)
      try {
        ctl.runJavaScript(script, (error: BusinessError, data: string) => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          if (error !== undefined && error !== null) {
            resolve(false)
            return
          }
          resolve(true)
        })
      } catch (e) {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(false)
        }
      }
    })
  }
}

class FishNoteShell {
  /** 导出备份：异步方法（注册于 asyncMethodList），Web 端得到 Promise；保存失败时 reject 让 Web 端提示用户 */
  async saveFile(filename: string, base64: string): Promise<void> {
    if (!shellContext) {
      hilog.error(DOMAIN, TAG, 'saveFile: shellContext not ready')
      throw new Error('shellContext not ready')
    }
    await saveToUserFile(shellContext, filename, base64)
  }

  /** Web 端标题区域 pointerdown 时调用，触发系统级窗口拖拽 */
  startMoving(): void {
    try {
      const w = AppStorage.get<window.Window>('mainWindow')
      if (w) {
        w.startMoving().catch(() => {
          // 非自由窗口模式下失败，静默处理
        })
      }
    } catch (_) {
      // AppStorage 未就绪时忽略
    }
  }

  /** 检查截屏权限状态（供 Web 端展示）— 精确区分 granted/denied/prompt + 兼容 CUSTOM_SCREEN_RECORDING OR 逻辑 */
  async checkCapturePermission(): Promise<string> {
    if (!shellContext) return 'prompt'
    try {
      const atManager = abilityAccessCtrl.createAtManager()
      // 优先用 API20+ getSelfPermissionStatus（免 tokenId，防 stale）
      try {
        const st = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_CAPTURE')
        hilog.info(DOMAIN, TAG, 'checkCapturePermission: getSelfPermissionStatus CAPTURE=%{public}d', st)
        if (st === abilityAccessCtrl.PermissionStatus.GRANTED) return 'granted'
        if (st === abilityAccessCtrl.PermissionStatus.DENIED) {
          // 仍检查 RECORDING OR 分支（API22+）
          try {
            const st2 = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_RECORDING')
            hilog.info(DOMAIN, TAG, 'checkCapturePermission: getSelfPermissionStatus RECORDING=%{public}d', st2)
            if (st2 === abilityAccessCtrl.PermissionStatus.GRANTED) return 'granted'
          } catch {}
          return 'denied'
        }
        if (st === abilityAccessCtrl.PermissionStatus.NOT_DETERMINED) return 'prompt'
        // INVALID/RESTRICTED 等视为 prompt
      } catch (e2) {
        const err2 = e2 as BusinessError
        hilog.warn(DOMAIN, TAG, 'checkCapturePermission getSelf failed %{public}d %{public}s', err2.code ?? -1, err2.message ?? String(e2))
      }
      const tokenId: number = shellContext.applicationInfo.accessTokenId
      const status = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_CAPTURE')
      hilog.info(DOMAIN, TAG, 'checkCapturePermission: checkAccessToken CAPTURE=%{public}d token=%{public}d', status, tokenId)
      if (status === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED) return 'granted'
      // API22+ 或逻辑：RECORDING 也计为已授权
      try {
        const status2 = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_RECORDING')
        hilog.info(DOMAIN, TAG, 'checkCapturePermission: checkAccessToken RECORDING=%{public}d', status2)
        if (status2 === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED) return 'granted'
      } catch {}
      // status === -1 视为 denied，其他视为 prompt
      if (status === abilityAccessCtrl.GrantStatus.PERMISSION_DENIED) return 'denied'
      return 'prompt'
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'checkCapturePermission failed %{public}d %{public}s', err.code, err.message)
      return 'prompt'
    }
  }

  /** 详细权限诊断（供设置页实时展示，无 token 依赖问题） */
  async getPermissionDetail(): Promise<string> {
    try {
      const atManager = abilityAccessCtrl.createAtManager()
      let selfStatus: number = -9
      try { selfStatus = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_CAPTURE') as number } catch {}
      let tokenCapture: number = -9
      let tokenId: number = -1
      try {
        if (shellContext) {
          tokenId = shellContext.applicationInfo.accessTokenId
          tokenCapture = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_CAPTURE') as number
        }
      } catch {}
      const detail: PermissionDetailInfo = {
        selfCapture: selfStatus,
        tokenId: tokenId,
        tokenCapture: tokenCapture,
        lastErr: lastCaptureErr
      }
      hilog.info(DOMAIN, TAG, 'getPermissionDetail %{public}s', JSON.stringify(detail))
      return JSON.stringify(detail)
    } catch (e) {
      const err = e as BusinessError
      const errInfo: ErrorDetailInfo = { error: `${err.code}:${err.message}`, lastErr: lastCaptureErr }
      return JSON.stringify(errInfo)
    }
  }

  /** 跳转系统应用权限设置页（被永拒后唯一恢复路径） */
  async openPermissionSettings(): Promise<boolean> {
    if (!shellContext) {
      hilog.warn(DOMAIN, TAG, 'openPermissionSettings: shellContext not ready')
      return false
    }
    try {
      const atManager = abilityAccessCtrl.createAtManager()
      // 已授权则无需跳转
      try {
        const st = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_CAPTURE')
        if (st === abilityAccessCtrl.PermissionStatus.GRANTED) {
          hilog.info(DOMAIN, TAG, 'openPermissionSettings: already granted')
          return true
        }
      } catch {}
      // requestPermissionOnSetting（API12+，适用于曾经 request 后被拒的 user_grant）
      // 文档要求先调用 requestPermissionsFromUser（requestCapturePermission 中已调用），再调此方法
      // 无论返回 granted 还是 denied 均视为「系统弹窗已展示」→ return true
      try {
        const res: Array<abilityAccessCtrl.GrantStatus> = await atManager.requestPermissionOnSetting(shellContext, ['ohos.permission.CUSTOM_SCREEN_CAPTURE'])
        hilog.info(DOMAIN, TAG, 'requestPermissionOnSetting result=%{public}s', JSON.stringify(res))
        // 弹窗已展示（用户选择允许或拒绝都算成功）
        return true
      } catch (e2) {
        const err2 = e2 as BusinessError
        hilog.warn(DOMAIN, TAG, 'requestPermissionOnSetting failed %{public}d %{public}s', err2.code, err2.message)
        // 12100011=已授权 12100012=列表含未撤回权限 → 也算成功（弹窗已展示或无需弹窗）
        if (err2.code === 12100011 || err2.code === 12100012) {
          return true
        }
        // 其他错误码（如 12100014 非法类型）走兜底
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'openPermissionSettings outer failed %{public}d %{public}s', err.code, err.message)
    }
    // 兜底：显式拉起系统设置（不硬编码 abilityName，用隐式 Want 让系统自行路由）
    try {
      const ctx = shellContext as common.UIAbilityContext
      // 隐式 Want：仅指定 action，系统会找到能处理「设置」的系统应用
      // 加 uri 帮助系统定位到权限相关页面；若设备不支持该 URI 会打开设置首页
      const wants: Want[] = [
        { action: 'ohos.want.action.viewData', uri: 'settings://permissions' },
        { action: 'ohos.want.action.manageAppStorage', bundleName: 'com.huawei.hmos.settings' },
        { action: 'ohos.want.action.appDataDir', bundleName: 'com.huawei.hmos.settings' },
        { bundleName: 'com.huawei.hmos.settings', abilityName: 'MainAbility' },
        { bundleName: 'com.ohos.settings', abilityName: 'MainAbility' },
      ]
      for (const w of wants) {
        try {
          await new Promise<void>((resolve, reject) => {
            ctx.startAbility(w, (err: BusinessError) => {
              if (err.code) reject(err)
              else resolve()
            })
          })
          hilog.info(DOMAIN, TAG, 'openPermissionSettings: startAbility ok %{public}s', w.bundleName ?? w.action ?? 'unknown')
          return true
        } catch (e3) {
          const err3 = e3 as BusinessError
          hilog.warn(DOMAIN, TAG, 'openPermissionSettings try %{public}s failed %{public}d %{public}s', w.bundleName ?? w.action ?? '', err3.code, err3.message)
        }
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'openPermissionSettings fallback failed %{public}d %{public}s', err.code, err.message)
    }
    return false
  }

  /** 主动请求截屏权限（用户授权后才能全屏截屏）— 打印完整 PermissionRequestResult 供排查 */
  async requestCapturePermission(): Promise<boolean> {
    if (!shellContext) {
      hilog.warn(DOMAIN, TAG, 'requestCapturePermission: shellContext not ready')
      return false
    }
    try {
      const atManager = abilityAccessCtrl.createAtManager()
      const result = await atManager.requestPermissionsFromUser(shellContext, ['ohos.permission.CUSTOM_SCREEN_CAPTURE'])
      // 详细日志：便于区分「用户点允许/拒绝」与「未弹框被永拒」
      let dialogShownVal: boolean | undefined = undefined
      try {
        const detailStr = JSON.stringify(result)
        const detail = JSON.parse(detailStr) as PermissionRequestDetail
        dialogShownVal = detail.dialogShownResults ? detail.dialogShownResults[0] : undefined
        hilog.info(DOMAIN, TAG,
          'requestCapturePermission detail perms=%{public}s auth=%{public}s dialogShown=%{public}s reason=%{public}s',
          JSON.stringify(result.permissions), JSON.stringify(result.authResults), JSON.stringify(detail.dialogShownResults ?? []), JSON.stringify(detail.errorReasons ?? []))
      } catch {}
      const granted = result.authResults[0] === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED
      const dialogShown = dialogShownVal
      if (!granted && dialogShown === false) {
        // 永拒：系统不会再弹框，需引导去设置页
        lastCaptureErr = '201:PERMANENT_DENIED_NEED_SETTINGS'
        hilog.warn(DOMAIN, TAG, 'requestCapturePermission permanently denied (dialog not shown)')
      } else if (granted) {
        lastCaptureErr = ''
      }
      hilog.info(DOMAIN, TAG, 'requestCapturePermission result=%{public}s dialogShown=%{public}s', granted ? 'granted' : 'denied', String(dialogShown))
      return granted
    } catch (e) {
      const err = e as BusinessError
      // 12100009 弹窗创建失败等
      lastCaptureErr = `${err.code}:${err.message}`
      hilog.warn(DOMAIN, TAG, 'requestCapturePermission failed %{public}d %{public}s', err.code, err.message)
      return false
    }
  }

  /** 系统全屏截屏（screenshot.capture）→ 真·全设备；失败时返回 null 并记录错误码 */
  private async captureViaSystem(): Promise<string | null> {
    if (!shellContext) {
      lastCaptureErr = 'shellContext not ready'
      hilog.warn(DOMAIN, TAG, 'captureViaSystem: shellContext not ready')
      return null
    }
    // 先查询权限状态仅用于日志，实际用 try 捕获 201 更可靠（tokenId 刷新时机差异）— 同时兼容 getSelfPermissionStatus
    try {
      const atManager = abilityAccessCtrl.createAtManager()
      try {
        const selfSt = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_CAPTURE')
        hilog.info(DOMAIN, TAG, 'captureViaSystem: getSelf CAPTURE=%{public}d', selfSt as number)
      } catch (e0) {
        const err0 = e0 as BusinessError
        hilog.warn(DOMAIN, TAG, 'captureViaSystem selfCheck failed %{public}d', err0.code ?? -1)
      }
      const tokenId: number = shellContext.applicationInfo.accessTokenId
      const status = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_CAPTURE')
      hilog.info(DOMAIN, TAG, 'captureViaSystem: checkAccessToken CAPTURE=%{public}d token=%{public}d', status, tokenId)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'captureViaSystem check failed %{public}d %{public}s', err.code, err.message)
    }
    try {
      // displayId 0 为主屏；API21+ 支持 phone/tablet/2in1
      const capOpt: screenshot.CaptureOption = { displayId: 0 }
      const pm: image.PixelMap = await screenshot.capture(capOpt)
      try {
        const info = pm.getImageInfoSync()
        hilog.info(DOMAIN, TAG,
          'captureViaSystem: screenshot.capture ok size=%{public}dx%{public}d bytes=%{public}d',
          info.size.width, info.size.height, pm.getPixelBytesNumber())
        const dataUrl = await packCaptureDataUrl(pm)
        hilog.info(DOMAIN, TAG, 'captureViaSystem: packed b64Len=%{public}d', dataUrl.length)
        lastCaptureErr = ''
        return dataUrl
      } finally {
        pm.release()
      }
    } catch (e) {
      const err = e as BusinessError
      // 201=权限未授予 801=设备/形态不支持 1400003=显示管理服务瞬时异常（官方语义：屏幕管理服务
      // 未正常启动 / 底层图形合成渲染异常；处理建议「稍候重试或重启设备」——与前后台、遮盖无关）
      // 401=参数错误。
      // 201 关键排查：设置里已开但运行时报 201 —— 进程内 token 未刷新，需完全杀掉应用再启动
      lastCaptureErr = `${err.code}:${err.message}`
      hilog.warn(DOMAIN, TAG, 'captureViaSystem failed code=%{public}d msg=%{public}s', err.code, err.message)
      if (err.code === 1400003) {
        // 瞬时故障：这一拍直接丢，等下一个采集周期重试即可（不要在这里做任何降级替换）
        hilog.info(DOMAIN, TAG, 'captureViaSystem: 1400003 瞬时故障，本拍跳过，下个周期重试')
      }
      return null
    }
  }

  /** 应用内快照 — 优先窗口可见视口（非全文档），回退组件快照 */
  private async captureViaComponent(): Promise<string | null> {
    // 1) 窗口快照：捕获当前窗口可见视口（文档建议替代 componentSnapshot）
    try {
      const w = AppStorage.get<window.Window>('mainWindow')
      if (w) {
        const pm: image.PixelMap = await w.snapshot()
        try {
          const dataUrl = await packCaptureDataUrl(pm)
          hilog.info(DOMAIN, TAG, 'captureViaComponent: window.snapshot ok, bytes=%{public}d', dataUrl.length)
          return dataUrl
        } finally {
          pm.release()
        }
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'captureViaComponent window.snapshot failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
    }
    // 2) 组件快照回退（仅截 webview 视口大小，非全文档）
    try {
      if (!uiContext) {
        hilog.warn(DOMAIN, TAG, 'captureViaComponent: uiContext not ready')
        return null
      }
      const pm: image.PixelMap = uiContext.getComponentSnapshot().getSync('webview', { scale: 1, waitUntilRenderFinished: true })
      try {
        const dataUrl = await packCaptureDataUrl(pm)
        hilog.info(DOMAIN, TAG, 'captureViaComponent: componentSnapshot ok, bytes=%{public}d', dataUrl.length)
        return dataUrl
      } finally {
        pm.release()
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'captureViaComponent failed %{public}d %{public}s', err.code, err.message)
      return null
    }
  }

  /**
   * 系统截屏 pick（API12+，2in1/平板支持）—— **仅供用户在设置页显式点击的「框选截屏」按钮使用**。
   * 它是交互式接口：会拉起系统「选择截屏区域」UI 并阻塞等待用户框选，因此**不得**出现在
   * 启动自检 / 后台定时采集链路里（曾经作为 capture 失败的第二回退，导致一启动就弹框选）。
   * 注意：pick 仅支持 displayId=0 主屏。
   */
  private async captureViaPick(): Promise<string | null> {
    try {
      const pickInfo: screenshot.PickInfo = await screenshot.pick()
      const pm: image.PixelMap = pickInfo.pixelMap
      try {
        const dataUrl = await packCaptureDataUrl(pm)
        hilog.info(DOMAIN, TAG, 'captureViaPick: ok, bytes=%{public}d', dataUrl.length)
        return dataUrl
      } finally {
        pm.release()
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'captureViaPick failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
      return null
    }
  }

  /** 暴露最近一次截屏错误供 Web 诊断 */
  getLastCaptureError(): string {
    return lastCaptureErr
  }

  // ===== 原生定时采集（M档保活核心：长时任务保活进程，前后台均定时截屏；后台结果入补传队列）=====
  private nativeCollecting: boolean = false

  /**
   * 采集结果分发：页面可见 → 直接推给 Web；不可见 → 缓存进补传队列。
   * 官方文档（js-apis-screenshot）未禁止后台截屏：持有 CUSTOM_SCREEN_CAPTURE 权限即可调用，
   * 1400003 仅表示「显示管理服务异常」，与前后台无关。后台期间 ArkWeb 的 JS 被冻结推不进去，
   * system/pick 全屏结果先入队、回前台批量补传；componentSnapshot 的自身窗口快照在后台
   * 对「记录在做什么」价值低，丢弃以避免污染记录。
   */
  private pushNativeCapture(metaStr: string): void {
    if (!webController) {
      hilog.warn(DOMAIN, TAG, 'pushNativeCapture: webController not ready')
      return
    }
    try {
      const meta = JSON.parse(metaStr) as CaptureMeta
      // 只丢弃占位图（= 这一拍没取到整屏，上面已按 201/401/1400003 分类处理过）。
      // component 来源只在「设备本就不支持系统截屏」时出现，带 1400003 等瞬时错误的应用内快照
      // 已经不会再产生（见 captureScreenWithMeta）。
      if (meta.source === 'placeholder') {
        hilog.info(DOMAIN, TAG, 'nativeCollector: placeholder drop err=%{public}s', meta.err)
        return
      }
      if (!pageVisible) {
        if (meta.source === 'system' || meta.source === 'pick') {
          this.enqueuePending(metaStr)
        } else {
          hilog.info(DOMAIN, TAG, 'nativeCollector: hidden, drop low-value source=%{public}s', meta.source)
        }
        return
      }
      // 有积压先补推：当前这条排到积压之后，保证 Web 侧收到的时间顺序正确
      if (pendingCaptures.length > 0) {
        const kept = this.flushPendingCaptures()
        setTimeout(() => {
          this.deliverCapture(metaStr)
        }, kept * PENDING_FLUSH_GAP_MS)
        return
      }
      this.deliverCapture(metaStr)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'pushNativeCapture threw %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
    }
  }

  /** 单条推送：失败自动入队，等页面重新可见后补传 */
  private deliverCapture(metaStr: string): void {
    if (!webController) {
      return
    }
    // metaStr 已是 JSON 字符串，直接传给 Web 端 parse；不再二次 stringify（会导致双引号转义）
    webController.runJavaScript(`window.__fishNativeCapturePush && window.__fishNativeCapturePush(JSON.parse(${JSON.stringify(metaStr)}))`, (err) => {
      if (err) {
        hilog.warn(DOMAIN, TAG, 'nativeCollector push failed, queued')
        this.enqueuePending(metaStr)
      }
    })
  }

  private enqueuePending(metaStr: string): void {
    pendingCaptures.push(metaStr)
    if (pendingCaptures.length > PENDING_CAPTURE_MAX) {
      pendingCaptures.shift()
      hilog.warn(DOMAIN, TAG, 'pending capture queue overflow, dropped oldest')
    }
    hilog.info(DOMAIN, TAG, 'pending capture queued, len=%{public}d', pendingCaptures.length)
  }

  /**
   * 批量补传：过滤过期条目，逐条间隔推送，避免一次性灌爆 ArkWeb 桥；返回实际补传条数。
   * 注意：public —— onLoadIntercept 的两个处理器在 Index 组件里，需经 this.shell 调用。
   */
  flushPendingCaptures(): number {
    if (pendingCaptures.length === 0) {
      return 0
    }
    const queue = pendingCaptures
    pendingCaptures = []
    const now = Date.now()
    let kept = 0
    queue.forEach((metaStr: string, idx: number) => {
      let ts = 0
      try {
        const m = JSON.parse(metaStr) as CaptureMeta
        ts = m.ts ?? 0
      } catch (e) {
        hilog.warn(DOMAIN, TAG, 'flushPending: bad meta skipped')
        return
      }
      if (ts > 0 && now - ts > PENDING_STALE_MS) {
        hilog.info(DOMAIN, TAG, 'flushPending: stale capture dropped age=%{public}d', now - ts)
        return
      }
      kept++
      setTimeout(() => {
        this.deliverCapture(metaStr)
      }, idx * PENDING_FLUSH_GAP_MS)
    })
    hilog.info(DOMAIN, TAG, 'flushPending: total=%{public}d kept=%{public}d', queue.length, kept)
    return kept
  }

  async startNativeCollector(intervalSec: number): Promise<boolean> {
    try {
      const sec = (intervalSec === 30 || intervalSec === 60 || intervalSec === 300) ? intervalSec : 60
      nativeCollectorInterval = sec
      if (nativeCollectorTimer !== undefined) {
        clearInterval(nativeCollectorTimer)
        nativeCollectorTimer = undefined
      }
      hilog.info(DOMAIN, TAG, 'startNativeCollector interval=%{public}d', sec)
      // 先立「前台锚」再开采集：胶囊可见 ⇒ 进程被视为前台 ⇒ ArkWeb JS 不被冻结，
      // 用户切到其他应用后 tick 才会继续跑。失败不致命，退回纯长时任务保活。
      capsuleCaptureCount = 0
      this.cancelCapsuleTeardown()
      // 预创建胶囊（通常保持隐藏，等应用退后台再显示）。若此刻页面已不可见则直接显示。
      // 开关关闭时 startCapsule 直接返回 false，这里只记日志、不报错。
      const capOk = await this.startCapsule(!pageVisible)
      if (capOk) {
        // 状态文案保持短：胶囊状态区可用宽度约 110vp ≈ 9 个 12fp 汉字（见 pages/FloatCapsule.ets）
        updateCapsuleStatus('记录中')
      } else if (capsuleFeatureEnabled) {
        hilog.warn(DOMAIN, TAG, 'startNativeCollector: capsule unavailable (%{public}s)', getCapsuleError())
      } else {
        hilog.info(DOMAIN, TAG, 'startNativeCollector: capsule disabled by user')
      }
      // 重置 tick 基线：否则重启后的首个 tick 会被误判成「休眠跳变」
      lastNativeTickAt = Date.now()
      // 立即首拍
      this.pushNativeCapture(await this.captureScreenWithMeta())
      nativeCollectorTimer = setInterval(async () => {
        // 休眠/挂起恢复检测：系统睡眠或应用被挂起会让 tick 明显迟到（可跨小时），
        // 此时长时任务很可能已被系统收回，而进程内 continuousRunning 不会自己变 false。
        // 立刻重新注册任务并重启采集，不必等用户把应用切回前台。
        const nowTs = Date.now()
        const gap = lastNativeTickAt > 0 ? nowTs - lastNativeTickAt : 0
        lastNativeTickAt = nowTs
        if (gap > sec * 1000 * SLEEP_GAP_FACTOR) {
          lastSleepGapMs = gap
          resumeHealCount += 1
          hilog.info(DOMAIN, TAG, 'nativeCollector: resume from suspend, gap=%{public}dms', gap)
          void this.onSystemResume()
          return
        }
        if (this.nativeCollecting) {
          hilog.info(DOMAIN, TAG, 'nativeCollector: skip tick, previous still running')
          return
        }
        this.nativeCollecting = true
        try {
          const metaStr = await this.captureScreenWithMeta()
          this.pushNativeCapture(metaStr)
          capsuleCaptureCount += 1
          updateCapsuleStatus(`记录中 · ${capsuleCaptureCount}`)
        } catch (e) {
          const err = e as BusinessError
          hilog.warn(DOMAIN, TAG, 'nativeCollector tick failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
        } finally {
          this.nativeCollecting = false
        }
      }, sec * 1000)
      this.ensureHeartbeat()
      return true
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'startNativeCollector failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
      return false
    }
  }

  stopNativeCollector(): void {
    if (nativeCollectorTimer !== undefined) {
      clearInterval(nativeCollectorTimer)
      nativeCollectorTimer = undefined
      hilog.info(DOMAIN, TAG, 'stopNativeCollector')
    }
    this.nativeCollecting = false
    this.stopHeartbeat()
    // 采集停了就不该再占着置顶胶囊；但要留宽限期——
    // Web 侧自愈是 stop→300ms→start，立刻销毁会让胶囊每轮闪一下。
    this.scheduleCapsuleTeardown()
  }

  // ===== 置顶小胶囊（前台锚）=====
  /**
   * 创建（并按需显示）置顶小胶囊。它同时是「进程前台」的凭证：官方判定规则为
   * 「进程中存在任何前台 UIAbility/UIExtensionAbility 或可见窗口 ⇒ 进程状态为前台」，
   * 而 ArkWeb 的 JS 只在进程退后台时被冻结。
   * @param show 立即显示。设置页「立即验证」传 true；采集启动时传 false（等退后台再显示）。
   *   开关关闭时（capsuleFeatureEnabled=false）本方法直接返回 false，不做任何事。
   */
  async startCapsule(show: boolean): Promise<boolean> {
    if (!capsuleFeatureEnabled) {
      hilog.info(DOMAIN, TAG, 'startCapsule skipped: capsule disabled by user')
      return false
    }
    if (!shellContext) {
      hilog.warn(DOMAIN, TAG, 'startCapsule: shellContext not ready')
      return false
    }
    return createCapsule(shellContext, show)
  }

  /**
   * 应用退至后台：把胶囊显示出来（前台锚生效）。
   * 这是「开关打开后自动出现」的执行点 —— 由 EntryAbility.onBackground 与
   * Web 侧 visibilitychange 两路触发，用户不需要任何手动操作。
   */
  async showCapsuleOnBackground(): Promise<void> {
    if (!capsuleFeatureEnabled) {
      return
    }
    if (!isCapsuleCreated()) {
      // 后台才首次创建有失败风险（窗口创建通常要求调用方窗口在前台），
      // 正常路径已在 startNativeCollector 里预创建好，这里只兜底。
      if (!shellContext) {
        return
      }
      await createCapsule(shellContext, true)
      return
    }
    await showCapsuleWindow(shellContext)
  }

  /** 应用回前台：收起胶囊（此时进程本来就是前台，不需要它占屏） */
  async hideCapsuleOnForeground(): Promise<void> {
    await hideCapsuleWindow()
  }

  /** 关闭置顶小胶囊 */
  async stopCapsule(): Promise<void> {
    this.cancelCapsuleTeardown()
    await destroyCapsule()
  }

  /** 延迟拆除胶囊：宽限期内若采集重启则取消拆除（覆盖自愈重启路径） */
  private scheduleCapsuleTeardown(): void {
    this.cancelCapsuleTeardown()
    capsuleTeardownTimer = setTimeout(() => {
      capsuleTeardownTimer = undefined
      if (isMemoryEngineRunning()) {
        // 自动记忆接管了悬浮窗生命周期：旧采集链路停止时不能把引擎的两态浮窗销毁
        hilog.info(DOMAIN, TAG, 'capsule teardown skipped: memory engine owns capsule')
        return
      }
      void this.stopCapsule()
    }, CAPSULE_TEARDOWN_GRACE_MS) as number
  }

  private cancelCapsuleTeardown(): void {
    if (capsuleTeardownTimer !== undefined) {
      clearTimeout(capsuleTeardownTimer)
      capsuleTeardownTimer = undefined
    }
  }

  /** 胶囊窗口是否已创建（未显示也算） */
  isCapsuleOn(): boolean {
    return isCapsuleCreated()
  }

  /** 胶囊是否正在显示（= 前台锚是否真的生效） */
  isCapsuleVisible(): boolean {
    return isCapsuleShowing()
  }

  getCapsuleErr(): string {
    return getCapsuleError()
  }

  /** 保活心跳：30s 一次向 Web 推送「原生链路存活」，Web 侧据此检测后台被清/任务被收 */
  private ensureHeartbeat(): void {
    if (heartbeatTimer !== undefined) return
    heartbeatTimer = setInterval(() => {
      if (!webController) return
      webController.runJavaScript(`window.__fishNativeHeartbeat && window.__fishNativeHeartbeat(Date.now())`, (err) => {
        if (err) hilog.warn(DOMAIN, TAG, 'heartbeat push failed')
      })
    }, 30_000) as number
    hilog.info(DOMAIN, TAG, 'ensureHeartbeat started')
  }

  private stopHeartbeat(): void {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = undefined
    }
  }

  isNativeCollecting(): boolean {
    return nativeCollectorTimer !== undefined
  }

  // ===== 后台保活（M档：常驻通知 + 看门狗自愈续签 + 短时兜底）=====
  /**
   * 申请长时任务。类型优先级：TASK_KEEPING（2in1 计算任务，无进度更新要求）
   * → DATA_TRANSFER（其余设备降级，靠 8 分钟续签规避 10 分钟取消规则）。
   */
  async requestBackgroundRunning(): Promise<boolean> {
    keepaliveRequested = true
    // 注册重注册入口：模块级 continuousTaskCancel 监听靠它把任务拉回来
    continuousReRegister = () => {
      void this.requestBackgroundRunning()
    }
    bindContinuousListeners()
    if (!shellContext) {
      hilog.warn(DOMAIN, TAG, 'requestBackgroundRunning: shellContext not ready')
      return false
    }
    if (continuousRunning) {
      this.ensureKeepaliveWatchdog()
      return true
    }
    const modes: string[] = ['taskKeeping', 'dataTransfer']
    for (const mode of modes) {
      if (await this.tryStartContinuous(mode)) {
        continuousRunning = true
        continuousMode = mode
        continuousReRegisterCount = 0
        keepaliveLastRefresh = Date.now()
        hilog.info(DOMAIN, TAG, 'requestBackgroundRunning ok mode=%{public}s', mode)
        this.ensureKeepaliveWatchdog()
        return true
      }
    }
    // 两种类型都失败：短时兜底照旧；看门狗每 60s 会再尝试注册常驻任务
    try {
      if (!backgroundSuspendInfo) {
        backgroundSuspendInfo = backgroundTaskManager.requestSuspendDelay('fishnote-capture', () => {
          hilog.info(DOMAIN, TAG, 'requestSuspendDelay will timeout')
          backgroundSuspendInfo = undefined
        })
        hilog.info(DOMAIN, TAG, 'requestSuspendDelay ok id=%{public}d delay=%{public}d', backgroundSuspendInfo.requestId, backgroundSuspendInfo.actualDelayTime)
      }
    } catch (e2) {
      const err2 = e2 as BusinessError
      hilog.warn(DOMAIN, TAG, 'requestSuspendDelay failed %{public}d %{public}s', err2.code, err2.message)
    }
    this.ensureKeepaliveWatchdog()
    return false
  }

  /** 按指定类型申请一次长时任务；失败只记日志并返回 false，不抛 */
  private async tryStartContinuous(mode: string): Promise<boolean> {
    if (!shellContext) {
      return false
    }
    try {
      const wantAgentInfo: wantAgent.WantAgentInfo = {
        wants: [{ bundleName: shellContext.applicationInfo.name, abilityName: 'EntryAbility' }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      }
      const wa: WantAgent = await wantAgent.getWantAgent(wantAgentInfo)
      let bgMode: backgroundTaskManager.BackgroundMode = backgroundTaskManager.BackgroundMode.DATA_TRANSFER
      if (mode === 'taskKeeping') {
        bgMode = backgroundTaskManager.BackgroundMode.TASK_KEEPING
      }
      await backgroundTaskManager.startBackgroundRunning(shellContext, bgMode, wa)
      return true
    } catch (e) {
      const err = e as BusinessError
      // TASK_KEEPING 在非 2in1 且无 ACL 时必然失败；属预期路径，降级到 dataTransfer
      hilog.warn(DOMAIN, TAG, 'startBackgroundRunning(%{public}s) failed %{public}d %{public}s', mode, err.code, err.message)
      return false
    }
  }

  async stopBackgroundRunning(): Promise<void> {
    keepaliveRequested = false
    continuousStopAt = Date.now()
    try {
      if (continuousRunning && shellContext) {
        await backgroundTaskManager.stopBackgroundRunning(shellContext)
        hilog.info(DOMAIN, TAG, 'stopBackgroundRunning ok')
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'stopBackgroundRunning failed %{public}d %{public}s', err.code, err.message)
    } finally {
      continuousRunning = false
      continuousMode = ''
    }
    if (backgroundSuspendInfo) {
      try { backgroundTaskManager.cancelSuspendDelay(backgroundSuspendInfo.requestId) } catch {}
      backgroundSuspendInfo = undefined
    }
    this.stopKeepaliveWatchdog()
  }

  /** 保活看门狗：60s 周期自愈/续签（后台任务被系统收回时重注册；按类型在阈值前续签） */
  private ensureKeepaliveWatchdog(): void {
    if (keepaliveWatchdogTimer !== undefined) return
    keepaliveWatchdogTimer = setInterval(() => {
      this.keepaliveTick()
    }, 60_000) as number
    hilog.info(DOMAIN, TAG, 'ensureKeepaliveWatchdog started')
  }

  private stopKeepaliveWatchdog(): void {
    if (keepaliveWatchdogTimer !== undefined) {
      clearInterval(keepaliveWatchdogTimer)
      keepaliveWatchdogTimer = undefined
    }
  }

  private async keepaliveTick(): Promise<void> {
    if (watchdogTicking) return
    watchdogTicking = true
    try {
      if (!keepaliveRequested) return
      const now = Date.now()
      // 第二道休眠/挂起识别网：看门狗 tick 本身迟到 ⇒ 系统刚唤醒（采集定时器可能被卡住，
      // 只靠它识别会漏）。60s 周期，迟到 2.5 个周期以上即判定。
      const wdGap = lastWatchdogTickAt > 0 ? now - lastWatchdogTickAt : 0
      lastWatchdogTickAt = now
      if (wdGap > 150_000) {
        lastSleepGapMs = wdGap
        resumeHealCount += 1
        hilog.info(DOMAIN, TAG, 'keepaliveWatchdog: resume from suspend, gap=%{public}dms', wdGap)
        await this.onSystemResume()
        return
      }
      if (!continuousRunning) {
        // 后台任务失联（进程内标志丢失）→ 重新注册常驻任务
        hilog.info(DOMAIN, TAG, 'keepaliveWatchdog: task lost, re-registering')
        await this.requestBackgroundRunning()
        return
      }
      // 周期续签阈值必须**严格小于**系统的取消阈值，否则每轮都会留出空窗：
      // dataTransfer 的取消阈值是 10 分钟（实测口径），这里 8 分钟；taskKeeping 无此约束。
      const budget = continuousMode === 'dataTransfer' ? CONTINUOUS_REFRESH_MS : TASK_KEEPING_REFRESH_MS
      if (now - keepaliveLastRefresh > budget) {
        hilog.info(DOMAIN, TAG, 'keepaliveWatchdog: periodic refresh mode=%{public}s', continuousMode)
        await this.stopBackgroundRunning()
        keepaliveRequested = true
        await this.requestBackgroundRunning()
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'keepaliveTick failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
    } finally {
      watchdogTicking = false
    }
  }

  /**
   * 系统休眠 / 应用挂起恢复后的自愈：重新申请长时任务 + 重启原生采集定时器。
   * 必须由**原生侧**自己完成——后台期间 ArkWeb 的 JS 是冻结的，Web 侧看门狗那时根本跑不了，
   * 这正是「后台停了、直到手动切回前台才恢复」的原因。幂等。
   */
  async onSystemResume(): Promise<void> {
    const now = Date.now()
    // 去重：采集定时器与看门狗可能同时识别到同一次唤醒
    if (now - lastResumeHealAt < 20_000) {
      return
    }
    if (!keepaliveRequested && !this.isNativeCollecting()) {
      return
    }
    lastResumeHealAt = now
    hilog.info(DOMAIN, TAG, 'onSystemResume: heal (keepalive=%{public}s collecting=%{public}s)',
      keepaliveRequested.toString(), this.isNativeCollecting().toString())
    if (keepaliveRequested) {
      // 无条件重注册：进程内 continuousRunning 在系统收回任务后仍是 true，不能作为判据
      continuousRunning = false
      continuousMode = ''
      await this.requestBackgroundRunning()
    }
    if (this.isNativeCollecting()) {
      await this.startNativeCollector(nativeCollectorInterval)
    }
  }

  checkBackgroundRunning(): boolean {
    return continuousRunning
  }

  /**
   * 带溯源的截屏（供调试与 AI 区分）：返回 JSON {dataUrl, source, err}
   *
   * 链路：screenshot.capture（**整块屏幕**，需 CUSTOM_SCREEN_CAPTURE）→ 仅「设备不支持 801」时才退
   * 应用内快照 → placeholder（上层丢弃这一拍并记录错误码）
   *
   * ⚠ 关于「能不能拍到其他应用」：`screenshot.capture` 官方定义就是**全屏截图**
   *   （「获取屏幕全屏截图…只能截取全屏」，可按 displayId 指定屏幕），文档里**没有**任何
   *   「本窗口被遮盖 / 必须在前后台」的前置条件 —— 它截的是 display 的合成结果，不是本应用窗口。
   *   所以只要进程还活着、屏幕亮着、display 服务正常，就能拍到当时前台的任何应用。
   *   （历史教训：曾把「被其他应用完全遮盖时返回 1400003」当成事实写进文档，并据此推断
   *   「后台记录结构性不可达」——那是错的推断。1400003 的官方语义是「屏幕管理服务没有正常启动 /
   *   底层图形图像合成渲染异常」，属**瞬时**故障，通常出现在熄屏、休眠或合成服务抖动时。）
   *
   * ⚠ 不含 screenshot.pick：交互式框选，绝不能在自动链路里出现（见下方注释）
   * ⚠ 不含录屏取帧：录屏已被移除（系统会压低显示帧率，体验代价不可接受），见 AGENTS.md
   */
  async captureScreenWithMeta(): Promise<string> {
    const ts = Date.now()
    const sys = await this.captureViaSystem()
    if (sys) {
      hilog.info(DOMAIN, TAG, 'captureScreenWithMeta: source=system')
      const metaSys: CaptureMeta = { dataUrl: sys, source: 'system', err: '', ts: ts }
      return JSON.stringify(metaSys)
    }
    const sysErr = lastCaptureErr
    // 只有「这台设备/这个形态不具备系统全屏截屏能力」（801）才退回应用内快照。
    // 201 / 401 / 1400003 都是**这一次**没取到（权限未刷新 / 参数 / 显示服务瞬时异常），
    // 此时绝不能拿「鱼记自己的窗口」冒充整屏记录 —— 那会让 Vision 去描述鱼记界面，
    // 却把摘要挂到「用户当时在做什么」上，正是「分析全部异常」的成因之一。
    if (this.isDeviceCaptureUnsupported()) {
      const comp = await this.captureViaComponent()
      if (comp) {
        hilog.info(DOMAIN, TAG, 'captureScreenWithMeta: device unsupported, fallback componentSnapshot, sysErr=%{public}s', sysErr)
        const metaComp: CaptureMeta = { dataUrl: comp, source: 'component', err: sysErr, ts: ts }
        return JSON.stringify(metaComp)
      }
    }
    // ⚠ 这里**故意不调用 screenshot.pick()**：pick 是交互式接口，2in1 上会拉起系统
    //   「选择截屏区域」UI 等用户框选。它在启动自检（App.tsx → runStartupCheck）或
    //   后台定时采集链路里出现，就会表现为「一打开应用就让我框选区域截图」，而且它
    //   阻塞等待用户操作，会把整个采集链路卡死。需要框选时只能用 capturePickManual()
    //   由用户在设置页显式点按钮触发。
    hilog.warn(DOMAIN, TAG, 'captureScreenWithMeta: skip this tick, sysErr=%{public}s', sysErr)
    const placeholder = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAuMB5oVBp3IAAAAASUVORK5CYII='
    const metaPlace: CaptureMeta = { dataUrl: placeholder, source: 'placeholder', err: sysErr || 'all_failed', ts: ts }
    return JSON.stringify(metaPlace)
  }

  /** 系统全屏截屏在这台设备上是否根本不支持（801）—— 只有这种才值得退应用内快照 */
  private isDeviceCaptureUnsupported(): boolean {
    return lastCaptureErr.startsWith('801:')
  }

  /** 统一截屏入口：优先系统全屏，失败回退应用内（兼容旧 Web） */
  async captureScreen(): Promise<string> {
    const metaStr = await this.captureScreenWithMeta()
    try {
      const obj = JSON.parse(metaStr) as CaptureMeta
      return obj.dataUrl ?? metaStr
    } catch {
      return metaStr
    }
  }

  /**
   * 手动「框选截屏」（设置页调试按钮专用，经 fishnote://capturePick 调用）。
   * 会拉起系统框选 UI 等用户操作，因此只允许用户显式触发，不进任何自动链路。
   * 返回与 captureScreenWithMeta 同构的 JSON {dataUrl, source, err, ts}。
   */
  async capturePickManual(): Promise<string> {
    const ts = Date.now()
    const shot = await this.captureViaPick()
    if (shot) {
      const meta: CaptureMeta = { dataUrl: shot, source: 'pick', err: '', ts: ts }
      return JSON.stringify(meta)
    }
    const metaErr: CaptureMeta = { dataUrl: '', source: 'pick', err: lastCaptureErr || 'pick_failed', ts: ts }
    return JSON.stringify(metaErr)
  }

  /** Web 端主题切换时调用，同步系统状态栏/导航栏图标颜色 */
  setDarkMode(isDark: boolean): void {
    try {
      const w = AppStorage.get<window.Window>('mainWindow')
      if (w) {
        const color = isDark ? '#FFFFFF' : '#000000'
        w.setWindowSystemBarProperties({
          statusBarContentColor: color,
          navigationBarContentColor: color,
        })
      }
    } catch (_) {
      // 静默处理
    }
  }

}

/** memory* 桥回包（ArkTS：对象字面量必须对应显式 interface，不能直接字面量初始化 Record） */
interface MemoryWriteReply {
  ok: boolean
  err?: string
}

interface MemoryReadReply {
  ok: boolean
  text: string
  total: number
  done: boolean
  err?: string
}

interface MemoryQueryReply {
  data: string
  total: number
  offset: number
  done: boolean
  err?: string
}

@Entry
@Component
struct Index {
  controller: webview.WebviewController = new webview.WebviewController()
  private shell: FishNoteShell = new FishNoteShell()
  @StorageProp('titleButtonRect') btnRect: window.TitleButtonRect | undefined = undefined
  @State buttonWidth: number = 138 // 默认三键宽度，由 onPageEnd 注入 Web 端
  /** EntryAbility.onBackground 经 AppStorage 通知：退后台触发 localStorage 自动快照 */
  @StorageProp('fishAppBackground') @Watch('onAppBackgroundMark') appBgMark: number = 0
  /** EntryAbility.onForeground 经 AppStorage 通知：回前台时立即体检并自愈保活/采集链路 */
  @StorageProp('fishAppForeground') @Watch('onAppForegroundMark') appFgMark: number = 0
  /** 原生记忆引擎事件（写 AppStorage，Index 转发给 Web：window.__fishMemoryEvent） */
  @StorageProp('fishMemoryEvent') @Watch('onMemoryEventMark') memEventMark: string = ''
  /** 原生记忆引擎统计（转发给 Web：window.__fishMemoryStats） */
  @StorageProp('fishMemoryStats') @Watch('onMemoryStatsMark') memStatsMark: string = ''
  /** 悬浮窗操作 deep link（转发给 Web：window.__fishMemoryDeepLink） */
  @StorageProp('fishMemoryDeepLink') @Watch('onMemoryDeepLinkMark') memDeepLinkMark: string = ''

  aboutToAppear(): void {
    // getContext(this) 自 API 18 废弃，改用 UIContext.getHostContext
    const ctx = this.getUIContext()
    uiContext = ctx
    shellContext = ctx.getHostContext()
    webController = this.controller
    // localStorage 自动快照周期任务（数据兜底，详见模块头注释）
    if (autosaveTimer === undefined) {
      autosaveTimer = setInterval(() => {
        if (!pageVisible) {
          return
        }
        // Web 侧推送还活着 ⇒ 定时拉取让路；推送停了（超过 2 个周期没动静）自动恢复拉取。
        // 两条路互为兜底：任一条能用，备份就不会停。
        if (Date.now() - lastPushAt < AUTOSAVE_PERIOD_MS * 2) {
          return
        }
        void snapshotWebStorage('periodic')
      }, AUTOSAVE_PERIOD_MS) as number
    }
    if (memSupervisorTimer === undefined) {
      memSupervisorTimer = setInterval(() => {
        const supCtx = shellContext
        if (supCtx !== undefined) {
          void superviseMemoryEngine(supCtx)
        }
      }, MEM_SUPERVISOR_MS) as number
    }
    // 同步 v2：启动壳内同步守护（RDB 初始化 + 首轮云同步；失败只记日志）
    void this.startShellSync()
  }

  aboutToDisappear(): void {
    if (autosaveTimer !== undefined) {
      clearInterval(autosaveTimer)
      autosaveTimer = undefined
    }
    if (memSupervisorTimer !== undefined) {
      clearInterval(memSupervisorTimer)
      memSupervisorTimer = undefined
    }
    // 同步 v2：页面销毁时停止守护（清定时器/watcher；云同步下次启动恢复）
    const daemon: SyncDaemon | undefined = shellSyncDaemon
    const bridge: WebBridge | undefined = shellSyncBridge
    if (bridge !== undefined) {
      bridge.dispose()
    }
    if (daemon !== undefined) {
      daemon.stop()
      shellSyncDaemon = undefined
      shellSyncBridge = undefined
    }
  }

  /** 退后台通知：立即快照（此时 ArkWeb JS 可能已冻结，失败则依赖 hide/periodic 兜底） */
  onAppBackgroundMark(): void {
    void snapshotWebStorage('background')
    // 同步 v2：退后台只降频，不停止（云目录 watcher + 兜底定时器继续跑）
    const syncDaemon: SyncDaemon | undefined = shellSyncDaemon
    if (syncDaemon !== undefined) {
      syncDaemon.onAppBackground()
    }
    // 拉起置顶胶囊：它是「进程前台」的凭证，没有它 ArkWeb 的 JS 会被冻结、采集停摆
    if (this.shell.isNativeCollecting()) {
      void this.shell.showCapsuleOnBackground()
    }
    // 自动记忆：退后台显示两态悬浮窗（窗口层内部 showWindow({focusOnShow:false})，不抢焦点）
    const memCtx = shellContext
    if (memCtx !== undefined) {
      setMemoryPageVisible(memCtx, false)
    }
  }

  /**
   * 回前台通知：不等 Web 侧 90s 心跳判废再自愈，直接由原生体检——
   * 长时任务若在后台被系统收回（或刚从系统休眠中恢复），这里一次性补回。
   */
  onAppForegroundMark(): void {
    void this.shell.hideCapsuleOnForeground()
    void this.shell.onSystemResume()
    // 同步 v2：回前台恢复常规节奏并立即补一轮
    const syncDaemon: SyncDaemon | undefined = shellSyncDaemon
    if (syncDaemon !== undefined) {
      syncDaemon.onAppForeground()
    }
    // 自动记忆：回前台收起悬浮窗，并把「迟到 >3×interval」当唤醒立即补一拍 boundary 帧
    const memCtx = shellContext
    if (memCtx !== undefined) {
      setMemoryPageVisible(memCtx, true)
    }
    // 悬浮窗操作可能发生在 ArkWeb JS 已冻结时（deep link 只写了 AppStorage），回前台补投一次
    setTimeout(() => {
      const link = AppStorage.get<string>('fishMemoryDeepLink')
      if (link !== undefined && link !== '') {
        this.forwardMemoryToWeb('__fishMemoryDeepLink', link)
      }
      this.pushMemoryStateToWeb()
    }, 800)
  }

  /** 记忆事件 → Web（引擎写 AppStorage 'fishMemoryEvent'，这里转成 JS 全局回调） */
  onMemoryEventMark(): void {
    this.forwardMemoryToWeb('__fishMemoryEvent', this.memEventMark)
  }

  /** 记忆统计 → Web */
  onMemoryStatsMark(): void {
    this.forwardMemoryToWeb('__fishMemoryStats', this.memStatsMark)
  }

  /** 悬浮窗 deep link（openMemory/pause/confirm）→ Web，由前端路由消费 */
  onMemoryDeepLinkMark(): void {
    const link: string = this.memDeepLinkMark
    this.forwardMemoryToWeb('__fishMemoryDeepLink', link)
    // 转发后清空标记：@Watch 只在「值变化」时触发，清空后同一个按钮连点两次也能再次生效
    if (link !== '' && AppStorage.get<string>('fishMemoryDeepLink') === link) {
      AppStorage.setOrCreate<string>('fishMemoryDeepLink', '')
    }
  }

  /** 统一转发：payload 已是被 JSON.stringify 过的字符串，这里再包一层保证 JS 侧拿到字符串 */
  private forwardMemoryToWeb(fn: string, payload: string): void {
    if (payload === '') {
      return
    }
    try {
      this.controller.runJavaScript(`window.${fn} && window.${fn}(${JSON.stringify(payload)})`, (error) => {
        if (error) {
          hilog.warn(DOMAIN, TAG, 'memory forward %{public}s failed', fn)
        }
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memory forward %{public}s threw: %{public}d %{public}s', fn, err.code ?? -1, err.message ?? '')
    }
  }

  /** 页面加载完成后把当前记忆统计/引擎状态推给 Web（Web 侧注册完监听后即可拿到快照） */
  pushMemoryStateToWeb(): void {
    const ctx = shellContext
    if (ctx === undefined) {
      return
    }
    try {
      const stats: string = getMemoryStatsJson(ctx)
      this.forwardMemoryToWeb('__fishMemoryStats', stats)
      const state: string = getMemoryEngineStateJson()
      this.forwardMemoryToWeb('__fishMemoryState', state)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'pushMemoryStateToWeb failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
    }
  }

  /**
   * 处理 Web 端 iframe 导航发来的搜索请求（URL scheme 桥）。
   * 说明：javaScriptProxy 注入的方法调用在真机 ArkWeb 上报 "non-injected object"（asyncMethodList
   * 与 methodList 均复现），故联网搜索改用 URL 通道——Web 端导航 fishnote://webSearch?…，本方法
   * 拦截解析后请求必应，完成后 runJavaScript 回调 window.__fishSearchCb(json)。
   */
  private async handleWebSearch(url: string): Promise<void> {
    const qs = url.split('?')[1] ?? ''
    let query = ''
    let count = 8
    let reqId = ''
    for (const kv of qs.split('&')) {
      const i = kv.indexOf('=')
      if (i <= 0) {
        continue
      }
      const key = kv.slice(0, i)
      const value = kv.slice(i + 1)
      if (key === 'q') {
        query = decodeURIComponent(value)
      } else if (key === 'count') {
        const n = parseInt(value, 10)
        count = n > 0 ? n : 8
      } else if (key === 'req') {
        // 只保留单词字符，确保拼进 runJavaScript 时是合法标识符、无注入风险
        reqId = value.replace(/[^a-zA-Z0-9_]/g, '')
      }
    }
    if (!query) {
      hilog.warn(DOMAIN, TAG, 'webSearch: empty query')
      return
    }
    const req = http.createHttp()
    let json = '[]'
    try {
      const resp = await req.request(`https://cn.bing.com/search?q=${encodeURIComponent(query)}`, {
        method: http.RequestMethod.GET,
        header: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          'Accept-Language': 'zh-CN,zh;q=0.9',
          // 强制明文响应：鸿蒙 http 客户端可能默认请求 gzip 且不解压，导致 result 乱码无法解析
          'Accept-Encoding': 'identity',
        },
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 8000,
        readTimeout: 10000,
      })
      if (resp.responseCode === 200) {
        const html = resp.result as string
        const items = parseBingResults(html, count)
        json = JSON.stringify(items)
        if (items.length === 0) {
          // 解析 0 条时打诊断日志：响应长度、是否含 b_algo、页面片段，便于定位反爬/结构变化
          hilog.warn(DOMAIN, TAG, 'webSearch parsed 0, len=%{public}d, hasBAlgo=%{public}s, snippet=%{public}s',
            html.length, html.includes('b_algo').toString(), html.slice(0, 160))
        }
      } else {
        hilog.warn(DOMAIN, TAG, 'webSearch http %{public}d', resp.responseCode)
        // 非 200 时返回 error 结构，Web 端据此给出明确报错而非「未找到文章」
        json = JSON.stringify({ error: '必应返回 HTTP ' + resp.responseCode.toString() })
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.error(DOMAIN, TAG, 'webSearch failed: %{public}d %{public}s', err.code, err.message)
      json = JSON.stringify({ error: '网络请求异常' })
    } finally {
      req.destroy()
    }
    // JSON.stringify 生成 JS 字符串字面量，天然转义引号/换行，Web 端 JSON.parse 还原。
    // 按 req 回调本次请求注册的独立回调（__fishSearchCb_<req>），避免并发搜索互相覆盖；无 req 时兼容旧回调名。
    const cb = reqId ? `${WEB_SEARCH_CB_PREFIX}_${reqId}` : WEB_SEARCH_CB_PREFIX
    try {
      this.controller.runJavaScript(`window.${cb}(${JSON.stringify(json)})`, (error) => {
        if (error) {
          hilog.warn(DOMAIN, TAG, 'webSearch callback failed')
        }
      })
    } catch (e) {
      // controller 已销毁/页面已导航等场景下 runJavaScript 可能同步抛错，避免未捕获异常
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'webSearch runJavaScript threw: %{public}d %{public}s', err.code, err.message)
    }
  }

  /**
   * 微信读书官方 Agent Skills 网关转发（URL scheme 桥）。
   * 官方网关有 CORS 限制（仅允许 weread.qq.com 源），Web 端无法直连；Web 端导航
   * fishnote://weread?op=…&data=…&key=…&req=…（data 为 Web 端拼好的完整请求体 JSON，
   * op 仅作日志与兜底用），本方法校验后以 Bearer Key 原生 POST 网关，
   * 完成后 runJavaScript 回调 window.__fishWereadCb_<req>(json)。
   * 壳侧只负责传输：HTTP 状态 + 响应体原样透传（含微信读书业务错误码），业务判断在 Web 端。
   */
  private async handleWeread(url: string): Promise<void> {
    const qs = url.split('?')[1] ?? ''
    let op = ''
    let data = '{}'
    let key = ''
    let reqId = ''
    for (const kv of qs.split('&')) {
      const i = kv.indexOf('=')
      if (i <= 0) {
        continue
      }
      const k = kv.slice(0, i)
      const v = kv.slice(i + 1)
      if (k === 'op') {
        op = decodeURIComponent(v)
      } else if (k === 'data') {
        data = decodeURIComponent(v)
      } else if (k === 'key') {
        key = decodeURIComponent(v)
      } else if (k === 'req') {
        reqId = v.replace(/[^a-zA-Z0-9_]/g, '')
      }
    }
    if (!op || !key) {
      hilog.warn(DOMAIN, TAG, 'weread: missing op or key')
      this.callbackWeread(reqId, JSON.stringify({ status: 0, error: '缺少请求参数或 API Key' }))
      return
    }
    // data = Web 端已拼好的完整请求体 JSON（api_name + skill_version + 业务参数平铺顶层，官方网关要求）。
    // 壳侧仅校验 JSON 合法性后原样发送，不解析字段（ArkTS 禁 for-in 与未标注类型的对象字面量，
    // 动态字段合并在 Web 端完成）。
    let bodyStr = ''
    try {
      JSON.parse(data) // 仅校验，非法 JSON 会抛错
      bodyStr = data
    } catch (_) {
      // data 非法时兜底：仅带接口名与版本的请求（正常不应走到）
      bodyStr = `{"api_name":${JSON.stringify(op)},"skill_version":"${WEREAD_SKILL_VERSION}"}`
    }
    const req = http.createHttp()
    try {
      const resp = await req.request('https://i.weread.qq.com/api/agent/gateway', {
        method: http.RequestMethod.POST,
        header: {
          'Authorization': `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Accept-Encoding': 'identity',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        },
        extraData: bodyStr,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 8000,
        readTimeout: 20000,
      })
      this.callbackWeread(reqId, JSON.stringify({ status: resp.responseCode, body: resp.result as string }))
    } catch (e) {
      const err = e as BusinessError
      hilog.error(DOMAIN, TAG, 'weread gateway failed: %{public}d %{public}s', err.code, err.message)
      this.callbackWeread(reqId, JSON.stringify({ status: 0, error: '网络请求异常' }))
    } finally {
      req.destroy()
    }
  }

  /**
   * 微信读书官方 Skill 包下载（URL scheme 桥）。
   * 官方 CDN（cdn.weread.qq.com）无 access-control-allow-origin，Web 端 fetch 必被 CORS 拦截，
   * 故由壳侧原生 GET：Web 端导航 fishnote://wereadSkill?url=<encoded>&req=…，
   * 壳侧校验 https + host 白名单后下载二进制并转 base64，
   * 完成后 runJavaScript 回调 window.__fishWereadSkillCb_<req>(json)。
   * ⚠ 任何失败路径都必须回调（Web 端靠回调结束等待），不允许静默 return。
   */
  private async handleWereadSkill(url: string): Promise<void> {
    const qs = url.split('?')[1] ?? ''
    let targetUrl = ''
    let reqId = ''
    try {
      for (const kv of qs.split('&')) {
        const i = kv.indexOf('=')
        if (i <= 0) {
          continue
        }
        const k = kv.slice(0, i)
        const v = kv.slice(i + 1)
        if (k === 'url') {
          targetUrl = decodeURIComponent(v)
        } else if (k === 'req') {
          // 只保留单词字符，确保拼进 runJavaScript 时是合法标识符、无注入风险
          reqId = v.replace(/[^a-zA-Z0-9_]/g, '')
        }
      }
    } catch (_) {
      this.callbackWereadSkill(reqId, JSON.stringify({ status: 0, error: '请求参数解析失败' }))
      return
    }
    const safeUrl = normalizeWereadSkillUrl(targetUrl)
    if (!safeUrl) {
      hilog.warn(DOMAIN, TAG, 'wereadSkill: rejected url')
      this.callbackWereadSkill(reqId, JSON.stringify({ status: 0, error: '不支持的更新地址' }))
      return
    }
    const req = http.createHttp()
    try {
      const resp = await req.request(safeUrl, {
        method: http.RequestMethod.GET,
        header: {
          // 二进制必须强制明文响应：客户端若协商 gzip 又不解压，zip 字节会被破坏
          'Accept-Encoding': 'identity',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        },
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: WEREAD_SKILL_CONNECT_TIMEOUT_MS,
        readTimeout: WEREAD_SKILL_READ_TIMEOUT_MS,
      })
      if (resp.responseCode < 200 || resp.responseCode >= 300) {
        hilog.warn(DOMAIN, TAG, 'wereadSkill http %{public}d', resp.responseCode)
        this.callbackWereadSkill(reqId,
          JSON.stringify({ status: resp.responseCode, error: '下载失败（HTTP ' + resp.responseCode.toString() + '）' }))
        return
      }
      if (resp.resultType !== http.HttpDataType.ARRAY_BUFFER) {
        hilog.warn(DOMAIN, TAG, 'wereadSkill unexpected resultType')
        this.callbackWereadSkill(reqId, JSON.stringify({ status: 0, error: '响应格式异常' }))
        return
      }
      const bytes = new Uint8Array(resp.result as ArrayBuffer)
      if (bytes.length > WEREAD_SKILL_MAX_BYTES) {
        hilog.warn(DOMAIN, TAG, 'wereadSkill too large: %{public}d', bytes.length)
        this.callbackWereadSkill(reqId, JSON.stringify({ status: 0, error: '更新包超过 1MB 上限' }))
        return
      }
      // 响应头取值容错（大小写不敏感、缺失给空串）；content-length 缺失时回填实际字节数
      const contentType = readHttpHeader(resp.header, 'content-type')
      const etag = readHttpHeader(resp.header, 'etag')
      const lastModified = readHttpHeader(resp.header, 'last-modified')
      let contentLength = 0
      const lengthText = readHttpHeader(resp.header, 'content-length')
      if (lengthText.length > 0) {
        const parsed = parseInt(lengthText, 10)
        if (parsed > 0) {
          contentLength = parsed
        }
      }
      if (contentLength <= 0) {
        contentLength = bytes.length
      }
      const payload: WereadSkillResult = {
        status: resp.responseCode,
        bodyBase64: new util.Base64Helper().encodeToStringSync(bytes),
        contentLength: contentLength,
      }
      if (contentType.length > 0) {
        payload.contentType = contentType
      }
      if (etag.length > 0) {
        payload.etag = etag
      }
      if (lastModified.length > 0) {
        payload.lastModified = lastModified
      }
      this.callbackWereadSkill(reqId, JSON.stringify(payload))
    } catch (e) {
      const err = e as BusinessError
      hilog.error(DOMAIN, TAG, 'wereadSkill download failed: %{public}d %{public}s', err.code, err.message)
      this.callbackWereadSkill(reqId, JSON.stringify({ status: 0, error: '网络请求异常' }))
    } finally {
      req.destroy()
    }
  }

  /** 截屏快照回调（__fishCaptureCb_<req>） */
  private callbackCapture(reqId: string, dataUrl: string): void {
    const cb = reqId ? `${CAPTURE_CB_PREFIX}_${reqId}` : CAPTURE_CB_PREFIX
    try {
      this.controller.runJavaScript(`window.${cb}(${JSON.stringify(dataUrl)})`, (error) => {
        if (error) hilog.warn(DOMAIN, TAG, 'capture callback failed')
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'capture runJavaScript threw: %{public}d %{public}s', err.code, err.message)
    }
  }

  private async handleCaptureScreen(url: string): Promise<void> {
    const qs = url.split('?')[1] ?? ''
    let reqId = ''
    for (const kv of qs.split('&')) {
      const i = kv.indexOf('=')
      if (i <= 0) continue
      if (kv.slice(0, i) === 'req') reqId = kv.slice(i + 1).replace(/[^a-zA-Z0-9_]/g, '')
    }
    // 当前为 skeleton：直接返回 1x1 占位；后续可在此接入 componentSnapshot → PixelMap → Base64
    const dataUrl = await this.shell.captureScreen()
    this.callbackCapture(reqId, dataUrl)
  }

  // ===== URL scheme 桥：截屏/权限（绕过 javaScriptProxy asyncMethodList 返回值不稳定）=====

  /** 通用 shell 回调：__fishShellCb_<reqId>(jsonString) */
  private shellCallback(reqId: string, json: string): void {
    const cb = reqId ? `${SHELL_CB_PREFIX}_${reqId}` : SHELL_CB_PREFIX
    try {
      this.controller.runJavaScript(`window.${cb}(${JSON.stringify(json)})`, (error) => {
        if (error) hilog.warn(DOMAIN, TAG, 'shellCallback failed for %{public}s', cb)
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'shellCallback threw: %{public}d %{public}s', err.code, err.message)
    }
  }

  /** fishnote://captureScreenWithMeta?req=xxx → 返回 JSON {dataUrl, source, err} */
  private async handleCaptureScreenWithMeta(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    try {
      const metaStr = await this.shell.captureScreenWithMeta()
      this.shellCallback(reqId, metaStr)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'captureScreenWithMeta failed: %{public}d %{public}s', err.code, err.message)
      const fallback: CaptureMeta = { dataUrl: '', source: 'placeholder', err: `${err.code}:${err.message}`, ts: Date.now() }
      this.shellCallback(reqId, JSON.stringify(fallback))
    }
  }

  /** fishnote://checkCapturePermission?req=xxx → 返回 "granted"|"denied"|"prompt" */
  private async handleCheckCapturePermission(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const result = await this.shell.checkCapturePermission()
    this.shellCallback(reqId, JSON.stringify(result))
  }

  /** fishnote://requestCapturePermission?req=xxx → 返回 "true"|"false" */
  private async handleRequestCapturePermission(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const result = await this.shell.requestCapturePermission()
    this.shellCallback(reqId, JSON.stringify(result))
  }

  /** fishnote://openPermissionSettings?req=xxx → 返回 "true"|"false" */
  private async handleOpenPermissionSettings(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const result = await this.shell.openPermissionSettings()
    this.shellCallback(reqId, JSON.stringify(result))
  }

  /** fishnote://getPermissionDetail?req=xxx → 返回 JSON detail */
  private async handleGetPermissionDetail(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const result = await this.shell.getPermissionDetail()
    this.shellCallback(reqId, result)
  }

  // ===== URL scheme 桥：采集控制 + 后台保活 =====
  // 说明：startNativeCollector / requestBackgroundRunning 原先只能经 javaScriptProxy 的
  // asyncMethodList 调用，真机上存在「调用抛 non-injected object」或返回值非字符串的问题，
  // 导致 Web 端拿不到 ok=true 而误判为无原生能力、降级成页面内 Web 定时（后台即停）。
  // 这里与截屏一致改走 fishnote:// 通道，由壳执行后 runJavaScript 回调。

  /** 取 URL 查询参数（键名已由 Web 端限制为单词字符） */
  private parseQueryValue(url: string, key: string): string {
    const qs = url.split('?')[1] ?? ''
    for (const kv of qs.split('&')) {
      const i = kv.indexOf('=')
      if (i <= 0) {
        continue
      }
      if (kv.slice(0, i) === key) {
        return kv.slice(i + 1)
      }
    }
    return ''
  }

  /** 解析 fishnote://sync<Action>? 的动作名（不在契约内返回 ''） */
  private parseSyncAction(url: string): string {
    const start: number = 'fishnote://'.length
    const q: number = url.indexOf('?')
    const raw: string = q > start ? url.substring(start, q) : url.substring(start)
    for (let i = 0; i < SHELL_ACTIONS.length; i += 1) {
      if (SHELL_ACTIONS[i] === raw) {
        return raw
      }
    }
    return ''
  }

  /**
   * 同步 v2 桥（BRIDGE-v2 §1 / §7 D3）：
   * Web → 壳 `fishnote://<action>?k1=v1&k2=v2&req=<id>`（实际传输：每个 param 一个 query key，
   * 值 encodeURIComponent 一次；D3 结构化参数才走 `d=<percent-encoded JSON>`）；
   * 壳 → Web `window.__fishShellCb_<id>(<信封 JSON>)`（与既有桥同一回调通道）。
   */
  private async handleSyncBridge(url: string): Promise<void> {
    const reqId: string = this.parseReqId(url)
    if (reqId === '') {
      return
    }
    const action: string = this.parseSyncAction(url)
    if (action === '') {
      this.shellCallback(reqId, shellErrEnvelope(SHELL_E_BAD_REQUEST, 'unknown sync action'))
      return
    }
    const daemon: SyncDaemon | undefined = shellSyncDaemon
    const bridge: WebBridge | undefined = shellSyncBridge
    if (daemon === undefined || bridge === undefined) {
      this.shellCallback(reqId, shellErrEnvelope(SHELL_E_NOT_READY, 'sync daemon not ready'))
      return
    }
    let raw: string = ''
    const encoded: string = this.parseQueryValue(url, 'd')
    if (encoded !== '') {
      // 兼容 D3 结构化参数：整包 JSON 走 d 参数
      try {
        raw = decodeURIComponent(encoded)
      } catch (e) {
        raw = ''
      }
      if (raw === '') {
        this.shellCallback(reqId, shellErrEnvelope(SHELL_E_BAD_REQUEST, 'bad payload'))
        return
      }
    } else {
      // 实际传输：每个 param 独立 query key（string/number，布尔为 'true'/'false' 字符串）
      raw = this.syncParamsJson(url)
    }
    const json: string = await bridge.handle(action, raw)
    this.shellCallback(reqId, json)
  }

  /** query → JSON 对象字符串（数字还原 number、'true'/'false' 还原 boolean，其余字符串） */
  private syncParamsJson(url: string): string {
    const q: number = url.indexOf('?')
    if (q < 0 || q + 1 >= url.length) {
      return '{}'
    }
    const query: string = url.substring(q + 1)
    const pairs: string[] = query.split('&')
    let out: string = '{'
    let first: boolean = true
    for (let i = 0; i < pairs.length; i += 1) {
      const pair: string = pairs[i]
      if (pair === '') {
        continue
      }
      const eq: number = pair.indexOf('=')
      const key: string = eq < 0 ? pair : pair.substring(0, eq)
      if (key === '' || key === 'req' || key === 'd') {
        continue
      }
      const rawValue: string = eq < 0 ? '' : pair.substring(eq + 1)
      let value: string = rawValue
      try {
        value = decodeURIComponent(rawValue)
      } catch (e) {
        value = rawValue
      }
      if (!first) {
        out += ','
      }
      first = false
      out += JSON.stringify(key) + ':' + this.syncParamValueJson(value)
    }
    return out + '}'
  }

  /** 单个 query 值的 JSON 字面量（数字/布尔/字符串；D3 布尔可能是 'true'/'false'） */
  private syncParamValueJson(value: string): string {
    if (value === 'true' || value === 'false') {
      return value
    }
    if (this.isNumericText(value)) {
      return value
    }
    return JSON.stringify(value)
  }

  /** 纯十进制数字（允许前导负号与小数点；非数字串一律按字符串） */
  private isNumericText(text: string): boolean {
    if (text === '') {
      return false
    }
    let start: number = 0
    if (text.charCodeAt(0) === 45) {
      start = 1
    }
    if (start >= text.length) {
      return false
    }
    let dots: number = 0
    for (let i = start; i < text.length; i += 1) {
      const code: number = text.charCodeAt(i)
      if (code === 46) {
        dots += 1
        if (dots > 1) {
          return false
        }
      } else if (code < 48 || code > 57) {
        return false
      }
    }
    return true
  }

  /** 启动壳内同步守护（幂等；失败只记日志，不影响 Web 本地可用） */
  private async startShellSync(): Promise<void> {
    if (shellSyncDaemon !== undefined || shellSyncStarting) {
      return
    }
    shellSyncStarting = true
    try {
      const ctx: common.Context | undefined = shellContext
      if (ctx === undefined) {
        hilog.warn(DOMAIN, TAG, 'sync daemon skipped: no host context')
        return
      }
      const abilityCtx: common.UIAbilityContext = ctx as common.UIAbilityContext
      const store: ShellRdb = await ShellRdb.open(abilityCtx)
      const cloud: ShellCloudFs = new ShellCloudFs()
      const evalPort: ShellEvalPort = new ShellEvalForWebview(this.controller)
      const deps: ShellSyncDeps = {
        store: store,
        cloud: cloud,
        evalPort: evalPort,
        cloudBaseDir: cloudSyncDir(),
        deviceName: 'HarmonyOS 2in1',
        ensureKeepalive: (): Promise<boolean> => {
          return this.shell.requestBackgroundRunning()
        },
      }
      const daemon: SyncDaemon = new SyncDaemon(deps)
      shellSyncDaemon = daemon
      shellSyncBridge = new WebBridge(daemon, evalPort)
      await daemon.start()
    } catch (e) {
      const err: BusinessError = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'sync daemon start failed: %{public}s', err.message)
    } finally {
      shellSyncStarting = false
    }
  }

  /** fishnote://startNativeCollector?sec=60&req=xxx → { ok, nativeCollecting, continuousRunning } */
  private async handleStartNativeCollector(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const secRaw = parseInt(this.parseQueryValue(url, 'sec'), 10)
    // 胶囊开关随本次启动一起下发：避免「用户已关闭胶囊、但采集启动时又先建出来再销毁」的闪烁
    const capRaw = this.parseQueryValue(url, 'capsule')
    if (capRaw === '0' || capRaw === '1') {
      capsuleFeatureEnabled = capRaw === '1'
    }
    const ok = await this.shell.startNativeCollector(secRaw)
    this.shellCallback(reqId, JSON.stringify({
      ok: ok,
      nativeCollecting: this.shell.isNativeCollecting(),
      continuousRunning: this.shell.checkBackgroundRunning(),
      capsuleEnabled: capsuleFeatureEnabled,
    }))
  }

  /** fishnote://stopNativeCollector?req=xxx → { ok } */
  private handleStopNativeCollector(url: string): void {
    const reqId = this.parseReqId(url)
    this.shell.stopNativeCollector()
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /** fishnote://requestBackgroundRunning?req=xxx → { ok, continuousRunning } */
  private async handleRequestBackgroundRunning(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const ok = await this.shell.requestBackgroundRunning()
    this.shellCallback(reqId, JSON.stringify({
      ok: ok,
      continuousRunning: this.shell.checkBackgroundRunning(),
    }))
  }

  /** fishnote://stopBackgroundRunning?req=xxx → { ok } */
  private async handleStopBackgroundRunning(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    await this.shell.stopBackgroundRunning()
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /** fishnote://getKeepaliveState?req=xxx → 原生定时/长时任务/补传队列/最近错误（设置页诊断） */
  private handleGetKeepaliveState(url: string): void {
    const reqId = this.parseReqId(url)
    this.shellCallback(reqId, JSON.stringify({
      nativeCollecting: this.shell.isNativeCollecting(),
      continuousRunning: this.shell.checkBackgroundRunning(),
      lastErr: this.shell.getLastCaptureError(),
      queueLen: pendingCaptures.length,
      intervalSec: nativeCollectorInterval,
      // 保活诊断（Web 端 fetchNativeState 读取）：长时任务类型 / 最近取消原因 / 休眠恢复次数
      continuousMode: continuousMode,
      cancelReason: lastContinuousCancel,
      resumeHealCount: resumeHealCount,
      sleepGapMs: lastSleepGapMs,
      // 置顶小胶囊（前台锚）诊断
      capsule: this.shell.isCapsuleOn(),
      capsuleVisible: this.shell.isCapsuleVisible(),
      capsuleErr: this.shell.getCapsuleErr(),
      capsuleWindowId: getCapsuleWindowId(),
      // 胶囊实际生效的窗口矩形（px，形如 `488x88@120,900`）。用来排查「文案被截断」：
      // window.resize() 收 px 而布局用 vp，单位错位时这里会看到明显偏小的数值。
      capsuleRect: getCapsuleRectText(),
      // 胶囊功能开关（Web 端设置页开关据此对齐）+ 是否由用户关闭
      capsuleEnabled: capsuleFeatureEnabled,
      // 自动记忆引擎诊断（JSON 字符串，Web 调试面板可直接展示）
      memoryRunning: isMemoryEngineRunning(),
      memoryEngine: getMemoryEngineStateJson(),
    }))
  }

  /**
   * fishnote://setPageVisible?visible=0|1&req=xxx → Web 端前后台切换上报。
   * visible=1 时顺带补传积压采集（页面隐藏期间 ArkWeb JS 被冻结，推不进去的结果）。
   * 延迟 600ms 补传：等 Web 侧 JS 真正恢复执行，runJavaScript 才不会石沉大海。
   */
  private handleSetPageVisible(url: string): void {
    const reqId = this.parseReqId(url)
    const raw = this.parseQueryValue(url, 'visible')
    pageVisible = raw !== '0'
    hilog.info(DOMAIN, TAG, 'pageVisible=%{public}s pending=%{public}d', pageVisible.toString(), pendingCaptures.length)
    // 自动记忆引擎独立维护可见性（退后台显示悬浮窗、回前台补拍）
    if (shellContext !== undefined) {
      setMemoryPageVisible(shellContext, pageVisible)
    }
    // 第二路「前台锚」触发：Web 侧 visibilitychange 上报。与 EntryAbility 生命周期互为兜底
    // （2in1 上窗口被遮挡时 UIAbility 未必进入后台，但 Web 的 visibility 一定会变）。
    if (this.shell.isNativeCollecting()) {
      if (pageVisible) {
        void this.shell.hideCapsuleOnForeground()
      } else {
        void this.shell.showCapsuleOnBackground()
      }
    }
    if (!pageVisible) {
      // 页面隐藏瞬间 web JS 仍然存活（刚发完这条请求）：最可靠的快照时机，不节流
      void snapshotWebStorage('hide')
    }
    if (pageVisible && pendingCaptures.length > 0) {
      setTimeout(() => {
        this.shell.flushPendingCaptures()
      }, 600)
    }
    this.shellCallback(reqId, JSON.stringify({ ok: true, pending: pendingCaptures.length }))
  }

  /** fishnote://purgeAutosave?req=xxx → 清除壳侧自动快照（Web 端「清空全部数据」前调用） */
  private handlePurgeAutosave(url: string): void {
    const reqId = this.parseReqId(url)
    purgeAutosaveDir()
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /** fishnote://listSnapshots?req=xxx → 壳侧本地快照清单（设置页「从本地快照恢复」用） */
  private handleListSnapshots(url: string): void {
    const reqId = this.parseReqId(url)
    this.shellCallback(reqId, listAutosaveSnapshots())
  }

  /**
   * fishnote://snapshotNow?req=xxx → 立刻写一份快照并回报结果。
   * 设置页「立即备份一次」用它：既让用户不必等 5 分钟，也让链路失败时当场可诊断
   * （返回值里带 stage/err，直接弹在界面上，不用连 hdc 捞 hilog）。
   */
  private async handleSnapshotNow(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    this.shellCallback(reqId, await snapshotNowJson())
  }

  /**
   * fishnote://snapshotPut?seq=N&total=T&len=L&stamp=S&data=<encodeURIComponent(片)>
   * → Web 侧主动推送快照载荷（分片，逐片回执）。集齐后走与「拉」**完全相同**的写盘 + 上云路径。
   *
   * 存在理由见 `PushBuffer` 的注释：真机上壳侧拉不到页面的 DOM Storage，而页面自己能读到 ——
   * 那就让页面读、推过来。分片是因为 URL 是 `fishnote://` 桥唯一可用的通道，单片过大会有风险；
   * `len` 是总长度，集齐后校验，宁可报错也不写半截数据。
   */
  private handleSnapshotPut(url: string): void {
    const reqId = this.parseReqId(url)
    const seq = parseInt(this.parseQueryValue(url, 'seq'), 10)
    const total = parseInt(this.parseQueryValue(url, 'total'), 10)
    const len = parseInt(this.parseQueryValue(url, 'len'), 10)
    const stamp = this.parseQueryValue(url, 'stamp')
    let data = ''
    try {
      data = decodeURIComponent(this.parseQueryValue(url, 'data'))
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'snapshotPut decode failed: %{public}s', err.message ?? String(e))
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'decode failed' }))
      return
    }
    // ⚠ 用 `!(x >= n)` 而不是 `x < n` 写边界：参数缺失时 parseInt 得到 NaN，而 NaN 参与
    // 任何大小比较都是 false —— `seq < 0` / `seq >= total` 双双为假会让 NaN 混过关，
    // 后面 `parts[NaN] = data` 会挂在数组外（表现为「集不齐」而不是报错）。取反写法能拦住 NaN。
    if (stamp === '' || !(total > 0) || total > PUSH_MAX_CHUNKS || !(seq >= 0) || !(seq < total)) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: `bad chunk meta seq=${seq} total=${total}` }))
      return
    }
    let buf = pushBuffer
    if (buf === undefined || buf.stamp !== stamp || buf.total !== total || Date.now() - buf.at > PUSH_BUFFER_TTL_MS) {
      const fresh: string[] = []
      for (let i = 0; i < total; i++) {
        fresh.push('')
      }
      buf = { stamp: stamp, total: total, len: len, at: Date.now(), parts: fresh }
      pushBuffer = buf
    }
    buf.parts[seq] = data
    buf.at = Date.now()
    let have = 0
    for (let i = 0; i < buf.total; i++) {
      if (buf.parts[i] === '') {
        break
      }
      have = i + 1
    }
    if (have < buf.total) {
      // 还没集齐：逐片回执，Web 侧据此知道推送到哪了
      lastPushAt = Date.now()
      this.shellCallback(reqId, JSON.stringify({ ok: true, have: have, total: total }))
      return
    }
    let out = ''
    for (let i = 0; i < buf.total; i++) {
      out += buf.parts[i]
    }
    const got = out.length
    pushBuffer = undefined
    if (len > 0 && got !== len) {
      hilog.warn(DOMAIN, TAG, 'snapshotPut length mismatch: got %{public}d want %{public}d', got, len)
      noteAutosave('push', 'push-len-mismatch', `got ${got} want ${len}`, got, 0, -1, 'push')
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: `length mismatch got=${got} want=${len}` }))
      return
    }
    if (!out.startsWith('{')) {
      noteAutosave('push', 'push-bad-payload', `prefix=${out.substring(0, 20)}`, got, 0, -1, 'push')
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'payload not a json object' }))
      return
    }
    lastPushAt = Date.now()
    const slot = writeSnapshotFile(out)
    if (slot < 0) {
      noteAutosave('push', 'write-failed', 'writeSnapshotFile returned -1 (见 hilog)', got, 0, -1, 'push')
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'write failed' }))
      return
    }
    lastAutosaveAt = Date.now()
    // 与拉取路径同源同处理：同一份原始载荷 → 本地快照 + 脱敏后的上云载荷
    writeCloudBackup(out)
    noteAutosave('push', 'ok', '', got, got, slot, 'push/' + lastWriteVia)
    hilog.info(DOMAIN, TAG, 'snapshot pushed by web: %{public}d bytes -> slot %{public}d', got, slot)
    this.shellCallback(reqId, JSON.stringify({ ok: true, bytes: got, slot: slot }))
  }

  /** fishnote://restoreSnapshot?idx=N&req=xxx → 用第 N 份快照覆盖 localStorage 并 reload */
  private async handleRestoreSnapshot(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const raw = parseInt(this.parseQueryValue(url, 'idx'), 10)
    const idx = raw >= 0 ? raw : -1
    const result = await restoreSnapshotSlot(idx)
    this.shellCallback(reqId, result)
  }

  /** fishnote://cloudStatus?req=xxx → 云备份载荷状态（设置页「华为云空间备份」区读取） */
  private handleCloudStatus(url: string): void {
    const reqId = this.parseReqId(url)
    this.shellCallback(reqId, cloudStatusJson())
  }

  /** fishnote://cloudRestore?req=xxx → 用云备份载荷覆盖 localStorage 并 reload */
  private async handleCloudRestore(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    this.shellCallback(reqId, await restoreCloudBackup())
  }

  /**
   * fishnote://openCloudSpace?req=xxx → 拉起「设置 > 云空间」。
   * 云备份开关在系统设置里（应用无法代办），只能把用户送到那个页面。
   * uri 取自官方《端云数据同步云侧环境部署指导》给出的云空间首页 deeplink。
   * 设备若无云空间（非大陆版 / 未登录华为账号）会走失败分支，由 Web 端提示手动前往。
   */
  private handleOpenCloudSpace(url: string): void {
    const reqId = this.parseReqId(url)
    if (!shellContext) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'shellContext not ready' }))
      return
    }
    const ctx = shellContext as common.UIAbilityContext
    const want: Want = { action: 'ohos.want.action.viewData', uri: 'hicloud://cloudDrive/getInfo?path=MainActivity' }
    ctx.startAbility(want, (err: BusinessError) => {
      if (err.code) {
        hilog.warn(DOMAIN, TAG, 'openCloudSpace failed: %{public}d %{public}s', err.code, err.message)
        this.shellCallback(reqId, JSON.stringify({ ok: false, err: `${err.code}:${err.message}` }))
      } else {
        this.shellCallback(reqId, JSON.stringify({ ok: true }))
      }
    })
  }

  /** fishnote://capturePick?req=xxx → 手动框选截屏（交互式，仅设置页调试按钮使用） */
  private async handleCapturePick(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    try {
      this.shellCallback(reqId, await this.shell.capturePickManual())
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'capturePick failed: %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
      const meta: CaptureMeta = { dataUrl: '', source: 'pick', err: `${err.code}:${err.message}`, ts: Date.now() }
      this.shellCallback(reqId, JSON.stringify(meta))
    }
  }

  /** fishnote://showCapsule?req=xxx → 立即显示置顶小胶囊（前台锚）。供设置页手动验证权限。 */
  private async handleShowCapsule(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    // 自动记忆引擎运行时，胶囊由引擎管理（两态、状态色、计数都在快照里）
    if (isMemoryEngineRunning()) {
      const okMem = await showMemoryCapsule()
      this.shellCallback(reqId, JSON.stringify({
        ok: okMem,
        memory: true,
        err: getCapsuleError(),
        windowId: getCapsuleWindowId(),
        rect: getCapsuleRectText(),
      }))
      return
    }
    const ok = await this.shell.startCapsule(true)
    this.shellCallback(reqId, JSON.stringify({
      ok: ok,
      err: this.shell.getCapsuleErr(),
      windowId: getCapsuleWindowId(),
      rect: getCapsuleRectText(),
    }))
  }

  /** fishnote://hideCapsule?req=xxx → 收起置顶小胶囊（不销毁；退后台会再次出现） */
  private async handleHideCapsule(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    if (isMemoryEngineRunning()) {
      await hideMemoryCapsule()
      this.shellCallback(reqId, JSON.stringify({ ok: true, memory: true }))
      return
    }
    await this.shell.hideCapsuleOnForeground()
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /**
   * fishnote://setCapsuleEnabled?on=0|1&req=xxx → 胶囊功能总开关（设置页的开关）。
   *
   * 这是用户要的「开关式」语义：打开 ⇒ 壳侧立即预建胶囊（此刻页面可见就先不显示），
   * 之后**应用一退到后台就自动出现**，回前台自动收起，不需要用户再点任何按钮；
   * 关闭 ⇒ 直接销毁，且 showCapsuleOnBackground 也会短路，不再自动出现。
   */
  private async handleSetCapsuleEnabled(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    const on = this.parseQueryValue(url, 'on') !== '0'
    capsuleFeatureEnabled = on
    setMemoryCapsuleEnabled(on)
    hilog.info(DOMAIN, TAG, 'setCapsuleEnabled=%{public}s', on.toString())
    if (isMemoryEngineRunning()) {
      if (on) {
        await showMemoryCapsule()
      } else {
        await hideMemoryCapsule()
      }
    }
    if (on) {
      // 采集未在跑时不建（避免只为预览而常驻一个悬浮窗）；跑着才预建
      if (this.shell.isNativeCollecting()) {
        await this.shell.startCapsule(!pageVisible)
      }
    } else {
      await this.shell.stopCapsule()
    }
    this.shellCallback(reqId, JSON.stringify({
      ok: true,
      capsuleEnabled: capsuleFeatureEnabled,
      capsule: this.shell.isCapsuleOn(),
      capsuleVisible: this.shell.isCapsuleVisible(),
      err: this.shell.getCapsuleErr(),
    }))
  }

  // ========================= 自动记忆桥（memory*） =========================

  /**
   * 4 个分片写 op 共用入口：
   *   fishnote://memoryConfig?seq=..&total=..&len=..&stamp=..&version=..&data=..
   *   fishnote://memoryPutEventBlocks?seq=..&total=..&len=..&stamp=..&date=YYYY-MM-DD&data=..
   *   fishnote://memoryPutL2?seq=..&total=..&len=..&stamp=..&date=YYYY-MM-DD&data=..
   *   fishnote://memoryProfilePut?seq=..&total=..&len=..&stamp=..&data=..
   * 集齐前每片回 {"ok":true}；集齐后 len 校验 → 原子替换目标文件。
   */
  private handleMemoryWriteChunk(url: string, op: string): void {
    const reqId = this.parseReqId(url)
    const seq = parseInt(this.parseQueryValue(url, 'seq'), 10)
    const total = parseInt(this.parseQueryValue(url, 'total'), 10)
    const len = parseInt(this.parseQueryValue(url, 'len'), 10)
    const stamp = this.parseQueryValue(url, 'stamp')
    const version = this.parseQueryValue(url, 'version')
    let date = ''
    try {
      date = decodeURIComponent(this.parseQueryValue(url, 'date'))
    } catch (e) {
      date = ''
    }
    let data = ''
    try {
      data = decodeURIComponent(this.parseQueryValue(url, 'data'))
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memory %{public}s decode failed: %{public}s', op, err.message ?? String(e))
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'decode failed' }))
      return
    }
    const assembled = assembleMemoryFragment(op, seq, total, len, stamp, date, version, data)
    if (assembled.err !== '') {
      hilog.warn(DOMAIN, TAG, 'memory %{public}s assemble failed: %{public}s', op, assembled.err)
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: assembled.err }))
      return
    }
    if (!assembled.complete) {
      this.shellCallback(reqId, JSON.stringify({ ok: true }))
      return
    }
    // 桥/URL 有可能把整份文本再包一层 JSON 字符串（既有的 double-encode 坑），
    // 落盘前按 unwrapMemoryPayload 剥掉最多两层；正常原文（以 { 或 [ 开头）原样返回。
    const payloadText: string = unwrapMemoryPayload(assembled.data)
    if (op === 'memoryConfig') {
      void this.finishMemoryConfig(reqId, payloadText)
      return
    }
    const ctx = shellContext
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'context not ready' }))
      return
    }
    if (payloadText.length === 0) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'empty payload' }))
      return
    }
    const day: string = normalizeDateKey(assembled.date)
    // 三个 put op 语义不同，必须走引擎对应函数：
    // - L1 是 append-only 多版本（同 id 会有旧 validFrom + 新 invalidAt），引擎逐行追加，绝不能覆盖；
    // - L2/L4 是整份替换（引擎内部 JSON 校验 + 原子写 tmp+rename）。
    let resultJson = ''
    if (op === 'memoryPutEventBlocks') {
      resultJson = putMemoryEventBlocks(ctx, day, payloadText)
    } else if (op === 'memoryPutL2') {
      resultJson = putMemoryL2(ctx, day, payloadText)
    } else if (op === 'memoryProfilePut') {
      resultJson = putMemoryProfileJson(ctx, payloadText)
    } else {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'unknown op' }))
      return
    }
    let ok = false
    try {
      const rec: Record<string, Object> = JSON.parse(resultJson) as Record<string, Object>
      ok = rec['ok'] === true
    } catch (e) {
      ok = false
    }
    hilog.info(DOMAIN, TAG, 'memory write %{public}s date=%{public}s chars=%{public}d ok=%{public}s',
      op, day, payloadText.length, ok.toString())
    const payload: MemoryWriteReply = { ok: ok }
    if (!ok) {
      payload.err = 'write failed'
    }
    this.shellCallback(reqId, JSON.stringify(payload))
  }

  /** config.json 集齐后立即应用：原子替换 + 按 enabled 启停引擎 */
  private async finishMemoryConfig(reqId: string, raw: string): Promise<void> {
    const ctx = shellContext
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'context not ready' }))
      return
    }
    try {
      // 新旧链路互斥：记忆引擎接管采集前先停掉旧原生采集器与旧长时任务，
      // 避免两套定时器同时截图、两套 continuous task 互相取消（记忆关闭时旧链路仍可手动恢复）。
      if (!isMemoryEngineRunning()) {
        try {
          this.shell.stopNativeCollector()
        } catch (e0) {
          hilog.warn(DOMAIN, TAG, 'finishMemoryConfig stopNativeCollector failed')
        }
        try {
          await this.shell.stopBackgroundRunning()
        } catch (e1) {
          hilog.warn(DOMAIN, TAG, 'finishMemoryConfig stopBackgroundRunning failed')
        }
      }
      const result: string = await applyMemoryConfig(ctx, raw)
      let ok = false
      try {
        const rec: Record<string, Object> = JSON.parse(result) as Record<string, Object>
        ok = rec['ok'] === true
      } catch (e) {
        ok = false
      }
      hilog.info(DOMAIN, TAG, 'memoryConfig applied ok=%{public}s result=%{public}s', ok.toString(), result)
      if (ok) {
        this.shellCallback(reqId, JSON.stringify({ ok: true }))
      } else {
        this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'config apply failed' }))
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'finishMemoryConfig failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'config apply failed' }))
    }
  }

  /**
   * fishnote://memoryRead?path=l1/2026-10-27.jsonl&offset=0&len=16000&req=..
   * → {"ok":true,"text":"<片段>","total":<文件总字符长>,"done":<bool>}
   *
   * 这是 Web shellMemory.nativeReadText 用的读文件通道（只读 l1/l2/l4，绝不允许越界）：
   * - 文件不存在必须回 {ok:true,text:'',total:0,done:true}（首日没有 l1/l2 是常态，回 err 会让 Web 报错）；
   * - offset/len 按 UTF-16 码元切片，done=读完。
   */
  private handleMemoryRead(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, text: '', total: 0, done: true, err: 'context not ready' }))
      return
    }
    let rel = ''
    try {
      rel = decodeURIComponent(this.parseQueryValue(url, 'path'))
    } catch (e) {
      rel = ''
    }
    // 只允许 fishmemory 内的相对路径，挡住 ../ 与绝对路径
    if (rel === '' || rel.indexOf('..') >= 0 || rel.startsWith('/') || rel.indexOf('\\') >= 0) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, text: '', total: 0, done: true, err: 'bad path' }))
      return
    }
    const full = memoryRoot(ctx) + '/' + rel
    if (!pathExists(full)) {
      this.shellCallback(reqId, JSON.stringify({ ok: true, text: '', total: 0, done: true }))
      return
    }
    let text = ''
    try {
      text = readTextSafe(full)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memoryRead failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
      this.shellCallback(reqId, JSON.stringify({ ok: false, text: '', total: 0, done: true, err: 'read failed' }))
      return
    }
    const total: number = text.length
    const offsetRaw = parseInt(this.parseQueryValue(url, 'offset'), 10)
    const lenRaw = parseInt(this.parseQueryValue(url, 'len'), 10)
    let offset: number = offsetRaw >= 0 ? offsetRaw : 0
    if (offset > total) {
      offset = total
    }
    let take: number = lenRaw > 0 ? lenRaw : MEMORY_QUERY_MAX_CHARS
    if (take > MEMORY_QUERY_MAX_CHARS) {
      take = MEMORY_QUERY_MAX_CHARS
    }
    let end: number = offset + take
    if (end > total) {
      end = total
    }
    const out: MemoryReadReply = {
      ok: true,
      text: text.substring(offset, end),
      total: total,
      done: end >= total
    }
    this.shellCallback(reqId, JSON.stringify(out))
  }

  /**
   * fishnote://memoryQuery?path=l0/2026-10-27.jsonl&offset=0&len=200000&compact=1&req=..
   * → {"data":"<片段>","total":<文件总字符长>,"offset":<本片起点>,"done":<bool>}
   * 片段按 UTF-16 索引切；compact=1 时 l0 jsonl 会抹掉 thumb 载荷（确定性变换，offset 可续读）。
   * 说明：这是 task 书早期约定的 op；Web 实际走 memoryRead（上面），保留本 op 作兼容/调试用。
   */
  private handleMemoryQuery(url: string): void {
    const reqId = this.parseReqId(url)
    const empty: MemoryQueryReply = { data: '', total: 0, offset: 0, done: true }
    const ctx = shellContext
    if (ctx === undefined) {
      empty.err = 'context not ready'
      this.shellCallback(reqId, JSON.stringify(empty))
      return
    }
    let rel = ''
    try {
      rel = decodeURIComponent(this.parseQueryValue(url, 'path'))
    } catch (e) {
      rel = ''
    }
    // 只允许 fishmemory 内的相对路径，挡住 ../ 与绝对路径
    if (rel === '' || rel.indexOf('..') >= 0 || rel.startsWith('/') || rel.indexOf('\\') >= 0) {
      empty.err = 'bad path'
      this.shellCallback(reqId, JSON.stringify(empty))
      return
    }
    const full = memoryRoot(ctx) + '/' + rel
    if (!pathExists(full)) {
      this.shellCallback(reqId, JSON.stringify(empty))
      return
    }
    // total 恒为「文件原始字符数」（Web 用它判断是否读完），分页也对原文进行。
    // compact 只在一次请求覆盖整份文件时生效，避免把 JSON 行切断无法解析；
    // 它服务 memoryQuery 兼容别名（Web 正式通道是 memoryRead，不需要 compact）。
    const text: string = readTextSafe(full)
    const compact = this.parseQueryValue(url, 'compact') === '1'
    const total: number = text.length
    const offsetRaw = parseInt(this.parseQueryValue(url, 'offset'), 10)
    const lenRaw = parseInt(this.parseQueryValue(url, 'len'), 10)
    let offset: number = offsetRaw >= 0 ? offsetRaw : 0
    if (offset > total) {
      offset = total
    }
    let take: number = lenRaw > 0 ? lenRaw : MEMORY_QUERY_MAX_CHARS
    if (take > MEMORY_QUERY_MAX_CHARS) {
      take = MEMORY_QUERY_MAX_CHARS
    }
    let end: number = offset + take
    if (end > total) {
      end = total
    }
    let chunk: string = text.substring(offset, end)
    if (compact && offset === 0 && end >= total && rel.endsWith('.jsonl')) {
      chunk = compactL0Text(chunk)
    }
    const out: MemoryQueryReply = {
      data: chunk,
      total: total,
      offset: offset,
      done: end >= total
    }
    this.shellCallback(reqId, JSON.stringify(out))
  }

  /**
   * fishnote://memoryPullFrames?date=YYYY-MM-DD&cursor=..&limit=400&compact=1&req=..
   * → {"ok":true,"dateKey":"..","items":[L0Frame...],"next":"<dateKey>#<line>","hasMore":bool}
   * Web 按天翻页读到 hasMore=false；compact=1 时剥掉 items[i].thumb 省带宽。
   */
  private handleMemoryPullFrames(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, items: [], next: '', hasMore: false, err: 'context not ready' }))
      return
    }
    let date = ''
    try {
      date = decodeURIComponent(this.parseQueryValue(url, 'date'))
    } catch (e) {
      date = ''
    }
    let cursor = ''
    try {
      cursor = decodeURIComponent(this.parseQueryValue(url, 'cursor'))
    } catch (e) {
      cursor = ''
    }
    const limitRaw = parseInt(this.parseQueryValue(url, 'limit'), 10)
    const limit: number = limitRaw > 0 ? limitRaw : 400
    let json = ''
    try {
      json = pullFramesJson(ctx, date, cursor, limit)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memoryPullFrames failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
      this.shellCallback(reqId, JSON.stringify({ ok: false, items: [], next: '', hasMore: false, err: 'pull failed' }))
      return
    }
    if (this.parseQueryValue(url, 'compact') === '1') {
      json = stripFramesThumb(json)
    }
    this.shellCallback(reqId, json)
  }

  /**
   * fishnote://memoryPullResults?cursor=..&limit=400&req=..
   * → {"ok":true,"items":[MemoryResultRecord...],"next":"<dateKey>#<line>","hasMore":bool}
   */
  private handleMemoryPullResults(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, items: [], next: '', hasMore: false, err: 'context not ready' }))
      return
    }
    let cursor = ''
    try {
      cursor = decodeURIComponent(this.parseQueryValue(url, 'cursor'))
    } catch (e) {
      cursor = ''
    }
    const limitRaw = parseInt(this.parseQueryValue(url, 'limit'), 10)
    const limit: number = limitRaw > 0 ? limitRaw : 400
    let json = ''
    try {
      json = pullResultsJson(ctx, cursor, limit)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memoryPullResults failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
      this.shellCallback(reqId, JSON.stringify({ ok: false, items: [], next: '', hasMore: false, err: 'pull failed' }))
      return
    }
    this.shellCallback(reqId, json)
  }

  /** fishnote://memoryAckCursor?cursor=f_..&kind=frames|results&req=.. → {"ok":true} */
  private handleMemoryAckCursor(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    let cursor = ''
    try {
      cursor = decodeURIComponent(this.parseQueryValue(url, 'cursor'))
    } catch (e) {
      cursor = ''
    }
    const kindRaw = this.parseQueryValue(url, 'kind')
    const kind: string = kindRaw === 'frames' ? 'frames' : 'results'
    if (ctx !== undefined && cursor !== '') {
      ackMemoryCursor(ctx, kind, cursor)
    }
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /** fishnote://memoryStats?req=.. → MemoryNativeStats（Web 探测原生桥是否可用的唯一探针） */
  private handleMemoryStats(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    let json = ''
    if (ctx !== undefined) {
      try {
        json = getMemoryStatsJson(ctx)
      } catch (e) {
        const err = e as BusinessError
        hilog.warn(DOMAIN, TAG, 'memoryStats failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
        json = ''
      }
    }
    if (json === '') {
      // 降级响应：字段齐全但全部为默认值，Web 侧据此判断「桥在、引擎没启动」
      json = JSON.stringify({
        running: false,
        taskMode: 'none',
        framesToday: 0,
        analyzedToday: 0,
        callsToday: 0,
        tokensToday: 0,
        pendingFrames: 0,
        queueBytes: 0,
        cursor: '',
        lastErr: 'context not ready',
        lastErrAt: '',
        capsuleRect: '',
        version: 'memory-engine-v1',
        storageBytes: 0,
        enabled: false,
        intervalSec: 60,
        paused: false,
        pausedUntil: '',
        queueFiles: 0,
        configVersion: '',
        lastCaptureAt: 0,
        lastError: 'context not ready',
        capsuleVisible: false,
      })
    }
    this.shellCallback(reqId, json)
  }

  /**
   * fishnote://memoryCapsule?pending=N&activity=..&activityMeta=..&req=..
   * Web 补「今天待确认事件块数 / 最近活动」，原生并入悬浮窗快照的 web* 字段
   * （与原生 pending=待分析帧数、activity=模型识别标题分开，互不覆盖）。
   */
  private handleMemoryCapsule(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    const pendingRaw = parseInt(this.parseQueryValue(url, 'pending'), 10)
    const pending: number = pendingRaw > 0 ? pendingRaw : 0
    let activity = ''
    try {
      activity = decodeURIComponent(this.parseQueryValue(url, 'activity'))
    } catch (e) {
      activity = ''
    }
    let activityMeta = ''
    try {
      activityMeta = decodeURIComponent(this.parseQueryValue(url, 'activityMeta'))
    } catch (e) {
      activityMeta = ''
    }
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'context not ready' }))
      return
    }
    try {
      applyMemoryCapsule(ctx, pending, activity, activityMeta)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memoryCapsule failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'capsule failed' }))
      return
    }
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /** fishnote://memoryClear?range=today|7d|all 或 ?date=YYYY-MM-DD&req=.. → {"ok":true} */
  private handleMemoryClear(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'context not ready' }))
      return
    }
    let date = ''
    try {
      date = decodeURIComponent(this.parseQueryValue(url, 'date'))
    } catch (e) {
      date = ''
    }
    const range = this.parseQueryValue(url, 'range')
    try {
      if (date !== '') {
        clearMemoryForDate(ctx, date)
      } else {
        clearMemoryJson(ctx, range === '' ? 'today' : range)
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memoryClear failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'clear failed' }))
      return
    }
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /** fishnote://memoryPause?until=ISO 或 ?minutes=60&req=.. → {"ok":true} */
  private handleMemoryPause(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    if (ctx === undefined) {
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'context not ready' }))
      return
    }
    let until = ''
    try {
      until = decodeURIComponent(this.parseQueryValue(url, 'until'))
    } catch (e) {
      until = ''
    }
    const minutesRaw = parseInt(this.parseQueryValue(url, 'minutes'), 10)
    try {
      if (until !== '') {
        pauseMemoryUntil(ctx, until)
      } else {
        pauseMemoryEngine(ctx, minutesRaw > 0 ? minutesRaw : 60)
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'memoryPause failed: %{public}d %{public}s', err.code ?? -1, err.message ?? '')
      this.shellCallback(reqId, JSON.stringify({ ok: false, err: 'pause failed' }))
      return
    }
    this.shellCallback(reqId, JSON.stringify({ ok: true }))
  }

  /** fishnote://memoryProfileGet?req=.. → profile.json 原文（不存在回 "{}"） */
  private handleMemoryProfileGet(url: string): void {
    const reqId = this.parseReqId(url)
    const ctx = shellContext
    let raw = '{}'
    if (ctx !== undefined) {
      try {
        raw = getMemoryProfileJson(ctx)
      } catch (e) {
        raw = '{}'
      }
    }
    this.shellCallback(reqId, raw)
  }

  /** fishnote://flushPending?req=xxx → 手动补传积压采集 */
  private handleFlushPending(url: string): void {
    const reqId = this.parseReqId(url)
    const n = pendingCaptures.length
    this.shell.flushPendingCaptures()
    this.shellCallback(reqId, JSON.stringify({ ok: true, flushed: n }))
  }

  /** runJavaScript 回调节点（__fishWereadCb_<req>），透传 {status, body|error} */
  private callbackWeread(reqId: string, json: string): void {
    const cb = reqId ? `__fishWereadCb_${reqId}` : '__fishWereadCb'
    try {
      this.controller.runJavaScript(`window.${cb}(${JSON.stringify(json)})`, (error) => {
        if (error) {
          hilog.warn(DOMAIN, TAG, 'weread callback failed')
        }
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'weread runJavaScript threw: %{public}d %{public}s', err.code, err.message)
    }
  }

  /** runJavaScript 回调节点（__fishWereadSkillCb_<req>），透传 Skill 包下载结果 */
  private callbackWereadSkill(reqId: string, json: string): void {
    const cb = reqId ? `${WEREAD_SKILL_CB_PREFIX}_${reqId}` : WEREAD_SKILL_CB_PREFIX
    try {
      this.controller.runJavaScript(`window.${cb}(${JSON.stringify(json)})`, (error) => {
        if (error) {
          hilog.warn(DOMAIN, TAG, 'wereadSkill callback failed')
        }
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'wereadSkill runJavaScript threw: %{public}d %{public}s', err.code, err.message)
    }
  }

  /**
   * 打开外部链接：Web 端点击链接时导航 fishnote://openExternal?url=…（隐藏 iframe 通道，
   * 与 webSearch 同机制）。校验 http/https 后以 ohos.want.action.viewData 隐式 Want
   * 调起系统默认浏览器，不让 WebView 自身导航离开应用。
   */
  private handleOpenExternal(url: string): void {
    const qs = url.split('?')[1] ?? ''
    let target = ''
    for (const kv of qs.split('&')) {
      const i = kv.indexOf('=')
      if (i <= 0) {
        continue
      }
      if (kv.slice(0, i) === 'url') {
        target = decodeURIComponent(kv.slice(i + 1))
      }
    }
    // 安全校验：只放行 http/https，拒绝 javascript:/data: 等危险 scheme
    if (!/^https?:\/\//i.test(target)) {
      hilog.warn(DOMAIN, TAG, 'openExternal: unsafe url rejected')
      return
    }
    if (!shellContext) {
      hilog.error(DOMAIN, TAG, 'openExternal: shellContext not ready')
      return
    }
    const ctx = shellContext as common.UIAbilityContext
    const want: Want = { action: 'ohos.want.action.viewData', uri: target }
    ctx.startAbility(want, (err: BusinessError) => {
      if (err.code) {
        hilog.error(DOMAIN, TAG, 'openExternal failed: %{public}d %{public}s', err.code, err.message)
      }
    })
  }

  /**
   * 读取单个文件 → PickFileItem（path/dirUri 为文件夹导入的定位信息）。
   * 分派：纯文本 → 壳侧 readTextSync 直接读文本（无 base64，省桥内存）；
   *       图片   → 壳侧系统 OCR（离线 textRecognition）；其余二进制 → base64 交 Web 端 pdf.js/mammoth。
   */
  private async readFileItem(uri: string, path?: string, dirUri?: string): Promise<PickFileItem> {
    const name = this.fileNameOf(uri)
    const item: PickFileItem = { name: name, mimeType: mimeOf(name), size: 0, path: path, dirUri: dirUri, uri: uri }
    try {
      const stat = fs.statSync(uri)
      item.size = stat.size
      if (TEXT_EXT.test(name)) {
        // 纯文本：直接读 UTF-8 前段（AI 提炼足够）
        const textOpt: ReadTextOptions = { length: MAX_TEXT_BYTES }
        item.text = fs.readTextSync(uri, textOpt)
      } else if (isImageName(name)) {
        const file = fs.openSync(uri, fs.OpenMode.READ_ONLY)
        const buf = new ArrayBuffer(Math.min(stat.size, MAX_PICK_BYTES))
        fs.readSync(file.fd, buf)
        fs.closeSync(file)
        item.text = await this.ocrImage(buf)
      } else {
        const file = fs.openSync(uri, fs.OpenMode.READ_ONLY)
        const buf = new ArrayBuffer(Math.min(stat.size, MAX_PICK_BYTES))
        fs.readSync(file.fd, buf)
        fs.closeSync(file)
        item.base64 = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'readFileItem %{public}s failed: %{public}d %{public}s', name, err.code, err.message)
    }
    return item
  }

  /**
   * 分批回传文件结果：达到阈值立即回调，避免全部文件一次性 JSON.stringify 触发 OOM。
   * 末尾补 { done: true } 结束标记，Web 端据此 resolve。
   */
  private pushPickBatch(reqId: string, items: PickFileItem[], tag: string, done: boolean): void {
    if (items.length > 0) {
      this.callbackPick(reqId, JSON.stringify(items), tag)
    }
    if (done) {
      this.callbackPick(reqId, JSON.stringify({ done: true }), tag)
    }
  }

  /** 从 URL 解析 reqId（fishnote://…?req=xxx 统一解析） */
  private parseReqId(url: string): string {
    const qs = url.split('?')[1] ?? ''
    for (const kv of qs.split('&')) {
      const i = kv.indexOf('=')
      if (i <= 0) {
        continue
      }
      if (kv.slice(0, i) === 'req') {
        return kv.slice(i + 1).replace(/[^a-zA-Z0-9_]/g, '')
      }
    }
    return ''
  }

  /** runJavaScript 回调节点（__fishPickCb_<req>），统一收口 */
  private callbackPick(reqId: string, json: string, tag: string): void {
    const cb = reqId ? `__fishPickCb_${reqId}` : '__fishPickCb'
    try {
      this.controller.runJavaScript(`window.${cb}(${JSON.stringify(json)})`, (error) => {
        if (error) {
          hilog.warn(DOMAIN, TAG, '%{public}s callback failed', tag)
        }
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, '%{public}s runJavaScript threw: %{public}d %{public}s', tag, err.code, err.message)
    }
  }

  /**
   * 知识库文件导入：Web 端导航 fishnote://pickFiles?req=…（URL scheme 通道，同 webSearch）。
   * DocumentViewPicker 多选文件 → 逐个读取（图片走系统 textRecognition OCR 直接返回文本，
   * 其余返回 base64 由 Web 端 pdf.js/mammoth 解析）→ runJavaScript 回调 window.__fishPickCb_<req>。
   */
  private async handlePickFiles(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    try {
      if (!shellContext) {
        throw new Error('shellContext not ready')
      }
      const viewPicker = new picker.DocumentViewPicker(shellContext)
      const opt = new picker.DocumentSelectOptions()
      opt.maxSelectNumber = 50
      opt.fileSuffixFilters = [
        '.pdf', '.docx', '.txt', '.md', '.markdown', '.csv', '.json', '.log',
        '.png', '.jpg', '.jpeg', '.webp', '.bmp',
      ]
      const uris = await viewPicker.select(opt)
      // 先回传总数（Web 端整体进度条目标值），再分批回传文件
      this.callbackPick(reqId, JSON.stringify({ total: (uris ?? []).length }), 'pickFiles')
      let items: PickFileItem[] = []
      let batchBytes = 0
      for (const uri of uris ?? []) {
        // dirUri = 文件真实父目录 URI（「打开所在文件夹」定位到最近一层）
        const it = await this.readFileItem(uri, undefined, parentUriOf(uri))
        items.push(it)
        batchBytes += it.base64 ? it.base64.length : 0
        if (items.length >= PICK_BATCH_FILES || batchBytes >= PICK_BATCH_BYTES) {
          this.pushPickBatch(reqId, items, 'pickFiles', false)
          items = []
          batchBytes = 0
        }
      }
      this.pushPickBatch(reqId, items, 'pickFiles', true)
    } catch (e) {
      const err = e as BusinessError
      hilog.error(DOMAIN, TAG, 'pickFiles failed: %{public}d %{public}s', err.code, err.message)
      this.callbackPick(reqId, JSON.stringify({ error: '文件选择失败' }), 'pickFiles')
    }
  }

  /**
   * 知识库文件夹导入：Web 端导航 fishnote://pickDirectory?req=…。
   * DocumentSelectMode.FOLDER 拉起目录选择（系统能力 UserFileService.FolderSelection，2in1/平板支持）→
   * 关键：listFileSync 仅接受「应用沙箱路径」，picker 返回的是 file://… URI，直接传会抛错
   * 导致真机回退多选文件。先用 fileUri.FileUri(uri).path 转成真实路径再递归列出（社区通用做法）。
   * 设备不支持目录选择时回退到多选文件。
   */
  private async handlePickDirectory(url: string): Promise<void> {
    const reqId = this.parseReqId(url)
    try {
      if (!shellContext) {
        throw new Error('shellContext not ready')
      }
      const viewPicker = new picker.DocumentViewPicker(shellContext)
      const opt = new picker.DocumentSelectOptions()
      opt.selectMode = picker.DocumentSelectMode.FOLDER
      opt.maxSelectNumber = 1
      const uris = await viewPicker.select(opt)
      const dirUri = uris && uris.length > 0 ? uris[0] : ''
      if (!dirUri) {
        // 用户取消：空数组 + done 标记
        this.pushPickBatch(reqId, [], 'pickDirectory', true)
        return
      }
      const dirPath = new fileUri.FileUri(dirUri).path
      if (!fs.statSync(dirPath).isFile()) {
        // 目录：转沙箱路径后递归列出全部文件（跳过子目录项），分批回传防 OOM
        const base = dirPath.replace(/\/+$/, '')
        const listOpt: ListFileOptions = { recursion: true }
        const rels = fs.listFileSync(dirPath, listOpt)
        // 先统计真实文件数（递归列表可能含子目录项），作为整体进度总数回传
        let fileCount = 0
        for (const rel of rels ?? []) {
          if (!rel) {
            continue
          }
          const p = base + (rel.startsWith('/') ? rel : '/' + rel)
          try {
            if (fs.statSync(p).isFile()) {
              fileCount++
            }
          } catch {
            /* 单条目无法访问则忽略，不计数 */
          }
        }
        // 文件夹名取路径末段（Web 端「导入文件夹」分类条目用）
        const folderName = dirPath.slice(dirPath.lastIndexOf('/') + 1)
        this.callbackPick(reqId, JSON.stringify({ total: fileCount, folderName: folderName, folderUri: dirUri }), 'pickDirectory')
        // 分批读取并回传
        let items: PickFileItem[] = []
        let batchBytes = 0
        for (const rel of rels ?? []) {
          if (!rel) {
            continue
          }
          const fullPath = base + (rel.startsWith('/') ? rel : '/' + rel)
          try {
            if (!fs.statSync(fullPath).isFile()) {
              continue
            }
          } catch {
            continue
          }
          // dirUri 传文件真实父目录 URI（嵌套目录时为最近一层，而非导入时选中的顶层）
          const it = await this.readFileItem(fullPath, rel, subDirUri(dirUri, rel))
          items.push(it)
          batchBytes += it.base64 ? it.base64.length : 0
          if (items.length >= PICK_BATCH_FILES || batchBytes >= PICK_BATCH_BYTES) {
            this.pushPickBatch(reqId, items, 'pickDirectory', false)
            items = []
            batchBytes = 0
          }
        }
        this.pushPickBatch(reqId, items, 'pickDirectory', true)
      } else {
        // 个别设备 FOLDER 模式未生效（selectMode 无效果），返回的是单文件 URI：按单文件导入
        const folderName = dirPath.slice(dirPath.lastIndexOf('/') + 1)
        const parentUri = parentUriOf(dirUri)
        this.callbackPick(reqId, JSON.stringify({ total: 1, folderName: folderName, folderUri: parentUri }), 'pickDirectory')
        this.pushPickBatch(reqId, [await this.readFileItem(dirPath, undefined, parentUri)], 'pickDirectory', true)
      }
    } catch (e) {
      // 设备不支持目录选择等失败：回退到多选文件（同一 reqId 走 pickFiles 回调）
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'pickDirectory failed, fallback to multi-file: %{public}d %{public}s', err.code, err.message)
      await this.handlePickFiles(url.replace('pickDirectory', 'pickFiles'))
      return
    }
  }

  /**
   * 打开源文件所在文件夹，直接定位到系统文件管理器的对应位置。
   *
   * 只走显式拉起：隐式 viewData + type='general.folder' 实测会弹系统「无合适打开方式」
   * 提示（系统无应用声明 folder 查看能力），再兜底显式也晚了——干脆一步到位。
   * 显式拉起华为文件管理器（候选 bundle 依序尝试），传 fileUri（目录 URI）+
   * fileManager.start.path（目录路径）定位参数（社区通行做法）。
   */
  private handleOpenFolder(url: string): void {
    try {
      const qs = url.split('?')[1] ?? ''
      let raw = ''
      for (const kv of qs.split('&')) {
        const i = kv.indexOf('=')
        if (i <= 0) {
          continue
        }
        if (kv.slice(0, i) === 'uri') {
          raw = kv.slice(i + 1)
        }
      }
      const uri = decodeURIComponent(raw)
      if (!uri || !shellContext) {
        hilog.warn(DOMAIN, TAG, 'openFolder skipped: uri=%{public}s', uri)
        return
      }
      this.openInFileManager(uri)
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'openFolder threw: %{public}d %{public}s', err.code, err.message)
    }
  }

  /** 显式拉起系统文件管理器并定位目录（社区方案：bundle/ability + fileUri / fileManager.start.path 参数） */
  private openInFileManager(dirUri: string): void {
    if (!shellContext) {
      hilog.error(DOMAIN, TAG, 'openInFileManager: shellContext not ready')
      return
    }
    const ctx = shellContext as common.UIAbilityContext
    // 目录 URI → 沙箱路径（文件管理器按路径定位）
    let dirPath = ''
    try {
      dirPath = new fileUri.FileUri(dirUri).path
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'openInFileManager uri->path failed: %{public}d %{public}s', err.code, err.message)
    }
    // 候选 bundle 依序尝试（不同设备/系统版本文件管理器包名不同），首个成功即停
    const candidates: FileManagerCandidate[] = [
      { bundle: 'com.huawei.hmos.filemanager', ability: 'MainAbility' },
      { bundle: 'com.ohos.filemanager', ability: 'FileManagerAbility' },
    ]
    let idx = 0
    const tryNext = (): void => {
      if (idx >= candidates.length) {
        hilog.warn(DOMAIN, TAG, 'openInFileManager: all candidates failed')
        return
      }
      const c = candidates[idx]
      idx++
      const want: Want = {
        bundleName: c.bundle,
        abilityName: c.ability,
        parameters: { 'fileUri': dirUri, 'fileManager.start.path': dirPath },
      }
      ctx.startAbility(want, (err: BusinessError) => {
        if (err.code) {
          hilog.warn(DOMAIN, TAG, 'openInFileManager %{public}s failed: %{public}d %{public}s', c.bundle, err.code, err.message)
          tryNext()
        } else {
          hilog.info(DOMAIN, TAG, 'openInFileManager started: %{public}s', c.bundle)
        }
      })
    }
    tryNext()
  }

  /**
   * 打开源文件：viewData + stream 授权（含 flags，见 handleOpenFolder 注释），
   * 拉起系统默认应用（文档/图片阅读器）直接查看文件。Web 端导航 fishnote://openFile?uri=…。
   */
  private handleOpenFile(url: string): void {
    try {
      const qs = url.split('?')[1] ?? ''
      let raw = ''
      for (const kv of qs.split('&')) {
        const i = kv.indexOf('=')
        if (i <= 0) {
          continue
        }
        if (kv.slice(0, i) === 'uri') {
          raw = kv.slice(i + 1)
        }
      }
      const uri = decodeURIComponent(raw)
      // 只放行 file:// 文件 URI（拒绝其他 scheme）
      if (!uri.startsWith('file://') || !shellContext) {
        hilog.warn(DOMAIN, TAG, 'openFile skipped: uri=%{public}s', uri)
        return
      }
      const params: Record<string, Object> = { 'ability.params.stream': [uri] }
      const flags: number = wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION | wantConstant.Flags.FLAG_AUTH_WRITE_URI_PERMISSION
      const want: Want = {
        action: 'ohos.want.action.viewData',
        uri: uri,
        type: mimeOf(uri),
        parameters: params,
        flags: flags,
      }
      const ctx = shellContext as common.UIAbilityContext
      ctx.startAbility(want, (err: BusinessError) => {
        if (err.code) {
          hilog.warn(DOMAIN, TAG, 'openFile failed: %{public}d %{public}s', err.code, err.message)
        } else {
          hilog.info(DOMAIN, TAG, 'openFile started: %{public}s', uri)
        }
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'openFile threw: %{public}d %{public}s', err.code, err.message)
    }
  }

  /** 从 file:// URI 提取文件名（DocumentViewPicker 返回 uri 格式形如 file://…/xxx.pdf） */
  private fileNameOf(uri: string): string {
    const idx = uri.lastIndexOf('/')
    const raw = idx >= 0 ? uri.slice(idx + 1) : uri
    // 壳可能返回带 URL 编码的名称，简单解码空格等
    try {
      return decodeURIComponent(raw)
    } catch (_) {
      return raw
    }
  }

  /** 图片 OCR：字节 → PixelMap → textRecognition，返回识别文本（失败返回空串） */
  private async ocrImage(buf: ArrayBuffer): Promise<string> {
    try {
      const source = image.createImageSource(buf)
      const pixelMap = await source.createPixelMap()
      try {
        const visionInfo: textRecognition.VisionInfo = { pixelMap: pixelMap }
        const config: textRecognition.TextRecognitionConfiguration = { isDirectionDetectionSupported: false }
        const res = await textRecognition.recognizeText(visionInfo, config)
        return res.value ?? ''
      } finally {
        pixelMap.release()
        source.release()
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'ocrImage failed: %{public}d %{public}s', err.code, err.message)
      return ''
    }
  }

  /** 接管网页文件选择：拉起系统文档选择器，过滤 .json 备份 */
  private async pickFile(event: OnShowFileSelectorEvent): Promise<void> {
    try {
      if (!shellContext) {
        event.result.handleFileList([])
        return
      }
      const viewPicker = new picker.DocumentViewPicker(shellContext)
      const opt = new picker.DocumentSelectOptions()
      opt.maxSelectNumber = 1
      opt.fileSuffixFilters = ['备份 JSON|.json']
      const uris = await viewPicker.select(opt)
      event.result.handleFileList(uris ?? [])
    } catch (e) {
      const err = e as BusinessError
      hilog.error(DOMAIN, TAG, 'pickFile failed: %{public}d %{public}s', err.code, err.message)
      event.result.handleFileList([])
    }
  }

  build() {
    Stack() {
      // ===== 底层：WebView 全屏填充 =====
      Web({ src: '', controller: this.controller })
        .id("webview")
        .onControllerAttached(() => {
          try {
            webController = this.controller
            const ctx = this.getUIContext().getHostContext()
            if (ctx) {
              this.controller.setPathAllowingUniversalAccess([ctx.resourceDir])
              this.controller.loadUrl('file://' + ctx.resourceDir + '/webapp/index.html')
              hilog.info(DOMAIN, TAG, 'loading webapp from resfile: %{public}s/webapp/index.html', ctx.resourceDir)
            }
          } catch (e) {
            const err = e as BusinessError
            hilog.error(DOMAIN, TAG, 'onControllerAttached failed: %{public}d %{public}s', err.code, err.message)
          }
        })
        .fileAccess(true)
        .domStorageAccess(true)
        .darkMode(WebDarkMode.Auto)
        .javaScriptAccess(true)
        .zoomAccess(false)
        .javaScriptProxy({
          object: this.shell,
          name: 'fishNoteShell',
          methodList: ['startMoving', 'setDarkMode', 'getLastCaptureError', 'stopNativeCollector', 'checkBackgroundRunning', 'isNativeCollecting'],
          asyncMethodList: ['saveFile', 'captureScreen', 'captureScreenWithMeta', 'checkCapturePermission', 'requestCapturePermission', 'getPermissionDetail', 'openPermissionSettings', 'startNativeCollector', 'requestBackgroundRunning', 'stopBackgroundRunning'],
          controller: this.controller,
        })
        .onLoadIntercept((event) => {
          const url = event.data.getRequestUrl()
          // ===== 同步 v2 桥（BRIDGE-v2 §1）：fishnote://sync<Action>?d=<percent-encoded JSON>&req=<id> =====
          if (url.startsWith('fishnote://sync')) {
            void this.handleSyncBridge(url)
            return true // 取消导航，由壳内同步守护接管
          }
          if (url.startsWith('fishnote://webSearch?')) {
            void this.handleWebSearch(url)
            return true // 取消导航，由壳侧接管搜索
          }
          if (url.startsWith('fishnote://wereadSkill?')) {
            void this.handleWereadSkill(url)
            return true // 取消导航，由壳侧原生下载微信读书 Skill 包（官方 CDN 无 CORS 头）
          }
          if (url.startsWith('fishnote://weread?')) {
            void this.handleWeread(url)
            return true // 取消导航，由壳侧原生转发微信读书官方网关请求
          }
          if (url.startsWith('fishnote://openExternal?')) {
            this.handleOpenExternal(url)
            return true // 取消导航，改由壳侧调起系统默认浏览器
          }
          if (url.startsWith('fishnote://pickFiles?')) {
            void this.handlePickFiles(url)
            return true // 取消导航，由壳侧拉起系统文档选择器
          }
          if (url.startsWith('fishnote://pickDirectory?')) {
            void this.handlePickDirectory(url)
            return true // 取消导航，由壳侧拉起系统目录选择器
          }
          if (url.startsWith('fishnote://openFolder?')) {
            this.handleOpenFolder(url)
            return true // 取消导航，由壳侧在文件管理器中打开目录
          }
          if (url.startsWith('fishnote://openFile?')) {
            this.handleOpenFile(url)
            return true // 取消导航，由壳侧拉起系统默认应用打开文件
          }
          if (url.startsWith('fishnote://captureScreen?')) {
            void this.handleCaptureScreen(url)
            return true // 取消导航，由壳侧快照 WebView 并回调
          }
          // ===== 截屏/权限 URL scheme 桥（绕过 javaScriptProxy asyncMethodList 不稳定返回值）=====
          if (url.startsWith('fishnote://captureScreenWithMeta?')) {
            void this.handleCaptureScreenWithMeta(url)
            return true
          }
          if (url.startsWith('fishnote://checkCapturePermission?')) {
            void this.handleCheckCapturePermission(url)
            return true
          }
          if (url.startsWith('fishnote://requestCapturePermission?')) {
            void this.handleRequestCapturePermission(url)
            return true
          }
          if (url.startsWith('fishnote://openPermissionSettings?')) {
            void this.handleOpenPermissionSettings(url)
            return true
          }
          if (url.startsWith('fishnote://getPermissionDetail?')) {
            void this.handleGetPermissionDetail(url)
            return true
          }
          // ===== 采集控制 / 后台保活（绕过 javaScriptProxy asyncMethodList 不稳定）=====
          if (url.startsWith('fishnote://startNativeCollector?')) {
            void this.handleStartNativeCollector(url)
            return true
          }
          if (url.startsWith('fishnote://stopNativeCollector?')) {
            this.handleStopNativeCollector(url)
            return true
          }
          if (url.startsWith('fishnote://requestBackgroundRunning?')) {
            void this.handleRequestBackgroundRunning(url)
            return true
          }
          if (url.startsWith('fishnote://stopBackgroundRunning?')) {
            void this.handleStopBackgroundRunning(url)
            return true
          }
          if (url.startsWith('fishnote://getKeepaliveState?')) {
            this.handleGetKeepaliveState(url)
            return true
          }
          if (url.startsWith('fishnote://setPageVisible?')) {
            this.handleSetPageVisible(url)
            return true
          }
          if (url.startsWith('fishnote://flushPending?')) {
            this.handleFlushPending(url)
            return true
          }
          if (url.startsWith('fishnote://purgeAutosave?')) {
            this.handlePurgeAutosave(url)
            return true
          }
          if (url.startsWith('fishnote://listSnapshots?')) {
            this.handleListSnapshots(url)
            return true
          }
          if (url.startsWith('fishnote://snapshotNow?')) {
            void this.handleSnapshotNow(url)
            return true
          }
          if (url.startsWith('fishnote://snapshotPut?')) {
            this.handleSnapshotPut(url)
            return true
          }
          if (url.startsWith('fishnote://restoreSnapshot?')) {
            void this.handleRestoreSnapshot(url)
            return true
          }
          if (url.startsWith('fishnote://cloudStatus?')) {
            this.handleCloudStatus(url)
            return true
          }
          if (url.startsWith('fishnote://cloudRestore?')) {
            void this.handleCloudRestore(url)
            return true
          }
          if (url.startsWith('fishnote://openCloudSpace?')) {
            this.handleOpenCloudSpace(url)
            return true
          }
          if (url.startsWith('fishnote://capturePick?')) {
            void this.handleCapturePick(url)
            return true
          }
          if (url.startsWith('fishnote://showCapsule?')) {
            void this.handleShowCapsule(url)
            return true
          }
          if (url.startsWith('fishnote://hideCapsule?')) {
            void this.handleHideCapsule(url)
            return true
          }
          if (url.startsWith('fishnote://setCapsuleEnabled?')) {
            void this.handleSetCapsuleEnabled(url)
            return true
          }
          // ===== 自动记忆桥（契约见 app/src/lib/shellMemory.ts） =====
          if (url.startsWith('fishnote://memoryConfig?')) {
            this.handleMemoryWriteChunk(url, 'memoryConfig')
            return true
          }
          if (url.startsWith('fishnote://memoryPutEventBlocks?')) {
            this.handleMemoryWriteChunk(url, 'memoryPutEventBlocks')
            return true
          }
          if (url.startsWith('fishnote://memoryPutL2?')) {
            this.handleMemoryWriteChunk(url, 'memoryPutL2')
            return true
          }
          if (url.startsWith('fishnote://memoryProfilePut?')) {
            this.handleMemoryWriteChunk(url, 'memoryProfilePut')
            return true
          }
          if (url.startsWith('fishnote://memoryProfileGet?')) {
            this.handleMemoryProfileGet(url)
            return true
          }
          if (url.startsWith('fishnote://memoryRead?')) {
            this.handleMemoryRead(url)
            return true
          }
          // 早期 task 书约定的读 op（Web 实际已改用 memoryRead），保留兼容
          if (url.startsWith('fishnote://memoryQuery?')) {
            this.handleMemoryQuery(url)
            return true
          }
          if (url.startsWith('fishnote://memoryPullFrames?')) {
            this.handleMemoryPullFrames(url)
            return true
          }
          if (url.startsWith('fishnote://memoryPullResults?')) {
            this.handleMemoryPullResults(url)
            return true
          }
          if (url.startsWith('fishnote://memoryAckCursor?')) {
            this.handleMemoryAckCursor(url)
            return true
          }
          if (url.startsWith('fishnote://memoryStats?')) {
            this.handleMemoryStats(url)
            return true
          }
          if (url.startsWith('fishnote://memoryClear?')) {
            this.handleMemoryClear(url)
            return true
          }
          if (url.startsWith('fishnote://memoryPause?')) {
            this.handleMemoryPause(url)
            return true
          }
          if (url.startsWith('fishnote://memoryCapsule?')) {
            this.handleMemoryCapsule(url)
            return true
          }
          return false
        })
        .onShowFileSelector((event) => {
          if (!event) {
            return false
          }
          this.pickFile(event)
          return true
        })
        .onAlert((event) => {
          if (event) {
            hilog.info(DOMAIN, TAG, 'Web alert: %{public}s', event.message ?? '')
            event.result.handleConfirm()
          }
          return true
        })
        .onConfirm((event) => {
          hilog.info(DOMAIN, TAG, 'Web confirm: %{public}s', event.message ?? '')
          if (event) {
            // 默认确认，避免 confirm 阻塞导致删除无反应（Harmony ArkWeb 默认需显式处理）
            event.result.handleConfirm()
          }
          return true
        })
        .onErrorReceive((event) => {
          if (event) {
            hilog.error(DOMAIN, TAG, 'load error: %{public}d %{public}s',
              event.error.getErrorCode(), event.error.getErrorInfo())
          }
        })
        .onPageEnd(() => {
          // 注入 CSS 变量供 Web 端自适应避让（三键宽度/高度 + 紧贴边距）
          const btnW = (this.btnRect?.width ?? 138) + 12
          const btnH = (this.btnRect?.height ?? 40) + 4
          this.buttonWidth = btnW
          try {
            this.controller.runJavaScript(
              `(function(){var s=document.documentElement.style;s.setProperty('--system-btn-width','${btnW}px');s.setProperty('--system-btn-height','${btnH}px');s.setProperty('--shell-drag-height','12px');})()`
            )
          } catch (_) { /* ignore */ }
          // 先尝试自动恢复（数据被清后重新播种时注入快照），再打一次快照基线
          void (async () => {
            // finally：restoreAutosaveIfNeeded 里的桥调用即使超时/抛错，也必须照打一次基线快照
            try {
              await restoreAutosaveIfNeeded()
            } finally {
              void snapshotWebStorage('pageEnd')
            }
          })()
          // Web 侧注册完 window.__fishMemory* 监听后，主动推一次统计/引擎状态 + 未消费的悬浮窗 deep link
          setTimeout(() => {
            const pendingLink = AppStorage.get<string>('fishMemoryDeepLink')
            if (pendingLink !== undefined && pendingLink !== '') {
              this.forwardMemoryToWeb('__fishMemoryDeepLink', pendingLink)
            }
            this.pushMemoryStateToWeb()
          }, 800)
        })
        .width('100%')
        .height('100%')

      // ===== 顶层：窄条拖拽回落层（12vp，仅覆盖标题栏极顶部，Web 端标题区域由 JS bridge 精准处理） =====
      Row() {
        // 左 35%：拖拽手柄——不可见，对应各页面标题文字区域顶部
        Blank()
          .layoutWeight(35)
          .onTouch((event: TouchEvent) => {
            if (event.type === TouchType.Down) {
              const w = AppStorage.get<window.Window>('mainWindow')
              if (w) {
                w.startMoving().catch(() => {
                  // 非自由窗口模式下失败，静默处理
                })
              }
            }
          })
        // 右 65%：系统三键 + 页面操作区，事件穿透到 WebView
        Blank()
          .layoutWeight(65)
          .hitTestBehavior(HitTestMode.None)
      }
      .width('100%')
      .height(12)
    }
    .alignContent(Alignment.Top) // 拖拽 Row 对齐到顶部，WebView 填满
    .width('100%')
    .height('100%')
    .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
  }
}
