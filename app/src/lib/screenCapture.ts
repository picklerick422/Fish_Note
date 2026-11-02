/**
 * 截屏采集 — 支持鸿蒙全屏与 Web 浏览器
 * 鸿蒙端：优先 screenshot.capture（全屏，需 CUSTOM_SCREEN_CAPTURE 授权），失败回退 componentSnapshot（应用内）
 * 浏览器：优先 getDisplayMedia（系统级，需手势授权），回退 html2canvas（仅 Web 内容）
 * 返回 { dataUrl, width, height }，失败抛错
 *
 * 壳侧桥接：统一走 URL scheme（fishnote://xxx?req=...）+ runJavaScript 回调，
 * 绕过 javaScriptProxy asyncMethodList 在部分设备上返回非字符串/数字的不稳定行为。
 */

export interface CaptureResult {
  dataUrl: string // data:image/png;base64,...
  width: number
  height: number
  source?: 'system' | 'pick' | 'component' | 'displayMedia' | 'html2canvas' | 'placeholder'
  err?: string // 系统截屏失败原因（201/801/1400003），为空表示全屏成功
}

// ===== URL scheme 桥工具（与 Index.ets onLoadIntercept + shellCallback 配对）=====

let shellReqCounter = 0

/**
 * 检测是否在鸿蒙壳内（javaScriptProxy 注入的同步方法始终可用）。
 * 注意：仅用于「判定环境」，不可用于「判定注入方法可调用」——真机上
 * asyncMethodList 的调用可能抛 non-injected object，功能调用一律走 shellBridge。
 */
export function inHarmonyShell(): boolean {
  try {
    const shell = (window as unknown as { fishNoteShell?: Record<string, unknown> }).fishNoteShell
    return !!shell && (typeof shell['startMoving'] === 'function' || typeof shell['setDarkMode'] === 'function')
  } catch { return false }
}

/**
 * 通用 URL scheme 桥调用：Web 导航 fishnote://<action>[?<params>&req=<id>]，壳拦截执行后通过
 * runJavaScript 回调 window.__fishShellCb_<id>(json)，Promise 解析返回。
 * 超时自动 reject（防止壳侧无回调导致永久挂起）。
 */
export function shellBridge<T = string>(
  action: string,
  params?: Record<string, string | number>,
  timeoutMs: number = 15000,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (!inHarmonyShell()) {
      reject(new Error('not in harmony shell'))
      return
    }
    const reqId = `sbr${++shellReqCounter}`
    const cbName = `__fishShellCb_${reqId}`
    let settled = false

    const cleanup = (): void => {
      settled = true
      try { delete (window as unknown as Record<string, unknown>)[cbName] } catch {}
    }

    // 注册回调：壳侧 runJavaScript("window.__fishShellCb_xxx(jsonStr)")
    ;(window as unknown as Record<string, unknown>)[cbName] = (jsonStr: unknown) => {
      if (settled) return
      cleanup()
      try {
        // jsonStr 是壳侧 JSON.stringify 后的字符串，需要 parse
        const raw = typeof jsonStr === 'string' ? jsonStr : String(jsonStr ?? '')
        resolve(JSON.parse(raw) as T)
      } catch {
        // 有些回调直接传值而非 JSON 字符串
        resolve(jsonStr as T)
      }
    }

    // 超时兜底
    setTimeout(() => {
      if (!settled) {
        cleanup()
        reject(new Error(`shell bridge timeout (${action})`))
      }
    }, timeoutMs)

    // 触发导航（隐藏 iframe 或 location 跳转，壳侧 onLoadIntercept 拦截）
    try {
      // 额外参数拼在 req 之前，键名限制为单词字符，避免污染 scheme 串
      let qs = ''
      if (params) {
        for (const [k, v] of Object.entries(params)) {
          const key = k.replace(/[^a-zA-Z0-9_]/g, '')
          if (!key) continue
          qs += `${qs ? '&' : ''}${key}=${encodeURIComponent(String(v))}`
        }
      }
      const a = document.createElement('a')
      a.href = `fishnote://${action}?${qs}${qs ? '&' : ''}req=${reqId}`
      a.style.display = 'none'
      document.body.appendChild(a)
      a.click()
      // 清理 a 标签（稍延迟，确保 onLoadIntercept 已触发）
      setTimeout(() => { try { document.body.removeChild(a) } catch {} }, 100)
    } catch (e) {
      if (!settled) {
        cleanup()
        reject(e)
      }
    }
  })
}

// ===== Web 原生截屏 =====

async function captureViaDisplayMedia(): Promise<CaptureResult> {
  const stream = await navigator.mediaDevices.getDisplayMedia({
    video: { displaySurface: 'monitor' } as unknown as MediaTrackConstraints,
    audio: false,
  })
  const track = stream.getVideoTracks()[0]
  const imageCapture = new (window as unknown as { ImageCapture: new (t: MediaStreamTrack) => { grabFrame: () => Promise<ImageBitmap> } }).ImageCapture(track)
  try {
    const bitmap = await imageCapture.grabFrame()
    const canvas = document.createElement('canvas')
    canvas.width = bitmap.width
    canvas.height = bitmap.height
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('canvas 2d unavailable')
    ctx.drawImage(bitmap, 0, 0)
    bitmap.close()
    const dataUrl = canvas.toDataURL('image/png')
    return { dataUrl, width: canvas.width, height: canvas.height }
  } finally {
    track.stop()
    stream.getTracks().forEach((t) => t.stop())
  }
}

async function captureViaHtml2Canvas(): Promise<CaptureResult> {
  // 仅截取 viewport 可见区域（不要整个 documentElement 的 scrollHeight），否则会在长页面生成上下超长图
  try {
    const mod = await import('html2canvas')
    const h2c = (mod as unknown as { default: (el: HTMLElement, opts?: unknown) => Promise<HTMLCanvasElement> }).default
    const vw = window.innerWidth
    const vh = window.innerHeight
    const canvas = await h2c(document.documentElement, {
      scale: Math.min(window.devicePixelRatio || 1, 2),
      useCORS: true,
      backgroundColor: null,
      logging: false,
      width: vw,
      height: vh,
      windowWidth: document.documentElement.clientWidth,
      windowHeight: document.documentElement.clientHeight,
      x: window.scrollX,
      y: window.scrollY,
    } as unknown as object)
    return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
  } catch {
    // 回退占位
  }
  {
    const canvas = document.createElement('canvas')
    canvas.width = window.innerWidth
    canvas.height = window.innerHeight
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.fillStyle = '#f1f5f9'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = '#94a3b8'
      ctx.font = '14px sans-serif'
      ctx.fillText('截图占位（html2canvas 未安装）', 20, 40)
    }
    return { dataUrl: canvas.toDataURL('image/png'), width: canvas.width, height: canvas.height }
  }
}

// ===== 壳侧桥接 API（全部走 URL scheme，不依赖 javaScriptProxy asyncMethodList）=====

/** 请求鸿蒙全屏截屏权限（需用户手势触发时调用） */
export async function requestCapturePermission(): Promise<boolean> {
  if (!inHarmonyShell()) return false
  try {
    const result = await shellBridge<boolean>('requestCapturePermission')
    return !!result
  } catch { return false }
}

/** 读取详细权限诊断（selfCapture/tokenCapture/lastErr） */
export async function getPermissionDetail(): Promise<Record<string, unknown> | null> {
  if (!inHarmonyShell()) return null
  try {
    const raw = await shellBridge<Record<string, unknown>>('getPermissionDetail')
    return raw
  } catch { return null }
}

/** 引导前往系统设置页（永拒后唯一路径） */
export async function openPermissionSettings(): Promise<boolean> {
  if (!inHarmonyShell()) return false
  try {
    const result = await shellBridge<boolean>('openPermissionSettings')
    return !!result
  } catch { return false }
}

/** 读取壳侧最后一次 capture 错误（实时诊断）— 优先 URL scheme，兜底 javaScriptProxy 同步方法 */
export async function getLastCaptureError(): Promise<string> {
  if (!inHarmonyShell()) return ''
  // getLastCaptureError 是同步方法（在 methodList 中），通过 javaScriptProxy 可靠
  try {
    const shell = (window as unknown as { fishNoteShell?: { getLastCaptureError?: () => string } }).fishNoteShell
    if (shell?.getLastCaptureError) {
      return String(shell.getLastCaptureError() ?? '')
    }
  } catch {}
  return String((window as unknown as Record<string, unknown>).__lastCaptureErr ?? '')
}

/** 统一入口：优先鸿蒙全屏/应用内原生，其次浏览器系统截屏，最后 Web 快照 */
export async function captureScreen(): Promise<CaptureResult> {
  // 鸿蒙壳：走 URL scheme 桥（绕过 javaScriptProxy 返回值不稳定）
  if (inHarmonyShell()) {
    try {
      const meta = await shellBridge<{ dataUrl: string; source?: string; err?: string }>('captureScreenWithMeta')
      if (typeof meta.dataUrl === 'string' && meta.dataUrl.startsWith('data:image')) {
        const src = meta.source === 'system' ? 'system' : meta.source === 'pick' ? 'pick' : meta.source === 'component' ? 'component' : 'placeholder'
        const source = src as CaptureResult['source']
        const err = meta.err ?? ''
        if (typeof window !== 'undefined') {
          ;(window as unknown as Record<string, unknown>).__lastCaptureSource = source ?? 'component'
          ;(window as unknown as Record<string, unknown>).__lastCaptureErr = err
        }
        console.info(`[capture] shell source=${source ?? '?'} err=${err} len=${meta.dataUrl.length}`)
        if (source === 'placeholder') throw new Error(err || 'placeholder: 壳侧截图失败，请检查权限/可见性')
        return { dataUrl: meta.dataUrl, width: 0, height: 0, source, err }
      }
      throw new Error('壳侧未返回有效截图 dataUrl')
    } catch (e) {
      // URL scheme 桥失败时，尝试旧的 javaScriptProxy 兜底（兼容未更新的壳）
      console.warn('[capture] URL scheme bridge failed, trying proxy fallback:', e)
      try {
        const shell = (window as unknown as { fishNoteShell?: { captureScreenWithMeta?: () => Promise<string>; captureScreen?: () => Promise<string> } }).fishNoteShell
        if (shell) {
          const raw: unknown = shell.captureScreenWithMeta
            ? await shell.captureScreenWithMeta()
            : shell.captureScreen
              ? await shell.captureScreen()
              : null
          if (typeof raw === 'string') {
            try {
              const meta = JSON.parse(raw) as { dataUrl: string; source?: string; err?: string }
              if (typeof meta.dataUrl === 'string' && meta.dataUrl.startsWith('data:image')) {
                const src = meta.source === 'system' ? 'system' : meta.source === 'pick' ? 'pick' : meta.source === 'component' ? 'component' : 'placeholder'
                const source = src as CaptureResult['source']
                if (source === 'placeholder') throw new Error(meta.err || 'placeholder')
                return { dataUrl: meta.dataUrl, width: 0, height: 0, source, err: meta.err ?? '' }
              }
            } catch (parseErr) {
              if (parseErr instanceof Error && parseErr.message.startsWith('placeholder')) throw parseErr
              if (raw.startsWith('data:image')) {
                return { dataUrl: raw, width: 0, height: 0, source: 'component' }
              }
            }
          }
        }
      } catch (proxyErr) {
        // proxy 也失败
      }
      // 所有路径都失败 — 重新抛出原始 URL scheme 错误
      throw e
    }
  }
  // 浏览器：尝试 getDisplayMedia（需用户手势触发时才允许，定时任务会失败 -> 回退 viewport 快照）
  try {
    if (typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (navigator as unknown as { userActivation?: { isActive: boolean } }).userActivation?.isActive) {
      const r = await captureViaDisplayMedia()
      return { ...r, source: 'displayMedia' }
    }
  } catch {
    // 忽略，回退
  }
  const h2c = await captureViaHtml2Canvas()
  return { ...h2c, source: h2c.source ?? 'html2canvas' }
}

/** 权限检测：鸿蒙壳内查询原生权限状态，浏览器走 display-capture */
export async function checkCapturePermission(): Promise<'granted' | 'prompt' | 'denied' | 'unsupported'> {
  if (inHarmonyShell()) {
    // 走 URL scheme 桥
    try {
      const state = await shellBridge<string>('checkCapturePermission')
      if (state === 'granted' || state === 'denied' || state === 'prompt' || state === 'unsupported') {
        return state as 'granted' | 'prompt' | 'denied' | 'unsupported'
      }
    } catch {
      // 桥失败，尝试旧 proxy 兜底
      try {
        const shell = (window as unknown as { fishNoteShell?: { checkCapturePermission?: () => Promise<string> } }).fishNoteShell
        if (shell?.checkCapturePermission) {
          const state = await shell.checkCapturePermission()
          if (state === 'granted' || state === 'denied' || state === 'prompt' || state === 'unsupported') {
            return state as 'granted' | 'prompt' | 'denied' | 'unsupported'
          }
        }
      } catch {}
      // 有壳但检测失败，返回 prompt 让用户尝试授权
      return 'prompt'
    }
  }
  // 浏览器
  try {
    if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') return 'unsupported'
    const perm = await navigator.permissions.query({ name: 'display-capture' as PermissionName })
    return perm.state as 'granted' | 'prompt' | 'denied'
  } catch {
    return 'prompt'
  }
}

/* ===================== 壳侧本地快照（数据兜底的最后一道防线） =====================
 * 鸿蒙壳每 5 分钟 / 每次退后台 / pagehide 把全部 sg-* 写到应用 files 目录
 * （filesDir/fishnote-autosave，滚动 5 份）。它挡的是「系统清理缓存把 localStorage 一起删」，
 * **挡不住卸载重装**——重装会连 filesDir 一起清掉。所以这里给用户一个显式的
 * 「看看有没有 / 按一下就能恢复」的入口，不再依赖壳侧的启发式自动恢复。
 */

/** 单个快照槽位元信息（mtime 为毫秒时间戳，壳侧已归一化） */
export interface ShellSnapshotSlot {
  idx: number
  mtime: number
  size: number
  /** 快照包含的 sg-* 键数量（0 = 老版本写入，无键清单） */
  keys: number
  /** JSON 可解析、可恢复 */
  valid: boolean
}

export interface ShellSnapshotList {
  ok: boolean
  dir: string
  count: number
  slots: ShellSnapshotSlot[]
  err: string
  /** 链路现场（壳侧 AutosaveDiag）：一个槽位都没有时，靠它区分「没触发」和「失败了」 */
  diag?: ShellSnapshotDiag
  /** 应用上下文 / WebView 控制器是否就绪（任一 false，快照一定写不出来） */
  ctxReady?: boolean
  webviewReady?: boolean
  /** filesDir 实际路径（排查「到底写到哪儿去了」） */
  ctxDir?: string
  /**
   * 壳侧快照链路版本戳（Index.ets 的 SNAP_SHELL_VERSION）。
   * 与 Web 侧 `SNAP_WEB_VERSION` 对照就能判断「装的是不是含本次修复的包」——
   * 「代码没改对」和「装了旧包」在界面上长得一样，但查错方向完全不同。
   * 旧构建没有这个字段 ⇒ undefined。
   */
  ver?: string
}

/**
 * 壳侧快照链路的现场记录（镜像 Index.ets 的 AutosaveDiag）。
 * 「没有找到任何本地快照」过去是个查不动的现象：没触发、被守卫拦下、拉取失败、写盘失败
 * 在界面上长得一模一样。这一组字段就是为此加的。
 */
export interface ShellSnapshotDiag {
  /** 尝试次数（周期节流不算） */
  attempts: number
  /** 成功写入次数 */
  okCount: number
  /** 最近一次触发来源：pageEnd / hide / background / periodic / manual */
  lastReason: string
  /** 最近一次走到哪一步（用 describeSnapshotStage 翻成人话） */
  lastStage: string
  lastErr: string
  lastPullLen: number
  lastBytes: number
  lastSlot: number
  /** 载荷怎么拿到的 + 怎么落盘的：single|chunked / rename|direct */
  lastVia: string
  /** 最近一次结束时刻（毫秒） */
  lastEndAt: number
}

/** 一次「立即备份」的结果（壳侧 AutosaveAttempt 的镜像） */
export interface ShellSnapshotAttempt {
  ok: boolean
  stage: string
  pullLen: number
  bytes: number
  slot: number
  via: string
  err: string
}

/**
 * 把壳侧的 stage 翻成一句人话（原始 stage 一并显示，便于对着 hilog 搜）。
 * 组合 stage（如 `push-failed+pull-failed`，表示推送失败后又回退拉取也失败）会逐段翻译。
 */
export function describeSnapshotStage(stage: string): string {
  if (!stage) return '未知'
  if (stage.includes('+')) return stage.split('+').map(describeSnapshotStage).join(' + ')
  switch (stage) {
    case 'never': return '本次启动尚未触发过快照'
    case 'ok':
    case 'push-ok': return '成功'
    case 'pull-ok': return '成功（走壳侧拉取回退）'
    case 'no-shell': return '不在鸿蒙壳内'
    case 'storage-empty': return '页面 localStorage 里没有 sg-* 数据'
    case 'guard-no-webview': return 'WebView 控制器未就绪'
    case 'guard-no-context': return '拿不到应用上下文（filesDir 不可用）'
    case 'guard-busy': return '上一次快照还没结束'
    case 'guard-throttled': return '距上次不足 1 分钟，跳过'
    case 'pull-failed': return '壳侧拉取 Web 数据失败'
    case 'push-failed': return '页面推送失败'
    case 'push-len-mismatch': return '推送分片长度不符（有片被截断）'
    case 'push-bad-payload': return '推送内容不是合法载荷'
    case 'write-failed': return '写盘失败'
    case 'exception': return '未预期的异常'
    default: return stage
  }
}

/** 列出壳侧本地快照；浏览器环境或桥失败返回 null */
export async function listShellSnapshots(): Promise<ShellSnapshotList | null> {
  if (!inHarmonyShell()) return null
  try {
    return await shellBridge<ShellSnapshotList>('listSnapshots', undefined, 8000)
  } catch {
    return null
  }
}

/**
 * 让壳侧**立刻**写一份快照（`fishnote://snapshotNow`）。
 * 设置页「立即备份一次」用：既不用等 5 分钟，链路失败时也能当场看到卡在哪一步。
 * 超时给到 90s：壳侧「单次拉取失败 → 分片重试」的最坏情况约 45s（15s 拉取 + 15s 键名 + 15s 首个值）。
 */
export async function triggerShellSnapshot(): Promise<ShellSnapshotAttempt | null> {
  if (!inHarmonyShell()) return null
  try {
    return await shellBridge<ShellSnapshotAttempt>('snapshotNow', undefined, 90000)
  } catch {
    return null
  }
}

/** 用第 idx 份壳侧快照覆盖 localStorage。壳侧写完会自行 location.reload()。 */
export async function restoreShellSnapshot(idx: number): Promise<{ ok: boolean; keys?: number; err?: string }> {
  return shellBridge<{ ok: boolean; keys?: number; err?: string }>('restoreSnapshot', { idx }, 20000)
}

/**
 * 手动「框选截屏」——**交互式**接口：会拉起系统框选 UI 等用户选区域。
 * 只允许设置页调试按钮调用；启动自检与后台定时采集链路绝不使用它
 * （历史 bug：它曾是 capture 失败的自动回退，导致一打开应用就弹框选）。
 */
export async function captureRegionPick(): Promise<CaptureResult> {
  const r = await shellBridge<{ dataUrl?: string; err?: string; ts?: number }>('capturePick', undefined, 120000)
  return {
    dataUrl: r?.dataUrl ?? '',
    width: 0,
    height: 0,
    source: 'pick',
    err: r?.err ?? '',
  }
}

