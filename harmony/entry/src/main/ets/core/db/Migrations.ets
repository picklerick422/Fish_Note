// GENERATED from FishNotePhone/entry/src/main/ets/core/db/Migrations.ets @ sha256:435e7624f2491c3dc0a9847f9cb4b3153da9cdf1afda8b0055700140460f37a2
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · RDB 版本迁移
 *
 * 版本号存在 SQLite 的 `PRAGMA user_version`（即 `RdbStore.version`）里：
 * 每次升级只执行「旧版本 → 新版本」缺的增量 SQL，迁移完写回版本号。
 * SQL 与数据库表结构对应 docs/00-plan.md §4；v2 增加 ai_log（AI 调用记录，仅本机、不进同步）。
 */
import { relationalStore } from '@kit.ArkData'
import { Logger } from '../util/Logger'

const TAG = 'Migrations'

/** 当前数据库结构版本（改动表结构必须 +1 并补一段迁移） */
export const DB_VERSION: number = 3

const SQL_ENTITIES: string =
  'CREATE TABLE IF NOT EXISTS entities (' +
  'id TEXT PRIMARY KEY, ' +
  'entity TEXT NOT NULL, ' +
  'sub TEXT, ' +
  'hlc TEXT, ' +
  'updated_at TEXT, ' +
  'deleted_at TEXT, ' +
  'pinned INTEGER, ' +
  'data TEXT NOT NULL)'

const SQL_OPLOG: string =
  'CREATE TABLE IF NOT EXISTS oplog (' +
  'op_id TEXT PRIMARY KEY, ' +
  'device_id TEXT, ' +
  'seq INTEGER, ' +
  'hlc TEXT, ' +
  'entity TEXT, ' +
  'entity_id TEXT, ' +
  'op_type TEXT, ' +
  'payload TEXT, ' +
  'created_at TEXT, ' +
  'synced INTEGER DEFAULT 0)'

const SQL_CONFLICTS: string =
  'CREATE TABLE IF NOT EXISTS conflicts (' +
  'id TEXT PRIMARY KEY, ' +
  'entity TEXT, ' +
  'entity_id TEXT, ' +
  'field TEXT, ' +
  'local_value TEXT, ' +
  'remote_value TEXT, ' +
  'base_value TEXT, ' +
  'local_hlc TEXT, ' +
  'remote_hlc TEXT, ' +
  'created_at TEXT)'

/** v3：非正文字段真并发自动裁决痕迹（与 conflicts 分开，避免把「自动选边」也塞进人工裁决队列） */
const SQL_CONFLICT_AUDIT: string =
  'CREATE TABLE IF NOT EXISTS conflict_audit (' +
  'id TEXT PRIMARY KEY, ' +
  'entity TEXT, ' +
  'entity_id TEXT, ' +
  'field TEXT, ' +
  'local_value TEXT, ' +
  'remote_value TEXT, ' +
  'decided_value TEXT, ' +
  'local_hlc TEXT, ' +
  'remote_hlc TEXT, ' +
  'created_at TEXT)'

const SQL_BASES: string =
  'CREATE TABLE IF NOT EXISTS bases (' +
  'entity TEXT, ' +
  'entity_id TEXT, ' +
  'base_doc TEXT, ' +
  'base_hlc TEXT, ' +
  'PRIMARY KEY(entity, entity_id))'

const SQL_META: string =
  'CREATE TABLE IF NOT EXISTS meta (' +
  'key TEXT PRIMARY KEY, ' +
  'value TEXT)'

const SQL_MESSAGES: string =
  'CREATE TABLE IF NOT EXISTS messages (' +
  'id TEXT PRIMARY KEY, ' +
  'thread_id TEXT, ' +
  'role TEXT, ' +
  'content TEXT, ' +
  'thinking TEXT, ' +
  'sources TEXT, ' +
  'created_at TEXT)'

/** AI 调用记录：只存诊断信息（动作/引擎/模型/耗时/字数/成败/错误摘要），毫秒时间戳 */
const SQL_AI_LOG: string =
  'CREATE TABLE IF NOT EXISTS ai_log (' +
  'id TEXT PRIMARY KEY, ' +
  'action TEXT, ' +
  'engine TEXT, ' +
  'model TEXT, ' +
  'ok INTEGER, ' +
  'ms INTEGER, ' +
  'chars INTEGER, ' +
  'err TEXT, ' +
  'created_at INTEGER)'

const SQL_INDEXES: string[] = [
  'CREATE INDEX IF NOT EXISTS idx_entities_entity ON entities(entity, deleted_at)',
  'CREATE INDEX IF NOT EXISTS idx_entities_updated ON entities(entity, updated_at)',
  'CREATE INDEX IF NOT EXISTS idx_oplog_synced ON oplog(synced)',
  'CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id)'
]

export class Migrations {
  /** 把数据库结构升级到 DB_VERSION（幂等；已是最新版直接返回） */
  static async run(store: relationalStore.RdbStore): Promise<void> {
    const version: number = store.version
    if (version >= DB_VERSION) {
      return
    }
    if (version < 1) {
      await Migrations.migrateTo1(store)
    }
    if (version < 2) {
      await Migrations.migrateTo2(store)
    }
    if (version < 3) {
      await Migrations.migrateTo3(store)
    }
    store.version = DB_VERSION
    Logger.info(TAG, '数据库结构已升级：' + version.toString() + ' -> ' + DB_VERSION.toString())
  }

  private static async migrateTo1(store: relationalStore.RdbStore): Promise<void> {
    await store.executeSql(SQL_ENTITIES)
    await store.executeSql(SQL_OPLOG)
    await store.executeSql(SQL_CONFLICTS)
    await store.executeSql(SQL_BASES)
    await store.executeSql(SQL_META)
    await store.executeSql(SQL_MESSAGES)
    let i: number = 0
    while (i < SQL_INDEXES.length) {
      await store.executeSql(SQL_INDEXES[i])
      i++
    }
  }

  /** v2：AI 调用记录表（仅本机诊断数据，不参与云端同步合并） */
  private static async migrateTo2(store: relationalStore.RdbStore): Promise<void> {
    await store.executeSql(SQL_AI_LOG)
    await store.executeSql('CREATE INDEX IF NOT EXISTS idx_ai_log_created ON ai_log(created_at)')
  }

  /**
   * v3：冲突去重 + 自动裁决痕迹表。
   * 幂等要点：
   * 1) 先按 (entity, entity_id, field) 只保留最新一条冲突，再建唯一索引 —— 旧库可能已有重复行，
   *    不先清就去建唯一索引会失败；
   * 2) 所有语句都带 IF NOT EXISTS / 纯 DELETE 幂等，可重复执行。
   */
  private static async migrateTo3(store: relationalStore.RdbStore): Promise<void> {
    await store.executeSql(SQL_CONFLICT_AUDIT)
    await store.executeSql('CREATE INDEX IF NOT EXISTS idx_conflict_audit_created ON conflict_audit(created_at)')
    await store.executeSql(
      'DELETE FROM conflicts WHERE rowid NOT IN ' +
      '(SELECT MAX(rowid) FROM conflicts GROUP BY entity, entity_id, field)')
    await store.executeSql(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_conflicts_dedupe ON conflicts(entity, entity_id, field)')
  }
}
