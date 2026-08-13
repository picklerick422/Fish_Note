import { useState } from 'react'
import { MessageSquarePlus, Pencil, Trash2, X } from 'lucide-react'
import { useBooksStore } from '@/store/useBooksStore'
import { cn } from '@/lib/utils'
import type { WereadHighlight } from '@/types'
import { unixToDate } from './format'

/**
 * 单条划线：原文只读引用 + 本地批注（localNote）。
 * 远端删除 → remoteDeleted 灰显，可一键清理（dismissRemoteDeleted）。
 */
export default function HighlightItem({
  bookId,
  highlight,
}: {
  bookId: string
  highlight: WereadHighlight
}) {
  const updateHighlightNote = useBooksStore((s) => s.updateHighlightNote)
  const dismissRemoteDeleted = useBooksStore((s) => s.dismissRemoteDeleted)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')

  const startEdit = () => {
    setDraft(highlight.localNote ?? '')
    setEditing(true)
  }
  const save = () => {
    updateHighlightNote(bookId, highlight.bookmarkId, draft)
    setEditing(false)
  }

  if (highlight.remoteDeleted) {
    return (
      <div className="flex items-center justify-between rounded-md border border-dashed border-line px-3 py-2 text-sm text-ink-400">
        <span className="truncate">
          <span className="text-ink-300 line-through">「{highlight.markText.slice(0, 40)}」</span>
          <span className="ml-2">已在微信读书删除</span>
        </span>
        <button
          type="button"
          onClick={() => dismissRemoteDeleted(bookId, 'highlight', highlight.bookmarkId)}
          className="ml-2 flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-ink-400 transition-colors hover:bg-subtle hover:text-red"
        >
          <Trash2 size={13} />
          清理
        </button>
      </div>
    )
  }

  return (
    <div className="group">
      {/* 原文引用 */}
      <div className="relative border-l-[3px] border-brand-400 pl-3.5">
        <p className="reading-serif text-md leading-6 text-ink-900">{highlight.markText}</p>
        <div className="mt-1 flex items-center gap-2 text-2xs text-ink-400">
          <span>{unixToDate(highlight.createTime)}</span>
          {highlight.range && <span className="font-mono">{highlight.range}</span>}
        </div>
      </div>

      {/* 本地批注 */}
      {!editing && !highlight.localNote && (
        <button
          type="button"
          onClick={startEdit}
          className="mt-1.5 flex items-center gap-1 rounded-sm px-1.5 py-1 text-sm text-ink-300 transition-colors hover:bg-subtle hover:text-ink-600"
        >
          <MessageSquarePlus size={13} />
          写批注
        </button>
      )}
      {!editing && highlight.localNote && (
        <div className="mt-2 rounded-md bg-subtle px-3 py-2">
          <p className="text-body leading-5 text-ink-700">{highlight.localNote}</p>
          <div className="mt-1 flex items-center gap-1">
            <button
              type="button"
              onClick={startEdit}
              className="flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs text-ink-400 transition-colors hover:bg-surface hover:text-ink-700"
            >
              <Pencil size={11} />
              编辑
            </button>
          </div>
        </div>
      )}
      {editing && (
        <div className="mt-2">
          <textarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="写下你的批注…"
            className="min-h-[60px] w-full resize-none rounded-md border border-line bg-surface px-3 py-2 text-body leading-5 text-ink-700 outline-none transition-colors focus:border-brand-400 focus:ring-[3px] focus:ring-brand-100"
          />
          <div className="mt-1.5 flex items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={() => setEditing(false)}
              className="flex h-6 items-center gap-1 rounded-sm px-2 text-sm text-ink-400 transition-colors hover:bg-subtle"
            >
              <X size={13} />
              取消
            </button>
            <button
              type="button"
              onClick={save}
              className={cn(
                'h-6 rounded-sm px-3 text-sm font-medium text-white transition-colors',
                draft.trim() ? 'bg-brand-500 hover:bg-brand-600' : 'cursor-default bg-ink-300',
              )}
            >
              保存
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
