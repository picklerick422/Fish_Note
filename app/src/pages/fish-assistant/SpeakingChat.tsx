/**
 * Part 1 对话式练习：聊天界面，AI 逐题提问，用户逐题回答。
 * 每组 8 题（2 warm-up + 6 话题题），回答完毕后提交评分。
 * 每道题气泡右侧有 AI 提示/大纲小图标按钮，弹窗浮在对话框之上。
 * 用户回答后自动检测语音识别错误，有修复则在气泡旁显示。
 */
import { useState, useCallback, useRef, useEffect } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Send, Sparkles, Loader2, Mic, Lightbulb, ListOrdered, RefreshCw, X, Wand2, Check, Pencil, RotateCcw, Save, Copy } from 'lucide-react'
import type { SpeakingAssistInput, SpeakingQuestion } from '@/types'
import { getAIProvider } from '@/ai'
import { isAbortError, type PolishSpeechResult } from '@/ai/provider'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useAIReady } from '@/store/useSettingsStore'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { PART_LABELS } from './speaking'
import HighlightText from './HighlightText'

/** AI 辅助类型 */
type AssistKind = 'hint' | 'outline'

/** 聊天消息类型 */
interface ChatMsg {
  id: string
  role: 'assistant' | 'user'
  content: string
  questionId?: string
}

/** AI 过渡语 */
const TRANSITIONS = [
  'Good, thank you. Now,',
  'Alright. Let me ask you about something else —',
  'Okay. Moving on —',
  'Thank you. Now I\'d like to ask you about',
  'That\'s interesting. Let\'s talk about',
]
function pickTransition(): string {
  return TRANSITIONS[Math.floor(Math.random() * TRANSITIONS.length)]
}

/** 浮动定位信息（fixed 定位用，侧栏停靠模式） */
interface PopoverPos { top: number; left: number; side: 'left' | 'right'; btnEl: HTMLElement }

interface SpeakingChatProps {
  group: SpeakingQuestion[]
  submitting: boolean
  onSubmit: (answers: Record<string, string>) => void
  onExit?: () => void
  /** 草稿恢复：已有消息列表（不传则从头开始） */
  initialMessages?: ChatMsg[]
  /** 草稿恢复：起始题目索引 */
  startIndex?: number
  /** 答案变化回调（用于草稿自动保存） */
  onAnswerChange?: (answers: Record<string, string>) => void
}

export default function SpeakingChat({
  group,
  submitting,
  onSubmit,
  initialMessages,
  startIndex = 0,
  onAnswerChange,
}: SpeakingChatProps) {
  const total = group.length
  const [currentIndex, setCurrentIndex] = useState(startIndex)
  const [messages, setMessages] = useState<ChatMsg[]>(initialMessages ?? [])
  const [input, setInput] = useState('')
  const [answeredCount, setAnsweredCount] = useState(startIndex)
  const answersRef = useRef<Record<string, string>>({})
  const scrollRef = useRef<HTMLDivElement>(null)

  /* ── AI 辅助状态 ── */
  const { record } = useRecordInteraction()
  const aiReady = useAIReady()
  const [hints, setHints] = useState<Record<string, string>>({})
  const [outlines, setOutlines] = useState<Record<string, string>>({})
  const [assistTarget, setAssistTarget] = useState<{ questionId: string; kind: AssistKind } | null>(null)
  const [generating, setGenerating] = useState<AssistKind | null>(null)
  const [popoverPos, setPopoverPos] = useState<PopoverPos | null>(null)

  /* ── 语音识别修复状态 ── */
  const [polishResults, setPolishResults] = useState<Record<string, PolishSpeechResult>>({})
  const [polishLoading, setPolishLoading] = useState<Set<string>>(new Set())
  /** 已完成润色的消息（结果已查看并接受/忽略，显示对号，可点击重新润色） */
  const [polishedDone, setPolishedDone] = useState<Set<string>>(new Set())
  const [expandedPolish, setExpandedPolish] = useState<string | null>(null)
  const [polishPos, setPolishPos] = useState<PopoverPos | null>(null)
  const polishAbortRef = useRef<AbortController | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  /* ── 编辑 / 回退状态 ── */
  const [editingMsgId, setEditingMsgId] = useState<string | null>(null)
  const [editingText, setEditingText] = useState('')
  const editInputRef = useRef<HTMLTextAreaElement>(null)

  // 切题：关闭所有弹窗
  useEffect(() => {
    setAssistTarget(null)
    abortRef.current?.abort()
    abortRef.current = null
    setGenerating(null)
    setExpandedPolish(null)
    setPopoverPos(null)
    setPolishPos(null)
  }, [currentIndex])

  // ESC 关闭弹窗
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setAssistTarget(null)
        setExpandedPolish(null)
        setPopoverPos(null)
        setPolishPos(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /**
   * 侧栏停靠定位：弹窗紧贴对话区域左右两侧空白，不遮挡消息气泡。
   * 左侧放 AI 提示/大纲，右侧放 AI 润色。
   * 垂直方向与触发按钮对齐，自适应上下边界。
   */
  const calcGutterPos = useCallback((btn: HTMLElement, side: 'left' | 'right', popoverH = 320): PopoverPos => {
    const rect = btn.getBoundingClientRect()
    const vh = window.innerHeight
    const gap = 6
    const popoverW = Math.min(300, window.innerWidth * 0.26)

    // 找到对话区域容器，获取其左右边界
    const chatArea = btn.closest('.overflow-y-auto') as HTMLElement | null
    const chatRect = chatArea?.getBoundingClientRect()
    const chatLeft = chatRect?.left ?? 0
    const chatRight = chatRect?.right ?? window.innerWidth

    // 垂直：与按钮顶部对齐，上下边界钳制
    let top = rect.top
    if (top + popoverH > vh - gap) top = vh - popoverH - gap
    if (top < gap) top = gap

    // 水平：紧贴对话区域边缘
    let left: number
    if (side === 'left') {
      left = chatLeft - popoverW - gap
      if (left < gap) left = gap
    } else {
      left = chatRight + gap
      if (left + popoverW > window.innerWidth - gap) left = window.innerWidth - popoverW - gap
    }

    return { top, left, side, btnEl: btn }
  }, [])

  /** 打开/关闭 AI 辅助弹窗 */
  const toggleAssist = useCallback((btn: HTMLElement, questionId: string, kind: AssistKind) => {
    if (assistTarget?.questionId === questionId && assistTarget?.kind === kind) {
      setAssistTarget(null)
      setPopoverPos(null)
      return
    }
    setAssistTarget({ questionId, kind })
    setPopoverPos(calcGutterPos(btn, 'left', 340))
    const cached = kind === 'hint' ? hints[questionId] : outlines[questionId]
    if (cached) return
    void runAssist(questionId, kind)
  }, [assistTarget, hints, outlines, calcGutterPos])

  /** 请求 AI 辅助 */
  const runAssist = useCallback(async (questionId: string, kind: AssistKind) => {
    const q = group.find((g) => g.id === questionId)
    if (!q) return
    const ctrl = new AbortController()
    abortRef.current = ctrl
    setGenerating(kind)
    try {
      const input: SpeakingAssistInput = { part: q.part, topic: q.topic, question: q.question, prompts: q.prompts }
      const output = await record(
        'ielts_speak',
        `AI ${kind === 'hint' ? '思路提示' : '答题大纲'} · ${q.question.slice(0, 20)}`,
        kind === 'hint'
          ? getAIProvider().speakingHint(input, { signal: ctrl.signal })
          : getAIProvider().speakingOutline(input, { signal: ctrl.signal }),
      )
      if (kind === 'hint') setHints((m) => ({ ...m, [questionId]: output }))
      else setOutlines((m) => ({ ...m, [questionId]: output }))
    } catch (err) {
      if (!isAbortError(err)) {
        setAssistTarget(null)
        setPopoverPos(null)
        notify.error(`AI ${kind === 'hint' ? '提示' : '大纲'}生成失败，请稍后重试`)
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null
      setGenerating(null)
    }
  }, [group, record])

  /** 重新生成 */
  const regenerate = useCallback((questionId: string, kind: AssistKind) => {
    if (kind === 'hint') setHints((m) => { const n = { ...m }; delete n[questionId]; return n })
    else setOutlines((m) => { const n = { ...m }; delete n[questionId]; return n })
    void runAssist(questionId, kind)
  }, [runAssist])

  /** 自动润色语音输入 */
  const autoPolish = useCallback(async (msgId: string, questionId: string, answer: string) => {
    if (!aiReady) return
    setPolishLoading((s) => new Set(s).add(msgId))
    const ctrl = new AbortController()
    polishAbortRef.current = ctrl
    try {
      const q = group.find((g) => g.id === questionId)
      if (!q) return
      const result = await record(
        'ielts_speak',
        `语音润色 · ${q.question}`,
        getAIProvider().polishSpeech({
          question: q.question,
          topic: q.topic,
          answer,
        }, { signal: ctrl.signal }),
        { kind: 'polish-speech' },
      )
      setPolishResults((m) => ({ ...m, [msgId]: result }))
    } catch {
      // 静默失败
    } finally {
      setPolishLoading((s) => { const next = new Set(s); next.delete(msgId); return next })
      if (polishAbortRef.current === ctrl) polishAbortRef.current = null
    }
  }, [aiReady, group, record])

  /** 应用润色结果 */
  const applyPolish = useCallback((msgId: string, questionId: string) => {
    const result = polishResults[msgId]
    if (!result || !result.hasChanges) return
    answersRef.current[questionId] = result.polished
    onAnswerChange?.({ ...answersRef.current })
    setMessages((prev) => prev.map((m) => m.id === msgId ? { ...m, content: result.polished } : m))
    setPolishResults((m) => { const n = { ...m }; delete n[msgId]; return n })
    setPolishedDone((s) => new Set(s).add(msgId))
    setExpandedPolish(null)
    setPolishPos(null)
  }, [polishResults, onAnswerChange])

  /** 打开/关闭润色弹窗 */
  const togglePolish = useCallback((btn: HTMLElement, msgId: string) => {
    if (expandedPolish === msgId) { setExpandedPolish(null); setPolishPos(null); return }
    setExpandedPolish(msgId)
    setPolishPos(calcGutterPos(btn, 'right', 180))
  }, [expandedPolish, calcGutterPos])

  /** 开始编辑用户消息 */
  const startEdit = useCallback((msgId: string, content: string) => {
    setEditingMsgId(msgId)
    setEditingText(content)
    setAssistTarget(null); setPopoverPos(null)
    setExpandedPolish(null); setPolishPos(null)
  }, [])

  /** 保存编辑 */
  const saveEdit = useCallback(() => {
    if (!editingMsgId) return
    const text = editingText.trim()
    if (!text) return
    const idx = parseInt(editingMsgId.split('-')[1] ?? '-1', 10)
    const q = group[idx]
    if (q) answersRef.current[q.id] = text
    onAnswerChange?.({ ...answersRef.current })
    setMessages((prev) => prev.map((m) => m.id === editingMsgId ? { ...m, content: text } : m))
    setEditingMsgId(null)
    setEditingText('')
  }, [editingMsgId, editingText, group, onAnswerChange])

  /** 取消编辑 */
  const cancelEdit = useCallback(() => { setEditingMsgId(null); setEditingText('') }, [])

  /** 复制文本到剪贴板 */
  const copyText = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      notify.success('已复制')
    } catch {
      notify.error('复制失败')
    }
  }, [])

  /** 忽略润色结果：标记完成，关闭弹窗 */
  const ignorePolish = useCallback((msgId: string) => {
    setPolishedDone((s) => new Set(s).add(msgId))
    setExpandedPolish(null)
    setPolishPos(null)
  }, [])

  /** 重新触发润色（清除旧结果，重新调用 AI） */
  const rePolish = useCallback((msgId: string) => {
    const idx = parseInt(msgId.split('-')[1] ?? '-1', 10)
    const q = group[idx]
    if (!q) return
    setPolishResults((m) => { const n = { ...m }; delete n[msgId]; return n })
    setPolishedDone((s) => { const n = new Set(s); n.delete(msgId); return n })
    const answer = answersRef.current[q.id]
    if (answer) void autoPolish(msgId, q.id, answer)
  }, [group, autoPolish])

  // AI 润色结果出来后，如果没有改动，自动标记完成（显示对号）
  useEffect(() => {
    for (const [msgId, result] of Object.entries(polishResults)) {
      if (!result.hasChanges && !polishLoading.has(msgId) && !polishedDone.has(msgId)) {
        setPolishedDone((s) => new Set(s).add(msgId))
      }
    }
  }, [polishResults, polishLoading, polishedDone])

  /** 回退到某条用户消息：保留所有历史，仅清除该题及之后的答案，重置进度重新提问 */
  const rewindTo = useCallback((msgId: string) => {
    const idx = parseInt(msgId.split('-')[1] ?? '-1', 10)
    if (idx < 0 || idx >= total) return
    const q = group[idx]
    if (!q) return

    // 清除该题及之后的所有答案（之前的保留）
    for (let i = idx; i < total; i++) {
      delete answersRef.current[group[i].id]
    }
    onAnswerChange?.({ ...answersRef.current })
    // 保留所有历史消息（不删除），仅重置进度
    setInput('')
    setCurrentIndex(idx)
    setAnsweredCount(idx)
    // 在消息末尾补回当前题目气泡（用户需要看到题目才能回答）
    setMessages((prev) => {
      const qMsg: ChatMsg = { id: `q-${idx}`, role: 'assistant', content: q.question, questionId: q.id }
      // 如果末尾已经是 q-{idx} 就不重复添加
      if (prev.length > 0 && prev[prev.length - 1].id === `q-${idx}`) return prev
      // 截掉旧的 q-{idx}（如果存在），然后追加新的
      const filtered = prev.filter((m) => m.id !== `q-${idx}`)
      return [...filtered, qMsg]
    })
    // 关闭所有弹窗
    setAssistTarget(null); setPopoverPos(null)
    setExpandedPolish(null); setPolishPos(null)
    setEditingMsgId(null)
    // 滚到底部
    setTimeout(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
    }, 50)
  }, [group, total, onAnswerChange])

  // 自动聚焦编辑框
  useEffect(() => {
    if (editingMsgId && editInputRef.current) {
      editInputRef.current.focus()
      editInputRef.current.setSelectionRange(editingText.length, editingText.length)
    }
  }, [editingMsgId]) // eslint-disable-line react-hooks/exhaustive-deps

  // 初始化：无草稿时发送第一道题
  useEffect(() => {
    if (group.length > 0 && messages.length === 0) {
      const firstQ = group[0]
      setMessages([{ id: 'q-0', role: 'assistant', content: firstQ.question, questionId: firstQ.id }])
    }
  }, [group]) // eslint-disable-line react-hooks/exhaustive-deps

  // 自动滚到底部
  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = scrollRef.current.scrollHeight
  }, [messages])

  useEffect(() => {
    return () => { polishAbortRef.current?.abort(); abortRef.current?.abort() }
  }, [])

  const sendAnswer = useCallback(() => {
    const text = input.trim()
    if (!text || currentIndex >= total) return
    const q = group[currentIndex]
    answersRef.current[q.id] = text
    onAnswerChange?.({ ...answersRef.current })
    const userMsgId = `a-${currentIndex}`
    const userMsg: ChatMsg = { id: userMsgId, role: 'user', content: text }
    const nextIndex = currentIndex + 1

    setMessages((prev) => {
      // 回退后重发：替换已有的 a-{index} 消息（保留之前的所有消息）
      const existing = prev.findIndex((m) => m.id === userMsgId)
      if (existing >= 0) {
        const next = [...prev]
        next[existing] = userMsg
        // 保留该消息之前的所有消息，截掉之后的（旧的后续题目和回答）
        return next.slice(0, existing + 1)
      }
      return [...prev, userMsg]
    })
    setInput('')
    setAnsweredCount(nextIndex)
    if (aiReady) void autoPolish(userMsgId, q.id, text)
    if (nextIndex < total) {
      const nextQ = group[nextIndex]
      const aiMsg: ChatMsg = { id: `q-${nextIndex}`, role: 'assistant', content: `${pickTransition()} ${nextQ.question}`, questionId: nextQ.id }
      setTimeout(() => setMessages((prev) => [...prev, aiMsg]), 400)
      setCurrentIndex(nextIndex)
    } else {
      setCurrentIndex(nextIndex)
      setTimeout(() => {
        setMessages((prev) => [...prev, { id: 'done', role: 'assistant', content: 'That\'s all the questions. Well done! Click the button below to submit your answers for grading.' }])
      }, 400)
    }
  }, [input, currentIndex, total, group, aiReady, autoPolish, onAnswerChange])

  const handleSubmit = useCallback(() => onSubmit(answersRef.current), [onSubmit])
  const handleKeyDown = useCallback((e: React.KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendAnswer() }
  }, [sendAnswer])

  const isFinished = currentIndex >= total
  const assistContent = assistTarget
    ? (assistTarget.kind === 'hint' ? hints[assistTarget.questionId] : outlines[assistTarget.questionId])
    : undefined

  return (
    <div className="col-span-12 mx-auto flex h-full w-full max-w-[780px] flex-col">
      {/* 顶部信息栏 */}
      <div className="flex shrink-0 items-center justify-between rounded-t-xl border border-line bg-surface px-4 py-3">
        <div className="flex items-center gap-2.5">
          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-ok-soft">
            <Mic size={13} className="text-ok" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-ink-900">
              {PART_LABELS[group[0]?.part ?? 'part1']} · {group[0]?.topic ?? ''}
            </h3>
            <p className="text-xs text-ink-400">{answeredCount}/{total} 题已答</p>
          </div>
        </div>
        <div className="hidden h-1.5 w-24 overflow-hidden rounded-full bg-subtle sm:block">
          <motion.div className="h-full rounded-full bg-ok" initial={{ width: 0 }} animate={{ width: `${(answeredCount / total) * 100}%` }} transition={{ duration: 0.4, ease: 'easeOut' }} />
        </div>
      </div>

      {/* 对话区域 */}
      <div ref={scrollRef} className="flex-1 overflow-y-auto border-x border-line bg-surface px-4 py-4">
        <div className="space-y-3">
          {messages.map((msg) => {
            const polishResult = msg.role === 'user' ? polishResults[msg.id] : undefined
            const isPolishLoading = msg.role === 'user' && polishLoading.has(msg.id)
            const isExpanded = expandedPolish === msg.id
            const isEditing = editingMsgId === msg.id
            const userIndex = msg.role === 'user' ? parseInt(msg.id.split('-')[1] ?? '-1', 10) : -1
            const isLatestUserMsg = userIndex === currentIndex - 1 || (isFinished && userIndex === total - 1)

            return (
              <div key={msg.id}>
                <motion.div
                  initial={{ opacity: 0, y: 8 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.25, ease: 'easeOut' }}
                  className={cn('flex gap-2', msg.role === 'user' ? 'justify-end' : 'justify-start')}
                >
                  {msg.role === 'assistant' && (
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ok-soft text-ok">
                      <Mic size={12} />
                    </span>
                  )}

                  {/* 消息气泡（编辑模式下显示 textarea） */}
                  {isEditing ? (
                    <div className="max-w-[80%] rounded-lg border border-ok bg-surface p-2 shadow-sm">
                      <textarea
                        ref={editInputRef}
                        value={editingText}
                        onChange={(e) => setEditingText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); saveEdit() }
                          if (e.key === 'Escape') cancelEdit()
                        }}
                        rows={3}
                        className="w-full resize-none bg-transparent text-body leading-relaxed text-ink-900 outline-none"
                      />
                      <div className="flex items-center justify-end gap-1.5 mt-1">
                        <button onClick={cancelEdit} className="rounded-sm px-1.5 py-0.5 text-2xs text-ink-500 hover:text-ink-700">取消</button>
                        <button onClick={saveEdit} className="flex items-center gap-0.5 rounded-sm bg-ok px-2 py-0.5 text-2xs font-medium text-white hover:brightness-110">
                          <Save size={10} /> 保存
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div className={cn(
                      'max-w-[80%] rounded-lg px-3.5 py-2.5 text-body leading-relaxed',
                      msg.role === 'user'
                        ? 'bg-ok text-white rounded-br-[4px]'
                        : 'bg-subtle text-ink-700 rounded-bl-[4px]',
                    )}>
                      <p className="whitespace-pre-wrap"><HighlightText text={msg.content} /></p>
                    </div>
                  )}

                  {/* assistant 题目气泡右侧：AI 提示/大纲小图标（底部对齐气泡） */}
                  {msg.role === 'assistant' && msg.questionId && !answersRef.current[msg.questionId] && (
                    <div className="flex shrink-0 items-end gap-0.5 pb-2.5">
                      <button
                        type="button"
                        title={aiReady ? 'AI 思路提示' : '配置 AI 后可用'}
                        disabled={!aiReady || generating !== null}
                        onClick={(e) => void toggleAssist(e.currentTarget, msg.questionId!, 'hint')}
                        className={cn(
                          'flex h-6 w-6 items-center justify-center rounded-md transition-colors',
                          assistTarget?.questionId === msg.questionId && assistTarget?.kind === 'hint'
                            ? 'bg-ok-soft text-ok'
                            : 'text-ink-300 hover:bg-subtle hover:text-ink-600',
                          'disabled:pointer-events-none disabled:opacity-30',
                        )}
                      >
                        {generating === 'hint' && assistTarget?.questionId === msg.questionId
                          ? <Loader2 size={12} className="animate-spin" />
                          : <Lightbulb size={12} />}
                      </button>
                      <button
                        type="button"
                        title={aiReady ? 'AI 答题大纲' : '配置 AI 后可用'}
                        disabled={!aiReady || generating !== null}
                        onClick={(e) => void toggleAssist(e.currentTarget, msg.questionId!, 'outline')}
                        className={cn(
                          'flex h-6 w-6 items-center justify-center rounded-md transition-colors',
                          assistTarget?.questionId === msg.questionId && assistTarget?.kind === 'outline'
                            ? 'bg-ok-soft text-ok'
                            : 'text-ink-300 hover:bg-subtle hover:text-ink-600',
                          'disabled:pointer-events-none disabled:opacity-30',
                        )}
                      >
                        {generating === 'outline' && assistTarget?.questionId === msg.questionId
                          ? <Loader2 size={12} className="animate-spin" />
                          : <ListOrdered size={12} />}
                      </button>
                    </div>
                  )}
                </motion.div>

                {/* user 气泡下方：编辑/复制/回退 + 润色 */}
                {msg.role === 'user' && !isEditing && (
                  <div className="flex items-center justify-end gap-1 pr-1 pt-0.5">
                    {/* 编辑 */}
                    <button
                      type="button"
                      title="编辑回答"
                      onClick={() => startEdit(msg.id, msg.content)}
                      className="flex h-5 w-5 items-center justify-center rounded text-ink-300 transition-colors hover:bg-subtle hover:text-ink-600"
                    >
                      <Pencil size={11} />
                    </button>
                    {/* 复制 */}
                    <button
                      type="button"
                      title="复制回答"
                      onClick={() => void copyText(msg.content)}
                      className="flex h-5 w-5 items-center justify-center rounded text-ink-300 transition-colors hover:bg-subtle hover:text-ink-600"
                    >
                      <Copy size={11} />
                    </button>
                    {/* 回退（非最新消息才显示） */}
                    {!isLatestUserMsg && (
                      <button
                        type="button"
                        title="回退到这题重新回答"
                        onClick={() => rewindTo(msg.id)}
                        className="flex h-5 w-5 items-center justify-center rounded text-ink-300 transition-colors hover:bg-subtle hover:text-ink-600"
                      >
                        <RotateCcw size={11} />
                      </button>
                    )}
                    {/* ── AI 润色按钮（常驻） ── */}
                    {isPolishLoading && (
                      <button
                        type="button"
                        disabled
                        className="flex h-5 items-center gap-1 rounded px-1.5 text-2xs text-ink-400"
                      >
                        <Loader2 size={10} className="animate-spin" />
                        检测中
                      </button>
                    )}
                    {!isPolishLoading && polishedDone.has(msg.id) && (
                      /* 已完成：显示对号，点击重新润色 */
                      <button
                        type="button"
                        title="重新润色"
                        onClick={() => rePolish(msg.id)}
                        className="flex h-5 items-center gap-1 rounded px-1.5 text-2xs font-medium text-ok transition-colors hover:bg-ok-soft"
                      >
                        <Check size={10} />
                        识别正常
                      </button>
                    )}
                    {!isPolishLoading && !polishedDone.has(msg.id) && polishResult && polishResult.hasChanges && (
                      /* 有修复结果：显示 badge，点击展开 */
                      <button
                        type="button"
                        onClick={(e) => togglePolish(e.currentTarget, msg.id)}
                        className={cn(
                          'flex h-5 items-center gap-1 rounded px-1.5 text-2xs font-medium transition-colors',
                          isExpanded ? 'bg-ok-soft text-ok' : 'bg-subtle text-ink-500 hover:bg-ok-soft hover:text-ok',
                        )}
                      >
                        <Wand2 size={10} />
                        AI 修复可用
                      </button>
                    )}
                    {!isPolishLoading && !polishedDone.has(msg.id) && polishResult && !polishResult.hasChanges && (
                      /* 无需修复：显示对号，点击重新润色 */
                      <button
                        type="button"
                        title="重新润色"
                        onClick={() => rePolish(msg.id)}
                        className="flex h-5 items-center gap-1 rounded px-1.5 text-2xs font-medium text-ok transition-colors hover:bg-ok-soft"
                      >
                        <Check size={10} />
                        识别正常
                      </button>
                    )}
                    {!isPolishLoading && !polishedDone.has(msg.id) && !polishResult && aiReady && (
                      /* 未触发过润色：显示润色按钮 */
                      <button
                        type="button"
                        title="AI 检测语音识别错误"
                        onClick={() => {
                          const idx = parseInt(msg.id.split('-')[1] ?? '-1', 10)
                          const q = group[idx]
                          if (q) void autoPolish(msg.id, q.id, msg.content)
                        }}
                        className="flex h-5 items-center gap-1 rounded px-1.5 text-2xs text-ink-400 transition-colors hover:bg-subtle hover:text-ink-600"
                      >
                        <Wand2 size={10} />
                        润色
                      </button>
                    )}
                  </div>
                )}
              </div>
            )
          })}
        </div>
      </div>

      {/* ═══ 浮动弹窗（fixed 定位，浮在对话框之上） ═══ */}
      <AnimatePresence>
        {assistTarget && popoverPos && (
          <FloatingPopover pos={popoverPos} onClose={() => { setAssistTarget(null); setPopoverPos(null) }}>
            <div className="flex items-center justify-between border-b border-line px-4 py-3">
              <div className="flex items-center gap-2">
                <Sparkles size={14} className="text-ok" />
                <span className="text-body font-medium text-ink-700">
                  {assistTarget.kind === 'hint' ? 'AI 思路提示' : 'AI 答题大纲'}
                </span>
                <span className="rounded-full bg-subtle px-2 py-0.5 text-xs text-ink-400">本次练习内可反复查看</span>
              </div>
              <div className="flex items-center gap-1">
                <button
                  onClick={() => regenerate(assistTarget.questionId, assistTarget.kind)}
                  disabled={generating !== null}
                  aria-label="重新生成"
                  title="重新生成"
                  className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900 disabled:pointer-events-none disabled:opacity-40"
                >
                  <RefreshCw size={13} />
                </button>
                <button onClick={() => { setAssistTarget(null); setPopoverPos(null) }} aria-label="关闭" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="max-h-[320px] overflow-y-auto px-4 py-3">
              {generating !== null ? (
                <p className="flex items-center gap-1.5 text-sm text-ink-400">
                  <Sparkles size={12} className="animate-pulse text-ok" />
                  {assistTarget.kind === 'hint' ? '正在生成思路提示…' : '正在生成答题大纲…'}
                </p>
              ) : assistContent ? (
                <MarkdownRenderer>{assistContent}</MarkdownRenderer>
              ) : null}
            </div>
          </FloatingPopover>
        )}
      </AnimatePresence>

      <AnimatePresence>
        {expandedPolish && polishPos && polishResults[expandedPolish] && (
          <FloatingPopover pos={polishPos} onClose={() => { setExpandedPolish(null); setPolishPos(null) }}>
            <div className="flex items-center justify-between border-b border-line px-3 py-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-ink-700">
                <Wand2 size={12} className="text-ok" />
                语音识别修复
              </span>
              <button onClick={() => { setExpandedPolish(null); setPolishPos(null) }} aria-label="关闭" className="rounded-sm p-0.5 text-ink-400 hover:text-ink-900">
                <X size={12} />
              </button>
            </div>
            <div className="px-3 py-2.5">
              <p className="text-xs leading-5 text-ink-500">修复后：</p>
              <p className="mt-1 text-body leading-relaxed text-ink-800">{polishResults[expandedPolish].polished}</p>
            </div>
            <div className="flex items-center justify-end gap-2 border-t border-line px-3 py-2">
              <button type="button" onClick={() => expandedPolish && ignorePolish(expandedPolish)} className="rounded-sm px-2 py-1 text-xs text-ink-500 hover:text-ink-700">忽略</button>
              <button
                type="button"
                onClick={() => {
                  const qId = group[parseInt(expandedPolish.split('-')[1] ?? '-1', 10)]?.id
                  if (qId) applyPolish(expandedPolish, qId)
                }}
                className="flex items-center gap-1 rounded-sm bg-ok px-2.5 py-1 text-xs font-medium text-white hover:brightness-110"
              >
                <Check size={11} /> 替换
              </button>
            </div>
          </FloatingPopover>
        )}
      </AnimatePresence>

      {/* 底部输入区 */}
      <div className="shrink-0 rounded-b-xl border border-t-0 border-line bg-surface px-3.5 py-2.5">
        {isFinished ? (
          <div className="flex items-center justify-center gap-3 py-1">
            <span className="text-sm text-ink-400">全部作答完毕，提交评分？</span>
            <button
              type="button"
              onClick={handleSubmit}
              disabled={submitting}
              className="flex items-center gap-1.5 rounded-full bg-ok px-3 py-1.5 text-sm font-medium text-white transition-all hover:brightness-110 disabled:opacity-50"
            >
              {submitting ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              {submitting ? '评分中…' : '提交评分'}
            </button>
          </div>
        ) : (
          <div className="flex items-end gap-2">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              rows={1}
              placeholder="输入你的回答… (Enter 发送)"
              disabled={submitting}
              className="min-h-[36px] max-h-[120px] flex-1 resize-none bg-transparent text-body leading-5 text-ink-900 outline-none placeholder:text-ink-400 disabled:opacity-50"
              style={{ fieldSizing: 'content' } as React.CSSProperties}
            />
            <button
              type="button"
              onClick={sendAnswer}
              disabled={!input.trim() || submitting}
              aria-label="发送回答"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-ok text-white transition-opacity hover:brightness-110 disabled:opacity-40"
            >
              <Send size={14} />
            </button>
          </div>
        )}
      </div>
    </div>
  )
}

/* ═══ 浮动弹窗容器（侧栏停靠：左/右侧空白区域，随滚动跟踪按钮位置） ═══ */
function FloatingPopover({
  pos,
  onClose,
  children,
}: {
  pos: PopoverPos
  onClose: () => void
  children: React.ReactNode
}) {
  const boxRef = useRef<HTMLDivElement>(null)
  const [top, setTop] = useState(pos.top)

  // 点击外部关闭
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) onClose()
    }
    const timer = setTimeout(() => document.addEventListener('mousedown', handler), 0)
    return () => { clearTimeout(timer); document.removeEventListener('mousedown', handler) }
  }, [onClose])

  // 滚动时重新计算按钮的垂直位置，保持弹窗与按钮对齐
  useEffect(() => {
    const scrollEl = pos.btnEl.closest('.overflow-y-auto')
    if (!scrollEl) return
    const recalc = () => {
      const btnRect = pos.btnEl.getBoundingClientRect()
      const vh = window.innerHeight
      const gap = 8
      const popoverH = boxRef.current?.offsetHeight ?? 320
      let newTop = btnRect.top
      if (newTop + popoverH > vh - gap) newTop = vh - popoverH - gap
      if (newTop < gap) newTop = gap
      setTop(newTop)
    }
    scrollEl.addEventListener('scroll', recalc, { passive: true })
    // 也监听窗口 resize
    window.addEventListener('resize', recalc)
    return () => { scrollEl.removeEventListener('scroll', recalc); window.removeEventListener('resize', recalc) }
  }, [pos.btnEl])

  // 初始位置也做一次边界检查
  useEffect(() => {
    const vh = window.innerHeight
    const gap = 8
    const popoverH = boxRef.current?.offsetHeight ?? 320
    let newTop = pos.top
    if (newTop + popoverH > vh - gap) newTop = vh - popoverH - gap
    if (newTop < gap) newTop = gap
    if (newTop !== top) setTop(newTop)
  }, [pos.top]) // eslint-disable-line react-hooks/exhaustive-deps

  const popoverW = Math.min(300, window.innerWidth * 0.26)

  return (
    <motion.div
      ref={boxRef}
      initial={{ opacity: 0, x: pos.side === 'left' ? -8 : 8 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: pos.side === 'left' ? -8 : 8 }}
      transition={{ duration: 0.15, ease: 'easeOut' }}
      style={{
        position: 'fixed',
        top,
        left: pos.left,
        width: popoverW,
        zIndex: 200,
      }}
      className="max-h-[80vh] overflow-y-auto rounded-lg border border-line bg-surface shadow-xl"
    >
      {children}
    </motion.div>
  )
}
