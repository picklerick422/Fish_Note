// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/cloud/CloudFileTransport.ets @ sha256:8ec0ecbba68700fd332bf0a2200b6065987580884a2cae9c30d5e07ed6adaf44
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * CloudFileTransport.ets —— Transport 端口的「端云文件协同」实现（纯逻辑，无 @kit）
 *
 * v1 的 HttpTransport 需要一个自建服务端：推送、拉取、游标、presence 全由服务器维护。
 * 端云文件协同没有服务端，只有「一个会被系统在所有设备间双向同步的目录」，于是：
 *
 * - push(ops)      → 把 op 追加进**本机自己的** devices/<deviceId>.json（只写自己的文件）
 * - pull(cursor)   → 扫描**其它设备**的 devices/*.json，返回各设备 seq 大于游标的新 op
 * - presence(p)    → 写 presence/<deviceId>.json（同样只写自己的）
 * - snapshot()     → 扫描所有设备文件，按 (entity,id) 取 HLC 最大的最新文档
 * - manifest()     → 同上，返回 (entity,id,hlc) 清单用于一致性校验
 * - health()       → 云目录布局是否可写（不可用 = 降级仅本地，不算错误）
 *
 * 游标编码：服务端时代游标是一个十进制 serverSeq；这里每台设备有独立 seq，
 * 所以游标是 `[{"deviceId":"dev-a","seq":12},...]` 的 JSON 字符串，由
 * encodeDeviceCursors/decodeDeviceCursors 负责。游标由上层 SyncEngine 通过
 * SyncStore.setCursor/getCursor 持久化（meta 表），因此重启后能接着增量拉取。
 *
 * 关键设计：每台设备只写自己的文件 ⇒ 文件级永不冲突。读取时把「所有设备的最新状态」
 * 按 HLC 合并成逻辑视图，冲突只可能发生在字段级，由 v1 Merge 内核（字段级 LWW +
 * 正文 3-way + 墓碑复活）裁决——算法不重写。
 */
import type { PeerInfo, SyncOp } from '../../model/Types'
import type {
  ManifestItem,
  ManifestResult,
  PresencePayload,
  PullResult,
  PushResult,
  SnapshotDoc,
  SnapshotResult
} from '../Protocol'
import { readHeader } from '../DocCodec'
import type { DocHeader } from '../DocCodec'
import type { CloudFileStore, SegmentReadResult, SnapshotReadResult } from './CloudFileStore'
import type { Transport } from '../Transport'
import { fromJson } from '../../util/JsonUtil'
import { compareHlc } from '../Hlc'
import { CLOUD_PRESENCE_TTL_SEC, sanitizeDeviceId } from './CloudPaths'
import { cursorNeedsReset, segmentsForGap } from '../ProtocolV2'
import type { AckEntry, DeviceHeadV2, OpLineParsed, SegmentInfo, SnapshotRecord } from '../ProtocolV2'

/* ── 游标编码 ─────────────────────────────────────────────────────────── */

/** 每台设备的已消费水位（epoch 用于识别对端重置；0 = 旧格式/未知） */
export interface DeviceCursor {
  deviceId: string
  epoch: number
  seq: number
}

interface RawCursor {
  deviceId?: string
  epoch?: number
  seq?: number
}

/** 快照基线（游标早于最早段或 epoch 变化时用于重建） */
interface SnapshotBaseline {
  seq: number
  records: SnapshotRecord[]
}

/** 设备文件里的 op 可能被截断返回，需要记住「每个 op 属于哪个设备、seq 多少」 */
interface SeqOp {
  seq: number
  op: SyncOp
}

function compareDeviceId(a: string, b: string): number {
  if (a < b) {
    return -1
  }
  if (a > b) {
    return 1
  }
  return 0
}

/** 设备游标数组 → 持久化字符串（排序保证同一输入产生同一字符串，便于比较/测试断言） */
export function encodeDeviceCursors(list: DeviceCursor[]): string {
  const sorted: DeviceCursor[] = list.slice()
  sorted.sort((a: DeviceCursor, b: DeviceCursor): number => {
    return compareDeviceId(a.deviceId, b.deviceId)
  })
  const parts: string[] = []
  for (let i = 0; i < sorted.length; i++) {
    const epoch: number = sorted[i].epoch > 0 ? sorted[i].epoch : 0
    parts.push('{"deviceId":"' + sorted[i].deviceId + '","epoch":' + epoch.toString() + ',"seq":' + sorted[i].seq.toString() + '}')
  }
  return '[' + parts.join(',') + ']'
}

/** 字符串 → 设备游标数组；空串/坏 JSON 视为「从未拉取」（全量重拉，靠 opId 去重保证幂等） */
export function decodeDeviceCursors(text: string): DeviceCursor[] {
  const out: DeviceCursor[] = []
  if (text.trim() === '') {
    return out
  }
  let raw: RawCursor[]
  try {
    raw = fromJson<RawCursor[]>(text)
  } catch (e) {
    return out
  }
  if (raw === null || raw === undefined) {
    return out
  }
  for (let i = 0; i < raw.length; i++) {
    const item: RawCursor = raw[i]
    const deviceId: string = item.deviceId === undefined ? '' : item.deviceId
    const epoch: number = item.epoch === undefined ? 0 : item.epoch
    const seq: number = item.seq === undefined ? 0 : item.seq
    if (deviceId === '' || !(seq >= 0)) {
      continue
    }
    const c: DeviceCursor = {
      deviceId: deviceId,
      epoch: epoch > 0 ? Math.floor(epoch) : 0,
      seq: Math.floor(seq)
    }
    out.push(c)
  }
  return out
}

/** ISO 时间是否仍在 presence 有效期内（时钟偏差靠 TTL 兜底，不用严格时钟同步） */
function isPresenceFresh(at: string): boolean {
  const ms: number = Date.parse(at)
  if (!(ms > 0)) {
    // 时间解析失败：当作新鲜，宁可多显示一个离线设备也不要漏掉在线设备
    return true
  }
  return Date.now() - ms < CLOUD_PRESENCE_TTL_SEC * 1000
}

/** 取设备游标水位，缺失为 0 */
function cursorOf(map: Map<string, number>, deviceId: string): number {
  const v: number | undefined = map.get(deviceId)
  if (v === undefined) {
    return 0
  }
  return v
}

/** 段里的 op 行 → 内存 op（供合并内核使用） */
function toSyncOp(parsed: OpLineParsed): SyncOp {
  const op: SyncOp = {
    opId: parsed.opId,
    deviceId: parsed.deviceId,
    seq: parsed.seq,
    hlc: parsed.hlc,
    entity: parsed.entity,
    entityId: parsed.entityId,
    opType: parsed.opType,
    payload: parsed.payloadJson,
    createdAt: parsed.createdAt
  }
  return op
}

/* ── Transport 实现 ───────────────────────────────────────────────────── */

export class CloudFileTransport implements Transport {
  private fileStore: CloudFileStore
  private deviceId: string
  private deviceName: string
  /** 本机 epoch（引擎每次同步前注入；影响 opId/段/head.epoch） */
  private localEpoch: number

  constructor(fileStore: CloudFileStore, deviceId: string, deviceName: string) {
    this.fileStore = fileStore
    this.deviceId = deviceId
    this.deviceName = deviceName
    this.localEpoch = 1
  }

  setDeviceName(deviceName: string): void {
    this.deviceName = deviceName
  }

  getDeviceId(): string {
    return this.deviceId
  }

  /** 本机当前 epoch（由引擎按 meta device.epoch 注入；影响 opId 与段/head.epoch） */
  setLocalEpoch(epoch: number): void {
    this.localEpoch = epoch > 0 ? epoch : 1
  }

  getLocalEpoch(): number {
    return this.localEpoch
  }

  /**
   * v2 上行：把本机 pending op 合并落地成段并推进 head。
   * 写盘失败 = 抛错（引擎会把 op 留待下次重试，op 保持 synced=false，不会丢）。
   */
  async push(ops: SyncOp[]): Promise<PushResult> {
    if (!this.fileStore.isAvailable()) {
      throw new Error('云目录不可用')
    }
    if (ops.length === 0) {
      const empty: PushResult = { acked: [], serverSeq: 0, applied: 0 }
      return empty
    }
    const res = await this.fileStore.appendOpsV2(this.deviceId, this.deviceName, this.localEpoch, ops)
    if (res.acked.length === 0) {
      throw new Error('写入云目录失败')
    }
    const out: PushResult = {
      acked: res.acked,
      // v1 的 serverSeq 语义在本实现里是「本机 head.maxSeq」，仅用于日志/状态展示
      serverSeq: res.maxSeq,
      applied: res.acked.length
    }
    return out
  }

  /** 远端 head 列表（供引擎判断「对端是否已追平」/生成快照前检查） */
  async listPeerHeads(): Promise<DeviceHeadV2[]> {
    const out: DeviceHeadV2[] = []
    const own: string = sanitizeDeviceId(this.deviceId)
    const ids: string[] = await this.fileStore.listDeviceIdsV2()
    for (let i = 0; i < ids.length; i++) {
      if (ids[i] === own) {
        continue
      }
      const head: DeviceHeadV2 | null = await this.fileStore.readHead(ids[i])
      if (head !== null) {
        out.push(head)
      }
    }
    return out
  }

  /**
   * v2 下行：按对端 head 的段补齐缺口，游标按设备维护 {epoch, seq}。
   * 每页最多 limit 条 op；同一设备内严格按 seq 顺序应用，游标只前进到「已完整应用」的位置，
   * 因此分页不会漏 op。epoch 变化（对端重置/换机）→ 水位清零，必要时从快照基线重建。
   */
  async pull(since: string, limit: number): Promise<PullResult> {
    if (!this.fileStore.isAvailable()) {
      throw new Error('云目录不可用')
    }
    const cursors: DeviceCursor[] = decodeDeviceCursors(since)
    const water: Map<string, DeviceCursor> = new Map<string, DeviceCursor>()
    for (let i = 0; i < cursors.length; i++) {
      water.set(cursors[i].deviceId, cursors[i])
    }
    const own: string = sanitizeDeviceId(this.deviceId)
    const ids: string[] = await this.fileStore.listDeviceIdsV2()
    const page: SyncOp[] = []
    const nextList: DeviceCursor[] = []
    let hasMore: boolean = false
    for (let i = 0; i < ids.length; i++) {
      const peer: string = ids[i]
      if (peer === own) {
        continue
      }
      const head: DeviceHeadV2 | null = await this.fileStore.readHead(peer)
      if (head === null) {
        continue
      }
      const prev: DeviceCursor | undefined = water.get(peer)
      let cursorEpoch: number = prev === undefined ? head.epoch : prev.epoch
      let sinceSeq: number = prev === undefined ? 0 : prev.seq
      if (cursorNeedsReset(cursorEpoch, head.epoch)) {
        // 对端 epoch 变了（换机/重置）：旧水位失效，从头重建
        cursorEpoch = head.epoch
        sinceSeq = 0
      }
      // 段已被 GC（我们要的 seq 早于最早段）→ 需要快照基线
      const earliestSegment: number = head.segments.length > 0 ? head.segments[0].from : head.maxSeq + 1
      let fromSnapshot: boolean = false
      if (sinceSeq > 0 && sinceSeq + 1 < earliestSegment) {
        fromSnapshot = true
      }
      if (sinceSeq === 0) {
        fromSnapshot = true
      }
      if (fromSnapshot) {
        const snapshotResult: SnapshotBaseline | null = await this.readBaseline(peer)
        if (snapshotResult !== null) {
          for (let j = 0; j < snapshotResult.records.length; j++) {
            if (page.length >= limit) {
              hasMore = true
              break
            }
            const rec: SnapshotRecord = snapshotResult.records[j]
            const pseudo: SyncOp = {
              opId: 'snapshot:' + peer + ':' + snapshotResult.seq.toString() + ':' + rec.entity + ':' + rec.id,
              deviceId: peer,
              seq: snapshotResult.seq,
              hlc: '',
              entity: rec.entity,
              entityId: rec.id,
              opType: 'snapshot',
              payload: rec.json,
              createdAt: ''
            }
            page.push(pseudo)
          }
          if (hasMore) {
            // 快照未全部返回：水位不前进，下页继续（opId 去重由上层 merge 幂等保证）
            const pendingCursor: DeviceCursor = { deviceId: peer, epoch: cursorEpoch, seq: 0 }
            nextList.push(pendingCursor)
            continue
          }
          sinceSeq = snapshotResult.seq
          cursorEpoch = head.epoch
        }
      }
      const segments: SegmentInfo[] = segmentsForGap(head.segments, sinceSeq + 1, head.maxSeq)
      let applied: number = sinceSeq
      let aborted: boolean = false
      for (let s = 0; s < segments.length; s++) {
        const info: SegmentInfo = segments[s]
        if (applied + 1 < info.from) {
          aborted = true
          break
        }
        const res: SegmentReadResult = await this.fileStore.readSegment(peer, info)
        if (!res.ok) {
          aborted = true
          break
        }
        for (let k = 0; k < res.ops.length; k++) {
          const parsed: OpLineParsed = res.ops[k]
          if (parsed.seq <= applied) {
            continue
          }
          if (page.length >= limit) {
            hasMore = true
            break
          }
          page.push(toSyncOp(parsed))
          applied = parsed.seq
        }
        if (hasMore) {
          break
        }
        if (info.to > applied) {
          applied = info.to
        }
      }
      const nextCursor: DeviceCursor = { deviceId: peer, epoch: cursorEpoch, seq: applied }
      if (aborted) {
        // 段缺失/损坏：本轮不前进（避免跳过数据）；下一轮重试或等对端快照
        nextList.push({ deviceId: peer, epoch: cursorEpoch, seq: sinceSeq })
        hasMore = true
      } else {
        nextList.push(nextCursor)
      }
    }
    // 已消费但本次目录里没出现的设备保留原水位，防止回退重放
    for (let i = 0; i < cursors.length; i++) {
      let found: boolean = false
      for (let j = 0; j < nextList.length; j++) {
        if (nextList[j].deviceId === cursors[i].deviceId) {
          found = true
          break
        }
      }
      if (!found) {
        nextList.push(cursors[i])
      }
    }
    const result: PullResult = {
      ops: page,
      cursor: encodeDeviceCursors(nextList),
      hasMore: hasMore
    }
    return result
  }

  /** 读对端最新可用快照作为基线（manifest 完整、sha 校验通过才算数） */
  private async readBaseline(peer: string): Promise<SnapshotBaseline | null> {
    const seqs: number[] = await this.fileStore.listSnapshotSeqs(peer)
    for (let i = 0; i < seqs.length; i++) {
      const result: SnapshotReadResult = await this.fileStore.readSnapshot(peer, seqs[i])
      if (result.ok && result.manifest !== null) {
        const baseline: SnapshotBaseline = { seq: result.manifest.seq, records: result.records }
        return baseline
      }
    }
    return null
  }

  /** 把自己的应用水位写成 acks/<me>.json（GC 依据；每轮同步最多写一次） */
  async publishAcks(cursor: string): Promise<void> {
    if (!this.fileStore.isAvailable()) {
      return
    }
    const cursors: DeviceCursor[] = decodeDeviceCursors(cursor)
    const acks: AckEntry[] = []
    for (let i = 0; i < cursors.length; i++) {
      if (cursors[i].seq > 0) {
        const entry: AckEntry = {
          deviceId: cursors[i].deviceId,
          epoch: cursors[i].epoch,
          seq: cursors[i].seq
        }
        acks.push(entry)
      }
    }
    if (acks.length === 0) {
      return
    }
    await this.fileStore.writeOwnAck(this.deviceId, acks)
  }

  /** 端云文件协同时代没有「在线推送」：poll 退化为一次普通 pull */
  async poll(since: string, waitSec: number): Promise<PullResult> {
    return this.pull(since, 200)
  }

  /** presence 心跳：写自己的 presence 文件 */
  async presence(p: PresencePayload): Promise<void> {
    if (!this.fileStore.isAvailable()) {
      throw new Error('云目录不可用')
    }
    const ok: boolean = await this.fileStore.writePresence(p)
    if (!ok) {
      throw new Error('写 presence 失败')
    }
  }

  /** health：云目录可写即视为「在线」；不可用 = 降级，不抛异常 */
  async health(): Promise<boolean> {
    if (!this.fileStore.isAvailable()) {
      return false
    }
    return this.fileStore.ensureLayoutV2()
  }

  /** 在线设备：读所有 presence，过滤自己与过期项 */
  async getPeers(): Promise<PeerInfo[]> {
    const all: PresencePayload[] = await this.fileStore.readPresence()
    const peers: PeerInfo[] = []
    for (let i = 0; i < all.length; i++) {
      const p: PresencePayload = all[i]
      if (p.deviceId === this.deviceId) {
        continue
      }
      if (!isPresenceFresh(p.at)) {
        continue
      }
      const info: PeerInfo = {
        deviceId: p.deviceId,
        deviceName: p.deviceName,
        editing: p.editing,
        lastSeen: p.at
      }
      peers.push(info)
    }
    peers.sort((a: PeerInfo, b: PeerInfo): number => {
      return compareDeviceId(a.deviceId, b.deviceId)
    })
    return peers
  }

  /** 全量快照：扫描所有设备的段，按 (entity,id) 取 HLC 最大的文档（v2） */
  async snapshot(): Promise<SnapshotResult> {
    const docs: SnapshotDoc[] = []
    if (!this.fileStore.isAvailable()) {
      const empty: SnapshotResult = { docs: docs, cursor: '' }
      return empty
    }
    await this.fileStore.ensureLayoutV2()
    const own: string = sanitizeDeviceId(this.deviceId)
    const ids: string[] = await this.fileStore.listDeviceIdsV2()
    const latest: Map<string, SyncOp> = new Map<string, SyncOp>()
    const cursorList: DeviceCursor[] = []
    for (let i = 0; i < ids.length; i++) {
      const peer: string = ids[i]
      const head: DeviceHeadV2 | null = await this.fileStore.readHead(peer)
      if (head === null) {
        continue
      }
      for (let j = 0; j < head.segments.length; j++) {
        const res: SegmentReadResult = await this.fileStore.readSegment(peer, head.segments[j])
        if (!res.ok) {
          continue
        }
        for (let k = 0; k < res.ops.length; k++) {
          const op: SyncOp = toSyncOp(res.ops[k])
          const key: string = op.entity + '\u0000' + op.entityId
          const current: SyncOp | undefined = latest.get(key)
          if (current === undefined || compareHlc(op.hlc, current.hlc) > 0) {
            latest.set(key, op)
          }
        }
      }
      if (peer !== own) {
        const cursor: DeviceCursor = { deviceId: peer, epoch: head.epoch, seq: head.maxSeq }
        cursorList.push(cursor)
      }
    }
    const keys: string[] = []
    latest.forEach((_value: SyncOp, key: string): void => {
      keys.push(key)
    })
    keys.sort()
    for (let i = 0; i < keys.length; i++) {
      const op: SyncOp | undefined = latest.get(keys[i])
      if (op === undefined) {
        continue
      }
      const doc: SnapshotDoc = { entity: op.entity, id: op.entityId, json: op.payload }
      docs.push(doc)
    }
    const result: SnapshotResult = { docs: docs, cursor: encodeDeviceCursors(cursorList) }
    return result
  }

  /** 一致性清单：(entity,id,hlc) —— hlc 取自文档头，用于排查合并偏差 */
  async manifest(): Promise<ManifestResult> {
    const items: ManifestItem[] = []
    const snap: SnapshotResult = await this.snapshot()
    for (let i = 0; i < snap.docs.length; i++) {
      const doc: SnapshotDoc = snap.docs[i]
      let hlc: string = ''
      try {
        const header: DocHeader = readHeader(doc.json)
        hlc = header.hlc
      } catch (e) {
        hlc = ''
      }
      const item: ManifestItem = { entity: doc.entity, id: doc.id, hlc: hlc }
      items.push(item)
    }
    const result: ManifestResult = { items: items, cursor: snap.cursor }
    return result
  }
}
