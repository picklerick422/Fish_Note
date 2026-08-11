/**
 * 列表视图便签卡（notes.md §二 列表视图）：
 * 类型 chip + 置顶钉 + 颜色点 / 标题 / 两行摘要 / 相对时间 + hover 操作菜单。
 */
import { memo, useCallback, useMemo, useState } from 'react'
import type { CSSProperties } from 'react'
import { motion } from 'framer-motion'
import {
  Check,
  Download,
  FolderInput,
  LibraryBig,
  MoreHorizontal,
  Palette,
  Pin,
  PinOff,
  Sparkles,
  Trash2,
} from 'lucide-react'
import Tag from '@/components/shared/Tag'
import AutoLink from '@/components/shared/AutoLink'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from '@/components/ui/context-menu'
import { useNotePreview } from '@/hooks/useNotePreview'
import { relTime, wordCount } from '@/lib/date'
import { downloadBlob } from '@/lib/download'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useNotesStore } from '@/store/useNotesStore'
import type { Note } from '@/types'
import { NOTE_COLORS, noteBgVars, plainExcerpt } from './constants'
import type { NoteColor } from './constants'

/** 改色菜单色点：浅/深主题两套展示色写入 CSS 变量，由 .color-dot 类消费
    （.dark 翻转切换，主题切换不触发重渲，与 noteBgVars 同模式） */
function ColorDot({ color }: { color: NoteColor }) {
  return (
    <span
      className="color-dot h-3.5 w-3.5 rounded-full border border-line-strong"
      style={{ '--dot-light': color.light, '--dot-dark': color.darkSwatch } as CSSProperties}
    />
  )
}

/** 导出 .md 文件（统一走 lib/download：鸿蒙壳内自动切原生桥） */
export function exportNoteMd(note: Note) {
  const blob = new Blob([note.contentMarkdown], { type: 'text/markdown;charset=utf-8' })
  void downloadBlob(`${note.title.replace(/[\\/:*?"<>|]/g, '_') || '便签'}.md`, blob)
  notify.success(`已导出「${note.title}」`)
}

interface NoteListCardProps {
  note: Note
  active: boolean
  /** 新建高亮闪烁 600ms */
  flash?: boolean
  /** 行点击（行内绑定 note.id，回调引用稳定以配合 memo） */
  onSelect: (id: string) => void
  /** 沉淀为知识卡片（复制生成，原便签保留） */
  onConvert?: (note: Note) => void
  /** 删除动画开始：父级把该行高度立即视为 0，触发下方行补位动画 */
  onDeleteStart?: (id: string) => void
}

function NoteListCard({ note, active, flash, onSelect, onConvert, onDeleteStart }: NoteListCardProps) {
  const notebooks = useNotesStore((s) => s.notebooks)
  const togglePin = useNotesStore((s) => s.togglePin)
  const updateNote = useNotesStore((s) => s.updateNote)
  const deleteNote = useNotesStore((s) => s.deleteNote)

  // 行内派生文本只在便签内容变化时重算（行组件 memo 后，其余行不再连带计算）
  const excerpt = useMemo(() => plainExcerpt(note.contentMarkdown) || '（空白便签）', [note.contentMarkdown])
  const wc = useMemo(() => wordCount(note.contentMarkdown), [note.contentMarkdown])
  const bgVars = noteBgVars(note.color)
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(note.id)

  /* 删除退出：行自管理收起动画（height→0，240ms）后真正删除，
   * 替代 AnimatePresence exit —— 虚拟列表的行随滚动挂载/卸载，不能由外层 AnimatePresence 管理 */
  const [exiting, setExiting] = useState(false)
  const startDelete = useCallback(() => {
    if (exiting) return
    setExiting(true)
    onDeleteStart?.(note.id)
    setTimeout(() => {
      deleteNote(note.id)
      notify.success('已移入回收站')
    }, 240)
  }, [exiting, note.id, onDeleteStart, deleteNote])

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <motion.div
          {...preview}
          layout="position"
          // 挂载无动画（虚拟列表行随滚动挂载/卸载）；删除时自管理收起动画
          initial={false}
          animate={exiting ? { height: 0, opacity: 0, overflow: 'hidden', transition: { duration: 0.24 } } : { y: 0, opacity: 1 }}
          onClick={() => onSelect(note.id)}
          className={cn(
            'group relative cursor-pointer rounded-md border p-3 transition-shadow duration-150 hover:shadow-card',
            active ? 'layer-sel border-brand-500 bg-brand-50' : 'border-line note-bg',
          )}
          style={!active ? bgVars : undefined}
        >
          {/* 选中左缘 3px 绿条 */}
          {active && (
            <motion.span
              layoutId="note-card-active-pill"
              transition={{ type: 'spring', stiffness: 500, damping: 35 }}
              className="absolute -left-px top-2 bottom-2 w-[3px] rounded-full bg-brand-500"
            />
          )}

          {/* 新增闪烁 */}
          {flash && (
            <motion.span
              initial={{ opacity: 1 }}
              animate={{ opacity: 0 }}
              transition={{ duration: 0.6 }}
              className="pointer-events-none absolute inset-0 rounded-md bg-brand-100"
            />
          )}

          {/* 行 1：chip + pin + 色点 */}
          <div className="flex items-center gap-1.5">
            <Tag type={note.kind} className="h-5 px-2 text-xs" />
            {note.aiGenerated && (
              <span title="AI 生成" className="flex h-5 items-center rounded-full bg-ai-50 px-1.5 text-2xs text-ai-500">
                <Sparkles size={10} className="mr-0.5" />
                AI
              </span>
            )}
            {note.pinned && <Pin size={13} className="text-amber" fill="currentColor" />}
            <span className="flex-1" />
            {note.color && (
              <span
                className="h-1.5 w-1.5 rounded-full border border-line"
                style={{ background: note.color === '#FFFFFF' ? 'var(--ink-300)' : note.color }}
                title="便签颜色"
              />
            )}
            {/* hover 操作菜单 */}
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
              <DropdownMenuContent align="end" className="w-44 rounded-md" onClick={(e) => e.stopPropagation()}>
                <DropdownMenuItem onClick={() => togglePin(note.id)} className="gap-2 text-body">
                  {note.pinned ? <PinOff size={14} /> : <Pin size={14} />}
                  {note.pinned ? '取消置顶' : '置顶'}
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger className="gap-2 text-body">
                    <Palette size={14} />
                    改色
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-40 rounded-md">
                    {NOTE_COLORS.map((c) => (
                      <DropdownMenuItem
                        key={c.key}
                        onClick={() => updateNote(note.id, { color: c.key === 'white' ? undefined : c.light })}
                        className="flex items-center gap-2 text-body"
                      >
                        <ColorDot color={c} />
                        {c.label}
                        {(note.color ?? undefined) === (c.key === 'white' ? undefined : c.light) && (
                          <Check size={13} className="ml-auto text-brand-600" />
                        )}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger className="gap-2 text-body">
                    <FolderInput size={14} />
                    移动到
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="w-40 rounded-md">
                    {notebooks.map((nb) => (
                      <DropdownMenuItem
                        key={nb.id}
                        onClick={() => {
                          updateNote(note.id, { notebookId: nb.id })
                          notify.success(`已移动到「${nb.name}」`)
                        }}
                        className="flex items-center justify-between text-body"
                      >
                        {nb.name}
                        {note.notebookId === nb.id && <Check size={13} className="text-brand-600" />}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                {onConvert && (
                  <DropdownMenuItem onClick={() => onConvert(note)} className="gap-2 text-body">
                    <LibraryBig size={14} />
                    转为知识卡片
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => exportNoteMd(note)} className="gap-2 text-body">
                  <Download size={14} />
                  导出 .md
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={startDelete} className="gap-2 text-body text-red focus:text-red">
                  <Trash2 size={14} />
                  删除
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>

          {/* 行 2：标题（truncate 在外层块上生效，内层 AutoLink 识别链接） */}
          <div className="mt-1.5 truncate text-md font-semibold leading-5 text-ink-900">
            <AutoLink text={note.title} />
          </div>

          {/* 行 3：摘要 */}
          <div className="mt-1 line-clamp-2 text-body leading-5 text-ink-500">
            {excerpt}
          </div>

          {/* 行 4：时间 · 字数 */}
          <div className="mt-1.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
            {relTime(note.updatedAt)} · {wc} 字
          </div>
        </motion.div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-44 rounded-md" onClick={(e) => e.stopPropagation()}>
        <ContextMenuItem onClick={() => togglePin(note.id)} className="gap-2 text-body">
          {note.pinned ? <PinOff size={14} /> : <Pin size={14} />}
          {note.pinned ? '取消置顶' : '置顶'}
        </ContextMenuItem>
        <ContextMenuSub>
          <ContextMenuSubTrigger className="gap-2 text-body">
            <Palette size={14} />
            改色
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-40 rounded-md">
            {NOTE_COLORS.map((c) => (
              <ContextMenuItem
                key={c.key}
                onClick={() => updateNote(note.id, { color: c.key === 'white' ? undefined : c.light })}
                className="flex items-center gap-2 text-body"
              >
                <ColorDot color={c} />
                {c.label}
                {(note.color ?? undefined) === (c.key === 'white' ? undefined : c.light) && (
                  <Check size={13} className="ml-auto text-brand-600" />
                )}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        <ContextMenuSub>
          <ContextMenuSubTrigger className="gap-2 text-body">
            <FolderInput size={14} />
            移动到
          </ContextMenuSubTrigger>
          <ContextMenuSubContent className="w-40 rounded-md">
            {notebooks.map((nb) => (
              <ContextMenuItem
                key={nb.id}
                onClick={() => {
                  updateNote(note.id, { notebookId: nb.id })
                  notify.success(`已移动到「${nb.name}」`)
                }}
                className="flex items-center justify-between text-body"
              >
                {nb.name}
                {note.notebookId === nb.id && <Check size={13} className="text-brand-600" />}
              </ContextMenuItem>
            ))}
          </ContextMenuSubContent>
        </ContextMenuSub>
        {onConvert && (
          <ContextMenuItem onClick={() => onConvert(note)} className="gap-2 text-body">
            <LibraryBig size={14} />
            转为知识卡片
          </ContextMenuItem>
        )}
        <ContextMenuItem onClick={() => exportNoteMd(note)} className="gap-2 text-body">
          <Download size={14} />
          导出 .md
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem variant="destructive" onClick={startDelete} className="gap-2 text-body">
          <Trash2 size={14} />
          删除
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}

/* memo：父级重渲染（选中切换、渐进追加等）时，未变化的行跳过渲染 */
export default memo(NoteListCard)
