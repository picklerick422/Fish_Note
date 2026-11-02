#!/usr/bin/env node
/**
 * e2e-bridge.mjs — 2in1「Web 同步客户端」↔「壳侧同步内核」跨语言契约端到端验证
 *
 * 目的：P1/P2 两侧各自单测（p2-web-sync / p1-protocol 等）都绿，但**两侧之间的线上形状**
 * 没有任何测试交叉验证。本脚本把两边真实代码同时加载进 Node：
 *   - Web 侧：app/src/sync/{types,registry,apply,client}.ts（纯 TS，Node 类型擦除直跑）
 *   - 壳侧：FishNotePhone/entry/src/main/ets/core/sync/*.ets → prepare-src 生成的 .tmp/*.ts
 *             （与 sync-kernel.mjs 复制进鸿蒙壳的是同一份真源）
 * 并用一个「按 BRIDGE-v2 §7 契约实现」的假壳（分片拼接→parse、字段合并、seq/head、pull patch、
 * hydrate docs 形状）承接 Web 的 push，再把壳侧产生的 patch / hydrate 喂回 Web 端应用层。
 *
 * 覆盖契约：D5(staging docs 形状) D7(整批) D8(整包字符切片壳侧字符串拼接) D10(hydrate 应用)
 *           字段编码口径 / 未知字段前向兼容 / 墓碑 / 派生 count 重算 / 实体字段覆盖。
 *
 * 运行：node scripts/verify/e2e-bridge.mjs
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

/* 先保证手机端纯逻辑 .ets → .ts 已生成（幂等，脚本自己跑，不依赖调用者） */
try {
  execFileSync('node', ['tools/verify/prepare-src.mjs'], { cwd: PHONE, stdio: 'pipe' })
} catch (err) {
  console.error('[e2e-bridge] prepare-src 失败：', err?.stdout?.toString?.() ?? err)
  process.exit(1)
}

const load = (p) => import(pathToFileURL(p).href)
const Doc = await load(path.join(TMP, 'sync/DocCodec.ts'))
const ProtoP = await load(path.join(TMP, 'sync/ProtocolV2.ts'))
const Hlc = await load(path.join(TMP, 'sync/Hlc.ts'))

const wTypes = await load(path.join(WEB, 'types.ts'))
const wRegistry = await load(path.join(WEB, 'registry.ts'))
const wApply = await load(path.join(WEB, 'apply.ts'))
const wClient = await load(path.join(WEB, 'client.ts'))

let passed = 0
let failed = 0
const failures = []
function ok(name, cond, detail) {
  if (cond) {
    passed += 1
    console.log(`  ok   ${name}`)
  } else {
    failed += 1
    failures.push({ name, detail })
    console.log(`  FAIL ${name}${detail ? ` :: ${detail}` : ''}`)
  }
}
function eq(name, actual, expected) {
  const a = JSON.stringify(actual)
  const e = JSON.stringify(expected)
  ok(name, a === e, a === e ? '' : `actual=${a} expected=${e}`)
}

/* ═════════════════ 假壳：按 BRIDGE-v2 §7 契约实现壳侧关键行为 ═════════════════ */

const SHELL_DEVICE = '2in1-shell'
const HEADER_KEYS = new Set(['id', 'hlc', 'fieldHlc', 'deviceId', 'updatedAt', 'deletedAt'])

function createFakeShell() {
  const docs = new Map() // key -> { entity, id, docJson, seq }
  let seq = 0
  let clock = ''

  const keyOf = (entity, id) => `${entity}\u0000${id}`
  const nextHlc = () => (clock = Hlc.nowHlc(SHELL_DEVICE, clock))

  function docOf(entity, id) {
    const rec = docs.get(keyOf(entity, id))
    return rec ? rec.docJson : ''
  }

  /** 把 Web 的字段 Map（编码值）合并进文档并重算头（等价壳侧 WebOpWriter 的字段级合并） */
  function writeFields(entity, id, fieldsObj, opts = {}) {
    const prevJson = docOf(entity, id)
    const map = prevJson ? Doc.docToFields(entity, prevJson) : new Map()
    for (const [n, v] of Object.entries(fieldsObj ?? {})) {
      if (HEADER_KEYS.has(n)) continue
      map.set(n, v)
    }
    const prevHeader = prevJson ? Doc.readHeader(prevJson) : null
    const hlc = nextHlc()
    const now = new Date().toISOString()
    let deletedAt = prevHeader ? prevHeader.deletedAt : ''
    if (opts.deleted) {
      deletedAt = deletedAt || now
      map.set('deletedAt', JSON.stringify(deletedAt))
    }
    const fieldHlc = [...map.keys()]
      .filter((n) => !HEADER_KEYS.has(n) && map.get(n) !== 'null')
      .map((n) => ({ field: n, hlc }))
    const header = { id, hlc, fieldHlc, deviceId: SHELL_DEVICE, updatedAt: now, deletedAt }
    const docJson = Doc.withHeader(entity, Doc.fieldsToDoc(entity, map), header)
    const next = ++seq
    docs.set(keyOf(entity, id), { entity, id, docJson, seq: next })
    return next
  }

  /** 契约 D8：chunk 是整包 JSON 的任意字符切片，壳按序**字符串拼接**后一次 parse */
  function receiveChunks(chunks) {
    const full = chunks.join('')
    const payload = JSON.parse(full)
    if (!Array.isArray(payload.ops)) return { ok: false, err: 'E_BAD_REQUEST' }
    for (const op of payload.ops) {
      if (typeof op.entity !== 'string' || typeof op.id !== 'string') return { ok: false, err: 'E_BAD_REQUEST' }
      writeFields(op.entity, op.id, op.deleted ? {} : op.fields, { deleted: op.deleted === true })
    }
    return { ok: true, data: { accepted: true, applySeq: seq } }
  }

  /** pull：按 seq 升序给 patch（fields 为文档全量字段的编码值），deletedAt 用 null 表示未删 */
  function pull(afterSeq, limit = ProtoP.PULL_MAX_OPS) {
    const list = [...docs.values()]
      .filter((d) => d.seq > afterSeq)
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit)
    const fieldsOf = (entity, json) => {
      const out = {}
      Doc.docToFields(entity, json).forEach((v, n) => {
        out[n] = v
      })
      return out
    }
    return {
      seq: list.length > 0 ? list[list.length - 1].seq : afterSeq,
      items: list.map((d) => {
        const h = Doc.readHeader(d.docJson)
        return {
          seq: d.seq,
          entity: d.entity,
          id: d.id,
          hlc: h.hlc,
          deviceId: h.deviceId,
          updatedAt: h.updatedAt,
          deletedAt: h.deletedAt === '' ? null : h.deletedAt,
          fields: fieldsOf(d.entity, d.docJson),
        }
      }),
    }
  }

  /** 契约 D5：hydrate 片形状 {"docs":[{entity,id,fields,deleted}]} */
  function hydrateChunks() {
    const entries = [...docs.values()].map((d) => {
      const fields = {}
      Doc.docToFields(d.entity, d.docJson).forEach((v, n) => {
        fields[n] = v
      })
      return { entity: d.entity, id: d.id, fields, deleted: Doc.isDeleted(d.docJson) }
    })
    const json = JSON.stringify({ docs: entries })
    const max = 32 * 1024
    const chunks = []
    let buf = ''
    for (const ch of json) {
      if (buf.length > 0 && buf.length + ch.length > max) {
        chunks.push(buf)
        buf = ''
      }
      buf += ch
    }
    if (buf) chunks.push(buf)
    return chunks
  }

  function writeWireDoc(entity, id, wireFields) {
    const wireJson = JSON.stringify({
      id,
      hlc: nextHlc(),
      deviceId: 'phone-peer',
      updatedAt: new Date().toISOString(),
      deletedAt: '',
      fields: wireFields,
    })
    const docJson = Doc.fromWireDoc(wireJson)
    const next = ++seq
    docs.set(keyOf(entity, id), { entity, id, docJson, seq: next })
    return next
  }

  return { writeFields, receiveChunks, pull, hydrateChunks, writeWireDoc, docOf, get seq() { return seq } }
}

/* ═════════════════ Web 侧测试装置 ═════════════════ */

const noteDef = wRegistry.getEntityDef('note')
const nbDef = wRegistry.getEntityDef('notebook')

function makeNotesAdapter(initial) {
  const state = { notes: initial.notes ?? [], notebooks: initial.notebooks ?? [] }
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

function baseNote(over = {}) {
  return {
    id: 'n1',
    title: '标题',
    contentMarkdown: '正文',
    notebookId: 'nb1',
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

const revSeq = () => {
  let rev = 0
  return () => ++rev
}
const nextRev = revSeq()

console.log('== A. 分片契约（D8）：Web 整包字符切片 → 壳字符串拼接后一次 parse ==')
{
  const shell = createFakeShell()
  const big = '字'.repeat(9000) + '🎣'.repeat(80)
  const rec = baseNote({ contentMarkdown: big })
  const ops = wClient.diffLocalRecords(wRegistry.ENTITY_DEFS, [{ entity: 'note', id: 'n1', record: rec }], {
    baseline: new Map(),
    nextRev,
  })
  ok('A1 新记录只产生 1 条 op', ops.length === 1, `ops=${ops.length}`)
  const chunks = wClient.chunkPushPayload({ ops })
  ok('A2 大字段被切成多片', chunks.length > 1, `chunks=${chunks.length}`)
  ok('A3 每片 ≤6000 字符', chunks.every((c) => c.length <= wTypes.PUSH_CHUNK_MAX_CHARS))
  eq('A4 拼接后与原载荷逐字节一致', chunks.join(''), JSON.stringify({ ops }))
  const res = shell.receiveChunks(chunks)
  ok('A5 壳接受拼接后的载荷', res.ok === true && res.data.accepted === true)
  const stored = Doc.docToFields('note', shell.docOf('note', 'n1'))
  eq('A6 大正文经切片往返无损', JSON.parse(stored.get('contentMarkdown')), big)
  ok('A7 壳侧 seq 前进', shell.seq === 1)

  const emoji = '🎣'.repeat(2500)
  const ops2 = wClient.diffLocalRecords(
    wRegistry.ENTITY_DEFS,
    [{ entity: 'note', id: 'n2', record: baseNote({ id: 'n2', contentMarkdown: emoji }) }],
    { baseline: new Map(), nextRev },
  )
  const chunks2 = wClient.chunkPushPayload({ ops: ops2 })
  shell.receiveChunks(chunks2)
  const stored2 = Doc.docToFields('note', shell.docOf('note', 'n2'))
  eq('A8 emoji 码点安全（壳侧还原一致）', JSON.parse(stored2.get('contentMarkdown')), emoji)
}

console.log('== B. 字段级 diff 与壳侧合并（Q1：不整篇覆盖） ==')
{
  const shell = createFakeShell()
  const rec = baseNote()
  const baseline = new Map([['note\u0000n1', wRegistry.encodeRecordFields(noteDef, rec)]])
  const edited = { ...rec, title: '改后的标题', updatedAt: '2026-01-02T00:00:00.000Z' }
  const ops = wClient.diffLocalRecords(wRegistry.ENTITY_DEFS, [{ entity: 'note', id: 'n1', record: edited }], {
    baseline,
    nextRev,
  })
  eq('B1 只改标题 → op 只含 title 字段', Object.keys(ops[0].fields), ['title'])

  shell.writeFields('note', 'n1', wRegistry.encodeRecordFields(noteDef, rec))
  shell.receiveChunks(wClient.chunkPushPayload({ ops }))
  const stored = Doc.docToFields('note', shell.docOf('note', 'n1'))
  eq('B2 壳侧标题已合并', JSON.parse(stored.get('title')), '改后的标题')
  eq('B3 壳侧正文未被覆盖', JSON.parse(stored.get('contentMarkdown')), '正文')
  eq('B4 壳侧 kind 未被覆盖', JSON.parse(stored.get('kind')), 'memo')
}

console.log('== C. 壳 → Web pull patch（形状 / 序号 / 未知实体） ==')
{
  const shell = createFakeShell()
  const seq1 = shell.writeFields('note', 'n1', wRegistry.encodeRecordFields(noteDef, baseNote({ title: '壳端标题' })))
  const pulled = shell.pull(0)
  ok('C1 pull 返回 1 条 patch', pulled.items.length === 1 && pulled.seq === seq1)
  const patch = pulled.items[0]
  ok('C2 patch 必备字段齐全', ['seq', 'entity', 'id', 'hlc', 'deviceId', 'updatedAt', 'deletedAt', 'fields'].every((k) => k in patch))

  const { state, adapter } = makeNotesAdapter({ notes: [baseNote()], notebooks: [{ id: 'nb1', name: '本', icon: 'book', count: 1 }] })
  const applied = wApply.applyPatches([patch], { adapters: { 'sg-notes': adapter } })
  ok('C3 Web 应用壳端 patch', applied.applied === 1 && state.notes.find((n) => n.id === 'n1').title === '壳端标题')
  eq('C4 未变更字段保留本地值', state.notes.find((n) => n.id === 'n1').contentMarkdown, '正文')

  const seq2 = shell.writeFields('note', 'n2', wRegistry.encodeRecordFields(noteDef, baseNote({ id: 'n2' })))
  const afterAck = shell.pull(pulled.seq)
  ok('C5 afterSeq 之后只看到新 patch', afterAck.items.length === 1 && afterAck.items[0].seq === seq2)
  const empty = shell.pull(seq2)
  ok('C6 再拉一次为空且 seq 不变', empty.items.length === 0 && empty.seq === seq2)

  const unknownSeq = shell.writeFields('weird_entity', 'w1', { foo: JSON.stringify('bar') })
  const unknownPatch = shell.pull(0).items.find((p) => p.entity === 'weird_entity')
  const { state: st2, adapter: ad2 } = makeNotesAdapter({ notes: [] })
  const r2 = wApply.applyPatches([unknownPatch], { adapters: { 'sg-notes': ad2 } })
  ok('C7 未知实体 patch 不崩溃且被计数', r2.applied === 0 && r2.unknownEntities.includes('weird_entity'))
  ok('C8 未知实体 seq 仍可用作水位', unknownPatch.seq === unknownSeq)
}

console.log('== D. 墓碑与删除语义 ==')
{
  const shell = createFakeShell()
  shell.writeFields('note', 'n1', wRegistry.encodeRecordFields(noteDef, baseNote()))
  const tombOps = wClient.diffLocalRecords(
    wRegistry.ENTITY_DEFS,
    [{ entity: 'note', id: 'n1', record: baseNote({ deletedAt: '2026-02-01T00:00:00.000Z' }) }],
    { baseline: new Map([['note\u0000n1', wRegistry.encodeRecordFields(noteDef, baseNote())]]), nextRev },
  )
  ok('D1 Web 墓碑只发 deleted 标记', tombOps.length === 1 && tombOps[0].deleted === true && !tombOps[0].fields)
  shell.receiveChunks(wClient.chunkPushPayload({ ops: tombOps }))
  const patch = shell.pull(0).items.at(-1)
  ok('D2 壳侧产生 deletedAt', typeof patch.deletedAt === 'string' && patch.deletedAt !== '')

  const { state, adapter } = makeNotesAdapter({
    notes: [baseNote()],
    notebooks: [{ id: 'nb1', name: '本', icon: 'book', count: 1 }],
  })
  const r = wApply.applyPatches([patch], { adapters: { 'sg-notes': adapter } })
  const gone = state.notes.find((n) => n.id === 'n1')
  ok('D3 墓碑进入回收站（保留记录 + deletedAt）', r.applied === 1 && gone && gone.deletedAt)
  eq('D4 墓碑后 Notebook.count 重算', state.notebooks.find((nb) => nb.id === 'nb1').count, 0)
}

console.log('== E. hydrate 全量写回（D5 形状 + D10 应用） ==')
{
  const shell = createFakeShell()
  const bigContent = `快照正文-${'填'.repeat(40000)}`
  shell.writeFields('note', 'h1', {
    title: JSON.stringify('快照标题'),
    contentMarkdown: JSON.stringify(bigContent),
    notebookId: JSON.stringify('nb-x'),
    kind: JSON.stringify('memo'),
    tags: JSON.stringify([]),
    pinned: JSON.stringify(false),
    createdAt: JSON.stringify('2026-03-01T00:00:00.000Z'),
    updatedAt: JSON.stringify('2026-03-01T00:00:00.000Z'),
    deletedAt: 'null',
    aiGenerated: JSON.stringify(false),
  })
  shell.writeFields('notebook', 'nb-x', { name: JSON.stringify('快照本'), icon: JSON.stringify('book'), count: JSON.stringify(0) })
  shell.writeFields('note', 'h2', { title: JSON.stringify('待删'), createdAt: JSON.stringify('2026-03-02T00:00:00.000Z') }, { deleted: true })

  const chunks = shell.hydrateChunks()
  ok('E1 hydrate 被切成多片（>1）', chunks.length > 1)
  const entries = wTypes.parseHydrateChunk(chunks.join(''))
  ok('E2 契约 docs 形状解析出 3 条', Array.isArray(entries) && entries.length === 3)
  ok('E3 墓碑条目带 deleted 标记', entries.some((e) => e.deleted === true && e.id === 'h2'))

  const { state, adapter } = makeNotesAdapter({ notes: [{ id: 'old', title: '旧' }], notebooks: [] })
  const res = wApply.applyHydrateSnapshot(entries, { adapters: { 'sg-notes': adapter } })
  ok('E4 hydrate 应用成功', res.records === 3 && res.entities === 2, `records=${res.records} entities=${res.entities}`)
  eq('E5 快照正文落地', state.notes.find((n) => n.id === 'h1')?.contentMarkdown, bigContent)
  const tomb = state.notes.find((n) => n.id === 'h2')
  ok('E6 墓碑记录带 deletedAt 落库', !!(tomb && tomb.deletedAt))
  eq('E7 派生 Notebook.count 重算（不含墓碑）', state.notebooks.find((nb) => nb.id === 'nb-x')?.count, 1)
}

console.log('== F. 未知字段前向兼容（wire 保留 / Web 安全忽略） ==')
{
  const shell = createFakeShell()
  const clock = '2026-05-01T00:00:00.000Z-000000-shell'
  // 注意：壳侧 docToFields 对「本地文档缺 planItems/tags」不健壮（见报告 finding），
  // 这里显式给全 11 个 note 白名单字段，模拟正常客户端产出的完整 wire doc，再额外加一个未来字段。
  const fullMap = {
    title: JSON.stringify('新客户端标题'),
    contentMarkdown: JSON.stringify('正文'),
    notebookId: JSON.stringify('nb1'),
    kind: JSON.stringify('memo'),
    tags: JSON.stringify([]),
    color: JSON.stringify(''),
    pinned: JSON.stringify(false),
    aiGenerated: JSON.stringify(false),
    createdAt: JSON.stringify('2026-05-01T00:00:00.000Z'),
    source: 'null',
    planItems: JSON.stringify([]),
  }
  const wireFields = Object.entries(fullMap).map(([n, v]) => ({ n, v, c: clock }))
  wireFields.push({ n: 'mysteryField', v: JSON.stringify('未来字段'), c: clock })
  shell.writeWireDoc('note', 'n9', wireFields)
  const patch = shell.pull(0).items[0]
  ok('F1 壳侧 wire 未知字段进入 pull patch', JSON.parse(patch.fields.mysteryField) === '未来字段')
  const { state, adapter } = makeNotesAdapter({ notes: [] })
  const r = wApply.applyPatches([patch], { adapters: { 'sg-notes': adapter } })
  ok('F2 Web 应用含未知字段的 patch 不崩溃', r.applied === 1)
  eq('F3 已知字段正常落地', state.notes[0].title, '新客户端标题')
}

console.log('== G. 两端契约常量与实体字段覆盖 ==')
{
  ok('G1 协议版本一致（Web SYNC_PROTOCOL / 壳 PROTOCOL_VERSION）', wTypes.SYNC_PROTOCOL === ProtoP.PROTOCOL_VERSION && ProtoP.PROTOCOL_VERSION === 2)
  ok('G2 分片上限一致（6000）', wTypes.PUSH_CHUNK_MAX_CHARS === 6000)
  ok('G3 单帧 patch 上限一致（200）', wTypes.FRAME_PATCH_MAX === ProtoP.PULL_MAX_OPS)
  ok('G4 段封段阈值一致（256KB / 500 op）', ProtoP.SEGMENT_MAX_BYTES === 256 * 1024 && ProtoP.SEGMENT_MAX_OPS === 500)
  ok('G5 快照上限一致（2MB）', ProtoP.SNAPSHOT_MAX_BYTES === 2 * 1024 * 1024)

  // 契约 D15：线上字段名以手机端 fieldNames 为准；只有「两端都本地保存的共享实体」才要求字段覆盖。
  for (const entity of ['note', 'notebook', 'report']) {
    const phoneFields = Doc.fieldNames(entity)
    const def = wRegistry.getEntityDef(entity)
    const webFields = def ? Object.keys(def.fields) : []
    const missing = phoneFields.filter((f) => !webFields.includes(f))
    ok(`G6 ${entity}：Web 字段定义覆盖手机端白名单`, missing.length === 0, `missing=${JSON.stringify(missing)}`)
  }
  // D15③：对话消息不跨端同步（两边语义不同，映射有损）→ 只登记不发送/不应用
  for (const entity of ['message', 'chat_thread']) {
    const def = wRegistry.getEntityDef(entity)
    ok(`G7 ${entity}：2in1 侧不参与同步（local=false）`, !!def && def.local === false)
  }
}

console.log(`\ne2e-bridge: ${passed}/${passed + failed} 断言通过`)
if (failed > 0) {
  for (const f of failures) console.log(`  - ${f.name}${f.detail ? ` :: ${f.detail}` : ''}`)
  process.exit(1)
}
console.log('ALL PASS')
