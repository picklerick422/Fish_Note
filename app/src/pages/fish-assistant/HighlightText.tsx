/**
 * 高亮文本组件：自动从 IELTS store 读取高亮列表，
 * 将文本中的匹配片段用 <mark> 标签包裹显示。
 * 用法：<HighlightText text={sentence} />
 */
import { useMemo } from 'react'
import { useIELTSStore } from '@/store/useIELTSStore'

interface HighlightTextProps {
  /** 原始文本 */
  text: string
  /** 额外的容器 className */
  className?: string
}

/** 转义正则特殊字符 */
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export default function HighlightText({ text, className }: HighlightTextProps) {
  const highlights = useIELTSStore((s) => s.highlights)

  const parts = useMemo(() => {
    if (!highlights.length || !text) return [{ text, hl: false }]

    // 按长度降序排列，优先匹配更长的片段
    const sorted = [...highlights].sort((a, b) => b.length - a.length)
    const pattern = sorted.map(escapeRegex).join('|')
    const re = new RegExp(`(${pattern})`, 'gi')

    const result: Array<{ text: string; hl: boolean }> = []
    let lastIndex = 0

    for (const m of text.matchAll(re)) {
      const matchStart = m.index!
      if (matchStart > lastIndex) {
        result.push({ text: text.slice(lastIndex, matchStart), hl: false })
      }
      result.push({ text: m[0], hl: true })
      lastIndex = matchStart + m[0].length
    }

    if (lastIndex < text.length) {
      result.push({ text: text.slice(lastIndex), hl: false })
    }

    return result.length > 0 ? result : [{ text, hl: false }]
  }, [text, highlights])

  // 无高亮时直接返回原文（零开销）
  if (parts.length === 1 && !parts[0].hl) {
    return <>{text}</>
  }

  return (
    <span className={className}>
      {parts.map((p, i) =>
        p.hl ? (
          <mark
            key={i}
            className="rounded-sm bg-amber-200/60 px-0.5 text-ink-900 dark:bg-amber-500/25"
          >
            {p.text}
          </mark>
        ) : (
          <span key={i}>{p.text}</span>
        ),
      )}
    </span>
  )
}
