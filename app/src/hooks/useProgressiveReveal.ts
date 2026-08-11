import { useEffect, useRef, useState } from 'react'

/**
 * 渐进显示（仅首次挂载生效）：
 * 页面首次挂载时只渲染前 initial 个条目，其余条目按 batch 用 rAF 分帧追加，
 * 把大列表的一次性同步渲染摊薄到多帧 —— 首帧快速出图、页面动画不掉帧。
 * 此后 items 引用变化（筛选/搜索/排序/切分类）一律立即返回全量，交互响应不受影响；
 * 条目数 ≤ initial 时完全不触发，行为与直接渲染一致。
 *
 * 仅用于便签墙（瀑布流，无法虚拟化）等少量场景；列表视图请用 useVirtualList。
 * batch 取小值：每次追加都是同步渲染，batch 过大（48）实测单帧阻塞 ~140ms 掉帧 20%。
 */
export function useProgressiveReveal<T>(items: readonly T[], initial = 60, batch = 8): readonly T[] {
  const [count, setCount] = useState(() => Math.min(initial, items.length))
  const startedRef = useRef(false)
  const rafRef = useRef(0)

  useEffect(() => {
    cancelAnimationFrame(rafRef.current)
    if (startedRef.current || items.length <= initial) {
      // 非首次数据变化（或无需渐进）：立即全量
      setCount(items.length)
      return
    }
    startedRef.current = true
    setCount(initial)
    let c = initial
    const step = () => {
      c = Math.min(c + batch, items.length)
      setCount(c)
      if (c < items.length) rafRef.current = requestAnimationFrame(step)
    }
    rafRef.current = requestAnimationFrame(step)
  }, [items, initial, batch])

  // 卸载时取消挂起的追加帧
  useEffect(() => () => cancelAnimationFrame(rafRef.current), [])

  return items.slice(0, count)
}
