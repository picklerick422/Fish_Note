/**
 * 路由 chunk 预加载：把「下载 + 解析 + 求值」提前到空闲时间，
 * 点击切换时 chunk 已在模块缓存，省去「下载 + 解析」等待（WebView 真机上尤为明显）。
 * React.lazy 与这里的 import() 共用同一模块缓存，预取与正式加载天然去重。
 */
const PAGE_LOADERS: Record<string, () => Promise<unknown>> = {
  '/': () => import('@/pages/Home'),
  '/notes': () => import('@/pages/Notes'),
  '/knowledge': () => import('@/pages/knowledge'),
  '/fish-assistant': () => import('@/pages/fish-assistant'),
  '/memory': () => import('@/pages/memory'),
  '/reports': () => import('@/pages/Reports'),
  '/stats': () => import('@/pages/Stats'),
  '/settings': () => import('@/pages/Settings'),
  '/history': () => import('@/pages/History'),
  '/reading': () => import('@/pages/reading'),
}

/** 已预取过的路径（成功后不再重复 import，失败则允许重试） */
const prefetched = new Set<string>()

/** 预取单个页面的 chunk：侧栏 hover / 聚焦时调用 */
export function prefetchPage(path: string) {
  if (prefetched.has(path)) return
  const loader = PAGE_LOADERS[path]
  if (!loader) return
  prefetched.add(path)
  void loader().catch(() => prefetched.delete(path))
}

/**
 * 空闲预取列表：只放「首个重页面」记忆页。
 * 每个 chunk 的 import() 都要在主线程求值（实测 50–120ms/页），预取越多空闲期长任务越多；
 * 其余页面交给侧栏 hover / 触点预取（onPointerEnter 在触屏上同样会先于 click 触发）。
 */
const IDLE_ORDER = ['/memory']

/** 相邻两个 chunk 之间的最小间隔：把 eval 成本摊开，避免连续长任务 */
const IDLE_GAP_MS = 900

/** 空闲预取最多覆盖的页面数（再多收益递减，且每次 import() 求值都是主线程成本） */
const IDLE_LIMIT = IDLE_ORDER.length

/** 用户交互过近就让路：预取只在真正空闲的间隙执行，不打断滚动 / 输入 */
const INTERACTION_EVENTS = ['pointerdown', 'wheel', 'keydown', 'touchstart'] as const
const INTERACT_QUIET_MS = 600

let idleStarted = false
let lastInteractionAt = 0
let resumeAt = 0

/**
 * 暂停空闲预取一段时间：路由切换后调用，保证「页面入场 + 水合」期间主线程只服务当前页，
 * 预取任务推迟到页面稳定之后再继续。
 */
export function pauseIdlePrefetch(delayMs = 2200) {
  resumeAt = Date.now() + delayMs
}

/**
 * 首屏稳定后按空闲节奏逐个预取剩余页面（触屏 / 鸿蒙壳没有 hover，靠这条兜底）。
 * 串行 + requestIdleCallback：每帧最多一个 chunk，避免和入场动画、数据水合抢主线程。
 */
export function prefetchPagesIdle() {
  if (idleStarted || typeof window === 'undefined') return
  idleStarted = true
  for (const type of INTERACTION_EVENTS) {
    window.addEventListener(type, () => { lastInteractionAt = Date.now() }, { passive: true, once: false })
  }
  const schedule: (cb: IdleRequestCallback, opts?: { timeout: number }) => void =
    'requestIdleCallback' in window
      ? (cb, opts) => window.requestIdleCallback(cb, opts)
      : (cb) => window.setTimeout(() => cb({ didTimeout: true, timeRemaining: () => 0 } as IdleDeadline), 1)
  let index = 0
  const step = () => {
    // 页面不可见时先等着，重新可见后自动继续（不整批放弃）
    if (document.hidden) {
      window.setTimeout(step, 1200)
      return
    }
    // 1) 路由刚切换：整批推迟，别和入场动画 / 数据水合抢
    if (resumeAt > Date.now()) {
      window.setTimeout(step, resumeAt - Date.now())
      return
    }
    // 2) 用户刚操作过：让路，稍后再来
    if (Date.now() - lastInteractionAt < INTERACT_QUIET_MS) {
      window.setTimeout(step, INTERACT_QUIET_MS + 200)
      return
    }
    if (index >= IDLE_LIMIT) return
    const path = IDLE_ORDER[index++]
    if (!path) return
    prefetchPage(path)
    // 摊开节奏：每个 chunk 求值后先让出主线程，再取下一个
    window.setTimeout(step, IDLE_GAP_MS)
  }
  // 首屏入场动画与首轮水合之后再开始
  window.setTimeout(() => schedule(step, { timeout: 2000 }), 1200)
}
