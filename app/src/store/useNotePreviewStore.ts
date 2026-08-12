/**
 * 便签悬浮预览状态（非持久化，单例浮层 —— 同屏永远只显示一个预览窗）。
 *
 * 计时器协调约定：
 * - show()/hide()/cancelHide()/enter()/leave() 都会递增 seq，使任何挂起的
 *   hideAfter 回调失效，避免旧计时器误杀新预览（如从便签 A 快速滑到 B 时不闪烁）；
 * - enter()/leave() 由浮层自身调用：鼠标滑入浮层取消挂起的关闭，滑出重新计时。
 */
import { create } from 'zustand'

/** hover 显示延迟：鼠标停顿 1s 才出现预览（防快速划过列表误触发） */
export const PREVIEW_SHOW_DELAY = 1000
/** 移出后关闭延迟（给滑入浮层留出窗口） */
export const PREVIEW_HIDE_DELAY = 150

interface NotePreviewState {
  /** 当前预览的便签 id；null 表示关闭 */
  noteId: string | null
  /** 显示位置（鼠标触发为指针坐标；键盘聚焦触发时用 anchorRect） */
  x: number
  y: number
  /** 键盘聚焦触发时用于定位的元素矩形 */
  anchorRect: DOMRect | null
  /** 鼠标是否在预览浮层内（决定移出触发元素后是否关闭） */
  inside: boolean
  show: (noteId: string, opts: { x?: number; y?: number; anchorRect?: DOMRect }) => void
  hide: () => void
  /** 延迟关闭：期间被 show/cancelHide/enter 打断则不关闭 */
  hideAfter: (ms: number) => void
  /** 取消挂起的延迟关闭（鼠标移入新元素/浮层时调用） */
  cancelHide: () => void
  enter: () => void
  leave: () => void
}

let hideTimer: ReturnType<typeof setTimeout> | null = null
let seq = 0

function clearHideTimer() {
  if (hideTimer) {
    clearTimeout(hideTimer)
    hideTimer = null
  }
}

export const useNotePreviewStore = create<NotePreviewState>()((set, get) => ({
  noteId: null,
  x: 0,
  y: 0,
  anchorRect: null,
  inside: false,
  show: (noteId, opts) => {
    seq++
    clearHideTimer()
    set({ noteId, x: opts.x ?? 0, y: opts.y ?? 0, anchorRect: opts.anchorRect ?? null, inside: false })
  },
  hide: () => {
    seq++
    clearHideTimer()
    set({ noteId: null, x: 0, y: 0, anchorRect: null, inside: false })
  },
  hideAfter: (ms) => {
    seq++
    clearHideTimer()
    const mySeq = seq
    hideTimer = setTimeout(() => {
      // seq 未变（期间没有新的 show/hide/cancelHide/enter）且鼠标不在浮层内 → 关闭
      if (seq === mySeq && !get().inside && get().noteId !== null) get().hide()
    }, ms)
  },
  cancelHide: () => {
    seq++
    clearHideTimer()
  },
  enter: () => {
    seq++
    clearHideTimer()
    set({ inside: true })
  },
  leave: () => {
    seq++
    clearHideTimer()
    set({ inside: false })
    get().hideAfter(PREVIEW_HIDE_DELAY)
  },
}))
