import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { openExternalLink } from '@/lib/external'

/**
 * Markdown 渲染内核（供 MarkdownRenderer 按需懒加载）：
 * gfm + 代码高亮，样式由外层 .markdown-body 提供。
 * 独立成模块是为了把 vendor-markdown（react-markdown + highlight.js，约 330KB）
 * 从各页面首屏的同步依赖中拆出 —— 仅在真正渲染 Markdown 时才加载该 chunk。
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

export default function MarkdownBody({ children, highlight }: { children: string; highlight?: boolean }) {
  return (
    <ReactMarkdown
      remarkPlugins={[[remarkGfm, { autolinkLiterals: true }]]}
      rehypePlugins={highlight ? [[rehypeHighlight, { ignoreMissing: true }]] : []}
      components={markdownComponents}
    >
      {children}
    </ReactMarkdown>
  )
}
