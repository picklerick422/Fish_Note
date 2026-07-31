import { useState, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Sparkles, Star, BookOpen, RefreshCw, X, Zap, Volume2 } from 'lucide-react'
import type { VocabItem, VocabDifficulty } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useVocabStore } from '@/store/useVocabStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'

const DIFF_OPTIONS: { value: VocabDifficulty; label: string }[] = [
  { value: 'medium', label: '雅思 6-7 分' },
  { value: 'hard', label: '雅思 7.5+' },
  { value: 'easy', label: '基础词汇' },
]

export default function VocabTab() {
  const vocabList = useVocabStore((s) => s.vocabList)
  const addVocabItems = useVocabStore((s) => s.addVocabItems)
  const toggleStar = useVocabStore((s) => s.toggleStar)
  const reviewItem = useVocabStore((s) => s.reviewItem)
  const getItemsForReview = useVocabStore((s) => s.getItemsForReview)
  const { record } = useRecordInteraction()

  const [text, setText] = useState('')
  const [difficulty, setDifficulty] = useState<VocabDifficulty>('medium')
  const [generating, setGenerating] = useState(false)
  const [generatedWords, setGeneratedWords] = useState<VocabItem[]>([])
  const [excludeWords, setExcludeWords] = useState<string[]>([])

  // 闪卡复习模式
  const [reviewMode, setReviewMode] = useState(false)
  const [reviewQueue, setReviewQueue] = useState<VocabItem[]>([])
  const [reviewIdx, setReviewIdx] = useState(0)
  const [flipped, setFlipped] = useState(false)
  const [reviewResults, setReviewResults] = useState<{ correct: number; wrong: number }>({ correct: 0, wrong: 0 })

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

  const startReview = useCallback(() => {
    const queue = getItemsForReview()
    if (queue.length === 0) { notify.info('暂无待复习词汇'); return }
    setReviewQueue(queue.sort(() => Math.random() - 0.5))
    setReviewIdx(0)
    setFlipped(false)
    setReviewResults({ correct: 0, wrong: 0 })
    setReviewMode(true)
  }, [getItemsForReview])

  const handleReviewResult = useCallback(
    (correct: boolean) => {
      const item = reviewQueue[reviewIdx]
      if (!item) return
      reviewItem(item.id, correct)
      setReviewResults((r) => correct ? { ...r, correct: r.correct + 1 } : { ...r, wrong: r.wrong + 1 })
      if (reviewIdx + 1 >= reviewQueue.length) {
        notify.success(`复习完成！认识 ${reviewResults.correct + (correct ? 1 : 0)}/${reviewQueue.length}`)
        setReviewMode(false)
      } else {
        setReviewIdx((i) => i + 1)
        setFlipped(false)
      }
    },
    [reviewQueue, reviewIdx, reviewItem, reviewResults],
  )

  // ═══ 闪卡复习模式 ═══
  if (reviewMode && reviewQueue.length > 0) {
    const current = reviewQueue[reviewIdx]
    const reviewProgress = (reviewIdx + 1) / reviewQueue.length
    return (
      <motion.div
        initial={{ opacity: 0, scale: 0.96 }}
        animate={{ opacity: 1, scale: 1 }}
        transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
        className="flex min-h-[380px] flex-col items-center justify-center"
      >
        {/* 复习进度条 */}
        <div className="mb-3 h-1.5 w-full max-w-[400px] overflow-hidden rounded-r-pill bg-subtle">
          <motion.div
            className="h-full rounded-r-pill bg-ai-500"
            animate={{ width: `${reviewProgress * 100}%` }}
            transition={{ duration: 0.3 }}
          />
        </div>
        <div className="mb-4 flex items-center gap-3 text-[13px]">
          <span className="rounded-r-pill bg-subtle px-3 py-1 font-medium text-ink-500">
            {reviewIdx + 1} / {reviewQueue.length}
          </span>
          <span className="flex items-center gap-1 text-emerald-600 font-medium">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />认识 {reviewResults.correct}
          </span>
          <span className="flex items-center gap-1 text-red font-medium">
            <span className="h-1.5 w-1.5 rounded-full bg-red" />不认识 {reviewResults.wrong}
          </span>
        </div>

        {/* 闪卡 */}
        <motion.div
          key={current.id + (flipped ? '-back' : '-front')}
          initial={{ rotateY: flipped ? 90 : -90, scale: 0.96 }}
          animate={{ rotateY: 0, scale: 1 }}
          transition={{ duration: 0.35, ease: [0.16, 1, 0.3, 1] }}
          onClick={() => setFlipped(!flipped)}
          className={cn(
            'flex h-60 w-full max-w-[420px] cursor-pointer flex-col items-center justify-center rounded-r-2xl border-2 p-6 shadow-card transition-shadow hover:shadow-hover',
            flipped
              ? 'border-ai-200 bg-surface'
              : 'border-brand-200/30 bg-gradient-to-br from-brand-50/40 to-ai-50/40',
          )}
        >
          {!flipped ? (
            <>
              <span className="text-[36px] font-bold tracking-tight text-ink-900">{current.word}</span>
              {current.phonetic && (
                <span className="mt-2 flex items-center gap-1.5 text-[14px] text-ink-400">
                  <Volume2 size={13} />{current.phonetic}
                </span>
              )}
              <span className="mt-6 text-[12px] leading-[18px] tracking-[0.02em] text-ink-300">
                点击翻转查看释义
              </span>
            </>
          ) : (
            <div className="flex flex-col items-center text-center px-2">
              <p className="text-[20px] font-semibold text-ink-900">{current.meaning}</p>
              {current.exampleSentence && (
                <p className="mt-3 max-w-sm text-[13px] leading-relaxed italic text-ink-500">
                  "{current.exampleSentence}"
                </p>
              )}
              {current.sourceText && (
                <p className="mt-2 text-[11px] text-ink-300">原文语境：{current.sourceText}</p>
              )}
            </div>
          )}
        </motion.div>

        <AnimatePresence>
          {flipped && (
            <motion.div
              initial={{ opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: 8 }}
              transition={{ duration: 0.2 }}
              className="mt-5 flex gap-3"
            >
              <button
                onClick={() => handleReviewResult(false)}
                className="rounded-r-lg bg-red-soft px-6 py-2.5 text-[14px] font-medium text-red transition-colors hover:bg-red-soft/70"
              >
                不认识
              </button>
              <button
                onClick={() => handleReviewResult(true)}
                className="rounded-r-lg bg-emerald-50 px-6 py-2.5 text-[14px] font-medium text-emerald-600 transition-colors hover:bg-emerald-100"
              >
                认识
              </button>
            </motion.div>
          )}
        </AnimatePresence>

        <button
          onClick={() => setReviewMode(false)}
          className="mt-4 text-[12px] text-ink-400 transition-colors hover:text-ink-600 hover:underline"
        >
          退出复习
        </button>
      </motion.div>
    )
  }

  // ═══ 主界面 ═══
  const dueCount = getItemsForReview().length

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-col gap-5 pb-6"
    >
      {/* ═══ 文章输入卡 ═══ */}
      <div className="rounded-r-xl border border-line bg-surface p-5 shadow-card">
        <div className="mb-4 flex items-center gap-3">
          <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-blue-soft text-blue">
            <BookOpen size={16} />
          </span>
          <div>
            <h3 className="text-[15px] font-semibold text-ink-900">从文章中提取词汇</h3>
            <p className="text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
              粘贴 IELTS 阅读文章，AI 识别并提取合适难度的词汇
            </p>
          </div>
        </div>

        <textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          rows={4}
          placeholder="粘贴一篇 IELTS 阅读文章…"
          className="mb-3 w-full resize-y rounded-r-md border border-line bg-surface px-3.5 py-2.5 text-[14px] leading-relaxed text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-blue-400 focus:shadow-[0_0_0_3px_var(--blue-soft)]"
        />

        {/* 难度选择 + 排除词 */}
        <div className="mb-4 flex flex-wrap items-center gap-2">
          {DIFF_OPTIONS.map((o) => (
            <button
              key={o.value}
              onClick={() => setDifficulty(o.value)}
              className={cn(
                'rounded-r-pill px-3 py-1 text-[12px] font-medium transition-colors',
                difficulty === o.value
                  ? 'bg-blue-soft text-blue border border-blue-200'
                  : 'bg-subtle text-ink-500 hover:bg-line',
              )}
            >
              {o.label}
            </button>
          ))}
          {excludeWords.length > 0 && (
            <span className="flex items-center gap-1.5 rounded-r-pill bg-subtle px-2.5 py-1 text-[11px] text-ink-500">
              已排除 {excludeWords.length} 词
              <button
                onClick={() => { setExcludeWords([]); notify.info('已清除排除列表') }}
                className="rounded-r-pill px-1.5 py-0.5 text-[10px] font-medium text-blue-600 hover:bg-blue-50"
              >
                清除
              </button>
            </span>
          )}
        </div>

        <button
          onClick={handleGenerate}
          disabled={generating || !text.trim()}
          className="flex items-center gap-2 rounded-r-lg bg-blue-500 px-5 py-2.5 text-[14px] font-semibold text-white shadow-card transition-all hover:bg-blue-600 hover:shadow-hover disabled:opacity-40"
        >
          <Sparkles size={14} />
          {generating ? '提取中…' : '提取词汇'}
        </button>
      </div>

      {/* ═══ 本次提取 ═══ */}
      <AnimatePresence>
        {generatedWords.length > 0 && (
          <motion.div
            initial={{ opacity: 0, y: 12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.28 }}
            className="rounded-r-xl border border-line bg-surface p-5 shadow-card"
          >
            <h4 className="mb-3 flex items-center gap-2 text-[13px] font-semibold text-ink-700">
              本次提取
              <span className="rounded-r-pill bg-subtle px-2 py-0.5 text-[11px] font-medium text-ink-500">
                {generatedWords.length} 词
              </span>
            </h4>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {generatedWords.map((w) => (
                <motion.div
                  key={w.id}
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  className="flex items-center justify-between rounded-r-md bg-subtle px-3.5 py-2.5 transition-colors hover:bg-line"
                >
                  <div className="min-w-0 flex-1">
                    <span className="text-[14px] font-semibold text-ink-900">{w.word}</span>
                    {w.phonetic && <span className="ml-1.5 text-[12px] text-ink-400">{w.phonetic}</span>}
                    <span className="ml-2 text-[13px] text-ink-500">{w.meaning}</span>
                  </div>
                  <button
                    onClick={() => handleExcludeWord(w.word)}
                    title="太简单了，排除此词"
                    className="ml-2 shrink-0 rounded-r-sm p-1.5 text-ink-300 transition-colors hover:bg-amber-50 hover:text-amber"
                  >
                    <X size={14} />
                  </button>
                </motion.div>
              ))}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ═══ 词汇库 ═══ */}
      {vocabList.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.28, delay: 0.08 }}
          className="rounded-r-xl border border-line bg-surface p-5 shadow-card"
        >
          <div className="mb-3 flex items-center justify-between">
            <div>
              <h4 className="flex items-center gap-2 text-[13px] font-semibold text-ink-700">
                词汇库
                <span className="rounded-r-pill bg-subtle px-2 py-0.5 text-[11px] font-medium text-ink-500">
                  {vocabList.length} 词
                </span>
                {dueCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-r-pill bg-ai-50 px-2 py-0.5 text-[11px] font-medium text-ai-600">
                    <Zap size={10} />{dueCount} 待复习
                  </span>
                )}
              </h4>
            </div>
            <button
              onClick={startReview}
              disabled={dueCount === 0}
              className="flex items-center gap-1.5 rounded-r-lg bg-ai-500 px-4 py-2 text-[13px] font-medium text-white shadow-card transition-all hover:bg-ai-600 hover:shadow-hover disabled:opacity-40"
            >
              <RefreshCw size={12} />
              开始复习
            </button>
          </div>
          <div className="max-h-72 divide-y divide-line overflow-y-auto">
            {vocabList.slice(0, 50).map((w) => (
              <div
                key={w.id}
                className="group flex items-center gap-3 rounded-r-md px-2.5 py-2.5 transition-colors hover:bg-subtle first:pt-0 last:pb-0"
              >
                <button
                  onClick={() => toggleStar(w.id)}
                  className={cn('shrink-0 transition-colors hover:text-amber', w.starred ? 'text-amber' : 'text-ink-300')}
                >
                  <Star size={13} fill={w.starred ? 'currentColor' : 'none'} />
                </button>
                <span className="w-24 shrink-0 truncate text-[14px] font-medium text-ink-900">{w.word}</span>
                <span className="flex-1 truncate text-[13px] text-ink-400">{w.meaning}</span>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="rounded-r-pill bg-subtle px-1.5 py-0.5 text-[10px] text-ink-400">
                    {w.difficulty === 'easy' ? '基础' : w.difficulty === 'hard' ? '高级' : '中级'}
                  </span>
                  <div className="flex gap-0.5">
                    {Array.from({ length: 5 }).map((_, i) => (
                      <span
                        key={i}
                        className={cn('h-1.5 w-1.5 rounded-full', i < w.mastery ? 'bg-brand-500' : 'bg-line')}
                      />
                    ))}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </motion.div>
      )}
    </motion.div>
  )
}
