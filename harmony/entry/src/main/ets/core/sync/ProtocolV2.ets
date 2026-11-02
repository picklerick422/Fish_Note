// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/ProtocolV2.ets @ sha256:3bf5cd9228befd4c5c84fb1262b8b8a8b08b8fa1f106a57b734dfcca72f7f8bd
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * ProtocolV2.ets —— 云目录 v2 的纯逻辑协议层（零 @kit / 零 IO）
 *
 * 依据 DESIGN-v2 §5：云目录布局 v2、段/head/meta/ack/快照的形状与读写规则。
 * 本文件只做「命名 + 编解码 + 水位判断 + GC 判定」，不碰文件系统；
 * 文件 IO 在 cloud/CloudFileStore.ets，两者都保持纯逻辑（CloudFsPort 端口注入），
 * 因此都能被 Node 测试直接跑。
 *
 * 不变量（与设计一致）：
 * - 段文件一旦封存不可变（append 只写 tail 段，超限后新建段）；
 * - head.json 是唯一「必读」文件（≤2KB），记录段清单/快照引用/epoch/maxSeq；
 * - 每台设备只写自己目录下的 head/段/快照 + 自己的 ack + presence；
 * - 墓碑/删除记录保留 90 天（由上层 GC 使用 TOMBSTONE_RETENTION_MS）。
 */
import { utf8Length } from './Sha256'

/* ── 常量 ─────────────────────────────────────────────────────────────── */

/** 云目录布局 schema（v1=1 扁平设备文件；v2=2 段+head 目录树） */
export const SYNC_SCHEMA_V2: number = 2
/** 段封存阈值：任一达到即封段（DESIGN-v2 §5.6） */
export const SEGMENT_MAX_BYTES: number = 256 * 1024
export const SEGMENT_MAX_OPS: number = 500
/** 单次 pull 返回的 op 上限（引擎分页） */
export const PULL_MAX_OPS: number = 200
/** 快照上限与分片上限（DESIGN-v2 §5.6） */
export const SNAPSHOT_MAX_BYTES: number = 2 * 1024 * 1024
export const SNAPSHOT_PART_MAX_BYTES: number = 256 * 1024
/** 快照生成条件：超过 24h 或累计 >2000 op */
export const SNAPSHOT_MAX_AGE_MS: number = 24 * 60 * 60 * 1000
export const SNAPSHOT_MIN_OPS: number = 2000
/** 每台设备保留最新 2 代快照 */
export const SNAPSHOT_KEEP_GENERATIONS: number = 2
/** 墓碑保留期（软删/彻底删除的墓碑记录都要保留这么久，防长期离线设备复活） */
export const TOMBSTONE_RETENTION_MS: number = 90 * 24 * 60 * 60 * 1000
/** presence 声明协议版本 / 平台 */
export const PROTOCOL_VERSION: number = 2
export const PLATFORM_PHONE: string = 'phone'
/** 手机端业务数据版本（与 core/db/Migrations.DB_VERSION 对齐；不一致即暂停合并） */
export const DATA_VERSION_PHONE: number = 3
/** 活跃对端窗口：14 天内有 presence 才计入 minAck（DESIGN-v2 §5.6） */
export const ACTIVE_PEER_WINDOW_MS: number = 14 * 24 * 60 * 60 * 1000

/* ── 形状 ─────────────────────────────────────────────────────────────── */

/** 段清单项（head.json.segments[]） */
export interface SegmentInfo {
  name: string
  from: number
  to: number
  bytes: number
  sha: string
}

/** 快照引用（head.json.snapshot） */
export interface SnapshotRef {
  seq: number
  manifest: string
}

/** 设备目录索引 head.json（≤2KB） */
export interface DeviceHeadV2 {
  schema: number
  deviceId: string
  deviceName: string
  platform: string
  epoch: number
  maxSeq: number
  headHlc: string
  updatedAt: string
  segments: SegmentInfo[]
  snapshot: SnapshotRef | null
  purgedBefore: number
}

/** 域级元信息 meta.json */
export interface CloudMetaV2 {
  schema: number
  epoch: string
  createdAt: number
  dataVersion: number
  entityRegistryVersion: number
  updatedAt: string
}

/** 每台设备对其他设备的水位（GC 依据） */
export interface AckEntry {
  deviceId: string
  epoch: number
  seq: number
}

export interface AckDocV2 {
  schema: number
  deviceId: string
  acks: AckEntry[]
  updatedAt: string
}

/** 快照分片清单项 */
export interface SnapshotPartInfo {
  name: string
  bytes: number
  sha: string
  docCount: number
}

/** 快照 manifest */
export interface SnapshotManifest {
  schema: number
  deviceId: string
  seq: number
  docCount: number
  createdAt: string
  parts: SnapshotPartInfo[]
}

/** 段文件名解析结果 */
export interface SegmentRange {
  from: number
  to: number
}

/** op 行（JSONL 单行）的解析结果：payload 统一还原成「文档 JSON 字符串」 */
export interface OpLineParsed {
  opId: string
  deviceId: string
  epoch: number
  seq: number
  hlc: string
  entity: string
  entityId: string
  opType: string
  payloadJson: string
  createdAt: string
}

/* ── 命名 ─────────────────────────────────────────────────────────────── */

function pad8(n: number): string {
  let s: string = Math.floor(n < 0 ? 0 : n).toString()
  while (s.length < 8) {
    s = '0' + s
  }
  return s
}

/** 段文件名：ops-00000001-00000120.jsonl（from/to 为闭区间 seq） */
export function segmentName(from: number, to: number): string {
  return 'ops-' + pad8(from) + '-' + pad8(to) + '.jsonl'
}

/** 段文件名反解；非本格式返回 null（.tmp/.bad/其它文件一律不认） */
export function parseSegmentName(name: string): SegmentRange | null {
  if (!name.startsWith('ops-') || !name.endsWith('.jsonl')) {
    return null
  }
  const stem: string = name.substring(4, name.length - '.jsonl'.length)
  if (stem.length !== 17 || stem.charAt(8) !== '-') {
    return null
  }
  for (let i = 0; i < stem.length; i++) {
    if (i === 8) {
      continue
    }
    const ch: string = stem.charAt(i)
    if (ch < '0' || ch > '9') {
      return null
    }
  }
  const from: number = Number.parseInt(stem.substring(0, 8), 10)
  const to: number = Number.parseInt(stem.substring(9, 17), 10)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from < 1 || to < from) {
    return null
  }
  const range: SegmentRange = { from: from, to: to }
  return range
}

/** 快照 manifest 文件名：<seq>.manifest.json（seq 定长 12 位，字典序=时间序） */
export function snapshotManifestName(seq: number): string {
  let s: string = Math.floor(seq < 0 ? 0 : seq).toString()
  while (s.length < 12) {
    s = '0' + s
  }
  return s + '.manifest.json'
}

/** 快照分片文件名：<seq>.part-000.json */
export function snapshotPartName(seq: number, index: number): string {
  let s: string = Math.floor(seq < 0 ? 0 : seq).toString()
  while (s.length < 12) {
    s = '0' + s
  }
  let idx: string = Math.floor(index < 0 ? 0 : index).toString()
  while (idx.length < 3) {
    idx = '0' + idx
  }
  return s + '.part-' + idx + '.json'
}

/** manifest 文件名反解出 seq；非本格式返回 0 */
export function parseSnapshotManifestSeq(name: string): number {
  if (!name.endsWith('.manifest.json')) {
    return 0
  }
  const stem: string = name.substring(0, name.length - '.manifest.json'.length)
  if (stem.length !== 12) {
    return 0
  }
  const seq: number = Number.parseInt(stem, 10)
  if (!Number.isFinite(seq) || seq < 0) {
    return 0
  }
  return seq
}

/** manifest 里记录的相对路径（相对 fishnote/ 根） */
export function snapshotManifestRelPath(deviceId: string, seq: number): string {
  return 'snapshots/' + deviceId + '/' + snapshotManifestName(seq)
}

/* ── head.json ────────────────────────────────────────────────────────── */

/** 新建空 head（设备目录首次出现时） */
export function emptyHead(deviceId: string, deviceName: string, epoch: number): DeviceHeadV2 {
  const head: DeviceHeadV2 = {
    schema: SYNC_SCHEMA_V2,
    deviceId: deviceId,
    deviceName: deviceName,
    platform: PLATFORM_PHONE,
    epoch: epoch,
    maxSeq: 0,
    headHlc: '',
    updatedAt: '',
    segments: [],
    snapshot: null,
    purgedBefore: 0
  }
  return head
}

export function encodeHead(head: DeviceHeadV2): string {
  return JSON.stringify(head)
}

/** 宽松解析 head：坏 JSON/结构不符返回 null（上层按「无 head」自愈重建） */
export function decodeHead(text: string): DeviceHeadV2 | null {
  if (text.trim() === '') {
    return null
  }
  let raw: DeviceHeadV2
  try {
    raw = JSON.parse(text) as DeviceHeadV2
  } catch (e) {
    return null
  }
  if (raw === null || raw === undefined) {
    return null
  }
  const head: DeviceHeadV2 = {
    schema: safeInt(raw.schema, 0),
    deviceId: raw.deviceId === undefined ? '' : raw.deviceId,
    deviceName: raw.deviceName === undefined ? '' : raw.deviceName,
    platform: raw.platform === undefined ? '' : raw.platform,
    epoch: safeInt(raw.epoch, 0),
    maxSeq: safeInt(raw.maxSeq, 0),
    headHlc: raw.headHlc === undefined ? '' : raw.headHlc,
    updatedAt: raw.updatedAt === undefined ? '' : raw.updatedAt,
    segments: [],
    snapshot: null,
    purgedBefore: safeInt(raw.purgedBefore, 0)
  }
  if (Array.isArray(raw.segments)) {
    for (let i = 0; i < raw.segments.length; i++) {
      const item: SegmentInfo = raw.segments[i]
      if (item === undefined || item === null) {
        continue
      }
      const seg: SegmentInfo = {
        name: item.name === undefined ? '' : item.name,
        from: safeInt(item.from, 0),
        to: safeInt(item.to, 0),
        bytes: safeInt(item.bytes, 0),
        sha: item.sha === undefined ? '' : item.sha
      }
      if (seg.name !== '' && seg.to >= seg.from && parseSegmentName(seg.name) !== null) {
        head.segments.push(seg)
      }
    }
  }
  if (raw.snapshot !== undefined && raw.snapshot !== null) {
    const snap: SnapshotRef = {
      seq: safeInt(raw.snapshot.seq, 0),
      manifest: raw.snapshot.manifest === undefined ? '' : raw.snapshot.manifest
    }
    if (snap.seq > 0) {
      head.snapshot = snap
    }
  }
  head.segments.sort((a: SegmentInfo, b: SegmentInfo): number => a.from - b.from)
  return head
}

/* ── meta.json ────────────────────────────────────────────────────────── */

export function defaultMeta(epochTag: string, now: number): CloudMetaV2 {
  const meta: CloudMetaV2 = {
    schema: SYNC_SCHEMA_V2,
    epoch: epochTag,
    createdAt: now,
    dataVersion: DATA_VERSION_PHONE,
    entityRegistryVersion: 1,
    updatedAt: new Date(now).toISOString()
  }
  return meta
}

export function encodeMeta(meta: CloudMetaV2): string {
  return JSON.stringify(meta)
}

export function decodeMeta(text: string): CloudMetaV2 | null {
  if (text.trim() === '') {
    return null
  }
  let raw: CloudMetaV2
  try {
    raw = JSON.parse(text) as CloudMetaV2
  } catch (e) {
    return null
  }
  if (raw === null || raw === undefined) {
    return null
  }
  const meta: CloudMetaV2 = {
    schema: safeInt(raw.schema, 0),
    epoch: raw.epoch === undefined ? '' : raw.epoch,
    createdAt: safeInt(raw.createdAt, 0),
    dataVersion: safeInt(raw.dataVersion, 0),
    entityRegistryVersion: safeInt(raw.entityRegistryVersion, 0),
    updatedAt: raw.updatedAt === undefined ? '' : raw.updatedAt
  }
  return meta
}

/* ── ack ──────────────────────────────────────────────────────────────── */

export function encodeAck(doc: AckDocV2): string {
  return JSON.stringify(doc)
}

export function decodeAck(text: string): AckDocV2 | null {
  if (text.trim() === '') {
    return null
  }
  let raw: AckDocV2
  try {
    raw = JSON.parse(text) as AckDocV2
  } catch (e) {
    return null
  }
  if (raw === null || raw === undefined) {
    return null
  }
  const doc: AckDocV2 = {
    schema: safeInt(raw.schema, 0),
    deviceId: raw.deviceId === undefined ? '' : raw.deviceId,
    acks: [],
    updatedAt: raw.updatedAt === undefined ? '' : raw.updatedAt
  }
  if (Array.isArray(raw.acks)) {
    for (let i = 0; i < raw.acks.length; i++) {
      const item: AckEntry = raw.acks[i]
      if (item === undefined || item === null || item.deviceId === undefined || item.deviceId === '') {
        continue
      }
      const entry: AckEntry = {
        deviceId: item.deviceId,
        epoch: safeInt(item.epoch, 0),
        seq: safeInt(item.seq, 0)
      }
      doc.acks.push(entry)
    }
  }
  return doc
}

/* ── op 行（JSONL） ───────────────────────────────────────────────────── */

/**
 * 序列化一条 op 行。payloadJson 必须是「文档 JSON 字符串」（wire SyncDocV2 的 JSON），
 * 这里直接内联成对象，避免二次转义（v1 的 payload 是字符串，读方做了兼容）。
 */
export function encodeOpLine(
  opId: string,
  deviceId: string,
  epoch: number,
  seq: number,
  hlc: string,
  entity: string,
  entityId: string,
  opType: string,
  payloadJson: string,
  createdAt: string
): string {
  const payload: string = payloadJson === '' ? 'null' : payloadJson
  return '{"opId":' + JSON.stringify(opId) +
    ',"deviceId":' + JSON.stringify(deviceId) +
    ',"epoch":' + Math.floor(epoch).toString() +
    ',"seq":' + Math.floor(seq).toString() +
    ',"hlc":' + JSON.stringify(hlc) +
    ',"entity":' + JSON.stringify(entity) +
    ',"entityId":' + JSON.stringify(entityId) +
    ',"opType":' + JSON.stringify(opType) +
    ',"payload":' + payload +
    ',"createdAt":' + JSON.stringify(createdAt) + '}'
}

/** 解析一条 op 行；坏行/缺关键字段返回 null（调用方跳过并计入告警） */
export function decodeOpLine(line: string): OpLineParsed | null {
  const text: string = line.trim()
  if (text === '') {
    return null
  }
  let rec: Record<string, Object>
  try {
    rec = JSON.parse(text) as Record<string, Object>
  } catch (e) {
    return null
  }
  if (rec === null || rec === undefined) {
    return null
  }
  const opId: string = strOf(rec, 'opId')
  const entity: string = strOf(rec, 'entity')
  const entityId: string = strOf(rec, 'entityId')
  const hlc: string = strOf(rec, 'hlc')
  if (opId === '' || entity === '' || entityId === '' || hlc === '') {
    return null
  }
  const payloadObj: Object | undefined = rec['payload']
  let payloadJson: string = ''
  if (payloadObj !== undefined && payloadObj !== null) {
    if (typeof payloadObj === 'string') {
      payloadJson = payloadObj as string
    } else {
      payloadJson = JSON.stringify(payloadObj)
    }
  }
  const parsed: OpLineParsed = {
    opId: opId,
    deviceId: strOf(rec, 'deviceId'),
    epoch: numOf(rec, 'epoch'),
    seq: numOf(rec, 'seq'),
    hlc: hlc,
    entity: entity,
    entityId: entityId,
    opType: strOf(rec, 'opType'),
    payloadJson: payloadJson,
    createdAt: strOf(rec, 'createdAt')
  }
  return parsed
}

/* ── 快照 ─────────────────────────────────────────────────────────────── */

export interface SnapshotRecord {
  entity: string
  id: string
  json: string
}

export function encodeSnapshotManifest(m: SnapshotManifest): string {
  return JSON.stringify(m)
}

export function decodeSnapshotManifest(text: string): SnapshotManifest | null {
  if (text.trim() === '') {
    return null
  }
  let raw: SnapshotManifest
  try {
    raw = JSON.parse(text) as SnapshotManifest
  } catch (e) {
    return null
  }
  if (raw === null || raw === undefined) {
    return null
  }
  const m: SnapshotManifest = {
    schema: safeInt(raw.schema, 0),
    deviceId: raw.deviceId === undefined ? '' : raw.deviceId,
    seq: safeInt(raw.seq, 0),
    docCount: safeInt(raw.docCount, 0),
    createdAt: raw.createdAt === undefined ? '' : raw.createdAt,
    parts: []
  }
  if (Array.isArray(raw.parts)) {
    for (let i = 0; i < raw.parts.length; i++) {
      const item: SnapshotPartInfo = raw.parts[i]
      if (item === undefined || item === null) {
        continue
      }
      const part: SnapshotPartInfo = {
        name: item.name === undefined ? '' : item.name,
        bytes: safeInt(item.bytes, 0),
        sha: item.sha === undefined ? '' : item.sha,
        docCount: safeInt(item.docCount, 0)
      }
      if (part.name !== '') {
        m.parts.push(part)
      }
    }
  }
  return m
}

/** 一个快照分片的 JSON 数组；单条超限由上层决定截断策略（这里只做序列化） */
export function encodeSnapshotPart(records: SnapshotRecord[]): string {
  return JSON.stringify(records)
}

export function decodeSnapshotPart(text: string): SnapshotRecord[] {
  const out: SnapshotRecord[] = []
  if (text.trim() === '') {
    return out
  }
  let raw: SnapshotRecord[]
  try {
    raw = JSON.parse(text) as SnapshotRecord[]
  } catch (e) {
    return out
  }
  if (!Array.isArray(raw)) {
    return out
  }
  for (let i = 0; i < raw.length; i++) {
    const item: SnapshotRecord = raw[i]
    if (item === undefined || item === null) {
      continue
    }
    const entity: string = item.entity === undefined ? '' : item.entity
    const id: string = item.id === undefined ? '' : item.id
    const json: string = item.json === undefined ? '' : item.json
    if (entity === '' || id === '' || json === '') {
      continue
    }
    const rec: SnapshotRecord = { entity: entity, id: id, json: json }
    out.push(rec)
  }
  return out
}

/* ── 水位 / 缺口 / GC 判定 ────────────────────────────────────────────── */

/** head 是否与缓存一致（maxSeq+updatedAt+epoch 相同则整台设备可跳过） */
export function headUnchanged(prev: DeviceHeadV2 | null, next: DeviceHeadV2): boolean {
  if (prev === null) {
    return false
  }
  return prev.maxSeq === next.maxSeq && prev.updatedAt === next.updatedAt && prev.epoch === next.epoch
}

/** 段清单是否完整覆盖 [from,to]（无缺口、无错位） */
export function segmentsCover(segments: SegmentInfo[], from: number, to: number): boolean {
  if (to < from) {
    return true
  }
  let cur: number = from
  for (let i = 0; i < segments.length; i++) {
    const seg: SegmentInfo = segments[i]
    if (seg.to < cur) {
      continue
    }
    if (seg.from > cur) {
      return false
    }
    if (seg.from <= cur && seg.to >= cur) {
      cur = seg.to + 1
      if (cur > to) {
        return true
      }
    }
  }
  return cur > to
}

/** 取覆盖 [from,to] 的段（调用方先用 segmentsCover 判断） */
export function segmentsForGap(segments: SegmentInfo[], from: number, to: number): SegmentInfo[] {
  const out: SegmentInfo[] = []
  if (to < from) {
    return out
  }
  for (let i = 0; i < segments.length; i++) {
    const seg: SegmentInfo = segments[i]
    if (seg.to < from || seg.from > to) {
      continue
    }
    out.push(seg)
  }
  out.sort((a: SegmentInfo, b: SegmentInfo): number => a.from - b.from)
  return out
}

/** 是否需要封段（写满 256KB 或 500 op） */
export function shouldSealSegment(bytes: number, count: number): boolean {
  return bytes >= SEGMENT_MAX_BYTES || count >= SEGMENT_MAX_OPS
}

/** 是否该生成新快照（无快照 / 超 24h / 距上次 >2000 op） */
export function snapshotDue(
  hasSnapshot: boolean,
  lastSnapshotAtMs: number,
  lastSnapshotSeq: number,
  maxSeq: number,
  nowMs: number
): boolean {
  if (!hasSnapshot) {
    return maxSeq > 0
  }
  if (lastSnapshotAtMs > 0 && nowMs - lastSnapshotAtMs > SNAPSHOT_MAX_AGE_MS) {
    return true
  }
  return maxSeq - lastSnapshotSeq >= SNAPSHOT_MIN_OPS
}

/** minAck：各活跃对端对本设备水位的最小值；无 ack 返回 0（0 = 不允许 GC） */
export function minAckSeq(acks: AckEntry[]): number {
  let min: number = 0
  for (let i = 0; i < acks.length; i++) {
    const seq: number = acks[i].seq
    if (seq <= 0) {
      return 0
    }
    if (min === 0 || seq < min) {
      min = seq
    }
  }
  return min
}

/**
 * 可回收的段：段.to ≤ minAck 且段.to ≤ 本机最新快照.seq。
 * tail 段（最后一封段）不删：可能还在追加写（调用方保证 tail 不入 head.segments 的已封列表，
 * 这里只做纯判定，不区分 tail）。
 */
export function gcSegmentCandidates(
  segments: SegmentInfo[],
  minAck: number,
  snapshotSeq: number
): SegmentInfo[] {
  const out: SegmentInfo[] = []
  if (minAck <= 0 || snapshotSeq <= 0) {
    return out
  }
  const cutoff: number = minAck < snapshotSeq ? minAck : snapshotSeq
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].to <= cutoff) {
      out.push(segments[i])
    }
  }
  return out
}

/** 快照保留：按 seq 降序保留 keep 代，返回应删除的 seq */
export function snapshotsToGc(seqs: number[], keep: number): number[] {
  const sorted: number[] = seqs.slice()
  sorted.sort((a: number, b: number): number => b - a)
  const out: number[] = []
  for (let i = keep; i < sorted.length; i++) {
    out.push(sorted[i])
  }
  return out
}

/** 游标 epoch 与 head epoch 不同 → 视为「新对端」，水位重置并从快照重建 */
export function cursorNeedsReset(cursorEpoch: number, headEpoch: number): boolean {
  return cursorEpoch !== headEpoch
}

/* ── 小工具 ───────────────────────────────────────────────────────────── */

function safeInt(v: number | undefined, fallback: number): number {
  if (v === undefined || !Number.isFinite(v)) {
    return fallback
  }
  return Math.floor(v)
}

function strOf(rec: Record<string, Object>, key: string): string {
  const v: Object | undefined = rec[key]
  if (v === undefined || v === null) {
    return ''
  }
  if (typeof v === 'string') {
    return v as string
  }
  return ''
}

function numOf(rec: Record<string, Object>, key: string): number {
  const v: Object | undefined = rec[key]
  if (v === undefined || v === null) {
    return 0
  }
  if (typeof v === 'number') {
    return Math.floor(v as number)
  }
  return 0
}

/** 文本 UTF-8 字节数（段体积预算；导出便于测试与上层复用） */
export function textBytes(text: string): number {
  return utf8Length(text)
}
