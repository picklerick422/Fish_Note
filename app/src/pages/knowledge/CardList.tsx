import { memo, useCallback, useEffect, useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useVirtualList } from '@/hooks/useVirtualList'
import {
  ArrowDownUp,
  Check,
  FileImage,
  FileJson,
  FilePlus2,
  FileText,
  FolderOpen,
  FolderUp,
  LayoutGrid,
  MessagesSquare,
  MoreHorizontal,
  NotebookPen,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import type { Note } from '@/types'
import { cn } from '@/lib/utils'
import { relTime } from '@/lib/date'
import { useNotePreview } from '@/hooks/useNotePreview'
import EmptyState from '@/components/shared/EmptyState'
import { useUIStore } from '@/store/useUIStore'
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
  /** 导入本地文件（原先在页头右侧，去顶栏后下沉到本栏工具行） */
  onImport: () => void
  /** 重新提炼（换提炼级别重跑 AI，覆盖卡片内容） */
  onReextract: (id: string) => void
  /** 新建卡片高亮闪烁 */
  flashId?: string
  /**
   * 视图标识：分类切换（全部/未分类/分类/文件夹）时整体交叉淡入淡出；
   * 只含分类维度，不含搜索词（搜索过滤仍走行级动画，避免整块闪烁）。
   */
  viewKey?: string
}

/* ================= 文件格式元数据（文件夹分类「文件管理器」样式） ================= */

const FILE_META: Array<{ re: RegExp; label: string; icon: typeof FileText; iconCls: string }> = [
  { re: /\.pdf$/i, label: 'PDF', icon: FileText, iconCls: 'text-red' },
  { re: /\.docx?$/i, label: 'Word', icon: FileText, iconCls: 'text-blue' },
  { re: /\.(md|markdown)$/i, label: 'Markdown', icon: FileText, iconCls: 'text-ink-500' },
  { re: /\.txt$/i, label: 'TXT', icon: FileText, iconCls: 'text-ink-500' },
  { re: /\.(csv|json|log)$/i, label: '数据', icon: FileJson, iconCls: 'text-amber' },
  { re: /\.(png|jpe?g|webp|bmp)$/i, label: '图片', icon: FileImage, iconCls: 'text-ai-500' },
]

function fileMetaOf(name: string) {
  return FILE_META.find((m) => m.re.test(name)) ?? { label: '文件', icon: FileText, iconCls: 'text-ink-400' }
}

function fmtBytes(n?: number): string {
  if (!n || n <= 0) return '—'
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

/* ================= 行操作菜单（CardRow / FileRow 共用；Radix 两份实现各自一份） ================= */

function DropdownMenuItems({
  card,
  onTogglePin,
  onEdit,
  onDelete,
  onReextract,
}: {
  card: Note
  onTogglePin: () => void
  onEdit: () => void
  onDelete: () => void
  onReextract: () => void
}) {
  return (
    <>
      <DropdownMenuItem onClick={onTogglePin} className="gap-2 text-body">
        {card.pinned ? <PinOff size={14} /> : <Pin size={14} />}
        {card.pinned ? '取消置顶' : '置顶'}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={onEdit} className="gap-2 text-body">
        <Pencil size={14} />
        编辑
      </DropdownMenuItem>
      <DropdownMenuItem onClick={onReextract} className="gap-2 text-body text-ai-600">
        <Sparkles size={14} />
        重新提炼
      </DropdownMenuItem>
      <DropdownMenuItem onClick={onDelete} className="gap-2 text-body text-red focus:text-red">
        <Trash2 size={14} />
        删除
      </DropdownMenuItem>
    </>
  )
}

function ContextMenuItems({
  card,
  onTogglePin,
  onEdit,
  onDelete,
  onReextract,
}: {
  card: Note
  onTogglePin: () => void
  onEdit: () => void
  onDelete: () => void
  onReextract: () => void
}) {
  return (
    <>
      <ContextMenuItem onClick={onTogglePin} className="gap-2 text-body">
        {card.pinned ? <PinOff size={14} /> : <Pin size={14} />}
        {card.pinned ? '取消置顶' : '置顶'}
      </ContextMenuItem>
      <ContextMenuItem onClick={onEdit} className="gap-2 text-body">
        <Pencil size={14} />
        编辑
      </ContextMenuItem>
      <ContextMenuItem onClick={onReextract} className="gap-2 text-body text-ai-600">
        <Sparkles size={14} />
        重新提炼
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem variant="destructive" onClick={onDelete} className="gap-2 text-body">
        <Trash2 size={14} />
        删除
      </ContextMenuItem>
    </>
  )
}

/* ================= 普通卡片行 ================= */

interface RowProps {
  card: Note
  active: boolean
  flash?: boolean
  /** 列表序号：切换分类后入场 stagger（最多前 10 张） */
  index?: number
  /** 行挂载动画开关：数据变化（搜索/切分类）首次出现时播 stagger；滚动挂载不播 */
  animate?: boolean
  /** 删除动画开始：父级把该行高度立即视为 0，触发下方行补位动画 */
  onDeleteStart?: (id: string) => void
  /** 行内绑定 card.id，回调引用稳定以配合 memo */
  onSelect: (id: string) => void
  onTogglePin: (id: string) => void
  onEdit: (id: string) => void
  onDelete: (id: string) => void
  onReextract: (id: string) => void
}

/** 切换分类后逐条入场（60ms stagger）；删除单卡时高度收起退出 */
const ROW_TRANSITION = { duration: 0.28, ease: [0.16, 1, 0.3, 1] as [number, number, number, number] }

function CardRow({ card, active, flash, index = 0, animate, onDeleteStart, onSelect, onTogglePin, onEdit, onDelete, onReextract }: RowProps) {
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(card.id)
  // 行内派生文本只在卡片内容变化时重算（行组件 memo 后，其余行不再连带计算）
  const excerpt = useMemo(
    () => card.contentMarkdown.replace(/[#>*`\-\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 64),
    [card.contentMarkdown],
  )
  const SourceIcon = card.source ? SOURCE_ICON[card.source.type] : SOURCE_ICON.manual
  const sourceTip = card.source ? SOURCE_TIP[card.source.type] : SOURCE_TIP.manual

  /* 删除退出：行自管理收起动画（height→0，240ms）后真正删除，
   * 替代 AnimatePresence exit —— 虚拟列表的行随滚动挂载/卸载，不能由外层 AnimatePresence 管理 */
  const [exiting, setExiting] = useState(false)
  const startDelete = useCallback(() => {
    if (exiting) return
    setExiting(true)
    onDeleteStart?.(card.id)
    setTimeout(() => onDelete(card.id), 240)
  }, [exiting, card.id, onDeleteStart, onDelete])

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <motion.div
          {...preview}
          layout="position"
          // 挂载动画仅对数据变化（搜索/切分类）首现的行播放；滚动挂载的行 instant
          initial={animate ? { y: 8, opacity: 0 } : false}
          animate={exiting ? { height: 0, opacity: 0, overflow: 'hidden', transition: { duration: 0.24 } } : { y: 0, opacity: 1 }}
          transition={{ delay: animate ? Math.min(index, 10) * 0.05 : 0, ...ROW_TRANSITION }}
          onClick={() => onSelect(card.id)}
          className={cn(
            'group relative w-full cursor-pointer rounded-md border p-3 text-left transition-colors duration-150',
            active ? 'layer-sel-ai border-ai-400 bg-ai-50 shadow-card' : 'border-line hover:shadow-card',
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
                <DropdownMenuItems
                  card={card}
                  onTogglePin={() => onTogglePin(card.id)}
                  onEdit={() => onEdit(card.id)}
                  onDelete={startDelete}
                  onReextract={() => onReextract(card.id)}
                />
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {excerpt && <p className="mt-1 line-clamp-2 text-body leading-5 text-ink-500">{excerpt}</p>}

          {/* 行 2：分类 / 标签（最多 1 个 +N）/ 相对时间 / 来源 — nowrap 防换行 */}
          <div className="mt-1.5 flex min-w-0 items-center gap-1.5">
            {card.category?.trim() && (
              <span className="inline-flex h-[18px] max-w-[88px] shrink-0 items-center overflow-hidden rounded-full bg-ai-50 px-1.5 text-xs font-medium text-ai-600">
                <span className="truncate">{card.category}</span>
              </span>
            )}
            {card.tags.length > 0 && (
              <span className="inline-flex h-[18px] shrink-0 items-center rounded-full bg-subtle px-1.5 text-xs text-ink-400">
                #{card.tags[0]}
              </span>
            )}
            {card.tags.length > 1 && (
              <span className="shrink-0 text-xs leading-[18px] text-ink-300">+{card.tags.length - 1}</span>
            )}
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
        <ContextMenuItems
          card={card}
          onTogglePin={() => onTogglePin(card.id)}
          onEdit={() => onEdit(card.id)}
          onDelete={startDelete}
          onReextract={() => onReextract(card.id)}
        />
      </ContextMenuContent>
    </ContextMenu>
  )
}

const CardRowMemo = memo(CardRow)

/* ================= 文件管理样式行（文件夹分类） ================= */

function FileRow({ card, active, flash, index = 0, animate, onDeleteStart, onSelect, onTogglePin, onEdit, onDelete, onReextract }: RowProps) {
  const fileName = card.source?.fileName ?? card.title
  const meta = fileMetaOf(fileName)
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(card.id)

  /* 删除退出：行自管理收起动画（height→0，240ms）后真正删除（替代 AnimatePresence exit） */
  const [exiting, setExiting] = useState(false)
  const startDelete = useCallback(() => {
    if (exiting) return
    setExiting(true)
    onDeleteStart?.(card.id)
    setTimeout(() => onDelete(card.id), 240)
  }, [exiting, card.id, onDeleteStart, onDelete])

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <motion.div
          {...preview}
          layout="position"
          // 挂载动画仅对数据变化（搜索/切分类）首现的行播放；滚动挂载的行 instant
          initial={animate ? { y: 8, opacity: 0 } : false}
          animate={exiting ? { height: 0, opacity: 0, overflow: 'hidden', transition: { duration: 0.24 } } : { y: 0, opacity: 1 }}
          transition={{ delay: animate ? Math.min(index, 10) * 0.05 : 0, ...ROW_TRANSITION }}
          onClick={() => onSelect(card.id)}
          className={cn(
            'group relative flex w-full cursor-pointer items-center gap-2.5 rounded-md border p-2.5 text-left transition-colors duration-150',
            active ? 'layer-sel-ai border-ai-400 bg-ai-50 shadow-card' : 'border-line hover:shadow-card',
          )}
        >
          {/* 选中左缘 3px 紫条（与卡片行共用 layoutId，切换分类时弹簧滑动） */}
          {active && (
            <motion.span
              layoutId="knowledge-card-active-pill"
              transition={{ type: 'spring', stiffness: 500, damping: 35 }}
              className="absolute -left-px bottom-2 top-2 w-[3px] rounded-full bg-ai-500"
            />
          )}

          {flash && (
            <motion.span
              initial={{ opacity: 1 }}
              animate={{ opacity: 0 }}
              transition={{ duration: 0.6 }}
              className="pointer-events-none absolute inset-0 rounded-md bg-ai-100"
            />
          )}

          {/* 格式图标块 */}
          <span className={cn('flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] bg-subtle', meta.iconCls)}>
            <meta.icon size={16} />
          </span>

          {/* 文件名 + 格式/大小/时间 */}
          <div className="min-w-0 flex-1">
            <div className="truncate text-md font-medium leading-5 text-ink-900">{fileName}</div>
            <div className="mt-0.5 truncate text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              {meta.label} · {fmtBytes(card.source?.fileSize)} · {relTime(card.updatedAt)}
            </div>
          </div>

          {card.pinned && <Pin size={13} className="shrink-0 text-amber" fill="currentColor" />}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="更多操作"
                onClick={(e) => e.stopPropagation()}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-sm text-ink-400 opacity-0 transition-opacity hover:bg-subtle group-hover:opacity-100 focus-visible:opacity-100"
              >
                <MoreHorizontal size={14} />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
              <DropdownMenuItems
                card={card}
                onTogglePin={() => onTogglePin(card.id)}
                onEdit={() => onEdit(card.id)}
                onDelete={startDelete}
                onReextract={() => onReextract(card.id)}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </motion.div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-36 rounded-md" onClick={(e) => e.stopPropagation()}>
        <ContextMenuItems
          card={card}
          onTogglePin={() => onTogglePin(card.id)}
          onEdit={() => onEdit(card.id)}
          onDelete={startDelete}
          onReextract={() => onReextract(card.id)}
        />
      </ContextMenuContent>
    </ContextMenu>
  )
}

const FileRowMemo = memo(FileRow)

/* ================= 列表主体 ================= */

/** 知识库中间列：搜索 + 卡片/文件模式切换 + 排序 + 列表（按全局 mode 渲染卡片或文件行样式） */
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
  onImport,
  onReextract,
  flashId,
  viewKey = 'all',
}: CardListProps) {
  const [sortBy, setSortBy] = useState<SortBy>('new')
  // 卡片/文件显示模式：手动切换、全局持久化（不再按选中分类自动推断）
  const mode = useUIStore((s) => s.knowledgeCardMode)
  const setMode = useUIStore((s) => s.setKnowledgeCardMode)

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

  // 行挂载动画：数据变化（搜索/切分类）后前 10 行播 stagger 入场；
  // 滚动挂载的行（index > 10）instant，避免滚动时行滑动出现
  const [dataVersion, setDataVersion] = useState(0)
  useEffect(() => { setDataVersion((v) => v + 1) }, [sorted])
  // 虚拟列表：只渲染视口 ±overscan 内的行（卡片模式行高 ~110px，文件模式 ~60px）
  const { containerRef, start, end, offsets, totalHeight, registerHeight } = useVirtualList(
    sorted,
    mode === 'file' ? 60 : 110,
    { overscan: 10, gap: 4, padTop: 4, padBottom: 16 },
    `${viewKey}|${mode}`,
  )

  return (
    <div className="flex h-full w-full flex-col">
      {/* 顶部工具区（对齐便签页 NoteListPanel：整块 p-3 + border-b，搜索行 34px，
          第二行排序 / 显示模式 / 导入 / 新建 —— 导入与新建原先在页头右侧，去顶栏后下沉到这里） */}
      <div className="shrink-0 border-b border-line p-3">
      {/* 搜索框（对齐便签页：34px、bg-base、聚焦紫描边） */}
      <div className="flex items-center gap-2">
        <div className="flex h-[34px] flex-1 items-center gap-2 rounded-sm border border-line bg-base px-2.5 transition-colors focus-within:border-ai-500">
          <Search size={14} className="shrink-0 text-ink-400" />
          <input
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={mode === 'file' ? '搜索文件名…' : '搜索知识卡片…'}
            className="min-w-0 flex-1 bg-transparent text-body text-ink-900 outline-none placeholder:text-ink-400"
          />
          {query && (
            <button type="button" onClick={() => onQueryChange('')} className="text-ink-400 hover:text-ink-700" aria-label="清空搜索">
              <X size={13} />
            </button>
          )}
        </div>
      </div>

      {/* 行 2：计数 + 排序 / 显示模式 / 导入 / 新建（对齐便签页：排序在前，7px 按钮高度） */}
      <div className="mt-2 flex items-center gap-1.5">
        <span className="shrink-0 text-sm text-ink-400">{cards.length} 个{mode === 'file' ? '文件' : '卡片'}</span>
        <div className="ml-auto flex min-w-0 items-center gap-1.5">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                className="flex h-7 shrink-0 items-center gap-1 rounded-sm px-1.5 text-sm text-ink-500 transition-colors hover:bg-subtle hover:text-ink-700"
              >
                <ArrowDownUp size={13} />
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
          {/* 卡片 / 文件显示模式（icon-only：280px 栏宽要同时放下排序、导入、新建） */}
          <div className="mr-0.5 flex rounded-md bg-subtle p-0.5">
            <button
              type="button"
              onClick={() => setMode('card')}
              aria-pressed={mode === 'card'}
              title="卡片模式"
              aria-label="卡片模式"
              className={cn(
                'flex h-6 w-6 items-center justify-center rounded-sm transition-colors',
                mode === 'card' ? 'bg-ai-500 text-white shadow-btn' : 'text-ink-500 hover:text-ink-900',
              )}
            >
              <LayoutGrid size={12} />
            </button>
            <button
              type="button"
              onClick={() => setMode('file')}
              aria-pressed={mode === 'file'}
              title="文件模式"
              aria-label="文件模式"
              className={cn(
                'flex h-6 w-6 items-center justify-center rounded-sm transition-colors',
                mode === 'file' ? 'bg-ai-500 text-white shadow-btn' : 'text-ink-500 hover:text-ink-900',
              )}
            >
              <FolderOpen size={12} />
            </button>
          </div>
          <button
            type="button"
            onClick={onImport}
            aria-label="导入本地文件"
            title="导入本地文件"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm border border-ai-200 text-ai-600 transition-colors hover:bg-ai-50"
          >
            <FolderUp size={14} />
          </button>
          <button
            type="button"
            onClick={onNew}
            aria-label="新建知识卡"
            title="新建知识卡"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-ai-500 text-white shadow-btn transition-colors hover:bg-ai-600"
          >
            <Plus size={15} />
          </button>
        </div>
      </div>
      </div>

      {/* 卡片/文件列表：切换分类时整体交叉淡入淡出（viewKey 变化）；行随滚动虚拟挂载 */}
      <div ref={containerRef} className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={`${viewKey}|${mode}`}
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -4 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className="relative w-full"
            style={{ height: totalHeight }}
          >
            {sorted.slice(start, end).map((card, k) => {
              const i = start + k
              const animate = i < 10 && dataVersion > 0
              const Row = mode === 'file' ? FileRowMemo : CardRowMemo
              return (
                <div
                  key={card.id}
                  className="absolute left-0 right-0"
                  style={{ top: offsets[i], transition: 'top 0.24s ease' }}
                  ref={(el) => { if (el) registerHeight(i, el.offsetHeight) }}
                >
                  <Row
                    card={card}
                    index={i}
                    animate={animate}
                    active={card.id === selectedId}
                    flash={card.id === flashId}
                    onSelect={onSelect}
                    onTogglePin={onTogglePin}
                    onEdit={onEdit}
                    onDelete={onDelete}
                    onReextract={onReextract}
                    onDeleteStart={() => registerHeight(i, 0)}
                  />
                </div>
              )
            })}
          </motion.div>
        </AnimatePresence>
        {sorted.length === 0 && (
          <EmptyState
            image="./empty-knowledge.svg"
            imageWidth={170}
            title={query ? '没有找到相关内容' : '暂无知识卡片'}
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
