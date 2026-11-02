import { memo, useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { GraduationCap, Search, Trash2 } from 'lucide-react'
import { useLayoutMode, usePageHeader } from '@/components/Layout'
import { Switch } from '@/components/ui/switch'
import { Button } from '@/components/ui/button'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import AssistantMessage from '@/pages/memory/AssistantMessage'
import ChatInput from '@/pages/memory/ChatInput'
import ConfirmCardDialog from '@/pages/knowledge/ConfirmCardDialog'
import EmptyWelcome from '@/pages/memory/EmptyWelcome'
import SourceDrawer from '@/pages/memory/SourceDrawer'
import { filterSourcesByScope, noteInScope, type MemoryScope } from '@/pages/memory/scope'
import { getAIProvider, isAbortError } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import AutoLink from '@/components/shared/AutoLink'
import { notify } from '@/lib/toast'
import { useChatStore } from '@/store/useChatStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useNoteCounts } from '@/store/useStatsStore'
import { useAIReady } from '@/store/useSettingsStore'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useVocabStore } from '@/store/useVocabStore'
import type { ChatMessage, KnowledgeLevel } from '@/types'
import IELTSWelcome from './IELTSWelcome'
import TextSelectionMenu from './TextSelectionMenu'
import BookScene, { type BookPhase } from './BookScene'
import FeatureShell from './FeatureShell'
import WritingTab, { type WritingTabHandle } from './WritingTab'
import PlanTab from './PlanTab'
import VocabTab, { type VocabTabHandle } from './VocabTab'
import SpeakingTab, { type SpeakingTabHandle } from './SpeakingTab'
import ChatTab from './ChatTab'
import MemoryAskPanel from './MemoryAskPanel'

const FEATURE_LABELS: Record<string, string> = {
  writing: '写作批改',
  plan: '学习计划',
  vocab: '词汇闪卡',
  speaking: '口语练习',
  chat: '雅思对话',
}

/* ---- UserBubble（与 Memory.tsx 完全一致）---- */
function UserBubble({ content }: { content: string }) {
  return (
    <motion.div
      initial={{ x: 20, opacity: 0 }}
      animate={{ x: 0, opacity: 1 }}
      transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
      className="flex justify-end"
    >
      <div className="max-w-[70%] whitespace-pre-wrap rounded-md rounded-br-[4px] bg-brand-500 px-4 py-3 text-md leading-[22px] text-white shadow-card">
        <AutoLink text={content} linkClassName="font-medium text-white underline underline-offset-2" />
      </div>
    </motion.div>
  )
}

function findPrevUser(messages: ChatMessage[], idx: number): string {
  for (let i = idx - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return messages[i].content
  }
  return ''
}

/* ---- 消息列表（memo 化）----
 * 抽成独立 memo 组件：父组件因输入框打字等无关 state 重渲染时，
 * 只要 messages/pendingId/deepThink/feedback 等 props 未变就跳过整个列表的重渲染。 */
interface MessageListProps {
  messages: ChatMessage[]
  pendingId: string | null
  deepThink: boolean
  generating: boolean
  feedback: Record<string, 'up' | 'down'>
  scrollRef: RefObject<HTMLDivElement | null>
  onScroll: () => void
  onOpenSource: (id: string) => void
  onFeedback: (id: string, value: 'up' | 'down') => void
  onSaveToKnowledge: (msg: ChatMessage) => void
  runAsk: (question: string, targetId?: string) => void
}

const MessageList = memo(function MessageList({
  messages,
  pendingId,
  deepThink,
  generating,
  feedback,
  scrollRef,
  onScroll,
  onOpenSource,
  onFeedback,
  onSaveToKnowledge,
  runAsk,
}: MessageListProps) {
  return (
    <div ref={scrollRef} onScroll={onScroll} className="flex-1 overflow-y-auto overscroll-contain py-2 pr-1">
      <div className="flex flex-col gap-6 pb-2">
        {messages.map((m, i) =>
          m.role === 'user' ? (
            <UserBubble key={m.id} content={m.content} />
          ) : (
            <AssistantMessage
              key={m.id}
              message={m}
              isPending={pendingId === m.id}
              showThinking={deepThink}
              promptText={findPrevUser(messages, i)}
              feedback={feedback[m.id]}
              onOpenSource={onOpenSource}
              onRegenerate={(msg) => {
                if (generating) return
                const all = useChatStore.getState().messages
                const idx = all.findIndex((m2) => m2.id === msg.id)
                const q = findPrevUser(all, idx)
                if (!q) { notify.error('找不到对应的问题'); return }
                runAsk(q, msg.id)
              }}
              onFeedback={onFeedback}
              onSaveToKnowledge={onSaveToKnowledge}
            />
          ),
        )}
      </div>
    </div>
  )
})

/* ---- 主组件 ---- */
export default function FishAssistant() {
  /* ── 聊天共享状态 ── */
  const messages = useChatStore((s) => s.messages)
  const addMessage = useChatStore((s) => s.addMessage)
  const clearMessages = useChatStore((s) => s.clearMessages)
  const notes = useNotesStore((s) => s.notes)
  const counts = useNoteCounts()
  const aiReady = useAIReady()
  const { record } = useRecordInteraction()

  const [scope, setScope] = useState<MemoryScope>('all')
  const [input, setInput] = useState('')
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [deepThink, setDeepThink] = useState(true)
  const [drawerNoteId, setDrawerNoteId] = useState<string | null>(null)
  const [feedback, setFeedback] = useState<Record<string, 'up' | 'down'>>({})
  const [confirmOpen, setConfirmOpen] = useState(false)
  // 收藏 AI 答案为知识卡片：待确认的消息
  const [savingMsg, setSavingMsg] = useState<ChatMessage | null>(null)
  // 记忆检索子页（M6）：覆盖在常驻聊天层之上，关闭即丢弃本次问答历史
  const [memoryAskOpen, setMemoryAskOpen] = useState(false)

  const knowledgeCategories = useMemo(() => {
    const set = new Set<string>()
    for (const n of notes) {
      if (n.kind === 'knowledge' && n.category?.trim()) set.add(n.category.trim())
    }
    return [...set]
  }, [notes])

  const abortRef = useRef<AbortController | null>(null)
  const pendingRef = useRef<string | null>(null)
  const typeTimer = useRef<ReturnType<typeof setInterval> | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(true)

  /* ── IELTS 模式状态 ── */
  const ieltsEnabled = useIELTSStore((s) => s.enabled)
  const setIELTSEnabled = useIELTSStore((s) => s.setEnabled)
  const ieltsView = useIELTSStore((s) => s.ieltsView)
  const setIELTSView = useIELTSStore((s) => s.setIELTSView)
  const activeFeature = useIELTSStore((s) => s.activeFeature)
  const setActiveFeature = useIELTSStore((s) => s.setActiveFeature)

  // 写作批改内部层级（编辑态/结果态/范文解析详情页）：结果态/详情页时顶部返回键行为变为「返回上一级」
  const writingRef = useRef<WritingTabHandle>(null)
  const [writingMode, setWritingMode] = useState<'edit' | 'result' | 'analysis'>('edit')

  // 词汇闪卡内部层级（词汇页/闪卡复习）：复习中返回键回到词汇页
  const vocabRef = useRef<VocabTabHandle>(null)
  const [vocabMode, setVocabMode] = useState<'overview' | 'review'>('overview')

  // 口语练习内部层级（选题首页/练习/结果）：练习与结果中返回键回到选题首页
  const speakingRef = useRef<SpeakingTabHandle>(null)
  const [speakingMode, setSpeakingMode] = useState<'home' | 'practice' | 'result'>('home')

  // 小鱼动画控制：仅手动切换开关时播放，刷新页面/子页面返回均不播放
  const [fishAnimPlayed, setFishAnimPlayed] = useState(true)

  // 书场景钻出阶段（book→emerge→ready）：随 fishAnimPlayed 驱动。
  // 书本体常驻挂载不受影响，仅小鱼按阶段钻出/悬浮
  const [bookPhase, setBookPhase] = useState<BookPhase>('ready')
  useEffect(() => {
    if (!ieltsEnabled) return
    if (fishAnimPlayed) {
      setBookPhase('ready')
      return
    }
    setBookPhase('book')
    const t1 = setTimeout(() => setBookPhase('emerge'), 400)
    const t2 = setTimeout(() => setBookPhase('ready'), 2000)
    return () => {
      clearTimeout(t1)
      clearTimeout(t2)
    }
  }, [ieltsEnabled, fishAnimPlayed])

  const handleIELTSToggle = useCallback(
    (on: boolean) => {
      if (on) {
        setIELTSEnabled(true)
        setIELTSView('hub')
        setFishAnimPlayed(false) // 首次进入 → 播放动画
      } else {
        setIELTSEnabled(false)
        setIELTSView('hub')
        setActiveFeature(null)
        setFishAnimPlayed(false)
      }
    },
    [setIELTSEnabled, setIELTSView, setActiveFeature],
  )

  const handleFeatureSelect = useCallback(
    (feature: string) => {
      setActiveFeature(feature)
      setIELTSView('feature')
    },
    [setActiveFeature, setIELTSView],
  )

  const handleBackToHub = useCallback(() => {
    setIELTSView('hub')
    setActiveFeature(null)
    setWritingMode('edit')
    setVocabMode('overview')
    setSpeakingMode('home')
    setFishAnimPlayed(true) // 从子页面返回 → 不播动画
  }, [setIELTSView, setActiveFeature, setWritingMode, setVocabMode, setSpeakingMode, setFishAnimPlayed])

  const setPending = useCallback((id: string | null) => {
    pendingRef.current = id
    setPendingId(id)
  }, [])

  const cancelTypeIn = useCallback(() => {
    if (typeTimer.current) {
      clearInterval(typeTimer.current)
      typeTimer.current = null
    }
  }, [])

  /* ── 页头 ──
     首页（聊天视图）沿用**全局顶栏**（原来的样式，用户明确要恢复）：顶栏横跨整个窗口，
     标题在左、操作在右。雅思功能子页 / 记忆检索子页有自己的返回栏，那里不挂全局顶栏，
     否则会出现「雅思 · 写作」+「写作」两层标题。 */
  const headerlessPage = (ieltsEnabled && ieltsView === 'feature') || memoryAskOpen
  const headingSubtitle = !ieltsEnabled
    ? memoryAskOpen
      ? '按时间、分类、项目检索已确认的记忆'
      : '问它任何关于你记录过的事'
    : ieltsView === 'hub'
      ? '雅思学习助手'
      : writingMode === 'analysis' && activeFeature === 'writing'
        ? '雅思 · 范文解析'
        : `雅思 · ${FEATURE_LABELS[activeFeature ?? ''] ?? ''}`

  usePageHeader(
    headerlessPage
      ? null
      : {
          title: '小鱼助手',
          subtitle: headingSubtitle,
          actions: (
            <div className="flex items-center gap-3">
              {!ieltsEnabled && (
                <Button
                  variant="outline"
                  size="sm"
                  className="h-7 rounded-sm text-sm"
                  onClick={() => setMemoryAskOpen(true)}
                >
                  <Search size={13} className="mr-1" />
                  记忆检索
                </Button>
              )}
              {messages.length > 0 && (
                <Button variant="outline" size="sm" className="h-7 rounded-sm text-sm" onClick={() => setConfirmOpen(true)}>
                  <Trash2 size={13} className="mr-1" />
                  清空
                </Button>
              )}
              <span className="flex items-center gap-1.5 text-sm tracking-[0.02em] text-ai-500">
                <GraduationCap size={15} />
                雅思模式
              </span>
              <Switch
                checked={ieltsEnabled}
                onCheckedChange={handleIELTSToggle}
                aria-label="雅思模式"
                className="h-[18px] w-8 data-[state=checked]:bg-ai-500 [&>span]:h-3.5 [&>span]:w-3.5 [&>span]:data-[state=checked]:translate-x-[14px]"
              />
            </div>
          ),
        },
    [ieltsEnabled, ieltsView, activeFeature, writingMode, messages.length, headerlessPage],
  )

  /* ── 派生数据 ── */
  const liveNotes = useMemo(() => notes.filter((n) => !n.deletedAt).length, [notes])
  // 词汇闪卡到期数：>0 时 IELTS 欢迎页入口卡显示角标
  const vocabList = useVocabStore((s) => s.vocabList)
  const vocabDueCount = useMemo(
    () => vocabList.filter((v) => v.nextReview <= new Date().toISOString()).length,
    [vocabList],
  )
  const scopedCount = useMemo(() => {
    if (scope === 'all') return counts.total
    if (scope === 'daily') return counts.daily
    if (scope === 'knowledge') return notes.filter((n) => n.kind === 'knowledge' && !n.deletedAt).length
    return notes.filter((n) => noteInScope(n, 'recent30')).length
  }, [scope, counts.total, counts.daily, notes])

  /* ── 滚动钉底 ── */
  const handleScroll = useCallback(() => {
    const el = scrollRef.current
    if (!el) return
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80
  }, [])
  useEffect(() => {
    const el = scrollRef.current
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight
  }, [messages])

  /* ── 生成流程（与 Memory.tsx 完全一致）── */
  const runAsk = useCallback(
    async (question: string, targetId?: string) => {
      const chat = useChatStore.getState()
      let aiId = targetId
      let prevContent = ''
      if (aiId) {
        // 重新生成：不清空旧答案，保留到首个新 token 到来。
        // 若失败且首个 token 未到，可回滚恢复旧答案，避免内容丢失。
        prevContent = chat.messages.find((m) => m.id === aiId)?.content ?? ''
        chat.updateMessageNow(aiId, { sources: [], thinkingSteps: [] })
      } else {
        aiId = chat.addMessage({ role: 'assistant', content: '', thinkingSteps: [], sources: [] }).id
      }
      setPending(aiId)
      const controller = new AbortController()
      abortRef.current = controller
      try {
        const res = await record(
          'memory_chat',
          question,
          getAIProvider().ask(question, {
            signal: controller.signal,
            scope,
            onToken: (_, full) => useChatStore.getState().updateMessage(aiId, { content: full }),
            onThinking: (steps) => useChatStore.getState().updateMessage(aiId, { thinkingSteps: steps }),
          }),
          { scope },
        )
        const sources = filterSourcesByScope(res.sources, scope, (id) => useNotesStore.getState().getById(id))
        useChatStore.getState().updateMessageNow(aiId, { content: res.answer, sources, thinkingSteps: res.thinkingSteps })
      } catch (err) {
        const partial = useChatStore.getState().messages.find((m) => m.id === aiId)?.content ?? ''
        if (isAbortError(err)) {
          // 中止：已有新内容则保留 + 标记；否则还原旧答案
          useChatStore.getState().updateMessageNow(aiId, {
            content: partial && partial !== prevContent ? `${partial}\n\n*（已停止生成）*` : prevContent || '*（已停止生成）*',
          })
        } else {
          if (partial && partial !== prevContent) {
            // 已有部分新内容：保留并追加内联失败标记，用户能看出答案不完整
            useChatStore.getState().updateMessageNow(aiId, { content: `${partial}\n\n*（生成中断，点「重新生成」重试）*` })
          } else {
            // 首个 token 未到即失败：回滚旧答案，避免最后一个好答案丢失
            useChatStore.getState().updateMessageNow(aiId, { content: prevContent || '抱歉，回答生成失败了，请稍后重试。' })
          }
          notify.error('AI 回答失败，请稍后重试')
        }
      } finally {
        setPending(null)
        abortRef.current = null
      }
    },
    [scope, setPending, record],
  )

  const send = useCallback(
    (raw: string) => {
      const q = raw.trim()
      if (!q || pendingRef.current) return
      cancelTypeIn()
      setInput('')
      addMessage({ role: 'user', content: q })
      void runAsk(q)
    },
    [addMessage, cancelTypeIn, runAsk],
  )

  const stop = useCallback(() => abortRef.current?.abort(), [])

  useEffect(() => {
    if (!pendingId) return
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') abortRef.current?.abort() }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pendingId])

  useEffect(() => () => { cancelTypeIn(); abortRef.current?.abort() }, [cancelTypeIn])

  // 记忆检索子页：Esc 关闭（与返回键行为一致）
  useEffect(() => {
    if (!memoryAskOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMemoryAskOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [memoryAskOpen])

  const typeAndSend = useCallback(
    (question: string) => {
      if (pendingRef.current) return
      cancelTypeIn()
      setInput('')
      let i = 0
      typeTimer.current = setInterval(() => {
        i += 1
        setInput(question.slice(0, i))
        if (i >= question.length) { cancelTypeIn(); setTimeout(() => send(question), 120) }
      }, 40)
    },
    [cancelTypeIn, send],
  )

  const handleInputChange = useCallback((v: string) => { cancelTypeIn(); setInput(v) }, [cancelTypeIn])

  const handleFeedback = useCallback(
    (id: string, value: 'up' | 'down') => {
      const current = feedback[id]
      setFeedback((f) => {
        const next = { ...f }
        if (current === value) delete next[id]
        else next[id] = value
        return next
      })
      if (current !== value) {
        notify.info(value === 'up' ? '感谢点赞，小鱼会继续努力 ✦' : '已记录反馈，会努力改进')
      }
    },
    [feedback],
  )

  const generating = pendingId !== null

  const handleClear = useCallback(() => {
    abortRef.current?.abort()
    clearMessages()
    setFeedback({})
    setConfirmOpen(false)
    notify.success('已清空对话')
  }, [clearMessages])

  /* ── 子页面内容 ── */
  const renderFeature = () => {
    switch (activeFeature) {
      case 'writing': return <WritingTab ref={writingRef} onModeChange={setWritingMode} />
      case 'plan': return <PlanTab />
      case 'vocab': return <VocabTab ref={vocabRef} onModeChange={setVocabMode} />
      case 'speaking': return <SpeakingTab ref={speakingRef} onModeChange={setSpeakingMode} />
      case 'chat': return <ChatTab />
      default: return null
    }
  }

  /* ── 收藏 AI 答案为知识卡片 ── */
  const handleSaveToKnowledgeConfirm = useCallback(
    (title: string, category: string, tags: string[], contentMarkdown: string, level: KnowledgeLevel) => {
      if (!savingMsg) return
      useNotesStore.getState().addNote({
        title,
        contentMarkdown,
        kind: 'knowledge',
        category: category || undefined,
        tags,
        source: {
          type: 'chat',
          refId: savingMsg.id,
          aiLevel: level,
          // 保存提炼源文本（前 4000 字），供后续「重新提炼」复用
          draftRaw: savingMsg.content.slice(0, 4000),
        },
      })
      setSavingMsg(null)
      notify.success('已收藏为知识卡片，可在「知识库」查看')
    },
    [savingMsg],
  )

  /* ── 共享的消息列表（默认模式和 IELTS hub 模式共用，memo 化避免打字时整列表重渲染）── */
  const messageList = (
    <MessageList
      messages={messages}
      pendingId={pendingId}
      deepThink={deepThink}
      generating={generating}
      feedback={feedback}
      scrollRef={scrollRef}
      onScroll={handleScroll}
      onOpenSource={setDrawerNoteId}
      onFeedback={handleFeedback}
      onSaveToKnowledge={setSavingMsg}
      runAsk={runAsk}
    />
  )

  /* ── 共享的输入条 ── */
  const chatInputBar = (
    <ChatInput
      value={input}
      onChange={handleInputChange}
      onSend={() => send(input)}
      onStop={stop}
      generating={generating}
      scope={scope}
      onScopeChange={setScope}
      scopedCount={scopedCount}
      deepThink={deepThink}
      onDeepThinkChange={setDeepThink}
      aiReady={aiReady}
    />
  )

  const sourceDrawer = <SourceDrawer noteId={drawerNoteId} onClose={() => setDrawerNoteId(null)} />

  const isFeature = ieltsEnabled && ieltsView === 'feature'

  // 首页聊天视图：`fill` —— 保留全局顶栏（恢复原来的样子），内容区贴满顶栏以下；
  // 雅思功能子页 / 记忆检索子页：`headerless` —— 不渲染全局顶栏，返回栏自带标题。
  // 不能用两个独立 hook 分别声明（都会往同一个 mode 写，互相覆盖），必须走 useLayoutMode。
  useLayoutMode(headerlessPage ? 'headerless' : 'fill')

  return (
    <div
      className={`relative mx-auto flex h-[var(--content-h)] w-full flex-col ${
        isFeature || memoryAskOpen ? 'max-w-none' : 'max-w-[780px] pb-[var(--gutter-y)]'
      }`}
    >
      {/* 常驻内容层：空态场景 / 消息列表 + 输入条。功能子页打开时淡出后隐藏（保持挂载，
          保证回忆书浮动相位在模式切换与子页往返间不重置）。
          淡出替代瞬时 invisible：底部输入条随过渡一起消失，而不是子页加载后突兀弹走；
          visibility 在淡出结束后才翻 hidden（framer 支持按 delay 分属性过渡），
          返回时立即恢复可见并淡入，与子页退出动画交叉淡变。 */}
      <motion.div
        initial={false}
        animate={{
          opacity: isFeature ? 0 : 1,
          visibility: isFeature ? 'hidden' : 'visible',
        }}
        transition={{
          opacity: { duration: 0.18, ease: 'easeOut' },
          visibility: { delay: isFeature ? 0.18 : 0 },
        }}
        aria-hidden={isFeature}
        className="flex min-h-0 flex-1 flex-col"
      >
        {messages.length === 0 ? (
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
            <div className="flex min-h-full flex-col items-center justify-center px-4 py-6">
              {/* 书场景：跨模式常驻（鱼仅雅思模式叠加；无便签时回忆书页不显示书） */}
              {(ieltsEnabled || liveNotes > 0) && (
                <BookScene
                  showFish={ieltsEnabled}
                  animateEmergence={!fishAnimPlayed}
                  phase={bookPhase}
                />
              )}
              {ieltsEnabled ? (
                <IELTSWelcome
                  phase={bookPhase}
                  onSelectFeature={handleFeatureSelect}
                  vocabDueCount={vocabDueCount}
                />
              ) : (
                <EmptyWelcome totalNotes={counts.total} liveNotes={liveNotes} onPick={typeAndSend} />
              )}
            </div>
          </div>
        ) : (
          messageList
        )}
        {chatInputBar}
        {sourceDrawer}
      </motion.div>

      {/* ═══ IELTS 功能子页面：绝对定位覆盖，常驻内容层在其下保持挂载 ═══ */}
      {/* AnimatePresence 必须常驻挂载、条件写在内部：写在外部会在 isFeature 翻转时整个
          卸载，子页的 exit 动画从不执行 —— 返回雅思中心时子页是瞬移消失而非滑出 */}
      <AnimatePresence mode="wait">
        {isFeature && (
          <div key={activeFeature} className="absolute inset-0 z-10 flex flex-col">
            <FeatureShell
              // 标题分级：写作批改的范文解析详情页显示「范文解析」，其余按功能名
              title={
                activeFeature === 'writing' && writingMode === 'analysis'
                  ? '范文解析'
                  : (FEATURE_LABELS[activeFeature ?? ''] ?? '')
              }
              // 返回键分级：写作批改结果态/范文解析详情页 → 返回编辑态；词汇闪卡复习 → 返回词汇页；
              // 口语练习练习中/结果页 → 返回选题首页（练习中由 SpeakingTab 内处理草稿确认）；其余 → 返回雅思中心
              backLabel={
                activeFeature === 'writing' && (writingMode === 'result' || writingMode === 'analysis') ? '返回编辑'
                  : activeFeature === 'vocab' && vocabMode === 'review' ? '退出复习'
                    : activeFeature === 'speaking' && speakingMode !== 'home' ? '返回选题'
                      : '返回'
              }
              onBack={() => {
                if (activeFeature === 'writing' && writingMode === 'result') {
                  writingRef.current?.backToEdit()
                } else if (activeFeature === 'writing' && writingMode === 'analysis') {
                  writingRef.current?.exitAnalysis()
                } else if (activeFeature === 'vocab' && vocabMode === 'review') {
                  vocabRef.current?.backToOverview()
                } else if (activeFeature === 'speaking' && speakingMode !== 'home') {
                  speakingRef.current?.backToHome()
                } else {
                  handleBackToHub()
                }
              }}
            >
              {renderFeature()}
            </FeatureShell>
            {/* 全局划选菜单：雅思模式下选中文字可保存到词汇闪卡或高亮 */}
            <TextSelectionMenu enabled={ieltsEnabled} />
          </div>
        )}
      </AnimatePresence>

      {/* ═══ 记忆检索子页：绝对定位覆盖常驻聊天层；问答历史不持久化，关闭即清 ═══ */}
      <AnimatePresence>
        {memoryAskOpen && (
          <div key="memory-ask" className="absolute inset-0 z-20 flex flex-col bg-base">
            <FeatureShell
              title="记忆检索"
              subtitle="只检索已确认的记忆"
              onBack={() => setMemoryAskOpen(false)}
            >
              <MemoryAskPanel />
            </FeatureShell>
          </div>
        )}
      </AnimatePresence>

      {/* 收藏 AI 答案为知识卡片 */}
      <ConfirmCardDialog
        open={savingMsg !== null}
        onOpenChange={(o) => !o && setSavingMsg(null)}
        raw={savingMsg?.content ?? ''}
        rawTitle={savingMsg ? `回忆书 · ${savingMsg.content.slice(0, 20)}` : ''}
        source={{ type: 'chat', refId: savingMsg?.id }}
        categories={knowledgeCategories}
        onConfirm={handleSaveToKnowledgeConfirm}
      />

      {/* 清空对话二次确认 */}
      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent className="rounded-xl bg-surface">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-ink-900">清空当前对话？</AlertDialogTitle>
            <AlertDialogDescription>将删除本次对话的全部消息，该操作不可撤销。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-sm">取消</AlertDialogCancel>
            <AlertDialogAction className="rounded-sm bg-red text-white hover:bg-red" onClick={handleClear}>
              清空对话
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
