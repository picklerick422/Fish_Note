import { lazy, Suspense } from 'react'
import type { NoteSource } from '@/types'

/**
 * 回忆书回答正文渲染（引用 chip + Markdown）。
 * 渲染内核按需懒加载（react-markdown + highlight.js 约 330KB 不进回忆书首屏同步路径）。
 */
const AnswerMarkdownBody = lazy(() => import('./AnswerMarkdownBody'))

interface AnswerMarkdownProps {
  text: string
  sources?: NoteSource[]
  onOpenSource: (noteId: string) => void
  className?: string
}

export default function AnswerMarkdown({ text, sources, onOpenSource, className }: AnswerMarkdownProps) {
  return (
    <Suspense
      fallback={<div aria-busy="true" className={className ? `markdown-body ${className}` : 'markdown-body'} />}
    >
      <AnswerMarkdownBody text={text} sources={sources} onOpenSource={onOpenSource} className={className} />
    </Suspense>
  )
}
