import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { cn } from '@/lib/utils'
import { openExternalLink } from '@/lib/external'

interface MarkdownRendererProps {
  children: string
  className?: string
  /** 是否启用代码高亮（流式输出中可关闭，避免 highlight.js 高频重新分词） */
  highlight?: boolean
}

/**
 * 统一 Markdown 渲染入口（gfm + 代码高亮，样式见 index.css .markdown-body）。
 * 链接统一拦截：点击经 openExternalLink（鸿蒙壳内调起系统默认浏览器，浏览器内新标签），
 * target=_blank 作为键盘激活/中键等场景的兜底；autolinkLiterals 让正文里的裸 URL 也自动成链接。
 */
const markdownComponents: Components = {
  a: ({ href, children }) => (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => {
        if (href && /^https?:\/\//i.test(href)) {
          e.preventDefault()
          openExternalLink(href)
        }
      }}
    >
      {children}
    </a>
  ),
}

function MarkdownRenderer({ children, className, highlight = true }: MarkdownRendererProps) {
  return (
    <div className={cn('markdown-body', className)}>
      <ReactMarkdown
        remarkPlugins={[[remarkGfm, { autolinkLiterals: true }]]}
        rehypePlugins={highlight ? [[rehypeHighlight, { ignoreMissing: true }]] : []}
        components={markdownComponents}
      >
        {children}
      </ReactMarkdown>
    </div>
  )
}

/* memo：父组件重渲染（如流式计时器 tick）时，只要 children/className/highlight 未变就跳过
 * react-markdown 解析与 highlight.js 分词。 */
export default memo(MarkdownRenderer)
