import { useCallback, useEffect, useRef } from 'react'

// ── 配置 ────────────────────────────────────────────
const REVEAL_DURATION = 1600 // 圆形裁切展开总时长 ms
const RING_COUNT = 5 // 涟漪环层数
const RING_GAP = 24 // 环间距 px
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
 * 冻结这些变量即可捕获绝大多数元素的旧主题颜色，
 * 避免对每个 DOM 元素调用 getComputedStyle()（原方案 50-200ms 主线程阻塞）。
 */
const THEME_CSS_VARS = [
  '--bg-base', '--bg-subtle', '--surface',
  '--border', '--border-strong',
  '--ink-900', '--ink-700', '--ink-500', '--ink-400', '--ink-300',
  '--brand-50', '--brand-100', '--brand-200', '--brand-300',
  '--brand-400', '--brand-500', '--brand-600', '--brand-700',
  '--heat-0', '--heat-1', '--heat-2', '--heat-3', '--heat-4',
  '--ai-50', '--ai-100', '--ai-400', '--ai-500', '--ai-600',
  '--amber', '--amber-soft', '--red', '--red-soft', '--blue', '--blue-soft',
  '--shadow-card', '--shadow-hover', '--shadow-pop', '--shadow-ai',
  '--code-bg', '--scrollbar-thumb', '--scrollbar-thumb-hover',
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
 * 克隆 body 并冻结旧主题的 CSS 变量值。
 *
 * 原理：CSS 自定义属性沿 DOM 树继承。在克隆根元素上以内联样式
 * 设置旧主题的变量值，所有后代元素自动继承旧值，不受 document root
 * 变量变更的影响。代价约 1-3ms（vs. 原方案逐个元素 getComputedStyle 的 50-200ms）。
 */
function cloneWithFrozenTheme(): HTMLElement {
  const clone = document.body.cloneNode(true) as HTMLElement

  // 读取当前主题所有 CSS 变量值并冻结在克隆根元素上
  const rootCS = getComputedStyle(document.documentElement)
  const frozen: string[] = []
  for (const v of THEME_CSS_VARS) {
    const val = rootCS.getPropertyValue(v).trim()
    if (val) frozen.push(`${v}:${val}`)
  }
  clone.style.cssText = frozen.join(';')

  return clone
}

/** 创建涟漪环元素（固定尺寸 + transform scale，纯 GPU 合成） */
function createRings(root: HTMLElement, x: number, y: number, maxR: number): HTMLDivElement[] {
  const baseSize = maxR * 2
  const rings: HTMLDivElement[] = []
  for (let i = 0; i < RING_COUNT; i++) {
    const ring = document.createElement('div')
    const s = RING_STYLES[i]
    Object.assign(ring.style, {
      position: 'fixed',
      left: `${x}px`,
      top: `${y}px`,
      width: `${baseSize}px`,
      height: `${baseSize}px`,
      borderRadius: '50%',
      border: `${s.border}px solid ${RIPPLE_COLOR}`,
      opacity: String(s.opacity),
      transform: 'translate(-50%, -50%) scale(0)',
      zIndex: '2147483647',
      pointerEvents: 'none',
      willChange: 'transform',
    })
    root.appendChild(ring)
    rings.push(ring)
  }
  return rings
}

/** 每帧更新涟漪环的 scale（不触发 layout/paint） */
function updateRings(rings: HTMLDivElement[], maxR: number, r: number) {
  for (let i = 0; i < RING_COUNT; i++) {
    const ringR = Math.max(0, r - i * RING_GAP)
    const scale = ringR / maxR
    rings[i].style.transform = `translate(-50%, -50%) scale(${scale})`
  }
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

  // 同步最新回调到 ref（避免 React 19 render 期间访问 ref 的警告）
  useEffect(() => {
    cbRef.current = onImmediateSwitch
  })

  const trigger = useCallback((x: number, y: number, target: 'light' | 'dark') => {
    const root = containerRef.current
    if (!root || isRippling) return  // 防止并发动画导致 DOM 冲突和闪烁

    const curDark = document.documentElement.classList.contains('dark')
    const tgtDark = target === 'dark'
    const sameTheme = curDark === tgtDark

    isRippling = true

    if (sameTheme) {
      // 同色切换：只播涟漪环 + 光点，不需要主题变更
      const maxR = maxDist(x, y) + 80
      const rings = createRings(root, x, y, maxR)
      const t0 = performance.now()
      function frame(now: number) {
        const elapsed = now - t0
        const p = Math.min(elapsed / REVEAL_DURATION, 1)
        const eased = p >= 1 ? 1 : 1 - Math.pow(2, -10 * p)
        const r = eased * maxR
        updateRings(rings, maxR, r)
        if (p < 1) {
          requestAnimationFrame(frame)
        } else {
          rings.forEach((r) => r.remove())
          // 延迟一帧重置，确保浏览器完成 DOM 清理的首次绘制
          requestAnimationFrame(() => { isRippling = false })
        }
      }
      requestAnimationFrame(frame)
      return
    }

    // ── 主题改变：克隆（CSS 变量冻结）+ 切换 + mask 圆形揭示 ──
    const sX = window.scrollX
    const sY = window.scrollY
    const vh = window.innerHeight
    const maxR = maxDist(x, y) + 80

    // 1. 克隆 body 并冻结 CSS 变量（~1-3ms，替代逐个元素 getComputedStyle 的 50-200ms）
    const clone = cloneWithFrozenTheme()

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
      clone.style.cssText, // 追加冻结的 CSS 变量
    ].join('')
    overlay.appendChild(clone)
    root.appendChild(overlay)

    // 3. 立即切换主题（被 overlay 遮住，用户看不到）
    cbRef.current(target)

    // 4. 涟漪环（GPU 合成，只改 transform）
    const rings = createRings(root, x, y, maxR)

    // 5. rAF 循环：mask + 涟漪环同步
    const t0 = performance.now()
    function frame(now: number) {
      const elapsed = now - t0
      const p = Math.min(elapsed / REVEAL_DURATION, 1)
      const eased = p >= 1 ? 1 : 1 - Math.pow(2, -10 * p)
      const r = eased * maxR

      // mask 圆形孔洞（1px 过渡带防锯齿）
      overlay.style.maskImage =
        `radial-gradient(circle ${r}px at ${x}px ${y}px, transparent 0px, transparent ${r}px, black ${r + 1}px)`
      overlay.style.webkitMaskImage = overlay.style.maskImage

      updateRings(rings, maxR, r)

      if (p < 1) {
        requestAnimationFrame(frame)
      } else {
        overlay.remove()
        rings.forEach((r) => r.remove())
        // 延迟一帧重置，确保浏览器完成 DOM 清理的首次绘制
        requestAnimationFrame(() => { isRippling = false })
      }
    }
    requestAnimationFrame(frame)
  }, [])

  useEffect(() => {
    globalTrigger = trigger
    return () => { globalTrigger = null }
  }, [trigger])

  return <div ref={containerRef} aria-hidden="true" />
}
