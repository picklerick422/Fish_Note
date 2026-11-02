/**
 * WebBridge.ets —— Web ↔ 壳 同步桥（动作分发 / 分片 / 幂等 / hydrate 流控）
 *
 * 契约真源：`_tmp/cloud-sync-design/BRIDGE-v2.md`。本类只做协议编排：
 * - 动作名、请求体、响应体、错误码见 ShellSyncTypes；
 * - 写 RDB 交给 WebOpWriter，内核/宿主能力通过 ShellBridgeHost 端口注入；
 * - 壳 → Web 推送帧交给 ShellFramePusher（window.__fishsync）。
 *
 * 不 import @kit.*：Index.ets 负责 URL 拦截、reqId 回调与 runJavaScript 求值。
 */

import type { ConflictRecord } from '../core/model/Types'
import type { ShellEvalPort, ShellStorePort } from './ShellSyncPorts'
import type { WebOpWriter } from './WebOpWriter'
import type { ShellApplyResult } from './WebOpWriter'
import type { ShellFramePusher } from './ShellFramePusher'
import type { ShellDiagSnapshot } from './SyncDiag'
import { shellConflictPage, shellDiagJson } from './SyncDiag'
import {
  shellConflictsJson,
  shellHelloJson,
  shellStatusJson,
  shellPushAckJson,
  shellResolveDataJson,
  shellTrueDataJson,
  shellHydrateChunkJson,
  shellHydrateKey,
  shellSetLocalStorageScript,
  shellParseWebOps,
  shellPatchesJson,
  ShellHelloData,
  ShellStatusData
} from './ShellSyncCodec'
import {
  ShellAckReq,
  ShellConflictsReq,
  ShellHelloReq,
  ShellHydrateChunk,
  ShellHydrateStepReq,
  ShellPullReq,
  ShellPushChunkReq,
  ShellResolveReq,
  ShellSetConfigReq,
  ShellWebOp,
  shellErrEnvelope,
  shellOkEnvelope,
  shellJsonString,
  shellSafeId,
  shellSafeInt,
  SHELL_ACTION_ACK,
  SHELL_ACTION_CONFLICTS,
  SHELL_ACTION_DIAG,
  SHELL_ACTION_HELLO,
  SHELL_ACTION_HYDRATE_STEP,
  SHELL_ACTION_NOW,
  SHELL_ACTION_PULL,
  SHELL_ACTION_PUSH,
  SHELL_ACTION_RESOLVE,
  SHELL_ACTION_SET_CONFIG,
  SHELL_ACTION_STATUS,
  SHELL_DEFAULT_PULL_LIMIT,
  SHELL_E_BAD_REQUEST,
  SHELL_E_BUSY,
  SHELL_E_DATA_VERSION,
  SHELL_E_INTERNAL,
  SHELL_E_NOT_READY,
  SHELL_E_PROTOCOL,
  SHELL_HYDRATE_GRACE_MS,
  SHELL_HYDRATE_IDLE_TIMEOUT_MS,
  SHELL_HYDRATE_WAIT_SYNC_MS,
  SHELL_MAX_HYDRATE_CHUNK_BYTES,
  SHELL_MAX_PULL_LIMIT,
  SHELL_MAX_PUSH_CHUNK_CHARS,
  SHELL_META_DATA_VERSION,
  SHELL_META_HYDRATED_AT,
  SHELL_META_HYDRATED_INSTANCE,
  SHELL_META_WEB_ACK_SEQ,
  SHELL_META_WEB_INSTANCE,
  SHELL_PUSH_IDEMPOTENT_WINDOW,
  SHELL_SYNC_DATA_VERSION,
  SHELL_SYNC_PROTOCOL,
  SHELL_WEB_VERSION
} from './ShellSyncTypes'

/** 桥的宿主端口（SyncDaemon 实现；接口隔离，避免 SyncDaemon ↔ WebBridge 循环依赖） */
export interface ShellBridgeHost {
  store(): ShellStorePort
  writer(): WebOpWriter
  pusher(): ShellFramePusher
  isSyncing(): boolean
  autoSyncEnabled(): boolean
  epoch(): Promise<number>
  statusData(): Promise<ShellStatusData>
  diagData(): Promise<ShellDiagSnapshot>
  requestSyncNow(): boolean
  setAutoSync(enabled: boolean): Promise<void>
  /** 握手期间尝试做一轮云同步并最多等待 waitMs（返回是否完成一轮） */
  ensureInitialSync(waitMs: number): Promise<boolean>
  /** Web 已写入一批 op（用于触发后续云同步与状态帧） */
  notifyWebPush(appliedSeq: number): void
  /** Web ack 水位（诊断展示） */
  notifyWebAck(appliedSeq: number): void
  log(level: string, msg: string): void
}

/** push 分片缓冲 */
interface ShellPushBufferState {
  batchId: string
  n: number
  parts: string[]
}

/** 进行中的 hydrate 注入 */
interface ShellHydrationState {
  batchId: string
  instanceId: string
  chunks: ShellHydrateChunk[]
  /** 下一个要写入 Web staging 的片索引 */
  next: number
  webVersion: string
}

/** Web ↔ 壳 同步桥 */
export class WebBridge {
  private host: ShellBridgeHost
  private evalPort: ShellEvalPort
  private ready: boolean = false
  private webInstance: string = ''
  private buffers: Map<string, ShellPushBufferState> = new Map<string, ShellPushBufferState>()
  private results: Map<string, string> = new Map<string, string>()
  private resultOrder: string[] = []
  private hydration: ShellHydrationState | null = null
  private hydrating: boolean = false
  private hydrateTimer: number = -1
  /** hydrate 看门狗：Web 侧 reload 中断时兜底 abort，避免 hydrating 永久卡 E_BUSY */
  private hydrateWatchdog: number = -1
  private pendingInstance: string = ''
  private pendingWebVersion: string = ''
  /** 最近一次已完成 hydrate 的 batchId：Web 在最后一步超时重发时幂等返回 ok */
  private lastHydratedBatch: string = ''

  constructor(host: ShellBridgeHost, evalPort: ShellEvalPort) {
    this.host = host
    this.evalPort = evalPort
  }

  /** Web 是否已握手（index 侧诊断用） */
  isReady(): boolean {
    return this.ready
  }

  /** 动作分发入口：返回信封 JSON 字符串（绝不抛） */
  async handle(action: string, raw: string): Promise<string> {
    try {
      if (action === SHELL_ACTION_HELLO) {
        return await this.handleHello(raw)
      }
      if (action === SHELL_ACTION_PUSH) {
        return await this.handlePush(raw)
      }
      if (action === SHELL_ACTION_PULL) {
        return await this.handlePull(raw)
      }
      if (action === SHELL_ACTION_ACK) {
        return await this.handleAck(raw)
      }
      if (action === SHELL_ACTION_STATUS) {
        return await this.handleStatus()
      }
      if (action === SHELL_ACTION_DIAG) {
        return await this.handleDiag()
      }
      if (action === SHELL_ACTION_NOW) {
        return await this.handleNow()
      }
      if (action === SHELL_ACTION_SET_CONFIG) {
        return await this.handleSetConfig(raw)
      }
      if (action === SHELL_ACTION_CONFLICTS) {
        return await this.handleConflicts(raw)
      }
      if (action === SHELL_ACTION_RESOLVE) {
        return await this.handleResolve(raw)
      }
      if (action === SHELL_ACTION_HYDRATE_STEP) {
        return await this.handleHydrateStep(raw)
      }
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'unknown action: ' + action)
    } catch (e) {
      return shellErrEnvelope(SHELL_E_INTERNAL, shellErrText(e as Error))
    }
  }

  /* ─────────────────────────── syncHello ─────────────────────────── */

  private async handleHello(raw: string): Promise<string> {
    const req: ShellHelloReq = raw === '' ? ({} as ShellHelloReq) : (JSON.parse(raw) as ShellHelloReq)
    const protocol: number = req.protocol === undefined ? 0 : req.protocol
    if (protocol !== SHELL_SYNC_PROTOCOL) {
      return shellErrEnvelope(SHELL_E_PROTOCOL, 'protocol mismatch: ' + protocol.toString())
    }
    // D1：webVersion 固定 1，壳只比较主版本，>SHELL_WEB_VERSION 拒绝
    const webVersionNum: number = req.webVersion === undefined ? 0 : req.webVersion
    if (webVersionNum > SHELL_WEB_VERSION) {
      return shellErrEnvelope(SHELL_E_PROTOCOL, 'webVersion too new: ' + webVersionNum.toString())
    }
    const instanceId: string = shellSafeId(req.instanceId === undefined ? '' : req.instanceId)
    if (instanceId === '') {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'instanceId required')
    }
    // D14：Web 发送 localStorage['sg-data-version']（当前 '2'），壳 meta.dataVersion 不一致 → E_DATA_VERSION
    const webVersion: string = req.dataVersion === undefined ? '' : req.dataVersion
    if (webVersion === '') {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'dataVersion required')
    }
    const store: ShellStorePort = this.host.store()
    const storedVersion: string = await store.metaGet(SHELL_META_DATA_VERSION)
    if (storedVersion === '') {
      await store.metaSet(SHELL_META_DATA_VERSION, webVersion)
    } else if (storedVersion !== webVersion) {
      return shellErrEnvelope(SHELL_E_DATA_VERSION,
        'dataVersion mismatch: shell=' + storedVersion + ' web=' + webVersion)
    }
    if (storedVersion === '' && webVersion !== SHELL_SYNC_DATA_VERSION) {
      // 首次握手写入了非预期版本（Web 侧升级未做迁移）：记诊断，仍按 D14 视为不兼容，停同步
      this.host.log('warn', 'web dataVersion ' + webVersion + ' != shell expected ' + SHELL_SYNC_DATA_VERSION)
    }
    const previousInstance: string = await store.metaGet(SHELL_META_WEB_INSTANCE)
    this.webInstance = instanceId
    await store.metaSet(SHELL_META_WEB_INSTANCE, instanceId)
    const docs = await store.listDocsAll()
    const hydratedInstance: string = await store.metaGet(SHELL_META_HYDRATED_INSTANCE)
    // D3：布尔参数可能以 'true'/'false' 字符串传入
    const force: boolean = req.forceHydrate === true || req.forceHydrate === 'true'
    // 任何新的 syncHello 都视为「Web 页面重新开始」：若上一轮 hydrate 还在半途
    // （页面 reload/崩溃/主动重试），先作废并清理 staging，避免旧帧被丢弃后卡死。
    if (this.hydration !== null || this.hydrating) {
      await this.abortHydration('hello restart')
    }
    // needHydrate：壳库为空时一律不 hydrate —— 空快照 {"docs":[]} 会被 Web 判为分片解析失败
    // （client.ts processHydrateFrame: entries.length===0 → failHydrate），且空快照会整体替换
    // Web 集合造成数据丢失。空库的正确方向是 Web → 壳首传（Web 启动 seedFromHashes 会把
    // 本地记录全部标脏并 syncPush 上来）。其余条件：显式 forceHydrate / 新 Web 实例未注入过。
    let needHydrate: boolean = false
    if (docs.length > 0) {
      needHydrate = force || (previousInstance !== instanceId && hydratedInstance !== instanceId)
    } else if (force) {
      this.host.log('warn', 'forceHydrate ignored: shell database is empty, wait for web initial push')
    }
    const status: ShellStatusData = await this.host.statusData()
    const data: ShellHelloData = {
      deviceId: status.deviceId,
      epoch: status.epoch,
      applySeq: status.applySeq,
      pendingOps: status.pendingOps,
      lastSyncAt: status.lastSyncAt,
      peerCount: status.peerCount,
      conflicts: status.conflicts,
      needHydrate: needHydrate,
      cloudAvailable: status.cloudAvailable,
      autoSync: status.autoSync
    }
    this.ready = true
    this.host.pusher().setWebReady(true)
    if (needHydrate) {
      this.pendingInstance = instanceId
      this.pendingWebVersion = webVersion
      this.scheduleHydration()
    } else {
      this.cancelHydration()
    }
    this.host.log('info', 'hello instance=' + instanceId + ' needHydrate=' + needHydrate.toString())
    return shellOkEnvelope(shellHelloJson(data))
  }

  /* ─────────────────────────── syncPush ─────────────────────────── */

  private async handlePush(raw: string): Promise<string> {
    const req: ShellPushChunkReq = JSON.parse(raw) as ShellPushChunkReq
    const batchId: string = shellSafeId(req.batchId === undefined ? '' : req.batchId)
    const index: number = req.i === undefined ? -1 : req.i
    const total: number = req.n === undefined ? 0 : req.n
    const chunk: string = req.chunk === undefined ? '' : req.chunk
    if (batchId === '' || total < 1 || total > 128 || index < 0 || index >= total) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'bad push chunk header')
    }
    if (chunk.length > SHELL_MAX_PUSH_CHUNK_CHARS) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'chunk too large: ' + chunk.length.toString())
    }
    const cached: string | undefined = this.results.get(batchId)
    if (cached !== undefined) {
      return shellOkEnvelope(cached)
    }
    if (this.hydrating) {
      return shellErrEnvelope(SHELL_E_BUSY, 'hydrating')
    }
    let buffer: ShellPushBufferState | undefined = this.buffers.get(batchId)
    if (buffer === undefined) {
      const fresh: ShellPushBufferState = { batchId: batchId, n: total, parts: [] }
      this.buffers.set(batchId, fresh)
      buffer = fresh
    }
    const current: ShellPushBufferState = buffer
    if (current.n !== total) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'chunk total mismatch')
    }
    if (index < current.parts.length) {
      // 重复片（Web 超时重发）：不重复拼接，等确认
      return shellErrEnvelope(SHELL_E_BUSY, 'duplicate chunk')
    }
    if (index > current.parts.length) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'chunk out of order')
    }
    current.parts.push(chunk)
    // Web 正在 push journal：把 hydrate 宽限期往后顺延
    this.resetHydrationGrace()
    if (current.parts.length < current.n) {
      return shellOkEnvelope(shellPushAckJson(batchId, false, 0))
    }
    if (this.host.isSyncing()) {
      return shellErrEnvelope(SHELL_E_BUSY, 'sync in progress')
    }
    const joined: string = current.parts.join('')
    let ops: ShellWebOp[] = []
    try {
      ops = shellParseWebOps(joined)
    } catch (e) {
      this.buffers.delete(batchId)
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'bad push payload: ' + shellErrText(e as Error))
    }
    let result: ShellApplyResult
    try {
      result = await this.host.writer().applyWebOps(ops)
    } catch (e) {
      // D7：整批要么全写要么不写（writer 内部已补偿回滚）；丢弃缓冲，允许 Web 重推
      this.buffers.delete(batchId)
      this.host.log('error', 'web push batch failed: ' + shellErrText(e as Error))
      return shellErrEnvelope(SHELL_E_INTERNAL, 'batch write failed')
    }
    const ack: string = shellPushAckJson(batchId, true, result.applySeq)
    this.rememberResult(batchId, ack)
    this.buffers.delete(batchId)
    this.host.notifyWebPush(result.applySeq)
    this.host.log('info', 'web push applied=' + result.applied.toString() + ' skipped=' + result.skipped.toString())
    return shellOkEnvelope(ack)
  }

  /** 幂等结果窗口（只保留最近 32 个 batchId 的最终响应） */
  private rememberResult(batchId: string, ack: string): void {
    if (!this.results.has(batchId)) {
      this.resultOrder.push(batchId)
    }
    this.results.set(batchId, ack)
    while (this.resultOrder.length > SHELL_PUSH_IDEMPOTENT_WINDOW) {
      const oldest: string = this.resultOrder.shift() ?? ''
      if (oldest !== '') {
        this.results.delete(oldest)
      }
    }
  }

  /* ─────────────────────────── syncPull / syncAck ─────────────────────────── */

  private async handlePull(raw: string): Promise<string> {
    const req: ShellPullReq = raw === '' ? ({} as ShellPullReq) : (JSON.parse(raw) as ShellPullReq)
    const afterSeq: number = shellSafeInt(req.afterSeq === undefined ? 0 : req.afterSeq, 0, 0, 900000000)
    const limit: number = shellSafeInt(req.limit === undefined ? SHELL_DEFAULT_PULL_LIMIT : req.limit,
      SHELL_DEFAULT_PULL_LIMIT, 1, SHELL_MAX_PULL_LIMIT)
    if (this.hydrating) {
      return shellErrEnvelope(SHELL_E_BUSY, 'hydrating')
    }
    const batch = await this.host.writer().buildPull(afterSeq, limit)
    const body: string = '{"seq":' + batch.seq.toString() + ',"items":' + shellPatchesJson(batch.patches) +
      ',"hasMore":' + (batch.hasMore ? 'true' : 'false') + '}'
    return shellOkEnvelope(body)
  }

  private async handleAck(raw: string): Promise<string> {
    const req: ShellAckReq = raw === '' ? ({} as ShellAckReq) : (JSON.parse(raw) as ShellAckReq)
    const appliedSeq: number = req.appliedSeq === undefined ? 0 : req.appliedSeq
    await this.host.store().metaSet(SHELL_META_WEB_ACK_SEQ, appliedSeq.toString())
    this.host.notifyWebAck(appliedSeq)
    return shellOkEnvelope(shellTrueDataJson())
  }

  /* ─────────────────────────── 状态 / 诊断 / 动作 ─────────────────────────── */

  private async handleStatus(): Promise<string> {
    const status: ShellStatusData = await this.host.statusData()
    return shellOkEnvelope(shellStatusJson(status))
  }

  private async handleDiag(): Promise<string> {
    const snapshot: ShellDiagSnapshot = await this.host.diagData()
    return shellOkEnvelope(shellDiagJson(snapshot))
  }

  private async handleNow(): Promise<string> {
    const accepted: boolean = this.host.requestSyncNow()
    return shellOkEnvelope('{"accepted":' + (accepted ? 'true' : 'false') + '}')
  }

  private async handleSetConfig(raw: string): Promise<string> {
    const req: ShellSetConfigReq = raw === '' ? ({} as ShellSetConfigReq) : (JSON.parse(raw) as ShellSetConfigReq)
    if (req.autoSync !== undefined) {
      const enabled: boolean = req.autoSync === true || req.autoSync === 'true'
      await this.host.setAutoSync(enabled)
    }
    return shellOkEnvelope(shellTrueDataJson())
  }

  private async handleConflicts(raw: string): Promise<string> {
    const req: ShellConflictsReq = raw === '' ? ({} as ShellConflictsReq) : (JSON.parse(raw) as ShellConflictsReq)
    const page = shellConflictPage(req.offset === undefined ? 0 : req.offset, req.limit === undefined ? 50 : req.limit)
    const all = await this.host.store().listConflicts()
    const items: ConflictRecord[] = []
    for (let i = page.offset; i < all.length && items.length < page.limit; i += 1) {
      items.push(all[i])
    }
    return shellOkEnvelope(shellConflictsJson(all.length, items))
  }

  private async handleResolve(raw: string): Promise<string> {
    const req: ShellResolveReq = JSON.parse(raw) as ShellResolveReq
    const conflictId: string = req.conflictId === undefined ? '' : req.conflictId
    const choice: string = req.choice === undefined ? '' : req.choice
    if (conflictId === '' || conflictId.length > 128) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'conflictId required')
    }
    if (choice !== 'local' && choice !== 'remote' && choice !== 'both') {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'bad choice: ' + choice)
    }
    const found: boolean = await this.host.writer().resolveConflict(conflictId, choice)
    if (!found) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'conflict not found')
    }
    const applySeq: number = await this.host.store().maxOplogSeq()
    this.host.log('info', 'conflict resolved ' + conflictId + ' choice=' + choice)
    return shellOkEnvelope(shellResolveDataJson(applySeq))
  }

  /* ─────────────────────────── hydrate 流控 ─────────────────────────── */

  /** 安排一次 hydrate：等 Web 先把 journal push 上来（来一条 push 就顺延） */
  private scheduleHydration(): void {
    if (this.hydrateTimer !== -1) {
      clearTimeout(this.hydrateTimer)
    }
    this.hydrateTimer = setTimeout(() => {
      this.hydrateTimer = -1
      void this.beginHydration()
    }, SHELL_HYDRATE_GRACE_MS)
  }

  private resetHydrationGrace(): void {
    if (this.pendingInstance !== '' && this.hydration === null && !this.hydrating) {
      this.scheduleHydration()
    }
  }

  private cancelHydration(): void {
    if (this.hydrateTimer !== -1) {
      clearTimeout(this.hydrateTimer)
      this.hydrateTimer = -1
    }
  }

  /** hydrate 看门狗：每次写片/确认后重置；Web 侧中断（reload/崩溃）超时后作废本轮 */
  private armHydrateWatchdog(): void {
    this.clearHydrateWatchdog()
    this.hydrateWatchdog = setTimeout(() => {
      this.hydrateWatchdog = -1
      void this.onHydrateWatchdog()
    }, SHELL_HYDRATE_IDLE_TIMEOUT_MS)
  }

  private clearHydrateWatchdog(): void {
    if (this.hydrateWatchdog !== -1) {
      clearTimeout(this.hydrateWatchdog)
      this.hydrateWatchdog = -1
    }
  }

  private async onHydrateWatchdog(): Promise<void> {
    if (this.hydration === null && !this.hydrating) {
      return
    }
    this.host.log('warn', 'hydrate idle timeout, abort current batch')
    await this.abortHydration('idle timeout')
  }

  /**
   * 作废进行中的 hydrate：清定时器/看门狗 + 尽力清掉 Web staging 分片键 +
   * 复位 hydrating。之后 Web 再 syncHello（needHydrate 仍为 true 或 forceHydrate）
   * 会重新走一轮；不清「已注入」标记，因此已完成过的 hydrate 不会被误重放。
   */
  async abortHydration(reason: string): Promise<void> {
    this.clearHydrateWatchdog()
    this.cancelHydration()
    const state: ShellHydrationState | null = this.hydration
    this.hydration = null
    this.hydrating = false
    this.pendingInstance = ''
    if (state === null) {
      return
    }
    this.host.log('warn', 'hydrate aborted: ' + reason + ' batch=' + state.batchId)
    // 清理 staging 分片键（best-effort，失败不影响状态机复位）
    for (let i = 0; i < state.chunks.length; i++) {
      const key: string = shellHydrateKey(state.batchId, i)
      await this.evalPort.evalScript('localStorage.removeItem(' + shellJsonString(key) + ')')
    }
  }

  /** 页面销毁时释放桥的定时器（避免 hydrate 计时器泄漏） */
  dispose(): void {
    this.clearHydrateWatchdog()
    this.cancelHydration()
    this.hydration = null
    this.hydrating = false
  }

  /** 生成全量快照并写第 0 片，然后推 hydrate 帧 */
  private async beginHydration(): Promise<void> {
    const instanceId: string = this.pendingInstance
    if (instanceId === '' || this.hydration !== null) {
      return
    }
    this.hydrating = true
    try {
      // 先争取拉一轮云端，保证快照含其他设备的最新数据（失败不阻塞）
      await this.host.ensureInitialSync(SHELL_HYDRATE_WAIT_SYNC_MS)
      const batchId: string = 'h' + Date.now().toString()
      const chunks: ShellHydrateChunk[] = await this.host.writer()
        .buildHydrateChunks(batchId, instanceId, SHELL_MAX_HYDRATE_CHUNK_BYTES)
      const state: ShellHydrationState = {
        batchId: batchId,
        instanceId: instanceId,
        chunks: chunks,
        next: 0,
        webVersion: this.pendingWebVersion
      }
      this.hydration = state
      const written: boolean = await this.writeChunk(0)
      if (!written) {
        this.hydration = null
        this.hydrating = false
        this.clearHydrateWatchdog()
        this.host.log('error', 'hydrate staging write failed')
        return
      }
      state.next = 1
      const pushed: boolean = await this.host.pusher().pushHydrate(batchId, 0, chunks.length)
      if (!pushed) {
        this.host.log('warn', 'hydrate frame not delivered, web will pull instead')
      }
      if (state.next >= chunks.length) {
        // 只有 1 片：Web 收到最后一片后直接 finishHydrate，不会再发 syncHydrateStep
        await this.finalizeHydration(state)
        return
      }
      this.armHydrateWatchdog()
      this.host.log('info', 'hydrate start batch=' + batchId + ' chunks=' + chunks.length.toString())
    } catch (e) {
      this.hydration = null
      this.hydrating = false
      this.clearHydrateWatchdog()
      this.host.log('error', 'hydrate failed: ' + shellErrText(e as Error))
    }
  }

  /** 把第 index 片写进 Web 的 localStorage staging 键 */
  private async writeChunk(index: number): Promise<boolean> {
    const state: ShellHydrationState | null = this.hydration
    if (state === null || index < 0 || index >= state.chunks.length) {
      return false
    }
    const chunkJson: string = shellHydrateChunkJson(state.chunks[index])
    const key: string = shellHydrateKey(state.batchId, index)
    const script: string = shellSetLocalStorageScript(key, chunkJson)
    // D6：注入失败重试 2 次，仍失败由调用方返回 E_INTERNAL（Web 放弃本次 hydrate，不 reload）
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const ok: boolean = await this.evalPort.evalScript(script)
      if (ok) {
        return true
      }
    }
    return false
  }

  /**
   * syncHydrateStep：Web 读完第 i 片后请求下一片。
   * 语义：req.i = 「我已消费并准备好读取的下一片索引」；`state.next` = 下一个要写入 staging 的片索引
   * （beginHydration 写完第 0 片后 next=1）。故：
   * - i < next：重复 step（超时重发）→ 幂等 ok；
   * - i !== next：乱序 → E_BAD_REQUEST；
   * - next < chunks.length：写第 i 片 + 推 hydrate 帧；
   * - 否则（全部片已写完）：落「已注入」标记，Web reload 后的 hello 不再 needHydrate。
   */
  private async handleHydrateStep(raw: string): Promise<string> {
    const req: ShellHydrateStepReq = JSON.parse(raw) as ShellHydrateStepReq
    const batchId: string = shellSafeId(req.batchId === undefined ? '' : req.batchId)
    const index: number = req.i === undefined ? -1 : req.i
    const state: ShellHydrationState | null = this.hydration
    if (state === null) {
      // 最后一步已落标记但 Web 超时重发：幂等
      if (batchId !== '' && batchId === this.lastHydratedBatch) {
        return shellOkEnvelope(shellTrueDataJson())
      }
      return shellErrEnvelope(SHELL_E_NOT_READY, 'no hydrate in progress')
    }
    if (state.batchId !== batchId) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'batchId mismatch')
    }
    if (index < state.next) {
      return shellOkEnvelope(shellTrueDataJson())
    }
    if (index !== state.next) {
      return shellErrEnvelope(SHELL_E_BAD_REQUEST, 'hydrate step out of order')
    }
    if (state.next < state.chunks.length) {
      const written: boolean = await this.writeChunk(state.next)
      if (!written) {
        return shellErrEnvelope(SHELL_E_INTERNAL, 'hydrate staging write failed')
      }
      state.next += 1
      await this.host.pusher().pushHydrate(state.batchId, index, state.chunks.length)
      if (state.next >= state.chunks.length) {
        // 最后一片：Web 收到后直接 finishHydrate 并 reload，不会回发 step，壳侧就地落标记
        await this.finalizeHydration(state)
        return shellOkEnvelope(shellTrueDataJson())
      }
      this.armHydrateWatchdog()
      return shellOkEnvelope(shellTrueDataJson())
    }
    // 兜底（理论上不可达）：全部片已写完，就地落标记
    await this.finalizeHydration(state)
    return shellOkEnvelope(shellTrueDataJson())
  }

  /**
   * 结束本轮 hydrate：落「已注入」标记并清状态。
   * 由壳侧在推完最后一片时就地调用（Web 收到末片会直接 finishHydrate，不发最后一次 step），
   * 这样 reload 后的 syncHello 不再 needHydrate，也不会残留到看门狗超时。
   */
  private async finalizeHydration(state: ShellHydrationState): Promise<void> {
    this.clearHydrateWatchdog()
    const store: ShellStorePort = this.host.store()
    await store.metaSet(SHELL_META_HYDRATED_INSTANCE, state.instanceId)
    await store.metaSet(SHELL_META_HYDRATED_AT, new Date().toISOString())
    this.lastHydratedBatch = state.batchId
    this.hydration = null
    this.hydrating = false
    this.pendingInstance = ''
    this.host.log('info', 'hydrate done batch=' + state.batchId)
  }
}

/* ─────────────────────────── 局部辅助 ─────────────────────────── */

/** 错误文本 */
function shellErrText(e: Error): string {
  if (e === null || e === undefined) {
    return 'internal error'
  }
  if (e.message !== undefined && e.message !== '') {
    return e.message
  }
  return 'internal error'
}
