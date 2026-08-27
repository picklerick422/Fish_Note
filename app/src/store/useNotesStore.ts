import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { Note, Notebook, NoteKind, PlanItem, KnowledgeSource } from '@/types'
import { uid } from '@/lib/utils'
import { createThrottledStorage } from '@/lib/persistStorage'
import { classifyWithConfidence } from '@/lib/classifier'
import { trackCategoryAuto, trackCategoryCorrected } from '@/lib/metrics'
import { rebuildPlanMarkdown } from '@/lib/plan'
import { seedNotebooks, seedNotes } from './seed'

export interface NoteFilter {
  /** 标题/正文/标签模糊搜索 */
  query?: string
  notebookId?: string | 'all'
  kind?: NoteKind | 'all'
  tag?: string
  /** true 时只返回回收站内容 */
  onlyDeleted?: boolean
  /** true 时同时包含已删除 */
  includeDeleted?: boolean
}

export interface NewNoteInput {
  title: string
  contentMarkdown: string
  notebookId?: string
  kind?: NoteKind
  tags?: string[]
  color?: string
  pinned?: boolean
  aiGenerated?: boolean
  planItems?: PlanItem[]
  /** 知识卡片分类（仅 kind='knowledge'） */
  category?: string
  /** 知识卡片来源元数据（仅 kind='knowledge'） */
  source?: KnowledgeSource
}

interface NotesState {
  notes: Note[]
  notebooks: Notebook[]
  /** 新建便签，返回创建后的完整对象 */
  addNote: (input: NewNoteInput) => Note
  updateNote: (id: string, patch: Partial<Omit<Note, 'id' | 'createdAt'>>) => void
  /** 软删除（进回收站） */
  deleteNote: (id: string) => void
  /** 从回收站恢复 */
  restoreNote: (id: string) => void
  /** 彻底删除 */
  destroyNote: (id: string) => void
  /** 清理回收站中超过保留期（30 天）的便签，返回被清除的数量 */
  purgeExpired: () => number
  togglePin: (id: string) => void
  addTag: (id: string, tag: string) => void
  removeTag: (id: string, tag: string) => void
  addNotebook: (name: string, icon?: string) => Notebook
  updateNotebook: (id: string, patch: Partial<Omit<Notebook, 'id'>>) => void
  /** 删除笔记本；其中便签移到第一个剩余笔记本 */
  deleteNotebook: (id: string) => void
  getById: (id: string) => Note | undefined
  /** 筛选 + 搜索；结果按 置顶优先 → updatedAt 倒序 */
  searchNotes: (filter?: NoteFilter) => Note[]
  /** 全部标签（去重，按出现频率降序） */
  allTags: () => string[]
  /** 计划条目操作（均同步重建 contentMarkdown，保证正文与卡片一致） */
  togglePlanItem: (noteId: string, itemId: string) => void
  updatePlanItem: (noteId: string, itemId: string, patch: Partial<Omit<PlanItem, 'id'>>) => void
  addPlanItem: (noteId: string, item: PlanItem) => void
  deletePlanItem: (noteId: string, itemId: string) => void
  reorderPlanItems: (noteId: string, fromIndex: number, toIndex: number) => void
  /** AI 完善：用 1~N 条新条目替换原条目 */
  replacePlanItem: (noteId: string, itemId: string, newItems: PlanItem[]) => void
}

/**
 * 增量维护笔记本计数：只对有变化的笔记本套用 delta，避免旧 withCounts 在
 * 每次 note 变更（尤其逐键 updateNote）时做 O(notebooks × notes) 全量扫描。
 * delta 形如 { [notebookId]: ±n }；无变化时原样返回（保持引用，减少重渲染）。
 */
/**
 * 历史数据兜底：旧版本 AI 完善可能把同一 id 赋给多条计划条目（模型回显重复 id），
 * 导致多条计划共用同一 React key、首页显示复制异常。水合时统一补齐唯一 id。
 * 幂等：无重复时原样返回（保持引用，不触发多余渲染）。
 */
function dedupePlanItemIds(notes: Note[]): Note[] {
  let touched = false
  const next = notes.map((n) => {
    if (!n.planItems || n.planItems.length < 2) return n
    const seen = new Set<string>()
    const planItems = n.planItems.map((pi) => {
      if (!pi.id || seen.has(pi.id)) {
        touched = true
        return { ...pi, id: uid('pi') }
      }
      seen.add(pi.id)
      return pi
    })
    return touched ? { ...n, planItems } : n
  })
  return touched ? next : notes
}

function applyCountDeltas(notebooks: Notebook[], deltas: Record<string, number>): Notebook[] {
  if (Object.keys(deltas).length === 0) return notebooks
  return notebooks.map((nb) => {
    const d = deltas[nb.id]
    return d ? { ...nb, count: Math.max(0, nb.count + d) } : nb
  })
}

function applyFilter(notes: Note[], filter?: NoteFilter): Note[] {
  const f = filter ?? {}
  const q = f.query?.trim().toLowerCase()
  const list = notes.filter((n) => {
    if (f.onlyDeleted ? !n.deletedAt : n.deletedAt && !f.includeDeleted) return false
    if (f.notebookId && f.notebookId !== 'all' && n.notebookId !== f.notebookId) return false
    if (f.kind && f.kind !== 'all' && n.kind !== f.kind) return false
    if (f.tag && !n.tags.includes(f.tag)) return false
    if (q) {
      const hay = `${n.title}\n${n.contentMarkdown}\n${n.tags.join(' ')}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.updatedAt.localeCompare(a.updatedAt)
  })
}

export const useNotesStore = create<NotesState>()(
  persist(
    (set, get) => ({
      notes: seedNotes(),
      notebooks: seedNotebooks(),

      addNote: (input) => {
        const now = new Date().toISOString()
        // 知识卡片不归属任何笔记本，也不计入笔记本计数（独立于便签体系）
        const isKnowledge = input.kind === 'knowledge'
        const notebookId = isKnowledge ? '' : input.notebookId ?? get().notebooks[0]?.id ?? 'nb-daily'
        const { category: autoCat, confidence: autoConf } = classifyWithConfidence(`${input.title ?? ''}\n${input.contentMarkdown}`)
        const note: Note = {
          id: uid('note'),
          title: input.title.trim() || '未命名便签',
          contentMarkdown: input.contentMarkdown,
          notebookId,
          kind: input.kind ?? 'memo',
          tags: input.tags ?? [],
          color: input.color,
          pinned: input.pinned ?? false,
          createdAt: now,
          updatedAt: now,
          deletedAt: null,
          aiGenerated: input.aiGenerated ?? false,
          planItems: input.planItems,
          category: input.category,
          source: input.source,
          autoCategory: autoCat,
          autoConfidence: autoConf,
        }
        try { trackCategoryAuto() } catch { /* ignore */ }
        set((s) => ({
          notes: [note, ...s.notes],
          notebooks: isKnowledge ? s.notebooks : applyCountDeltas(s.notebooks, { [note.notebookId]: 1 }),
        }))
        return note
      },

      updateNote: (id, patch) =>
        set((s) => {
          const shouldReclassify = patch.title !== undefined || patch.contentMarkdown !== undefined || (Array.isArray((patch as unknown as { tags?: unknown }).tags) && ((patch as unknown as { tags: unknown[] }).tags.length >= 0))
          const target = s.notes.find((n) => n.id === id)
          const need = shouldReclassify
          const notes = s.notes.map((n) => {
            if (n.id !== id) return n
            let extra: Partial<Note> = {}
            // 经验：用户手动改 tags 时，若 autoCategory 与最终 tags 无交集，视为一次纠错（粗略）
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            if (Array.isArray((patch as any).tags)) {
              try {
                const before = (n.autoCategory ?? '')
                // 先按 tags 粗判：若 tags 里包含某分类关键词，则认为用户纠正了分类
                // eslint-disable-next-line @typescript-eslint/no-explicit-any
                const tagStr = ((patch as any).tags as string[]).join(' ')
                if (before && before !== '其他' && !tagStr.includes(before)) {
                  trackCategoryCorrected()
                }
              } catch { /* ignore */ }
            }
            if (need) {
              const nextTitle = (patch.title ?? n.title) as string
              const nextBody = (patch.contentMarkdown ?? n.contentMarkdown) as string
              const { category: c, confidence: cf } = classifyWithConfidence(`${nextTitle}\n${nextBody}`)
              extra = { autoCategory: c, autoConfidence: cf }
            }
            return { ...n, ...patch, ...extra, id: n.id, createdAt: n.createdAt, updatedAt: new Date().toISOString() }
          })
          // 逐键编辑（内容/标题/标签）极高频但不影响计数——只有 notebookId / deletedAt
          // 变化才需增量调整计数，避免每次击键全量重算
          if (!target) return { notes }
          const next = notes.find((n) => n.id === id)!
          const wasLive = !target.deletedAt
          const isLive = !next.deletedAt
          const deltas: Record<string, number> = {}
          if (wasLive && !isLive) {
            deltas[target.notebookId] = (deltas[target.notebookId] ?? 0) - 1
          } else if (!wasLive && isLive) {
            deltas[next.notebookId] = (deltas[next.notebookId] ?? 0) + 1
          } else if (wasLive && isLive && target.notebookId !== next.notebookId) {
            deltas[target.notebookId] = (deltas[target.notebookId] ?? 0) - 1
            deltas[next.notebookId] = (deltas[next.notebookId] ?? 0) + 1
          }
          return { notes, notebooks: applyCountDeltas(s.notebooks, deltas) }
        }),

      deleteNote: (id) =>
        set((s) => {
          const target = s.notes.find((n) => n.id === id)
          const notes = s.notes.map((n) =>
            n.id === id ? { ...n, deletedAt: new Date().toISOString(), pinned: false } : n,
          )
          // 仅当该便签原本活跃（未删除）时计数才减
          const deltas = target && !target.deletedAt ? { [target.notebookId]: -1 } : {}
          return { notes, notebooks: applyCountDeltas(s.notebooks, deltas) }
        }),

      restoreNote: (id) =>
        set((s) => {
          const target = s.notes.find((n) => n.id === id)
          const notes = s.notes.map((n) => (n.id === id ? { ...n, deletedAt: null } : n))
          // 仅当该便签原本在回收站（已删除）时计数才加
          const deltas = target && target.deletedAt ? { [target.notebookId]: 1 } : {}
          return { notes, notebooks: applyCountDeltas(s.notebooks, deltas) }
        }),

      destroyNote: (id) =>
        set((s) => {
          const target = s.notes.find((n) => n.id === id)
          const notes = s.notes.filter((n) => n.id !== id)
          // 彻底删除：仅当原本活跃时计数才减（已删除的本就不计入）
          const deltas = target && !target.deletedAt ? { [target.notebookId]: -1 } : {}
          return { notes, notebooks: applyCountDeltas(s.notebooks, deltas) }
        }),

      purgeExpired: () => {
        const CUTOFF = Date.now() - 30 * 86400000
        const prev = get().notes.length
        set((s) => {
          // 清除的均是已删除便签，不影响活跃计数，notebooks 保持不变
          const notes = s.notes.filter((n) => !(n.deletedAt && new Date(n.deletedAt).getTime() < CUTOFF))
          return { notes }
        })
        return prev - get().notes.length
      },

      togglePin: (id) =>
        set((s) => ({
          notes: s.notes.map((n) => (n.id === id ? { ...n, pinned: !n.pinned } : n)),
        })),

      addTag: (id, tag) =>
        set((s) => ({
          notes: s.notes.map((n) =>
            n.id === id && !n.tags.includes(tag) ? { ...n, tags: [...n.tags, tag] } : n,
          ),
        })),

      removeTag: (id, tag) =>
        set((s) => ({
          notes: s.notes.map((n) =>
            n.id === id ? { ...n, tags: n.tags.filter((t) => t !== tag) } : n,
          ),
        })),

      addNotebook: (name, icon = 'Folder') => {
        const notebook: Notebook = { id: uid('nb'), name: name.trim() || '未命名笔记本', icon, count: 0 }
        set((s) => ({ notebooks: [...s.notebooks, notebook] }))
        return notebook
      },

      updateNotebook: (id, patch) =>
        set((s) => ({
          notebooks: s.notebooks.map((nb) => (nb.id === id ? { ...nb, ...patch, id: nb.id } : nb)),
        })),

      deleteNotebook: (id) =>
        set((s) => {
          const deleted = s.notebooks.find((nb) => nb.id === id)
          const rest = s.notebooks.filter((nb) => nb.id !== id)
          if (!deleted || rest.length === 0 || rest.length === s.notebooks.length) return s
          const fallback = rest[0].id
          const notes = s.notes.map((n) => (n.notebookId === id ? { ...n, notebookId: fallback } : n))
          // 被删笔记本的活跃便签整体迁入 fallback：fallback 计数直接加上被删本已维护的活跃计数
          const notebooks = rest.map((nb) => (nb.id === fallback ? { ...nb, count: nb.count + deleted.count } : nb))
          return { notes, notebooks }
        }),

      getById: (id) => get().notes.find((n) => n.id === id),

      searchNotes: (filter) => applyFilter(get().notes, filter),

      allTags: () => {
        const freq = new Map<string, number>()
        for (const n of get().notes) {
          if (n.deletedAt) continue
          for (const t of n.tags) freq.set(t, (freq.get(t) ?? 0) + 1)
        }
        return [...freq.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t)
      },

      togglePlanItem: (noteId, itemId) =>
        set((s) => ({
          notes: s.notes.map((n) => {
            if (n.id !== noteId || !n.planItems) return n
            const planItems = n.planItems.map((pi) => (pi.id === itemId ? { ...pi, done: !pi.done } : pi))
            return {
              ...n,
              updatedAt: new Date().toISOString(),
              planItems,
              contentMarkdown: rebuildPlanMarkdown(n.contentMarkdown, planItems),
            }
          }),
        })),

      updatePlanItem: (noteId, itemId, patch) =>
        set((s) => ({
          notes: s.notes.map((n) => {
            if (n.id !== noteId || !n.planItems) return n
            const planItems = n.planItems.map((pi) => (pi.id === itemId ? { ...pi, ...patch, id: pi.id } : pi))
            return {
              ...n,
              updatedAt: new Date().toISOString(),
              planItems,
              contentMarkdown: rebuildPlanMarkdown(n.contentMarkdown, planItems),
            }
          }),
        })),

      addPlanItem: (noteId, item) =>
        set((s) => ({
          notes: s.notes.map((n) => {
            if (n.id !== noteId) return n
            const planItems = [...(n.planItems ?? []), item]
            return {
              ...n,
              updatedAt: new Date().toISOString(),
              planItems,
              contentMarkdown: rebuildPlanMarkdown(n.contentMarkdown, planItems),
            }
          }),
        })),

      deletePlanItem: (noteId, itemId) =>
        set((s) => ({
          notes: s.notes.map((n) => {
            if (n.id !== noteId || !n.planItems) return n
            const planItems = n.planItems.filter((pi) => pi.id !== itemId)
            return {
              ...n,
              updatedAt: new Date().toISOString(),
              planItems,
              contentMarkdown: rebuildPlanMarkdown(n.contentMarkdown, planItems),
            }
          }),
        })),

      reorderPlanItems: (noteId, fromIndex, toIndex) =>
        set((s) => ({
          notes: s.notes.map((n) => {
            if (n.id !== noteId || !n.planItems) return n
            const items = [...n.planItems]
            const [moved] = items.splice(fromIndex, 1)
            items.splice(toIndex, 0, moved)
            const planItems = items.map((pi, i) => ({ ...pi, order: i }))
            return {
              ...n,
              updatedAt: new Date().toISOString(),
              planItems,
              contentMarkdown: rebuildPlanMarkdown(n.contentMarkdown, planItems),
            }
          }),
        })),

      replacePlanItem: (noteId, itemId, newItems) =>
        set((s) => ({
          notes: s.notes.map((n) => {
            if (n.id !== noteId || !n.planItems) return n
            const idx = n.planItems.findIndex((pi) => pi.id === itemId)
            if (idx === -1) return n
            // AI 返回的 id 不可信（模型常回显同一 id），一律重新生成，避免多条共用
            // 同一 key 导致首页/便签页显示复制异常、勾选/删除时多条同时生效
            const planItems = [
              ...n.planItems.slice(0, idx),
              ...newItems.map((pi, i) => ({ ...pi, id: uid('pi'), order: idx + i })),
              ...n.planItems.slice(idx + 1),
            ].map((pi, i) => ({ ...pi, order: i }))
            return {
              ...n,
              updatedAt: new Date().toISOString(),
              planItems,
              contentMarkdown: rebuildPlanMarkdown(n.contentMarkdown, planItems),
            }
          }),
        })),
    }),
    {
      name: 'sg-notes',
      version: 1,
      storage: createThrottledStorage(),
      // 水合时治愈历史重复 id（见 dedupePlanItemIds）；merge 保持默认浅合并语义
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<NotesState>
        return { ...current, ...p, notes: dedupePlanItemIds(p.notes ?? current.notes) }
      },
    },
  ),
)

/** 便捷 hook：按 id 订阅单条便签 */
export const useNoteById = (id: string | undefined) =>
  useNotesStore((s) => (id ? s.notes.find((n) => n.id === id) : undefined))
