import { memo, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import {
  ArrowDownUp,
  Check,
  FileText,
  FilePlus2,
  MessagesSquare,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import type { Note } from '@/types'
import { cn } from '@/lib/utils'
import { relTime } from '@/lib/date'
import EmptyState from '@/components/shared/EmptyState'
import Kbd from '@/components/shared/Kbd'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'

const SOURCE_ICON = {
  manual: FilePlus2,
  note: NotebookPen,
  chat: MessagesSquare,
  file: FileText,
} as const

const SOURCE_TIP = {
  manual: '手动新建',
  note: '转自便签',
  chat: '收藏自回忆书',
  file: '文件导入',
} as const

type SortBy = 'new' | 'old'

interface CardListProps {
  cards: Note[]
  selectedId?: string
  query: string
  onQueryChange: (q: string) => void
  onSelect: (id: string) => void
  onTogglePin: (id: string) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
  /** 空态「新建知识卡」入口 */
  onNew: () => void
  /** 新建卡片高亮闪烁 */
  flashId?: string
}

interface CardRowProps {
  card: Note
  active: boolean
  flash?: boolean
  onSelect: () => void
  onTogglePin: () => void
  onEdit: () => void
  onDelete: () => void
}

function CardRow({ card, active, flash, onSelect, onTogglePin, onEdit, onDelete }: CardRowProps) {
  const excerpt = card.contentMarkdown
    .replace(/[#>*`\-\n]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64)
  const SourceIcon = card.source ? SOURCE_ICON[card.source.type] : SOURCE_ICON.manual
  const sourceTip = card.source ? SOURCE_TIP[card.source.type] : SOURCE_TIP.manual

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <motion.div
          layout="position"
          initial={{ y: 8, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ height: 0, opacity: 0, marginBottom: 0, overflow: 'hidden', transition: { duration: 0.24 } }}
          transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
          onClick={onSelect}
          className={cn(
            'group relative w-full cursor-pointer rounded-md border p-3 text-left transition-colors duration-150',
            active ? 'border-ai-400 bg-ai-50 shadow-card' : 'border-line hover:shadow-card',
          )}
        >
          {/* 选中左缘 3px 紫条（弹簧滑动） */}
          {active && (
            <motion.span
              layoutId="knowledge-card-active-pill"
              transition={{ type: 'spring', stiffness: 500, damping: 35 }}
              className="absolute -left-px bottom-2 top-2 w-[3px] rounded-full bg-ai-500"
            />
          )}

          {/* 新建闪烁 */}
          {flash && (
            <motion.span
              initial={{ opacity: 1 }}
              animate={{ opacity: 0 }}
              transition={{ duration: 0.6 }}
              className="pointer-events-none absolute inset-0 rounded-md bg-ai-100"
            />
          )}

          {/* 行 1：标题 + 置顶 + hover 操作 */}
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-md font-semibold text-ink-900">{card.title}</span>
            {card.pinned && <Pin size={13} className="shrink-0 text-amber" fill="currentColor" />}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="更多操作"
                  onClick={(e) => e.stopPropagation()}
                  className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-400 opacity-0 transition-opacity hover:bg-subtle group-hover:opacity-100 focus-visible:opacity-100"
                >
                  <MoreHorizontal size={14} />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
                <DropdownMenuItem onClick={onTogglePin} className="gap-2 text-body">
                  {card.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                  {card.pinned ? '取消置顶' : '置顶'}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onEdit} className="gap-2 text-body">
                  <Pencil size={14} />
                  编辑
                </DropdownMenuItem>
                <DropdownMenuItem onClick={onDelete} className="gap-2 text-body text-red focus:text-red">
                  <Trash2 size={14} />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {excerpt && <p className="mt-1 line-clamp-2 text-body leading-5 text-ink-500">{excerpt}</p>}

          {/* 行 2：分类 / 标签 / 相对时间 / 来源 */}
          <div className="mt-1.5 flex items-center gap-1.5">
            {card.category?.trim() && (
              <span className="inline-flex h-[18px] items-center rounded-full bg-ai-50 px-1.5 text-xs font-medium text-ai-600">
                {card.category}
              </span>
            )}
            {card.tags.slice(0, 2).map((t) => (
              <span key={t} className="inline-flex h-[18px] items-center rounded-full bg-subtle px-1.5 text-xs text-ink-400">
                #{t}
              </span>
            ))}
            <span className="ml-auto flex shrink-0 items-center gap-1.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              {relTime(card.updatedAt)}
              <span className="inline-flex items-center text-ink-300" title={sourceTip}>
                <SourceIcon size={13} />
              </span>
            </span>
          </div>
        </motion.div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
        <ContextMenuItem onClick={onTogglePin} className="gap-2 text-body">
          {card.pinned ? <PinOff size={14} /> : <Pin size={14} />}
          {card.pinned ? '取消置顶' : '置顶'}
        </ContextMenuItem>
        <ContextMenuItem onClick={onEdit} className="gap-2 text-body">
          <Pencil size={14} />
          编辑
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onClick={onDelete} className="gap-2 text-body">
          <Trash2 size={14} />
          删除
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

const CardRowMemo = memo(CardRow)

/** 知识库中间列：搜索 + 排序 + 卡片列表（来源 / 分类 / 标签 / 相对时间） */
export default function CardList({
  cards,
  selectedId,
  query,
  onQueryChange,
  onSelect,
  onTogglePin,
  onEdit,
  onDelete,
  onNew,
  flashId,
}: CardListProps) {
  const [sortBy, setSortBy] = useState<SortBy>('new')

  const sorted = useMemo(() => {
    const list = [...cards]
    list.sort((a, b) => {
      const pinned = a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : 0
      if (pinned) return pinned
      return sortBy === 'old'
        ? a.updatedAt.localeCompare(b.updatedAt)
        : b.updatedAt.localeCompare(a.updatedAt)
    })
    return list
  }, [cards, sortBy])

  return (
    <div className="flex h-full w-full flex-col">
      {/* 搜索框（对齐便签页：34px、bg-base、聚焦紫描边） */}
      <div className="flex items-center gap-2 px-3 pb-2 pt-2">
        <div className="flex h-[34px] flex-1 items-center gap-2 rounded-sm border border-line bg-base px-2.5 transition-colors focus-within:border-ai-500">
          <Search size={14} className="shrink-0 text-ink-400" />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder="搜索知识卡片…"
            className="min-w-0 flex-1 bg-transparent text-body text-ink-900 outline-none placeholder:text-ink-400"
          />
          {query && (
            <button type="button" onClick={() => onQueryChange('')} className="text-ink-400 hover:text-ink-700" aria-label="清空搜索">
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* 计数 + 排序 */}
      <div className="flex items-center justify-between px-3 pb-1.5">
        <span className="text-sm text-ink-400">{cards.length} 张卡片</span>
        <div className="flex items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex h-6 items-center gap-1 rounded-sm px-1.5 text-sm text-ink-400 transition-colors hover:bg-subtle hover:text-ink-700"
              >
                <ArrowDownUp size={12} />
                {sortBy === 'new' ? '最新优先' : '最早优先'}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-28 rounded-md">
              {(
                [
                  { value: 'new', label: '最新优先' },
                  { value: 'old', label: '最早优先' },
                ] as const
              ).map((o) => (
                <DropdownMenuItem
                  key={o.value}
                  onClick={() => setSortBy(o.value)}
                  className="flex items-center justify-between text-body"
                >
                  {o.label}
                  {sortBy === o.value && <Check size={13} className="text-ai-600" />}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
          {query && <Kbd className="h-5 text-xs">⌘K 全局搜索</Kbd>}
        </div>
      </div>

      {/* 卡片列表 */}
      <div className="min-h-0 flex-1 space-y-1 overflow-y-auto px-3 pb-4">
        <AnimatePresence initial={false}>
          {sorted.map((card) => (
            <CardRowMemo
              key={card.id}
              card={card}
              active={card.id === selectedId}
              flash={card.id === flashId}
              onSelect={() => onSelect(card.id)}
              onTogglePin={() => onTogglePin(card.id)}
              onEdit={() => onEdit(card.id)}
              onDelete={() => onDelete(card.id)}
            />
          ))}
        </AnimatePresence>
        {sorted.length === 0 && (
          <EmptyState
            image="./empty-knowledge.svg"
            imageWidth={170}
            title={query ? '没有找到相关卡片' : '暂无知识卡片'}
            description={query ? '换个关键词试试' : '从便签、回忆书、本地文件沉淀知识，或直接新建一张卡片'}
            className="py-14"
            action={
              !query ? (
                <button
                  type="button"
                  onClick={onNew}
                  className="flex h-8 items-center gap-1 rounded-sm bg-ai-500 px-3 text-body font-medium text-white transition-colors hover:bg-ai-600"
                >
                  <Plus size={14} />
                  新建知识卡
                </button>
              ) : undefined
            }
          />
        )}
      </div>
    </div>
  )
}
