import { useCallback, useMemo, useRef, useState } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { ChevronDown } from 'lucide-react'
import type { WritingEssay, WritingSuggestion } from '@/types'
import { alignSuggestions } from '@/lib/essayAlign'
import { cn } from '@/lib/utils'
import { CardHead, ChipGroup, CountPill, EASE, FeatureCard } from './ui'
import HighlightText from './HighlightText'

/** 严重程度 → 建议卡片左侧色条 + 底色（全部走令牌，深浅色自动适配） */
const SEVERITY_STYLES: Record<string, string> = {
  minor: 'border-l-blue bg-blue-soft',
  major: 'border-l-amber bg-amber-soft',
  critical: 'border-l-red bg-red-soft',
}
const SEVERITY_LABELS: Record<string, string> = {
  minor: '轻微',
  major: '较重',
  critical: '严重',
}
/** 严重程度 → 原文句子着色（左栏） */
const SENTENCE_TINT: Record<string, string> = {
  minor: 'border-l-blue bg-blue-soft',
  major: 'border-l-amber bg-amber-soft',
  critical: 'border-l-red bg-red-soft',
}
const SEVERITY_ORDER: Record<string, number> = { minor: 0, major: 1, critical: 2 }

const SEV_CHIPS = [
  { value: 'all', label: '全部' },
  { value: 'minor', label: '轻微' },
  { value: 'major', label: '较重' },
  { value: 'critical', label: '严重' },
] as const
const CAT_CHIPS = [
  { value: 'all', label: '全部维度' },
  { value: 'tr', label: 'TR' },
  { value: 'cc', label: 'CC' },
  { value: 'lr', label: 'LR' },
  { value: 'gra', label: 'GRA' },
] as const

type SevFilter = (typeof SEV_CHIPS)[number]['value']
type CatFilter = (typeof CAT_CHIPS)[number]['value']

interface WritingCompareProps {
  essay: WritingEssay
  index?: number
}

/**
 * 结果态核心：原文 ↔ 逐句建议对照区。
 * 左栏按句渲染原文（句子定位来自 lib/essayAlign 模糊匹配），
 * 右栏建议列表带严重度/维度筛选；两侧点击互跳并高亮。
 */
export default function WritingCompare({ essay, index = 3 }: WritingCompareProps) {
  const { content, suggestions } = essay
  const align = useMemo(() => alignSuggestions(content, suggestions), [content, suggestions])

  const [sevFilter, setSevFilter] = useState<SevFilter>('all')
  const [catFilter, setCatFilter] = useState<CatFilter>('all')
  const [activeSug, setActiveSug] = useState<number | null>(null)
  const [activeSent, setActiveSent] = useState<number | null>(null)

  const leftRef = useRef<HTMLDivElement>(null)
  const rightRef = useRef<HTMLDivElement>(null)
  const sentRefs = useRef<(HTMLDivElement | null)[]>([])
  const sugRefs = useRef<(HTMLDivElement | null)[]>([])

  // 建议下标 → 所在句子块下标（联动跳转用）
  const sugToBlock = useMemo(() => {
    const m = new Map<number, number>()
    for (const b of align.blocks) for (const i of b.suggestionIds) m.set(i, b.index)
    return m
  }, [align])

  const unmatchedSet = useMemo(() => new Set(align.unmatched), [align])

  // 组合过滤（且）：保持建议原顺序
  const filtered = useMemo(() => {
    const list: number[] = []
    suggestions.forEach((s, i) => {
      if (sevFilter !== 'all' && s.severity !== sevFilter) return
      if (catFilter !== 'all' && s.category !== catFilter) return
      list.push(i)
    })
    return list
  }, [suggestions, sevFilter, catFilter])

  /** 容器内平滑滚动到元素（只滚容器，不带动外层页面） */
  const scrollIn = useCallback((container: HTMLElement | null, el: HTMLElement | null) => {
    if (!container || !el) return
    const cRect = container.getBoundingClientRect()
    const eRect = el.getBoundingClientRect()
    container.scrollTo({
      top: container.scrollTop + (eRect.top - cRect.top) - cRect.height / 2 + eRect.height / 2,
      behavior: 'smooth',
    })
  }, [])

  /** 点击原文句子 → 右侧滚动到该句第一条（未被过滤的）建议 */
  const jumpToSentence = useCallback(
    (blockIdx: number) => {
      setActiveSent(blockIdx)
      const ids = align.blocks[blockIdx].suggestionIds.filter((i) => filtered.includes(i))
      const first = ids[0]
      if (first !== undefined) {
        setActiveSug(first)
        scrollIn(rightRef.current, sugRefs.current[first])
      } else {
        setActiveSug(null)
      }
    },
    [align, filtered, scrollIn],
  )

  /** 点击建议 → 左侧滚动到对应原文句子 */
  const jumpToSuggestion = useCallback(
    (sugIdx: number) => {
      setActiveSug(sugIdx)
      const blockIdx = sugToBlock.get(sugIdx)
      if (blockIdx !== undefined) {
        setActiveSent(blockIdx)
        scrollIn(leftRef.current, sentRefs.current[blockIdx])
      }
    },
    [sugToBlock, scrollIn],
  )

  return (
    <FeatureCard span="col-span-12" index={index}>
      <CardHead
        title="逐句建议"
        desc="点击建议定位到原文句子，点击原文句子查看对应建议"
        aside={<CountPill tone="ai">{suggestions.length} 条</CountPill>}
      />
      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-12">
        {/* 左栏：原文卡（独立边框分区，与右栏建议卡区分） */}
        <div className="xl:col-span-7">
          <div className="overflow-hidden rounded-md border border-line bg-subtle">
            <div className="flex items-center justify-between border-b border-line bg-surface px-3 py-2">
              <span className="text-sm font-medium text-ink-500">原文</span>
              <span className="text-2xs text-ink-400">{align.blocks.length} 句</span>
            </div>
            <div ref={leftRef} className="max-h-[560px] space-y-0.5 overflow-y-auto p-3">
              {align.blocks.map((b) => {
                const topSev = b.suggestionIds
                  .map((i) => suggestions[i].severity)
                  .sort((x, y) => SEVERITY_ORDER[y] - SEVERITY_ORDER[x])[0]
                const isActive = activeSent === b.index
                return (
                  <div
                    key={b.index}
                    ref={(el) => {
                      sentRefs.current[b.index] = el
                    }}
                    onClick={() => jumpToSentence(b.index)}
                    className={cn(
                      'rounded-sm px-2 py-1 transition-colors',
                      topSev
                        ? cn('cursor-pointer border-l-[3px] hover:brightness-95', SENTENCE_TINT[topSev])
                        : 'text-ink-600',
                      isActive && 'bg-ai-50 ring-1 ring-inset ring-ai-400',
                    )}
                  >
                    <span
                      className={cn(
                        'whitespace-pre-wrap text-md leading-relaxed',
                        topSev ? 'text-ink-700' : 'text-ink-600',
                      )}
                    >
                      <HighlightText text={b.text} />
                    </span>
                  </div>
                )
              })}
            </div>
          </div>
        </div>

        {/* 右栏：建议卡（独立边框分区） */}
        <div className="xl:col-span-5">
          <div className="overflow-hidden rounded-md border border-line bg-subtle">
            <div className="flex items-center justify-between border-b border-line bg-surface px-3 py-2">
              <span className="text-sm font-medium text-ink-500">建议</span>
              <CountPill>{filtered.length} / {suggestions.length} 条</CountPill>
            </div>
            <div className="p-3">
              <div className="mb-2 flex flex-wrap gap-1.5">
                {SEV_CHIPS.map((c) => {
                  const active = sevFilter === c.value
                  return (
                    <button
                      key={c.value}
                      type="button"
                      onClick={() => setSevFilter(c.value)}
                      className={cn(
                        'rounded-full px-2.5 py-1 text-sm font-medium transition-colors duration-150',
                        active
                          ? c.value === 'minor'
                            ? 'bg-blue-soft text-blue'
                            : c.value === 'major'
                              ? 'bg-amber-soft text-amber'
                              : c.value === 'critical'
                                ? 'bg-red-soft text-red'
                                : 'bg-subtle text-ink-700 ring-1 ring-inset ring-line-strong'
                          : 'bg-subtle text-ink-500 hover:bg-line hover:text-ink-700',
                      )}
                    >
                      {c.label}
                    </button>
                  )
                })}
              </div>
              <div className="mb-3">
                <ChipGroup accent="ai" options={[...CAT_CHIPS]} value={catFilter} onChange={setCatFilter} />
              </div>
              <div ref={rightRef} className="max-h-[440px] space-y-2 overflow-y-auto pr-1">
                {filtered.length === 0 ? (
                  <p className="py-6 text-center text-sm text-ink-400">当前筛选下没有建议</p>
                ) : (
                  filtered.map((i) => (
                    <SuggestionCard
                      key={i}
                      suggestion={suggestions[i]}
                      index={i}
                      active={activeSug === i}
                      unmatched={unmatchedSet.has(i)}
                      // 联动滚动仅在点击事件处理器中读取 ref，规则静态分析误报
                      // eslint-disable-next-line react-hooks/refs
                      onFocus={() => jumpToSuggestion(i)}
                    />
                  ))
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </FeatureCard>
  )
}

/* ═══ 单条建议 ═══ */
function SuggestionCard({
  suggestion,
  index,
  active,
  unmatched,
  onFocus,
}: {
  suggestion: WritingSuggestion
  index: number
  /** 联动高亮：点击原文/建议后当前条目亮起 */
  active: boolean
  /** 模糊定位失败：该句未在原文中找到对应 */
  unmatched: boolean
  onFocus: () => void
}) {
  const [open, setOpen] = useState(false)

  return (
    <motion.div
      initial={{ opacity: 0, x: -8 }}
      animate={{ opacity: 1, x: 0 }}
      transition={{ delay: 0.1 + index * 0.04, duration: 0.25, ease: EASE }}
      onClick={onFocus}
      className={cn(
        'cursor-pointer rounded-md border-l-[3px] p-3.5 transition-shadow',
        SEVERITY_STYLES[suggestion.severity],
        // hover 浮现投影：整卡可点击（联动原文），让可点击状态可感知
        'hover:shadow-card',
        active && 'ring-1 ring-inset ring-ai-400 shadow-card',
      )}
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
        {unmatched && (
          <span
            className="rounded-full bg-subtle px-2 py-0.5 text-2xs text-ink-400"
            title="未在原文中定位到该句（模型回填与原文有出入）"
          >
            未定位
          </span>
        )}
      </div>

      <p className="text-sm leading-relaxed text-ink-400 line-through">{suggestion.original}</p>
      <p className="mt-1.5 text-md font-medium leading-relaxed text-ink-900">{suggestion.suggestion}</p>

      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation()
          setOpen(!open)
        }}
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
