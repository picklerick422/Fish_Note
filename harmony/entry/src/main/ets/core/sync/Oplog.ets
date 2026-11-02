// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/Oplog.ets @ sha256:772e87b2b34b5aa773b60897a0257fab892be96e7dfd28849453982e010bc9b5
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 本地操作日志（oplog）工具（纯逻辑，无 @kit 依赖，Node 可测）
 *
 * op 是同步的最小单位：
 * - opId = deviceId + ':' + epoch + ':' + seq（服务端/云端文件按 opId 幂等去重；
 *   备份恢复后 seq 会回退，epoch 用于保证 opId 永不复用，见 Epoch.ets）
 * - payload = 完整实体 JSON（含 SyncDoc 头，delete 时为带墓碑的完整文档）
 * - synced = false 表示待上传；服务端 ack 后才置 true（plan §3.6）
 */
import type { OplogEntry, SyncOp } from '../model/Types'
import { DEFAULT_EPOCH, opIdOf } from './Epoch'
import { compareHlc } from './Hlc'
import { OP_DELETE, OP_UPSERT } from './Protocol'

/** opId = deviceId + ':' + epoch + ':' + seq（epoch 缺省 1，seq 从 1 开始自增） */
export function makeOpId(deviceId: string, epoch: number, seq: number): string {
  return opIdOf(deviceId, epoch, seq)
}

/** 构造内存中的 oplog 行 */
export function makeOplogEntry(
  deviceId: string,
  seq: number,
  hlc: string,
  entity: string,
  entityId: string,
  opType: string,
  payload: string,
  createdAt: string,
  epoch: number = DEFAULT_EPOCH
): OplogEntry {
  const e: OplogEntry = {
    opId: makeOpId(deviceId, epoch, seq),
    deviceId: deviceId,
    seq: seq,
    hlc: hlc,
    entity: entity,
    entityId: entityId,
    opType: normalizeOpType(opType),
    payload: payload,
    createdAt: createdAt,
    synced: false
  }
  return e
}

/** oplog 行 → 上传线格式（去掉 synced 字段） */
export function toSyncOp(entry: OplogEntry): SyncOp {
  const op: SyncOp = {
    opId: entry.opId,
    deviceId: entry.deviceId,
    seq: entry.seq,
    hlc: entry.hlc,
    entity: entry.entity,
    entityId: entry.entityId,
    opType: normalizeOpType(entry.opType),
    payload: entry.payload,
    createdAt: entry.createdAt
  }
  return op
}

/** 只允许两种 op 类型，未知值按 upsert 处理（向前兼容） */
export function normalizeOpType(opType: string): string {
  if (opType === OP_DELETE) {
    return OP_DELETE
  }
  return OP_UPSERT
}

/** 按 hlc 升序排序（同一实体按时间推进应用；结果与输入顺序无关） */
export function sortOpsByHlc(ops: SyncOp[]): SyncOp[] {
  const copy: SyncOp[] = ops.slice()
  copy.sort((a: SyncOp, b: SyncOp): number => {
    const c: number = compareHlc(a.hlc, b.hlc)
    if (c !== 0) {
      return c
    }
    // hlc 相同（理论上仅同设备同毫秒同计数）时按 opId 兜底，保证确定性
    if (a.opId < b.opId) {
      return -1
    }
    if (a.opId > b.opId) {
      return 1
    }
    return 0
  })
  return copy
}
