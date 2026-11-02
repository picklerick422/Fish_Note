#!/usr/bin/env node
/**
 * 增量同步 v2 · Web 侧纯逻辑回归（P2-a / task-7）
 *
 * 直接 import `app/src/sync/*.ts` 真实源码（Node 24 原生 type-stripping，无构建步骤），
 * 覆盖：协议类型/错误码分类、实体注册表与字段策略、journal 持久化、编辑守卫、
 * 批量 apply（墓碑/未知实体/派生重算/幂等）、分片边界、防回环 diff、hydrate 分片解析，
 * 以及一次完整的 client 状态机往返（mock 壳桥 transport）。
 *
 * 运行：node scripts/verify/p2-web-sync.mjs
 */
import { deepStrictEqual } from 'node:assert'

const SYNC_DIR = new URL('../../app/src/sync/', import.meta.url)

const types = await import(new URL('types.ts', SYNC_DIR))
const registry = await import(new URL('registry.ts', SYNC_DIR))
const journalMod = await import(new URL('journal.ts', SYNC_DIR))
const guardMod = await import(new URL('guard.ts', SYNC_DIR))
const applyMod = await import(new URL('apply.ts', SYNC_DIR))
const clientMod = await import(new URL('client.ts', SYNC_DIR))

let pass = 0
const failures = []

function ok(name, condition) {
  if (condition) {
    pass++
    console.log(`PASS ${name}`)
  } else {
    failures.push(name)
    console.log(`FAIL ${name}`)
  }
}

function same(name, actual, expected) {
  try {
    deepStrictEqual(actual, expected)
    pass++
    console.log(`PASS ${name}`)
  } catch {
    failures.push(name)
    console.log(`FAIL ${name}`)
    console.log('  实际:', JSON.stringify(actual))
    console.log('  期望:', JSON.stringify(expected))
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(check, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (check()) return true
    await sleep(15)
  }
  return false
}

/** 内存版 localStorage（journal/client 状态落盘用） */
function makeStorage() {
  const map = new Map()
  return {
    map,
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value))
    },
    removeItem: (key) => {
      map.delete(key)
    },
  }
}

/* ============ A. 协议类型与错误码分类 ============ */

ok('A1 SYNC_PROTOCOL = 2', types.SYNC_PROTOCOL === 2)
ok('A2 push 单片 ≤6000 字符', types.PUSH_CHUNK_MAX_CHARS === 6000)
ok('A3 单帧 applyPatches ≤200 条', types.FRAME_PATCH_MAX === 200)
ok('A4 壳→Web 单片 ≤64KB', types.FRAME_MAX_CHARS === 64 * 1024)
ok('A5 journal 键不带 sg- 前缀', types.JOURNAL_KEY === 'fishnote-sync-journal')
ok('A6 hydrate staging 键前缀', types.HYDRATE_STAGING_PREFIX === '__fishsync_hyd_')

const notReady = types.classifyError('E_NOT_READY')
ok('A7 E_NOT_READY → retry-soon ×5', notReady.action === 'retry-soon' && notReady.maxRetries === 5 && notReady.baseDelayMs === 3000)
const badReq = types.classifyError('E_BAD_REQUEST')
ok('A8 E_BAD_REQUEST → drop 不重试', badReq.action === 'drop' && badReq.maxRetries === 0)
const busy = types.classifyError('E_BUSY')
ok('A9 E_BUSY → 指数退避 200→1000', busy.action === 'retry-later' && busy.baseDelayMs === 200 && busy.capDelayMs === 1000)
const noCloud = types.classifyError('E_NO_CLOUD')
ok('A10 E_NO_CLOUD → 停自动同步 + 横幅「云空间不可用」', noCloud.action === 'stop' && noCloud.stopAutoSync === true && noCloud.banner === '云空间不可用')
const dataVer = types.classifyError('E_DATA_VERSION')
ok('A11 E_DATA_VERSION → 停同步 + 横幅「两端版本不一致」', dataVer.action === 'stop' && dataVer.banner === '两端版本不一致')
const proto = types.classifyError('E_PROTOCOL')
ok('A12 E_PROTOCOL → 停同步 + 升级提示', proto.action === 'stop' && proto.banner === '两端版本不一致，请升级应用')
ok('A13 E_INTERNAL → 退避 ×3', types.classifyError('E_INTERNAL').maxRetries === 3)
const unknown = types.classifyError('E_SOMETHING_NEW')
ok('A14 未知错误码 → 保守重试（不停同步）', unknown.action === 'retry-later' && unknown.maxRetries === 2 && unknown.stopAutoSync === false)
ok('A15 退避延迟封顶', types.retryDelayMs(busy, 0) === 200 && types.retryDelayMs(busy, 4) === 1000 && types.retryDelayMs(busy, 10) === 1000)

ok('A16 字段编码 = JSON.stringify', types.encodeFieldValue('周报') === '"周报"' && types.encodeFieldValue(undefined) === 'null')
ok('A17 字段解码容错', types.decodeFieldValue('"周报"') === '周报' && types.decodeFieldValue('{坏') === '{坏')

const okEnv = types.unwrapEnvelope({ ok: true, data: { seq: 7 } })
ok('A18 信封 ok 解包', okEnv.ok === true && okEnv.data.seq === 7)
const errEnv = types.unwrapEnvelope({ ok: false, err: { code: 'E_BUSY', msg: '忙' } })
ok('A19 信封 err 解包', errEnv.ok === false && errEnv.err.code === 'E_BUSY')
const rawEnv = types.unwrapEnvelope({ deviceId: 'd1' })
ok('A20 裸数据兼容（无信封）', rawEnv.ok === true && rawEnv.data.deviceId === 'd1')

const frame = types.parseFrame(JSON.stringify({ t: 'applyPatches', patches: [{ seq: 1 }], seq: 3 }))
ok('A21 applyPatches 帧解析', frame !== null && frame.t === 'applyPatches' && frame.seq === 3 && frame.patches.length === 1)
ok('A22 非法帧返回 null', types.parseFrame('不是 JSON') === null && types.parseFrame({ t: 'unknown' }) === null)
const overFrame = types.parseFrame({ t: 'applyPatches', patches: Array.from({ length: 250 }, (_, i) => ({ seq: i })), seq: 9 })
ok('A23 applyPatches 超 200 条截断', overFrame !== null && overFrame.patches.length === 200)
ok('A24 hydrate 帧缺字段返回 null', types.parseFrame({ t: 'hydrate', batchId: 'b' }) === null)
ok('A25 hydrate staging 键拼装', types.hydrateStagingKey('b1', 2) === '__fishsync_hyd_b1_2')

const hyd = types.parseHydrateChunk(JSON.stringify([
  { entity: 'note', id: 'n1', fields: { title: '"标题"', contentMarkdown: '"正文"', tags: '["a"]' } },
]))
// hydrate staging 是线上形状：字段值仍是 JSON 编码字符串（applyHydrateSnapshot 内部解码）
ok('A26 hydrate 分片解析（线上形状）', Array.isArray(hyd) && hyd.length === 1 && hyd[0].entity === 'note' && hyd[0].id === 'n1' && hyd[0].fields.title === '"标题"')
const hydRaw = types.parseHydrateChunk(JSON.stringify({ entries: [{ entity: 'notebook', id: 'nb1', record: { name: '本' } }] }))
ok('A27 hydrate 分片解析（entries + 原始值）', Array.isArray(hydRaw) && hydRaw[0].fields.name === '"本"')
ok('A28 hydrate 坏分片返回 null', types.parseHydrateChunk('{坏') === null)
const docsHyd = types.parseHydrateChunk(JSON.stringify({
  docs: [
    { entity: 'note', id: 'n9', fields: { title: '"契约形状"' }, deleted: false },
    { entity: 'note', id: 'n10', fields: { title: '"墓碑"' }, deleted: true },
  ],
}))
ok('A29 hydrate docs 形状（契约 D5）解析', Array.isArray(docsHyd) && docsHyd.length === 2 && docsHyd[0].fields.title === '"契约形状"' && docsHyd[1].id === 'n10')
ok('A30 hydrate docs deleted 标记保留', docsHyd[0].deleted === false && docsHyd[1].deleted === true)

/* ============ B. 实体注册表与字段策略 ============ */

ok('B1 实体数 = 14', registry.ENTITY_DEFS.length === 14 && registry.entityNames().length === 14)
ok('B2 chat_thread 在 2in1 无本地集合', registry.getEntityDef('chat_thread')?.local === false)
ok('B3 profile 单例 id = default', registry.getEntityDef('profile')?.fixedId === 'default' && registry.getEntityDef('profile')?.collection === null)
const noteDef = registry.getEntityDef('note')
const notebookDef = registry.getEntityDef('notebook')
const wereadDef = registry.getEntityDef('weread_book')
const topicDef = registry.getEntityDef('ielts_topic')
ok('B4 9 个同步域 store', registry.SYNCED_STORE_KEYS.length === 9)
ok('B5 正文字段 = text3', registry.strategyOf(noteDef, 'contentMarkdown') === 'text3')
ok('B6 tags = setAdd', registry.strategyOf(noteDef, 'tags') === 'setAdd')
ok('B7 createdAt = immutable', registry.strategyOf(noteDef, 'createdAt') === 'immutable')
ok('B8 title = lww', registry.strategyOf(noteDef, 'title') === 'lww')
ok('B9 updatedAt = derived（两端 max）', registry.strategyOf(noteDef, 'updatedAt') === 'derived')
ok('B10 Notebook.count = derived', registry.strategyOf(notebookDef, 'count') === 'derived')
ok('B11 weread 派生字段 skip', registry.strategyOf(wereadDef, 'progress') === 'skip' && registry.strategyOf(wereadDef, 'lastContentSyncAt') === 'skip')
ok('B12 未登记字段默认 lww（前向兼容）', registry.strategyOf(noteDef, 'brandNewField') === 'lww')
ok('B13 ielts_topic 无 id（storesId=false）', topicDef.storesId === false)
const topicId = registry.deriveTopicId({ createdAt: '2026-01-01T00:00:00.000Z', type: 'task2' })
ok('B14 ielts_topic 派生 id', topicId === 't:2026-01-01T00:00:00.000Z:task2' && registry.idOfRecord(topicDef, { createdAt: '2026-01-01T00:00:00.000Z', type: 'task2' }) === topicId)
ok('B15 profile id 固定', registry.idOfRecord(registry.getEntityDef('profile'), { currentScore: 6.5 }) === 'default')
ok('B16 recordKey 分隔符唯一', registry.recordKey('note', 'n1') === 'note\u0000n1')

const noteRecord = {
  id: 'n1',
  title: '标题',
  contentMarkdown: '# 正文',
  notebookId: 'nb1',
  kind: 'memo',
  tags: ['a'],
  pinned: false,
  createdAt: '2026-01-01',
  updatedAt: '2026-01-02',
  deletedAt: null,
  aiGenerated: false,
  autoCategory: '生活',
}
const encodedWithoutImmutable = registry.encodeRecordFields(noteDef, noteRecord)
ok('B17 编码默认排除 immutable', encodedWithoutImmutable.id === undefined && encodedWithoutImmutable.createdAt === undefined && encodedWithoutImmutable.title === '"标题"')
const encodedWithImmutable = registry.encodeRecordFields(noteDef, noteRecord, { includeImmutable: true })
ok('B18 编码可含 immutable', encodedWithImmutable.id === '"n1"' && encodedWithImmutable.createdAt === '"2026-01-01"')

const baseMap = registry.encodeRecordFields(noteDef, noteRecord)
const changed = registry.diffAgainstBaseline(noteDef, baseMap, { ...noteRecord, title: '新标题', updatedAt: '2026-01-03' })
ok('B19 diff 只取变更字段（derived updatedAt 不上行）', changed !== null && JSON.stringify(changed) === JSON.stringify({ title: '"新标题"' }))
ok('B20 diff 无变化返回 null', registry.diffAgainstBaseline(noteDef, baseMap, noteRecord) === null)

const decoded = registry.decodePatchFields(noteDef, { title: '"远端"', updatedAt: '"2026-01-09"', count: '1' })
ok('B21 解码丢弃 derived 字段', decoded.title === '远端' && decoded.updatedAt === undefined)
const decodedImmutable = registry.decodePatchFields(noteDef, { id: '"x"', createdAt: '"旧"', title: '"t"' }, { id: 'n1', createdAt: '本地' })
// immutable 字段在已有本地记录时整条跳过（apply 合并时保留本地值），patch 解码结果只含可变字段
ok('B22 immutable 已有字段保留本地', decodedImmutable.id === undefined && decodedImmutable.createdAt === undefined && decodedImmutable.title === 't')

const notebooks = [
  { id: 'nb1', name: '本一', icon: 'book', count: 99 },
  { id: 'nb2', name: '本二', icon: 'book', count: 7 },
]
const notesForCount = [
  { id: 'n1', notebookId: 'nb1', kind: 'memo', deletedAt: null },
  { id: 'n2', notebookId: 'nb1', kind: 'memo', deletedAt: '2026-01-01' },
  { id: 'n3', notebookId: 'nb1', kind: 'knowledge', deletedAt: null },
  { id: 'n4', notebookId: 'nb2', kind: 'daily', deletedAt: null },
]
const counted = registry.recomputeNotebookCounts(notebooks, notesForCount)
ok('B23 Notebook.count 重算（忽略删除/知识卡）', counted.find((nb) => nb.id === 'nb1').count === 1 && counted.find((nb) => nb.id === 'nb2').count === 1)
ok('B24 recompute 保持输入不变', notebooks[0].count === 99)

/* 契约 D15：线上字段名以手机端 DocCodec.fieldNames() 为准（2in1 原生字段在 registry 内映射） */
const reportDef = registry.getEntityDef('report')
const reportRecord = {
  id: 'r1',
  type: 'weekly',
  title: '周报',
  contentMarkdown: '# 正文',
  dateRange: { start: '2026-01-01', end: '2026-01-07' },
  sources: ['n1'],
  createdAt: '2026-01-07',
  status: 'done',
}
const reportWire = registry.encodeRecordFields(reportDef, reportRecord)
ok('B25 report 线上发 dateFrom/dateTo（不发 dateRange）', reportWire.dateFrom === '"2026-01-01"' && reportWire.dateTo === '"2026-01-07"' && !('dateRange' in reportWire))
const reportBoth = registry.decodePatchFields(reportDef, { dateFrom: '"2026-02-01"', dateTo: '"2026-02-07"', title: '"远端周报"' })
ok('B26 report dateFrom/dateTo → dateRange 双向映射', reportBoth.title === '远端周报' && reportBoth.dateRange?.start === '2026-02-01' && reportBoth.dateRange?.end === '2026-02-07' && reportBoth.dateFrom === undefined && reportBoth.dateTo === undefined)
const reportPartial = registry.decodePatchFields(reportDef, { dateTo: '"2026-03-07"' }, { dateRange: { start: '2026-03-01', end: '2026-03-02' } })
ok('B27 report 单字段 patch 用本地另一半补齐', reportPartial.dateRange?.start === '2026-03-01' && reportPartial.dateRange?.end === '2026-03-07')
const notebookWire = registry.encodeRecordFields(notebookDef, { id: 'nb1', name: '本', icon: 'book', count: 1 }, { index: 2 })
ok('B28 notebook 编码带 sort（数组下标）', notebookWire.sort === '2' && notebookWire.name === '"本"' && notebookWire.count === undefined)
const notebookNoIndex = registry.encodeRecordFields(notebookDef, { id: 'nb1', name: '本', icon: 'book' })
ok('B29 notebook 无下标上下文时不发 sort', !('sort' in notebookNoIndex))
const notebookDecoded = registry.decodePatchFields(notebookDef, { name: '"远端本"', sort: '5' })
ok('B30 notebook 应用时忽略 sort', notebookDecoded.name === '远端本' && notebookDecoded.sort === undefined)
const messageDef = registry.getEntityDef('message')
ok('B31 message 登记但 local=false（2in1 不参与同步）', messageDef !== undefined && messageDef.local === false)
let messageRev = 0
const messageOps = clientMod.diffLocalRecords(
  registry.ENTITY_DEFS,
  [{ entity: 'message', id: 'm1', record: { id: 'm1', role: 'user', content: '你好', timestamp: 1 } }],
  { baseline: new Map(), nextRev: () => (messageRev += 1) },
)
ok('B32 message 不产生上行 op', messageOps.length === 0)
const notebookDiffOps = clientMod.diffLocalRecords(
  registry.ENTITY_DEFS,
  [{ entity: 'notebook', id: 'nb9', record: { id: 'nb9', name: '本九', icon: 'book', count: 0 }, index: 1 }],
  { baseline: new Map(), nextRev: () => (messageRev += 1) },
)
ok('B33 集合下标经 diff 写入 notebook.sort', notebookDiffOps.length === 1 && notebookDiffOps[0].fields.sort === '1' && notebookDiffOps[0].fields.name === '"本九"')

/* ============ C. journal ============ */

const journalStorage = makeStorage()
const journal = journalMod.createJournal(journalStorage)
const ops = [
  { entity: 'note', id: 'n1', fields: ['title', 'contentMarkdown'], deleted: false, rev: 3 },
  { entity: 'notebook', id: 'nb1', fields: ['name'], deleted: false, rev: 1 },
]
journal.write('batch-1', ops)
ok('C1 journal write/read roundtrip', journal.size() === 2 && journal.read()?.batchId === 'batch-1' && journal.read()?.ops.length === 2)
ok('C2 journal 只存字段名', journalStorage.getItem('fishnote-sync-journal').includes('contentMarkdown'))
journal.clear('batch-1')
ok('C3 journal 按 batchId 清账', journal.size() === 0)
journal.write('batch-2', ops)
journal.reset()
ok('C4 journal reset 清空', journal.read() === null)

const parsedContract = journalMod.parseJournal(JSON.stringify({ b1: ops }))
ok('C5 parseJournal 契约形状', parsedContract.b1.length === 2 && parsedContract.b1[0].rev === 3)
const parsedSelf = journalMod.parseJournal(JSON.stringify({ batchId: 'b2', ops }))
ok('C6 parseJournal 自描述形状兼容', parsedSelf.b2.length === 2)
ok('C7 parseJournal 坏 JSON → null', journalMod.parseJournal('{坏') === null && journalMod.parseJournal(null) === null)
const recovered = journalMod.recoverFieldMap({ title: '标题', contentMarkdown: '# 正文' }, ['title', 'missing'])
ok('C8 recoverFieldMap 按字段名重建编码值', recovered.title === '"标题"' && recovered.missing === undefined)

/* ============ D. 编辑守卫 ============ */

let editing = null
const guard = guardMod.createEditGuard(() => editing)
const patch = { seq: 5, entity: 'note', id: 'n1', fields: { title: '"远端"', contentMarkdown: '远端正文' }, deletedAt: null }
const fullSplit = guard.split(patch)
ok('D1 未编辑 → 全量应用', fullSplit.apply !== null && Object.keys(fullSplit.apply.fields).length === 2 && fullSplit.deferred.length === 0)

editing = { entity: 'note', id: 'n1', fields: ['title', 'contentMarkdown'] }
ok('D2 正在编辑该记录', guard.isEditing('note', 'n1') === true && guard.protects('note', 'n1', 'title') === true)
const partial = guard.split(patch)
// patch 的字段全部被守卫保护时整条推迟（apply=null，deferred 记录全部字段）
ok('D3 编辑中拆出正文/标题，其余字段立即应用', partial.apply === null && partial.deferred.length === 2 && partial.deferred.includes('contentMarkdown'))

const mixed = guard.split({ ...patch, fields: { title: '"远端"', tags: '["b"]' } })
ok('D4 混合字段部分应用', mixed.apply.fields.tags === '["b"]' && mixed.apply.fields.title === undefined && mixed.deferred[0] === 'title')

const tombstone = guard.split({ ...patch, fields: {}, deletedAt: '2026-03-01' })
ok('D5 墓碑整条推迟', tombstone.apply === null && tombstone.deferred.includes('deletedAt'))

guard.defer(patch, ['contentMarkdown'])
ok('D6 推迟队列可计数', guard.size() === 1)
const taken = guard.takeAll()
ok('D7 takeAll 取走并清空', taken.length === 1 && taken[0].fields.length === 1 && guard.size() === 0)
editing = null
ok('D8 编辑结束不再保护', guard.isEditing('note', 'n1') === false)
guard.clear()

/* ============ E. 批量 apply / hydrate ============ */

function makeNotesAdapter() {
  const state = { notes: [], notebooks: [] }
  const adapter = {
    store: 'sg-notes',
    read: (entity) => (entity === 'note' ? state.notes : entity === 'notebook' ? state.notebooks : []),
    commit: (collections) => {
      if (collections.notes) state.notes = collections.notes
      if (collections.notebooks) state.notebooks = collections.notebooks
    },
  }
  return { state, adapter }
}

const { state: applyState, adapter: notesAdapter } = makeNotesAdapter()
applyState.notes = [
  { id: 'n1', title: '旧标题', contentMarkdown: '旧', notebookId: 'nb1', kind: 'memo', tags: [], pinned: false, createdAt: 'c1', updatedAt: 't1', deletedAt: null, aiGenerated: false },
]
applyState.notebooks = [{ id: 'nb1', name: '本', icon: 'book', count: 1 }]

const applyResult = applyMod.applyPatches(
  [
    { seq: 1, entity: 'note', id: 'n1', fields: { title: '"新标题"' }, deletedAt: null },
    { seq: 2, entity: 'note', id: 'n2', fields: { title: '"第二条"', contentMarkdown: '"正文"', notebookId: '"nb1"', kind: '"memo"', tags: '[]', pinned: 'false', createdAt: '"c2"', updatedAt: '"t2"', deletedAt: 'null', aiGenerated: 'false' }, deletedAt: null },
    { seq: 3, entity: 'note', id: 'gone', fields: {}, deletedAt: '2026-02-01' },
    { seq: 4, entity: 'not_real_entity', id: 'u1', fields: { title: '"x"' }, deletedAt: null },
  ],
  { adapters: { 'sg-notes': notesAdapter } },
)
ok('E1 apply 统计（应用/跳过/未知实体）', applyResult.applied === 2 && applyResult.skipped === 2 && applyResult.unknownEntities[0] === 'not_real_entity')
ok('E2 本地记录字段合并', applyState.notes.find((n) => n.id === 'n1').title === '新标题')
ok('E3 新记录追加', applyState.notes.some((n) => n.id === 'n2'))
ok('E4 墓碑不复活本地不存在记录', applyState.notes.every((n) => n.id !== 'gone'))
ok('E5 派生 Notebook.count 重算', applyState.notebooks.find((nb) => nb.id === 'nb1').count === 2)
ok('E6 apply 返回记录快照用于基线', applyResult.records.length === 2 && applyResult.records.every((r) => r.id && r.record))

const { state: guardState, adapter: guardAdapter } = makeNotesAdapter()
guardState.notes = [{ id: 'n5', title: '标题', contentMarkdown: '正文', notebookId: '', kind: 'memo', tags: [], pinned: false, createdAt: 'c', updatedAt: 't', deletedAt: null, aiGenerated: false }]
const guardEditing = guardMod.createEditGuard(() => ({ entity: 'note', id: 'n5', fields: ['contentMarkdown'] }))
const guardedResult = applyMod.applyPatches(
  [{ seq: 6, entity: 'note', id: 'n5', fields: { title: '"新标题"', contentMarkdown: '远端正文' }, deletedAt: null }],
  { adapters: { 'sg-notes': guardAdapter }, guard: guardEditing },
)
ok('E7 编辑守卫让标题立即应用、正文推迟', guardedResult.deferred === 1 && guardState.notes[0].title === '新标题' && guardState.notes[0].contentMarkdown === '正文')

const { state: idemState, adapter: idemAdapter } = makeNotesAdapter()
idemState.notes = [{ id: 'n7', title: '旧', contentMarkdown: 'x', notebookId: '', kind: 'memo', tags: [], pinned: false, createdAt: 'c', updatedAt: 't', deletedAt: null, aiGenerated: false }]
const idemPatch = { seq: 7, entity: 'note', id: 'n7', fields: { title: '"幂等"' }, deletedAt: null }
applyMod.applyPatches([idemPatch], { adapters: { 'sg-notes': idemAdapter } })
const afterFirst = JSON.stringify(idemState.notes)
applyMod.applyPatches([idemPatch], { adapters: { 'sg-notes': idemAdapter } })
ok('E8 同 patch 重复应用幂等', JSON.stringify(idemState.notes) === afterFirst)

const emptyResult = applyMod.applyPatches([{}], { adapters: { 'sg-notes': idemAdapter } })
ok('E9 畸形 patch 不抛错只计数', emptyResult.skipped === 1 && emptyResult.applied === 0)

const { state: hydState, adapter: hydAdapter } = makeNotesAdapter()
hydState.notes = [{ id: 'old', title: '旧' }]
hydState.notebooks = [{ id: 'nb-old', name: '旧本', count: 1 }]
const hydResult = applyMod.applyHydrateSnapshot(
  [
    { entity: 'note', id: 'h1', fields: { title: '快照标题', notebookId: 'nb-x', kind: 'memo', deletedAt: null } },
    { entity: 'notebook', id: 'nb-x', fields: { name: '快照本' } },
  ],
  { adapters: { 'sg-notes': hydAdapter } },
)
ok('E10 hydrate 快照替换实体', hydState.notes.length === 1 && hydState.notes[0].id === 'h1' && hydResult.records === 2)
ok('E11 hydrate 未出现实体保持本地', hydState.notebooks.some((nb) => nb.id === 'nb-x'))
const { state: tombState, adapter: tombAdapter } = makeNotesAdapter()
applyMod.applyHydrateSnapshot(
  [{ entity: 'note', id: 'h2', fields: { title: '已删', deletedAt: null }, deleted: true }],
  { adapters: { 'sg-notes': tombAdapter } },
)
ok('E12 hydrate docs deleted:true 落地为墓碑', tombState.notes.length === 1 && tombState.notes[0].id === 'h2' && typeof tombState.notes[0].deletedAt === 'string' && tombState.notes[0].deletedAt !== '')
const messageApply = applyMod.applyPatches(
  [{ seq: 12, entity: 'message', id: 'm2', fields: { content: '"远端消息"' }, deletedAt: null }],
  { adapters: {} },
)
ok('E13 message patch 不应用（D15③）', messageApply.applied === 0 && messageApply.skipped === 1)

/* ============ F. client 纯函数 ============ */

const bigOp = { entity: 'note', id: 'big', fields: { contentMarkdown: JSON.stringify('长'.repeat(9000)) }, rev: 1 }
const bigPayload = { ops: [bigOp] }
const bigFull = JSON.stringify(bigPayload)
const bigChunks = clientMod.chunkPushPayload(bigPayload, 6000)
ok('F1 大字段单 op 改为整包字符切片（多片且每片 ≤6000）', bigChunks.length > 1 && bigChunks.every((chunk) => chunk.length <= 6000))
ok('F2 分片按序拼接后与原载荷逐字节一致', bigChunks.join('') === bigFull)
ok('F3 拼接后一次 JSON.parse 与原载荷等价', JSON.stringify(JSON.parse(bigChunks.join(''))) === bigFull)

let rev = 0
const nextRev = () => ++rev
const baseline = new Map([[registry.recordKey('note', 'n1'), registry.encodeRecordFields(noteDef, noteRecord)]])
const localRecords = [{ entity: 'note', id: 'n1', record: { ...noteRecord, title: '改过' } }]
const diffOps = clientMod.diffLocalRecords(registry.ENTITY_DEFS, localRecords, { baseline, nextRev })
ok('F4 diff 只上行变更字段', diffOps.length === 1 && JSON.stringify(diffOps[0].fields) === JSON.stringify({ title: '"改过"' }) && diffOps[0].rev === 1)
const newOps = clientMod.diffLocalRecords(registry.ENTITY_DEFS, [{ entity: 'note', id: 'n9', record: { ...noteRecord, id: 'n9' } }], { baseline: new Map(), nextRev })
ok('F5 新记录带 immutable createdAt', newOps.length === 1 && newOps[0].fields.createdAt === '"2026-01-01"')
const tombOps = clientMod.diffLocalRecords(registry.ENTITY_DEFS, [{ entity: 'note', id: 'n1', record: { ...noteRecord, deletedAt: '2026-04-01' } }], { baseline, nextRev })
ok('F6 墓碑只发 deleted:true', tombOps.length === 1 && tombOps[0].deleted === true && tombOps[0].fields === undefined)
const removedOps = clientMod.diffRemovedRecords(registry.ENTITY_DEFS, [], new Map([[registry.recordKey('note', 'n8'), { title: '"x"' }]]), nextRev)
ok('F7 本地物理消失补墓碑', removedOps.length === 1 && removedOps[0].deleted === true && removedOps[0].id === 'n8')
const limitedOps = clientMod.diffLocalRecords(
  registry.ENTITY_DEFS,
  Array.from({ length: 10 }, (_, i) => ({ entity: 'note', id: `x${i}`, record: { ...noteRecord, id: `x${i}`, title: `t${i}` } })),
  { baseline: new Map(), nextRev, maxOps: 3 },
)
ok('F8 单批上限 maxOps', limitedOps.length === 3)

const stateBase = { phase: 'idle', lastSyncAt: null, pendingOps: 0, conflicts: 0, banner: null, paused: false, deferred: 0 }
ok('F9 状态文案-等待同步', clientMod.buildStateText(stateBase) === '等待同步')
const stateBusy = { ...stateBase, lastSyncAt: Date.UTC(2026, 0, 1, 4, 3), pendingOps: 2, conflicts: 1, deferred: 3 }
const busyText = clientMod.buildStateText(stateBusy)
ok('F10 状态文案-已同步/待发/冲突/待合并', busyText.includes('已同步') && busyText.includes('2 条待发') && busyText.includes('1 处冲突') && busyText.includes('3 处待合并'))
ok('F11 横幅优先', clientMod.buildStateText({ ...stateBusy, banner: '云空间不可用' }) === '云空间不可用')
ok('F12 暂停文案', clientMod.buildStateText({ ...stateBase, paused: true }) === '同步已暂停')

const hashA = clientMod.recordHash(noteDef, noteRecord)
const hashB = clientMod.recordHash(noteDef, { ...noteRecord })
const hashC = clientMod.recordHash(noteDef, { ...noteRecord, title: '不同' })
ok('F13 记录哈希稳定且可判等', hashA === hashB && hashA !== hashC && /^[0-9a-f]+$/.test(hashA))

// 契约 D8：chunk 是整个载荷 JSON 字符串的码点安全字符切片
const emojiPayload = { ops: [{ entity: 'note', id: 'emoji', fields: { title: JSON.stringify('😀'.repeat(200)), contentMarkdown: JSON.stringify('🎉测试'.repeat(400)) }, rev: 9 }] }
const emojiFull = JSON.stringify(emojiPayload)
const emojiChunks = clientMod.chunkPushPayload(emojiPayload, 50)
ok('F14 emoji 分片码点安全（无孤立代理项、每片 ≤上限、拼接还原）', emojiChunks.length > 1 && emojiChunks.every((chunk) => chunk.length <= 50 && chunk.isWellFormed()) && emojiChunks.join('') === emojiFull)
const midPayload = { ops: [{ entity: 'note', id: 'mid', fields: { title: JSON.stringify('标题'), contentMarkdown: JSON.stringify('a'.repeat(300)), tags: JSON.stringify(['x', 'y']) }, rev: 3 }] }
const midFull = JSON.stringify(midPayload)
const midChunks = clientMod.chunkPushPayload(midPayload, 37)
const midJoined = midChunks.join('')
ok('F15 切点落在 JSON 令牌/字符串内部仍可还原', midChunks.length > 3 && midChunks.some((chunk) => !chunk.startsWith('{') && !chunk.endsWith('}')) && midJoined === midFull && JSON.parse(midJoined).ops[0].fields.tags === midPayload.ops[0].fields.tags)
ok('F16 空 ops 返回空数组（不发空批）', JSON.stringify(clientMod.chunkPushPayload({ ops: [] })) === '[]')
const tinyChunks = clientMod.chunkPushPayload(bigPayload, 17)
ok('F17 极小上限不丢字符', tinyChunks.join('') === bigFull && tinyChunks.every((chunk) => chunk.length <= 17))
ok('F18 片数满足下界 ceil(len/maxChars)', bigChunks.length >= Math.ceil(bigFull.length / 6000))

/* ============ G. client 状态机往返（mock 壳桥） ============ */

const gStorage = makeStorage()
const gNotes = { notes: [{ ...noteRecord, id: 'n1', title: '本地标题' }], notebooks: [{ id: 'nb1', name: '本', icon: 'book', count: 1 }] }
const gAdapter = {
  store: 'sg-notes',
  read: (entity) => (entity === 'note' ? gNotes.notes : entity === 'notebook' ? gNotes.notebooks : []),
  commit: (collections) => {
    if (collections.notes) gNotes.notes = collections.notes
    if (collections.notebooks) gNotes.notebooks = collections.notebooks
  },
}

const calls = []
const acked = []
const transport = {
  async call(action, params) {
    calls.push({ action, params })
    if (action === 'syncHello') {
      return { ok: true, data: { deviceId: 'dev-web', epoch: 1, protocol: 2, applySeq: 6, pendingOps: 0, lastSyncAt: 1700000000000, peerCount: 1, conflicts: 0, needHydrate: false, cloudAvailable: true, autoSync: true } }
    }
    if (action === 'syncPush') return { ok: true, data: { batchId: params.batchId, accepted: 1, applySeq: 7 } }
    if (action === 'syncPull') {
      if (params.afterSeq >= 6) return { ok: true, data: { seq: 6, items: [], hasMore: false } }
      return { ok: true, data: { seq: 6, items: [{ seq: 6, entity: 'note', id: 'n2', hlc: 'h1', deviceId: 'dev-phone', updatedAt: 't6', deletedAt: null, fields: { title: '"远端标题"', contentMarkdown: '"远端正文"', notebookId: '""', kind: '"memo"', tags: '[]', pinned: 'false', createdAt: '"c2"', updatedAt: '"t6"', deletedAt: 'null', aiGenerated: 'false' } }], hasMore: false } }
    }
    if (action === 'syncAck') {
      acked.push(params.appliedSeq)
      return { ok: true, data: { ok: true } }
    }
    if (action === 'syncStatus') {
      return { ok: true, data: { deviceId: 'dev-web', epoch: 1, protocol: 2, applySeq: 7, pendingOps: 0, lastSyncAt: 1700000000000, peerCount: 1, conflicts: 0, cloudAvailable: true, autoSync: true, paused: false } }
    }
    return { ok: true, data: {} }
  },
}

const views = []
const gClient = clientMod.createSyncClient({
  transport,
  adapters: { 'sg-notes': gAdapter },
  readEntity: (entity) => (entity === 'note' ? gNotes.notes : entity === 'notebook' ? gNotes.notebooks : []),
  journal: journalMod.createJournal(gStorage),
  guard: guardMod.createEditGuard(() => null),
  storage: gStorage,
  getDataVersion: () => '2',
  getWebVersion: () => 1,
  getInstanceId: () => 'inst-test',
  onStateChange: (view) => views.push(view),
  scanIntervalMs: 40,
  pollIntervalMs: 80,
  pushDebounceMs: 10,
})

await gClient.start()
const pushed = await waitFor(() => calls.some((call) => call.action === 'syncPush'))
ok('G1 syncHello 握手（protocol=2 / dataVersion=2 / instanceId）', calls[0].action === 'syncHello' && calls[0].params.protocol === 2 && calls[0].params.dataVersion === '2' && calls[0].params.instanceId === 'inst-test')
ok('G2 本地变更经 syncPush 分片上行', pushed && calls.filter((call) => call.action === 'syncPush').length >= 1)
const pushCalls = calls.filter((call) => call.action === 'syncPush')
const firstBatchId = pushCalls[0].params.batchId
const firstBatchChunks = pushCalls.filter((call) => call.params.batchId === firstBatchId).sort((a, b) => a.params.i - b.params.i)
const pushPayload = JSON.parse(firstBatchChunks.map((call) => call.params.chunk).join(''))
ok('G3 syncPush 各片按 i 拼接后为完整 {"ops":[...]}', Array.isArray(pushPayload.ops) && pushPayload.ops[0].entity === 'note' && firstBatchChunks.length === firstBatchChunks[0].params.n && firstBatchChunks[0].params.i === 0)
const journalCleared = await waitFor(() => gStorage.getItem('fishnote-sync-journal') === null, 2000)
ok('G4 push 成功后 journal 清账', journalCleared)

const appliedRemote = await waitFor(() => gNotes.notes.some((note) => note.id === 'n2'))
ok('G5 pull 远端 patch 应用到 store', appliedRemote && gNotes.notes.find((note) => note.id === 'n2').title === '远端标题')
ok('G6 apply → flush → syncAck 顺序', acked.length >= 1 && acked.includes(6))
const statePersisted = await waitFor(() => {
  const raw = gStorage.getItem(clientMod.CLIENT_STATE_KEY)
  if (!raw) return false
  const saved = JSON.parse(raw)
  return saved.lastPulledSeq >= 6
}, 2000)
ok('G7 客户端持久化 pull 水位', statePersisted)
ok('G8 状态视图回调（ready/已同步文案）', views.length > 0 && gClient.getState().ready === true && gClient.getState().text.includes('已同步'))
// 哈希落盘是 2s 防抖（scheduleSaveHashes），断言里等它写出来
const hashesSaved = await waitFor(() => {
  const raw = gStorage.getItem(clientMod.SYNC_HASHES_KEY)
  if (!raw) return false
  const saved = JSON.parse(raw)
  return Object.keys(saved).length > 0
}, 4000)
ok('G9 启动期基线哈希落盘', hashesSaved)

const beforeFrameAck = acked.length
gClient.handleFrame(JSON.stringify({ t: 'applyPatches', patches: [{ seq: 8, entity: 'note', id: 'n3', fields: { title: '"帧标题"', contentMarkdown: '"帧"', notebookId: '""', kind: '"memo"', tags: '[]', pinned: 'false', createdAt: '"c3"', updatedAt: '"t8"', deletedAt: 'null', aiGenerated: 'false' } }], seq: 8 }))
const frameApplied = await waitFor(() => gNotes.notes.some((note) => note.id === 'n3'))
ok('G10 壳→Web applyPatches 帧应用', frameApplied && gNotes.notes.find((note) => note.id === 'n3').title === '帧标题')
const frameAcked = await waitFor(() => acked.length > beforeFrameAck && acked.includes(8))
ok('G11 帧应用后回 syncAck', frameAcked)

let frameThrew = false
try {
  gClient.handleFrame('{不是合法帧')
  gClient.handleFrame({ t: 'unknown-type' })
} catch {
  frameThrew = true
}
ok('G12 非法/未知帧忽略不抛错', frameThrew === false)

gClient.stop()
await sleep(120)
const callCountAfterStop = calls.length
await sleep(150)
ok('G13 stop 后不再发起桥调用', calls.length === callCountAfterStop || calls.every((call) => call.action !== 'syncPush'))

/* ============ H. 契约 D16：空 hydrate 快照按 no-op 成功 ============ */

const hStorage = makeStorage()
const hNotes = { notes: [{ ...noteRecord, id: 'hn1', title: '本地待首传' }], notebooks: [] }
const hAdapter = {
  store: 'sg-notes',
  read: (entity) => (entity === 'note' ? hNotes.notes : entity === 'notebook' ? hNotes.notebooks : []),
  commit: (collections) => {
    if (collections.notes) hNotes.notes = collections.notes
    if (collections.notebooks) hNotes.notebooks = collections.notebooks
  },
}
const hCalls = []
const hTransport = {
  async call(action, params) {
    hCalls.push({ action, params })
    if (action === 'syncHello') {
      // 契约 D16：壳库为空时若仍下发 hydrate，则快照必然为空
      return { ok: true, data: { deviceId: 'dev-shell-empty', epoch: 1, protocol: 2, applySeq: 0, pendingOps: 0, lastSyncAt: null, peerCount: 0, conflicts: 0, needHydrate: true, cloudAvailable: true, autoSync: true } }
    }
    if (action === 'syncPush') return { ok: true, data: { batchId: params.batchId, accepted: params.n, applySeq: (params.i ?? 0) + 1 } }
    if (action === 'syncPull') return { ok: true, data: { seq: 0, items: [], hasMore: false } }
    if (action === 'syncHydrateStep') return { ok: true, data: { i: params.i } }
    if (action === 'syncAck') return { ok: true, data: { ok: true } }
    return { ok: true, data: {} }
  },
}
const hClient = clientMod.createSyncClient({
  transport: hTransport,
  adapters: { 'sg-notes': hAdapter },
  readEntity: (entity) => (entity === 'note' ? hNotes.notes : entity === 'notebook' ? hNotes.notebooks : []),
  journal: journalMod.createJournal(hStorage),
  guard: guardMod.createEditGuard(() => null),
  storage: hStorage,
  getDataVersion: () => '2',
  getWebVersion: () => 1,
  getInstanceId: () => 'inst-hydrate-empty',
  onStateChange: () => {},
  scanIntervalMs: 40,
  pollIntervalMs: 80,
  pushDebounceMs: 10,
})
await hClient.start()
const hydratingSeen = await waitFor(() => hClient.getState().phase === 'hydrating', 2000)
hStorage.setItem(types.hydrateStagingKey('b-empty', 0), JSON.stringify({ docs: [] }))
hClient.handleFrame({ t: 'hydrate', batchId: 'b-empty', i: 0, n: 1 })
const noopOk = await waitFor(() => hClient.getState().ready === true && hClient.getState().phase !== 'hydrating', 2000)
ok(
  'G14 契约 D16：空 docs 快照按 no-op 成功（不暂停/不判失败）',
  hydratingSeen && noopOk && hClient.getState().paused === false && hClient.getState().banner !== '云端数据同步失败',
)
const pushedAfterEmpty = await waitFor(
  () => hCalls.some((call) => call.action === 'syncPush' && JSON.stringify(call.params).includes('hn1')),
  4000,
)
ok('G15 空壳回退 Web→壳首传（本地记录作为新 op 上行）', pushedAfterEmpty)
const stagingCleared = await waitFor(() => hStorage.getItem(types.hydrateStagingKey('b-empty', 0)) === null, 2000)
ok('G16 空快照 no-op 后清理 staging 键', stagingCleared)
hClient.stop()

/* ============ 汇总 ============ */

const total = pass + failures.length
console.log('')
console.log(`p2-web-sync: ${pass}/${total} 断言通过`)
if (failures.length > 0) {
  console.log('失败项:')
  for (const name of failures) console.log(` - ${name}`)
  process.exitCode = 1
} else if (total < 30) {
  console.log(`断言数不足 30（当前 ${total}）`)
  process.exitCode = 1
} else {
  console.log('ALL PASS')
}
