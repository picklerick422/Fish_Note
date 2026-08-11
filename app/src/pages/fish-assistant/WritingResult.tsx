import { useState } from 'react'
import { motion } from 'framer-motion'
import { FileText, Sparkles } from 'lucide-react'
import type { WritingEssay } from '@/types'
import { cn } from '@/lib/utils'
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
}: WritingResultProps) {
  // 润色卡：原文/润色版 tab 切换，同一屏内对照差异
  const [polishView, setPolishView] = useState<'original' | 'polished'>('polished')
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

      {/* 行4：AI 润色版本（原文/润色 tab 切换） */}
      {essay.correctedContent && (
        <FeatureCard span="col-span-12" index={4}>
          <CardHead
            title="AI 润色版本"
            aside={
              <div className="flex items-center gap-2">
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
          <div className="mt-4 max-h-[420px] overflow-y-auto whitespace-pre-wrap rounded-md bg-subtle p-4 text-md leading-relaxed text-ink-700">
            {polishView === 'original' ? essay.content : essay.correctedContent}
          </div>
        </FeatureCard>
      )}

      {/* 行5：历史（12col 通栏） */}
      {essays.length > 0 && (
        <EssayHistoryList
          span="col-span-12"
          index={5}
          essays={essays}
          activeId={essay.id}
          onOpen={onOpenEssay}
          onDelete={onDeleteEssay}
          maxHeight="max-h-[440px]"
        />
      )}
    </>
  )
}
