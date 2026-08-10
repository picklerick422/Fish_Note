import { useCallback, useEffect, useRef } from 'react'

// ── 配置 ────────────────────────────────────────────
const REVEAL_DURATION = 800 // 圆孔揭示总时长 ms（mask 圆孔与涟漪环共用）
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

/** 创建涟漪环元素（fixed 定位，初始 0 尺寸）。注意：0 尺寸 + border + radius 会收缩成点击位置的一个小圆点，
    任何路径都必须确保最终移除环，否则会残留雾蓝点。 */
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

/** 独立 rAF 驱动涟漪环展开（仅同色切换用，此时无平幕、无主题变更）。返回取消函数。 */
function animateRings(rings: HTMLDivElement[], maxR: number): () => void {
  let raf = 0
  const t0 = performance.now()
  function frame(now: number) {
    const elapsed = now - t0
    const p = Math.min(elapsed / REVEAL_DURATION, 1)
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

// ── 组件 ─────────────────────────────────────────────

interface ThemeRippleProps {
  onImmediateSwitch: (target: 'light' | 'dark') => void
}

/**
 * 深浅色切换动画 —— 「圆孔平幕揭示」+ 涟漪环（bilibili 思路：不依赖 View Transition）。
 *
 * 机制：切换前读取当前 --bg-base 作为「旧底色」，立即切 .dark（无 transition，瞬时到位），
 * 再叠一层全屏旧底色平幕，用 mask 圆孔从点击点向外扩散 —— 孔内透出新主题，孔外被旧底色遮住。
 * 每帧只改平幕的 mask-image 与 5 个环的尺寸，O(1) 成本，ArkWeb 稳定；不 clone DOM、不逐帧重绘整页。
 *
 * 连续打断：新点击到达时取消上一轮的 rAF 并移除环/平幕，立刻以新点击点重启。
 */
export default function ThemeRipple({ onImmediateSwitch }: ThemeRippleProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const cbRef = useRef(onImmediateSwitch)
  // 动画清理句柄：新点击到达时取消旧动画，无冷却
  const cancelRef = useRef<(() => void) | null>(null)
  // 触发序号：异步收尾（定时器 / rAF）只清理「自己那一轮」，不误清新一轮的 cancelRef
  const seqRef = useRef(0)

  // 同步最新回调到 ref（避免 React 19 render 期间访问 ref 的警告）
  useEffect(() => {
    cbRef.current = onImmediateSwitch
  })

  const trigger = useCallback((x: number, y: number, target: 'light' | 'dark') => {
    const root = containerRef.current
    if (!root) return

    // 连续打断：停 rAF / 移除环与平幕，即时响应新点击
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
    const rings = createRings(root, x, y)

    // 平幕（旧底色 + 圆孔 mask）：读取切换前的 --bg-base。
    // 先声明为 null，同色分支不建平幕；teardown 统一移除。
    let overlay: HTMLDivElement | null = null

    // 幂等收尾：只有本轮的收尾才允许清理共享状态（防旧轮定时器晚到误清新一轮），
    // 并确保移除环、移除平幕。
    const teardown = (extra?: () => void) => {
      if (seqRef.current !== mySeq) return
      extra?.()
      rings.forEach((r) => r.remove())
      overlay?.remove()
      cancelRef.current = null
      const seq = mySeq
      requestAnimationFrame(() => { if (seqRef.current === seq) isRippling = false })
    }

    if (sameTheme) {
      // 同色切换：只播涟漪环，不需要主题变更
      try {
        const stopRings = animateRings(rings, maxR)
        const timer = setTimeout(() => teardown(stopRings), REVEAL_DURATION + 60)
        cancelRef.current = () => {
          clearTimeout(timer)
          teardown(stopRings)
        }
        return
      } catch {
        teardown()
        return
      }
    }

    try {
      const oldBg =
        getComputedStyle(document.documentElement).getPropertyValue('--bg-base').trim() || '#F5F6F8'
      overlay = document.createElement('div')
      overlay.style.cssText =
        `position:fixed;inset:0;z-index:2147483646;pointer-events:none;background:${oldBg};`
      overlay.style.maskImage =
        `radial-gradient(circle 0px at ${x}px ${y}px, transparent 0px, transparent 0px, black 1px)`
      overlay.style.webkitMaskImage = overlay.style.maskImage

      // 立即切换主题（被平幕遮住，用户看不到）。
      // 先摘掉可能残留的 theme-anim（普通切换 320ms 内又点了涟漪才会残留），
      // 保证 .dark 翻转瞬时到位，孔内透出的就是最终色。
      document.documentElement.classList.remove('theme-anim')
      cbRef.current(target)

      root.appendChild(overlay)

      let raf = 0
      const t0 = performance.now()
      function frame(now: number) {
        const elapsed = now - t0
        const p = Math.min(elapsed / REVEAL_DURATION, 1)
        const eased = p >= 1 ? 1 : 1 - Math.pow(1 - p, 3)
        const r = eased * maxR

        // mask 圆孔（1px 过渡带防锯齿）：孔内透出新主题，孔外旧底色覆盖
        if (overlay) {
          overlay.style.maskImage =
            `radial-gradient(circle ${r}px at ${x}px ${y}px, transparent 0px, transparent ${r}px, black ${r + 1}px)`
          overlay.style.webkitMaskImage = overlay.style.maskImage
        }

        // 涟漪环：环0 贴合圆孔边缘
        for (let i = 0; i < RING_COUNT; i++) {
          const ringR = Math.max(0, r - i * RING_GAP)
          const size = ringR * 2
          rings[i].style.width = `${size}px`
          rings[i].style.height = `${size}px`
        }

        if (p < 1) {
          raf = requestAnimationFrame(frame)
        } else {
          teardown()
        }
      }
      cancelRef.current = () => {
        cancelAnimationFrame(raf)
        teardown()
      }
      raf = requestAnimationFrame(frame)
    } catch {
      // 极端兜底：直切主题保证功能不失效，并清理全部残留
      teardown()
      document.documentElement.classList.toggle('dark', tgtDark)
      cbRef.current(target)
    }
  }, [])

  useEffect(() => {
    globalTrigger = trigger
    return () => { globalTrigger = null }
  }, [trigger])

  return <div ref={containerRef} aria-hidden="true" />
}
