/**
 * 全局单例便签悬浮预览浮层（挂 Layout 根部，fixed 定位）。
 * 跟随触发位置（鼠标指针 / 键盘聚焦元素），贴近视口边缘自动翻转防溢出；
 * 头部显示标题 + 相对时间·字数，内容区为完整 Markdown 渲染（max-height 50vh 内部滚动）。
 * 渲染结果按 noteId + updatedAt 缓存复用 —— 同一便签只解析一次，反复 hover 零成本。
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { FileText } from 'lucide-react'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { relTime, wordCount } from '@/lib/date'
import { useNoteById } from '@/store/useNotesStore'
import { useNotePreviewStore } from '@/store/useNotePreviewStore'

/** 预览窗宽度（固定） */
const PREVIEW_WIDTH = 360
/** 与鼠标/元素边缘的间隙 */
const GAP = 12
/** 视口边缘最小留白 */
const EDGE = 8
/** 渲染缓存上限：超过后整体清空重建 */
const CACHE_LIMIT = 100

/** 渲染结果缓存：`noteId:updatedAt` → ReactNode（React 元素不可变，跨渲染复用安全） */
const renderCache = new Map<string, ReactNode>()

export default function NotePreviewLayer() {
  const noteId = useNotePreviewStore((s) => s.noteId)
  const x = useNotePreviewStore((s) => s.x)
  const y = useNotePreviewStore((s) => s.y)
  const anchorRect = useNotePreviewStore((s) => s.anchorRect)
  const enter = useNotePreviewStore((s) => s.enter)
  const leave = useNotePreviewStore((s) => s.leave)
  const hide = useNotePreviewStore((s) => s.hide)
  const note = useNoteById(noteId ?? undefined)
  const layerRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; maxH: number } | null>(null)

  // 目标便签被删除（或不存在）时自动关闭
  useEffect(() => {
    if (noteId && !note) hide()
  }, [noteId, note, hide])

  // 显示期间：页面滚动（预览窗内部滚动除外）、窗口缩放、点击浮层外任一处 → 关闭
  useEffect(() => {
    if (!noteId) return
    const onScroll = (e: Event) => {
      if (e.target instanceof Element && layerRef.current?.contains(e.target)) return
      hide()
    }
    const onResize = () => hide()
    const onPointerDown = (e: PointerEvent) => {
      if (layerRef.current?.contains(e.target as Node)) return
      hide()
    }
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [noteId, hide])

  // 渲染结果缓存（内容变化 → updatedAt 变化 → key 变化自动重建）
  const cachedContent = useMemo(() => {
    if (!note) return null
    const key = `${note.id}:${note.updatedAt}`
    const hit = renderCache.get(key)
    if (hit) return hit
    const el = <MarkdownRenderer>{note.contentMarkdown}</MarkdownRenderer>
    if (renderCache.size >= CACHE_LIMIT) renderCache.clear()
    renderCache.set(key, el)
    return el
  }, [note])

  // 定位：触发位置 + 间隙偏移，贴近视口边缘自动翻转（高度按 50vh 上限估算）
  useLayoutEffect(() => {
    if (!noteId) {
      setPos(null)
      return
    }
    const vw = window.innerWidth
    const vh = window.innerHeight
    const maxH = Math.min(vh * 0.5, vh - EDGE * 2)
    // 鼠标触发：指针右下方；键盘触发：元素右下角
    const baseX = anchorRect ? anchorRect.right + GAP : x + GAP + 4
    const baseY = anchorRect ? anchorRect.bottom + GAP : y + GAP + 8
    let left = baseX
    let top = baseY
    if (left + PREVIEW_WIDTH > vw - EDGE) {
      left = (anchorRect ? anchorRect.left : x) - GAP - 4 - PREVIEW_WIDTH
    }
    if (top + maxH > vh - EDGE) {
      top = (anchorRect ? anchorRect.top : y) - GAP - 8 - maxH
    }
    setPos({ left: Math.max(EDGE, left), top: Math.max(EDGE, top), maxH })
  }, [noteId, x, y, anchorRect])

  if (!noteId || !note || !pos) return null

  return (
    <div
      ref={layerRef}
      onPointerEnter={enter}
      onPointerLeave={leave}
      className="preview-popover fixed z-[200] animate-in fade-in zoom-in-95 overflow-hidden rounded-lg border border-line-strong bg-surface shadow-pop"
      style={{ left: pos.left, top: pos.top, width: PREVIEW_WIDTH, maxHeight: pos.maxH }}
    >
      {/* 头部：标题 + 日期·字数 */}
      <div className="flex items-start gap-1.5 border-b border-line px-3 pb-2 pt-2.5">
        <FileText size={13} className="mt-0.5 shrink-0 text-ink-400" />
        <div className="min-w-0 flex-1">
          <div className="line-clamp-2 text-body font-semibold leading-[18px] text-ink-900">
            {note.title || '（无标题）'}
          </div>
          <div className="mt-0.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
            {relTime(note.updatedAt)} · {wordCount(note.contentMarkdown)} 字
          </div>
        </div>
      </div>
      {/* 内容：完整 Markdown 渲染，超出滚动 */}
      <div className="overflow-y-auto px-3 py-2.5">
        {note.contentMarkdown.trim() ? (
          <div className="min-h-[24px]">{cachedContent}</div>
        ) : (
          <p className="py-1 text-sm leading-[18px] text-ink-400">（无内容）</p>
        )}
      </div>
    </div>
  )
}
