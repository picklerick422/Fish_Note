/**
 * 滑动指示条：一条常驻元素 + left/top/width/height 过渡，替代 framer 的 layoutId 共享布局动画。
 *
 * 为什么换掉 layoutId：framer 的 projection 每个批次都会调用根投影节点的 `updateScroll()`，
 * 也就是读一次 `document.documentElement.scrollTop`——在刚挂载、样式全脏的大页面上，
 * 这一读就是一次整页强制布局（实测记忆页进入时这项自耗 ~43ms，且随页面体量增长）。
 * 指示条每次挂载/切页都会触发若干批次，所以页越大越卡。
 *
 * 这里改成「先排好版、再量一次、用 CSS 过渡移动」：
 *  - 测量放在 requestAnimationFrame 里，跑在首帧绘制之后，不会在入场关键路径上强制布局；
 *  - 切换时布局已稳定，一次 offset 读取很便宜；
 *  - 用 left/top 过渡只影响这条绝对定位的指示条，不牵动兄弟节点。
 *
 * 用法：容器挂 `containerRef` 并保持 `relative`；每一项在激活时加 `data-pill-active`。
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties } from 'react'
import { useReducedMotion } from 'framer-motion'
import { MOTION_EASE_CSS } from '@/lib/motion'

interface SlidingPillOptions {
  /** 过渡时长（ms），默认与既有指示条一致 */
  durationMs?: number
  /** 左右内缩（px）：指示条比目标项窄时用，例如页签下划线 inset-x-2 */
  paddingX?: number
  /**
   * fill（默认）= 铺满目标项（导航选中底色 / 分段控件滑块）；
   * underline = 只取目标项底部 2px 的下划线（设置页子页签）。
   */
  mode?: 'fill' | 'underline'
}

interface PillBox {
  left: number
  top: number
  width: number
  height: number
}

export function useSlidingPill(
  activeKey: string | number | null | undefined,
  { durationMs = 200, paddingX = 0, mode = 'fill' }: SlidingPillOptions = {},
) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const boxRef = useRef<PillBox | null>(null)
  const [box, setBox] = useState<PillBox | null>(null)
  const reduceMotion = useReducedMotion()

  const measure = useCallback(() => {
    const container = containerRef.current
    const active = container?.querySelector<HTMLElement>('[data-pill-active]')
    if (!container || !active) {
      if (boxRef.current) {
        boxRef.current = null
        setBox(null)
      }
      return
    }
    const next: PillBox =
      mode === 'underline'
        ? {
            left: active.offsetLeft + paddingX,
            top: active.offsetTop + active.offsetHeight - 2,
            width: Math.max(active.offsetWidth - paddingX * 2, 2),
            height: 2,
          }
        : {
            left: active.offsetLeft + paddingX,
            top: active.offsetTop,
            width: Math.max(active.offsetWidth - paddingX * 2, 2),
            height: active.offsetHeight,
          }
    const prev = boxRef.current
    if (
      prev &&
      prev.left === next.left &&
      prev.top === next.top &&
      prev.width === next.width &&
      prev.height === next.height
    ) {
      return
    }
    boxRef.current = next
    setBox(next)
  }, [mode, paddingX])

  // 切换后延后一帧测量（此时布局是干净的）；容器尺寸变化（换行/断点切换）时重新测。
  useEffect(() => {
    let raf = requestAnimationFrame(measure)
    const container = containerRef.current
    const ro =
      container && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            cancelAnimationFrame(raf)
            raf = requestAnimationFrame(measure)
          })
        : null
    if (container && ro) ro.observe(container)
    return () => {
      cancelAnimationFrame(raf)
      ro?.disconnect()
    }
  }, [measure, activeKey])

  const transition = reduceMotion
    ? 'none'
    : `left ${durationMs}ms ${MOTION_EASE_CSS}, top ${durationMs}ms ${MOTION_EASE_CSS}, width ${durationMs}ms ${MOTION_EASE_CSS}, height ${durationMs}ms ${MOTION_EASE_CSS}`

  const pillStyle: CSSProperties = box
    ? { left: box.left, top: box.top, width: box.width, height: box.height, opacity: 1, transition }
    : { opacity: 0, transition: 'none' }

  return { containerRef, pillStyle }
}
