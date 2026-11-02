// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/Protocol.ets @ sha256:e143290f40818a8f38592d98610993ca2c93853c78b74350136c3d41405e70e0
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 同步协议常量与线格式（纯逻辑，无 @kit 依赖，Node 可测）
 *
 * 端点与规则见 docs/00-plan.md §3.3 / docs/CONVENTIONS.md §7。
 * 这里只放「客户端与服务端共享的契约」，两端各自实现同一份 JSON 结构。
 */
import type { PeerInfo, SyncOp } from '../model/Types'

/** op 类型（线上字段名 opType，见 Types.SyncOp） */
export const OP_UPSERT: string = 'upsert'
export const OP_DELETE: string = 'delete'
/** v2 快照基线伪 op：payload 是单个实体文档，应用时 saveDoc/saveBase 但不产生本地 op */
export const OP_SNAPSHOT: string = 'snapshot'

/** 批量上限：push / pull 单次条数（plan §3.6） */
export const PUSH_BATCH_LIMIT: number = 200
export const PULL_PAGE_LIMIT: number = 200
/** 一次同步最多翻页数，防止服务端异常时死循环 */
export const PULL_MAX_PAGES: number = 50
/** 长轮询挂起秒数（plan §3.3） */
export const POLL_WAIT_SEC: number = 25
/** presence 心跳间隔（plan §3.8） */
export const PRESENCE_INTERVAL_SEC: number = 15
/** 单次同步最多上传批数 */
export const PUSH_MAX_BATCHES: number = 10

/** POST /v1/sync/push 响应 */
export interface PushResult {
  acked: string[]
  serverSeq: number
  applied: number
}

/** GET /v1/sync/pull、/v1/sync/poll 响应 */
export interface PullResult {
  ops: SyncOp[]
  cursor: string
  hasMore: boolean
}

/** POST /v1/sync/presence 请求体 */
export interface PresencePayload {
  deviceId: string
  deviceName: string
  editing: string
  at: string
}

/** GET /v1/sync/snapshot 响应（新设备兜底） */
export interface SnapshotDoc {
  entity: string
  id: string
  json: string
}

export interface SnapshotResult {
  docs: SnapshotDoc[]
  cursor: string
}

/** GET /v1/sync/manifest 响应（一致性校验，P1） */
export interface ManifestItem {
  entity: string
  id: string
  hlc: string
}

export interface ManifestResult {
  items: ManifestItem[]
  cursor: string
}

/** 游标 = serverSeq 十进制字符串；'' 表示 0 */
export function formatCursor(serverSeq: number): string {
  return serverSeq.toString()
}

export function parseCursor(cursor: string): number {
  if (cursor === '') {
    return 0
  }
  const n: number = Number(cursor)
  if (!(n >= 0)) {
    return 0
  }
  return Math.floor(n)
}

/** 游标只允许单调前进（防止服务端异常导致回退重放） */
export function cursorAfter(current: string, next: string): string {
  const a: number = parseCursor(current)
  const b: number = parseCursor(next)
  return formatCursor(a > b ? a : b)
}
