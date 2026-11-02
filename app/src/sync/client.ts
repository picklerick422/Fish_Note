/**
 * 增量同步 v2 · Web 端同步客户端（纯逻辑状态机）
 *
 * 职责（DESIGN §7.4、BRIDGE-v2 §6）：
 *  1. 握手 syncHello → 判断 needHydrate → 批量 hydrate / 进入稳态；
 *  2. 监听壳→Web 帧（window.__fishsync 由 syncBridge 转发进来），应用 patch 并 ack；
 *  3. 本地 store 变更 → 与「已发送基线」diff → 防抖批量 syncPush（journal 写前日志 + 分片）；
 *  4. 错误码分策略重试（E_NOT_READY/E_BUSY 退避，E_NO_CLOUD/E_DATA_VERSION/E_PROTOCOL 停自动同步）；
 *  5. 编辑守卫：正在编辑的正文延后应用，失焦后补应用；
 *  6. hydrate：逐片读 staging → 内存累积 → 一次性写回 → flush → 标记 → reload。
 *
 * 所有外部依赖（桥、store 读写、journal、guard、存储、定时器、UI 回调）均注入，
 * 本文件不 import React / zustand / 浏览器 API，可在 Node 里用桩完整驱动测试。
 */
import type {
  ConflictChoice,
  EntityRecord,
  FieldMap,
  HelloResult,
  JournalOp,
  PushOp,
  SyncConflict,
  SyncDiagnostics,
  SyncPatch,
  SyncStatus,
} from './types.ts'
import {
  BRIDGE_TIMEOUT_MS,
  DEFAULT_DATA_VERSION,
  FRAME_QUEUE_MAX,
  HYDRATE_AT_KEY,
  PULL_LIMIT_DEFAULT,
  PULL_LIMIT_MAX,
  PULL_LOOP_MAX,
  PUSH_CHUNK_MAX_CHARS,
  SYNC_PROTOCOL,
  classifyError,
  encodeFieldValue,
  hydrateStagingKey,
  isRecord,
  parseFrame,
  parseHydrateChunk,
  retryDelayMs,
  unwrapEnvelope,
} from './types.ts'
import type { EntityDef, StoreKey } from './registry.ts'
import {
  ENTITY_DEFS,
  diffAgainstBaseline,
  encodeRecordFields,
  getEntityDef,
  idOfRecord,
  isTombstoned,
  recordKey,
} from './registry.ts'
import type { JournalApi } from './journal.ts'
import type { EditGuard } from './guard.ts'
import type { AppliedRecord, ApplyResult, ApplyStoreAdapter } from './apply.ts'
import { applyHydrateSnapshot, applyPatches } from './apply.ts'
import type { HydrateEntry } from './types.ts'

/** 客户端本地状态键（契约未定义；只存 lastPulledSeq/rev，不带 sg- 前缀，见报告契约缺口） */
export const CLIENT_STATE_KEY = 'fishnote-sync-client'
/** 单批 push 最大 op 数（DESIGN §7.4：≤32 条/批） */
export const PUSH_BATCH_MAX_OPS = 32
/** 一个动作最多重试次数按 policy.maxRetries 执行，这里只是兜底上限 */
const RETRY_HARD_CAP = 8

export interface BridgeError {
  code: string
  msg: string
}

/** 桥调用适配器：Web 侧 = shellBridge + 信封解包；测试 = 脚本化桩 */
export interface SyncTransport {
  /** 调壳动作，返回原始响应（壳返回 JSON 字符串或对象均可；网络/超时失败抛错亦可） */
  call(action: string, params?: Record<string, string | number>, timeoutMs?: number): Promise<unknown>
}

/** 客户端 UI 视图状态（zustand 镜像，状态卡/冲突中心/诊断面板直接消费） */
export interface SyncViewState {
  phase: 'disabled' | 'starting' | 'idle' | 'syncing' | 'hydrating' | 'error'
  /** 状态卡主文案：已同步 12:03 / 同步中 / 3 条待发 / 2 处冲突 / 云空间不可用 / 两端版本不一致 */
  text: string
  /** 错误横幅文案（无错误为 null） */
  banner: string | null
  ready: boolean
  deviceId: string | null
  lastSyncAt: number | null
  pendingOps: number
  conflicts: number
  peerCount: number
  cloudAvailable: boolean
  autoSync: boolean
  paused: boolean
  lastError: string | null
  /** 编辑守卫推迟的 patch 数（角标/提示） */
  deferred: number
  diagnostics: SyncDiagnostics | null
  status: SyncStatus | null
}

export interface SyncClientOptions {
  transport: SyncTransport
  adapters: Partial<Record<StoreKey, ApplyStoreAdapter>>
  /** 读某实体的当前记录（集合=数组；单例=[record]）；未知/不存在返回 [] */
  readEntity(entity: string): EntityRecord[]
  journal: JournalApi
  guard: EditGuard
  storage: {
    getItem(key: string): string | null
    setItem(key: string, value: string): void
    removeItem(key: string): void
  }
  /** 数据版本：localStorage['sg-data-version']，缺省 '2' */
  getDataVersion?: () => string
  /** Web 版本号（syncHello.webVersion） */
  getWebVersion?: () => number
  /** 本实例 id（syncHello.instanceId；每次 Web 启动随机，用于配对/诊断） */
  getInstanceId: () => string
  now?: () => number
  schedule?: (fn: () => void, ms: number) => unknown
  cancel?: (handle: unknown) => void
  /** 视图状态变化回调（接 useSyncStore） */
  onStateChange?: (state: SyncViewState) => void
  /** 一次 apply 提交后回调（Web 侧 flush 本地持久化） */
  onPatchesApplied?: (result: ApplyResult, hydrate: boolean) => void
  /** 冲突/推迟提示 */
  onNotice?: (kind: 'conflict' | 'deferred' | 'error' | 'info', message: string) => void
  /** hydrate 完成：Web 侧落标记 + location.reload() */
  onHydrateDone?: () => void
  /** 本地变更扫描/轮询间隔（缺省 1500ms / 30000ms） */
  scanIntervalMs?: number
  pollIntervalMs?: number
  /** push 防抖（缺省 1000ms） */
  pushDebounceMs?: number
}

export interface SyncClient {
  start(): Promise<void>
  stop(): void
  syncNow(): Promise<void>
  setAutoSync(enabled: boolean): Promise<void>
  refreshStatus(): Promise<void>
  loadConflicts(offset?: number, limit?: number): Promise<SyncConflict[]>
  resolveConflict(id: string, choice: ConflictChoice): Promise<void>
  refreshDiagnostics(): Promise<SyncDiagnostics | null>
  /** 壳→Web 帧入口：window.__fishsync(json) 把原始值交给它 */
  handleFrame(raw: unknown): void
  /** 本地变更扫描（store.subscribe 或定时器触发） */
  scanLocalChanges(): void
  getState(): SyncViewState
  isStarted(): boolean
}

/* ---------------- 可单独测试的纯函数 ---------------- */

/** 一条本地记录快照（entity + id + 记录体 + 集合内下标） */
export interface LocalRecord {
  entity: string
  id: string
  record: EntityRecord
  /** 集合内数组下标（契约 D15②：notebook.sort 取位置；单例/缺失为 undefined） */
  index?: number
}

export interface DiffLocalOptions {
  /** 已发送基线：recordKey(entity,id) → 上次同步的编码字段 */
  baseline: ReadonlyMap<string, FieldMap>
  /** 取某记录的本地递增修订号（实现方保证单调） */
  nextRev: (key: string) => number
  maxOps?: number
}

/**
 * 本地记录 → 待推送 ops（只含变更字段）。
 * - 基线不存在 = 新记录：带 immutable 字段（createdAt）；
 * - 墓碑记录：只发 deleted:true（契约示例形状），字段不重复发；
 * - 超出 maxOps 的余量留给下一轮（返回值只有 ops，调用方保留基线未推进的记录）。
 */
export function diffLocalRecords(defs: readonly EntityDef[], records: readonly LocalRecord[], options: DiffLocalOptions): PushOp[] {
  const ops: PushOp[] = []
  const maxOps = options.maxOps ?? PUSH_BATCH_MAX_OPS
  const known = new Set(defs.map((def) => def.name))
  for (const { entity, id, record, index } of records) {
    if (ops.length >= maxOps) break
    if (!known.has(entity)) continue
    const def = getEntityDef(entity)
    if (!def || !def.local) continue
    if (!id) continue
    const key = recordKey(entity, id)
    const base = options.baseline.get(key)
    if (isTombstoned(record)) {
      // 已同步过的墓碑不重复发；基线里没有也发一次（本地先删后同步的场景）
      if (base && base.deletedAt === encodeFieldValue(record.deletedAt) && Object.keys(base).length > 0) continue
      ops.push({ entity, id, deleted: true, rev: options.nextRev(key) })
      continue
    }
    const fields = diffAgainstBaseline(def, base, record, { includeImmutable: !base, index })
    if (!fields) continue
    ops.push({ entity, id, fields, rev: options.nextRev(key) })
  }
  return ops
}

/** 本地已被物理删除（store 里不见了）但基线还记得的记录 → 补发墓碑 */
export function diffRemovedRecords(
  defs: readonly EntityDef[],
  records: readonly LocalRecord[],
  baseline: ReadonlyMap<string, FieldMap>,
  nextRev: (key: string) => number,
  maxOps = PUSH_BATCH_MAX_OPS,
): PushOp[] {
  const present = new Set(records.map((item) => recordKey(item.entity, item.id)))
  const known = new Set(defs.map((def) => def.name))
  const ops: PushOp[] = []
  for (const [key, fields] of baseline) {
    if (ops.length >= maxOps) break
    if (present.has(key)) continue
    if (fields.deletedAt !== undefined) continue // 已标记墓碑，无需补发
    const sep = key.indexOf('\u0000')
    if (sep <= 0) continue
    const entity = key.slice(0, sep)
    if (!known.has(entity)) continue
    const id = key.slice(sep + 1)
    const def = getEntityDef(entity)
    if (!def || !def.local || def.collection === null) continue
    ops.push({ entity, id, deleted: true, rev: nextRev(key) })
  }
  return ops
}

/**
 * 把 push 载荷切成 ≤maxChars 的字符片（契约 D8）。
 *
 * 规则（与壳侧约定）：先整体 `JSON.stringify({ops})`，再按**码点安全**的字符切片；
 * 壳按 `i` 顺序把各片**字符串拼接**后一次 `JSON.parse`（不逐片 parse）。
 * 因此切点可以落在 JSON 令牌中间、甚至字符串字面量内部，单个字段再大也能分片。
 * 唯一要避免的是把 UTF-16 代理对（emoji 等）切成两半：runJavaScript 的参数按 UTF-8
 * 传输，孤立代理项会被替换成 U+FFFD，导致拼接后的 JSON 损坏。
 */
export function chunkPushPayload(payload: { ops: PushOp[] }, maxChars = PUSH_CHUNK_MAX_CHARS): string[] {
  const ops = payload.ops
  if (!Array.isArray(ops) || ops.length === 0) return []
  const full = JSON.stringify({ ops })
  const limit = Math.max(1, Math.floor(maxChars))
  if (full.length <= limit) return [full]
  const chunks: string[] = []
  let buffer = ''
  // for...of 按码点迭代：`char` 对代理对是 2 个 code unit，天然不会切在代理对中间
  for (const char of full) {
    if (buffer.length > 0 && buffer.length + char.length > limit) {
      chunks.push(buffer)
      buffer = ''
    }
    buffer += char
  }
  if (buffer.length > 0) chunks.push(buffer)
  return chunks
}

/** 状态卡主文案：已同步 12:03 · 3 条待发 · 2 处冲突 / 云空间不可用 / 两端版本不一致 */
export function buildStateText(state: {
  phase: SyncViewState['phase']
  lastSyncAt: number | null
  pendingOps: number
  conflicts: number
  banner: string | null
  paused: boolean
  deferred: number
}): string {
  if (state.phase === 'disabled') return '未启用'
  if (state.banner) return state.banner
  if (state.phase === 'starting') return '连接中…'
  if (state.phase === 'hydrating') return '正在恢复数据…'
  if (state.phase === 'syncing') return '同步中…'
  if (state.paused) return '同步已暂停'
  const parts = [state.lastSyncAt ? `已同步 ${formatClock(state.lastSyncAt)}` : '等待同步']
  if (state.pendingOps > 0) parts.push(`${state.pendingOps} 条待发`)
  if (state.conflicts > 0) parts.push(`${state.conflicts} 处冲突`)
  if (state.deferred > 0) parts.push(`${state.deferred} 处待合并`)
  return parts.join(' · ')
}

function formatClock(timestamp: number): string {
  const date = new Date(timestamp)
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/* ---------------- 启动期自检（哈希） ---------------- */

/** 记录哈希键（契约未定义；只存 key→hash，体积远小于全量基线，见报告） */
export const SYNC_HASHES_KEY = 'fishnote-sync-hashes'

/** FNV-1a 32 位：只用于「记录是否与上次同步一致」的判等，不用于安全场景 */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16)
}

/** 记录内容哈希：覆盖全部可同步字段 + immutable（createdAt），用于离线编辑判定 */
export function recordHash(def: EntityDef, record: EntityRecord, index?: number): string {
  const fields = encodeRecordFields(def, record, { includeImmutable: true, index })
  const names = Object.keys(fields).sort()
  return fnv1a(names.map((name) => `${name}:${fields[name]}`).join('\n'))
}

/* ---------------- 客户端 ---------------- */

export function createSyncClient(options: SyncClientOptions): SyncClient {
  const now = options.now ?? (() => Date.now())
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => setTimeout(fn, ms) as unknown)
  const cancel = options.cancel ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const scanIntervalMs = options.scanIntervalMs ?? 1500
  const pollIntervalMs = options.pollIntervalMs ?? 30000
  const pushDebounceMs = options.pushDebounceMs ?? 1000
  const dataVersionOf = options.getDataVersion ?? (() => options.storage.getItem('sg-data-version') ?? DEFAULT_DATA_VERSION)
  const webVersionOf = options.getWebVersion ?? (() => 1)

  /* ---- 运行时状态 ---- */
  let started = false
  let ready = false
  let hydrating = false
  let phase: SyncViewState['phase'] = 'disabled'
  let banner: string | null = null
  let paused = false
  let lastError: string | null = null
  let deviceId: string | null = null
  let lastSyncAt: number | null = null
  let conflicts = 0
  let peerCount = 0
  let cloudAvailable = true
  let autoSync = true
  let diagnostics: SyncDiagnostics | null = null
  let status: SyncStatus | null = null
  let epoch: number | null = null

  /** 已发送基线：recordKey → 已同步的编码字段 */
  const baseline = new Map<string, FieldMap>()
  /** 启动期自检哈希：recordKey → 上次同步完成时的记录哈希 */
  const hashes = new Map<string, string>()
  /** 待推送队列：recordKey → op（同记录多次编辑合并字段） */
  const pending = new Map<string, PushOp>()
  let lastAppliedSeq = 0
  let revCounter = 0
  let batchCounter = 0
  let hydrateSeqBase: number | null = null
  let hydrateWatchdog: unknown = null
  let hydrateCtx: { batchId: string; n: number; entries: HydrateEntry[] } | null = null
  let hydrateAttempts = 0

  let hashSaveTimer: unknown = null
  let scanTimer: unknown = null
  let pollTimer: unknown = null
  let pushTimer: unknown = null
  let chain: Promise<void> = Promise.resolve()
  const inbox: unknown[] = []

  /* ---- 状态渲染 ---- */
  function renderState(): SyncViewState {
    const statePhase: SyncViewState['phase'] = started ? phase : 'disabled'
    return {
      phase: statePhase,
      text: buildStateText({
        phase: statePhase,
        lastSyncAt,
        pendingOps: pending.size,
        conflicts,
        banner,
        paused,
        deferred: options.guard.size(),
      }),
      banner,
      ready,
      deviceId,
      lastSyncAt,
      pendingOps: pending.size,
      conflicts,
      peerCount,
      cloudAvailable,
      autoSync,
      paused,
      lastError,
      deferred: options.guard.size(),
      diagnostics,
      status,
    }
  }

  function emit(): void {
    options.onStateChange?.(renderState())
  }

  /* ---- 本地持久化（客户端私有键，不带 sg-） ---- */
  function loadClientState(): void {
    try {
      const raw = options.storage.getItem(CLIENT_STATE_KEY)
      if (!raw) return
      const value: unknown = JSON.parse(raw)
      if (!isRecord(value)) return
      if (typeof value.lastPulledSeq === 'number') lastAppliedSeq = value.lastPulledSeq
      if (typeof value.rev === 'number') revCounter = value.rev
      if (typeof value.epoch === 'number') epoch = value.epoch
    } catch {
      /* 坏数据忽略 */
    }
  }

  function saveClientState(): void {
    try {
      options.storage.setItem(CLIENT_STATE_KEY, JSON.stringify({ lastPulledSeq: lastAppliedSeq, rev: revCounter, epoch }))
    } catch {
      /* 配额满时忽略（不阻断同步） */
    }
  }

  function loadHashes(): void {
    try {
      const raw = options.storage.getItem(SYNC_HASHES_KEY)
      if (!raw) return
      const value: unknown = JSON.parse(raw)
      if (!isRecord(value)) return
      for (const [key, hash] of Object.entries(value)) {
        if (typeof hash === 'string') hashes.set(key, hash)
      }
    } catch {
      /* 坏数据忽略 */
    }
  }

  function saveHashes(): void {
    try {
      const obj: Record<string, string> = {}
      for (const [key, hash] of hashes) obj[key] = hash
      options.storage.setItem(SYNC_HASHES_KEY, JSON.stringify(obj))
    } catch {
      /* 忽略 */
    }
  }

  function scheduleSaveHashes(): void {
    if (hashSaveTimer !== null) cancel(hashSaveTimer)
    hashSaveTimer = schedule(() => {
      hashSaveTimer = null
      saveHashes()
    }, 2000)
  }

  function nextRev(): number {
    revCounter += 1
    return revCounter
  }

  /* ---- 读本地 ---- */

  /** 记录在集合里的当前下标（契约 D15②：notebook.sort 取数组位置；单例/找不到返回 undefined） */
  function indexOfRecord(def: EntityDef, record: EntityRecord): number | undefined {
    if (def.collection === null) return undefined
    const id = idOfRecord(def, record)
    if (!id) return undefined
    try {
      const index = options.readEntity(def.name).findIndex((item) => isRecord(item) && idOfRecord(def, item) === id)
      return index >= 0 ? index : undefined
    } catch {
      return undefined
    }
  }

  function collectLocalRecords(): LocalRecord[] {
    const out: LocalRecord[] = []
    for (const def of ENTITY_DEFS) {
      if (!def.local) continue
      let list: EntityRecord[] = []
      try {
        list = options.readEntity(def.name)
      } catch {
        list = []
      }
      for (let index = 0; index < list.length; index++) {
        const record = list[index]
        if (!isRecord(record)) continue
        const id = idOfRecord(def, record)
        if (!id) continue
        out.push({ entity: def.name, id, record, index: def.collection === null ? undefined : index })
      }
    }
    return out
  }

  function findLocalRecord(entity: string, id: string): EntityRecord | undefined {
    const def = getEntityDef(entity)
    if (!def) return undefined
    try {
      return options.readEntity(entity).find((record) => isRecord(record) && idOfRecord(def, record) === id)
    } catch {
      return undefined
    }
  }

  /** 启动期自检：哈希一致 → 建立内存基线；不一致/缺失 → 整条记录入队（离线编辑不丢） */
  function seedFromHashes(records: readonly LocalRecord[]): void {
    const present = new Set<string>()
    for (const { entity, id, record, index } of records) {
      const def = getEntityDef(entity)
      if (!def || !def.local) continue
      const key = recordKey(entity, id)
      present.add(key)
      const stored = hashes.get(key)
      if (stored !== undefined && stored === recordHash(def, record, index)) {
        baseline.set(key, encodeRecordFields(def, record, { includeImmutable: true, index }))
        continue
      }
      if (isTombstoned(record)) {
        pending.set(key, { entity, id, deleted: true, rev: nextRev() })
        continue
      }
      const fields = encodeRecordFields(def, record, { includeImmutable: stored === undefined, index })
      if (Object.keys(fields).length === 0) continue
      pending.set(key, { entity, id, fields, rev: nextRev() })
    }
    // 哈希里存在、本地已物理删除的记录 → 补墓碑
    for (const key of [...hashes.keys()]) {
      if (present.has(key)) continue
      const sep = key.indexOf('\u0000')
      if (sep <= 0) continue
      const entity = key.slice(0, sep)
      const id = key.slice(sep + 1)
      const def = getEntityDef(entity)
      if (!def || !def.local || def.collection === null) continue
      pending.set(key, { entity, id, deleted: true, rev: nextRev() })
    }
  }

  /** journal 恢复：崩溃前没 ack 的编辑按字段名从当前 store 现读值重发 */
  function recoverJournal(): void {
    const data = options.journal.read()
    if (!data) return
    for (const op of data.ops) {
      const def = getEntityDef(op.entity)
      if (!def || !def.local) continue
      const key = recordKey(op.entity, op.id)
      const record = findLocalRecord(op.entity, op.id)
      if (!record) {
        pending.set(key, { entity: op.entity, id: op.id, deleted: true, rev: nextRev() })
        continue
      }
      const index = indexOfRecord(def, record)
      // journal 只存字段名：按当前记录重新编码（含 D15 原生结构映射，report.dateFrom/dateTo 可重建）
      const fields =
        op.fields.length > 0
          ? encodeRecordFields(def, record, { fieldNames: op.fields, includeImmutable: true, index })
          : encodeRecordFields(def, record, { index })
      if (Object.keys(fields).length === 0) continue
      const recovered: PushOp = { entity: op.entity, id: op.id, fields, rev: nextRev() }
      if (isTombstoned(record)) {
        pending.set(key, { entity: op.entity, id: op.id, deleted: true, rev: recovered.rev })
      } else {
        pending.set(key, mergeOp(pending.get(key), recovered))
      }
    }
    // 已重新入队，旧 batch 清账（哈希自检兜底，不会丢编辑）
    options.journal.clear(data.batchId)
  }

  /* ---- 基线/哈希推进 ---- */
  function updateHash(entity: string, id: string, record: EntityRecord | undefined): void {
    const def = getEntityDef(entity)
    if (!def) return
    const key = recordKey(entity, id)
    if (!record) {
      hashes.delete(key)
    } else {
      hashes.set(key, recordHash(def, record, indexOfRecord(def, record)))
    }
    scheduleSaveHashes()
  }

  function markSent(ops: readonly PushOp[]): void {
    for (const op of ops) {
      const def = getEntityDef(op.entity)
      if (!def) continue
      const key = recordKey(op.entity, op.id)
      const record = findLocalRecord(op.entity, op.id)
      if (!record) {
        hashes.delete(key)
        baseline.set(key, { deletedAt: '"removed"' })
        scheduleSaveHashes()
        continue
      }
      updateHash(op.entity, op.id, record)
      if (op.deleted) {
        const deletedAt = typeof record.deletedAt === 'string' ? record.deletedAt : new Date(now()).toISOString()
        baseline.set(key, { deletedAt: encodeFieldValue(deletedAt) })
      } else {
        baseline.set(key, { ...(baseline.get(key) ?? {}), ...(op.fields ?? {}) })
      }
    }
  }

  function markApplied(records: readonly AppliedRecord[]): void {
    for (const rec of records) {
      const def = getEntityDef(rec.entity)
      if (!def) continue
      const key = recordKey(rec.entity, rec.id)
      const next: FieldMap = { ...(baseline.get(key) ?? {}), ...rec.fields }
      if (rec.deletedAt) next.deletedAt = encodeFieldValue(rec.deletedAt)
      baseline.set(key, next)
      hashes.set(key, recordHash(def, rec.record, indexOfRecord(def, rec.record)))
    }
    if (records.length > 0) scheduleSaveHashes()
  }

  /* ---- 桥调用 / 诊断 ---- */
  type CallOutcome = { ok: true; data: unknown } | { ok: false; err: BridgeError }

  function errorText(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
  }

  async function call(action: string, params?: Record<string, string | number>): Promise<CallOutcome> {
    let raw: unknown
    try {
      raw = await options.transport.call(action, params, BRIDGE_TIMEOUT_MS)
    } catch (error) {
      return { ok: false, err: { code: 'E_INTERNAL', msg: errorText(error) } }
    }
    const unwrapped = unwrapEnvelope(raw)
    if (unwrapped.ok) return { ok: true, data: unwrapped.data }
    return { ok: false, err: unwrapped.err }
  }

  function addDiagError(code: string, msg: string): void {
    const list = diagnostics?.errors ? [...diagnostics.errors] : []
    list.push({ at: now(), code, msg })
    while (list.length > 50) list.shift()
    diagnostics = { ...(diagnostics ?? {}), errors: list }
    lastError = `${code}: ${msg}`
  }

  function pauseWith(err: BridgeError | null, bannerText: string | null): void {
    paused = true
    phase = 'error'
    if (bannerText) banner = bannerText
    if (err) addDiagError(err.code, err.msg)
    emit()
  }

  function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      schedule(() => resolve(), ms)
    })
  }

  function enqueue(task: () => Promise<void> | void): void {
    chain = chain.then(task).catch((error: unknown) => {
      addDiagError('E_INTERNAL', errorText(error))
      emit()
    })
  }

  /* ---- 握手 ---- */
  function readHello(data: unknown): { ok: true; hello: HelloResult } | { ok: false; err: BridgeError } {
    if (!isRecord(data)) return { ok: false, err: { code: 'E_PROTOCOL', msg: 'syncHello 返回为空' } }
    const hello: HelloResult = {
      deviceId: typeof data.deviceId === 'string' ? data.deviceId : '',
      epoch: typeof data.epoch === 'number' ? data.epoch : 0,
      protocol: typeof data.protocol === 'number' ? data.protocol : SYNC_PROTOCOL,
      applySeq: typeof data.applySeq === 'number' ? data.applySeq : 0,
      pendingOps: typeof data.pendingOps === 'number' ? data.pendingOps : 0,
      lastSyncAt: typeof data.lastSyncAt === 'number' ? data.lastSyncAt : undefined,
      peerCount: typeof data.peerCount === 'number' ? data.peerCount : 0,
      conflicts: typeof data.conflicts === 'number' ? data.conflicts : 0,
      needHydrate: data.needHydrate === true,
      cloudAvailable: data.cloudAvailable !== false,
      autoSync: data.autoSync !== false,
    }
    if (hello.protocol !== SYNC_PROTOCOL) {
      return { ok: false, err: { code: 'E_PROTOCOL', msg: `壳协议版本 ${hello.protocol} ≠ ${SYNC_PROTOCOL}` } }
    }
    return { ok: true, hello }
  }

  async function doHello(force: boolean): Promise<{ ok: true; hello: HelloResult } | { ok: false; err: BridgeError }> {
    const params: Record<string, string | number> = {
      webVersion: webVersionOf(),
      protocol: SYNC_PROTOCOL,
      dataVersion: dataVersionOf(),
      localSeq: lastAppliedSeq,
      instanceId: options.getInstanceId(),
    }
    // 传输层 params 只允许 string|number（契约缺口，见报告）
    if (force) params.forceHydrate = 'true'
    const outcome = await call('syncHello', params)
    if (!outcome.ok) return outcome
    return readHello(outcome.data)
  }

  function applyHello(hello: HelloResult): void {
    deviceId = hello.deviceId || deviceId
    cloudAvailable = hello.cloudAvailable
    autoSync = hello.autoSync
    peerCount = hello.peerCount
    conflicts = hello.conflicts
    if (hello.lastSyncAt) lastSyncAt = hello.lastSyncAt
    status = {
      ...(status ?? {}),
      deviceId: deviceId ?? undefined,
      epoch: hello.epoch,
      protocol: hello.protocol,
      applySeq: hello.applySeq,
      pendingOps: hello.pendingOps,
      lastSyncAt: hello.lastSyncAt,
      peerCount: hello.peerCount,
      conflicts: hello.conflicts,
      cloudAvailable: hello.cloudAvailable,
      autoSync: hello.autoSync,
    }
    if (epoch === null) {
      epoch = hello.epoch
    } else if (epoch !== hello.epoch) {
      // 壳 RDB 换代（重建/迁移）：本地基线作废，全量重传 + 从 0 拉取
      epoch = hello.epoch
      lastAppliedSeq = 0
      hashes.clear()
      baseline.clear()
      options.journal.reset()
    }
    saveClientState()
  }

  async function connect(force = false): Promise<HelloResult | null> {
    for (let attempt = 0; ; attempt++) {
      if (!started) return null
      const outcome = await doHello(force)
      if (outcome.ok) return outcome.hello
      const policy = classifyError(outcome.err.code)
      addDiagError(outcome.err.code, outcome.err.msg)
      if (policy.stopAutoSync) {
        pauseWith(outcome.err, policy.banner)
        return null
      }
      if (policy.action === 'drop' || attempt >= policy.maxRetries || attempt >= RETRY_HARD_CAP) {
        pauseWith(outcome.err, null)
        return null
      }
      await sleep(retryDelayMs(policy, attempt))
    }
  }

  /* ---- push ---- */
  function mergeOp(existing: PushOp | undefined, op: PushOp): PushOp {
    if (!existing) return op
    if (existing.deleted || op.deleted) {
      return { entity: op.entity, id: op.id, deleted: true, rev: Math.max(existing.rev, op.rev) }
    }
    return {
      entity: op.entity,
      id: op.id,
      fields: { ...(existing.fields ?? {}), ...(op.fields ?? {}) },
      rev: Math.max(existing.rev, op.rev),
    }
  }

  async function pushBatch(ops: readonly PushOp[]): Promise<{ ok: true } | { ok: false; err: BridgeError; batchId: string }> {
    phase = 'syncing'
    emit()
    const batchId = `web-${options.getInstanceId().slice(0, 8)}-${now().toString(36)}-${++batchCounter}`
    const chunks = chunkPushPayload({ ops: [...ops] })
    const journalOps: JournalOp[] = ops.map((op) => ({
      entity: op.entity,
      id: op.id,
      fields: op.fields ? Object.keys(op.fields) : [],
      deleted: op.deleted === true,
      rev: op.rev,
    }))
    // 写前日志：先落 journal 再发，崩溃后由哈希自检 + journal 双保险恢复
    options.journal.write(batchId, journalOps)
    for (let i = 0; i < chunks.length; i++) {
      const outcome = await call('syncPush', { batchId, i, n: chunks.length, chunk: chunks[i] })
      if (!outcome.ok) return { ok: false, err: outcome.err, batchId }
      if (isRecord(outcome.data) && typeof outcome.data.batchId === 'string' && outcome.data.batchId !== batchId) {
        addDiagError('E_PROTOCOL', `syncPush 返回 batchId 不一致: ${outcome.data.batchId}`)
      }
    }
    options.journal.clear(batchId)
    markSent(ops)
    for (const op of ops) pending.delete(recordKey(op.entity, op.id))
    lastSyncAt = now()
    banner = null
    paused = false
    lastError = null
    phase = 'idle'
    emit()
    return { ok: true }
  }

  async function flushPending(maxRounds = Number.POSITIVE_INFINITY): Promise<void> {
    let rounds = 0
    let attempt = 0
    while (started && ready && pending.size > 0 && rounds < maxRounds) {
      const ops = Array.from(pending.values()).slice(0, PUSH_BATCH_MAX_OPS)
      const outcome = await pushBatch(ops)
      if (outcome.ok) {
        attempt = 0
        rounds++
        continue
      }
      const policy = classifyError(outcome.err.code)
      addDiagError(outcome.err.code, `syncPush: ${outcome.err.msg}`)
      if (policy.stopAutoSync) {
        pauseWith(outcome.err, policy.banner)
        return
      }
      if (policy.action === 'drop') {
        // 契约：E_BAD_REQUEST 丢弃该批、记 diag、不重试；哈希推进到当前值避免下次启动重推
        options.journal.clear(outcome.batchId)
        for (const op of ops) {
          pending.delete(recordKey(op.entity, op.id))
          updateHash(op.entity, op.id, findLocalRecord(op.entity, op.id))
        }
        rounds++
        continue
      }
      if (attempt >= policy.maxRetries || attempt >= RETRY_HARD_CAP) {
        pauseWith(outcome.err, null)
        return
      }
      await sleep(retryDelayMs(policy, attempt))
      attempt++
    }
    if (pending.size === 0) emit()
  }

  function scheduleFlush(delay = pushDebounceMs): void {
    if (pushTimer !== null) cancel(pushTimer)
    pushTimer = schedule(() => {
      pushTimer = null
      enqueue(() => flushPending())
    }, delay)
  }

  /* ---- pull / frame 应用 ---- */
  async function ackApplied(): Promise<void> {
    const outcome = await call('syncAck', { appliedSeq: lastAppliedSeq })
    if (!outcome.ok) addDiagError(outcome.err.code, `syncAck 失败: ${outcome.err.msg}`)
  }

  async function applyPatchBatch(patches: SyncPatch[], seq: number, ack: boolean): Promise<void> {
    const result = applyPatches(patches, { adapters: options.adapters, guard: options.guard })
    if (result.unknownEntities.length > 0) addDiagError('E_PROTOCOL', `未知实体已忽略: ${result.unknownEntities.join(',')}`)
    if (result.records.length > 0) {
      markApplied(result.records)
      lastSyncAt = now()
      // apply → flush（调用方负责持久化）→ ack
      options.onPatchesApplied?.(result, false)
    }
    if (result.deferred > 0) {
      options.onNotice?.('deferred', `${result.deferred} 条远端更新因正在编辑而延后应用`)
    }
    lastAppliedSeq = Math.max(lastAppliedSeq, seq)
    saveClientState()
    if (ack) await ackApplied()
    emit()
  }

  async function pullLoop(): Promise<void> {
    if (!started || !ready || paused || hydrating) return
    phase = 'syncing'
    emit()
    let afterSeq = lastAppliedSeq
    try {
      for (let round = 0; round < PULL_LOOP_MAX; round++) {
        const outcome = await call('syncPull', { afterSeq, limit: Math.min(PULL_LIMIT_DEFAULT, PULL_LIMIT_MAX) })
        if (!outcome.ok) {
          const policy = classifyError(outcome.err.code)
          addDiagError(outcome.err.code, `syncPull: ${outcome.err.msg}`)
          if (policy.stopAutoSync) pauseWith(outcome.err, policy.banner)
          return
        }
        if (!isRecord(outcome.data)) return
        const items = Array.isArray(outcome.data.items) ? (outcome.data.items as SyncPatch[]) : []
        const seq = typeof outcome.data.seq === 'number' ? outcome.data.seq : afterSeq
        if (items.length === 0) {
          lastAppliedSeq = Math.max(lastAppliedSeq, seq)
          saveClientState()
          break
        }
        await applyPatchBatch(items, seq, true)
        afterSeq = Math.max(afterSeq, seq)
        if (outcome.data.hasMore !== true) break
      }
    } finally {
      if (phase === 'syncing') phase = 'idle'
      emit()
    }
  }

  /* ---- 编辑推迟补应用 ---- */
  async function flushDeferred(): Promise<void> {
    if (options.guard.size() === 0) return
    const items = options.guard.takeAll()
    const readyItems = []
    for (const item of items) {
      if (options.guard.isEditing(item.patch.entity, item.patch.id)) {
        options.guard.defer(item.patch, item.fields)
      } else {
        readyItems.push(item)
      }
    }
    if (readyItems.length === 0) return
    const patches: SyncPatch[] = readyItems.map((item) => {
      const fields: Record<string, string> = {}
      for (const [field, value] of Object.entries(item.patch.fields ?? {})) {
        if (item.fields.includes(field)) fields[field] = value
      }
      const deletedAt = item.fields.includes('deletedAt') ? item.patch.deletedAt ?? null : null
      return { ...item.patch, fields, deletedAt }
    })
    const result = applyPatches(patches, { adapters: options.adapters })
    if (result.records.length > 0) {
      markApplied(result.records)
      options.onPatchesApplied?.(result, false)
      lastSyncAt = now()
    }
    emit()
  }

  /* ---- hydrate ---- */
  function startHydrateWatchdog(): void {
    if (hydrateWatchdog !== null) cancel(hydrateWatchdog)
    hydrateWatchdog = schedule(() => {
      hydrateWatchdog = null
      if (!hydrating) return
      void failHydrate('等待 hydrate 分片超时')
    }, 30000)
  }

  function clearHydrateWatchdog(): void {
    if (hydrateWatchdog !== null) {
      cancel(hydrateWatchdog)
      hydrateWatchdog = null
    }
  }

  async function failHydrate(message: string): Promise<void> {
    clearHydrateWatchdog()
    addDiagError('E_INTERNAL', `hydrate: ${message}`)
    hydrateCtx = null
    hydrateAttempts += 1
    if (hydrateAttempts > 2) {
      hydrating = false
      ready = false
      pauseWith(null, '云端数据同步失败')
      return
    }
    await sleep(1000)
    if (!started) return
    const outcome = await doHello(true)
    if (!outcome.ok) {
      hydrating = false
      ready = false
      pauseWith(outcome.err, '云端数据同步失败')
      return
    }
    hydrateSeqBase = outcome.hello.applySeq
    startHydrateWatchdog()
  }

  async function processHydrateFrame(frame: { batchId: string; i: number; n: number }): Promise<void> {
    if (!hydrating) return
    if (!hydrateCtx || hydrateCtx.batchId !== frame.batchId) {
      hydrateCtx = { batchId: frame.batchId, n: frame.n, entries: [] }
      startHydrateWatchdog()
    }
    const ctx = hydrateCtx
    if (ctx.n !== frame.n) ctx.n = frame.n
    const raw = options.storage.getItem(hydrateStagingKey(frame.batchId, frame.i))
    if (raw === null) {
      await failHydrate(`分片 ${frame.i} 缺失`)
      return
    }
    const entries = parseHydrateChunk(raw)
    if (!entries) {
      await failHydrate(`分片 ${frame.i} 解析失败`)
      return
    }
    ctx.entries.push(...entries)
    if (frame.i + 1 < ctx.n) {
      const outcome = await call('syncHydrateStep', { batchId: frame.batchId, i: frame.i + 1 })
      if (!outcome.ok) await failHydrate(`请求分片 ${frame.i + 1} 失败: ${outcome.err.code}`)
      return
    }
    if (ctx.entries.length === 0) {
      // 契约 D16：空快照（壳库为空时可能收到）按 no-op 成功处理——不清基线、不 pause、不 reload，
      // 由后续常规 diff 把本地记录当作新增 op 推给空壳（Web→壳首传方向）。
      clearHydrateWatchdog()
      for (let i = 0; i < ctx.n; i++) options.storage.removeItem(hydrateStagingKey(ctx.batchId, i))
      hydrateCtx = null
      hydrating = false
      phase = 'idle'
      ready = true
      emit()
      return
    }
    finishHydrate()
  }

  function finishHydrate(): void {
    clearHydrateWatchdog()
    const ctx = hydrateCtx
    hydrateCtx = null
    hydrating = false
    phase = 'syncing'
    emit()
    const result = applyHydrateSnapshot(ctx ? ctx.entries : [], { adapters: options.adapters })
    if (result.records > 0) {
      options.onPatchesApplied?.(
        { applied: result.records, skipped: 0, deferred: 0, stores: result.stores, unknownEntities: [], records: [] },
        true,
      )
    }
    // 快照即壳数据：只给快照内记录写哈希；快照外记录保持「脏」，下次启动补传
    const hydratedKeys = new Set<string>()
    if (ctx) {
      for (const entry of ctx.entries) {
        if (!entry.entity || !entry.id) continue
        hydratedKeys.add(recordKey(entry.entity, entry.id))
      }
    }
    baseline.clear()
    hashes.clear()
    for (const def of ENTITY_DEFS) {
      if (!def.local) continue
      let list: EntityRecord[] = []
      try {
        list = options.readEntity(def.name)
      } catch {
        list = []
      }
      for (let index = 0; index < list.length; index++) {
        const record = list[index]
        if (!isRecord(record)) continue
        const id = idOfRecord(def, record)
        if (!id) continue
        const key = recordKey(def.name, id)
        if (!hydratedKeys.has(key)) continue
        hashes.set(key, recordHash(def, record, def.collection === null ? undefined : index))
        baseline.set(key, encodeRecordFields(def, record, { includeImmutable: true, index: def.collection === null ? undefined : index }))
      }
    }
    saveHashes()
    if (hydrateSeqBase !== null) lastAppliedSeq = hydrateSeqBase
    saveClientState()
    options.storage.setItem(HYDRATE_AT_KEY, String(now()))
    if (ctx) {
      for (let i = 0; i < ctx.n; i++) options.storage.removeItem(hydrateStagingKey(ctx.batchId, i))
    }
    options.journal.reset()
    lastSyncAt = now()
    phase = 'idle'
    ready = false
    emit()
    options.onHydrateDone?.()
  }

  async function runHydrate(hello: HelloResult): Promise<void> {
    phase = 'hydrating'
    hydrating = true
    hydrateSeqBase = hello.applySeq
    emit()
    // 契约 §3：先把 journal 里未 ack 的本地编辑推给壳，再做快照覆盖
    ready = true
    await flushPending(3)
    if (!started) return
    // flushPending → pushBatch 会把 phase 置回 idle；hydrate 期间必须保持 hydrating
    phase = 'hydrating'
    emit()
    hydrateAttempts = 0
    const outcome = await doHello(true)
    if (!outcome.ok) {
      hydrating = false
      ready = false
      pauseWith(outcome.err, outcome.err.code === 'E_DATA_VERSION' ? '两端版本不一致' : '云端数据同步失败')
      return
    }
    hydrateSeqBase = outcome.hello.applySeq
    startHydrateWatchdog()
  }

  /* ---- 帧分发 ---- */
  function queueFrame(raw: unknown): void {
    if (inbox.length >= FRAME_QUEUE_MAX) {
      inbox.shift()
      addDiagError('E_PROTOCOL', '同步帧排队溢出，丢弃最旧一条')
    }
    inbox.push(raw)
  }

  function drainInbox(): void {
    if (!ready || hydrating) return
    while (inbox.length > 0) {
      const raw = inbox.shift()
      enqueue(() => processFrame(raw))
    }
  }

  async function processFrame(raw: unknown): Promise<void> {
    const frame = parseFrame(raw)
    if (!frame) {
      addDiagError('E_PROTOCOL', '收到无法解析的同步帧')
      emit()
      return
    }
    switch (frame.t) {
      case 'applyPatches':
        await applyPatchBatch(frame.patches, frame.seq, true)
        break
      case 'status':
        applyStatus(frame.status)
        break
      case 'conflict':
        conflicts = Math.max(conflicts + 1, 1)
        options.onNotice?.('conflict', '收到新的同步冲突，请在冲突中心处理')
        emit()
        break
      case 'hydrate':
        await processHydrateFrame(frame)
        break
      case 'log':
        addDiagError(frame.level === 'error' ? 'E_INTERNAL' : 'E_LOG', frame.msg)
        emit()
        break
      default:
        break
    }
  }

  function applyStatus(next: SyncStatus): void {
    status = { ...(status ?? {}), ...next }
    if (typeof next.deviceId === 'string') deviceId = next.deviceId
    if (typeof next.lastSyncAt === 'number') lastSyncAt = next.lastSyncAt
    if (typeof next.peerCount === 'number') peerCount = next.peerCount
    if (typeof next.conflicts === 'number') conflicts = next.conflicts
    if (typeof next.cloudAvailable === 'boolean') cloudAvailable = next.cloudAvailable
    if (typeof next.autoSync === 'boolean') autoSync = next.autoSync
    if (next.paused === true) paused = true
    emit()
  }

  /* ---- 本地扫描 ---- */
  function scanLocalChanges(): void {
    if (!started || !ready || hydrating) return
    enqueue(async () => {
      if (!started || !ready || paused) return
      const records = collectLocalRecords()
      const changed = diffLocalRecords(ENTITY_DEFS, records, {
        baseline,
        nextRev,
        maxOps: PUSH_BATCH_MAX_OPS,
      })
      const removed =
        changed.length < PUSH_BATCH_MAX_OPS
          ? diffRemovedRecords(ENTITY_DEFS, records, baseline, nextRev, PUSH_BATCH_MAX_OPS - changed.length)
          : []
      const ops = [...changed, ...removed]
      if (ops.length === 0) return
      for (const op of ops) {
        const key = recordKey(op.entity, op.id)
        pending.set(key, mergeOp(pending.get(key), op))
      }
      emit()
      scheduleFlush()
    })
  }

  /* ---- 定时器 ---- */
  function scanTick(): void {
    if (!started) return
    scanTimer = schedule(scanTick, scanIntervalMs)
    if (!ready) return
    enqueue(() => flushDeferred())
    scanLocalChanges()
  }

  function pollTick(): void {
    if (!started) return
    pollTimer = schedule(pollTick, pollIntervalMs)
    if (!ready || paused) return
    enqueue(async () => {
      await refreshStatusInternal()
      await pullLoop()
    })
  }

  function startTimers(): void {
    stopTimers()
    scanTimer = schedule(scanTick, scanIntervalMs)
    pollTimer = schedule(pollTick, pollIntervalMs)
  }

  function stopTimers(): void {
    if (scanTimer !== null) cancel(scanTimer)
    if (pollTimer !== null) cancel(pollTimer)
    if (pushTimer !== null) cancel(pushTimer)
    scanTimer = null
    pollTimer = null
    pushTimer = null
  }

  async function refreshStatusInternal(): Promise<void> {
    const outcome = await call('syncStatus', {})
    if (!outcome.ok) {
      addDiagError(outcome.err.code, `syncStatus: ${outcome.err.msg}`)
      return
    }
    if (isRecord(outcome.data)) applyStatus(outcome.data as SyncStatus)
  }

  /* ---- 公开 API ---- */
  async function start(): Promise<void> {
    if (started) return
    started = true
    phase = 'starting'
    banner = null
    paused = false
    hydrateAttempts = 0
    loadClientState()
    loadHashes()
    emit()
    const hello = await connect()
    if (!hello) {
      started = false
      phase = 'disabled'
      emit()
      return
    }
    applyHello(hello)
    // 启动自检：干净记录建基线，新数据/离线编辑入队
    seedFromHashes(collectLocalRecords())
    recoverJournal()
    ready = true
    startTimers()
    if (hello.needHydrate) {
      await runHydrate(hello)
      return
    }
    phase = pending.size > 0 ? 'syncing' : 'idle'
    emit()
    drainInbox()
    enqueue(async () => {
      await flushPending()
      await pullLoop()
    })
  }

  function stop(): void {
    started = false
    ready = false
    hydrating = false
    hydrateCtx = null
    clearHydrateWatchdog()
    stopTimers()
    phase = 'disabled'
    banner = null
    paused = false
    emit()
  }

  async function syncNow(): Promise<void> {
    if (!started) {
      await start()
      return
    }
    paused = false
    banner = null
    phase = 'starting'
    emit()
    const hello = await connect()
    if (!hello) return
    applyHello(hello)
    ready = true
    drainInbox()
    enqueue(async () => {
      await flushPending()
      await pullLoop()
    })
  }

  async function setAutoSync(enabled: boolean): Promise<void> {
    autoSync = enabled
    if (enabled) {
      paused = false
      banner = null
    }
    emit()
    if (!started) return
    // 传输层只支持 string|number（契约缺口，见报告）
    const outcome = await call('syncSetConfig', { autoSync: enabled ? 'true' : 'false' })
    if (!outcome.ok) addDiagError(outcome.err.code, `syncSetConfig: ${outcome.err.msg}`)
    emit()
  }

  async function refreshStatus(): Promise<void> {
    await refreshStatusInternal()
  }

  async function loadConflicts(offset = 0, limit = 100): Promise<SyncConflict[]> {
    const outcome = await call('syncConflicts', { offset, limit })
    if (!outcome.ok) {
      addDiagError(outcome.err.code, `syncConflicts: ${outcome.err.msg}`)
      return []
    }
    if (!isRecord(outcome.data)) return []
    if (typeof outcome.data.total === 'number') conflicts = outcome.data.total
    const items = Array.isArray(outcome.data.items) ? (outcome.data.items as SyncConflict[]) : []
    emit()
    return items
  }

  async function resolveConflict(id: string, choice: ConflictChoice): Promise<void> {
    const outcome = await call('syncResolve', { conflictId: id, choice })
    if (!outcome.ok) {
      addDiagError(outcome.err.code, `syncResolve: ${outcome.err.msg}`)
      emit()
      return
    }
    conflicts = Math.max(conflicts - 1, 0)
    emit()
    enqueue(async () => {
      await refreshStatusInternal()
      await pullLoop()
    })
  }

  async function refreshDiagnostics(): Promise<SyncDiagnostics | null> {
    const outcome = await call('syncDiag', {})
    if (!outcome.ok) {
      addDiagError(outcome.err.code, `syncDiag: ${outcome.err.msg}`)
      return diagnostics
    }
    if (isRecord(outcome.data)) diagnostics = outcome.data as SyncDiagnostics
    emit()
    return diagnostics
  }

  function handleFrame(raw: unknown): void {
    if (!started) return
    if (!ready) {
      queueFrame(raw)
      return
    }
    if (hydrating) {
      const frame = parseFrame(raw)
      if (frame && frame.t === 'hydrate') {
        enqueue(() => processHydrateFrame(frame))
        return
      }
      queueFrame(raw)
      return
    }
    enqueue(() => processFrame(raw))
  }

  return {
    start,
    stop,
    syncNow,
    setAutoSync,
    refreshStatus,
    loadConflicts,
    resolveConflict,
    refreshDiagnostics,
    handleFrame,
    scanLocalChanges,
    getState: renderState,
    isStarted: () => started,
  }
}
