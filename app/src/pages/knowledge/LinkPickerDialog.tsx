import { useMemo, useState } from 'react'
import { Link2, NotebookPen, Search } from 'lucide-react'
import type { Note } from '@/types'
import { cn } from '@/lib/utils'
import { useNotePreview } from '@/hooks/useNotePreview'
import { getLinkableNotes } from '@/lib/related'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

type KindFilter = 'all' | 'knowledge' | 'note'

const KIND_TABS: { value: KindFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'knowledge', label: '知识卡片' },
  { value: 'note', label: '便签' },
]

interface CandidateRowProps {
  note: Note
  checked: boolean
  onToggle: (id: string) => void
}

/** 关联候选单行：悬浮预览内容 + 勾选 */
function CandidateRow({ note, checked, onToggle }: CandidateRowProps) {
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(note.id)
  return (
    <label
      {...preview}
      className="flex cursor-pointer items-center gap-2.5 rounded-md border border-line bg-surface px-2 py-1.5 transition-colors hover:border-ai-400 hover:bg-ai-50/50"
    >
      <Checkbox checked={checked} onCheckedChange={() => onToggle(note.id)} className="size-4" />
      <KindBadge kind={note.kind} />
      <span className="min-w-0 flex-1 truncate text-sm text-ink-800">{note.title}</span>
    </label>
  )
}

/** 类型徽标：知识卡片紫 / 便签蓝 */
export function KindBadge({ kind, className }: { kind: Note['kind']; className?: string }) {
  const isCard = kind === 'knowledge'
  return (
    <span
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-full px-2 text-xs',
        isCard ? 'bg-ai-50 text-ai-600' : 'bg-brand-50 text-brand-600',
        className,
      )}
    >
      <NotebookPen size={11} />
      {isCard ? '知识卡片' : '便签'}
    </span>
  )
}

interface LinkPickerDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 当前卡片 id（候选中排除自身） */
  currentId: string
  /** 已关联 id（选择器只列未关联项） */
  alreadyLinked: string[]
  onConfirm: (ids: string[]) => void
}

/** 添加关联选择器：搜索 + 类型切换 + checkbox 多选，只列未关联项 */
export default function LinkPickerDialog({ open, onOpenChange, currentId, alreadyLinked, onConfirm }: LinkPickerDialogProps) {
  const [query, setQuery] = useState('')
  const [kind, setKind] = useState<KindFilter>('all')
  const [selected, setSelected] = useState<Set<string>>(new Set())

  // 候选项：全部可关联对象 − 自身 − 已关联
  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase()
    const blocked = new Set([currentId, ...alreadyLinked])
    return getLinkableNotes().filter((n) => {
      if (blocked.has(n.id)) return false
      if (kind === 'knowledge' && n.kind !== 'knowledge') return false
      if (kind === 'note' && n.kind === 'knowledge') return false
      if (q && !n.title.toLowerCase().includes(q)) return false
      return true
    })
  }, [query, kind, currentId, alreadyLinked])

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const confirm = () => {
    onConfirm([...selected])
    setSelected(new Set())
    setQuery('')
    setKind('all')
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-md rounded-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-md font-semibold">
            <Link2 size={16} className="text-ai-500" />
            添加关联
          </DialogTitle>
          <DialogDescription className="text-sm text-ink-500">关联后双向可见，可在卡片详情页解除。</DialogDescription>
        </DialogHeader>

        <div className="grid gap-2.5 py-1">
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-ink-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题…"
              className="h-7 w-full rounded-sm border border-line bg-surface pl-8 pr-2.5 text-sm text-ink-700 outline-none placeholder:text-ink-400 focus:border-ai-500"
            />
          </div>

          <div className="flex rounded-md bg-subtle p-0.5">
            {KIND_TABS.map((t) => (
              <button
                key={t.value}
                type="button"
                onClick={() => setKind(t.value)}
                className={cn(
                  'h-6 flex-1 rounded-sm px-2 text-xs font-medium transition-colors',
                  kind === t.value ? 'bg-ai-500 text-white shadow-card' : 'text-ink-500 hover:text-ink-900',
                )}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="max-h-64 overflow-y-auto">
            {candidates.length === 0 ? (
              <p className="py-6 text-center text-sm text-ink-400">
                {alreadyLinked.length >= getLinkableNotes().length - 1 ? '没有更多可关联的卡片或便签' : '未找到匹配项'}
              </p>
            ) : (
              <div className="space-y-0.5">
                {candidates.map((n) => (
                  <CandidateRow key={n.id} note={n} checked={selected.has(n.id)} onToggle={toggle} />
                ))}
              </div>
            )}
          </div>
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" className="h-7 rounded-sm text-ink-500 hover:text-ink-900" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button size="sm" className="h-7 rounded-sm bg-ai-500 text-white hover:bg-ai-600" onClick={confirm} disabled={selected.size === 0}>
            <Link2 size={14} />
            添加 {selected.size > 0 ? `${selected.size} 个` : ''}关联
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
