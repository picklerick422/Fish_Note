import { useMemo } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import { ArrowRight, ExternalLink, MoreHorizontal, Pin, PinOff, Trash2 } from 'lucide-react'
import EmptyState from '@/components/shared/EmptyState'
import AutoLink from '@/components/shared/AutoLink'
import Tag from '@/components/shared/Tag'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { useNotePreview } from '@/hooks/useNotePreview'
import { relTime, wordCount } from '@/lib/date'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useNotesStore } from '@/store/useNotesStore'
import type { Note } from '@/types'

interface RecentRowProps {
  note: Note
  index: number
  onOpen: (id: string) => void
  onTogglePin: (id: string) => void
  onDelete: (id: string) => void
}

/** 首页最近便签单行：悬浮预览内容 + 置顶/更多操作 */
function RecentRow({ note, index, onOpen, onTogglePin, onDelete }: RecentRowProps) {
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(note.id)
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <motion.div
          {...preview}
          layout="position"
          initial={{ x: -10, opacity: 0 }}
          animate={{ x: 0, opacity: 1 }}
          transition={{ delay: 0.4 + index * 0.07, duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
          onClick={() => onOpen(note.id)}
          className="group relative flex h-14 cursor-pointer items-center gap-3 rounded-md px-2 transition-colors duration-150 hover:bg-subtle"
        >
          {note.pinned && (
            <span className="absolute inset-x-2 top-0 h-[2px] rounded-full bg-amber" title="已置顶" />
          )}
          <Tag type={note.kind} />
          <div className="min-w-0 flex-1 transition-transform duration-150 group-hover:translate-x-0.5">
            <div className="truncate text-md font-medium leading-5 text-ink-900">
              <AutoLink text={note.title} />
            </div>
            <div className="mt-0.5 text-sm leading-4 text-ink-400">
              {relTime(note.updatedAt)} · {wordCount(note.contentMarkdown)} 字
            </div>
          </div>
          <div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-150 group-hover:opacity-100 focus-within:opacity-100">
            <button
              type="button"
              aria-label="置顶"
              onClick={(e) => {
                e.stopPropagation()
                onTogglePin(note.id)
              }}
              className={cn(
                'flex h-7 w-7 items-center justify-center rounded-sm transition-colors hover:bg-line',
                note.pinned ? 'text-amber' : 'text-ink-400',
              )}
            >
              <Pin size={14} fill={note.pinned ? 'currentColor' : 'none'} />
            </button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="更多"
                  onClick={(e) => e.stopPropagation()}
                  className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-400 transition-colors hover:bg-line"
                >
                  <MoreHorizontal size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
                <DropdownMenuItem className="gap-2 text-body" onClick={() => { onOpen(note.id) }}>
                  <ExternalLink size={14} />
                  打开
                </DropdownMenuItem>
                <DropdownMenuItem className="gap-2 text-body" onClick={() => onTogglePin(note.id)}>
                  {note.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                  {note.pinned ? '取消置顶' : '置顶'}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  className="gap-2 text-body"
                  onClick={() => { onDelete(note.id); notify.success('已移入回收站') }}
                >
                  <Trash2 size={14} />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </motion.div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
        <ContextMenuItem className="gap-2 text-body" onClick={() => { onOpen(note.id) }}>
          <ExternalLink size={14} />
          打开
        </ContextMenuItem>
        <ContextMenuItem className="gap-2 text-body" onClick={() => onTogglePin(note.id)}>
          {note.pinned ? <PinOff size={14} /> : <Pin size={14} />}
          {note.pinned ? '取消置顶' : '置顶'}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          className="gap-2 text-body"
          onClick={() => { onDelete(note.id); notify.success('已移入回收站') }}
        >
          <Trash2 size={14} />
          删除
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

/** R3 右 · 最近便签卡：5 行列表 + 置顶 + 空态 */
export default function RecentNotes() {
  const navigate = useNavigate()
  const notes = useNotesStore((s) => s.notes)
  const togglePin = useNotesStore((s) => s.togglePin)
  const deleteNote = useNotesStore((s) => s.deleteNote)

  const recent = useMemo(
    () =>
      notes
        .filter((n) => !n.deletedAt)
        .sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
          return b.updatedAt.localeCompare(a.updatedAt)
        })
        .slice(0, 3),
    [notes],
  )

  return (
    <motion.section
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: 0.4, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="col-span-12 flex flex-col rounded-xl border border-line bg-surface p-6 shadow-card xl:col-span-5"
    >
      <div className="flex shrink-0 items-center justify-between">
        <h3 className="text-xl font-semibold leading-6 text-ink-900">最近便签</h3>
        <button
          type="button"
          onClick={() => navigate('/notes')}
          className="flex items-center gap-1 text-body text-ink-400 transition-colors hover:text-brand-600"
        >
          查看全部
          <ArrowRight size={14} />
        </button>
      </div>

      {recent.length === 0 ? (
        <EmptyState
          image="./empty-notes.svg"
          imageWidth={150}
          title="还没有便签"
          description="写下第一条，小鱼帮你记住"
          action={
            <Button
              className="h-9 rounded-sm"
              onClick={() => {
                document.getElementById('quick-capture')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
                setTimeout(() => document.getElementById('quick-capture-input')?.focus(), 450)
              }}
            >
              写下第一条 →
            </Button>
          }
        />
      ) : (
        <div className="mt-3 flex flex-col gap-1">
          {recent.map((note, i) => (
            <RecentRow
              key={note.id}
              note={note}
              index={i}
              onOpen={(id) => navigate(`/notes?open=${id}`)}
              onTogglePin={(id) => togglePin(id)}
              onDelete={(id) => {
                deleteNote(id)
                notify.success('已移入回收站')
              }}
            />
          ))}
        </div>
      )}
    </motion.section>
  )
}
