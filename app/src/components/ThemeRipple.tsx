import { useCallback, useEffect, useRef } from 'react'
import { loadLocalPrefs } from '@/pages/settings/localPrefs'
import {
  mountEnhancedRipple,
  unmountEnhancedRipple,
  triggerEnhancedRipple,
} from '@/lib/enhancedRipple'

// ── 配置 ────────────────────────────────────────────
/** 圆孔揭示总时长 ms（圆盘 mask 与涟漪环共用）—— 放缓接近增强档（2000ms），观感更丝滑 */
const REVEAL_DURATION = 1800
const RING_COUNT = 5 // 涟漪环层数
const RING_GAP = 22 // 环间距 px
const RIPPLE_COLOR = 'var(--brand-300)' // 涟漪环颜色（brand-300 比 400 更亮，深浅主题都显眼）
/**
 * 并发涟漪上限：快速连点允许多个圆盘叠加并存（新的盖旧的），超过直接丢最旧的。
 * 每个圆盘是一整张目标主题的 clone 层，堆太多对内存/合成有压力。
 */
const CAP = 4
const FREEZE_LAYER_Z = 2147483646
const RING_Z = 2147483647
/** clone 层内被剔除的涟漪元素（防止把先前涟漪克隆进新层形成嵌套；含增强档水面 canvas） */
const STRIP_SEL = '[data-theme-ring],[data-theme-disc],[data-theme-freeze],[data-theme-ink]'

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

function easeOutCubic(p: number): number {
  return p >= 1 ? 1 : 1 - Math.pow(1 - p, 3)
}

/** 创建涟漪环元素（fixed 定位，初始 0 尺寸）。注意：0 尺寸 + border + radius 会收缩成点击位置的一个小圆点，
    任何路径都必须确保最终移除环，否则会残留雾蓝点。 */
function createRings(root: HTMLElement, x: number, y: number): HTMLDivElement[] {
  const rings: HTMLDivElement[] = []
  for (let i = 0; i < RING_COUNT; i++) {
    const ring = document.createElement('div')
    ring.dataset.themeRing = '1'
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
      zIndex: String(RING_Z),
      pointerEvents: 'none',
    })
    root.appendChild(ring)
    rings.push(ring)
  }
  return rings
}

/** 按当前半径 r 更新所有环的尺寸（环0 贴合圆孔边缘） */
function updateRings(rings: HTMLDivElement[], r: number): void {
  for (let i = 0; i < RING_COUNT; i++) {
    const ringR = Math.max(0, r - i * RING_GAP)
    const size = ringR * 2
    rings[i].style.width = `${size}px`
    rings[i].style.height = `${size}px`
  }
}

/** 仅播涟漪环（同色切换 / 圆盘 clone 兜底失败时用）：从 s0 起展开，p=1 时 onDone；返回取消函数 */
function animateRingsOnly(rings: HTMLDivElement[], maxR: number, s0: number, onDone: () => void): () => void {
  let raf = 0
  const loop = (now: number) => {
    const p = Math.min((now - s0) / REVEAL_DURATION, 1)
    updateRings(rings, easeOutCubic(p) * maxR)
    if (p < 1) raf = requestAnimationFrame(loop)
    else onDone()
  }
  raf = requestAnimationFrame(loop)
  return () => cancelAnimationFrame(raf)
}

/** 圆孔 mask（透明圆内、不透明圆外）：base 的 1px 防遮挡小孔用 */
function applyMask(layer: HTMLElement, x: number, y: number, r: number): void {
  const mask = `radial-gradient(circle ${r}px at ${x}px ${y}px, transparent 0px, transparent ${r}px, black ${r + 1}px)`
  layer.style.maskImage = mask
  layer.style.webkitMaskImage = mask
}

/** 圆盘 mask（不透明圆内、透明圆外）：圆盘只在圆内显示目标主题，圆外透出下层（base / 旧圆盘） */
function applyDiscMask(layer: HTMLElement, x: number, y: number, r: number): void {
  const mask = `radial-gradient(circle ${r}px at ${x}px ${y}px, black 0px, black ${r}px, transparent ${r + 1}px)`
  layer.style.maskImage = mask
  layer.style.webkitMaskImage = mask
}

/** 纯色兜底层（base clone 失败时保证切换不中断） */
function createFlatLayer(bg: string): HTMLDivElement {
  const layer = document.createElement('div')
  layer.dataset.themeDisc = '1'
  layer.style.cssText =
    `position:fixed;inset:0;z-index:${FREEZE_LAYER_Z};pointer-events:none;background:${bg};`
  return layer
}

// ── 涟漪实例 ────────────────────────────────────────
/** 单个涟漪的运行时状态（每次点击独立一份，并行共存、互不取消） */
interface RippleInstance {
  rings: HTMLDivElement[]
  /** 目标主题圆盘层（clone）；同色/兜底路径为 null */
  disc: HTMLElement | null
  stopAnim: () => void
  tornDown: boolean
  /** 圆盘动画是否播完（播完的圆盘保留在层叠中，直到全部播完才整体收尾） */
  complete: boolean
  animRaf: number
}

/** 当前 burst 的 base 层：初始主题 clone，盖住 live 页使每次隐式翻主题不可见 */
let baseLayer: HTMLElement | null = null

/** 隐藏一个涟漪实例的环（新涟漪开始后旧环让位：圆盘照常外扩，圆圈线只留给最新一个） */
function hideRings(inst: RippleInstance): void {
  for (const r of inst.rings) r.style.visibility = 'hidden'
}

/**
 * 构建指定主题的全页 clone 层（圆盘 / base 共用）并挂到 root。
 *
 * 用 body.cloneNode 现渲：外层套 .dark / .theme-light，让主题 CSS 变量与 dark: 变体
 * 全部按目标主题生效（不需要截图、不闪屏）；同步各滚动容器位置、复制 canvas 位图
 * （PDF 预览等 cloneNode 不携带的内容），保证与真实页面严格对齐。
 * 失败返回 null，调用方兜底。
 */
function buildThemeLayer(dark: boolean, root: HTMLElement): HTMLDivElement | null {
  try {
    const layer = document.createElement('div')
    layer.dataset.themeDisc = '1'
    layer.className = `theme-clone ${dark ? 'dark' : 'theme-light'}`
    layer.style.cssText =
      `position:fixed;inset:0;z-index:${FREEZE_LAYER_Z};pointer-events:none;overflow:hidden;`
    const style = document.createElement('style')
    style.textContent = '.theme-clone,.theme-clone *{transition:none!important;animation:none!important}'
    layer.appendChild(style)
    const bodyClone = document.body.cloneNode(true) as HTMLElement
    // 剔除涟漪层、重置 iframe，避免把先前涟漪克隆进新层（iframe 保留尺寸防布局塌陷）
    bodyClone.querySelectorAll(STRIP_SEL).forEach((el) => el.remove())
    bodyClone.querySelectorAll('iframe').forEach((f) => {
      f.src = 'about:blank'
    })
    // 记录滚动偏移：clone 尚未布局，滚动值要挂到 DOM 后再写才生效。
    // 用「跳过节流元素」的锁步遍历对齐原树与 clone（clone = 原树剔除涟漪层）。
    const pairs: { el: HTMLElement; top: number; left: number }[] = []
    const sc = document.scrollingElement ?? document.documentElement
    const docTop = sc.scrollTop
    const docLeft = sc.scrollLeft
    const walk = (o: Element, c: Element): void => {
      const ocs = o.children
      const ccs = c.children
      let oi = 0
      let ci = 0
      while (oi < ocs.length && ci < ccs.length) {
        const oe = ocs[oi] as HTMLElement
        const ce = ccs[ci] as HTMLElement
        if (oe.matches(STRIP_SEL)) {
          oi++
          continue
        }
        if (oe.scrollTop > 0 || oe.scrollLeft > 0) {
          pairs.push({ el: ce, top: oe.scrollTop, left: oe.scrollLeft })
        }
        walk(oe, ce)
        oi++
        ci++
      }
    }
    walk(document.body, bodyClone)
    // 复制 canvas 位图：cloneNode 不携带 canvas 内容，PDF 预览等靠这里还原
    const ocs = document.body.querySelectorAll('canvas')
    const ccs = bodyClone.querySelectorAll('canvas')
    for (let i = 0; i < ocs.length && i < ccs.length; i++) {
      const oc = ocs[i] as HTMLCanvasElement
      const cc = ccs[i] as HTMLCanvasElement
      if (oc.width && oc.height) {
        try {
          cc.width = oc.width
          cc.height = oc.height
          cc.getContext('2d')?.drawImage(oc, 0, 0)
        } catch {
          /* 跨域/异常 canvas 忽略 */
        }
      }
    }
    root.appendChild(layer)
    layer.appendChild(bodyClone)
    layer.scrollTop = docTop
    layer.scrollLeft = docLeft
    for (const p of pairs) {
      p.el.scrollTop = p.top
      p.el.scrollLeft = p.left
    }
    return layer
  } catch {
    return null
  }
}

/** 保证 base 就位：burst 首块圆盘前铺一层「初始主题」clone 盖住 live 页（失败退纯色）。
    1px 防遮挡小孔：层永不完全盖死 live 页，浏览器始终绘制它，收尾摘层不闪。 */
function ensureBase(root: HTMLElement, curDark: boolean): void {
  if (baseLayer) return
  baseLayer = buildThemeLayer(curDark, root)
  if (baseLayer) {
    applyMask(baseLayer, 1, 1, 1)
    return
  }
  const bg = getComputedStyle(document.documentElement).getPropertyValue('--bg-base') || '#F5F6F8'
  baseLayer = createFlatLayer(bg)
  baseLayer.dataset.themeDisc = '1'
  root.appendChild(baseLayer)
}

/** 全部圆盘播完后整体收尾：摘 base + 所有圆盘/环，复位 isRippling（留一帧） */
function teardownAll(active: RippleInstance[]): void {
  for (const inst of active) {
    inst.tornDown = true
    inst.rings.forEach((r) => r.remove())
    inst.disc?.remove()
  }
  active.length = 0
  if (baseLayer) {
    baseLayer.remove()
    baseLayer = null
  }
  requestAnimationFrame(() => {
    if (active.length === 0) isRippling = false
  })
}

/** 销毁单个实例（并发超限丢弃 / 同色环播完 / 兜底环播完）。销毁后若剩余都已播完 → 整体收尾 */
function teardownInstance(inst: RippleInstance, active: RippleInstance[]): void {
  if (inst.tornDown) return
  inst.tornDown = true
  inst.stopAnim()
  const i = active.indexOf(inst)
  if (i >= 0) active.splice(i, 1)
  inst.rings.forEach((r) => r.remove())
  inst.disc?.remove()
  maybeFinishBurst(active)
}

/** 收尾判定：活跃列表清空，或剩余实例全部播完 → 整体收尾 */
function maybeFinishBurst(active: RippleInstance[]): void {
  if (active.length === 0) {
    requestAnimationFrame(() => {
      if (active.length === 0) isRippling = false
    })
  } else if (active.every((it) => it.complete)) {
    teardownAll(active)
  }
}

// ── 模块级 API ──────────────────────────────────────
let globalTrigger: ((x: number, y: number, target: 'light' | 'dark') => void) | null = null

export let isRippling = false

export function triggerThemeRipple(x: number, y: number, target: 'light' | 'dark') {
  // 增强档（设置页「切换动画 = 增强」）：真实液体水波，独立实现
  if (loadLocalPrefs().themeAnim === 'enhanced') {
    triggerEnhancedRipple(x, y, target)
    return
  }
  globalTrigger?.(x, y, target)
}

// ── 组件 ─────────────────────────────────────────────

interface ThemeRippleProps {
  onImmediateSwitch: (target: 'light' | 'dark') => void
}

/**
 * 深浅色切换动画 —— 「目标主题圆盘」叠放揭示（bilibili 思路：点击点圆孔扩散，孔内新主题、孔外冻结旧页）。
 *
 * 机制：每次点击生成一个「目标主题 clone 圆盘」——一张目标主题的全页纯图（DOM clone 现渲，
 * 套 .dark/.theme-light 让主题变量与 dark: 变体全生效，无截图无闪烁），只显示在从点击点向外扩的
 * 圆内、圆外透明，叠在旧圆盘之上；burst 首块前先铺一张「初始主题」base 盖住 live 页。
 * 于是浅→深再深→浅时：从按钮向外 = 浅（新盘）/ 深（旧盘）/ 浅（base）= 浅深浅，且旧盘不依赖
 * 任何截图，动画照常往下扩，两个圆孔一起向外运动、互不冻结。
 *
 * 并行涟漪：快速连点不取消旧动画，各自成盘叠放；新涟漪开始隐藏旧环（圆圈线让给最新一个）；
 * 并发超 CAP 直接丢弃最旧的。全部圆盘播完后整体收尾，live 页已是最后一次点击的目标主题。
 */
export default function ThemeRipple({ onImmediateSwitch }: ThemeRippleProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const cbRef = useRef(onImmediateSwitch)
  // 活跃涟漪实例列表：并行共存，新实例 append 在列表尾部、DOM 层叠在旧实例之上
  const activeRef = useRef<RippleInstance[]>([])

  // 同步最新回调到 ref（避免 React 19 render 期间访问 ref 的警告）
  useEffect(() => {
    cbRef.current = onImmediateSwitch
  })

  const trigger = useCallback((x: number, y: number, target: 'light' | 'dark') => {
    const root = containerRef.current
    if (!root) return
    const active = activeRef.current

    // 新涟漪开始：先隐藏所有旧环（圆盘照常外扩，圆圈线让给最新一个）
    for (const inst of active) hideRings(inst)

    // 并发上限 CAP：超限直接丢最旧的（最旧已被新圆盘盖住大半，丢失影响最小）
    while (active.length >= CAP) teardownInstance(active[0], active)

    const curDark = document.documentElement.classList.contains('dark')
    const tgtDark = target === 'dark'
    const sameTheme = curDark === tgtDark

    isRippling = true

    const maxR = maxDist(x, y) + 80
    // 点击点静止小点：clone 构建期间作为「已收到点击」的反馈，就绪后从 0 展开
    const rings = createRings(root, x, y)
    const inst: RippleInstance = {
      rings,
      disc: null,
      stopAnim: () => {},
      tornDown: false,
      complete: false,
      animRaf: 0,
    }
    active.push(inst)
    const teardown = () => teardownInstance(inst, active)

    if (sameTheme) {
      // 同色切换：无主题变更、无圆盘，直接播环
      inst.stopAnim = animateRingsOnly(rings, maxR, performance.now(), teardown)
      return
    }

    // 构建目标主题圆盘（clone 现渲）+ 确保 base 就位 → 隐式翻主题（藏其下）→ 圆盘与环从 0 同步展开。
    // 用 rAF 延迟一拍，让点击点小点先上屏，再花几十毫秒克隆页面。
    requestAnimationFrame(() => {
      if (inst.tornDown) return
      ensureBase(root, curDark)
      const disc = buildThemeLayer(tgtDark, root)
      if (!disc) {
        // clone 失败兜底：直切主题，仅播环
        document.documentElement.classList.remove('theme-anim')
        cbRef.current(target)
        inst.stopAnim = animateRingsOnly(rings, maxR, performance.now(), teardown)
        return
      }
      inst.disc = disc
      applyDiscMask(disc, x, y, 0)
      // 摘掉可能残留的 theme-anim（普通切换 320ms 内又点了涟漪才会残留）
      document.documentElement.classList.remove('theme-anim')
      cbRef.current(target)
      // 组合循环：圆盘 mask + 环 从 0 扩到 maxR，孔内透出目标主题
      const s0 = performance.now()
      const loop = (now: number) => {
        if (inst.tornDown) return
        const p = Math.min((now - s0) / REVEAL_DURATION, 1)
        const r = easeOutCubic(p) * maxR
        applyDiscMask(disc, x, y, r)
        updateRings(rings, r)
        if (p < 1) inst.animRaf = requestAnimationFrame(loop)
        else {
          inst.complete = true
          maybeFinishBurst(active)
        }
      }
      inst.stopAnim = () => cancelAnimationFrame(inst.animRaf)
      inst.animRaf = requestAnimationFrame(loop)
    })
  }, [])

  useEffect(() => {
    globalTrigger = trigger
    const active = activeRef.current
    // 增强档动画（真实液体水波）挂载：与标准档共用触发入口，isRippling 同步
    mountEnhancedRipple(
      containerRef.current!,
      (t) => cbRef.current(t),
      (r) => {
        isRippling = r
      },
    )
    return () => {
      globalTrigger = null
      unmountEnhancedRipple()
      // 卸载：清掉所有未播完的涟漪与 base
      for (const inst of active) {
        inst.tornDown = true
        inst.rings.forEach((r) => r.remove())
        inst.disc?.remove()
      }
      active.length = 0
      if (baseLayer) {
        baseLayer.remove()
        baseLayer = null
      }
      isRippling = false
    }
  }, [trigger])

  return <div ref={containerRef} aria-hidden="true" />
}
