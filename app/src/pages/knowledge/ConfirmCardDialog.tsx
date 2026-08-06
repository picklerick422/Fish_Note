import { useEffect, useRef, useState } from 'react'
import { Loader2, Sparkles } from 'lucide-react'
import type { KnowledgeLevel, KnowledgeSource } from '@/types'
import { KNOWLEDGE_LEVELS, DEFAULT_KNOWLEDGE_LEVEL } from '@/types'
import { getAIProvider, isAIReady } from '@/ai'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import { cn } from '@/lib/utils'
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
  /** 原始素材正文（便签 markdown / AI 答案 / 卡片源文本） */
  raw: string
  /** 原始标题（AI 未就绪时的兜底标题） */
  rawTitle: string
  /** 来源元数据 */
  source: KnowledgeSource
  /** 已有分类（供 datalist 自动补全） */
  categories: string[]
  /** 初始提炼级别（重新提炼时传卡片当前级别；默认 standard） */
  defaultLevel?: KnowledgeLevel
  /** 确认保存：返回标题/分类/关键词/正文字符串 + 所选提炼级别 */
  onConfirm: (title: string, category: string, tags: string[], contentMarkdown: string, level: KnowledgeLevel) => void
}

/**
 * 沉淀确认面板：AI 按提炼级别（精简/标准/深入/专家）提炼标题/摘要/分类/关键词/分析/拓展作为预填，
 * 用户确认可改后保存。便签转卡 / 回忆书答案收藏 / 知识卡片重新提炼共用。
 * 深入/专家级别将 AI 的「深入分析」「拓展延伸」预填进正文字段（置于原始素材前），用户可改可删。
 */
export default function ConfirmCardDialog({
  open,
  onOpenChange,
  raw,
  rawTitle,
  source,
  categories,
  defaultLevel,
  onConfirm,
}: ConfirmCardDialogProps) {
  const [title, setTitle] = useState('')
  const [category, setCategory] = useState('')
  const [tagsText, setTagsText] = useState('')
  const [summary, setSummary] = useState('')
  const [content, setContent] = useState('')
  const [level, setLevel] = useState<KnowledgeLevel>(defaultLevel ?? DEFAULT_KNOWLEDGE_LEVEL)
  const [loading, setLoading] = useState(false)
  const [aiReady] = useState(() => isAIReady())
  const reqRef = useRef(0)

  // 打开时重置并触发 AI 提炼；切换提炼级别会重置预填并重跑（级别即一次完整重提炼）。
  // 每次打开都以 defaultLevel 重置级别（避免上次会话残留——重新提炼换卡时级别必须跟随卡片）
  const prevOpen = useRef(false)
  useEffect(() => {
    if (!open) {
      prevOpen.current = false
      return
    }
    const justOpened = !prevOpen.current
    prevOpen.current = true
    const req = ++reqRef.current
    if (justOpened) {
      setTitle(rawTitle)
      setCategory('')
      setTagsText('')
      setSummary('')
      setContent(raw)
      const nextLevel = defaultLevel ?? DEFAULT_KNOWLEDGE_LEVEL
      setLevel(nextLevel)
      // 级别变化会再触发一次本 effect 运行（justOpened=false）去提炼；级别未变则直接往下提炼
      if (nextLevel !== level) return
    }
    if (!aiReady || !raw.trim()) {
      setLoading(false)
      return
    }
    setLoading(true)
    getAIProvider()
      .extractKnowledge({ raw: raw.slice(0, 4000), sourceHint: sourceHintText(source), level })
      .then((d) => {
        if (reqRef.current !== req) return
        setTitle(d.title || rawTitle)
        setCategory(d.category)
        setTagsText(d.keywords.join(', '))
        setSummary(d.summary)
        // 正文 = 原始素材 +（深入起）深入分析 +（专家）拓展延伸，分析/拓展置于素材前
        const parts: string[] = []
        if (d.analysis?.trim()) parts.push(`## 深入分析\n${d.analysis.trim()}`)
        if (d.expand?.trim()) parts.push(`## 拓展延伸\n${d.expand.trim()}`)
        parts.push(raw)
        setContent(parts.join('\n\n'))
        // 记录 AI 交互历史（输出格式化为可读 Markdown，避免对象 JSON 单行）
        useInteractionHistoryStore.getState().addRecord({
          category: 'knowledge',
          input: raw.slice(0, 200),
          output: `**${d.title || rawTitle}**（${KNOWLEDGE_LEVELS.find((l) => l.value === level)?.label ?? level}）\n\n${d.summary ? `> ${d.summary}\n\n` : ''}${d.analysis ? `## 深入分析\n${d.analysis.slice(0, 200)}…\n\n` : ''}${d.expand ? `## 拓展延伸\n${d.expand.slice(0, 200)}…\n\n` : ''}${d.keywords.length > 0 ? `关键词：${d.keywords.map((k) => `\`${k}\``).join(' ')}` : ''}`,
          metadata: { source, level },
        })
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
  }, [open, aiReady, raw, rawTitle, level])

  const confirm = () => {
    const tags = tagsText
      .split(/[,，\s]+/)
      .map((t) => t.trim().replace(/^#/, ''))
      .filter(Boolean)
    // 摘要以引用块置于正文顶部，正文为原始素材（深入/专家已含分析/拓展）
    const body = summary.trim() ? `> ${summary.trim()}\n\n${content}` : content
    onConfirm(title.trim() || '未命名知识卡', category.trim(), tags, body, level)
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
            AI 已按所选深度预填标题 / 分类 / 摘要，可修改后保存；原内容保留在你的便签 / 对话中。
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-2.5 py-1">
          {/* 提炼级别：由简入深，切换会重跑提炼 */}
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-sm text-ink-500">提炼深度</span>
            <div className="flex rounded-md bg-subtle p-0.5">
              {KNOWLEDGE_LEVELS.map((l) => (
                <button
                  key={l.value}
                  type="button"
                  onClick={() => setLevel(l.value)}
                  className={cn(
                    'h-6 rounded-sm px-2 text-xs font-medium transition-colors',
                    level === l.value ? 'bg-ai-500 text-white shadow-card' : 'text-ink-500 hover:text-ink-900',
                  )}
                >
                  {l.label}
                </button>
              ))}
            </div>
          </div>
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
            placeholder="摘要（将置于正文顶部引用）"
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
