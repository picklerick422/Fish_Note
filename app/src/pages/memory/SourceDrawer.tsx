import { useEffect } from 'react'
import { createPortal } from 'react-dom'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { format } from 'date-fns'
import { ExternalLink, X } from 'lucide-react'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import Tag from '@/components/shared/Tag'
import { Button } from '@/components/ui/button'
import { useNoteById } from '@/store/useNotesStore'
import { useFocusTrap } from '@/hooks/useFocusTrap'
import { wordCount } from '@/lib/date'
import { MOTION_EASE } from '@/lib/motion'

interface SourceDrawerProps {
  /** 打开中的便签 id；null = 关闭 */
  noteId: string | null
  onClose: () => void
}

/** 引用溯源 Drawer：右侧滑出 420px，展示便签完整渲染内容（design.md §7 弹层） */
export default function SourceDrawer({ noteId, onClose }: SourceDrawerProps) {
  const navigate = useNavigate()
  const note = useNoteById(noteId ?? undefined)
  // 焦点陷阱：Tab 循环不逃逸，关闭后焦点还给触发元素
  const drawerRef = useFocusTrap<HTMLElement>(noteId !== null)

  // Esc 关闭
  useEffect(() => {
    if (!noteId) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [noteId, onClose])

  // 打开时锁定背景滚动，避免遮罩下页面继续滚动
  useEffect(() => {
    if (!noteId) return
    const prev = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = prev }
  }, [noteId])

  return createPortal(
    <AnimatePresence>
      {noteId && (
        <>
          <motion.div
            key="overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18 }}
            onClick={onClose}
            className="fixed inset-0 z-[70]" style={{ background: 'var(--overlay)' }}
          />
          <motion.aside
            key="panel"
            ref={drawerRef}
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ duration: 0.26, ease: MOTION_EASE }}
            className="fixed inset-y-0 right-0 z-[80] flex w-[420px] max-w-[92vw] flex-col border-l border-line bg-surface shadow-pop"
            role="dialog"
            aria-modal="true"
            aria-label="便签溯源"
          >
            {note ? (
              <>
                {/* 头部 */}
                <div className="border-b border-line px-5 pb-4 pt-5">
                  <div className="flex items-center gap-2">
                    <Tag type={note.kind} />
                    <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
                      {format(new Date(note.createdAt), 'yyyy年M月d日')} · {wordCount(note.contentMarkdown)} 字
                    </span>
                    <button
                      type="button"
                      onClick={onClose}
                      aria-label="关闭"
                      className="ml-auto flex h-7 w-7 items-center justify-center rounded-sm text-ink-400 transition-colors duration-150 hover:bg-subtle hover:text-ink-900"
                    >
                      <X size={16} />
                    </button>
                  </div>
                  <h2 className="mt-2.5 text-2xl font-bold leading-[26px] text-ink-900">{note.title}</h2>
                  <Button
                    className="mt-3 h-9 rounded-sm"
                    onClick={() => {
                      onClose()
                      navigate(`/notes?open=${note.id}`)
                    }}
                  >
                    <ExternalLink size={15} />
                    在编辑器中打开
                  </Button>
                </div>
                {/* 完整内容 */}
                <div className="flex-1 overflow-y-auto px-5 py-4">
                  <MarkdownRenderer>{note.contentMarkdown}</MarkdownRenderer>
                  {note.tags.length > 0 && (
                    <div className="mt-4 flex flex-wrap gap-1.5 border-t border-line pt-4">
                      {note.tags.map((t) => (
                        <span
                          key={t}
                          className="inline-flex h-6 items-center rounded-full bg-subtle px-2.5 text-sm font-medium text-ink-500"
                        >
                          #{t}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center">
                <p className="text-md font-medium text-ink-500">该便签已被删除或移动</p>
                <Button variant="outline" className="rounded-sm" onClick={onClose}>
                  关闭
                </Button>
              </div>
            )}
          </motion.aside>
        </>
      )}
    </AnimatePresence>,
    document.body,
  )
}
