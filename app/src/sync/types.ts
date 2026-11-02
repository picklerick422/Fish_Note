/**
 * 增量同步 v2 · Web 端协议类型与纯函数
 *
 * 契约来源：`_tmp/cloud-sync-design/BRIDGE-v2.md`（逐字节遵守，勿自创线上字段名）。
 * 本文件只放「线上形状 + 错误码分类 + 字段编解码」这类无副作用逻辑：
 * 不 import React / zustand / 浏览器专有 API，便于 `scripts/verify/p2-web-sync.mjs`
 * 在 Node 里直接 import 真模块断言（Node 24 原生 type-stripping）。
 */

/* ---------------- 协议常量 ---------------- */

/** 协议版本：与壳侧对齐，固定 2；不一致时壳返回 E_PROTOCOL */
export const SYNC_PROTOCOL = 2
/** Web→壳 单片 chunk 上限（字符，契约 D8：整包 JSON 字符串的任意字符切片，与单字段大小无关） */
export const PUSH_CHUNK_MAX_CHARS = 6000
/** 壳→Web 单批 push 帧上限（条） */
export const FRAME_PATCH_MAX = 200
/** 壳→Web 单片上限（字符） */
export const FRAME_MAX_CHARS = 64 * 1024
/** 握手完成前壳→Web 帧排队上限，溢出丢最旧并记 journal/diag */
export const FRAME_QUEUE_MAX = 20
/** pull 单批 limit 上限与缺省值 */
export const PULL_LIMIT_MAX = 200
export const PULL_LIMIT_DEFAULT = 100
/** 一次 apply 的 patch 上限（契约 §6：一次 ≤200 条，O(n) 重建 + 一次 setState） */
export const APPLY_BATCH_MAX = 200
/** 单个 pull 循环最多连续拉取批数，防止壳侧 hasMore 永远为真时死循环 */
export const PULL_LOOP_MAX = 50

/** journal 键：刻意不带 sg- 前缀（契约 §6），不参与 DATA_VERSION 清库与云备份 */
export const JOURNAL_KEY = 'fishnote-sync-journal'
/** hydrate staging 键前缀与后缀（契约 §3） */
export const HYDRATE_STAGING_PREFIX = '__fishsync_hyd_'
/** hydrate 完成时间戳键（契约 §3） */
export const HYDRATE_AT_KEY = '__fishsync_hydrated_at'
/** 缺省数据版本（实际值从 localStorage['sg-data-version'] 读取） */
export const DEFAULT_DATA_VERSION = '2'
/** 单次桥调用超时（契约：8s） */
export const BRIDGE_TIMEOUT_MS = 8000

/* ---------------- 基础形状 ---------------- */

/** 实体记录：字段名 → 值（各 store 里的对象形状，按需窄化） */
export type EntityRecord = Record<string, unknown>

/** Web→壳 fields：字段名 → JSON 编码后的字符串（契约 §syncPush） */
export type FieldMap = Record<string, string>

/** 统一信封（契约：所有动作统一返回） */
export interface SyncErrorInfo {
  code: string
  msg: string
}

export interface OkEnvelope<T> {
  ok: true
  data: T
}

export interface ErrEnvelope {
  ok: false
  err?: { code?: string; msg?: string } | null
}

export type Envelope<T> = OkEnvelope<T> | ErrEnvelope

/** push 单条操作（线上形状，字段名不得改） */
export interface PushOp {
  entity: string
  id: string
  fields?: FieldMap
  deleted?: boolean
  /** Web 本地递增修订号，用于壳侧幂等/乱序检测 */
  rev: number
}

/** push 完整载荷：`{"ops":[...]}` 先 JSON.stringify 再按片切 */
export interface PushPayload {
  ops: PushOp[]
}

/** journal 单条：只记字段名，值在恢复时从当前 store 现读（契约 §6） */
export interface JournalOp {
  entity: string
  id: string
  fields: string[]
  deleted: boolean
  rev: number
}

/** journal 落盘格式：`{ <batchId>: JournalOp[] }`（契约原文 `{batchId,[...]}`） */
export type JournalPayload = Record<string, JournalOp[]>

/** journal 读出的一条未完成批次（createJournal.read 返回） */
export interface JournalData {
  batchId: string
  ops: JournalOp[]
}

/** pull 下来的远端 patch（契约 §syncPull） */
export interface SyncPatch {
  seq: number
  entity: string
  id: string
  hlc?: string
  deviceId?: string
  updatedAt?: string
  /** 非 null 表示墓碑（已删除） */
  deletedAt?: string | null
  /** 合并后字段全集（不是 diff），值为 JSON 编码字符串 */
  fields: FieldMap
}

/** syncHello 返回（契约 §syncHello） */
export interface HelloResult {
  deviceId: string
  epoch: number
  protocol: number
  applySeq: number
  pendingOps: number
  lastSyncAt?: number
  peerCount: number
  conflicts: number
  /** true = 壳内 RDB 没有本设备数据 / dataVersion 不一致 / Web 主动 forceHydrate */
  needHydrate: boolean
  cloudAvailable: boolean
  autoSync: boolean
}

/** syncStatus / status 帧（契约 §syncStatus） */
export interface SyncStatus {
  deviceId?: string
  epoch?: number
  protocol?: number
  applySeq?: number
  pendingOps?: number
  lastSyncAt?: number
  peerCount?: number
  conflicts?: number
  cloudAvailable?: boolean
  autoSync?: boolean
  paused?: boolean
  lastError?: string
}

/** 冲突条目（契约 §syncConflicts），双方值均为字段编码标量 */
export interface SyncConflict {
  id: string
  entity: string
  entityId: string
  field: string
  localValue: string
  remoteValue: string
  baseValue?: string | null
  localHlc: string
  remoteHlc: string
  createdAt: number | string
}

/** 冲突裁决选择（契约 §syncResolve） */
export type ConflictChoice = 'local' | 'remote' | 'both'

/** syncDiag 返回（契约 §syncDiag） */
export interface SyncPeerInfo {
  deviceId: string
  deviceName: string
  platform: string
  lastSeenAt: number
  protocol: number
  dataVersion: string
}

export interface SyncDiagError {
  at: number
  code: string
  msg: string
}

export interface SyncDiagnostics {
  segments?: number
  snapshots?: number
  bytesRead?: number
  bytesWritten?: number
  lastDurationMs?: number
  clockSkewMs?: number
  peers?: SyncPeerInfo[]
  errors?: SyncDiagError[]
}

/** 壳→Web 推送帧（按 t 分发；契约 §壳→Web 推送帧） */
export type SyncFrame =
  | { t: 'applyPatches'; patches: SyncPatch[]; seq: number }
  | { t: 'status'; status: SyncStatus }
  | { t: 'conflict'; conflict: SyncConflict }
  | { t: 'hydrate'; batchId: string; i: number; n: number }
  | { t: 'log'; level: string; msg: string }

/** hydrate staging 单条：壳侧落盘的实体快照 */
export interface HydrateEntry {
  entity: string
  id: string
  fields: FieldMap
  /** 墓碑标记（契约 D5：staging 片形状 `{"docs":[{entity,id,fields,deleted}]}`） */
  deleted?: boolean
}

/* ---------------- 错误码分类 ---------------- */

export type ErrorAction = 'retry-soon' | 'retry-later' | 'stop' | 'drop'

export interface ErrorPolicy {
  /** retry-soon = 固定短延迟（E_NOT_READY）；retry-later = 指数退避（E_BUSY / E_INTERNAL） */
  action: ErrorAction
  maxRetries: number
  baseDelayMs: number
  capDelayMs: number
  /** true = 停自动同步（云空间不可用 / 数据版本 / 协议不一致），只保留手动同步 */
  stopAutoSync: boolean
  /** 状态卡横幅文案；null = 不显示 */
  banner: string | null
}

const POLICY_NOT_READY: ErrorPolicy = {
  action: 'retry-soon',
  maxRetries: 5,
  baseDelayMs: 3000,
  capDelayMs: 3000,
  stopAutoSync: false,
  banner: null,
}
const POLICY_BAD_REQUEST: ErrorPolicy = {
  action: 'drop',
  maxRetries: 0,
  baseDelayMs: 0,
  capDelayMs: 0,
  stopAutoSync: false,
  banner: null,
}
const POLICY_BUSY: ErrorPolicy = {
  action: 'retry-later',
  maxRetries: 6,
  baseDelayMs: 200,
  capDelayMs: 1000,
  stopAutoSync: false,
  banner: null,
}
const POLICY_NO_CLOUD: ErrorPolicy = {
  action: 'stop',
  maxRetries: 0,
  baseDelayMs: 0,
  capDelayMs: 0,
  stopAutoSync: true,
  banner: '云空间不可用',
}
const POLICY_DATA_VERSION: ErrorPolicy = {
  action: 'stop',
  maxRetries: 0,
  baseDelayMs: 0,
  capDelayMs: 0,
  stopAutoSync: true,
  banner: '两端版本不一致',
}
const POLICY_PROTOCOL: ErrorPolicy = {
  action: 'stop',
  maxRetries: 0,
  baseDelayMs: 0,
  capDelayMs: 0,
  stopAutoSync: true,
  banner: '两端版本不一致，请升级应用',
}
const POLICY_INTERNAL: ErrorPolicy = {
  action: 'retry-later',
  maxRetries: 3,
  baseDelayMs: 400,
  capDelayMs: 3200,
  stopAutoSync: false,
  banner: null,
}
/** 未列错误码：按壳内部错误处理（保守退避 + 记 diag），绝不因未知错误停同步 */
const POLICY_UNKNOWN: ErrorPolicy = {
  action: 'retry-later',
  maxRetries: 2,
  baseDelayMs: 500,
  capDelayMs: 2000,
  stopAutoSync: false,
  banner: null,
}

/** 错误码 → 处理策略（未知码一律保守重试，避免壳升级出新码即停同步） */
export function classifyError(code: string | null | undefined): ErrorPolicy {
  switch (code) {
    case 'E_NOT_READY':
      return POLICY_NOT_READY
    case 'E_BAD_REQUEST':
      return POLICY_BAD_REQUEST
    case 'E_BUSY':
      return POLICY_BUSY
    case 'E_NO_CLOUD':
      return POLICY_NO_CLOUD
    case 'E_DATA_VERSION':
      return POLICY_DATA_VERSION
    case 'E_PROTOCOL':
      return POLICY_PROTOCOL
    case 'E_INTERNAL':
      return POLICY_INTERNAL
    default:
      return POLICY_UNKNOWN
  }
}

/** 第 attempt 次重试前要等的毫秒数（attempt 从 0 开始）：min(base × 2^attempt, cap) */
export function retryDelayMs(policy: ErrorPolicy, attempt: number): number {
  const raw = policy.baseDelayMs * Math.pow(2, Math.max(0, attempt))
  return Math.min(raw, policy.capDelayMs)
}

/* ---------------- 编解码 / 容错 ---------------- */

export function isRecord(value: unknown): value is EntityRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 字段值 → 线上字符串：JSON 编码（契约：fields 的值 = JSON 编码后的字符串） */
export function encodeFieldValue(value: unknown): string {
  const text = JSON.stringify(value)
  return text === undefined ? 'null' : text
}

/** 线上字符串 → 字段值；非字符串原样返回（兼容壳侧直接给原始值的实现偏差） */
export function decodeFieldValue(raw: unknown): unknown {
  if (typeof raw !== 'string') return raw
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return raw
  }
}

/**
 * 解信封。兼容两种实现：①标准 `{ok,data,err}`；②旧接口直接返回数据对象。
 * 业务动作（syncAck 等）成功时 data 可能缺失，按 undefined 返回。
 */
export function unwrapEnvelope<T>(raw: unknown): { ok: true; data: T } | { ok: false; err: SyncErrorInfo } {
  if (isRecord(raw) && typeof raw.ok === 'boolean') {
    if (raw.ok) return { ok: true, data: raw.data as T }
    const err = isRecord(raw.err) ? raw.err : null
    const code = err && typeof err.code === 'string' ? err.code : 'E_INTERNAL'
    const msg = err && typeof err.msg === 'string' ? err.msg : 'unknown error'
    return { ok: false, err: { code, msg } }
  }
  // 无 ok 字段：视为裸数据（便于旧版壳/测试桩）
  return { ok: true, data: raw as T }
}

/** 解析壳→Web 推送帧；非法/未知 t 返回 null（调用方记 diag 后忽略） */
export function parseFrame(raw: unknown): SyncFrame | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    if (raw.length === 0 || raw.length > FRAME_MAX_CHARS) return null
    try {
      value = JSON.parse(raw) as unknown
    } catch {
      return null
    }
  }
  if (!isRecord(value) || typeof value.t !== 'string') return null
  switch (value.t) {
    case 'applyPatches': {
      const patches = Array.isArray(value.patches) ? (value.patches as SyncPatch[]) : []
      const seq = typeof value.seq === 'number' ? value.seq : 0
      if (patches.length > FRAME_PATCH_MAX) {
        // 壳不应超过 200 条；超限只处理前 200 条并把 seq 交给调用方决定是否 ack
        return { t: 'applyPatches', patches: patches.slice(0, FRAME_PATCH_MAX), seq }
      }
      return { t: 'applyPatches', patches, seq }
    }
    case 'status':
      return { t: 'status', status: isRecord(value.status) ? (value.status as SyncStatus) : {} }
    case 'conflict':
      return isRecord(value.conflict) ? { t: 'conflict', conflict: value.conflict as unknown as SyncConflict } : null
    case 'hydrate': {
      const batchId = typeof value.batchId === 'string' ? value.batchId : ''
      const i = typeof value.i === 'number' ? value.i : Number.NaN
      const n = typeof value.n === 'number' ? value.n : Number.NaN
      if (!batchId || !Number.isFinite(i) || !Number.isFinite(n) || n <= 0 || i < 0) return null
      return { t: 'hydrate', batchId, i, n }
    }
    case 'log':
      return {
        t: 'log',
        level: typeof value.level === 'string' ? value.level : 'info',
        msg: typeof value.msg === 'string' ? value.msg : '',
      }
    default:
      return null
  }
}

/** hydrate staging 键（契约 §3）：`__fishsync_hyd_<batchId>_<i>` */
export function hydrateStagingKey(batchId: string, index: number): string {
  return `${HYDRATE_STAGING_PREFIX}${batchId}_${index}`
}

/**
 * 解析壳侧写入的 hydrate staging 分片。
 *
 * 契约 §3 只规定「每片 ≤32KB 的 JSON」，没有规定片内形状，这里做最大兼容：
 * ① `[{entity,id,fields}]`（推荐形状）；② `[{entity,id,record}]` / `{data}`；
 * ③ `{entries:[...]}` / `{items:[...]}` / `{data:[...]}`；
 * ④ `{ [entity]: [record...] }`（按实体分组）。
 * fields 值既接受 JSON 编码字符串（线上形状），也接受原始值。
 */
export function parseHydrateChunk(raw: unknown): HydrateEntry[] | null {
  let value: unknown = raw
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw) as unknown
    } catch {
      return null
    }
  }
  if (Array.isArray(value)) return value.map(normalizeHydrateEntry).filter((e): e is HydrateEntry => e !== null)
  if (!isRecord(value)) return null
  // 契约 D5 的正式形状是 {"docs":[...]}；entries/items/data 为宽松兼容（壳只发 docs）
  for (const key of ['docs', 'entries', 'items', 'data']) {
    const list = value[key]
    if (Array.isArray(list)) {
      return list.map(normalizeHydrateEntry).filter((e): e is HydrateEntry => e !== null)
    }
  }
  // 按实体分组的形状：{ note: [...], notebook: [...] }
  const out: HydrateEntry[] = []
  for (const [entity, list] of Object.entries(value)) {
    if (!Array.isArray(list)) continue
    for (const item of list) {
      if (!isRecord(item)) continue
      const body: EntityRecord = isRecord(item.fields)
        ? item.fields
        : isRecord(item.record)
          ? item.record
          : isRecord(item.data)
            ? item.data
            : item
      out.push({ entity, id: inferEntryId(item), fields: normalizeFields(body), deleted: item.deleted === true })
    }
  }
  return out.length > 0 ? out : null
}

function inferEntryId(item: EntityRecord): string {
  if (typeof item.id === 'string') return item.id
  // ielts_topic 无 id：用与 registry 一致的派生规则
  if (typeof item.createdAt === 'string' && typeof item.type === 'string') {
    return `t:${item.createdAt}:${item.type}`
  }
  return ''
}

function normalizeHydrateEntry(item: unknown): HydrateEntry | null {
  if (!isRecord(item)) return null
  const entity = typeof item.entity === 'string' ? item.entity : ''
  if (!entity) return null
  const id = typeof item.id === 'string' && item.id ? item.id : inferEntryId(item)
  const body = isRecord(item.fields) ? item.fields : isRecord(item.record) ? item.record : isRecord(item.data) ? item.data : item
  return { entity, id, fields: normalizeFields(body), deleted: item.deleted === true }
}

/** hydrate 快照里的字段值可能是编码字符串也可能是原始值：统一成编码字符串 */
function normalizeFields(body: EntityRecord): FieldMap {
  const out: FieldMap = {}
  for (const [field, value] of Object.entries(body)) {
    out[field] = typeof value === 'string' ? encodeFieldValue(safeDecode(value)) : encodeFieldValue(value)
  }
  return out
}

/** 字符串既可能是「JSON 编码值」也可能是原始字符串：能 parse 出标量就按编码值处理 */
function safeDecode(text: string): unknown {
  const trimmed = text.trim()
  const looksEncoded =
    trimmed.startsWith('"') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[') ||
    trimmed === 'true' ||
    trimmed === 'false' ||
    trimmed === 'null' ||
    /^-?\d/.test(trimmed)
  if (!looksEncoded) return text
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}
