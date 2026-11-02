import { useMemo, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Check, ChevronDown, Search } from 'lucide-react'
import AISparkleButton from '@/components/shared/AISparkleButton'
import EmptyState from '@/components/shared/EmptyState'
import SegmentedControl from '@/components/shared/SegmentedControl'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import type { Report, ReportType } from '@/types'
import { wordCount } from '@/lib/date'
import ReportCard from './ReportCard'
import AutoReportStack from './AutoReportStack'
import MemoryPendingBar from './MemoryPendingBar'
import { isAutoReport } from './reportUtils'

type TypeFilter = ReportType | 'all'
type SortKey = 'newest' | 'oldest' | 'words'
type ViewMode = 'grid' | 'list'

const SORT_LABELS: Record<SortKey, string> = {
  newest: '最新优先',
  oldest: '最早优先',
  words: '字数最多',
}

/** 筛选下拉（年份 / 排序通用）：白底 r-sm + shadow-pop，选中项绿 ✓ */
function FilterDropdown({
  label,
  options,
  value,
  onChange,
}: {
  label: string
  options: Array<{ value: string; label: string }>
  value: string
  onChange: (v: string) => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex h-9 items-center gap-1.5 rounded-sm border border-line bg-surface px-3 text-body text-ink-700 shadow-btn transition-colors duration-150 hover:border-line-strong"
        >
          {label}
          <ChevronDown size={14} className="text-ink-400" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[120px] rounded-md border-line bg-surface shadow-pop">
        {options.map((opt) => (
          <DropdownMenuItem key={opt.value} className="justify-between gap-2 text-body" onClick={() => onChange(opt.value)}>
            {opt.label}
            {opt.value === value && <Check size={14} className="text-brand-600" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface ReportListProps {
  /** 全部报告（含自动记录；列表内部按 isAutoReport 区分） */
  reports: Report[]
  /** 自动记录日报（收录）：独立成堆，不参与筛选/搜索/统计 */
  autoReports: Report[]
  highlightId?: string | null
  onOpen: (report: Report) => void
  onOpenArchive: (report: Report) => void
  onRegenerate: (report: Report) => void
  onDelete: (report: Report) => void
  onGenerate: () => void
}

/** A. 报告列表：自动记录收录堆（顶部）+ 筛选行 + 卡片网格/列表 + 空态（reports.md §A / 收录形态） */
export default function ReportList({
  reports,
  autoReports,
  highlightId,
  onOpen,
  onOpenArchive,
  onRegenerate,
  onDelete,
  onGenerate,
}: ReportListProps) {
  const [type, setType] = useState<TypeFilter>('all')
  const [year, setYear] = useState<string>('all')
  const [sort, setSort] = useState<SortKey>('newest')
  const [view, setView] = useState<ViewMode>('grid')
  const [query, setQuery] = useState('')

  /** 筛选/搜索/统计只作用于手动生成的报告（Q9）：自动记录日报走卡片堆 */
  const manualReports = useMemo(() => reports.filter((r) => !isAutoReport(r)), [reports])

  const counts = useMemo(() => {
    const c = { all: manualReports.length, daily: 0, weekly: 0, monthly: 0 }
    for (const r of manualReports) c[r.type] += 1
    return c
  }, [manualReports])

  const years = useMemo(() => {
    const set = new Set<string>()
    for (const r of manualReports) set.add(String(new Date(r.createdAt).getFullYear()))
    return [...set].sort((a, b) => Number(b) - Number(a))
  }, [manualReports])

  // 是否有生效的筛选（用于空态提示「清除筛选」）
  const hasFilter = type !== 'all' || year !== 'all' || query.trim() !== ''

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = manualReports.filter((r) => {
      if (type !== 'all' && r.type !== type) return false
      if (year !== 'all' && String(new Date(r.createdAt).getFullYear()) !== year) return false
      if (q && !`${r.title}\n${r.contentMarkdown}`.toLowerCase().includes(q)) return false
      return true
    })
    return [...list].sort((a, b) => {
      if (sort === 'oldest') return a.createdAt.localeCompare(b.createdAt)
      if (sort === 'words') return wordCount(b.contentMarkdown) - wordCount(a.contentMarkdown)
      return b.createdAt.localeCompare(a.createdAt)
    })
  }, [manualReports, type, year, query, sort])

  if (manualReports.length === 0 && autoReports.length === 0) {
    return (
      <div>
        <MemoryPendingBar />
        <EmptyState
          image="./empty-reports.svg"
          imageWidth={280}
          title="还没有报告"
          description="写几条便签后，点击下方按钮让 AI 帮你汇总成日报。日报积累多了，还能生成周报和月报。"
          action={<AISparkleButton onClick={onGenerate}>生成第一篇报告</AISparkleButton>}
          className="py-20"
        />
      </div>
    )
  }

  /** 只有自动记录日报时收敛成一行提示，不铺开筛选行与网格（Q9） */
  const onlyAuto = manualReports.length === 0

  return (
    <div>
      {/* 顶部：今日记忆待确认条（记忆接管日报时出现） */}
      <MemoryPendingBar />

      {/* A.0 自动记录收录：一张卡高度的卡片堆（Q4/Q5） */}
      {autoReports.length > 0 && (
        <motion.section
          initial={{ y: 8, opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
          aria-label="自动记录日报收录"
        >
          <div className="flex items-center gap-2 text-sm font-medium tracking-[0.02em] text-ink-400">
            <span className="h-1.5 w-1.5 rounded-full bg-brand-500" aria-hidden />
            自动记录 · 已收录 {autoReports.length} 天
          </div>
          <div className="mt-2.5">
            <AutoReportStack reports={autoReports} onOpen={onOpenArchive} />
          </div>
        </motion.section>
      )}

      {onlyAuto ? (
        autoReports.length > 0 && (
          <div className="mt-8 flex flex-wrap items-center gap-2 text-sm tracking-[0.02em] text-ink-400">
            <span>还没有手动生成的报告。</span>
            <button
              type="button"
              onClick={onGenerate}
              className="font-medium text-brand-600 transition-colors duration-150 hover:text-brand-700"
            >
              生成一篇
            </button>
            <span>· 自动记录每天帮你汇总，无需手动生成</span>
          </div>
        )
      ) : (
        <>
          {/* A.1 筛选行（只筛手动报告） */}
          <motion.div
            initial={{ y: 8, opacity: 0 }}
            animate={{ y: 0, opacity: 1 }}
            transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
            className={autoReports.length > 0 ? 'mt-8 flex flex-wrap items-center justify-between gap-3' : 'flex flex-wrap items-center justify-between gap-3'}
          >
        <div className="flex flex-wrap items-center gap-3">
          <SegmentedControl<TypeFilter>
            options={[
              { value: 'all', label: `全部 ${counts.all}` },
              { value: 'daily', label: `日报 ${counts.daily}` },
              { value: 'weekly', label: `周报 ${counts.weekly}` },
              { value: 'monthly', label: `月报 ${counts.monthly}` },
            ]}
            value={type}
            onChange={setType}
          />
          {years.length > 0 && (
            <FilterDropdown
              label={year === 'all' ? '全部年份' : `${year} 年`}
              options={[{ value: 'all', label: '全部年份' }, ...years.map((y) => ({ value: y, label: `${y} 年` }))]}
              value={year}
              onChange={setYear}
            />
          )}
        </div>
        <div className="flex flex-wrap items-center gap-3">
          {/* 搜索 */}
          <div className="relative">
            <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索报告…"
              aria-label="搜索报告"
              className="h-9 w-[180px] rounded-sm border border-line bg-surface pl-8 pr-3 text-body text-ink-900 shadow-card outline-none transition-[border-color,box-shadow] duration-150 placeholder:text-ink-400 focus:border-brand-500 focus:shadow-[0_0_0_3px_var(--brand-100)]"
            />
          </div>
          <FilterDropdown
            label={SORT_LABELS[sort]}
            options={(Object.keys(SORT_LABELS) as SortKey[]).map((k) => ({ value: k, label: SORT_LABELS[k] }))}
            value={sort}
            onChange={(v) => setSort(v as SortKey)}
          />
          <SegmentedControl<ViewMode>
            options={[
              { value: 'grid', label: '网格' },
              { value: 'list', label: '列表' },
            ]}
            value={view}
            onChange={setView}
            size="sm"
          />
        </div>
      </motion.div>

      {/* A.2 卡片网格 / 列表 */}
      {filtered.length === 0 ? (
        <EmptyState
          image="./empty-search.svg"
          imageWidth={220}
          title="没有找到匹配的报告"
          description={hasFilter ? '试试调整类型、年份或搜索关键词' : '还没有生成过报告'}
          className="py-16"
          action={
            hasFilter ? (
              <button
                type="button"
                onClick={() => { setType('all'); setYear('all'); setQuery('') }}
                className="h-9 rounded-sm px-4 text-md font-medium text-brand-600 transition-colors duration-150 hover:bg-brand-50"
              >
                清除筛选
              </button>
            ) : undefined
          }
        />
      ) : (
        /* 网格/列表切换：容器 key=view 整体淡入淡出，卡片零入场（避免全部卡片同时飞入/退出抽搐）。
           单卡删除仍走内层 AnimatePresence 的高度收起 + layout 补位。 */
        <AnimatePresence mode="wait" initial={false}>
          <motion.div
            key={view}
            initial={{ opacity: 0, y: 6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.16, ease: [0.16, 1, 0.3, 1] }}
            className={
              view === 'grid'
                ? 'mt-6 grid grid-cols-[repeat(auto-fill,minmax(min(340px,100%),1fr))] gap-5'
                : 'mt-6 flex flex-col gap-3'
            }
          >
            <AnimatePresence mode="popLayout" initial={false}>
              {filtered.map((report, i) => (
                <ReportCard
                  key={report.id}
                  report={report}
                  variant={view}
                  index={i}
                  highlight={report.id === highlightId}
                  onOpen={() => onOpen(report)}
                  onRegenerate={() => onRegenerate(report)}
                  onDelete={() => onDelete(report)}
                />
              ))}
            </AnimatePresence>
          </motion.div>
        </AnimatePresence>
      )}
        </>
      )}
    </div>
  )
}
