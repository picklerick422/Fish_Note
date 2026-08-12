/**
 * 增强档的 CanvasUI 式涟漪覆盖层（重建于标准圆盘之上，替代旧的截图共享水面架构）。
 *
 * 职责分离：
 * - 主题揭示：由标准圆盘动画完成（ThemeRipple 的 buildThemeLayer + 圆孔 mask），本模块不碰。
 * - 本模块：在最高 z 层叠一张全屏 WebGL 水面。位图未就绪前以「透明水波高光/暗影」降级渲染
 *   （CanvasUI Ripple 的 uHasContent<0.5 分支）——水波从点击瞬间即可见，不依赖截图时机；
 *   位图就绪后通过 setTextures 升级为真折射：对旧/新主题位图按「标准圆盘当前半径 + 液体摆动」
 *   混合，叠加波包折射（坐标偏移、RGB 色散、波峰 glint / 波谷 shade、指数衰减）。
 *
 * 揭示边界由外部传入的圆盘半径驱动（getReveal），故圆孔边界变成随角度摆动、随 age 衰减的
 * 液体水线——即「圆孔 → 涟漪」的替换点。WebGL 不可用时 mount 返回 null，调用方保持纯圆盘
 * 揭示（增强档自动退化为标准档外观，主题切换不受影响）。
 */
import { createRippleWater, RIPPLE_DURATION, type RippleWaterHandle } from './rippleWater'
import { shotResolution } from './themeShot'

/** 水面 canvas 层 z 值：必须盖过圆盘层（FREEZE_LAYER_Z = 2147483646） */
const WATER_Z = 2147483647
/** 揭示总时长 = 涟漪总时长（与标准圆盘动画一致，二者同时播完） */
const DUR = RIPPLE_DURATION

function easeOutCubic(p: number): number {
  return p >= 1 ? 1 : 1 - Math.pow(1 - p, 3)
}

/** 占位位图（透明）：引擎需要非空纹理，位图就绪前画布尺寸对齐真实位图，升级时无需改尺寸 */
function makePlaceholder(w: number, h: number): HTMLCanvasElement {
  const c = document.createElement('canvas')
  c.width = w
  c.height = h
  return c
}

export interface CanvasRippleHandle {
  /** 更新揭示目标（连点调用）：点击点、动画起点、该圆盘的最大半径（CSS px） */
  update(x: number, y: number, s0: number, discMaxR: number): void
  /** 位图就绪：升级为真折射（内部自动 setHasContent(true)） */
  setTextures(newShot: HTMLCanvasElement, oldShot: HTMLCanvasElement): void
  /** 销毁：摘画布、释放引擎（与 burst 收尾同步调用） */
  destroy(): void
}

/**
 * 挂载增强档涟漪覆盖层。同步执行，立即可见水波（位图未就绪时降级为透明水波高光）。
 * 位图就绪后调用 handle.setTextures() 升级为真折射。WebGL 不可用返回 null。
 */
export function mountCanvasRipple(root: HTMLElement, viewW: number, viewH: number): CanvasRippleHandle | null {
  let engine: RippleWaterHandle | null = null
  let canvas: HTMLCanvasElement | null = null
  let destroyed = false

  // 外部揭示状态：每次 update 更新；getReveal 每帧被引擎读取，计算当前圆盘半径
  let curX = 0
  let curY = 0
  let curS0 = 0
  let curMaxR = 0
  let active = false

  const getReveal = (): { x: number; y: number; r: number; age: number } | null => {
    if (!active) return null
    const elapsed = performance.now() - curS0
    return {
      x: curX,
      y: curY,
      r: easeOutCubic(elapsed / DUR) * curMaxR,
      age: elapsed / 1000,
    }
  }

  const { w, h } = shotResolution(viewW, viewH)
  canvas = document.createElement('canvas')
  canvas.dataset.themeInk = '1'
  Object.assign(canvas.style, {
    position: 'fixed',
    inset: '0',
    width: '100%',
    height: '100%',
    zIndex: String(WATER_Z),
    pointerEvents: 'none',
  })
  engine = createRippleWater({
    canvas,
    themeNew: makePlaceholder(w, h),
    themeOld: makePlaceholder(w, h),
    viewW,
    viewH,
    maxR: Math.hypot(viewW, viewH),
    getReveal,
    hasContent: false, // 位图就绪前：透明水波高光降级，水波立刻可见
  })
  if (!engine) {
    canvas.remove()
    return null
  }
  root.appendChild(canvas)

  return {
    update(x, y, s0, discMaxR) {
      if (destroyed) return
      curX = x
      curY = y
      curS0 = s0
      curMaxR = discMaxR
      active = true
      // 涟漪从「揭示当前 age」起步：位图晚到导致覆盖层中途挂载时，水波与圆盘边界对齐
      const ageSec = Math.max(0, (performance.now() - s0) / 1000)
      engine?.addRipple(x, y, ageSec)
    },
    setTextures(newShot, oldShot) {
      if (destroyed || !engine) return
      engine.setThemes(newShot, oldShot)
      engine.setHasContent(true)
    },
    destroy() {
      if (destroyed) return
      destroyed = true
      engine?.finish()
      engine = null
      canvas?.remove()
      canvas = null
    },
  }
}
