/**
 * ShellSyncPorts.ets —— 壳侧同步层的依赖端口（纯接口，无实现、无 @kit）
 *
 * 手写层通过端口访问「生成内核」与「宿主能力」，从而保持可移植：
 * - ShellStorePort：生成内核 LocalWriteStore 的完整能力 + 壳内查询/补偿扩展；
 * - ShellEvalPort：壳 → Web 的 JS 求值（runJavaScript）；
 * - ShellFsPort：云目录文件系统（adapter 实现，独占 @kit.CoreFileKit）；
 * - ShellClockPort：时钟（测试可注入假时钟）。
 *
 * 注意：ShellStorePort 必须 extends 内核 LocalWriteStore（v2 新增
 * syncedMaxSeq/resetSyncedAfter/opsAfterSeq/listDocsForSnapshot），因为
 * CloudSyncEngine 的构造参数类型就是 LocalWriteStore。
 */

import type { ConflictAudit, ConflictRecord, OplogEntry, PeerInfo } from '../core/model/Types'
import type { DocHeader } from '../core/sync/DocCodec'
import type { SnapshotRecord } from '../core/sync/ProtocolV2'
import type { LocalWriteStore } from '../core/sync/SyncStore'
import type { CloudFsPort, CloudWatchHandle, CloudFileStat } from '../core/sync/cloud/CloudFileStore'
import type { ShellDocRow, ShellOplogRow } from './ShellSyncTypes'

/** 壳内 RDB 端口：生成内核 LocalWriteStore 全量能力 + 壳侧补充查询 */
export interface ShellStorePort extends LocalWriteStore {
  /** 某实体全部文档（含墓碑时 includeDeleted=true） */
  listEntityDocs(entity: string, includeDeleted: boolean): Promise<string[]>

  /* 壳侧补充查询（adapter 直查 RDB，生成内核无需改动） */
  /** 全量文档扫描（hydrate 用；所有实体，含墓碑） */
  listDocsAll(): Promise<ShellDocRow[]>
  /** 按 seq 升序读 oplog（Web 增量 pull / 推送帧） */
  listOplogAfter(seq: number, limit: number): Promise<ShellOplogRow[]>
  /** 本机 oplog 最大 seq（= applySeq 水位） */
  maxOplogSeq(): Promise<number>

  /* 整批写入失败时的补偿回滚（BRIDGE-v2 §7 D7） */
  deleteOplogRow(opId: string): Promise<void>
  deleteEntityRow(entity: string, id: string): Promise<void>
  deleteBaseRow(entity: string, id: string): Promise<void>
}

/** 壳 → Web 的 JS 求值端口（Index.ets 用 webviewController.runJavaScript 实现） */
export interface ShellEvalPort {
  evalScript(script: string): Promise<boolean>
}

/** 云目录文件系统端口：与生成内核 CloudFsPort 同一类型（adapter 直接 implements） */
export type ShellCloudPort = CloudFsPort

/** 云文件状态（与生成内核 CloudFileStat 对齐） */
export type ShellCloudStat = CloudFileStat

/** 目录监听句柄 */
export type ShellWatchHandle = CloudWatchHandle

/** 时钟端口（生产环境用 Date.now；校验脚本可注入） */
export interface ShellClockPort {
  nowMs(): number
}

/** 诊断日志条目（保留最近 N 条，环形；at 为内部 ISO，输出给 Web 时转毫秒） */
export interface ShellSyncLogEntry {
  at: string
  level: string
  msg: string
}

/** 内核 PeerInfo 的再导出（壳侧状态展示用） */
export type ShellPeerInfo = PeerInfo

/** 内核 DocHeader 的再导出（壳侧补丁构建用） */
export type ShellDocHeader = DocHeader

/** 内核类型再导出：避免各文件重复写 core 路径（仅供 type 使用） */
export type ShellConflictAudit = ConflictAudit
export type ShellOplogEntry = OplogEntry
export type ShellSnapshotRecord = SnapshotRecord
