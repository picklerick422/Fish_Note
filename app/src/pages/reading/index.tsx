import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { ArrowUpDown, BookOpenText, Loader2, RefreshCw, Search } from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import { Button } from '@/components/ui/button'
import EmptyState from '@/components/shared/EmptyState'
import SegmentedControl from '@/components/shared/SegmentedControl'
import { useBooksStore } from '@/store/useBooksStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { notify } from '@/lib/toast'
import type { WereadBook } from '@/types'
import BookCard from './BookCard'

type SortKey = 'recent' | 'title' | 'progress'

const SORT_OPTIONS: Array<{ value: SortKey; label: string }> = [
  { value: 'recent', label: '最近阅读' },
  { value: 'title', label: '书名' },
  { value: 'progress', label: '进度' },
]

function sortBooks(list: WereadBook[], key: SortKey): WereadBook[] {
  const next = [...list]
  if (key === 'title') {
    next.sort((a, b) => a.title.localeCompare(b.title, 'zh'))
  } else if (key === 'progress') {
    next.sort((a, b) => b.progress - a.progress || (b.readUpdateTime ?? 0) - (a.readUpdateTime ?? 0))
  } else {
    // recent：置顶优先 → 最近阅读时间倒序（未读过的排最后）
    next.sort((a, b) => {
      if (a.isTop !== b.isTop) return a.isTop ? -1 : 1
      return (b.readUpdateTime ?? 0) - (a.readUpdateTime ?? 0)
    })
  }
  return next
}

/** 读书 · 书架：封面网格 + 同步 + 搜索排序 */
export default function ReadingPage() {
  const navigate = useNavigate()
  const wereadKey = useSettingsStore((s) => s.wereadKey)
  const books = useBooksStore((s) => s.books)
  const syncing = useBooksStore((s) => s.syncing)
  const syncDone = useBooksStore((s) => s.syncDone)
  const syncTotal = useBooksStore((s) => s.syncTotal)
  const syncCurrentTitle = useBooksStore((s) => s.syncCurrentTitle)
  const syncAll = useBooksStore((s) => s.syncAll)

  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<SortKey>('recent')

  const configured = wereadKey.trim().length > 0

  // 首次进入：已配置 Key 且书架为空 → 自动全量同步（书架 + 逐书内容）
  useEffect(() => {
    if (configured && books.length === 0 && !syncing) {
      void syncAll().catch((err) => {
        notify.error(err instanceof Error ? err.message : '同步失败')
      })
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configured])

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    const list = q ? books.filter((b) => `${b.title}\n${b.author}`.toLowerCase().includes(q)) : books
    return sortBooks(list, sort)
  }, [books, query, sort])

  const open = (id: string) => navigate(`/reading/${id}`)

  // 页头动作：同步按钮（同步中显示进度）
  usePageHeader(
    {
      title: '读书',
      subtitle: '微信读书 · 书架、划线与想法',
      actions: configured ? (
        <Button
          variant="outline"
          size="sm"
          disabled={syncing}
          onClick={() => void syncAll().catch((err) => notify.error(err instanceof Error ? err.message : '同步失败'))}
          className="h-7 rounded-sm"
        >
          {syncing ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
          {syncing
            ? syncTotal > 0
              ? `同步中 ${syncDone}/${syncTotal}`
              : '同步中…'
            : '同步'}
        </Button>
      ) : undefined,
    },
    [configured, syncing, syncDone, syncTotal, syncAll],
  )

  // ── 未配置 Key ──
  if (!configured) {
    return (
      <div className="book-shelf flex min-h-[60vh] items-center justify-center rounded-xl border border-line bg-surface">
        <EmptyState
          title="尚未连接微信读书"
          description="在设置页填入微信读书官方 Skill API Key，即可同步书架、划线与想法。"
          action={
            <Button onClick={() => navigate('/settings#weread')} size="sm" className="h-7 rounded-sm">
              <BookOpenText size={15} />
              去配置
            </Button>
          }
        />
      </div>
    )
  }

  // ── 书架空（未同步或同步中） ──
  if (books.length === 0) {
    return (
      <div className="book-shelf flex min-h-[60vh] items-center justify-center rounded-xl border border-line bg-surface">
        <EmptyState
          title={syncing ? '正在同步书架…' : '书架还是空的'}
          description={syncing ? syncCurrentTitle || '拉取书架与书籍内容中' : '点击同步，从微信读书拉取书架上的电子书与有声书。'}
          action={
            !syncing ? (
              <Button onClick={() => void syncAll().catch((err) => notify.error(err instanceof Error ? err.message : '同步失败'))} size="sm" className="h-7 rounded-sm">
                <RefreshCw size={15} />
                同步书架
              </Button>
            ) : (
              <Loader2 size={22} className="animate-spin text-brand-500" />
            )
          }
        />
      </div>
    )
  }

  // ── 书架网格 ──
  return (
    <div className="flex flex-col gap-4">
      {/* 工具栏：搜索 + 排序 + 计数 */}
      <div className="flex items-center gap-3">
        <label className="relative flex-1 max-w-[320px]">
          <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-300" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索书名 / 作者"
            className="h-8 w-full rounded-sm border border-line bg-surface pl-9 pr-3 text-body text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-400 focus:ring-[3px] focus:ring-brand-100"
          />
        </label>
        <ArrowUpDown size={14} className="text-ink-300" />
        <SegmentedControl options={SORT_OPTIONS} value={sort} onChange={setSort} size="sm" />
        <span className="ml-auto text-sm tabular-nums text-ink-400">
          {filtered.length} / {books.length} 本
        </span>
      </div>

      {/* 封面网格（自动填充，最小 138px 一列） */}
      <motion.div
        initial="hidden"
        animate="show"
        variants={{ show: { transition: { staggerChildren: 0.02 } } }}
        className="book-shelf grid grid-cols-[repeat(auto-fill,minmax(138px,1fr))] gap-x-5 gap-y-7 rounded-xl p-5"
      >
        <AnimatePresence initial={false}>
          {filtered.map((b, i) => (
            <BookCard key={b.id} book={b} index={i} onOpen={open} />
          ))}
        </AnimatePresence>
      </motion.div>
    </div>
  )
}
