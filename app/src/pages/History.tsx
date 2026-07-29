import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { format } from 'date-fns'
import {
  CheckCircle,
  ChevronDown,
  Copy,
  Edit3,
  FileClock,
  Search,
  Trash2,
} from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import EmptyState from '@/components/shared/EmptyState'
import MarkdownRenderer from '@/components/shared/MarkdownRenderer'
import { Button } from '@/components/ui/button'
import { SettingCard, SgSwitch } from '@/pages/settings/controls'
import { useDailyHistoryStore } from '@/store/useDailyHistoryStore'
import { useNotesStore } from '@/store/useNotesStore'
import { cn } from '@/lib/utils'
import { notify } from '@/lib/toast'
import type { DailyRecord, DailyStyle } from '@/types'

const STYLE_LABEL: Record<DailyStyle, string> = {
  concise: '简洁',
  detailed: '详细',
}

/** 格式化友好的中文时间 */
function fmtTime(iso: string): string {
  const d = new Date(iso)
  return format(d, 'yyyy年M月d日 HH:mm')
}

/** 截取文本前 n 个字符，去除 Markdown 标记 */
function summarize(text: string, maxLen: number): string {
  const plain = text
    .replace(/[#>*`\-|[\]()~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length > maxLen ? plain.slice(0, maxLen) + '…' : plain
}

export default function History() {
  const navigate = useNavigate()
  const records = useDailyHistoryStore((s) => s.records)
  const deleteRecord = useDailyHistoryStore((s) => s.deleteRecord)
  const markSaved = useDailyHistoryStore((s) => s.markSaved)
  const addNote = useNotesStore((s) => s.addNote)

  usePageHeader({
    title: 'AI 日报记录',
    subtitle: '查看和管理 AI 生成的日报历史',
  })

  const [expandedId, setExpandedId] = useState<string | null>()
  const [query, setQuery] = useState('')
  const [onlySaved, setOnlySaved] = useState(false)

  /* ---------- 过滤 + 排序 ---------- */

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return records
      .filter((r) => {
        if (onlySaved && !r.saved) return false
        if (q) {
          const hay = `${r.input}\n${r.output}`.toLowerCase()
          if (!hay.includes(q)) return false
        }
        return true
      })
      .sort(
        (a, b) =>
          new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
      )
  }, [records, query, onlySaved])

  /* ---------- 操作 ---------- */

  const toggleExpand = (id: string) =>
    setExpandedId((prev) => (prev === id ? null : id))

  const handleCopyOutput = (record: DailyRecord) => {
    navigator.clipboard.writeText(record.output).then(
      () => notify.success('已复制输出内容'),
      () => notify.error('复制失败'),
    )
  }

  const handleDelete = (record: DailyRecord) => {
    deleteRecord(record.id)
    if (expandedId === record.id) setExpandedId(null)
    notify.success('已删除记录')
  }

  const handleReEdit = (record: DailyRecord) => {
    // 先创建一条便签，再跳转到编辑
    const note = addNote({
      title: `AI 日报 - ${format(new Date(record.createdAt), 'M月d日')}`,
      contentMarkdown: record.output,
      kind: 'daily',
      tags: ['AI日报'],
      aiGenerated: true,
    })
    // 标记原记录为已保存
    if (!record.saved) markSaved(record.id)
    navigate(`/notes?open=${note.id}`)
  }

  /* ---------- 渲染 ---------- */

  return (
    <motion.div
      initial={{ y: 12, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-col gap-5"
    >
      {/* 搜索 + 筛选 */}
      <SettingCard>
        <div className="flex flex-wrap items-center gap-3">
          {/* 搜索框 */}
          <div className="relative flex-1 min-w-[200px]">
            <Search
              size={15}
              className="absolute left-3 top-1/2 -translate-y-1/2 text-ink-400"
            />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索输入或输出内容…"
              spellCheck={false}
              className="h-[38px] w-full rounded-r-sm border border-line-strong bg-surface pl-9 pr-3 text-[13px] text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-500"
            />
          </div>

          {/* 仅显示已保存 */}
          <label className="flex items-center gap-2 whitespace-nowrap text-[13px] text-ink-600">
            <SgSwitch
              checked={onlySaved}
              onChange={setOnlySaved}
              aria-label="仅显示已保存"
            />
            仅显示已保存
          </label>
        </div>
      </SettingCard>

      {/* 列表 */}
      {filtered.length === 0 ? (
        <motion.div
          initial={{ y: 8, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ delay: 0.12, duration: 0.28 }}
        >
          {records.length === 0 ? (
            <EmptyState
              image="./empty-notes.svg"
              imageWidth={180}
              title="还没有日报记录"
              description="使用 AI 生成日报后，历史记录会出现在这里"
              className="py-16"
            />
          ) : (
            <EmptyState
              image="./empty-search.svg"
              imageWidth={180}
              title="未找到匹配记录"
              description={
                onlySaved
                  ? '没有已保存的记录，试试关闭筛选开关'
                  : '没有匹配「' + query + '」的记录，换个关键词试试'
              }
              action={
                (onlySaved || query) ? (
                  <Button
                    className="h-9 rounded-r-sm"
                    onClick={() => {
                      setQuery('')
                      setOnlySaved(false)
                    }}
                  >
                    清除筛选
                  </Button>
                ) : undefined
              }
              className="py-16"
            />
          )}
        </motion.div>
      ) : (
        <motion.ul
          className="flex flex-col gap-3"
          initial="hidden"
          animate="visible"
          variants={{ visible: { transition: { staggerChildren: 0.06 } } }}
        >
          <AnimatePresence mode="popLayout">
            {filtered.map((record) => {
              const expanded = expandedId === record.id
              return (
                <motion.li
                  key={record.id}
                  layout="position"
                  initial={{ y: 8, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={{
                    height: 0,
                    opacity: 0,
                    marginBottom: 0,
                    overflow: 'hidden',
                    transition: { duration: 0.24 },
                  }}
                  transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
                >
                  <SettingCard className="overflow-hidden">
                    {/* 折叠摘要行 */}
                    <button
                      type="button"
                      onClick={() => toggleExpand(record.id)}
                      className="w-full text-left"
                    >
                      {/* 行 1：时间 + 风格 + 已保存 */}
                      <div className="flex items-center gap-2">
                        <span className="flex items-center gap-1.5 text-[12px] text-ink-400">
                          <FileClock size={13} />
                          {fmtTime(record.createdAt)}
                        </span>

                        {record.style && (
                          <span
                            className={cn(
                              'inline-flex h-5 items-center rounded-r-pill px-2 text-[11px] font-medium',
                              record.style === 'detailed'
                                ? 'bg-brand-50 text-brand-600'
                                : 'bg-subtle text-ink-500',
                            )}
                          >
                            {STYLE_LABEL[record.style]}
                          </span>
                        )}

                        {record.saved && (
                          <span className="inline-flex items-center gap-1 text-[12px] text-brand-600">
                            <CheckCircle size={12} />
                            已保存
                          </span>
                        )}

                        <span className="flex-1" />

                        <motion.span
                          animate={{ rotate: expanded ? 180 : 0 }}
                          transition={{ duration: 0.2 }}
                          className="flex h-6 w-6 items-center justify-center rounded-r-sm text-ink-400"
                        >
                          <ChevronDown size={15} />
                        </motion.span>
                      </div>

                      {/* 行 2：输入摘要 */}
                      <div className="mt-1.5">
                        <span className="text-[11px] font-medium tracking-[0.04em] text-ink-400 uppercase">
                          输入
                        </span>
                        <p className="mt-0.5 text-[13px] leading-5 text-ink-700 line-clamp-1">
                          {summarize(record.input, 50) || '（无输入）'}
                        </p>
                      </div>

                      {/* 行 3：输出摘要 */}
                      <div className="mt-2">
                        <span className="text-[11px] font-medium tracking-[0.04em] text-ink-400 uppercase">
                          输出
                        </span>
                        <p className="mt-0.5 text-[13px] leading-5 text-ink-600 line-clamp-1">
                          {summarize(record.output, 80) || '（无输出）'}
                        </p>
                      </div>
                    </button>

                    {/* 展开完整内容 */}
                    <AnimatePresence initial={false}>
                      {expanded && (
                        <motion.div
                          initial={{ height: 0, opacity: 0 }}
                          animate={{ height: 'auto', opacity: 1 }}
                          exit={{ height: 0, opacity: 0 }}
                          transition={{
                            duration: 0.28,
                            ease: [0.16, 1, 0.3, 1],
                          }}
                          className="overflow-hidden"
                        >
                          <div className="mt-3 space-y-3 border-t border-line pt-4">
                            {/* 完整输入 */}
                            <div>
                              <span className="text-[11px] font-medium tracking-[0.04em] text-ink-400 uppercase">
                                完整输入
                              </span>
                              <div className="mt-1 rounded-r-md border border-line bg-subtle px-3 py-2.5 text-[13px] leading-relaxed text-ink-700 whitespace-pre-wrap">
                                {record.input || '（无输入）'}
                              </div>
                            </div>

                            {/* 完整输出 */}
                            <div>
                              <span className="text-[11px] font-medium tracking-[0.04em] text-ink-400 uppercase">
                                完整输出
                              </span>
                              <div className="mt-1 rounded-r-md border border-line bg-subtle px-3 py-2.5">
                                <MarkdownRenderer className="text-[13px]">
                                  {record.output || '（无输出）'}
                                </MarkdownRenderer>
                              </div>
                            </div>

                            {/* 操作按钮 */}
                            <div className="flex items-center gap-2 pt-1">
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-8 gap-1.5 rounded-r-sm text-[12px]"
                                onClick={() => handleReEdit(record)}
                              >
                                <Edit3 size={13} />
                                重新编辑
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                className="h-8 gap-1.5 rounded-r-sm text-[12px]"
                                onClick={() => handleCopyOutput(record)}
                              >
                                <Copy size={13} />
                                复制输出
                              </Button>
                              <span className="flex-1" />
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-8 gap-1.5 rounded-r-sm text-[12px] text-red hover:bg-red-soft hover:text-red"
                                onClick={() => handleDelete(record)}
                              >
                                <Trash2 size={13} />
                                删除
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

      {/* 底部分割与总数 */}
      {filtered.length > 0 && (
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.3, duration: 0.3 }}
          className="text-center text-[12px] text-ink-400"
        >
          共 {filtered.length} 条记录
          {records.length !== filtered.length &&
            ` / 总计 ${records.length} 条`}
        </motion.p>
      )}
    </motion.div>
  )
}
