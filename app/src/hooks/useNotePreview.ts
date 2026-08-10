/**
 * 便签悬浮预览触发 hook（配合全局单例 NotePreviewLayer 使用）：
 * - 桌面 hover 能力（(hover: hover)）下：pointerenter 延迟 200ms 显示（防快速划过
 *   列表误触发；移入新元素时先 cancelHide，避免两个便签间滑动时浮层闪烁），
 *   pointerleave 延迟 150ms 关闭（期间滑入预览浮层则保持）；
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

  // 卸载时清理挂起的显示计时器
  useEffect(() => () => {
    if (enterTimer.current) clearTimeout(enterTimer.current)
  }, [])

  const onPointerEnter = useCallback(
    (e: PointerEvent<HTMLElement>) => {
      if (!noteId) return
      cancelHide()
      if (enterTimer.current) clearTimeout(enterTimer.current)
      const { clientX, clientY } = e
      enterTimer.current = setTimeout(() => {
        show(noteId, { x: clientX, y: clientY })
      }, PREVIEW_SHOW_DELAY)
    },
    [noteId, show, cancelHide],
  )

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
  return { onPointerEnter, onPointerLeave, onFocus, onBlur }
}
