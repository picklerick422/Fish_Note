/**
 * 增量同步 v2 · 编辑守卫（DESIGN §7.6）
 *
 * 正在编辑的文本字段收到远端 patch 时不覆盖本地内容：
 * 把该 patch 的 protected 字段推迟，等编辑结束（失焦/切走）后再应用；
 * 未受保护的字段（标题/标签/置顶…）照常立即应用，不牺牲同步实时性。
 *
 * 纯逻辑：正在编辑什么由调用方注入（Web 侧来自 useSyncStore，Node 测试直接给桩）。
 */
import type { SyncPatch } from './types.ts'

export interface EditingRef {
  entity: string
  id: string
  /** 受保护的字段（编辑中的文本字段，如 ['contentMarkdown']） */
  fields: string[]
}

export interface DeferredPatch {
  patch: SyncPatch
  /** 被推迟的字段 */
  fields: string[]
  /** 推迟时刻（诊断用） */
  at: number
}

export interface GuardSplit {
  /** 可立即应用的部分；null = 全部推迟（或没有可应用字段） */
  apply: SyncPatch | null
  /** 被推迟的字段；空数组 = 未触发守卫 */
  deferred: string[]
}

export interface EditGuard {
  /** 当前是否正在编辑该实体记录 */
  isEditing(entity: string, id: string): boolean
  /** 该字段是否受保护 */
  protects(entity: string, id: string, field: string): boolean
  /** 拆分 patch：受保护字段推迟，其余立即应用 */
  split(patch: SyncPatch): GuardSplit
  /** 记录推迟项（split 之后由 client 调用） */
  defer(patch: SyncPatch, fields: string[]): void
  /** 取走全部推迟项（编辑结束后由 client 应用） */
  takeAll(): DeferredPatch[]
  /** 取走指定记录的推迟项 */
  takeFor(entity: string, id: string): DeferredPatch[]
  /** 队列长度（UI 角标/诊断用） */
  size(): number
  /** 清空（resetAllData / 换账号） */
  clear(): void
}

/** 推迟队列上限：编辑一篇文章期间远端狂推也不至于吃满内存 */
const MAX_DEFERRED = 100

export function createEditGuard(getEditing: () => EditingRef | null, now: () => number = () => Date.now()): EditGuard {
  let deferred: DeferredPatch[] = []

  const protects = (entity: string, id: string, field: string): boolean => {
    const editing = getEditing()
    if (!editing) return false
    if (editing.entity !== entity || editing.id !== id) return false
    // 未声明字段时保守保护全部（宁可延迟也不覆盖用户正在输入的正文）
    if (editing.fields.length === 0) return true
    return editing.fields.includes(field)
  }

  const isEditing = (entity: string, id: string): boolean => {
    const editing = getEditing()
    return !!editing && editing.entity === entity && editing.id === id
  }

  return {
    isEditing,
    protects,
    split(patch: SyncPatch): GuardSplit {
      const tombstone = typeof patch.deletedAt === 'string' && patch.deletedAt !== ''
      if (!isEditing(patch.entity, patch.id)) return { apply: patch, deferred: [] }
      const fieldNames = Object.keys(patch.fields ?? {})
      const guarded = fieldNames.filter((field) => protects(patch.entity, patch.id, field))
      // 墓碑：删除整个记录无法只推迟一部分字段，整条推迟
      if (tombstone) {
        return { apply: null, deferred: [...fieldNames, 'deletedAt'] }
      }
      if (guarded.length === 0) return { apply: patch, deferred: [] }
      const rest: Record<string, string> = {}
      for (const [field, value] of Object.entries(patch.fields ?? {})) {
        if (!guarded.includes(field)) rest[field] = value
      }
      const apply = Object.keys(rest).length > 0 ? { ...patch, fields: rest } : null
      return { apply, deferred: guarded }
    },
    defer(patch: SyncPatch, fields: string[]): void {
      if (deferred.length >= MAX_DEFERRED) deferred.shift()
      deferred.push({ patch, fields, at: now() })
    },
    takeAll(): DeferredPatch[] {
      const out = deferred
      deferred = []
      return out
    },
    takeFor(entity: string, id: string): DeferredPatch[] {
      const out = deferred.filter((item) => item.patch.entity === entity && item.patch.id === id)
      deferred = deferred.filter((item) => !(item.patch.entity === entity && item.patch.id === id))
      return out
    },
    size(): number {
      return deferred.length
    },
    clear(): void {
      deferred = []
    },
  }
}
