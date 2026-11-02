import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { innerEnter } from '@/lib/motion'
import { AlertTriangle, ExternalLink, Info, RefreshCw, Sparkles } from 'lucide-react'
import { format } from 'date-fns'
import type { DailyStyle, PlanItem } from '@/types'
import AISparkleButton from '@/components/shared/AISparkleButton'
import Kbd from '@/components/shared/Kbd'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import SegmentedControl from '@/components/shared/SegmentedControl'
import PlanDraftEditor from './PlanDraftEditor'
import { Button } from '@/components/ui/button'
import { getAIProvider, isAbortError, parsePlanOutput } from '@/ai'
import { normalizePlanItemDates, normalizePlanSteps, planRangeLabel, rebuildPlanMarkdown } from '@/lib/plan'
import { dateKey, parseDateKey } from '@/lib/date'
import { cn, uid } from '@/lib/utils'
import { notify } from '@/lib/toast'
import { useAIReady, useSettingsStore } from '@/store/useSettingsStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useStatsStore } from '@/store/useStatsStore'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import { useQuickCaptureStore } from '@/store/useQuickCaptureStore'
import type { QuickCaptureTarget } from '@/store/useQuickCaptureStore'
import { useBooksStore } from '@/store/useBooksStore'
import { summarizeBook } from '@/ai/reading'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

const PLACEHOLDERS = [
  '随便写点什么…比如：今天把订单模块联调完了，分页 bug 修了俩，明天要和前端对优惠券接口，别忘了问张老师要测试账号',
  '试试：新学了 React 的 useSyncExternalStore，踩了个服务端渲染的坑，笔记如下…',
  '记录一句此刻的想法也可以：今天站会发言终于不紧张了',
]

/** 草稿涉及的全部日期（起止都算，升序去重）：确认后用于首页跳日与状态条日期范围 */
function draftDates(items: PlanItem[]): string[] {
  const set = new Set<string>()
  for (const item of items) {
    if (item.planDate) set.add(item.planDate)
    if (item.planDateEnd) set.add(item.planDateEnd)
  }
  return [...set].sort()
}

/**
 * 把 AI 解析结果归一化成可编辑草稿：补全必填字段、清空完成态（入库后才能勾）、丢弃空文本。
 * parsePlanOutput 只保障 id/text，done/order/priority/note 等由这里兜底。
 */
function toDraftItems(items: PlanItem[]): PlanItem[] {
  const out: PlanItem[] = []
  const usedIds = new Set<string>()
  for (const item of items) {
    const text = (item.text ?? '').trim()
    if (!text) continue
    const priority: PlanItem['priority'] = item.priority === 'high' || item.priority === 'low' ? item.priority : 'medium'
    const period: PlanItem['period'] =
      item.period === 'morning' || item.period === 'afternoon' || item.period === 'evening' ? item.period : undefined
    // 行内编辑按 id 定位与做 React key：AI 若给了重复 id 就换一个，避免改 A 行动到 B 行
    let id = item.id?.trim() ? item.id : uid('pi')
    if (usedIds.has(id)) id = uid('pi')
    usedIds.add(id)
    out.push({
      ...item,
      id,
      text,
      done: false,
      order: out.length,
      priority,
      note: (item.note ?? '').trim(),
      period,
      steps: item.steps?.length ? item.steps.map((step) => ({ ...step, done: false })) : undefined,
    })
  }
  return out
}

/** R3 左 · 快速记录卡：碎碎念 → AI 流式整理为结构化日报 → 保存 */
export default function QuickCapture({
  onPlanGenerated,
}: {
  /** 计划确认添加后回调本次涉及的日期（升序，yyyy-MM-dd）：首页据此把查看日期切到最早的目标日 */
  onPlanGenerated?: (dates: string[]) => void
}) {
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
  // 计划：详略档 + 未确认草稿（生成不落库，确认才 addNote）
  const planStyle = useQuickCaptureStore((s) => s.planStyle)
  const setPlanStyle = useQuickCaptureStore((s) => s.setPlanStyle)
  const planDraft = useQuickCaptureStore((s) => s.planDraft)
  const setPlanDraft = useQuickCaptureStore((s) => s.setPlanDraft)

  const [generating, setGenerating] = useState(false)
  /** 非计划模式的 Markdown 预览（计划模式改走结构化草稿，不再流式渲染） */
  const [preview, setPreview] = useState<string | null>(null)
  const [done, setDone] = useState(false)
  /** 非计划模式完成后的用时（计划模式用实时计时 planElapsed） */
  const [elapsed, setElapsed] = useState('')
  /** 计划生成中的实时秒数（轻量状态条展示） */
  const [planElapsed, setPlanElapsed] = useState(0)
  const [focused, setFocused] = useState(false)
  const [phIndex, setPhIndex] = useState(0)
  const [retryCount, setRetryCount] = useState(0)
  /** AI 生成失败的内联错误信息（null=无错误）；用于显示带「重试」按钮的错误横幅 */
  const [error, setError] = useState<string | null>(null)
  /** 计划模式：AI 解析出 0 条可添加条目 */
  const [planEmpty, setPlanEmpty] = useState(false)
  /** 计划模式：已有未确认草稿时点「生成计划」，先二次确认是否覆盖 */
  const [pendingOverwrite, setPendingOverwrite] = useState(false)
  /** 计划模式：确认添加后收起的细状态条（不自动滚动） */
  const [addedInfo, setAddedInfo] = useState<{ count: number; range: string } | null>(null)
  /** AI 输出里清单之前的头部（详细档的一句摘要）：随草稿持久化，确认时拼回便签正文 */
  const draftHead = planDraft?.head ?? ''
  const abortRef = useRef<AbortController | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  /** 「保存/确认添加」按钮：sg:gain 飞行动效的起飞点 */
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

  // 计划生成中的计时（250ms 一跳，展示取整秒）
  useEffect(() => {
    if (!generating || target !== 'plan') return
    const t0 = Date.now()
    setPlanElapsed(0)
    const timer = setInterval(() => setPlanElapsed(Math.floor((Date.now() - t0) / 1000)), 250)
    return () => clearInterval(timer)
  }, [generating, target])

  // textarea 自动增高（4~10 行）
  const autoResize = useCallback(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    const line = 26
    el.style.height = `${Math.min(Math.max(el.scrollHeight, line * 4), line * 10)}px`
  }, [])
  useEffect(autoResize, [text, autoResize])

  /**
   * 生成入口。
   * - 计划模式：生成结果只进草稿（setPlanDraft），绝不 addNote；
   *   已有未确认草稿时先二次确认覆盖，显式「重新整理」/错误重试才传 force 跳过。
   */
  const handleGenerate = useCallback(
    async (opts?: { force?: boolean }) => {
      const raw = text.trim()
      if (generating) return
      if (target !== 'book' && raw.length < 2) return
      if (target === 'plan' && planDraft && !opts?.force) {
        setPendingOverwrite(true)
        return
      }
      const controller = new AbortController()
      abortRef.current = controller
      setGenerating(true)
      setPendingOverwrite(false)
      setDone(false)
      setPreview(null)
      setError(null)
      if (target === 'plan') {
        setPlanEmpty(false)
        setAddedInfo(null)
      }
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
          // 读书笔记的交互记录由 reading.ts（summarizeBook）统一写入，这里不再重复 addRecord
          return
        }
        const md = await getAIProvider().structure(raw, {
          target,
          style: target === 'daily' ? dailyStyle : target === 'plan' ? planStyle : undefined,
          signal: controller.signal,
          // 计划模式不流式渲染 Markdown（等解析成结构化草稿再展示）；其它模式保持流式预览
          onToken: (_, full) => {
            if (target !== 'plan') setPreview(full)
          },
        })
        // 计划模式：解析成可编辑草稿，确认前不落库、不发奖励
        if (target === 'plan') {
          const { planItems: parsed, contentMarkdown } = parsePlanOutput(md, dateKey())
          // 清单之前的头部（详细档的一句摘要）随草稿持久化，确认时拼回正文
          const head = contentMarkdown.split(/^\s*[-*]\s+\[[ xX]\]\s+/m)[0].replace(/\s+$/, '')
          const items = toDraftItems(parsed)
          if (items.length === 0) {
            setPlanEmpty(true)
            return
          }
          setPlanDraft({ items, generatedAt: Date.now(), style: planStyle, edited: false, head })
          addRecord({ category: 'plan', input: raw, output: contentMarkdown })
          return
        }
        setPreview(md)
        setElapsed(((Date.now() - t0) / 1000).toFixed(1))
        setDone(true)
        // 记录 AI 交互历史：按目标分类
        if (target === 'daily') {
          addRecord({ category: 'daily_report', input: raw, output: md, metadata: { style: dailyStyle } })
        } else if (target === 'memo') {
          addRecord({ category: 'memo', input: raw, output: md })
        }
      } catch (err) {
        if (!isAbortError(err)) {
          // 内联错误横幅 + 重试按钮，保留原始输入；比一闪而过的 toast 更利于恢复
          setError(err instanceof Error && err.message ? err.message : 'AI 整理失败，请稍后重试')
        }
        // 计划模式保留已有草稿：生成失败不应该让用户丢掉手上的编辑
        if (target !== 'plan') setPreview(null)
      } finally {
        setGenerating(false)
        abortRef.current = null
      }
    },
    [text, generating, target, dailyStyle, planStyle, planDraft, addRecord, books, bookId, setPlanDraft],
  )

  /** 确认添加：只有这一步才写便签、发奖励 */
  const handleConfirmPlan = useCallback(() => {
    const draft = planDraft
    if (!draft) return
    const todayKey = dateKey()
    // 落库前统一归一化：丢弃空文本/空步骤、区间收口到今天且不超 14 天（与 AI 解析同一套规则）
    const items = draft.items
      .map((item) =>
        normalizePlanItemDates(
          { ...item, text: item.text.trim(), steps: normalizePlanSteps(item.steps) },
          todayKey,
        ),
      )
      .filter((item) => item.text.length > 0)
      .map((item, i) => ({ ...item, order: i }))
    if (items.length === 0) {
      notify.error('请先填写计划内容')
      return
    }
    // 便签标题用「最早的目标日」而不是今天：确认明天的计划时，标题应写 10.27 而不是 10.26
    const dates = draftDates(items)
    const title = `计划 ${format(parseDateKey(dates[0] ?? todayKey), 'M月d日')}`
    const contentMarkdown = rebuildPlanMarkdown(draftHead, items)
    addNote({ title, contentMarkdown, kind: 'plan', notebookId: 'nb-plan', tags: ['计划'], aiGenerated: true, planItems: items })
    addXP(20)
    recordActivity()
    // +20 飞行收益：从「确认添加」按钮起飞，与飞行动效同步
    const btn = saveBtnRef.current
    if (btn) {
      const r = btn.getBoundingClientRect()
      window.dispatchEvent(
        new CustomEvent('sg:gain', { detail: { x: r.left + r.width / 2, y: r.top + r.height / 2, amount: 20 } }),
      )
    }
    setTimeout(() => addInspiration(20), 550)
    // 生成时已 addRecord：把最近一条 AI 交互记录标记为已保存
    const records = useInteractionHistoryStore.getState().records
    if (records.length > 0) markRecordSaved(records[0].id)
    notify.success(`已添加 ${items.length} 条计划`)
    // 首页把查看日期切到最早的目标日（确认后才切，生成时不动 viewDate）
    onPlanGenerated?.(dates)
    setText('')
    setPlanDraft(null)
    setPlanEmpty(false)
    setPendingOverwrite(false)
    setError(null)
    setAddedInfo({
      count: items.length,
      range: dates.length > 1 ? planRangeLabel(dates[0], dates[dates.length - 1]) : dates[0] ? planRangeLabel(dates[0], dates[0]) : '',
    })
  }, [planDraft, draftHead, addNote, addXP, addInspiration, recordActivity, markRecordSaved, onPlanGenerated, setText, setPlanDraft])

  /** 取消：清草稿、保留输入、无奖励 */
  const handleCancelPlan = useCallback(() => {
    setPlanDraft(null)
    setPlanEmpty(false)
    setPendingOverwrite(false)
    setError(null)
  }, [setPlanDraft])

  /** 重新整理：覆盖生成（草稿 edited 时的二次确认在 PlanDraftEditor 内） */
  const handleRegeneratePlan = useCallback(() => {
    void handleGenerate({ force: true })
  }, [handleGenerate])

  /** 草稿编辑回写：任何手工改动都标记 edited（决定重新整理是否需二次确认） */
  const handleDraftChange = useCallback(
    (items: PlanItem[]) => {
      const current = useQuickCaptureStore.getState().planDraft
      if (!current) return
      setPlanDraft({ ...current, items, edited: true })
    },
    [setPlanDraft],
  )

  /** 切换目标：进入计划模式时清掉上一个目标的未保存预览，避免按钮语义错位（草稿不清，持久化） */
  const handleTargetChange = useCallback(
    (next: QuickCaptureTarget) => {
      if (next === target) return
      setTarget(next)
      setPendingOverwrite(false)
      setPlanEmpty(false)
      setError(null)
      if (next === 'plan') {
        setPreview(null)
        setDone(false)
      }
    },
    [target, setTarget],
  )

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
    const title = preview?.match(/^#{1,3}\s*(.+)$/m)?.[1]?.slice(0, 40) ?? `日报 ${new Date().toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })}`
    const tags = [...(preview?.matchAll(/#([^\s#]+)/g) ?? [])].map((m) => m[1]).slice(0, 6)
    const notebookId = target === 'daily' ? 'nb-daily' : 'nb-life'
    return { title, tags, notebookId }
  }, [preview, target])

  const handleSave = useCallback(() => {
    if (!preview || !done) return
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

  /** 细状态条「查看计划」：只滚动定位，不自动跳转首页查看日期 */
  const scrollToTodayPlan = useCallback(() => {
    document.getElementById('today-plan')?.scrollIntoView({ behavior: 'smooth' })
  }, [])

  const charCount = text.replace(/\s/g, '').length
  const canSubmit = charCount >= 2 && !generating

  return (
    <motion.section
      id="quick-capture"
      {...innerEnter(3)}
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
            // 非计划模式：编辑已生成的内容后旧预览失效——避免「保存」静默丢弃新输入
            if (target !== 'plan' && (done || preview)) {
              setPreview(null)
              setDone(false)
            }
            // 计划模式：输入变化不清空草稿（点「生成计划」时才二次确认覆盖），只收起提示
            if (target === 'plan') {
              setPendingOverwrite(false)
              setPlanEmpty(false)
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
            onChange={handleTargetChange}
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
              >
                {/* 计划只剩详略档：AI 按「今天」为锚理解用户原话里的日期，不再让人选时间范围/场景 */}
                <SegmentedControl
                  options={[
                    { value: 'concise', label: '简洁' },
                    { value: 'detailed', label: '详细' },
                  ]}
                  value={planStyle}
                  onChange={(v) => setPlanStyle(v as DailyStyle)}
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
            {charCount > 0 ? `${charCount} 字` : userName ? `${userName}，写点什么吧` : '写点什么吧'}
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

      {/* 计划模式：已有未确认草稿时点「生成计划」，先在生成按钮下方二次确认覆盖 */}
      <AnimatePresence>
        {pendingOverwrite && planDraft && !generating && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0, transition: { duration: 0.15 } }}
            transition={{ duration: 0.2 }}
            className="overflow-hidden"
          >
            <div className="mt-3 flex flex-wrap items-center gap-2 rounded-md border border-ai-100 bg-ai-50 px-4 py-2.5">
              <Info size={14} className="shrink-0 text-ai-500" />
              <span className="flex-1 text-body text-ink-700">已有未确认的计划草稿，重新生成会覆盖它</span>
              <Button
                className="h-8 rounded-sm"
                onClick={() => {
                  setPendingOverwrite(false)
                  void handleGenerate({ force: true })
                }}
              >
                覆盖生成
              </Button>
              <Button variant="ghost" className="h-8 rounded-sm text-ink-500" onClick={() => setPendingOverwrite(false)}>
                取消
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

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
                onClick={() => void handleGenerate({ force: true })}
              >
                <RefreshCw size={13} className="mr-1" />
                重试
              </Button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 计划确认流：生成中轻量状态 → 可编辑草稿 → 已添加细状态条；生成不落库、不发奖励 */}
      {target === 'plan' && (
        <AnimatePresence mode="wait" initial={false}>
          {generating ? (
            <motion.div
              key="plan-generating"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 4 }}
              transition={{ duration: 0.18 }}
              className="mt-4 flex flex-wrap items-center gap-2 rounded-md bg-ai-50 px-4 py-3"
            >
              <Sparkles size={14} className="animate-pulse text-ai-500" />
              <span className="text-body font-medium text-ai-600">AI 正在整理…</span>
              <span className="tnum rounded-full bg-surface px-2 py-0.5 font-mono text-xs text-ink-400">{planElapsed}s</span>
              <span className="ml-auto flex items-center gap-1 text-sm text-ink-400">
                <Kbd>Esc</Kbd>
                取消
              </span>
            </motion.div>
          ) : planEmpty ? (
            <motion.div
              key="plan-empty"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 4 }}
              transition={{ duration: 0.18 }}
              className="mt-4 flex flex-wrap items-center gap-2 rounded-md bg-ai-50 px-4 py-3"
            >
              <Sparkles size={14} className="text-ai-500" />
              <span className="flex-1 text-body text-ink-700">没识别出可添加的条目，试试写明哪天做什么</span>
              <Button variant="ghost" className="h-8 rounded-sm text-ink-500" onClick={handleRegeneratePlan}>
                <RefreshCw size={13} className="mr-1" />
                重新整理
              </Button>
              <Button variant="ghost" className="h-8 rounded-sm text-ink-500" onClick={handleCancelPlan}>
                取消
              </Button>
            </motion.div>
          ) : planDraft ? (
            <motion.div
              key="plan-draft"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 4 }}
              transition={{ duration: 0.18 }}
              className="mt-4"
            >
              <PlanDraftEditor
                items={planDraft.items}
                edited={planDraft.edited}
                onChange={handleDraftChange}
                onConfirm={handleConfirmPlan}
                onRegenerate={handleRegeneratePlan}
                onCancel={handleCancelPlan}
                confirmRef={saveBtnRef}
              />
            </motion.div>
          ) : addedInfo ? (
            <motion.div
              key="plan-added"
              initial={{ opacity: 0, y: -4 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 4 }}
              transition={{ duration: 0.18 }}
              className="mt-4 flex flex-wrap items-center gap-2 rounded-md bg-ai-50 px-4 py-2.5"
            >
              <Sparkles size={13} className="text-ai-500" />
              <span className="text-body text-ai-600">已添加 {addedInfo.count} 条</span>
              {addedInfo.range && (
                <>
                  <span className="text-ink-300">·</span>
                  <span className="tnum text-sm text-ink-400">{addedInfo.range}</span>
                </>
              )}
              <button
                type="button"
                onClick={scrollToTodayPlan}
                className="ml-auto rounded-xs px-1.5 py-0.5 text-sm text-brand-600 transition-colors hover:bg-surface"
              >
                查看计划
              </button>
            </motion.div>
          ) : null}
        </AnimatePresence>
      )}

      {/* 非计划模式的生成预览（计划模式走上面的结构化草稿编辑器） */}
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
                    {target === 'daily' ? '保存为日报' : target === 'book' ? '保存为读书笔记' : '保存为随手记'}
                  </Button>
                  <Button
                    variant="ghost"
                    className="h-9 rounded-sm text-ink-500"
                    onClick={() => {
                      setRetryCount((c) => c + 1)
                      void handleGenerate({ force: true })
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
