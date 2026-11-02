// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/CloudSyncEngine.ets @ sha256:c1ddb34ef3f2a2020051ad68f72378623616fb9455b7e8544adf51d4aad6ca86
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * CloudSyncEngine.ets —— 云空间同步引擎（纯逻辑，只依赖 SyncStore + 云文件存储）
 *
 * 与 v1 SyncEngine 的关系：
 * - **合并算法不重写**：远端 op 的应用直接复用 v1 的 applyRemotePayload 流程——
 *   mergeDoc（字段级 LWW + 正文 3-way + 墓碑复活）→ saveDoc → saveBase → 追加本地 op → notify。
 * - **传输换了**：v1 是 HttpTransport（自建服务器），这里是 CloudFileTransport（扫描云目录）。
 * - **同步流程不变**：push 本地待同步 op → pull 其它设备增量并合并 → 再 push 一次
 *   （把合并结果回写，保证其它设备也能看到本次裁决后的事实）→ presence → 兼容快照。
 *
 * 为什么这样安排三步（push/pull/push）：
 * A 拉下 B 的 op 合并后，本地文档可能变成「A 与 B 的并集」，这个新版本必须也写回云目录，
 * 否则 B 永远看不到 A 侧基于 B 的语义所做的正文 3-way 合并结果。opId 去重保证重复往返幂等。
 *
 * 游标：每台设备一个已消费 seq 水位（编码见 CloudFileTransport），持久化在本地 meta 表，
 * 所以「增量」= 只拉新 op；新设备/游标丢失时从 '' 全量重拉，靠 opId 去重与 HLC 合并保证幂等。
 *
 * 降级：云目录不可用（旧系统 / 云空间未开启）时 syncNow 直接返回 false，不抛异常、不置错误文案，
 * 上层只显示「云同步未启用」，本地存储与所有编辑功能不受影响。
 */
import type { ChatMessage, ChatThread, Note, Notebook, PeerInfo, Report, SyncOp } from '../model/Types'
import {
  ENTITY_CHAT_THREAD,
  ENTITY_MESSAGE,
  ENTITY_NOTE,
  ENTITY_NOTEBOOK,
  ENTITY_REPORT
} from '../model/Types'
import { DataBus } from '../util/DataBus'
import { nowIso } from '../util/DateUtil'
import { toJson } from '../util/JsonUtil'
import { readHeader, withHeader } from './DocCodec'
import type { DocHeader } from './DocCodec'
import type { MergeOutcome } from './Merge'
import { mergeDoc } from './Merge'
import {
  META_DEVICE_EPOCH,
  META_OPLOG_SEQ,
  epochFromMeta,
  lastSeqOf,
  nextSeqFromMeta,
  reconcileEpoch
} from './Epoch'
import type { EpochState } from './Epoch'
import { sortOpsByHlc, toSyncOp } from './Oplog'
import { OP_DELETE, OP_SNAPSHOT, OP_UPSERT, PULL_PAGE_LIMIT, PUSH_BATCH_LIMIT, PUSH_MAX_BATCHES } from './Protocol'
import type { PresencePayload, PullResult, PushResult } from './Protocol'
import type { LocalWriteStore } from './SyncStore'
import { writeGate } from './WriteGate'
import { CloudFileStore, displayDeviceName } from './cloud/CloudFileStore'
import { compatHlcOf, compatSnapshotHash, COMPAT_DEVICE_ID, mergeCompatSnapshot, parseCompatSnapshot } from './cloud/CloudCompatImporter'
import type { CompatSnapshot } from './cloud/CloudCompatImporter'
import type { CloudFileStat, CloudWatchHandle } from './cloud/CloudFileStore'
import { CloudFileTransport } from './cloud/CloudFileTransport'
import { CLOUD_COMPAT_MAX_BYTES, CLOUD_PULL_MAX_PAGES } from './cloud/CloudPaths'
import { DATA_VERSION_PHONE, minAckSeq, snapshotDue } from './ProtocolV2'
import type {
  AckDocV2,
  AckEntry,
  CloudMetaV2,
  DeviceHeadV2,
  SegmentInfo,
  SnapshotRecord,
  SnapshotRef
} from './ProtocolV2'

/** 同步结果统计（UI/日志用） */
export interface EngineResult {
  ok: boolean
  pushed: number
  pulled: number
  applied: number
  conflicts: number
  error: string
}

export function emptyCloudResult(): EngineResult {
  const r: EngineResult = { ok: false, pushed: 0, pulled: 0, applied: 0, conflicts: 0, error: '' }
  return r
}

/** 兼容快照数据源：SyncCenter 用 CloudCompatBuilder 注入（本文件保持纯逻辑，不依赖 Rdb/设置） */
export interface CloudCompatSource {
  buildCompatSnapshot(): Promise<string>
}

/** 2in1 兼容快照导入结果（UI 只关心 imported：导入了多少条） */
export interface CompatImportResult {
  imported: number
  skipped: number
  error: string
  /** 快照里可识别的记录总数（便签+笔记本+报告），用于给用户「一共多少条」的交代 */
  total: number
}

/**
 * meta 键：上次成功导入的 latest.json 内容哈希。
 * 为什么用内容哈希而不是时间戳：2in1 只要数据没变就不该重复导入（重复导入虽然幂等，
 * 但每次都会产生"无变化"的合并扫描与日志噪音）；内容一变哈希就变，简单可靠。
 */
const COMPAT_IMPORT_HASH_KEY: string = 'compat.import.hash'
/** meta 键：上次生成快照的时间（毫秒字符串），用于 24h 周期判定 */
const SNAPSHOT_LAST_AT_KEY: string = 'snapshot.last.at'
/** 单次快照最多导出的文档数（防御异常数据量；超出部分由后续段补齐） */
const SNAPSHOT_DOC_LIMIT: number = 5000

function errorText(e: Error): string {
  if (e === null || e === undefined) {
    return 'unknown error'
  }
  if (e.message !== undefined && e.message !== '') {
    return e.message
  }
  return 'unknown error'
}

export class CloudSyncEngine {
  private store: LocalWriteStore
  private files: CloudFileStore
  private transport: CloudFileTransport | null
  private deviceId: string
  private deviceName: string
  private syncing: boolean
  private online: boolean
  private lastError: string
  private lastSyncAt: string
  private lastResult: EngineResult
  private editing: string
  /** 兼容快照上次成功写入时间（毫秒），仅用于日志/诊断（v2.2 起不再自动写，故无节流） */
  private lastCompatAt: number
  /** 最近一次显式导出的结果说明：'' 成功 / 'compat.write.*' 失败或跳过原因（UI 与测试据此解释） */
  private lastCompatWriteNote: string
  private compatSource: CloudCompatSource | null
  /** 最近一次 2in1 快照导入结果（syncNow 内部也会更新，方便 UI/测试观察是否真导入） */
  private lastCompatResult: CompatImportResult
  /** 同步结束回调（SyncCenter 注入：用于刷新 UI 状态镜像；null = 无人订阅） */
  private syncListener: (() => void) | null
  /** 云端 meta.json 的 dataVersion（0 = 未知/未读到；非 3 则暂停合并） */
  private metaDataVersion: number
  /** 上次生成快照的毫秒时间戳（0 = 从未） */
  private snapshotLastAt: number

  constructor(store: LocalWriteStore, files: CloudFileStore) {
    this.store = store
    this.files = files
    this.transport = null
    this.deviceId = ''
    this.deviceName = ''
    this.syncing = false
    this.online = false
    this.lastError = ''
    this.lastSyncAt = ''
    this.lastResult = emptyCloudResult()
    this.editing = ''
    this.lastCompatAt = 0
    this.lastCompatWriteNote = ''
    this.compatSource = null
    this.lastCompatResult = { imported: 0, skipped: 0, error: '', total: 0 }
    this.syncListener = null
    this.metaDataVersion = 0
    this.snapshotLastAt = 0
  }

  /** 初始化：取本机 deviceId、建传输层、读回上次游标（不触发网络/云目录 IO 之外的动作） */
  async init(deviceName: string): Promise<void> {
    this.deviceId = await this.store.getDeviceId()
    this.deviceName = displayDeviceName(deviceName, this.deviceId)
    this.transport = new CloudFileTransport(this.files, this.deviceId, this.deviceName)
    this.online = this.files.isAvailable()
    if (this.online) {
      await this.files.ensureLayoutV2()
    }
    // 启动即校正一次 epoch/seq：备份恢复后本地 seq 会回退，必须在产生新 op 之前复位
    await this.reconcileEpoch()
  }

  setCompatSource(source: CloudCompatSource | null): void {
    this.compatSource = source
  }

  /** 注入同步结束回调（SyncCenter 用来把引擎状态投影到可观察 state） */
  setSyncListener(listener: (() => void) | null): void {
    this.syncListener = listener
  }

  private notifySyncDone(): void {
    const listener: (() => void) | null = this.syncListener
    if (listener !== null) {
      listener()
    }
  }

  setDeviceName(deviceName: string): void {
    this.deviceName = displayDeviceName(deviceName, this.deviceId)
    if (this.transport !== null) {
      this.transport.setDeviceName(this.deviceName)
    }
  }

  isAvailable(): boolean {
    return this.files.isAvailable()
  }

  isSyncing(): boolean {
    return this.syncing
  }

  isOnline(): boolean {
    return this.online
  }

  getLastError(): string {
    return this.lastError
  }

  getLastSyncAt(): string {
    return this.lastSyncAt
  }

  getLastResult(): EngineResult {
    return this.lastResult
  }

  /** 最近一次 2in1 快照导入结果（syncNow/importCompat 都会刷新；imported=0 且 skipped>0 表示内容未变） */
  getLastCompatResult(): CompatImportResult {
    return this.lastCompatResult
  }

  /**
   * 最近一次显式导出兼容快照的说明。
   * '' = 导出成功或还没导出过；'compat.write.skipped' = 旧快照读不出来、为避免覆盖 2in1 数据而跳过；
   * 其它值（compat.write.unavailable / empty / too-large / failed）是失败原因，供设置页展示。
   */
  getLastCompatWriteNote(): string {
    return this.lastCompatWriteNote
  }

  getDeviceId(): string {
    return this.deviceId
  }

  getDeviceName(): string {
    return this.deviceName
  }

  getCloudBaseDir(): string {
    return this.files.getCloudBaseDir()
  }

  /**
   * 主同步流程：push → pull → 导入 2in1 快照 → push → presence 心跳。
   *
   * v2.2 重要变更：本流程**不再写** fishnote/latest.json（见 docs/11 §7.6）。
   * 手机端的整包快照只包含自己的数据，周期覆盖写会把 2in1 的真实数据抹掉，导致对方
   * 「从云端恢复」永久失效；现在 latest.json 对手机端是「只读输入」，只有用户显式
   * 「导出云端快照」时才合并写（exportCompatSnapshot）。
   * forceCompat 现在表示「用户手动触发」：为 true 时强制重扫 2in1 快照（跳过哈希缓存），
   * 避免用户点了按钮却因为「内容没变」看到「未导入」而误以为没反应。
   */
  async syncNow(forceCompat: boolean): Promise<boolean> {
    if (!this.files.isAvailable() || this.transport === null) {
      // 降级：不是错误，只是没启用云同步。清掉错误文案，避免 UI 误报。
      this.online = false
      this.lastError = ''
      DataBus.notifySync()
      this.notifySyncDone()
      return false
    }
    if (this.syncing) {
      return false
    }
    this.syncing = true
    this.online = true
    // 每轮同步前再校正一次（运行中也可能发生备份恢复；reconcileEpoch 内部只前进、不抛）
    await this.reconcileEpoch()
    await this.files.ensureLayoutV2()
    const versionOk: boolean = await this.ensureMetaGate()
    if (!versionOk) {
      this.syncing = false
      this.online = false
      this.lastError = '云数据版本不一致，已暂停合并'
      DataBus.notifySync()
      this.notifySyncDone()
      return false
    }
    const result: EngineResult = emptyCloudResult()
    this.lastResult = result
    let ok: boolean = false
    try {
      ok = await this.pushPending(result)
      if (ok) {
        ok = await this.pullLoop(result)
      }
      if (ok) {
        // 2in1（ArkWeb 壳）只写 latest.json 整包快照，不写 devices/。
        // 所以每次 pull 完都要再看一眼快照：内容有更新就反向导入（幂等，见 importCompat）。
        // 手动同步（设置页/首页按钮）时强制重扫快照：跳过内容哈希缓存，让用户的操作有反馈；
        // 自动同步（调度器/watcher）仍走哈希短路，避免每轮都完整解析大快照。
        const imported: CompatImportResult = await this.importCompat(forceCompat)
        if (imported.error !== '') {
          this.lastError = '2in1 快照导入失败：' + imported.error
        }
      }
      if (ok) {
        // 导入产生的是本地 op，紧接着回写一轮，别的设备才能看到刚导入的数据
        ok = await this.pushPending(result)
      }
      if (ok) {
        this.lastSyncAt = nowIso()
        this.lastError = ''
        // 不写 latest.json：syncNow 周期覆盖写会用手机端自己的快照抹掉 2in1 的真实数据
        // （v2.2 修正）。手机端对 latest.json 只读；显式导出走 exportCompatSnapshot()。
        await this.touchPresence()
        await this.maybeBuildSnapshot()
        await this.maybeGc()
      }
    } catch (e) {
      ok = false
      this.lastError = errorText(e as Error)
    }
    if (!ok) {
      if (this.lastError === '') {
        this.lastError = '云同步失败'
      }
      this.online = false
    }
    result.ok = ok
    result.error = this.lastError
    this.syncing = false
    DataBus.notifySync()
    this.notifySyncDone()
    return ok
  }

  /** 重建：清空游标后全量拉取所有设备 oplog（新设备首装 / 游标损坏时用） */
  async rebuild(): Promise<boolean> {
    if (!this.files.isAvailable()) {
      return false
    }
    await this.store.setCursor('')
    return this.syncNow(true)
  }

  /**
   * 校正本机 opId epoch / seq：备份恢复或换机会让 meta `oplog.seq` 回退，
   * 若不复位，新 op 可能复用旧 opId；云端按 opId 去重后仍会 ack ⇒ 新编辑静默丢失。
   * 只前进不回退；云目录不可用时保持本地值；异常吞掉（下一轮同步再试）。
   */
  private async reconcileEpoch(): Promise<void> {
    if (!this.files.isAvailable()) {
      return
    }
    try {
      const head: DeviceHeadV2 | null = await this.files.readOwnHeadV2(this.deviceId)
      const cloudEpoch: number = head === null ? 0 : head.epoch
      const cloudMaxSeq: number = head === null ? 0 : head.maxSeq
      const localEpoch: number = epochFromMeta(await this.store.metaGet(META_DEVICE_EPOCH))
      const localNextSeq: number = nextSeqFromMeta(await this.store.metaGet(META_OPLOG_SEQ))
      const next: EpochState = reconcileEpoch(localEpoch, localNextSeq, cloudEpoch, cloudMaxSeq)
      if (next.epoch !== localEpoch || next.nextSeq !== localNextSeq) {
        await this.store.metaSet(META_DEVICE_EPOCH, next.epoch.toString())
        await this.store.metaSet(META_OPLOG_SEQ, lastSeqOf(next.nextSeq).toString())
      }
      // 对账自愈（DESIGN-v2 §5.5）：云端 head 落后于本地「已标记同步」的水位
      // （段/head 丢失、上一轮 head 写失败、云盘回滚）→ 把该区间重新标为待同步重推。
      const syncedMax: number = await this.store.syncedMaxSeq()
      if (cloudMaxSeq < syncedMax) {
        await this.store.resetSyncedAfter(cloudMaxSeq)
      }
      const transport: CloudFileTransport | null = this.transport
      if (transport !== null) {
        transport.setLocalEpoch(epochFromMeta(await this.store.metaGet(META_DEVICE_EPOCH)))
      }
    } catch (e) {
      // 校正失败不影响同步主流程：本轮沿用旧 epoch/seq，下一轮重试
    }
  }

  /**
   * 版本闸门（DESIGN-v2 §5.9）：meta.json 的 dataVersion 与本机不一致时暂停合并。
   * 只读一次、缓存到字段；meta 缺失/读失败不阻塞（老用户升级首个设备建 meta）。
   */
  private async ensureMetaGate(): Promise<boolean> {
    if (this.metaDataVersion > 0) {
      return this.metaDataVersion === DATA_VERSION_PHONE
    }
    try {
      const meta: CloudMetaV2 = await this.files.ensureMeta(this.deviceId + '-' + Date.now().toString())
      this.metaDataVersion = meta.dataVersion
      return this.metaDataVersion === DATA_VERSION_PHONE
    } catch (e) {
      this.metaDataVersion = 0
      return true
    }
  }

  /**
   * v2 快照基线应用：新设备/游标重置时，快照里的每个文档直接落库（saveDoc + saveBase），
   * 不产生本地 op（否则新设备会把别人的历史重写一遍）；后续段里的 op 再叠加在基线上。
   */
  private async applySnapshotDoc(
    entity: string,
    id: string,
    payload: string,
    result: EngineResult
  ): Promise<boolean> {
    if (payload === '') {
      return false
    }
    const store: LocalWriteStore = this.store
    let applied: boolean = false
    await writeGate.run(async (): Promise<void> => {
      await store.saveDoc(entity, id, payload)
      await store.saveBase(entity, id, payload)
      applied = true
    })
    if (applied) {
      result.applied = result.applied + 1
      this.notifyEntity(entity)
    }
    return applied
  }

  /**
   * 快照生成（DESIGN-v2 §5.6）：仅在「距上次 24h 或新增 ≥2000 op 或从未生成」时做一个新快照，
   * 供新设备/游标重置的基线重建；失败只记日志，不影响同步。
   */
  private async maybeBuildSnapshot(): Promise<void> {
    if (!this.files.isAvailable()) {
      return
    }
    try {
      const epoch: number = epochFromMeta(await this.store.metaGet(META_DEVICE_EPOCH))
      const head: DeviceHeadV2 = await this.files.ensureOwnHead(this.deviceId, this.deviceName, epoch)
      const lastSnapshotSeq: number = head.snapshot === null ? 0 : head.snapshot.seq
      const storedAt: number = Number(await this.store.metaGet(SNAPSHOT_LAST_AT_KEY))
      const lastSnapshotAtMs: number = Number.isFinite(storedAt) && storedAt > 0 ? storedAt : 0
      const due: boolean = snapshotDue(
        head.snapshot !== null,
        lastSnapshotAtMs,
        lastSnapshotSeq,
        head.maxSeq,
        Date.now()
      )
      if (!due) {
        return
      }
      const records: SnapshotRecord[] = await this.store.listDocsForSnapshot(SNAPSHOT_DOC_LIMIT)
      if (records.length === 0) {
        return
      }
      const ref: SnapshotRef | null = await this.files.writeSnapshotV2(this.deviceId, head.maxSeq, records)
      if (ref !== null) {
        this.snapshotLastAt = Date.now()
        await this.store.metaSet(SNAPSHOT_LAST_AT_KEY, this.snapshotLastAt.toString())
        await this.files.gcOwnSnapshots(this.deviceId)
      }
    } catch (e) {
      // 快照是优化项，失败不影响本次同步结果
    }
  }

  /**
   * 段回收（DESIGN-v2 §5.7）：只有「所有活跃对端都已 ack 到 minAck」且「本机有快照」时才删旧段；
   * 任一对端缺 ack 记录就保守跳过（宁可多占云空间，也不能删掉别人还没拉的数据）。
   */
  private async maybeGc(): Promise<void> {
    const transport: CloudFileTransport | null = this.transport
    if (transport === null || !this.files.isAvailable()) {
      return
    }
    try {
      const epoch: number = epochFromMeta(await this.store.metaGet(META_DEVICE_EPOCH))
      const head: DeviceHeadV2 = await this.files.ensureOwnHead(this.deviceId, this.deviceName, epoch)
      const snapshotSeq: number = head.snapshot === null ? 0 : head.snapshot.seq
      if (snapshotSeq <= 0) {
        return
      }
      const peers: DeviceHeadV2[] = await transport.listPeerHeads()
      const entries: AckEntry[] = []
      for (let i = 0; i < peers.length; i++) {
        const ackDoc: AckDocV2 | null = await this.files.readAckDoc(peers[i].deviceId)
        if (ackDoc === null) {
          return
        }
        for (let j = 0; j < ackDoc.acks.length; j++) {
          if (ackDoc.acks[j].deviceId === this.deviceId) {
            entries.push(ackDoc.acks[j])
          }
        }
      }
      const minAck: number = minAckSeq(entries)
      if (minAck <= 0) {
        return
      }
      const candidates: SegmentInfo[] = []
      for (let i = 0; i < head.segments.length; i++) {
        const seg: SegmentInfo = head.segments[i]
        if (seg.to <= minAck && seg.to <= snapshotSeq) {
          candidates.push(seg)
        }
      }
      if (candidates.length === 0) {
        return
      }
      await this.files.gcOwnSegments(this.deviceId, minAck, snapshotSeq)
    } catch (e) {
      // GC 失败不影响同步；下一轮再试
    }
  }

  /** presence 心跳：写自己的 presence 文件（在线/编辑状态） */
  async touchPresence(): Promise<boolean> {
    const transport: CloudFileTransport | null = this.transport
    if (transport === null || !this.files.isAvailable()) {
      return false
    }
    const payload: PresencePayload = {
      deviceId: this.deviceId,
      deviceName: this.deviceName,
      editing: this.editing,
      at: nowIso()
    }
    try {
      await transport.presence(payload)
      return true
    } catch (e) {
      return false
    }
  }

  /** 设置正在编辑的实体（'' = 空闲），供其它设备看到「编辑中」 */
  async setEditing(editing: string): Promise<void> {
    this.editing = editing
    await this.touchPresence()
  }

  /** 其它在线设备（读 presence 文件；失败返回空数组，不打断 UI） */
  async peers(): Promise<PeerInfo[]> {
    const transport: CloudFileTransport | null = this.transport
    if (transport === null) {
      return []
    }
    try {
      return await transport.getPeers()
    } catch (e) {
      return []
    }
  }

  /** 监听云目录 devices/ 的变化（系统把其它设备文件同步下来时会触发） */
  async watchDevices(callback: () => void): Promise<CloudWatchHandle | null> {
    try {
      return await this.files.watchDevices(callback)
    } catch (e) {
      return null
    }
  }

  /* ───────────────── 内部：上传 / 拉取 / 应用 ───────────────── */

  private async pushPending(result: EngineResult): Promise<boolean> {
    const transport: CloudFileTransport | null = this.transport
    if (transport === null) {
      return false
    }
    for (let batch = 0; batch < PUSH_MAX_BATCHES; batch++) {
      const pending = await this.store.getPendingOps(PUSH_BATCH_LIMIT)
      if (pending.length === 0) {
        return true
      }
      const ops: SyncOp[] = []
      for (let i = 0; i < pending.length; i++) {
        ops.push(toSyncOp(pending[i]))
      }
      const res: PushResult = await transport.push(ops)
      if (res.acked.length === 0) {
        this.lastError = '写入云目录失败'
        return false
      }
      result.pushed = result.pushed + res.acked.length
      await this.store.markSynced(res.acked)
    }
    return true
  }

  private async pullLoop(result: EngineResult): Promise<boolean> {
    const transport: CloudFileTransport | null = this.transport
    if (transport === null) {
      return false
    }
    let cursor: string = await this.store.getCursor()
    let hasMore: boolean = true
    let pages: number = 0
    while (hasMore && pages < CLOUD_PULL_MAX_PAGES) {
      const res: PullResult = await transport.pull(cursor, PULL_PAGE_LIMIT)
      result.pulled = result.pulled + res.ops.length
      const fresh: SyncOp[] = []
      for (let i = 0; i < res.ops.length; i++) {
        // 自己的 op 理论上不会出现在别人的设备文件里；这里再兜一层，避免自己应用自己
        if (res.ops[i].deviceId !== this.deviceId) {
          fresh.push(res.ops[i])
        }
      }
      const sorted: SyncOp[] = sortOpsByHlc(fresh)
      for (let i = 0; i < sorted.length; i++) {
        const op: SyncOp = sorted[i]
        if (op.opType === OP_SNAPSHOT) {
          await this.applySnapshotDoc(op.entity, op.entityId, op.payload, result)
          continue
        }
        await this.applyRemotePayload(op.entity, op.entityId, op.payload, result)
      }
      // 先落库再推进游标：中途崩溃最多重放已应用过的 op（幂等），不会漏 op
      cursor = res.cursor
      await this.store.setCursor(cursor)
      hasMore = res.hasMore && res.ops.length > 0
      pages = pages + 1
    }
    // 收尾：把「本机已消费水位」写进自己的 ack 文件（每轮至多一次），对端据此判断能否 GC
    const transportForAck: CloudFileTransport | null = this.transport
    if (transportForAck !== null) {
      try {
        await transportForAck.publishAcks(cursor)
      } catch (e) {
        // ack 写失败不影响本轮已应用的数据：下一轮会重试
      }
    }
    return true
  }

  /**
   * 远端文档应用（M3 加固）：字段级 LWW + 正文 3-way + 墓碑复活。
   *
   * 与旧实现的差别（DESIGN-v2 §8 M3 / §10 INV-5）：
   * - 整个「读本地 → merge → 写库」在 writeGate 临界区内，不会被 UI 本地写插队（A4）；
   * - 合并结果、oplog、base 一次事务写入（store.writeLocal），不再 saveDoc/saveBase/appendLocalOp 三刀；
   * - base = 合并前的本地文档（与 BaseRepo 本地写路径一致），保证下一次 3-way 的祖先是真实本地版本；
   * - !changed 时零写入（不写 base、不写 op），重复 pull 保持幂等；
   * - 自动裁决痕迹 audits 落库（不阻塞），冲突仍进 conflicts 等人工裁决。
   */
  private async applyRemotePayload(
    entity: string,
    id: string,
    payload: string,
    result: EngineResult
  ): Promise<boolean> {
    if (payload === '') {
      return false
    }
    const store: LocalWriteStore = this.store
    let applied: boolean = false
    await writeGate.run(async (): Promise<void> => {
      const localJson: string = await store.getDoc(entity, id)
      if (localJson === '') {
        // 本地没有该实体：直接采用远端文档；base 以自身为祖先
        await store.writeLocal(entity, id, payload, payload, this.opTypeOf(payload))
        result.applied = result.applied + 1
        applied = true
        return
      }
      const baseJson: string = await store.getBase(entity, id)
      const outcome: MergeOutcome = mergeDoc(entity, id, localJson, payload, baseJson, nowIso())
      for (let i = 0; i < outcome.conflicts.length; i++) {
        await store.saveConflict(outcome.conflicts[i])
        result.conflicts = result.conflicts + 1
      }
      for (let i = 0; i < outcome.audits.length; i++) {
        await store.saveConflictAudit(outcome.audits[i])
      }
      if (!outcome.changed) {
        return
      }
      // base = 合并前本地文档；entities + oplog + bases 同一事务
      await store.writeLocal(entity, id, outcome.doc, localJson, this.opTypeOf(outcome.doc))
      result.applied = result.applied + 1
      applied = true
    })
    if (applied) {
      this.notifyEntity(entity)
    }
    return applied
  }

  /* ───────────── 内部：反向导入 2in1 兼容快照 ───────────── */

  /**
   * 反向导入 2in1 的整包兼容快照（cloudFileDir/fishnote/latest.json）。
   *
   * 为什么需要它：2in1 是 ArkWeb 壳，全部数据写在 localStorage 后由壳侧导出成 latest.json；
   * 它不写 devices/<deviceId>.json（那是本端云同步内核的私 formats）。所以手机端只看 devices/ 时
   * 永远看不到 2in1 的数据——这是"云同步已连接却检索不到任何信息"的主因。
   *
   * 幂等策略（两道）：
   *   1) meta 里的内容哈希：内容没变直接 skipped，连 JSON 都不再展开合并；
   *   2) 即使重复导入，compatHlcOf(updatedAt) 生成的是**确定性 HLC**，同一份快照会得到同样的
   *      文档与 opId，mergeDoc 判定"无变化"→ 不产生新 op（幂等）。
   *
   * 落库方式：与远端下行**不同**——导入必须走「本地写入路径」产生自己的 oplog，
   * 否则导入的数据只留在本机、永远推不给别的设备（Lead 明确要求）。
   *
   * @param force true = 忽略哈希强制重扫（设置页手动"重新导入 2in1 数据"）
   */
  /**
   * 诊断用：只读 latest.json 并解析，返回一行摘要（不写库、不改 oplog）。
   * 为什么需要：导入静默返回 0 时，必须能区分「读不到」「格式不认」「解析出 0 条」三种情况。
   */
  async probeCompatSnapshot(): Promise<string> {
    let raw: string = ''
    try {
      raw = await this.files.readLatestCompat()
    } catch (e) {
      return '读取异常：' + errorText(e as Error)
    }
    if (raw === '') {
      return '读取为空（文件不存在 / 无权限 / 仅元数据）'
    }
    const snap: CompatSnapshot = parseCompatSnapshot(raw)
    let out: string = 'raw=' + raw.length.toString() + ' 字符 · 格式识别=' + (snap.found ? '通过' : '不通过')
    out = out + ' · 便签 ' + snap.notes.length.toString() + ' / 笔记本 ' + snap.notebooks.length.toString()
    out = out + ' / 报告 ' + snap.reports.length.toString() + ' / 会话 ' + snap.threads.length.toString()
    out = out + ' · 键 ' + snap.keys.length.toString()
    if (snap.notes.length > 0) {
      out = out + ' · 首条《' + snap.notes[0].title + '》'
    }
    return out
  }

  async importCompat(force: boolean): Promise<CompatImportResult> {
    let raw: string = ''
    try {
      raw = await this.files.readLatestCompat()
    } catch (e) {
      const failed: CompatImportResult = { imported: 0, skipped: 0, error: errorText(e as Error), total: 0 }
      this.lastCompatResult = failed
      return failed
    }
    return this.importCompatFromRaw(raw, force)
  }

  /**
   * 用**任意来源的 latest.json 原始文本**导入（设置页「从云端导入」/ 粘贴历史快照共用）。
   *
   * 为什么抽这个入口：v2.2 起 syncNow 不再写 latest.json，用户可能想直接导入一份手工
   * 拿到的快照文本；导入的合并/幂等/oplog 逻辑必须与自动导入完全一致，因此共用本方法，
   * 而不是在 SyncCenter 里复制一份合并代码。
   */
  async importCompatFromRaw(raw: string, force: boolean): Promise<CompatImportResult> {
    const out: CompatImportResult = { imported: 0, skipped: 0, error: '', total: 0 }
    this.lastCompatResult = out
    if (!this.files.isAvailable()) {
      return out
    }
    if (raw === '') {
      return out
    }
    // M13：先算内容哈希做短路，命中就直接返回，不再完整解析 latest.json（大快照的解析是纯浪费）
    const hash: string = compatSnapshotHash(raw)
    if (!force) {
      let prev: string = ''
      try {
        prev = await this.store.metaGet(COMPAT_IMPORT_HASH_KEY)
      } catch (e) {
        prev = ''
      }
      if (prev === hash) {
        out.skipped = 1
        return out
      }
    }
    const snapshot: CompatSnapshot = parseCompatSnapshot(raw)
    if (!snapshot.found) {
      out.error = '快照格式无法识别'
      return out
    }
    out.total = snapshot.notes.length + snapshot.notebooks.length + snapshot.reports.length
    try {
      // 先笔记本/便签、后报告/会话：即使个别实体被删，也不影响引用关系（引用由 id 承载）
      for (let i = 0; i < snapshot.notebooks.length; i++) {
        const nb: Notebook = snapshot.notebooks[i]
        await this.importDoc(ENTITY_NOTEBOOK, nb.id, toJson(nb), out)
      }
      for (let i = 0; i < snapshot.notes.length; i++) {
        const note: Note = snapshot.notes[i]
        await this.importDoc(ENTITY_NOTE, note.id, toJson(note), out)
      }
      for (let i = 0; i < snapshot.reports.length; i++) {
        const report: Report = snapshot.reports[i]
        await this.importDoc(ENTITY_REPORT, report.id, toJson(report), out)
      }
      for (let i = 0; i < snapshot.threads.length; i++) {
        const thread: ChatThread = snapshot.threads[i]
        await this.importDoc(ENTITY_CHAT_THREAD, thread.id, toJson(thread), out)
      }
      for (let i = 0; i < snapshot.messages.length; i++) {
        const message: ChatMessage = snapshot.messages[i]
        // M11：threadId 为空也照常导入 —— 旧数据/2in1 快照可能缺归属，丢弃才是静默丢数据。
        // 归属修复属于数据迁移范畴，导入层只负责「不丢」。
        await this.importDoc(ENTITY_MESSAGE, message.id, this.messageDoc(message), out)
      }
      await this.store.metaSet(COMPAT_IMPORT_HASH_KEY, hash)
      if (out.imported > 0) {
        DataBus.notifySync()
      }
    } catch (e) {
      out.error = errorText(e as Error)
    }
    return out
  }

  /** 单条实体导入：本地没有就直接落库+产生本地 op；有则 mergeDoc 合并，changed 才写（M3 同规格） */
  private async importDoc(entity: string, id: string, importedJson: string, out: CompatImportResult): Promise<void> {
    const store: LocalWriteStore = this.store
    let wrote: boolean = false
    await writeGate.run(async (): Promise<void> => {
      const localJson: string = await store.getDoc(entity, id)
      if (localJson === '') {
        await store.writeLocal(entity, id, importedJson, importedJson, this.opTypeOf(importedJson))
        out.imported = out.imported + 1
        wrote = true
        return
      }
      const baseJson: string = await store.getBase(entity, id)
      const outcome: MergeOutcome = mergeDoc(entity, id, localJson, importedJson, baseJson, nowIso())
      for (let i = 0; i < outcome.conflicts.length; i++) {
        await store.saveConflict(outcome.conflicts[i])
      }
      for (let i = 0; i < outcome.audits.length; i++) {
        await store.saveConflictAudit(outcome.audits[i])
      }
      if (!outcome.changed) {
        out.skipped = out.skipped + 1
        return
      }
      await store.writeLocal(entity, id, outcome.doc, localJson, this.opTypeOf(outcome.doc))
      out.imported = out.imported + 1
      wrote = true
    })
    if (wrote) {
      this.notifyEntity(entity)
    }
  }

  /** 聊天消息没有 SyncDoc 头（它按 threadId 归属），导入时用确定性 HLC 补一个头 */
  private messageDoc(message: ChatMessage): string {
    const updatedAt: string = message.createdAt !== '' ? message.createdAt : nowIso()
    const header: DocHeader = {
      id: message.id,
      hlc: compatHlcOf(updatedAt),
      fieldHlc: [],
      deviceId: COMPAT_DEVICE_ID,
      updatedAt: updatedAt,
      deletedAt: ''
    }
    return withHeader(ENTITY_MESSAGE, toJson(message), header)
  }

  /** 按文档头判断 op 类型：墓碑 = delete，存活 = upsert */
  private opTypeOf(docJson: string): string {
    const header: DocHeader = readHeader(docJson)
    if (header.deletedAt !== '') {
      return OP_DELETE
    }
    return OP_UPSERT
  }

  private notifyEntity(entity: string): void {
    if (entity === ENTITY_NOTE) {
      DataBus.notifyNotes()
    } else if (entity === ENTITY_NOTEBOOK) {
      DataBus.notifyNotebooks()
    } else if (entity === ENTITY_REPORT) {
      DataBus.notifyReports()
    } else if (entity === ENTITY_CHAT_THREAD) {
      DataBus.notifyChat()
    } else {
      DataBus.notifyChat()
    }
  }

  /* ───────────────── 显式导出：兼容 2in1 的整包快照 ───────────────── */

  /**
   * 显式导出 fishnote/latest.json（与 2in1 壳共用路径）。
   *
   * 与 v2.1 的 writeCompat 的差别（为什么改）：
   *   1) **不再由 syncNow 自动调用**。手机端快照只含自己的数据，周期覆盖写会把 2in1 的真实
   *      数据换成手机的空/部分快照，2in1 的「从云端自动恢复」就永久失效（数据安全隐患）。
   *   2) 增加**写前安全闸**：先 stat + read 旧快照——
   *      - 文件不存在 → 允许首写（2in1 从未写过时，手机是唯一可写来源）；
   *      - 文件存在且读到非空旧快照 → 合并写（保留 2in1 自己的键）；
   *      - 文件存在但读不出（location=2 仅元数据未缓存 / 权限不足）→ **跳过写**并记
   *        'compat.write.skipped'。宁可这次不导出，也不能拿空数据覆盖对方真实数据。
   *   3) 超过 CLOUD_COMPAT_MAX_BYTES 直接跳过（2in1 的备份通道不适合搬超大文件）。
   *
   * @returns true = 已合并写盘；false = 未写（原因见 getLastCompatWriteNote()）
   */
  async exportCompatSnapshot(): Promise<boolean> {
    this.lastCompatWriteNote = ''
    const source: CloudCompatSource | null = this.compatSource
    if (source === null || !this.files.isAvailable()) {
      this.lastCompatWriteNote = 'compat.write.unavailable'
      return false
    }
    // 写前安全闸：旧快照必须「不存在」或「可读」，二者才能安全写
    let stat: CloudFileStat = { exists: false, size: 0, mtime: 0, location: 0 }
    let oldRaw: string = ''
    try {
      stat = await this.files.statLatestCompat()
      oldRaw = await this.files.readLatestCompat()
    } catch (e) {
      this.lastCompatWriteNote = 'compat.write.skipped'
      return false
    }
    if (stat.exists && oldRaw === '') {
      // 文件在但读不出内容：此刻写回 = 用手机快照覆盖 2in1 的真实数据，必须跳过
      this.lastCompatWriteNote = 'compat.write.skipped'
      return false
    }
    let payload: string = ''
    try {
      payload = await source.buildCompatSnapshot()
    } catch (e) {
      payload = ''
    }
    if (payload === '' || payload.length > CLOUD_COMPAT_MAX_BYTES) {
      this.lastCompatWriteNote = 'compat.write.empty'
      return false
    }
    // 合并写而不是覆盖写：2in1 的快照里还有 sg-data-created-at、sg-stats、sg-ui、
    // sg-daily-history 等手机端不管辖的键，覆盖会把它们抹掉，2in1 的「从云端自动恢复」
    // 就永久失效。读旧快照 → 只替换四个业务键 → __k 取并集 → 原子写回。
    const merged: string = mergeCompatSnapshot(oldRaw, payload)
    if (merged === '' || merged.length > CLOUD_COMPAT_MAX_BYTES) {
      this.lastCompatWriteNote = 'compat.write.too-large'
      return false
    }
    const ok: boolean = await this.files.writeLatest(merged)
    if (ok) {
      this.lastCompatAt = Date.now()
      this.lastCompatWriteNote = ''
    } else {
      this.lastCompatWriteNote = 'compat.write.failed'
    }
    return ok
  }
}
