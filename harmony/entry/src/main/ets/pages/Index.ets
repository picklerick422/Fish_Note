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
import { abilityAccessCtrl, common, Want, wantConstant } from '@kit.AbilityKit'
import { window, UIContext } from '@kit.ArkUI'
import { http } from '@kit.NetworkKit'
import { image } from '@kit.ImageKit'
import { screenshot } from '@kit.ArkUI'
import { textRecognition } from '@kit.CoreVisionKit'

const DOMAIN = 0x0000
const TAG = 'FishNoteShell'
/** 联网搜索回调全局函数名前缀：Web 端按请求注册 __fishSearchCb_<reqId>，壳侧据此精确回调 */
const WEB_SEARCH_CB_PREFIX = '__fishSearchCb'
const CAPTURE_CB_PREFIX = '__fishCaptureCb'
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

/** 确保截屏权限已授予：已授予直接 true，未授予则弹框请求 */
async function ensureScreenCapturePermission(): Promise<boolean> {
  if (!shellContext) return false
  try {
    const atManager = abilityAccessCtrl.createAtManager()
    // 检查当前授权状态
    const tokenId = (shellContext as common.UIAbilityContext).callerTokenId ?? 0
    // 更稳妥：直接请求，系统会自动判断已授权则静默通过
    const perms: Array<string> = ['ohos.permission.CUSTOM_SCREEN_CAPTURE']
    const res = await atManager.requestPermissionsFromUser(shellContext as common.UIAbilityContext, perms as unknown as Array<never>)
    // authResults: 0 已授权，-1 拒绝
    const granted = res.authResults[0] === 0
    hilog.info(DOMAIN, TAG, 'requestPermissions result granted=%{public}s', String(granted))
    return granted
  } catch (e) {
    const err = e as BusinessError
    hilog.warn(DOMAIN, TAG, 'ensureScreenCapturePermission failed %{public}d %{public}s', err.code, err.message)
    return false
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

  /** 截屏：优先 screenshot.capture（系统级，需 CUSTOM_SCREEN_CAPTURE 权限，2in1/平板/手机）；失败回退 componentSnapshot（应用内 WebView） */
  async captureScreen(): Promise<string> {
    // 0) 确保权限（首次会弹系统授权框）
    await ensureScreenCapturePermission()
    // 1) 系统级全屏截屏
    try {
      const pm: image.PixelMap = await screenshot.capture({ displayId: 0 })
      try {
        const packer = image.createImagePacker()
        const buf: ArrayBuffer = await packer.packing(pm, { format: 'image/png', quality: 100 })
        packer.release()
        const b64 = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
        hilog.info(DOMAIN, TAG, 'captureScreen: screenshot.capture ok, bytes=%{public}d', b64.length)
        return 'data:image/png;base64,' + b64
      } finally {
        pm.release()
      }
    } catch (e) {
      const err = e as BusinessError
      hilog.warn(DOMAIN, TAG, 'screenshot.capture failed %{public}d %{public}s, fallback to componentSnapshot', err.code, err.message)
    }
    // 2) 回退：组件级快照（仅截 WebView 自身，需 Web 已设 id="webview"）
    try {
      if (uiContext) {
        const pm = uiContext.getComponentSnapshot().getSync('webview', { scale: 1, waitUntilRenderFinished: true })
        try {
          const packer = image.createImagePacker()
          const buf: ArrayBuffer = await packer.packing(pm, { format: 'image/png', quality: 100 })
          packer.release()
          const b64 = new util.Base64Helper().encodeToStringSync(new Uint8Array(buf))
          hilog.info(DOMAIN, TAG, 'captureScreen: componentSnapshot ok, bytes=%{public}d', b64.length)
          return 'data:image/png;base64,' + b64
        } finally {
          pm.release()
        }
      }
    } catch (e2) {
      const err2 = e2 as BusinessError
      hilog.warn(DOMAIN, TAG, 'componentSnapshot failed %{public}d %{public}s', err2.code, err2.message)
    }
    hilog.warn(DOMAIN, TAG, 'captureScreen: all methods failed, return placeholder')
    return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAuMB5oVBp3IAAAAASUVORK5CYII='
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
          methodList: ['startMoving', 'setDarkMode'],
          asyncMethodList: ['saveFile', 'captureScreen'],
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
          return false
        })
        .onShowFileSelector((event) => {
          if (!event) {
            return false
          }
          this.pickFile(event)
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
