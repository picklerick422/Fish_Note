import { useNavigate } from 'react-router'
import { FileText, FilePlus2, FolderOpen, Link2, Link2Off, MessagesSquare, NotebookPen, Pin, PinOff, Plus, Sparkles, Trash2, Pencil } from 'lucide-react'
import type { Note } from '@/types'
import { KNOWLEDGE_LEVELS } from '@/types'
import { cn } from '@/lib/utils'
import { relTime } from '@/lib/date'
import { openFileInShell, openFolderInShell } from '@/lib/external'
import { getRelatedTargets, setRelatedIds, unlinkRelated } from '@/lib/related'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import EmptyState from '@/components/shared/EmptyState'
import { Button } from '@/components/ui/button'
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
import { useState } from 'react'
import LinkPickerDialog, { KindBadge } from './LinkPickerDialog'

const SOURCE_ICON = {
  manual: FilePlus2,
  note: NotebookPen,
  chat: MessagesSquare,
  file: FileText,
} as const

const SOURCE_LABEL = {
  manual: '手动新建',
  note: '转自便签',
  chat: '收藏自回忆书',
  file: '文件导入',
} as const

interface CardDetailProps {
  card: Note
  onEdit: () => void
  onDelete: (id: string) => void
  onTogglePin: (id: string) => void
  /** 重新提炼（换提炼级别重跑 AI，覆盖卡片内容） */
  onReextract: () => void
}

function fmtDate(iso: string): string {
  const d = new Date(iso)
  return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`
}

/** 知识卡片详情（右侧）：来源徽标 + 分类/标签 + 关联 + Markdown 正文 + 操作 */
export default function CardDetail({ card, onEdit, onDelete, onTogglePin, onReextract }: CardDetailProps) {
  const navigate = useNavigate()
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pickerOpen, setPickerOpen] = useState(false)
  const SourceIcon = card.source ? SOURCE_ICON[card.source.type] : SOURCE_ICON.manual
  const sourceLabel = card.source ? SOURCE_LABEL[card.source.type] : SOURCE_LABEL.manual
  // 双向关联（出链 + 入链），已删除目标自动过滤
  const related = getRelatedTargets(card.id)
  const jumpToTarget = (t: Note) => {
    navigate(t.kind === 'knowledge' ? `/knowledge?open=${t.id}` : `/notes?open=${t.id}`)
  }

  const jumpToSource = () => {
    if (card.source?.type === 'note' && card.source.refId) {
      navigate(`/notes?open=${card.source.refId}`)
    }
  }

  /** 打开源文件所在文件夹（壳内 fishnote://openFolder 桥，拉起系统文件管理器） */
  const openSourceFolder = () => {
    if (card.source?.sourcePath) openFolderInShell(card.source.sourcePath)
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      {/* 详情栏是窗口最右侧：壳内窗口三键浮在右上角，右内边距要给它们让位
          （浏览器里 --system-btn-width = 0px，等于原来的 px-4） */}
      <div
        className="flex items-center gap-2 pb-2 pl-4 pt-3"
        style={{ paddingRight: 'calc(1rem + var(--system-btn-width, 0px))' }}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <h2 className="truncate text-lg font-semibold text-ink-900">{card.title}</h2>
          {card.pinned && <Pin size={15} className="shrink-0 text-ai-500" />}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="sm" className="h-7 gap-1.5 rounded-sm px-2 text-ink-500 hover:text-ink-900" onClick={() => onTogglePin(card.id)}>
            {card.pinned ? <PinOff size={14} /> : <Pin size={14} />}
          </Button>
          <Button variant="ghost" size="sm" className="h-7 gap-1.5 rounded-sm px-2 text-ai-600 hover:bg-ai-50 hover:text-ai-700" onClick={onReextract}>
            <Sparkles size={14} />
            重新提炼
          </Button>
          <Button variant="ghost" size="sm" className="h-7 gap-1.5 rounded-sm px-2 text-ink-500 hover:text-brand-600" onClick={onEdit}>
            <Pencil size={14} />
            编辑
          </Button>
          <Button variant="ghost" size="sm" className="h-7 gap-1.5 rounded-sm px-2 text-ink-500 hover:text-red-600" onClick={() => setConfirmOpen(true)}>
            <Trash2 size={14} />
            删除
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5 px-4 pb-2">
        <span className="inline-flex h-6 items-center gap-1.5 rounded-full bg-subtle px-2.5 text-sm text-ink-500" title={sourceLabel}>
          <SourceIcon size={13} className="text-ink-400" />
          {sourceLabel}
        </span>
        {card.source?.type === 'file' && card.source.fileName && (
          <span className="inline-flex h-6 items-center rounded-full bg-subtle px-2.5 text-sm text-ink-500" title="来源文件">
            {card.source.fileName}
          </span>
        )}
        {card.source?.type === 'file' && card.source.fileUri && (
          <button
            type="button"
            onClick={() => card.source?.fileUri && openFileInShell(card.source.fileUri)}
            className="inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-sm text-ai-600 transition-colors hover:bg-ai-50"
            title="用系统默认应用打开源文件"
          >
            <FileText size={13} />
            打开源文件
          </button>
        )}
        {card.source?.type === 'file' && card.source.sourcePath && (
          <button
            type="button"
            onClick={openSourceFolder}
            className="inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-sm text-ai-600 transition-colors hover:bg-ai-50"
            title="在系统文件管理器中打开源文件所在文件夹"
          >
            <FolderOpen size={13} />
            打开所在文件夹
          </button>
        )}
        {card.category?.trim() && (
          <span className="inline-flex h-6 items-center rounded-full bg-ai-50 px-2.5 text-sm font-medium text-ai-600">{card.category}</span>
        )}
        {card.source?.aiLevel && (
          <span
            className="inline-flex h-6 items-center rounded-full bg-subtle px-2.5 text-sm text-ink-500"
            title="AI 提炼深度（重新提炼可调整）"
          >
            {KNOWLEDGE_LEVELS.find((l) => l.value === card.source?.aiLevel)?.label ?? card.source.aiLevel}级
          </span>
        )}
        {card.tags.map((t) => (
          <span key={t} className="inline-flex h-6 items-center rounded-full bg-subtle px-2.5 text-sm text-ink-500">
            #{t}
          </span>
        ))}
        {card.source?.type === 'note' && card.source.refId && (
          <button
            type="button"
            onClick={jumpToSource}
            className="inline-flex h-6 items-center gap-1 rounded-full px-2.5 text-sm text-ai-600 transition-colors hover:bg-ai-50"
          >
            <NotebookPen size={13} />
            查看原便签
          </button>
        )}
        <span className="ml-auto text-sm text-ink-400">{relTime(card.updatedAt)} · 创建于 {fmtDate(card.createdAt)}</span>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-6">
        {/* 双向关联：出链 + 入链（对方指向当前卡片时反向查询得出） */}
        <div className="mb-3">
          <div className="flex items-center gap-1.5 px-1 pb-1.5">
            <Link2 size={13} className="text-ink-400" />
            <span className="text-xs font-medium text-ink-400">关联</span>
            <Button
              variant="ghost"
              size="sm"
              className="ml-auto h-6 gap-1 rounded-sm px-2 text-xs text-ai-600 hover:bg-ai-50 hover:text-ai-700"
              onClick={() => setPickerOpen(true)}
            >
              <Plus size={13} />
              添加关联
            </Button>
          </div>
          {related.length === 0 ? (
            <p className="px-1 text-xs text-ink-400">尚未关联其他卡片或便签</p>
          ) : (
            <div className="flex flex-wrap gap-1.5">
              {related.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => jumpToTarget(t)}
                  className="group inline-flex h-6 max-w-full items-center gap-1.5 rounded-full bg-subtle px-2 text-sm text-ink-700 transition-colors hover:bg-ai-50 hover:text-ai-700"
                  title={`跳转到「${t.title}」`}
                >
                  <KindBadge kind={t.kind} className="h-5 rounded-full bg-transparent p-0" />
                  <span className="truncate">{t.title}</span>
                  <span
                    className="hidden shrink-0 group-hover:block"
                    title="解除关联"
                  >
                    <Link2Off
                      size={12}
                      className="text-red-400 transition-colors hover:text-red-500"
                      onClick={(e) => {
                        e.stopPropagation()
                        unlinkRelated(card.id, t.id)
                      }}
                    />
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>

        <div className={cn('rounded-lg border border-line bg-surface p-4')}>
          {card.contentMarkdown.trim() ? (
            <MarkdownRenderer>{card.contentMarkdown}</MarkdownRenderer>
          ) : (
            <p className="text-sm text-ink-400">（卡片正文为空）</p>
          )}
        </div>
      </div>

      <LinkPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        currentId={card.id}
        alreadyLinked={related.map((t) => t.id)}
        onConfirm={(ids) => {
          // 选择器只列未关联项，这里直接并入现有出链
          const merged = [...new Set([...(card.relatedIds ?? []), ...ids])]
          setRelatedIds(card.id, merged)
        }}
      />

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent className="max-w-[380px] rounded-lg">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-md font-semibold">删除知识卡片「{card.title}」？</AlertDialogTitle>
            <AlertDialogDescription className="text-sm text-ink-500">
              卡片将移入回收站，可在便签页回收站中恢复。删除后其便签来源不受影响。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-md">取消</AlertDialogCancel>
            <AlertDialogAction className="rounded-md bg-red-600 text-white hover:bg-red-500" onClick={() => onDelete(card.id)}>
              <Trash2 size={14} />
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}

/** 未选中卡片时的右侧空态 */
export function CardDetailEmpty({ onNew }: { onNew?: () => void }) {
  return (
    <div className="flex h-full items-center justify-center">
      <EmptyState
        image="./empty-knowledge.svg"
        imageWidth={240}
        title="选择一张知识卡片"
        description="从左侧列表选择卡片查看详情，或新建一张卡片"
        action={
          onNew ? (
            <Button onClick={onNew} className="rounded-sm">
              <Plus size={16} />
              新建卡片
            </Button>
          ) : undefined
        }
      />
    </div>
  )
}
