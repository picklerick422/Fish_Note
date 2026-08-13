import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, ExternalLink, RefreshCw, Sparkles } from 'lucide-react'
import type { DailyStyle, PlanScenario, PlanTimeRange } from '@/types'
import AISparkleButton from '@/components/shared/AISparkleButton'
import Kbd from '@/components/shared/Kbd'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import SegmentedControl from '@/components/shared/SegmentedControl'
import { Button } from '@/components/ui/button'
import { getAIProvider, isAbortError, parsePlanOutput } from '@/ai'
import { stripPlanJsonFromStream } from '@/lib/plan'
import { cn } from '@/lib/utils'
import { notify } from '@/lib/toast'
import { useAIReady, useSettingsStore } from '@/store/useSettingsStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useStatsStore } from '@/store/useStatsStore'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import { useQuickCaptureStore } from '@/store/useQuickCaptureStore'
import { useBooksStore } from '@/store/useBooksStore'
import { summarizeBook } from '@/ai/reading'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const PLACEHOLDERS = [
  '随便写点什么…比如：今天把订单模块联调完了，分页 bug 修了俩，明天要和前端对优惠券接口，别忘了问张老师要测试账号',
  '试试：新学了 React 的 useSyncExternalStore，踩了个服务端渲染的坑，笔记如下…',
  '记录一句此刻的想法也可以：今天站会发言终于不紧张了',
]

/** R3 左 · 快速记录卡：碎碎念 → AI 流式整理为结构化日报 → 保存 */
export default function QuickCapture() {
  const navigate = useNavigate()
  const aiReady = useAIReady()
  const addNote = useNotesStore((s) => s.addNote)
  const notebooks = useNotesStore((s) => s.notebooks)
  const addXP = useStatsStore((s) => s.addXP)
  const addInspiration = useStatsStore((s) => s.addInspiration)
  const recordActivity = useStatsStore((s) => s.recordActivity)
  const userName = useSettingsStore((s) => s.userName)
  const addRecord = useInteractionHistoryStore((s) => s.addRecord)
  const markRecordSaved = useInteractionHistoryStore((s) => s.markSaved)
  const books = useBooksStore((s) => s.books)
  const addBookNote = useBooksStore((s) => s.addBookNote)
  const bookId = useQuickCaptureStore((s) => s.bookId)
  const setBookId = useQuickCaptureStore((s) => s.setBookId)

  // 草稿与生成选项持久化（useQuickCaptureStore）：离开首页再回来时原样恢复
  const text = useQuickCaptureStore((s) => s.text)
  const setText = useQuickCaptureStore((s) => s.setText)
  const target = useQuickCaptureStore((s) => s.target)
  const setTarget = useQuickCaptureStore((s) => s.setTarget)
  const dailyStyle = useQuickCaptureStore((s) => s.dailyStyle)
  const setDailyStyle = useQuickCaptureStore((s) => s.setDailyStyle)
  const planTimeRange = useQuickCaptureStore((s) => s.planTimeRange)
  const setPlanTimeRange = useQuickCaptureStore((s) => s.setPlanTimeRange)
  const planScenario = useQuickCaptureStore((s) => s.planScenario)
  const setPlanScenario = useQuickCaptureStore((s) => s.setPlanScenario)
  const [generating, setGenerating] = useState(false)
  const [preview, setPreview] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  const [elapsed, setElapsed] = useState('')
  const [focused, setFocused] = useState(false)
  const [phIndex, setPhIndex] = useState(0)
  const [retryCount, setRetryCount] = useState(0)
  /** AI 生成失败的内联错误信息（null=无错误）；用于显示带「重试」按钮的错误横幅 */
  const [error, setError] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)
  const planNoteIdRef = useRef<string | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const saveBtnRef = useRef<HTMLButtonElement>(null)

  // Placeholder 轮播：8s 切换
  useEffect(() => {
    const t = setInterval(() => setPhIndex((i) => (i + 1) % PLACEHOLDERS.length), 8000)
    return () => clearInterval(t)
  }, [])

  // 生成中 Esc 取消
  useEffect(() => {
    if (!generating) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') abortRef.current?.abort()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [generating])

  // textarea 自动增高（4~10 行）
  const autoResize = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const line = 26
    el.style.height = `${Math.min(Math.max(el.scrollHeight, line * 4), line * 10)}px`
  }, [])
  useEffect(autoResize, [text, autoResize])

  const handleGenerate = useCallback(async () => {
    const raw = text.trim()
    if (generating) return
    if (target !== 'book' && raw.length < 2) return
    const controller = new AbortController()
    abortRef.current = controller
    setGenerating(true)
    setDone(false)
    setPreview(null)
    setError(null)
    const t0 = Date.now()
    try {
      // 读书笔记模式：选一本已导入的书 + 可选关注点 → AI 生成读书笔记（存到书详情）
      if (target === 'book') {
        const book = books.find((b) => b.id === bookId)
        if (!book) throw new Error('请先选择一本书')
        const md = await summarizeBook(book, { hint: raw || undefined, signal: controller.signal, onToken: (_, full) => setPreview(full) })
        setPreview(md)
        setElapsed(((Date.now() - t0) / 1000).toFixed(1))
        setDone(true)
        addRecord({ category: 'other', input: raw || '生成读书笔记', output: md })
        return
      }
      const md = await getAIProvider().structure(raw, {
        target,
        style: target === 'daily' ? dailyStyle : undefined,
        planTimeRange: target === 'plan' ? planTimeRange : undefined,
        planScenario: target === 'plan' ? planScenario : undefined,
        signal: controller.signal,
        // 计划模式：流式过程中隐藏 JSON 数据块，只展示正文
        onToken: (_, full) => setPreview(target === 'plan' ? stripPlanJsonFromStream(full) : full),
      })
      setPreview(md)
      setElapsed(((Date.now() - t0) / 1000).toFixed(1))
      setDone(true)
      // 记录 AI 交互历史：按目标分类
      if (target === 'daily') {
        addRecord({ category: 'daily_report', input: raw, output: md, metadata: { style: dailyStyle } })
      } else if (target === 'memo') {
        addRecord({ category: 'memo', input: raw, output: md })
      }
      // 计划模式：生成即保存，替换预览为干净的 Markdown（去除 JSON 块）
      if (target === 'plan') {
        const { planItems, contentMarkdown } = parsePlanOutput(md)
        addRecord({ category: 'plan', input: raw, output: contentMarkdown })
        setPreview(contentMarkdown)
        const title = `📋 计划 ${new Date().toLocaleString('zh-CN', { month: 'short', day: 'numeric' })}`
        const note = addNote({ title, contentMarkdown, kind: 'plan', notebookId: 'nb-plan', tags: ['计划'], aiGenerated: true, planItems })
        planNoteIdRef.current = note.id
        addXP(20)
        recordActivity()
      }
    } catch (err) {
      if (!isAbortError(err)) {
        // 内联错误横幅 + 重试按钮，保留原始输入；比一闪而过的 toast 更利于恢复
        setError(err instanceof Error && err.message ? err.message : 'AI 整理失败，请稍后重试')
      }
      setPreview(null)
    } finally {
      setGenerating(false)
      abortRef.current = null
    }
  }, [text, generating, target, dailyStyle, planScenario, planTimeRange, addNote, addRecord, addXP, recordActivity, books, bookId])

  const saveDirect = useCallback(() => {
    const raw = text.trim()
    if (raw.length < 2) return
    const title = raw.split('\n')[0].slice(0, 30) || '随手记'
    addNote({ title, contentMarkdown: raw, kind: 'memo', notebookId: 'nb-life', aiGenerated: false })
    recordActivity()
    notify.success('已保存为随手记')
    setText('')
  }, [text, addNote, recordActivity, setText])

  const extractTitleAndTags = useCallback(() => {
    if (target === 'plan') {
      const title = `计划 ${new Date().toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
      return { title, tags: ['计划'], notebookId: 'nb-plan' }
    }
    const title = preview?.match(/^#{1,3}\s*(.+)$/m)?.[1]?.slice(0, 40) ?? `日报 ${new Date().toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
    const tags = [...(preview?.matchAll(/#([^\s#]+)/g) ?? [])].map((m) => m[1]).slice(0, 6)
    const notebookId = target === 'daily' ? 'nb-daily' : 'nb-life'
    return { title, tags, notebookId }
  }, [preview, target])

  const handleSave = useCallback(() => {
    if (!preview || !done) return
    // 计划模式：已自动保存，点击跳转到首页计划卡片
    if (target === 'plan') {
      notify.success('今日计划已生成')
      setPreview(null)
      setDone(false)
      setText('')
      const el = document.getElementById('today-plan')
      if (el) el.scrollIntoView({ behavior: 'smooth' })
      return
    }
    // 读书笔记模式：保存到所选书的 AI 笔记
    if (target === 'book') {
      const book = books.find((b) => b.id === bookId)
      if (!book) return
      addBookNote(book.id, { kind: 'quick', title: `读书笔记 · ${book.title}`, contentMarkdown: preview })
      notify.success('已保存到书详情 · AI 笔记 ✦')
      setPreview(null)
      setDone(false)
      setText('')
      setBookId('')
      return
    }
    const { title, tags, notebookId } = extractTitleAndTags()
    addNote({ title, contentMarkdown: preview, kind: target, notebookId, tags, aiGenerated: true })
    addXP(20)
    recordActivity()
    // +20 飞行收益：延迟到账，与飞行动效同步
    const btn = saveBtnRef.current
    if (btn) {
      const r = btn.getBoundingClientRect()
      window.dispatchEvent(
        new CustomEvent('sg:gain', { detail: { x: r.left + r.width / 2, y: r.top + r.height / 2, amount: 20 } }),
      )
    }
    setTimeout(() => addInspiration(20), 550)
    const nbName = notebooks.find((n) => n.id === notebookId)?.name ?? '便签'
    notify.success(`已保存到「${nbName}」· 灵感收益 +20`)
    // 标记最近一条日报记录为已保存
    if (target === 'daily') {
      const records = useInteractionHistoryStore.getState().records
      if (records.length > 0) markRecordSaved(records[0].id)
    }
    setPreview(null)
    setDone(false)
    setText('')
  }, [preview, done, target, extractTitleAndTags, addNote, addXP, addInspiration, recordActivity, notebooks, markRecordSaved, setText, books, bookId, addBookNote, setBookId])

  const openInEditor = useCallback(() => {
    if (!preview || !done) return
    // 读书笔记模式：存到书详情，不走便签编辑器
    if (target === 'book') return
    // 计划模式：跳转到已保存的 Note
    if (target === 'plan' && planNoteIdRef.current) {
      setPreview(null)
      setDone(false)
      setText('')
      navigate(`/notes?open=${planNoteIdRef.current}`)
      return
    }
    const { title, tags, notebookId } = extractTitleAndTags()
    const note = addNote({ title, contentMarkdown: preview, kind: target, notebookId, tags, aiGenerated: true })
    addXP(20)
    recordActivity()
    setTimeout(() => addInspiration(20), 550)
    setPreview(null)
    setDone(false)
    setText('')
    navigate(`/notes?open=${note.id}`)
  }, [preview, done, target, extractTitleAndTags, addNote, addXP, addInspiration, recordActivity, navigate, setText])

  const charCount = text.replace(/\s/g, '').length
  const canSubmit = charCount >= 2 && !generating

  return (
    <motion.section
      id="quick-capture"
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: 0.32, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className={cn(
        'col-span-12 flex flex-col rounded-xl border bg-surface p-6 transition-shadow duration-200',
        // 聚焦态只留紫环：shadow-ai 自带 1px 紫描边，border 叠上去在深色下会发白发亮，置透明
        focused ? 'border-transparent shadow-ai' : 'border-line shadow-card',
      )}
    >
      {/* 标题行 */}
      <div className="flex items-center justify-between">
        <h3 className="text-xl font-semibold leading-6 text-ink-900">快速记录</h3>
        <span className="flex items-center gap-1 text-sm tracking-[0.02em] text-ai-500">
          <Sparkles size={12} />
          AI 会自动帮你整理成结构化内容 ✦
        </span>
      </div>

      {/* 输入区 */}
      <div className="relative mt-3">
        <textarea
          ref={textareaRef}
          id="quick-capture-input"
          value={text}
          onChange={(e) => {
            setText(e.target.value)
            // 编辑已生成的内容后，旧预览失效——避免「保存」静默丢弃新输入
            if (done || preview) {
              setPreview(null)
              setDone(false)
            }
            // 重新编辑后清除旧的错误提示
            if (error) setError(null)
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          disabled={generating}
          rows={4}
          aria-label="快速记录输入框"
          className="w-full resize-none bg-transparent text-lg leading-[26px] text-ink-900 outline-none placeholder:text-transparent disabled:opacity-50"
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
              e.preventDefault()
              if (aiReady) void handleGenerate()
              else saveDirect()
            }
          }}
        />
        {/* 轮播 placeholder */}
        {text.length === 0 && (
          <div className="pointer-events-none absolute inset-x-0 top-0">
            <AnimatePresence mode="wait">
              <motion.p
                key={phIndex}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.4 }}
                className="text-lg leading-[26px] text-ink-400"
              >
                {PLACEHOLDERS[phIndex]}
              </motion.p>
            </AnimatePresence>
          </div>
        )}
      </div>

      {/* 底栏 */}
      <div className="mt-auto flex items-center justify-between border-t border-line pt-3">
        {/* 不用 layout 动画：选项栏出现时容器宽度变化会被 scaleX 拉伸（字体变形），改由选项栏自身淡入过渡 */}
        <div className="flex items-center gap-3">
          <SegmentedControl
            options={[
              { value: 'memo', label: '随手记' },
              { value: 'daily', label: '日报' },
              { value: 'plan', label: '计划' },
              { value: 'book', label: '读书笔记' },
            ]}
            value={target}
            onChange={setTarget}
            size="sm"
          />
          <AnimatePresence mode="popLayout">
            {target === 'daily' && (
              <motion.span
                key="daily-sub"
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -6 }}
                transition={{ duration: 0.15, ease: 'easeOut' }}
              >
                <SegmentedControl
                  options={[
                    { value: 'concise', label: '简洁' },
                    { value: 'detailed', label: '详细' },
                  ]}
                  value={dailyStyle}
                  onChange={(v) => setDailyStyle(v as DailyStyle)}
                  size="sm"
                />
              </motion.span>
            )}
            {target === 'plan' && (
              <motion.span
                key="plan-sub"
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -6 }}
                transition={{ duration: 0.15, ease: 'easeOut' }}
                className="flex items-center gap-3"
              >
                <SegmentedControl
                  options={[
                    { value: 'today', label: '今日' },
                    { value: 'week', label: '本周' },
                    { value: 'month', label: '本月' },
                  ]}
                  value={planTimeRange}
                  onChange={(v) => setPlanTimeRange(v as PlanTimeRange)}
                  size="sm"
                />
                <SegmentedControl
                  options={[
                    { value: 'work', label: '💼 工作' },
                    { value: 'study', label: '📚 学习' },
                    { value: 'life', label: '🏠 生活' },
                  ]}
                  value={planScenario}
                  onChange={(v) => setPlanScenario(v as PlanScenario)}
                  size="sm"
                />
              </motion.span>
            )}
            {target === 'book' && (
              <motion.span
                key="book-sub"
                initial={{ opacity: 0, x: -6 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -6 }}
                transition={{ duration: 0.15, ease: 'easeOut' }}
              >
                <Select value={bookId || undefined} onValueChange={setBookId}>
                  <SelectTrigger className="h-7 min-w-[150px] gap-2 rounded-sm border-line bg-surface text-body text-ink-700">
                    <SelectValue placeholder="选择一本书" />
                  </SelectTrigger>
                  <SelectContent className="z-50 max-h-72 w-[220px] rounded-md bg-surface text-body shadow-pop">
                    {books.length === 0 ? (
                      <div className="px-3 py-2 text-sm text-ink-400">暂无书籍，去读书页同步</div>
                    ) : (
                      books.map((b) => (
                        <SelectItem key={b.id} value={b.id} className="cursor-pointer">
                          <span className="block truncate">{b.title}</span>
                        </SelectItem>
                      ))
                    )}
                  </SelectContent>
                </Select>
              </motion.span>
            )}
          </AnimatePresence>
          <span className="text-sm tracking-[0.02em] text-ink-400">
            {charCount > 0 ? `${charCount} 字` : `${userName}，写点什么吧`}
          </span>
        </div>
        <div className="flex items-center gap-3">
          <span className="hidden items-center gap-1 lg:flex">
            <Kbd>⌘</Kbd>
            <Kbd>Enter</Kbd>
          </span>
          {aiReady ? (
            <AISparkleButton
              size="lg"
              loading={generating}
              disabled={!canSubmit}
              onClick={() => void handleGenerate()}
            >
              {generating ? (target === 'book' ? '生成中…' : '整理中…') : target === 'plan' ? '生成计划' : target === 'book' ? '生成读书笔记' : '整理成便签'}
            </AISparkleButton>
          ) : (
            <>
              <span title="请先在设置中配置 AI 供应商">
                <AISparkleButton size="lg" disabled>
                  {target === 'plan' ? '生成计划' : target === 'book' ? '生成读书笔记' : '整理成便签'}
                </AISparkleButton>
              </span>
              {target !== 'plan' && target !== 'book' && (
                <Button variant="outline" className="h-[38px] rounded-sm" disabled={charCount < 2} onClick={saveDirect}>
                  直接保存
                </Button>
              )}
            </>
          )}
        </div>
      </div>

      {/* 错误横幅：AI 失败时内联展示原因 + 重试入口（原始输入保留），替代一闪而过的 toast */}
      <AnimatePresence>
        {error && !generating && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0, transition: { duration: 0.15 } }}
            transition={{ duration: 0.2 }}
            className="overflow-hidden"
          >
            <div className="mt-4 flex items-center gap-3 rounded-md border border-red bg-red-soft px-4 py-3">
              <AlertTriangle size={15} className="shrink-0 text-red" />
              <span className="flex-1 text-body leading-[20px] text-red">{error}</span>
              <Button
                variant="outline"
                className="h-8 shrink-0 rounded-sm border-red text-red hover:bg-red-soft hover:text-red"
                onClick={() => void handleGenerate()}
              >
                <RefreshCw size={13} className="mr-1" />
                重试
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 生成预览区 */}
      <AnimatePresence>
        {preview !== null && (
          <motion.div
            initial={{ height: 0 }}
            animate={{ height: 'auto' }}
            exit={{ height: 0, transition: { height: { duration: 0.16 } } }}
            transition={{ height: { duration: 0.22, ease: [0.25, 0.1, 0.25, 1] } }}
            className="overflow-hidden"
          >
            <motion.div
              key={`done-${done}-${retryCount}`}
              initial={{ opacity: 0, y: -4 }}
              animate={
                done
                  ? {
                      opacity: 1,
                      y: 0,
                      boxShadow: ['0 0 0 0 rgba(139,92,246,.45)', '0 0 0 6px rgba(139,92,246,0)'],
                      transition: {
                        opacity: { duration: 0.16, delay: 0.18 },
                        y: { duration: 0.16, delay: 0.18 },
                        boxShadow: { duration: 0.8 },
                      },
                    }
                  : {
                      opacity: 1,
                      y: 0,
                      transition: { opacity: { duration: 0.16, delay: 0.18 }, y: { duration: 0.16, delay: 0.18 } },
                    }
              }
              exit={{ opacity: 0, y: 4, transition: { opacity: { duration: 0.1 }, y: { duration: 0.1 } } }}
              className="mt-4 rounded-md bg-ai-50 p-4"
            >
              <div className="flex items-center gap-2">
                <Sparkles size={14} className="text-ai-500" />
                <span className="text-body font-medium text-ai-600">AI 整理结果</span>
                {done && elapsed && (
                  <span className="rounded-full bg-surface px-2 py-0.5 font-mono text-xs text-ink-400">
                    {elapsed}s
                  </span>
                )}
              </div>
              <div className="mt-2 max-h-[320px] overflow-y-auto">
                <MarkdownRenderer>{preview}</MarkdownRenderer>
                {!done && (
                  <span className="ml-0.5 inline-block h-[1em] w-[2px] animate-caret-blink bg-ai-500 align-middle" />
                )}
              </div>
              {done && (
                <motion.div
                  initial={{ y: 8, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  transition={{ duration: 0.24 }}
                  className="mt-3 flex items-center gap-2 border-t border-ai-100 pt-3"
                >
                  <Button ref={saveBtnRef} className="h-9 rounded-sm" onClick={handleSave}>
                    {target === 'plan' ? '查看今日计划' : target === 'daily' ? '保存为日报' : target === 'book' ? '保存为读书笔记' : '保存为随手记'}
                  </Button>
                  <Button
                    variant="ghost"
                    className="h-9 rounded-sm text-ink-500"
                    onClick={() => {
                      setRetryCount((c) => c + 1)
                      void handleGenerate()
                    }}
                  >
                    <motion.span
                      key={retryCount}
                      initial={{ rotate: 0 }}
                      animate={{ rotate: 180 }}
                      transition={{ duration: 0.3 }}
                      className="mr-1 flex"
                    >
                      <RefreshCw size={14} />
                    </motion.span>
                    重新整理
                  </Button>
                  {target !== 'book' && (
                    <Button variant="ghost" className="h-9 rounded-sm text-ink-500" onClick={openInEditor}>
                      <ExternalLink size={14} className="mr-1" />
                      在编辑器中打开
                    </Button>
                  )}
                </motion.div>
              )}
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.section>
  )
}
