/**
 * ShellSyncTypes.ets —— 壳内同步守护的线格式与常量（纯逻辑，无 @kit 依赖，Node 可静态校验）
 *
 * 契约真源：`_tmp/cloud-sync-design/BRIDGE-v2.md`。本文件与 Web 侧 `app/src/sync/*` 必须逐字节一致；
 * 改这里就要同步改 Web 侧，反之亦然。
 *
 * 分层（DESIGN-v2 §4.4）：
 * - sync/ShellSyncTypes、ShellSyncPorts、ShellSyncCodec、WebOpWriter、WebBridge、SyncDaemon、SyncDiag、
 *   ShellFramePusher 只做纯逻辑，禁止 import `@kit.*`（Node 侧可静态校验）；
 * - sync/adapters/* 独占系统 API（RDB / 云目录文件系统）。
 */

/** 协议版本：v2 固定 2，不一致按 E_PROTOCOL 处理 */
export const SHELL_SYNC_PROTOCOL: number = 2

/** Web dataVersion 的期望值（与 app/src/migrate.ts 的 sg-data-version 同口径） */
export const SHELL_SYNC_DATA_VERSION: string = '2'
/** Web 侧契约主版本（D1：webVersion 固定 1；壳只比较主版本） */
export const SHELL_WEB_VERSION: number = 1

/* ─────────────────────────── 动作名（Web → 壳） ─────────────────────────── */

export const SHELL_ACTION_HELLO: string = 'syncHello'
export const SHELL_ACTION_PUSH: string = 'syncPush'
export const SHELL_ACTION_PULL: string = 'syncPull'
export const SHELL_ACTION_ACK: string = 'syncAck'
export const SHELL_ACTION_STATUS: string = 'syncStatus'
export const SHELL_ACTION_DIAG: string = 'syncDiag'
export const SHELL_ACTION_NOW: string = 'syncNow'
export const SHELL_ACTION_SET_CONFIG: string = 'syncSetConfig'
export const SHELL_ACTION_CONFLICTS: string = 'syncConflicts'
export const SHELL_ACTION_RESOLVE: string = 'syncResolve'
export const SHELL_ACTION_HYDRATE_STEP: string = 'syncHydrateStep'

/** 全部动作名（WebBridge 注册表 + 校验脚本据此断言覆盖度） */
export const SHELL_ACTIONS: string[] = [
  SHELL_ACTION_HELLO,
  SHELL_ACTION_PUSH,
  SHELL_ACTION_PULL,
  SHELL_ACTION_ACK,
  SHELL_ACTION_STATUS,
  SHELL_ACTION_DIAG,
  SHELL_ACTION_NOW,
  SHELL_ACTION_SET_CONFIG,
  SHELL_ACTION_CONFLICTS,
  SHELL_ACTION_RESOLVE,
  SHELL_ACTION_HYDRATE_STEP
]

/* ─────────────────────────── 错误码（信封 err.code） ─────────────────────────── */

export const SHELL_E_NOT_READY: string = 'E_NOT_READY'
export const SHELL_E_BAD_REQUEST: string = 'E_BAD_REQUEST'
export const SHELL_E_BUSY: string = 'E_BUSY'
export const SHELL_E_NO_CLOUD: string = 'E_NO_CLOUD'
export const SHELL_E_DATA_VERSION: string = 'E_DATA_VERSION'
export const SHELL_E_PROTOCOL: string = 'E_PROTOCOL'
export const SHELL_E_INTERNAL: string = 'E_INTERNAL'

export const SHELL_ERROR_CODES: string[] = [
  SHELL_E_NOT_READY,
  SHELL_E_BAD_REQUEST,
  SHELL_E_BUSY,
  SHELL_E_NO_CLOUD,
  SHELL_E_DATA_VERSION,
  SHELL_E_PROTOCOL,
  SHELL_E_INTERNAL
]

/* ─────────────────────────── 上限 / 超时（BRIDGE §0、§2） ─────────────────────────── */

/** Web → 壳单片 chunk 上限（字符数，percent 编码最坏 ×9） */
export const SHELL_MAX_PUSH_CHUNK_CHARS: number = 6000
/** 壳 → Web 单片帧上限（字节，含 JSON 引号转义后） */
export const SHELL_MAX_FRAME_BYTES: number = 65536
/** hydrate staging 单片刻度（字节） */
export const SHELL_MAX_HYDRATE_CHUNK_BYTES: number = 32768
/** syncPull limit 上限 / 缺省 */
export const SHELL_MAX_PULL_LIMIT: number = 200
export const SHELL_DEFAULT_PULL_LIMIT: number = 100
/** push 批次幂等窗口：同 batchId 重复提交返回首次结果 */
export const SHELL_PUSH_IDEMPOTENT_WINDOW: number = 32
/** 单批 push 最多 op 数（DESIGN-v2 §7.4：≤32 条/批） */
export const SHELL_MAX_OPS_PER_BATCH: number = 32
/** Web 编辑防抖：收到最后一条 push 后多久触发云同步 */
export const SHELL_PUSH_DEBOUNCE_MS: number = 1000
/** 握手后等待 Web 先 push journal 再开始 hydrate 的宽限（期间来 push 会顺延） */
export const SHELL_HYDRATE_GRACE_MS: number = 1200
/** hydrate 等待首轮云同步完成的上限 */
export const SHELL_HYDRATE_WAIT_SYNC_MS: number = 8000
/** hydrate 空闲超时：Web 侧 reload/崩溃导致 hydrate 中断时，壳侧看门狗到此时间后放弃本轮（防永久 E_BUSY 卡死） */
export const SHELL_HYDRATE_IDLE_TIMEOUT_MS: number = 60000
/** hydrate staging 键前缀（不带 sg-，不会被 localStorage 快照采集） */
export const SHELL_HYDRATE_STAGE_PREFIX: string = '__fishsync_hyd_'
/** hydrate 最大重来次数（Web 侧 syncHello {forceHydrate:true}） */
export const SHELL_HYDRATE_MAX_RETRY: number = 2

/* ─────────────────────────── 壳内 meta 键（RDB meta 表） ─────────────────────────── */

/** 云同步域数据版本（与 Web dataVersion 比对，不一致 → E_DATA_VERSION） */
export const SHELL_META_DATA_VERSION: string = 'shell.dataVersion'
/** 自动同步开关（'1' / '0'） */
export const SHELL_META_AUTO_SYNC: string = 'shell.autoSync'
/** 最近一次成功同步时间（ISO）；engine 内有同值，落 meta 便于重启后立即展示 */
export const SHELL_META_LAST_SYNC_AT: string = 'shell.lastSyncAt'
/** 已推给 Web 的 applySeq 水位（推送帧去重） */
export const SHELL_META_WEB_PUSH_SEQ: string = 'shell.webPushSeq'
/** Web 已 ack 的 applySeq（诊断/展示用） */
export const SHELL_META_WEB_ACK_SEQ: string = 'shell.webAckSeq'
/** 记录「已完成 hydrate」的 instanceId / 时间 */
export const SHELL_META_HYDRATED_INSTANCE: string = 'shell.hydratedInstance'
export const SHELL_META_HYDRATED_AT: string = 'shell.hydratedAt'
/** 本机最近分配 HLC（跨进程重启保持单调） */
export const SHELL_META_LAST_HLC: string = 'shell.lastHlc'
/** Web 侧注册过数据的实例（用于识别「Web 重装/清库」） */
export const SHELL_META_WEB_INSTANCE: string = 'shell.webInstance'

/* ─────────────────────────── 信封 ─────────────────────────── */

/** 统一信封：{ok:true, data:<payloadJson>} / {ok:false, err:{code,msg}} */
export interface ShellSyncErr {
  code: string
  msg: string
}

export interface ShellSyncErrEnvelope {
  ok: boolean
  err: ShellSyncErr
}

/** 成功信封：payloadJson 必须已由 JSON.stringify 生成（避免二次拼接出错） */
export function shellOkEnvelope(payloadJson: string): string {
  return '{"ok":true,"data":' + payloadJson + '}'
}

/** 失败信封 */
export function shellErrEnvelope(code: string, msg: string): string {
  const err: ShellSyncErr = { code: code, msg: msg }
  const env: ShellSyncErrEnvelope = { ok: false, err: err }
  return JSON.stringify(env)
}

/** 只有 ok:true 的极简响应 */
export function shellOkOnlyEnvelope(): string {
  return '{"ok":true}'
}

/* ─────────────────────────── 请求体（Web → 壳） ─────────────────────────── */

/** syncHello 请求 */
export interface ShellHelloReq {
  webVersion?: number
  protocol?: number
  dataVersion?: string
  localSeq?: number
  instanceId?: string
  /** D3：布尔参数可能以字符串 'true'/'false' 传入，两种都接受 */
  forceHydrate?: boolean | string
}

/** 自描述字段表：字段名 → JSON 编码后的字符串（v2 不预置白名单，未知字段原样保留） */
export type ShellFieldTable = Record<string, string>

/** push 单条 op 的原始请求（fields 值 = JSON 编码后的字符串） */
export interface ShellPushOpRaw {
  entity?: string
  id?: string
  fields?: ShellFieldTable
  deleted?: boolean
  rev?: number
}

/** syncPush 完整载荷 */
export interface ShellPushPayload {
  ops?: ShellPushOpRaw[]
}

/** syncPush 分片请求 */
export interface ShellPushChunkReq {
  batchId?: string
  i?: number
  n?: number
  chunk?: string
}

/** syncPull 请求 */
export interface ShellPullReq {
  afterSeq?: number
  limit?: number
}

/** syncAck 请求 */
export interface ShellAckReq {
  appliedSeq?: number
}

/** syncSetConfig 请求 */
export interface ShellSetConfigReq {
  /** D3：布尔参数可能是 'true'/'false' 字符串，两种都接受 */
  autoSync?: boolean | string
}

/** syncConflicts 请求 */
export interface ShellConflictsReq {
  offset?: number
  limit?: number
}

/** syncResolve 请求 */
export interface ShellResolveReq {
  conflictId?: string
  choice?: string
}

/** syncHydrateStep 请求 */
export interface ShellHydrateStepReq {
  batchId?: string
  i?: number
}

/* ─────────────────────────── 数据形状（壳 → Web） ─────────────────────────── */

/** 单条变更补丁：fields 为「合并后字段全集」（不是 diff） */
export interface ShellPatch {
  seq: number
  entity: string
  id: string
  hlc: string
  deviceId: string
  updatedAt: string
  /** '' = 未删除；非空 ISO = 墓碑。序列化为 JSON 时 '' → null */
  deletedAt: string
  /** 字段名 → JSON 编码值（与 SyncDocV2 的 v 同口径） */
  fields: Map<string, string>
}

/** 一条 oplog 行，用于生成 Web 增量补丁（applySeq = seq） */
export interface ShellOplogRow {
  seq: number
  deviceId: string
  entity: string
  entityId: string
  opType: string
  payload: string
  createdAt: string
}

/** 全量文档行（hydrate 用） */
export interface ShellDocRow {
  entity: string
  id: string
  json: string
}

/** Web 侧待写入 op（已解析、字段已收集） */
export interface ShellWebOp {
  entity: string
  id: string
  fields: Map<string, string>
  deleted: boolean
  rev: number
}

/** hydrate staging 片（写进 localStorage 的形状） */
export interface ShellHydrateChunk {
  batchId: string
  i: number
  n: number
  instanceId: string
  docs: ShellPatch[]
}

/* ─────────────────────────── 小工具 ─────────────────────────── */

/** UTF-8 字节长度（壳 → Web 64KB / staging 32KB 闸门按字节算，中文比字符长） */
export function shellUtf8Length(text: string): number {
  let bytes: number = 0
  let i: number = 0
  while (i < text.length) {
    const code: number = text.charCodeAt(i)
    if (code < 0x80) {
      bytes += 1
    } else if (code < 0x800) {
      bytes += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      // 代理对：两个 UTF-16 单元合成 4 字节
      bytes += 4
      i += 1
    } else {
      bytes += 3
    }
    i += 1
  }
  return bytes
}

/** 安全 JSON 字符串（undefined 视为空串，避免 undefined 拼进 JSON） */
export function shellJsonString(value: string): string {
  return JSON.stringify(value)
}

/** 安全 JSON 数字（NaN/Infinity 归 0） */
export function shellJsonNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '0'
  }
  return Math.floor(value).toString()
}

/** id sanitize：hydrate batchId 只允许单词字符，防止拼 JS 时注入 */
export function shellSafeId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, '')
}

/** 实体名上限（内核 v2 支持泛型实体；壳只校验格式，不设白名单） */
export const SHELL_ENTITY_MAX_LEN: number = 40

/**
 * 实体是否可同步：v2 内核用自描述字段 + 泛型文档（fieldsToBlankDoc），
 * Web registry 已有 14 实体且会继续扩展，因此这里只做安全格式校验：
 * 小写字母开头，后续 [a-z0-9_]，长度 ≤ SHELL_ENTITY_MAX_LEN。
 */
export function shellIsSyncEntity(entity: string): boolean {
  if (entity.length === 0 || entity.length > SHELL_ENTITY_MAX_LEN) {
    return false
  }
  const first: number = entity.charCodeAt(0)
  if (first < 97 || first > 122) {
    return false
  }
  for (let i = 1; i < entity.length; i += 1) {
    const code: number = entity.charCodeAt(i)
    const lower: boolean = code >= 97 && code <= 122
    const digit: boolean = code >= 48 && code <= 57
    const under: boolean = code === 95
    if (!lower && !digit && !under) {
      return false
    }
  }
  return true
}

/** 字段名是否可安全透传（只挡控制字符/超长，不挡未知字段） */
export function shellIsSafeField(field: string): boolean {
  if (field.length === 0 || field.length > 64) {
    return false
  }
  for (let i = 0; i < field.length; i += 1) {
    const code: number = field.charCodeAt(i)
    if (code < 32 || code === 127) {
      return false
    }
  }
  return true
}

/** ISO 时间 → 毫秒（Web 契约要求 lastSyncAt 为 number；空串/非法 → 0） */
export function shellIsoToMs(iso: string): number {
  if (iso === '') {
    return 0
  }
  const ms: number = Date.parse(iso)
  if (!Number.isFinite(ms)) {
    return 0
  }
  return ms
}

/** 数值兜底：非有限数 / 越界回退 */
export function shellSafeInt(raw: number, fallback: number, min: number, max: number): number {
  if (!Number.isFinite(raw)) {
    return fallback
  }
  const n: number = Math.floor(raw)
  if (n < min) {
    return min
  }
  if (n > max) {
    return max
  }
  return n
}
