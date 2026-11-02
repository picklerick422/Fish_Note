#!/usr/bin/env node
/**
 * e2e-convergence.mjs — 全环收敛测试（Web 客户端状态机 ⟷ 壳内真实内核引擎 ⟷ 手机端真实内核引擎）
 *
 * 为什么需要：P1/P2 各自的测试都绿、跨端「线上形状」也有 e2e-bridge 覆盖，但没有一条链路把
 * 「Web 真实 client 状态机 + 手机端真实 CloudSyncEngine/Merge/CloudFileStore（作为 2in1 壳内守护）
 * + 另一台真实内核设备」放进同一个共享云目录里跑，验证真的能收敛。
 *
 * 本脚本：
 *   1) 用内存 CloudFsPort 模拟华为云空间共享目录（与 cloud-sync-test.mjs 同款语义）；
 *   2) 壳设备 = 真实 CloudSyncEngine + MemorySyncStore + CloudFileStore（即 sync-kernel 复制进壳的同源代码）；
 *   3) 手机对端 = 另一套真实内核设备；
 *   4) 2in1 Web = 真实 app/src/sync/client.ts 状态机 + registry/apply/journal/guard，
 *      经「按 BRIDGE-v2 契约实现」的 JS 桥（真实壳侧 adapters 的等价动作：分片拼接→
 *      HLC 分配→store.writeLocal、pull→patch 帧推送、hello/status 等）连到壳引擎。
 *
 * 覆盖：Web→壳→云→手机 上行、手机→云→壳→Web 下行帧、字段级并发不丢、墓碑传播、批量收敛、
 *       无 .tmp 残留、双端 pending 清零、三端最终文档一致。
 *
 * 运行：node scripts/verify/e2e-convergence.mjs
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')
const PHONE = path.join(ROOT, 'FishNotePhone')
const TMP = path.join(PHONE, 'tools/verify/.tmp/core')
const WEB = path.join(ROOT, 'app/src/sync')
const CLOUD_BASE = '/data/storage/el2/cloud'
const ROOT_DIR = CLOUD_BASE + '/fishnote'
const ENTITY = 'note'

try {
  execFileSync('node', ['tools/verify/prepare-src.mjs'], { cwd: PHONE, stdio: 'pipe' })
} catch (err) {
  console.error('[e2e-convergence] prepare-src 失败：', err?.stdout?.toString?.() ?? err)
  process.exit(1)
}

const load = (p) => import(pathToFileURL(p).href)
const Doc = await load(path.join(TMP, 'sync/DocCodec.ts'))
const Hlc = await load(path.join(TMP, 'sync/Hlc.ts'))
const Protocol = await load(path.join(TMP, 'sync/Protocol.ts'))
const { MemorySyncStore } = await load(path.join(TMP, 'sync/MemorySyncStore.ts'))
const { CloudFileStore } = await load(path.join(TMP, 'sync/cloud/CloudFileStore.ts'))
const { CloudSyncEngine } = await load(path.join(TMP, 'sync/CloudSyncEngine.ts'))

const wTypes = await load(path.join(WEB, 'types.ts'))
const wRegistry = await load(path.join(WEB, 'registry.ts'))
const wJournal = await load(path.join(WEB, 'journal.ts'))
const wGuard = await load(path.join(WEB, 'guard.ts'))
const wClient = await load(path.join(WEB, 'client.ts'))

let passed = 0
let failed = 0
const failures = []
function ok(name, cond, detail) {
  if (cond) {
    passed++
    console.log(`  ok   ${name}`)
  } else {
    failed++
    failures.push({ name, detail })
    console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function waitFor(check, timeoutMs = 6000, stepMs = 20) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeoutMs) {
    if (await check()) return true
    await sleep(stepMs)
  }
  return false
}

/* ─────────────────── 共享云目录（内存 CloudFsPort）─────────────────── */

class CloudDisk {
  constructor() {
    this.files = new Map()
    this.dirs = new Set()
  }
  snapshot() {
    return new Map(this.files)
  }
  paths() {
    return [...this.files.keys()].sort()
  }
}

class MemoryCloudFs {
  constructor(disk) {
    this.disk = disk
    this.watchers = []
  }
  async readFile(p) {
    const v = this.disk.files.get(p)
    if (v === undefined) throw new Error('ENOENT: ' + p)
    return v
  }
  async writeFileAtomic(p, content) {
    const tmp = p + '.tmp'
    this.disk.files.set(tmp, content)
    this.disk.files.set(p, this.disk.files.get(tmp))
    this.disk.files.delete(tmp)
    return true
  }
  /** 原地覆盖写（presence 心跳专用，不产生 .tmp/冲突副本） */
  async writeFileInPlace(p, content) {
    this.disk.files.set(p, content)
    return true
  }
  async listDir(dir) {
    const prefix = dir.endsWith('/') ? dir : dir + '/'
    const out = []
    for (const p of this.disk.files.keys()) {
      if (!p.startsWith(prefix)) continue
      const rest = p.slice(prefix.length)
      if (rest.indexOf('/') < 0) out.push(rest)
    }
    out.sort()
    return out
  }
  async uploadState(p) {
    return this.disk.files.has(p) ? 4 : -1
  }
  async stat(p) {
    const content = this.disk.files.get(p)
    if (content === undefined) {
      return { exists: false, size: 0, mtime: 0, location: 0 }
    }
    return { exists: true, size: content.length, mtime: Date.now(), location: 1 }
  }
  async mkdir(dir) {
    this.disk.dirs.add(dir)
  }
  async exists(p) {
    return this.disk.files.has(p)
  }
  async remove(p) {
    this.disk.files.delete(p)
  }
  watch(dir, callback) {
    this.watchers.push(callback)
    const self = this
    return {
      close() {
        self.watchers = self.watchers.filter((w) => w !== callback)
      },
    }
  }
}

/* ─────────────────── 真实内核设备（壳设备 / 手机对端通用）─────────────────── */

async function makeKernelDevice(deviceId, deviceName, disk) {
  const store = new MemorySyncStore(deviceId)
  const fsPort = new MemoryCloudFs(disk)
  const files = new CloudFileStore(fsPort, CLOUD_BASE)
  await files.ensureLayout()
  const engine = new CloudSyncEngine(store, files)
  await engine.init(deviceName)
  return { deviceId, deviceName, store, fsPort, files, engine }
}

const NOTE_FIELDS = Doc.fieldNames(ENTITY)
const DEFAULT_ENCODED = {
  title: '""',
  contentMarkdown: '""',
  notebookId: '""',
  kind: '"memo"',
  tags: '[]',
  color: 'null',
  pinned: 'false',
  aiGenerated: 'false',
  createdAt: '""',
  source: 'null',
  planItems: '[]',
}

function defaultFieldMap(entity) {
  const map = new Map()
  for (const f of Doc.fieldNames(entity)) map.set(f, DEFAULT_ENCODED[f] ?? 'null')
  return map
}

/** 真实写入路径的等价物：Merge/BaseRepo 同规则（新 HLC + 变更字段打时钟 + writeLocal 单事务） */
async function applyFields(device, entity, id, encodedFields, deleted) {
  const store = device.store
  const prev = await store.getDoc(entity, id)
  const prevHeader = prev !== '' ? Doc.readHeader(prev) : null
  const map = prev !== '' ? Doc.docToFields(entity, prev) : defaultFieldMap(entity)
  const changed = []
  if (encodedFields) {
    for (const [f, v] of Object.entries(encodedFields)) {
      if (typeof v !== 'string') continue
      map.set(f, v)
      changed.push(f)
    }
  }
  const hlc = Hlc.nowHlc(device.deviceId, prevHeader !== null ? prevHeader.hlc : '')
  const now = new Date().toISOString()
  const deletedAt = deleted ? (prevHeader !== null && prevHeader.deletedAt !== '' ? prevHeader.deletedAt : now) : ''
  const clockMap = new Map()
  if (prevHeader !== null) for (const c of prevHeader.fieldHlc) clockMap.set(c.field, c.hlc)
  for (const f of changed) clockMap.set(f, hlc)
  const fieldHlc = [...clockMap.keys()].sort().map((f) => ({ field: f, hlc: clockMap.get(f) }))
  const doc = Doc.withHeader(entity, Doc.fieldsToDoc(entity, map), {
    id,
    hlc,
    fieldHlc,
    deviceId: device.deviceId,
    updatedAt: now,
    deletedAt,
  })
  await store.writeLocal(entity, id, doc, prev, deleted ? Protocol.OP_DELETE : Protocol.OP_UPSERT)
  return doc
}

function noteOfDoc(json) {
  return json === '' ? null : JSON.parse(json)
}

async function syncDevices(devices, rounds = 2) {
  for (let r = 0; r < rounds; r++) for (const d of devices) await d.engine.syncNow(false)
}

/* ─────────────────── 2in1 Web 侧测试装置 ─────────────────── */

function makeStorage() {
  const map = new Map()
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => void map.set(k, String(v)),
    removeItem: (k) => void map.delete(k),
  }
}

function makeWebSide() {
  const state = { notes: [], notebooks: [] }
  const adapter = {
    store: 'sg-notes',
    read: (entity) => (entity === 'note' ? state.notes : entity === 'notebook' ? state.notebooks : []),
    commit: (collections) => {
      if (collections.notes) state.notes = collections.notes
      if (collections.notebooks) state.notebooks = collections.notebooks
    },
  }
  const patchLog = []
  const docSeq = new Map() // key -> { seq, json }
  let bridgeSeq = 0
  let lastSyncAt = null
  let shellDevice = null
  let webClient = null
  const calls = []

  const keyOf = (entity, id) => `${entity}\u0000${id}`

  /** 壳侧变化的等价物：给每份变更文档分配单调 seq，供 syncPull / applyPatches 帧使用 */
  function publishChanges(entity, id, docJson) {
    const key = keyOf(entity, id)
    const prev = docSeq.get(key)
    if (prev && prev.json === docJson) return null
    bridgeSeq += 1
    docSeq.set(key, { seq: bridgeSeq, json: docJson })
    const header = Doc.readHeader(docJson)
    const fields = {}
    Doc.docToFields(entity, docJson).forEach((v, n) => {
      fields[n] = v
    })
    const patch = {
      seq: bridgeSeq,
      entity,
      id,
      hlc: header.hlc,
      deviceId: header.deviceId,
      updatedAt: header.updatedAt,
      deletedAt: header.deletedAt === '' ? null : header.deletedAt,
      fields,
    }
    patchLog.push(patch)
    return patch
  }

  /** 壳侧 pull 后把合并结果推给 Web（等价 window.__fishsync applyPatches） */
  async function publishAllChanges(device) {
    const records = await device.store.listDocsForSnapshot(10000)
    const patches = []
    for (const rec of records) {
      const patch = publishChanges(rec.entity, rec.id, rec.json)
      if (patch) patches.push(patch)
    }
    if (patches.length === 0 || !webClient) return 0
    const seq = patches[patches.length - 1].seq
    webClient.handleFrame({ t: 'applyPatches', patches, seq })
    return patches.length
  }

  /** 按 BRIDGE-v2 实现的壳侧桥：动作名/载荷/信封与 WebBridge.ets 一致 */
  const transport = {
    async call(action, params) {
      calls.push({ action, params })
      if (action === 'syncHello') {
        return {
          ok: true,
          data: {
            deviceId: shellDevice.deviceId,
            epoch: 1,
            protocol: wTypes.SYNC_PROTOCOL,
            applySeq: bridgeSeq,
            pendingOps: await shellDevice.store.pendingCount(),
            lastSyncAt,
            peerCount: 1,
            conflicts: await shellDevice.store.conflictCount(),
            needHydrate: false,
            cloudAvailable: true,
            autoSync: true,
          },
        }
      }
      if (action === 'syncPush') {
        const { batchId, i, n, chunk } = params
        if (!pendingPush.has(batchId)) pendingPush.set(batchId, { n, chunks: [] })
        const entry = pendingPush.get(batchId)
        entry.chunks[i] = String(chunk)
        if (typeof chunk !== 'string' || chunk.length > wTypes.PUSH_CHUNK_MAX_CHARS) {
          return { ok: false, err: { code: 'E_BAD_REQUEST', msg: 'chunk 超限' } }
        }
        if (entry.chunks.filter((c) => typeof c === 'string').length < entry.n) {
          return { ok: true, data: { batchId, accepted: 0, applySeq: bridgeSeq } }
        }
        pendingPush.delete(batchId)
        const payload = JSON.parse(entry.chunks.join(''))
        if (!Array.isArray(payload.ops)) return { ok: false, err: { code: 'E_BAD_REQUEST', msg: 'bad payload' } }
        const touched = new Set()
        for (const op of payload.ops) {
          if (typeof op.entity !== 'string' || typeof op.id !== 'string') {
            return { ok: false, err: { code: 'E_BAD_REQUEST', msg: 'bad op' } }
          }
          await applyFields(shellDevice, op.entity, op.id, op.deleted ? null : op.fields, op.deleted === true)
          touched.add(op.entity + '\u0000' + op.id)
        }
        // 壳 daemon：push 后 1s 防抖触发同步；测试里立即同步并在完成后推帧
        await shellDevice.engine.syncNow(false)
        lastSyncAt = Date.now()
        await publishAllChanges(shellDevice)
        return { ok: true, data: { batchId, accepted: payload.ops.length, applySeq: bridgeSeq } }
      }
      if (action === 'syncPull') {
        const afterSeq = Number(params.afterSeq ?? 0)
        const limit = Number(params.limit ?? 200)
        const items = patchLog.filter((p) => p.seq > afterSeq).slice(0, limit)
        return {
          ok: true,
          data: {
            seq: items.length > 0 ? items[items.length - 1].seq : afterSeq,
            items,
            hasMore: patchLog.filter((p) => p.seq > afterSeq).length > items.length,
          },
        }
      }
      if (action === 'syncAck') return { ok: true, data: { ok: true } }
      if (action === 'syncStatus') {
        return {
          ok: true,
          data: {
            deviceId: shellDevice.deviceId,
            epoch: 1,
            protocol: wTypes.SYNC_PROTOCOL,
            applySeq: bridgeSeq,
            pendingOps: await shellDevice.store.pendingCount(),
            lastSyncAt,
            peerCount: 1,
            conflicts: await shellDevice.store.conflictCount(),
            cloudAvailable: true,
            autoSync: true,
            paused: false,
          },
        }
      }
      if (action === 'syncDiag') return { ok: true, data: { peers: [], errors: [] } }
      if (action === 'syncNow') {
        await shellDevice.engine.syncNow(false)
        await publishAllChanges(shellDevice)
        return { ok: true, data: { accepted: true } }
      }
      if (action === 'syncSetConfig') return { ok: true, data: { ok: true } }
      if (action === 'syncConflicts') {
        return { ok: true, data: { total: await shellDevice.store.conflictCount(), items: [] } }
      }
      if (action === 'syncResolve') return { ok: true, data: { ok: true } }
      if (action === 'syncHydrateStep') return { ok: true, data: { i: params.i } }
      return { ok: false, err: { code: 'E_BAD_REQUEST', msg: 'unknown action ' + action } }
    },
  }
  const pendingPush = new Map()
  const views = []

  function createClient(storage) {
    webClient = wClient.createSyncClient({
      transport,
      adapters: { 'sg-notes': adapter },
      readEntity: (entity) => (entity === 'note' ? state.notes : entity === 'notebook' ? state.notebooks : []),
      journal: wJournal.createJournal(storage),
      guard: wGuard.createEditGuard(() => null),
      storage,
      getDataVersion: () => '2',
      getWebVersion: () => 1,
      getInstanceId: () => 'inst-2in1-web',
      onStateChange: (view) => views.push(view),
      scanIntervalMs: 30,
      pollIntervalMs: 60,
      pushDebounceMs: 10,
    })
    return webClient
  }

  return {
    state,
    createClient,
    publishAllChanges,
    get bridgeSeq() {
      return bridgeSeq
    },
    patchLog,
    calls,
    views,
    set shellDevice(d) {
      shellDevice = d
    },
    get shellDevice() {
      return shellDevice
    },
  }
}

function webNote(over = {}) {
  return {
    id: 'n1',
    title: '标题',
    contentMarkdown: '正文',
    notebookId: '',
    kind: 'memo',
    tags: [],
    pinned: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    deletedAt: null,
    aiGenerated: false,
    ...over,
  }
}

/* ═══════════════════════════ 用例 ═══════════════════════════ */

console.log('== 0. 装配：共享云盘 + 壳设备（真实内核）+ 手机对端（真实内核）+ Web 客户端 ==')
const disk = new CloudDisk()
const shell = await makeKernelDevice('2in1-shell', '2in1 平板', disk)
const phone = await makeKernelDevice('phone-peer', '手机', disk)
const web = makeWebSide()
web.shellDevice = shell
const storage = makeStorage()
const client = web.createClient(storage)
await client.start()
ok('0.1 壳/手机内核初始化且共享同一云目录', (await shell.store.getDeviceId()) === '2in1-shell' && (await phone.store.getDeviceId()) === 'phone-peer')
ok('0.2 Web 客户端握手成功（ready）', client.getState().ready === true)
ok('0.3 首轮 hello 走桥动作', web.calls[0]?.action === 'syncHello')

console.log('\n== 1. Web 新建便签 → 壳 writeLocal → 云段 → 手机 pull 收敛 ==')
web.state.notes.push(webNote({ id: 'n1', title: 'Web 新建', contentMarkdown: '来自 2in1' }))
const pushedToShell = await waitFor(async () => (await shell.store.getDoc(ENTITY, 'n1')) !== '', 6000)
ok('1.1 Web diff 经分片 push 写入壳 RDB（真实 writeLocal）', pushedToShell)
const phoneGot = await waitFor(async () => {
  await phone.engine.syncNow(false)
  return (await phone.store.getDoc(ENTITY, 'n1')) !== ''
}, 8000)
ok('1.2 手机端从云段拉到该便签', phoneGot)
const phoneDoc1 = noteOfDoc(await phone.store.getDoc(ENTITY, 'n1'))
ok('1.3 手机端业务字段完整', phoneDoc1 !== null && phoneDoc1.title === 'Web 新建' && phoneDoc1.contentMarkdown === '来自 2in1')
ok('1.4 壳待同步 op 清零', (await shell.store.pendingCount()) === 0)
ok('1.5 手机端待同步 op 清零', (await phone.store.pendingCount()) === 0)
ok(
  '1.6 云目录出现两台设备 v2 head',
  disk.files.has(ROOT_DIR + '/devices/2in1-shell/head.json') && disk.files.has(ROOT_DIR + '/devices/phone-peer/head.json'),
)
ok(
  '1.7 无 .tmp 残留',
  disk.paths().filter((p) => p.endsWith('.tmp')).length === 0,
)

console.log('\n== 2. 手机端改字段 → 壳 pull → 推帧 → Web 应用（下行链路）==')
await applyFields(phone, ENTITY, 'n1', { title: '"手机改的标题"' }, false)
await phone.engine.syncNow(false)
const shellPulled = await waitFor(async () => {
  await shell.engine.syncNow(false)
  const d = noteOfDoc(await shell.store.getDoc(ENTITY, 'n1'))
  return d !== null && d.title === '手机改的标题'
}, 8000)
ok('2.1 壳引擎 pull 合并到手机端的修改', shellPulled)
const shellChanged = await web.publishAllChanges(shell)
ok('2.2 壳向 Web 推出 applyPatches 帧', shellChanged > 0)
const webGot = await waitFor(() => web.state.notes.find((n) => n.id === 'n1')?.title === '手机改的标题', 6000)
ok('2.3 Web store 应用远端标题（下行收敛）', webGot)

console.log('\n== 3. 并发不同字段：两端同时改互不冲突的字段，双方都要保留 ==')
web.state.notes = web.state.notes.map((n) => (n.id === 'n1' ? { ...n, contentMarkdown: 'Web 并发改正文', updatedAt: new Date().toISOString() } : n))
await applyFields(phone, ENTITY, 'n1', { title: '"手机并发改标题"' }, false)
await waitFor(async () => {
  const d = noteOfDoc(await shell.store.getDoc(ENTITY, 'n1'))
  return d !== null && d.contentMarkdown === 'Web 并发改正文'
}, 6000)
await phone.engine.syncNow(false)
await shell.engine.syncNow(false)
await syncDevices([shell, phone], 2)
await web.publishAllChanges(shell)
const finalShell = noteOfDoc(await shell.store.getDoc(ENTITY, 'n1'))
const finalPhone = noteOfDoc(await phone.store.getDoc(ENTITY, 'n1'))
const finalWeb = web.state.notes.find((n) => n.id === 'n1')
ok('3.1 壳文档收敛（标题=手机版 / 正文=Web 版）', finalShell.title === '手机并发改标题' && finalShell.contentMarkdown === 'Web 并发改正文')
ok('3.2 手机文档与壳一致（字段级合并未丢任何一方）', JSON.stringify(finalPhone.title) + JSON.stringify(finalPhone.contentMarkdown) === JSON.stringify(finalShell.title) + JSON.stringify(finalShell.contentMarkdown))
const webConverged = await waitFor(
  () => {
    const n = web.state.notes.find((x) => x.id === 'n1')
    return n !== undefined && n.title === '手机并发改标题' && n.contentMarkdown === 'Web 并发改正文'
  },
  6000,
)
ok('3.3 Web 端最终与内核一致', webConverged)

console.log('\n== 3b. 同字段并发：字段级 LWW 双端收敛，Web 与内核同值 ==')
web.state.notes = web.state.notes.map((n) => (n.id === 'n1' ? { ...n, title: 'Web 抢标题', updatedAt: new Date().toISOString() } : n))
await applyFields(phone, ENTITY, 'n1', { title: '"手机抢标题"' }, false)
await waitFor(async () => {
  const d = noteOfDoc(await shell.store.getDoc(ENTITY, 'n1'))
  return d !== null && d.title === 'Web 抢标题'
}, 6000)
await phone.engine.syncNow(false)
await shell.engine.syncNow(false)
await syncDevices([shell, phone], 2)
await web.publishAllChanges(shell)
const lwwShell = noteOfDoc(await shell.store.getDoc(ENTITY, 'n1'))
const lwwPhone = noteOfDoc(await phone.store.getDoc(ENTITY, 'n1'))
ok('3b.1 同字段并发双端同值（LWW 收敛、无残留分叉）', lwwShell.title === lwwPhone.title)
const lwwWeb = await waitFor(() => web.state.notes.find((n) => n.id === 'n1')?.title === lwwShell.title, 6000)
ok('3b.2 Web 端与内核同值', lwwWeb)

console.log('\n== 4. 墓碑传播：手机删除 → 壳 → Web 收到 deletedAt ==')
await applyFields(phone, ENTITY, 'n1', null, true)
await phone.engine.syncNow(false)
await shell.engine.syncNow(false)
await web.publishAllChanges(shell)
const webTomb = await waitFor(() => {
  const n = web.state.notes.find((x) => x.id === 'n1')
  return n !== undefined && typeof n.deletedAt === 'string' && n.deletedAt !== ''
}, 6000)
ok('4.1 Web 记录落墓碑（deletedAt 非空）', webTomb)
ok('4.2 手机端墓碑已持久化', (await phone.store.getDoc(ENTITY, 'n1')).includes('"deletedAt":"'))

console.log('\n== 5. 批量收敛：Web 新建 20 条 → 手机端全部收到（分片/分页）==')
const batch = []
for (let i = 0; i < 20; i++) batch.push(webNote({ id: `bulk-${i}`, title: `批量 ${i}`, contentMarkdown: 'x'.repeat(300 + i) }))
web.state.notes = web.state.notes.concat(batch)
const bulkOk = await waitFor(async () => {
  await phone.engine.syncNow(false)
  let count = 0
  for (let i = 0; i < 20; i++) count += (await phone.store.getDoc(ENTITY, `bulk-${i}`)) !== '' ? 1 : 0
  return count === 20
}, 20000, 120)
ok('5.1 20 条新便签全部到达手机端', bulkOk)
ok('5.2 壳待同步清零', (await shell.store.pendingCount()) === 0)
ok('5.3 手机待同步清零', (await phone.store.pendingCount()) === 0)
const bulkTitle = noteOfDoc(await phone.store.getDoc(ENTITY, 'bulk-7'))
ok('5.4 批量文档字段正确', bulkTitle !== null && bulkTitle.title === '批量 7' && bulkTitle.contentMarkdown.length === 307)

console.log('\n== 6. 最终一致性：三端存活文档集合一致 ==')
const shellDocs = (await shell.store.listDocsForSnapshot(10000)).filter((r) => Doc.isDeleted(r.json) === false).map((r) => r.entity + '/' + r.id).sort()
const phoneDocs = (await phone.store.listDocsForSnapshot(10000)).filter((r) => Doc.isDeleted(r.json) === false).map((r) => r.entity + '/' + r.id).sort()
const webDocs = web.state.notes.filter((n) => !n.deletedAt).map((n) => 'note/' + n.id).sort()
ok('6.1 壳与手机存活集合一致', JSON.stringify(shellDocs) === JSON.stringify(phoneDocs))
ok('6.2 Web 与壳存活集合一致', JSON.stringify(webDocs) === JSON.stringify(shellDocs.filter((k) => k.startsWith('note/'))))
ok('6.3 三端最终状态视图 ready 且无暂停', client.getState().ready === true && client.getState().paused === false)

client.stop()
console.log('')
console.log(`e2e-convergence: ${passed}/${passed + failed} 断言通过`)
if (failed > 0) {
  console.log('失败项:')
  for (const f of failures) console.log(` - ${f.name}${f.detail ? ' :: ' + f.detail : ''}`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
  process.exit(0)
}
