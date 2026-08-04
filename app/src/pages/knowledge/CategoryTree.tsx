import { useState } from 'react'
import { motion } from 'framer-motion'
import { Check, Folder, FolderPlus, Inbox, LibraryBig, MoreHorizontal, Pencil, Trash2, X } from 'lucide-react'
import { cn } from '@/lib/utils'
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
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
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

/** 分类条目：名称 + 卡片数 */
export interface CategoryEntry {
  name: string
  count: number
}

/** 当前选中：'all' 全部 / 'uncat' 未分类 / 具体分类名 */
export type CategorySel = 'all' | 'uncat' | string

interface CategoryTreeProps {
  categories: CategoryEntry[]
  total: number
  uncatCount: number
  selected: CategorySel
  onSelect: (sel: CategorySel) => void
  onAdd: (name: string) => void
  onRename: (oldName: string, newName: string) => void
  onDelete: (name: string) => void
}

/* ---------------- 计数徽标（数字变化时弹跳 300ms） ---------------- */
function CountBadge({ n }: { n: number }) {
  return (
    <motion.span
      key={n}
      initial={{ scale: 1.3 }}
      animate={{ scale: 1 }}
      transition={{ type: 'spring', stiffness: 500, damping: 20 }}
      className="shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-xs leading-none text-ink-400"
    >
      {n}
    </motion.span>
  )
}

/* ---------------- 分组标题（对齐便签导航 NotebookNav） ---------------- */
function GroupTitle({ children }: { children: React.ReactNode }) {
  return (
    <div className="px-2.5 pb-1 pt-4 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
      {children}
    </div>
  )
}

function Row({
  icon: Icon,
  active,
  label,
  count,
  children,
  onClick,
}: {
  icon: typeof LibraryBig
  active: boolean
  label: string
  count?: number
  children?: React.ReactNode
  onClick: () => void
}) {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => e.key === 'Enter' && onClick()}
      className={cn(
        'group relative flex h-9 w-full cursor-pointer items-center gap-2 rounded-sm px-2.5 text-md transition-colors duration-150',
        active ? 'bg-ai-50 font-medium text-ai-700' : 'text-ink-700 hover:bg-subtle',
      )}
    >
      {/* 选中左缘 3px 紫条（layoutId 弹簧滑动，同便签导航） */}
      {active && (
        <motion.span
          layoutId="knowledge-nav-pill"
          transition={{ type: 'spring', stiffness: 500, damping: 35 }}
          className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-full bg-ai-500"
        />
      )}
      <Icon size={16} className={cn('shrink-0', active ? 'text-ai-500' : 'text-ink-400')} />
      <span className="min-w-0 flex-1 truncate text-left">{label}</span>
      {children}
      {count !== undefined && <CountBadge n={count} />}
    </div>
  )
}

/** 知识库分类树：全部 / 未分类 / 各分类（图标 + 滑动指示条 + 右键菜单），对齐便签导航交互 */
export default function CategoryTree({
  categories,
  total,
  uncatCount,
  selected,
  onSelect,
  onAdd,
  onRename,
  onDelete,
}: CategoryTreeProps) {
  const [adding, setAdding] = useState(false)
  const [addValue, setAddValue] = useState('')
  const [renaming, setRenaming] = useState<string | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [deleting, setDeleting] = useState<string | null>(null)

  const commitAdd = () => {
    const name = addValue.trim()
    if (name) onAdd(name)
    setAddValue('')
    setAdding(false)
  }

  const commitRename = () => {
    const name = renameValue.trim()
    if (renaming && name && name !== renaming) onRename(renaming, name)
    setRenaming(null)
    setRenameValue('')
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <div className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-3 py-4">
        <GroupTitle>快速入口</GroupTitle>
        <Row icon={LibraryBig} active={selected === 'all'} label="全部" count={total} onClick={() => onSelect('all')} />
        <Row icon={Inbox} active={selected === 'uncat'} label="未分类" count={uncatCount} onClick={() => onSelect('uncat')} />
        <GroupTitle>分类</GroupTitle>

        {categories.map((c) =>
          renaming === c.name ? (
            <div key={c.name} className="flex h-9 items-center gap-1.5 px-1">
              <input
                autoFocus
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') commitRename()
                  if (e.key === 'Escape') setRenaming(null)
                }}
                placeholder="分类名称"
                className="h-6 min-w-0 flex-1 rounded-sm border border-line-strong bg-surface px-1.5 text-body outline-none focus:border-ai-500"
              />
              <button type="button" onClick={commitRename} className="text-ink-400 hover:text-ai-500" aria-label="确认重命名">
                <Check size={14} />
              </button>
              <button type="button" onClick={() => setRenaming(null)} className="text-ink-400 hover:text-ink-700" aria-label="取消">
                <X size={14} />
              </button>
            </div>
          ) : (
            <ContextMenu key={c.name}>
              <ContextMenuTrigger asChild>
                <div className="relative flex items-center">
                  <div className="min-w-0 flex-1">
                    <Row icon={Folder} active={selected === c.name} label={c.name} count={c.count} onClick={() => onSelect(c.name)} />
                  </div>
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <button
                        type="button"
                        aria-label={`管理分类「${c.name}」`}
                        className="absolute right-1 flex h-6 w-6 items-center justify-center rounded-sm text-ink-400 opacity-0 transition-opacity hover:bg-subtle hover:text-ink-700 group-hover:opacity-100 focus:opacity-100"
                        onClick={(e) => e.stopPropagation()}
                      >
                        <MoreHorizontal size={14} />
                      </button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="start" className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
                      <DropdownMenuItem
                        onSelect={() => {
                          setRenaming(c.name)
                          setRenameValue(c.name)
                        }}
                      >
                        <Pencil size={14} />
                        重命名
                      </DropdownMenuItem>
                      <DropdownMenuItem variant="destructive" onSelect={() => setDeleting(c.name)}>
                        <Trash2 size={14} />
                        删除分类
                      </DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </div>
              </ContextMenuTrigger>
              <ContextMenuContent className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
                <ContextMenuItem
                  onSelect={() => {
                    setRenaming(c.name)
                    setRenameValue(c.name)
                  }}
                >
                  <Pencil size={14} />
                  重命名
                </ContextMenuItem>
                <ContextMenuItem variant="destructive" onSelect={() => setDeleting(c.name)}>
                  <Trash2 size={14} />
                  删除分类
                </ContextMenuItem>
              </ContextMenuContent>
            </ContextMenu>
          ),
        )}

        {adding ? (
          <div className="flex h-9 items-center gap-1.5 px-1">
            <input
              autoFocus
              value={addValue}
              onChange={(e) => setAddValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commitAdd()
                if (e.key === 'Escape') setAdding(false)
              }}
              placeholder="新分类名称"
              className="h-6 min-w-0 flex-1 rounded-sm border border-line-strong bg-surface px-1.5 text-body outline-none focus:border-ai-500"
            />
            <button type="button" onClick={commitAdd} className="text-ink-400 hover:text-ai-500" aria-label="确认新建">
              <Check size={14} />
            </button>
            <button type="button" onClick={() => setAdding(false)} className="text-ink-400 hover:text-ink-700" aria-label="取消">
              <X size={14} />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setAdding(true)}
            className="flex h-9 w-full items-center gap-2 rounded-sm px-2.5 text-md text-ink-400 transition-colors hover:bg-subtle hover:text-ai-600"
          >
            <FolderPlus size={14} />
            新建分类
          </button>
        )}
      </div>

      <AlertDialog open={deleting !== null} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent className="max-w-[380px] rounded-lg">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-md font-semibold">删除分类「{deleting}」？</AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-ink-500">
              分类下的知识卡片不会被删除，将归入「未分类」。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-md">取消</AlertDialogCancel>
            <AlertDialogAction
              className="rounded-md bg-red-600 text-white hover:bg-red-500"
              onClick={() => deleting && onDelete(deleting)}
            >
              <Trash2 size={14} />
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
