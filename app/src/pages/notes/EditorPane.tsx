/**
 * 编辑器区（notes.md §三）：标题 + meta 行 + 工具栏 + AI 预览条 +
 * 源码/预览双栏（可拖分栏、滚动同步、可点待办）+ 底部状态栏。
 */
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as RPointerEvent,
} from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { format } from 'date-fns'
import { Check, ChevronDown, Link2, Loader2, Plus, Sparkles, X } from 'lucide-react'
import { getAIProvider, isAbortError } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useNotePreview } from '@/hooks/useNotePreview'
import EmptyState from '@/components/shared/EmptyState'
import Tag from '@/components/shared/Tag'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Switch } from '@/components/ui/switch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { relTime, wordCount } from '@/lib/date'
import { setEditingNoteId } from '@/lib/syncBridge'
import { getRelatedTargets } from '@/lib/related'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { loadLocalPrefs } from '@/pages/settings/localPrefs'
import { useNotesStore } from '@/store/useNotesStore'
import { useAIReady } from '@/store/useSettingsStore'
import type { Note, NoteKind } from '@/types'
import AIPreviewBar from './AIPreviewBar'
import MarkdownEditor from './MarkdownEditor'
import Toolbar, { AI_ACTIONS, type AIAction, type ViewMode } from './Toolbar'
import { KIND_LABEL, suggestTags, suggestTitle } from './constants'
import { applyOp, type ToolbarOp } from './markdownOps'

/* ---------------- 关联卡片回显 chip ---------------- */

/** 被关联知识卡片 chip：悬浮预览卡片内容 + 点击跳转知识库 */
function LinkingCardChip({ card, last }: { card: Note; last: boolean }) {
  const navigate = useNavigate()
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(card.id)
  return (
    <span className="flex items-center">
      <button
        {...preview}
        type="button"
        onClick={() => navigate(`/knowledge?open=${card.id}`)}
        className="max-w-40 truncate text-ai-600 transition-colors hover:text-ai-700 hover:underline"
        title={`知识卡片「${card.title}」`}
      >
        {card.title}
      </button>
      {!last && <span className="mx-1 text-ink-300">·</span>}
    </span>
  )
}

/* ---------------- AI 任务状态 ---------------- */

type ApplyMode = 'replace' | 'cursor' | 'append' | 'ask'

interface AITask {
  action: AIAction
  label: string
  text: string
  streaming: boolean
  applyMode: ApplyMode
  range: { start: number; end: number }
  question?: string
  /** 生成失败信息；存在时保留已流出的部分内容并显示重试入口，而非整个清空 */
  error?: string
}

const AI_LABEL: Record<AIAction, string> = {
  ...Object.fromEntries(AI_ACTIONS.map((a) => [a.action, a.label])),
  ask: '自由提问',
} as Record<AIAction, string>

/* ---------------- 预览渲染（可点击待办） ---------------- */

/** 300ms 防抖：预览区不随每次击键全量重渲染 Markdown */
function useDebounced<T>(value: T, delay: number): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), delay)
    return () => clearTimeout(t)
  }, [value, delay])
  return v
}

// 预览区按需懒加载：vendor-markdown（约 330KB）不进入便签页首屏同步路径
const PreviewPane = lazy(() => import('./PreviewPane'))

/* ---------------- 主组件 ---------------- */

interface EditorPaneProps {
  note: Note | undefined
  onRequestNew: () => void
  focusMode: boolean
  onToggleFocus: () => void
}

export default function EditorPane({ note, onRequestNew, focusMode, onToggleFocus }: EditorPaneProps) {
  const navigate = useNavigate()
  const updateNote = useNotesStore((s) => s.updateNote)
  const addTag = useNotesStore((s) => s.addTag)
  const removeTag = useNotesStore((s) => s.removeTag)
  const aiReady = useAIReady()
  const { record } = useRecordInteraction()

  const [title, setTitle] = useState('')
  const [content, setContent] = useState('')
  const [dirty, setDirty] = useState(false)
  const [saveState, setSaveState] = useState<'saved' | 'saving'>('saved')
  const [cursor, setCursor] = useState({ ln: 1, col: 1 })
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    // 挂载即有便签时按类型预取默认视图，避免首帧闪烁；
    // 无便签时保持 split，选中后由下方 noteId effect 按类型设置
    if (note) {
      const { defaultManualView, defaultAiView } = loadLocalPrefs().editor
      return note.aiGenerated ? defaultAiView : defaultManualView
    }
    return 'split'
  })
  const [aiEnabled, setAiEnabled] = useState(() => localStorage.getItem('sg-ai-completion') !== 'off')
  const [ghostTitle, setGhostTitle] = useState<string | null>(null)
  const [task, setTask] = useState<AITask | null>(null)
  const [askInput, setAskInput] = useState('')
  const [tagInput, setTagInput] = useState<string | null>(null)
  const [ratio, setRatio] = useState(0.5)

  // 被知识卡片关联回显（只读）：入链中 kind='knowledge' 的卡片；每次渲染现算，
  // store 变更（如知识页新增关联）会触发本组件重渲染，无需 memo
  const linkingCards = note ? getRelatedTargets(note.id).filter((n) => n.kind === 'knowledge') : []

  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const previewRef = useRef<HTMLDivElement | null>(null)
  const panesRef = useRef<HTMLDivElement | null>(null)
  const aiAbort = useRef<AbortController | null>(null)
  const syncGuard = useRef(0)
  const noteId = note?.id

  /* 增量同步编辑守卫：正在编辑的便签，远端 patch 的标题/正文推迟到失焦/切换后再应用 */
  useEffect(() => {
    setEditingNoteId(noteId ?? null)
    return () => setEditingNoteId(null)
  }, [noteId])

  /* latest 快照：切便签/卸载时兜底落盘。
   *
   * ⚠️ 必须用 loadedId 守卫：noteId 变化后的那一次 render 里，
   * title/content 仍是「上一条便签」的草稿，若无条件写成
   * { id: 新 noteId, title: 旧 title } ，紧接着的 flush 就会把旧内容
   * 覆盖进新便签 —— 旧便签的编辑丢失、新便签被脏写。
   * 因此仅当草稿确实属于当前 noteId（已由重置 effect 装载）时才更新快照。 */
  const latest = useRef({ id: '', title: '', content: '', dirty: false })
  const loadedId = useRef<string | undefined>(undefined)
  /* 每轮渲染后同步快照（不在 render 期写 ref，React 并发下 render 必须纯净）。
   * ⚠️ 必须声明在「切换便签的重置 effect」之前：noteId 刚变化的那次 commit 里，
   * 重置 effect 已把 loadedId 置为新 noteId，但 title/content 仍是旧便签草稿；
   * 本 effect 若排在它后面，会用旧草稿覆盖新快照。排在前面则本轮 guard 先失败跳过，
   * 下一轮（重置已装载新草稿）才同步 —— 语义与原先 render 期的守卫一致。 */
  useEffect(() => {
    if (loadedId.current === noteId) {
      latest.current = { id: noteId ?? '', title, content, dirty }
    }
  })
  const flushLatest = useCallback(() => {
    const l = latest.current
    if (l.id && l.dirty) {
      useNotesStore.getState().updateNote(l.id, { title: l.title, contentMarkdown: l.content })
      latest.current = { ...l, dirty: false }
    }
  }, [])

  /* 切换便签：先落盘旧草稿，再中止 AI 任务 */
  useEffect(() => {
    flushLatest()
    setTask(null)
    setGhostTitle(null)
    aiAbort.current?.abort()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId])
  useEffect(() => () => flushLatest(), [flushLatest])

  /* 关页/刷新兜底：把 1s 防抖窗口内的草稿写入 store，
   * 否则最后一个防抖周期内的击键会因 beforeunload 丢失 */
  useEffect(() => {
    const onUnload = () => flushLatest()
    window.addEventListener('beforeunload', onUnload)
    window.addEventListener('pagehide', onUnload)
    return () => {
      window.removeEventListener('beforeunload', onUnload)
      window.removeEventListener('pagehide', onUnload)
    }
  }, [flushLatest])

  /* note id 变化 → 重置本地草稿（本 effect 声明在 flush effect 之后，
   * 保证同一次 noteId 变更中「先落盘旧草稿、后装载新草稿」） */
  useEffect(() => {
    const nextTitle = note && note.title !== '未命名便签' ? note.title : ''
    const nextContent = note?.contentMarkdown ?? ''
    setTitle(nextTitle)
    setContent(nextContent)
    setDirty(false)
    setSaveState('saved')
    setCursor({ ln: 1, col: 1 })
    // 打开便签的默认视图由设置决定：AI 生成 → defaultAiView（成品直接看效果），
    // 手动创建 → defaultManualView（开箱即写）。仅 noteId 变化时重设；
    // 同一便签内用户手动切换的视图不受影响
    if (note) {
      const { defaultManualView, defaultAiView } = loadLocalPrefs().editor
      setViewMode(note.aiGenerated ? defaultAiView : defaultManualView)
    }
    // 草稿归属切换到新便签，此后 render 阶段才可继续同步快照
    loadedId.current = noteId
    latest.current = { id: noteId ?? '', title: nextTitle, content: nextContent, dirty: false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [noteId])

  /* 自动保存（1s 防抖，notes.md 快捷键表） */
  useEffect(() => {
    if (!dirty || !noteId) return
    setSaveState('saving')
    const t = setTimeout(() => {
      updateNote(noteId, { title, contentMarkdown: content })
      setSaveState('saved')
      setDirty(false)
    }, 1000)
    return () => clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [title, content, dirty, noteId])

  /* AI 幽灵标题：正文 ≥20 字且标题为空时浮现（notes.md §3.1） */
  useEffect(() => {
    if (!noteId || title.trim() !== '' || wordCount(content) < 20) {
      setGhostTitle(null)
      return
    }
    const t = setTimeout(() => {
      const s = suggestTitle(content)
      setGhostTitle(s || null)
    }, 800)
    return () => clearTimeout(t)
  }, [content, title, noteId])

  const markDirty = () => setDirty(true)

  const handleContentChange = (v: string) => {
    setContent(v)
    markDirty()
  }

  const saveNow = useCallback(() => {
    const l = latest.current
    if (!l.id) return
    updateNote(l.id, { title: l.title, contentMarkdown: l.content })
    setDirty(false)
    setSaveState('saved')
    notify.success('已保存')
  }, [updateNote])

  /* 页内快捷键：⌘S 保存 · ⌘⇧P 专注 · ⌘1/2/3 视图 · Esc 关闭预览条 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault()
        saveNow()
        return
      }
      if (mod && e.shiftKey && e.key.toLowerCase() === 'p') {
        e.preventDefault()
        onToggleFocus()
        return
      }
      if (mod && ['1', '2', '3'].includes(e.key)) {
        e.preventDefault()
        setViewMode(e.key === '1' ? 'edit' : e.key === '2' ? 'split' : 'preview')
        return
      }
      if (e.key === 'Escape') {
        setTask((t) => {
          if (t) {
            aiAbort.current?.abort()
            return null
          }
          return t
        })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [saveNow, onToggleFocus])

  /* 工具栏操作：作用于 textarea 选区 */
  const handleOp = useCallback(
    (op: ToolbarOp): boolean => {
      const ta = textareaRef.current
      if (!ta || !noteId) return false
      const r = applyOp({ value: ta.value, start: ta.selectionStart, end: ta.selectionEnd }, op)
      setContent(r.value)
      markDirty()
      requestAnimationFrame(() => {
        ta.focus()
        ta.selectionStart = r.selStart
        ta.selectionEnd = r.selEnd
      })
      return true
    },
    [noteId],
  )

  /* ---------------- AI 操作 ---------------- */
  const runAI = useCallback(
    async (action: AIAction, question?: string) => {
      if (!noteId) return
      if (action === 'titletags') {
        const untitled = title.trim() === ''
        const st = suggestTitle(content)
        const tags = suggestTags(content, note?.tags ?? [])
        if (untitled && st) {
          setTitle(st)
          markDirty()
        }
        tags.forEach((t) => addTag(noteId, t))
        if ((untitled && st) || tags.length > 0) notify.ai('已生成标题与标签建议')
        else notify.info('标题与标签已就绪')
        return
      }

      const ta = textareaRef.current
      const start = ta?.selectionStart ?? content.length
      const end = ta?.selectionEnd ?? content.length
      const hasSel = end > start
      const sel = hasSel ? content.slice(start, end) : content
      const ai = getAIProvider()
      aiAbort.current?.abort()
      const ctrl = new AbortController()
      aiAbort.current = ctrl
      const stream = {
        signal: ctrl.signal,
        onToken: (_c: string, full: string) => setTask((t) => (t ? { ...t, text: full } : t)),
      }
      const base = { action, range: { start, end }, question }

      try {
        switch (action) {
          case 'structure':
            setTask({ ...base, label: AI_LABEL.structure, text: '', streaming: true, applyMode: 'replace' })
            await record(
              'memo',
              sel,
              ai.structure(sel, { target: note?.kind === 'daily' ? 'daily' : 'memo', ...stream }),
            )
            break
          case 'continue':
            setTask({ ...base, label: AI_LABEL.continue, text: '', streaming: true, applyMode: 'cursor' })
            await record('other', content.slice(0, start), ai.complete(content.slice(0, start), stream))
            break
          case 'polish':
            setTask({ ...base, label: AI_LABEL.polish, text: '', streaming: true, applyMode: 'replace' })
            await record(
              'other',
              sel,
              ai.chat(
                [
                  {
                    role: 'system',
                    content:
                      '你是中文文字润色助手。润色用户给出的文本，使语句更通顺、表达更清晰，保留原意与 Markdown 结构，只输出润色后的文本。',
                  },
                  { role: 'user', content: sel },
                ],
                stream,
              ),
            )
            break
          case 'summarize':
            setTask({ ...base, label: AI_LABEL.summarize, text: '', streaming: true, applyMode: 'append' })
            await record('summary', sel, ai.summarize(sel, stream))
            break
          case 'todos': {
            setTask({ ...base, label: AI_LABEL.todos, text: '', streaming: true, applyMode: 'append' })
            const todos = await record('plan', sel, ai.extractTodos(sel))
            const text =
              todos.length > 0
                ? `\n### ✅ 待办清单（AI 提取）\n${todos.map((t) => `- [ ] ${t}`).join('\n')}`
                : '（未从文中提取到待办事项）'
            setTask((t) => (t ? { ...t, text } : t))
            break
          }
          case 'translate':
            setTask({ ...base, label: AI_LABEL.translate, text: '', streaming: true, applyMode: 'replace' })
            await record(
              'other',
              sel,
              ai.chat(
                [
                  {
                    role: 'system',
                    content:
                      "Translate the user's Markdown text into natural English. Keep the Markdown structure intact. Output only the translation.",
                  },
                  { role: 'user', content: sel },
                ],
                stream,
              ),
            )
            break
          case 'ask': {
            if (question === undefined) {
              setTask({ ...base, label: AI_LABEL.ask, text: '', streaming: false, applyMode: 'ask' })
              setAskInput('')
              return
            }
            setTask((t) => (t ? { ...t, text: '', streaming: true, question } : t))
            const res = await record('memory_chat', question, ai.ask(question, stream))
            if (res.sources.length > 0) {
              setTask((t) =>
                t
                  ? {
                      ...t,
                      text: `${t.text}\n\n---\n引用来源：${res.sources.map((s) => `《${s.title}》`).join('、')}`,
                    }
                  : t,
              )
            }
            break
          }
        }
        setTask((t) => (t ? { ...t, streaming: false } : t))
      } catch (err) {
        if (isAbortError(err)) {
          // 中止：停止流式即可，保留已生成内容供用户取舍
          setTask((t) => (t ? { ...t, streaming: false } : t))
          return
        }
        const message = err instanceof Error && err.message ? err.message : 'AI 生成失败，请稍后重试'
        // 保留已流出的部分内容并标记错误，预览条据此显示重试入口，避免整个清空丢失内容
        setTask((t) => (t ? { ...t, streaming: false, error: message } : t))
      }
    },
    [noteId, title, content, note?.kind, note?.tags, addTag, record],
  )

  /** 接受 AI 建议：以 200ms 打字机效果落墨进编辑器（notes.md §3.2） */
  const acceptTask = useCallback(() => {
    const t = task
    if (!t || t.streaming || !t.text) return
    setTask(null)
    const ins = t.applyMode === 'append' || t.applyMode === 'ask' ? `\n\n${t.text}\n` : t.text
    const prefix =
      t.applyMode === 'replace'
        ? content.slice(0, t.range.start)
        : t.applyMode === 'cursor'
          ? content.slice(0, t.range.end)
          : content
    const suffix =
      t.applyMode === 'replace' || t.applyMode === 'cursor' ? content.slice(t.range.end) : ''
    const steps = Math.max(4, Math.min(10, Math.ceil(ins.length / 24)))
    let i = 0
    const timer = setInterval(() => {
      i += 1
      setContent(prefix + ins.slice(0, Math.ceil((ins.length * i) / steps)) + suffix)
      if (i >= steps) {
        clearInterval(timer)
        markDirty()
      }
    }, 200 / steps)
    notify.ai('已应用 AI 建议')
  }, [task, content])

  const discardTask = useCallback(() => {
    aiAbort.current?.abort()
    setTask(null)
  }, [])

  /* 预览待办回写源码：优先按 hast position 行号定位，失败则按第 N 个复选框定位；
     经 latest 快照读取 content，保持回调引用稳定（配合 PreviewPane 的 React.memo） */
  const toggleTaskAtLine = useCallback((lineIdx: number | undefined, seq: number) => {
    const lines = latest.current.content.split('\n')
    const re = /^(\s*[-*+]\s+\[)( |x|X)(\])/
    let target = -1
    if (lineIdx !== undefined && lines[lineIdx] && re.test(lines[lineIdx])) {
      target = lineIdx
    } else {
      let seen = 0
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i])) {
          if (seen === seq) {
            target = i
            break
          }
          seen += 1
        }
      }
    }
    if (target === -1) return
    lines[target] = lines[target].replace(re, (_m, p1: string, p2: string, p3: string) =>
      p1 + (p2 === ' ' ? 'x' : ' ') + p3,
    )
    setContent(lines.join('\n'))
    markDirty()
  }, [])

  /* 双栏滚动同步（按比例，100ms 节流；guard 防环） */
  const syncPreview = useCallback((r: number) => {
    if (Date.now() - syncGuard.current < 160) return
    const p = previewRef.current
    if (!p) return
    syncGuard.current = Date.now()
    p.scrollTop = r * (p.scrollHeight - p.clientHeight)
  }, [])

  const onPreviewScroll = useCallback(() => {
    if (Date.now() - syncGuard.current < 160) return
    const p = previewRef.current
    const ta = textareaRef.current
    if (!p || !ta) return
    const max = p.scrollHeight - p.clientHeight
    const r = max > 0 ? p.scrollTop / max : 0
    syncGuard.current = Date.now()
    ta.scrollTop = r * (ta.scrollHeight - ta.clientHeight)
  }, [])

  /* 分栏拖拽（1:2 ~ 2:1，notes.md §3.3）：pointer 事件同时覆盖鼠标与触屏 */
  const onDividerDown = (e: RPointerEvent) => {
    e.preventDefault()
    const box = panesRef.current
    if (!box) return
    const rect = box.getBoundingClientRect()
    const move = (ev: PointerEvent) => {
      const r = Math.min(2 / 3, Math.max(1 / 3, (ev.clientX - rect.left) / rect.width))
      setRatio(r)
    }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
  }

  const toggleAiEnabled = (v: boolean) => {
    setAiEnabled(v)
    localStorage.setItem('sg-ai-completion', v ? 'on' : 'off')
  }

  /* 预览内容 300ms 防抖：源码区实时，预览区不随击键全量重渲染 */
  const debouncedContent = useDebounced(content, 300)

  /* 底部状态栏字数/行数：仅 content 变化时重算 */
  const contentStats = useMemo(
    () => ({ words: wordCount(content), lines: content.split('\n').length }),
    [content],
  )

  /* ---------- 空态 ---------- */
  if (!note) {
    return (
      <div className="flex h-full items-center justify-center bg-surface">
        <EmptyState
          image="./empty-notes.svg"
          imageWidth={240}
          title="选择或新建一条便签"
          description="⌘N 新建 · ⌘K 搜索 · 停笔片刻 AI 帮你接着写"
          action={
            <Button onClick={onRequestNew} className="rounded-sm">
              <Plus size={16} />
              新建便签
            </Button>
          }
        />
      </div>
    )
  }

  const showEditor = viewMode !== 'preview'
  const showPreview = viewMode !== 'edit'
  const editorW = viewMode === 'edit' ? '100%' : viewMode === 'split' ? `${ratio * 100}%` : '0%'
  const previewW = viewMode === 'preview' ? '100%' : viewMode === 'split' ? `${(1 - ratio) * 100}%` : '0%'

  return (
    <div className="flex h-full min-w-0 flex-col bg-surface">
      {/* 3.1 标题区 */}
      <div className="relative shrink-0 px-6 pt-5">
        <input
          value={title}
          onChange={(e) => {
            setTitle(e.target.value)
            markDirty()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Tab' && ghostTitle) {
              e.preventDefault()
              setTitle(ghostTitle)
              setGhostTitle(null)
              markDirty()
            }
          }}
          placeholder={ghostTitle ? '' : '无标题便签'}
          className="w-full bg-transparent text-3xl font-bold leading-7 text-ink-900 outline-none placeholder:text-ink-300"
        />
        {/* 幽灵标题：与占位符同位置叠印，需在幽灵出现时清空 input placeholder（见上方 placeholder 取值） */}
        {ghostTitle && title.trim() === '' && (
          <div className="pointer-events-none absolute left-6 top-5 flex h-7 items-center gap-2">
            <span className="text-3xl font-bold italic leading-7 text-ink-400">{ghostTitle}</span>
            <button
              type="button"
              aria-label="采纳标题"
              onClick={() => {
                setTitle(ghostTitle)
                setGhostTitle(null)
                markDirty()
              }}
              className="pointer-events-auto flex h-5 w-5 items-center justify-center rounded-full bg-brand-500 text-white shadow-btn transition-transform hover:scale-110"
            >
              <Check size={12} />
            </button>
            <span className="text-xs text-ink-300">Tab 采纳 AI 标题</span>
          </div>
        )}
      </div>

      {/* meta 行 */}
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 px-6 pb-3 pt-2 text-sm text-ink-400">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" className="flex items-center gap-0.5 rounded-full transition-transform hover:scale-[1.03]">
              <Tag type={note.kind} />
              <ChevronDown size={12} className="text-ink-400" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-36 rounded-md">
            {(Object.keys(KIND_LABEL) as NoteKind[]).map((k) => (
              <DropdownMenuItem
                key={k}
                onClick={() => updateNote(note.id, { kind: k })}
                className="flex items-center justify-between text-body"
              >
                {KIND_LABEL[k]}
                {note.kind === k && <Check size={13} className="text-brand-600" />}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>

        <span>{format(new Date(note.createdAt), 'yyyy年M月d日 HH:mm')} 创建</span>

        {saveState === 'saving' ? (
          <span className="flex items-center gap-1">
            <Loader2 size={12} className="animate-spin" />
            保存中…
          </span>
        ) : (
          <span className="flex items-center gap-1 text-brand-600">
            <Check size={12} />
            已保存 · {relTime(note.updatedAt)}
          </span>
        )}

        <span className="h-3 w-px bg-line" />

        {/* 标签编辑 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {note.tags.map((t) => (
            <span
              key={t}
              className="flex h-5 items-center gap-0.5 rounded-full bg-brand-50 pl-2 pr-1 text-xs font-medium text-brand-700"
            >
              #{t}
              <button
                type="button"
                aria-label={`移除标签 ${t}`}
                onClick={() => removeTag(note.id, t)}
                className="-m-1 flex h-6 w-6 items-center justify-center rounded-full hover:bg-brand-100"
              >
                <X size={10} />
              </button>
            </span>
          ))}
          {tagInput !== null ? (
            <input
              autoFocus
              value={tagInput}
              onChange={(e) => setTagInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && tagInput.trim()) {
                  addTag(note.id, tagInput.trim().replace(/^#/, ''))
                  setTagInput('')
                }
                if (e.key === 'Escape') setTagInput(null)
              }}
              onBlur={() => {
                if (tagInput.trim()) addTag(note.id, tagInput.trim().replace(/^#/, ''))
                setTagInput(null)
              }}
              placeholder="标签名"
              className="h-5 w-20 rounded-full border border-line-strong bg-surface px-2 text-xs outline-none focus:border-brand-500"
            />
          ) : (
            <button
              type="button"
              onClick={() => setTagInput('')}
              className="flex h-5 items-center gap-0.5 rounded-full border border-dashed border-line-strong px-2 text-xs text-ink-400 transition-colors hover:border-brand-500 hover:text-brand-600"
            >
              <Plus size={10} />
              添加标签
            </button>
          )}
        </div>

        {/* 被关联回显（只读）：知识卡片关联了本条便签时，此处展示并可跳转 */}
        {linkingCards.length > 0 && (
          <>
            <span className="h-3 w-px bg-line" />
            <span className="flex items-center gap-1.5 text-xs">
              <Link2 size={12} className="shrink-0 text-ai-500" />
              <span className="text-ink-400">关联卡片</span>
              {linkingCards.map((c, i) => (
                <LinkingCardChip key={c.id} card={c} last={i === linkingCards.length - 1} />
              ))}
            </span>
          </>
        )}
      </div>

      {/* 3.2 工具栏 */}
      <Toolbar
        onOp={handleOp}
        aiReady={aiReady}
        aiBusy={Boolean(task?.streaming)}
        onAIAction={(a) => void runAI(a)}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        focusMode={focusMode}
        onToggleFocus={onToggleFocus}
      />

      {/* AI 生成预览条 */}
      <AnimatePresence>
        {task && (
          <AIPreviewBar
            key="ai-bar"
            label={task.label}
            text={task.text}
            streaming={task.streaming}
            error={task.error}
            onAccept={task.error || (task.applyMode === 'ask' && task.question === undefined) ? undefined : acceptTask}
            onRetry={task.action !== 'ask' ? () => void runAI(task.action) : undefined}
            onDiscard={discardTask}
            acceptLabel={task.applyMode === 'ask' ? '插入到文末' : '接受'}
          >
            {task.action === 'ask' && (
              <form
                className="mt-2 flex items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  if (askInput.trim()) void runAI('ask', askInput.trim())
                }}
              >
                <input
                  value={askInput}
                  onChange={(e) => setAskInput(e.target.value)}
                  placeholder="就这篇便签问点什么…"
                  className="h-8 flex-1 rounded-sm border border-ai-100 bg-surface px-2.5 text-body outline-none focus:border-ai-500"
                />
                <Button type="submit" size="sm" disabled={task.streaming} className="h-8 rounded-sm">
                  提问
                </Button>
              </form>
            )}
          </AIPreviewBar>
        )}
      </AnimatePresence>

      {/* 3.3 编辑区（双栏可拖） */}
      <div ref={panesRef} className="flex min-h-0 flex-1">
        <motion.div
          animate={{ width: editorW, opacity: showEditor ? 1 : 0 }}
          transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
          className="flex min-w-0 overflow-hidden"
          style={{ pointerEvents: showEditor ? 'auto' : 'none' }}
        >
          {/* key=note.id：切便签时重挂编辑器，清掉上一便签的幽灵补全/待发请求——
              否则旧便签的补全文字会残留在新便签里（跨便签污染 + 与空白占位符叠印） */}
          <MarkdownEditor
            key={note.id}
            value={content}
            onChange={handleContentChange}
            textareaRef={textareaRef}
            aiEnabled={aiEnabled}
            aiReady={aiReady}
            onCursorChange={(ln, col) => setCursor({ ln, col })}
            onScrollRatio={syncPreview}
            onShortcutOp={handleOp}
            placeholder="开始书写，停笔片刻 AI 会接着补全；按 Tab 接受…"
          />
        </motion.div>

        {viewMode === 'split' && (
          <div
            role="separator"
            aria-orientation="vertical"
            onPointerDown={onDividerDown}
            className="group z-10 -mx-[2.5px] w-[5px] shrink-0 cursor-col-resize"
          >
            <div className="mx-auto h-full w-px bg-line transition-colors group-hover:bg-brand-400" />
          </div>
        )}

        <motion.div
          animate={{ width: previewW, opacity: showPreview ? 1 : 0 }}
          transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
          className={cn('min-w-0 overflow-hidden', viewMode === 'split' && 'border-l border-line')}
          style={{ pointerEvents: showPreview ? 'auto' : 'none' }}
        >
          <Suspense fallback={<div aria-busy="true" className="h-full overflow-auto px-7 py-6" />}>
            <PreviewPane
              content={debouncedContent}
              onToggleTask={toggleTaskAtLine}
              scrollRef={previewRef}
              onScroll={onPreviewScroll}
            />
          </Suspense>
        </motion.div>
      </div>

      {/* 3.4 底部状态栏 */}
      <div className="flex h-8 shrink-0 items-center justify-between border-t border-line px-4 text-sm text-ink-400">
        <span>
          {contentStats.words} 字 · {contentStats.lines} 行 · Markdown
        </span>
        <div className="flex items-center gap-3">
          <TooltipProvider delayDuration={300}>
            {aiReady ? (
              /* AI 补全开关：原在工具栏，因带文字在窄窗口下会被挤出横向滚动区，
               * 且字号大于旁侧的视图分段控件；移到这里后状态与操作合二为一。 */
              <Tooltip>
                <TooltipTrigger asChild>
                  <label
                    className={cn(
                      // shrink-0 + nowrap：窄窗口下状态栏同样不允许压缩，否则会折行
                      'flex h-6 shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-sm px-1.5 transition-colors',
                      aiEnabled
                        ? 'text-ai-500 hover:bg-ai-50'
                        : 'text-ink-400 hover:bg-subtle hover:text-ink-600',
                    )}
                  >
                    <Sparkles size={12} />
                    <span>AI 补全</span>
                    <Switch
                      checked={aiEnabled}
                      onCheckedChange={toggleAiEnabled}
                      className="scale-[0.8] data-[state=checked]:bg-ai-500"
                    />
                  </label>
                </TooltipTrigger>
                <TooltipContent side="top" className="text-sm">
                  {aiEnabled
                    ? '已开启：输入停顿时 AI 接着补全，Tab 接受'
                    : '已关闭：开启后输入停顿时 AI 接着补全，Tab 接受'}
                </TooltipContent>
              </Tooltip>
            ) : (
              <button
                type="button"
                onClick={() => navigate('/settings#ai')}
                className="transition-colors hover:text-ai-500"
              >
                AI 未配置 →
              </button>
            )}
          </TooltipProvider>
          <span className="font-mono">
            Ln {cursor.ln}, Col {cursor.col}
          </span>
        </div>
      </div>
    </div>
  )
}
