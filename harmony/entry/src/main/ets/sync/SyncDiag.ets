/**
 * SyncDiag.ets —— 壳内同步诊断（最近错误环形缓冲 + 状态投影）
 *
 * 只做纯内存状态与 JSON 序列化，不碰系统 API；SyncDaemon 持有单例。
 * 对外形状（syncDiag）见 BRIDGE-v2.md §2。
 */

import type { ShellSyncLogEntry } from './ShellSyncPorts'
import type { ShellPeerInfo } from './ShellSyncPorts'
import {
  shellIsoToMs,
  shellJsonNumber,
  shellJsonString,
  shellSafeInt,
  SHELL_SYNC_DATA_VERSION,
  SHELL_SYNC_PROTOCOL
} from './ShellSyncTypes'

/** 环形缓冲容量：与 Web 诊断面板展示量级一致 */
export const SHELL_DIAG_LOG_LIMIT: number = 20

/** 最近错误码/消息（usage：Web 诊断面板 + 桥错误回执） */
export class ShellSyncDiag {
  private logs: ShellSyncLogEntry[] = []
  private lastErrorCode: string = ''
  private lastErrorMsg: string = ''

  /** 记录一条诊断（level: info/warn/error） */
  log(level: string, msg: string): void {
    const entry: ShellSyncLogEntry = { at: new Date().toISOString(), level: level, msg: msg }
    this.logs.push(entry)
    if (this.logs.length > SHELL_DIAG_LOG_LIMIT) {
      this.logs.shift()
    }
    if (level === 'error') {
      this.lastErrorMsg = msg
    }
  }

  /** 记录结构化错误（code 会出现在 syncStatus.lastError 里） */
  error(code: string, msg: string): void {
    this.lastErrorCode = code
    this.log('error', code + ': ' + msg)
  }

  /** 最近一次错误（'' 表示无错误） */
  lastError(): string {
    if (this.lastErrorMsg === '') {
      return ''
    }
    return this.lastErrorCode + ': ' + this.lastErrorMsg
  }

  /** 最近 N 条日志 → Web 诊断 errors 形状：[{at:number,code,msg}] */
  logsJson(): string {
    let out: string = '['
    for (let i = 0; i < this.logs.length; i += 1) {
      const e: ShellSyncLogEntry = this.logs[i]
      if (i > 0) {
        out += ','
      }
      out += '{"at":' + shellJsonNumber(shellIsoToMs(e.at)) + ',"code":' + shellJsonString(e.level) +
        ',"msg":' + shellJsonString(e.msg) + '}'
    }
    return out + ']'
  }

  /** 清空（测试/重启用） */
  reset(): void {
    this.logs = []
    this.lastErrorCode = ''
    this.lastErrorMsg = ''
  }
}

/** 诊断快照的可变字段（SyncDaemon 填充，这里只负责序列化，避免循环依赖） */
export interface ShellDiagSnapshot {
  segments: number
  snapshots: number
  bytesRead: number
  bytesWritten: number
  lastDurationMs: number
  clockSkewMs: number
  peers: ShellPeerInfo[]
  logsJson: string
}

/** 把诊断快照序列化成 syncDiag 的 data JSON（契约字段顺序固定） */
export function shellDiagJson(snapshot: ShellDiagSnapshot): string {
  let peers: string = '['
  for (let i = 0; i < snapshot.peers.length; i += 1) {
    const p: ShellPeerInfo = snapshot.peers[i]
    if (i > 0) {
      peers += ','
    }
    peers += '{"deviceId":' + shellJsonString(p.deviceId) +
      ',"deviceName":' + shellJsonString(p.deviceName) +
      ',"platform":' + shellJsonString('2in1') +
      ',"lastSeenAt":' + shellJsonNumber(shellIsoToMs(p.lastSeen)) +
      ',"protocol":' + shellJsonNumber(SHELL_SYNC_PROTOCOL) +
      ',"dataVersion":' + shellJsonString(SHELL_SYNC_DATA_VERSION) + '}'
  }
  peers += ']'
  return '{"segments":' + shellJsonNumber(snapshot.segments) +
    ',"snapshots":' + shellJsonNumber(snapshot.snapshots) +
    ',"bytesRead":' + shellJsonNumber(snapshot.bytesRead) +
    ',"bytesWritten":' + shellJsonNumber(snapshot.bytesWritten) +
    ',"lastDurationMs":' + shellJsonNumber(snapshot.lastDurationMs) +
    ',"clockSkewMs":' + shellJsonNumber(snapshot.clockSkewMs) +
    ',"peers":' + peers +
    ',"errors":' + snapshot.logsJson + '}'
}

/** 冲突列表分页参数归一（offset/limit） */
export function shellConflictPage(offset: number, limit: number): ShellConflictPage {
  const safeOffset: number = shellSafeInt(offset, 0, 0, 100000)
  const safeLimit: number = shellSafeInt(limit, 50, 1, 200)
  return { offset: safeOffset, limit: safeLimit }
}

/** 冲突分页 */
export interface ShellConflictPage {
  offset: number
  limit: number
}
