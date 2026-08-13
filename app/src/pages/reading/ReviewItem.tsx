import { useState } from 'react'
import { AlertTriangle, Pencil, Trash2, X } from 'lucide-react'
import { useBooksStore } from '@/store/useBooksStore'
import { cn } from '@/lib/utils'
import type { WereadReview, WereadReviewKind } from '@/types'
import { starsFromScore, unixToDate } from './format'

const KIND_LABEL: Record<WereadReviewKind, string> = {
  highlight: '划线想法',
  chapter: '章节点评',
  book: '书评',
  misc: '想法',
}

const KIND_STYLE: Record<WereadReviewKind, string> = {
  highlight: 'bg-brand-50 text-brand-700',
  chapter: 'bg-blue-soft text-blue',
  book: 'bg-amber-soft text-amber',
  misc: 'bg-subtle text-ink-500',
}

/** 单条个人想法：内容可编辑（编辑优先），远端变化 → 冲突条，远端删除 → 灰显。 */
export default function ReviewItem({ bookId, review }: { bookId: string; review: WereadReview }) {
  const updateReviewContent = useBooksStore((s) => s.updateReviewContent)
  const resolveReviewConflict = useBooksStore((s) => s.resolveReviewConflict)
  const dismissRemoteDeleted = useBooksStore((s) => s.dismissRemoteDeleted)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')

  const display = review.localContent ?? review.content
  const hasLocal = review.localContent !== undefined && review.localContent !== review.content

  if (review.remoteDeleted) {
    return (
      <div className="flex items-center justify-between rounded-md border border-dashed border-line px-3 py-2 text-sm text-ink-400">
        <span className="truncate">
          <span className="text-ink-300 line-through">「{display.slice(0, 40)}」</span>
          <span className="ml-2">已在微信读书删除</span>
        </span>
        <button
          type="button"
          onClick={() => dismissRemoteDeleted(bookId, 'review', review.reviewId)}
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
      {/* 元信息：类型徽标 + 日期 + 星级 */}
      <div className="flex items-center gap-2">
        <span className={cn('rounded-sm px-1.5 py-0.5 text-2xs font-medium', KIND_STYLE[review.kind])}>
          {KIND_LABEL[review.kind]}
        </span>
        {typeof review.star === 'number' && review.star >= 0 && (
          <span className="text-xs text-amber">{starsFromScore(review.star)}</span>
        )}
        <span className="text-2xs text-ink-400">{unixToDate(review.createTime)}</span>
        {hasLocal && !editing && <span className="text-2xs text-ink-400">（已编辑）</span>}
        {!editing && (
          <button
            type="button"
            onClick={() => {
              setDraft(display)
              setEditing(true)
            }}
            className="ml-auto flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-2xs text-ink-300 transition-colors hover:bg-subtle hover:text-ink-600"
          >
            <Pencil size={11} />
            编辑
          </button>
        )}
      </div>

      {/* 关联划线原文（划线想法） */}
      {review.abstract && (
        <p className="mt-1.5 border-l-2 border-brand-200 pl-2.5 reading-serif text-sm leading-5 text-ink-500">
          {review.abstract}
        </p>
      )}

      {/* 内容 / 编辑框 */}
      {editing ? (
        <div className="mt-1.5">
          <textarea
            autoFocus
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            className="min-h-[64px] w-full resize-none rounded-md border border-line bg-surface px-3 py-2 text-body leading-5 text-ink-700 outline-none transition-colors focus:border-brand-400 focus:ring-[3px] focus:ring-brand-100"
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
              onClick={() => {
                updateReviewContent(bookId, review.reviewId, draft)
                setEditing(false)
              }}
              className={cn(
                'h-6 rounded-sm px-3 text-sm font-medium text-white transition-colors',
                draft.trim() ? 'bg-brand-500 hover:bg-brand-600' : 'cursor-default bg-ink-300',
              )}
            >
              保存
            </button>
          </div>
        </div>
      ) : (
        <p className="mt-1.5 whitespace-pre-wrap text-body leading-6 text-ink-700">{display}</p>
      )}

      {/* 冲突条：远端内容在本地编辑后发生变化 */}
      {review.conflict && !editing && (
        <div className="mt-2 flex items-center gap-2 rounded-md border border-amber-soft bg-amber-soft/60 px-3 py-2">
          <AlertTriangle size={14} className="shrink-0 text-amber" />
          <span className="min-w-0 flex-1 text-sm leading-5 text-ink-700">微信读书上这条想法已更新，与你的编辑冲突</span>
          <button
            type="button"
            onClick={() => resolveReviewConflict(bookId, review.reviewId, 'local')}
            className="shrink-0 rounded-sm bg-brand-500 px-2 py-1 text-sm font-medium text-white transition-colors hover:bg-brand-600"
          >
            保留我的
          </button>
          <button
            type="button"
            onClick={() => resolveReviewConflict(bookId, review.reviewId, 'remote')}
            className="shrink-0 rounded-sm border border-line px-2 py-1 text-sm text-ink-600 transition-colors hover:bg-subtle"
          >
            采用远端
          </button>
        </div>
      )}
    </div>
  )
}
