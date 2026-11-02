/**
 * WebOpWriter.ets —— Web 推送的变更写入壳内 RDB（纯逻辑，无 @kit）
 *
 * 职责（DESIGN-v2 §7.4 / BRIDGE-v2 §2、§7）：
 * - 把 Web 的「字段级 op」套到壳内既有文档上：Web 不产生 HLC，由壳分配；
 * - 手工构造文档头（hlc / fieldHlc / deviceId / updatedAt / deletedAt），保证与手机端
 *   BaseRepo.nextHeader 同口径，从而使壳内数据与手机端 3-way 合并语义一致；
 * - D7 整批原子语义：先全量预校验，再逐条写；任一条写库失败则逆序补偿回滚
 *   （恢复旧文档/旧基线/删除已写 oplog 行），保证「整批要么全写要么不写」；
 * - 生成 syncPull 增量补丁（跳过 OP_SNAPSHOT 伪 op）与 hydrate 全量分片；
 * - 冲突裁决（local / remote / both）落库并清理冲突记录。
 */

import { FieldClock, ConflictRecord, OP_DELETE, OP_UPSERT } from '../core/model/Types'
import { docToFields, fieldsToDoc, readHeader, setEncodedField, withHeader } from '../core/sync/DocCodec'
import type { DocHeader } from '../core/sync/DocCodec'
import { OP_SNAPSHOT } from '../core/sync/Protocol'
import { Hlc } from '../core/sync/Hlc'
import { nowIso } from '../core/util/DateUtil'
import type { ShellStorePort } from './ShellSyncPorts'
import {
  ShellDocRow,
  ShellHydrateChunk,
  ShellPatch,
  ShellWebOp,
  shellUtf8Length,
  SHELL_META_LAST_HLC
} from './ShellSyncTypes'
import { shellPatchFromDoc, shellPatchJson, shellPatchesFromDocs } from './ShellSyncCodec'

/** 一批 Web op 的写入结果 */
export interface ShellApplyResult {
  applied: number
  skipped: number
  applySeq: number
}

/** syncPull 单页结果 */
export interface ShellPullBatch {
  patches: ShellPatch[]
  hasMore: boolean
  /** 本页处理后 Web 应前进到的水位（无数据时等于 afterSeq） */
  seq: number
}

/** 预校验后待落库的一条写（D7 两阶段的第一阶段产物） */
interface ShellPreparedWrite {
  entity: string
  id: string
  prev: string
  prevBase: string
  doc: string
  opType: string
}

/** 已落库条目（D7 补偿回滚记录，逆序回滚） */
interface ShellUndoRecord {
  entity: string
  id: string
  prev: string
  prevBase: string
  opId: string
}

/** 字段键分隔符（entity + id 拼 Map key 用，避免业务 id 冲突） */
const KEY_SEP: string = '\u0001'

/** Web 推送写入器 */
export class WebOpWriter {
  private store: ShellStorePort

  constructor(store: ShellStorePort) {
    this.store = store
  }

  /** 分配下一个 HLC（持久化到 meta，重启后仍单调） */
  async nextHlc(): Promise<string> {
    const deviceId: string = await this.store.getDeviceId()
    const prev: string = await this.store.metaGet(SHELL_META_LAST_HLC)
    const next: string = Hlc.now(deviceId, prev)
    await this.store.metaSet(SHELL_META_LAST_HLC, next)
    return next
  }

  /**
   * 应用一批 Web op（调用方保证单飞）。
   * D7：整批要么全写要么不写 —— 先按批次内顺序预构建全部文档（无 DB 写），
   * 再逐条 writeLocal；中途失败则逆序补偿回滚并抛错（WebBridge 回 E_INTERNAL）。
   */
  async applyWebOps(ops: ShellWebOp[]): Promise<ShellApplyResult> {
    const result: ShellApplyResult = { applied: 0, skipped: 0, applySeq: 0 }
    const prepared: ShellPreparedWrite[] = []
    // 批次内同一实体同一 id 可能出现多条 op：用内存映射取「上一版」，避免读到旧值
    const pendingDoc: Map<string, string> = new Map<string, string>()
    const pendingPrev: Map<string, string> = new Map<string, string>()
    for (let i = 0; i < ops.length; i += 1) {
      const op: ShellWebOp = ops[i]
      const key: string = op.entity + KEY_SEP + op.id
      const inBatch: string | undefined = pendingDoc.get(key)
      const prev: string = inBatch === undefined ? await this.store.getDoc(op.entity, op.id) : inBatch
      const prevDeleted: boolean = prev !== '' && readHeader(prev).deletedAt !== ''
      // 无字段且非删除的 op：既造不出新文档，也不该复活墓碑 → 跳过
      if (op.fields.size === 0 && !op.deleted) {
        if (prev === '' || prevDeleted) {
          result.skipped += 1
          continue
        }
      }
      const hlc: string = await this.nextHlc()
      const deviceId: string = await this.store.getDeviceId()
      const changed: string[] = []
      op.fields.forEach((value: string, field: string) => {
        changed.push(field)
      })
      let body: string = prev === '' ? fieldsToDoc(op.entity, op.fields) : prev
      for (let f = 0; f < changed.length; f += 1) {
        if (prev !== '') {
          const value: string = op.fields.get(changed[f]) ?? ''
          body = setEncodedField(body, op.entity, changed[f], value)
        }
      }
      const deletedAt: string = op.deleted ? nowIso() : ''
      const header: DocHeader = shellBuildHeader(prev, changed, deviceId, hlc, deletedAt, op.id)
      const doc: string = withHeader(op.entity, body, header)
      const opType: string = op.deleted ? OP_DELETE : OP_UPSERT
      let prevBase: string = pendingPrev.get(key) ?? ''
      if (inBatch === undefined) {
        prevBase = await this.store.getBase(op.entity, op.id)
      }
      pendingPrev.set(key, prev)
      pendingDoc.set(key, doc)
      prepared.push({ entity: op.entity, id: op.id, prev: prev, prevBase: prevBase, doc: doc, opType: opType })
    }
    const written: ShellUndoRecord[] = []
    try {
      for (let i = 0; i < prepared.length; i += 1) {
        const prep: ShellPreparedWrite = prepared[i]
        const entry = await this.store.writeLocal(prep.entity, prep.id, prep.doc, prep.prev, prep.opType)
        written.push({
          entity: prep.entity,
          id: prep.id,
          prev: prep.prev,
          prevBase: prep.prevBase,
          opId: entry.opId
        })
      }
      result.applied = written.length
    } catch (e) {
      // D7：整批失败 → 逆序回滚已写条目，然后把错误抛给 WebBridge（E_INTERNAL）
      await this.rollback(written)
      throw new Error('batch write failed: ' + shellErrorText(e as Error))
    }
    result.applySeq = await this.store.maxOplogSeq()
    return result
  }

  /** D7 补偿回滚：恢复旧文档/旧基线 + 删掉本批写入的 oplog 行（尽力，不抛） */
  private async rollback(written: ShellUndoRecord[]): Promise<void> {
    for (let i = written.length - 1; i >= 0; i -= 1) {
      const undo: ShellUndoRecord = written[i]
      try {
        if (undo.prev === '') {
          await this.store.deleteEntityRow(undo.entity, undo.id)
        } else {
          await this.store.saveDoc(undo.entity, undo.id, undo.prev)
        }
        if (undo.prevBase === '') {
          await this.store.deleteBaseRow(undo.entity, undo.id)
        } else {
          await this.store.saveBase(undo.entity, undo.id, undo.prevBase)
        }
        await this.store.deleteOplogRow(undo.opId)
      } catch (e) {
        // 补偿失败只影响一致性兜底；错误仍由上层报 E_INTERNAL
      }
    }
  }

  /** 生成 syncPull 一页：读取 seq > afterSeq 的 oplog，跳过 OP_SNAPSHOT 伪 op */
  async buildPull(afterSeq: number, limit: number): Promise<ShellPullBatch> {
    const rows = await this.store.listOplogAfter(afterSeq, limit + 1)
    const patches: ShellPatch[] = []
    let seq: number = afterSeq
    let hasMore: boolean = rows.length > limit
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]
      if (patches.length >= limit) {
        hasMore = true
        break
      }
      // 快照伪 op 不是实体变更：只推水位，不生成 patch（否则 Web 会写坏数据）
      if (row.opType === OP_SNAPSHOT) {
        seq = row.seq
        continue
      }
      patches.push(shellPatchFromDoc(row.entity, row.entityId, row.payload, row.seq))
      seq = row.seq
    }
    const batch: ShellPullBatch = { patches: patches, hasMore: hasMore, seq: seq }
    return batch
  }

  /**
   * 生成 hydrate 全量分片：所有实体文档（含墓碑）→ D5 形状，按 maxBytes 打包。
   * 返回至少 1 片（空库给 1 个空片），让 Web 侧有明确终点。
   */
  async buildHydrateChunks(batchId: string, instanceId: string, maxBytes: number): Promise<ShellHydrateChunk[]> {
    const rows: ShellDocRow[] = await this.store.listDocsAll()
    const seq: number = await this.store.maxOplogSeq()
    const patches: ShellPatch[] = shellPatchesFromDocs(rows, seq)
    const chunks: ShellHydrateChunk[] = []
    let current: ShellPatch[] = []
    let currentBytes: number = 0
    for (let i = 0; i < patches.length; i += 1) {
      const patch: ShellPatch = patches[i]
      // 保守估算：单文档 JSON 字节（D5 实际形状更小）+ 分隔符
      const patchBytes: number = shellUtf8Length(shellPatchJson(patch)) + 1
      if (current.length > 0 && currentBytes + patchBytes + 256 > maxBytes) {
        chunks.push(shellMakeChunk(batchId, instanceId, current, chunks.length, 0))
        current = []
        currentBytes = 0
      }
      current.push(patch)
      currentBytes += patchBytes
    }
    if (current.length > 0 || chunks.length === 0) {
      chunks.push(shellMakeChunk(batchId, instanceId, current, chunks.length, 0))
    }
    const total: number = chunks.length
    for (let i = 0; i < total; i += 1) {
      chunks[i].n = total
      chunks[i].i = i
    }
    return chunks
  }

  /**
   * 冲突裁决：local 保留本地、remote 采纳远端、both 文本拼接（仅 contentMarkdown 支持拼接）。
   * 写一条新本地 op（会被推到云），成功后删除冲突记录。
   */
  async resolveConflict(conflictId: string, choice: string): Promise<boolean> {
    const conflicts: ConflictRecord[] = await this.store.listConflicts()
    let target: ConflictRecord | undefined = undefined
    for (let i = 0; i < conflicts.length; i += 1) {
      if (conflicts[i].id === conflictId) {
        target = conflicts[i]
        break
      }
    }
    if (target === undefined) {
      return false
    }
    const conflict: ConflictRecord = target
    const prev: string = await this.store.getDoc(conflict.entity, conflict.entityId)
    if (prev === '') {
      await this.store.removeConflict(conflict.id)
      return true
    }
    const prevHeader: DocHeader = readHeader(prev)
    let merged: string = prev
    const changed: string[] = []
    if (choice === 'remote') {
      const adopted: string = setEncodedField(prev, conflict.entity, conflict.field, conflict.remoteValue)
      if (adopted !== prev) {
        merged = adopted
      }
      changed.push(conflict.field)
    } else if (choice === 'both') {
      if (conflict.field === 'contentMarkdown') {
        const localText: string = shellDecodeString(conflict.localValue)
        const remoteText: string = shellDecodeString(conflict.remoteValue)
        const combined: string = localText + '\n\n---\n\n' + remoteText
        merged = setEncodedField(prev, conflict.entity, conflict.field, JSON.stringify(combined))
      }
      changed.push(conflict.field)
    } else {
      // local：值不变，仅重写头（把本地字段时钟抬到最新，宣告本地胜出）
      changed.push(conflict.field)
    }
    const hlc: string = await this.nextHlc()
    const deviceId: string = await this.store.getDeviceId()
    const header: DocHeader = shellBuildHeader(prev, changed, deviceId, hlc, prevHeader.deletedAt, prevHeader.id)
    const doc: string = withHeader(conflict.entity, merged, header)
    await this.store.writeLocal(conflict.entity, conflict.entityId, doc, prev, OP_UPSERT)
    await this.store.removeConflict(conflict.id)
    return true
  }
}

/** 构造文档头：沿用旧时钟，命中字段抬到 nextHlc（与手机端 BaseRepo.nextHeader 同口径） */
export function shellBuildHeader(prevJson: string, changedFields: string[], deviceId: string,
  nextHlc: string, deletedAt: string, fallbackId: string): DocHeader {
  const prev: DocHeader = readHeader(prevJson)
  const clockMap: Map<string, string> = new Map<string, string>()
  for (let i = 0; i < prev.fieldHlc.length; i += 1) {
    const clock: FieldClock = prev.fieldHlc[i]
    clockMap.set(clock.field, clock.hlc)
  }
  for (let i = 0; i < changedFields.length; i += 1) {
    clockMap.set(changedFields[i], nextHlc)
  }
  const clocks: FieldClock[] = []
  clockMap.forEach((hlc: string, field: string) => {
    const clock: FieldClock = { field: field, hlc: hlc }
    clocks.push(clock)
  })
  clocks.sort((a: FieldClock, b: FieldClock): number => {
    if (a.field < b.field) {
      return -1
    }
    if (a.field > b.field) {
      return 1
    }
    return 0
  })
  const id: string = prev.id === '' ? fallbackId : prev.id
  const header: DocHeader = {
    id: id,
    hlc: nextHlc,
    fieldHlc: clocks,
    deviceId: deviceId,
    updatedAt: nowIso(),
    deletedAt: deletedAt
  }
  return header
}

/** 字段编码值 → 明文字符串（解析失败回退原文） */
export function shellDecodeString(encoded: string): string {
  try {
    const decoded: string = JSON.parse(encoded) as string
    if (typeof decoded === 'string') {
      return decoded
    }
  } catch (e) {
    return encoded
  }
  return encoded
}

/** 构造一个 hydrate 片（i/n 由调用方回填） */
export function shellMakeChunk(batchId: string, instanceId: string, docs: ShellPatch[], index: number,
  total: number): ShellHydrateChunk {
  const chunk: ShellHydrateChunk = {
    batchId: batchId,
    i: index,
    n: total,
    instanceId: instanceId,
    docs: docs
  }
  return chunk
}

/** 错误文本（局部，避免依赖桥层） */
function shellErrorText(e: Error): string {
  if (e === null || e === undefined) {
    return 'internal error'
  }
  if (e.message !== undefined && e.message !== '') {
    return e.message
  }
  return 'internal error'
}
