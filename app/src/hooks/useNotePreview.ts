/**
 * 便签悬浮预览触发 hook（配合全局单例 NotePreviewLayer 使用）：
 * - 桌面 hover 能力（(hover: hover)）下：pointerenter 延迟 1s 显示（鼠标停顿片刻
 *   才出现，防快速划过列表误触发；移入新元素时先 cancelHide，避免两个便签间滑动时
 *   浮层闪烁）。注意：pointerenter 在鼠标刚越过元素边缘时触发，若直接用它定位，
 *   1s 后鼠标早已移开，预览窗会出现在「进入点」而非鼠标实际位置 —— 因此延迟期间
 *   通过 pointermove 持续追踪元素内鼠标最新坐标，显示时用最新位置；
 * - pointerleave 延迟 150ms 关闭（期间滑入预览浮层则保持）；
 * - 键盘聚焦立即显示（以元素矩形定位）、失焦延迟关闭；
 * - 触屏设备（无 hover 能力）返回空对象，完全不触发。
 *
 * 用法：const preview = useNotePreview(note.id)；把 {...preview} 展开到便签根元素上。
 */
import { useCallback, useEffect, useRef, type FocusEvent, type PointerEvent } from 'react'
import { PREVIEW_HIDE_DELAY, PREVIEW_SHOW_DELAY, useNotePreviewStore } from '@/store/useNotePreviewStore'

/** 桌面 hover 能力检测：触屏平板（鸿蒙壳触屏模式）不启用预览 */
const canHover =
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(hover: hover)').matches

export function useNotePreview(noteId?: string | null) {
  const show = useNotePreviewStore((s) => s.show)
  const hideAfter = useNotePreviewStore((s) => s.hideAfter)
  const cancelHide = useNotePreviewStore((s) => s.cancelHide)
  const enterTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  // 元素内鼠标最新位置：pointerenter 的坐标是进入点（元素边缘），200ms 后已过时，
  // 用 pointermove 持续覆盖，显示时取最新值（预览窗出现在鼠标实际停留处）
  const latestPos = useRef({ x: 0, y: 0 })

  // 卸载时清理挂起的显示计时器
  useEffect(() => () => {
    if (enterTimer.current) clearTimeout(enterTimer.current)
  }, [])

  const onPointerEnter = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (!noteId) return
      cancelHide()
      if (enterTimer.current) clearTimeout(enterTimer.current)
      latestPos.current = { x: e.clientX, y: e.clientY }
      enterTimer.current = setTimeout(() => {
        show(noteId, { x: latestPos.current.x, y: latestPos.current.y })
      }, PREVIEW_SHOW_DELAY)
    },
    [noteId, show, cancelHide],
  )

  // 元素内移动：仅更新坐标 ref（不触状态更新，零开销）
  const onPointerMove = useCallback((e: PointerEvent<HTMLElement>) => {
    latestPos.current = { x: e.clientX, y: e.clientY }
  }, [])

  const onPointerLeave = useCallback(() => {
    if (enterTimer.current) clearTimeout(enterTimer.current)
    hideAfter(PREVIEW_HIDE_DELAY)
  }, [hideAfter])

  const onFocus = useCallback(
    (e: FocusEvent<HTMLElement>) => {
      if (!noteId) return
      if (enterTimer.current) clearTimeout(enterTimer.current)
      show(noteId, { anchorRect: e.currentTarget.getBoundingClientRect() })
    },
    [noteId, show],
  )

  const onBlur = useCallback(() => {
    hideAfter(PREVIEW_HIDE_DELAY)
  }, [hideAfter])

  if (!canHover) return {}
  return { onPointerEnter, onPointerMove, onPointerLeave, onFocus, onBlur }
}
