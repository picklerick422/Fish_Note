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

const DOMAIN = 0x0000
const TAG = 'FishNoteShell'
/** 联网搜索回调全局函数名前缀：Web 端按请求注册 __fishSearchCb_<reqId>，壳侧据此精确回调 */
const WEB_SEARCH_CB_PREFIX = '__fishSearchCb'
const CAPTURE_CB_PREFIX = '__fishCaptureCb'
const SHELL_CB_PREFIX = '__fishShellCb'
/** URL scheme 桥请求 ID 计数器（Web 端注册 __fishShellCb_<reqId> 回调） */
let shellReqCounter: number = 0
/** 微信读书官方 Agent Skills 网关 skill_version（官方 Skill 包要求每次请求携带） */
const WEREAD_SKILL_VERSION = '1.0.4'

/** 保存 base64 内容到用户选择的位置（DocumentViewPicker.save）；失败时抛出，让 Web 端感知 */
async function saveToUserFile(context: common.Context, filename: string, base64: string): Promise<void> {
  try {
    // 先解码：非法 base64 直接失败，不拉起保存框、不残留空文件
    const data = new util.Base64Helper().decodeSync(base64)
    const saverPicker = new picker.DocumentViewPicker(context)
    const opt = new picker.DocumentSaveOptions()
    opt.newFileNames = [filename]
    const uris = await saverPicker.save(opt)
    if (!uris || uris.length === 0) {
      return // 用户取消，非错误
    }
    const file = fs.openSync(uris[0], fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
    try {
      fs.writeSync(file.fd, data.buffer)
    } finally {
      fs.closeSync(file)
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

/** 壳侧持有的 UIAbility 上下文（javaScriptProxy 注册对象禁止声明属性，故置于模块级） */
let shellContext: common.Context | undefined = undefined
let uiContext: UIContext | undefined = undefined
/** 最近一次系统截屏失败原因（供 Web 诊断，成功时清空） */
let lastCaptureErr: string = ''
/** WebView 控制器（原生定时推送用） */
let webController: webview.WebviewController | undefined = undefined
/** 原生定时器 */
let nativeCollectorTimer: number | undefined = undefined
let nativeCollectorInterval: number = 60
/** 短时挂起延迟信息 */
let backgroundSuspendInfo: backgroundTaskManager.DelaySuspendInfo | undefined = undefined
let continuousRunning: boolean = false
/** 原生侧保活心跳定时器（30s 一次，向 Web 报告原生采集链路存活；Web 据此发现后台被清） */
let heartbeatTimer: number | undefined = undefined
/** 保活看门狗定时器（60s 周期：任务失联重连 + 15min 周期续签常驻任务） */
let keepaliveWatchdogTimer: number | undefined = undefined
/** Web 是否请求过后台保活（看门狗据此自愈/续签） */
let keepaliveRequested: boolean = false
/** 最近一次常驻任务注册时间（周期续签用） */
let keepaliveLastRefresh: number = 0
/** 看门狗重入保护 */
let watchdogTicking: boolean = false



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
}

/** 权限请求扩展结果（用于日志，不依赖 unknown） */
interface PermissionRequestDetail {
  dialogShownResults?: boolean[]
  errorReasons?: string[]
}

/** 权限诊断详情（显式类型规避 arkts-no-untyped-obj-literals） */
interface PermissionDetailInfo {
  selfCapture: number
  selfRecording: number
  tokenId: number
  tokenCapture: number
  tokenRecording: number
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

/** 注入到网页 window.fishNoteShell 的原生桥（只声明方法，不声明属性） */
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
      let selfStatus2: number = -9
      try { selfStatus = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_CAPTURE') as number } catch {}
      try { selfStatus2 = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_RECORDING') as number } catch {}
      let tokenCapture: number = -9
      let tokenRecording: number = -9
      let tokenId: number = -1
      try {
        if (shellContext) {
          tokenId = shellContext.applicationInfo.accessTokenId
          tokenCapture = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_CAPTURE') as number
          try { tokenRecording = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_RECORDING') as number } catch {}
        }
      } catch {}
      const detail: PermissionDetailInfo = {
        selfCapture: selfStatus,
        selfRecording: selfStatus2,
        tokenId: tokenId,
        tokenCapture: tokenCapture,
        tokenRecording: tokenRecording,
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
        try {
          const selfSt2 = atManager.getSelfPermissionStatus('ohos.permission.CUSTOM_SCREEN_RECORDING')
          hilog.info(DOMAIN, TAG, 'captureViaSystem: getSelf RECORDING=%{public}d', selfSt2 as number)
        } catch {}
      } catch (e0) {
        const err0 = e0 as BusinessError
        hilog.warn(DOMAIN, TAG, 'captureViaSystem selfCheck failed %{public}d', err0.code ?? -1)
      }
      const tokenId: number = shellContext.applicationInfo.accessTokenId
      const status = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_CAPTURE')
      hilog.info(DOMAIN, TAG, 'captureViaSystem: checkAccessToken CAPTURE=%{public}d token=%{public}d', status, tokenId)
      try {
        const status2 = await atManager.checkAccessToken(tokenId, 'ohos.permission.CUSTOM_SCREEN_RECORDING')
        hilog.info(DOMAIN, TAG, 'captureViaSystem: checkAccessToken RECORDING=%{public}d', status2)
      } catch {}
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
        const packer = image.createImagePacker()
        const packOpts: image.PackingOption = { format: 'image/png', quality: 100 }
        const buf: ArrayBuffer = await packer.packToData(pm, packOpts)
        packer.release()
        const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
        hilog.info(DOMAIN, TAG, 'captureViaSystem: packed b64Len=%{public}d', b64.length)
        lastCaptureErr = ''
        return 'data:image/png;base64,' + b64
      } finally {
        pm.release()
      }
    } catch (e) {
      const err = e as BusinessError
      // 201=权限未授予 801=设备不支持 1400003=服务异常(通常窗口不可见/被遮挡) 401=参数错误
      // 201 关键排查：设置里已开但运行时报 201 —— 进程内 token 未刷新，需完全杀掉应用再启动
      lastCaptureErr = `${err.code}:${err.message}`
      hilog.warn(DOMAIN, TAG, 'captureViaSystem failed code=%{public}d msg=%{public}s', err.code, err.message)
      if (err.code === 201) {
        hilog.warn(DOMAIN, TAG, 'captureViaSystem: 201 despite settings -> kill & restart app to refresh token, pick() fallback will try')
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
          const packer = image.createImagePacker()
          const opts: image.PackingOption = { format: 'image/png', quality: 100 }
          const buf: ArrayBuffer = await packer.packToData(pm, opts)
          packer.release()
          const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
          hilog.info(DOMAIN, TAG, 'captureViaComponent: window.snapshot ok, bytes=%{public}d', b64.length)
          return 'data:image/png;base64,' + b64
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
        const packer = image.createImagePacker()
        const compPackOpts: image.PackingOption = { format: 'image/png', quality: 100 }
        const buf: ArrayBuffer = await packer.packToData(pm, compPackOpts)
        packer.release()
        const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
        hilog.info(DOMAIN, TAG, 'captureViaComponent: componentSnapshot ok, bytes=%{public}d', b64.length)
        return 'data:image/png;base64,' + b64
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
   * 系统截屏 pick（API12+，2in1/平板支持）— 文档未声明需要任何权限（错误码仅 801/1400003），
   * 当 screenshot.capture 因权限/窗口可见性失败时作为无权限的第二全屏路径。
   * 注意：pick 仅支持 displayId=0 主屏。
   */
  private async captureViaPick(): Promise<string | null> {
    try {
      const pickInfo: screenshot.PickInfo = await screenshot.pick()
      const pm: image.PixelMap = pickInfo.pixelMap
      try {
        const packer = image.createImagePacker()
        const packOpts: image.PackingOption = { format: 'image/png', quality: 100 }
        const buf: ArrayBuffer = await packer.packToData(pm, packOpts)
        packer.release()
        const b64: string = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
        hilog.info(DOMAIN, TAG, 'captureViaPick: ok, bytes=%{public}d', b64.length)
        return 'data:image/png;base64,' + b64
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

  // ===== 原生定时采集（M档保活核心：分屏/前台稳定全屏，完全后台 1400003 静默丢弃）=====
  private nativeCollecting: boolean = false

  private pushNativeCapture(metaStr: string): void {
    if (!webController) {
      hilog.warn(DOMAIN, TAG, 'pushNativeCapture: webController not ready')
      return
    }
    try {
      const meta = JSON.parse(metaStr) as CaptureMeta
      // 只丢弃占位图（系统与 pick 全失败且组件也失败）；component 回退即使带 1400003 也保留证据入库，
      // 否则自动采集在 1400003 场景下会完全无记录，且用户看不到“应用内回退”提示
      if (meta.source === 'placeholder') {
        hilog.info(DOMAIN, TAG, 'nativeCollector: placeholder drop err=%{public}s', meta.err)
        return
      }
      // metaStr 已是 JSON 字符串，直接传给 Web 端 parse；不再二次 stringify（会导致双引号转义）
      webController.runJavaScript(`window.__fishNativeCapturePush && window.__fishNativeCapturePush(JSON.parse(${JSON.stringify(metaStr)}))`, (err) => {
        if (err) hilog.warn(DOMAIN, TAG, 'nativeCollector push failed')
      })
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'pushNativeCapture threw %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
    }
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
      // 立即首拍
      this.pushNativeCapture(await this.captureScreenWithMeta())
      nativeCollectorTimer = setInterval(async () => {
        if (this.nativeCollecting) {
          hilog.info(DOMAIN, TAG, 'nativeCollector: skip tick, previous still running')
          return
        }
        this.nativeCollecting = true
        try {
          const metaStr = await this.captureScreenWithMeta()
          this.pushNativeCapture(metaStr)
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
  async requestBackgroundRunning(): Promise<boolean> {
    keepaliveRequested = true
    if (!shellContext) {
      hilog.warn(DOMAIN, TAG, 'requestBackgroundRunning: shellContext not ready')
      return false
    }
    if (continuousRunning) {
      this.ensureKeepaliveWatchdog()
      return true
    }
    try {
      const wantAgentInfo: wantAgent.WantAgentInfo = {
        wants: [{ bundleName: shellContext.applicationInfo.name, abilityName: 'EntryAbility' }],
        actionType: wantAgent.OperationType.START_ABILITY,
        requestCode: 0,
        wantAgentFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
      }
      const wa: WantAgent = await wantAgent.getWantAgent(wantAgentInfo)
      await backgroundTaskManager.startBackgroundRunning(shellContext, backgroundTaskManager.BackgroundMode.DATA_TRANSFER, wa)
      continuousRunning = true
      keepaliveLastRefresh = Date.now()
      hilog.info(DOMAIN, TAG, 'requestBackgroundRunning ok')
      this.ensureKeepaliveWatchdog()
      return true
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'requestBackgroundRunning failed %{public}d %{public}s', err.code, err.message)
      // 短时兜底照旧；看门狗每 60s 会再尝试注册常驻任务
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
  }

  async stopBackgroundRunning(): Promise<void> {
    keepaliveRequested = false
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
    }
    if (backgroundSuspendInfo) {
      try { backgroundTaskManager.cancelSuspendDelay(backgroundSuspendInfo.requestId) } catch {}
      backgroundSuspendInfo = undefined
    }
    this.stopKeepaliveWatchdog()
  }

  /** 保活看门狗：60s 周期自愈/续签（后台任务被系统收回时重注册；每 15min 周期续签降低收回概率） */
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
      if (!continuousRunning) {
        // 后台任务失联（进程内标志丢失）→ 重新注册常驻任务
        hilog.info(DOMAIN, TAG, 'keepaliveWatchdog: task lost, re-registering')
        await this.requestBackgroundRunning()
        return
      }
      // 周期续签：DATA_TRANSFER 常驻任务每 15 分钟重新注册一次
      if (Date.now() - keepaliveLastRefresh > 15 * 60_000) {
        hilog.info(DOMAIN, TAG, 'keepaliveWatchdog: periodic refresh')
        await this.stopBackgroundRunning()
        await this.requestBackgroundRunning()
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'keepaliveTick failed %{public}d %{public}s', err.code ?? -1, err.message ?? String(e))
    } finally {
      watchdogTicking = false
    }
  }

  checkBackgroundRunning(): boolean {
    return continuousRunning
  }

  /** 带溯源的截屏（供调试与 AI 区分）：返回 JSON {dataUrl, source, err}
   *  链路：screenshot.capture（全屏，需权限）→ screenshot.pick（全屏，无需权限，2in1 支持）
   *        → componentSnapshot（应用内，无需权限）→ placeholder
   */
  async captureScreenWithMeta(): Promise<string> {
    const sys = await this.captureViaSystem()
    if (sys) {
      hilog.info(DOMAIN, TAG, 'captureScreenWithMeta: source=system')
      const metaSys: CaptureMeta = { dataUrl: sys, source: 'system', err: '' }
      return JSON.stringify(metaSys)
    }
    const sysErr = lastCaptureErr
    // 第二优先：无权限的全屏 pick（capture 报 201/801 时往往能成功）
    const pick = await this.captureViaPick()
    if (pick) {
      hilog.info(DOMAIN, TAG, 'captureScreenWithMeta: pick fullscreen ok, sysErr=%{public}s', sysErr)
      const metaPick: CaptureMeta = { dataUrl: pick, source: 'pick', err: sysErr }
      return JSON.stringify(metaPick)
    }
    // 系统失败详细原因已在 captureViaSystem/captureViaPick 中 hilog，继续尝试应用内
    const comp = await this.captureViaComponent()
    if (comp) {
      hilog.info(DOMAIN, TAG, 'captureScreenWithMeta: fallback to componentSnapshot, sysErr=%{public}s', sysErr)
      // 将系统失败原因透传给前端，便于 toast 精确提示（201 需重授权，801 设备不支持）
      const metaComp: CaptureMeta = { dataUrl: comp, source: 'component', err: sysErr }
      return JSON.stringify(metaComp)
    }
    hilog.warn(DOMAIN, TAG, 'captureScreenWithMeta: all paths failed, placeholder sysErr=%{public}s', sysErr)
    const placeholder = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAuMB5oVBp3IAAAAASUVORK5CYII='
    const metaPlace: CaptureMeta = { dataUrl: placeholder, source: 'placeholder', err: sysErr || 'all_failed' }
    return JSON.stringify(metaPlace)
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

@Entry
@Component
struct Index {
  controller: webview.WebviewController = new webview.WebviewController()
  private shell: FishNoteShell = new FishNoteShell()
  @StorageProp('titleButtonRect') btnRect: window.TitleButtonRect | undefined = undefined
  @State buttonWidth: number = 138 // 默认三键宽度，由 onPageEnd 注入 Web 端

  aboutToAppear(): void {
    // getContext(this) 自 API 18 废弃，改用 UIContext.getHostContext
    const ctx = this.getUIContext()
    uiContext = ctx
    shellContext = ctx.getHostContext()
    webController = this.controller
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
      const fallback: CaptureMeta = { dataUrl: '', source: 'placeholder', err: `${err.code}:${err.message}` }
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
          if (url.startsWith('fishnote://webSearch?')) {
            void this.handleWebSearch(url)
            return true // 取消导航，由壳侧接管搜索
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
