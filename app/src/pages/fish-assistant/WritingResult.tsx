import { useCallback, useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { Check, Copy, FileText, Languages, Sparkles } from 'lucide-react'
import type { ModelEssayAnalysisRecord, WritingEssay } from '@/types'
import { getAIProvider } from '@/ai'
import { cn } from '@/lib/utils'
import { COPY_FAIL_HINT, copyText } from '@/lib/clipboard'
import { notify } from '@/lib/toast'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useIELTSStore } from '@/store/useIELTSStore'
import { ActionButton, CardHead, CountPill, EASE, FeatureCard, ProgressRing } from './ui'
import SegmentedControl from '@/components/shared/SegmentedControl'
import WritingCompare from './WritingCompare'
import EssayHistoryList, { scoreTone } from './EssayHistoryList'

const DIMENSION_LABELS: Record<string, string> = {
  tr: 'Task Response',
  cc: 'Coherence & Cohesion',
  lr: 'Lexical Resource',
  gra: 'Grammatical Range',
}
const DIMENSION_KEYS = ['tr', 'cc', 'lr', 'gra'] as const

interface WritingResultProps {
  essay: WritingEssay
  /** 全部记录（新在前），供底部历史卡展示 */
  essays: WritingEssay[]
  /** 清空表单写新作文 */
  onStartNew: () => void
  /** 回填题目+内容返回编辑态（保持历史选中） */
  onModify: () => void
  onOpenEssay: (id: string) => void
  onDeleteEssay: (id: string) => void
  /* 底部历史卡的范文解析记录（与批改记录同列表切换） */
  analyses: ModelEssayAnalysisRecord[]
  activeAnalysisId: string | null
  onOpenAnalysis: (id: string) => void
  onDeleteAnalysis: (id: string) => void
}

/**
 * 结果态：5 行排布（总分+四维 / 总体点评 / 逐句对照 / 润色版 / 历史）。
 * 阅读动线：先看分数 → 总评 → 具体错在哪（原文联动）→ 怎么改（润色）→ 历史。
 */
export default function WritingResult({
  essay,
  essays,
  onStartNew,
  onModify,
  onOpenEssay,
  onDeleteEssay,
  analyses,
  activeAnalysisId,
  onOpenAnalysis,
  onDeleteAnalysis,
}: WritingResultProps) {
  const updateEssay = useIELTSStore((s) => s.updateEssay)
  const { record } = useRecordInteraction()

  // 润色卡：原文/润色版 tab 切换，同一屏内对照差异
  const [polishView, setPolishView] = useState<'original' | 'polished'>('polished')
  // 双语对照：开启后当前视图左右双栏（英文 | 中文翻译）；翻译首次开启时懒生成并持久化
  const [bilingual, setBilingual] = useState(false)
  const [transPending, setTransPending] = useState<{ original?: boolean; corrected?: boolean }>({})
  const [transError, setTransError] = useState<{ original?: boolean; corrected?: boolean }>({})

  // 切换批改记录时复位翻译状态（已完成的结果按记录 id 落盘，不受影响）
  useEffect(() => {
    setTransPending({})
    setTransError({})
  }, [essay.id])

  const essayRef = useRef(essay)
  useEffect(() => {
    essayRef.current = essay
  }, [essay])

  /** 懒翻译：对当前视图文本调 AI 翻译，成功后写入 essay 对应字段（按记录 id 写回，切记录不串） */
  const translateView = useCallback(
    async (view: 'original' | 'corrected') => {
      const e = essayRef.current
      const text = view === 'original' ? e.content : (e.correctedContent ?? '')
      if (!text.trim()) return
      setTransPending((p) => ({ ...p, [view]: true }))
      setTransError((p) => ({ ...p, [view]: false }))
      try {
        const [t] = await record(
          'translate',
          `翻译 · ${view === 'original' ? '原文' : '润色版'}`,
          getAIProvider().translate([text]),
          { kind: 'writing-result' },
        )
        if (t?.trim()) {
          updateEssay(e.id, { [view === 'original' ? 'translation' : 'correctedTranslation']: t.trim() })
        }
      } catch {
        setTransError((p) => ({ ...p, [view]: true }))
      } finally {
        setTransPending((p) => ({ ...p, [view]: false }))
      }
    },
    [updateEssay, record],
  )

  // 双语开启且当前视图缺翻译 → 自动补齐；错误态由重试按钮接管，不自动重试
  const viewKey = polishView === 'original' ? 'original' : 'corrected'
  const viewField = viewKey === 'original' ? 'translation' : 'correctedTranslation'
  useEffect(() => {
    if (!bilingual) return
    if (essay[viewField] || transPending[viewKey] || transError[viewKey]) return
    void translateView(viewKey)
  }, [bilingual, essay, viewKey, viewField, transPending, transError, translateView])

  // 复制反馈：成功切到「已复制」1.6s 后还原（copyText 统一走 ArkWeb 降级，见 lib/clipboard）
  const [copied, setCopied] = useState(false)
  const handleCopyPolish = async () => {
    const text = polishView === 'original' ? essay.content : essay.correctedContent ?? ''
    const ok = await copyText(text)
    if (ok) {
      setCopied(true)
      notify.success('已复制到剪贴板')
      setTimeout(() => setCopied(false), 1600)
    } else {
      notify.error(COPY_FAIL_HINT)
    }
  }
  const tone = scoreTone(essay.score.total)

  return (
    <>
      {/* 行1：总分环 + 操作入口 */}
      <FeatureCard span="col-span-12 xl:col-span-4" index={0}>
        <CardHead
          title="总体得分"
          aside={
            <div className="flex items-center gap-2">
              <ActionButton accent="ai" variant="soft" size="sm" onClick={onModify}>
                修改再批
              </ActionButton>
              <ActionButton accent="ai" variant="ghost" size="sm" onClick={onStartNew}>
                写新作文
              </ActionButton>
            </div>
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
            <p className="truncate text-md font-medium text-ink-900">{essay.summary ?? essay.title}</p>
            <p className="mt-0.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              {essay.createdAt.slice(0, 10)}
            </p>
            <span
              className={cn('mt-2 inline-block rounded-full px-2 py-0.5 text-xs font-medium', tone.pill)}
            >
              {essay.score.total >= 7 ? '表现优秀' : essay.score.total >= 6 ? '基本达标' : '仍需提升'}
            </span>
          </div>
        </div>
      </FeatureCard>

      {/* 行1：四维度 */}
      <FeatureCard span="col-span-12 xl:col-span-8" index={1}>
        <CardHead title="各维度评分" aside={<CountPill tone="ai">4 项</CountPill>} />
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
                  style={{ background: 'var(--ai-500)' }}
                  initial={{ width: 0 }}
                  animate={{ width: `${(essay.score[key] / 9) * 100}%` }}
                  transition={{ duration: 0.7, ease: EASE, delay: 0.15 + i * 0.08 }}
                />
              </div>
            </div>
          ))}
        </div>
      </FeatureCard>

      {/* 行2：总体点评 */}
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

      {/* 行3：逐句对照（原文 ↔ 建议双向联动） */}
      {essay.suggestions.length > 0 && <WritingCompare essay={essay} />}

      {/* 行4：AI 润色版本（原文/润色 tab 切换 + 可选双语对照双栏） */}
      {essay.correctedContent && (
        <FeatureCard span="col-span-12" index={4}>
          <CardHead
            title="AI 润色版本"
            aside={
              <div className="flex items-center gap-2">
                {/* 复制当前 tab 显示的内容（原文 / 润色版，双语模式仍复制英文侧） */}
                <ActionButton
                  accent="ai"
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleCopyPolish()}
                  icon={copied ? <Check size={13} /> : <Copy size={13} />}
                  className={cn('h-7 rounded-sm px-2.5 text-sm font-medium', copied && 'text-ok')}
                >
                  {copied ? '已复制' : '复制'}
                </ActionButton>
                {/* 双语对照开关：左右双栏同屏显示英文与中文翻译（翻译懒生成，一次后秒开） */}
                <button
                  onClick={() => setBilingual((b) => !b)}
                  aria-pressed={bilingual}
                  className={cn(
                    'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors',
                    bilingual
                      ? 'border-ai-400 bg-ai-50 text-ai-600'
                      : 'border-line-strong text-ink-500 hover:border-ai-400 hover:bg-subtle hover:text-ink-700',
                  )}
                >
                  <Languages size={12} />
                  双语对照
                </button>
                <span className="flex h-7 w-7 items-center justify-center rounded-sm bg-ai-50 text-ai-500">
                  <FileText size={14} />
                </span>
                <SegmentedControl
                  size="sm"
                  value={polishView}
                  onChange={setPolishView}
                  options={[
                    { value: 'original', label: '原文' },
                    { value: 'polished', label: '润色版' },
                  ]}
                />
              </div>
            }
          />
          {bilingual ? (
            /* 双语双栏：英文（当前视图文本）| 中文（懒生成的翻译；缺翻译时占位/重试） */
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <LangPanel label="英文" text={polishView === 'original' ? essay.content : essay.correctedContent} />
              <LangPanel
                label="中文"
                text={essay[viewField]}
                pending={transPending[viewKey]}
                error={transError[viewKey]}
                onRetry={() => setTransError((p) => ({ ...p, [viewKey]: false }))}
              />
            </div>
          ) : (
            <div className="mt-4 max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-md bg-subtle p-4 text-md leading-relaxed text-ink-700">
              {polishView === 'original' ? essay.content : essay.correctedContent}
            </div>
          )}
        </FeatureCard>
      )}

      {/* 行5：历史（12col 通栏，批改记录 | 范文解析 切换） */}
      {essays.length > 0 && (
        <EssayHistoryList
          span="col-span-12"
          index={5}
          essays={essays}
          activeId={essay.id}
          onOpen={onOpenEssay}
          onDelete={onDeleteEssay}
          analyses={analyses}
          activeAnalysisId={activeAnalysisId}
          onOpenAnalysis={onOpenAnalysis}
          onDeleteAnalysis={onDeleteAnalysis}
          maxHeight="max-h-[440px]"
        />
      )}
    </>
  )
}

/** 双语对照单栏：带标题条的内容面板；中文侧支持翻译中占位与失败重试 */
function LangPanel({
  label,
  text,
  pending,
  error,
  onRetry,
}: {
  label: string
  text?: string
  pending?: boolean
  error?: boolean
  onRetry?: () => void
}) {
  return (
    <div className="overflow-hidden rounded-md border border-line bg-subtle">
      <div className="flex items-center justify-between border-b border-line bg-surface px-3 py-2">
        <span className="text-sm font-medium text-ink-500">{label}</span>
        {error && onRetry && (
          <button
            onClick={onRetry}
            className="rounded-sm px-2 py-0.5 text-xs font-medium text-red transition-colors hover:bg-red-soft"
          >
            翻译失败，点击重试
          </button>
        )}
      </div>
      <div className="max-h-[420px] overflow-y-auto whitespace-pre-wrap p-4 text-md leading-relaxed text-ink-700">
        {text ?? (
          <span className={cn('flex items-center gap-2 text-sm text-ink-400', pending && 'animate-pulse')}>
            {error ? '翻译失败，请重试' : pending ? '翻译中…' : ''}
          </span>
        )}
      </div>
    </div>
  )
}
