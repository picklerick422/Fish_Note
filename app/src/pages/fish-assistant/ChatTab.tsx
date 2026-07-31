import { useState, useCallback, useRef, useEffect } from 'react'
import { motion } from 'framer-motion'
import { Send, Sparkles, Loader2 } from 'lucide-react'
import { getAIProvider } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'

interface ChatMsg { id: string; role: 'user' | 'assistant'; content: string }

const SUGGESTIONS = [
  { title: '写作提分', question: 'IELTS 写作 Task 2 如何从 6 分提升到 7 分？' },
  { title: '口语技巧', question: 'IELTS 口语 Part 2 有什么高效的准备方法？' },
  { title: '阅读提速', question: '如何在 IELTS 阅读中快速定位答案？' },
  { title: '备考计划', question: '帮我制定一个 30 天 IELTS 备考计划' },
]

export default function ChatTab() {
  const [messages, setMessages] = useState<ChatMsg[]>([])
  const [input, setInput] = useState('')
  const [streaming, setStreaming] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const { record } = useRecordInteraction()

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [messages])

  const send = useCallback(async (text?: string) => {
    const content = (text || input).trim()
    if (!content || streaming) return
    setInput('')
    const userMsg: ChatMsg = { id: `u-${Date.now()}`, role: 'user', content }
    const aiMsg: ChatMsg = { id: `a-${Date.now()}`, role: 'assistant', content: '' }
    setMessages((m) => [...m, userMsg, aiMsg])
    setStreaming(true)
    try {
      const ai = getAIProvider()
      const answer = await record(
        'ielts_chat',
        content,
        ai.chat([
          { role: 'system', content: '你是 FishNote 小鱼助手中的 IELTS 备考专家。用中文回答，提供具体、可操作的雅思学习建议。回答简洁有条理。' },
          { role: 'user', content },
        ], {
          onToken: (_, fullText) => {
            setMessages((m) => m.map((msg) => msg.id === aiMsg.id ? { ...msg, content: fullText } : msg))
          },
        }),
      )
      setMessages((m) => m.map((msg) => msg.id === aiMsg.id ? { ...msg, content: answer } : msg))
    } catch {
      setMessages((m) => m.map((msg) => msg.id === aiMsg.id ? { ...msg, content: '抱歉，回复生成失败了' } : msg))
    } finally {
      setStreaming(false)
    }
  }, [input, streaming, record])

  const hasMessages = messages.length > 0

  return (
    <div className="flex flex-col">
      <div ref={scrollRef} className="flex-1 overflow-y-auto pb-4">
        {!hasMessages ? (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="flex flex-col items-center pt-[2vh]">
            <motion.h2 initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="text-[20px] font-bold text-ink-900 mb-2">
              <Sparkles size={20} className="inline text-ai-500 mr-1.5" />和小鱼聊聊 IELTS
            </motion.h2>
            <motion.p initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.06 }}
              className="text-[13px] text-ink-400 mb-6">我是你的专属雅思导师，任何备考问题都可以问我</motion.p>
            <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.12 }}
              className="grid grid-cols-2 gap-3 w-full max-w-[520px]">
              {SUGGESTIONS.map((s, i) => (
                <motion.button key={s.title} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
                  transition={{ delay: 0.18 + i * 0.06 }} whileHover={{ y: -2 }} whileTap={{ scale: 0.98 }}
                  onClick={() => send(s.question)} disabled={streaming}
                  className="flex items-start gap-2.5 rounded-r-lg border border-line bg-surface p-3.5 text-left shadow-card transition-all hover:border-ai-200 hover:shadow-hover disabled:opacity-50"
                >
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-r-sm bg-ai-50 text-ai-600">
                    <Sparkles size={14} />
                  </span>
                  <div>
                    <div className="text-[13px] font-medium text-ink-900">{s.title}</div>
                    <div className="text-[11px] leading-4 text-ink-400 mt-0.5 line-clamp-2">{s.question}</div>
                  </div>
                </motion.button>
              ))}
            </motion.div>
          </motion.div>
        ) : (
          <div className="space-y-4 py-2">
            {messages.map((msg) => (
              <motion.div key={msg.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }}
                className={`flex gap-2 ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                {msg.role === 'assistant' && (
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ai-500 text-white">
                    <Sparkles size={12} />
                  </span>
                )}
                <div className={`max-w-[80%] rounded-r-lg px-3.5 py-2.5 ${
                  msg.role === 'user' ? 'bg-brand-500 text-white rounded-br-[4px]' : 'bg-subtle text-ink-700 rounded-bl-[4px]'
                }`}>
                  {msg.role === 'assistant' ? (
                    msg.content ? <MarkdownRenderer>{msg.content}</MarkdownRenderer> : (
                      <span className="flex items-center gap-1 text-[13px] text-ink-400">
                        <Loader2 size={13} className="animate-spin" />思考中…
                      </span>
                    )
                  ) : (
                    <p className="text-[13px] leading-relaxed whitespace-pre-wrap">{msg.content}</p>
                  )}
                </div>
              </motion.div>
            ))}
          </div>
        )}
      </div>

      {/* 输入条 */}
      <div className="shrink-0 pt-2">
        <div className="rounded-r-lg border border-line bg-surface px-3.5 py-2.5 shadow-card transition-all focus-within:border-ai-400">
          <textarea
            value={input}
            onChange={(e) => setInput(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send() } }}
            rows={2}
            placeholder="问 IELTS 相关问题… (Enter 发送)"
            disabled={streaming}
            className="w-full resize-none bg-transparent text-[13px] leading-5 text-ink-900 outline-none placeholder:text-ink-400 disabled:opacity-50"
          />
          <div className="flex items-center justify-between border-t border-line pt-2">
            <span className="text-[11px] text-ink-400">{streaming ? '回复中…' : `${input.length} 字符`}</span>
            <button
              onClick={() => send()}
              disabled={streaming || !input.trim()}
              className="flex h-7 w-7 items-center justify-center rounded-full bg-brand-500 text-white hover:brightness-105 disabled:opacity-40"
            >
              {streaming ? <Loader2 size={13} className="animate-spin" /> : <Send size={13} />}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
