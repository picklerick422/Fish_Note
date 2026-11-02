import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { ChevronDown, CalendarDays, Layers, Loader2, Sparkles, Undo2, X, Zap } from 'lucide-react'
import type { ReviewSession, VocabDifficulty, VocabItem } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useVocabStore } from '@/store/useVocabStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { ActionButton, CardHead, ChipGroup, CountPill, FeatureCard, FieldLabel, fieldClass } from './ui'
import { DIFF_OPTIONS } from './vocab'
import VocabReview, { type VocabReviewProps } from './VocabReview'
import VocabLibrary from './VocabLibrary'

/** 词汇页内部层级（与写作批改的编辑/结果态同构）：顶部返回键行为由父组件分流 */
export interface VocabTabHandle {
  /** 退出闪卡复习，回到词汇页主界面（会话由 VocabReview 卸载时自动保存） */
  backToOverview: () => void
}

interface VocabTabProps {
  /** 内部层级变化通知：overview=词汇页 / review=闪卡复习 */
  onModeChange?: (mode: 'overview' | 'review') => void
  /** React 19：ref 作为普通 prop 传入 */
  ref?: Ref<VocabTabHandle>
}

/** 本页强调色：从文章提取属「阅读/文本」场景，用蓝色 */
const A = 'blue' as const

/** 复习会话有效时长：24h */
const SESSION_TTL = 24 * 3600 * 1000

/** 掌握度分布条五档颜色（1 浅 → 5 深蓝，纯蓝递进与页面强调色一致） */
const MASTERY_COLORS = [
  'var(--brand-200)',
  'var(--brand-300)',
  'var(--brand-400)',
  'var(--brand-500)',
  'var(--brand-600)',
]

export default function VocabTab({ onModeChange, ref }: VocabTabProps) {
  const vocabList = useVocabStore((s) => s.vocabList)
  const addVocabItems = useVocabStore((s) => s.addVocabItems)
  const removeVocabItem = useVocabStore((s) => s.removeVocabItem)
  const getItemsForReview = useVocabStore((s) => s.getItemsForReview)
  const reviewSession = useVocabStore((s) => s.reviewSession)
  const saveReviewSession = useVocabStore((s) => s.saveReviewSession)
  const clearReviewSession = useVocabStore((s) => s.clearReviewSession)
  const { record } = useRecordInteraction()

  const [text, setText] = useState('')
  const [difficulty, setDifficulty] = useState<VocabDifficulty>('medium')
  const [generating, setGenerating] = useState(false)
  const [generatedWords, setGeneratedWords] = useState<VocabItem[]>([])
  const [excludeWords, setExcludeWords] = useState<string[]>([])

  // 闪卡复习模式
  const [reviewMode, setReviewMode] = useState(false)
  const [reviewQueue, setReviewQueue] = useState<VocabItem[]>([])
  /** 恢复会话时的初始进度；null = 新会话 */
  const [reviewInitial, setReviewInitial] = useState<VocabReviewProps['initial']>(null)
  /** 复习范围：all = 全部待复习，today = 今天新添加 */
  const [reviewScope, setReviewScope] = useState<'all' | 'today'>('all')
  const [scopeOpen, setScopeOpen] = useState(false)
  const scopeRef = useRef<HTMLDivElement>(null)

  const handleGenerate = useCallback(async () => {
    if (!text.trim() || generating) return
    setGenerating(true)
    try {
      const ai = getAIProvider()
      const words = await record(
        'ielts_vocab',
        `文章：${text.slice(0, 100)}… 难度：${difficulty}`,
        ai.generateVocabList({ text: text.trim(), difficulty, count: 10, excludeWords }),
      )
      if (words.length > 0) {
        addVocabItems(words)
        setGeneratedWords(words)
        notify.success(`提取了 ${words.length} 个词汇`)
      } else {
        notify.error('未能提取词汇，请尝试调整难度或提供更长的文章')
      }
    } catch {
      notify.error('词汇提取失败')
    } finally {
      setGenerating(false)
    }
  }, [text, difficulty, excludeWords, generating, addVocabItems, record])

  const handleExcludeWord = useCallback((word: string) => {
    setExcludeWords((prev) => [...prev, word.toLowerCase()])
    setGeneratedWords((prev) => prev.filter((w) => w.word.toLowerCase() !== word.toLowerCase()))
    notify.info(`已标记 "${word}" 为太简单，重新生成时将排除`)
  }, [])

  /** 一键撤回本次提取的整批词（不影响历史词库） */
  const handleRemoveAllGenerated = useCallback(() => {
    if (generatedWords.length === 0) return
    generatedWords.forEach((w) => removeVocabItem(w.id))
    setGeneratedWords([])
    notify.success('已移除本次提取的全部词汇')
  }, [generatedWords, removeVocabItem])

  /* ═══ 开始 / 恢复复习 ═══ */

  const startReview = useCallback(() => {
    let queue = getItemsForReview()
    if (reviewScope === 'today') {
      const todayStart = new Date()
      todayStart.setHours(0, 0, 0, 0)
      const todayIso = todayStart.toISOString()
      queue = queue.filter((v) => v.createdAt >= todayIso)
    }
    if (queue.length === 0) {
      notify.info(reviewScope === 'today' ? '今天没有新添加的词汇' : '暂无待复习词汇')
      return
    }
    setReviewQueue(queue.sort(() => Math.random() - 0.5))
    setReviewInitial(null)
    setReviewMode(true)
  }, [getItemsForReview, reviewScope])

  const resumeReview = useCallback(() => {
    const s = reviewSession
    if (!s) return
    if (Date.now() - Date.parse(s.startedAt) > SESSION_TTL) {
      clearReviewSession()
      notify.info('上次复习已过期，请开始新的一轮')
      return
    }
    // 队列中的词可能已被删除：过滤并按现有长度钳制位置
    const items = s.queueIds
      .map((id) => vocabList.find((v) => v.id === id))
      .filter((v): v is VocabItem => Boolean(v))
    if (items.length === 0) {
      clearReviewSession()
      notify.info('上次复习的词汇已被删除，请开始新的一轮')
      return
    }
    setReviewQueue(items)
    setReviewInitial({
      idx: Math.min(s.idx, items.length - 1),
      correct: s.correct,
      wrong: s.wrong,
      retriedIds: s.retriedIds,
      startedAt: s.startedAt,
    })
    setReviewMode(true)
  }, [reviewSession, vocabList, clearReviewSession])

  const handleReviewExit = useCallback((snapshot: ReviewSession) => {
    saveReviewSession(snapshot)
    setReviewMode(false)
  }, [saveReviewSession])

  const handleReviewDone = useCallback(() => {
    clearReviewSession()
    setReviewMode(false)
  }, [clearReviewSession])

  /* ═══ 内部层级：顶部返回键分流（复习中返回词汇页，而非雅思中心）═══ */
  useImperativeHandle(ref, () => ({
    backToOverview: () => setReviewMode(false),
  }), [])

  useEffect(() => {
    onModeChange?.(reviewMode ? 'review' : 'overview')
  }, [reviewMode, onModeChange])

  // 点击外部关闭范围选择下拉
  useEffect(() => {
    if (!scopeOpen) return
    const handler = (e: MouseEvent) => {
      if (scopeRef.current && !scopeRef.current.contains(e.target as Node)) setScopeOpen(false)
    }
    const timer = setTimeout(() => document.addEventListener('mousedown', handler), 0)
    return () => { clearTimeout(timer); document.removeEventListener('mousedown', handler) }
  }, [scopeOpen])

  /* ═══ 派生数据 ═══ */

  const dueCount = getItemsForReview().length

  // 仅凭队列长度判断是否可恢复；TTL 过期校验放在点击恢复时（渲染期不调 Date.now）
  const sessionResumable = useMemo(
    () => Boolean(reviewSession && reviewSession.queueIds.length > 0),
    [reviewSession],
  )
  const sessionDoneCount = sessionResumable && reviewSession
    ? reviewSession.correct + reviewSession.wrong
    : 0

  /* ── 复习概览派生数据 ── */
  const masteredCount = vocabList.filter((v) => v.mastery >= 4).length
  const starredCount = vocabList.filter((v) => v.starred).length
  // 掌握度 1–5 五档计数（0 档即「未学」，单独统计）
  const masteryCounts = useMemo(() => {
    const c = [0, 0, 0, 0, 0]
    for (const v of vocabList) c[Math.min(4, Math.max(0, v.mastery - 1))] += 1
    return c
  }, [vocabList])
  const learnedTotal = masteryCounts.reduce((s, n) => s + n, 0)
  const unlearned = vocabList.length - learnedTotal

  /* ═══ 闪卡复习模式（整页接管）═══ */
  if (reviewMode && reviewQueue.length > 0) {
    return (
      <motion.div
        initial={{ opacity: 0, y: 12 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
        className="col-span-12"
      >
        <FeatureCard span="col-span-12" index={0}>
          <VocabReview
            queue={reviewQueue}
            initial={reviewInitial}
            onExit={handleReviewExit}
            onDone={handleReviewDone}
          />
        </FeatureCard>
      </motion.div>
    )
  }

  /* ═══ 主界面 ═══ */
  return (
    <>
      {/* ═══ 左：文章提取（flex 纵向，textarea 弹性填充保证底部不留白）═══ */}
      <FeatureCard span="col-span-12 xl:col-span-7" index={0} className="flex flex-col">
        <CardHead title="从文章提取词汇" desc="粘贴 IELTS 阅读文章，AI 识别并提取合适难度的词汇" />
        <div className="mt-5 flex min-h-0 flex-1 flex-col">
          <FieldLabel htmlFor="vocab-text">文章内容</FieldLabel>
          <textarea
            id="vocab-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            placeholder="粘贴一篇 IELTS 阅读文章…"
            className={fieldClass(A, 'min-h-[96px] flex-1 resize-none leading-relaxed')}
          />
        </div>

        <div className="mt-4 space-y-3">
          <div>
            <FieldLabel>词汇难度</FieldLabel>
            <ChipGroup
              accent="blue"
              value={difficulty}
              onChange={(v) => setDifficulty(v)}
              options={DIFF_OPTIONS}
            />
          </div>
          {excludeWords.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">已排除：</span>
              {excludeWords.map((w) => (
                <span key={w} className="inline-flex items-center gap-1 rounded-full bg-subtle py-1 pl-2.5 pr-1 text-xs text-ink-500">
                  {w}
                  <button
                    onClick={() => setExcludeWords((prev) => prev.filter((x) => x !== w))}
                    aria-label={`取消排除 ${w}`}
                    className="rounded-full p-0.5 text-ink-300 transition-colors hover:bg-line hover:text-ink-700"
                  >
                    <X size={10} />
                  </button>
                </span>
              ))}
              <button
                onClick={() => { setExcludeWords([]); notify.info('已清除排除列表') }}
                className="rounded-full px-1.5 py-0.5 text-2xs font-medium text-brand-600 hover:bg-brand-50"
              >
                清除
              </button>
            </div>
          )}
        </div>

        <div className="mt-4">
          <ActionButton
            accent="blue"
            icon={generating ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
            disabled={generating || !text.trim()}
            onClick={handleGenerate}
            size="md"
            className="disabled:opacity-60"
          >
            {generating ? '提取中…' : '提取词汇'}
          </ActionButton>
        </div>

        {/* 本次提取（可逐词排除 / 一键全部移除） */}
        {generatedWords.length > 0 && (
          <motion.div
            key="generated"
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.28 }}
            className="mt-5"
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h4 className="text-body font-semibold text-ink-900">本次提取</h4>
                <CountPill>{generatedWords.length} 词</CountPill>
              </div>
              <button
                onClick={handleRemoveAllGenerated}
                className="flex items-center gap-1 rounded-full px-2 py-0.5 text-2xs font-medium text-ink-400 transition-colors hover:bg-red-soft hover:text-red"
              >
                <Undo2 size={11} />全部移除
              </button>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {generatedWords.map((w) => (
                <motion.div
                  key={w.id}
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  className="flex items-center justify-between rounded-md bg-subtle px-3.5 py-2.5 transition-colors hover:bg-line"
                >
                  <div className="min-w-0 flex-1">
                    <span className="text-md font-semibold text-ink-900">{w.word}</span>
                    {w.phonetic && <span className="ml-1.5 text-sm text-ink-400">{w.phonetic}</span>}
                    <span className="ml-2 text-body text-ink-500">{w.meaning}</span>
                  </div>
                  <button
                    onClick={() => handleExcludeWord(w.word)}
                    title="太简单了，排除此词"
                    className="ml-2 shrink-0 rounded-sm p-1.5 text-ink-300 transition-colors hover:bg-amber-soft hover:text-amber"
                  >
                    <X size={14} />
                  </button>
                </motion.div>
              ))}
            </div>
          </motion.div>
        )}
      </FeatureCard>

      {/* ═══ 右：复习概览（flex 纵向布局，按钮沉底消除底部留白）═══ */}
      <FeatureCard span="col-span-12 xl:col-span-5" index={1} className="flex flex-col">
        <CardHead
          title="复习概览"
          aside={<CountPill>{vocabList.length} 词</CountPill>}
        />

        {/* 数据卡 2×2：副标签在右上角 */}
        <div className="mt-5 grid grid-cols-2 gap-4">
          <div className="rounded-lg bg-subtle p-4">
            <div className="flex items-start justify-between gap-2">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">词汇总量</span>
            </div>
            <p className="mt-1 text-4xl font-bold leading-none text-ink-900 tabular-nums">{vocabList.length}</p>
          </div>
          <div className="rounded-lg bg-subtle p-4">
            <div className="flex items-start justify-between gap-2">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">待复习</span>
            </div>
            <p className="mt-1 flex items-baseline gap-1.5 text-4xl font-bold leading-none tabular-nums text-blue">
              {dueCount}
              {dueCount > 0 && <Zap size={18} className="text-blue" />}
            </p>
          </div>
          <div className="rounded-lg bg-subtle p-4">
            <div className="flex items-start justify-between gap-2">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">已掌握</span>
              <span className="text-2xs text-ink-400">掌握度 ≥ 4</span>
            </div>
            <p className="mt-1 text-4xl font-bold leading-none text-ink-900 tabular-nums">{masteredCount}</p>
          </div>
          <div className="rounded-lg bg-subtle p-4">
            <div className="flex items-start justify-between gap-2">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">收藏</span>
              <span className="text-2xs text-ink-400">重点词汇</span>
            </div>
            <p className="mt-1 text-4xl font-bold leading-none text-ink-900 tabular-nums">{starredCount}</p>
          </div>
        </div>

        {/* 掌握度分布：五色分段横条，0 数量的档位显示为细条（级别存在但暂无词汇） */}
        <div className="mt-4 rounded-lg bg-subtle p-4">
          <div className="flex items-center justify-between gap-2">
            <p className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">掌握度分布</p>
            <span className="text-2xs text-ink-400">
              共 {learnedTotal} 词{unlearned > 0 && <span> · 未学 {unlearned}</span>}
            </span>
          </div>
          <div
            className="mt-3 flex h-3 w-full gap-px overflow-hidden rounded-full bg-line"
            title="掌握度 1–5 各档数量占比"
          >
            {(() => {
              const zeroCount = masteryCounts.filter((c) => c === 0).length
              // 可用宽度 = 100% 减去 0 数量档位的固定细条宽度
              const available = 100 - zeroCount * 3
              return MASTERY_COLORS.map((color, i) => {
                const count = masteryCounts[i]
                if (count === 0) {
                  return (
                    <div
                      key={color}
                      className="h-full w-[3%] shrink-0"
                      style={{ background: color, opacity: 0.5 }}
                    />
                  )
                }
                return (
                  <div
                    key={color}
                    className="h-full"
                    style={{ width: `${Math.round((count / Math.max(1, learnedTotal)) * available * 100) / 100}%`, background: color }}
                  />
                )
              })
            })()}
          </div>
          {/* 图例：色点 + 档位 + 数量 */}
          <div className="mt-2 flex items-center justify-between text-2xs text-ink-400">
            {MASTERY_COLORS.map((color, i) => (
              <span key={color} className="flex items-center gap-1 tabular-nums">
                <span className="h-1.5 w-1.5 rounded-full" style={{ background: color }} />
                {i + 1}·{masteryCounts[i]}
              </span>
            ))}
          </div>
        </div>

        {/* 操作区：沉底，与左卡高度对齐时不留底白 */}
        <div className="mt-auto pt-4">
          {sessionResumable && (
            <button
              onClick={resumeReview}
              className="mb-3 w-full rounded-md bg-blue-soft py-2.5 text-md font-medium text-blue transition-opacity hover:opacity-90"
            >
              继续上次复习（已完成 {sessionDoneCount}/{reviewSession!.queueIds.length}）
            </button>
          )}
          <div className="flex w-full" ref={scopeRef}>
            <button
              onClick={startReview}
              disabled={dueCount === 0}
              className="flex flex-1 items-center justify-center gap-1.5 rounded-l-md bg-blue px-4 py-2.5 text-md font-medium text-white transition-opacity hover:brightness-110 disabled:opacity-40 disabled:hover:brightness-100"
            >
              <Sparkles size={15} />
              开始闪卡复习
            </button>
            <div className="relative">
              <button
                onClick={() => setScopeOpen((o) => !o)}
                disabled={dueCount === 0}
                className="flex h-full items-center justify-center rounded-r-md border-l border-blue-600 bg-blue px-2 text-white transition-opacity hover:brightness-110 disabled:opacity-40 disabled:hover:brightness-100"
                title="选择复习范围"
              >
                <ChevronDown size={14} className={cn('transition-transform', scopeOpen && 'rotate-180')} />
              </button>
              <AnimatePresence>
                {scopeOpen && (
                  <motion.div
                    initial={{ opacity: 0, y: -4, scale: 0.96 }}
                    animate={{ opacity: 1, y: 0, scale: 1 }}
                    exit={{ opacity: 0, y: -4, scale: 0.96 }}
                    transition={{ duration: 0.12 }}
                    className="absolute right-0 top-full z-30 mt-1 w-48 overflow-hidden rounded-lg border border-line bg-surface shadow-lg"
                  >
                    <button
                      onClick={() => { setReviewScope('all'); setScopeOpen(false) }}
                      className={cn(
                        'flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-sm transition-colors hover:bg-subtle',
                        reviewScope === 'all' ? 'font-medium text-blue' : 'text-ink-700',
                      )}
                    >
                      <Layers size={14} className={cn(reviewScope === 'all' ? 'text-blue' : 'text-ink-400')} />
                      <div>
                        <p>全部待复习</p>
                        <p className="text-2xs text-ink-400">所有到期词汇</p>
                      </div>
                    </button>
                    <button
                      onClick={() => { setReviewScope('today'); setScopeOpen(false) }}
                      className={cn(
                        'flex w-full items-center gap-2.5 border-t border-line px-3 py-2.5 text-left text-sm transition-colors hover:bg-subtle',
                        reviewScope === 'today' ? 'font-medium text-blue' : 'text-ink-700',
                      )}
                    >
                      <CalendarDays size={14} className={cn(reviewScope === 'today' ? 'text-blue' : 'text-ink-400')} />
                      <div>
                        <p>今天新添加</p>
                        <p className="text-2xs text-ink-400">仅今日新增词汇</p>
                      </div>
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>
          </div>
          <p className="mt-3 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
            {reviewScope === 'today' ? '今日新词模式 · ' : ''}复习时可用空格翻转、←/→ 或 1/2 标记是否认识、Esc 退出
          </p>
        </div>
      </FeatureCard>

      {/* ═══ 词汇库（空态引导 / 搜索过滤排序 / 管理）═══ */}
      <FeatureCard span="col-span-12" index={2}>
        <VocabLibrary />
      </FeatureCard>
    </>
  )
}
