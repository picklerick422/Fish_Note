/**
 * 微信读书官方网关的业务封装层：每个函数对应一个官方 Skill 接口，
 * 职责：拼装参数 → 调用 → 检查 errcode/upgrade_info → 原始回包容错映射为内部类型。
 * 回包结构以官方 Skill 文档为准（Tencent/WeChatReading 仓库 skills/*.md）。
 * 官方回包经字段裁剪、字段可能缺失，本层全部使用容错取值（缺失给默认值），不做严格结构校验。
 */
import { wereadGatewayCall } from './weread'
import { WereadUpgradeRequiredError, parseUpgradeInfo } from './wereadSkill'
import type {
  WereadChapter,
  WereadHighlight,
  WereadPopularHighlight,
  WereadPublicReview,
  WereadReadStats,
  WereadReview,
  WereadReviewKind,
} from '@/types'

/* ── 容错取值工具 ── */

function asObj(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
}

function asArr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : []
}

function asStr(v: unknown, d = ''): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? d : String(v)
}

function asNum(v: unknown, d = 0): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN
  return Number.isFinite(n) ? n : d
}

function asBool(v: unknown, d = false): boolean {
  if (typeof v === 'boolean') return v
  if (typeof v === 'number') return v === 1
  if (typeof v === 'string') return v === '1' || v === 'true'
  return d
}

/**
 * 检查网关回包错误：errcode 非 0 → throw；upgrade_info 存在 → throw 升级错误（官方要求暂停操作）。
 * upgrade_info 可能只有 message（升级地址在 message 文案里），也可能带兄弟字段
 * `upgrade_url`；这里交给 parseUpgradeInfo 容错解析，UI 可从 error.upgradeInfo 取 URL/说明。
 */
function expectOk(json: Record<string, unknown>): void {
  const rawUpgrade = json['upgrade_info']
  if (rawUpgrade !== undefined && rawUpgrade !== null) {
    const info = parseUpgradeInfo(rawUpgrade)
    if (info) {
      throw new WereadUpgradeRequiredError(`微信读书 Skill 需要升级：${info.message}`, info)
    }
  }
  const code = asNum(json['errcode'], 0)
  if (code !== 0) {
    throw new Error(asStr(json['errmsg'], `微信读书接口错误（${code}）`))
  }
}

/* ── /shelf/sync 书架 ── */

export interface ShelfBookPatch {
  bookId: string
  title: string
  author: string
  cover: string
  deepLink: string
  category: string
  /** 最近阅读时间（Unix 秒） */
  readUpdateTime: number
  finishReading: boolean
  isTop: boolean
  secret: boolean
}

export interface ShelfAlbumPatch {
  albumId: string
  title: string
  author: string
  cover: string
}

export interface ShelfResult {
  books: ShelfBookPatch[]
  albums: ShelfAlbumPatch[]
  /** 书架存在「文章收藏」入口（仅计数用，内容不纳入同步） */
  hasMp: boolean
}

/** 书架全量同步（官方口径：电子书 books[] + 专辑 albums[]，mp 仅入口） */
export async function fetchShelf(): Promise<ShelfResult> {
  const json = await wereadGatewayCall('/shelf/sync')
  expectOk(json)
  const books = asArr(json['books'])
    .map((it) => {
      const r = asObj(it)
      return {
        bookId: asStr(r['bookId']),
        title: asStr(r['title']),
        author: asStr(r['author']),
        cover: asStr(r['cover']),
        deepLink: asStr(r['deepLink']),
        category: asStr(r['category']),
        readUpdateTime: asNum(r['readUpdateTime']),
        finishReading: asNum(r['finishReading']) === 1,
        isTop: asNum(r['isTop']) === 1,
        secret: asNum(r['secret']) === 1,
      }
    })
    .filter((b) => b.bookId)
  const albums = asArr(json['albums'])
    .map((it) => {
      const info = asObj(asObj(it)['albumInfo'])
      return {
        albumId: asStr(info['albumId']),
        title: asStr(info['name']),
        author: asStr(info['authorName']),
        cover: asStr(info['cover']),
      }
    })
    .filter((a) => a.albumId)
  const mp = json['mp']
  const hasMp = mp !== undefined && mp !== null && (typeof mp !== 'object' || Object.keys(mp as object).length > 0)
  return { books, albums, hasMp }
}

/* ── /book/info 书详情 ── */

export interface BookInfoPatch {
  title: string
  author: string
  translator: string
  cover: string
  intro: string
  category: string
  publisher: string
  publishTime: string
  isbn: string
  wordCount: number
  /** 评分（百分制） */
  rating: number
  ratingCount: number
}

export async function fetchBookInfo(bookId: string): Promise<BookInfoPatch> {
  const json = await wereadGatewayCall('/book/info', { bookId })
  expectOk(json)
  return {
    title: asStr(json['title']),
    author: asStr(json['author']),
    translator: asStr(json['translator']),
    cover: asStr(json['cover']),
    intro: asStr(json['intro']),
    category: asStr(json['category']),
    publisher: asStr(json['publisher']),
    publishTime: asStr(json['publishTime']),
    isbn: asStr(json['isbn']),
    wordCount: asNum(json['wordCount']),
    rating: asNum(json['newRating']),
    ratingCount: asNum(json['newRatingCount']),
  }
}

/* ── /book/chapterinfo 章节目录 ── */

export async function fetchChapterInfo(bookId: string): Promise<WereadChapter[]> {
  const json = await wereadGatewayCall('/book/chapterinfo', { bookId })
  expectOk(json)
  return asArr(json['chapters'])
    .map((it) => {
      const r = asObj(it)
      return {
        chapterUid: asNum(r['chapterUid']),
        chapterIdx: asNum(r['chapterIdx']),
        title: asStr(r['title']),
        level: asNum(r['level'], 1),
        wordCount: r['wordCount'] === undefined ? undefined : asNum(r['wordCount']),
        price: r['price'] === undefined ? undefined : asNum(r['price']),
        paid: r['paid'] === undefined ? undefined : asNum(r['paid']) === 1,
        isMPChapter: r['isMPChapter'] === undefined ? undefined : asNum(r['isMPChapter']) === 1,
        anchors: r['anchors'] === undefined ? undefined : asArr(r['anchors']).map((a) => asStr(a)),
      }
    })
    .filter((c) => c.chapterUid)
}

/* ── /book/getprogress 阅读进度 ── */

export interface ProgressPatch {
  /** 0-100 整数（官方口径：1=1%，只有 100 才代表读完） */
  progress: number
  chapterUid: number
  /** 累计阅读时长（秒） */
  recordReadingTime: number
  finishReading: boolean
  finishTime: number
  /** 最后阅读时间（Unix 秒） */
  updateTime: number
  isStartReading: boolean
}

export async function fetchProgress(bookId: string): Promise<ProgressPatch> {
  const json = await wereadGatewayCall('/book/getprogress', { bookId })
  expectOk(json)
  const book = asObj(json['book'])
  const progress = asNum(book['progress'])
  return {
    progress,
    chapterUid: asNum(book['chapterUid']),
    recordReadingTime: asNum(book['recordReadingTime']),
    finishReading: progress === 100,
    finishTime: asNum(book['finishTime']),
    updateTime: asNum(book['updateTime']),
    isStartReading: asBool(book['isStartReading']),
  }
}

/* ── /book/bookmarklist 个人划线 ── */

export async function fetchHighlights(bookId: string): Promise<{
  highlights: WereadHighlight[]
  /** 回包自带章节表（chapterUid → 章节名） */
  chapterNames: Map<number, string>
}> {
  const json = await wereadGatewayCall('/book/bookmarklist', { bookId })
  expectOk(json)
  const chapterNames = new Map<number, string>()
  for (const it of asArr(json['chapters'])) {
    const c = asObj(it)
    const uid = asNum(c['chapterUid'])
    if (uid) chapterNames.set(uid, asStr(c['title']))
  }
  const highlights = asArr(json['updated'])
    .map((it) => {
      const r = asObj(it)
      const uid = asNum(r['chapterUid'])
      return {
        bookmarkId: asStr(r['bookmarkId']),
        bookId: asStr(r['bookId']) || bookId,
        chapterUid: uid,
        chapterTitle: chapterNames.get(uid) ?? '',
        markText: asStr(r['markText']),
        createTime: asNum(r['createTime']),
        range: r['range'] === undefined ? undefined : asStr(r['range']),
        colorStyle: r['colorStyle'] === undefined ? undefined : asNum(r['colorStyle']),
      }
    })
    .filter((h) => h.bookmarkId)
  return { highlights, chapterNames }
}

/* ── /review/list/mine 个人想法与点评 ── */

/** 想法归属分类：有划线原文 → 划线想法；有章节名 → 章节点评；有读完标记 → 整本书评 */
function classifyReview(r: Record<string, unknown>): WereadReviewKind {
  if (r['abstract'] !== undefined || r['range'] !== undefined) return 'highlight'
  if (asStr(r['chapterName'])) return 'chapter'
  if (r['isFinish'] !== undefined) return 'book'
  return 'misc'
}

/** 单本书全部个人想法（synckey 游标分页拉完；10 页安全上限防异常游标死循环） */
export async function fetchMyReviews(bookId: string): Promise<WereadReview[]> {
  const all: WereadReview[] = []
  let synckey = 0
  for (let page = 0; page < 10; page++) {
    // 官方参数名为 bookid（小写），与其它接口的 bookId 不同，务必保持一致
    const json = await wereadGatewayCall('/review/list/mine', { bookid: bookId, synckey, count: 50 })
    expectOk(json)
    const items = asArr(json['reviews']).map((it) => asObj(asObj(it)['review']))
    for (const r of items) {
      const reviewId = asStr(r['reviewId'])
      if (!reviewId) continue
      all.push({
        reviewId,
        content: asStr(r['content']),
        abstract: r['abstract'] === undefined ? undefined : asStr(r['abstract']),
        range: r['range'] === undefined ? undefined : asStr(r['range']),
        chapterUid: r['chapterUid'] === undefined ? undefined : asNum(r['chapterUid']),
        chapterTitle: asStr(r['chapterName']),
        createTime: asNum(r['createTime']),
        star: r['star'] === undefined ? undefined : asNum(r['star'], -1),
        isFinish: r['isFinish'] === undefined ? undefined : asBool(r['isFinish']),
        kind: classifyReview(r),
      })
    }
    const hasMore = asNum(json['hasMore']) === 1
    const next = asNum(json['synckey'], synckey)
    if (!hasMore || next === synckey) break // 游标未推进也停，防死循环
    synckey = next
  }
  return all
}

/* ── /review/list 公开点评（按需拉取，单页 + 翻页参数回传续拉） ── */

export interface PublicReviewsPage {
  reviews: WereadPublicReview[]
  total: number
  hasMore: boolean
  /** 下一页 maxIdx（取本页最后一条的 idx） */
  nextMaxIdx: number
  synckey: number
}

export async function fetchPublicReviews(
  bookId: string,
  opts: { reviewListType?: number; count?: number; maxIdx?: number; synckey?: number } = {},
): Promise<PublicReviewsPage> {
  const json = await wereadGatewayCall('/review/list', {
    bookId,
    reviewListType: opts.reviewListType ?? 0,
    count: opts.count ?? 20,
    maxIdx: opts.maxIdx ?? 0,
    synckey: opts.synckey ?? 0,
  })
  expectOk(json)
  const rawItems = asArr(json['reviews'])
  const reviews = rawItems
    .map((it) => {
      // 双层嵌套：reviews[].review 是包装对象，内容字段在内层 review.review.xxx
      const wrap = asObj(it)
      const r = asObj(asObj(wrap['review'])['review'])
      const author = asObj(r['author'])
      return {
        reviewId: asStr(r['reviewId']),
        content: asStr(r['content']),
        star: asNum(r['star']),
        isFinish: r['isFinish'] === undefined ? undefined : asBool(r['isFinish']),
        chapterName: asStr(r['chapterName']),
        createTime: asNum(r['createTime']),
        authorName: asStr(author['name']),
        authorAvatar: author['avatar'] === undefined ? undefined : asStr(author['avatar']),
      }
    })
    .filter((v) => v.reviewId)
  let nextMaxIdx = 0
  for (const it of rawItems) nextMaxIdx = Math.max(nextMaxIdx, asNum(asObj(it)['idx']))
  return {
    reviews,
    total: asNum(json['reviewsCnt']),
    hasMore: asNum(json['reviewsHasMore']) === 1,
    nextMaxIdx,
    synckey: asNum(json['synckey']),
  }
}

/* ── /book/bestbookmarks 热门划线（按需拉取，官方固定返回前 20 条） ── */

export async function fetchBestBookmarks(bookId: string, chapterUid = 0): Promise<WereadPopularHighlight[]> {
  const json = await wereadGatewayCall('/book/bestbookmarks', { bookId, chapterUid })
  expectOk(json)
  const chapterNames = new Map<number, string>()
  for (const it of asArr(json['chapters'])) {
    const c = asObj(it)
    const uid = asNum(c['chapterUid'])
    if (uid) chapterNames.set(uid, asStr(c['title']))
  }
  return asArr(json['items'])
    .map((it) => {
      const r = asObj(it)
      const uid = asNum(r['chapterUid'])
      return {
        bookmarkId: asStr(r['bookmarkId']),
        chapterUid: uid,
        chapterTitle: chapterNames.get(uid) ?? '',
        markText: asStr(r['markText']),
        totalCount: asNum(r['totalCount']),
        range: r['range'] === undefined ? undefined : asStr(r['range']),
      }
    })
    .filter((h) => h.markText)
}

/* ── /readdata/detail 阅读统计 ── */

export async function fetchReadData(
  mode: 'weekly' | 'monthly' | 'annually' | 'overall' = 'monthly',
  baseTime = 0,
): Promise<WereadReadStats> {
  const json = await wereadGatewayCall('/readdata/detail', { mode, baseTime })
  expectOk(json)
  return {
    mode,
    baseTime: asNum(json['baseTime']),
    totalReadTime: asNum(json['totalReadTime']),
    readDays: asNum(json['readDays']),
    dayAverageReadTime: asNum(json['dayAverageReadTime']),
    readLongest: asArr(json['readLongest']).map((it) => {
      const r = asObj(it)
      const book = asObj(r['book'])
      const album = asObj(r['albumInfo'])
      return {
        bookId: asStr(book['bookId']) || asStr(album['albumId']),
        title: asStr(book['title']) || asStr(album['name']),
        author: asStr(book['author']) || asStr(album['authorName']),
        cover: asStr(book['cover']) || asStr(album['cover']),
        readTime: asNum(r['readTime']),
      }
    }),
    readStat: asArr(json['readStat']).map((it) => {
      const r = asObj(it)
      return { stat: asStr(r['stat']), counts: asStr(r['counts']) }
    }),
  }
}
