/**
 * ShellRdb.ets —— 壳侧 RDB 适配器（生成内核 RdbSyncStore → 壳同步层 ShellStorePort）
 *
 * 为什么需要它（DESIGN-v2 §4.4 分层）：
 * - 内核 v2 的 LocalWriteStore 是 CloudSyncEngine 的构造参数类型，因此本类必须
 *   完整委托 SyncStore/LocalWriteStore 的全部成员（v2 新增 syncedMaxSeq /
 *   resetSyncedAfter / opsAfterSeq / listDocsForSnapshot）；
 * - 壳侧 bridge 还需要「全实体文档扫描」「按 seq 增量读 oplog」「最大 seq」，
 *   以及 D7 整批失败补偿用的三处删除，这些是壳的展示/推送/回滚需求，
 *   不污染跨项目内核，因此在本适配器里用 querySql/executeSql 直查；
 * - @kit.ArkData / @kit.AbilityKit 只允许出现在 adapters/，内核保持纯逻辑。
 */

import { relationalStore } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { Rdb } from '../../core/db/Rdb'
import { RdbSyncStore } from '../../core/db/RdbSyncStore'
import type { ConflictAudit, ConflictRecord, OplogEntry } from '../../core/model/Types'
import type { SnapshotRecord } from '../../core/sync/ProtocolV2'
import type { ShellStorePort } from '../ShellSyncPorts'
import type { ShellDocRow, ShellOplogRow } from '../ShellSyncTypes'

/** 全量文档扫描上限（个人便签量级足够；超出部分由增量 pull 兜住） */
const DOC_SCAN_MAX: number = 3000
/** oplog 单次扫描上限（bridge 的 pull limit ≤ 200，这里留余量） */
const OPLOG_SCAN_MAX: number = 500

/** 壳侧 RDB 端口实现 */
export class ShellRdb implements ShellStorePort {
  private store: RdbSyncStore

  private constructor(store: RdbSyncStore) {
    this.store = store
  }

  /** 打开数据库（幂等；Rdb.init 内部已做重复调用保护） */
  static async open(context: common.UIAbilityContext): Promise<ShellRdb> {
    await Rdb.init(context)
    return new ShellRdb(RdbSyncStore.create())
  }

  /** 数据库是否就绪（WebBridge 用它回 E_NOT_READY） */
  static isReady(): boolean {
    return Rdb.isReady()
  }

  /* ─────────────────────────── 生成内核 SyncStore 能力 ─────────────────────────── */

  async getDeviceId(): Promise<string> {
    return this.store.getDeviceId()
  }

  async getCursor(): Promise<string> {
    return this.store.getCursor()
  }

  async setCursor(cursor: string): Promise<void> {
    await this.store.setCursor(cursor)
  }

  async metaGet(key: string): Promise<string> {
    return this.store.metaGet(key)
  }

  async metaSet(key: string, value: string): Promise<void> {
    await this.store.metaSet(key, value)
  }

  async getPendingOps(limit: number): Promise<OplogEntry[]> {
    return this.store.getPendingOps(limit)
  }

  async markSynced(opIds: string[]): Promise<void> {
    await this.store.markSynced(opIds)
  }

  async pendingCount(): Promise<number> {
    return this.store.pendingCount()
  }

  async syncedMaxSeq(): Promise<number> {
    return this.store.syncedMaxSeq()
  }

  async resetSyncedAfter(seq: number): Promise<number> {
    return this.store.resetSyncedAfter(seq)
  }

  async opsAfterSeq(seq: number, limit: number): Promise<OplogEntry[]> {
    return this.store.opsAfterSeq(seq, limit)
  }

  async listDocsForSnapshot(limit: number): Promise<SnapshotRecord[]> {
    return this.store.listDocsForSnapshot(limit)
  }

  async getDoc(entity: string, id: string): Promise<string> {
    return this.store.getDoc(entity, id)
  }

  async saveDoc(entity: string, id: string, json: string): Promise<void> {
    await this.store.saveDoc(entity, id, json)
  }

  async getBase(entity: string, id: string): Promise<string> {
    return this.store.getBase(entity, id)
  }

  async saveBase(entity: string, id: string, json: string): Promise<void> {
    await this.store.saveBase(entity, id, json)
  }

  async saveConflict(c: ConflictRecord): Promise<void> {
    await this.store.saveConflict(c)
  }

  async conflictCount(): Promise<number> {
    return this.store.conflictCount()
  }

  async listConflicts(): Promise<ConflictRecord[]> {
    return this.store.listConflicts()
  }

  async removeConflict(id: string): Promise<void> {
    await this.store.removeConflict(id)
  }

  async saveConflictAudit(a: ConflictAudit): Promise<void> {
    await this.store.saveConflictAudit(a)
  }

  async conflictAuditCount(): Promise<number> {
    return this.store.conflictAuditCount()
  }

  async listConflictAudits(): Promise<ConflictAudit[]> {
    return this.store.listConflictAudits()
  }

  async appendLocalOp(entity: string, id: string, opType: string, payload: string): Promise<OplogEntry> {
    return this.store.appendLocalOp(entity, id, opType, payload)
  }

  async writeLocal(entity: string, id: string, docJson: string, baseJson: string,
    opType: string): Promise<OplogEntry> {
    return this.store.writeLocal(entity, id, docJson, baseJson, opType)
  }

  async listEntityDocs(entity: string, includeDeleted: boolean): Promise<string[]> {
    return this.store.listEntityDocs(entity, includeDeleted)
  }

  /* ─────────────────────────── 壳侧补充查询（bridge / hydrate / pull） ─────────────────────────── */

  /** 全量文档扫描（hydrate 用；所有实体、含墓碑：Web 侧整体替换集合时才能带走墓碑） */
  async listDocsAll(): Promise<ShellDocRow[]> {
    const rs: relationalStore.ResultSet = await Rdb.get().querySql(
      'SELECT id, entity, data FROM entities ORDER BY entity ASC, updated_at DESC LIMIT ' +
      DOC_SCAN_MAX.toString(), [])
    const rows: ShellDocRow[] = []
    try {
      while (rs.goToNextRow()) {
        const row: ShellDocRow = {
          entity: rsString(rs, 'entity'),
          id: rsString(rs, 'id'),
          json: rsString(rs, 'data')
        }
        rows.push(row)
      }
    } finally {
      rs.close()
    }
    return rows
  }

  /** 按 seq 升序读 oplog（含 op_type：pull 要跳过 OP_SNAPSHOT 伪 op） */
  async listOplogAfter(seq: number, limit: number): Promise<ShellOplogRow[]> {
    const bound: number = limit > 0 && limit <= OPLOG_SCAN_MAX ? limit : OPLOG_SCAN_MAX
    const args: Array<relationalStore.ValueType> = [seq, bound]
    const rs: relationalStore.ResultSet = await Rdb.get().querySql(
      'SELECT seq, device_id, entity, entity_id, op_type, payload, created_at FROM oplog ' +
      'WHERE seq > ? ORDER BY seq ASC LIMIT ?', args)
    const rows: ShellOplogRow[] = []
    try {
      while (rs.goToNextRow()) {
        const row: ShellOplogRow = {
          seq: rsNumber(rs, 'seq'),
          deviceId: rsString(rs, 'device_id'),
          entity: rsString(rs, 'entity'),
          entityId: rsString(rs, 'entity_id'),
          opType: rsString(rs, 'op_type'),
          payload: rsString(rs, 'payload'),
          createdAt: rsString(rs, 'created_at')
        }
        rows.push(row)
      }
    } finally {
      rs.close()
    }
    return rows
  }

  /** 本机 oplog 最大 seq（= applySeq 水位） */
  async maxOplogSeq(): Promise<number> {
    const rs: relationalStore.ResultSet =
      await Rdb.get().querySql('SELECT COALESCE(MAX(seq), 0) AS m FROM oplog', [])
    try {
      if (rs.goToNextRow()) {
        return rsNumber(rs, 'm')
      }
    } finally {
      rs.close()
    }
    return 0
  }

  /* ─────────────────────────── D7 补偿回滚 ─────────────────────────── */

  async deleteOplogRow(opId: string): Promise<void> {
    const args: Array<relationalStore.ValueType> = [opId]
    await Rdb.get().executeSql('DELETE FROM oplog WHERE op_id = ?', args)
  }

  async deleteEntityRow(entity: string, id: string): Promise<void> {
    await this.store.deleteEntityRow(entity, id)
  }

  async deleteBaseRow(entity: string, id: string): Promise<void> {
    await this.store.deleteBaseRow(entity, id)
  }
}

/* ─────────────────────────── ResultSet 取值工具 ─────────────────────────── */

function rsString(rs: relationalStore.ResultSet, column: string): string {
  const idx: number = rs.getColumnIndex(column)
  if (idx < 0) {
    return ''
  }
  return rs.getString(idx)
}

function rsNumber(rs: relationalStore.ResultSet, column: string): number {
  const idx: number = rs.getColumnIndex(column)
  if (idx < 0) {
    return 0
  }
  return rs.getLong(idx)
}
