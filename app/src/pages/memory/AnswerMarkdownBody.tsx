import { useMemo, type ReactNode } from 'react'
import ReactMarkdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { useNotePreview } from '@/hooks/useNotePreview'
import type { NoteSource } from '@/types'
import { openExternalLink } from '@/lib/external'

/**
 * 回忆书回答正文渲染内核（供 AnswerMarkdown 懒加载）：
 * 与共享 MarkdownRenderer 同一套 .markdown-body 排版，但会把正文中出现的
 * 来源便签标题（如 **3月5日日报**）替换为可交互的内联引用 chip ——
 * hover 浮现统一便签预览小窗（NotePreviewLayer），点击打开溯源 Drawer。
 */

/** 把来源标题出现的位置改写成 #cite-<noteId> 锚点链接，供自定义 a 渲染器识别 */
function linkifyCitations(text: string, sources: NoteSource[]): string {
  let out = text
  const sorted = [...sources].sort((a, b) => b.title.length - a.title.length)
  const linked = new Set<string>()
  const toLink = (s: NoteSource) => {
    const safe = s.title.replace(/[[\]()]/g, '').trim().slice(0, 40) || '便签'
    return `[${safe}](#cite-${s.noteId})`
  }
  // 第一遍：替换加粗标题（mock 回答的引用格式为 **标题**）
  for (const s of sorted) {
    const bold = `**${s.title}**`
    if (s.title && out.includes(bold)) {
      out = out.split(bold).join(toLink(s))
      linked.add(s.noteId)
    }
  }
  // 第二遍：替换首次出现的裸标题。只用 indexOf 会命中正文任意位置的
  // 同名短串（含代码块/URL/更长词语），故用「独立词边界」正则约束。
  for (const s of sorted) {
    if (linked.has(s.noteId) || !s.title) continue
    const escaped = s.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const re = new RegExp(`(^|[^\\w\\u4e00-\\u9fff#])${escaped}(?=$|[^\\w\\u4e00-\\u9fff])`)
    const m = re.exec(out)
    if (m && m.index !== undefined) {
      const start = m.index + m[1].length
      out = out.slice(0, start) + toLink(s) + out.slice(start + s.title.length)
    }
  }
  return out
}

interface CitationChipProps {
  noteId: string
  children: ReactNode
  onOpenSource: (noteId: string) => void
}

/** 内联引用 chip：绿点 + 标题胶囊；hover 浮现统一预览小窗；点击打开来源 Drawer */
function CitationChip({ noteId, children, onOpenSource }: CitationChipProps) {
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(noteId)
  return (
    <button
      {...preview}
      type="button"
      onClick={() => onOpenSource(noteId)}
      className="mx-0.5 inline-flex translate-y-[-1px] cursor-pointer items-center gap-1 rounded-full bg-brand-50 px-2 py-px align-baseline text-sm font-medium leading-[18px] text-brand-700 transition-colors duration-150 hover:bg-brand-100"
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-brand-500" />
      {children}
    </button>
  )
}

interface AnswerMarkdownBodyProps {
  text: string
  sources?: NoteSource[]
  onOpenSource: (noteId: string) => void
  className?: string
}

export default function AnswerMarkdownBody({ text, sources, onOpenSource, className }: AnswerMarkdownBodyProps) {
  const content = useMemo(
    () => (sources && sources.length > 0 ? linkifyCitations(text, sources) : text),
    [text, sources],
  )
  return (
    <div className={className ? `markdown-body ${className}` : 'markdown-body'}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        components={{
          a: ({ href, children }) => {
            if (href?.startsWith('#cite-')) {
              return (
                <CitationChip noteId={href.slice('#cite-'.length)} onOpenSource={onOpenSource}>
                  {children}
                </CitationChip>
              )
            }
            return (
              <a
                href={href}
                target="_blank"
                rel="noopener noreferrer"
                onClick={(e) => {
                  if (href && /^https?:\/\//i.test(href)) {
                    // 点击经外部链接出口：壳内调起系统默认浏览器，浏览器内新标签打开
                    e.preventDefault()
                    openExternalLink(href)
                  }
                }}
              >
                {children}
              </a>
            )
          },
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  )
}
