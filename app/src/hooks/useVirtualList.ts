import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

/**
 * 轻量虚拟列表：只渲染视口 ± overscan 内的行，滚动时按需挂载/卸载，
 * 列表量级（几百上千条）与页面切换/滚动性能脱钩。
 * 行高首次渲染后实测修正（未测行用估算值），滚动区间按 offset 前缀二分定位。
 *
 * 用法：
 *   const { containerRef, start, end, offsets, totalHeight, registerHeight } =
 *     useVirtualList(notes, 128, { overscan: 10, gap: 8, padTop: 12, padBottom: 12 })
 *   <div ref={containerRef} className="min-h-0 flex-1 overflow-y-auto">
 *     <div className="relative w-full" style={{ height: totalHeight }}>
 *       {notes.slice(start, end).map((n, k) => {
 *         const i = start + k
 *         return (
 *           <div key={n.id} className="absolute left-0 right-0"
 *                style={{ top: offsets[i], transition: 'top 0.24s ease' }}
 *                ref={(el) => { if (el) registerHeight(i, el.offsetHeight) }}>
 *             <Row ... />
 *           </div>
 *         )
 *       })}
 *     </div>
 *   </div>
 */
export function useVirtualList<T>(
  items: readonly T[],
  estimateRowHeight: number,
  opts: { overscan?: number; gap?: number; padTop?: number; padBottom?: number } = {},
  /** 变化时重置实测高度与滚动区间（如列表容器条件挂载/卸载的视图切换） */
  resetSignal?: unknown,
) {
  const { overscan = 10, gap = 0, padTop = 0, padBottom = 0 } = opts
  const containerRef = useRef<HTMLDivElement | null>(null)
  // 实测行高（index → 纯行高，不含 gap）；未测行回落估算值
  const [heights, setHeights] = useState<number[]>([])
  const [range, setRange] = useState({ start: 0, end: Math.min(48, items.length) })
  // 事件回调里调用"最新版" updateRange（其引用随 heights/items 变化）
  const updateRangeRef = useRef<() => void>(() => {})

  /** offset 前缀：off[0]=padTop，off[i+1]=off[i]+高_i+gap；总高含尾部 gap 与底部 padding */
  const { offsets, totalHeight } = useMemo(() => {
    const len = items.length
    const off = new Array<number>(len + 1)
    let acc = padTop
    off[0] = acc
    for (let i = 0; i < len; i++) {
      acc += (heights[i] ?? estimateRowHeight) + gap
      off[i + 1] = acc
    }
    return { offsets: off, totalHeight: len ? off[len] - gap + padBottom : padTop + padBottom }
  }, [items, heights, estimateRowHeight, gap, padTop, padBottom])

  const updateRange = useCallback(() => {
    const el = containerRef.current
    const len = items.length
    if (!el || !len) return
    // getBoundingClientRect 强制同步布局：clientHeight 可能返回布局缓存
    // （挂载初期 flex 约束尚未生效时，会等于内容总高导致区间误算为全量）
    const rect = el.getBoundingClientRect()
    const scrollTop = el.scrollTop
    const bottom = scrollTop + rect.height
    // 惰性累计找 start：首个 off[i+1] > scrollTop 的行
    let acc = padTop
    let start = 0
    while (start < len - 1 && acc + (heights[start] ?? estimateRowHeight) <= scrollTop) {
      acc += (heights[start] ?? estimateRowHeight) + gap
      start += 1
    }
    // 从 start 向后找 end（覆盖到视口底部）
    let end = start
    let endAcc = acc
    while (end < len - 1 && endAcc + (heights[end] ?? estimateRowHeight) <= bottom) {
      endAcc += (heights[end] ?? estimateRowHeight) + gap
      end += 1
    }
    end += 1 // 半开区间 [start, end)
    const next = { start: Math.max(0, start - overscan), end: Math.min(len, end + overscan) }
    setRange((prev) => (prev.start === next.start && prev.end === next.end ? prev : next))
  }, [items, heights, estimateRowHeight, gap, padTop, overscan])
  // 每次渲染后同步最新 updateRange（供事件回调调用，避免回调引用随 heights/items 变化）
  useEffect(() => { updateRangeRef.current = updateRange })

  const rafRef = useRef(0)
  /** 行渲染后实测高度（与估算偏差 → 触发区间重算，收敛一次） */
  const registerHeight = useCallback((index: number, height: number) => {
    setHeights((prev) => {
      if (prev[index] === height) return prev
      const next = prev.slice()
      next[index] = height
      return next
    })
    // ref callback 在 commit 布局前执行，此刻读布局会拿到上一帧值 → 延迟到 rAF（布局后）重算
    cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => updateRangeRef.current())
  }, [])

  // 挂载 / items 变化（筛选、删除、排序）/ 重置信号：重置实测高度并重算区间
  useEffect(() => {
    setHeights([])
    updateRangeRef.current()
  }, [items, resetSignal])

  // 滚动（rAF 合并）；scroll 事件不冒泡，用 callback ref 在容器上显式绑定原生监听
  const onScroll = useCallback(() => {
    cancelAnimationFrame(rafRef.current)
    rafRef.current = requestAnimationFrame(() => updateRangeRef.current())
  }, [])
  const scrollRef = useCallback(
    (el: HTMLDivElement | null) => {
      const prev = containerRef.current
      if (prev === el) return
      if (prev) prev.removeEventListener('scroll', onScroll)
      containerRef.current = el
      if (el) el.addEventListener('scroll', onScroll, { passive: true })
    },
    [onScroll],
  )

  // 容器尺寸变化（flex 布局最终确定/视口变化）时重算：
  // 挂载初期 flex 约束尚未生效时容器高度可能被内容撑开——ResizeObserver 在布局稳定后触发
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const ro = new ResizeObserver(() => updateRangeRef.current())
    ro.observe(el)
    return () => ro.disconnect()
  }, [resetSignal])

  // 卸载时清理
  useEffect(() => () => cancelAnimationFrame(rafRef.current), [])

  return { containerRef: scrollRef, start: range.start, end: range.end, offsets, totalHeight, registerHeight }
}
