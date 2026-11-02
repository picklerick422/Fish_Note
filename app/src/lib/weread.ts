/**
 * 微信读书官方 Agent Skills 网关出口：
 * - 鸿蒙壳内：URL scheme 桥（fishnote://weread?…，壳侧 onLoadIntercept 拦截后原生转发，
 *   绕开官方网关仅允许 weread.qq.com 源的 CORS 限制）——同 lib/search.ts 的隐藏 iframe 模式
 * - 壳外（开发）：走 Vite dev 代理 /weread-proxy → i.weread.qq.com
 * - 无壳无代理（浏览器正式版）：请求 404，抛出明确错误
 * 本层只负责把网关响应的 JSON 对象原样返回，业务解析与错误码映射由调用方处理。
 *
 * 另外承担 Skill 包下载出口（官方 CDN https://cdn.weread.qq.com 无 CORS，浏览器不能直连）：
 * 壳内走 fishnote://wereadSkill 桥，壳外 dev 走 Vite /weread-skill-proxy 代理。
 */
import { useSettingsStore } from '@/store/useSettingsStore'
import { getActiveSkillVersion } from '@/store/useWereadSkillStore'
import { base64ToUint8, isAllowedSkillUrl, type SkillDownload } from './wereadSkill'

/** 壳侧完成后回调的全局函数名前缀（Index.ets 的 handleWeread 按 req 回调 __fishWereadCb_<req>） */
const WEREAD_CB = '__fishWereadCb'
/** Skill 包下载桥回调前缀（Index.ets 按 req 回调 __fishWereadSkillCb_<req>） */
const WEREAD_SKILL_CB = '__fishWereadSkillCb'
/** 桥请求整体超时（壳侧 HTTP 超时 8s/20s，留足缓冲；拦截失败时防止永久 pending） */
const WEREAD_TIMEOUT = 25000
/** Skill 包下载整体超时（壳侧连接 15s / 读取 30s；官方 zip 约 28KB） */
const WEREAD_SKILL_TIMEOUT = 45000

/** 隐藏 iframe 单例：src 指向 fishnote:// 触发壳侧 onLoadIntercept */
let wereadFrame: HTMLIFrameElement | undefined
/** 请求序号：生成唯一 reqId（仅用单词字符，保证 __fishWereadCb_<req> 是合法 JS 标识符） */
let wereadSeq = 0
/**
 * 串行化队列：隐藏 iframe 为单例，同一时刻只能承载一次导航。用 promise 链排队，
 * 避免并发请求时后一次导航打断前一次、回调互相覆盖。
 */
let wereadChain: Promise<unknown> = Promise.resolve()

/** 壳侧回传结构：status=0 表示网络异常（error 为原因）；否则 body 为网关原始响应文本 */
interface BridgeResponse {
  status: number
  body?: string
  error?: string
}

/**
 * 调用微信读书官方网关一次：op 为官方 Skill 包接口名（如 /shelf/sync、/book/bookmarklist），
 * params 为业务参数（平铺进请求 body 顶层）。返回网关响应 JSON 对象（结构以官方为准）。
 * keyOverride 用于「草稿直测」场景（设置页测试连接传入未保存的输入值），默认读已保存配置。
 * 未配置 Key / 超时 / 网络异常 / 非 JSON 响应时 reject。
 */
export function wereadGatewayCall(
  op: string,
  params: Record<string, unknown> = {},
  keyOverride?: string,
): Promise<Record<string, unknown>> {
  const key = (keyOverride ?? useSettingsStore.getState().wereadKey).trim()
  if (!key) {
    return Promise.reject(new Error('请先在设置中填写微信读书 API Key'))
  }
  if (window.fishNoteShell) {
    // 壳内：串行排队（前一次无论成功/失败都继续执行本次；链本身吞错以免中断后续排队）
    return enqueueWeread(() => doBridgeCall(op, params, key))
  }
  return callViaDevProxy(op, params, key)
}

/**
 * 当前生效的 Skill 版本（内置 v1.0.5 或已更新的本地包），随每次网关请求作为
 * skill_version 携带。同步读取，不依赖 React（契约 §5）。
 */
export function getWereadSkillVersion(): string {
  return getActiveSkillVersion()
}

/**
 * 隐藏 iframe 串行队列：网关请求与 Skill 包下载共用同一个 iframe，不能并发导航。
 * 任务无论成功/失败都要继续执行后续排队（链本身吞错）。
 */
function enqueueWeread<T>(task: () => Promise<T>): Promise<T> {
  const result = wereadChain.then(task, task)
  wereadChain = result.catch(() => {})
  return result
}

/** 隐藏 iframe 单例（首次请求时创建；不放 DOM 布局，仅用于触发 fishnote:// 导航） */
function ensureWereadFrame(): HTMLIFrameElement {
  if (!wereadFrame) {
    wereadFrame = document.createElement('iframe')
    wereadFrame.style.display = 'none'
    wereadFrame.setAttribute('aria-hidden', 'true')
    document.body.appendChild(wereadFrame)
  }
  return wereadFrame
}

/** 壳外开发路径：Vite dev 代理转发（生产浏览器无代理，404 时报错） */
async function callViaDevProxy(
  op: string,
  params: Record<string, unknown>,
  key: string,
): Promise<Record<string, unknown>> {
  const res = await fetch('/weread-proxy/api/agent/gateway', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ api_name: op, skill_version: getWereadSkillVersion(), ...params }),
  })
  if (!res.ok) {
    throw new Error(
      res.status === 404 ? '微信读书同步仅在鸿蒙应用内可用（浏览器开发环境需 Vite 代理）' : `代理请求失败（${res.status}）`,
    )
  }
  return parseGatewayBody(await res.text())
}

/* ── Skill 包下载出口（契约 §5） ── */

/**
 * 下载微信读书官方 Skill 包（zip）。官方 CDN 无 CORS，浏览器不能直连：
 * - 壳内：fishnote://wereadSkill 桥，壳侧原生 HTTP 取回后以 base64 回调
 * - 壳外 dev：Vite 代理 /weread-skill-proxy → cdn.weread.qq.com（见 vite.config.ts）
 * 只允许 https + 官方域名白名单；不向 CDN 发送任何 API Key。
 */
export function wereadSkillDownload(url: string): Promise<SkillDownload> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return Promise.reject(new Error('更新地址无效'))
  }
  if (parsed.protocol !== 'https:' || !isAllowedSkillUrl(url)) {
    return Promise.reject(new Error('更新地址不在微信读书官方域名白名单内，已拒绝下载'))
  }
  if (window.fishNoteShell) {
    // 与网关请求共用同一个隐藏 iframe 串行队列（单 iframe 不能并发导航）
    return enqueueWeread(() => doSkillBridgeDownload(parsed))
  }
  return downloadSkillViaDevProxy(parsed)
}

/** 壳侧 Skill 下载回包：status=0 表示网络异常/超限/白名单拒绝（error 为原因） */
interface SkillBridgeResponse {
  status: number
  bodyBase64?: string
  contentType?: string
  etag?: string
  lastModified?: string
  contentLength?: number
  error?: string
}

/** dev 路径：Vite 代理转发（生产浏览器无代理，会得到 404 明确错误） */
async function downloadSkillViaDevProxy(parsed: URL): Promise<SkillDownload> {
  if (parsed.hostname !== 'cdn.weread.qq.com') {
    throw new Error('开发环境仅支持官方 CDN 下载（cdn.weread.qq.com）')
  }
  // fetch 本身没有超时：dev 环境若代理/网络挂死，会连同 upgrading 锁一起永久卡住
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), WEREAD_SKILL_TIMEOUT)
  let res: Response
  try {
    res = await fetch(`/weread-skill-proxy${parsed.pathname}${parsed.search}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
  } catch (err) {
    const aborted = err instanceof Error && err.name === 'AbortError'
    throw new Error(aborted ? '下载超时' : '无法连接更新服务器')
  } finally {
    clearTimeout(timer)
  }
  if (!res.ok) {
    throw new Error(
      res.status === 404
        ? '开发环境缺少 /weread-skill-proxy 代理（请确认 Vite 代理已配置）'
        : `下载失败（HTTP ${res.status}）`,
    )
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  const len = Number(res.headers.get('content-length'))
  return {
    bytes,
    contentType: res.headers.get('content-type') ?? undefined,
    etag: res.headers.get('etag') ?? undefined,
    contentLength: Number.isFinite(len) && len > 0 ? len : undefined,
    sourceUrl: parsed.toString(),
  }
}

/** 壳内下载：注册独立回调 → 触发 iframe 导航到 fishnote://wereadSkill → 壳侧按 req 回调 */
function doSkillBridgeDownload(parsed: URL): Promise<SkillDownload> {
  const url = parsed.toString()
  return new Promise((resolve, reject) => {
    const w = window as unknown as Record<string, unknown>
    const reqId = `d${++wereadSeq}_${Date.now()}`
    const cbName = `${WEREAD_SKILL_CB}_${reqId}`
    let timer: ReturnType<typeof setTimeout> | undefined = undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      delete w[cbName]
      // 与网关请求同样的善后：重置 src，避免 iframe 克隆被重新导航
      if (wereadFrame) wereadFrame.src = 'about:blank'
    }
    timer = setTimeout(() => {
      cleanup()
      reject(new Error('Skill 包下载超时，请重试'))
    }, WEREAD_SKILL_TIMEOUT)
    w[cbName] = (json: unknown) => {
      cleanup()
      let data: unknown
      try {
        data = JSON.parse(json as string)
      } catch {
        reject(new Error('Skill 包下载返回数据异常'))
        return
      }
      const d = data as SkillBridgeResponse
      if (d === null || typeof d !== 'object' || typeof d.status !== 'number') {
        reject(new Error('Skill 包下载返回数据异常'))
        return
      }
      if (d.status === 0) {
        reject(new Error(typeof d.error === 'string' ? d.error : '无法连接更新服务器'))
        return
      }
      if (d.status < 200 || d.status >= 300) {
        reject(new Error(`下载失败（HTTP ${d.status}）`))
        return
      }
      if (typeof d.bodyBase64 !== 'string' || !d.bodyBase64) {
        reject(new Error('下载内容为空'))
        return
      }
      try {
        resolve({
          bytes: base64ToUint8(d.bodyBase64),
          contentType: d.contentType,
          etag: d.etag,
          contentLength: typeof d.contentLength === 'number' ? d.contentLength : undefined,
          sourceUrl: url,
        })
      } catch {
        reject(new Error('Skill 包下载数据解码失败'))
      }
    }
    // url 交由壳侧二次校验白名单；req 用于精确定位回调；t 保证 URL 唯一以触发导航
    ensureWereadFrame().src =
      `fishnote://wereadSkill?url=${encodeURIComponent(url)}&req=${reqId}&t=${Date.now()}`
  })
}

/** 单次桥请求实现：注册独立回调 → 触发 iframe 导航 → 壳侧按 req 回调 */
function doBridgeCall(op: string, params: Record<string, unknown>, key: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const w = window as unknown as Record<string, unknown>
    const reqId = `r${++wereadSeq}_${Date.now()}`
    const cbName = `${WEREAD_CB}_${reqId}`
    let timer: ReturnType<typeof setTimeout> | undefined = undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      delete w[cbName]
      // 关键：把常驻 iframe 的 src 重置为 about:blank，避免携带 fishnote://weread
      // 的克隆被 ThemeRipple 的 body.cloneNode 重新导航 → 深浅色切换时触发意外请求
      if (wereadFrame) wereadFrame.src = 'about:blank'
    }
    timer = setTimeout(() => {
      cleanup()
      reject(new Error('微信读书请求超时，请重试'))
    }, WEREAD_TIMEOUT)
    // 注册独立回调：壳侧原生请求完成后按 reqId 精确回调 {status, body|error}
    w[cbName] = (json: unknown) => {
      cleanup()
      let data: unknown
      try {
        data = JSON.parse(json as string)
      } catch {
        reject(new Error('微信读书返回数据异常'))
        return
      }
      const d = data as BridgeResponse
      if (d === null || typeof d !== 'object' || typeof d.status !== 'number') {
        reject(new Error('微信读书返回数据异常'))
        return
      }
      if (d.status === 0) {
        reject(new Error(typeof d.error === 'string' ? d.error : '网络请求异常'))
        return
      }
      if (typeof d.body !== 'string') {
        reject(new Error('微信读书返回数据异常'))
        return
      }
      try {
        resolve(parseGatewayBody(d.body))
      } catch (err) {
        reject(err instanceof Error ? err : new Error('微信读书返回数据异常'))
      }
    }
    // data 携带完整请求体 JSON（api_name + skill_version + 业务参数平铺顶层）——
    // 壳侧仅校验后原样发送（ArkTS 不便做动态字段合并，拼装在 Web 端完成）
    // req 标识本次请求（壳侧据此回调对应函数）；t 保证 URL 唯一以触发新一轮 iframe 导航
    const data = JSON.stringify({ api_name: op, skill_version: getWereadSkillVersion(), ...params })
    ensureWereadFrame().src =
      `fishnote://weread?op=${encodeURIComponent(op)}&data=${encodeURIComponent(data)}` +
      `&key=${encodeURIComponent(key)}&req=${reqId}&t=${Date.now()}`
  })
}

/** 网关响应文本 → JSON 对象（壳侧/代理两路透传的原始响应统一在此解析） */
function parseGatewayBody(text: string): Record<string, unknown> {
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new Error('微信读书返回数据异常')
  }
}
