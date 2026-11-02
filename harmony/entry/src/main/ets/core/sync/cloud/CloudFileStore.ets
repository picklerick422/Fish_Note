// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/cloud/CloudFileStore.ets @ sha256:f9cc8fc91cb09697bf8ea3fc2642ddc1beb12521713b3a1ae501b6a466057d2d
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * CloudFileStore.ets —— 云目录设备文件存储层（纯逻辑，只依赖 CloudFsPort）
 *
 * 职责：
 * 1) 定义文件系统端口 `CloudFsPort`：真实实现见 CloudFs.ets（DeviceCloudFs，@kit.CoreFileKit），
 *    测试用内存实现（cloud-sync-test.mjs 里的 MemoryFs）模拟「两台设备共享一个云目录」。
 *    端口化是本文件能脱离 ArkTS 运行时、被 node 直接跑的关键——纯逻辑不 import @kit.*。
 * 2) 设备文件读写：`fishnote/devices/<deviceId>.json` 是**每台设备自己的追加式 oplog 数组**，
 *    只写自己的文件、只 append 不覆盖别的设备，文件级永不冲突。
 * 3) 增量扫描：listDeviceFiles 会先 stat 再决定是否真读——文件没变（mtime+size 相同）就复用
 *    上次解析结果，避免每次同步把全部设备文件重新 parse 一遍。
 * 4) presence：`fishnote/presence/<deviceId>.json` 记录在线/编辑状态（原地覆盖写 + 时间戳判活，
 *    不产生云盘冲突副本，详见 writePresence 注释）。
 * 5) 兼容快照：`fishnote/latest.json` 与 2in1（ArkWeb 壳）共用同一文件，写入只由 SyncCenter
 *    的 CloudCompatBuilder 触发，本类只负责原子的读/写。
 *
 * 设备文件 JSON 形状（schema 版本化，便于以后升级布局）：
 *   { "schema": 1, "deviceId": "dev-xxx", "deviceName": "手机-abc123",
 *     "updatedAt": "2026-10-31T10:00:00.000Z", "maxSeq": 42,
 *     "ops": [ { opId, deviceId, seq, hlc, entity, entityId, opType, payload, createdAt }, ... ] }
 *
 * 为什么自己维护 maxSeq：op.seq 是本设备本地递增 id，用来排序与调试；设备文件的 maxSeq
 * 冗余保存一份，方便「文件损坏时至少知道进度」以及未来做 compaction。
 */
import type { PeerInfo, SyncOp } from '../../model/Types'
import type { PresencePayload } from '../Protocol'
import { parseOpId } from '../Epoch'
import { sha256Hex } from '../Sha256'
import {
  SEGMENT_MAX_BYTES,
  SEGMENT_MAX_OPS,
  SNAPSHOT_KEEP_GENERATIONS,
  SNAPSHOT_MAX_BYTES,
  SNAPSHOT_PART_MAX_BYTES,
  SYNC_SCHEMA_V2,
  decodeAck,
  decodeHead,
  decodeMeta,
  decodeOpLine,
  decodeSnapshotManifest,
  decodeSnapshotPart,
  defaultMeta,
  emptyHead,
  encodeAck,
  encodeHead,
  encodeMeta,
  encodeOpLine,
  encodeSnapshotManifest,
  encodeSnapshotPart,
  gcSegmentCandidates,
  parseSnapshotManifestSeq,
  segmentName,
  snapshotsToGc,
  snapshotManifestName,
  snapshotPartName,
  textBytes
} from '../ProtocolV2'
import type {
  AckDocV2,
  AckEntry,
  CloudMetaV2,
  DeviceHeadV2,
  OpLineParsed,
  SegmentInfo,
  SnapshotManifest,
  SnapshotPartInfo,
  SnapshotRecord,
  SnapshotRef
} from '../ProtocolV2'
import { fromJson, toJson } from '../../util/JsonUtil'
import { nowIso } from '../../util/DateUtil'
import {
  CLOUD_LATEST_FILE_NAME,
  CLOUD_PRESENCE_DIR_NAME,
  CLOUD_PRESENCE_REFRESH_MS,
  CLOUD_SCHEMA_VERSION,
  CLOUD_TMP_SUFFIX,
  cloudAckPath,
  cloudAcksDir,
  cloudDeviceDirId,
  cloudDeviceFileId,
  cloudDevicePath,
  cloudDeviceSnapshotsDir,
  cloudHeadPath,
  cloudMetaPath,
  cloudSegmentPath,
  cloudSnapshotPath,
  cloudSnapshotsDir,
  cloudDevicesDir,
  cloudLatestPath,
  cloudPresenceDir,
  cloudPresencePath,
  cloudRootDir,
  isPresenceJunkFile,
  presenceFileDeviceId,
  sanitizeDeviceId
} from './CloudPaths'

/* ── 文件系统端口 ─────────────────────────────────────────────────────── */

/**
 * stat 结果（不暴露 fs.Stat，保持端口最小化）。
 *
 * location 是「端云文件协同」的关键信息（取值来自 fs.Stat.location）：
 *   0 = 未知（内存实现/旧系统）、1 = 仅本地、2 = 仅云端元数据、3 = 本地与云端都有。
 * 为什么端口要暴露它：location===2 表示本地只有元数据、实体还没下行，必须先让真实实现
 * （DeviceCloudFs）触发 CloudFileCache 缓存；diagnostics() 也用它解释「为什么读出来是空的」。
 */
export interface CloudFileStat {
  exists: boolean
  size: number
  /** 毫秒时间戳（真实实现把秒级/毫秒级两种量纲统一成毫秒） */
  mtime: number
  /** 文件位置（见上方枚举；纯内存实现返回 0/1） */
  location: number
}

/** 目录监听句柄 */
export interface CloudWatchHandle {
  close(): void
}

/**
 * 文件系统端口。语义约定（真实实现与内存实现必须一致）：
 * - readFile：文件不存在返回 ''（不抛异常），存在则返回 UTF-8 文本
 * - writeFileAtomic：先写 `<path>.tmp` 再 rename 覆盖，成功 true / 失败 false（不抛）
 * - writeFileInPlace：同一路径原地截断重写（不落 .tmp、不 unlink、不换 inode），成功 true / 失败 false（不抛）
 * - listDir：目录不存在返回 []，只返回直接子项文件名（不含路径）
 * - stat：文件或目录是否存在、大小、修改时间
 * - mkdir：递归创建，目录已存在也算成功
 * - exists：文件或目录是否存在
 * - remove：删除文件，不存在也算成功
 * - watch：目录变化回调，返回句柄；不支持返回 null
 */
export interface CloudFsPort {
  readFile(path: string): Promise<string>
  writeFileAtomic(path: string, content: string): Promise<boolean>
  /**
   * 原地覆盖写：同一个路径直接打开 → 截断 → 写入 → 关闭。
   *
   * 与 writeFileAtomic 的区别见 writePresence 的长注释：端云文件协同会把「unlink + rename」
   * 识别成删除 + 新建，云端还留着旧版本时就生成 `name(1).json` 冲突副本。presence 是 15s
   * 一次的高频心跳，必须走原地覆盖，云侧才只会看到「内容变了」。
   */
  writeFileInPlace(path: string, content: string): Promise<boolean>
  listDir(dir: string): Promise<string[]>
  stat(path: string): Promise<CloudFileStat>
  mkdir(dir: string): Promise<void>
  exists(path: string): Promise<boolean>
  remove(path: string): Promise<void>
  watch(dir: string, callback: () => void): CloudWatchHandle | null
  /**
   * 文件在云端的**真实上传状态**（cloudSync.getCoreFileSyncState 的 FileState）：
   * 0=刚下载完 1=上传中 2=已停止 3=待上传 4=上传成功 5=上传失败；-1=系统没返回。
   *
   * 为什么不能用 fs.statSync().location 判断「是否已上云」：
   * location 表达的是「文件内容在哪」（1=仅本地 2=仅云端 3=两者都有），
   * 本机新建的文件即使已经上传成功，内容仍在本机，location 依旧是 1。
   * 真机上就因此把「同步正常」误判成「系统未上传」。
   */
  uploadState(path: string): Promise<number>
}

/* ── 设备文件模型 ─────────────────────────────────────────────────────── */

/** 设备 oplog 文件（落盘形状） */
export interface CloudDeviceFile {
  schema: number
  deviceId: string
  deviceName: string
  updatedAt: string
  /** 本设备已产生 op 的最大 seq（文件损坏时作为兜底参考） */
  maxSeq: number
  /** opId 的 epoch（备份恢复校正后前进；旧文件缺字段按 0 处理） */
  epoch: number
  ops: SyncOp[]
}

/**
 * 云目录诊断条目（设置页「云同步诊断」展示，排查「显示已连接但看不到数据」这类问题）。
 * 只描述「文件是否在、多大、位置、能否读出并解析成 JSON」，不解释业务含义。
 */
export interface CloudDiagEntry {
  /** 相对 fishnote/ 根的路径（如 devices/dev-xxx.json、latest.json），便于 UI 直接展示 */
  relPath: string
  /** 文件类别：latest（2in1 兼容快照）/ device-oplog（设备日志）/ presence（在线状态） */
  kind: string
  size: number
  location: number
  /** 云端上传状态（见 CloudFsPort.uploadState）：4=上传成功 5=上传失败 3=待上传 -1=未知 */
  uploadState: number
  mtime: number
  /** 能读出且是合法 JSON 才算 true；location===2 且缓存失败时为 false */
  ok: boolean
  error: string
}

/** appendOwnOps 结果：acked 供上层的 markSynced 使用（写盘成功才 ack） */
export interface CloudAppendResult {
  /** 本次真正追加的 op 数（重复 opId 不计） */
  appended: number
  /** 追加后文件里 op 总数 */
  total: number
  /** 追加后文件 maxSeq */
  maxSeq: number
  /** 写盘成功后被确认的 opId 列表（失败为空，上层据此判断要不要标记已同步） */
  acked: string[]
}

/** 本机设备文件头（epoch + maxSeq），用于备份恢复后校正本地 seq/epoch */
export interface CloudFileHead {
  epoch: number
  maxSeq: number
}

/* ─────────────── v2：meta / head / 段 / ack / 快照 / GC ─────────────── */

export interface AppendV2Result {
  /** 写盘成功后确认的 opId（失败为空） */
  acked: string[]
  /** 写盘后本机 head.maxSeq（失败为 0） */
  maxSeq: number
  /** 写盘后的 head（失败时为空 head，调用方可忽略） */
  head: DeviceHeadV2
}

export interface SegmentReadResult {
  ok: boolean
  ops: OpLineParsed[]
}

export interface SnapshotReadResult {
  ok: boolean
  manifest: SnapshotManifest | null
  records: SnapshotRecord[]
}


/** 解析前的宽松形状：云目录里的文件可能被旧版本/其它端写过，字段缺失要能兜住 */
interface RawOp {
  opId?: string
  deviceId?: string
  seq?: number
  hlc?: string
  entity?: string
  entityId?: string
  opType?: string
  payload?: string
  createdAt?: string
}

interface RawDeviceFile {
  schema?: number
  deviceId?: string
  deviceName?: string
  updatedAt?: string
  maxSeq?: number
  epoch?: number
  ops?: RawOp[]
}

/** presence 解析形状（at 用字符串 ISO，跨设备比较靠它判断新鲜度） */
interface RawPresence {
  deviceId?: string
  deviceName?: string
  editing?: string
  at?: string
}

/** 内存缓存项：文件没变就不重复 parse */
interface FileCacheEntry {
  mtime: number
  size: number
  file: CloudDeviceFile
}

/* ── 工具函数 ─────────────────────────────────────────────────────────── */

/** 构造空设备文件（deviceId 未知时也安全） */
export function emptyDeviceFile(deviceId: string, deviceName: string): CloudDeviceFile {
  const f: CloudDeviceFile = {
    schema: CLOUD_SCHEMA_VERSION,
    deviceId: sanitizeDeviceId(deviceId),
    deviceName: deviceName,
    updatedAt: '',
    maxSeq: 0,
    epoch: 0,
    ops: []
  }
  return f
}

/** seq / 数值兜底：非有限数一律 0，避免 NaN 进 JSON */
function safeNumber(v: number | undefined): number {
  if (v === undefined) {
    return 0
  }
  if (!Number.isFinite(v)) {
    return 0
  }
  return Math.floor(v)
}

/** 宽松 op → 严格 SyncOp；缺 opId 的坏数据直接丢弃（返回 null） */
function normalizeOp(raw: RawOp, fallbackDeviceId: string): SyncOp | null {
  const opId: string = raw.opId === undefined ? '' : raw.opId
  if (opId === '') {
    return null
  }
  const op: SyncOp = {
    opId: opId,
    deviceId: raw.deviceId === undefined ? fallbackDeviceId : raw.deviceId,
    seq: safeNumber(raw.seq),
    hlc: raw.hlc === undefined ? '' : raw.hlc,
    entity: raw.entity === undefined ? '' : raw.entity,
    entityId: raw.entityId === undefined ? '' : raw.entityId,
    opType: raw.opType === undefined ? '' : raw.opType,
    payload: raw.payload === undefined ? '' : raw.payload,
    createdAt: raw.createdAt === undefined ? '' : raw.createdAt
  }
  if (op.entity === '' || op.entityId === '' || op.hlc === '') {
    return null
  }
  return op
}

/** 文本能否被 JSON.parse 解析（诊断用；解析失败不能拖垮诊断本身） */
function isJsonReadable(text: string): boolean {
  if (text === '') {
    return false
  }
  try {
    const parsed: Object = JSON.parse(text) as Object
    return parsed !== null
  } catch (e) {
    return false
  }
}

/** head.json 解析缓存：mtime+size 未变则跳过重复读盘 */
interface HeadCacheEntry {
  mtime: number
  size: number
  head: DeviceHeadV2
}

/* ── CloudFileStore ───────────────────────────────────────────────────── */

export class CloudFileStore {
  private port: CloudFsPort
  private cloudBase: string
  /** 云目录是否可用（取不到 cloudFileDir / mkdir 失败 / 读写抛错 → false，降级仅本地） */
  private available: boolean
  private ensured: boolean
  private cache: Map<string, FileCacheEntry>
  private headCache: Map<string, HeadCacheEntry>
  /** presence 上次成功落盘的毫秒时间戳（0 = 还没写过） */
  private presenceLastWriteAt: number
  /** presence 上次落盘的内容指纹（设备名+编辑中实体；at 每次心跳都变，不能进指纹） */
  private presenceLastKey: string
  /** presence 写串行化链：定时器心跳与 setEditing 可能同时进来，并发原地写会互相截断 */
  private presenceWriteChain: Promise<boolean>
  /** 已尝试清理过的 presence 垃圾文件路径（避免每轮读盘重复 unlink） */
  private presenceJunkPurged: Set<string>
  /** 是否已做过一次全目录 presence 副本清理（布局初始化时跑一次） */
  private presenceJunkPurgedAll: boolean

  constructor(port: CloudFsPort, cloudBaseDir: string) {
    this.port = port
    this.cloudBase = cloudBaseDir
    this.available = cloudBaseDir.trim() !== ''
    this.ensured = false
    this.cache = new Map<string, FileCacheEntry>()
    this.headCache = new Map<string, HeadCacheEntry>()
    this.presenceLastWriteAt = 0
    this.presenceLastKey = ''
    this.presenceWriteChain = Promise.resolve(true)
    this.presenceJunkPurged = new Set<string>()
    this.presenceJunkPurgedAll = false
  }

  isAvailable(): boolean {
    return this.available
  }

  /** 云目录绝对路径（降级后返回 ''），用于 UI 展示与问题排查 */
  getCloudBaseDir(): string {
    if (!this.available) {
      return ''
    }
    return this.cloudBase
  }

  getRootDir(): string {
    return cloudRootDir(this.cloudBase)
  }

  /**
   * 创建目录布局（devices/ presence/）。
   * 为什么不在构造函数里做：构造函数不能 async；初始化由 SyncCenter.init 的 await 保证完成，
   * 且 mkdir 失败要能降级（available=false）而不是抛异常。
   */
  async ensureLayout(): Promise<boolean> {
    if (!this.available) {
      return false
    }
    if (this.ensured) {
      return true
    }
    try {
      await this.port.mkdir(cloudDevicesDir(this.cloudBase))
      await this.port.mkdir(cloudPresenceDir(this.cloudBase))
      this.ensured = true
    } catch (e) {
      // 云空间未开启 / 旧系统没有 cloudFileDir：保持 available=false，同步整体降级为仅本地
      this.available = false
      return false
    }
    // 顺手清理旧版本留下的 presence 冲突副本（dev-xxx(1).json 等）。只扫一次全目录，
    // 之后 readPresence 遇到新的副本会即时清掉（见 readPresence）。
    await this.purgePresenceJunkAll()
    return this.available
  }

  /** 扫一遍 presence/ 目录，删掉非规范文件名（冲突副本 / .tmp 残留）。失败静默，不影响同步 */
  private async purgePresenceJunkAll(): Promise<void> {
    if (this.presenceJunkPurgedAll) {
      return
    }
    this.presenceJunkPurgedAll = true
    const dir: string = cloudPresenceDir(this.cloudBase)
    if (dir === '') {
      return
    }
    let names: string[] = []
    try {
      names = await this.port.listDir(dir)
    } catch (e) {
      return
    }
    for (let i = 0; i < names.length; i++) {
      if (isPresenceJunkFile(names[i])) {
        await this.purgePresenceJunk(dir + '/' + names[i])
      }
    }
  }

  /** 删除一个 presence 垃圾文件（同一路径本进程只尝试一次，删失败不重试也不报错） */
  private async purgePresenceJunk(path: string): Promise<void> {
    if (path === '') {
      return
    }
    if (this.presenceJunkPurged.has(path)) {
      return
    }
    this.presenceJunkPurged.add(path)
    try {
      await this.port.remove(path)
    } catch (e) {
      // presence 是纯状态广播，清理失败只影响文件列表观感，绝不影响同步主流程
    }
  }

  /** 读单个设备文件；不存在/损坏返回空文件（调用方按「无 op」处理） */
  async readDeviceFile(deviceId: string): Promise<CloudDeviceFile> {
    if (!this.available) {
      return emptyDeviceFile(deviceId, '')
    }
    const path: string = cloudDevicePath(this.cloudBase, deviceId)
    if (path === '') {
      return emptyDeviceFile(deviceId, '')
    }
    let text: string = ''
    try {
      text = await this.port.readFile(path)
    } catch (e) {
      return emptyDeviceFile(deviceId, '')
    }
    if (text.trim() === '') {
      return emptyDeviceFile(deviceId, '')
    }
    const file: CloudDeviceFile | null = this.parseDeviceFile(text, deviceId)
    if (file === null) {
      return emptyDeviceFile(deviceId, '')
    }
    return file
  }

  /**
   * 读本机设备文件头（epoch + maxSeq）。
   * 备份恢复/换机后 CloudSyncEngine 用它校正本地 seq/epoch；文件不存在/损坏返回 0/0。
   */
  async readOwnHead(deviceId: string): Promise<CloudFileHead> {
    const file: CloudDeviceFile = await this.readDeviceFile(deviceId)
    const head: CloudFileHead = { epoch: file.epoch, maxSeq: file.maxSeq }
    return head
  }

  /** 解析设备文件；JSON 坏/结构不符返回 null（上层降级为空文件，不抛异常） */
  private parseDeviceFile(text: string, fallbackDeviceId: string): CloudDeviceFile | null {
    let raw: RawDeviceFile
    try {
      raw = fromJson<RawDeviceFile>(text)
    } catch (e) {
      return null
    }
    if (raw === null || raw === undefined) {
      return null
    }
    const deviceId: string = raw.deviceId === undefined || raw.deviceId === '' ? fallbackDeviceId : raw.deviceId
    const file: CloudDeviceFile = {
      schema: raw.schema === undefined ? CLOUD_SCHEMA_VERSION : raw.schema,
      deviceId: deviceId,
      deviceName: raw.deviceName === undefined ? '' : raw.deviceName,
      updatedAt: raw.updatedAt === undefined ? '' : raw.updatedAt,
      maxSeq: safeNumber(raw.maxSeq),
      epoch: safeNumber(raw.epoch),
      ops: []
    }
    const rawOps: RawOp[] = raw.ops === undefined ? [] : raw.ops
    for (let i = 0; i < rawOps.length; i++) {
      const op: SyncOp | null = normalizeOp(rawOps[i], deviceId)
      if (op !== null) {
        file.ops.push(op)
        if (op.seq > file.maxSeq) {
          file.maxSeq = op.seq
        }
      }
    }
    return file
  }

  /** 扫描全部设备文件（含本机）；mtime+size 未变则复用缓存，避免重复 parse */
  async listDeviceFiles(): Promise<CloudDeviceFile[]> {
    const out: CloudDeviceFile[] = []
    if (!this.available) {
      return out
    }
    const dir: string = cloudDevicesDir(this.cloudBase)
    let names: string[] = []
    try {
      names = await this.port.listDir(dir)
    } catch (e) {
      return out
    }
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i]
      if (name.endsWith(CLOUD_TMP_SUFFIX)) {
        continue
      }
      const fileId: string = cloudDeviceFileId(name)
      if (fileId === '') {
        continue
      }
      const path: string = dir + '/' + name
      let st: CloudFileStat
      try {
        st = await this.port.stat(path)
      } catch (e) {
        continue
      }
      if (!st.exists) {
        continue
      }
      const cached: FileCacheEntry | undefined = this.cache.get(fileId)
      if (cached !== undefined && cached.mtime === st.mtime && cached.size === st.size) {
        out.push(cached.file)
        continue
      }
      const file: CloudDeviceFile = await this.readDeviceFile(fileId)
      const entry: FileCacheEntry = { mtime: st.mtime, size: st.size, file: file }
      this.cache.set(fileId, entry)
      out.push(file)
    }
    return out
  }

  /** 扫描除本机外的其它设备文件（合并时只需要别人的；本机 op 已在本地库） */
  async listOtherDeviceFiles(ownDeviceId: string): Promise<CloudDeviceFile[]> {
    const all: CloudDeviceFile[] = await this.listDeviceFiles()
    const own: string = sanitizeDeviceId(ownDeviceId)
    const out: CloudDeviceFile[] = []
    for (let i = 0; i < all.length; i++) {
      if (all[i].deviceId !== own) {
        out.push(all[i])
      }
    }
    return out
  }

  /**
   * 把本机待上传 op 追加进自己的设备文件。
   * 幂等：按 opId 去重（重复 push 不会重复写）；ack 只在**写盘成功后**返回，
   * 上层据此决定 markSynced——写失败时 op 保持待同步，下次重试，不会丢。
   */
  async appendOwnOps(deviceId: string, deviceName: string, ops: SyncOp[]): Promise<CloudAppendResult> {
    const result: CloudAppendResult = { appended: 0, total: 0, maxSeq: 0, acked: [] }
    if (!this.available) {
      return result
    }
    const own: string = sanitizeDeviceId(deviceId)
    const current: CloudDeviceFile = await this.readDeviceFile(own)
    const merged: SyncOp[] = []
    for (let i = 0; i < current.ops.length; i++) {
      merged.push(current.ops[i])
    }
    const seen: Map<string, boolean> = new Map<string, boolean>()
    for (let i = 0; i < merged.length; i++) {
      seen.set(merged[i].opId, true)
    }
    let maxSeq: number = current.maxSeq
    let epoch: number = current.epoch
    for (let i = 0; i < ops.length; i++) {
      const op: SyncOp = ops[i]
      // 无论是否重复，只要本次调用包含了这个 op，写盘成功就意味着它已在云端可见
      result.acked.push(op.opId)
      // 新 op 的 opId 带 epoch（旧两段式解析为 0）：文件头取最大值，供备份恢复校正
      const opEpoch: number = parseOpId(op.opId).epoch
      if (opEpoch > epoch) {
        epoch = opEpoch
      }
      if (seen.has(op.opId)) {
        continue
      }
      seen.set(op.opId, true)
      merged.push(op)
      result.appended = result.appended + 1
      if (op.seq > maxSeq) {
        maxSeq = op.seq
      }
    }
    merged.sort((a: SyncOp, b: SyncOp): number => {
      return a.seq - b.seq
    })
    const next: CloudDeviceFile = {
      schema: CLOUD_SCHEMA_VERSION,
      deviceId: own,
      deviceName: deviceName,
      updatedAt: nowIso(),
      maxSeq: maxSeq,
      epoch: epoch,
      ops: merged
    }
    const path: string = cloudDevicePath(this.cloudBase, own)
    if (path === '') {
      result.acked = []
      return result
    }
    const ok: boolean = await this.port.writeFileAtomic(path, toJson(next))
    if (!ok) {
      // 写失败：不 ack，op 保持 synced=false，调度器下次重试
      result.acked = []
      return result
    }
    this.cache.delete(own)
    result.total = merged.length
    result.maxSeq = maxSeq
    return result
  }

  /**
   * 读所有设备的 presence（损坏/缺失的文件直接跳过，不影响同步主流程）。
   *
   * 只认规范文件名 `<deviceId>.json`：云盘冲突副本（`dev-xxx(1).json`）与旧版 `.tmp` 残留
   * 一律跳过并顺手删除。为什么不能直接读：副本与 canonical 文件同源，读进来会让同一台设备
   * 在「其它在线设备」里重复出现；而且副本会越积越多（真机上到过 10 份），云目录文件列表
   * 被撑得很长。presence 是纯状态广播，删副本零风险——canonical 文件丢了下次心跳就会重建。
   */
  async readPresence(): Promise<PresencePayload[]> {
    const out: PresencePayload[] = []
    if (!this.available) {
      return out
    }
    const dir: string = cloudPresenceDir(this.cloudBase)
    let names: string[] = []
    try {
      names = await this.port.listDir(dir)
    } catch (e) {
      return out
    }
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i]
      if (isPresenceJunkFile(name)) {
        await this.purgePresenceJunk(dir + '/' + name)
        continue
      }
      const fileDeviceId: string = presenceFileDeviceId(name)
      if (fileDeviceId === '') {
        continue
      }
      const path: string = dir + '/' + name
      let text: string = ''
      try {
        text = await this.port.readFile(path)
      } catch (e) {
        continue
      }
      if (text.trim() === '') {
        continue
      }
      let raw: RawPresence
      try {
        raw = fromJson<RawPresence>(text)
      } catch (e) {
        continue
      }
      const at: string = raw.at === undefined ? '' : raw.at
      if (at === '') {
        continue
      }
      // deviceId 以文件名为准（canonical 文件由该设备独占写），内容里的 deviceId 只作校验参考
      const deviceId: string = fileDeviceId
      if (deviceId === '') {
        continue
      }
      const p: PresencePayload = {
        deviceId: deviceId,
        deviceName: raw.deviceName === undefined ? '' : raw.deviceName,
        editing: raw.editing === undefined ? '' : raw.editing,
        at: at
      }
      out.push(p)
    }
    return out
  }

  /**
   * 写本机 presence（原地覆盖写 + 时间戳判活；失败返回 false，调度器忽略即可）。
   *
   * 为什么不能用 writeFileAtomic（写 .tmp → unlink 目标 → rename）：
   * 端云文件协同把「目标文件被删掉又重建」看成本地删除 + 新建。云端还留着一份旧版本时，
   * 系统就保留两边、把其中一份改名成 `dev-xxx(1).json`（云盘冲突副本）。presence 是 15s
   * 一次的心跳，每次心跳都可能造一份副本——真机上就堆成了 (1)…(10)，云目录列表被撑长。
   * 所以 presence 必须走 writeFileInPlace：同一路径、同一 inode 上直接截断重写，云侧只看到
   * 「内容变了」，不产生删除/新建，也就不产生冲突副本。
   *
   * 时间戳判活：对端只按文件里的 `at` + CLOUD_PRESENCE_TTL_SEC 判断在线，所以心跳不必每次
   * 都落盘——内容（设备名 / 编辑中实体）变了立即写；内容没变最多每 CLOUD_PRESENCE_REFRESH_MS
   * 刷一次时间戳；写失败不更新水位，下一次 15s 心跳自然重试。闲时写盘从 4 次/分降到 1 次/分。
   */
  async writePresence(payload: PresencePayload): Promise<boolean> {
    if (!this.available) {
      return false
    }
    const path: string = cloudPresencePath(this.cloudBase, payload.deviceId)
    if (path === '') {
      return false
    }
    // 串行化：定时器心跳、同步末尾心跳、setEditing 可能同时进来，并发原地写会互相截断。
    // 写法与 WriteGate 一致：队列本身永不 reject，失败只反映在返回的 Promise 上。
    const task: Promise<boolean> = this.presenceWriteChain.then((): Promise<boolean> => {
      return this.writePresenceSerial(path, payload)
    })
    this.presenceWriteChain = task.then((): boolean => {
      return true
    }, (): boolean => {
      return true
    })
    return await task
  }

  /** presence 真正落盘的那一步（已被 writePresence 串行化，不会并发；永不抛错） */
  private async writePresenceSerial(path: string, payload: PresencePayload): Promise<boolean> {
    const key: string = sanitizeDeviceId(payload.deviceId) + '\u0000' + payload.deviceName + '\u0000' + payload.editing
    const changed: boolean = key !== this.presenceLastKey
    const fresh: boolean = this.presenceLastWriteAt > 0 &&
      Date.now() - this.presenceLastWriteAt < CLOUD_PRESENCE_REFRESH_MS
    if (!changed && fresh) {
      // 内容没变、时间戳还新：这次心跳不需要落盘（对端靠 TTL 判活，60s 内都算在线）
      return true
    }
    let ok: boolean = false
    try {
      ok = await this.port.writeFileInPlace(path, toJson(payload))
    } catch (e) {
      // 端口实现异常按写失败处理：不更新水位，下一次 15s 心跳重试
      ok = false
    }
    if (ok) {
      this.presenceLastWriteAt = Date.now()
      this.presenceLastKey = key
    }
    return ok
  }

  /** 读兼容快照（'' = 不存在）；本端只写不读，保留读接口供将来反向导入与排障 */
  async readLatest(): Promise<string> {
    if (!this.available) {
      return ''
    }
    const path: string = cloudLatestPath(this.cloudBase)
    if (path === '') {
      return ''
    }
    try {
      return await this.port.readFile(path)
    } catch (e) {
      return ''
    }
  }

  /** 原子写兼容快照 latest.json（失败返回 false，调用方只记日志不抛错） */
  async writeLatest(json: string): Promise<boolean> {
    if (!this.available || json === '') {
      return false
    }
    const path: string = cloudLatestPath(this.cloudBase)
    if (path === '') {
      return false
    }
    return this.port.writeFileAtomic(path, json)
  }

  /**
   * 读取 2in1（ArkWeb 壳）写的兼容快照 latest.json。
   *
   * 为什么要单独一个方法而不是复用 readLatest：语义不同——readLatest 是「写后回读」的排障入口，
   * readLatestCompat 是 CloudSyncEngine 增量导入 2in1 数据的正式通道，未来若 2in1 快照换布局
   * 只改这里即可。读取失败/不存在一律返回 ''（导入层按「没有快照」处理，不报错）。
   */
  async readLatestCompat(): Promise<string> {
    return this.readLatest()
  }

  /**
   * latest.json 的 stat（是否存在 / 大小 / location / mtime）。
   *
   * 为什么单独提供：显式导出兼容快照前必须做「写前安全闸」——文件存在却读不出内容
   * （location=2 仅元数据未缓存 / 权限不足）时，若直接覆盖写就会把 2in1 的真实快照
   * 换成手机端的空快照，造成对方「从云端恢复」永久失效。engine 需要 stat 的 exists
   * 区分「确实没有这个文件（可以首写）」与「文件在但读不出来（必须跳过）」。
   *
   * 语义：全程吞异常，失败返回 exists=false 的零值（由调用方按「读失败」处理）。
   */
  async statLatestCompat(): Promise<CloudFileStat> {
    const path: string = cloudLatestPath(this.cloudBase)
    if (path === '' || !this.available) {
      return { exists: false, size: 0, mtime: 0, location: 0 }
    }
    try {
      return await this.port.stat(path)
    } catch (e) {
      return { exists: false, size: 0, mtime: 0, location: 0 }
    }
  }

  /**
   * 云目录诊断：把 fishnote/ 下 latest.json、devices/*.json、presence/*.json 逐个 stat + 试读，
   * 输出「是否存在 / 大小 / location / 修改时间 / 能否解析成 JSON」。
   *
   * 为什么需要它：用户看到「云同步已连接」却检索不到数据时，原因通常只有三类——
   *   1) 文件根本没下行到本地（exists=false，或 location=2 且缓存失败，size 有值但 readFile 空）；
   *   2) 文件在但内容坏了（ok=false）；
   *   3) 文件在且合法，但业务层没触发导入（此接口不覆盖，由同步日志说明）。
   * 诊断结果只做事后解释，不参与同步决策，所以全程吞异常、绝不抛。
   */
  async diagnostics(): Promise<CloudDiagEntry[]> {
    const out: CloudDiagEntry[] = []
    if (!this.available) {
      return out
    }
    const root: string = cloudRootDir(this.cloudBase)
    // 协议 v2：meta.json + 每台设备的 head.json / 段文件（v2 布局 devices/<id>/）
    await this.diagFile(root, cloudMetaPath(this.cloudBase), 'meta', out)
    await this.diagFile(root, cloudLatestPath(this.cloudBase), 'latest', out)
    const ids: string[] = await this.listDeviceIdsV2()
    for (let i = 0; i < ids.length; i++) {
      const id: string = ids[i]
      const headPath: string = cloudHeadPath(this.cloudBase, id)
      // head 一律先诊断（即使只是「云端元数据未缓存」也要让用户看到，而不是静默跳过）
      if (headPath !== '') {
        await this.diagFile(root, headPath, 'device-head', out)
      }
      const head: DeviceHeadV2 | null = await this.readHead(id)
      if (head === null) {
        // 迁移期兼容：devices/<id>.json（v1 扁平设备文件）
        let hasHeadFile: boolean = false
        try {
          hasHeadFile = await this.port.exists(headPath)
        } catch (e) {
          hasHeadFile = false
        }
        const legacyPath: string = cloudDevicePath(this.cloudBase, id)
        if (!hasHeadFile && legacyPath !== '') {
          await this.diagFile(root, legacyPath, 'device-oplog', out)
        }
        continue
      }
      for (let s = 0; s < head.segments.length; s++) {
        const segPath: string = cloudSegmentPath(this.cloudBase, id, head.segments[s].name)
        if (segPath !== '') {
          await this.diagSegment(root, segPath, out)
        }
      }
    }
    await this.diagDir(root, cloudPresenceDir(this.cloudBase), 'presence', out)
    await this.diagDir(root, cloudAcksDir(this.cloudBase), 'ack', out)
    out.sort((a: CloudDiagEntry, b: CloudDiagEntry): number => a.relPath.localeCompare(b.relPath))
    return out
  }

  /** 段文件诊断：不是 JSON（jsonl），按「首行能解出 op」判断可读性 */
  private async diagSegment(root: string, path: string, out: CloudDiagEntry[]): Promise<void> {
    const entry: CloudDiagEntry = {
      relPath: this.relPath(root, path),
      kind: 'device-segment',
      size: 0,
      location: 0,
      uploadState: -1,
      mtime: 0,
      ok: false,
      error: ''
    }
    let st: CloudFileStat = { exists: false, size: 0, mtime: 0, location: 0 }
    try {
      st = await this.port.stat(path)
    } catch (e) {
      st = { exists: false, size: 0, mtime: 0, location: 0 }
    }
    entry.size = st.size
    entry.location = st.location
    entry.mtime = st.mtime
    if (st.exists) {
      entry.uploadState = await this.port.uploadState(path)
    }
    if (!st.exists) {
      entry.error = '段文件缺失（head 指向的段未同步下来）'
      out.push(entry)
      return
    }
    let text: string = ''
    try {
      text = await this.port.readFile(path)
    } catch (e) {
      text = ''
    }
    if (text === '') {
      entry.error = '读取为空（location=2 仅元数据未缓存 / 权限不足）'
      out.push(entry)
      return
    }
    const lines: string[] = text.split('\n')
    let parsedCount: number = 0
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim() === '') {
        continue
      }
      if (decodeOpLine(lines[i]) !== null) {
        parsedCount++
      }
    }
    entry.ok = parsedCount > 0
    if (!entry.ok) {
      entry.error = '段内没有可解析的 op 行'
    }
    out.push(entry)
  }

  private async diagDir(root: string, dir: string, kind: string, out: CloudDiagEntry[]): Promise<void> {
    let names: string[] = []
    try {
      names = await this.port.listDir(dir)
    } catch (e) {
      names = []
    }
    for (let i = 0; i < names.length; i++) {
      const name: string = names[i]
      if (name.endsWith(CLOUD_TMP_SUFFIX)) {
        continue
      }
      await this.diagFile(root, dir + '/' + name, kind, out)
    }
  }

  private async diagFile(root: string, path: string, kind: string, out: CloudDiagEntry[]): Promise<void> {
    const entry: CloudDiagEntry = {
      relPath: this.relPath(root, path),
      kind: kind,
      size: 0,
      location: 0,
      uploadState: -1,
      mtime: 0,
      ok: false,
      error: ''
    }
    let st: CloudFileStat = { exists: false, size: 0, mtime: 0, location: 0 }
    try {
      st = await this.port.stat(path)
    } catch (e) {
      st = { exists: false, size: 0, mtime: 0, location: 0 }
    }
    entry.size = st.size
    entry.location = st.location
    entry.mtime = st.mtime
    if (st.exists) {
      entry.uploadState = await this.port.uploadState(path)
    }
    if (!st.exists) {
      entry.error = '本机暂无此文件（等 2in1 端同步过来）'
      out.push(entry)
      return
    }
    let text: string = ''
    try {
      text = await this.port.readFile(path)
    } catch (e) {
      text = ''
    }
    if (text === '') {
      entry.error = '读取为空（location=2 仅元数据未缓存 / 权限不足）'
      out.push(entry)
      return
    }
    entry.ok = isJsonReadable(text)
    if (!entry.ok) {
      entry.error = 'JSON 解析失败'
    }
    out.push(entry)
  }

  private relPath(root: string, path: string): string {
    if (root !== '' && path.startsWith(root)) {
      let sub: string = path.substring(root.length)
      if (sub.startsWith('/')) {
        sub = sub.substring(1)
      }
      return sub
    }
    return path
  }

  /** 监听 devices/ 目录变化（系统把其它设备的文件同步下来时会触发） */
  async watchDevices(callback: () => void): Promise<CloudWatchHandle | null> {
    if (!this.available) {
      return null
    }
    const ok: boolean = await this.ensureLayout()
    if (!ok) {
      return null
    }
    try {
      return this.port.watch(cloudDevicesDir(this.cloudBase), callback)
    } catch (e) {
      // 监听不支持（旧系统/权限问题）不算错误：还有 5 分钟兜底同步
      return null
    }
  }

  /* ───────────────────────── v2：目录与 meta ───────────────────────── */

  /** v2 补建目录：acks/ snapshots/（幂等，与 v1 的 devices/presence 一并创建） */
  async ensureLayoutV2(): Promise<boolean> {
    if (!this.available) {
      return false
    }
    try {
      await this.port.mkdir(cloudDevicesDir(this.cloudBase))
      await this.port.mkdir(cloudPresenceDir(this.cloudBase))
      await this.port.mkdir(cloudAcksDir(this.cloudBase))
      await this.port.mkdir(cloudSnapshotsDir(this.cloudBase))
      this.ensured = true
    } catch (e) {
      return false
    }
    // 启动期顺手清一次 presence 冲突副本（与 ensureLayout 共用一次进程内去重，谁先跑谁清）
    await this.purgePresenceJunkAll()
    return this.available
  }

  /** 读 meta.json；不存在/损坏返回 null（调用方用 ensureMeta 自愈） */
  async readMeta(): Promise<CloudMetaV2 | null> {
    if (!this.available) {
      return null
    }
    const path: string = cloudMetaPath(this.cloudBase)
    if (path === '') {
      return null
    }
    let text: string = ''
    try {
      text = await this.port.readFile(path)
    } catch (e) {
      return null
    }
    if (text.trim() === '') {
      return null
    }
    return decodeMeta(text)
  }

  async writeMeta(meta: CloudMetaV2): Promise<boolean> {
    if (!this.available) {
      return false
    }
    const path: string = cloudMetaPath(this.cloudBase)
    if (path === '') {
      return false
    }
    return this.port.writeFileAtomic(path, encodeMeta(meta))
  }

  /** 读 meta；缺失或 schema 不符时按给定 epochTag 新建（域级 epoch 用于实例识别） */
  async ensureMeta(epochTag: string): Promise<CloudMetaV2> {
    const existing: CloudMetaV2 | null = await this.readMeta()
    if (existing !== null && existing.schema === SYNC_SCHEMA_V2) {
      return existing
    }
    const meta: CloudMetaV2 = defaultMeta(epochTag, Date.now())
    await this.writeMeta(meta)
    return meta
  }

  /* ───────────────────────── v2：head ─────────────────────────────── */

  /** 读设备 head.json；不存在/损坏/非 v2 返回 null（调用方按「新对端/自愈」处理） */
  async readHead(deviceId: string): Promise<DeviceHeadV2 | null> {
    if (!this.available) {
      return null
    }
    const path: string = cloudHeadPath(this.cloudBase, deviceId)
    if (path === '') {
      return null
    }
    let st: CloudFileStat
    try {
      st = await this.port.stat(path)
    } catch (e) {
      return null
    }
    if (!st.exists) {
      return null
    }
    const key: string = 'head:' + sanitizeDeviceId(deviceId)
    const cached: HeadCacheEntry | undefined = this.headCache.get(key)
    if (cached !== undefined && cached.mtime === st.mtime && cached.size === st.size) {
      return cached.head
    }
    let text: string = ''
    try {
      text = await this.port.readFile(path)
    } catch (e) {
      return null
    }
    const head: DeviceHeadV2 | null = decodeHead(text)
    if (head === null || head.schema !== SYNC_SCHEMA_V2) {
      return null
    }
    this.headCache.set(key, { mtime: st.mtime, size: st.size, head: head })
    return head
  }

  /** 写 head.json（先段后 head；head 是「可回退指针」，写坏由对端按段自愈） */
  async writeHead(deviceId: string, head: DeviceHeadV2): Promise<boolean> {
    if (!this.available) {
      return false
    }
    const path: string = cloudHeadPath(this.cloudBase, deviceId)
    if (path === '') {
      return false
    }
    const ok: boolean = await this.port.writeFileAtomic(path, encodeHead(head))
    if (ok) {
      this.headCache.delete('head:' + sanitizeDeviceId(deviceId))
    }
    return ok
  }

  /** 读本机 v2 head；没有则建空 head 并落盘（epoch 只前进不回退） */
  async ensureOwnHead(deviceId: string, deviceName: string, epoch: number): Promise<DeviceHeadV2> {
    const own: string = sanitizeDeviceId(deviceId)
    const existing: DeviceHeadV2 | null = await this.readHead(own)
    if (existing !== null) {
      const nextEpoch: number = epoch > existing.epoch ? epoch : existing.epoch
      const nextName: string = deviceName.trim() === '' ? existing.deviceName : deviceName
      const next: DeviceHeadV2 = {
        schema: SYNC_SCHEMA_V2,
        deviceId: own,
        deviceName: nextName,
        platform: existing.platform,
        epoch: nextEpoch,
        maxSeq: existing.maxSeq,
        headHlc: existing.headHlc,
        updatedAt: existing.updatedAt,
        segments: existing.segments,
        snapshot: existing.snapshot,
        purgedBefore: existing.purgedBefore
      }
      if (nextEpoch !== existing.epoch || nextName !== existing.deviceName) {
        await this.writeHead(own, next)
      }
      return next
    }
    const head: DeviceHeadV2 = emptyHead(own, deviceName, epoch > 0 ? epoch : 1)
    head.updatedAt = nowIso()
    await this.writeHead(own, head)
    return head
  }

  /** 读 v2 本机 head（兼容旧调用；没有 v2 head 时返回 null，engine 再退回 v1 readOwnHead） */
  async readOwnHeadV2(deviceId: string): Promise<DeviceHeadV2 | null> {
    return this.readHead(deviceId)
  }

  /* ───────────────────────── v2：段 ───────────────────────────────── */

  /** 读一个段并校验 sha；sha 不符/坏行超过一半 → ok=false（调用方回落快照） */
  async readSegment(deviceId: string, info: SegmentInfo): Promise<SegmentReadResult> {
    const result: SegmentReadResult = { ok: false, ops: [] }
    if (!this.available) {
      return result
    }
    const path: string = cloudSegmentPath(this.cloudBase, deviceId, info.name)
    if (path === '') {
      return result
    }
    let text: string = ''
    try {
      text = await this.port.readFile(path)
    } catch (e) {
      return result
    }
    if (text.trim() === '') {
      return result
    }
    if (info.sha !== '' && sha256Hex(text) !== info.sha) {
      return result
    }
    const lines: string[] = text.split('\n')
    for (let i = 0; i < lines.length; i++) {
      const parsed: OpLineParsed | null = decodeOpLine(lines[i])
      if (parsed !== null) {
        result.ops.push(parsed)
      }
    }
    result.ok = true
    return result
  }

  /**
   * v2 追加本机 op：合并同实体最终态 → 尾巴段追加（读-改-写同一段文件，
   * 段只在追加期间可变；封段后旧段不可变）或新建段 → 写 head。
   * 顺序硬规则：段写成功后才写 head；head 写失败不 ack（op 保持待同步）。
   */
  async appendOpsV2(deviceId: string, deviceName: string, epoch: number, ops: SyncOp[]): Promise<AppendV2Result> {
    const failed: AppendV2Result = { acked: [], maxSeq: 0, head: emptyHead(deviceId, deviceName, epoch) }
    if (!this.available || ops.length === 0) {
      return failed
    }
    const own: string = sanitizeDeviceId(deviceId)
    const head: DeviceHeadV2 = await this.ensureOwnHead(own, deviceName, epoch)

    // 同一批里同实体只保留最终文档（seq 最大的那条），避免 create/delete 双写
    const byKey: Map<string, SyncOp> = new Map<string, SyncOp>()
    const keys: string[] = []
    for (let i = 0; i < ops.length; i++) {
      const op: SyncOp = ops[i]
      const key: string = op.entity + '\u0000' + op.entityId
      const prev: SyncOp | undefined = byKey.get(key)
      if (prev === undefined) {
        keys.push(key)
        byKey.set(key, op)
      } else if (op.seq >= prev.seq) {
        byKey.set(key, op)
      }
    }
    const picked: SyncOp[] = []
    for (let i = 0; i < keys.length; i++) {
      const v: SyncOp | undefined = byKey.get(keys[i])
      if (v !== undefined) {
        picked.push(v)
      }
    }
    picked.sort((a: SyncOp, b: SyncOp): number => a.seq - b.seq)

    const acked: string[] = []
    for (let i = 0; i < ops.length; i++) {
      acked.push(ops[i].opId)
    }

    // 尾段可追加性：段未封（op 数/字节都在预算内）且文件可读
    let canAppend: boolean = false
    let tailInfo: SegmentInfo | null = null
    let tailText: string = ''
    if (head.segments.length > 0) {
      const last: SegmentInfo = head.segments[head.segments.length - 1]
      const count: number = last.to - last.from + 1
      if (count + picked.length <= SEGMENT_MAX_OPS && last.bytes < SEGMENT_MAX_BYTES) {
        const path: string = cloudSegmentPath(this.cloudBase, own, last.name)
        if (path !== '') {
          try {
            tailText = await this.port.readFile(path)
          } catch (e) {
            tailText = ''
          }
        }
        if (tailText.trim() !== '') {
          canAppend = true
          tailInfo = last
        }
      }
    }

    const lines: string[] = []
    let minSeq: number = 0
    let maxSeq: number = head.maxSeq
    let headHlc: string = head.headHlc
    let headEpoch: number = head.epoch > 0 ? head.epoch : 1
    for (let i = 0; i < picked.length; i++) {
      const op: SyncOp = picked[i]
      const opEpoch: number = parseOpId(op.opId).epoch
      const lineEpoch: number = opEpoch > 0 ? opEpoch : headEpoch
      if (opEpoch > headEpoch) {
        headEpoch = opEpoch
      }
      const line: string = encodeOpLine(op.opId, own, lineEpoch, op.seq, op.hlc, op.entity, op.entityId, op.opType, op.payload, op.createdAt)
      lines.push(line)
      if (minSeq === 0 || op.seq < minSeq) {
        minSeq = op.seq
      }
      if (op.seq > maxSeq) {
        maxSeq = op.seq
      }
      if (op.hlc > headHlc) {
        headHlc = op.hlc
      }
    }
    if (lines.length === 0) {
      return { acked: acked, maxSeq: head.maxSeq, head: head }
    }

    let newSegments: SegmentInfo[] = []
    for (let i = 0; i < head.segments.length; i++) {
      newSegments.push(head.segments[i])
    }
    if (canAppend && tailInfo !== null) {
      const body: string = (tailText.endsWith('\n') ? tailText : tailText + '\n') + lines.join('\n') + '\n'
      const path: string = cloudSegmentPath(this.cloudBase, own, tailInfo.name)
      const ok: boolean = await this.port.writeFileAtomic(path, body)
      if (!ok) {
        return failed
      }
      newSegments[newSegments.length - 1] = {
        name: tailInfo.name,
        from: tailInfo.from,
        to: maxSeq,
        bytes: textBytes(body),
        sha: sha256Hex(body)
      }
    } else {
      const from: number = minSeq > 0 ? minSeq : head.maxSeq + 1
      const name: string = segmentName(from, maxSeq)
      const body: string = lines.join('\n') + '\n'
      const path: string = cloudSegmentPath(this.cloudBase, own, name)
      const ok: boolean = await this.port.writeFileAtomic(path, body)
      if (!ok) {
        return failed
      }
      newSegments.push({ name: name, from: from, to: maxSeq, bytes: textBytes(body), sha: sha256Hex(body) })
    }

    const nextHead: DeviceHeadV2 = {
      schema: SYNC_SCHEMA_V2,
      deviceId: own,
      deviceName: deviceName.trim() === '' ? head.deviceName : deviceName,
      platform: head.platform,
      epoch: headEpoch,
      maxSeq: maxSeq,
      headHlc: headHlc,
      updatedAt: nowIso(),
      segments: newSegments,
      snapshot: head.snapshot,
      purgedBefore: head.purgedBefore
    }
    const headOk: boolean = await this.writeHead(own, nextHead)
    if (!headOk) {
      return failed
    }
    return { acked: acked, maxSeq: maxSeq, head: nextHead }
  }

  /**
   * v2 对端设备 id 列表。
   *
   * 为什么不用 `devices/` 的目录枚举：CloudFsPort.listDir 只列「文件」（设备侧
   * fs.listFileSync 不返回子目录名），而 v2 布局把每台设备放进 devices/<id>/ 子目录，
   * 直接列 devices/ 会得到空数组（真机同样如此）。
   * 这里改为从「每台设备都会写的扁平文件」里反推 id：
   *   - acks/<id>.json（每轮 pull 收尾写）
   *   - presence/<id>.json（同步成功写）
   *   - devices/<id>.json（v1 旧数据，兼容识别）
   * 各设备只写自己的文件，仍是单写者；id 集合的并集由读取方自己算。
   */
  async listDeviceIdsV2(): Promise<string[]> {
    const out: string[] = []
    if (!this.available) {
      return out
    }
    const seen: Map<string, boolean> = new Map<string, boolean>()
    const flatDirs: string[] = [cloudAcksDir(this.cloudBase), cloudPresenceDir(this.cloudBase)]
    const legacyDir: string = cloudDevicesDir(this.cloudBase)
    if (legacyDir !== '') {
      flatDirs.push(legacyDir)
    }
    for (let d = 0; d < flatDirs.length; d++) {
      const dir: string = flatDirs[d]
      if (dir === '') {
        continue
      }
      let names: string[] = []
      try {
        names = await this.port.listDir(dir)
      } catch (e) {
        continue
      }
      for (let i = 0; i < names.length; i++) {
        let id: string = cloudDeviceDirId(names[i])
        if (id === '') {
          id = cloudDeviceFileId(names[i])
        }
        if (id !== '' && !seen.has(id)) {
          seen.set(id, true)
          out.push(id)
        }
      }
    }
    out.sort()
    return out
  }

  /* ───────────────────────── v2：ack ──────────────────────────────── */

  async readAckDoc(deviceId: string): Promise<AckDocV2 | null> {
    if (!this.available) {
      return null
    }
    const path: string = cloudAckPath(this.cloudBase, deviceId)
    if (path === '') {
      return null
    }
    let text: string = ''
    try {
      text = await this.port.readFile(path)
    } catch (e) {
      return null
    }
    if (text.trim() === '') {
      return null
    }
    return decodeAck(text)
  }

  /** 写自己的 ack 文档（只写自己：acks/<me>.json） */
  async writeOwnAck(deviceId: string, acks: AckEntry[]): Promise<boolean> {
    if (!this.available) {
      return false
    }
    const own: string = sanitizeDeviceId(deviceId)
    const path: string = cloudAckPath(this.cloudBase, own)
    if (path === '') {
      return false
    }
    const doc: AckDocV2 = { schema: SYNC_SCHEMA_V2, deviceId: own, acks: acks, updatedAt: nowIso() }
    return this.port.writeFileAtomic(path, encodeAck(doc))
  }

  /* ───────────────────────── v2：快照 ─────────────────────────────── */

  /** 列出某设备的快照 seq（降序）；坏文件跳过 */
  async listSnapshotSeqs(deviceId: string): Promise<number[]> {
    const seqs: number[] = []
    if (!this.available) {
      return seqs
    }
    const dir: string = cloudDeviceSnapshotsDir(this.cloudBase, deviceId)
    if (dir === '') {
      return seqs
    }
    let names: string[] = []
    try {
      names = await this.port.listDir(dir)
    } catch (e) {
      return seqs
    }
    for (let i = 0; i < names.length; i++) {
      const seq: number = parseSnapshotManifestSeq(names[i])
      if (seq > 0) {
        seqs.push(seq)
      }
    }
    seqs.sort((a: number, b: number): number => b - a)
    return seqs
  }

  /** 读一个快照（manifest + 所有分片 sha 校验）；任一分片坏 → ok=false（调用方换更旧快照/走段） */
  async readSnapshot(deviceId: string, seq: number): Promise<SnapshotReadResult> {
    const result: SnapshotReadResult = { ok: false, manifest: null, records: [] }
    if (!this.available) {
      return result
    }
    const dir: string = cloudDeviceSnapshotsDir(this.cloudBase, deviceId)
    if (dir === '') {
      return result
    }
    const manifestPath: string = cloudSnapshotPath(this.cloudBase, deviceId, snapshotManifestName(seq))
    let manifestText: string = ''
    try {
      manifestText = await this.port.readFile(manifestPath)
    } catch (e) {
      return result
    }
    const manifest: SnapshotManifest | null = decodeSnapshotManifest(manifestText)
    if (manifest === null || manifest.seq !== seq || manifest.parts.length === 0) {
      return result
    }
    const records: SnapshotRecord[] = []
    for (let i = 0; i < manifest.parts.length; i++) {
      const part: SnapshotPartInfo = manifest.parts[i]
      const path: string = cloudSnapshotPath(this.cloudBase, deviceId, part.name)
      let text: string = ''
      try {
        text = await this.port.readFile(path)
      } catch (e) {
        return result
      }
      if (part.sha !== '' && sha256Hex(text) !== part.sha) {
        return result
      }
      const partRecords: SnapshotRecord[] = decodeSnapshotPart(text)
      if (partRecords.length !== part.docCount) {
        return result
      }
      for (let j = 0; j < partRecords.length; j++) {
        records.push(partRecords[j])
      }
    }
    if (records.length !== manifest.docCount) {
      return result
    }
    result.ok = true
    result.manifest = manifest
    result.records = records
    return result
  }

  /**
   * 写快照：分片 ≤256KB + manifest（sha256/docCount），总量 ≤2MB；先分片后 manifest。
   * 单条记录本身就超分片预算时单独成片（总量上限仍生效）。
   */
  async writeSnapshotV2(deviceId: string, seq: number, records: SnapshotRecord[]): Promise<SnapshotRef | null> {
    if (!this.available || records.length === 0 || seq <= 0) {
      return null
    }
    const own: string = sanitizeDeviceId(deviceId)
    const parts: SnapshotPartInfo[] = []
    let current: SnapshotRecord[] = []
    let totalBytes: number = 0
    const flush = async (): Promise<boolean> => {
      if (current.length === 0) {
        return true
      }
      const text: string = encodeSnapshotPart(current)
      const index: number = parts.length
      const name: string = snapshotPartName(seq, index)
      const path: string = cloudSnapshotPath(this.cloudBase, own, name)
      if (path === '') {
        return false
      }
      const ok: boolean = await this.port.writeFileAtomic(path, text)
      if (!ok) {
        return false
      }
      const info: SnapshotPartInfo = {
        name: name,
        bytes: textBytes(text),
        sha: sha256Hex(text),
        docCount: current.length
      }
      parts.push(info)
      current = []
      return true
    }
    for (let i = 0; i < records.length; i++) {
      const rec: SnapshotRecord = records[i]
      const candidate: SnapshotRecord[] = []
      for (let j = 0; j < current.length; j++) {
        candidate.push(current[j])
      }
      candidate.push(rec)
      const candidateBytes: number = textBytes(encodeSnapshotPart(candidate))
      if (current.length > 0 && candidateBytes > SNAPSHOT_PART_MAX_BYTES) {
        const okFlush: boolean = await flush()
        if (!okFlush) {
          return null
        }
        current = []
      }
      current.push(rec)
      const singleBytes: number = textBytes(encodeSnapshotPart(current))
      totalBytes = totalBytes + singleBytes
      if (totalBytes > SNAPSHOT_MAX_BYTES) {
        return null
      }
    }
    const okLast: boolean = await flush()
    if (!okLast || parts.length === 0) {
      return null
    }
    const manifest: SnapshotManifest = {
      schema: SYNC_SCHEMA_V2,
      deviceId: own,
      seq: seq,
      docCount: records.length,
      createdAt: nowIso(),
      parts: parts
    }
    const manifestPath: string = cloudSnapshotPath(this.cloudBase, own, snapshotManifestName(seq))
    if (manifestPath === '') {
      return null
    }
    const okManifest: boolean = await this.port.writeFileAtomic(manifestPath, encodeSnapshotManifest(manifest))
    if (!okManifest) {
      return null
    }
    const ref: SnapshotRef = { seq: seq, manifest: snapshotManifestName(seq) }
    return ref
  }

  /* ───────────────────────── v2：GC ──────────────────────────────── */

  /** 删除可回收段并更新 head（段.to ≤ minAck 且 ≤ 最新快照 seq） */
  async gcOwnSegments(deviceId: string, minAck: number, snapshotSeq: number): Promise<string[]> {
    const removed: string[] = []
    if (!this.available) {
      return removed
    }
    const own: string = sanitizeDeviceId(deviceId)
    const head: DeviceHeadV2 | null = await this.readHead(own)
    if (head === null) {
      return removed
    }
    const candidates: SegmentInfo[] = gcSegmentCandidates(head.segments, minAck, snapshotSeq)
    if (candidates.length === 0) {
      return removed
    }
    const removedSet: Map<string, boolean> = new Map<string, boolean>()
    let purgedBefore: number = head.purgedBefore
    for (let i = 0; i < candidates.length; i++) {
      const path: string = cloudSegmentPath(this.cloudBase, own, candidates[i].name)
      if (path !== '') {
        try {
          await this.port.remove(path)
        } catch (e) {
          continue
        }
      }
      removedSet.set(candidates[i].name, true)
      removed.push(candidates[i].name)
      if (candidates[i].to > purgedBefore) {
        purgedBefore = candidates[i].to
      }
    }
    if (removed.length === 0) {
      return removed
    }
    const kept: SegmentInfo[] = []
    for (let i = 0; i < head.segments.length; i++) {
      if (!removedSet.has(head.segments[i].name)) {
        kept.push(head.segments[i])
      }
    }
    const next: DeviceHeadV2 = {
      schema: SYNC_SCHEMA_V2,
      deviceId: own,
      deviceName: head.deviceName,
      platform: head.platform,
      epoch: head.epoch,
      maxSeq: head.maxSeq,
      headHlc: head.headHlc,
      updatedAt: nowIso(),
      segments: kept,
      snapshot: head.snapshot,
      purgedBefore: purgedBefore
    }
    await this.writeHead(own, next)
    return removed
  }

  /** 只保留最新 2 代快照，删除更旧的 manifest + part */
  async gcOwnSnapshots(deviceId: string): Promise<number[]> {
    const removed: number[] = []
    const seqs: number[] = await this.listSnapshotSeqs(deviceId)
    const toGc: number[] = snapshotsToGc(seqs, SNAPSHOT_KEEP_GENERATIONS)
    if (toGc.length === 0) {
      return removed
    }
    const dir: string = cloudDeviceSnapshotsDir(this.cloudBase, deviceId)
    if (dir === '') {
      return removed
    }
    for (let i = 0; i < toGc.length; i++) {
      const manifestName: string = snapshotManifestName(toGc[i])
      const prefix: string = manifestName.substring(0, manifestName.length - '.manifest.json'.length) + '.'
      let names: string[] = []
      try {
        names = await this.port.listDir(dir)
      } catch (e) {
        return removed
      }
      for (let j = 0; j < names.length; j++) {
        if (names[j].startsWith(prefix)) {
          try {
            await this.port.remove(dir + '/' + names[j])
          } catch (e) {
            continue
          }
        }
      }
      removed.push(toGc[i])
    }
    return removed
  }

  /** 批量删除文件（诊断/测试用；失败忽略） */
  async removeFiles(paths: string[]): Promise<void> {
    for (let i = 0; i < paths.length; i++) {
      try {
        await this.port.remove(paths[i])
      } catch (e) {
        continue
      }
    }
  }

  /** 供测试/排障：清空内存缓存 */
  clearCache(): void {
    this.cache.clear()
    this.headCache.clear()
  }
}

/** 设备展示名兜底：settings.deviceName 为空时用「手机-<id 后 6 位>」，避免 presence 里显示空名 */
export function displayDeviceName(deviceName: string, deviceId: string): string {
  const name: string = deviceName.trim()
  if (name !== '') {
    return name
  }
  const id: string = sanitizeDeviceId(deviceId)
  if (id === 'unknown') {
    return '手机'
  }
  const tail: string = id.length > 6 ? id.substring(id.length - 6) : id
  return '手机-' + tail
}
