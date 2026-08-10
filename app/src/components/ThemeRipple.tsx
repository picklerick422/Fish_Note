import { useCallback, useEffect, useRef } from 'react'

// ── 配置 ────────────────────────────────────────────
const REVEAL_DURATION = 800 // 圆形裁切展开总时长 ms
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

/**
 * 影响主题视觉的 CSS 变量列表。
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
 * 克隆 body 并冻结旧主题。
 *
 * 策略（~1ms，vs. 旧 TreeWalker getComputedStyle 逐元素的 50-200ms）：
 * 1. cloneNode(true) 深克隆 body（浏览器原生 C++ 实现）
 * 2. 保留旧主题的 class（.dark 或 .theme-light）到克隆根，使硬编码
 *    选择器（.dark .hljs、Tailwind dark:bg-gray-900）在克隆内继续匹配
 * 3. 冻结 :root CSS 变量到克隆根的 inline style，阻断新主题变量继承
 */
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

/** 创建涟漪环元素（width/height 动态变化方案，兼容性好） */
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

// ── 模块级 API ──────────────────────────────────────
let globalTrigger: ((x: number, y: number, target: 'light' | 'dark') => void) | null = null

export let isRippling = false

export function triggerThemeRipple(x: number, y: number, target: 'light' | 'dark') {
  globalTrigger?.(x, y, target)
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

  // 同步最新回调到 ref（避免 React 19 render 期间访问 ref 的警告）
  useEffect(() => {
    cbRef.current = onImmediateSwitch
  })

  const trigger = useCallback((x: number, y: number, target: 'light' | 'dark') => {
    const root = containerRef.current
    if (!root) return

    // 取消进行中的动画：移除旧 overlay + 旧环 + 停 rAF，即时响应新点击
    if (cancelRef.current) {
      cancelRef.current()
      cancelRef.current = null
    }

    const curDark = document.documentElement.classList.contains('dark')
    const tgtDark = target === 'dark'
    const sameTheme = curDark === tgtDark

    isRippling = true

    if (sameTheme) {
      // 同色切换：只播涟漪环，不需要主题变更
      const maxR = maxDist(x, y) + 80
      const rings = createRings(root, x, y)
      let raf = 0
      const t0 = performance.now()
      function frame(now: number) {
        const elapsed = now - t0
        const p = Math.min(elapsed / REVEAL_DURATION, 1)
        // 同色切换：只播环，统一用与主题揭示相同的缓出曲线
        const eased = p >= 1 ? 1 : 1 - Math.pow(1 - p, 3)
        const r = eased * maxR
        for (let i = 0; i < RING_COUNT; i++) {
          const ringR = Math.max(0, r - i * RING_GAP)
          const size = ringR * 2
          rings[i].style.width = `${size}px`
          rings[i].style.height = `${size}px`
        }
        if (p < 1) {
          raf = requestAnimationFrame(frame)
        } else {
          rings.forEach((rng) => rng.remove())
          cancelRef.current = null
          requestAnimationFrame(() => { isRippling = false })
        }
      }
      cancelRef.current = () => {
        cancelAnimationFrame(raf)
        rings.forEach((rng) => rng.remove())
        isRippling = false
      }
      raf = requestAnimationFrame(frame)
      return
    }

    // ── 主题改变：克隆 + 切换 + mask 圆形揭示 ──
    const sX = window.scrollX
    const sY = window.scrollY
    const vh = window.innerHeight
    const maxR = maxDist(x, y) + 80

    // 1. 克隆 body 并冻结旧主题（~1ms，vs 旧 TreeWalker 方案的 50-200ms）
    const clone = cloneBodyWithOldTheme()

    // 2. 全屏 overlay（承载克隆 DOM + mask 圆形孔洞）
    const overlay = document.createElement('div')
    overlay.style.cssText =
      'position:fixed;inset:0;z-index:2147483646;pointer-events:none;overflow:hidden;will-change:mask-image;'
    overlay.style.maskImage =
      `radial-gradient(circle 0px at ${x}px ${y}px, transparent 0px, transparent 0px, black 2px)`
    overlay.style.webkitMaskImage = overlay.style.maskImage

    clone.style.cssText = [
      `position:absolute;top:${-sY}px;left:${-sX}px;`,
      `width:${document.documentElement.scrollWidth}px;`,
      `min-height:${Math.max(document.documentElement.scrollHeight, vh)}px;`,
      clone.style.cssText, // 追加冻结的 CSS 变量 + class
    ].join('')
    overlay.appendChild(clone)
    root.appendChild(overlay)

    // 3. 立即切换主题（被 overlay 遮住，用户看不到）。
    //    切换前挂 theme-rippling：禁用全站元素自身的 CSS 过渡，保证任何组件
    //    （侧栏选中项等带 transition-colors 的）都不抢先过渡，严格随 mask 圆孔揭示变色。
    document.documentElement.classList.add('theme-rippling')
    cbRef.current(target)

    // 4. 涟漪环
    const rings = createRings(root, x, y)

    // 5. rAF 循环：mask + 涟漪环同步
    let raf = 0
    const t0 = performance.now()
    function frame(now: number) {
      const elapsed = now - t0
      const p = Math.min(elapsed / REVEAL_DURATION, 1)
      // easeOutCubic：均匀缓出。原 easeOutExpo 前 150ms 就揭示 65% 屏幕，
      // 观感近似瞬时翻转。easeOutCubic 让颜色揭示与可见涟漪环同步推进。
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
        rings.forEach((rng) => rng.remove())
        document.documentElement.classList.remove('theme-rippling')
        cancelRef.current = null
        requestAnimationFrame(() => { isRippling = false })
      }
    }
    cancelRef.current = () => {
      cancelAnimationFrame(raf)
      overlay.remove()
      rings.forEach((rng) => rng.remove())
      document.documentElement.classList.remove('theme-rippling')
      isRippling = false
    }
    raf = requestAnimationFrame(frame)
  }, [])

  useEffect(() => {
    globalTrigger = trigger
    return () => { globalTrigger = null }
  }, [trigger])

  return <div ref={containerRef} aria-hidden="true" />
}
