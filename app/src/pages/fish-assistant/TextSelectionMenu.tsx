/**
 * 全局划选菜单：雅思模式下选中文字后弹出浮动操作栏。
 * - 保存到词汇闪卡复习列表
 * - 高亮选中文字
 *
 * 挂载在雅思功能子页面容器上，监听 document 级 mouseup 事件。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { BookOpen, Highlighter } from 'lucide-react'
import { uid } from '@/lib/utils'
import { notify } from '@/lib/toast'
import { useVocabStore } from '@/store/useVocabStore'
import { useIELTSStore } from '@/store/useIELTSStore'

interface SelectedText {
  text: string
  rect: DOMRect
}

interface TextSelectionMenuProps {
  /** 仅在雅思模式激活时启用 */
  enabled: boolean
}

export default function TextSelectionMenu({ enabled }: TextSelectionMenuProps) {
  const [selection, setSelection] = useState<SelectedText | null>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const addVocabItems = useVocabStore((s) => s.addVocabItems)
  const addHighlight = useIELTSStore((s) => s.addHighlight)

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }, [])

  // 监听鼠标松开：检测是否有文本选中
  useEffect(() => {
    if (!enabled) return

    const handleMouseUp = () => {
      clearHideTimer()
      // 延迟一帧确保 selection 已稳定
      requestAnimationFrame(() => {
        const sel = window.getSelection()
        const text = sel?.toString().trim() ?? ''
        if (text.length > 0 && text.length < 200) {
          const range = sel?.getRangeAt(0)
          const rect = range?.getBoundingClientRect()
          if (rect && rect.width > 0) {
            setSelection({ text, rect })
            return
          }
        }
        // 无选中或选中过长 → 关闭菜单
        setSelection(null)
      })
    }

    document.addEventListener('mouseup', handleMouseUp)
    return () => document.removeEventListener('mouseup', handleMouseUp)
  }, [enabled, clearHideTimer])

  // ESC 关闭
  useEffect(() => {
    if (!enabled || !selection) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelection(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [enabled, selection])

  // 点击菜单外部关闭
  useEffect(() => {
    if (!enabled || !selection) return
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setSelection(null)
      }
    }
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', handleClick)
    }, 0)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('mousedown', handleClick)
    }
  }, [enabled, selection])

  // 清理定时器
  useEffect(() => () => clearHideTimer(), [clearHideTimer])

  /** 保存到词汇闪卡 */
  const handleSaveVocab = useCallback(() => {
    if (!selection) return
    const text = selection.text
    const item = {
      id: uid('vocab'),
      word: text,
      phonetic: '',
      meaning: '',
      exampleSentence: text,
      tag: 'IELTS',
      starred: false,
      mastery: 0,
      nextReview: new Date().toISOString(),
      difficulty: 'medium' as const,
      createdAt: new Date().toISOString(),
    }
    addVocabItems([item])
    notify.success(`已保存 "${text}" 到词汇闪卡`)
    setSelection(null)
    window.getSelection()?.removeAllRanges()
  }, [selection, addVocabItems])

  /** 高亮选中文字 */
  const handleHighlight = useCallback(() => {
    if (!selection) return
    addHighlight(selection.text)
    notify.success('已高亮选中文字')
    setSelection(null)
    window.getSelection()?.removeAllRanges()
  }, [selection, addHighlight])

  if (!enabled || !selection) return null

  // 定位：选区上方居中；超出视口时翻转到下方
  const menuW = 220
  const menuH = 40
  const gap = 8
  let top = selection.rect.top - menuH - gap
  let left = selection.rect.left + selection.rect.width / 2 - menuW / 2
  // 上方放不下 → 翻转到下方
  if (top < gap) top = selection.rect.bottom + gap
  // 左右钳制
  left = Math.max(gap, Math.min(left, window.innerWidth - menuW - gap))

  return (
    <AnimatePresence>
      <motion.div
        ref={menuRef}
        initial={{ opacity: 0, y: 6, scale: 0.95 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 6, scale: 0.95 }}
        transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
        style={{ position: 'fixed', top, left, zIndex: 200 }}
        className="flex items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1.5 shadow-lg"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button
          onClick={() => void handleSaveVocab()}
          title="保存到词汇闪卡复习列表"
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm font-medium text-ink-700 transition-colors hover:bg-brand-50 hover:text-brand-600"
        >
          <BookOpen size={13} />
          保存词汇
        </button>
        <div className="mx-0.5 h-4 w-px bg-line" />
        <button
          onClick={() => void handleHighlight()}
          title="高亮选中文字"
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm font-medium text-ink-700 transition-colors hover:bg-amber-soft hover:text-amber"
        >
          <Highlighter size={13} />
          高亮
        </button>
      </motion.div>
    </AnimatePresence>
  )
}
