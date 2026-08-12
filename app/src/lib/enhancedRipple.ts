/**
 * 增强档深浅色切换动画 —— 真实液体水波（与标准档圆盘叠放完全独立的实现）。
 *
 * 结构（自下而上）：
 * 1. live 页（旧主题，真实 DOM，动画期间不变）；
 * 2. 目标主题 DOM clone 圆盘 + 圆孔 mask：仅作位图就绪前的占位揭示（线性扩散，
 *    与水面波前同速；涟漪加入共享水面后由 onFrame 摘除）；
 * 3. 共享水面 canvas（z 最高，唯一一个）：分析式波包引擎（rippleWater），所有涟漪
 *    在同一个 shader 里累加波包梯度（CanvasUI 同款）——多涟漪波纹叠加可见 = 并行。
 *    揭示 = 各涟漪揭示圆取并集（任一涟漪扫过即揭示，旧主题权重取 min），波包扫过处主题从旧变新。
 *
 * 并发：快速连点把涟漪逐个加入共享水面（CAP=MAX_RIPPLES=8），全部播完才切最后一次
 * 点击的目标主题（共享位图的 themeNew）；位图/WebGL 失败降级为纯 DOM 圆盘揭示；
 * reduced-motion 直切。
 */
import { createRippleWater, RIPPLE_DURATION, RIPPLE_PARAMS } from './rippleWater'
import type { RippleWaterHandle } from './rippleWater'
import { resetCloneMotionState, shotTheme } from './themeShot'

/** 并发上限 = 水面涟漪槽数（同时存在的水波数） */
const CAP = RIPPLE_PARAMS.MAX_RIPPLES
const FREEZE_LAYER_Z = 2147483646 // clone 揭示层（孔内新主题）
const WATER_Z = 2147483647 // 水面 canvas（最高层，覆盖所有组件，pointer-events 穿透）
/** clone 层内被剔除的动画层（防止把先前动画克隆进新层形成嵌套） */
const STRIP_SEL = '[data-theme-ring],[data-theme-disc],[data-theme-freeze],[data-theme-ink]'
/** clone/位图失败直切时用的短过渡 */
const FALLBACK_TRANSITION = 200

/** 统一全屏最大半径（视口对角线）：所有涟漪的揭示/波纹都扩散到它，保证 2s 内覆盖全屏 */
const globalMaxR = (): number => Math.hypot(window.innerWidth, window.innerHeight)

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
    // 重置 framer-motion 动画中间态（圆盘是「目标主题完整页」：切换按钮图标等正在
    // 入场的元素在 clone 中被冻结成 opacity≈0，孔内会「消失」，重置为完成态）
    resetCloneMotionState(bodyClone)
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
/** 单个涟漪的运行时状态：独立占位圆盘 + 加入共享水面后由 wave 渲染 */
interface WaveInstance {
  /** 点击点（视口 CSS 坐标） */
  x: number
  y: number
  /** 创建时的主题：live 初始主题 / 点击目标主题 */
  curDark: boolean
  tgtDark: boolean
  /** 点击时间戳（占位动画与涟漪 age 的公共起点） */
  s0: number
  /** 目标主题圆盘层（clone）；同色路径为 null */
  disc: HTMLElement | null
  /** 占位 domLoop 的 raf */
  animRaf: number
  /** 在共享水面中的涟漪槽位（joined 后有效） */
  slot: number
  /** 已加入共享水面（由 wave 渲染揭示，替代 DOM 圆盘） */
  joined: boolean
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

// ── 共享水面（模块级单例）：所有涟漪共用一个全屏 canvas 叠加渲染 = 并行 ──
let sharedCanvas: HTMLCanvasElement | null = null
let sharedWave: RippleWaterHandle | null = null
/** 共享水面当前 themeNew 对应的主题（涟漪目标变化时 setThemes 更新） */
let sharedTargetDark: boolean | null = null

/** 涟漪加入共享水面：无 wave 则创建；目标主题变化则更新位图；返回是否成功加入 */
function joinWave(inst: WaveInstance, newShot: HTMLCanvasElement, oldShot: HTMLCanvasElement): boolean {
  const root = rootEl
  if (!root) return false
  if (!sharedWave) {
    sharedCanvas = makeWaterCanvas()
    root.appendChild(sharedCanvas)
    sharedWave = createRippleWater({
      canvas: sharedCanvas,
      themeNew: newShot,
      themeOld: oldShot,
      viewW: window.innerWidth,
      viewH: window.innerHeight,
      maxR: globalMaxR(),
      onFrame: onWaveFrame,
    })
    sharedTargetDark = inst.tgtDark
    if (!sharedWave) {
      // WebGL 不可用：摘画布，调用方走纯 DOM 占位降级
      sharedCanvas.remove()
      sharedCanvas = null
      sharedTargetDark = null
      return false
    }
  } else if (inst.tgtDark !== sharedTargetDark) {
    // 连点反向：目标主题变化，更新共享位图（涟漪加入后按新目标揭示）
    sharedWave.setThemes(newShot, oldShot)
    sharedTargetDark = inst.tgtDark
  }
  // 涟漪的初始 age = 已过时间（位图异步就绪的接续点，与 DOM 占位同半径）
  const ageSec = Math.min((performance.now() - inst.s0) / RIPPLE_DURATION, 1) * (RIPPLE_DURATION / 1000)
  inst.slot = sharedWave.addRipple(inst.x, inst.y, ageSec, () => instDone(inst))
  inst.joined = inst.slot >= 0
  return inst.joined
}

/** 共享水面每帧渲染后：摘除已加入涟漪的 DOM 占位圆盘（wave 已接管其揭示） */
function onWaveFrame(): void {
  for (const it of activeList) {
    if (it.joined && it.disc) {
      it.disc.remove()
      it.disc = null
    }
  }
}

/**
 * 收尾：切 live 页为最终主题（原子收尾——此时仍被水面盖住，摘层瞬间露出的即最终
 * 主题画面，无中间帧、无闪回），摘全部占位圆盘，清共享水面。
 */
function finalizeWater(): void {
  const t = lastTarget
  lastTarget = null
  if (t) immediateCb?.(t)
  for (const it of activeList) {
    it.disc?.remove()
    it.disc = null
    it.tornDown = true
  }
  activeList.length = 0
  if (sharedWave) {
    sharedWave.finish()
    sharedWave = null
  }
  if (sharedCanvas) {
    sharedCanvas.remove()
    sharedCanvas = null
  }
  sharedTargetDark = null
}

/** 全部涟漪播完：切最终主题、清掉水面与占位圆盘、复位状态 */
function maybeFinishAll(): void {
  // 涟漪逐个播完移除，最后一个是空列表——同样需要收尾（切主题 + 清水面）
  if (activeList.length === 0 || activeList.every((it) => it.complete || it.tornDown)) {
    finalizeWater()
    rippleCb?.(false)
  }
}

/** 单个涟漪播完（wave 涟漪完成 或 占位动画播完） */
function instDone(inst: WaveInstance): void {
  if (inst.tornDown || inst.complete) return
  inst.complete = true
  // 先摘掉本涟漪的占位圆盘，再移出列表：finalizeWater 只清「列表中剩余实例」的层，
  // 若此处不清理，DOM 降级路径（截图失败 / WebGL 不可用 / 槽满）会残留一张全屏目标主题层
  inst.disc?.remove()
  inst.disc = null
  const i = activeList.indexOf(inst)
  if (i >= 0) activeList.splice(i, 1)
  maybeFinishAll()
}

/** 销毁单个涟漪（并发超限丢弃 / 卸载）。销毁后若剩余都播完 → 整体收尾 */
function teardownInstance(inst: WaveInstance): void {
  if (inst.tornDown) return
  inst.tornDown = true
  cancelAnimationFrame(inst.animRaf)
  inst.disc?.remove()
  inst.disc = null
  if (inst.joined && sharedWave) sharedWave.removeRipple(inst.slot)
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
  // 预热主题位图缓存：挂载空闲后把「当前主题 + 反主题」各截一张。首次切换若位图未就绪
  // 只能走 DOM 圆盘降级（无水波）；预热后首次切换也秒接水面水波。路由变化由
  // App 的 ShotCacheGuard 清缓存，避免跨页复用旧页截图。
  window.setTimeout(() => {
    const dark = document.documentElement.classList.contains('dark')
    shotTheme(!dark, window.innerWidth, window.innerHeight)
    shotTheme(dark, window.innerWidth, window.innerHeight)
  }, 800)
}

/** 卸载：销毁所有活跃涟漪与共享水面（ThemeRipple 组件卸载时调用） */
export function unmountEnhancedRipple(): void {
  for (const it of [...activeList]) teardownInstance(it)
  if (sharedWave) {
    sharedWave.finish()
    sharedWave = null
  }
  if (sharedCanvas) {
    sharedCanvas.remove()
    sharedCanvas = null
  }
  sharedTargetDark = null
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

  // 并发上限 CAP（= 水面涟漪槽数）：超限丢最旧
  while (activeList.length >= CAP) teardownInstance(activeList[0])

  const inst: WaveInstance = {
    x,
    y,
    curDark,
    tgtDark,
    s0: performance.now(),
    disc: null,
    animRaf: 0,
    slot: -1,
    joined: false,
    complete: false,
    tornDown: false,
  }
  activeList.push(inst)

  if (same) {
    // 同色切换：无主题变化、无圆盘，只播水面涟漪（单张当前主题位图）
    ;(async () => {
      const shot = await shotTheme(curDark, window.innerWidth, window.innerHeight)
      if (inst.tornDown || inst.complete) return
      if (!shot) {
        instDone(inst) // 位图失败：同色无动画可播，直接收尾
        return
      }
      if (!joinWave(inst, shot, shot)) {
        // 水面不可用（WebGL 失败/槽满）：同色无占位圆盘可播，直接收尾。
        // 若忽略返回值，实例会滞留在 activeList 永远不播完，阻塞整体收尾 → 水面残留
        instDone(inst)
      }
    })().catch(() => instDone(inst))
    return
  }

  // 不同色：构建目标主题 clone 圆盘（孔内新主题），失败直切
  const disc = buildThemeLayer(tgtDark, root)
  if (!disc) {
    fallbackSwitch(cb, target)
    lastTarget = null
    // 走统一收尾判定（不再提前置 rippleCb(false)）：若有其他涟漪仍在播，保持 isRippling
    inst.tornDown = true
    const i = activeList.indexOf(inst)
    if (i >= 0) activeList.splice(i, 1)
    maybeFinishAll()
    return
  }
  applyDiscMask(disc, x, y, 0)
  inst.disc = disc

  // DOM 圆盘占位动画：位图就绪前 / 共享水面不可用时驱动孔缘扩散。
  // 线性曲线（globalMaxR * p）与水面波前同速，涟漪加入共享水面时无半径跳变。
  const domLoop = (now: number) => {
    if (inst.tornDown || inst.complete) return
    const p = Math.min((now - inst.s0) / RIPPLE_DURATION, 1)
    applyDiscMask(disc, x, y, globalMaxR() * p)
    if (p < 1) inst.animRaf = requestAnimationFrame(domLoop)
    else instDone(inst) // 占位播完（位图始终未就绪的降级路径）
  }
  inst.animRaf = requestAnimationFrame(domLoop)

  // 后台截图（缓存命中秒回）→ 就绪后涟漪加入共享水面，从当前进度接续
  ;(async () => {
    const [oldShot, newShot] = await Promise.all([
      shotTheme(curDark, window.innerWidth, window.innerHeight),
      shotTheme(tgtDark, window.innerWidth, window.innerHeight),
    ])
    if (inst.tornDown || inst.complete) return
    if (!oldShot || !newShot) return // 截图失败：保持纯 DOM 圆盘动画到播完
    cancelAnimationFrame(inst.animRaf)
    if (!joinWave(inst, newShot, oldShot)) {
      // 共享水面不可用（WebGL 失败）：恢复 DOM 占位动画
      inst.animRaf = requestAnimationFrame(domLoop)
    }
  })().catch(() => {
    /* 截图异常：保持 DOM 圆盘动画 */
  })
}
