import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { Languages, Sparkles } from 'lucide-react'
import type { AnalysisLevel, ModelEssayAnalysisItem, ModelEssayAnalysisRecord, WritingEssay } from '@/types'
import { getAIProvider } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useIELTSStore } from '@/store/useIELTSStore'
import { cn } from '@/lib/utils'
import { CardHead, ChipGroup, CountPill, EASE, FeatureCard } from './ui'
import EssayHistoryList from './EssayHistoryList'
import HighlightText from './HighlightText'

/** 难度分级：标签 + 说明 + 卡片/标签配色（全部走令牌，深浅色自适应） */
const LEVEL_LABELS: Record<AnalysisLevel, string> = { basic: '入门', advanced: '进阶', expert: '高阶' }
const LEVEL_DESC: Record<AnalysisLevel, string> = {
  basic: '词汇与搭配',
  advanced: '句式与语法',
  expert: '衔接与论证',
}
const LEVEL_CARD: Record<AnalysisLevel, string> = {
  basic: 'border-l-blue bg-blue-soft',
  advanced: 'border-l-amber bg-amber-soft',
  expert: 'border-l-ai-500 bg-ai-50',
}
const LEVEL_BADGE: Record<AnalysisLevel, string> = {
  basic: 'bg-blue-soft text-blue',
  advanced: 'bg-amber-soft text-amber',
  expert: 'bg-ai-50 text-ai-600',
}
/** 由简入深排序基准 */
const LEVEL_ORDER: Record<AnalysisLevel, number> = { basic: 0, advanced: 1, expert: 2 }

const LEVEL_CHIPS = [
  { value: 'all', label: '全部' },
  { value: 'basic', label: '入门' },
  { value: 'advanced', label: '进阶' },
  { value: 'expert', label: '高阶' },
] as const

type LevelFilter = (typeof LEVEL_CHIPS)[number]['value']

interface EssayAnalysisProps {
  /** 当前展示的解析记录；null = 尚未生成完成（draft 为生成上下文）或记录已删除 */
  record: ModelEssayAnalysisRecord | null
  /** 生成中/失败的上下文（题目 + 范文全文） */
  draft: { topic: string; essay: string }
  generating: boolean
  error: boolean
  onRetry: () => void
  /** 返回上一级（编辑态或结果态，由父组件恢复） */
  onExit: () => void

  /* 底部历史列表（批改记录 | 范文解析 切换，默认停在解析 tab） */
  essays: WritingEssay[]
  essaysActiveId: string | null
  onOpenEssay: (id: string) => void
  onDeleteEssay: (id: string) => void
  analyses: ModelEssayAnalysisRecord[]
  activeAnalysisId: string | null
  onOpenAnalysis: (id: string) => void
  onDeleteAnalysis: (id: string) => void
}

/**
 * 范文解析详情页（写作页第三态 analysis）：
 * 总览卡 → 左右两栏（范文全文 | 解析条目，编号一一对应，点击双向联动定位）→ 历史。
 * 生成流程：进入时 items 为空 → 父组件自动调 AI 生成 → 完成后落盘 analysisRecords。
 */

/* ---------- 句子切分与定位（规则与提示词/mock 一致） ---------- */

/** 句子切分：按段落分组（保留段落间距），段内按句末标点 .!? 后跟空格/换行切分 */
function splitEssaySentences(text: string): { sentences: string[]; paraStarts: boolean[] } {
  const sentences: string[] = []
  const paraStarts: boolean[] = []
  for (const raw of text.split(/\n\s*\n/)) {
    const para = raw.trim()
    if (!para) continue
    const parts = para.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean)
    if (parts.length === 0) continue
    for (let i = 0; i < parts.length; i++) {
      sentences.push(parts[i])
      paraStarts.push(i === 0)
    }
  }
  return { sentences, paraStarts }
}

/** 摘录规范化：去首尾空白与包裹引号（匹配时容忍大小写/引号差异） */
function normalize(s: string): string {
  return s.trim().replace(/^["'“”‘’\s]+|["'“”‘’\s]+$/g, '').toLowerCase()
}

/** 将翻译文本按句子切分（中文句末标点：。！？； + 换行） */
function splitTranslationToSentences(text: string): string[] {
  return text
    .split(/(?<=[。！？；\n])\s*/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 定位一条解析所在句：优先用 AI 返回的 sentenceIndex（校验该句包含 excerpt），
 *  对不上/缺失时在全文句子里字符串匹配兜底；找不到返回 null（该条无原文标注） */
function locateSentence(item: ModelEssayAnalysisItem, sentences: string[]): number | null {
  const ex = normalize(item.excerpt)
  if (!ex) return null
  const idx = item.sentenceIndex
  if (typeof idx === 'number' && idx >= 0 && idx < sentences.length && normalize(sentences[idx]).includes(ex)) {
    return idx
  }
  const hit = sentences.findIndex((s) => normalize(s).includes(ex))
  return hit >= 0 ? hit : null
}

/* ---------- 主组件 ---------- */

export default function EssayAnalysis({
  record,
  draft,
  generating,
  error,
  onRetry,
  onExit,
  essays,
  essaysActiveId,
  onOpenEssay,
  onDeleteEssay,
  analyses,
  activeAnalysisId,
  onOpenAnalysis,
  onDeleteAnalysis,
}: EssayAnalysisProps) {
  const [levelFilter, setLevelFilter] = useState<LevelFilter>('all')
  /** 当前联动高亮的条目（items 下标）；点击左右任意一侧的标注/卡片切换 */
  const [activeIdx, setActiveIdx] = useState<number | null>(null)
  // 切换解析记录时复位联动高亮
  useEffect(() => setActiveIdx(null), [record?.id])

  /* ── 双语对照（范文全文翻译，持久化到 record.translation）── */
  const [bilingual, setBilingual] = useState(false)
  const [essayTranslation, setEssayTranslation] = useState<string | null>(null)
  const [transPending, setTransPending] = useState(false)
  const [transError, setTransError] = useState<string | null>(null)
  const updateAnalysisRecord = useIELTSStore((s) => s.updateAnalysisRecord)
  // 注意：组件 prop 已占用 record 名字（解析记录），此处必须别名
  const { record: recordInteraction } = useRecordInteraction()

  // 切换解析记录时：加载已持久化的翻译；复位联动高亮（保留 bilingual 开关状态）
  useEffect(() => {
    setActiveIdx(null)
    setTransPending(false)
    setTransError(null)
    // 从 record 恢复已有的翻译（之前翻译过则秒开）
    setEssayTranslation(record?.translation ?? null)
  }, [record?.id, record?.translation])

  /** 懒翻译：对范文全文调 AI 翻译，成功后持久化到 record */
  const translateEssay = useCallback(async () => {
    const r = record
    if (!r?.modelEssay?.trim()) return
    // 如果 record 已有翻译，直接用
    if (r.translation) {
      setEssayTranslation(r.translation)
      return
    }
    setTransPending(true)
    setTransError(null)
    try {
      const result = await recordInteraction(
        'translate',
        '范文翻译',
        getAIProvider().translate([r.modelEssay]),
        { kind: 'model-essay' },
      )
      const t = result?.[0]
      if (t?.trim()) {
        const translated = t.trim()
        setEssayTranslation(translated)
        // 持久化到 record（刷新/退出后仍保留）
        updateAnalysisRecord(r.id, { translation: translated })
      } else {
        // translate 返回空或 undefined
        console.error('[EssayAnalysis] translate returned empty:', result)
        setTransError('AI 返回了空翻译')
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      console.error('[EssayAnalysis] translate failed:', err)
      setTransError(msg)
    } finally {
      setTransPending(false)
    }
  }, [record, recordInteraction, updateAnalysisRecord])

  // 双语开启且缺翻译 → 自动补齐
  useEffect(() => {
    if (bilingual && !essayTranslation && !transPending && !transError) {
      void translateEssay()
    }
  }, [bilingual, essayTranslation, transPending, transError, translateEssay])

  // 防御排序：模型已按由简入深返回，客户端再兜底一次
  const items = useMemo(() => {
    if (!record) return []
    return [...record.items].sort((a, b) => LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level])
  }, [record])

  /**
   * 位置定位 + 编号分配：
   * - posOf[i] = 第 i 条解析所在句序号（null = 未定位）
   * - numOf[i] = 第 i 条解析的编号（按原文出现顺序，未定位的排最后）
   * - itemAtSent: 句子序号 → 解析条目下标（一个句子至多一条：提示词约束）
   */
  const located = useMemo(() => {
    if (!record) return null
    const { sentences, paraStarts } = splitEssaySentences(record.modelEssay)
    const posOf: (number | null)[] = items.map((it) => locateSentence(it, sentences))
    const order = items.map((_, i) => i).sort((a, b) => {
      const pa = posOf[a]
      const pb = posOf[b]
      if (pa === null && pb === null) return a - b
      if (pa === null) return 1
      if (pb === null) return -1
      return pa - pb
    })
    const numOf = new Array<number>(items.length)
    order.forEach((itemIdx, n) => { numOf[itemIdx] = n })
    const itemAtSent = new Map<number, number>()
    items.forEach((_, i) => { if (posOf[i] !== null) itemAtSent.set(posOf[i] as number, i) })
    return { sentences, paraStarts, posOf, numOf, itemAtSent }
  }, [record, items])

  const filtered = levelFilter === 'all' ? items : items.filter((i) => i.level === levelFilter)

  /* 左右联动滚动：左右栏各自内部滚动，scrollIntoView 只滚动所在容器 */
  const sentRefs = useRef<(HTMLDivElement | null)[]>([])
  const cardRefs = useRef<(HTMLDivElement | null)[]>([])

  const scrollToSent = (itemIdx: number) => {
    const sent = located?.posOf[itemIdx]
    if (sent === undefined || sent === null) return
    sentRefs.current[sent]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }
  const scrollToCard = (itemIdx: number) => {
    cardRefs.current[itemIdx]?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  /** 右栏条目点击 → 左栏定位该句 */
  const handleCardClick = (itemIdx: number) => {
    setActiveIdx(itemIdx)
    scrollToSent(itemIdx)
  }

  /** 左栏句子标注点击 → 右栏定位该条目（被等级筛选隐藏时先切回「全部」） */
  const handleSentClick = (sentIdx: number) => {
    const itemIdx = located?.itemAtSent.get(sentIdx)
    if (itemIdx === undefined) return
    setActiveIdx(itemIdx)
    if (levelFilter !== 'all' && items[itemIdx].level !== levelFilter) {
      setLevelFilter('all')
      // 等筛选重渲染后再滚动
      setTimeout(() => scrollToCard(itemIdx), 60)
    } else {
      scrollToCard(itemIdx)
    }
  }

  /* ═══ 生成中 / 失败态 ═══ */
  if (!record) {
    return (
      <>
        <FeatureCard span="col-span-12" index={0}>
          <CardHead
            title="范文解析"
            desc="拆解范文亮点，由简入深（入门 → 进阶 → 高阶），生成后可对照原文逐句学习"
            aside={error ? undefined : <CountPill tone="ai">解析中</CountPill>}
          />
          <div className="mt-4 rounded-md border border-line bg-subtle p-4">
            <p className="line-clamp-2 text-sm leading-relaxed text-ink-500">{draft.topic}</p>
          </div>
          <div className="mt-6 flex flex-col items-center gap-3 py-10 text-center">
            {error ? (
              <>
                <p className="text-md text-ink-500">解析失败，请重试</p>
                <button
                  onClick={onRetry}
                  className="rounded-md bg-ai-50 px-5 py-2 text-md font-medium text-ai-600 transition-colors hover:brightness-95"
                >
                  重新解析
                </button>
              </>
            ) : generating ? (
              <p className="flex items-center gap-2 text-md text-ink-400">
                <Sparkles size={15} className="animate-pulse text-ai-500" />
                正在拆解范文的亮点…
              </p>
            ) : (
              <p className="text-md text-ink-400">该解析记录已删除</p>
            )}
            <button
              onClick={onExit}
              className="text-sm text-ink-400 transition-colors hover:text-ink-700 hover:underline"
            >
              返回上一级
            </button>
          </div>
        </FeatureCard>
        <EssayHistoryList
          span="col-span-12"
          index={1}
          essays={essays}
          activeId={essaysActiveId}
          onOpen={onOpenEssay}
          onDelete={onDeleteEssay}
          analyses={analyses}
          activeAnalysisId={activeAnalysisId}
          onOpenAnalysis={onOpenAnalysis}
          onDeleteAnalysis={onDeleteAnalysis}
          maxHeight="max-h-[300px]"
        />
      </>
    )
  }

  return (
    <>
      {/* 行1：总览（主题 + 时间 + 等级分布） */}
      <FeatureCard span="col-span-12" index={0}>
        <CardHead
          title="范文解析"
          desc="拆解范文亮点，由简入深（入门 → 进阶 → 高阶）；点击条目可在左侧原文中定位对应句子"
          aside={<CountPill tone="ai">{items.length} 条</CountPill>}
        />
        <div className="mt-4">
          <p className="text-md font-medium leading-relaxed text-ink-900">{record.topic}</p>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">{record.createdAt.slice(0, 10)}</span>
            {(['basic', 'advanced', 'expert'] as const).map((lv) => (
              <span key={lv} className={cn('rounded-full px-2 py-0.5 text-xs font-medium', LEVEL_BADGE[lv])}>
                {LEVEL_LABELS[lv]} {items.filter((i) => i.level === lv).length}
              </span>
            ))}
          </div>
        </div>
      </FeatureCard>

      {/* 行2：左右两栏（xl 及以上分栏；窄屏堆叠：范文在上、解析在下） */}
      <FeatureCard span="col-span-12 xl:col-span-5" index={1} compact>
        <CardHead
          title="范文全文"
          aside={
            <div className="flex items-center gap-2">
              <CountPill>{located ? located.sentences.length : 0} 句</CountPill>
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
            </div>
          }
        />
        {bilingual ? (
          /* 双语对照：每句英文下方紧跟中文译文 */
          <div className="mt-3 max-h-[58dvh] overflow-y-auto pr-1">
            {transPending ? (
              <p className="py-6 text-center text-sm text-ink-400 animate-pulse">翻译中…</p>
            ) : transError ? (
              <div className="py-6 text-center">
                <p className="text-sm text-ink-400">翻译失败：{transError}</p>
                <button
                  onClick={() => { setTransError(null); void translateEssay() }}
                  className="mt-1 text-xs text-ai-500 hover:underline"
                >
                  重试
                </button>
              </div>
            ) : essayTranslation ? (() => {
              const zhSents = splitTranslationToSentences(essayTranslation)
              return (
                <div className="space-y-1">
                  {located?.sentences.map((s, si) => {
                    const itemIdx = located.itemAtSent.get(si)
                    const num = itemIdx !== undefined ? located.numOf[itemIdx] : undefined
                    const isActive = itemIdx !== undefined && activeIdx === itemIdx
                    const zh = zhSents[si]
                    return (
                      <div
                        key={si}
                        ref={(el) => { sentRefs.current[si] = el }}
                        className={cn(
                          'rounded-md px-2 py-1.5 transition-colors',
                          itemIdx !== undefined && 'bg-ai-50/50',
                          isActive && 'bg-ai-100 ring-1 ring-ai-400',
                        )}
                      >
                        <div className="flex items-start gap-2">
                          {num !== undefined && (
                            <button
                              onClick={() => handleSentClick(si)}
                              title={`跳转到解析 ${num + 1}`}
                              className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-ai-500 text-2xs font-bold text-white transition-colors hover:bg-ai-600"
                            >
                              {num + 1}
                            </button>
                          )}
                          <p className={cn('text-sm leading-relaxed text-ink-700', located.paraStarts[si] && 'pt-2')}>
                            <HighlightText text={s} />
                          </p>
                        </div>
                        {zh && (
                          <p className="mt-0.5 pl-7 text-sm leading-relaxed text-ink-400">
                            {zh}
                          </p>
                        )}
                      </div>
                    )
                  })}
                </div>
              )
            })() : (
              <p className="py-6 text-center text-sm text-ink-400">暂无翻译</p>
            )}
          </div>
        ) : (
        <div className="mt-3 max-h-[58dvh] overflow-y-auto pr-1">
          <div className="space-y-1">
            {located?.sentences.map((s, si) => {
              const itemIdx = located.itemAtSent.get(si)
              const num = itemIdx !== undefined ? located.numOf[itemIdx] : undefined
              const isActive = itemIdx !== undefined && activeIdx === itemIdx
              return (
                <div
                  key={si}
                  ref={(el) => { sentRefs.current[si] = el }}
                  className={cn(
                    'flex items-start gap-2 rounded-md px-2 py-1.5 transition-colors',
                    itemIdx !== undefined && 'bg-ai-50/50',
                    isActive && 'bg-ai-100 ring-1 ring-ai-400',
                  )}
                >
                  {num !== undefined && (
                    <button
                      onClick={() => handleSentClick(si)}
                      title={`跳转到解析 ${num + 1}`}
                      className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-ai-500 text-2xs font-bold text-white transition-colors hover:bg-ai-600"
                    >
                      {num + 1}
                    </button>
                  )}
                  <p
                    className={cn(
                      'text-md leading-relaxed text-ink-700',
                      located.paraStarts[si] && 'pt-2',
                    )}
                  >
                    <HighlightText text={s} />
                  </p>
                </div>
              )
            })}
            {(!located || located.sentences.length === 0) && (
              <p className="py-6 text-center text-sm text-ink-400">暂无范文内容</p>
            )}
          </div>
        </div>
        )}
      </FeatureCard>

      <FeatureCard span="col-span-12 xl:col-span-7" index={2} compact>
        <CardHead
          title="值得学习的地方"
          aside={
            <div className="flex items-center gap-2">
              <ChipGroup accent="ai" options={[...LEVEL_CHIPS]} value={levelFilter} onChange={setLevelFilter} />
              <CountPill>{filtered.length} / {items.length}</CountPill>
            </div>
          }
        />
        <div className="mt-4 max-h-[58dvh] space-y-2.5 overflow-y-auto pr-1">
          {filtered.length === 0 && (
            <p className="py-6 text-center text-sm text-ink-400">当前筛选下没有解析条目</p>
          )}
          {filtered.map((item, fi) => {
            const itemIdx = items.indexOf(item)
            return (
              <AnalysisItemCard
                key={`${item.level}-${fi}`}
                item={item}
                index={fi}
                num={located ? located.numOf[itemIdx] : undefined}
                active={activeIdx === itemIdx}
                innerRef={(el) => { cardRefs.current[itemIdx] = el }}
                onClick={() => handleCardClick(itemIdx)}
              />
            )
          })}
        </div>
      </FeatureCard>

      {/* 行3：历史（默认停在解析 tab） */}
      <EssayHistoryList
        span="col-span-12"
        index={3}
        essays={essays}
        activeId={essaysActiveId}
        onOpen={onOpenEssay}
        onDelete={onDeleteEssay}
        analyses={analyses}
        activeAnalysisId={activeAnalysisId}
        onOpenAnalysis={onOpenAnalysis}
        onDeleteAnalysis={onDeleteAnalysis}
        initialTab="analyses"
        maxHeight="max-h-[320px]"
      />
    </>
  )
}

/** 单条解析卡：编号 + 等级徽标 + 原文摘录 + 亮点说明 + 迁移建议（含可套用例句）；
 *  整卡可点击联动左侧原文 */
function AnalysisItemCard({
  item,
  index,
  num,
  active,
  innerRef,
  onClick,
}: {
  item: ModelEssayAnalysisItem
  index: number
  /** 原文编号（0 起，与左侧范文标注一致）；未定位的条目无编号 */
  num: number | undefined
  active: boolean
  innerRef: (el: HTMLDivElement | null) => void
  onClick: () => void
}) {
  return (
    <motion.div
      ref={innerRef}
      initial={{ opacity: 0, y: 8 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.08 + index * 0.05, duration: 0.25, ease: EASE }}
      role="button"
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onClick() }
      }}
      className={cn(
        'cursor-pointer rounded-md border-l-[3px] p-3.5 transition-shadow',
        LEVEL_CARD[item.level],
        active && 'shadow-card ring-2 ring-ai-400',
      )}
    >
      <div className="mb-2 flex flex-wrap items-center gap-2">
        {num !== undefined && (
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-ink-900/80 text-2xs font-bold text-white">
            {num + 1}
          </span>
        )}
        <span className={cn('rounded-full px-2 py-0.5 text-2xs font-semibold', LEVEL_BADGE[item.level])}>
          {LEVEL_LABELS[item.level]}
        </span>
        <span className="text-2xs text-ink-400">{LEVEL_DESC[item.level]}</span>
      </div>
      <p className="text-sm leading-relaxed text-ink-400 italic">"<HighlightText text={item.excerpt} />"</p>
      <p className="mt-2 text-md font-medium leading-relaxed text-ink-900">
        <span className="mr-1.5 text-ink-400">亮点：</span>
        {item.highlight}
      </p>
      <TransferText text={item.transfer} />
    </motion.div>
  )
}

/** 迁移建议：提示词规定「例句：」开头为可套用完整例句，独立成引用块突出可抄写部分 */
function TransferText({ text }: { text: string }) {
  if (!text) return null
  const idx = text.indexOf('例句：')
  if (idx < 0) {
    return <p className="mt-1.5 text-sm leading-relaxed text-ink-500">{text}</p>
  }
  return (
    <p className="mt-1.5 text-sm leading-relaxed text-ink-500">
      {text.slice(0, idx)}
      <span className="mt-1 block rounded-sm border-l-2 border-ai-400 bg-surface px-2.5 py-1.5 text-ink-700">
        “{text.slice(idx + 3)}”
      </span>
    </p>
  )
}
