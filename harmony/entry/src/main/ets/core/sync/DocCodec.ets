// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/DocCodec.ets @ sha256:a2e7ccc39ebbaf9e430707a1dde6ebd7dc274de1c0f3f6608f681bcd354857b3
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 同步文档编解码（纯逻辑，无 @kit 依赖，Node 可测）
 *
 * 职责：实体 JSON ↔ 字段 Map 的双向转换。
 *
 * 为什么需要它：ArkTS 禁止对 interface 做动态键索引访问（obj[key] 不合法），
 * 也不允许在纯逻辑层依赖 RDB 的表结构。因此每种实体在这里给出「显式字段清单」，
 * 用类型化访问逐字段读写，合并层（Merge.ets）只面对 Map<string, string>。
 *
 * 值编码约定：Map 的 value 一律是 JSON.stringify 的结果。
 * - 字符串 title → "\"买菜\""（带引号）
 * - 数组 tags → "[\"a\",\"b\"]"
 * - 布尔 pinned → "true"
 * - SyncDoc 头（id/hlc/fieldHlc/deviceId/updatedAt/deletedAt）不进 fields，
 *   由 readHeader / withHeader 单独处理。
 */
import { Hlc } from './Hlc.ets'
import {
  ENTITY_CHAT,
  ENTITY_CHAT_THREAD,
  ENTITY_MESSAGE,
  ENTITY_NOTE,
  ENTITY_NOTEBOOK,
  ENTITY_REPORT,
  ENTITY_SETTINGS
} from '../model/Types.ets'
import type {
  ChatMessage,
  ChatSource,
  ChatThread,
  FieldClock,
  Note,
  Notebook,
  PlanItem,
  PlanStep,
  Report
} from '../model/Types.ets'

/** SyncDoc 文档头（所有实体共有） */
export interface DocHeader {
  id: string
  hlc: string
  fieldHlc: FieldClock[]
  deviceId: string
  updatedAt: string
  deletedAt: string
}

/** 解析后的原始文档（业务字段由各实体自己确定，这里只保证头字段可取） */
interface HeaderHolder {
  id: string
  hlc: string
  fieldHlc: FieldClock[]
  deviceId: string
  updatedAt: string
  deletedAt: string
}

/** 消息实体（messages 表：按 id 增量同步） */
interface StoredMessage {
  id: string
  hlc: string
  fieldHlc: FieldClock[]
  deviceId: string
  updatedAt: string
  deletedAt: string
  threadId: string
  role: string
  content: string
  thinking: string[]
  sources: ChatSource[]
  createdAt: string
}

/** 设置实体（只同步非敏感字段，apiKey 永不出设备） */
interface StoredSettings {
  id: string
  hlc: string
  fieldHlc: FieldClock[]
  deviceId: string
  updatedAt: string
  deletedAt: string
  provider: string
  baseUrl: string
  model: string
  temperature: number
  mockEnabled: boolean
}

/** 实体 → 业务字段清单（顺序稳定，覆盖 Types.ets 全部业务字段） */
export function fieldNames(entity: string): string[] {
  if (entity === ENTITY_NOTE) {
    return [
      'title', 'contentMarkdown', 'notebookId', 'kind', 'tags',
      'color', 'pinned', 'aiGenerated', 'createdAt', 'source',
      'planItems'
    ]
  }
  if (entity === ENTITY_NOTEBOOK) {
    return ['name', 'icon', 'sort']
  }
  if (entity === ENTITY_REPORT) {
    return ['type', 'title', 'contentMarkdown', 'dateFrom', 'dateTo', 'sources', 'createdAt']
  }
  if (entity === ENTITY_CHAT_THREAD) {
    return ['title', 'createdAt', 'messageCount']
  }
  if (entity === ENTITY_MESSAGE) {
    return [
      'threadId', 'role', 'content', 'thinking', 'sources', 'createdAt'
    ]
  }
  if (entity === ENTITY_SETTINGS) {
    return ['provider', 'baseUrl', 'model', 'temperature', 'mockEnabled']
  }
  // 兼容旧实体名（历史数据里可能存在，仅同步文档头 + 未知业务字段）
  if (entity === ENTITY_CHAT) {
    return []
  }
  return []
}

/* ------------------------------ 值编码 ------------------------------ */

function valueAt(m: Map<string, string>, key: string): string {
  const v: string | undefined = m.get(key)
  if (v === undefined) {
    return ''
  }
  return v
}

function decodeString(raw: string, fallback: string): string {
  if (raw === '') {
    return fallback
  }
  try {
    const v = JSON.parse(raw) as string
    if (typeof v === 'string') {
      return v
    }
  } catch (e) {
    return fallback
  }
  return fallback
}

function decodeStringArray(raw: string, fallback: string[]): string[] {
  if (raw === '') {
    return fallback
  }
  try {
    const v = JSON.parse(raw) as string[]
    if (Array.isArray(v)) {
      return v
    }
  } catch (e) {
    return fallback
  }
  return fallback
}

function decodeChatSources(raw: string, fallback: ChatSource[]): ChatSource[] {
  if (raw === '') {
    return fallback
  }
  try {
    const v = JSON.parse(raw) as ChatSource[]
    if (Array.isArray(v)) {
      return v
    }
  } catch (e) {
    return fallback
  }
  return fallback
}

/**
 * planItems 解码：逐条按字段规范化，避免历史文档缺字段/类型错乱污染 UI。
 * 空串（字段从未写盘）回退到 fallback；单条脏数据（例如 null）跳过，不连累整份清单。
 */
function decodePlanItems(raw: string, fallback: PlanItem[]): PlanItem[] {
  if (raw === '') {
    return fallback
  }
  let v: PlanItem[] = []
  try {
    const parsed = JSON.parse(raw) as PlanItem[]
    if (!Array.isArray(parsed)) {
      return fallback
    }
    v = parsed
  } catch (e) {
    return fallback
  }
  const out: PlanItem[] = []
  for (let i = 0; i < v.length; i++) {
    try {
      const it: PlanItem = v[i]
      const id: string = typeof it.id === 'string' ? it.id : ''
      const text: string = typeof it.text === 'string' ? it.text : ''
      const priority: string = it.priority === 'high' || it.priority === 'low' ? it.priority : 'medium'
      const order: number = typeof it.order === 'number' ? it.order : i
      // 子步骤：脏数据一律清掉文本为空的项，保证 UI 拿到的 steps 永远可用
      const steps: PlanStep[] = []
      if (Array.isArray(it.steps)) {
        for (let s = 0; s < it.steps.length; s++) {
          const raw: PlanStep = it.steps[s]
          if (raw === undefined || raw === null || typeof raw.text !== 'string' || raw.text.trim() === '') {
            continue
          }
          const sid: string = typeof raw.id === 'string' && raw.id !== '' ? raw.id : 'ps-' + (steps.length + 1).toString()
          steps.push({ id: sid, text: raw.text, done: raw.done === true })
        }
      }
      out.push({
        id: id,
        text: text,
        done: it.done === true,
        order: order,
        priority: priority,
        note: typeof it.note === 'string' ? it.note : '',
        planType: typeof it.planType === 'string' ? it.planType : '',
        period: typeof it.period === 'string' ? it.period : '',
        category: typeof it.category === 'string' ? it.category : '',
        planDate: typeof it.planDate === 'string' ? it.planDate : '',
        planDateEnd: typeof it.planDateEnd === 'string' ? it.planDateEnd : '',
        steps: steps,
        dueDate: typeof it.dueDate === 'string' ? it.dueDate : '',
        durationMinutes: typeof it.durationMinutes === 'number' ? it.durationMinutes : 0,
        description: typeof it.description === 'string' ? it.description : ''
      })
    } catch (e) {
      // 脏条目：跳过，保留其余清单
    }
  }
  return out
}

/** planItems 写入云端的 JSON 形状：与 2in1 端 PlanItem 的可选字段语义一致（空值省略） */
interface PlanItemJson {
  id: string
  text: string
  done: boolean
  order: number
  priority: string
  note: string
  planType?: string
  period?: string
  category?: string
  planDate?: string
  planDateEnd?: string
  steps?: PlanStep[]
  dueDate?: string
  durationMinutes?: number
  description?: string
}

/**
 * planItems 编码：**可选字段为空时一律省略**。
 * 2in1 端用 `item.planDate ?? dateKey(note.createdAt)` 做回退，若手机端写入 planDate: ""，
 * 那边会拿到空串当成真实日期 ⇒ 按日汇总错位。所以编码必须与 2in1 的 JSON 形状一致。
 */
function encodePlanItems(items: PlanItem[]): string {
  const out: PlanItemJson[] = []
  for (let i = 0; i < items.length; i++) {
    const it: PlanItem = items[i]
    const rec: PlanItemJson = {
      id: it.id,
      text: it.text,
      done: it.done,
      order: it.order,
      priority: it.priority,
      note: it.note
    }
    if (it.planType !== '') {
      rec.planType = it.planType
    }
    if (it.period !== '') {
      rec.period = it.period
    }
    if (it.category !== '') {
      rec.category = it.category
    }
    if (it.planDate !== '') {
      rec.planDate = it.planDate
    }
    if (it.planDateEnd !== '') {
      rec.planDateEnd = it.planDateEnd
    }
    if (it.steps.length > 0) {
      const steps: PlanStep[] = []
      for (let s = 0; s < it.steps.length; s++) {
        steps.push({ id: it.steps[s].id, text: it.steps[s].text, done: it.steps[s].done })
      }
      rec.steps = steps
    }
    if (it.dueDate !== '') {
      rec.dueDate = it.dueDate
    }
    if (it.durationMinutes > 0) {
      rec.durationMinutes = it.durationMinutes
    }
    if (it.description !== '') {
      rec.description = it.description
    }
    out.push(rec)
  }
  return JSON.stringify(out)
}

function decodeNumber(raw: string, fallback: number): number {
  if (raw === '') {
    return fallback
  }
  try {
    const v = JSON.parse(raw) as number
    if (typeof v === 'number') {
      return v
    }
  } catch (e) {
    return fallback
  }
  return fallback
}

function decodeBoolean(raw: string, fallback: boolean): boolean {
  if (raw === '') {
    return fallback
  }
  try {
    const v = JSON.parse(raw) as boolean
    if (typeof v === 'boolean') {
      return v
    }
  } catch (e) {
    return fallback
  }
  return fallback
}

/* --------------------------- 自描述字段数组（M8） --------------------------- */

/**
 * wire doc（v2，DESIGN-v2 §5.2）：业务字段改成自描述数组，未知字段天然可传递。
 *   {"id","hlc","deviceId","updatedAt","deletedAt","fields":[{"n","v","c"}]}
 * v 是 JSON 编码值（字符串带引号、数组/对象为 JSON），c 是该字段的 HLC。
 * 本地存储仍是 v1 扁平形状（entities.data 带全部业务字段 + fieldHlc），
 * 云端口（op 行/快照）用 toWireDoc/fromWireDoc 双向转换。
 */
export interface WireField {
  n: string
  v: string
  c: string
}

export interface WireDoc {
  id: string
  hlc: string
  deviceId: string
  updatedAt: string
  deletedAt: string
  fields: WireField[]
}

interface RawWireField {
  n?: string
  v?: string
  c?: string
}

interface RawWireDoc {
  id?: string
  hlc?: string
  deviceId?: string
  updatedAt?: string
  deletedAt?: string
  fields?: RawWireField[]
}

const HEADER_KEY_LIST: string[] = ['id', 'hlc', 'fieldHlc', 'deviceId', 'updatedAt', 'deletedAt']

function isHeaderKey(key: string): boolean {
  for (let i = 0; i < HEADER_KEY_LIST.length; i++) {
    if (HEADER_KEY_LIST[i] === key) {
      return true
    }
  }
  return false
}

/** 宽松解析 wire doc；非 wire 形状（v1 扁平）返回 null */
function parseWireDoc(json: string): WireDoc | null {
  if (json === '') {
    return null
  }
  let raw: RawWireDoc
  try {
    raw = JSON.parse(json) as RawWireDoc
  } catch (e) {
    return null
  }
  if (raw === null || raw === undefined || !Array.isArray(raw.fields)) {
    return null
  }
  const doc: WireDoc = {
    id: raw.id === undefined ? '' : raw.id,
    hlc: raw.hlc === undefined ? '' : raw.hlc,
    deviceId: raw.deviceId === undefined ? '' : raw.deviceId,
    updatedAt: raw.updatedAt === undefined ? '' : raw.updatedAt,
    deletedAt: raw.deletedAt === undefined ? '' : raw.deletedAt,
    fields: []
  }
  const rawFields: RawWireField[] = raw.fields
  for (let i = 0; i < rawFields.length; i++) {
    const item: RawWireField = rawFields[i]
    if (item === undefined || item === null) {
      continue
    }
    const n: string = item.n === undefined ? '' : item.n
    if (n === '') {
      continue
    }
    const field: WireField = {
      n: n,
      v: item.v === undefined ? '' : item.v,
      c: item.c === undefined ? '' : item.c
    }
    doc.fields.push(field)
  }
  return doc
}

/** 文档是否为 wire v2 形状（自描述字段数组） */
export function isWireDoc(json: string): boolean {
  return parseWireDoc(json) !== null
}

/** 把任意文本当成「已编码值」：非法 JSON 则转成字符串编码，保证下游 JSON 合法 */
function ensureEncoded(value: string): string {
  const text: string = value.trim()
  if (text === '') {
    return '""'
  }
  try {
    JSON.parse(text)
    return text
  } catch (e) {
    return JSON.stringify(value)
  }
}

/** 追加 v1 文档里不在白名单/头字段里的未知字段（前向兼容：不认识也原样保留） */
function appendUnknownFields(entity: string, json: string, fields: Map<string, string>): void {
  if (json === '' || parseWireDoc(json) !== null) {
    return
  }
  let rec: Record<string, Object>
  try {
    rec = JSON.parse(json) as Record<string, Object>
  } catch (e) {
    return
  }
  if (rec === null || rec === undefined) {
    return
  }
  const known: Set<string> = new Set<string>(fieldNames(entity))
  const keys: string[] = Object.keys(rec)
  for (let i = 0; i < keys.length; i++) {
    const key: string = keys[i]
    if (key === '' || isHeaderKey(key) || known.has(key)) {
      continue
    }
    const value: Object | undefined = rec[key]
    if (value === undefined) {
      continue
    }
    fields.set(key, JSON.stringify(value))
  }
}

/** 取 Map 里未知字段（不在白名单/头字段）的 JSON 片段，拼回复合文档尾部 */
function withExtraFields(entity: string, fields: Map<string, string>, baseJson: string): string {
  const known: Set<string> = new Set<string>(fieldNames(entity))
  const parts: string[] = []
  fields.forEach((value: string, key: string): void => {
    if (key === '' || isHeaderKey(key) || known.has(key)) {
      return
    }
    if (value === undefined || value === null) {
      return
    }
    parts.push(JSON.stringify(key) + ':' + value)
  })
  if (parts.length === 0) {
    return baseJson
  }
  parts.sort()
  return baseJson.substring(0, baseJson.length - 1) + ',' + parts.join(',') + '}'
}

/** 未知实体：把全部业务字段原样拼成文档，头留空由 withHeader 补 */
function fieldsToBlankDoc(fields: Map<string, string>): string {
  const keys: string[] = []
  fields.forEach((_value: string, key: string): void => {
    if (key !== '' && !isHeaderKey(key)) {
      keys.push(key)
    }
  })
  keys.sort()
  const parts: string[] = ['"id":""', '"hlc":""', '"fieldHlc":[]', '"deviceId":""', '"updatedAt":""', '"deletedAt":""']
  for (let i = 0; i < keys.length; i++) {
    const value: string | undefined = fields.get(keys[i])
    if (value === undefined) {
      continue
    }
    parts.push(JSON.stringify(keys[i]) + ':' + value)
  }
  return '{' + parts.join(',') + '}'
}

/**
 * 本地文档（v1 扁平）→ wire doc（自描述字段数组）。
 * 白名单字段 + 未知字段都进 fields；字段时钟取 fieldHlc，缺失回退文档 hlc。
 */
export function toWireDoc(json: string, entity: string): string {
  if (json === '') {
    return ''
  }
  if (parseWireDoc(json) !== null) {
    return json
  }
  const header: DocHeader = readHeader(json)
  const fields: Map<string, string> = docToFields(entity, json)
  const clockMap: Map<string, string> = new Map<string, string>()
  for (let i = 0; i < header.fieldHlc.length; i++) {
    const clock: FieldClock = header.fieldHlc[i]
    clockMap.set(clock.field, clock.hlc)
  }
  const names: string[] = []
  const known: string[] = fieldNames(entity)
  for (let i = 0; i < known.length; i++) {
    names.push(known[i])
  }
  fields.forEach((_value: string, key: string): void => {
    if (key === '' || isHeaderKey(key)) {
      return
    }
    let exists: boolean = false
    for (let i = 0; i < names.length; i++) {
      if (names[i] === key) {
        exists = true
        break
      }
    }
    if (!exists) {
      names.push(key)
    }
  })
  names.sort()
  const wireFields: WireField[] = []
  for (let i = 0; i < names.length; i++) {
    const value: string | undefined = fields.get(names[i])
    if (value === undefined || value === '') {
      continue
    }
    const clock: string | undefined = clockMap.get(names[i])
    const field: WireField = {
      n: names[i],
      v: value,
      c: clock === undefined ? header.hlc : clock
    }
    wireFields.push(field)
  }
  const doc: WireDoc = {
    id: header.id,
    hlc: header.hlc,
    deviceId: header.deviceId,
    updatedAt: header.updatedAt,
    deletedAt: header.deletedAt,
    fields: wireFields
  }
  return JSON.stringify(doc)
}

/** wire doc → 本地文档（v1 扁平，未知字段保留为顶层键）；非 wire 原样返回 */
export function fromWireDoc(json: string): string {
  if (json === '') {
    return json
  }
  const wire: WireDoc | null = parseWireDoc(json)
  if (wire === null) {
    return json
  }
  const clocks: FieldClock[] = []
  const parts: string[] = []
  for (let i = 0; i < wire.fields.length; i++) {
    const field: WireField = wire.fields[i]
    const clock: FieldClock = { field: field.n, hlc: field.c }
    clocks.push(clock)
    parts.push(JSON.stringify(field.n) + ':' + ensureEncoded(field.v))
  }
  return '{"id":' + JSON.stringify(wire.id) +
    ',"hlc":' + JSON.stringify(wire.hlc) +
    ',"fieldHlc":' + JSON.stringify(clocks) +
    ',"deviceId":' + JSON.stringify(wire.deviceId) +
    ',"updatedAt":' + JSON.stringify(wire.updatedAt) +
    ',"deletedAt":' + JSON.stringify(wire.deletedAt) +
    (parts.length > 0 ? ',' + parts.join(',') : '') + '}'
}

/* --------------------------- 文档 → 字段 Map --------------------------- */

export function docToFields(entity: string, json: string): Map<string, string> {
  const fields: Map<string, string> = new Map<string, string>()
  if (json === '') {
    appendUnknownFields(entity, json, fields)
    return fields
  }
  const wire: WireDoc | null = parseWireDoc(json)
  if (wire !== null) {
    // v2 wire 形状：字段名/值/时钟都在数组里，未知字段也一并带出
    for (let i = 0; i < wire.fields.length; i++) {
      fields.set(wire.fields[i].n, wire.fields[i].v)
    }
    appendUnknownFields(entity, json, fields)
    return fields
  }
  if (entity === ENTITY_NOTE) {
    const n: Note = JSON.parse(json) as Note
    fields.set('title', JSON.stringify(n.title))
    fields.set('contentMarkdown', JSON.stringify(n.contentMarkdown))
    fields.set('notebookId', JSON.stringify(n.notebookId))
    fields.set('kind', JSON.stringify(n.kind))
    fields.set('tags', JSON.stringify(n.tags))
    fields.set('color', JSON.stringify(n.color))
    fields.set('pinned', JSON.stringify(n.pinned))
    fields.set('aiGenerated', JSON.stringify(n.aiGenerated))
    fields.set('createdAt', JSON.stringify(n.createdAt))
    fields.set('source', JSON.stringify(n.source))
    fields.set('planItems', encodePlanItems(n.planItems))
    appendUnknownFields(entity, json, fields)
    return fields
  }
  if (entity === ENTITY_NOTEBOOK) {
    const nb: Notebook = JSON.parse(json) as Notebook
    fields.set('name', JSON.stringify(nb.name))
    fields.set('icon', JSON.stringify(nb.icon))
    fields.set('sort', JSON.stringify(nb.sort))
    appendUnknownFields(entity, json, fields)
    return fields
  }
  if (entity === ENTITY_REPORT) {
    const r: Report = JSON.parse(json) as Report
    fields.set('type', JSON.stringify(r.type))
    fields.set('title', JSON.stringify(r.title))
    fields.set('contentMarkdown', JSON.stringify(r.contentMarkdown))
    fields.set('dateFrom', JSON.stringify(r.dateFrom))
    fields.set('dateTo', JSON.stringify(r.dateTo))
    fields.set('sources', JSON.stringify(r.sources))
    fields.set('createdAt', JSON.stringify(r.createdAt))
    appendUnknownFields(entity, json, fields)
    return fields
  }
  if (entity === ENTITY_CHAT_THREAD) {
    const t: ChatThread = JSON.parse(json) as ChatThread
    fields.set('title', JSON.stringify(t.title))
    fields.set('createdAt', JSON.stringify(t.createdAt))
    fields.set('messageCount', JSON.stringify(t.messageCount))
    appendUnknownFields(entity, json, fields)
    return fields
  }
  if (entity === ENTITY_MESSAGE) {
    const m: StoredMessage = JSON.parse(json) as StoredMessage
    fields.set('threadId', JSON.stringify(m.threadId))
    fields.set('role', JSON.stringify(m.role))
    fields.set('content', JSON.stringify(m.content))
    fields.set('thinking', JSON.stringify(m.thinking))
    fields.set('sources', JSON.stringify(m.sources))
    fields.set('createdAt', JSON.stringify(m.createdAt))
    appendUnknownFields(entity, json, fields)
    return fields
  }
  if (entity === ENTITY_SETTINGS) {
    const s: StoredSettings = JSON.parse(json) as StoredSettings
    fields.set('provider', JSON.stringify(s.provider))
    fields.set('baseUrl', JSON.stringify(s.baseUrl))
    fields.set('model', JSON.stringify(s.model))
    fields.set('temperature', JSON.stringify(s.temperature))
    fields.set('mockEnabled', JSON.stringify(s.mockEnabled))
    appendUnknownFields(entity, json, fields)
    return fields
  }
  appendUnknownFields(entity, json, fields)
  return fields
}

/* --------------------------- 字段 Map → 文档 --------------------------- */

export function fieldsToDoc(entity: string, fields: Map<string, string>): string {
  if (entity === ENTITY_NOTE) {
    const note: Note = {
      id: '',
      hlc: '',
      fieldHlc: [],
      deviceId: '',
      updatedAt: '',
      deletedAt: '',
      title: decodeString(valueAt(fields, 'title'), ''),
      contentMarkdown: decodeString(valueAt(fields, 'contentMarkdown'), ''),
      notebookId: decodeString(valueAt(fields, 'notebookId'), ''),
      kind: decodeString(valueAt(fields, 'kind'), 'memo'),
      tags: decodeStringArray(valueAt(fields, 'tags'), []),
      color: decodeString(valueAt(fields, 'color'), ''),
      pinned: decodeBoolean(valueAt(fields, 'pinned'), false),
      aiGenerated: decodeBoolean(valueAt(fields, 'aiGenerated'), false),
      createdAt: decodeString(valueAt(fields, 'createdAt'), ''),
      source: decodeString(valueAt(fields, 'source'), ''),
      planItems: decodePlanItems(valueAt(fields, 'planItems'), [])
    }
    return withExtraFields(entity, fields, JSON.stringify(note))
  }
  if (entity === ENTITY_NOTEBOOK) {
    const nb: Notebook = {
      id: '',
      hlc: '',
      fieldHlc: [],
      deviceId: '',
      updatedAt: '',
      deletedAt: '',
      name: decodeString(valueAt(fields, 'name'), ''),
      icon: decodeString(valueAt(fields, 'icon'), ''),
      sort: decodeNumber(valueAt(fields, 'sort'), 0)
    }
    return withExtraFields(entity, fields, JSON.stringify(nb))
  }
  if (entity === ENTITY_REPORT) {
    const r: Report = {
      id: '',
      hlc: '',
      fieldHlc: [],
      deviceId: '',
      updatedAt: '',
      deletedAt: '',
      type: decodeString(valueAt(fields, 'type'), 'daily'),
      title: decodeString(valueAt(fields, 'title'), ''),
      contentMarkdown: decodeString(valueAt(fields, 'contentMarkdown'), ''),
      dateFrom: decodeString(valueAt(fields, 'dateFrom'), ''),
      dateTo: decodeString(valueAt(fields, 'dateTo'), ''),
      sources: decodeStringArray(valueAt(fields, 'sources'), []),
      createdAt: decodeString(valueAt(fields, 'createdAt'), '')
    }
    return withExtraFields(entity, fields, JSON.stringify(r))
  }
  if (entity === ENTITY_CHAT_THREAD) {
    const t: ChatThread = {
      id: '',
      hlc: '',
      fieldHlc: [],
      deviceId: '',
      updatedAt: '',
      deletedAt: '',
      title: decodeString(valueAt(fields, 'title'), ''),
      createdAt: decodeString(valueAt(fields, 'createdAt'), ''),
      messageCount: decodeNumber(valueAt(fields, 'messageCount'), 0)
    }
    return withExtraFields(entity, fields, JSON.stringify(t))
  }
  if (entity === ENTITY_MESSAGE) {
    const m: StoredMessage = {
      id: '',
      hlc: '',
      fieldHlc: [],
      deviceId: '',
      updatedAt: '',
      deletedAt: '',
      threadId: decodeString(valueAt(fields, 'threadId'), ''),
      role: decodeString(valueAt(fields, 'role'), 'user'),
      content: decodeString(valueAt(fields, 'content'), ''),
      thinking: decodeStringArray(valueAt(fields, 'thinking'), []),
      sources: decodeChatSources(valueAt(fields, 'sources'), []),
      createdAt: decodeString(valueAt(fields, 'createdAt'), '')
    }
    return withExtraFields(entity, fields, JSON.stringify(m))
  }
  if (entity === ENTITY_SETTINGS) {
    const s: StoredSettings = {
      id: '',
      hlc: '',
      fieldHlc: [],
      deviceId: '',
      updatedAt: '',
      deletedAt: '',
      provider: decodeString(valueAt(fields, 'provider'), ''),
      baseUrl: decodeString(valueAt(fields, 'baseUrl'), ''),
      model: decodeString(valueAt(fields, 'model'), ''),
      temperature: decodeNumber(valueAt(fields, 'temperature'), 0.7),
      mockEnabled: decodeBoolean(valueAt(fields, 'mockEnabled'), true)
    }
    return withExtraFields(entity, fields, JSON.stringify(s))
  }
  // 未知实体（含未来新增实体）：把已知/未知字段原样拼成文档，头由 withHeader 补
  return fieldsToBlankDoc(fields)
}

/* --------------------------- 文档头读写 --------------------------- */

export function readHeader(json: string): DocHeader {
  const header: DocHeader = {
    id: '',
    hlc: '',
    fieldHlc: [],
    deviceId: '',
    updatedAt: '',
    deletedAt: ''
  }
  if (json === '') {
    return header
  }
  try {
    const raw: HeaderHolder = JSON.parse(json) as HeaderHolder
    if (typeof raw.id === 'string') {
      header.id = raw.id
    }
    if (typeof raw.hlc === 'string') {
      header.hlc = raw.hlc
    }
    if (typeof raw.deviceId === 'string') {
      header.deviceId = raw.deviceId
    }
    if (typeof raw.updatedAt === 'string') {
      header.updatedAt = raw.updatedAt
    }
    if (typeof raw.deletedAt === 'string') {
      header.deletedAt = raw.deletedAt
    }
    if (Array.isArray(raw.fieldHlc)) {
      const clocks: FieldClock[] = []
      for (let i = 0; i < raw.fieldHlc.length; i++) {
        const item: FieldClock = raw.fieldHlc[i]
        if (item !== undefined && item !== null && typeof item.field === 'string' && typeof item.hlc === 'string') {
          const clock: FieldClock = { field: item.field, hlc: item.hlc }
          clocks.push(clock)
        }
      }
      header.fieldHlc = clocks
    }
  } catch (e) {
    return header
  }
  const wireClock: FieldClock[] = wireFieldClocks(json)
  if (wireClock.length > 0) {
    header.fieldHlc = wireClock
  }
  return header
}

/** 从 wire doc 的 fields[].c 提取字段时钟；非 wire 返回空数组 */
function wireFieldClocks(json: string): FieldClock[] {
  const wire: WireDoc | null = parseWireDoc(json)
  const clocks: FieldClock[] = []
  if (wire === null) {
    return clocks
  }
  for (let i = 0; i < wire.fields.length; i++) {
    const field: WireField = wire.fields[i]
    if (field.c === '') {
      continue
    }
    const clock: FieldClock = { field: field.n, hlc: field.c }
    clocks.push(clock)
  }
  return clocks
}

/** 把文档头写回实体 JSON 的顶层；业务字段原样保留 */
export function withHeader(entity: string, json: string, header: DocHeader): string {
  const normalized: string = parseWireDoc(json) !== null ? fromWireDoc(json) : json
  let obj: HeaderHolder
  if (normalized === '') {
    obj = {
      id: '',
      hlc: '',
      fieldHlc: [],
      deviceId: '',
      updatedAt: '',
      deletedAt: ''
    }
  } else {
    obj = JSON.parse(normalized) as HeaderHolder
  }
  obj.id = header.id
  obj.hlc = header.hlc
  obj.fieldHlc = header.fieldHlc
  obj.deviceId = header.deviceId
  obj.updatedAt = header.updatedAt
  obj.deletedAt = header.deletedAt
  return JSON.stringify(obj)
}

/* --------------------------- 便捷断言 --------------------------- */

/** 文档是否墓碑（已删除） */
export function isDeleted(json: string): boolean {
  return readHeader(json).deletedAt !== ''
}

/** 文档逻辑时钟（缺省视为最旧） */
export function docHlc(json: string): string {
  return readHeader(json).hlc
}

/** 取单字段原始编码值（'': 不存在） */
export function rawField(json: string, entity: string, field: string): string {
  const fields: Map<string, string> = docToFields(entity, json)
  const v: string | undefined = fields.get(field)
  if (v === undefined) {
    return ''
  }
  return v
}

/** 文档头时钟与 Hlc 的比较（供调试/断言） */
export function headerNewer(a: string, b: string): boolean {
  return Hlc.compare(readHeader(a).hlc, readHeader(b).hlc) > 0
}

/* --------------------------- 单字段写入（冲突裁决用） --------------------------- */

/**
 * 只写一个字段：把 docJson 中的 field 替换成 encodedValue（DocCodec 字段编码值）。
 * 用于冲突裁决「采用远端值」：remoteValue 是单字段编码值，绝不能当整篇文档反序列化。
 * 边角保护：docJson 为空、字段不在白名单、encodedValue 为空串时原样返回，绝不写坏文档。
 */
export function setEncodedField(docJson: string, entity: string, field: string, encodedValue: string): string {
  if (docJson === '' || encodedValue === '') {
    return docJson
  }
  const fields: Map<string, string> = docToFields(entity, docJson)
  // 白名单字段，或文档里已存在的前向兼容未知字段，都允许裁决写回
  if (!fields.has(field)) {
    const names: string[] = fieldNames(entity)
    let allowed: boolean = false
    let i: number = 0
    while (i < names.length) {
      if (names[i] === field) {
        allowed = true
        break
      }
      i++
    }
    if (!allowed) {
      return docJson
    }
  }
  fields.set(field, encodedValue)
  return fieldsToDoc(entity, fields)
}
