import { forwardRef, useCallback, useImperativeHandle, useState } from 'react'
import { motion } from 'framer-motion'
import { Loader2, Mic, Shuffle, Sparkles, Trash2 } from 'lucide-react'
import type { SpeakingPart, SpeakingQuestion, SpeakingRecord, SpeakingDraft } from '@/types'
import { getAIProvider } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useSpeakingStore } from '@/store/useSpeakingStore'
import { uid } from '@/lib/utils'
import { notify } from '@/lib/toast'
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
import SegmentedControl from '@/components/shared/SegmentedControl'
import { ActionButton, CardHead, CountPill, EASE, FeatureCard } from './ui'
import SpeakingPractice from './SpeakingPractice'
import SpeakingChat from './SpeakingChat'
import SpeakingResult from './SpeakingResult'
import { PART_DESCS, PART_LABELS, SPEAKING_BANK, randomSpeakingGroup, sampleSpeakingGroup } from './speaking'

export type SpeakingTabMode = 'home' | 'practice' | 'result'

export interface SpeakingTabHandle {
  /** FeatureShell 返回键：练习中 → 草稿确认；结果页 → 选题首页 */
  backToHome: () => void
}

interface SpeakingTabProps {
  onModeChange: (mode: SpeakingTabMode) => void
}

const A = 'ok' as const
/** 历史列表每页条数 */
const PAGE_SIZE = 20

/** 同步草稿到 store（getState 直写，不触发订阅重渲染；打字即存，杀掉应用也不丢） */
function syncDraft(qs: SpeakingQuestion[], curIndex: number, answers: Record<string, string>, startedAt: string) {
  const answered = qs.slice(0, curIndex + 1).map((q) => ({
    questionId: q.id,
    part: q.part,
    topic: q.topic,
    question: q.question,
    prompts: q.prompts,
    answer: answers[q.id] ?? '',
  }))
  useSpeakingStore.getState().setDraft({
    part: qs[0]?.part ?? 'part1',
    topic: qs[0]?.topic ?? '',
    answered,
    remaining: qs.slice(curIndex + 1),
    startedAt,
  })
}

const SpeakingTab = forwardRef<SpeakingTabHandle, SpeakingTabProps>(function SpeakingTab({ onModeChange }, ref) {
  const records = useSpeakingStore((s) => s.records)
  const deleteRecord = useSpeakingStore((s) => s.deleteRecord)
  const clearRecords = useSpeakingStore((s) => s.clearRecords)
  const draft = useSpeakingStore((s) => s.draft)
  const topicHistory = useSpeakingStore((s) => s.topicHistory)
  const addTopicHistory = useSpeakingStore((s) => s.addTopicHistory)
  const { record: recordInteraction } = useRecordInteraction()

  const [mode, setMode] = useState<SpeakingTabMode>('home')
  const [part, setPart] = useState<SpeakingPart>('part1')
  const [group, setGroup] = useState<SpeakingQuestion[]>([])
  const [answers, setAnswers] = useState<Record<string, string>>({})
  const [index, setIndex] = useState(0)
  const [startedAt, setStartedAt] = useState('')
  const [viewRecordId, setViewRecordId] = useState<string | null>(null)

  const [submitting, setSubmitting] = useState(false)
  const [loadingTopic, setLoadingTopic] = useState(false)
  /** 草稿存在时点击新练习：暂存目标题组，确认覆盖后再开始 */
  const [pendingGroup, setPendingGroup] = useState<SpeakingQuestion[] | null>(null)
  /** 练习中退出确认（有已答内容时） */
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false)
  /** 历史列表删除目标 */
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false)
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  /** 草稿恢复：传给 SpeakingChat 的初始消息和起始索引 */
  const [draftInitMsgs, setDraftInitMsgs] = useState<Array<{ id: string; role: 'assistant' | 'user'; content: string; questionId?: string }> | null>(null)
  const [draftStartIdx, setDraftStartIdx] = useState(0)

  const viewRecord = viewRecordId ? (records.find((r) => r.id === viewRecordId) ?? null) : null

  const changeMode = useCallback((m: SpeakingTabMode) => {
    setMode(m)
    onModeChange(m)
  }, [onModeChange])

  /* ── 练习流程 ── */

  const beginPractice = useCallback((qs: SpeakingQuestion[]) => {
    if (qs.length === 0) return
    const at = new Date().toISOString()
    setPart(qs[0].part)
    setGroup(qs)
    setAnswers({})
    setIndex(0)
    setStartedAt(at)
    setViewRecordId(null)
    setDraftInitMsgs(null)
    setDraftStartIdx(0)
    syncDraft(qs, 0, {}, at)
    changeMode('practice')
  }, [changeMode])

  /** 开始新练习：存在未完成草稿时先确认（覆盖即丢弃旧草稿） */
  const requestStart = useCallback((qs: SpeakingQuestion[]) => {
    if (qs.length === 0) return
    if (useSpeakingStore.getState().draft) setPendingGroup(qs)
    else beginPractice(qs)
  }, [beginPractice])

  const handleAnswerChange = useCallback((questionId: string, text: string) => {
    setAnswers((prev) => {
      const next = { ...prev, [questionId]: text }
      // 打字即存草稿：当前题含部分内容也在草稿中，应用被杀后重进可接着答
      syncDraft(group, index, next, startedAt)
      return next
    })
  }, [group, index, startedAt])

  const handleNext = useCallback(() => {
    const next = index + 1
    setIndex(next)
    syncDraft(group, next, answers, startedAt)
  }, [group, index, answers, startedAt])

  const handleSubmit = useCallback(async (early = false, externalAnswers?: Record<string, string>) => {
    // 优先用 externalAnswers（聊天模式传入），否则用组件 state
    const ans = (externalAnswers && Object.keys(externalAnswers).length > 0) ? externalAnswers : answers
    const answeredQs = group.filter((q) => (ans[q.id] ?? '').trim())
    if (early && answeredQs.length === 0) {
      notify.error('还没有作答内容')
      return
    }
    const submitQs = early ? answeredQs : group
    setSubmitting(true)
    try {
      const result = await recordInteraction(
        'ielts_speak',
        `${PART_LABELS[submitQs[0].part]} · ${submitQs[0].topic}`,
        getAIProvider().gradeSpeaking({
          part: submitQs[0].part,
          topic: submitQs[0].topic,
          items: submitQs.map((q) => ({
            question: q.question,
            prompts: q.prompts,
            answer: (ans[q.id] ?? '').trim(),
          })),
        }),
      )
      const now = new Date().toISOString()
      const rec: SpeakingRecord = {
        id: uid('sr'),
        part: submitQs[0].part,
        topic: submitQs[0].topic,
        items: submitQs.map((q, i) => ({
          questionId: q.id,
          part: q.part,
          topic: q.topic,
          question: q.question,
          prompts: q.prompts,
          answer: (ans[q.id] ?? '').trim(),
          feedbacks: [{ ...result.items[i], updatedAt: now }],
        })),
        overall: result.overall ?? '',
        bandHint: result.bandHint ?? '',
        criteria: result.criteria ?? [],
        createdAt: now,
      }
      useSpeakingStore.getState().addRecord(rec)
      useSpeakingStore.getState().setDraft(null)
      setViewRecordId(rec.id)
      changeMode('result')
      notify.success('评分完成，看看如何优化表达 ✦')
    } catch (err) {
      notify.error(err instanceof Error ? err.message : '评分失败，请稍后重试')
    } finally {
      setSubmitting(false)
    }
  }, [group, answers, recordInteraction, changeMode])

  /* ── 返回与草稿 ── */

  const goHome = useCallback(() => {
    setViewRecordId(null)
    changeMode('home')
  }, [changeMode])

  const handleBackFromPractice = useCallback(() => {
    if (Object.values(answers).some((a) => a.trim())) setExitConfirmOpen(true)
    else {
      useSpeakingStore.getState().setDraft(null)
      goHome()
    }
  }, [answers, goHome])

  useImperativeHandle(ref, () => ({
    backToHome: () => {
      if (mode === 'practice') handleBackFromPractice()
      else if (mode === 'result') goHome()
    },
  }))

  const resumeDraft = useCallback((d: SpeakingDraft) => {
    const answeredQs = d.answered.map((a) => ({
      id: a.questionId,
      part: a.part,
      topic: a.topic,
      question: a.question,
      prompts: a.prompts,
    }))
    const qs = [...answeredQs, ...d.remaining]
    // 重建聊天消息历史：已答的题 = assistant提问 + user回答
    const initMsgs: Array<{ id: string; role: 'assistant' | 'user'; content: string; questionId?: string }> = []
    d.answered.forEach((a, i) => {
      initMsgs.push({ id: `q-${i}`, role: 'assistant', content: a.question, questionId: a.questionId })
      if (a.answer) initMsgs.push({ id: `a-${i}`, role: 'user', content: a.answer })
    })
    // 如果还有剩余题目，显示下一题
    const nextIdx = d.answered.length
    if (nextIdx < qs.length) {
      const nextQ = qs[nextIdx]
      initMsgs.push({ id: `q-${nextIdx}`, role: 'assistant', content: nextQ.question, questionId: nextQ.id })
    }
    setPart(d.part)
    setGroup(qs)
    setAnswers(Object.fromEntries(d.answered.map((a) => [a.questionId, a.answer])))
    setIndex(nextIdx)
    setStartedAt(d.startedAt)
    setDraftInitMsgs(initMsgs)
    setDraftStartIdx(nextIdx)
    setViewRecordId(null)
    changeMode('practice')
  }, [changeMode])

  /* ── 出题 / 历史 ── */

  const handleAITopic = useCallback(async () => {
    if (loadingTopic) return
    setLoadingTopic(true)
    try {
      const t = await recordInteraction(
        'ielts_speak',
        `AI 出题 ${PART_LABELS[part]}`,
        getAIProvider().generateSpeakingTopic({ part, exclude: topicHistory }),
      )
      addTopicHistory(t.question)
      requestStart([{ id: uid('sq'), part: t.part, topic: t.topic, question: t.question, prompts: t.prompts }])
    } catch {
      notify.error('出题失败，请稍后重试')
    } finally {
      setLoadingTopic(false)
    }
  }, [part, loadingTopic, topicHistory, addTopicHistory, recordInteraction, requestStart])

  const openRecord = useCallback((id: string) => {
    setViewRecordId(id)
    changeMode('result')
  }, [changeMode])

  const handlePracticeAgain = useCallback(() => {
    const rec = records.find((r) => r.id === viewRecordId)
    if (!rec) return
    requestStart(rec.items.map((it) => ({
      id: uid('sq'),
      part: it.part,
      topic: it.topic,
      question: it.question,
      prompts: it.prompts,
    })))
  }, [records, viewRecordId, requestStart])

  /* ── 视图 ── */

  if (mode === 'practice') {
    // Part 1：对话式聊天界面
    if (part === 'part1') {
      return (
        <>
          <SpeakingChat
            group={group}
            submitting={submitting}
            initialMessages={draftInitMsgs ?? undefined}
            startIndex={draftStartIdx}
            onAnswerChange={(chatAnswers) => {
              // 聊天模式：答案变化时同步草稿
              // 找到最后一个已回答的题目在 group 中的索引
              const answeredIds = Object.keys(chatAnswers).filter((k) => chatAnswers[k]?.trim())
              const lastIdx = answeredIds.length > 0
                ? Math.max(...answeredIds.map((id) => group.findIndex((q) => q.id === id)).filter((i) => i >= 0))
                : 0
              syncDraft(group, lastIdx, chatAnswers, startedAt)
            }}
            onSubmit={(chatAnswers) => {
              // 将聊天答案转为 grading 格式，用全部 8 题提交
              setAnswers(chatAnswers)
              // 延迟一帧让 setAnswers 生效后再提交
              setTimeout(() => handleSubmit(false, chatAnswers), 0)
            }}
            onExit={goHome}
          />
          <AlertDialog open={exitConfirmOpen} onOpenChange={setExitConfirmOpen}>
            <AlertDialogContent className="rounded-xl bg-surface">
              <AlertDialogHeader>
                <AlertDialogTitle className="text-ink-900">练习尚未完成</AlertDialogTitle>
                <AlertDialogDescription>
                  退出后已答内容会自动保存为草稿，下次进入可继续。
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogCancel className="rounded-sm">继续练习</AlertDialogCancel>
                <AlertDialogAction className="rounded-sm bg-ok text-white hover:bg-ok" onClick={goHome}>
                  保存并退出
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </>
      )
    }
    // Part 2/3：卡片翻页界面
    return (
      <>
        <SpeakingPractice
          group={group}
          index={index}
          answers={answers}
          submitting={submitting}
          onAnswerChange={handleAnswerChange}
          onNext={handleNext}
          onSubmit={() => handleSubmit(false)}
          onEarlySubmit={() => handleSubmit(true)}
        />
        {/* 练习中退出确认：退出后已答内容自动存草稿 */}
        <AlertDialog open={exitConfirmOpen} onOpenChange={setExitConfirmOpen}>
          <AlertDialogContent className="rounded-xl bg-surface">
            <AlertDialogHeader>
              <AlertDialogTitle className="text-ink-900">练习尚未完成</AlertDialogTitle>
              <AlertDialogDescription>
                退出后已答内容会自动保存为草稿，下次进入可继续。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel className="rounded-sm">继续练习</AlertDialogCancel>
              <AlertDialogAction className="rounded-sm bg-ok text-white hover:bg-ok" onClick={goHome}>
                保存并退出
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </>
    )
  }

  if (mode === 'result' && viewRecord) {
    return (
      <SpeakingResult
        record={viewRecord}
        totalRecords={records.length}
        onBackHome={goHome}
        onPracticeAgain={handlePracticeAgain}
      />
    )
  }

  /* ── 选题首页 ── */
  const practicedCount = (topic: string) => records.filter((r) => r.topic === topic).length
  const topics = SPEAKING_BANK[part]
  const recordsShown = records.slice(0, visibleCount)

  return (
    <>
      {/* 未完成草稿提示条 */}
      {draft && (
        <motion.div
          initial={{ y: 10, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.28, ease: EASE }}
          className="col-span-12 flex items-center justify-between gap-3 rounded-xl border border-ok-soft bg-ok-soft px-5 py-3.5 shadow-card"
        >
          <p className="flex min-w-0 items-center gap-2.5 text-body text-ink-700">
            <Mic size={16} className="shrink-0 text-ok" />
            <span className="truncate">
              上次练习未完成：{PART_LABELS[draft.part]} · {draft.topic}（已答 {draft.answered.length} 题）
            </span>
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <ActionButton size="sm" accent={A} onClick={() => resumeDraft(draft)}>继续</ActionButton>
            <ActionButton
              size="sm"
              variant="ghost"
              onClick={() => { useSpeakingStore.getState().setDraft(null); notify.info('已丢弃草稿') }}
            >
              丢弃
            </ActionButton>
          </div>
        </motion.div>
      )}

      {/* 选题 */}
      <FeatureCard span="col-span-12" index={0}>
        <CardHead
          title="口语练习"
          desc={PART_DESCS[part]}
          aside={
            <ActionButton size="sm" variant="soft" accent={A} icon={<Shuffle size={14} />} onClick={() => requestStart(randomSpeakingGroup(part))}>
              随机一组
            </ActionButton>
          }
        />
        <div className="mt-4">
          <SegmentedControl
            size="sm"
            value={part}
            onChange={(v) => { setPart(v); setVisibleCount(PAGE_SIZE) }}
            options={[
              { value: 'part1', label: 'Part 1' },
              { value: 'part2', label: 'Part 2' },
              { value: 'part3', label: 'Part 3' },
            ]}
          />
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2.5 xl:grid-cols-4">
          {topics.map((t, i) => {
            const practiced = practicedCount(t.topic)
            return (
              <motion.button
                key={t.topic}
                type="button"
                initial={{ y: 10, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                transition={{ delay: i * 0.04, duration: 0.26, ease: EASE }}
                whileHover={{ y: -2 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => requestStart(sampleSpeakingGroup(part, t.topic))}
                className="group relative flex flex-col items-start gap-1 rounded-lg border border-line bg-surface p-3.5 text-left shadow-card transition-shadow duration-200 hover:border-ok-400 hover:shadow-hover"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate text-md font-semibold text-ink-800">{t.topic}</span>
                  {practiced > 0 && (
                    <span className="shrink-0 rounded-full bg-ok-soft px-1.5 py-0.5 text-2xs font-medium text-ok">
                      已练 {practiced}
                    </span>
                  )}
                </div>
                <span className="text-xs leading-4 text-ink-400">
                  {part === 'part2'
                    ? `${t.cards?.length ?? 0} 张话题卡 · 随机抽 1 张`
                    : `${t.questions?.length ?? 0} 道题 · 随机抽一组`}
                </span>
              </motion.button>
            )
          })}

          {/* AI 出题 */}
          <motion.button
            type="button"
            initial={{ y: 10, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            transition={{ delay: topics.length * 0.04, duration: 0.26, ease: EASE }}
            whileTap={{ scale: 0.98 }}
            onClick={handleAITopic}
            disabled={loadingTopic}
            className="flex flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong bg-subtle p-3.5 text-center transition-colors hover:border-ok-400 disabled:opacity-50"
          >
            {loadingTopic ? (
              <Loader2 size={18} className="animate-spin text-ok" />
            ) : (
              <Sparkles size={18} className="text-ok" />
            )}
            <span className="text-body font-medium text-ink-600">AI 新题</span>
            <span className="text-2xs text-ink-400">让 AI 出一道新题</span>
          </motion.button>
        </div>
      </FeatureCard>

      {/* 练习历史 */}
      <FeatureCard span="col-span-12" index={1}>
        <CardHead
          title="练习历史"
          aside={
            <>
              <CountPill tone={A}>{records.length} 次</CountPill>
              {records.length > 0 && (
                <button
                  type="button"
                  onClick={() => setClearConfirmOpen(true)}
                  className="text-sm font-medium text-ink-400 transition-colors hover:text-red"
                >
                  清空
                </button>
              )}
            </>
          }
        />
        {records.length === 0 ? (
          <p className="mt-4 py-6 text-center text-body text-ink-400">
            还没有练习记录，选个话题开始第一次练习吧
          </p>
        ) : (
          <>
            <div className="mt-3 grid max-h-[420px] grid-cols-1 gap-2.5 overflow-y-auto sm:grid-cols-2">
              {recordsShown.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => openRecord(r.id)}
                  className="group relative flex flex-col gap-2 rounded-lg border border-line bg-subtle p-3 text-left transition-colors hover:border-ok-400 hover:bg-surface"
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="shrink-0 rounded-full bg-ok-soft px-2 py-0.5 text-xs font-medium text-ok">
                      {PART_LABELS[r.part]}
                    </span>
                    <span className="text-xs text-ink-400">{r.createdAt.slice(0, 10)} · {r.items.length} 题</span>
                  </div>
                  <span className="w-full truncate text-md font-medium text-ink-900 transition-colors group-hover:text-ok">
                    {r.topic}
                  </span>
                  {/* 综合分 + 四维子分 */}
                  {r.bandHint && (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="rounded-full bg-ok-soft px-2 py-0.5 text-xs font-semibold text-ok">综合 {r.bandHint}</span>
                      {r.criteria?.map((c) => (
                        <span key={c.name} className="rounded-full border border-line px-1.5 py-0.5 text-xs text-ink-500">
                          {c.name.slice(0, 4)} {c.score.toFixed(1)}
                        </span>
                      ))}
                    </div>
                  )}
                  <span
                    role="button"
                    tabIndex={-1}
                    onClick={(e) => { e.stopPropagation(); setDeleteTarget(r.id) }}
                    className="absolute right-2 top-2 rounded-sm p-1.5 text-ink-300 opacity-0 transition-colors hover:bg-red-soft hover:text-red focus-visible:opacity-100 group-hover:opacity-100"
                    title="删除"
                    aria-label={`删除练习记录 ${r.topic}`}
                  >
                    <Trash2 size={14} />
                  </span>
                </button>
              ))}
            </div>
            {visibleCount < records.length && (
              <button
                type="button"
                onClick={() => setVisibleCount((v) => v + PAGE_SIZE)}
                className="mt-3 w-full rounded-md border border-line py-2 text-sm font-medium text-ink-500 transition-colors hover:border-ok-400 hover:bg-subtle hover:text-ink-700"
              >
                加载更多（还有 {records.length - visibleCount} 条）
              </button>
            )}
          </>
        )}
      </FeatureCard>

      {/* 新练习覆盖草稿确认 */}
      <AlertDialog open={pendingGroup !== null} onOpenChange={(o) => !o && setPendingGroup(null)}>
        <AlertDialogContent className="rounded-xl bg-surface">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-ink-900">开始新练习？</AlertDialogTitle>
            <AlertDialogDescription>
              未完成的草稿「{draft?.topic ?? ''}」将被覆盖丢弃。可先回到草稿继续，或确认重新开始。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-sm">取消</AlertDialogCancel>
            <AlertDialogAction
              className="rounded-sm bg-ok text-white hover:bg-ok"
              onClick={() => {
                if (pendingGroup) {
                  useSpeakingStore.getState().setDraft(null)
                  beginPractice(pendingGroup)
                  setPendingGroup(null)
                }
              }}
            >
              覆盖并开始
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 删除单条记录确认 */}
      <AlertDialog open={deleteTarget !== null} onOpenChange={(o) => !o && setDeleteTarget(null)}>
        <AlertDialogContent className="rounded-xl bg-surface">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-ink-900">删除这条练习记录？</AlertDialogTitle>
            <AlertDialogDescription>记录中的作答与反馈将一并删除，该操作不可撤销。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-sm">取消</AlertDialogCancel>
            <AlertDialogAction
              className="rounded-sm bg-red text-white hover:bg-red"
              onClick={() => { if (deleteTarget) deleteRecord(deleteTarget); setDeleteTarget(null) }}
            >
              删除
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* 清空历史确认 */}
      <AlertDialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <AlertDialogContent className="rounded-xl bg-surface">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-ink-900">清空全部练习历史？</AlertDialogTitle>
            <AlertDialogDescription>将删除全部 {records.length} 条练习记录，该操作不可撤销。</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-sm">取消</AlertDialogCancel>
            <AlertDialogAction
              className="rounded-sm bg-red text-white hover:bg-red"
              onClick={() => { clearRecords(); setClearConfirmOpen(false) }}
            >
              清空
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
})

export default SpeakingTab
