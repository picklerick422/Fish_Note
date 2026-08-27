import { useCallback, useState } from 'react'
import { motion } from 'framer-motion'
import { BookmarkPlus, Check, Loader2, PenLine, RefreshCw, RotateCcw, Sparkles, Star } from 'lucide-react'
import type { SpeakingRecord } from '@/types'
import { getAIProvider } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useSpeakingStore } from '@/store/useSpeakingStore'
import { useVocabStore } from '@/store/useVocabStore'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { uid, cn } from '@/lib/utils'
import { notify } from '@/lib/toast'
import { ActionButton, CardHead, EASE, FeatureCard, fieldClass } from './ui'
import { PART_LABELS } from './speaking'

const A = 'ok' as const

/** 已收藏标记：按词汇库中是否存在同名条目判断（跨会话保持） */
function useCollected() {
  const vocabList = useVocabStore((s) => s.vocabList)
  return useCallback(
    (phrase: string) => vocabList.some((v) => v.word.toLowerCase() === phrase.toLowerCase()),
    [vocabList],
  )
}

/** 逐题反馈卡：多轮反馈（初评 + 重写复查）、句式升级/高分表达收藏、重写再评 */
function FeedbackCard({ record, itemIndex }: {
  record: SpeakingRecord
  itemIndex: number
}) {
  const item = record.items[itemIndex]
  const appendFeedback = useSpeakingStore((s) => s.appendFeedback)
  const addVocabItems = useVocabStore((s) => s.addVocabItems)
  const isCollected = useCollected()
  const { record: recordInteraction } = useRecordInteraction()

  const [rewriting, setRewriting] = useState(false)
  const [draft, setDraft] = useState('')
  const [rechecking, setRechecking] = useState(false)

  /** 收藏高分表达/句式模板 → 词汇闪卡库（tag 口语表达，进入复习循环） */
  const collect = useCallback(
    (phrase: string, meaning: string, example: string) => {
      if (isCollected(phrase)) {
        notify.info('已在词汇闪卡中')
        return
      }
      addVocabItems([{
        id: uid('vocab'),
        word: phrase,
        phonetic: '',
        meaning,
        exampleSentence: example,
        tag: '口语表达',
        starred: false,
        mastery: 0,
        nextReview: new Date().toISOString(),
        difficulty: 'medium',
        createdAt: new Date().toISOString(),
      }])
      notify.success('已收藏进词汇闪卡，可随时复习 ✦')
    },
    [isCollected, addVocabItems],
  )

  const submitRecheck = useCallback(async () => {
    const text = draft.trim()
    if (!text || rechecking) return
    setRechecking(true)
    try {
      const fb = await recordInteraction(
        'ielts_speak',
        `重写复查 · ${item.question}`,
        getAIProvider().gradeSpeaking({
          part: item.part,
          topic: item.topic,
          items: [{ question: item.question, prompts: item.prompts, answer: text }],
          recheck: true,
        }),
      )
      appendFeedback(record.id, item.questionId, { ...fb.items[0], updatedAt: new Date().toISOString() })
      setRewriting(false)
      notify.success('复查完成，看看新一版的进步 ✦')
    } catch {
      notify.error('复查失败，请稍后重试')
    } finally {
      setRechecking(false)
    }
  }, [draft, rechecking, record.id, item, appendFeedback, recordInteraction])

  return (
    <motion.div
      initial={{ y: 12, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: itemIndex * 0.06, duration: 0.32, ease: EASE }}
      className="rounded-xl border border-line bg-surface p-6 shadow-card"
    >
      {/* 题头 */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">第 {itemIndex + 1} 题</span>
          <h4 className="mt-0.5 text-md font-semibold leading-6 text-ink-900">{item.question}</h4>
        </div>
        <span className="shrink-0 rounded-full bg-ok-soft px-2 py-0.5 text-xs font-medium text-ok">
          {PART_LABELS[item.part]}
        </span>
      </div>

      {/* 我的回答 */}
      <div className="mt-3 rounded-lg bg-subtle p-3.5">
        <span className="text-xs font-medium text-ink-400">我的回答</span>
        <p className="mt-1 whitespace-pre-wrap text-body leading-relaxed text-ink-700">{item.answer}</p>
      </div>

      {/* 多轮反馈 */}
      {item.feedbacks.map((fb, r) => (
        <div key={fb.updatedAt + r} className={cn(r > 0 && 'mt-4 rounded-lg border border-ok-soft bg-ok-soft p-3.5')}>
          {r > 0 && (
            <span className="flex items-center gap-1 text-xs font-medium text-ok">
              <Sparkles size={12} />第 {r + 1} 轮 · 重写复查
            </span>
          )}

          {/* 诊断 */}
          {fb.diagnosis && (
            <div className={cn('border-l-2 border-amber pl-3', r > 0 ? 'mt-2' : 'mt-3')}>
              <MarkdownRenderer>{fb.diagnosis}</MarkdownRenderer>
            </div>
          )}

          {/* 句式升级 */}
          {fb.upgrades.length > 0 && (
            <div className="mt-3 space-y-2.5">
              <span className="text-xs font-medium text-ink-400">句式升级</span>
              {fb.upgrades.map((u, i) => (
                <div key={i} className="rounded-md border border-line bg-surface p-3">
                  <div className="flex items-start justify-between gap-2">
                    <p className="min-w-0 flex-1 text-body text-ink-500 line-through decoration-ink-300">
                      {u.before}
                    </p>
                    {isCollected(u.after) ? (
                      <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-ok">
                        <Check size={12} />已收藏
                      </span>
                    ) : (
                      <button
                        type="button"
                        onClick={() => collect(u.after, u.note, u.after)}
                        title="收藏为句式模板"
                        className="shrink-0 rounded-sm p-1 text-ink-300 transition-colors hover:bg-ok-soft hover:text-ok"
                      >
                        <BookmarkPlus size={14} />
                      </button>
                    )}
                  </div>
                  <p className="mt-1.5 text-body font-medium text-ok">{u.after}</p>
                  {u.translation && <p className="mt-1 text-sm text-ink-500">{u.translation}</p>}
                  <p className="mt-1 text-xs leading-5 text-ink-400">{u.note}</p>
                </div>
              ))}
            </div>
          )}

          {/* 高分表达 */}
          {fb.expressions.length > 0 && (
            <div className="mt-3 space-y-2">
              <span className="text-xs font-medium text-ink-400">高分表达</span>
              {fb.expressions.map((e, i) => (
                <div key={i} className="flex items-start justify-between gap-3 rounded-md border border-line bg-surface p-3">
                  <div className="min-w-0 flex-1">
                    <span className="flex items-center gap-1.5">
                      <Star size={12} className="shrink-0 text-ok" />
                      <span className="font-semibold text-ink-900">{e.phrase}</span>
                    </span>
                    <p className="mt-0.5 text-body text-ink-500">{e.meaning}</p>
                    <p className="mt-0.5 text-sm italic leading-5 text-ink-400">{e.example}</p>
                  </div>
                  {isCollected(e.phrase) ? (
                    <span className="flex shrink-0 items-center gap-1 text-xs font-medium text-ok">
                      <Check size={12} />已收藏
                    </span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => collect(e.phrase, e.meaning, e.example)}
                      title="收藏到词汇闪卡"
                      className="flex shrink-0 items-center gap-1 rounded-sm px-2 py-1 text-xs font-medium text-ink-400 transition-colors hover:bg-ok-soft hover:text-ok"
                    >
                      <BookmarkPlus size={13} />
                      收藏
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}

          {/* 参考回答 */}
          {fb.referenceAnswer && (
            <details className="mt-3 rounded-md border border-line bg-surface">
              <summary className="cursor-pointer select-none px-3.5 py-2.5 text-body font-medium text-ink-600 transition-colors hover:text-ink-800">
                参考回答
              </summary>
              <div className="border-t border-line px-3.5 py-3 text-body leading-relaxed text-ink-700">
                <MarkdownRenderer>{fb.referenceAnswer}</MarkdownRenderer>
              </div>
            </details>
          )}
        </div>
      ))}

      {/* 重写再评 */}
      {rewriting ? (
        <div className="mt-4">
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="根据反馈重写你的回答（用上建议的句式与表达）…"
            rows={6}
            className={`${fieldClass(A)} resize-y leading-relaxed`}
          />
          <div className="mt-3 flex items-center justify-end gap-2">
            <ActionButton variant="ghost" onClick={() => setRewriting(false)}>取消</ActionButton>
            <ActionButton accent={A} onClick={submitRecheck} disabled={!draft.trim() || rechecking} icon={rechecking ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}>
              提交复查
            </ActionButton>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => { setDraft(item.answer); setRewriting(true) }}
          className="mt-4 flex items-center gap-1.5 text-sm font-medium text-ok transition-colors hover:text-ok"
        >
          <PenLine size={13} />
          根据反馈重写
        </button>
      )}
    </motion.div>
  )
}

interface SpeakingResultProps {
  record: SpeakingRecord
  totalRecords: number
  onBackHome: () => void
  onPracticeAgain: () => void
}

/** 练习结果视图：整体点评 + 逐题多层反馈 + 重写闭环 + 收藏联动 */
export default function SpeakingResult({ record, totalRecords, onBackHome, onPracticeAgain }: SpeakingResultProps) {
  const words = record.items.reduce((acc, it) => acc + it.answer.split(/\s+/).filter(Boolean).length, 0)
  const [keySentences, setKeySentences] = useState('')
  const [generatingKeySentences, setGeneratingKeySentences] = useState(false)
  const [rescorings, setRescorings] = useState(false)
  const { record: recordInteraction } = useRecordInteraction()

  /** 重新评分：用同一组回答再跑一轮 AI 评分，只覆盖总分/整体点评/四项子分（逐题反馈与收藏不动） */
  const rescore = useCallback(async () => {
    if (rescorings) return
    setRescorings(true)
    try {
      const result = await recordInteraction(
        'ielts_speak',
        `口语重新评分 · ${record.topic}`,
        getAIProvider().gradeSpeaking({
          part: record.part,
          topic: record.topic,
          items: record.items.map((it) => ({
            question: it.question,
            prompts: it.prompts,
            answer: it.answer,
          })),
        }),
      )
      useSpeakingStore.getState().updateScore(record.id, {
        overall: result.overall ?? '',
        bandHint: result.bandHint ?? '',
        criteria: result.criteria ?? [],
      })
      notify.success('重新评分完成 ✦')
    } catch (err) {
      notify.error(err instanceof Error ? err.message : '重新评分失败，请稍后重试')
    } finally {
      setRescorings(false)
    }
  }, [rescorings, record, recordInteraction])

  const generateKeySentences = useCallback(async () => {
    if (generatingKeySentences) return
    setGeneratingKeySentences(true)
    try {
      const text = await recordInteraction(
        'ielts_speak',
        `口语关键句 · ${record.topic}`,
        getAIProvider().generateSpeakingKeySentences({
          part: record.part,
          topic: record.topic,
          questions: record.items.map((it) => it.question),
        }),
      )
      setKeySentences(text)
    } catch {
      notify.error('生成失败，请稍后重试')
    } finally {
      setGeneratingKeySentences(false)
    }
  }, [generatingKeySentences, record.part, record.topic, record.items, recordInteraction])

  return (
    <>
      <FeatureCard span="col-span-12" index={0}>
        <CardHead
          title={`${PART_LABELS[record.part]} · ${record.topic}`}
          desc={`${record.createdAt.slice(0, 10)} · 本次 ${record.items.length} 题 · 累计练习 ${totalRecords} 次 · 作答约 ${words} 词`}
          aside={
            record.bandHint ? (
              <span className="flex items-center gap-1.5 rounded-full bg-ok-soft px-2.5 py-1 text-xs font-medium text-ok">
                <Sparkles size={12} />
                综合 {record.bandHint}
              </span>
            ) : undefined
          }
        />

        {record.criteria && record.criteria.length > 0 && (
          <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-4">
            {record.criteria.map((c) => (
              <div key={c.name} className="rounded-lg border border-line bg-subtle p-3">
                <p className="text-xs font-medium leading-4 text-ink-400">{c.name}</p>
                <p className="mt-1.5 text-xl font-semibold text-ok">{c.score.toFixed(1)}</p>
                {c.comment && <p className="mt-1.5 text-xs leading-4 text-ink-500">{c.comment}</p>}
              </div>
            ))}
          </div>
        )}
        {record.criteria && record.criteria.length > 0 && record.criteria.length < 4 && (
          <p className="mt-2 text-xs text-ink-400">
            本次评分仅返回 {record.criteria.length} 项维度（输出不完整），可点「重新评分」再试
          </p>
        )}
        {record.criteria && record.criteria.length === 0 && (
          <p className="mt-2 text-xs text-ink-400">本次评分未返回维度明细，可点「重新评分」再试</p>
        )}

        {record.overall && (
          <div className="mt-4 rounded-lg border border-line bg-subtle p-4">
            <span className="flex items-center gap-1.5 text-sm font-medium text-ink-600">
              <Sparkles size={13} className="text-ai-500" />
              整体点评
            </span>
            <div className="mt-1.5 text-body leading-relaxed text-ink-700">
              <MarkdownRenderer>{record.overall}</MarkdownRenderer>
            </div>
          </div>
        )}

        {keySentences && (
          <div className="mt-4 rounded-lg border border-line bg-subtle p-4">
            <span className="flex items-center gap-1.5 text-sm font-medium text-ink-600">
              <Sparkles size={13} className="text-ai-500" />
              主题关键句
            </span>
            <div className="mt-1.5 text-body leading-relaxed text-ink-700">
              <MarkdownRenderer>{keySentences}</MarkdownRenderer>
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <ActionButton
            accent={A}
            onClick={generateKeySentences}
            disabled={generatingKeySentences}
            icon={generatingKeySentences ? <Loader2 size={15} className="animate-spin" /> : <Sparkles size={15} />}
          >
            {generatingKeySentences ? '生成中…' : 'AI 生成主题关键句'}
          </ActionButton>
          <ActionButton
            variant="ghost"
            onClick={rescore}
            disabled={rescorings}
            icon={rescorings ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
          >
            {rescorings ? '重新评分中…' : '重新评分'}
          </ActionButton>
          <ActionButton accent={A} onClick={onPracticeAgain} icon={<RotateCcw size={15} />}>
            再练一遍同组题
          </ActionButton>
          <ActionButton variant="ghost" onClick={onBackHome}>返回选题</ActionButton>
        </div>
      </FeatureCard>

      <div className="col-span-12 mt-1 space-y-4">
        {record.items.map((it, i) => (
          <FeedbackCard key={it.questionId} record={record} itemIndex={i} />
        ))}
      </div>
    </>
  )
}
