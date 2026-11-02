/**
 * 读书模块数据层：微信读书书架 + 各书内容（章节/划线/想法/进度）。
 * 同步策略（对照 obsidian-weread-plugin 的覆盖式同步反面教材）：
 * - 书架同步只做 upsert，绝不整体覆盖；用户手动移除的书进黑名单不再恢复
 * - 划线/想法按 bookmarkId/reviewId 增量合并：远端 upsert；远端消失的条目，
 *   无本地编辑 → 删除，有本地批注/编辑 → 保留并标记 remoteDeleted 灰显
 * - 想法本地编辑优先：编辑时记录远端基线，同步后远端内容变化 → conflict 标记，用户抉择
 */
import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { WereadBook, WereadBookNote, WereadChapter, WereadHighlight, WereadReview } from '@/types'
import { uid } from '@/lib/utils'
import { createThrottledStorage } from '@/lib/persistStorage'
import {
  isWereadUpgradeError,
  maybeAutoUpdateBeforeSync,
  setPendingRequest,
  withSkillAutoUpgrade,
} from '@/lib/wereadSkillUpdater'
import {
  fetchShelf,
  fetchBookInfo,
  fetchChapterInfo,
  fetchProgress,
  fetchHighlights,
  fetchMyReviews,
  type ShelfBookPatch,
  type ShelfAlbumPatch,
} from '@/lib/wereadApi'

export interface ShelfSyncResult {
  added: number
  updated: number
  total: number
}

interface BooksState {
  books: WereadBook[]
  /** 用户手动移除的原始 id（黑名单）：书架同步不再恢复它们 */
  removedBookIds: string[]
  /** 全量同步进行中（书架 + 逐书内容），P2 界面据此展示进度 */
  syncing: boolean
  syncDone: number
  syncTotal: number
  syncCurrentTitle: string
  lastShelfSyncAt: string | null
  syncError: string | null

  /** 书架同步：upsert 书架条目（过滤黑名单），返回新增/更新统计 */
  syncShelf: () => Promise<ShelfSyncResult>
  /** 单书内容同步：书信息/章节/进度/划线/想法 增量合并 */
  syncBookContent: (id: string) => Promise<void>
  /** 全量同步：书架 + 逐本电子书内容（有声书仅同步书架信息） */
  syncAll: () => Promise<ShelfSyncResult>
  /** 划线本地批注（空串清除） */
  updateHighlightNote: (bookId: string, bookmarkId: string, note: string) => void
  /** 想法本地编辑（编辑优先；首次编辑记录远端基线） */
  updateReviewContent: (bookId: string, reviewId: string, content: string) => void
  /** 解决冲突：keep='local' 保留本地（更新基线）/'remote' 采用远端 */
  resolveReviewConflict: (bookId: string, reviewId: string, keep: 'local' | 'remote') => void
  /** 清除远端已删除的本地保留条目（灰显项） */
  dismissRemoteDeleted: (bookId: string, kind: 'highlight' | 'review', id: string) => void
  /** 新增书内 AI 笔记（书评总结 / 划线延伸 / 问答 / 快速记录） */
  addBookNote: (bookId: string, note: Omit<WereadBookNote, 'id' | 'createdAt'>) => void
  /** 删除书内 AI 笔记 */
  removeBookNote: (bookId: string, noteId: string) => void
  /** 手动移除书（加黑名单，本地数据删除） */
  removeBook: (id: string) => void
  /** 恢复被移除的书（移出黑名单，下次书架同步会重新拉回） */
  restoreBook: (bookId: string) => void
  getBook: (id: string) => WereadBook | undefined
}

/* ── 内部工具 ── */

/** 章节表 → chapterUid → 章节名 映射 */
function buildChapterMap(chapters: WereadChapter[]): Map<number, string> {
  const m = new Map<number, string>()
  for (const c of chapters) m.set(c.chapterUid, c.title)
  return m
}

/** 由书架电子书条目构造初始书籍对象 */
function bookFromShelf(p: ShelfBookPatch): WereadBook {
  return {
    id: `b${p.bookId}`,
    bookId: p.bookId,
    type: 'ebook',
    title: p.title,
    author: p.author,
    cover: p.cover,
    deepLink: p.deepLink || undefined,
    category: p.category || undefined,
    readUpdateTime: p.readUpdateTime || undefined,
    finishReading: p.finishReading,
    isTop: p.isTop,
    secret: p.secret,
    progress: p.finishReading ? 100 : 0,
    recordReadingTime: 0,
    chapters: [],
    highlights: [],
    reviews: [],
    aiNotes: [],
  }
}

/** 由书架专辑条目构造初始书籍对象（专辑内容接口与电子书不同，P1 仅同步书架信息） */
function albumFromShelf(p: ShelfAlbumPatch): WereadBook {
  return {
    id: `a${p.albumId}`,
    bookId: p.albumId,
    type: 'album',
    title: p.title,
    author: p.author,
    cover: p.cover,
    finishReading: false,
    isTop: false,
    secret: false,
    progress: 0,
    recordReadingTime: 0,
    chapters: [],
    highlights: [],
    reviews: [],
    aiNotes: [],
  }
}

/**
 * 划线增量合并：远端 upsert（保留本地批注），远端消失的条目——
 * 无本地批注 → 删除；有本地批注 → 保留并标记 remoteDeleted。
 */
function mergeHighlights(
  prev: WereadHighlight[],
  remote: WereadHighlight[],
  chapterMap: Map<number, string>,
): WereadHighlight[] {
  const remoteIds = new Set(remote.map((h) => h.bookmarkId))
  const kept = prev
    .filter((h) => remoteIds.has(h.bookmarkId))
    .map((h) => {
      const r = remote.find((x) => x.bookmarkId === h.bookmarkId)!
      return {
        ...r,
        chapterTitle: chapterMap.get(r.chapterUid) ?? r.chapterTitle,
        localNote: h.localNote,
        localNoteUpdatedAt: h.localNoteUpdatedAt,
        remoteDeleted: false,
      }
    })
  const added = remote
    .filter((r) => !prev.some((h) => h.bookmarkId === r.bookmarkId))
    .map((r) => ({ ...r, chapterTitle: chapterMap.get(r.chapterUid) ?? r.chapterTitle }))
  const deletedRemotely = prev
    .filter((h) => !remoteIds.has(h.bookmarkId) && h.localNote)
    .map((h) => ({ ...h, remoteDeleted: true }))
  return [...kept, ...added, ...deletedRemotely]
}

/**
 * 想法增量合并：远端 upsert + 冲突检测；远端消失的条目——
 * 有本地编辑 → 保留并标记 remoteDeleted；无编辑 → 删除。
 */
function mergeReviews(prev: WereadReview[], remote: WereadReview[]): WereadReview[] {
  const remoteById = new Map(remote.map((r) => [r.reviewId, r]))
  const kept = prev
    .filter((h) => remoteById.has(h.reviewId))
    .map((h) => {
      const r = remoteById.get(h.reviewId)!
      if (h.localContent === undefined) {
        // 无本地编辑：直接采用远端
        return { ...r, chapterTitle: h.chapterTitle || r.chapterTitle }
      }
      // 有本地编辑：远端与编辑时基线比较，不一致则标记冲突
      const base = h.remoteContentAtEdit ?? h.content
      return {
        ...r,
        chapterTitle: h.chapterTitle || r.chapterTitle,
        localContent: h.localContent,
        remoteContentAtEdit: h.remoteContentAtEdit ?? h.content,
        conflict: r.content !== base,
        remoteDeleted: false,
      }
    })
  const added = remote.filter((r) => !prev.some((h) => h.reviewId === r.reviewId))
  const deletedRemotely = prev
    .filter((h) => !remoteById.has(h.reviewId) && h.localContent !== undefined)
    .map((h) => ({ ...h, remoteDeleted: true }))
  return [...kept, ...added, ...deletedRemotely]
}

export const useBooksStore = create<BooksState>()(
  persist(
    (set, get) => ({
      books: [],
      removedBookIds: [],
      syncing: false,
      syncDone: 0,
      syncTotal: 0,
      syncCurrentTitle: '',
      lastShelfSyncAt: null,
      syncError: null,

      syncShelf: async () => {
        const res = await fetchShelf()
        let added = 0
        let updated = 0
        set((s) => {
          const removed = new Set(s.removedBookIds)
          const next = [...s.books]
          for (const p of res.books) {
            if (removed.has(p.bookId)) continue
            const i = next.findIndex((b) => b.bookId === p.bookId && b.type === 'ebook')
            if (i === -1) {
              next.unshift(bookFromShelf(p))
              added++
            } else {
              const old = next[i]
              next[i] = {
                ...old,
                title: p.title || old.title,
                author: p.author || old.author,
                cover: p.cover || old.cover,
                deepLink: p.deepLink || old.deepLink,
                category: p.category || old.category,
                readUpdateTime: p.readUpdateTime || old.readUpdateTime,
                finishReading: p.finishReading,
                isTop: p.isTop,
                secret: p.secret,
              }
              updated++
            }
          }
          for (const p of res.albums) {
            if (removed.has(p.albumId)) continue
            const i = next.findIndex((b) => b.bookId === p.albumId && b.type === 'album')
            if (i === -1) {
              next.push(albumFromShelf(p))
              added++
            } else {
              const old = next[i]
              next[i] = { ...old, title: p.title || old.title, author: p.author || old.author, cover: p.cover || old.cover }
              updated++
            }
          }
          return { books: next, lastShelfSyncAt: new Date().toISOString(), syncError: null }
        })
        return { added, updated, total: get().books.length }
      },

      syncBookContent: async (id) => {
        const book = get().books.find((b) => b.id === id)
        if (!book) throw new Error('书籍不存在')
        try {
          const [info, chapters, progress, hi, reviews] = await Promise.all([
            fetchBookInfo(book.bookId),
            fetchChapterInfo(book.bookId),
            fetchProgress(book.bookId),
            fetchHighlights(book.bookId),
            fetchMyReviews(book.bookId),
          ])
          set((s) => ({
            books: s.books.map((b) => {
              if (b.id !== id) return b
              const chapterMap = buildChapterMap(chapters)
              const currentChapterTitle = chapters.find((c) => c.chapterUid === progress.chapterUid)?.title
              return {
                ...b,
                title: info.title || b.title,
                author: info.author || b.author,
                cover: info.cover || b.cover,
                intro: info.intro || undefined,
                translator: info.translator || undefined,
                publisher: info.publisher || undefined,
                publishTime: info.publishTime || undefined,
                isbn: info.isbn || undefined,
                wordCount: info.wordCount || undefined,
                rating: info.rating || undefined,
                ratingCount: info.ratingCount || undefined,
                chapters,
                highlights: mergeHighlights(b.highlights, hi.highlights, chapterMap),
                reviews: mergeReviews(b.reviews, reviews),
                progress: progress.progress,
                currentChapterUid: progress.chapterUid || undefined,
                currentChapterTitle: currentChapterTitle ?? b.currentChapterTitle,
                recordReadingTime: progress.recordReadingTime,
                finishReading: progress.finishReading,
                finishTime: progress.finishTime || undefined,
                readUpdateTime: progress.updateTime || b.readUpdateTime,
                lastContentSyncAt: new Date().toISOString(),
                syncError: undefined,
              }
            }),
          }))
        } catch (err) {
          const message = err instanceof Error ? err.message : '同步失败'
          set((s) => ({
            books: s.books.map((b) => (b.id === id ? { ...b, syncError: message } : b)),
          }))
          throw err
        }
      },

      syncAll: async () => {
        const s = get()
        if (s.syncing) return { added: 0, updated: 0, total: s.books.length }
        // 立即置 syncing：① 自动更新预检最长 20s，期间 UI 也要有「同步中」反馈；
        // ② 收窄「双击同步在预检窗口内并发两次 syncShelf」的竞态（预检加长了这个窗口）
        set({ syncing: true, syncDone: 0, syncTotal: 0, syncCurrentTitle: '' })
        let result: ShelfSyncResult
        try {
          // Skill 自动更新（TTL 预检；失败静默降级，绝不阻断同步）——契约 §8
          await maybeAutoUpdateBeforeSync()
          // 网关回 upgrade_info 时：自动安装新 Skill 包后把书架同步重试一次（仅一次）
          result = await withSkillAutoUpgrade(() => get().syncShelf())
        } catch (err) {
          const message = err instanceof Error ? err.message : '同步失败'
          // 升级错误保留待重试请求：用户手动更新成功后自动重放本次同步
          if (isWereadUpgradeError(err)) setPendingRequest('syncAll')
          set({ syncing: false, syncError: message })
          throw err
        }
        const targets = get().books.filter((b) => b.type === 'ebook')
        set({ syncDone: 0, syncTotal: targets.length, syncCurrentTitle: '' })
        let failed = 0
        for (const b of targets) {
          set({ syncCurrentTitle: b.title })
          try {
            await get().syncBookContent(b.id)
          } catch {
            failed++
          }
          set({ syncDone: get().syncDone + 1 })
        }
        set({
          syncing: false,
          syncError: failed ? `${failed} 本书内容同步失败，可稍后重试` : null,
        })
        return result
      },

      updateHighlightNote: (bookId, bookmarkId, note) =>
        set((s) => ({
          books: s.books.map((b) =>
            b.id !== bookId
              ? b
              : {
                  ...b,
                  highlights: b.highlights.map((h) =>
                    h.bookmarkId === bookmarkId
                      ? {
                          ...h,
                          localNote: note.trim() || undefined,
                          localNoteUpdatedAt: note.trim() ? new Date().toISOString() : undefined,
                        }
                      : h,
                  ),
                },
          ),
        })),

      updateReviewContent: (bookId, reviewId, content) =>
        set((s) => ({
          books: s.books.map((b) =>
            b.id !== bookId
              ? b
              : {
                  ...b,
                  reviews: b.reviews.map((r) => {
                    if (r.reviewId !== reviewId) return r
                    const trimmed = content.trim()
                    // 清空编辑：恢复到远端内容
                    if (!trimmed) return { ...r, localContent: undefined, remoteContentAtEdit: undefined, conflict: false }
                    // 首次编辑记录远端基线；再次编辑只改本地内容（基线不变，冲突检测仍对照原始远端）
                    const isFirstEdit = r.localContent === undefined
                    return {
                      ...r,
                      localContent: content,
                      remoteContentAtEdit: isFirstEdit ? r.content : r.remoteContentAtEdit,
                      conflict: false,
                    }
                  }),
                },
          ),
        })),

      resolveReviewConflict: (bookId, reviewId, keep) =>
        set((s) => ({
          books: s.books.map((b) =>
            b.id !== bookId
              ? b
              : {
                  ...b,
                  reviews: b.reviews.map((r) => {
                    if (r.reviewId !== reviewId || !r.conflict) return r
                    if (keep === 'remote') {
                      return { ...r, localContent: undefined, remoteContentAtEdit: undefined, conflict: false }
                    }
                    // 保留本地：以当前远端内容为新基线，消除冲突标记
                    return { ...r, remoteContentAtEdit: r.content, conflict: false }
                  }),
                },
          ),
        })),

      dismissRemoteDeleted: (bookId, kind, id) =>
        set((s) => ({
          books: s.books.map((b) => {
            if (b.id !== bookId) return b
            if (kind === 'highlight') {
              return { ...b, highlights: b.highlights.filter((h) => !(h.bookmarkId === id && h.remoteDeleted)) }
            }
            return { ...b, reviews: b.reviews.filter((r) => !(r.reviewId === id && r.remoteDeleted)) }
          }),
        })),

      addBookNote: (bookId, note) =>
        set((s) => ({
          books: s.books.map((b) =>
            b.id !== bookId
              ? b
              : {
                  ...b,
                  aiNotes: [{ ...note, id: uid('booknote'), createdAt: new Date().toISOString() }, ...(b.aiNotes ?? [])],
                },
          ),
        })),

      removeBookNote: (bookId, noteId) =>
        set((s) => ({
          books: s.books.map((b) => (b.id !== bookId ? b : { ...b, aiNotes: (b.aiNotes ?? []).filter((n) => n.id !== noteId) })),
        })),

      removeBook: (id) =>
        set((s) => {
          const b = s.books.find((x) => x.id === id)
          if (!b) return s
          return {
            books: s.books.filter((x) => x.id !== id),
            removedBookIds: s.removedBookIds.includes(b.bookId) ? s.removedBookIds : [...s.removedBookIds, b.bookId],
          }
        }),

      restoreBook: (bookId) =>
        set((s) => ({ removedBookIds: s.removedBookIds.filter((x) => x !== bookId) })),

      getBook: (id) => get().books.find((b) => b.id === id),
    }),
    {
      name: 'sg-books',
      version: 1,
      storage: createThrottledStorage(),
      // 同步进度为瞬时态，不落盘（避免应用中途退出后残留 syncing=true 卡住界面）
      partialize: (s) => ({
        books: s.books,
        removedBookIds: s.removedBookIds,
        lastShelfSyncAt: s.lastShelfSyncAt,
        syncError: s.syncError,
      }),
    },
  ),
)

/** 便捷 hook：按 id 订阅单本书 */
export const useBookById = (id: string | undefined) =>
  useBooksStore((s) => (id ? s.books.find((b) => b.id === id) : undefined))
