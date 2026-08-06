import { useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { cn } from '@/lib/utils'
import MarkdownRenderer from './MarkdownRenderer'

interface StreamingTextProps {
  /** 目标全文（可持续增长，组件按 speed 追赶揭示） */
  text: string
  /** 字/秒，默认 28（design.md §7） */
  speed?: number
  startDelay?: number
  /** 以 Markdown 渲染（默认纯文本） */
  markdown?: boolean
  showCursor?: boolean
  onDone?: () => void
  className?: string
}

/** AI 流式文本：逐字出现 + 紫色闪烁光标；尊重 prefers-reduced-motion */
export default function StreamingText({
  text,
  speed = 28,
  startDelay = 0,
  markdown = false,
  showCursor = true,
  onDone,
  className,
}: StreamingTextProps) {
  const reduced = useReducedMotion()
  const [count, setCount] = useState(0)
  const doneRef = useRef(false)

  /* 目标长度放 ref：流式文本每来一个 token 都会改变 text.length，
   * 若把它写进 effect 依赖，定时器会被反复 clear→重建；当 token 到达
   * 间隔 < 50ms 时揭示定时器永远等不到触发，文字就「卡住不动」。 */
  const targetRef = useRef(text.length)
  /* 不在 render 期写 ref（React 并发下 render 必须纯净）；此 effect 置于下方
   * 定时器 effect 之前，保证后者启动时 targetRef 已是本轮最新值 */
  useEffect(() => {
    targetRef.current = text.length
  })

  /* 已追平目标：停掉定时器，避免历史消息各自常驻一个 20Hz 心跳 */
  const caughtUp = count >= text.length
  const startedRef = useRef(false)

  useEffect(() => {
    if (reduced || caughtUp) return
    const step = Math.max(1, Math.round(speed / 20))
    // 仅首次揭示尊重 startDelay；后续因新 token 恢复时立即继续
    const firstDelay = startedRef.current ? 0 : startDelay
    let timer: ReturnType<typeof setTimeout>
    const tick = () => {
      startedRef.current = true
      setCount((c) => (c >= targetRef.current ? c : Math.min(c + step, targetRef.current)))
      timer = setTimeout(tick, 50)
    }
    timer = setTimeout(tick, firstDelay)
    return () => clearTimeout(timer)
  }, [reduced, caughtUp, speed, startDelay])

  /* text 被整体替换成更短内容（换了一条消息）→ 重置揭示进度 */
  useEffect(() => {
    if (count > text.length) {
      setCount(0)
      startedRef.current = false
    }
  }, [text.length, count])

  const done = reduced || caughtUp
  useEffect(() => {
    if (done && !doneRef.current) {
      doneRef.current = true
      onDone?.()
    }
    if (!done) doneRef.current = false
  }, [done, onDone])

  const shown = reduced ? text : text.slice(0, count)

  return (
    <span className={cn('relative inline', className)}>
      {markdown ? (
        /* highlight={done}：流式追赶期间跳过 highlight.js 分词（最贵的部分），
         * 追平后再启用代码高亮，避免每 50ms 重新高亮整篇文档。 */
        <MarkdownRenderer highlight={done}>{shown}</MarkdownRenderer>
      ) : (
        <span className="whitespace-pre-wrap">{shown}</span>
      )}
      <AnimatePresence>
        {showCursor && !done && (
          <motion.span
            key="cursor"
            exit={{ opacity: 0, transition: { duration: 0.3 } }}
            className="ml-0.5 inline-block h-[1em] w-[2px] translate-y-[0.15em] animate-caret-blink bg-ai-500 align-baseline"
          />
        )}
      </AnimatePresence>
    </span>
  )
}
