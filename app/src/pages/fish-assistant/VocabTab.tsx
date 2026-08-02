import { useState, useEffect, useCallback } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Star, X, Zap, Volume2 } from 'lucide-react'
import type { VocabItem, VocabDifficulty } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useVocabStore } from '@/store/useVocabStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import AISparkleButton from '@/components/shared/AISparkleButton'
import {
  ACCENT,
  CardHead,
  ChipGroup,
  CountPill,
  EASE,
  FeatureCard,
  FieldLabel,
  RowList,
  fieldClass,
} from './ui'

/** 本页强调色：从文章提取属「阅读/文本」场景，用蓝色 */
const A = 'blue' as const

const DIFF_OPTIONS: { value: VocabDifficulty; label: string }[] = [
  { value: 'medium', label: '雅思 6–7 分' },
  { value: 'hard', label: '雅思 7.5+' },
  { value: 'easy', label: '基础词汇' },
]

const DIFF_LABELS: Record<VocabDifficulty, string> = {
  easy: '基础',
  medium: '中级',
  hard: '高级',
}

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

  /* ═══ 闪卡键盘快捷键 ═══ */
  useEffect(() => {
    if (!reviewMode) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setReviewMode(false); return }
      const current = reviewQueue[reviewIdx]
      if (!current) return
      if (!flipped) {
        if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setFlipped(true) }
      } else {
        if (e.key === 'ArrowRight' || e.key === '1') { e.preventDefault(); handleReviewResult(true) }
        else if (e.key === 'ArrowLeft' || e.key === '2') { e.preventDefault(); handleReviewResult(false) }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [reviewMode, reviewIdx, flipped, reviewQueue, handleReviewResult])

  // ═══ 闪卡复习模式（整页接管）═══
  if (reviewMode && reviewQueue.length > 0) {
    const current = reviewQueue[reviewIdx]
    const reviewProgress = (reviewIdx + 1) / reviewQueue.length
    return (
      <FeatureCard span="col-span-12" index={0}>
        <div className="flex min-h-[420px] flex-col items-center justify-center">
          {/* 复习进度条 */}
          <div className="mb-3 h-1.5 w-full max-w-[400px] overflow-hidden rounded-full bg-subtle">
            <motion.div
              className="h-full rounded-full"
              style={{ background: ACCENT.ai.stroke }}
              animate={{ width: `${reviewProgress * 100}%` }}
              transition={{ duration: 0.3 }}
            />
          </div>
          <div className="mb-4 flex items-center gap-3 text-body">
            <span className="rounded-full bg-subtle px-3 py-1 font-medium text-ink-500">
              {reviewIdx + 1} / {reviewQueue.length}
            </span>
            <span className="flex items-center gap-1 font-medium text-ok">
              <span className="h-1.5 w-1.5 rounded-full bg-ok" />认识 {reviewResults.correct}
            </span>
            <span className="flex items-center gap-1 font-medium text-red">
              <span className="h-1.5 w-1.5 rounded-full bg-red" />不认识 {reviewResults.wrong}
            </span>
          </div>

          {/* 闪卡 */}
          <motion.div
            key={current.id + (flipped ? '-back' : '-front')}
            initial={{ rotateY: flipped ? 90 : -90, scale: 0.96 }}
            animate={{ rotateY: 0, scale: 1 }}
            transition={{ duration: 0.35, ease: EASE }}
            onClick={() => setFlipped(!flipped)}
            className={cn(
              'flex h-60 w-full max-w-[420px] cursor-pointer flex-col items-center justify-center rounded-xl border-2 p-6 shadow-card transition-shadow hover:shadow-hover',
              flipped
                ? 'border-ai-400 bg-surface'
                : 'border-brand-200/40 bg-gradient-to-br from-brand-50/50 to-ai-50/50',
            )}
          >
            {!flipped ? (
              <>
                <span className="max-w-full break-words text-center text-[44px] font-bold leading-none tracking-tight text-ink-900">
                  {current.word}
                </span>
                {current.phonetic && (
                  <span className="mt-3 flex items-center gap-1.5 text-md text-ink-400">
                    <Volume2 size={13} />{current.phonetic}
                  </span>
                )}
                <span className="mt-6 text-sm leading-[18px] tracking-[0.02em] text-ink-300">
                  点击翻转查看释义 · 空格键翻转
                </span>
              </>
            ) : (
              <div className="flex flex-col items-center text-center px-2">
                <p className="text-[20px] font-semibold leading-relaxed text-ink-900">{current.meaning}</p>
                {current.exampleSentence && (
                  <p className="mt-3 max-w-sm text-body leading-relaxed italic text-ink-500">
                    "{current.exampleSentence}"
                  </p>
                )}
                {current.sourceText && (
                  <p className="mt-2 text-xs text-ink-300">原文语境：{current.sourceText}</p>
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
                  className="rounded-md bg-red-soft px-6 py-2.5 text-md font-medium text-red transition-opacity hover:opacity-90"
                >
                  不认识
                </button>
                <button
                  onClick={() => handleReviewResult(true)}
                  className="rounded-md bg-ok-soft px-6 py-2.5 text-md font-medium text-ok transition-opacity hover:opacity-90"
                >
                  认识
                </button>
              </motion.div>
            )}
          </AnimatePresence>

          <button
            onClick={() => setReviewMode(false)}
            className="mt-4 text-sm text-ink-400 transition-colors hover:text-ink-700 hover:underline"
          >
            退出复习 · Esc
          </button>
        </div>
      </FeatureCard>
    )
  }

  // ═══ 主界面 ═══
  const dueCount = getItemsForReview().length

  return (
    <>
      {/* ═══ 左：文章提取 ═══ */}
      <FeatureCard span="col-span-12 xl:col-span-7" index={0}>
        <CardHead title="从文章提取词汇" desc="粘贴 IELTS 阅读文章，AI 识别并提取合适难度的词汇" />
        <div className="mt-5">
          <FieldLabel htmlFor="vocab-text">文章内容</FieldLabel>
          <textarea
            id="vocab-text"
            value={text}
            onChange={(e) => setText(e.target.value)}
            rows={4}
            placeholder="粘贴一篇 IELTS 阅读文章…"
            className={fieldClass(A, 'resize-y leading-relaxed')}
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
          <AISparkleButton
            size="md"
            loading={generating}
            disabled={!text.trim()}
            onClick={handleGenerate}
          >
            {generating ? '提取中…' : '提取词汇'}
          </AISparkleButton>
        </div>

        {/* 本次提取 */}
        <AnimatePresence>
          {generatedWords.length > 0 && (
            <motion.div
              key="generated"
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.28 }}
              className="mt-5"
            >
              <div className="mb-2.5 flex items-center gap-2">
                <h4 className="text-body font-semibold text-ink-900">本次提取</h4>
                <CountPill>{generatedWords.length} 词</CountPill>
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
        </AnimatePresence>
      </FeatureCard>

      {/* ═══ 右：复习概览 ═══ */}
      <FeatureCard span="col-span-12 xl:col-span-5" index={1}>
        <CardHead
          title="复习概览"
          aside={<CountPill>{vocabList.length} 词</CountPill>}
        />
        <div className="mt-5 grid grid-cols-2 gap-4">
          <div className="rounded-lg bg-subtle p-4">
            <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">词汇总量</span>
            <p className="mt-1 text-4xl font-bold leading-none text-ink-900 tabular-nums">{vocabList.length}</p>
          </div>
          <div className="rounded-lg bg-subtle p-4">
            <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">待复习</span>
            <p className="mt-1 flex items-baseline gap-1.5 text-4xl font-bold leading-none tabular-nums text-ai-600">
              {dueCount}
              {dueCount > 0 && <Zap size={18} className="text-ai-500" />}
            </p>
          </div>
        </div>
        <div className="mt-4">
          <AISparkleButton
            size="md"
            disabled={dueCount === 0}
            onClick={startReview}
            className="w-full"
          >
            开始闪卡复习
          </AISparkleButton>
        </div>
        <p className="mt-3 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
          复习时可用空格翻转、←/→ 或 1/2 标记是否认识、Esc 退出
        </p>
      </FeatureCard>

      {/* ═══ 词汇库 ═══ */}
      {vocabList.length > 0 && (
        <FeatureCard span="col-span-12" index={2}>
          <CardHead
            title="词汇库"
            aside={
              <div className="flex items-center gap-2">
                <CountPill>{vocabList.length} 词</CountPill>
                {dueCount > 0 && (
                  <span className="inline-flex items-center gap-1 rounded-full bg-ai-50 px-2 py-0.5 text-xs font-medium text-ai-600">
                    <Zap size={10} />{dueCount} 待复习
                  </span>
                )}
              </div>
            }
          />
          <RowList className="mt-3 max-h-80 overflow-y-auto">
            {vocabList.slice(0, 50).map((w) => (
              <div
                key={w.id}
                className="group flex items-center gap-3 px-2 py-2.5 transition-colors hover:bg-subtle"
              >
                <button
                  onClick={() => toggleStar(w.id)}
                  className={cn('shrink-0 transition-colors hover:text-amber', w.starred ? 'text-amber' : 'text-ink-300')}
                >
                  <Star size={13} fill={w.starred ? 'currentColor' : 'none'} />
                </button>
                <span className="w-24 shrink-0 truncate text-md font-medium text-ink-900">{w.word}</span>
                <span className="flex-1 truncate text-body text-ink-400">{w.meaning}</span>
                <div className="flex shrink-0 items-center gap-2">
                  <span className="rounded-full bg-subtle px-1.5 py-0.5 text-2xs text-ink-400">
                    {DIFF_LABELS[w.difficulty]}
                  </span>
                  <div className="flex gap-0.5" title={`掌握度 ${w.mastery}/5`}>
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
          </RowList>
        </FeatureCard>
      )}
    </>
  )
}
