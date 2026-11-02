// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/Transport.ets @ sha256:740a4dcd66b082bfe17e9f0c2959d0e88bae78d137d4c77f7a3205f9bd19b6d4
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 传输端口（Transport）
 *
 * 契约见 docs/CONVENTIONS.md §7。实现：
 * - `HttpTransport`（@kit.NetworkKit，真机/模拟器）
 * - `MemoryTransport`（纯内存，Node 测试用）
 *
 * 说明：`getPeers` / `snapshot` / `manifest` 是契约之外的扩展能力
 * （在线设备、新设备全量兜底、一致性校验），前 5 个方法签名与 §7 完全一致。
 */
import type { PeerInfo, SyncOp } from '../model/Types'
import type {
  ManifestResult,
  PresencePayload,
  PullResult,
  PushResult,
  SnapshotResult
} from './Protocol'
import type { DeviceHeadV2 } from './ProtocolV2'

export interface Transport {
  /** 上行一批 op，返回被 ack 的 opId（服务端按 opId 幂等去重） */
  push(ops: SyncOp[]): Promise<PushResult>
  /** 下行增量 op */
  pull(since: string, limit: number): Promise<PullResult>
  /** 长轮询：有比 since 新的 op 立即返回，否则最多挂 waitSec 秒后返回空 */
  poll(since: string, waitSec: number): Promise<PullResult>
  /** presence 心跳（设备名 / 正在编辑实体） */
  presence(p: PresencePayload): Promise<void>
  /** 健康检查 */
  health(): Promise<boolean>

  // ── 契约之外的扩展 ──
  /** 最近一次 presence 返回的其他在线设备 */
  getPeers(): Promise<PeerInfo[]>
  /** 全量快照（新设备首同步 / 游标落后时兜底） */
  snapshot(): Promise<SnapshotResult>
  /** 服务端 id+hlc 清单（P1 一致性校验） */
  manifest(): Promise<ManifestResult>

  // ── 协议 v2 扩展（纯内存实现可不实现；CloudFileTransport 全实现） ──
  /** 设置本机 epoch（写 opId / 段头用） */
  setLocalEpoch?(epoch: number): void
  /** 把已消费水位写进自己的 ack 文件（每轮 pull 收尾一次） */
  publishAcks?(cursor: string): Promise<void>
  /** 读取所有对端 head（快照/GC 判定用） */
  listPeerHeads?(): Promise<DeviceHeadV2[]>
}
