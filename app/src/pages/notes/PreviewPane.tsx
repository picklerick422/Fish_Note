/**
 * 编辑器预览区（Markdown 渲染 + 可点击待办）。
 * 独立成模块供 EditorPane 按需懒加载：vendor-markdown（约 330KB）不进入便签页首屏路径。
 */
import { memo, useMemo, type RefObject } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'

// ReactMarkdown 插件数组固定为模块级常量，避免每次渲染换引用
const REMARK_PLUGINS = [remarkGfm]
const REHYPE_PLUGINS = [rehypeHighlight]

export default memo(function PreviewPane({
  content,
  onToggleTask,
  scrollRef,
  onScroll,
}: {
  content: string
  onToggleTask: (lineIdx: number | undefined, seq: number) => void
  scrollRef: RefObject<HTMLDivElement | null>
  onScroll: () => void
}) {
  // components 依赖 content：内容变化时重建以重置复选框序号
  const components = useMemo<Components>(() => {
    let checkboxSeq = 0
    return {
      input: ({ node, disabled, ...rest }) => {
        if (rest.type !== 'checkbox') return <input disabled={disabled} {...rest} />
        const seq = checkboxSeq++
        const line = node?.position?.start.line ? node.position.start.line - 1 : undefined
        return (
          <input {...rest} className="cursor-pointer" onChange={() => onToggleTask(line, seq)} />
        )
      },
    }
    // content 是有意依赖：内容变化时重建 components 以重置 checkboxSeq
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onToggleTask, content])
  return (
    <div ref={scrollRef} onScroll={onScroll} className="h-full overflow-auto px-7 py-6">
      <div className="markdown-body">
        <ReactMarkdown remarkPlugins={REMARK_PLUGINS} rehypePlugins={REHYPE_PLUGINS} components={components}>
          {content || '*暂无内容*'}
        </ReactMarkdown>
      </div>
    </div>
  )
})
