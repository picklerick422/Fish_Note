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
      if (ref.current && !ref.current.contains(e.target as Node)) cb.current()
    }
    document.addEventListener('click', handler)
    return () => document.removeEventListener('click', handler)
  }, [ref])
}
