import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, animate, motion } from 'framer-motion'
import { AlertCircle, CalendarCheck, CalendarDays, CalendarRange, Check, Sparkles, X } from 'lucide-react'
import AISparkleButton from '@/components/shared/AISparkleButton'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import Tag from '@/components/shared/Tag'
import { getAIProvider, isAIReady, isAbortError } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useFocusTrap } from '@/hooks/useFocusTrap'
import { useNotePreview } from '@/hooks/useNotePreview'
import type { Note, Report, ReportType, WereadReadStats } from '@/types'
import { useNotesStore } from '@/store/useNotesStore'
import { useReportsStore } from '@/store/useReportsStore'
import { useStatsStore } from '@/store/useStatsStore'
import { wordCount } from '@/lib/date'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { RANGE_PRESETS, TYPE_META, collectSources, fmtNum, formatRange, generateReportMarkdown, reportTitle, type DateRange } from './reportUtils'
import { summarizeDaily, fmtMinutes } from '@/lib/dailySummary'
import { CATEGORY_COLOR } from '@/lib/classifier'
import { trackReportAttempt, trackReportAdopted } from '@/lib/metrics'
import { fetchReadData } from '@/lib/wereadApi'
import { useCaptureStore } from '@/store/useCaptureStore'
import { formatReadingTime } from '@/pages/reading/format'

type Stage = 'config' | 'generating' | 'done'

/** 报告类型 → 微信读书阅读统计周期 */
const READING_MODE: Record<ReportType, 'weekly' | 'monthly'> = { daily: 'weekly', weekly: 'weekly', monthly: 'monthly' }

/** 阅读统计 → 注入报告的 Markdown 块 */
function captureStatsMarkdown(records: ReturnType<typeof useCaptureStore.getState>['records']): string {
  if (records.length === 0) return ''
  const catMap = new Map<string, number>()
  for (const r of records) catMap.set(r.category, (catMap.get(r.category) ?? 0) + 1)
  const top = [...catMap.entries()].sort((a,b)=> b[1]-a[1]).slice(0, 4).map(([k,n])=> `${k}${n}条`).join('、')
  const lines = [`## 自动截屏记录（${records.length} 条）`, top ? `- 分类：${top}` : '', ...records.slice(-8).map(r => `- ${new Date(r.startedAt).toLocaleTimeString('zh-CN', {hour:'2-digit',minute:'2-digit'})} [${r.category}] ${r.summary}`)].filter(Boolean)
  return lines.join('\n')
}

function readingStatsMarkdown(stats: WereadReadStats): string {
  const lines = [`- 阅读 ${formatReadingTime(stats.totalReadTime)} · 有效阅读 ${stats.readDays} 天`]
  if (stats.readLongest.length) {
    lines.push(`- 读得最多：${stats.readLongest.slice(0, 3).map((b) => `《${b.title}》${formatReadingTime(b.readTime)}`).join('、')}`)
  }
  return `## 📖 阅读\n${lines.join('\n')}`
}

const TYPE_ICONS: Record<ReportType, typeof CalendarCheck> = {
  daily: CalendarCheck,
  weekly: CalendarRange,
  monthly: CalendarDays,
}

interface SourceRowProps {
  note: Note
  included: boolean
  onToggle: (id: string) => void
}

/** 报告生成数据源单行：勾选剔除 + 悬浮预览内容 */
function SourceRow({ note, included, onToggle }: SourceRowProps) {
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(note.id)
  return (
    <button
      {...preview}
      type="button"
      onClick={() => onToggle(note.id)}
      className={cn(
        'flex w-full items-center gap-2.5 border-b border-line px-3 py-2 text-left transition-colors duration-150 last:border-b-0',
        included ? 'bg-surface hover:bg-subtle' : 'bg-subtle opacity-50',
      )}
    >
      <span
        className={cn(
          'flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] border-[1.5px] transition-colors duration-150',
          included ? 'border-brand-500 bg-brand-500' : 'border-line-strong bg-surface',
        )}
      >
        {included && <Check size={12} strokeWidth={3} className="text-white" />}
      </span>
      <Tag type={note.kind} className="h-5 px-2 text-xs" />
      <span className="min-w-0 flex-1 truncate text-body text-ink-700">{note.title}</span>
      <span className="shrink-0 text-xs text-ink-400">
        {new Date(note.createdAt).toLocaleDateString('zh-CN', { month: 'numeric', day: 'numeric' })}
      </span>
    </button>
  )
}

/** 生成仪式 4 步（task：收集素材 → 梳理脉络 → 撰写初稿 → 润色定稿） */
const RING_R = 28
const RING_C = 2 * Math.PI * RING_R

/**
 * 节流：流式预览用。原先每个 token 都会触发一次完整的 Markdown 解析 +
 * 代码高亮，长报告在生成后半段会明显掉帧。这里限制为最多 ~8fps 重解析。
 */
function useThrottled<T>(value: T, ms: number): T {
  const [v, setV] = useState(value)
  const lastRef = useRef(0)
  useEffect(() => {
    const since = Date.now() - lastRef.current
    if (since >= ms) {
      lastRef.current = Date.now()
      setV(value)
      return
    }
    const t = setTimeout(() => {
      lastRef.current = Date.now()
      setV(value)
    }, ms - since)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}

interface GenerateModalProps {
  open: boolean
  presetType: ReportType
  /** 重新生成模式：锁定类型与日期范围，保存时覆盖原报告 */
  regenerateTarget?: Report | null
  onClose: () => void
  /** 保存到报告中心后回调；navigate=true 时父级进入阅读视图 */
  onSaved: (reportId: string, navigate: boolean) => void
}

export default function GenerateModal({ open, presetType, regenerateTarget, onClose, onSaved }: GenerateModalProps) {
  const notes = useNotesStore((s) => s.notes)
  const addReport = useReportsStore((s) => s.addReport)
  const updateReport = useReportsStore((s) => s.updateReport)
  const addNote = useNotesStore((s) => s.addNote)
  const recordActivity = useStatsStore((s) => s.recordActivity)
  const addXP = useStatsStore((s) => s.addXP)
  const { record } = useRecordInteraction()

  const [stage, setStage] = useState<Stage>('config')
  const [type, setType] = useState<ReportType>(presetType)
  const [presetKey, setPresetKey] = useState<string>(RANGE_PRESETS[presetType][0].key)
  const [excluded, setExcluded] = useState<Set<string>>(new Set())
  const [activeStep, setActiveStep] = useState(0)
  const [progress, setProgress] = useState(0)
  const [stepMs, setStepMs] = useState<number[]>([])
  const [streamed, setStreamed] = useState('')
  const [elapsed, setElapsed] = useState('')
  const [minimized, setMinimized] = useState(false)
  /** 报告是否附带微信读书阅读统计 */
  const [includeReading, setIncludeReading] = useState(false)
  const [includeCapture, setIncludeCapture] = useState(false)
  /** 生成失败原因；非空时在配置页顶部给出可重试的错误条 */
  const [error, setError] = useState<string | null>(null)
  /** 焦点陷阱：Tab 不再穿透到背景页面（手写浮层没有 Radix 的焦点管理） */
  const dialogRef = useFocusTrap<HTMLDivElement>(open && !minimized)

  const abortRef = useRef<AbortController | null>(null)
  const animRef = useRef<{ stop: () => void } | null>(null)
  const progressRef = useRef(0)
  const stepStartRef = useRef(0)
  const savedRef = useRef(false)
  const previewRef = useRef<HTMLDivElement>(null)
  // 惰性初始化：随机 id 只在首次渲染生成一次（useState 初始化器是 React 允许的唯一「render 期非纯净」出口）
  const [gradientId] = useState(() => `ring-${Math.random().toString(36).slice(2, 8)}`)

  const isRegen = Boolean(regenerateTarget)

  /* 打开时重置为配置阶段 */
  useEffect(() => {
    if (!open) return
    const t = regenerateTarget?.type ?? presetType
    setStage('config')
    setType(t)
    setPresetKey(RANGE_PRESETS[t][0].key)
    setExcluded(new Set())
    setActiveStep(0)
    setProgress(0)
    progressRef.current = 0
    setStepMs([])
    setStreamed('')
    setElapsed('')
    setMinimized(false)
    savedRef.current = false
  }, [open, presetType, regenerateTarget])

  /* 卸载时中断生成 */
  useEffect(
    () => () => {
      abortRef.current?.abort()
      animRef.current?.stop()
    },
    [],
  )

  const range: DateRange = useMemo(() => {
    if (regenerateTarget) return regenerateTarget.dateRange
    const preset = RANGE_PRESETS[type].find((p) => p.key === presetKey) ?? RANGE_PRESETS[type][0]
    return preset.getRange()
  }, [regenerateTarget, type, presetKey])

  const meta = TYPE_META[type]
  const sources = useMemo(() => collectSources(type, range, notes), [type, range, notes])
  const selected = useMemo(() => sources.filter((n) => !excluded.has(n.id)), [sources, excluded])
  const totalWords = useMemo(() => selected.reduce((sum, n) => sum + wordCount(n.contentMarkdown), 0), [selected])
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const localSummary = useMemo(() => summarizeDaily(selected as any), [selected])
  const enough = selected.length >= meta.minSources
  const title = reportTitle(type, range)

  const stepLabels = useMemo(
    () => [
      `收集范围内 ${selected.length} ${meta.sourceNoun}`,
      '梳理内容脉络，提炼主线',
      '撰写报告初稿',
      '润色定稿与排版',
    ],
    [selected.length, meta.sourceNoun],
  )

  /* 预览用节流后的文本：done 阶段直接用完整内容，保证最终稿不缺字 */
  const throttledStreamed = useThrottled(streamed, 120)
  const previewMarkdown = stage === 'done' ? streamed : throttledStreamed

  /* 流式时预览滚动到底部 */
  useEffect(() => {
    const el = previewRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [previewMarkdown])

  /* Esc：生成中 = 中止生成；配置/完成阶段 = 关闭弹窗 */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      if (stage === 'generating') abortRef.current?.abort()
      else onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [stage, onClose])

  const setProgressBoth = useCallback((v: number) => {
    progressRef.current = v
    setProgress(v)
  }, [])

  const tweenProgress = useCallback(
    (to: number, ms: number, signal: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        animRef.current = animate(progressRef.current, to, {
          duration: ms / 1000,
          ease: 'easeInOut',
          onUpdate: setProgressBoth,
        })
        const timer = setTimeout(resolve, ms)
        signal.addEventListener(
          'abort',
          () => {
            clearTimeout(timer)
            animRef.current?.stop()
            reject(new DOMException('Aborted', 'AbortError'))
          },
          { once: true },
        )
      }),
    [setProgressBoth],
  )

  const advanceStep = useCallback((idx: number) => {
    const now = Date.now()
    if (stepStartRef.current) {
      const elapsed = now - stepStartRef.current
      setStepMs((arr) => {
        const next = [...arr]
        next[idx] = elapsed
        return next
      })
    }
    stepStartRef.current = now
    setActiveStep(idx + 1)
  }, [])

  /** 保存到报告中心（新增或覆盖） */
  const saveToReports = useCallback(
    (markdown: string): string => {
      if (regenerateTarget) {
        try { trackReportAdopted() } catch { /* ignore */ }
        updateReport(regenerateTarget.id, {
          title,
          contentMarkdown: markdown,
          dateRange: range,
          sources: selected.map((n) => n.id),
        })
        notify.ai(`「${title}」已重新生成 ✦`)
        return regenerateTarget.id
      }
      try { trackReportAdopted() } catch { /* ignore */ }
      const report = addReport({
        type,
        title,
        contentMarkdown: markdown,
        dateRange: range,
        sources: selected.map((n) => n.id),
      })
      notify.ai(`${title} 已生成 ✦`)
      return report.id
    },
    [regenerateTarget, updateReport, addReport, title, range, selected, type],
  )

  const runGeneration = useCallback(async () => {
    if (!enough || stage === 'generating') return
    const controller = new AbortController()
    abortRef.current = controller
    setStage('generating')
    setError(null)
    setStreamed('')
    setActiveStep(0)
    setStepMs([])
    setProgressBoth(0)
    stepStartRef.current = Date.now()
    const t0 = Date.now()
    try {
      // 第 1 步：收集素材
      await tweenProgress(16, 680, controller.signal)
      advanceStep(0)
      // 第 2 步：梳理脉络
      await tweenProgress(34, 560, controller.signal)
      advanceStep(1)
      // 额外上下文：阅读统计 + 自动截屏记录（可选，小黑 time-line 对标）
      const extraParts: string[] = []
      if (includeReading) {
        try {
          extraParts.push(readingStatsMarkdown(await fetchReadData(READING_MODE[type])))
        } catch {
          // 忽略
        }
      }
      if (includeCapture) {
        const caps = useCaptureStore.getState().query(range.start, range.end)
        const md = captureStatsMarkdown(caps as any)
        if (md) extraParts.push(md)
      }
      const extraContext = extraParts.length ? extraParts.join('\n\n') : undefined
      // 第 3 步：AI 撰写初稿（真实流式，失败则本地兜底）
      let md: string
      const aiReady = isAIReady()
      if (!aiReady) {
        // 无 AI 配置时直接本地生成（小黑风格模板），避免空转失败
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        md = generateReportMarkdown(selected as any, range, title)
        try { trackReportAttempt(true) } catch { /* ignore */ }
        setStreamed(md)
      } else {
        try {
          md = await record(
        'report',
        `基于 ${selected.length} 条便签生成${TYPE_META[type].label}`,
        getAIProvider().generateReport(
          { type, notes: selected, dateRange: range, extraContext },
          {
            signal: controller.signal,
            onToken: (_, full) => {
              setStreamed(full)
              setProgressBoth(34 + Math.min(full.length / 460, 1) * 52)
            },
          },
        ),
        { type } as Record<string, unknown>,
      )
          try { trackReportAttempt(false) } catch { /* ignore */ }
        } catch {
          // AI 失败回退到本地模板，保证用户仍能拿到可用报告
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          md = generateReportMarkdown(selected as any, range, title)
          try { trackReportAttempt(true) } catch { /* ignore */ }
          notify.error('AI 生成失败，已回退到本地模板')
        }
        setStreamed(md)
        }
      advanceStep(2)
      // 第 4 步：润色定稿
      await tweenProgress(100, 520, controller.signal)
      advanceStep(3)
      setElapsed(((Date.now() - t0) / 1000).toFixed(1))
      setStage('done')
    } catch (err) {
      if (isAbortError(err)) {
        setStage('config')
      } else {
        // 失败时保留已流出的片段与失败原因，让用户能看清发生了什么并原地重试，
        // 而不是只弹一个转瞬即逝的 toast 就退回配置页
        const reason = err instanceof Error && err.message ? err.message : '未知错误'
        setError(reason)
        notify.error('AI 生成失败，可在弹窗内重试')
        setStage('config')
      }
      // 失败/中止时若处于最小化：弹回完整弹窗展示原因，避免胶囊永远显示「正在生成…」
      setMinimized(false)
    } finally {
      abortRef.current = null
    }
  }, [enough, stage, tweenProgress, advanceStep, setProgressBoth, type, selected, range, record, includeReading, includeCapture])

  /* 完成后若处于最小化：自动保存 + Toast（后台运行路径） */
  useEffect(() => {
    if (stage === 'done' && minimized && !savedRef.current) {
      savedRef.current = true
      const id = saveToReports(streamed)
      onSaved(id, false)
    }
  }, [stage, minimized, streamed, saveToReports, onSaved])

  const handleSaveToReports = useCallback(() => {
    if (savedRef.current) return
    savedRef.current = true
    const id = saveToReports(streamed)
    onSaved(id, true)
  }, [saveToReports, streamed, onSaved])

  const handleSaveAsNote = useCallback(() => {
    if (savedRef.current) return
    savedRef.current = true
    addNote({
      title,
      contentMarkdown: streamed,
      kind: type,
      notebookId: type === 'daily' ? 'nb-daily' : 'nb-work',
      tags: [meta.label],
      aiGenerated: true,
    })
    recordActivity()
    addXP(20)
    notify.success('已存为便签 · 灵感收益 +20')
    onClose()
  }, [addNote, title, streamed, type, meta.label, recordActivity, addXP, onClose])

  const toggleExclude = (id: string) =>
    setExcluded((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })

  if (!open) return null

  /* 最小化：仅悬浮进度胶囊（生成继续在后台进行） */
  if (minimized) {
    return (
      <motion.button
        type="button"
        initial={{ y: 24, opacity: 0, scale: 0.9 }}
        animate={{ y: 0, opacity: 1, scale: 1 }}
        transition={{ type: 'spring', stiffness: 400, damping: 28 }}
        onClick={() => setMinimized(false)}
        className="fixed bottom-6 right-6 z-[60] flex items-center gap-2.5 rounded-full border border-ai-400 bg-surface px-4 py-2.5 shadow-ai"
      >
        {stage === 'done' ? (
          <Check size={15} className="text-ok" />
        ) : (
          <Sparkles size={15} className="animate-spin text-ai-500 [animation-duration:1.2s]" />
        )}
        <span className="text-body font-medium text-ink-900">{stage === 'done' ? '报告已生成' : '正在生成报告…'}</span>
        <span className="font-display text-sm font-semibold text-ai-500">{Math.round(progress)}%</span>
      </motion.button>
    )
  }

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.16 }}
      className="fixed inset-0 z-[60] flex items-center justify-center p-6"
      style={{ background: 'var(--overlay)' }}
      onClick={() => {
        if (stage === 'generating') setMinimized(true)
        else onClose()
      }}
    >
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="生成报告"
        initial={{ scale: 0.96, y: 8, opacity: 0 }}
        animate={{ scale: 1, y: 0, opacity: 1 }}
        exit={{ scale: 0.96, y: 8, opacity: 0, transition: { duration: 0.14 } }}
        transition={{ type: 'spring', stiffness: 400, damping: 30 }}
        className="flex max-h-[86vh] w-full max-w-[560px] flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-pop"
        onClick={(e) => e.stopPropagation()}
      >
        {/* 头部 */}
        <div className="flex items-center justify-between border-b border-line px-6 py-4">
          <div className="flex items-center gap-2">
            <Sparkles size={18} className="text-ai-500" />
            <h2 className="text-2xl font-semibold leading-7 text-ink-900">
              {isRegen ? '重新生成报告' : '生成报告'}
            </h2>
            <Tag type="ai" className="h-5 px-2 text-xs">
              AI
            </Tag>
          </div>
          <button
            type="button"
            aria-label="关闭"
            onClick={() => (stage === 'generating' ? setMinimized(true) : onClose())}
            className="flex h-8 w-8 items-center justify-center rounded-sm text-ink-400 transition-colors duration-150 hover:bg-subtle hover:text-ink-700"
          >
            <X size={16} />
          </button>
        </div>

        {/* 内容区（两阶段交叉淡入 200ms） */}
        <div className="overflow-y-auto px-6 py-5">
          <AnimatePresence mode="wait">
            {stage === 'config' ? (
              <motion.div
                key="stage-config"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2 }}
              >
                {isRegen && regenerateTarget ? (
                  /* 重新生成：锁定配置摘要 */
                  <div className="flex items-center gap-3 rounded-md border-[1.5px] border-ai-400 bg-ai-50 p-4">
                    <Tag type={meta.tag} />
                    <div className="min-w-0">
                      <div className="truncate text-md font-semibold text-ink-900">{regenerateTarget.title}</div>
                      <div className="mt-0.5 text-sm tracking-[0.02em] text-ink-500">
                        {formatRange(range)} · 将覆盖当前报告内容
                      </div>
                    </div>
                  </div>
                ) : (
                  <>
                    {/* 类型选择卡 */}
                    <div className="flex flex-col gap-2.5">
                      {(Object.keys(TYPE_META) as ReportType[]).map((t) => {
                        const m = TYPE_META[t]
                        const Icon = TYPE_ICONS[t]
                        const active = t === type
                        const preset = RANGE_PRESETS[t].find((p) => p.key === (active ? presetKey : RANGE_PRESETS[t][0].key))
                        return (
                          <button
                            key={t}
                            type="button"
                            onClick={() => {
                              setType(t)
                              setPresetKey(RANGE_PRESETS[t][0].key)
                              setExcluded(new Set())
                            }}
                            className={cn(
                              'relative flex items-start gap-3 rounded-md border-[1.5px] p-4 text-left transition-colors duration-150',
                              active ? 'border-ai-500 bg-ai-50' : 'border-line bg-surface hover:border-line-strong',
                            )}
                          >
                            <span
                              className={cn(
                                'flex h-9 w-9 shrink-0 items-center justify-center rounded-sm',
                                active ? 'bg-ai-100 text-ai-600' : 'bg-subtle text-ink-400',
                              )}
                            >
                              <Icon size={18} />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="flex items-center gap-2 text-lg font-semibold text-ink-900">{m.label}</span>
                              <span className="mt-0.5 block text-sm leading-[18px] text-ink-500">{m.desc}</span>
                              <span className="mt-1.5 inline-flex items-center gap-1.5 rounded-full bg-surface px-2 py-0.5 text-xs text-ink-500">
                                <CalendarDays size={11} />
                                {preset ? formatRange(preset.getRange()) : ''}
                              </span>
                            </span>
                            {active && (
                              <motion.span
                                initial={{ scale: 0 }}
                                animate={{ scale: 1 }}
                                transition={{ type: 'spring', stiffness: 600, damping: 20 }}
                                className="absolute right-3 top-3 flex h-5 w-5 items-center justify-center rounded-full bg-ai-500"
                              >
                                <Check size={12} strokeWidth={3} className="text-white" />
                              </motion.span>
                            )}
                          </button>
                        )
                      })}
                    </div>

                    {/* 日期范围预设 */}
                    <div className="mt-4 flex items-center justify-between gap-3">
                      <div className="flex gap-1.5">
                        {RANGE_PRESETS[type].map((p) => (
                          <button
                            key={p.key}
                            type="button"
                            onClick={() => setPresetKey(p.key)}
                            className={cn(
                              'h-7 rounded-full px-3 text-sm font-medium transition-colors duration-150',
                              p.key === presetKey ? 'bg-ink-900 text-surface' : 'bg-subtle text-ink-500 hover:text-ink-700',
                            )}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                      <span className="text-sm tracking-[0.02em] text-ink-400">{formatRange(range)}</span>
                    </div>
                  </>
                )}

                {/* 数据源预览 checklist */}
                <div className="mt-4">
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-body font-medium text-ink-700">
                      数据源预览 <span className="text-ink-400">（{selected.length}/{sources.length}）</span>
                    </span>
                    <span className="text-xs text-ink-400">点击可剔除不参与生成的便签</span>
                  </div>
                  {sources.length === 0 ? (
                    <div className="rounded-sm border border-dashed border-line-strong px-3 py-4 text-center text-sm text-ink-400">
                      该范围内没有符合条件的{meta.sourceNoun.replace('篇', '')}，换个范围试试
                    </div>
                  ) : (
                    <div className="max-h-[168px] overflow-y-auto rounded-sm border border-line">
                      {sources.map((note: Note) => (
                        <SourceRow
                          key={note.id}
                          note={note}
                          included={!excluded.has(note.id)}
                          onToggle={toggleExclude}
                        />
                      ))}
                    </div>
                  )}
                </div>

                {/* 分类预览（小黑风格） */}
                {localSummary && selected.length > 0 && (
                  <div className="mt-3 rounded-sm border border-line bg-subtle px-3 py-2.5">
                    <div className="mb-2 flex items-center justify-between text-sm">
                      <span className="font-medium text-ink-700">分类预览</span>
                      <span className="text-xs text-ink-400">{localSummary.recordCount} 条 · 约 {fmtMinutes(localSummary.focusMinutes)} · {localSummary.activePeriod}</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {Object.entries(localSummary.categoryBreakdown).sort((a,b)=> (b[1] as number)-(a[1] as number)).slice(0,6).map(([cat, mins])=> (
                        <span key={cat} className="inline-flex items-center gap-1.5 rounded-full border bg-surface px-2.5 py-1 text-xs" style={{ borderColor: (CATEGORY_COLOR as unknown as Record<string, string>)[cat] ?? 'var(--border)', color: (CATEGORY_COLOR as unknown as Record<string, string>)[cat] }}>
                          <span className="h-2 w-2 rounded-full" style={{ background: (CATEGORY_COLOR as unknown as Record<string, string>)[cat] }} />
                          {cat} {fmtMinutes(mins as number)}
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {/* 自动截屏记录开关 */}
                <button
                  type="button"
                  onClick={() => setIncludeCapture((v) => !v)}
                  className="flex items-center gap-2.5 text-sm text-ink-700"
                >
                  <span
                    className={cn(
                      'flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] border-[1.5px] transition-colors duration-150',
                      includeCapture ? 'border-brand-500 bg-brand-500' : 'border-line-strong bg-surface',
                    )}
                  >
                    {includeCapture && <Check size={12} strokeWidth={3} className="text-white" />}
                  </span>
                  附带自动截屏时间线（分类+摘要）
                </button>

                {/* 阅读统计开关 */}
                <button
                  type="button"
                  onClick={() => setIncludeReading((v) => !v)}
                  className="mt-3 flex items-center gap-2.5 text-sm text-ink-700"
                >
                  <span
                    className={cn(
                      'flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] border-[1.5px] transition-colors duration-150',
                      includeReading ? 'border-brand-500 bg-brand-500' : 'border-line-strong bg-surface',
                    )}
                  >
                    {includeReading && <Check size={12} strokeWidth={3} className="text-white" />}
                  </span>
                  附带微信读书阅读统计（时长与书目）
                </button>

                {/* 数据源提示条 */}
                <div className="mt-3 rounded-sm bg-subtle px-3 py-2.5 text-sm leading-[18px] text-ink-500">
                  {selected.length > 0
                    ? `将分析该范围内 ${selected.length} ${meta.sourceNoun} · 共 ${fmtNum(totalWords)} 字`
                    : '请选择至少一篇便签参与生成'}
                </div>
              </motion.div>
            ) : (
              <motion.div
                key="stage-generating"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.2 }}
              >
                {/* 渐变圆环进度 + 百分比 / 完成绿勾 */}
                <div className="flex flex-col items-center pt-1">
                  <div className="relative h-16 w-16">
                    <svg width="64" height="64" viewBox="0 0 64 64" className="h-16 w-16">
                      <defs>
                        <linearGradient id={gradientId} x1="0" y1="0" x2="1" y2="1">
                          <stop offset="0%" stopColor="#A78BFA" />
                          <stop offset="45%" stopColor="#8B5CF6" />
                          <stop offset="100%" stopColor="#6366F1" />
                        </linearGradient>
                      </defs>
                      <circle cx="32" cy="32" r={RING_R} fill="none" stroke="var(--border)" strokeWidth="5" />
                      <motion.circle
                        cx="32"
                        cy="32"
                        r={RING_R}
                        fill="none"
                        stroke={stage === 'done' ? 'var(--brand-500)' : `url(#${gradientId})`}
                        strokeWidth="5"
                        strokeLinecap="round"
                        strokeDasharray={RING_C}
                        animate={{ strokeDashoffset: RING_C * (1 - progress / 100) }}
                        transition={{ duration: 0.24, ease: 'easeOut' }}
                        transform="rotate(-90 32 32)"
                      />
                    </svg>
                    <div className="absolute inset-0 flex items-center justify-center">
                      {stage === 'done' ? (
                        <motion.span
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          transition={{ type: 'spring', stiffness: 600, damping: 20 }}
                          className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-500"
                        >
                          <Check size={16} strokeWidth={3} className="text-white" />
                        </motion.span>
                      ) : (
                        <span className="font-display text-md font-bold text-ink-900">{Math.round(progress)}%</span>
                      )}
                    </div>
                  </div>
                  <p className="mt-2 text-sm tracking-[0.02em] text-ink-400">
                    {stage === 'done' ? `「${title}」生成完毕${elapsed ? ` · 耗时 ${elapsed}s` : ''}` : `正在生成「${title}」`}
                  </p>
                </div>

                {/* 4 步进度清单 */}
                <div className="mt-4 flex flex-col gap-1">
                  {stepLabels.map((label, i) => {
                    const done = i < activeStep
                    const active = i === activeStep && stage === 'generating'
                    return (
                      <div
                        key={label}
                        className={cn('flex items-center gap-2.5 rounded-sm px-2.5 py-2', active && 'bg-ai-50')}
                      >
                        {done ? (
                          <motion.span
                            initial={{ scale: 0 }}
                            animate={{ scale: 1 }}
                            transition={{ type: 'spring', stiffness: 600, damping: 20 }}
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand-500"
                          >
                            <Check size={12} strokeWidth={3} className="text-white" />
                          </motion.span>
                        ) : active ? (
                          <Sparkles size={18} className="shrink-0 animate-spin text-ai-500 [animation-duration:1.2s]" />
                        ) : (
                          <span className="h-5 w-5 shrink-0 rounded-full border-[1.5px] border-line-strong" />
                        )}
                        <span
                          className={cn(
                            'text-body',
                            done ? 'text-ink-500' : active ? 'font-medium text-ink-900' : 'text-ink-400',
                          )}
                        >
                          {label}
                        </span>
                        {done && stepMs[i] !== undefined && (
                          <span className="ml-auto rounded-full bg-subtle px-1.5 py-0.5 font-mono text-xs text-ink-400">
                            {(stepMs[i] / 1000).toFixed(1)}s
                          </span>
                        )}
                        {active && i === 2 && streamed && (
                          <span className="ml-auto max-w-[160px] truncate font-mono text-xs text-ink-400">
                            {streamed.slice(-24).replace(/\n+/g, ' ⏎ ')}
                          </span>
                        )}
                      </div>
                    )
                  })}
                </div>

                {/* 报告正文流式预览 */}
                {streamed && (
                  <motion.div
                    initial={{ opacity: 0, y: 8 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ duration: 0.24 }}
                  >
                    <motion.div
                      animate={
                        stage === 'done'
                          ? { boxShadow: ['0 0 0 0 rgba(139,92,246,.45)', '0 0 0 6px rgba(139,92,246,0)'] }
                          : {}
                      }
                      transition={{ duration: 0.8 }}
                      className="mt-4 rounded-md border border-line bg-surface"
                    >
                      <div className="flex items-center gap-1.5 border-b border-line px-4 py-2 text-xs tracking-[0.02em] text-ai-500">
                        <Sparkles size={11} />
                        AI 撰写预览
                      </div>
                      <div ref={previewRef} className="max-h-[220px] overflow-y-auto px-4 py-3">
                        <MarkdownRenderer>{previewMarkdown}</MarkdownRenderer>
                        {stage === 'generating' && (
                          <span className="ml-0.5 inline-block h-[1em] w-[2px] animate-caret-blink bg-ai-500 align-middle" />
                        )}
                      </div>
                    </motion.div>
                  </motion.div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {/* 底部操作区 */}
        <div className="flex items-center justify-between gap-3 border-t border-line px-6 py-4">
          {stage === 'config' && (
            <>
              {error ? (
                <span role="alert" className="flex min-w-0 items-center gap-1.5 text-sm leading-[18px] text-red">
                  <AlertCircle size={13} className="shrink-0" />
                  <span className="truncate" title={error}>生成失败：{error}</span>
                </span>
              ) : (
                <span className="text-sm leading-[18px] text-amber">
                  {!enough && `该范围只有 ${selected.length} ${meta.sourceNoun}，至少需要 ${meta.minSources} 篇`}
                </span>
              )}
              <div className="flex shrink-0 items-center gap-2.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="h-9 rounded-sm px-4 text-md font-medium text-ink-500 transition-colors duration-150 hover:bg-subtle"
                >
                  取消
                </button>
                <span title={!enough ? `满 ${meta.minSources} 篇即可生成` : undefined}>
                  <AISparkleButton disabled={!enough} onClick={() => void runGeneration()}>
                    {error ? '重试生成' : '开始生成'}
                  </AISparkleButton>
                </span>
              </div>
            </>
          )}
          {stage === 'generating' && (
            <>
              <span className="text-sm leading-[18px] text-ink-400">通常需要 5–10 秒，可随时最小化</span>
              <div className="flex shrink-0 items-center gap-2.5">
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="h-9 rounded-sm px-4 text-md font-medium text-red transition-colors duration-150 hover:bg-red-soft"
                >
                  中止生成
                </button>
                <button
                  type="button"
                  onClick={() => setMinimized(true)}
                  className="h-9 rounded-sm px-4 text-md font-medium text-ink-500 transition-colors duration-150 hover:bg-subtle"
                >
                  后台运行
                </button>
              </div>
            </>
          )}
          {stage === 'done' && (
            <>
              <span className="text-sm leading-[18px] text-ink-400">基于 {selected.length} {meta.sourceNoun} · 已按你的勾选生成</span>
              <div className="flex items-center gap-2.5">
                <button
                  type="button"
                  onClick={handleSaveAsNote}
                  className="h-9 rounded-sm px-4 text-md font-medium text-ink-500 transition-colors duration-150 hover:bg-subtle"
                >
                  存为便签
                </button>
                <AISparkleButton onClick={handleSaveToReports}>保存到报告中心</AISparkleButton>
              </div>
            </>
          )}
        </div>
      </motion.div>
    </motion.div>
  )
}
