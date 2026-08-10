/**
 * 回收站列表（notes.md §各状态设计）：软删除便签，显示删除时间与原分类 chip，
 * 支持恢复 / 彻底删除（二次确认 Modal）。
 */
import { useState } from 'react'
import { motion } from 'framer-motion'
import { RotateCcw, Trash2 } from 'lucide-react'
import EmptyState from '@/components/shared/EmptyState'
import AutoLink from '@/components/shared/AutoLink'
import Tag from '@/components/shared/Tag'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { relTime } from '@/lib/date'
import { notify } from '@/lib/toast'
import { useNotesStore } from '@/store/useNotesStore'
import { useNotePreview } from '@/hooks/useNotePreview'
import type { Note } from '@/types'
import { plainExcerpt } from './constants'

interface TrashListProps {
  notes: Note[]
}

interface TrashRowProps {
  note: Note
  index: number
  onRestore: (note: Note) => void
  onDestroy: (note: Note) => void
}

/** 回收站单行：悬浮预览内容 + 恢复/彻底删除按钮 */
function TrashRow({ note, index, onRestore, onDestroy }: TrashRowProps) {
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(note.id)
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <motion.div
          {...preview}
          layout="position"
          initial={{ y: 8, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ height: 0, opacity: 0, overflow: 'hidden' }}
          transition={{ delay: index * 0.04, duration: 0.26, ease: [0.16, 1, 0.3, 1] }}
          className="rounded-md border border-line bg-surface p-3"
        >
          <div className="flex items-center gap-1.5">
            <Tag type={note.kind} className="h-5 px-2 text-xs" />
            <span className="text-xs text-ink-300">删除于 {note.deletedAt ? relTime(note.deletedAt) : '—'}</span>
          </div>
          <div className="mt-1.5 truncate text-md font-semibold leading-5 text-ink-500 line-through decoration-ink-300/60">
            <AutoLink text={note.title} />
          </div>
          <div className="mt-1 line-clamp-1 text-sm leading-[18px] text-ink-400">
            {plainExcerpt(note.contentMarkdown, 60)}
          </div>
          <div className="mt-2 flex items-center gap-2">
            <button
              type="button"
              onClick={() => onRestore(note)}
              className="flex h-7 items-center gap-1 rounded-sm px-2 text-sm font-medium text-brand-600 transition-colors hover:bg-brand-50"
            >
              <RotateCcw size={12} />
              恢复
            </button>
            <button
              type="button"
              onClick={() => onDestroy(note)}
              className="flex h-7 items-center gap-1 rounded-sm px-2 text-sm text-red transition-colors hover:bg-red-soft"
            >
              <Trash2 size={12} />
              彻底删除
            </button>
          </div>
        </motion.div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-36 rounded-md">
        <ContextMenuItem
          onClick={() => onRestore(note)}
          className="gap-2 text-body"
        >
          <RotateCcw size={14} />
          恢复
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          variant="destructive"
          onClick={() => onDestroy(note)}
          className="gap-2 text-body"
        >
          <Trash2 size={14} />
          彻底删除
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

export default function TrashList({ notes }: TrashListProps) {
  const restoreNote = useNotesStore((s) => s.restoreNote)
  const destroyNote = useNotesStore((s) => s.destroyNote)
  const [pendingDestroy, setPendingDestroy] = useState<Note | null>(null)

  if (notes.length === 0) {
    return (
      <EmptyState
        image="./empty-notes.svg"
        imageWidth={160}
        title="回收站是空的"
        description="删除的便签会在这里保留 30 天"
        className="py-16"
      />
    )
  }

  return (
    <div className="flex flex-col gap-2 p-3">
      {notes.map((note, i) => (
        <TrashRow
          key={note.id}
          note={note}
          index={i}
          onRestore={(n) => {
            restoreNote(n.id)
            notify.success(`已恢复「${n.title}」`)
          }}
          onDestroy={(n) => setPendingDestroy(n)}
        />
      ))}

      {/* 彻底删除二次确认 */}
      <AlertDialog open={pendingDestroy !== null} onOpenChange={(open) => !open && setPendingDestroy(null)}>
        <AlertDialogContent className="rounded-xl">
          <AlertDialogHeader>
            <AlertDialogTitle>彻底删除这条便签？</AlertDialogTitle>
            <AlertDialogDescription>
              「{pendingDestroy?.title}」将被永久删除，彻底删除后无法恢复。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-sm">取消</AlertDialogCancel>
            <AlertDialogAction
              className="rounded-sm bg-red text-white hover:bg-red/90"
              onClick={() => {
                if (pendingDestroy) {
                  destroyNote(pendingDestroy.id)
                  notify.success('已彻底删除')
                }
                setPendingDestroy(null)
              }}
            >
              彻底删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
