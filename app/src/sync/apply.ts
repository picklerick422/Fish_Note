/**
 * 增量同步 v2 · 批量应用远端 patch（纯逻辑，不依赖 React / zustand / 浏览器 API）
 *
 * 契约 §6：
 * - 一次 apply ≤200 条；每个 store 一次 commit（O(n) 重建数组 + 一次 setState）；
 * - 墓碑（deletedAt 非空）= 本地打删除标记；本地不存在 + 墓碑 → 跳过（不复活）；
 * - 同 seq 重复应用无副作用（幂等，见 client 的 appliedSeq 闸门 + 本文件纯函数语义）。
 * 编辑守卫（guard）在应用前拆分字段：正在编辑的正文推迟，标题/标签等照常应用。
 */
import type { EntityRecord, FieldMap, HydrateEntry, SyncPatch } from './types.ts'
import { APPLY_BATCH_MAX, decodeFieldValue, isRecord } from './types.ts'
import type { EntityDef, StoreKey } from './registry.ts'
import {
  getEntityDef,
  idOfRecord,
  isTombstoned,
  recomputeNotebookCounts,
  decodePatchFields,
} from './registry.ts'
import type { EditGuard } from './guard.ts'

/** 每个 store 的读写适配器：Web 侧接 zustand，Node 测试给内存桩 */
export interface ApplyStoreAdapter {
  readonly store: StoreKey
  /** 读该实体当前全部记录（集合=数组；单例=[record]；不存在=[]） */
  read(entity: string): EntityRecord[]
  /** 一次写回：集合按 collection 字段名给数组；单例按实体名给记录（适配器负责合并进 state） */
  commit(collections: Record<string, EntityRecord[]>, singletons: Record<string, EntityRecord>): void
}

export interface ApplyOptions {
  adapters: Partial<Record<StoreKey, ApplyStoreAdapter>>
  guard?: EditGuard
  /** 单次 apply 上限（契约 ≤200） */
  maxBatch?: number
}

/** 一条记录应用后的结果（client 用它更新防回环基线与 pending 统计） */
export interface AppliedRecord {
  entity: string
  id: string
  /** 应用后的完整记录 */
  record: EntityRecord
  /** 本次应用的全部字段（编码值，可能跨多条 patch 合并） */
  fields: FieldMap
  /** 应用后的 deletedAt（非墓碑为 null） */
  deletedAt: string | null
}

export interface ApplyResult {
  /** 实际应用的 patch 数 */
  applied: number
  /** 跳过（未知实体 / 本地不存在 + 墓碑 / 无适配器） */
  skipped: number
  /** 被编辑守卫推迟的 patch 数 */
  deferred: number
  /** 触达的 store（去重） */
  stores: StoreKey[]
  /** 未知实体名（client 记 diag，不报错不删数据） */
  unknownEntities: string[]
  /** 应用后的记录（更新基线；一条记录可能由多条 patch 合成一次记录） */
  records: AppliedRecord[]
}

/** hydrate 应用结果（壳内 RDB 全量快照写回） */
export interface HydrateApplyResult {
  stores: StoreKey[]
  /** 涉及的实体数 */
  entities: number
  /** 写入的记录数 */
  records: number
}

interface EntityTouched {
  def: EntityDef
  /** id → 当前记录（在 read 结果上加改动） */
  byId: Map<string, EntityRecord>
  /** 读入时的原始顺序（id 列表） */
  order: string[]
  /** 新追加的 id（保持追加顺序） */
  appended: string[]
  /** 每条记录本次应用的字段并集 */
  fieldsById: Map<string, FieldMap>
}

function emptyResult(): ApplyResult {
  return { applied: 0, skipped: 0, deferred: 0, stores: [], unknownEntities: [], records: [] }
}

/**
 * 应用一批远端 patch（≤200 条）。返回应用统计与「应用后的记录」快照。
 * 兼容空/畸形 patch：跳过并计数，绝不抛错（同步链路不能因为一条坏数据停摆）。
 */
export function applyPatches(patches: readonly SyncPatch[], options: ApplyOptions): ApplyResult {
  const result = emptyResult()
  const maxBatch = Math.max(0, options.maxBatch ?? APPLY_BATCH_MAX)
  const batch = patches.slice(0, maxBatch)

  // 1) 按 store 分组，保持 patch 原始顺序（后到的 patch 覆盖先到的同字段）
  const storePatches = new Map<StoreKey, Array<{ patch: SyncPatch; def: EntityDef }>>()
  for (const patch of batch) {
    if (!isRecord(patch) || typeof patch.entity !== 'string' || typeof patch.id !== 'string') {
      result.skipped++
      continue
    }
    const def = getEntityDef(patch.entity)
    if (!def) {
      if (!result.unknownEntities.includes(patch.entity)) result.unknownEntities.push(patch.entity)
      result.skipped++
      continue
    }
    if (!def.local) {
      // chat_thread：2in1 无本地集合，只登记不应用（不视为错误）
      result.skipped++
      continue
    }
    const list = storePatches.get(def.store)
    if (list) list.push({ patch, def })
    else storePatches.set(def.store, [{ patch, def }])
  }

  // 2) 每个 store 只读一次、只 commit 一次
  for (const [store, list] of storePatches) {
    const adapter = options.adapters[store]
    if (!adapter) {
      result.skipped += list.length
      continue
    }
    const touched = new Map<string, EntityTouched>()
    const ensure = (def: EntityDef): EntityTouched => {
      const existing = touched.get(def.name)
      if (existing) return existing
      const state: EntityTouched = { def, byId: new Map(), order: [], appended: [], fieldsById: new Map() }
      for (const record of adapter.read(def.name)) {
        const id = idOfRecord(def, record)
        if (!id) continue
        state.byId.set(id, record)
        state.order.push(id)
      }
      touched.set(def.name, state)
      return state
    }

    for (const { patch, def } of list) {
      // 编辑守卫：拆出「可立即应用字段」与「推迟字段」
      let effective: SyncPatch | null = patch
      if (options.guard) {
        const split = options.guard.split(patch)
        if (split.deferred.length > 0) {
          options.guard.defer(patch, split.deferred)
          result.deferred++
        }
        effective = split.apply
      }
      if (!effective) continue
      const fields: FieldMap = isRecord(effective.fields) ? effective.fields : {}
      const state = ensure(def)
      const id = effective.id
      const tombstone = typeof effective.deletedAt === 'string' && effective.deletedAt !== ''
      const existing = state.byId.get(id)

      if (!existing) {
        if (tombstone) {
          // 本地没有这条记录 + 远端墓碑 → 无需复活/删除，跳过
          result.skipped++
          continue
        }
        // 新记录：immutable（id/createdAt）也一并接收
        const record: EntityRecord = { ...decodePatchFields(def, fields) }
        if (def.storesId && record.id === undefined) record.id = id
        state.byId.set(id, record)
        state.appended.push(id)
      } else {
        const merged: EntityRecord = { ...existing, ...decodePatchFields(def, fields, existing) }
        if (tombstone) merged.deletedAt = effective.deletedAt
        // updatedAt 派生字段：两端取较新（DESIGN §3.3），保证列表排序不被远端旧值拉回去
        if (def.fields.updatedAt === 'derived') {
          const remote = fields.updatedAt === undefined ? null : decodeFieldValue(fields.updatedAt)
          if (typeof remote === 'string') {
            const local = typeof existing.updatedAt === 'string' ? existing.updatedAt : ''
            merged.updatedAt = local > remote ? local : remote
          }
        }
        state.byId.set(id, merged)
      }

      const applied = state.fieldsById.get(id) ?? {}
      for (const [field, value] of Object.entries(fields)) {
        // skip/derived 未实际写入的字段不计入基线（否则基线与本地状态错位）
        const strategy = def.fields[field]
        if (strategy === 'skip' || strategy === 'derived') continue
        applied[field] = value
      }
      if (tombstone) applied.deletedAt = JSON.stringify(effective.deletedAt)
      state.fieldsById.set(id, applied)
      result.applied++
    }

    // 3) 重建数组并为「派生字段本地重算」补一刀
    const collections: Record<string, EntityRecord[]> = {}
    const singletons: Record<string, EntityRecord> = {}
    for (const state of touched.values()) {
      const { def } = state
      const build = (): EntityRecord[] => {
        const out: EntityRecord[] = []
        for (const id of state.order) {
          const next = state.byId.get(id)
          if (next) out.push(next)
        }
        for (const id of state.appended) {
          const next = state.byId.get(id)
          if (next) out.push(next)
        }
        return out
      }
      if (def.collection === null) {
        const id = def.fixedId ?? 'default'
        const next = state.byId.get(id) ?? state.byId.get(state.order[0] ?? '')
        if (next) singletons[def.name] = next
      } else {
        collections[def.collection] = build()
      }
    }

    // Notebook.count 必须和 notes 一起重算后再 commit（否则 UI 角标闪一下旧值）
    if (store === 'sg-notes') {
      const notesTouched = touched.get('note')
      const notebooksTouched = touched.get('notebook')
      if (notesTouched || notebooksTouched) {
        const notes = collections.notes ?? adapter.read('note')
        const notebooks = collections.notebooks ?? adapter.read('notebook')
        collections.notes = notes
        collections.notebooks = recomputeNotebookCounts(notebooks, notes)
      }
    }

    adapter.commit(collections, singletons)
    if (!result.stores.includes(store)) result.stores.push(store)

    // 4) 汇总「应用后的记录」快照（每条记录合成一次）
    for (const state of touched.values()) {
      for (const id of [...state.order, ...state.appended]) {
        const record = state.byId.get(id)
        if (!record) continue
        const fields = state.fieldsById.get(id) ?? {}
        if (Object.keys(fields).length === 0) continue
        result.records.push({
          entity: state.def.name,
          id,
          record,
          fields,
          deletedAt: typeof record.deletedAt === 'string' && record.deletedAt !== '' ? record.deletedAt : null,
        })
      }
    }
  }

  return result
}

/**
 * hydrate：用壳内 RDB 的全量快照替换本地同步域数据（一次性、按 store 一次 commit）。
 * 只替换快照中出现的实体；未出现的实体保持本地不动（旧壳快照缺字段时不误删数据）。
 */
export function applyHydrateSnapshot(entries: readonly HydrateEntry[], options: ApplyOptions): HydrateApplyResult {
  const result: HydrateApplyResult = { stores: [], entities: 0, records: 0 }
  interface Bucket {
    def: EntityDef
    records: EntityRecord[]
  }
  const buckets = new Map<string, Bucket>()
  for (const entry of entries) {
    if (!entry || typeof entry.entity !== 'string' || typeof entry.id !== 'string') continue
    const def = getEntityDef(entry.entity)
    if (!def || !def.local) continue
    const bucket = buckets.get(def.name) ?? { def, records: [] }
    const fields = isRecord(entry.fields) ? entry.fields : {}
    const record: EntityRecord = { ...decodePatchFields(def, fields) }
    if (def.storesId) record.id = entry.id
    // 契约 D5：staging docs 用 deleted 标记墓碑；fields 里通常不带 deletedAt，这里补一个删除时间
    const hasDeletedAt = typeof record.deletedAt === 'string' && record.deletedAt !== ''
    if (entry.deleted === true && !hasDeletedAt) record.deletedAt = new Date().toISOString()
    bucket.records.push(record)
    buckets.set(def.name, bucket)
  }

  const byStore = new Map<StoreKey, Bucket[]>()
  for (const bucket of buckets.values()) {
    const list = byStore.get(bucket.def.store)
    if (list) list.push(bucket)
    else byStore.set(bucket.def.store, [bucket])
  }

  for (const [store, list] of byStore) {
    const adapter = options.adapters[store]
    if (!adapter) continue
    const collections: Record<string, EntityRecord[]> = {}
    const singletons: Record<string, EntityRecord> = {}
    for (const { def, records } of list) {
      if (def.collection === null) {
        if (records.length > 0) singletons[def.name] = records[0]
      } else {
        collections[def.collection] = records
      }
    }
    if (store === 'sg-notes') {
      const notes = collections.notes
      const notebooks = collections.notebooks ?? adapter.read('notebook')
      if (notes) {
        collections.notebooks = recomputeNotebookCounts(notebooks, notes)
      }
    }
    adapter.commit(collections, singletons)
    result.stores.push(store)
    result.entities += list.length
    result.records += list.reduce((sum, bucket) => sum + bucket.records.length, 0)
  }
  return result
}

/** 统计一批 patch 涉及的实体（诊断日志用） */
export function summarizePatches(patches: readonly SyncPatch[]): Record<string, number> {
  const out: Record<string, number> = {}
  for (const patch of patches) {
    if (!isRecord(patch) || typeof patch.entity !== 'string') continue
    out[patch.entity] = (out[patch.entity] ?? 0) + 1
  }
  return out
}

/** 记录是否为墓碑（供 client/UI 复用） */
export function isTombstoneRecord(record: EntityRecord): boolean {
  return isTombstoned(record)
}
