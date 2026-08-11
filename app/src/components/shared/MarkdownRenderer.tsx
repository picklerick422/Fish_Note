import { lazy, Suspense, memo } from 'react'
import { cn } from '@/lib/utils'

/**
 * 统一 Markdown 渲染入口（gfm + 代码高亮，样式见 index.css .markdown-body）。
 * 渲染内核（react-markdown + highlight.js，约 330KB）按需懒加载：
 * Notes/知识库/首页等页面切换不再同步等待该 chunk，真正渲染 Markdown 时才加载。
 * 链接统一拦截逻辑见 MarkdownBody。
 */
const MarkdownBody = lazy(() => import('./MarkdownBody'))

interface MarkdownRendererProps {
  children: string
  className?: string
  /** 是否启用代码高亮（流式输出中可关闭，避免 highlight.js 高频重新分词） */
  highlight?: boolean
}

function MarkdownRenderer({ children, className, highlight = true }: MarkdownRendererProps) {
  return (
    <div className={cn('markdown-body', className)}>
      <Suspense fallback={<div aria-busy="true" className="min-h-[36px]" />}>
        <MarkdownBody highlight={highlight}>{children}</MarkdownBody>
      </Suspense>
    </div>
  )
}

/* memo：父组件重渲染（如流式计时器 tick）时，只要 children/className/highlight 未变就跳过
 * react-markdown 解析与 highlight.js 分词。 */
export default memo(MarkdownRenderer)
