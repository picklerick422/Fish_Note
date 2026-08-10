import { useCallback, useEffect, useRef } from 'react'

// ── 配置 ────────────────────────────────────────────
const REVEAL_DURATION = 800 // 圆孔揭示总时长 ms（View Transition clip-path 与涟漪环共用）
const RING_COUNT = 5 // 涟漪环层数
const RING_GAP = 22 // 环间距 px
const RIPPLE_COLOR = 'var(--brand-300)' // 涟漪环颜色（brand-300 比 400 更亮，深浅主题都显眼）

/** 环的样式：索引 0 是最外圈（最明显），索引越大越靠内 */
const RING_STYLES = [
  { border: 3.5, opacity: 0.55 },
  { border: 2.6, opacity: 0.38 },
  { border: 1.8, opacity: 0.25 },
  { border: 1.2, opacity: 0.16 },
  { border: 0.7, opacity: 0.1 },
]

/** 计算从 (x,y) 覆盖全视口所需最大半径 */
function maxDist(x: number, y: number): number {
  return Math.max(
    Math.hypot(x, y),
    Math.hypot(window.innerWidth - x, y),
    Math.hypot(x, window.innerHeight - y),
    Math.hypot(window.innerWidth - x, window.innerHeight - y),
  )
}

/**
 * 影响主题视觉的 CSS 变量列表（仅旧 clone+mask 回退方案用于冻结旧主题）。
 * 冻结这些变量即可捕获新旧主题的颜色差异，代价约 1ms（单次 getComputedStyle）。
 * Tailwind dark: 硬编码色和 .dark .hljs 等直接色值通过保留 clone 上的 .dark class 处理。
 */
const THEME_CSS_VARS = [
  '--bg-base', '--bg-subtle', '--surface',
  '--border', '--border-strong',
  '--ink-900', '--ink-700', '--ink-500', '--ink-400', '--ink-300',
  '--brand-50', '--brand-100', '--brand-200', '--brand-300',
  '--brand-400', '--brand-500', '--brand-600', '--brand-700',
  '--heat-0', '--heat-1', '--heat-2', '--heat-3', '--heat-4',
  '--ai-50', '--ai-100', '--ai-200', '--ai-400', '--ai-500', '--ai-600', '--ai-700',
  '--amber', '--amber-soft', '--red', '--red-soft', '--blue', '--blue-soft',
  '--ok', '--ok-soft',
  '--shadow-card', '--shadow-hover', '--shadow-pop', '--shadow-ai',
  '--code-bg', '--scrollbar-thumb', '--scrollbar-thumb-hover',
  '--toast-bg', '--toast-fg', '--toast-border',
  '--overlay', '--tooltip-bg', '--tooltip-fg',
  '--popover-bg', '--popover-border',
  '--sel-bg', '--sel-ai-bg', '--hover-bg',
]

/** 克隆 body 并冻结旧主题（旧 clone+mask 回退方案专用）。 */
function cloneBodyWithOldTheme(): HTMLElement {
  const clone = document.body.cloneNode(true) as HTMLElement
  const rootEl = document.documentElement

  // 保留旧主题 class：确保 .dark .hljs / dark:xxx 等硬编码选择器在克隆内仍然生效
  if (rootEl.classList.contains('dark')) {
    clone.classList.add('dark')
  }

  // 冻结当前主题的 CSS 变量值到克隆根（inline style 优先级 > :root 继承）
  const rootCS = getComputedStyle(rootEl)
  for (const v of THEME_CSS_VARS) {
    const val = rootCS.getPropertyValue(v).trim()
    if (val) clone.style.setProperty(v, val)
  }

  return clone
}

/**
 * 把点击点/覆盖半径写入 :root CSS 变量：
 * View Transition 的 ::view-transition-new(root) clip-path 圆孔据此定位扩散
 * （见 index.css @keyframes vt-theme-reveal）。
 */
function setRippleVars(x: number, y: number, maxR: number) {
  const root = document.documentElement
  root.style.setProperty('--ripple-x', `${x}px`)
  root.style.setProperty('--ripple-y', `${y}px`)
  root.style.setProperty('--ripple-max', `${maxR}px`)
}

/** 创建涟漪环元素（fixed 定位，初始 0 尺寸） */
function createRings(root: HTMLElement, x: number, y: number): HTMLDivElement[] {
  const rings: HTMLDivElement[] = []
  for (let i = 0; i < RING_COUNT; i++) {
    const ring = document.createElement('div')
    const s = RING_STYLES[i]
    Object.assign(ring.style, {
      position: 'fixed',
      left: `${x}px`,
      top: `${y}px`,
      width: '0px',
      height: '0px',
      borderRadius: '50%',
      border: `${s.border}px solid ${RIPPLE_COLOR}`,
      opacity: String(s.opacity),
      transform: 'translate(-50%, -50%)',
      zIndex: '2147483647',
      pointerEvents: 'none',
    })
    root.appendChild(ring)
    rings.push(ring)
  }
  return rings
}

/** rAF 驱动涟漪环展开：环 i 半径 = r - i*RING_GAP，easeOutCubic 与揭示同步。返回取消函数。 */
function animateRings(rings: HTMLDivElement[], maxR: number): () => void {
  let raf = 0
  const t0 = performance.now()
  function frame(now: number) {
    const elapsed = now - t0
    const p = Math.min(elapsed / REVEAL_DURATION, 1)
    // easeOutCubic：与 View Transition 揭示 / 旧 mask 揭示同一缓出曲线
    const eased = p >= 1 ? 1 : 1 - Math.pow(1 - p, 3)
    const r = eased * maxR
    for (let i = 0; i < RING_COUNT; i++) {
      const ringR = Math.max(0, r - i * RING_GAP)
      const size = ringR * 2
      rings[i].style.width = `${size}px`
      rings[i].style.height = `${size}px`
    }
    if (p < 1) raf = requestAnimationFrame(frame)
  }
  raf = requestAnimationFrame(frame)
  return () => cancelAnimationFrame(raf)
}

// ── 模块级 API ──────────────────────────────────────
let globalTrigger: ((x: number, y: number, target: 'light' | 'dark') => void) | null = null

export let isRippling = false

export function triggerThemeRipple(x: number, y: number, target: 'light' | 'dark') {
  globalTrigger?.(x, y, target)
}

/** View Transition 最小类型（TS DOM lib 视版本而定，自建防御） */
interface ViewTransitionLike {
  finished: Promise<void>
  skipTransition: () => void
}

// ── 组件 ─────────────────────────────────────────────

interface ThemeRippleProps {
  onImmediateSwitch: (target: 'light' | 'dark') => void
}

export default function ThemeRipple({ onImmediateSwitch }: ThemeRippleProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const cbRef = useRef(onImmediateSwitch)
  // 动画清理句柄：新点击到达时取消旧动画，无冷却
  const cancelRef = useRef<(() => void) | null>(null)
  // 触发序号：异步收尾（VT finished / 定时器）只清理「自己那一轮」，不误清新一轮的 cancelRef
  const seqRef = useRef(0)

  // 同步最新回调到 ref（避免 React 19 render 期间访问 ref 的警告）
  useEffect(() => {
    cbRef.current = onImmediateSwitch
  })

  const trigger = useCallback((x: number, y: number, target: 'light' | 'dark') => {
    const root = containerRef.current
    if (!root) return

    // 取消进行中的动画：skip 旧 VT / 停 rAF / 移除旧环，即时响应新点击
    if (cancelRef.current) {
      cancelRef.current()
      cancelRef.current = null
    }

    const mySeq = ++seqRef.current

    const curDark = document.documentElement.classList.contains('dark')
    const tgtDark = target === 'dark'
    const sameTheme = curDark === tgtDark

    isRippling = true

    const maxR = maxDist(x, y) + 80
    setRippleVars(x, y, maxR)
    const rings = createRings(root, x, y)

    // 幂等收尾：只有本轮的收尾才允许清理共享状态（防旧轮 finished 晚到误清新一轮）
    const teardown = (extra?: () => void) => {
      if (seqRef.current !== mySeq) return
      extra?.()
      rings.forEach((r) => r.remove())
      document.documentElement.classList.remove('theme-rippling')
      cancelRef.current = null
      const seq = mySeq
      requestAnimationFrame(() => { if (seqRef.current === seq) isRippling = false })
    }

    if (sameTheme) {
      // 同色切换：只播涟漪环，不需要主题变更
      const stopRings = animateRings(rings, maxR)
      const timer = setTimeout(() => teardown(stopRings), REVEAL_DURATION + 60)
      cancelRef.current = () => {
        clearTimeout(timer)
        teardown(stopRings)
      }
      return
    }

    // ── 首选：View Transition。浏览器把旧/新主题各拍成一张 GPU 快照，
    //    新主题快照以 clip-path 圆孔扩散揭示（见 index.css ::view-transition-new(root)）。
    //    不复制 DOM、不逐帧重绘整页 —— 页面元素越多收益越大。──
    const startVT = (document as unknown as { startViewTransition?: (cb: () => void) => ViewTransitionLike })
      .startViewTransition
    if (typeof startVT === 'function') {
      // 揭示期间关闭全站元素自身的 CSS 过渡，保证圆孔经过处瞬时对齐新主题色
      document.documentElement.classList.add('theme-rippling')
      const vt = startVT(() => {
        document.documentElement.classList.toggle('dark', tgtDark)
        cbRef.current(target)
      })
      const stopRings = animateRings(rings, maxR)
      cancelRef.current = () => {
        vt.skipTransition()
        teardown(stopRings)
      }
      // 完成 / 被 skip / 回调出错 都收敛到同一 teardown（幂等，且仅限本轮）
      vt.finished.then(() => teardown(stopRings)).catch(() => teardown(stopRings))
      return
    }

    // ── 回退：克隆 body 冻结旧主题 + mask 圆孔逐帧揭示（老内核无 startViewTransition）。
    //    涟漪环由本段 rAF 与 mask 同帧驱动。──
    const sX = window.scrollX
    const sY = window.scrollY
    const vh = window.innerHeight

    // 全屏 overlay（承载克隆 DOM + mask 圆形孔洞）
    const overlay = document.createElement('div')
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;pointer-events:none;overflow:hidden;will-change:mask-image;'
    overlay.style.maskImage =
      `radial-gradient(circle 0px at ${x}px ${y}px, transparent 0px, transparent 0px, black 2px)`
    overlay.style.webkitMaskImage = overlay.style.maskImage

    const clone = cloneBodyWithOldTheme()
    clone.style.cssText = [
      `position:absolute;top:${-sY}px;left:${-sX}px;`,
      `width:${document.documentElement.scrollWidth}px;`,
      `min-height:${Math.max(document.documentElement.scrollHeight, vh)}px;`,
      clone.style.cssText, // 追加冻结的 CSS 变量 + class
    ].join('')
    overlay.appendChild(clone)
    root.appendChild(overlay)

    // 立即切换主题（被 overlay 遮住，用户看不到）。
    // 切换前挂 theme-rippling：禁用全站元素自身的 CSS 过渡，严格随 mask 圆孔揭示变色。
    document.documentElement.classList.add('theme-rippling')
    cbRef.current(target)

    let raf = 0
    const t0 = performance.now()
    function frame(now: number) {
      const elapsed = now - t0
      const p = Math.min(elapsed / REVEAL_DURATION, 1)
      const eased = p >= 1 ? 1 : 1 - Math.pow(1 - p, 3)
      const r = eased * maxR

      // mask 圆形孔洞（1px 过渡带防锯齿）
      overlay.style.maskImage =
        `radial-gradient(circle ${r}px at ${x}px ${y}px, transparent 0px, transparent ${r}px, black ${r + 1}px)`
      overlay.style.webkitMaskImage = overlay.style.maskImage

      // 涟漪环：环0 在 mask 边缘
      for (let i = 0; i < RING_COUNT; i++) {
        const ringR = Math.max(0, r - i * RING_GAP)
        const size = ringR * 2
        rings[i].style.width = `${size}px`
        rings[i].style.height = `${size}px`
      }

      if (p < 1) {
        raf = requestAnimationFrame(frame)
      } else {
        overlay.remove()
        teardown()
      }
    }
    cancelRef.current = () => {
      cancelAnimationFrame(raf)
      overlay.remove()
      teardown()
    }
    raf = requestAnimationFrame(frame)
  }, [])

  useEffect(() => {
    globalTrigger = trigger
    return () => { globalTrigger = null }
  }, [trigger])

  return <div ref={containerRef} aria-hidden="true" />
}
