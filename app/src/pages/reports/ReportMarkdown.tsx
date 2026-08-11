import { lazy, Suspense } from 'react'

/**
 * 阅读视图专用 Markdown 渲染（reports.md B 中栏）。
 * 渲染内核按需懒加载（react-markdown + highlight.js 约 330KB 不进报告页首屏同步路径）。
 */
const ReportMarkdownBody = lazy(() => import('./ReportMarkdownBody'))

export default function ReportMarkdown({ markdown, stagger = true }: { markdown: string; stagger?: boolean }) {
  return (
    <Suspense fallback={<div aria-busy="true" className="min-h-[120px]" />}>
      <ReportMarkdownBody markdown={markdown} stagger={stagger} />
    </Suspense>
  )
}
