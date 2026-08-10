/**
 * 双向关联（知识卡片 ⇄ 便签/卡片）辅助函数。
 *
 * 数据模型：Note.relatedIds 只存出链（A→B、A→C），反向关联（B→A）由查询得出，
 * 天然双向一致。本模块只做纯查询/过滤，写入直接走 useNotesStore.updateNote。
 */
import type { Note } from '@/types'
import { useNotesStore } from '@/store/useNotesStore'

/** 可关联范围：知识卡片 + 日常便签（daily/weekly/monthly/memo），排除 plan 与回收站 */
export function isLinkable(n: Note): boolean {
  return n.kind !== 'plan' && !n.deletedAt
}

/**
 * 某卡片的全部关联目标（出链 + 入链，去重）。
 * 已删除/不可关联的悬挂引用自动过滤；返回的 Note 均为活跃对象。
 */
export function getRelatedTargets(noteId: string): Note[] {
  const all = useNotesStore.getState().notes
  const outgoing = all.find((n) => n.id === noteId)?.relatedIds ?? []
  const incoming = all.filter((n) => n.relatedIds?.includes(noteId)).map((n) => n.id)
  const ids = [...outgoing, ...incoming].filter((id, i, arr) => id !== noteId && arr.indexOf(id) === i)
  const byId = new Map(all.map((n) => [n.id, n]))
  return ids.map((id) => byId.get(id)).filter((n): n is Note => !!n && isLinkable(n))
}

/** 批量设置某卡片的出链（选择器确认后 diff 写入） */
export function setRelatedIds(noteId: string, ids: string[]): void {
  useNotesStore.getState().updateNote(noteId, { relatedIds: ids.length ? ids : undefined })
}

/**
 * 解除 a ⇄ b 之间的关联。因为只存一份出链，先看 a 的出链里有没有 b：
 * 有 → 解除 a 的出链；没有（说明是 b → a 的入链）→ 解除 b 的出链。
 */
export function unlinkRelated(aId: string, bId: string): void {
  const store = useNotesStore.getState()
  const a = store.getById(aId)
  if (a?.relatedIds?.includes(bId)) {
    setRelatedIds(aId, a.relatedIds.filter((id) => id !== bId))
    return
  }
  const b = store.getById(bId)
  if (b?.relatedIds?.includes(aId)) {
    setRelatedIds(bId, b.relatedIds.filter((id) => id !== aId))
  }
}

/** 知识卡片 + 全部日常便签（选择器候选项，排除 plan 与回收站） */
export function getLinkableNotes(): Note[] {
  return useNotesStore.getState().notes.filter(isLinkable)
}
