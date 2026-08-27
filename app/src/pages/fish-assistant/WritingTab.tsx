import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import { FileText, History, Sparkles, X } from 'lucide-react'
import type { ModelEssayAnalysisRecord, WritingEssay, WritingTopic, WritingTopicChart, WritingTopicType } from '@/types'
import { getAIProvider, isAbortError } from '@/ai'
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
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { ActionButton, CardHead, FieldLabel, FeatureCard, fieldClass } from './ui'
import EssayAnalysis from './EssayAnalysis'
import EssayHistoryList from './EssayHistoryList'
import ScoreTrendCard from './ScoreTrendCard'
import TopicHistoryPanel from './TopicHistoryPanel'
import TopicChart, { isRenderable as isChartRenderable } from './TopicChart'
import WritingResult from './WritingResult'

/** 本页强调色：写作批改属于 AI 能力，用紫藤色（与首页 AI 元素一致） */
const A = 'ai' as const

/** 各题型的建议词数下限：Task 1 图表描述 150，Task 2 议论文 250 */
const WORD_MIN: Record<WritingTopicType, number> = { task1: 150, task2: 250 }

/** 写作页内部层级（顶部返回键分级用）：编辑态 → 结果态 → 范文解析详情页 */
export type WritingMode = 'edit' | 'result' | 'analysis'

/** 写作批改暴露给父组件的方法（返回键分级用） */
export interface WritingTabHandle {
  /** 结果态 → 编辑态（题目与内容保留，旧记录保持选中） */
  backToEdit: () => void
  /** 范文解析详情页 → 返回上一级（父组件按来源恢复编辑态/结果态） */
  exitAnalysis: () => void
}

interface WritingTabProps {
  /** React 19：ref 作为普通 prop 传入，父组件经 useImperativeHandle 调用内部方法 */
  ref?: Ref<WritingTabHandle>
  /** 内部层级切换通知：父组件据此让顶部返回键返回「上一级」 */
  onModeChange?: (mode: WritingMode) => void
}

export default function WritingTab({ ref, onModeChange }: WritingTabProps) {
  const essays = useIELTSStore((s) => s.essays)
  const addEssay = useIELTSStore((s) => s.addEssay)
  const deleteEssay = useIELTSStore((s) => s.deleteEssay)
  const analysisRecords = useIELTSStore((s) => s.analysisRecords)
  const addAnalysisRecord = useIELTSStore((s) => s.addAnalysisRecord)
  const deleteAnalysisRecord = useIELTSStore((s) => s.deleteAnalysisRecord)
  const writingTopics = useIELTSStore((s) => s.writingTopics)
  const addWritingTopic = useIELTSStore((s) => s.addWritingTopic)
  const deleteWritingTopic = useIELTSStore((s) => s.deleteWritingTopic)
  const targetScore = useIELTSStore((s) => s.targetScore)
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
  // 已插入题目的 Task 1 配图：插入/历史选题后常驻显示在题目框下方，写作文时可随时对照（可手动收起）
  const [topicChart, setTopicChart] = useState<WritingTopicChart | null>(null)
  const [generatingAnswer, setGeneratingAnswer] = useState(false)
  const [answerDraft, setAnswerDraft] = useState('')
  const [answerOpen, setAnswerOpen] = useState(false)
  // 批改可中止：AbortController 挂到 correctWriting 的 signal 上
  const abortRef = useRef<AbortController | null>(null)
  // 删除二次确认：批改记录 / 出题历史 / 范文解析记录共用
  const [deleteTarget, setDeleteTarget] = useState<
    { kind: 'essay'; id: string } | { kind: 'topic'; key: string } | { kind: 'analysis'; id: string } | null
  >(null)
  // 出题历史下拉面板（题目栏右侧按钮触发）
  const [topicPanelOpen, setTopicPanelOpen] = useState(false)
  const topicPanelTriggerRef = useRef<HTMLButtonElement>(null)

  // 范文解析详情页（analysis 态）：recordId 为空 = 尚未生成完成；生成完成后落盘 analysisRecords
  const [analysisView, setAnalysisView] = useState<{ recordId: string | null; topic: string; essay: string } | null>(null)
  const [analysisGenerating, setAnalysisGenerating] = useState(false)
  const [analysisError, setAnalysisError] = useState(false)

  const activeEssay = essays.find((e) => e.id === activeEssayId) ?? null
  const wordCount = content.trim() ? content.trim().split(/\s+/).filter(Boolean).length : 0
  const wordMin = WORD_MIN[topicType]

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
    } catch (err) {
      // 透出真实失败原因（如 JSON 解析重试仍失败 / 网络错误），便于区分「没配置 AI」和「生成异常」
      const msg = err instanceof Error ? err.message.trim().slice(0, 80) : ''
      notify.error(msg ? `出题失败：${msg}` : '出题失败，请重试')
    } finally {
      setGeneratingTopic(false)
    }
  }, [generatingTopic, topicType, writingTopics, record])

  /** 预览确认：插入题目框 + 记入出题历史；Task 1 配图一并保留展示 */
  const insertTopic = useCallback(() => {
    if (!topicDraft) return
    setTopic(topicDraft.description)
    setTopicType(topicDraft.type)
    setTopicChart(topicDraft.type === 'task1' && topicDraft.chart ? topicDraft.chart : null)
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

  /* ═══ 范文解析（analysis 态）：Dialog 入口 → 详情页自动生成 → 落盘 analysisRecords ═══ */

  // 生成批次号：用户中途退出或重新发起解析时，丢弃过期批次的回填，避免串页
  const analysisRunIdRef = useRef(0)

  /** 调 AI 解析范文：成功落盘 analysisRecords 并回填 recordId（详情页从「解析中」切换为结果）；失败可重试 */
  const runAnalysis = useCallback(
    async (topic: string, essay: string) => {
      const runId = ++analysisRunIdRef.current
      setAnalysisGenerating(true)
      setAnalysisError(false)
      try {
        const items = await record(
          'ielts_write',
          `解析范文：${topic.slice(0, 30)}`,
          getAIProvider().analyzeModelEssay({ topic, essay }),
        )
        if (runId !== analysisRunIdRef.current) return // 已发起新一轮解析，丢弃过期结果
        if (items.length > 0) {
          const rec: ModelEssayAnalysisRecord = {
            id: uid('anl'),
            topic,
            modelEssay: essay,
            items,
            createdAt: new Date().toISOString(),
          }
          addAnalysisRecord(rec)
          // 用户已退出解析页（返回/删除）→ 只落盘，不把用户拉回详情页
          setAnalysisView((v) => (v ? { recordId: rec.id, topic, essay } : v))
        } else {
          setAnalysisError(true)
        }
      } catch {
        if (runId !== analysisRunIdRef.current) return
        setAnalysisError(true)
      } finally {
        if (runId === analysisRunIdRef.current) setAnalysisGenerating(false)
      }
    },
    [record, addAnalysisRecord],
  )

  /** 从生成范文 Dialog 进入解析详情页（recordId 为空，进入后立即开始生成） */
  const openAnalysisFromDraft = useCallback(() => {
    if (!answerDraft.trim()) return
    setAnswerOpen(false)
    setAnalysisView({ recordId: null, topic: topic.trim(), essay: answerDraft.trim() })
    void runAnalysis(topic.trim(), answerDraft.trim())
  }, [answerDraft, topic, runAnalysis])

  /** 从历史列表打开解析记录（recordId 已存在，直接展示） */
  const openAnalysis = useCallback(
    (id: string) => {
      const rec = analysisRecords.find((r) => r.id === id)
      if (!rec) return
      setAnalysisError(false)
      setAnalysisView({ recordId: id, topic: rec.topic, essay: rec.modelEssay })
    },
    [analysisRecords],
  )

  const exitAnalysis = useCallback(() => setAnalysisView(null), [])

  /** AI 批改：可中止（取消按钮 → abort），取消不弹错误 */
  const handleSubmit = useCallback(async () => {
    if (!topic.trim() || !content.trim() || correcting) return
    // 提交批改时收起范文预览，避免结果态往返后 Dialog 残留
    setAnswerOpen(false)
    setCorrecting(true)
    const controller = new AbortController()
    abortRef.current = controller
    try {
      const ai = getAIProvider()
      const result = await record(
        'ielts_write',
        `题目：${topic}\n\n${content}`,
        ai.correctWriting(
          { topic: topic.trim(), content: content.trim() },
          { signal: controller.signal },
        ),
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
        // AI 中文概要（批改同一次调用顺带生成）；旧记录无此字段时列表回退显示 title
        summary: result.summary || undefined,
        createdAt: new Date().toISOString(),
      }
      addEssay(essay)
      setActiveEssayId(essay.id)
      setShowResult(true)
      // 表单保留本次题目/内容：「修改再批」回填、误触返回都不丢
      notify.success('批改完成')
    } catch (err) {
      if (isAbortError(err)) {
        notify.info('已取消批改')
        return
      }
      notify.error('批改失败，请重试')
    } finally {
      abortRef.current = null
      setCorrecting(false)
    }
  }, [topic, content, correcting, addEssay, record])

  const cancelCorrecting = useCallback(() => abortRef.current?.abort(), [])

  const openEssay = useCallback((id: string) => {
    // 从解析详情页历史切到批改记录时退出 analysis 态（结果态展示）
    setAnalysisView(null)
    setActiveEssayId(id)
    setShowResult(true)
  }, [])

  const closeResult = useCallback(() => {
    setActiveEssayId(null)
    setShowResult(false)
  }, [])

  /** 修改再批：回填该篇题目+内容回编辑态，旧记录保持选中（提示正在改哪篇的前身） */
  const modifyEssay = useCallback(() => {
    if (!activeEssay) return
    setTopic(activeEssay.topic)
    setContent(activeEssay.content)
    setTopicChart(null) // 批改记录未存配图，回填时收起旧图避免图文不符
    setShowResult(false)
  }, [activeEssay])

  /** 写新作文：清空表单（与「修改再批」的唯一区别） */
  const startNew = useCallback(() => {
    setTopic('')
    setContent('')
    setTopicChart(null)
    setActiveEssayId(null)
    setShowResult(false)
  }, [])

  const confirmDelete = useCallback(() => {
    if (!deleteTarget) return
    if (deleteTarget.kind === 'essay') {
      deleteEssay(deleteTarget.id)
      if (activeEssayId === deleteTarget.id) closeResult()
      notify.success('已删除批改记录')
    } else if (deleteTarget.kind === 'analysis') {
      deleteAnalysisRecord(deleteTarget.id)
      if (analysisView?.recordId === deleteTarget.id) setAnalysisView(null)
      notify.success('已删除范文解析记录')
    } else {
      deleteWritingTopic(deleteTarget.key)
      notify.success('已删除出题记录')
    }
    setDeleteTarget(null)
  }, [deleteTarget, deleteEssay, deleteAnalysisRecord, deleteWritingTopic, activeEssayId, analysisView, closeResult])

  const resultMode = Boolean(activeEssay && showResult)
  /** Task 1 带配图的编辑态布局开关：题目(含图表)|作答 左右双栏 + 写作卡通栏、趋势/历史移至下方 */
  const chartMode = topicType === 'task1' && Boolean(topicChart && isChartRenderable(topicChart))

  /* ── 编辑态复用子块：两种布局（单列 / Task1 双栏）共用同一份交互元素 ── */

  /** 出题历史下拉触发器（题目标签右侧；无历史时不显示） */
  const topicHistoryAside =
    writingTopics.length > 0 ? (
      <div className="relative">
        <button
          ref={topicPanelTriggerRef}
          type="button"
          onClick={() => setTopicPanelOpen((o) => !o)}
          aria-expanded={topicPanelOpen}
          className={cn(
            'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors',
            topicPanelOpen
              ? 'border-ai-400 bg-ai-50 text-ai-600'
              : 'border-line-strong text-ink-500 hover:border-ai-400 hover:bg-subtle hover:text-ink-700',
          )}
        >
          <History size={12} className="text-ink-400" />
          出题历史
          <span className="rounded-full bg-subtle px-1.5 py-px text-2xs tabular-nums text-ink-500">
            {writingTopics.length}
          </span>
        </button>
        {topicPanelOpen && (
          <TopicHistoryPanel
            topics={writingTopics}
            triggerRef={topicPanelTriggerRef}
            onClose={() => setTopicPanelOpen(false)}
            onPick={(t) => {
              setTopic(t.description)
              setTopicType(t.type)
              // 历史记录带 Task 1 配图时一并恢复展示（旧记录无 chart 自动为空）
              setTopicChart(t.type === 'task1' && t.chart ? t.chart : null)
              setTopicPanelOpen(false)
            }}
            onDelete={(key) => setDeleteTarget({ kind: 'topic', key })}
          />
        )}
      </div>
    ) : undefined

  /** 出题操作行：题型切换 + AI 随机出题（逐字预览确认后插入题目框） */
  const topicActions = (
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
          'border-ai-400 text-ai-600 hover:border-ai-500 hover:bg-ai-500 hover:text-white disabled:opacity-50',
        )}
      >
        <Sparkles size={12} className={cn(generatingTopic && 'animate-pulse')} />
        {generatingTopic ? '出题中…' : 'AI 随机出题'}
      </button>
    </div>
  )

  /** 词数徽标（作文内容标签右侧） */
  const wordCountBadge = (
    <span
      className={cn(
        'rounded-full px-2 py-0.5 text-xs font-medium tabular-nums',
        wordCount >= wordMin ? 'bg-ok-soft text-ok' : 'bg-red-soft text-red',
      )}
    >
      {wordCount} 词{wordCount < wordMin ? ` · 建议 ≥ ${wordMin}` : ''}
    </span>
  )

  /** 批改主操作行：AI 批改 / 取消 / AI 范文 / 评分维度 */
  const essayActions = (
    <div className="flex flex-wrap items-center gap-3">
      <AISparkleButton
        size="md"
        loading={correcting}
        disabled={!topic.trim() || !content.trim()}
        onClick={handleSubmit}
      >
        {correcting ? '批改中…' : 'AI 批改'}
      </AISparkleButton>
      {correcting && (
        <button
          type="button"
          onClick={cancelCorrecting}
          className="inline-flex h-9 items-center gap-1.5 rounded-sm border border-line-strong px-3 text-md font-medium text-ink-600 transition-colors hover:border-red hover:bg-red-soft hover:text-red"
        >
          取消批改
        </button>
      )}
      <button
        type="button"
        onClick={handleGenerateAnswer}
        disabled={!topic.trim() || generatingAnswer}
        className={cn(
          'inline-flex h-9 items-center gap-1.5 rounded-sm border border-ai-400 px-3 text-md font-medium text-ai-600 transition-colors',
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
  )

  /* ═══ 返回键分级 ═══
   * 顶部返回键由父组件接管：结果态 → backToEdit（回编辑态），编辑态 → 回雅思中心。
   * 模式变化经 onModeChange 通知父组件切换返回键行为。 */
  useImperativeHandle(
    ref,
    () => ({
      backToEdit: () => setShowResult(false),
      exitAnalysis: () => setAnalysisView(null),
    }),
    [],
  )
  useEffect(() => {
    const mode: WritingMode = analysisView ? 'analysis' : resultMode ? 'result' : 'edit'
    onModeChange?.(mode)
  }, [analysisView, resultMode, onModeChange])

  /* ═══ 三个弹窗：出题预览（可跳过动画）/ 范文预览 / 删除确认（编辑态与结果态共用） ═══ */
  /* Task 1 配图：仅当 chart 结构合法时才留出右栏图位（旧历史记录 / 解析失败自动退回单栏题干） */
  const draftChart =
    topicDraft?.type === 'task1' && topicDraft.chart && isChartRenderable(topicDraft.chart) ? topicDraft.chart : null
  const dialogs = (
    <>
      {/* AI 出题预览 Dialog：题目逐字出现（Task 1 题干旁同步渲染图表示意），完成后可点「插入」填进题目框 */}
      <Dialog open={topicPreviewOpen} onOpenChange={(o) => !o && closeTopicPreview()}>
        <DialogContent className={draftChart ? 'sm:max-w-[880px]' : 'sm:max-w-[600px]'}>
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles size={15} className="text-ai-500" />
              AI 生成的题目
            </DialogTitle>
          </DialogHeader>
          {topicDraft && (
            /* Task 1 带配图时双栏：左题干右图表；Task 2 / 无图单栏 */
            <div className={draftChart ? 'grid gap-4 md:grid-cols-[1fr_360px]' : undefined}>
              {/* 题干列 */}
              <div className="rounded-md border border-line bg-subtle p-4">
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
                  {/* key 按题目内容：换题时强制重挂载，逐字揭示进度归零；速度 140 字/秒，避免长题干等待过久 */}
                  <StreamingText
                    key={`${topicDraft.type}-${topicDraft.title}-${topicDraft.description}`}
                    text={topicDraft.description}
                    speed={140}
                    onDone={() => setTopicRevealDone(true)}
                  />
                </p>
              </div>
              {/* 图表列：撑满行高（移动端堆叠时以 min-h 保底），TopicChart 内部 flex 自适应 */}
              {draftChart && (
                <div className="h-full min-h-[300px]">
                  <TopicChart chart={draftChart} />
                </div>
              )}
            </div>
          )}
          <DialogFooter className="flex items-center justify-end gap-2">
            {!topicRevealDone && (
              <button
                type="button"
                onClick={() => setTopicRevealDone(true)}
                className="rounded-sm px-3 py-1.5 text-sm text-ink-500 transition-colors hover:bg-subtle"
              >
                跳过动画
              </button>
            )}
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
            <AISparkleButton size="sm" disabled={generatingAnswer || !answerDraft.trim()} onClick={openAnalysisFromDraft}>
              <Sparkles size={13} />
              解析范文
            </AISparkleButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除二次确认（批改记录 / 范文解析 / 出题历史） */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent className="rounded-xl bg-surface">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-ink-900">
              {deleteTarget?.kind === 'essay'
                ? '删除这篇批改记录？'
                : deleteTarget?.kind === 'analysis'
                  ? '删除这条范文解析记录？'
                  : '删除这道出题记录？'}
            </AlertDialogTitle>
            <AlertDialogDescription>删除后不可恢复。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-sm">取消</AlertDialogCancel>
            <AlertDialogAction className="rounded-sm bg-red text-white hover:bg-red" onClick={confirmDelete}>
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )

  /* ═══ 编辑态：表单卡（8col）+ 右栏（分数趋势 + 批改历史） ═══
     注意：解析详情页优先级高于编辑态，须先排除 analysisView，否则下方分支成为死代码 */
  if (!resultMode && !analysisView) {
    return (
      <>
        <FeatureCard span={cn('col-span-12', !chartMode && essays.length > 0 && 'xl:col-span-8')} index={0}>
          <CardHead
            title="写作批改"
            desc="AI 依据 IELTS 四项评分标准打分，并给出逐句修改建议"
          />

          {chartMode ? (
            /* Task 1 带配图：左「题目+图表」右「作答」等高双栏；grid 拉伸使两列底边对齐 */
            <div className="mt-5 grid items-stretch gap-x-6 gap-y-4 lg:grid-cols-2">
              {/* 左：题目列（题干 + 出题操作 + 配图撑满剩余高度） */}
              <div className="flex min-h-0 flex-col">
                <FieldLabel htmlFor="write-topic" aside={topicHistoryAside}>
                  作文题目
                </FieldLabel>
                {/* 多行题目框：整题一次性完整显示，可拖动调节高度 */}
                <textarea
                  id="write-topic"
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  rows={topicRows}
                  placeholder="输入 Task 1 图表描述…"
                  className={cn(fieldClass(A), 'resize-y leading-relaxed')}
                />
                {topicActions}
                {/* 配图撑满本列剩余高度，与右侧作答区底边对齐（右上 × 可收起） */}
                {topicChart && (
                  <div className="relative mt-3 min-h-[260px] flex-1">
                    <button
                      type="button"
                      onClick={() => setTopicChart(null)}
                      aria-label="收起图表"
                      className="absolute right-2 top-2 z-10 rounded-full border border-line bg-surface p-1 text-ink-400 transition-colors hover:bg-subtle hover:text-ink-700"
                    >
                      <X size={13} />
                    </button>
                    <TopicChart chart={topicChart} />
                  </div>
                )}
              </div>
              {/* 右：作答列（作答框 flex-1 吃满列高，操作行钉在底部） */}
              <div className="flex min-h-0 flex-col">
                <FieldLabel htmlFor="write-content" aside={wordCountBadge}>
                  作文内容
                </FieldLabel>
                <textarea
                  id="write-content"
                  value={content}
                  onChange={(e) => setContent(e.target.value)}
                  rows={14}
                  placeholder="在此输入你的作文…"
                  className={fieldClass(A, 'min-h-[280px] flex-1 resize-y leading-relaxed')}
                />
                <div className="mt-auto pt-4">{essayActions}</div>
              </div>
            </div>
          ) : (
            <>
              {/* 单列布局：Task 2 或无配图时维持原样 */}
              <div className="mt-5">
                <FieldLabel htmlFor="write-topic" aside={topicHistoryAside}>
                  作文题目
                </FieldLabel>
                {/* 多行题目框：整题一次性完整显示，可拖动调节高度 */}
                <textarea
                  id="write-topic"
                  value={topic}
                  onChange={(e) => setTopic(e.target.value)}
                  rows={topicRows}
                  placeholder={topicType === 'task1' ? '输入 Task 1 图表描述…' : '输入 IELTS 写作题目…'}
                  className={cn(fieldClass(A), 'resize-y leading-relaxed')}
                />
                {topicActions}
              </div>

              <div className="mt-4">
                <FieldLabel htmlFor="write-content" aside={wordCountBadge}>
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

              <div className="mt-4">{essayActions}</div>
            </>
          )}

        </FeatureCard>

        {/* 趋势 + 历史：
            · 默认（单列布局）：右竖栏与左表单卡等高对齐，仅有解析记录（无批改记录）时也渲染
            · Task 1 带配图：写作卡通栏在上，两卡移到其下方并排 */}
        {(essays.length > 0 || analysisRecords.length > 0) &&
          (chartMode ? (
            <div className="col-span-12 grid items-start gap-6 lg:grid-cols-2">
              {essays.length > 0 && (
                <ScoreTrendCard
                  span="w-full"
                  index={1}
                  essays={essays}
                  targetScore={targetScore}
                  onPick={openEssay}
                />
              )}
              <EssayHistoryList
                span="w-full"
                index={2}
                essays={essays}
                activeId={activeEssayId}
                onOpen={openEssay}
                onDelete={(id) => setDeleteTarget({ kind: 'essay', id })}
                analyses={analysisRecords}
                activeAnalysisId={null}
                onOpenAnalysis={openAnalysis}
                onDeleteAnalysis={(id) => setDeleteTarget({ kind: 'analysis', id })}
              />
            </div>
          ) : (
            <div className="col-span-12 flex min-h-0 flex-col gap-6 xl:col-span-4">
              {essays.length > 0 && (
                <ScoreTrendCard
                  span="w-full"
                  index={1}
                  essays={essays}
                  targetScore={targetScore}
                  onPick={openEssay}
                />
              )}
              <EssayHistoryList
                span="flex-1 min-h-0"
                index={2}
                fill
                essays={essays}
                activeId={activeEssayId}
                onOpen={openEssay}
                onDelete={(id) => setDeleteTarget({ kind: 'essay', id })}
                analyses={analysisRecords}
                activeAnalysisId={null}
                onOpenAnalysis={openAnalysis}
                onDeleteAnalysis={(id) => setDeleteTarget({ kind: 'analysis', id })}
              />
            </div>
          ))}

        {dialogs}
      </>
    )
  }

  /* ═══ 范文解析详情页（analysis 态）：从生成范文 Dialog / 历史列表进入 ═══ */
  if (analysisView) {
    return (
      <>
        <EssayAnalysis
          record={
            analysisView.recordId
              ? (analysisRecords.find((r) => r.id === analysisView.recordId) ?? null)
              : null
          }
          draft={{ topic: analysisView.topic, essay: analysisView.essay }}
          generating={analysisGenerating}
          error={analysisError}
          onRetry={() => void runAnalysis(analysisView.topic, analysisView.essay)}
          onExit={exitAnalysis}
          essays={essays}
          essaysActiveId={activeEssayId}
          onOpenEssay={openEssay}
          onDeleteEssay={(id) => setDeleteTarget({ kind: 'essay', id })}
          analyses={analysisRecords}
          activeAnalysisId={analysisView.recordId}
          onOpenAnalysis={openAnalysis}
          onDeleteAnalysis={(id) => setDeleteTarget({ kind: 'analysis', id })}
        />
        {dialogs}
      </>
    )
  }

  /* ═══ 结果态 ═══ */
  return (
    <>
      <WritingResult
        essay={activeEssay!}
        essays={essays}
        onStartNew={startNew}
        onModify={modifyEssay}
        onOpenEssay={openEssay}
        onDeleteEssay={(id) => setDeleteTarget({ kind: 'essay', id })}
        analyses={analysisRecords}
        activeAnalysisId={null}
        onOpenAnalysis={openAnalysis}
        onDeleteAnalysis={(id) => setDeleteTarget({ kind: 'analysis', id })}
      />
      {dialogs}
    </>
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
