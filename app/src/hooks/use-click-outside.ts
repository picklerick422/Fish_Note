import { useEffect, useRef, type RefObject } from 'react'

/**
 * 点击目标元素外部时触发回调（popover 等浮层的点外关闭）。
 * 回调用 ref 持有，避免每次渲染重新绑定 document 监听。
 */
export function useClickOutside(ref: RefObject<HTMLElement | null>, onOutside: () => void) {
  const cb = useRef(onOutside)
  // 不在 render 期写 ref（React 并发下 render 必须纯净）；每轮渲染后同步最新回调
  useEffect(() => {
    cb.current = onOutside
  })
  useEffect(() => {
    // 用 click 而非 pointerdown：触发按钮自身的 onClick 在 document 之前执行，
    // 避免「pointerdown 先关、click 又 toggle 重开」的闪烁竞态
    const handler = (e: MouseEvent) => {
      const target = e.target as Node | null
      // 目标节点已被摘掉（点它的同时浮层被关闭 / React 同轮 flush 把它重渲染换掉）：
      // 这在语义上仍是「点浮层内部」，必须放过 —— 否则在弹窗里用自建日历选日期，
      // 选完会把整个编辑弹窗一起关掉（节点消失在 contains 判断里）。
      if (target && !target.isConnected) return
      if (ref.current && target && !ref.current.contains(target)) cb.current()
    }
    document.addEventListener('click', handler)
    return () => document.removeEventListener('click', handler)
  }, [ref])
}
