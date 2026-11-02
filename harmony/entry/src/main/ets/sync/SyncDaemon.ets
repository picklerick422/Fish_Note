/**
 * SyncDaemon.ets —— 壳内同步守护（生命周期 / 触发 / 状态 / 诊断 / 云同步编排）
 *
 * 设计（DESIGN-v2 §7.1、§7.4）：
 * - 壳启动 `SyncDaemon.start()`：打开云目录布局 → 初始化生成内核 CloudSyncEngine → 首轮同步；
 * - 稳态：Web push 落库后 1s 触发一轮云同步；云目录 watcher + 120s/300s 兜底定时器；
 * - 云同步拉到的对端变更 → window.__fishsync applyPatches 推给 Web；
 * - `autoSync=false` 时不启动定时器/watcher/保活，只响应手动同步；
 * - 前台/后台只改调度间隔，不停止（保活由 Index.ets 的连续任务负责，本类只申请）。
 *
 * 本类同时实现 WebBridge 的宿主端口（ShellBridgeHost），桥侧不直接碰内核。
 */

import type { ShellEvalPort, ShellStorePort } from './ShellSyncPorts'
import type { ShellCloudPort } from './ShellSyncPorts'
import { WebOpWriter } from './WebOpWriter'
import { ShellFramePusher } from './ShellFramePusher'
import { ShellSyncDiag, ShellDiagSnapshot, shellDiagJson } from './SyncDiag'
import type { ShellBridgeHost } from './WebBridge'
import {
  shellIsoToMs,
  shellSafeInt,
  SHELL_E_INTERNAL,
  SHELL_E_NO_CLOUD,
  SHELL_META_AUTO_SYNC,
  SHELL_META_LAST_SYNC_AT,
  SHELL_META_WEB_PUSH_SEQ,
  SHELL_PUSH_DEBOUNCE_MS,
  ShellOplogRow,
  ShellPatch
} from './ShellSyncTypes'
import { ShellStatusData, shellOplogRowsToPatches, shellStatusJson } from './ShellSyncCodec'
import { CloudFileStore, CloudWatchHandle } from '../core/sync/cloud/CloudFileStore'
import { CloudSyncEngine } from '../core/sync/CloudSyncEngine'
import { META_DEVICE_EPOCH } from '../core/sync/Epoch'
import { OP_SNAPSHOT } from '../core/sync/Protocol'
import { fallbackIntervalSec } from '../core/sync/TriggerPolicy'
import type { PeerInfo } from '../core/model/Types'

/** 守护依赖（Index.ets 注入；均为端口，便于 Node 侧静态校验） */
export interface ShellSyncDeps {
  store: ShellStorePort
  cloud: ShellCloudPort
  evalPort: ShellEvalPort
  /** 云目录根（Index.cloudSyncDir()；'' 表示云空间不可用 → 仅本地同步） */
  cloudBaseDir: string
  deviceName: string
  /** 申请连续任务保活（Index 用 FishNoteShell.requestBackgroundRunning 实现） */
  ensureKeepalive: () => Promise<boolean>
}

/** 壳内同步守护 */
export class SyncDaemon implements ShellBridgeHost {
  private deps: ShellSyncDeps
  private files: CloudFileStore
  private engine: CloudSyncEngine
  private writerInst: WebOpWriter
  private pusherInst: ShellFramePusher
  private diag: ShellSyncDiag = new ShellSyncDiag()
  private autoSync: boolean = true
  private started: boolean = false
  private destroyed: boolean = false
  private running: boolean = false
  private timerId: number = -1
  private syncTimerId: number = -1
  private watchHandle: CloudWatchHandle | null = null
  private peerCache: PeerInfo[] = []
  private webPushSeq: number = 0
  private lastSyncDurationMs: number = 0
  private lastSyncError: string = ''
  private initialDone: boolean = false
  private initialPromise: Promise<boolean> | null = null
  private resolveInitial: ((ok: boolean) => void) | null = null
  private background: boolean = false

  constructor(deps: ShellSyncDeps) {
    this.deps = deps
    this.files = new CloudFileStore(deps.cloud, deps.cloudBaseDir)
    this.engine = new CloudSyncEngine(deps.store, this.files)
    this.writerInst = new WebOpWriter(deps.store)
    this.pusherInst = new ShellFramePusher(deps.evalPort)
  }

  /** 启动：建云目录布局 → 初始化内核 → 读配置 → 首轮同步（不阻塞调用方） */
  async start(): Promise<void> {
    if (this.started) {
      return
    }
    this.started = true
    try {
      await this.files.ensureLayout()
    } catch (e) {
      this.diag.log('warn', 'cloud layout unavailable: ' + shellErrText(e as Error))
    }
    try {
      await this.engine.init(this.deps.deviceName)
    } catch (e) {
      this.diag.error(SHELL_E_INTERNAL, 'engine init failed: ' + shellErrText(e as Error))
    }
    try {
      this.autoSync = (await this.deps.store.metaGet(SHELL_META_AUTO_SYNC)) !== '0'
      const pushSeqRaw: string = await this.deps.store.metaGet(SHELL_META_WEB_PUSH_SEQ)
      this.webPushSeq = shellSafeInt(parseInt(pushSeqRaw, 10), 0, 0, 900000000)
    } catch (e) {
      this.diag.log('warn', 'read shell sync meta failed')
    }
    this.engine.setSyncListener(() => {
      this.onEngineSyncDone()
    })
    this.initialPromise = new Promise<boolean>((resolve: (ok: boolean) => void) => {
      this.resolveInitial = resolve
    })
    if (this.autoSync) {
      this.startSchedule()
      void this.requestKeepalive()
    }
    void this.firstSync()
    this.diag.log('info', 'sync daemon started autoSync=' + this.autoSync.toString())
  }

  /** 首轮同步：完成（无论成败）后放行 hydrate */
  private async firstSync(): Promise<void> {
    await this.runSync()
    this.initialDone = true
    const resolve: ((ok: boolean) => void) | null = this.resolveInitial
    if (resolve !== null) {
      resolve(true)
      this.resolveInitial = null
    }
  }

  /** 握手等待首轮同步：已完成立即返回，否则最多等 waitMs */
  async ensureInitialSync(waitMs: number): Promise<boolean> {
    if (this.initialDone) {
      return true
    }
    const initial: Promise<boolean> | null = this.initialPromise
    if (initial === null) {
      return false
    }
    const timeout: Promise<boolean> = new Promise<boolean>((resolve: (ok: boolean) => void) => {
      setTimeout(() => {
        resolve(false)
      }, waitMs)
    })
    let ok: boolean = false
    try {
      ok = await Promise.race([initial, timeout])
    } catch (e) {
      ok = false
    }
    return ok
  }

  /** 触发一轮云同步（单飞；返回本轮是否成功） */
  async runSync(): Promise<boolean> {
    if (this.destroyed || this.running) {
      return false
    }
    this.running = true
    const startedAt: number = Date.now()
    try {
      if (!this.files.isAvailable()) {
        await this.files.ensureLayout()
      }
      if (!this.engine.isAvailable()) {
        // 云目录不可用（旧系统/用户关闭云空间/权限未授予）：停自动上云，本地数据仍然可用
        this.lastSyncError = 'cloud dir unavailable'
        this.diag.error(SHELL_E_NO_CLOUD, '云目录不可用：本轮仅本地，等待恢复')
        await this.publishStatus()
        return false
      }
      const ok: boolean = await this.engine.syncNow(false)
      this.lastSyncDurationMs = Date.now() - startedAt
      this.lastSyncError = this.engine.getLastError()
      if (ok) {
        this.lastSyncError = ''
        try {
          await this.deps.store.metaSet(SHELL_META_LAST_SYNC_AT, this.engine.getLastSyncAt())
        } catch (e) {
          this.diag.log('warn', 'persist lastSyncAt failed')
        }
        await this.pushRemotePatches()
      } else if (this.lastSyncError !== '') {
        this.diag.error(SHELL_E_INTERNAL, this.lastSyncError)
      }
      await this.refreshPeers()
      await this.publishStatus()
      return ok
    } catch (e) {
      this.lastSyncError = shellErrText(e as Error)
      this.diag.error(SHELL_E_INTERNAL, 'sync round failed: ' + this.lastSyncError)
      return false
    } finally {
      this.running = false
    }
  }

  /** 把本轮从云上拉到的对端变更推给 Web（仅 pulled > 0 时推，避免回声） */
  private async pushRemotePatches(): Promise<void> {
    const result = this.engine.getLastResult()
    if (result.pulled <= 0) {
      return
    }
    const maxSeq: number = await this.deps.store.maxOplogSeq()
    if (maxSeq <= this.webPushSeq) {
      this.webPushSeq = maxSeq
      return
    }
    const rows: ShellOplogRow[] = await this.deps.store.listOplogAfter(this.webPushSeq, 200)
    if (rows.length === 0) {
      this.webPushSeq = maxSeq
      return
    }
    // 防御：OP_SNAPSHOT 是云端快照伪 op（引擎已就地落库、不产生本地 op），本地 oplog 正常不含；
    // 万一存在也不能当普通 patch 推给 Web（payload 形状不同），只推进水位。
    const visible: ShellOplogRow[] = []
    for (let i = 0; i < rows.length; i += 1) {
      if (rows[i].opType !== OP_SNAPSHOT) {
        visible.push(rows[i])
      }
    }
    const lastSeq: number = rows[rows.length - 1].seq
    if (visible.length === 0) {
      this.webPushSeq = lastSeq
      await this.deps.store.metaSet(SHELL_META_WEB_PUSH_SEQ, lastSeq.toString())
      return
    }
    const patches: ShellPatch[] = shellOplogRowsToPatches(visible)
    if (!this.pusherInst.isWebReady()) {
      // Web 还没注册 __fishsync：等它自己 syncPull，避免静默丢帧
      return
    }
    const pushed = await this.pusherInst.pushPatches(patches, lastSeq)
    if (pushed.ok) {
      this.webPushSeq = lastSeq
      await this.deps.store.metaSet(SHELL_META_WEB_PUSH_SEQ, lastSeq.toString())
    } else {
      this.diag.log('warn', 'patch frame partially dropped, web should pull')
    }
  }

  /** Web 已写入一批 op：防抖后触发云同步 */
  notifyWebPush(appliedSeq: number): void {
    this.scheduleSyncSoon(SHELL_PUSH_DEBOUNCE_MS)
  }

  /** Web ack 水位（诊断用；错误忽略） */
  notifyWebAck(appliedSeq: number): void {
    this.diag.log('info', 'web ack seq=' + appliedSeq.toString())
    // Web ack 表示它已把截至该 seq 的 patch 全部落盘：水位可以跳过这段，
    // 避免下一轮把 Web 自己刚 push 上来的 op 又回声推回去。
    if (appliedSeq > this.webPushSeq) {
      this.webPushSeq = appliedSeq
      this.deps.store.metaSet(SHELL_META_WEB_PUSH_SEQ, appliedSeq.toString()).catch(() => {
        // 忽略：水位丢失最多多推一次幂等 patch
      })
    }
  }

  /** 手动同步（syncNow）：立即放行一轮 */
  requestSyncNow(): boolean {
    if (this.destroyed) {
      return false
    }
    this.scheduleSyncSoon(0)
    return true
  }

  /** 读/写自动同步开关（syncSetConfig） */
  async setAutoSync(enabled: boolean): Promise<void> {
    this.autoSync = enabled
    try {
      await this.deps.store.metaSet(SHELL_META_AUTO_SYNC, enabled ? '1' : '0')
    } catch (e) {
      this.diag.log('warn', 'persist autoSync failed')
    }
    if (enabled) {
      this.startSchedule()
      void this.requestKeepalive()
    } else {
      this.stopSchedule()
    }
    await this.publishStatus()
  }

  autoSyncEnabled(): boolean {
    return this.autoSync
  }

  isSyncing(): boolean {
    return this.running || this.engine.isSyncing()
  }

  /** 调度：watcher + 兜底定时器（间隔按前后台） */
  private startSchedule(): void {
    this.stopSchedule()
    if (this.destroyed) {
      return
    }
    const sec: number = fallbackIntervalSec(this.background)
    this.timerId = setInterval(() => {
      void this.runSync()
    }, sec * 1000)
    void this.startWatcher()
  }

  private stopSchedule(): void {
    if (this.timerId !== -1) {
      clearInterval(this.timerId)
      this.timerId = -1
    }
    if (this.syncTimerId !== -1) {
      clearTimeout(this.syncTimerId)
      this.syncTimerId = -1
    }
    this.stopWatcher()
  }

  private async startWatcher(): Promise<void> {
    if (this.watchHandle !== null) {
      return
    }
    try {
      this.watchHandle = await this.engine.watchDevices(() => {
        this.scheduleSyncSoon(3000)
      })
    } catch (e) {
      this.watchHandle = null
    }
  }

  private stopWatcher(): void {
    if (this.watchHandle !== null) {
      try {
        this.watchHandle.close()
      } catch (e) {
        // 忽略关闭异常
      }
      this.watchHandle = null
    }
  }

  /** 一次性同步调度（去重：后到的替换先到的） */
  private scheduleSyncSoon(delayMs: number): void {
    if (this.destroyed) {
      return
    }
    if (this.syncTimerId !== -1) {
      clearTimeout(this.syncTimerId)
    }
    this.syncTimerId = setTimeout(() => {
      this.syncTimerId = -1
      void this.runSync()
    }, delayMs)
  }

  /** 前后台切换：只调节奏，不停止 */
  onAppBackground(): void {
    this.background = true
    void this.engine.setEditing('')
    if (this.autoSync) {
      this.startSchedule()
      void this.requestKeepalive()
    }
  }

  onAppForeground(): void {
    this.background = false
    if (this.autoSync) {
      this.startSchedule()
    }
    this.scheduleSyncSoon(2000)
  }

  /** 申请连续任务保活（失败不致命，只记诊断） */
  private async requestKeepalive(): Promise<void> {
    try {
      const ok: boolean = await this.deps.ensureKeepalive()
      if (!ok) {
        this.diag.log('warn', 'continuous task unavailable, sync relies on foreground timer')
      }
    } catch (e) {
      this.diag.log('warn', 'keepalive request failed')
    }
  }

  /** 刷新对端列表（失败保留上次结果） */
  private async refreshPeers(): Promise<void> {
    try {
      this.peerCache = await this.engine.peers()
    } catch (e) {
      // 保留上次缓存
    }
  }

  /** 推一帧 status 给 Web（失败静默：Web 会周期 syncStatus） */
  private async publishStatus(): Promise<void> {
    try {
      const status: ShellStatusData = await this.statusData()
      await this.pusherInst.pushStatus(shellStatusJson(status))
    } catch (e) {
      this.diag.log('warn', 'status frame skipped')
    }
  }

  /** 内核同步完成回调：投影状态到 Web */
  private onEngineSyncDone(): void {
    this.refreshPeers().then(() => {
      this.publishStatus().catch(() => {
        // 忽略：Web 侧轮询 syncStatus 兜底
      })
    }).catch(() => {
      // 忽略
    })
  }

  /* ─────────────────────────── ShellBridgeHost 实现 ─────────────────────────── */

  store(): ShellStorePort {
    return this.deps.store
  }

  writer(): WebOpWriter {
    return this.writerInst
  }

  pusher(): ShellFramePusher {
    return this.pusherInst
  }

  /** 云同步域 epoch（device.epoch meta，缺省 1） */
  async epoch(): Promise<number> {
    try {
      const raw: string = await this.deps.store.metaGet(META_DEVICE_EPOCH)
      return shellSafeInt(parseInt(raw, 10), 1, 1, 900000000)
    } catch (e) {
      return 1
    }
  }

  async statusData(): Promise<ShellStatusData> {
    let applySeq: number = 0
    let pendingOps: number = 0
    let conflicts: number = 0
    let lastSyncAt: string = ''
    try {
      applySeq = await this.deps.store.maxOplogSeq()
      pendingOps = await this.deps.store.pendingCount()
      conflicts = await this.deps.store.conflictCount()
      lastSyncAt = this.engine.getLastSyncAt()
      if (lastSyncAt === '') {
        lastSyncAt = await this.deps.store.metaGet(SHELL_META_LAST_SYNC_AT)
      }
    } catch (e) {
      this.diag.log('warn', 'status read failed')
    }
    const lastError: string = this.engine.getLastError() !== '' ? this.engine.getLastError() : this.diag.lastError()
    const status: ShellStatusData = {
      deviceId: this.engine.getDeviceId(),
      epoch: await this.epoch(),
      applySeq: applySeq,
      pendingOps: pendingOps,
      lastSyncAt: shellIsoToMs(lastSyncAt),
      peerCount: this.peerCache.length,
      conflicts: conflicts,
      cloudAvailable: this.engine.isAvailable(),
      autoSync: this.autoSync,
      paused: !this.autoSync,
      lastError: lastError
    }
    return status
  }

  async diagData(): Promise<ShellDiagSnapshot> {
    let segments: number = 0
    try {
      segments = await this.deps.store.maxOplogSeq()
    } catch (e) {
      segments = 0
    }
    const snapshot: ShellDiagSnapshot = {
      segments: segments,
      snapshots: this.engine.isAvailable() ? 1 : 0,
      bytesRead: 0,
      bytesWritten: this.pusherInst.getBytesSent(),
      lastDurationMs: this.lastSyncDurationMs,
      clockSkewMs: 0,
      peers: this.peerCache,
      logsJson: this.diag.logsJson()
    }
    return snapshot
  }

  log(level: string, msg: string): void {
    this.diag.log(level, msg)
  }

  /** 诊断 JSON（Index 侧可直接回桥） */
  diagJson(): string {
    const snapshot: ShellDiagSnapshot = {
      segments: 0,
      snapshots: this.engine.isAvailable() ? 1 : 0,
      bytesRead: 0,
      bytesWritten: this.pusherInst.getBytesSent(),
      lastDurationMs: this.lastSyncDurationMs,
      clockSkewMs: 0,
      peers: this.peerCache,
      logsJson: this.diag.logsJson()
    }
    return shellDiagJson(snapshot)
  }

  /** 停止（页面销毁 / 测试）：清定时器与 watcher */
  stop(): void {
    this.destroyed = true
    this.stopSchedule()
    this.engine.setSyncListener(null)
  }

  /** 最近一次云同步耗时（诊断） */
  lastDurationMs(): number {
    return this.lastSyncDurationMs
  }

  /** 云是否可用（Index 侧决定是否提示） */
  cloudAvailable(): boolean {
    return this.engine.isAvailable()
  }
}

/** 错误文本 */
function shellErrText(e: Error): string {
  if (e === null || e === undefined) {
    return 'unknown error'
  }
  if (e.message !== undefined && e.message !== '') {
    return e.message
  }
  return 'unknown error'
}
