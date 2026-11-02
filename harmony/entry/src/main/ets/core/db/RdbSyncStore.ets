// GENERATED from FishNotePhone/entry/src/main/ets/core/db/RdbSyncStore.ets @ sha256:dbf94b90b5d1e5d74cd095b403d2dbfa14194e368a43c1ae6f7975fb991b0790
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · RelationalStore 版 SyncStore / LocalWriteStore
 *
 * 端口-适配器里的「真机适配器」：
 * - 同步内核（SyncEngine / Merge）只认 `SyncStore` 接口，Node 测试用 MemorySyncStore；
 * - 本文件把同一接口落到 RDB（entities / oplog / conflicts / bases / meta 五张表）。
 *
 * 关键约束（docs/00-plan.md §3.6）：
 * - 本地写必须「实体 + oplog + base」同事务，避免崩溃后"改了没日志"；
 * - 远端下行只走 saveDoc / saveBase，绝不产生 oplog（否则自激循环）；
 * - deviceId / cursor / oplog.seq 存 meta 表（不参与同步）。
 */
import { relationalStore } from '@kit.ArkData'
import type { ConflictAudit, ConflictRecord, OplogEntry } from '../model/Types'
import { newDeviceId } from '../model/Ids'
import type { DocHeader } from '../sync/DocCodec'
import { readHeader } from '../sync/DocCodec'
import { pinnedFlagOf, subFieldOf } from '../sync/EntityProjection'
import {
  META_DEVICE_EPOCH,
  META_OPLOG_SEQ,
  epochFromMeta
} from '../sync/Epoch'
import { makeOplogEntry } from '../sync/Oplog'
import type { LocalWriteStore } from '../sync/SyncStore'
import type { SnapshotRecord } from '../sync/ProtocolV2'
import { nowIso } from '../util/DateUtil'
import { Logger } from '../util/Logger'

import { Rdb } from './Rdb'

/** 单次实体列表查询的行数上限（防御异常数据量把堆撑爆） */
const LIST_MAX_ROWS: number = 3000

const TAG = 'RdbSyncStore'

const T_ENTITIES = 'entities'
const T_OPLOG = 'oplog'
const T_CONFLICTS = 'conflicts'
const T_BASES = 'bases'
const T_META = 'meta'
const T_CONFLICT_AUDIT = 'conflict_audit'

/** meta 表键：本机设备 id（首次启动生成后固定） */
export const META_DEVICE_ID = 'device.id'
/** meta 表键：已消费到的服务端游标（serverSeq 字符串） */
export const META_CURSOR = 'sync.cursor'
/** meta 表键：oplog 自增序号（与 Epoch.META_OPLOG_SEQ 同一键，避免两处字面量漂移） */
export const META_SEQ: string = META_OPLOG_SEQ
/** meta 表键：同步设置 JSON（serverUrl/token 不参与同步） */
export const META_SYNC_SETTINGS = 'sync.settings'

export class RdbSyncStore implements LocalWriteStore {
  private static instance: RdbSyncStore | null = null
  private store: relationalStore.RdbStore

  private constructor(store: relationalStore.RdbStore) {
    this.store = store
  }

  /** 每次创建新适配器（持有同一个 RdbStore 单例） */
  static create(): RdbSyncStore {
    return new RdbSyncStore(Rdb.get())
  }

  /** 进程内共享适配器（BaseRepo / SyncEngine 默认用这个） */
  static shared(): RdbSyncStore {
    if (RdbSyncStore.instance === null) {
      RdbSyncStore.instance = new RdbSyncStore(Rdb.get())
    }
    return RdbSyncStore.instance
  }

  /* ------------------------------ SyncStore 端口 ------------------------------ */

  async getDeviceId(): Promise<string> {
    const cached: string = await this.metaGet(META_DEVICE_ID)
    if (cached !== '') {
      return cached
    }
    const generated: string = newDeviceId()
    await this.metaSet(META_DEVICE_ID, generated)
    Logger.info(TAG, '生成本机设备 id：' + generated)
    return generated
  }

  async getCursor(): Promise<string> {
    return this.metaGet(META_CURSOR)
  }

  async setCursor(cursor: string): Promise<void> {
    await this.metaSet(META_CURSOR, cursor)
  }

  async getPendingOps(limit: number): Promise<OplogEntry[]> {
    const args: Array<relationalStore.ValueType> = [limit]
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT op_id, device_id, seq, hlc, entity, entity_id, op_type, payload, created_at, synced ' +
      'FROM oplog WHERE synced = 0 ORDER BY seq ASC LIMIT ?', args)
    const out: OplogEntry[] = []
    try {
      while (rs.goToNextRow()) {
        const entry: OplogEntry = {
          opId: this.rsString(rs, 'op_id'),
          deviceId: this.rsString(rs, 'device_id'),
          seq: this.rsNumber(rs, 'seq'),
          hlc: this.rsString(rs, 'hlc'),
          entity: this.rsString(rs, 'entity'),
          entityId: this.rsString(rs, 'entity_id'),
          opType: this.rsString(rs, 'op_type'),
          payload: this.rsString(rs, 'payload'),
          createdAt: this.rsString(rs, 'created_at'),
          synced: this.rsNumber(rs, 'synced') !== 0
        }
        out.push(entry)
      }
    } finally {
      rs.close()
    }
    return out
  }

  /**
   * 批量 ack：一条 UPDATE ... IN (...) 完成（DESIGN-v2 §8 M13）。
   * 原来逐条 executeSql：200 条一批 = 200 次跨进程 SQL 调用，真机上明显拖慢 push。
   */
  async markSynced(opIds: string[]): Promise<void> {
    if (opIds.length === 0) {
      return
    }
    const args: Array<relationalStore.ValueType> = []
    let sql: string = 'UPDATE oplog SET synced = 1 WHERE op_id IN ('
    let i: number = 0
    while (i < opIds.length) {
      sql = sql + (i === 0 ? '?' : ',?')
      args.push(opIds[i])
      i++
    }
    sql = sql + ')'
    await this.store.executeSql(sql, args)
  }

  async pendingCount(): Promise<number> {
    const rs: relationalStore.ResultSet = await this.store.querySql('SELECT COUNT(*) AS c FROM oplog WHERE synced = 0')
    let count: number = 0
    try {
      if (rs.goToNextRow()) {
        count = this.rsNumber(rs, 'c')
      }
    } finally {
      rs.close()
    }
    return count
  }

  /** 已同步 op 的最大 seq（0 = 尚无）；对账自愈用 */
  async syncedMaxSeq(): Promise<number> {
    const rs: relationalStore.ResultSet = await this.store.querySql('SELECT MAX(seq) AS max_seq FROM oplog WHERE synced = 1')
    let maxSeq: number = 0
    try {
      if (rs.goToNextRow()) {
        maxSeq = this.rsNumber(rs, 'max_seq')
      }
    } finally {
      rs.close()
    }
    return maxSeq
  }

  /** 把 seq 之后已同步的 op 重新标记为待同步（云端段丢失时重推）；返回重置条数 */
  async resetSyncedAfter(seq: number): Promise<number> {
    const countArgs: Array<relationalStore.ValueType> = [seq]
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT COUNT(*) AS c FROM oplog WHERE seq > ? AND synced = 1', countArgs)
    let count: number = 0
    try {
      if (rs.goToNextRow()) {
        count = this.rsNumber(rs, 'c')
      }
    } finally {
      rs.close()
    }
    if (count > 0) {
      const updateArgs: Array<relationalStore.ValueType> = [seq]
      await this.store.executeSql('UPDATE oplog SET synced = 0 WHERE seq > ? AND synced = 1', updateArgs)
    }
    return count
  }

  /** 取 seq 之后的 op（含已同步）；对账重推用 */
  async opsAfterSeq(seq: number, limit: number): Promise<OplogEntry[]> {
    const args: Array<relationalStore.ValueType> = [seq, limit]
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT op_id, device_id, seq, hlc, entity, entity_id, op_type, payload, created_at, synced ' +
      'FROM oplog WHERE seq > ? ORDER BY seq ASC LIMIT ?', args)
    const out: OplogEntry[] = []
    try {
      while (rs.goToNextRow()) {
        const entry: OplogEntry = {
          opId: this.rsString(rs, 'op_id'),
          deviceId: this.rsString(rs, 'device_id'),
          seq: this.rsNumber(rs, 'seq'),
          hlc: this.rsString(rs, 'hlc'),
          entity: this.rsString(rs, 'entity'),
          entityId: this.rsString(rs, 'entity_id'),
          opType: this.rsString(rs, 'op_type'),
          payload: this.rsString(rs, 'payload'),
          createdAt: this.rsString(rs, 'created_at'),
          synced: this.rsNumber(rs, 'synced') !== 0
        }
        out.push(entry)
      }
    } finally {
      rs.close()
    }
    return out
  }

  /** 全量文档（含墓碑 JSON），供 v2 快照生成 */
  async listDocsForSnapshot(limit: number): Promise<SnapshotRecord[]> {
    const args: Array<relationalStore.ValueType> = [limit]
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT entity, id, data FROM entities ORDER BY entity ASC, id ASC LIMIT ?', args)
    const out: SnapshotRecord[] = []
    try {
      while (rs.goToNextRow()) {
        const record: SnapshotRecord = {
          entity: this.rsString(rs, 'entity'),
          id: this.rsString(rs, 'id'),
          json: this.rsString(rs, 'data')
        }
        out.push(record)
      }
    } finally {
      rs.close()
    }
    return out
  }

  async getDoc(entity: string, id: string): Promise<string> {
    const args: Array<relationalStore.ValueType> = [id, entity]
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT data FROM entities WHERE id = ? AND entity = ?', args)
    let json: string = ''
    try {
      if (rs.goToNextRow()) {
        json = this.rsString(rs, 'data')
      }
    } finally {
      rs.close()
    }
    return json
  }

  /** 远端下行：只写 entities（不产生 oplog）；id 以调用方为准（payload 头里的 id 可能是空串） */
  async saveDoc(entity: string, id: string, json: string): Promise<void> {
    const bucket: relationalStore.ValuesBucket = this.entityBucket(entity, json)
    bucket.id = id
    await this.store.insert(T_ENTITIES, bucket,
      relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
  }

  async getBase(entity: string, id: string): Promise<string> {
    const args: Array<relationalStore.ValueType> = [entity, id]
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT base_doc FROM bases WHERE entity = ? AND entity_id = ?', args)
    let json: string = ''
    try {
      if (rs.goToNextRow()) {
        json = this.rsString(rs, 'base_doc')
      }
    } finally {
      rs.close()
    }
    return json
  }

  async saveBase(entity: string, id: string, json: string): Promise<void> {
    const header: DocHeader = readHeader(json)
    const bucket: relationalStore.ValuesBucket = {
      entity: entity,
      entity_id: id,
      base_doc: json,
      base_hlc: header.hlc
    }
    await this.store.insert(T_BASES, bucket, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
  }

  /** 冲突按 (entity, entityId, field) 去重：先删同字段旧行再插，保证唯一索引不冲突 */
  async saveConflict(c: ConflictRecord): Promise<void> {
    const delArgs: Array<relationalStore.ValueType> = [c.entity, c.entityId, c.field]
    await this.store.executeSql(
      'DELETE FROM conflicts WHERE entity = ? AND entity_id = ? AND field = ?', delArgs)
    const bucket: relationalStore.ValuesBucket = {
      id: c.id,
      entity: c.entity,
      entity_id: c.entityId,
      field: c.field,
      local_value: c.localValue,
      remote_value: c.remoteValue,
      base_value: c.baseValue,
      local_hlc: c.localHlc,
      remote_hlc: c.remoteHlc,
      created_at: c.createdAt
    }
    await this.store.insert(T_CONFLICTS, bucket, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
  }

  async conflictCount(): Promise<number> {
    const rs: relationalStore.ResultSet = await this.store.querySql('SELECT COUNT(*) AS c FROM conflicts')
    let count: number = 0
    try {
      if (rs.goToNextRow()) {
        count = this.rsNumber(rs, 'c')
      }
    } finally {
      rs.close()
    }
    return count
  }

  async listConflicts(): Promise<ConflictRecord[]> {
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT id, entity, entity_id, field, local_value, remote_value, base_value, local_hlc, remote_hlc, created_at ' +
      'FROM conflicts ORDER BY created_at DESC')
    const out: ConflictRecord[] = []
    try {
      while (rs.goToNextRow()) {
        const c: ConflictRecord = {
          id: this.rsString(rs, 'id'),
          entity: this.rsString(rs, 'entity'),
          entityId: this.rsString(rs, 'entity_id'),
          field: this.rsString(rs, 'field'),
          localValue: this.rsString(rs, 'local_value'),
          remoteValue: this.rsString(rs, 'remote_value'),
          baseValue: this.rsString(rs, 'base_value'),
          localHlc: this.rsString(rs, 'local_hlc'),
          remoteHlc: this.rsString(rs, 'remote_hlc'),
          createdAt: this.rsString(rs, 'created_at')
        }
        out.push(c)
      }
    } finally {
      rs.close()
    }
    return out
  }

  async removeConflict(id: string): Promise<void> {
    const args: Array<relationalStore.ValueType> = [id]
    await this.store.executeSql('DELETE FROM conflicts WHERE id = ?', args)
  }

  /** 自动裁决痕迹落表（同 id 覆盖 = 同字段只留最新一次） */
  async saveConflictAudit(a: ConflictAudit): Promise<void> {
    const bucket: relationalStore.ValuesBucket = {
      id: a.id,
      entity: a.entity,
      entity_id: a.entityId,
      field: a.field,
      local_value: a.localValue,
      remote_value: a.remoteValue,
      decided_value: a.decidedValue,
      local_hlc: a.localHlc,
      remote_hlc: a.remoteHlc,
      created_at: a.createdAt
    }
    await this.store.insert(T_CONFLICT_AUDIT, bucket, relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
  }

  async conflictAuditCount(): Promise<number> {
    const rs: relationalStore.ResultSet =
      await this.store.querySql('SELECT COUNT(*) AS c FROM conflict_audit')
    let count: number = 0
    try {
      if (rs.goToNextRow()) {
        count = this.rsNumber(rs, 'c')
      }
    } finally {
      rs.close()
    }
    return count
  }

  async listConflictAudits(): Promise<ConflictAudit[]> {
    const rs: relationalStore.ResultSet = await this.store.querySql(
      'SELECT id, entity, entity_id, field, local_value, remote_value, decided_value, local_hlc, ' +
      'remote_hlc, created_at FROM conflict_audit ORDER BY created_at DESC')
    const out: ConflictAudit[] = []
    try {
      while (rs.goToNextRow()) {
        const a: ConflictAudit = {
          id: this.rsString(rs, 'id'),
          entity: this.rsString(rs, 'entity'),
          entityId: this.rsString(rs, 'entity_id'),
          field: this.rsString(rs, 'field'),
          localValue: this.rsString(rs, 'local_value'),
          remoteValue: this.rsString(rs, 'remote_value'),
          decidedValue: this.rsString(rs, 'decided_value'),
          localHlc: this.rsString(rs, 'local_hlc'),
          remoteHlc: this.rsString(rs, 'remote_hlc'),
          createdAt: this.rsString(rs, 'created_at')
        }
        out.push(a)
      }
    } finally {
      rs.close()
    }
    return out
  }

  async appendLocalOp(entity: string, id: string, opType: string, payload: string): Promise<OplogEntry> {
    const deviceId: string = await this.getDeviceId()
    const header: DocHeader = readHeader(payload)
    const epoch: number = epochFromMeta(await this.metaGet(META_DEVICE_EPOCH))
    const createdAt: string = nowIso()
    const transaction: relationalStore.Transaction = await this.store.createTransaction()
    try {
      const seq: number = await this.allocSeq(transaction)
      const entry: OplogEntry = makeOplogEntry(deviceId, seq, header.hlc, entity, id, opType, payload, createdAt, epoch)
      await transaction.insert(T_OPLOG, this.oplogBucket(entry),
        relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
      await transaction.commit()
      return entry
    } catch (e) {
      await transaction.rollback()
      Logger.error(TAG, 'appendLocalOp 失败：' + Logger.describeError(e))
      throw new Error('appendLocalOp 失败：' + Logger.describeError(e))
    }
  }

  /* --------------------------- LocalWriteStore 扩展 --------------------------- */

  /**
   * 本地写（事务）：entities upsert + oplog 追加 + bases 更新，三者同事务。
   * baseJson = 写入前的旧版本（作为下次 3-way 的基线）；'' 表示没有可用基线。
   */
  async writeLocal(entity: string, id: string, docJson: string, baseJson: string,
    opType: string): Promise<OplogEntry> {
    const deviceId: string = await this.getDeviceId()
    const header: DocHeader = readHeader(docJson)
    const epoch: number = epochFromMeta(await this.metaGet(META_DEVICE_EPOCH))
    const createdAt: string = nowIso()
    const transaction: relationalStore.Transaction = await this.store.createTransaction()
    try {
      const seq: number = await this.allocSeq(transaction)
      const entry: OplogEntry = makeOplogEntry(deviceId, seq, header.hlc, entity, id, opType, docJson, createdAt, epoch)
      await transaction.insert(T_ENTITIES, this.entityBucket(entity, docJson),
        relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
      await transaction.insert(T_OPLOG, this.oplogBucket(entry),
        relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
      if (baseJson !== '') {
        await transaction.insert(T_BASES, this.baseBucket(entity, id, baseJson),
          relationalStore.ConflictResolution.ON_CONFLICT_REPLACE)
      } else {
        const delArgs: Array<relationalStore.ValueType> = [entity, id]
        await transaction.execute('DELETE FROM bases WHERE entity = ? AND entity_id = ?', delArgs)
      }
      await transaction.commit()
      return entry
    } catch (e) {
      await transaction.rollback()
      Logger.error(TAG, '本地事务写入失败：' + Logger.describeError(e))
      throw new Error('本地事务写入失败：' + Logger.describeError(e))
    }
  }

  /* ------------------------------- 仓库层辅助 ------------------------------- */

  /** 按实体类型列文档 JSON（可按 deleted_at 过滤），updated_at 倒序 */
  async listEntityDocs(entity: string, includeDeleted: boolean): Promise<string[]> {
    let sql: string = 'SELECT data FROM entities WHERE entity = ?'
    if (!includeDeleted) {
      sql = sql + " AND (deleted_at IS NULL OR deleted_at = '')"
    }
    // 置顶优先 + 更新时间倒序；再兜底一个行数上限，避免异常数据量（例如云同步反复导入）
    // 让一次列表查询把几十万行正文整串读进内存。3000 行对个人便签应用足够，超出部分靠搜索定位。
    sql = sql + ' ORDER BY (CASE WHEN pinned = 1 THEN 0 ELSE 1 END), updated_at DESC'
    sql = sql + ' LIMIT ' + LIST_MAX_ROWS.toString()
    const args: Array<relationalStore.ValueType> = [entity]
    const rs: relationalStore.ResultSet = await this.store.querySql(sql, args)
    const out: string[] = []
    try {
      while (rs.goToNextRow()) {
        out.push(this.rsString(rs, 'data'))
      }
    } finally {
      rs.close()
    }
    return out
  }

  /**
   * 该实体的「文档 JSON 最大长度」（字符）。用于诊断页做数据体检。
   *
   * 为什么不用 listEntityDocs 再算：那会把所有正文整串读进内存（真机 OOM 的放大因素之一）。
   * 这里让 SQLite 只回一个数字，零对象分配。
   */
  async maxDocLength(entity: string): Promise<number> {
    const args: Array<relationalStore.ValueType> = [entity]
    const rs: relationalStore.ResultSet =
      await this.store.querySql('SELECT MAX(LENGTH(data)) AS m FROM entities WHERE entity = ?', args)
    try {
      if (!rs.goToNextRow()) {
        return 0
      }
      const v: number = this.rsNumber(rs, 'm')
      return v > 0 ? v : 0
    } finally {
      rs.close()
    }
  }

  /** 该实体的行数（诊断页用，零对象分配） */
  async countEntity(entity: string): Promise<number> {
    const args: Array<relationalStore.ValueType> = [entity]
    const rs: relationalStore.ResultSet =
      await this.store.querySql('SELECT COUNT(*) AS c FROM entities WHERE entity = ?', args)
    try {
      if (!rs.goToNextRow()) {
        return 0
      }
      const v: number = this.rsNumber(rs, 'c')
      return v > 0 ? v : 0
    } finally {
      rs.close()
    }
  }

  /** 物理删除实体行（硬删用；oplog 已另行补墓碑 op） */
  async deleteEntityRow(entity: string, id: string): Promise<void> {
    const args: Array<relationalStore.ValueType> = [entity, id]
    await this.store.executeSql('DELETE FROM entities WHERE entity = ? AND id = ?', args)
  }

  /** 物理删除基线（硬删用） */
  async deleteBaseRow(entity: string, id: string): Promise<void> {
    const args: Array<relationalStore.ValueType> = [entity, id]
    await this.store.executeSql('DELETE FROM bases WHERE entity = ? AND entity_id = ?', args)
  }

  /* --------------------------------- meta --------------------------------- */

  async metaGet(key: string): Promise<string> {
    const args: Array<relationalStore.ValueType> = [key]
    const rs: relationalStore.ResultSet = await this.store.querySql('SELECT value FROM meta WHERE key = ?', args)
    let value: string = ''
    try {
      if (rs.goToNextRow()) {
        value = this.rsString(rs, 'value')
      }
    } finally {
      rs.close()
    }
    return value
  }

  async metaSet(key: string, value: string): Promise<void> {
    const args: Array<relationalStore.ValueType> = [key, value]
    await this.store.executeSql('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)', args)
  }

  /* -------------------------------- 内部工具 -------------------------------- */

  /** 事务内自增 oplog.seq（与实体写入同事务，崩溃不会重号） */
  private async allocSeq(transaction: relationalStore.Transaction): Promise<number> {
    const args: Array<relationalStore.ValueType> = [META_SEQ]
    const rs: relationalStore.ResultSet = await transaction.querySql('SELECT value FROM meta WHERE key = ?', args)
    let seq: number = 0
    try {
      if (rs.goToNextRow()) {
        const parsed: number = Number(this.rsString(rs, 'value'))
        if (parsed > 0) {
          seq = parsed
        }
      }
    } finally {
      rs.close()
    }
    seq = seq + 1
    const writeArgs: Array<relationalStore.ValueType> = [META_SEQ, seq.toString()]
    await transaction.execute('INSERT OR REPLACE INTO meta(key, value) VALUES(?, ?)', writeArgs)
    return seq
  }

  private entityBucket(entity: string, docJson: string): relationalStore.ValuesBucket {
    const header: DocHeader = readHeader(docJson)
    const bucket: relationalStore.ValuesBucket = {
      id: header.id,
      entity: entity,
      sub: subFieldOf(entity, docJson),
      hlc: header.hlc,
      updated_at: header.updatedAt,
      deleted_at: header.deletedAt,
      pinned: pinnedFlagOf(entity, docJson),
      data: docJson
    }
    return bucket
  }

  private oplogBucket(entry: OplogEntry): relationalStore.ValuesBucket {
    const bucket: relationalStore.ValuesBucket = {
      op_id: entry.opId,
      device_id: entry.deviceId,
      seq: entry.seq,
      hlc: entry.hlc,
      entity: entry.entity,
      entity_id: entry.entityId,
      op_type: entry.opType,
      payload: entry.payload,
      created_at: entry.createdAt,
      synced: entry.synced ? 1 : 0
    }
    return bucket
  }

  private baseBucket(entity: string, id: string, baseJson: string): relationalStore.ValuesBucket {
    const header: DocHeader = readHeader(baseJson)
    const bucket: relationalStore.ValuesBucket = {
      entity: entity,
      entity_id: id,
      base_doc: baseJson,
      base_hlc: header.hlc
    }
    return bucket
  }

  private rsString(rs: relationalStore.ResultSet, column: string): string {
    const index: number = rs.getColumnIndex(column)
    if (index < 0) {
      return ''
    }
    return rs.getString(index)
  }

  private rsNumber(rs: relationalStore.ResultSet, column: string): number {
    const index: number = rs.getColumnIndex(column)
    if (index < 0) {
      return 0
    }
    return rs.getLong(index)
  }
}
