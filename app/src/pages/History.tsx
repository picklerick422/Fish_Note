import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { INNER_DURATION, INNER_STAGGER, innerDelay, innerEnter } from '@/lib/motion'
import { format } from 'date-fns'
import {
  ArrowLeft,
  CheckCircle,
  ChevronDown,
  Copy,
  Edit3,
  FileClock,
  Search,
  Trash2,
  MessageSquare,
  PenLine,
  ListTodo,
  Sparkles,
  BookOpen,
  FileText,
  ScrollText,
  Library,
  Wand2,
  Eye,
  Brain,
  Languages,
  Mic,
  Target,
  Layers,
  Plug,
  BookMarked,
} from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import EmptyState from '@/components/shared/EmptyState'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { Button } from '@/components/ui/button'
import { SettingCard } from '@/pages/settings/controls'
import { useDailyHistoryStore } from '@/store/useDailyHistoryStore'
import {
  MAX_INTERACTION_CHARS,
  MAX_INTERACTION_RECORDS,
  useInteractionHistoryStore,
} from '@/store/useInteractionHistoryStore'
import { useCaptureStore } from '@/store/useCaptureStore'
import { useNotesStore } from '@/store/useNotesStore'
import { cn } from '@/lib/utils'
import { COPY_FAIL_HINT, copyText } from '@/lib/clipboard'
import { notify } from '@/lib/toast'
import { SCREENSHOT_SYSTEM_PROMPT_ZH } from '@/ai/openaiProvider'
import {
  buildAiMergePrompt,
  buildAiMergeVerifyPrompt,
  buildDaySummaryPrompt,
  buildFramePrompt,
  buildProfilePrompt,
  buildProjectSummaryPrompt,
  buildSegmentPrompt,
} from '@/ai/memoryPrompts'
import type { DailyStyle, InteractionCategory } from '@/types'

const STYLE_LABEL: Record<DailyStyle, string> = { concise: '简洁', detailed: '详细' }

const CATEGORY_OPTIONS: Array<{ value: InteractionCategory | 'all'; label: string; icon: typeof FileClock }> = [
  { value: 'all', label: '全部', icon: FileText },
  { value: 'daily_report', label: '日报', icon: FileClock },
  { value: 'memo', label: '随手记', icon: Edit3 },
  { value: 'plan', label: '计划', icon: ListTodo },
  { value: 'report', label: '报告', icon: ScrollText },
  { value: 'knowledge', label: '知识提炼', icon: Library },
  { value: 'ielts_write', label: '写作批改', icon: PenLine },
  { value: 'ielts_vocab', label: '词汇', icon: BookOpen },
  { value: 'ielts_plan', label: '学习计划', icon: Target },
  { value: 'ielts_chat', label: '雅思对话', icon: MessageSquare },
  { value: 'ielts_speak', label: '口语', icon: Mic },
  { value: 'ielts_polish', label: '润色', icon: Wand2 },
  { value: 'memory_chat', label: '小鱼助手', icon: Sparkles },
  { value: 'memory_ai', label: '记忆整理', icon: Brain },
  { value: 'reading', label: '读书助手', icon: BookMarked },
  { value: 'translate', label: '翻译', icon: Languages },
  { value: 'vision', label: '画面识别', icon: Eye },
  { value: 'summary', label: '摘要', icon: FileText },
  { value: 'ai_test', label: '连接测试', icon: Plug },
  { value: 'other', label: '其他', icon: Layers },
]

/** 数据来源徽章：后台自动链路一眼可辨 */
const SOURCE_LABEL: Record<string, string> = {
  'auto-capture': '自动记录',
  'native-frame': '自动记录',
  'auto-capture-report': '自动日报',
  'memory-day-report': '自动日报',
  'memory-ai': '记忆后台',
  'memory-ask': '小鱼助手',
}

/** metadata.kind → 人话标签 */
const KIND_LABEL: Record<string, string> = {
  'screenshot-vision': '截屏识别',
  'frame-vision': '帧级识别',
  'day-report-ai': '日报总览增补',
  'day-comment': '日报评语',
  segment: '段级综合',
  day: '日记忆',
  profile: '画像提炼',
  project: '项目线总结',
  merge: 'AI 合并',
  'merge-verify': '合并校验',
  'vocab-card': '词汇卡生成',
  'inline-complete': '行内补全',
  'connection-test': '连接测试',
  'vision-probe': '视觉探针',
  directions: '润色方向建议',
  'polish-speech': '语音润色',
  'refine-suggestion': '完善指令示例',
  'writing-result': '写作翻译',
  'vocab-example': '例句翻译',
  'model-essay': '范文翻译',
  'summarize-book': '整书总结',
  'extend-highlight': '高亮拓展',
  'ask-book': '问书',
}

/** 提示词查看：静态提示词按 promptKind 现场取真源，不占用每条记录的体积 */
function resolvePrompt(kind: string | undefined): string | null {
  switch (kind) {
    case 'screenshot':
      return SCREENSHOT_SYSTEM_PROMPT_ZH
    case 'frame':
      return buildFramePrompt()
    case 'memory-segment':
      return buildSegmentPrompt()
    case 'memory-day':
      return buildDaySummaryPrompt()
    case 'memory-profile':
      return buildProfilePrompt()
    case 'memory-project':
      return buildProjectSummaryPrompt()
    case 'memory-merge':
      return buildAiMergePrompt()
    case 'memory-merge-verify':
      return buildAiMergeVerifyPrompt()
    default:
      return null
  }
}

function fmtTime(iso: string): string {
  return format(new Date(iso), 'yyyy年M月d日 HH:mm')
}

function summarize(text: string, maxLen: number): string {
  const plain = text.replace(/[#>*`\-|[\]()~]/g, '').replace(/\s+/g, ' ').trim()
  return plain.length > maxLen ? plain.slice(0, maxLen) + '…' : plain
}

function catLabel(cat: InteractionCategory): string {
  return CATEGORY_OPTIONS.find((o) => o.value === cat)?.label ?? cat
}

function metaString(meta: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = meta?.[key]
  return typeof value === 'string' && value ? value : undefined
}

function metaNumber(meta: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = meta?.[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function fmtDuration(ms: number | undefined): string | undefined {
  if (ms === undefined) return undefined
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}

const PAGE_SIZE = 60

export default function History() {
  const navigate = useNavigate()

  // ── 兼容旧 DailyRecord 和新 InteractionRecord ──
  const dailyRecords = useDailyHistoryStore((s) => s.records)
  const deleteDailyRecord = useDailyHistoryStore((s) => s.deleteRecord)
  const markDailySaved = useDailyHistoryStore((s) => s.markSaved)

  const interactions = useInteractionHistoryStore((s) => s.records)
  const deleteInteraction = useInteractionHistoryStore((s) => s.deleteRecord)
  const markInteractionSaved = useInteractionHistoryStore((s) => s.markSaved)

  const captures = useCaptureStore((s) => s.records)
  const addNote = useNotesStore((s) => s.addNote)

  usePageHeader(
    {
      title: 'AI 交互记录',
      subtitle: '所有与大模型的交互都会记录在这里，包括自动记录的画面识别、记忆整理等后台调用',
      // 从设置页「AI 交互记录」跳入，提供返回入口
      actions: (
        <button
          type="button"
          onClick={() => navigate('/settings')}
          className="flex h-7 items-center gap-1.5 rounded-sm px-3 text-sm font-medium text-ink-500 transition-colors hover:bg-subtle hover:text-ink-900"
        >
          <ArrowLeft size={15} />
          返回设置
        </button>
      ),
    },
    [navigate],
  )

  const [expandedId, setExpandedId] = useState<string | null>()
  const [query, setQuery] = useState('')
  const [activeFilter, setActiveFilter] = useState<InteractionCategory | 'all'>('all')
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE)
  const [promptOpenId, setPromptOpenId] = useState<string | null>(null)

  // 筛选变化后回到第一页，避免「加载更多」把新筛选的列表拉得很长
  useEffect(() => {
    setVisibleCount(PAGE_SIZE)
    setPromptOpenId(null)
  }, [query, activeFilter])

  /** 自动记录的画面缩略图（按 captureId 回查；缩略图有配额，过期就只显示文字） */
  const thumbMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const c of captures) {
      if (c.screenshotThumb) map.set(c.id, c.screenshotThumb)
    }
    return map
  }, [captures])

  /* ── 合并数据 ──
   * 每条记录显式带上 source，标明它来自哪个 store。
   * 原先删除/标记已存靠「id 是否存在于 interactions 里」反推来源，
   * 一旦两个 store 出现同 id（迁移期完全可能）就会删错 store 的数据。 */
  const allRecords = useMemo(() => {
    const interactionRecords = interactions.map((r) => ({
      id: r.id,
      source: 'interaction' as const,
      category: r.category,
      input: r.input, output: r.output, saved: r.saved, createdAt: r.createdAt,
      metadata: r.metadata,
    }))
    // 合并旧 DailyRecord（避免重复）
    const existingIds = new Set(interactionRecords.map((r) => r.id))
    const legacyRecords = dailyRecords
      .filter((r) => !existingIds.has(r.id))
      .map((r) => ({
        id: r.id,
        source: 'daily' as const,
        category: 'daily_report' as InteractionCategory,
        input: r.input,
        output: r.output,
        saved: r.saved,
        createdAt: r.createdAt,
        metadata: r.style ? { style: r.style } as Record<string, unknown> : undefined,
      }))
    return [...interactionRecords, ...legacyRecords].sort(
      (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
    )
  }, [interactions, dailyRecords])

  /* ── 过滤 ── */
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return allRecords.filter((r) => {
      if (activeFilter !== 'all' && r.category !== activeFilter) return false
      if (q) {
        const hay = `${r.input}\n${r.output}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [allRecords, query, activeFilter])

  /* ── 分页：记录可能上千条，先渲染前 N 条，避免一次性展开全部卡片 ── */
  const visibleRecords = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount])

  const toggleExpand = (id: string) => setExpandedId((prev) => (prev === id ? null : id))

  const handleCopyOutput = async (record: typeof allRecords[number]) => {
    const ok = await copyText(record.output)
    if (ok) notify.success('已复制输出内容')
    else notify.error(COPY_FAIL_HINT)
  }

  const handleDelete = (record: typeof allRecords[number]) => {
    if (record.source === 'daily') {
      deleteDailyRecord(record.id)
    } else {
      deleteInteraction(record.id)
    }
    // undo 恢复统一写入 interaction store（新记录不再进 legacy daily store）
    notify.undo('已删除记录', () => {
      useInteractionHistoryStore.getState().addRecord({
        category: record.category,
        input: record.input,
        output: record.output,
        metadata: record.metadata,
      })
    })
    if (expandedId === record.id) setExpandedId(null)
  }

  const handleReEdit = (record: typeof allRecords[number]) => {
    const note = addNote({
      title: `${catLabel(record.category)} - ${format(new Date(record.createdAt), 'M月d日')}`,
      contentMarkdown: record.output,
      kind: record.category === 'plan' ? 'plan' : record.category === 'memo' ? 'memo' : 'daily',
      tags: [catLabel(record.category)],
      aiGenerated: true,
    })
    if (record.source === 'daily') markDailySaved(record.id)
    else markInteractionSaved(record.id)
    navigate(`/notes?open=${note.id}`)
  }

  return (
    <div className="flex flex-col gap-5">
      {/* 分类 Tabs + 搜索 */}
      <SettingCard>
        <div className="flex flex-wrap items-center gap-2 mb-3">
          {CATEGORY_OPTIONS.map((cat) => {
            const Icon = cat.icon
            return (
              <button
                key={cat.value}
                onClick={() => setActiveFilter(cat.value)}
                aria-pressed={activeFilter === cat.value}
                className={cn(
                  'flex items-center gap-1 rounded-full px-2.5 py-1 text-sm font-medium transition-colors',
                  activeFilter === cat.value
                    ? 'bg-ai-100 text-ai-600'
                    : 'bg-subtle text-ink-500 hover:bg-line hover:text-ink-700',
                )}
              >
                <Icon size={11} />
                {cat.label}
              </button>
            )
          })}
        </div>
        <div className="relative flex-1">
          <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索输入或输出内容…"
            className="h-[38px] w-full rounded-sm border border-line-strong bg-surface pl-9 pr-3 text-body text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-500"
          />
        </div>
      </SettingCard>

      {/* 列表 */}
      {filtered.length === 0 ? (
        <motion.div {...innerEnter(1)}>
          {allRecords.length === 0 ? (
            <EmptyState image="./empty-notes.svg" imageWidth={180} title="还没有交互记录" description="使用 AI 功能后，所有交互记录会出现在这里" className="py-16" />
          ) : (
            <EmptyState
              image="./empty-search.svg"
              imageWidth={180}
              title="未找到匹配记录"
              description={query.trim() ? `没有匹配「${query.trim()}」的记录，换个关键词试试` : '没有符合当前分类的记录，换个分类看看'}
              action={
                activeFilter !== 'all' || query.trim()
                  ? <Button className="h-9 rounded-sm" onClick={() => { setQuery(''); setActiveFilter('all') }}>清除筛选</Button>
                  : undefined
              }
              className="py-16"
            />
          )}
        </motion.div>
      ) : (
        <motion.ul className="flex flex-col gap-3" initial="hidden" animate="visible" variants={{ visible: { transition: { staggerChildren: INNER_STAGGER } } }}>
          <AnimatePresence mode="popLayout">
            {visibleRecords.map((record) => {
              const expanded = expandedId === record.id
              const failed = record.metadata?.ok === false
              const kindLabel = KIND_LABEL[metaString(record.metadata, 'kind') ?? ''] ?? undefined
              const sourceLabel = SOURCE_LABEL[metaString(record.metadata, 'source') ?? ''] ?? undefined
              const model = metaString(record.metadata, 'model')
              const duration = fmtDuration(metaNumber(record.metadata, 'durationMs'))
              const tokens = metaNumber(record.metadata, 'tokens')
              const errorText = metaString(record.metadata, 'error')
              const prompt = resolvePrompt(metaString(record.metadata, 'promptKind'))
              const captureId = metaString(record.metadata, 'captureId')
              const thumb = captureId ? thumbMap.get(captureId) : undefined
              const promptOpen = promptOpenId === record.id
              return (
                <motion.li key={record.id} layout="position" initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }}
                  exit={{ height: 0, opacity: 0, marginBottom: 0, overflow: 'hidden', transition: { duration: 0.24 } }}
                  transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}>
                  <SettingCard className="overflow-hidden">
                    <button type="button" onClick={() => toggleExpand(record.id)} className="w-full text-left">
                      <div className="flex items-center gap-2">
                        <span className="inline-flex items-center gap-1 rounded-full bg-ai-50 px-2 py-0.5 text-xs font-medium text-ai-600">
                          {catLabel(record.category)}
                        </span>
                        <span className="flex items-center gap-1.5 text-sm text-ink-400">
                          <FileClock size={13} />
                          {fmtTime(record.createdAt)}
                        </span>
                        {sourceLabel && (
                          <span className="inline-flex h-5 items-center rounded-full bg-subtle px-2 text-xs font-medium text-ink-500">
                            {sourceLabel}
                          </span>
                        )}
                        {kindLabel && (
                          <span className="hidden h-5 items-center rounded-full bg-subtle px-2 text-xs font-medium text-ink-500 sm:inline-flex">
                            {kindLabel}
                          </span>
                        )}
                        {(record.metadata?.style as string) && (
                          <span className={cn('inline-flex h-5 items-center rounded-full px-2 text-xs font-medium',
                            (record.metadata?.style as string) === 'detailed' ? 'bg-brand-50 text-brand-600' : 'bg-subtle text-ink-500')}>
                            {STYLE_LABEL[(record.metadata?.style as DailyStyle)]}
                          </span>
                        )}
                        {failed && (
                          <span className="inline-flex items-center gap-1 rounded-full bg-red-soft px-2 py-0.5 text-xs font-medium text-red">
                            失败
                          </span>
                        )}
                        {record.saved && (
                          <span className="inline-flex items-center gap-1 text-sm text-brand-600">
                            <CheckCircle size={12} />已保存
                          </span>
                        )}
                        <span className="flex-1" />
                        <motion.span animate={{ rotate: expanded ? 180 : 0 }} transition={{ duration: 0.2 }}
                          className="flex h-6 w-6 items-center justify-center rounded-sm text-ink-400">
                          <ChevronDown size={15} />
                        </motion.span>
                      </div>
                      {/* 折叠态才显示输入/输出摘要；展开后由「完整输入/输出」承载，避免重复 */}
                      {!expanded && (
                        <>
                          <div className="mt-1.5">
                            <span className="text-xs font-medium tracking-[0.04em] text-ink-400 uppercase">输入</span>
                            <p className="mt-0.5 text-body leading-5 text-ink-700 line-clamp-1">{summarize(record.input, 50) || '（无输入）'}</p>
                          </div>
                          <div className="mt-2">
                            <span className="text-xs font-medium tracking-[0.04em] text-ink-400 uppercase">输出</span>
                            <p className="mt-0.5 text-body leading-5 text-ink-700 line-clamp-1">{summarize(record.output, 80) || '（无输出）'}</p>
                          </div>
                        </>
                      )}
                    </button>

                    <AnimatePresence initial={false}>
                      {expanded && (
                        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
                          <div className="mt-3 space-y-3 border-t border-line pt-4">
                            {/* 调用元信息：模型 / 耗时 / tokens / 来源 */}
                            {(model || duration || tokens || kindLabel || sourceLabel) && (
                              <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-400">
                                {model && <span className="rounded-full bg-subtle px-2 py-0.5">模型 {model}</span>}
                                {kindLabel && <span className="rounded-full bg-subtle px-2 py-0.5">{kindLabel}</span>}
                                {sourceLabel && <span className="rounded-full bg-subtle px-2 py-0.5">{sourceLabel}</span>}
                                {duration && <span className="rounded-full bg-subtle px-2 py-0.5">耗时 {duration}</span>}
                                {tokens !== undefined && <span className="rounded-full bg-subtle px-2 py-0.5">{tokens} tokens</span>}
                              </div>
                            )}
                            {errorText && (
                              <div className="rounded-md border border-red/30 bg-red-soft px-3 py-2 text-sm leading-relaxed text-red whitespace-pre-wrap">
                                {errorText}
                              </div>
                            )}
                            {thumb && (
                              <div>
                                <span className="text-xs font-medium tracking-[0.04em] text-ink-400 uppercase">识别画面</span>
                                <img src={thumb} alt="自动记录画面" className="mt-1 max-h-64 rounded-md border border-line object-contain" />
                              </div>
                            )}
                            <div>
                              <span className="text-xs font-medium tracking-[0.04em] text-ink-400 uppercase">完整输入</span>
                              <div className="mt-1 rounded-md border border-line bg-subtle px-3 py-2.5 text-body leading-relaxed text-ink-700 whitespace-pre-wrap">
                                {record.input || '（无输入）'}
                              </div>
                            </div>
                            <div>
                              <span className="text-xs font-medium tracking-[0.04em] text-ink-400 uppercase">完整输出</span>
                              <div className="mt-1 rounded-md border border-line bg-subtle px-3 py-2.5">
                                <MarkdownRenderer className="text-body">{record.output || '（无输出）'}</MarkdownRenderer>
                              </div>
                            </div>
                            {prompt && (
                              <div>
                                <Button variant="outline" size="sm" className="h-8 gap-1.5 rounded-sm text-sm"
                                  onClick={() => setPromptOpenId((prev) => (prev === record.id ? null : record.id))}>
                                  <ScrollText size={13} />{promptOpen ? '收起提示词' : '查看提示词'}
                                </Button>
                                {promptOpen && (
                                  <div className="mt-2 max-h-72 overflow-auto rounded-md border border-line bg-subtle px-3 py-2.5 text-sm leading-relaxed text-ink-600 whitespace-pre-wrap">
                                    {prompt}
                                  </div>
                                )}
                              </div>
                            )}
                            <div className="flex items-center gap-2 pt-1">
                              <Button variant="outline" size="sm" className="h-8 gap-1.5 rounded-sm text-sm" onClick={() => handleReEdit(record)}>
                                <Edit3 size={13} />重新编辑
                              </Button>
                              <Button variant="outline" size="sm" className="h-8 gap-1.5 rounded-sm text-sm" onClick={() => void handleCopyOutput(record)}>
                                <Copy size={13} />复制输出
                              </Button>
                              <span className="flex-1" />
                              <Button variant="ghost" size="sm" className="h-8 gap-1.5 rounded-sm text-sm text-red hover:bg-red-soft hover:text-red"
                                onClick={() => handleDelete(record)}>
                                <Trash2 size={13} />删除
                              </Button>
                            </div>
                          </div>
                        </motion.div>
                      )}
                    </AnimatePresence>
                  </SettingCard>
                </motion.li>
              )
            })}
          </AnimatePresence>
        </motion.ul>
      )}

      {filtered.length > visibleRecords.length && (
        <div className="flex justify-center">
          <Button variant="outline" className="h-9 rounded-sm" onClick={() => setVisibleCount((n) => n + PAGE_SIZE)}>
            加载更多（还有 {filtered.length - visibleRecords.length} 条）
          </Button>
        </div>
      )}

      {filtered.length > 0 && (
        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: innerDelay(3), duration: INNER_DURATION }}
          className="flex flex-col items-center gap-1">
          <p className="text-center text-sm text-ink-400">
            共 {filtered.length} 条记录{allRecords.length !== filtered.length && ` / 总计 ${allRecords.length} 条`}
          </p>
          <p className="text-center text-xs text-ink-300">
            记录保留最近 {MAX_INTERACTION_RECORDS} 条（约 {Math.round(MAX_INTERACTION_CHARS / 10000)} 万字），超出后自动清理最旧记录
          </p>
        </motion.div>
      )}
    </div>
  )
}
