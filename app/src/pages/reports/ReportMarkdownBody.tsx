import { useMemo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeHighlight from 'rehype-highlight'
import { motion } from 'framer-motion'
import { tocId } from './reportUtils'
import ReportTimeline from './ReportTimeline'
import type { TimelineSegment } from '@/lib/dailyCaptureReport'

/**
 * 阅读视图专用 Markdown 渲染内核（reports.md B 中栏，供 ReportMarkdown 懒加载）：
 * - h2/h3 注入锚点 id（与 extractToc 的行号规则一致，供 TOC 跳转与 scroll-spy）
 * - 按空行切分区块，入场时区块 stagger 90ms y 16→0
 * - ```timeline 代码块被提取为独立块，直接渲染 <ReportTimeline>，
 *   避免 react-markdown 的 <pre> 包裹导致样式污染与定位失效
 */
interface MdBlock {
  /** 块内 markdown 源码（普通块） */
  text?: string
  /** timeline 块：已解析的段数组 */
  segments?: TimelineSegment[]
  /** 块首行在全文中的 0 基行号（锚点 id 偏移） */
  lineOffset: number
}

function splitBlocks(markdown: string): MdBlock[] {
  const lines = markdown.split('\n')
  const blocks: MdBlock[] = []
  let buf: string[] = []
  let start = 0
  let inFence = false
  let inTimeline = false
  let timelineBuf: string[] = []
  const flush = (endIndex: number) => {
    const text = buf.join('\n').trim()
    if (text) blocks.push({ text, lineOffset: start })
    buf = []
    start = endIndex + 1
  }
  const flushTimeline = (endIndex: number) => {
    flush(endIndex)
    try {
      const raw = timelineBuf.join('\n').trim()
      const segs = JSON.parse(raw) as TimelineSegment[]
      if (Array.isArray(segs) && segs.length > 0) {
        // 前一个普通块为空（fence 前无内容）：直接替换成 timeline 块
        const last = blocks[blocks.length - 1]
        if (last && !last.text && !last.segments) blocks[blocks.length - 1] = { segments: segs, lineOffset: last.lineOffset }
        else blocks.push({ segments: segs, lineOffset: start })
      }
    } catch { /* 解析失败则保留 fence 文本（在 buf 中） */ }
    timelineBuf = []
    inTimeline = false
    start = endIndex + 1
  }
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    // timeline 块：```timeline 开 fence，到下一个 ``` 结束
    if (/^\s*```timeline\s*$/.test(line)) {
      flush(i)
      inTimeline = true
      timelineBuf = []
      start = i + 1
      continue
    }
    if (inTimeline) {
      if (/^\s*```\s*$/.test(line)) {
        flushTimeline(i)
        continue
      }
      timelineBuf.push(line)
      continue
    }
    if (/^\s*```/.test(line)) inFence = !inFence
    if (!inFence && line.trim() === '') {
      flush(i)
      start = i + 1
      continue
    }
    if (buf.length === 0) start = i
    buf.push(line)
  }
  if (inTimeline) flushTimeline(lines.length)
  else flush(lines.length)
  return blocks
}

/** 普通 Markdown 块的自定义渲染器：标题带 id + scroll-margin（避开吸顶栏） */
function makeComponents(lineOffset: number): Components {
  return {
    h2: ({ node, children, ...props }) => (
      <h2 id={tocId(lineOffset + (node?.position?.start.line ?? 0))} style={{ scrollMarginTop: 152 }} {...props}>
        {children}
      </h2>
    ),
    h3: ({ node, children, ...props }) => (
      <h3 id={tocId(lineOffset + (node?.position?.start.line ?? 0))} style={{ scrollMarginTop: 152 }} {...props}>
        {children}
      </h3>
    ),
  }
}

export default function ReportMarkdownBody({ markdown, stagger = true }: { markdown: string; stagger?: boolean }) {
  const blocks = useMemo(() => splitBlocks(markdown), [markdown])
  return (
    <div>
      {blocks.map((block, i) => (
        <motion.div
          key={`${block.lineOffset}-${block.segments ? 'tl' : block.text?.length ?? 0}`}
          initial={stagger ? { y: 16, opacity: 0 } : false}
          animate={{ y: 0, opacity: 1 }}
          transition={{ delay: Math.min(i, 6) * 0.09, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
          className={block.segments ? 'mt-4' : `${i > 0 ? 'markdown-body mt-4' : 'markdown-body'}`}
        >
          {block.segments ? (
            <ReportTimeline segments={block.segments} />
          ) : (
            <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeHighlight]} components={makeComponents(block.lineOffset)}>
              {block.text ?? ''}
            </ReactMarkdown>
          )}
        </motion.div>
      ))}
    </div>
  )
}