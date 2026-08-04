import { useRef, useState } from 'react'
import { Check, X } from 'lucide-react'
import type { Note } from '@/types'
import { Button } from '@/components/ui/button'
import SegmentedControl from '@/components/shared/SegmentedControl'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import MarkdownEditor from '@/pages/notes/MarkdownEditor'

export interface CardEditorSave {
  title: string
  category: string
  tags: string[]
  contentMarkdown: string
}

interface CardEditorProps {
  card: Note
  /** 已有分类（供 datalist 自动补全） */
  categories: string[]
  onSave: (patch: CardEditorSave) => void
  onCancel: () => void
}

/** 知识卡片编辑器：标题 / 分类 / 标签 + 复用便签的 MarkdownEditor 源码编辑（带编辑/预览切换） */
export default function CardEditor({ card, categories, onSave, onCancel }: CardEditorProps) {
  const [title, setTitle] = useState(card.title)
  const [category, setCategory] = useState(card.category ?? '')
  const [tagsText, setTagsText] = useState(card.tags.join(', '))
  const [content, setContent] = useState(card.contentMarkdown)
  const [mode, setMode] = useState<'edit' | 'preview'>('edit')
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)

  const save = () => {
    const tags = tagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim().replace(/^#/, ''))
      .filter(Boolean)
    onSave({
      title: title.trim() || '未命名知识卡',
      category: category.trim(),
      tags,
      contentMarkdown: content,
    })
  }

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <div className="flex items-center gap-2 border-b border-line px-4 py-2.5">
        <SegmentedControl
          size="sm"
          options={[
            { value: 'edit', label: '编辑' },
            { value: 'preview', label: '预览' },
          ]}
          value={mode}
          onChange={setMode}
        />
        <div className="ml-auto flex items-center gap-2">
          <Button variant="ghost" size="sm" className="h-7 gap-1.5 rounded-sm px-3 text-ink-500 hover:text-ink-900" onClick={onCancel}>
            <X size={14} />
            取消
          </Button>
          <Button size="sm" className="h-7 gap-1.5 rounded-sm bg-ai-500 text-white hover:bg-ai-600" onClick={save}>
            <Check size={14} />
            保存
          </Button>
        </div>
      </div>

      <div className="flex flex-col gap-2 px-4 py-3">
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="卡片标题"
          className="h-8 rounded-sm border border-line bg-surface px-2.5 text-body font-medium text-ink-800 outline-none focus:border-brand-500"
        />
        <div className="flex items-center gap-2">
          <div className="relative flex-1">
            <input
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              list="knowledge-categories"
              placeholder="分类（可新建）"
              className="h-7 w-full rounded-sm border border-line bg-surface px-2.5 text-sm text-ink-700 outline-none focus:border-brand-500"
            />
            <datalist id="knowledge-categories">
              {categories.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
          </div>
          <input
            value={tagsText}
            onChange={(e) => setTagsText(e.target.value)}
            placeholder="标签（逗号分隔）"
            className="h-7 flex-1 rounded-sm border border-line bg-surface px-2.5 text-sm text-ink-700 outline-none focus:border-brand-500"
          />
        </div>
      </div>

      <div className="min-h-0 flex-1">
        {mode === 'preview' ? (
          <div className="h-full overflow-y-auto px-4 py-3">
            <div className="rounded-lg border border-line bg-surface p-4">
              {content.trim() ? (
                <MarkdownRenderer>{content}</MarkdownRenderer>
              ) : (
                <p className="text-sm text-ink-400">（卡片正文为空）</p>
              )}
            </div>
          </div>
        ) : (
          <MarkdownEditor
            value={content}
            onChange={setContent}
            textareaRef={textareaRef}
            aiEnabled={false}
            aiReady={false}
            onShortcutOp={() => false}
            placeholder="卡片正文（Markdown）…"
          />
        )}
      </div>
    </div>
  )
}
