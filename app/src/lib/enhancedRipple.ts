/**
 * 增强档深浅色切换动画 —— 真实液体水波（与标准档圆盘叠放完全独立的实现）。
 *
 * 结构（自下而上）：
 * 1. live 页（旧主题，真实 DOM）；
 * 2. 目标主题 DOM clone 层 + 圆孔 mask：孔缘 = 波前，孔内显示目标主题
 *    （波扫过的组件才变色，逐区渐进不突变）；
 * 3. 水面 canvas（z 最高）：高度场波动方程模拟（rippleWater），全屏折射新旧两
 *    主题位图——波峰经过处所有组件内容被真扭曲，叠加光影/高光。
 *
 * 并发：快速连点允许多个水面并存（CAP=5，同色切换也播水波），全部播完才切
 * 最后一次点击的目标主题（clone 层盖着 live 页，无感）；位图/WebGL 失败降级
 * 为纯 DOM 圆孔揭示；reduced-motion 直切。
 */
import { createRippleWater, RIPPLE_DURATION } from './rippleWater'
import type { RippleWaterHandle } from './rippleWater'
import { shotTheme } from './themeShot'

/** 并发上限：快速连点允许多个水面并存（新的盖旧的），超过丢最旧 */
const CAP = 5
const FREEZE_LAYER_Z = 2147483646 // clone 揭示层（孔内新主题）
const WATER_Z = 2147483647 // 水面 canvas（最高层，覆盖所有组件，pointer-events 穿透）
/** clone 层内被剔除的动画层（防止把先前动画克隆进新层形成嵌套） */
const STRIP_SEL = '[data-theme-ring],[data-theme-disc],[data-theme-freeze],[data-theme-ink]'
/** clone/位图失败直切时用的短过渡 */
const FALLBACK_TRANSITION = 200

/** 计算从 (x,y) 覆盖全视口所需最大半径 */
function maxDist(x: number, y: number): number {
  return Math.max(
    Math.hypot(x, y),
    Math.hypot(window.innerWidth - x, y),
    Math.hypot(x, window.innerHeight - y),
    Math.hypot(window.innerWidth - x, window.innerHeight - y),
  )
}

/** 圆孔 mask（不透明圆内、透明圆外）：孔内显示目标主题 clone，孔外透出下层 live 页 */
function applyDiscMask(layer: HTMLElement, x: number, y: number, r: number): void {
  const mask = `radial-gradient(circle ${r}px at ${x}px ${y}px, black 0px, black ${r}px, transparent ${r + 1}px)`
  layer.style.maskImage = mask
  layer.style.webkitMaskImage = mask
}

/**
 * 构建指定主题的全页 clone 层并挂到 root。
 *
 * 用 body.cloneNode 现渲：外层套 .dark / .theme-light，让主题 CSS 变量与 dark: 变体
 * 全部按目标主题生效（无截图、不闪屏）；同步各滚动容器位置、复制 canvas 位图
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
    // 剔除动画层、重置 iframe，避免把先前动画克隆进新层（iframe 保留尺寸防布局塌陷）
    bodyClone.querySelectorAll(STRIP_SEL).forEach((el) => el.remove())
    bodyClone.querySelectorAll('iframe').forEach((f) => {
      f.src = 'about:blank'
    })
    // 记录滚动偏移：clone 尚未布局，滚动值要挂到 DOM 后再写才生效。
    // 用「跳过节流元素」的锁步遍历对齐原树与 clone（clone = 原树剔除动画层）。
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

/** 全屏水面 canvas（最高 z 层，覆盖所有组件；pointer-events 穿透不拦交互） */
function makeWaterCanvas(): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.dataset.themeInk = '1'
  Object.assign(c.style, {
    position: 'fixed',
    inset: '0',
    width: '100%',
    height: '100%',
    zIndex: String(WATER_Z),
    pointerEvents: 'none',
  })
  return c
}

/** clone 失败兜底：直切主题（theme-anim 短过渡），不播动画 */
function fallbackSwitch(cb: (t: 'light' | 'dark') => void, target: 'light' | 'dark'): void {
  document.documentElement.classList.add('theme-anim')
  cb(target)
  window.setTimeout(
    () => document.documentElement.classList.remove('theme-anim'),
    FALLBACK_TRANSITION,
  )
}

// ── 涟漪实例 ────────────────────────────────────────
/** 单个动画实例的运行时状态：并发共存、互不取消，各自清理 */
interface WaveInstance {
  /** 目标主题圆盘层（clone）；同色路径为 null */
  disc: HTMLElement | null
  /** 水面 canvas */
  water: HTMLCanvasElement | null
  /** 水波引擎 */
  wave: RippleWaterHandle | null
  s0: number
  maxR: number
  animRaf: number
  /** 位图就绪后由 WebGL 水波接管圆孔驱动 */
  webgl: boolean
  complete: boolean
  tornDown: boolean
}

let rootEl: HTMLElement | null = null
let immediateCb: ((t: 'light' | 'dark') => void) | null = null
/** 涟漪状态通知（同步 ThemeRipple 的 isRippling，供 App 跳过 useEffect 主题切换） */
let rippleCb: ((r: boolean) => void) | null = null

const activeList: WaveInstance[] = []
/** 最后一次点击的目标主题：全部动画结束后 live 页切到这里 */
let lastTarget: 'light' | 'dark' | null = null

/** 全部实例播完：切最后一次目标主题，清掉所有 clone/水面，复位状态 */
function maybeFinishAll(): void {
  if (activeList.length === 0) {
    rippleCb?.(false)
    return
  }
  if (activeList.every((it) => it.complete || it.tornDown)) {
    const t = lastTarget
    lastTarget = null
    for (const it of activeList) {
      it.disc?.remove()
      it.disc = null
      it.water?.remove()
      it.water = null
      it.tornDown = true
    }
    activeList.length = 0
    if (t) immediateCb?.(t)
    rippleCb?.(false)
  }
}

/** 单个实例播完：停引擎、摘水面；clone 保留到全部结束（防止先结束者区域闪回旧主题） */
function instanceDone(inst: WaveInstance): void {
  if (inst.tornDown || inst.complete) return
  inst.complete = true
  inst.wave?.finish()
  inst.wave = null
  inst.water?.remove()
  inst.water = null
  maybeFinishAll()
}

/** 销毁单个实例（并发超限丢弃 / 卸载）。销毁后若剩余都播完 → 整体收尾 */
function teardownInstance(inst: WaveInstance): void {
  if (inst.tornDown) return
  inst.tornDown = true
  cancelAnimationFrame(inst.animRaf)
  inst.wave?.finish()
  inst.disc?.remove()
  inst.water?.remove()
  const i = activeList.indexOf(inst)
  if (i >= 0) activeList.splice(i, 1)
  maybeFinishAll()
}

// ── 模块级 API ──────────────────────────────────────

/** 挂载增强动画（ThemeRipple 组件挂载时调用） */
export function mountEnhancedRipple(
  root: HTMLElement,
  immediate: (t: 'light' | 'dark') => void,
  onRippling: (r: boolean) => void,
): void {
  rootEl = root
  immediateCb = immediate
  rippleCb = onRippling
}

/** 卸载：销毁所有活跃实例（ThemeRipple 组件卸载时调用） */
export function unmountEnhancedRipple(): void {
  for (const it of [...activeList]) teardownInstance(it)
  rootEl = null
  immediateCb = null
  rippleCb = null
}

/** 触发一次增强动画（triggerThemeRipple 分发到增强档时调用） */
export function triggerEnhancedRipple(x: number, y: number, target: 'light' | 'dark'): void {
  const root = rootEl
  if (!root) return
  const cb = immediateCb
  if (!cb) return
  const curDark = document.documentElement.classList.contains('dark')
  const tgtDark = target === 'dark'
  const same = curDark === tgtDark

  // reduced-motion：直接切（同色无变化，等同不播），不播动画
  if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    cb(target)
    return
  }

  rippleCb?.(true)
  lastTarget = target

  // 并发上限 CAP：超限丢最旧（最旧已被新动画盖住大半，丢失影响最小）
  while (activeList.length >= CAP) teardownInstance(activeList[0])

  const maxR = maxDist(x, y) + 80
  const s0 = performance.now()
  const inst: WaveInstance = {
    disc: null,
    water: null,
    wave: null,
    s0,
    maxR,
    animRaf: 0,
    webgl: false,
    complete: false,
    tornDown: false,
  }
  const onDone = () => instanceDone(inst)

  if (same) {
    // 同色切换：无主题变化、无圆孔，只播水面涟漪（单张当前主题位图）
    activeList.push(inst)
    ;(async () => {
      const shot = await shotTheme(curDark, window.innerWidth, window.innerHeight)
      if (inst.tornDown || inst.complete) return
      if (!shot) {
        onDone() // 位图失败：同色无动画可播，直接收尾
        return
      }
      const waterCanvas = makeWaterCanvas()
      root.appendChild(waterCanvas)
      inst.water = waterCanvas
      const wave = createRippleWater({
        canvas: waterCanvas,
        themeNew: shot,
        themeOld: shot,
        cx: x,
        cy: y,
        viewW: window.innerWidth,
        viewH: window.innerHeight,
        maxR,
        onDone,
      })
      if (!wave) {
        waterCanvas.remove()
        inst.water = null
        onDone()
        return
      }
      inst.wave = wave
    })().catch(() => onDone())
    return
  }

  // 不同色：构建目标主题 clone 层（孔内新主题），失败直切
  const disc = buildThemeLayer(tgtDark, root)
  if (!disc) {
    fallbackSwitch(cb, target)
    lastTarget = null
    rippleCb?.(false)
    return
  }
  applyDiscMask(disc, x, y, 0)
  inst.disc = disc
  activeList.push(inst)

  // DOM 圆孔动画：位图就绪前 / WebGL 失败时驱动孔缘扩散（慢曲线 t^0.7）
  const domLoop = (now: number) => {
    if (inst.tornDown || inst.webgl) return
    const p = Math.min((now - s0) / RIPPLE_DURATION, 1)
    applyDiscMask(disc, x, y, maxR * Math.pow(p, 0.7))
    if (p < 1) inst.animRaf = requestAnimationFrame(domLoop)
    else onDone()
  }
  inst.animRaf = requestAnimationFrame(domLoop)

  // 后台截图（缓存命中秒回）→ 就绪后水面接管，从当前进度接续
  ;(async () => {
    const [oldShot, newShot] = await Promise.all([
      shotTheme(curDark, window.innerWidth, window.innerHeight),
      shotTheme(tgtDark, window.innerWidth, window.innerHeight),
    ])
    if (inst.tornDown || inst.webgl || inst.complete) return
    if (!oldShot || !newShot) return // 截图失败：保持纯 DOM 圆孔动画
    cancelAnimationFrame(inst.animRaf)
    inst.webgl = true
    const waterCanvas = makeWaterCanvas()
    root.appendChild(waterCanvas)
    inst.water = waterCanvas
    const p0 = Math.min((performance.now() - s0) / RIPPLE_DURATION, 1)
    const wave = createRippleWater({
      canvas: waterCanvas,
      themeNew: newShot,
      themeOld: oldShot,
      cx: x,
      cy: y,
      viewW: window.innerWidth,
      viewH: window.innerHeight,
      maxR,
      p0,
      // 水面主锋与圆孔 mask 同步（同曲线）
      onFrame: (_p, r) => applyDiscMask(disc, x, y, r),
      onDone,
    })
    if (!wave) {
      // WebGL 不可用：摘画布，恢复 DOM 圆孔动画
      waterCanvas.remove()
      inst.water = null
      inst.webgl = false
      inst.animRaf = requestAnimationFrame(domLoop)
      return
    }
    inst.wave = wave
  })().catch(() => {
    /* 截图异常：保持 DOM 圆孔动画 */
  })
}
