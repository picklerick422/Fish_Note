/**
 * 增量同步 v2 · 实体注册表（纯逻辑，不依赖 React / zustand / 浏览器 API）
 *
 * 依据 DESIGN-v2.md §3.2/§3.3 登记 14 个同步实体：
 * 实体名 → 所在 zustand persist 键 + state 集合字段 + 字段策略 + id 规则。
 * `fields` 里没列出的字段按 `DEFAULT_FIELD_STRATEGY`（lww）处理 —— 前向兼容：
 * 手机端/壳升级后新增的字段，Web 旧的注册表也能收发，不会把数据抹掉。
 */
import type { EntityRecord, FieldMap } from './types.ts'
import { decodeFieldValue, encodeFieldValue, isRecord } from './types.ts'

/** 字段同步策略（DESIGN §3.3） */
export type FieldStrategy =
  | 'lww' // 整值 last-write-wins（标题/类型/颜色/笔记本等）
  | 'text3' // 文本三路合并（contentMarkdown / content）；Web 侧只需标注给编辑守卫用
  | 'setAdd' // 集合并集（tags/relatedIds/sources）
  | 'immutable' // 创建后不可变（id/createdAt），只在新实体首次推送时发送
  | 'derived' // 派生字段，两端各自重算（updatedAt 取 max、Notebook.count…），不参与同步
  | 'skip' // 不同步（WeRead 派生进度、AI 分析缓存等）
  | `biz:${string}` // 业务规则（如 weread 的 highlights 元素级 LWW），Web 侧整值应用

/** 同步域内的 zustand persist 键（DESIGN §3.1 白名单） */
export type StoreKey =
  | 'sg-notes'
  | 'sg-reports'
  | 'sg-chat'
  | 'sg-vocab'
  | 'sg-books'
  | 'sg-ielts'
  | 'sg-speaking'
  | 'sg-ielts-chat'
  | 'sg-daily-history'

export const SYNCED_STORE_KEYS: readonly StoreKey[] = [
  'sg-notes',
  'sg-reports',
  'sg-chat',
  'sg-vocab',
  'sg-books',
  'sg-ielts',
  'sg-speaking',
  'sg-ielts-chat',
  'sg-daily-history',
]

export interface EntityDef {
  /** 线上实体名（契约固定，不得改） */
  readonly name: string
  readonly store: StoreKey
  /** state 里的集合字段名；null = 单例（profile） */
  readonly collection: string | null
  /** 单例固定 id（profile = 'default'） */
  readonly fixedId?: string
  /** 集合元素无 id 字段时用派生 key（ielts_topic） */
  readonly deriveId?: (record: EntityRecord) => string
  /** 元素记录是否自带 id 字段；false 时写回前要剥掉合成 id */
  readonly storesId: boolean
  /** 2in1 侧是否存在本地集合（chat_thread/message=false，只登记不应用） */
  readonly local: boolean
  readonly fields: Readonly<Record<string, FieldStrategy>>
  /**
   * 契约 D15：线上字段名与 2in1 原生结构不一致时的补充编码。
   * 返回值为线上字段的**原始值**，由 encodeRecordFields 统一 JSON 编码并套用字段策略。
   */
  readonly wireEncode?: (record: EntityRecord, options: EncodeOptions) => Record<string, unknown>
  /**
   * 契约 D15：线上 fields → 2in1 原生结构的反向映射（就地改写/删除 decodePatchFields 的结果）。
   * 例：report 的 dateFrom/dateTo → dateRange{start,end}；notebook 的 sort 直接丢弃。
   */
  readonly wireDecode?: (fields: FieldMap, out: EntityRecord, existing?: EntityRecord) => void
}

/** 未登记字段的缺省策略：整值 LWW（前向兼容，不做静默丢弃） */
export const DEFAULT_FIELD_STRATEGY: FieldStrategy = 'lww'

/* ---------------- 14 个实体定义 ---------------- */

const NOTE_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  title: 'lww',
  contentMarkdown: 'text3',
  notebookId: 'lww',
  kind: 'lww',
  tags: 'setAdd',
  color: 'lww',
  pinned: 'lww',
  createdAt: 'immutable',
  updatedAt: 'derived',
  deletedAt: 'lww',
  aiGenerated: 'lww',
  planItems: 'lww', // DESIGN §3.5：P2 整数组 LWW（P1 已删 syncPlanNote 写回）
  category: 'lww',
  source: 'lww',
  relatedIds: 'setAdd',
  autoCategory: 'derived',
  autoConfidence: 'derived',
}

const NOTEBOOK_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  name: 'lww',
  icon: 'lww',
  /** 契约 D15②：线上额外发 sort（= 2in1 notebooks 数组下标），手机端按它排序 */
  sort: 'lww',
  count: 'derived', // 由本地 notes 重算，不同步
}

const REPORT_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  type: 'lww',
  title: 'lww',
  contentMarkdown: 'text3',
  /** 2in1 原生结构 {start,end}，不上云；线上是 dateFrom/dateTo（契约 D15①） */
  dateRange: 'skip',
  dateFrom: 'lww',
  dateTo: 'lww',
  sources: 'setAdd',
  createdAt: 'immutable',
  /** 2in1 独有字段：手机端按未知字段保留（前向兼容） */
  status: 'lww',
}

/* ---------------- 契约 D15：线上字段名映射（以手机端 DocCodec.fieldNames() 为准） ---------------- */

/** D15①：2in1 `dateRange{start,end}` → 线上 `dateFrom`/`dateTo` */
function encodeReportWire(record: EntityRecord): Record<string, unknown> {
  const range = isRecord(record.dateRange) ? record.dateRange : {}
  return {
    dateFrom: typeof range.start === 'string' ? range.start : '',
    dateTo: typeof range.end === 'string' ? range.end : '',
  }
}

/** D15①：线上 `dateFrom`/`dateTo` → 2in1 `dateRange{start,end}`（只给到其中一个时用本地值补齐） */
function decodeReportWire(fields: FieldMap, out: EntityRecord, existing?: EntityRecord): void {
  const hasFrom = 'dateFrom' in fields
  const hasTo = 'dateTo' in fields
  if (!hasFrom && !hasTo) return
  const previous = existing && isRecord(existing.dateRange) ? existing.dateRange : {}
  const start = hasFrom ? out.dateFrom : previous.start
  const end = hasTo ? out.dateTo : previous.end
  delete out.dateFrom
  delete out.dateTo
  out.dateRange = { start: typeof start === 'string' ? start : '', end: typeof end === 'string' ? end : '' }
}

/** D15②：notebook 线上额外发 sort（2in1 notebooks 数组下标）；无下标上下文时省略 */
function encodeNotebookWire(_record: EntityRecord, options: EncodeOptions): Record<string, unknown> {
  return typeof options.index === 'number' && options.index >= 0 ? { sort: options.index } : {}
}

/** D15②：2in1 顺序以数组为准，应用时丢弃远端 sort（不写进 store） */
function decodeNotebookWire(_fields: FieldMap, out: EntityRecord): void {
  delete out.sort
}

const MESSAGE_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  role: 'lww',
  content: 'text3',
  thinkingSteps: 'lww',
  sources: 'setAdd',
  timestamp: 'lww',
}

/** chat_thread：手机端有，2in1 固定单线程无本地集合 —— 只登记，pull 到该类 patch 记 diag 后忽略 */
const CHAT_THREAD_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  title: 'lww',
  createdAt: 'immutable',
  updatedAt: 'lww',
}

const VOCAB_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  word: 'lww',
  phonetic: 'lww',
  meaning: 'lww',
  exampleSentence: 'lww',
  exampleTranslation: 'lww',
  tag: 'lww',
  starred: 'lww',
  mastery: 'lww',
  nextReview: 'lww',
  difficulty: 'lww',
  sourceText: 'lww',
  createdAt: 'immutable',
  reviewCount: 'lww',
  lastReviewedAt: 'lww',
}

/** weread_book：只同步「用户创作」部分（DESIGN §3.7）；书架成员关系见 removedBookIds（未登记，见报告） */
const WEREAD_BOOK_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  bookId: 'immutable',
  isTop: 'lww',
  aiNotes: 'biz:weread.aiNotes',
  highlights: 'biz:weread.highlights', // 壳侧元素级 LWW（highlights[].note），Web 整数组应用
  reviews: 'biz:weread.reviews', // 壳侧元素级 LWW（reviews[].localContent），Web 整数组应用
  // ===== 以下为微信读书云端派生数据，不同步（DESIGN §3.7）=====
  type: 'skip',
  title: 'skip',
  author: 'skip',
  cover: 'skip',
  deepLink: 'skip',
  category: 'skip',
  intro: 'skip',
  translator: 'skip',
  publisher: 'skip',
  publishTime: 'skip',
  isbn: 'skip',
  wordCount: 'skip',
  rating: 'skip',
  ratingCount: 'skip',
  progress: 'skip',
  currentChapterUid: 'skip',
  currentChapterTitle: 'skip',
  recordReadingTime: 'skip',
  finishReading: 'skip',
  finishTime: 'skip',
  readUpdateTime: 'skip',
  secret: 'skip',
  chapters: 'skip',
  lastContentSyncAt: 'skip',
  syncError: 'skip',
}

const IELTS_ESSAY_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  title: 'lww',
  topic: 'lww',
  content: 'text3',
  score: 'lww',
  suggestions: 'lww',
  correctedContent: 'text3',
  generalFeedback: 'text3',
  summary: 'lww',
  translation: 'lww',
  correctedTranslation: 'lww',
  createdAt: 'immutable',
}

/** writingTopics 在本地没有 id 字段，操作（增删）都按 createdAt 定位 → 派生 key 必须和 Web 端索引一致 */
const IELTS_TOPIC_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  type: 'lww',
  title: 'lww',
  description: 'text3',
  chart: 'lww',
  createdAt: 'immutable',
}

const STUDY_PLAN_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  title: 'lww',
  description: 'text3',
  items: 'lww', // 与 note.planItems 各自独立真源，P2 整数组 LWW（DESIGN §3.5）
  createdAt: 'immutable',
}

const SPEAKING_RECORD_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  part: 'lww',
  topic: 'lww',
  items: 'lww', // DESIGN §3.4：SpeakingRecord.items 以 questionId 索引，整条记录 LWW，不做元素级
  overall: 'text3',
  bandHint: 'lww',
  criteria: 'lww',
  createdAt: 'immutable',
}

const IELTS_CHAT_MESSAGE_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  role: 'lww',
  content: 'text3',
}

const DAILY_RECORD_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  id: 'immutable',
  input: 'lww',
  output: 'text3',
  style: 'lww',
  saved: 'lww',
  createdAt: 'immutable',
}

/** 雅思 profile 单例：四个业务字段；enabled 是设备本地开关（不跨设备），ieltsView/activeFeature 是 UI 状态 */
const PROFILE_FIELDS: Readonly<Record<string, FieldStrategy>> = {
  currentScore: 'lww',
  targetScore: 'lww',
  examDate: 'lww',
  weeklyHours: 'lww',
}

/** ielts_topic 派生 id（DESIGN §3.2：`'t:'+createdAt+':'+type`） */
export function deriveTopicId(record: EntityRecord): string {
  const createdAt = typeof record.createdAt === 'string' ? record.createdAt : ''
  const type = typeof record.type === 'string' ? record.type : ''
  return `t:${createdAt}:${type}`
}

export const ENTITY_DEFS: readonly EntityDef[] = [
  { name: 'note', store: 'sg-notes', collection: 'notes', storesId: true, local: true, fields: NOTE_FIELDS },
  {
    name: 'notebook',
    store: 'sg-notes',
    collection: 'notebooks',
    storesId: true,
    local: true,
    fields: NOTEBOOK_FIELDS,
    wireEncode: encodeNotebookWire,
    wireDecode: decodeNotebookWire,
  },
  {
    name: 'report',
    store: 'sg-reports',
    collection: 'reports',
    storesId: true,
    local: true,
    fields: REPORT_FIELDS,
    wireEncode: encodeReportWire,
    wireDecode: decodeReportWire,
  },
  // 契约 D15③：2in1 ChatMessage（timestamp 毫秒 / thinkingSteps 对象数组 / sources.excerpt）与手机端语义有损，不跨端同步
  { name: 'message', store: 'sg-chat', collection: 'messages', storesId: true, local: false, fields: MESSAGE_FIELDS },
  { name: 'chat_thread', store: 'sg-chat', collection: null, storesId: true, local: false, fields: CHAT_THREAD_FIELDS },
  { name: 'vocab_item', store: 'sg-vocab', collection: 'vocabList', storesId: true, local: true, fields: VOCAB_FIELDS },
  { name: 'weread_book', store: 'sg-books', collection: 'books', storesId: true, local: true, fields: WEREAD_BOOK_FIELDS },
  { name: 'ielts_essay', store: 'sg-ielts', collection: 'essays', storesId: true, local: true, fields: IELTS_ESSAY_FIELDS },
  {
    name: 'ielts_topic',
    store: 'sg-ielts',
    collection: 'writingTopics',
    storesId: false,
    local: true,
    deriveId: deriveTopicId,
    fields: IELTS_TOPIC_FIELDS,
  },
  { name: 'study_plan', store: 'sg-ielts', collection: 'studyPlans', storesId: true, local: true, fields: STUDY_PLAN_FIELDS },
  { name: 'speaking_record', store: 'sg-speaking', collection: 'records', storesId: true, local: true, fields: SPEAKING_RECORD_FIELDS },
  { name: 'ielts_chat_message', store: 'sg-ielts-chat', collection: 'messages', storesId: true, local: true, fields: IELTS_CHAT_MESSAGE_FIELDS },
  { name: 'daily_record', store: 'sg-daily-history', collection: 'records', storesId: true, local: true, fields: DAILY_RECORD_FIELDS },
  {
    name: 'profile',
    store: 'sg-ielts',
    collection: null,
    fixedId: 'default',
    storesId: true,
    local: true,
    fields: PROFILE_FIELDS,
  },
]

const ENTITY_MAP: ReadonlyMap<string, EntityDef> = new Map(ENTITY_DEFS.map((def) => [def.name, def]))

/** 实体名 → 定义；未知实体返回 undefined（调用方忽略并记 diag，不报错不删数据） */
export function getEntityDef(name: string): EntityDef | undefined {
  return ENTITY_MAP.get(name)
}

/** 全部已登记实体名（测试/诊断用） */
export function entityNames(): string[] {
  return ENTITY_DEFS.map((def) => def.name)
}

/** 某 store 下的实体名（订阅/apply 分组用） */
export function entityNamesOfStore(store: StoreKey): string[] {
  return ENTITY_DEFS.filter((def) => def.store === store).map((def) => def.name)
}

/** 字段策略：未登记字段按缺省 lww */
export function strategyOf(def: EntityDef, field: string): FieldStrategy {
  return def.fields[field] ?? DEFAULT_FIELD_STRATEGY
}

/** 该字段是否参与同步（skip / derived 不参与） */
export function isSyncableField(def: EntityDef, field: string): boolean {
  const strategy = strategyOf(def, field)
  return strategy !== 'skip' && strategy !== 'derived'
}

/** 是否为三路合并文本字段（编辑守卫只保护这类字段） */
export function isTextField(def: EntityDef, field: string): boolean {
  return strategyOf(def, field) === 'text3'
}

/** 实体记录 id：自带 id / 派生 key / 单例固定 id；无法确定时返回 '' */
export function idOfRecord(def: EntityDef, record: EntityRecord): string {
  if (def.deriveId) return def.deriveId(record)
  if (def.fixedId) return def.fixedId
  const id = record.id
  return typeof id === 'string' ? id : ''
}

/** 基线/幂等键：实体 + id（用 \u0000 分隔，避免 id 里出现冒号造成歧义） */
export function recordKey(entity: string, id: string): string {
  return `${entity}\u0000${id}`
}

/** 记录的 tombstone 判定：deletedAt 为非空字符串 */
export function isTombstoned(record: EntityRecord): boolean {
  return typeof record.deletedAt === 'string' && record.deletedAt !== ''
}

export interface EncodeOptions {
  /** 是否包含 immutable 字段（新实体首次推送时 true） */
  includeImmutable?: boolean
  /** 只编码这些字段（journal 恢复杂项用）；缺省 = 全部可同步字段 */
  fieldNames?: readonly string[]
  /** 集合内数组下标（notebook.sort 等线上位置字段，契约 D15②） */
  index?: number
}

/**
 * 记录 → 线上 FieldMap（值 JSON 编码）。
 * skip / derived 一律不发；immutable 仅在新实体首次推送时发（createdAt 要带过去）。
 */
export function encodeRecordFields(def: EntityDef, record: EntityRecord, options: EncodeOptions = {}): FieldMap {
  const out: FieldMap = {}
  const names = options.fieldNames ?? Object.keys(record)
  for (const field of names) {
    const strategy = strategyOf(def, field)
    if (strategy === 'skip' || strategy === 'derived') continue
    if (strategy === 'immutable' && !options.includeImmutable) continue
    if (!(field in record)) continue
    out[field] = encodeFieldValue(record[field])
  }
  // 契约 D15：原生结构与线上字段名不一致的字段（report.dateRange → dateFrom/dateTo、notebook.sort）
  if (def.wireEncode) {
    const extra = def.wireEncode(record, options)
    for (const [field, value] of Object.entries(extra)) {
      if (options.fieldNames && !options.fieldNames.includes(field)) continue
      const strategy = strategyOf(def, field)
      if (strategy === 'skip' || strategy === 'derived') continue
      if (strategy === 'immutable' && !options.includeImmutable) continue
      out[field] = encodeFieldValue(value)
    }
  }
  return out
}

/**
 * 与基线（上次已同步的 FieldMap）比较，返回变更字段；无变更返回 null。
 * 基线只存「已发送/已应用」的编码值，因此本地任何新编辑都能被精确识别（§7.4 diff）。
 */
export function diffAgainstBaseline(
  def: EntityDef,
  base: FieldMap | undefined,
  record: EntityRecord,
  options: EncodeOptions = {},
): FieldMap | null {
  const current = encodeRecordFields(def, record, options)
  if (!base) return Object.keys(current).length > 0 ? current : null
  const changed: FieldMap = {}
  for (const [field, encoded] of Object.entries(current)) {
    if (base[field] !== encoded) changed[field] = encoded
  }
  return Object.keys(changed).length > 0 ? changed : null
}

/**
 * 远端 patch 的 fields → 本地记录可合并字段。
 * 规则：skip/derived 丢弃；immutable 在本地已有该字段时保留本地值（创建时间不可被改写）。
 */
export function decodePatchFields(def: EntityDef, fields: FieldMap, existing?: EntityRecord): EntityRecord {
  const out: EntityRecord = {}
  for (const [field, raw] of Object.entries(fields)) {
    const strategy = strategyOf(def, field)
    if (strategy === 'skip' || strategy === 'derived') continue
    if (strategy === 'immutable' && existing && existing[field] !== undefined) continue
    out[field] = decodeFieldValue(raw)
  }
  // 契约 D15：反向往 2in1 原生结构映射（report.dateRange / 丢弃 notebook.sort）
  if (def.wireDecode) def.wireDecode(fields, out, existing)
  return out
}

/**
 * 重新计算 Notebook.count（派生字段本地重算）：
 * = 该笔记本下「未删除且非知识卡片」的便签数（与 useNotesStore 的增量维护口径一致）。
 * 引用未变化的笔记本保持原对象，避免无谓渲染。
 */
export function recomputeNotebookCounts(notebooks: EntityRecord[], notes: EntityRecord[]): EntityRecord[] {
  const counts = new Map<string, number>()
  for (const note of notes) {
    if (isTombstoned(note)) continue
    if (note.kind === 'knowledge') continue
    const notebookId = typeof note.notebookId === 'string' ? note.notebookId : ''
    if (!notebookId) continue
    counts.set(notebookId, (counts.get(notebookId) ?? 0) + 1)
  }
  let touched = false
  const next = notebooks.map((notebook) => {
    const id = typeof notebook.id === 'string' ? notebook.id : ''
    const count = counts.get(id) ?? 0
    if (notebook.count === count) return notebook
    touched = true
    return { ...notebook, count }
  })
  return touched ? next : notebooks
}

/** 校验一条 patch 的最小形状（壳侧异常时防御，不抛错） */
export function isValidPatch(value: unknown): value is { seq: number; entity: string; id: string; fields: FieldMap } {
  if (!isRecord(value)) return false
  if (typeof value.entity !== 'string' || typeof value.id !== 'string') return false
  if (typeof value.seq !== 'number') return false
  return isRecord(value.fields) || typeof value.fields === 'undefined'
}
