import { useEffect, useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { ArrowLeft, BookOpenText, ExternalLink, Flame, Loader2, RefreshCw } from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import { Button } from '@/components/ui/button'
import SegmentedControl from '@/components/shared/SegmentedControl'
import EmptyState from '@/components/shared/EmptyState'
import { useBooksStore, useBookById } from '@/store/useBooksStore'
import { openExternalLink } from '@/lib/external'
import { notify } from '@/lib/toast'
import { fetchPublicReviews, fetchBestBookmarks } from '@/lib/wereadApi'
import type { WereadPopularHighlight, WereadPublicReview } from '@/types'
import ChapterTree from './ChapterTree'
import HighlightItem from './HighlightItem'
import ReviewItem from './ReviewItem'
import AIPanel from './AIPanel'
import { formatReadingTime, starsFromScore, unixToDate } from './format'

type TabKey = 'highlights' | 'reviews' | 'ai' | 'public' | 'popular'

const TABS: Array<{ value: TabKey; label: string }> = [
  { value: 'highlights', label: '划线' },
  { value: 'reviews', label: '想法' },
  { value: 'ai', label: 'AI 笔记' },
  { value: 'public', label: '书评' },
  { value: 'popular', label: '热门划线' },
]

type PublicState = {
  status: 'idle' | 'loading' | 'done'
  reviews: WereadPublicReview[]
  total: number
  hasMore: boolean
  maxIdx: number
  synckey: number
  error?: string
}

type PopularState = { status: 'idle' | 'loading' | 'done'; items: WereadPopularHighlight[]; error?: string }

/** 读书 · 书详情：顶部书卡 + 左章节树 + 右 tab（划线 / 想法 / 书评 / 热门划线） */
export default function BookDetailPage() {
  const { bookId } = useParams()
  const navigate = useNavigate()
  const book = useBookById(bookId)
  const syncBookContent = useBooksStore((s) => s.syncBookContent)

  const [tab, setTab] = useState<TabKey>('highlights')
  const [selectedChapter, setSelectedChapter] = useState<number | null>(null)
  const [introOpen, setIntroOpen] = useState(false)
  const [syncing, setSyncing] = useState(false)
  const [publicState, setPublicState] = useState<PublicState>({ status: 'idle', reviews: [], total: 0, hasMore: false, maxIdx: 0, synckey: 0 })
  const [popularState, setPopularState] = useState<PopularState>({ status: 'idle', items: [] })

  usePageHeader({ title: '读书', subtitle: book ? '书详情' : '未找到' })

  // 单书内容同步（手动触发）
  const runSync = async () => {
    if (!book) return
    setSyncing(true)
    try {
      await syncBookContent(book.id)
      notify.success('内容已同步 ✦')
    } catch (err) {
      notify.error(err instanceof Error ? err.message : '同步失败')
    } finally {
      setSyncing(false)
    }
  }

  // 公开书评：首次切到该 tab 时拉取第一页
  useEffect(() => {
    if (!book || tab !== 'public' || publicState.status !== 'idle') return
    setPublicState((s) => ({ ...s, status: 'loading' }))
    fetchPublicReviews(book.bookId)
      .then((p) => setPublicState({ status: 'done', reviews: p.reviews, total: p.total, hasMore: p.hasMore, maxIdx: p.nextMaxIdx, synckey: p.synckey }))
      .catch((err) => setPublicState((s) => ({ ...s, status: 'done', error: err instanceof Error ? err.message : '加载失败' })))
  }, [book, tab, publicState.status])

  // 热门划线：首次切到该 tab 时拉取
  useEffect(() => {
    if (!book || tab !== 'popular' || popularState.status !== 'idle') return
    setPopularState((s) => ({ ...s, status: 'loading' }))
    fetchBestBookmarks(book.bookId)
      .then((items) => setPopularState({ status: 'done', items }))
      .catch((err) => setPopularState((s) => ({ ...s, status: 'done', error: err instanceof Error ? err.message : '加载失败' })))
  }, [book, tab, popularState.status])

  const loadMorePublic = () => {
    if (!book || publicState.status === 'loading') return
    setPublicState((s) => ({ ...s, status: 'loading' }))
    fetchPublicReviews(book.bookId, { maxIdx: publicState.maxIdx, synckey: publicState.synckey })
      .then((p) =>
        setPublicState((s) => ({
          status: 'done',
          reviews: [...s.reviews, ...p.reviews],
          total: p.total,
          hasMore: p.hasMore,
          maxIdx: p.nextMaxIdx,
          synckey: p.synckey,
        })),
      )
      .catch((err) => setPublicState((s) => ({ ...s, status: 'done', error: err instanceof Error ? err.message : '加载失败' })))
  }

  // 划线按章节分组（章节顺序对齐 book.chapters，组内按创建时间升序）
  const highlightGroups = useMemo(() => {
    if (!book) return []
    const order = new Map(book.chapters.map((c, i) => [c.chapterUid, i]))
    const groups = new Map<number, typeof book.highlights>()
    for (const h of book.highlights) {
      if (selectedChapter !== null && h.chapterUid !== selectedChapter) continue
      if (!groups.has(h.chapterUid)) groups.set(h.chapterUid, [])
      groups.get(h.chapterUid)!.push(h)
    }
    return [...groups.entries()]
      .sort((a, b) => (order.get(a[0]) ?? 9999) - (order.get(b[0]) ?? 9999))
      .map(([uid, list]) => ({ chapterUid: uid, title: list[0].chapterTitle || '未分章节', items: list.sort((x, y) => x.createTime - y.createTime) }))
  }, [book, selectedChapter])

  const reviews = useMemo(() => {
    if (!book) return []
    const list = selectedChapter === null ? book.reviews : book.reviews.filter((r) => r.chapterUid === selectedChapter)
    return [...list].sort((a, b) => b.createTime - a.createTime)
  }, [book, selectedChapter])

  if (!book) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center">
        <EmptyState title="未找到这本书" action={<Button size="sm" onClick={() => navigate('/reading')}><ArrowLeft size={15} />返回书架</Button>} />
      </div>
    )
  }

  const isEmpty = book.chapters.length === 0 && book.highlights.length === 0 && book.reviews.length === 0

  return (
    <div
      className="flex flex-col bg-surface"
      style={{
        marginInline: 'calc(var(--gutter-x) * -1)',
        marginBottom: 'calc(var(--gutter-y) * -1)',
        width: 'calc(100% + var(--gutter-x) * 2)',
        height: 'calc(100dvh - var(--system-btn-height, 44px) - var(--gutter-y))',
      }}
    >
      {/* 顶部书卡 */}
      <header className="flex shrink-0 items-start gap-5 border-b border-line px-6 py-5">
        <button
          type="button"
          onClick={() => navigate('/reading')}
          aria-label="返回书架"
          className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-sm text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900"
        >
          <ArrowLeft size={18} />
        </button>

        {/* 小书封（3D） */}
        <div className="relative aspect-[3/4.4] w-[84px] shrink-0 overflow-hidden rounded-r-sm shadow-card">
          {book.cover ? (
            <img src={book.cover} alt="" draggable={false} className="absolute inset-0 h-full w-full object-cover" />
          ) : (
            <div className="absolute inset-0 flex items-center justify-center bg-gradient-to-br from-brand-400 to-brand-700 text-white">
              <BookOpenText size={20} className="opacity-70" />
            </div>
          )}
          <div className="book-page-edge absolute inset-y-0 right-0 w-[5px]" />
          <div className="book-spine absolute inset-y-0 left-0 w-[4px]" />
        </div>

        {/* 书信息 */}
        <div className="min-w-0 flex-1">
          <h1 className="reading-serif text-xl font-bold leading-7 text-ink-900">{book.title}</h1>
          <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-ink-500">
            <span>{book.author}</span>
            {book.translator && <span className="text-ink-400">译 · {book.translator}</span>}
            {book.publisher && <span className="text-ink-400">{book.publisher}</span>}
            {book.category && <span className="text-ink-400">{book.category}</span>}
          </div>
          {typeof book.rating === 'number' && book.rating > 0 && (
            <div className="mt-1.5 flex items-center gap-1.5">
              <span className="text-amber">{starsFromScore(book.rating)}</span>
              <span className="font-display text-sm font-semibold tabular-nums text-ink-700">{(book.rating / 10).toFixed(1)}</span>
              <span className="text-2xs text-ink-400">{(book.ratingCount ?? 0).toLocaleString()} 人评价</span>
            </div>
          )}
          {/* 进度 + 时长 */}
          <div className="mt-2 flex items-center gap-3">
            <div className="flex items-center gap-1.5">
              <span className="text-sm text-ink-400">进度</span>
              <span className="font-display text-sm font-semibold tabular-nums text-ink-900">{book.progress}%</span>
            </div>
            {book.recordReadingTime > 0 && (
              <span className="text-sm text-ink-400">累计阅读 {formatReadingTime(book.recordReadingTime)}</span>
            )}
            {book.currentChapterTitle && <span className="truncate text-sm text-ink-400">读到 · {book.currentChapterTitle}</span>}
          </div>
          {/* 简介 */}
          {book.intro && (
            <p className={`mt-2 max-w-[720px] text-sm leading-5 text-ink-500 ${introOpen ? '' : 'line-clamp-2'}`}>{book.intro}</p>
          )}
          {book.intro && book.intro.length > 80 && (
            <button
              type="button"
              onClick={() => setIntroOpen((v) => !v)}
              className="mt-1 text-sm text-brand-600 transition-colors hover:text-brand-700"
            >
              {introOpen ? '收起' : '展开'}
            </button>
          )}
          {book.syncError && <p className="mt-1.5 text-sm text-red">上次同步失败：{book.syncError}</p>}
        </div>

        {/* 操作 */}
        <div className="flex shrink-0 flex-col items-end gap-2">
          {book.deepLink && /^https?:\/\//i.test(book.deepLink) && (
            <Button variant="outline" size="sm" onClick={() => openExternalLink(book.deepLink!)} className="h-7 rounded-sm">
              <ExternalLink size={14} />
              打开微信读书
            </Button>
          )}
          <Button variant="outline" size="sm" disabled={syncing} onClick={() => void runSync()} className="h-7 rounded-sm">
            {syncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            同步内容
          </Button>
          {book.type === 'album' && <span className="text-2xs text-ink-400">有声书仅同步书架信息</span>}
        </div>
      </header>

      {/* 内容区：左章节树 + 右 tab */}
      <div className="flex min-h-0 flex-1">
        <aside className="hidden w-[240px] shrink-0 overflow-y-auto border-r border-line lg:block">
          <ChapterTree book={book} selected={selectedChapter} onSelect={setSelectedChapter} />
        </aside>

        <main className="flex min-w-0 flex-1 flex-col">
          {/* tab 栏 */}
          <div className="flex shrink-0 items-center justify-between gap-3 border-b border-line px-5 py-2.5">
            <SegmentedControl options={TABS} value={tab} onChange={setTab} size="sm" />
            <span className="hidden text-2xs text-ink-400 sm:block">
              {tab === 'highlights' && `${book.highlights.length} 条划线`}
              {tab === 'reviews' && `${book.reviews.length} 条想法`}
              {tab === 'ai' && `${(book.aiNotes ?? []).length} 条笔记`}
            </span>
          </div>

          {/* tab 内容 */}
          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
            {tab === 'ai' ? (
              <AIPanel book={book} />
            ) : isEmpty ? (
              <EmptyState
                title="还没同步内容"
                description="同步后这里会展示本书的章节、划线与想法。"
                action={
                  <Button size="sm" disabled={syncing} onClick={() => void runSync()} className="h-7 rounded-sm">
                    {syncing ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                    同步内容
                  </Button>
                }
              />
            ) : (
              <>
                {/* 划线 */}
                {tab === 'highlights' &&
                  (highlightGroups.length === 0 ? (
                    <EmptyState title="暂无划线" description="在微信读书里划过的句子会出现在这里。" />
                  ) : (
                    <div className="flex flex-col gap-6">
                      {highlightGroups.map((g) => (
                        <section key={g.chapterUid}>
                          <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold text-ink-500">
                            <span className="h-3.5 w-[3px] rounded-full bg-brand-400" />
                            {g.title}
                            <span className="text-2xs font-normal text-ink-300">{g.items.length}</span>
                          </h3>
                          <div className="flex flex-col gap-4 pl-2.5">
                            {g.items.map((h) => (
                              <HighlightItem key={h.bookmarkId} bookId={book.id} highlight={h} />
                            ))}
                          </div>
                        </section>
                      ))}
                    </div>
                  ))}

                {/* 想法 */}
                {tab === 'reviews' &&
                  (reviews.length === 0 ? (
                    <EmptyState title="暂无想法" description="在微信读书里写下的想法与点评会出现在这里。" />
                  ) : (
                    <div className="flex flex-col gap-5">
                      {reviews.map((r) => (
                        <ReviewItem key={r.reviewId} bookId={book.id} review={r} />
                      ))}
                    </div>
                  ))}

                {/* 公开书评 */}
                {tab === 'public' && (
                  <div className="flex flex-col gap-5">
                    {publicState.status === 'loading' && publicState.reviews.length === 0 && (
                      <div className="flex items-center justify-center py-10 text-ink-400">
                        <Loader2 size={20} className="animate-spin" />
                      </div>
                    )}
                    {publicState.error && <EmptyState title="书评加载失败" description={publicState.error} />}
                    {publicState.status === 'done' && !publicState.error && publicState.reviews.length === 0 && (
                      <EmptyState title="暂无公开书评" description="这本书暂时还没有公开点评。" />
                    )}
                    {publicState.reviews.map((r) => (
                      <div key={r.reviewId} className="border-b border-line pb-4 last:border-0">
                        <div className="flex items-center gap-2">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-brand-50 text-2xs font-semibold text-brand-700">
                            {r.authorName.slice(0, 1) || '?'}
                          </span>
                          <span className="text-sm font-medium text-ink-700">{r.authorName || '匿名'}</span>
                          {r.star > 0 && <span className="text-xs text-amber">{starsFromScore(r.star)}</span>}
                          <span className="ml-auto text-2xs text-ink-400">{unixToDate(r.createTime)}</span>
                        </div>
                        <p className="mt-1.5 whitespace-pre-wrap text-body leading-6 text-ink-700">{r.content}</p>
                      </div>
                    ))}
                    {publicState.hasMore && (
                      <div className="flex justify-center pb-2">
                        <Button variant="outline" size="sm" disabled={publicState.status === 'loading'} onClick={loadMorePublic} className="h-7 rounded-sm">
                          {publicState.status === 'loading' && <Loader2 size={14} className="animate-spin" />}
                          加载更多
                        </Button>
                      </div>
                    )}
                  </div>
                )}

                {/* 热门划线 */}
                {tab === 'popular' && (
                  <div className="flex flex-col gap-5">
                    {popularState.status === 'loading' && (
                      <div className="flex items-center justify-center py-10 text-ink-400">
                        <Loader2 size={20} className="animate-spin" />
                      </div>
                    )}
                    {popularState.error && <EmptyState title="热门划线加载失败" description={popularState.error} />}
                    {popularState.status === 'done' && !popularState.error && popularState.items.length === 0 && (
                      <EmptyState title="暂无热门划线" description="这本书还没有热门划线。" />
                    )}
                    {popularState.items.map((p) => (
                      <div key={p.bookmarkId} className="border-l-[3px] border-amber pl-3.5">
                        <p className="reading-serif text-md leading-6 text-ink-900">{p.markText}</p>
                        <div className="mt-1 flex items-center gap-3 text-2xs text-ink-400">
                          <span className="flex items-center gap-1 text-amber">
                            <Flame size={11} />
                            {p.totalCount} 人划线
                          </span>
                          {p.chapterTitle && <span>{p.chapterTitle}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        </main>
      </div>
    </div>
  )
}
