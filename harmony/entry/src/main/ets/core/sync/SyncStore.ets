// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/SyncStore.ets @ sha256:59e0dbff9449c2012399a229bcaa82c5b4ad3d04e14c3185a9349de00fdc949d
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 同步存储端口（SyncStore）
 *
 * 这是同步内核与「存储实现」之间的唯一接口（端口-适配器模式）：
 * - `MemorySyncStore`（纯内存，Node 测试用）
 * - `RdbSyncStore`（RelationalStore，真机/模拟器用）
 *
 * 设计目的：`SyncEngine` / `Merge` 等同步逻辑只依赖本接口，不 import 任何 `@kit.*`，
 * 因此 Node 24 里跑的就是最终打进 HAP 的同一份引擎代码。
 *
 * 约定：
 * - `getDoc` / `getBase` 返回 `''` 表示不存在；
 * - `saveDoc` / `saveBase` 只写数据，不产生 oplog（远端下行专用）；
 * - `appendLocalOp` 才产生待同步 op；
 * - 所有方法异步（RDB 访问是异步的）。
 */
import type { ConflictAudit, ConflictRecord, OplogEntry } from '../model/Types'
import type { SnapshotRecord } from './ProtocolV2'

/** 同步内核需要的最小存储能力 */
export interface SyncStore {
  /** 本机设备 id（'dev-xxxxxxxxxxxx'），首次启动生成后持久化 */
  getDeviceId(): Promise<string>

  /** 已消费到的服务端游标（serverSeq 字符串，'' = 从未拉取） */
  getCursor(): Promise<string>
  setCursor(cursor: string): Promise<void>

  /**
   * 同步元数据读写（游标之外的小状态）。
   * 为什么要这个口子：云同步新增了「2in1 兼容快照导入哈希」这类幂等标记，
   * 存在 meta 表（RDB 里与 device.id/cursor 同表）最自然，又不值得为它扩一堆具名方法。
   * 约定：不存在返回 ''（与 getDoc 的哨兵一致）。
   */
  metaGet(key: string): Promise<string>
  metaSet(key: string, value: string): Promise<void>

  /** 待上传 op（synced = false），按 seq 升序，最多 limit 条 */
  getPendingOps(limit: number): Promise<OplogEntry[]>
  /** 标记这些 opId 已同步（服务端已 ack） */
  markSynced(opIds: string[]): Promise<void>
  pendingCount(): Promise<number>

  /** 实体文档 JSON（含 SyncDoc 头）；'' = 不存在 */
  getDoc(entity: string, id: string): Promise<string>
  saveDoc(entity: string, id: string, json: string): Promise<void>

  /** 上次同步的干净基线（用于 3-way 合并）；'' = 无基线 */
  getBase(entity: string, id: string): Promise<string>
  saveBase(entity: string, id: string, json: string): Promise<void>

  /** 冲突记录落表（幂等：同 id 覆盖/去重） */
  saveConflict(c: ConflictRecord): Promise<void>
  conflictCount(): Promise<number>
  listConflicts(): Promise<ConflictRecord[]>
  removeConflict(id: string): Promise<void>

  /**
   * 自动裁决痕迹（非正文字段真并发 LWW 留痕，不阻塞）。
   * 与冲突表分开：冲突进冲突中心等人工裁决，痕迹只做可追溯/诊断（DESIGN-v2 §6.4）。
   */
  saveConflictAudit(a: ConflictAudit): Promise<void>
  conflictAuditCount(): Promise<number>
  listConflictAudits(): Promise<ConflictAudit[]>

  // ── 协议 v2：对账自愈与快照生成 ──
  /** 已同步 op 的最大 seq（0 = 尚无已同步 op）；head 落后时据此重推 */
  syncedMaxSeq(): Promise<number>
  /** 把 seq 之后已同步的 op 重新标记为待同步（云端段丢失/head 落后时自愈）；返回重置条数 */
  resetSyncedAfter(seq: number): Promise<number>
  /** 取 seq 之后的 op（含已同步），对账重推用 */
  opsAfterSeq(seq: number, limit: number): Promise<OplogEntry[]>
  /** 全量文档（含墓碑 JSON），供 v2 快照生成 */
  listDocsForSnapshot(limit: number): Promise<SnapshotRecord[]>

  /**
   * 追加一条本地 op（payload = 完整实体 JSON）。
   * opId = deviceId + ':' + seq，seq 由存储自增。
   */
  appendLocalOp(entity: string, id: string, opType: string, payload: string): Promise<OplogEntry>
}

/**
 * 扩展端口：本地写入必须「实体 + oplog + base」原子落地。
 *
 * 为什么单独一个接口：`SyncStore` 保持最小（同步内核只依赖它），
 * 而 Repo 层写入需要事务语义 —— RdbSyncStore 用 `beginTransaction/commit` 实现真事务，
 * MemorySyncStore 顺序写（内存里等价原子）。
 */
export interface LocalWriteStore extends SyncStore {
  /**
   * 本地写实体（事务）：
   * 1) upsert entities（data = docJson，hlc/updated_at/deleted_at/pinned 从 JSON 头解出）；
   * 2) 追加 oplog（synced = false）；
   * 3) baseJson 非空时写 bases（旧版本，作为下次 3-way 的基线）。
   */
  writeLocal(entity: string, id: string, docJson: string, baseJson: string, opType: string): Promise<OplogEntry>
}

/** 空操作常量（避免各处散落 ''） */
export const EMPTY: string = ''
