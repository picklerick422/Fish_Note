import { useEffect, useRef, useState } from 'react'
import { Loader2, Sparkles } from 'lucide-react'
import type { KnowledgeSource } from '@/types'
import { getAIProvider, isAIReady } from '@/ai'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

interface ConfirmCardDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  /** 原始素材正文（便签 markdown / AI 答案） */
  raw: string
  /** 原始标题（AI 未就绪时的兜底标题） */
  rawTitle: string
  /** 来源元数据 */
  source: KnowledgeSource
  /** 已有分类（供 datalist 自动补全） */
  categories: string[]
  onConfirm: (title: string, category: string, tags: string[], contentMarkdown: string) => void
}

/**
 * 沉淀确认面板：AI 提炼标题/摘要/分类/关键词作为预填，用户确认可改后保存。
 * 便签转卡 / 回忆书答案收藏共用。
 */
export default function ConfirmCardDialog({ open, onOpenChange, raw, rawTitle, source, categories, onConfirm }: ConfirmCardDialogProps) {
  const [title, setTitle] = useState('')
  const [category, setCategory] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [summary, setSummary] = useState('')
  const [content, setContent] = useState('')
  const [loading, setLoading] = useState(false)
  const [aiReady] = useState(() => isAIReady())
  const reqRef = useRef(0)

  // 打开时重置并触发 AI 提炼
  useEffect(() => {
    if (!open) return
    const req = ++reqRef.current
    setTitle(rawTitle)
    setCategory('')
    setTagsText('')
    setSummary('')
    setContent(raw)
    if (!aiReady || !raw.trim()) {
      setLoading(false)
      return
    }
    setLoading(true)
    getAIProvider()
      .extractKnowledge({ raw: raw.slice(0, 4000), sourceHint: sourceHintText(source) })
      .then((d) => {
        if (reqRef.current !== req) return
        setTitle(d.title || rawTitle)
        setCategory(d.category)
        setTagsText(d.keywords.join(', '))
        setSummary(d.summary)
      })
      .catch(() => {
        if (reqRef.current !== req) return
        /* AI 失败保留兜底值，用户仍可手动填写保存 */
      })
      .finally(() => {
        if (reqRef.current === req) setLoading(false)
      })
    // source 为父组件每次渲染新建的对象字面量，不能进依赖（否则弹窗打开期间父组件重渲染会反复触发提炼）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, aiReady, raw, rawTitle])

  const confirm = () => {
    const tags = tagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim().replace(/^#/, ''))
      .filter(Boolean)
    // 摘要以引用块置于正文顶部，正文为原始素材
    const body = summary.trim() ? `> ${summary.trim()}\n\n${content}` : content
    onConfirm(title.trim() || '未命名知识卡', category.trim(), tags, body)
    onOpenChange(false)
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-lg rounded-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-md font-semibold">
            {loading ? (
              <>
                <Loader2 size={16} className="animate-spin text-ai-500" />
                正在提炼知识…
              </>
            ) : (
              <Sparkles size={16} className="text-ai-500" />
            )}
            沉淀为知识卡片
          </DialogTitle>
          <DialogDescription className="text-sm text-ink-500">
            AI 已预填标题 / 分类 / 摘要，可修改后保存；原内容保留在你的便签 / 对话中。
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-2.5 py-1">
          <div className="flex items-center gap-2">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="卡片标题"
              className="h-8 flex-1 rounded-sm border border-line bg-surface px-2.5 text-body font-medium text-ink-800 outline-none focus:border-brand-500"
            />
          </div>
          <div className="flex items-center gap-2">
            <div className="relative flex-1">
              <input
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                list="confirm-card-categories"
                placeholder="分类（可新建）"
                className="h-7 w-full rounded-sm border border-line bg-surface px-2.5 text-sm text-ink-700 outline-none focus:border-brand-500"
              />
              <datalist id="confirm-card-categories">
                {categories.map((c) => (
                  <option key={c} value={c} />
                ))}
              </datalist>
            </div>
            <input
              value={tagsText}
              onChange={(e) => setTagsText(e.target.value)}
              placeholder="关键词 / 标签（逗号分隔）"
              className="h-7 flex-1 rounded-sm border border-line bg-surface px-2.5 text-sm text-ink-700 outline-none focus:border-brand-500"
            />
          </div>
          <textarea
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            rows={2}
            placeholder="一句话摘要（将置于正文顶部）"
            className="resize-none rounded-sm border border-line bg-surface px-2.5 py-1.5 text-sm text-ink-700 outline-none focus:border-brand-500"
          />
          <textarea
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={7}
            placeholder="卡片正文（Markdown）…"
            className="resize-none rounded-sm border border-line bg-surface px-2.5 py-1.5 font-mono text-sm text-ink-700 outline-none focus:border-brand-500"
          />
        </div>

        <DialogFooter>
          <Button variant="ghost" size="sm" className="h-7 rounded-sm text-ink-500 hover:text-ink-900" onClick={() => onOpenChange(false)}>
            取消
          </Button>
          <Button size="sm" className="h-7 rounded-sm bg-ai-500 text-white hover:bg-ai-600" onClick={confirm}>
            保存为知识卡片
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

function sourceHintText(source: KnowledgeSource): string {
  switch (source.type) {
    case 'note':
      return '来源：便签转卡'
    case 'chat':
      return '来源：回忆书 AI 回答'
    case 'file':
      return `来源：文件导入（${source.fileName ?? '未知文件'}）`
    default:
      return '来源：手动整理'
  }
}
