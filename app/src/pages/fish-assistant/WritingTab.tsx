import { useCallback, useMemo, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Sparkles, Trash2, ChevronDown, FileText, History } from 'lucide-react'
import type { WritingEssay, WritingSuggestion, WritingTopic, WritingTopicType } from '@/types'
import { getAIProvider } from '@/ai'
import { notify } from '@/lib/toast'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { cn, uid } from '@/lib/utils'
import EmptyState from '@/components/shared/EmptyState'
import AISparkleButton from '@/components/shared/AISparkleButton'
import SegmentedControl from '@/components/shared/SegmentedControl'
import StreamingText from '@/components/shared/StreamingText'
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  ACCENT,
  ActionButton,
  CardHead,
  CountPill,
  EASE,
  FeatureCard,
  FieldLabel,
  ProgressRing,
  RowList,
  fieldClass,
} from './ui'

/** 本页强调色：写作批改属于 AI 能力，用紫藤色（与首页 AI 元素一致） */
const A = 'ai' as const

const DIMENSION_LABELS: Record<string, string> = {
  tr: 'Task Response',
  cc: 'Coherence & Cohesion',
  lr: 'Lexical Resource',
  gra: 'Grammatical Range',
}
const DIMENSION_KEYS = ['tr', 'cc', 'lr', 'gra'] as const

/** 严重程度 → 左侧色条 + 底色（全部走令牌，深浅色自动适配） */
const SEVERITY_STYLES: Record<string, string> = {
  minor: 'border-l-blue/50 bg-blue-soft/30',
  major: 'border-l-amber/50 bg-amber-soft/30',
  critical: 'border-l-red/50 bg-red-soft/40',
}
const SEVERITY_LABELS: Record<string, string> = {
  minor: '轻微',
  major: '较重',
  critical: '严重',
}

/** 分数 → 语义色：≥7 优秀（ai）/ ≥6 达标（brand）/ 其余待提升（amber） */
function scoreTone(total: number) {
  if (total >= 7) return { stroke: 'var(--ai-500)', pill: 'bg-ai-50 text-ai-600' }
  if (total >= 6) return { stroke: 'var(--brand-500)', pill: 'bg-brand-50 text-brand-600' }
  return { stroke: 'var(--amber)', pill: 'bg-amber-soft text-amber' }
}

export default function WritingTab() {
  const essays = useIELTSStore((s) => s.essays)
  const addEssay = useIELTSStore((s) => s.addEssay)
  const deleteEssay = useIELTSStore((s) => s.deleteEssay)
  const writingTopics = useIELTSStore((s) => s.writingTopics)
  const addWritingTopic = useIELTSStore((s) => s.addWritingTopic)
  const { record } = useRecordInteraction()

  const [topic, setTopic] = useState('')
  const [content, setContent] = useState('')
  const [correcting, setCorrecting] = useState(false)
  const [activeEssayId, setActiveEssayId] = useState<string | null>(null)
  const [showResult, setShowResult] = useState(false)
  // 写作辅助：题型切换、随机出题（逐字预览后插入）、范文生成（流式预览）
  const [topicType, setTopicType] = useState<WritingTopicType>('task2')
  const [generatingTopic, setGeneratingTopic] = useState(false)
  // 随机出题预览：题目先在弹窗内逐字出现，完成后用户点「插入」才填进题目框并记入历史
  const [topicDraft, setTopicDraft] = useState<WritingTopic | null>(null)
  const [topicPreviewOpen, setTopicPreviewOpen] = useState(false)
  const [topicRevealDone, setTopicRevealDone] = useState(false)
  const [generatingAnswer, setGeneratingAnswer] = useState(false)
  const [answerDraft, setAnswerDraft] = useState('')
  const [answerOpen, setAnswerOpen] = useState(false)

  const activeEssay = essays.find((e) => e.id === activeEssayId) ?? null
  const wordCount = content.trim() ? content.trim().split(/\s+/).filter(Boolean).length : 0

  /** 题目框多行显示：按行数与大致宽度估算行高，保证整题一次性可见 */
  const topicRows = useMemo(() => {
    if (!topic.trim()) return 1
    return Math.min(8, Math.max(1, topic.split('\n').length + Math.ceil(topic.length / 48)))
  }, [topic])

  /** 随机出题：AI 生成一道 Task 1/2 题 → 打开逐字预览窗口（prompt 级避重）；
   *  仅当用户点「插入」才写入题目框并记入历史，关闭即放弃。 */
  const handleRandomTopic = useCallback(async () => {
    if (generatingTopic) return
    setGeneratingTopic(true)
    try {
      const topic = await record(
        'ielts_write',
        `生成${topicType}题目`,
        getAIProvider().generateWritingTopic({
          type: topicType,
          exclude: writingTopics.map((t) => `${t.title}\n${t.description}`),
        }),
      )
      setTopicDraft(topic)
      setTopicRevealDone(false)
      setTopicPreviewOpen(true)
    } catch {
      notify.error('出题失败，请重试')
    } finally {
      setGeneratingTopic(false)
    }
  }, [generatingTopic, topicType, writingTopics, record])

  /** 预览确认：插入题目框 + 记入出题历史 */
  const insertTopic = useCallback(() => {
    if (!topicDraft) return
    setTopic(topicDraft.description)
    setTopicType(topicDraft.type)
    addWritingTopic(topicDraft)
    setTopicPreviewOpen(false)
    setTopicDraft(null)
    notify.success('已插入题目，可直接开写')
  }, [topicDraft, addWritingTopic])

  /** 关闭预览：放弃本次出题，不入历史 */
  const closeTopicPreview = useCallback(() => {
    setTopicPreviewOpen(false)
    setTopicDraft(null)
    setTopicRevealDone(false)
  }, [])

  /** 生成范文：流式输出到预览 Dialog，可一键填入作文输入框 */
  const handleGenerateAnswer = useCallback(async () => {
    if (!topic.trim() || generatingAnswer) return
    setGeneratingAnswer(true)
    setAnswerDraft('')
    setAnswerOpen(true)
    try {
      await record(
        'ielts_write',
        `生成「${topic.trim().slice(0, 30)}」范文`,
        getAIProvider().generateModelAnswer(
          { type: topicType, topic: topic.trim() },
          { onToken: (_chunk, full) => setAnswerDraft(full) },
        ),
      )
    } catch {
      notify.error('范文生成失败，请重试')
      setAnswerOpen(false)
    } finally {
      setGeneratingAnswer(false)
    }
  }, [topic, topicType, generatingAnswer, record])

  /** 范文填入作文输入框：用户参考/改写后再批改，避免直接存历史 */
  const applyAnswer = () => {
    setContent(answerDraft.trim())
    setAnswerOpen(false)
    notify.success('范文已填入，可在此基础上修改')
  }

  const handleSubmit = useCallback(async () => {
    if (!topic.trim() || !content.trim() || correcting) return
    // 提交批改时收起范文预览，避免结果态往返后 Dialog 残留
    setAnswerOpen(false)
    setCorrecting(true)
    try {
      const ai = getAIProvider()
      const result = await record(
        'ielts_write',
        `题目：${topic}\n\n${content}`,
        ai.correctWriting({ topic: topic.trim(), content: content.trim() }),
      )
      const essay: WritingEssay = {
        id: uid('essay'),
        title: topic.trim().slice(0, 30),
        topic: topic.trim(),
        content: content.trim(),
        score: result.score,
        suggestions: result.suggestions,
        correctedContent: result.correctedContent,
        generalFeedback: result.generalFeedback,
        createdAt: new Date().toISOString(),
      }
      addEssay(essay)
      setActiveEssayId(essay.id)
      setShowResult(true)
      setTopic('')
      setContent('')
      notify.success('批改完成')
    } catch {
      notify.error('批改失败，请重试')
    } finally {
      setCorrecting(false)
    }
  }, [topic, content, correcting, addEssay, record])

  const openEssay = useCallback((id: string) => {
    setActiveEssayId(id)
    setShowResult(true)
  }, [])

  const closeResult = useCallback(() => {
    setActiveEssayId(null)
    setShowResult(false)
  }, [])

  const resultMode = Boolean(activeEssay && showResult)

  /* ═══ 历史列表（编辑态在右栏，结果态在底部通栏）═══ */
  const historyCard = (span: string, index: number) =>
    essays.length > 0 ? (
      <FeatureCard span={span} index={index} key="history">
        <CardHead
          title="批改历史"
          aside={<CountPill>{essays.length} 篇</CountPill>}
        />
        <RowList className="mt-3 max-h-[420px] overflow-y-auto">
          {essays.slice(0, 20).map((e) => {
            const tone = scoreTone(e.score.total)
            return (
              <div
                key={e.id}
                className={cn(
                  'group flex items-center gap-3 rounded-md px-2 py-2.5 transition-colors hover:bg-subtle',
                  activeEssayId === e.id && 'bg-subtle',
                )}
              >
                <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums', tone.pill)}>
                  {e.score.total > 0 ? e.score.total.toFixed(1) : '—'}
                </span>
                <button
                  onClick={() => openEssay(e.id)}
                  className="flex min-w-0 flex-1 flex-col items-start text-left"
                >
                  <span className="w-full truncate text-md font-medium text-ink-900">{e.title}</span>
                  <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
                    {e.createdAt.slice(0, 10)}
                  </span>
                </button>
                <button
                  onClick={() => {
                    deleteEssay(e.id)
                    if (activeEssayId === e.id) closeResult()
                  }}
                  className="shrink-0 rounded-sm p-1.5 text-ink-300 opacity-0 transition-colors hover:bg-red-soft hover:text-red focus-visible:opacity-100 group-hover:opacity-100"
                  title="删除"
                  aria-label={`删除 ${e.title}`}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            )
          })}
        </RowList>
      </FeatureCard>
    ) : null

  /* ═══ 编辑态 ═══ */
  if (!resultMode) {
    return (
      <>
        <FeatureCard span={cn('col-span-12', essays.length > 0 && 'xl:col-span-8')} index={0}>
          <CardHead
            title="写作批改"
            desc="AI 依据 IELTS 四项评分标准打分，并给出逐句修改建议"
          />

          <div className="mt-5">
            <FieldLabel htmlFor="write-topic">作文题目</FieldLabel>
            {/* 多行题目框：整题一次性完整显示，可拖动调节高度 */}
            <textarea
              id="write-topic"
              value={topic}
              onChange={(e) => setTopic(e.target.value)}
              rows={topicRows}
              placeholder={topicType === 'task1' ? '输入 Task 1 图表描述…' : '输入 IELTS 写作题目…'}
              className={cn(fieldClass(A), 'resize-y leading-relaxed')}
            />

            {/* 出题操作行：题型切换 + AI 随机出题（逐字预览确认后插入题目框） */}
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <SegmentedControl
                size="sm"
                value={topicType}
                onChange={setTopicType}
                options={[
                  { value: 'task1', label: 'Task 1 图表' },
                  { value: 'task2', label: 'Task 2 议论文' },
                ]}
              />
              <button
                type="button"
                onClick={handleRandomTopic}
                disabled={generatingTopic}
                className={cn(
                  'inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs font-medium transition-colors',
                  'border-line-strong/70 text-ink-500 hover:border-ai-500 hover:bg-ai-500 hover:text-white disabled:opacity-50',
                )}
              >
                <Sparkles size={12} className={cn(generatingTopic && 'animate-pulse')} />
                {generatingTopic ? '出题中…' : 'AI 随机出题'}
              </button>
            </div>
          </div>

          <div className="mt-4">
            <FieldLabel
              htmlFor="write-content"
              aside={
                <span
                  className={cn(
                    'rounded-full px-2 py-0.5 text-xs font-medium tabular-nums',
                    wordCount >= 250
                      ? 'bg-ok-soft text-ok'
                      : wordCount >= 150
                        ? 'bg-amber-soft text-amber'
                        : 'bg-subtle text-ink-400',
                  )}
                >
                  {wordCount} 词{wordCount < 150 ? ' · 建议 ≥ 150' : ''}
                </span>
              }
            >
              作文内容
            </FieldLabel>
            <textarea
              id="write-content"
              value={content}
              onChange={(e) => setContent(e.target.value)}
              rows={14}
              placeholder="在此输入你的作文…"
              className={fieldClass(A, 'resize-y leading-relaxed')}
            />
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-3">
            <AISparkleButton
              size="md"
              loading={correcting}
              disabled={!topic.trim() || !content.trim()}
              onClick={handleSubmit}
            >
              {correcting ? '批改中…' : 'AI 批改'}
            </AISparkleButton>
            <button
              type="button"
              onClick={handleGenerateAnswer}
              disabled={!topic.trim() || generatingAnswer}
              className={cn(
                'inline-flex h-9 items-center gap-1.5 rounded-sm border border-line-strong/70 px-3 text-md font-medium text-ink-600 transition-colors',
                'hover:border-ai-500 hover:bg-ai-500 hover:text-white disabled:cursor-not-allowed disabled:opacity-50',
              )}
            >
              <FileText size={14} />
              {generatingAnswer ? '生成中…' : 'AI 生成范文'}
            </button>
            <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              评分维度：TR · CC · LR · GRA
            </span>
          </div>

          {/* 出题历史：点击条目恢复题目；随机出题时自动避重 */}
          {writingTopics.length > 0 && (
            <details className="group mt-5 border-t border-line pt-3">
              <summary className="flex cursor-pointer list-none items-center justify-between text-sm font-medium text-ink-500 transition-colors hover:text-ink-700">
                <span className="flex items-center gap-1.5">
                  <History size={14} className="text-ink-400" />
                  出题历史
                  <span className="rounded-full bg-subtle px-1.5 py-0.5 text-xs text-ink-400">{writingTopics.length}</span>
                </span>
                <ChevronDown size={14} className="text-ink-400 transition-transform group-open:rotate-180" />
              </summary>
              <ul className="mt-2 space-y-1">
                {writingTopics.slice(0, 12).map((t) => (
                  <li key={`${t.createdAt}-${t.title}`}>
                    <button
                      type="button"
                      onClick={() => {
                        setTopic(t.description)
                        setTopicType(t.type)
                      }}
                      className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-subtle"
                    >
                      <span
                        className={cn(
                          'shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-medium',
                          t.type === 'task1' ? 'bg-blue-soft text-blue' : 'bg-amber-soft text-amber',
                        )}
                      >
                        {t.type === 'task1' ? 'T1' : 'T2'}
                      </span>
                      <span className="min-w-0 flex-1 truncate text-sm text-ink-700">{t.title}</span>
                      <span className="shrink-0 text-xs text-ink-300">{t.createdAt.slice(5, 10)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
        </FeatureCard>

        {historyCard('col-span-12 xl:col-span-4', 1)}

        {/* AI 出题预览 Dialog：题目逐字出现，完成后可点「插入」填进题目框 */}
        <Dialog open={topicPreviewOpen} onOpenChange={(o) => !o && closeTopicPreview()}>
          <DialogContent className="sm:max-w-[600px]">
            <DialogHeader>
              <DialogTitle className="flex items-center gap-2">
                <Sparkles size={15} className="text-ai-500" />
                AI 生成的题目
              </DialogTitle>
            </DialogHeader>
            {topicDraft && (
              <div className="rounded-md border border-line bg-subtle/50 p-4">
                <span
                  className={cn(
                    'inline-flex rounded-full px-2 py-0.5 text-xs font-medium',
                    topicDraft.type === 'task1' ? 'bg-blue-soft text-blue' : 'bg-amber-soft text-amber',
                  )}
                >
                  {topicDraft.type === 'task1' ? 'Task 1 图表描述' : 'Task 2 议论文'}
                </span>
                <h4 className="mt-2 text-lg font-semibold leading-6 text-ink-900">{topicDraft.title}</h4>
                <p className="mt-2 text-md leading-relaxed text-ink-700">
                  {/* key 按题目内容：换题时强制重挂载，逐字揭示进度归零 */}
                  <StreamingText
                    key={`${topicDraft.type}-${topicDraft.title}-${topicDraft.description}`}
                    text={topicDraft.description}
                    speed={40}
                    onDone={() => setTopicRevealDone(true)}
                  />
                </p>
              </div>
            )}
            <DialogFooter className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={closeTopicPreview}
                className="rounded-sm px-3 py-1.5 text-sm text-ink-500 transition-colors hover:bg-subtle"
              >
                取消
              </button>
              <AISparkleButton size="sm" disabled={!topicRevealDone} onClick={insertTopic}>
                插入题目
              </AISparkleButton>
            </DialogFooter>
          </DialogContent>
        </Dialog>

        {/* 范文预览 Dialog：流式显示，可一键填入作文输入框 */}
        <Dialog open={answerOpen} onOpenChange={setAnswerOpen}>
          <DialogContent className="sm:max-w-[640px]">
            <DialogHeader>
              <DialogTitle>AI 范文 · {topicType === 'task1' ? 'Task 1 图表描述' : 'Task 2 议论文'}</DialogTitle>
            </DialogHeader>
            <div className="max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-md bg-subtle p-4 text-md leading-relaxed text-ink-700">
              {answerDraft || '正在生成范文…'}
            </div>
            <DialogFooter className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setAnswerOpen(false)}
                className="rounded-sm px-3 py-1.5 text-sm text-ink-500 transition-colors hover:bg-subtle"
              >
                关闭
              </button>
              <AISparkleButton size="sm" disabled={generatingAnswer || !answerDraft.trim()} onClick={applyAnswer}>
                <FileText size={13} />
                填入输入框
              </AISparkleButton>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </>
    )
  }

  /* ═══ 结果态 ═══ */
  const essay = activeEssay!
  const tone = scoreTone(essay.score.total)

  return (
    <>
      {/* 总分环 */}
      <FeatureCard span="col-span-12 xl:col-span-4" index={0}>
        <CardHead
          title="总体得分"
          aside={
            <ActionButton accent={A} variant="ghost" size="sm" onClick={closeResult}>
              写新作文
            </ActionButton>
          }
        />
        <div className="mt-4 flex items-center gap-5">
          <ProgressRing value={essay.score.total / 9} size={96} strokeWidth={6} color={tone.stroke} delay={0.1}>
            <span className="text-[28px] font-bold leading-none text-ink-900 tabular-nums">
              {essay.score.total.toFixed(1)}
            </span>
            <span className="mt-0.5 text-xs text-ink-400">/ 9.0</span>
          </ProgressRing>
          <div className="min-w-0">
            <p className="truncate text-md font-medium text-ink-900">{essay.title}</p>
            <p className="mt-0.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              {essay.createdAt.slice(0, 10)}
            </p>
            <span
              className={cn('mt-2 inline-block rounded-full px-2 py-0.5 text-xs font-medium', tone.pill)}
            >
              {essay.score.total >= 7 ? '表现优秀' : essay.score.total >= 6 ? '基本达标' : '仍需提升'}
            </span>
            {essay.generalFeedback && (
              <p className="mt-2 line-clamp-2 text-sm leading-[18px] text-ink-500">{essay.generalFeedback}</p>
            )}
          </div>
        </div>
      </FeatureCard>

      {/* 四维度 */}
      <FeatureCard span="col-span-12 xl:col-span-8" index={1}>
        <CardHead title="各维度评分" aside={<CountPill tone={A}>4 项</CountPill>} />
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
          {DIMENSION_KEYS.map((key, i) => (
            <div key={key} className="rounded-md bg-subtle px-3.5 py-3">
              <div className="mb-2 flex items-baseline justify-between gap-2">
                <span className="truncate text-sm font-medium text-ink-700">{DIMENSION_LABELS[key]}</span>
                <span className="shrink-0 text-md font-bold text-ink-900 tabular-nums">
                  {essay.score[key].toFixed(1)}
                </span>
              </div>
              <div className="h-2 overflow-hidden rounded-full bg-line">
                <motion.div
                  className="h-full rounded-full"
                  style={{ background: ACCENT[A].stroke }}
                  initial={{ width: 0 }}
                  animate={{ width: `${(essay.score[key] / 9) * 100}%` }}
                  transition={{ duration: 0.7, ease: EASE, delay: 0.15 + i * 0.08 }}
                />
              </div>
            </div>
          ))}
        </div>
      </FeatureCard>

      {/* 总体反馈 */}
      {essay.generalFeedback && (
        <FeatureCard span="col-span-12" index={2} compact className="border-l-[3px] border-l-ai-400">
          <div className="flex gap-3">
            <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-sm bg-ai-50 text-ai-500">
              <Sparkles size={14} />
            </span>
            <div className="min-w-0">
              <h4 className="text-body font-semibold text-ink-900">总体点评</h4>
              <p className="mt-1 text-md leading-relaxed text-ink-700">{essay.generalFeedback}</p>
            </div>
          </div>
        </FeatureCard>
      )}

      {/* 逐句建议 */}
      {essay.suggestions.length > 0 && (
        <FeatureCard
          span={cn('col-span-12', essay.correctedContent && 'xl:col-span-7')}
          index={3}
        >
          <CardHead title="逐句建议" aside={<CountPill>{essay.suggestions.length} 条</CountPill>} />
          <div className="mt-4 space-y-2">
            {essay.suggestions.map((sug, i) => (
              <SuggestionCard key={i} suggestion={sug} index={i} />
            ))}
          </div>
        </FeatureCard>
      )}

      {/* AI 润色版本 */}
      {essay.correctedContent && (
        <FeatureCard
          span={cn('col-span-12', essay.suggestions.length > 0 && 'xl:col-span-5')}
          index={4}
        >
          <CardHead
            title="AI 润色版本"
            aside={
              <span className="flex h-7 w-7 items-center justify-center rounded-sm bg-ai-50 text-ai-500">
                <FileText size={14} />
              </span>
            }
          />
          <div className="mt-4 max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-md bg-subtle p-4 text-md leading-relaxed text-ink-700">
            {essay.correctedContent}
          </div>
        </FeatureCard>
      )}

      {/* 原文 */}
      <FeatureCard span="col-span-12" index={5}>
        <details className="group">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <History size={15} className="text-ink-400" />
              <h3 className="text-xl font-semibold leading-6 text-ink-900">查看原文</h3>
            </div>
            <ChevronDown size={16} className="text-ink-400 transition-transform group-open:rotate-180" />
          </summary>
          <div className="mt-4">
            <p className="mb-2 text-sm leading-[18px] tracking-[0.02em] text-ink-400">题目：{essay.topic}</p>
            <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md bg-subtle p-4 text-md leading-relaxed text-ink-700">
              {essay.content}
            </div>
          </div>
        </details>
      </FeatureCard>

      {historyCard('col-span-12', 6)}
    </>
  )
}

/* ═══ 单条建议 ═══ */
function SuggestionCard({ suggestion, index }: { suggestion: WritingSuggestion; index: number }) {
  const [open, setOpen] = useState(false)

  return (
    <motion.div
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: 0.1 + index * 0.04, duration: 0.25, ease: EASE }}
      className={cn('rounded-md border-l-[3px] p-3.5', SEVERITY_STYLES[suggestion.severity])}
    >
      <div className="mb-2 flex items-center gap-2">
        <span className="rounded-full bg-surface px-2 py-0.5 text-2xs font-semibold uppercase tracking-wide text-ink-500">
          {suggestion.category}
        </span>
        <span
          className={cn(
            'rounded-full px-2 py-0.5 text-2xs font-medium',
            suggestion.severity === 'critical'
              ? 'bg-red-soft text-red'
              : suggestion.severity === 'major'
                ? 'bg-amber-soft text-amber'
                : 'bg-subtle text-ink-500',
          )}
        >
          {SEVERITY_LABELS[suggestion.severity] ?? suggestion.severity}
        </span>
      </div>

      <p className="text-sm leading-relaxed text-ink-400 line-through">{suggestion.original}</p>
      <p className="mt-1.5 text-md font-medium leading-relaxed text-ink-900">{suggestion.suggestion}</p>

      <button
        type="button"
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        className="mt-2 flex items-center gap-1 text-xs text-ink-400 transition-colors hover:text-ink-700"
      >
        <ChevronDown size={11} className={cn('transition-transform', open && 'rotate-180')} />
        详细说明
      </button>

      <AnimatePresence initial={false}>
        {open && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.2, ease: EASE }}
            className="overflow-hidden"
          >
            <p className="mt-2 text-sm leading-relaxed text-ink-500">{suggestion.explanation}</p>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

/** 无历史且未批改时的占位（保留导出以便未来在 Hub 复用） */
export function WritingEmpty({ onStart }: { onStart: () => void }) {
  return (
    <EmptyState
      title="还没有批改记录"
      description="写一篇作文，让小鱼按 IELTS 四项标准给你打分"
      action={<ActionButton accent={A} onClick={onStart}>开始写作</ActionButton>}
    />
  )
}
