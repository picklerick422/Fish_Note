import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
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
} from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import EmptyState from '@/components/shared/EmptyState'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { Button } from '@/components/ui/button'
import { SettingCard } from '@/pages/settings/controls'
import { useDailyHistoryStore } from '@/store/useDailyHistoryStore'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import { useNotesStore } from '@/store/useNotesStore'
import { cn } from '@/lib/utils'
import { COPY_FAIL_HINT, copyText } from '@/lib/clipboard'
import { notify } from '@/lib/toast'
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
  { value: 'ielts_chat', label: '雅思对话', icon: MessageSquare },
  { value: 'ielts_polish', label: '润色', icon: Wand2 },
  { value: 'memory_chat', label: '小鱼助手', icon: Sparkles },
  { value: 'summary', label: '摘要', icon: FileText },
]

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

export default function History() {
  const navigate = useNavigate()

  // ── 兼容旧 DailyRecord 和新 InteractionRecord ──
  const dailyRecords = useDailyHistoryStore((s) => s.records)
  const deleteDailyRecord = useDailyHistoryStore((s) => s.deleteRecord)
  const markDailySaved = useDailyHistoryStore((s) => s.markSaved)

  const interactions = useInteractionHistoryStore((s) => s.records)
  const deleteInteraction = useInteractionHistoryStore((s) => s.deleteRecord)
  const markInteractionSaved = useInteractionHistoryStore((s) => s.markSaved)

  const addNote = useNotesStore((s) => s.addNote)

  usePageHeader(
    {
      title: 'AI 交互记录',
      subtitle: '查看和管理所有 AI 交互历史',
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
    <motion.div
      initial={{ y: 12, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-col gap-5"
    >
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
        <motion.div initial={{ y: 8, opacity: 0 }} animate={{ y: 0, opacity: 1 }} transition={{ delay: 0.12, duration: 0.28 }}>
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
        <motion.ul className="flex flex-col gap-3" initial="hidden" animate="visible" variants={{ visible: { transition: { staggerChildren: 0.06 } } }}>
          <AnimatePresence mode="popLayout">
            {filtered.map((record) => {
              const expanded = expandedId === record.id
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
                        {(record.metadata?.style as string) && (
                          <span className={cn('inline-flex h-5 items-center rounded-full px-2 text-xs font-medium',
                            (record.metadata?.style as string) === 'detailed' ? 'bg-brand-50 text-brand-600' : 'bg-subtle text-ink-500')}>
                            {STYLE_LABEL[(record.metadata?.style as DailyStyle)]}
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
                      <div className="mt-1.5">
                        <span className="text-xs font-medium tracking-[0.04em] text-ink-400 uppercase">输入</span>
                        <p className="mt-0.5 text-body leading-5 text-ink-700 line-clamp-1">{summarize(record.input, 50) || '（无输入）'}</p>
                      </div>
                      <div className="mt-2">
                        <span className="text-xs font-medium tracking-[0.04em] text-ink-400 uppercase">输出</span>
                        <p className="mt-0.5 text-body leading-5 text-ink-700 line-clamp-1">{summarize(record.output, 80) || '（无输出）'}</p>
                      </div>
                    </button>

                    <AnimatePresence initial={false}>
                      {expanded && (
                        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }} className="overflow-hidden">
                          <div className="mt-3 space-y-3 border-t border-line pt-4">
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

      {filtered.length > 0 && (
        <motion.p initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: 0.3, duration: 0.3 }}
          className="text-center text-sm text-ink-400">
          共 {filtered.length} 条记录{allRecords.length !== filtered.length && ` / 总计 ${allRecords.length} 条`}
        </motion.p>
      )}
    </motion.div>
  )
}
