/**
 * ShellSyncCodec.ets —— 壳侧线格式编解码（纯逻辑，无 @kit）
 *
 * 只做「内存模型 ↔ JSON 文本」的转换，方便 Node 侧对桥协议形状做静态断言：
 * - Patch：`{seq,entity,id,hlc,deviceId,updatedAt,deletedAt,fields}`，fields 为字段全集；
 * - Web op：`{entity,id,fields,deleted,rev}` → `ShellWebOp`（fields 为 Map）；
 * - hydrate staging / 推送帧 / 各动作响应体。
 *
 * 注意：全部 JSON 手工拼接只为「字段顺序稳定」，字符串一律经 JSON.stringify 转义；
 * 禁止把未转义的外部输入拼进 JSON。
 */

import type { ConflictRecord } from '../core/model/Types'
import { docToFields, readHeader } from '../core/sync/DocCodec'
import type { DocHeader } from '../core/sync/DocCodec'
import {
  ShellDocRow,
  ShellHelloReq,
  ShellHydrateChunk,
  ShellOplogRow,
  ShellPatch,
  ShellFieldTable,
  ShellPushOpRaw,
  ShellWebOp,
  shellIsSyncEntity,
  shellIsSafeField,
  shellJsonNumber,
  shellJsonString,
  shellSafeId,
  SHELL_HYDRATE_STAGE_PREFIX,
  SHELL_SYNC_PROTOCOL
} from './ShellSyncTypes'

/* ─────────────────────────── 状态 / 握手响应体 ─────────────────────────── */

/** syncStatus / syncHello 共用的状态数据（Hello 只取子集，见 shellHelloJson） */
export interface ShellStatusData {
  deviceId: string
  epoch: number
  applySeq: number
  pendingOps: number
  /** 毫秒时间戳（0 = 从未同步；Web 契约要求 number） */
  lastSyncAt: number
  peerCount: number
  conflicts: number
  cloudAvailable: boolean
  autoSync: boolean
  paused: boolean
  lastError: string
}

/** syncHello 响应数据 */
export interface ShellHelloData {
  deviceId: string
  epoch: number
  applySeq: number
  pendingOps: number
  /** 毫秒时间戳（0 = 从未同步） */
  lastSyncAt: number
  peerCount: number
  conflicts: number
  needHydrate: boolean
  cloudAvailable: boolean
  autoSync: boolean
}

/** 字段 Map → JSON 对象（键已限定为内核 fieldNames 的标识符，值原样透传） */
export function shellFieldsJson(fields: Map<string, string>): string {
  let out: string = '{'
  let first: boolean = true
  fields.forEach((value: string, key: string) => {
    if (!first) {
      out += ','
    }
    first = false
    out += shellJsonString(key) + ':' + shellJsonString(value)
  })
  return out + '}'
}

/** 单个 Patch → JSON（deletedAt: '' 序列化为 null） */
export function shellPatchJson(patch: ShellPatch): string {
  const deletedAt: string = patch.deletedAt === '' ? 'null' : shellJsonString(patch.deletedAt)
  return '{"seq":' + shellJsonNumber(patch.seq) +
    ',"entity":' + shellJsonString(patch.entity) +
    ',"id":' + shellJsonString(patch.id) +
    ',"hlc":' + shellJsonString(patch.hlc) +
    ',"deviceId":' + shellJsonString(patch.deviceId) +
    ',"updatedAt":' + shellJsonString(patch.updatedAt) +
    ',"deletedAt":' + deletedAt +
    ',"fields":' + shellFieldsJson(patch.fields) + '}'
}

/** Patch 数组 → JSON 数组 */
export function shellPatchesJson(patches: ShellPatch[]): string {
  let out: string = '['
  for (let i = 0; i < patches.length; i += 1) {
    if (i > 0) {
      out += ','
    }
    out += shellPatchJson(patches[i])
  }
  return out + ']'
}

/** 文档 → Patch（字段全集来自内核 DocCodec，保证与 Web 的 v 编码同口径） */
export function shellPatchFromDoc(entity: string, id: string, docJson: string, seq: number): ShellPatch {
  const header: DocHeader = readHeader(docJson)
  const patch: ShellPatch = {
    seq: seq,
    entity: entity,
    id: id,
    hlc: header.hlc,
    deviceId: header.deviceId,
    updatedAt: header.updatedAt,
    deletedAt: header.deletedAt,
    fields: docToFields(entity, docJson)
  }
  return patch
}

/** hydrate 全量文档行 → Patch 列表（seq 统一用本机当前 applySeq） */
export function shellPatchesFromDocs(rows: ShellDocRow[], seq: number): ShellPatch[] {
  const patches: ShellPatch[] = []
  for (let i = 0; i < rows.length; i += 1) {
    const row: ShellDocRow = rows[i]
    patches.push(shellPatchFromDoc(row.entity, row.id, row.json, seq))
  }
  return patches
}

/** oplog 行 → Patch（payload 是该版本文档 json，字段全集以 payload 为准） */
export function shellOplogRowToPatch(row: ShellOplogRow): ShellPatch {
  return shellPatchFromDoc(row.entity, row.entityId, row.payload, row.seq)
}

/** 批量：oplog 行 → Patch 数组（保持 seq 升序） */
export function shellOplogRowsToPatches(rows: ShellOplogRow[]): ShellPatch[] {
  const patches: ShellPatch[] = []
  for (let i = 0; i < rows.length; i += 1) {
    patches.push(shellOplogRowToPatch(rows[i]))
  }
  return patches
}

/** syncPull 响应体：{seq,items,hasMore} */
export function shellPullPageJson(seq: number, patches: ShellPatch[], hasMore: boolean): string {
  return '{"seq":' + shellJsonNumber(seq) +
    ',"items":' + shellPatchesJson(patches) +
    ',"hasMore":' + (hasMore ? 'true' : 'false') + '}'
}

/** syncHello 响应体 */
export function shellHelloJson(data: ShellHelloData): string {
  return '{"deviceId":' + shellJsonString(data.deviceId) +
    ',"epoch":' + shellJsonNumber(data.epoch) +
    ',"protocol":' + shellJsonNumber(SHELL_SYNC_PROTOCOL) +
    ',"applySeq":' + shellJsonNumber(data.applySeq) +
    ',"pendingOps":' + shellJsonNumber(data.pendingOps) +
    ',"lastSyncAt":' + shellJsonNumber(data.lastSyncAt) +
    ',"peerCount":' + shellJsonNumber(data.peerCount) +
    ',"conflicts":' + shellJsonNumber(data.conflicts) +
    ',"needHydrate":' + (data.needHydrate ? 'true' : 'false') +
    ',"cloudAvailable":' + (data.cloudAvailable ? 'true' : 'false') +
    ',"autoSync":' + (data.autoSync ? 'true' : 'false') + '}'
}

/** syncStatus 响应体（在 Hello 基础上 + protocol/paused/lastError） */
export function shellStatusJson(data: ShellStatusData): string {
  const lastError: string = data.lastError === '' ? '' : ',"lastError":' + shellJsonString(data.lastError)
  return '{"deviceId":' + shellJsonString(data.deviceId) +
    ',"epoch":' + shellJsonNumber(data.epoch) +
    ',"protocol":' + shellJsonNumber(SHELL_SYNC_PROTOCOL) +
    ',"applySeq":' + shellJsonNumber(data.applySeq) +
    ',"pendingOps":' + shellJsonNumber(data.pendingOps) +
    ',"lastSyncAt":' + shellJsonNumber(data.lastSyncAt) +
    ',"peerCount":' + shellJsonNumber(data.peerCount) +
    ',"conflicts":' + shellJsonNumber(data.conflicts) +
    ',"cloudAvailable":' + (data.cloudAvailable ? 'true' : 'false') +
    ',"autoSync":' + (data.autoSync ? 'true' : 'false') +
    ',"paused":' + (data.paused ? 'true' : 'false') + lastError + '}'
}

/** syncPush 响应体：{batchId,accepted,applySeq} */
export function shellPushAckJson(batchId: string, accepted: boolean, applySeq: number): string {
  return '{"batchId":' + shellJsonString(batchId) +
    ',"accepted":' + (accepted ? 'true' : 'false') +
    ',"applySeq":' + shellJsonNumber(applySeq) + '}'
}

/** {ok:true} 型响应体（syncAck / syncNow / syncSetConfig / syncHydrateStep） */
export function shellTrueDataJson(): string {
  return '{"ok":true}'
}

/** {ok:true,applySeq} 型响应体（syncResolve） */
export function shellResolveDataJson(applySeq: number): string {
  return '{"ok":true,"applySeq":' + shellJsonNumber(applySeq) + '}'
}

/** 冲突 → JSON（值为字段编码标量，原样透传成 JSON 字符串） */
export function shellConflictJson(record: ConflictRecord): string {
  return '{"id":' + shellJsonString(record.id) +
    ',"entity":' + shellJsonString(record.entity) +
    ',"entityId":' + shellJsonString(record.entityId) +
    ',"field":' + shellJsonString(record.field) +
    ',"localValue":' + shellJsonString(record.localValue) +
    ',"remoteValue":' + shellJsonString(record.remoteValue) +
    ',"baseValue":' + shellJsonString(record.baseValue) +
    ',"localHlc":' + shellJsonString(record.localHlc) +
    ',"remoteHlc":' + shellJsonString(record.remoteHlc) +
    ',"createdAt":' + shellJsonString(record.createdAt) + '}'
}

/** syncConflicts 响应体：{total,items} */
export function shellConflictsJson(total: number, items: ConflictRecord[]): string {
  let out: string = '{"total":' + shellJsonNumber(total) + ',"items":['
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0) {
      out += ','
    }
    out += shellConflictJson(items[i])
  }
  return out + ']}'
}

/* ─────────────────────────── Web push 解析 ─────────────────────────── */

/**
 * 收集原始 fields 表 → Map（v2 自描述字段：不按白名单裁剪，未知字段原样保留）。
 * 值必须为字符串（Web 侧已 JSON 编码）；字段名做安全校验，非法项跳过。
 */
export function shellCollectRawFields(raw: ShellFieldTable): Map<string, string> {
  const fields: Map<string, string> = new Map<string, string>()
  const keys: string[] = Object.keys(raw)
  for (let i = 0; i < keys.length; i += 1) {
    const key: string = keys[i]
    if (!shellIsSafeField(key)) {
      continue
    }
    const value: string = raw[key]
    if (typeof value === 'string') {
      fields.set(key, value)
    }
  }
  return fields
}

/**
 * 解析一个完整 push chunk（JSON 文本）→ 待写入 op 列表。
 * 非法 JSON 直接抛出（调用方按 E_BAD_REQUEST 处理）；非法 entity/空 id 跳过。
 */
export function shellParseWebOps(chunk: string): ShellWebOp[] {
  const payload = JSON.parse(chunk) as ShellPushOpPayload
  const ops: ShellPushOpRaw[] = payload.ops === undefined ? [] : payload.ops
  const out: ShellWebOp[] = []
  for (let i = 0; i < ops.length; i += 1) {
    const raw: ShellPushOpRaw = ops[i]
    const entity: string = raw.entity === undefined ? '' : raw.entity
    const id: string = raw.id === undefined ? '' : raw.id
    if (!shellIsSyncEntity(entity) || id === '' || id.length > 128) {
      continue
    }
    const collected: Map<string, string> = raw.fields === undefined
      ? new Map<string, string>()
      : shellCollectRawFields(raw.fields)
    const op: ShellWebOp = {
      entity: entity,
      id: id,
      fields: collected,
      deleted: raw.deleted === true,
      rev: raw.rev === undefined ? 0 : raw.rev
    }
    out.push(op)
  }
  return out
}

/** push 载荷结构（内部用，避免在类型层重复声明） */
interface ShellPushOpPayload {
  ops?: ShellPushOpRaw[]
}

/* ─────────────────────────── hydrate ─────────────────────────── */

/**
 * hydrate 片 → JSON（D5 固定形状，写进 Web localStorage staging）：
 * `{"docs":[{"entity":"note","id":"n_1","fields":{...},"deleted":false}]}`
 * - fields 值为线上 JSON 编码串（与 SyncDocV2 的 v 同口径）；
 * - 墓碑：deleted=true，且 fields 内附 encoded deletedAt，Web 整体替换集合时保留墓碑。
 */
export function shellHydrateChunkJson(chunk: ShellHydrateChunk): string {
  let out: string = '{"docs":['
  for (let i = 0; i < chunk.docs.length; i += 1) {
    if (i > 0) {
      out += ','
    }
    out += shellHydrateDocJson(chunk.docs[i])
  }
  return out + ']}'
}

/** hydrate 单文档 → D5 形状 */
function shellHydrateDocJson(patch: ShellPatch): string {
  const deleted: boolean = patch.deletedAt !== ''
  let fields: string = '{'
  let first: boolean = true
  patch.fields.forEach((value: string, key: string) => {
    if (!first) {
      fields += ','
    }
    first = false
    fields += shellJsonString(key) + ':' + shellJsonString(value)
  })
  if (deleted) {
    if (!first) {
      fields += ','
    }
    fields += '"deletedAt":' + shellJsonString(JSON.stringify(patch.deletedAt))
  }
  fields += '}'
  return '{"entity":' + shellJsonString(patch.entity) +
    ',"id":' + shellJsonString(patch.id) +
    ',"fields":' + fields +
    ',"deleted":' + (deleted ? 'true' : 'false') + '}'
}

/** hydrate staging 键名：__fishsync_hyd_<batchId>_<i> */
export function shellHydrateKey(batchId: string, index: number): string {
  return SHELL_HYDRATE_STAGE_PREFIX + shellSafeId(batchId) + '_' + shellJsonNumber(index)
}

/** 写 staging 的 JS 脚本（json 文本会被 JSON.stringify 转义成字符串字面量） */
export function shellSetLocalStorageScript(key: string, json: string): string {
  return 'try{localStorage.setItem(' + shellJsonString(key) + ',' + shellJsonString(json) + ');}catch(e){}'
}

/** 壳 → Web 推送帧脚本：window.__fishsync(<json 字面量>) */
export function shellPushFrameScript(frameJson: string): string {
  return 'try{if(typeof window.__fishsync==="function"){window.__fishsync(' + shellJsonString(frameJson) + ');}}catch(e){}'
}

/** applyPatches 推送帧：{t,patches,seq} */
export function shellApplyPatchesFrameJson(patches: ShellPatch[], seq: number): string {
  return '{"t":"applyPatches","patches":' + shellPatchesJson(patches) +
    ',"seq":' + shellJsonNumber(seq) + '}'
}

/** status 推送帧：{t,status} */
export function shellStatusFrameJson(statusJson: string): string {
  return '{"t":"status","status":' + statusJson + '}'
}

/** conflict 推送帧：{t,conflict} */
export function shellConflictFrameJson(conflictJson: string): string {
  return '{"t":"conflict","conflict":' + conflictJson + '}'
}

/** hydrate 推送帧：{t,batchId,i,n} */
export function shellHydrateFrameJson(batchId: string, index: number, total: number): string {
  return '{"t":"hydrate","batchId":' + shellJsonString(batchId) +
    ',"i":' + shellJsonNumber(index) +
    ',"n":' + shellJsonNumber(total) + '}'
}

/** log 推送帧：{t,level,msg} */
export function shellLogFrameJson(level: string, msg: string): string {
  return '{"t":"log","level":' + shellJsonString(level) + ',"msg":' + shellJsonString(msg) + '}'
}

/** 供校验脚本使用的请求体解析（throw 由 WebBridge 捕获） */
export function shellParseHelloReq(json: string): ShellHelloReq {
  return JSON.parse(json) as ShellHelloReq
}
