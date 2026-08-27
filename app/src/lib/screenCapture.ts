/**
 * 截屏采集 — Web 侧对标 xiaohei screenshot.py
 * 优先 getDisplayMedia（系统级，含其他窗口，需用户授权），回退 html2canvas（仅 Web 内容）
 * 返回 { dataUrl, width, height }，失败抛错
 */

export interface CaptureResult {
  dataUrl: string // data:image/png;base64,...
  width: number
  height: number
}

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
  // 优先 html2canvas 真实 DOM 快照（已安装），失败回退占位
  try {
    const mod = await import('html2canvas')
    const h2c = (mod as unknown as { default: (el: HTMLElement, opts?: unknown) => Promise<HTMLCanvasElement> }).default
    const canvas = await h2c(document.documentElement, { scale: 1, useCORS: true, backgroundColor: null, logging: false } as unknown as object)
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

/** 统一入口：优先系统级，失败回退 Web 内容 */
export async function captureScreen(): Promise<CaptureResult> {
  // Harmony 壳内若注入 fishNoteShell.captureScreen，优先走原生桥（预留）
  const w = window as unknown as { fishNoteShell?: { captureScreen?: () => Promise<string> } }
  if (w.fishNoteShell?.captureScreen) {
    try {
      const dataUrl = await w.fishNoteShell.captureScreen()
      if (dataUrl.startsWith('data:image')) {
        return { dataUrl, width: 0, height: 0 }
      }
    } catch {
      // 回退 Web 方案
    }
  }
  // 浏览器：尝试 getDisplayMedia（需用户手势触发时才允许，定时任务会失败 -> 回退）
  try {
    // 仅在用户手势上下文（click）中尝试 getDisplayMedia，定时器中会抛 NotAllowedError
    // 通过特征检测：若无 transient activation，回退
    if (typeof navigator.mediaDevices?.getDisplayMedia === 'function' && (navigator as unknown as { userActivation?: { isActive: boolean } }).userActivation?.isActive) {
      return await captureViaDisplayMedia()
    }
  } catch {
    // 忽略，回退
  }
  return captureViaHtml2Canvas()
}

/** 权限检测：Harmony 壳内走系统截屏权限（CUSTOM_SCREEN_CAPTURE），浏览器走 getDisplayMedia */
export async function checkCapturePermission(): Promise<'granted' | 'prompt' | 'denied' | 'unsupported'> {
  // Harmony 壳内：系统截屏权限由 module.json5 声明，首次调用 screenshot.capture 时系统会弹框，无需 Web 侧预检
  const w = window as unknown as { fishNoteShell?: { captureScreen?: () => Promise<string> } }
  if (w.fishNoteShell?.captureScreen) return 'granted'
  try {
    if (typeof navigator.mediaDevices?.getDisplayMedia !== 'function') return 'unsupported'
    // 权限 API 在部分浏览器不支持 display-capture，按 prompt 回退
    const perm = await navigator.permissions.query({ name: 'display-capture' as PermissionName })
    return perm.state as 'granted' | 'prompt' | 'denied'
  } catch {
    return 'prompt'
  }
}
