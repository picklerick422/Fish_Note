/**
 * 增量同步 v2 · push 日志（write-ahead journal）
 *
 * 契约 §6：journal 键 `fishnote-sync-journal`（不带 sg- 前缀），
 * 存 `{ <batchId>: [{entity,id,fields:[...],deleted,rev}] }` —— 只记字段名不记值，
 * push 成功后按 applySeq 清账；崩溃/重启后按字段名从当前 store 现读值重发。
 *
 * 纯逻辑：storage 由调用方注入（Web 用 localStorage，Node 测试用内存桩）。
 */
import type { FieldMap, JournalData, JournalOp, JournalPayload } from './types.ts'
import { JOURNAL_KEY, isRecord } from './types.ts'

export interface JournalStorage {
  getItem(key: string): string | null
  setItem(key: string, value: string): void
  removeItem(key: string): void
}

export interface JournalApi {
  /** 读当前未完成 batch（唯一一条；多条时取字段最多的一条并清掉其余） */
  read(): JournalData | null
  /** 覆盖写入 pending batch（同 batchId 幂等） */
  write(batchId: string, ops: JournalOp[]): void
  /** 按 batchId 清账；缺省清全部 */
  clear(batchId?: string): void
  /** 当前 pending 条数（UI 诊断用） */
  size(): number
  /** 清空（resetAllData/hydrate 前用） */
  reset(): void
}

/** 同时最多保留的 batch 数（正常只会有一条；异常重试残留的旧账最多留 3 条） */
const MAX_BATCHES = 3

/** 解析 journal 原文；坏 JSON / 非对象 → null（调用方记 diag，不阻塞同步） */
export function parseJournal(raw: string | null): JournalPayload | null {
  if (!raw) return null
  let value: unknown
  try {
    value = JSON.parse(raw) as unknown
  } catch {
    return null
  }
  if (!isRecord(value)) return null
  // 兼容两种写法：{<batchId>: ops[]}（契约）与 {batchId, ops}（自描述）
  if (typeof value.batchId === 'string' && Array.isArray(value.ops)) {
    return { [value.batchId]: normalizeOps(value.ops) }
  }
  const out: JournalPayload = {}
  for (const [batchId, ops] of Object.entries(value)) {
    if (Array.isArray(ops)) out[batchId] = normalizeOps(ops)
  }
  return Object.keys(out).length > 0 ? out : null
}

function normalizeOps(list: unknown[]): JournalOp[] {
  const out: JournalOp[] = []
  for (const item of list) {
    if (!isRecord(item)) continue
    if (typeof item.entity !== 'string' || typeof item.id !== 'string') continue
    const fields = Array.isArray(item.fields) ? item.fields.filter((f): f is string => typeof f === 'string') : []
    out.push({
      entity: item.entity,
      id: item.id,
      fields,
      deleted: item.deleted === true,
      rev: typeof item.rev === 'number' ? item.rev : 1,
    })
  }
  return out
}

/** 从 journal 恢复时重建线上字段值：按记录的字段名从当前 store 记录现读 */
export function recoverFieldMap(record: Record<string, unknown> | undefined, fieldNames: readonly string[]): FieldMap {
  const out: FieldMap = {}
  if (!record) return out
  for (const field of fieldNames) {
    if (!(field in record)) continue
    const text = JSON.stringify(record[field])
    out[field] = text === undefined ? 'null' : text
  }
  return out
}

export function createJournal(storage: JournalStorage, key = JOURNAL_KEY): JournalApi {
  const readPayload = (): JournalPayload | null => {
    try {
      return parseJournal(storage.getItem(key))
    } catch {
      return null
    }
  }

  const writePayload = (payload: JournalPayload): void => {
    const ids = Object.keys(payload)
    if (ids.length === 0) {
      storage.removeItem(key)
      return
    }
    // 只保留最近 MAX_BATCHES 条（对象键插入序 = 写入序，删最早的）
    while (ids.length > MAX_BATCHES) {
      const oldest = ids.shift()
      if (oldest !== undefined) delete payload[oldest]
    }
    try {
      storage.setItem(key, JSON.stringify(payload))
    } catch {
      // 写 journal 失败不阻断同步（配额满时 localStorage 全面失败，由 persistStorage 告警）
    }
  }

  return {
    read(): JournalData | null {
      const payload = readPayload()
      if (!payload) return null
      let bestId = ''
      let bestOps: JournalOp[] = []
      for (const [batchId, ops] of Object.entries(payload)) {
        if (ops.length > bestOps.length || (ops.length === bestOps.length && batchId > bestId)) {
          bestId = batchId
          bestOps = ops
        }
      }
      if (!bestId || bestOps.length === 0) return null
      return { batchId: bestId, ops: bestOps }
    },
    write(batchId: string, ops: JournalOp[]): void {
      if (!batchId) return
      const payload = readPayload() ?? {}
      payload[batchId] = ops
      writePayload(payload)
    },
    clear(batchId?: string): void {
      if (!batchId) {
        try {
          storage.removeItem(key)
        } catch {
          /* ignore */
        }
        return
      }
      const payload = readPayload()
      if (!payload) return
      delete payload[batchId]
      writePayload(payload)
    },
    size(): number {
      const payload = readPayload()
      if (!payload) return 0
      return Object.values(payload).reduce((sum, ops) => sum + ops.length, 0)
    },
    reset(): void {
      try {
        storage.removeItem(key)
      } catch {
        /* ignore */
      }
    },
  }
}
