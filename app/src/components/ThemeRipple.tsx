import { useCallback, useEffect, useRef } from 'react'
import { loadLocalPrefs } from '@/pages/settings/localPrefs'
import { mountCanvasRipple, type CanvasRippleHandle } from '@/lib/canvasRipple'
import { resetCloneMotionState, shotTheme } from '@/lib/themeShot'

// ── 配置 ────────────────────────────────────────────
/** 圆孔揭示总时长 ms（圆盘 mask 动画）—— 放缓接近增强档（2000ms），观感更丝滑 */
const REVEAL_DURATION = 1800
/**
 * 并发涟漪上限：快速连点允许多个圆盘叠加并存（新的盖旧的），超过直接丢最旧的。
 * 每个圆盘是一整张目标主题的 clone 层，堆太多对内存/合成有压力。
 */
const CAP = 5
const FREEZE_LAYER_Z = 2147483646
/** clone 层内被剔除的动画元素（防止把先前涟漪克隆进新层形成嵌套；含增强档水面 canvas） */
const STRIP_SEL = '[data-theme-disc],[data-theme-freeze],[data-theme-ink]'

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

/** 圆盘 mask（不透明圆内、透明圆外）：圆盘只在圆内显示目标主题，圆外透出下层（live / 旧圆盘） */
function applyDiscMask(layer: HTMLElement, x: number, y: number, r: number): void {
  const mask = `radial-gradient(circle ${r}px at ${x}px ${y}px, black 0px, black ${r}px, transparent ${r + 1}px)`
  layer.style.maskImage = mask
  layer.style.webkitMaskImage = mask
}

// ── 涟漪实例 ────────────────────────────────────────
/** 单个涟漪的运行时状态（每次点击独立一份，并行共存、互不取消） */
interface RippleInstance {
  /** 目标主题圆盘层（clone）；同色/兜底路径为 null */
  disc: HTMLElement | null
  stopAnim: () => void
  tornDown: boolean
  /** 圆盘动画是否播完（播完的圆盘保留在层叠中，直到全部播完才整体收尾） */
  complete: boolean
  animRaf: number
  /** 异步构建定时器（CAP 丢弃 / 卸载时取消，避免白克隆整页） */
  buildTimer?: number
}

/**
 * 构建指定主题的全页 clone 层（圆盘）并挂到 root。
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
    // 重置 framer-motion 动画中间态（圆盘是「目标主题完整页」：切换按钮图标等正在
    // 入场的元素在 clone 中被冻结成 opacity≈0，孔内会「消失」，重置为完成态）
    resetCloneMotionState(bodyClone)
    // 记录滚动偏移：clone 尚未布局，滚动值要挂到 DOM 后再写才生效。
    // 用「跳过节流元素」的锁步遍历对齐原树与 clone（clone = 原树剔除涟漪层）。
    const pairs: { el: HTMLElement; top: number; left: number }[] = []
    // 预收集原树动画层：walk 对齐时用 Set 判跳过，避免对整棵树逐节点跑选择器匹配
    const stripEls = new Set<Element>()
    document.body.querySelectorAll(STRIP_SEL).forEach((el) => stripEls.add(el))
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
        if (stripEls.has(oe)) {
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

/** 全部圆盘播完后整体收尾：切 live 到最终主题（live 在 burst 期间保持初始主题，这里原子切换）+
    摘所有盘，复位 isRippling（留一帧） */
function teardownAll(active: RippleInstance[]): void {
  teardownEnhanced()
  if (lastTarget) immediateSwitch?.(lastTarget)
  lastTarget = null
  for (const inst of active) {
    inst.tornDown = true
    inst.disc?.remove()
  }
  active.length = 0
  requestAnimationFrame(() => {
    if (active.length === 0) isRippling = false
  })
}

/** 销毁单个实例（并发超限丢弃 / 兜底移除）。销毁后若剩余都已播完 → 整体收尾 */
function teardownInstance(inst: RippleInstance, active: RippleInstance[]): void {
  if (inst.tornDown) return
  inst.tornDown = true
  inst.stopAnim()
  if (inst.buildTimer) {
    clearTimeout(inst.buildTimer)
    inst.buildTimer = undefined
  }
  const i = active.indexOf(inst)
  if (i >= 0) active.splice(i, 1)
  inst.disc?.remove()
  maybeFinishBurst(active)
}

/** 收尾判定：活跃列表清空，或剩余实例全部播完 → 整体收尾。
    列表空（兜底移除）：live 尚未切换，这里统一切到 lastTarget（幂等）。 */
function maybeFinishBurst(active: RippleInstance[]): void {
  if (active.length === 0) {
    teardownEnhanced()
    if (lastTarget) {
      immediateSwitch?.(lastTarget)
      lastTarget = null
    }
    requestAnimationFrame(() => {
      if (active.length === 0) isRippling = false
    })
  } else if (active.every((it) => it.complete)) {
    teardownAll(active)
  }
}

// ── 模块级 API ──────────────────────────────────────
let globalTrigger: ((x: number, y: number, target: 'light' | 'dark') => void) | null = null
/** burst 收尾统一切换回调（= App 的 handleImmediateSwitch） */
let immediateSwitch: ((t: 'light' | 'dark') => void) | null = null
/** 最后一次点击的目标主题：burst 期间 live 保持初始主题（去 base 后不再隐式翻主题），收尾原子切到这里 */
let lastTarget: 'light' | 'dark' | null = null

export let isRippling = false

// ── 增强档涟漪覆盖层（叠加在标准圆盘之上，最上层真折射）────────
let overlayRootEl: HTMLElement | null = null
let enhancedOverlay: CanvasRippleHandle | null = null
/** burst 是否仍活跃：防止位图晚到后为已收尾的 burst 重建覆盖层 */
let burstActive = false
/** 增强档位图请求（连点复用同一 Promise，避免重复截图） */
let enhancedShots: Promise<[HTMLCanvasElement, HTMLCanvasElement] | null> | null = null
let enhancedShotsTarget: 'light' | 'dark' | null = null

/** 收尾增强档覆盖层：销毁水面、复位位图请求（与 burst 收尾同步调用） */
function teardownEnhanced(): void {
  burstActive = false
  enhancedOverlay?.destroy()
  enhancedOverlay = null
  enhancedShots = null
  enhancedShotsTarget = null
}

/** 触发增强档覆盖层：点击瞬间同步挂载水面（透明水波高光立即可见），
    再异步取位图升级为真折射。揭示边界由标准圆盘动画驱动。 */
async function startEnhancedOverlay(
  x: number,
  y: number,
  target: 'light' | 'dark',
  s0: number,
  discMaxR: number,
): Promise<void> {
  const root = overlayRootEl
  if (!root) return
  // 1) 立即挂载（不依赖位图）：透明水波高光从首帧可见；WebGL 不可用则保持纯圆盘
  if (!enhancedOverlay) {
    enhancedOverlay = mountCanvasRipple(root, window.innerWidth, window.innerHeight)
    if (!enhancedOverlay) {
      console.warn('[ThemeRipple] 增强档水面初始化失败（WebGL/着色器不可用），保持纯圆盘揭示')
      return
    }
  }
  enhancedOverlay.update(x, y, s0, discMaxR)
  // 2) 异步取位图（缓存命中秒回）→ 升级为真折射。位图失败/晚到：保持高光降级，水波仍在
  const curDark = document.documentElement.classList.contains('dark')
  const tgtDark = target === 'dark'
  if (!enhancedShots || enhancedShotsTarget !== target) {
    enhancedShotsTarget = target
    enhancedShots = Promise.all([
      shotTheme(tgtDark, window.innerWidth, window.innerHeight),
      shotTheme(curDark, window.innerWidth, window.innerHeight),
    ]).then(([ns, os]) =>
      ns && os ? ([ns, os] as [HTMLCanvasElement, HTMLCanvasElement]) : null,
    )
  }
  const shots = await enhancedShots
  if (!shots || !burstActive) return // 位图失败 / burst 已收尾：维持当前降级/收尾状态
  enhancedOverlay.setTextures(shots[0], shots[1])
}

export function triggerThemeRipple(x: number, y: number, target: 'light' | 'dark') {
  // 两档都先跑标准圆盘揭示；增强档在 trigger 内再叠加涟漪覆盖层
  globalTrigger?.(x, y, target)
}

// ── 组件 ─────────────────────────────────────────────

interface ThemeRippleProps {
  onImmediateSwitch: (target: 'light' | 'dark') => void
}

/**
 * 深浅色切换动画 —— 「目标主题圆盘」叠放揭示（bilibili 思路：点击点圆孔扩散，孔内新主题、孔外旧页）。
 *
 * 机制：live 页在整个 burst 期间保持初始主题不动；每次点击生成一个「目标主题 clone 圆盘」——
 * 一张目标主题的全页纯图（DOM clone 现渲，套 .dark/.theme-light 让主题变量与 dark: 变体全生效，
 * 无截图无闪烁），只显示在从点击点向外扩的圆内、圆外透明，叠在旧圆盘之上。
 * 于是浅→深再深→浅时：从按钮向外 = 浅（新盘）/ 深（旧盘）/ 浅（live）= 浅深浅，且旧盘不依赖
 * 任何截图，动画照常往下扩，两个圆孔一起向外运动、互不冻结。
 * 全部圆盘播完时 live 原子切到最后一次点击的目标主题（省去每 burst 一张全屏 base clone 层）。
 *
 * 并行涟漪：快速连点不取消旧动画，各自成盘叠放（并发超 CAP 直接丢弃最旧的）。
 * 无涟漪环：环需每帧在全屏 mask 之上更新多层 border 圆，并发多个环会造成卡顿/闪烁，已去掉。
 */
export default function ThemeRipple({ onImmediateSwitch }: ThemeRippleProps) {
  const containerRef = useRef<HTMLDivElement>(null)
  const cbRef = useRef(onImmediateSwitch)
  // 活跃涟漪实例列表：并行共存，新实例 append 在列表尾部、DOM 层叠在旧实例之上
  const activeRef = useRef<RippleInstance[]>([])

  // 同步最新回调到 ref（避免 React 19 render 期间访问 ref 的警告）；
  // 模块级 immediateSwitch 供 teardownAll / maybeFinishBurst 收尾切 live 使用
  useEffect(() => {
    cbRef.current = onImmediateSwitch
    immediateSwitch = cbRef.current
  })

  const trigger = useCallback((x: number, y: number, target: 'light' | 'dark') => {
    const root = containerRef.current
    if (!root) return
    const active = activeRef.current

    // 并发上限 CAP：超限直接丢最旧的（最旧已被新圆盘盖住大半，丢失影响最小）
    while (active.length >= CAP) teardownInstance(active[0], active)

    // 视觉主题 = live DOM 主题（去 base 后 live 在 burst 期间保持初始主题，DOM 恒为 curDark），
    // 已被涟漪揭示为另一主题时以 lastTarget 为准——保证「点深→点浅」等反向连点仍按异色播盘
    const curDark = document.documentElement.classList.contains('dark')
    const curTheme: 'light' | 'dark' = lastTarget ?? (curDark ? 'dark' : 'light')
    const sameTheme = curTheme === target

    // 同色切换：主题无变化、无圆盘可播，直接忽略
    if (sameTheme) return

    isRippling = true
    burstActive = true
    lastTarget = target
    const tgtDark = target === 'dark'
    const maxR = maxDist(x, y) + 80

    const inst: RippleInstance = {
      disc: null,
      stopAnim: () => {},
      tornDown: false,
      complete: false,
      animRaf: 0,
    }
    active.push(inst)

    // 异步构建目标主题圆盘：放下一宏任务（克隆整页不可避免阻塞几十 ms）
    const s0 = performance.now()

    // 增强档：在标准圆盘之上叠加 CanvasUI 式涟漪覆盖层（最上层真折射）。
    // 圆盘揭示边界由本圆盘动画驱动（maxR + easeOutCubic），覆盖层按同一半径混合折射。
    if (loadLocalPrefs().themeAnim === 'enhanced') {
      void startEnhancedOverlay(x, y, target, s0, maxR)
    }
    inst.buildTimer = window.setTimeout(() => {
      inst.buildTimer = undefined
      if (inst.tornDown) return
      const disc = buildThemeLayer(tgtDark, root)
      if (!disc) {
        // clone 失败兜底：移除本实例，走统一收尾（active 空则 immediateSwitch 直切主题）
        document.documentElement.classList.remove('theme-anim')
        teardownInstance(inst, active)
        return
      }
      inst.stopAnim()
      inst.disc = disc
      applyDiscMask(disc, x, y, 0)
      // 摘掉可能残留的 theme-anim（普通切换 320ms 内又点了涟漪才会残留）
      document.documentElement.classList.remove('theme-anim')
      const loop = (now: number) => {
        if (inst.tornDown) return
        const p = Math.min((now - s0) / REVEAL_DURATION, 1)
        applyDiscMask(disc, x, y, easeOutCubic(p) * maxR)
        if (p < 1) inst.animRaf = requestAnimationFrame(loop)
        else {
          inst.complete = true
          maybeFinishBurst(active)
        }
      }
      inst.animRaf = requestAnimationFrame(loop)
      inst.stopAnim = () => cancelAnimationFrame(inst.animRaf)
    }, 0)
  }, [])

  useEffect(() => {
    globalTrigger = trigger
    overlayRootEl = containerRef.current
    const active = activeRef.current
    // 预热主题位图（缓存）：让增强档首次切换也能秒接水面折射。
    // 路由变化后缓存被 App 的 ShotCacheGuard 清空，新页面首次增强切换会先走圆盘、位图就绪再叠加
    const prewarm = window.setTimeout(() => {
      const dark = document.documentElement.classList.contains('dark')
      void shotTheme(!dark, window.innerWidth, window.innerHeight)
      void shotTheme(dark, window.innerWidth, window.innerHeight)
    }, 800)
    return () => {
      window.clearTimeout(prewarm)
      globalTrigger = null
      overlayRootEl = null
      teardownEnhanced()
      // 卸载：清掉所有未播完的涟漪
      for (const inst of active) {
        inst.tornDown = true
        inst.disc?.remove()
      }
      active.length = 0
      immediateSwitch = null
      lastTarget = null
      isRippling = false
    }
  }, [trigger])

  return <div ref={containerRef} aria-hidden="true" />
}
