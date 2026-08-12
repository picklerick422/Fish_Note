/**
 * 全局单例便签悬浮预览浮层（挂 Layout 根部，fixed 定位）。
 * 窗口一角贴近触发位置（鼠标指针 / 键盘聚焦元素），按锚点所在视口象限选取展开方向，放不下自动翻转；
 * 两阶段定位：先按 50vh 高度上限估算方向，渲染后按实际高度重新对齐（「上方展开」时把窗口底部
 * 贴回锚点上方 —— 否则内容少的弹窗顶部按上限推算会过高，底部与鼠标之间空出大段空白）；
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
  const [pos, setPos] = useState<{ left: number; top: number; width: number; maxH: number; align: 'below' | 'above' } | null>(null)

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

  // 定位：窗口的角贴近触发锚点，按锚点所在视口象限选取展开方向，放不下自动翻转
  useLayoutEffect(() => {
    if (!noteId) {
      setPos(null)
      return
    }
    const vw = window.innerWidth
    const vh = window.innerHeight
    // 锚点：鼠标触发取指针位置；键盘触发取聚焦元素中心
    const ax = anchorRect ? (anchorRect.left + anchorRect.right) / 2 : x
    const ay = anchorRect ? (anchorRect.top + anchorRect.bottom) / 2 : y
    // 尺寸：宽度固定，视口过窄时收缩；高度上限 50vh
    const width = Math.min(PREVIEW_WIDTH, vw - EDGE * 2)
    const maxH = Math.min(vh * 0.5, vh - EDGE * 2)
    // 首选方向：锚点靠左 → 向右展开（窗口左上角贴锚点）；靠右 → 向左（右上角贴锚点）
    // 锚点靠上 → 向下展开（窗口左上/右上角贴锚点）；靠下 → 向上（窗口左下/右下角贴锚点）
    const wantRight = ax < vw / 2
    const wantBelow = ay < vh / 2
    let align: 'below' | 'above' = wantBelow ? 'below' : 'above'
    let left = wantRight ? ax + GAP : ax - GAP - width
    let top = wantBelow ? ay + GAP : ay - GAP - maxH
    // 对应方向放不下 → 翻转到另一侧（align 同步更新，供渲染后按实际高度对齐）
    if (wantRight && left + width > vw - EDGE) left = ax - GAP - width
    if (!wantRight && left < EDGE) left = ax + GAP
    if (wantBelow && top + maxH > vh - EDGE) { top = ay - GAP - maxH; align = 'above' }
    if (!wantBelow && top < EDGE) { top = ay + GAP; align = 'below' }
    // 兜底 clamp：仍超出时贴回视口内（此时尺寸已受 width/maxH 上限约束，不会反向溢出）
    left = Math.min(Math.max(EDGE, left), Math.max(EDGE, vw - EDGE - width))
    top = Math.min(Math.max(EDGE, top), Math.max(EDGE, vh - EDGE - maxH))
    setPos({ left, top, width, maxH, align })
  }, [noteId, x, y, anchorRect])

  // 第二阶段对齐：估算阶段高度按 maxH 上限，内容少的弹窗实际高度远小于它。
  // 「上方展开」时顶部按 maxH 推算会过高，底部与鼠标之间空出空白 —— 渲染后按实际
  // 高度重算 top（底部贴回锚点上方 GAP 处）；「下方展开」顶部贴锚点，无需修正
  useLayoutEffect(() => {
    if (!pos || pos.align !== 'above' || !layerRef.current) return
    const actualH = layerRef.current.offsetHeight
    if (actualH >= pos.maxH) return
    const ay = anchorRect ? (anchorRect.top + anchorRect.bottom) / 2 : y
    const vh = window.innerHeight
    const top = Math.min(Math.max(EDGE, ay - GAP - actualH), Math.max(EDGE, vh - EDGE - actualH))
    if (top !== pos.top) setPos({ ...pos, top })
  }, [pos, anchorRect, y])

  if (!noteId || !note || !pos) return null

  return (
    <div
      ref={layerRef}
      onPointerEnter={enter}
      onPointerLeave={leave}
      className="preview-popover fixed z-[200] animate-in fade-in zoom-in-95 flex flex-col overflow-hidden rounded-lg border border-line-strong bg-surface shadow-pop"
      style={{ left: pos.left, top: pos.top, width: pos.width, maxHeight: pos.maxH }}
    >
      {/* 头部：标题 + 日期·字数（shrink-0：内容区滚动时头部固定） */}
      <div className="flex shrink-0 items-start gap-1.5 border-b border-line px-3 pb-2 pt-2.5">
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
      {/* 内容：完整 Markdown 渲染，超出滚动（flex-1 min-h-0：父层 max-height 约束下
          内容区拿到剩余高度，overflow-y-auto 才真正可滚 —— 之前 auto 高度被父层直接裁切） */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2.5">
        {note.contentMarkdown.trim() ? (
          <div className="min-h-[24px]">{cachedContent}</div>
        ) : (
          <p className="py-1 text-sm leading-[18px] text-ink-400">（无内容）</p>
        )}
      </div>
    </div>
  )
}
