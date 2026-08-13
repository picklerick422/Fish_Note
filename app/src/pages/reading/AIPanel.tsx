import { useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Loader2, MessageSquareText, Sparkles, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { useBooksStore } from '@/store/useBooksStore'
import { isAbortError } from '@/ai'
import { askBook, summarizeBook } from '@/ai/reading'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import type { WereadBook } from '@/types'

/** 书详情「AI 笔记」面板：书评总结 + 单书问答 + 已存 AI 笔记列表 */
export default function AIPanel({ book }: { book: WereadBook }) {
  const addBookNote = useBooksStore((s) => s.addBookNote)
  const removeBookNote = useBooksStore((s) => s.removeBookNote)
  // 旧数据（P3 之前同步的书）可能没有 aiNotes 字段，这里兜底为 []，避免渲染时读取 undefined 崩溃
  const notes = book.aiNotes ?? []

  const [summarizing, setSummarizing] = useState(false)
  const [summary, setSummary] = useState<string | null>(null)
  const [question, setQuestion] = useState('')
  const [asking, setAsking] = useState(false)
  const [answer, setAnswer] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  const runSummary = async () => {
    if (summarizing) return
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setSummarizing(true)
    setSummary('')
    try {
      const md = await summarizeBook(book, { signal: ctrl.signal, onToken: (_, full) => setSummary(full) })
      setSummary(md)
    } catch (err) {
      if (!isAbortError(err)) {
        setSummary(null)
        notify.error(err instanceof Error ? err.message : '生成失败')
      }
    } finally {
      setSummarizing(false)
      abortRef.current = null
    }
  }

  const runAsk = async () => {
    const q = question.trim()
    if (!q || asking) return
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setAsking(true)
    setAnswer('')
    try {
      const md = await askBook(book, q, [], { signal: ctrl.signal, onToken: (_, full) => setAnswer(full) })
      setAnswer(md)
    } catch (err) {
      if (!isAbortError(err)) {
        setAnswer(null)
        notify.error(err instanceof Error ? err.message : '生成失败')
      }
    } finally {
      setAsking(false)
      abortRef.current = null
    }
  }

  const saveSummary = () => {
    if (!summary?.trim()) return
    addBookNote(book.id, { kind: 'summary', title: `书评 · ${book.title}`, contentMarkdown: summary })
    notify.success('已保存为 AI 笔记 ✦')
    setSummary(null)
  }

  const saveAnswer = () => {
    if (!answer?.trim()) return
    addBookNote(book.id, { kind: 'qa', title: question.trim().slice(0, 40), contentMarkdown: answer })
    notify.success('问答已保存 ✦')
    setQuestion('')
    setAnswer(null)
  }

  return (
    <div className="flex flex-col gap-5">
      {/* 生成书评/总结 */}
      <section className="rounded-lg border border-ai-200 bg-ai-50/50 p-4">
        <div className="flex items-center justify-between">
          <h3 className="flex items-center gap-1.5 text-md font-semibold text-ink-900">
            <Sparkles size={15} className="text-ai-500" />
            书评与总结
          </h3>
          {!summarizing && !summary && (
            <Button size="sm" onClick={() => void runSummary()} className="h-7 rounded-sm bg-ai-500 text-white hover:bg-ai-600">
              <Sparkles size={13} />
              生成
            </Button>
          )}
        </div>
        <AnimatePresence>
          {(summarizing || summary) && (
            <motion.div
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: 'auto' }}
              exit={{ opacity: 0, height: 0 }}
              className="overflow-hidden"
            >
              <div className="mt-3 max-h-[300px] overflow-y-auto rounded-md border border-ai-100 bg-surface p-3">
                <MarkdownRenderer>{summary || ''}</MarkdownRenderer>
                {summarizing && <span className="ml-0.5 inline-block h-[1em] w-[2px] animate-caret-blink bg-ai-500 align-middle" />}
              </div>
              {summary && !summarizing && (
                <div className="mt-2 flex items-center gap-2">
                  <Button size="sm" onClick={saveSummary} className="h-7 rounded-sm bg-brand-500 hover:bg-brand-600">保存为笔记</Button>
                  <Button size="sm" variant="ghost" onClick={() => setSummary(null)} className="h-7 rounded-sm text-ink-500">丢弃</Button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </section>

      {/* 单书问答 */}
      <section className="rounded-lg border border-line p-4">
        <h3 className="flex items-center gap-1.5 text-md font-semibold text-ink-900">
          <MessageSquareText size={15} className="text-brand-500" />
          向这本书提问
        </h3>
        <div className="mt-2.5 flex items-center gap-2">
          <input
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && !e.nativeEvent.isComposing && !asking && void runAsk()}
            placeholder="比如：这本书的核心观点是什么？"
            className="h-8 flex-1 rounded-sm border border-line bg-surface px-3 text-body text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-500 focus:ring-[3px] focus:ring-ai-100"
          />
          <Button size="sm" disabled={!question.trim() || asking} onClick={() => void runAsk()} className="h-8 shrink-0 rounded-sm bg-ai-500 text-white hover:bg-ai-600">
            {asking ? <Loader2 size={14} className="animate-spin" /> : '提问'}
          </Button>
        </div>
        <AnimatePresence>
          {(asking || answer) && (
            <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} exit={{ opacity: 0, height: 0 }} className="overflow-hidden">
              <div className="mt-3 rounded-md border border-line bg-subtle p-3">
                <MarkdownRenderer>{answer || ''}</MarkdownRenderer>
                {asking && <span className="ml-0.5 inline-block h-[1em] w-[2px] animate-caret-blink bg-ai-500 align-middle" />}
              </div>
              {answer && !asking && (
                <div className="mt-2 flex items-center gap-2">
                  <Button size="sm" onClick={saveAnswer} className="h-7 rounded-sm bg-brand-500 hover:bg-brand-600">保存为笔记</Button>
                  <Button size="sm" variant="ghost" onClick={() => setAnswer(null)} className="h-7 rounded-sm text-ink-500">丢弃</Button>
                </div>
              )}
            </motion.div>
          )}
        </AnimatePresence>
      </section>

      {/* 已存 AI 笔记 */}
      {notes.length > 0 && (
        <section>
          <h3 className="mb-2 text-sm font-semibold text-ink-500">已存 AI 笔记（{notes.length}）</h3>
          <div className="flex flex-col gap-3">
            {notes.map((n) => (
              <article key={n.id} className="group rounded-lg border border-line p-3.5">
                <div className="flex items-center gap-2">
                  <span className={cn('rounded-sm px-1.5 py-0.5 text-2xs font-medium', n.kind === 'summary' ? 'bg-ai-50 text-ai-600' : n.kind === 'qa' ? 'bg-blue-soft text-blue' : 'bg-amber-soft text-amber')}>
                    {n.kind === 'summary' ? '书评' : n.kind === 'qa' ? '问答' : n.kind === 'highlight' ? '划线延伸' : '快速笔记'}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-ink-700">{n.title}</span>
                  <button
                    type="button"
                    aria-label="删除笔记"
                    onClick={() => removeBookNote(book.id, n.id)}
                    className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-300 opacity-0 transition-opacity hover:bg-red-soft hover:text-red group-hover:opacity-100"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
                <div className="mt-1.5 text-body">
                  <MarkdownRenderer>{n.contentMarkdown}</MarkdownRenderer>
                </div>
              </article>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
