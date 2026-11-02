/**
 * 鱼记自动记忆 · 原生存储层（MemoryStore）
 * ============================================
 * 职责（与 MemoryEngine 的分界）：
 *  - 负责 filesDir/fishmemory/ 的目录布局、文件读写、config.json 原子替换、meta.json、
 *    L0 帧卡 / 结果队列 / L1 / L2 / L4 画像落盘、保留期清理、容量与文件统计；
 *  - 不负责截图、dHash、AI 调用、定时器、长时任务、悬浮窗（见 MemoryEngine.ets）。
 *
 * 设计约定（对齐 docs/aegis/specs/2026-10-27-auto-record-redesign.md §6 / §9 / §10）：
 *  - 对外路径一律相对 fishmemory 根目录（Web 侧展示/上传需要稳定相对路径）；
 *  - 所有 JSON/文本写盘走 tmp + rename（rename 失败降级直写），避免半截文件；
 *  - jsonl 单行一个 JSON 对象、只追加；读取按行游标分页（游标格式见 pullL0Page / pullResultsPage）；
 *  - 时间一律本地时区：日期键 YYYY-MM-DD，帧 id f_YYYYMMDDTHHmmss，帧文件名 HHmmss.jpg。
 */
import { fileIo as fs } from '@kit.CoreFileKit'
import { common } from '@kit.AbilityKit'
import { hilog } from '@kit.PerformanceAnalysisKit'

const DOMAIN: number = 0x0000
const TAG: string = 'FishNoteMemoryStore'

/** fishmemory 根目录名（位于 filesDir 下） */
export const MEMORY_DIR_NAME: string = 'fishmemory'
/** meta.json 结构版本（结构性变更时 +1，读取时按默认值兜底） */
export const MEMORY_META_VERSION: number = 1
/** 存储层实现版本（写进 meta.version 便于端到端排查） */
export const MEMORY_STORE_VERSION: string = 'memory-store-v1'

/** 活动枚举，与 app/src/types/memory.ts 的 FrameActivity 逐字一致 */
export const FRAME_ACTIVITIES: string[] = ['coding', 'writing', 'reading', 'meeting', 'communication',
  'design', 'research', 'browsing', 'media', 'idle', 'other']
/** 工作分类，与 app/src/lib/classifier.ts 的 WorkCategory 逐字一致 */
export const FRAME_CATEGORIES: string[] = ['开发', '会议', '沟通', '文档', '测试', '设计',
  '数据分析', '学习', '管理', '产品', '生活', '其他']
/** 敏感判定枚举 */
export const FRAME_SENSITIVITIES: string[] = ['none', 'chat', 'payment', 'health', 'private']
/** 帧类型 / 状态枚举 */
export const FRAME_KINDS: string[] = ['change', 'still', 'boundary']
export const FRAME_STATES: string[] = ['analyzed', 'pending', 'skipped', 'failed']

/** config.json 里 FrameJsonSchema.properties 的单个字段描述 */
export interface FrameSchemaProperty {
  type: string
  /** 允许值列表（对应 JSON schema 的 enum 字段；ArkTS 侧字段名避开关键字） */
  enumValues?: string[]
  maxLength?: number
}

/** 与 app/src/types/memory.ts 的 FrameJsonSchema 一致 */
export interface FrameJsonSchema {
  type: string
  required: string[]
  properties: Record<string, FrameSchemaProperty>
}

export interface MemoryPrompts {
  frame: string
  segment: string
}

export interface MemorySchemas {
  frame: FrameJsonSchema
  segment: FrameJsonSchema
}

export interface MemoryAiConfig {
  baseURL: string
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
  prompts: MemoryPrompts
  schema: MemorySchemas
  /** 额外请求头（JSON 字符串，Web 按 buildAIHeaders 生成；opencode 网关需要 x-opencode-session） */
  headers?: string
}

export interface MemoryBudget {
  dailyCalls: number
  dailyTokens: number
}

export interface MemoryPrivacy {
  sensitiveDefault: boolean
  keywords: string[]
}

/** 采集时段限制（Web 下发；start > end 表示跨零点区间，如 22:00–06:00） */
export interface MemorySchedule {
  enabled: boolean
  start: string
  end: string
}

/** 与 app/src/types/memory.ts 的 MemoryConfig 一致（Web 下发，原生只消费） */
export interface MemoryConfig {
  version: string
  enabled: boolean
  intervalSec: number
  stillEverySec: number
  adaptive: boolean
  hashThreshold: number
  ai: MemoryAiConfig
  budget: MemoryBudget
  privacy: MemoryPrivacy
  /** 时段限制：null/缺省 = 全天采集 */
  schedule?: MemorySchedule | null
  /** 原图（frames/<date>/*.jpg）保留天数，默认 1 = 仅当天；L0 文本/队列另按各自保留期清理 */
  keepFramesDays: number
  pauseUntil?: string
}

/** 单帧分析结果，与 app/src/types/memory.ts 的 FrameAnalysis 一致 */
export interface FrameAnalysis {
  activity: string
  category: string
  title: string
  detail: string
  entities: string[]
  sensitivity: string
  confidence: number
}

export interface FrameModelMeta {
  name: string
  ms: number
  tokens: number
  promptVer: string
}

/** L0 帧卡，字段名/取值与 app/src/types/memory.ts 的 L0Frame 逐字一致 */
export interface L0Frame {
  id: string
  ts: string
  kind: string
  hash: string
  app: string
  appSource: string
  title: string
  intervalSec: number
  img?: string
  thumb?: string
  frame?: FrameAnalysis
  model?: FrameModelMeta
  state: string
  skipReason: string | null
  err: string | null
}

/** queue/results-<date>.jsonl 的一行（Web 增量拉取后按 frameId 合并回帧卡） */
export interface MemoryResultRecord {
  frameId: string
  ts: string
  analysis: FrameAnalysis | null
  model: FrameModelMeta | null
  latency: number
  state: string
}

/** meta.json（原生运行时事实源；Web 只读不改） */
export interface MemoryMeta {
  metaVersion: number
  storeVersion: string
  /** config.json 内容哈希，Web 下发同版本时原生可跳过启动 */
  configVersion: string
  /** 结果队列游标（格式 <dateKey>#<line>，'' 表示从头） */
  cursor: string
  /** 帧卡游标（格式 <dateKey>#<line>） */
  framesCursor: string
  callsToday: number
  tokensToday: number
  framesToday: number
  analyzedToday: number
  /** 计数所属日期键，跨天自动归零 */
  dayKey: string
  pauseUntil: string
  lastErr: string
  lastErrAt: string
  lastFrameAt: number
  lastWakeAt: number
  wakeCount: number
  /** 连续 schema 失败次数（>=3 上报模型不可用） */
  schemaFailStreak: number
  /** 当日因时段限制（schedule）跳过的采集拍数 */
  skippedBySchedule: number
  taskMode: string
  capsuleRect: string
}

/** 分页读取结果（items 为原始 JSON 对象，直接回给 Web） */
export interface MemoryPage {
  items: Object[]
  next: string
  hasMore: boolean
}

/** 文件级统计（MemoryNativeStats 的数据来源之一） */
export interface MemoryFileStats {
  framesToday: number
  analyzedToday: number
  pendingFrames: number
  resultLines: number
  frameFiles: number
  queueBytes: number
  storageBytes: number
}

export interface MemoryClearResult {
  range: string
  removedFrames: number
  removedL0: number
  removedL1: number
  removedL2: number
  removedL4: number
  removedQueue: number
  bytes: number
}

// ---------------------------------------------------------------------------
// 时间 / id 工具
// ---------------------------------------------------------------------------

export function pad2(n: number): string {
  if (n < 0) {
    return '00'
  }
  return n < 10 ? '0' + n.toString() : n.toString()
}

/** 本地日期键 YYYY-MM-DD */
export function dateKeyOf(ts: number): string {
  const d: Date = new Date(ts)
  return d.getFullYear().toString() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

/** 本地时间键 HHmmss */
export function timeKeyOf(ts: number): string {
  const d: Date = new Date(ts)
  return pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds())
}

/** 帧 id：f_YYYYMMDDTHHmmss（与 spec §5.4 示例一致） */
export function frameIdOf(ts: number): string {
  const d: Date = new Date(ts)
  return 'f_' + d.getFullYear().toString() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
    'T' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds())
}

/** 本地 ISO 时间（无时区后缀，与 spec 示例 2026-10-27T10:42:03 一致） */
export function isoLocalOf(ts: number): string {
  const d: Date = new Date(ts)
  return dateKeyOf(ts) + 'T' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds())
}

/** 日期键的 0 点毫秒时间戳；非法输入返回 -1 */
export function dayStartMs(dateKey: string): number {
  const t: number = new Date(dateKey + 'T00:00:00').getTime()
  return Number.isNaN(t) ? -1 : t
}

/** 日期键平移（deltaDays 可为负）；非法输入返回当天 */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const base: number = dayStartMs(dateKey)
  if (base < 0) {
    return dateKeyOf(Date.now())
  }
  return dateKeyOf(base + deltaDays * 86400000)
}

/** 是否为合法日期键 YYYY-MM-DD */
export function isDateKey(text: string): boolean {
  return /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(text)
}

/** 把 '' / 非法值归一为今天 */
export function normalizeDateKey(raw: string): string {
  const t: string = raw.trim()
  return isDateKey(t) ? t : dateKeyOf(Date.now())
}

// ---------------------------------------------------------------------------
// 路径
// ---------------------------------------------------------------------------

export function memoryRoot(ctx: common.Context): string {
  return ctx.filesDir + '/' + MEMORY_DIR_NAME
}

export function memoryConfigPath(ctx: common.Context): string {
  return memoryRoot(ctx) + '/config.json'
}

export function memoryMetaPath(ctx: common.Context): string {
  return memoryRoot(ctx) + '/meta.json'
}

export function memoryFramesRoot(ctx: common.Context): string {
  return memoryRoot(ctx) + '/frames'
}

export function memoryFramesDir(ctx: common.Context, dateKey: string): string {
  return memoryFramesRoot(ctx) + '/' + dateKey
}

export function memoryL0Dir(ctx: common.Context): string {
  return memoryRoot(ctx) + '/l0'
}

export function memoryL0Path(ctx: common.Context, dateKey: string): string {
  return memoryL0Dir(ctx) + '/' + dateKey + '.jsonl'
}

export function memoryL1Dir(ctx: common.Context): string {
  return memoryRoot(ctx) + '/l1'
}

export function memoryL1Path(ctx: common.Context, dateKey: string): string {
  return memoryL1Dir(ctx) + '/' + dateKey + '.jsonl'
}

export function memoryL2Dir(ctx: common.Context): string {
  return memoryRoot(ctx) + '/l2'
}

export function memoryL2Path(ctx: common.Context, dateKey: string): string {
  return memoryL2Dir(ctx) + '/' + dateKey + '.json'
}

export function memoryL4Dir(ctx: common.Context): string {
  return memoryRoot(ctx) + '/l4'
}

export function memoryProfilePath(ctx: common.Context): string {
  return memoryL4Dir(ctx) + '/profile.json'
}

export function memoryQueueDir(ctx: common.Context): string {
  return memoryRoot(ctx) + '/queue'
}

export function memoryResultPath(ctx: common.Context, dateKey: string): string {
  return memoryQueueDir(ctx) + '/results-' + dateKey + '.jsonl'
}

/** 原图相对路径：frames/YYYY-MM-DD/HHmmss.jpg（写进帧卡 img 字段） */
export function frameRelPath(dateKey: string, timeKey: string): string {
  return 'frames/' + dateKey + '/' + timeKey + '.jpg'
}

export function joinPath(dir: string, name: string): string {
  return dir + '/' + name
}

// ---------------------------------------------------------------------------
// 通用文件操作（所有失败都收敛为返回值/空值，不向调用方抛异常）
// ---------------------------------------------------------------------------

export function pathExists(path: string): boolean {
  try {
    return fs.accessSync(path)
  } catch (e) {
    return false
  }
}

export function ensureDir(path: string): boolean {
  try {
    if (pathExists(path)) {
      return true
    }
    fs.mkdirSync(path, true)
    return true
  } catch (e) {
    const err = e as Error
    hilog.warn(DOMAIN, TAG, 'ensureDir 失败 %{public}s %{public}s', path, err.message ?? '')
    return false
  }
}

/** 创建 fishmemory 全部一级目录；返回根目录是否可用 */
export function ensureMemoryDirs(ctx: common.Context): boolean {
  const ok: boolean = ensureDir(memoryRoot(ctx))
  ensureDir(memoryFramesRoot(ctx))
  ensureDir(memoryL0Dir(ctx))
  ensureDir(memoryL1Dir(ctx))
  ensureDir(memoryL2Dir(ctx))
  ensureDir(memoryL4Dir(ctx))
  ensureDir(memoryQueueDir(ctx))
  return ok
}

export function readTextSafe(path: string): string {
  try {
    if (!pathExists(path)) {
      return ''
    }
    return fs.readTextSync(path)
  } catch (e) {
    const err = e as Error
    hilog.warn(DOMAIN, TAG, 'readText 失败 %{public}s %{public}s', path, err.message ?? '')
    return ''
  }
}

/**
 * 原子写文本：先写 <path>.tmp 再 rename 覆盖。
 * 说明：rename 在部分设备跨挂载点会失败，失败时降级“删旧文件 + 再 rename”，最后再降级直写。
 */
export function writeTextAtomic(path: string, text: string): boolean {
  const tmp: string = path + '.tmp'
  try {
    const file: fs.File = fs.openSync(tmp, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
    try {
      fs.writeSync(file.fd, text)
    } finally {
      fs.closeSync(file)
    }
    try {
      fs.renameSync(tmp, path)
      return true
    } catch (e1) {
      // 目标已存在且 rename 不覆盖时，先删后 rename
      try {
        if (pathExists(path)) {
          fs.unlinkSync(path)
        }
        fs.renameSync(tmp, path)
        return true
      } catch (e2) {
        hilog.warn(DOMAIN, TAG, 'rename 覆盖失败，降级直写 %{public}s', path)
      }
    }
    // 最后降级：直接写目标文件（仍比丢数据好）
    const file2: fs.File = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
    try {
      fs.writeSync(file2.fd, text)
    } finally {
      fs.closeSync(file2)
    }
    return true
  } catch (e) {
    const err = e as Error
    hilog.error(DOMAIN, TAG, 'writeTextAtomic 失败 %{public}s %{public}s', path, err.message ?? '')
    try {
      if (pathExists(tmp)) {
        fs.unlinkSync(tmp)
      }
    } catch (e3) {
      // 清理失败忽略
    }
    return false
  }
}

/** 原子写二进制（原图/缩略图） */
export function writeBytesSync(path: string, data: ArrayBuffer): boolean {
  try {
    const file: fs.File = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
    try {
      fs.writeSync(file.fd, data)
      return true
    } finally {
      fs.closeSync(file)
    }
  } catch (e) {
    const err = e as Error
    hilog.error(DOMAIN, TAG, 'writeBytes 失败 %{public}s %{public}s', path, err.message ?? '')
    return false
  }
}

/** 追加一行（自动补 \n）。jsonl 的唯一写入方式 */
export function appendLine(path: string, line: string): boolean {
  try {
    const file: fs.File = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.APPEND)
    try {
      fs.writeSync(file.fd, line + '\n')
      return true
    } finally {
      fs.closeSync(file)
    }
  } catch (e) {
    const err = e as Error
    hilog.error(DOMAIN, TAG, 'appendLine 失败 %{public}s %{public}s', path, err.message ?? '')
    return false
  }
}

/** 读文件的非空行（去掉行尾 \r）；文件不存在返回空数组 */
export function readLines(path: string): string[] {
  const text: string = readTextSafe(path)
  const out: string[] = []
  if (text === '') {
    return out
  }
  const parts: string[] = text.split('\n')
  for (let i = 0; i < parts.length; i++) {
    const line: string = parts[i].trim()
    if (line !== '') {
      out.push(line)
    }
  }
  return out
}

export function countLines(path: string): number {
  return readLines(path).length
}

/** 列目录项（文件与目录都返回）；目录不存在返回空数组 */
export function listNames(dir: string): string[] {
  try {
    if (!pathExists(dir)) {
      return []
    }
    const names: string[] = fs.listFileSync(dir)
    const out: string[] = []
    for (let i = 0; i < names.length; i++) {
      out.push(names[i])
    }
    return out
  } catch (e) {
    return []
  }
}

/** 递归删除文件或目录（不抛异常） */
export function deletePathRecursive(path: string): void {
  if (!pathExists(path)) {
    return
  }
  let names: string[] = []
  let isDir: boolean = false
  try {
    names = fs.listFileSync(path)
    isDir = true
  } catch (e) {
    isDir = false
  }
  if (isDir) {
    for (let i = 0; i < names.length; i++) {
      deletePathRecursive(path + '/' + names[i])
    }
    try {
      fs.rmdirSync(path)
    } catch (e2) {
      // 目录非空或权限问题，忽略
    }
    return
  }
  try {
    fs.unlinkSync(path)
  } catch (e3) {
    // 文件已不存在或删除失败，忽略
  }
}

/** 递归统计目录字节数（不抛异常） */
export function dirSizeBytes(path: string): number {
  if (!pathExists(path)) {
    return 0
  }
  let names: string[] = []
  let isDir: boolean = false
  try {
    names = fs.listFileSync(path)
    isDir = true
  } catch (e) {
    isDir = false
  }
  if (!isDir) {
    return fileSizeBytes(path)
  }
  let total: number = 0
  for (let i = 0; i < names.length; i++) {
    total += dirSizeBytes(path + '/' + names[i])
  }
  return total
}

export function fileSizeBytes(path: string): number {
  try {
    const st: fs.Stat = fs.statSync(path)
    return st.size
  } catch (e) {
    return 0
  }
}

/** 文件 mtime（毫秒）；失败返回 0 */
export function fileMtimeMs(path: string): number {
  try {
    const st: fs.Stat = fs.statSync(path)
    return st.mtime * 1000
  } catch (e) {
    return 0
  }
}

/** 目录内普通文件个数（不递归） */
export function countFiles(dir: string): number {
  try {
    if (!pathExists(dir)) {
      return 0
    }
    return fs.listFileSync(dir).length
  } catch (e) {
    return 0
  }
}

// ---------------------------------------------------------------------------
// JSON 小工具：所有解析都走 Object / Record + 显式类型判断（ArkTS 不允许 any）
// ---------------------------------------------------------------------------

export function parseJsonObject(text: string): Object | undefined {
  const t: string = text.trim()
  if (t === '') {
    return undefined
  }
  try {
    const v: Object = JSON.parse(t) as Object
    return v
  } catch (e) {
    return undefined
  }
}

function asRecord(v: Object | undefined): Record<string, Object> | undefined {
  if (v === undefined || v === null) {
    return undefined
  }
  if (typeof v !== 'object') {
    return undefined
  }
  return v as Record<string, Object>
}

function strOf(obj: Record<string, Object>, key: string, def: string): string {
  const v: Object = obj[key]
  if (typeof v === 'string') {
    return v as string
  }
  return def
}

function numOf(obj: Record<string, Object>, key: string, def: number): number {
  const v: Object = obj[key]
  if (typeof v === 'number') {
    const n: number = v as number
    return Number.isNaN(n) ? def : n
  }
  return def
}

function boolOf(obj: Record<string, Object>, key: string, def: boolean): boolean {
  const v: Object = obj[key]
  if (typeof v === 'boolean') {
    return v as boolean
  }
  return def
}

function stringsOf(obj: Record<string, Object>, key: string): string[] {
  const out: string[] = []
  const v: Object = obj[key]
  if (!Array.isArray(v)) {
    return out
  }
  const arr: Object[] = v as Object[]
  for (let i = 0; i < arr.length; i++) {
    const item: Object = arr[i]
    if (typeof item === 'string') {
      out.push(item as string)
    }
  }
  return out
}

/** 字符串数组里是否包含某值（ArkTS 下显式循环，避免兼容性问题） */
export function stringArrayHas(arr: string[], value: string): boolean {
  for (let i = 0; i < arr.length; i++) {
    if (arr[i] === value) {
      return true
    }
  }
  return false
}

// ---------------------------------------------------------------------------
// config.json（Web 下发；原生只消费，禁止硬编码 prompt）
// ---------------------------------------------------------------------------

function parseSchemaProperty(v: Object | undefined): FrameSchemaProperty | undefined {
  const rec: Record<string, Object> | undefined = asRecord(v)
  if (rec === undefined) {
    return undefined
  }
  const type: string = strOf(rec, 'type', '')
  if (type === '') {
    return undefined
  }
  const prop: FrameSchemaProperty = { type: type }
  const enumValues: string[] = stringsOf(rec, 'enum')
  if (enumValues.length > 0) {
    prop.enumValues = enumValues
  }
  const maxLength: number = numOf(rec, 'maxLength', -1)
  if (maxLength > 0) {
    prop.maxLength = maxLength
  }
  return prop
}

/** 解析 FrameJsonSchema；required/properties 缺失返回 undefined（视为配置无效） */
export function parseFrameSchema(v: Object | undefined): FrameJsonSchema | undefined {
  const rec: Record<string, Object> | undefined = asRecord(v)
  if (rec === undefined) {
    return undefined
  }
  const required: string[] = stringsOf(rec, 'required')
  if (required.length === 0) {
    return undefined
  }
  const propsRec: Record<string, Object> | undefined = asRecord(rec['properties'])
  if (propsRec === undefined) {
    return undefined
  }
  const properties: Record<string, FrameSchemaProperty> = {}
  const keys: string[] = Object.keys(propsRec)
  for (let i = 0; i < keys.length; i++) {
    const key: string = keys[i]
    const prop: FrameSchemaProperty | undefined = parseSchemaProperty(propsRec[key])
    if (prop !== undefined) {
      properties[key] = prop
    }
  }
  const schema: FrameJsonSchema = {
    type: strOf(rec, 'type', 'object'),
    required: required,
    properties: properties
  }
  return schema
}

/** 构造 JSON schema 字段（ArkTS 不允许把对象字面量直接塞进 Record，故用工厂函数） */
function makeSchemaProp(type: string): FrameSchemaProperty {
  const prop: FrameSchemaProperty = { type: type }
  return prop
}

function makeSchemaEnumProp(type: string, values: string[]): FrameSchemaProperty {
  const prop: FrameSchemaProperty = { type: type, enumValues: values }
  return prop
}

function makeSchemaMaxProp(type: string, maxLength: number): FrameSchemaProperty {
  const prop: FrameSchemaProperty = { type: type, maxLength: maxLength }
  return prop
}

/** 默认 frame 输出 schema（仅当 Web 下发缺省时兜底；prompt 绝无默认值） */
export function defaultFrameSchema(): FrameJsonSchema {
  const properties: Record<string, FrameSchemaProperty> = {}
  properties['activity'] = makeSchemaEnumProp('string', FRAME_ACTIVITIES)
  properties['category'] = makeSchemaEnumProp('string', FRAME_CATEGORIES)
  properties['title'] = makeSchemaMaxProp('string', 16)
  properties['detail'] = makeSchemaMaxProp('string', 40)
  properties['entities'] = makeSchemaProp('array')
  properties['sensitivity'] = makeSchemaEnumProp('string', FRAME_SENSITIVITIES)
  properties['confidence'] = makeSchemaProp('number')
  const schema: FrameJsonSchema = {
    type: 'object',
    required: ['activity', 'category', 'title', 'detail', 'entities', 'sensitivity', 'confidence'],
    properties: properties
  }
  return schema
}

export function emptyFrameSchema(): FrameJsonSchema {
  const schema: FrameJsonSchema = { type: 'object', required: [], properties: {} }
  return schema
}

/** 解析 MemoryConfig 原文；关键字段缺失（baseURL/model/prompts.frame）直接判无效 */
/** 合法 HH:mm（00:00–23:59） */
function isHHmm(v: string): boolean {
  return /^([01][0-9]|2[0-3]):[0-5][0-9]$/.test(v)
}

/** 解析 schedule；enabled=false 或字段非法时按全天处理（schedule=null） */
function parseMemorySchedule(v: Object | undefined): MemorySchedule | null {
  const rec: Record<string, Object> | undefined = asRecord(v)
  if (rec === undefined) {
    return null
  }
  const enabled: boolean = boolOf(rec, 'enabled', false)
  let start: string = strOf(rec, 'start', '00:00')
  let end: string = strOf(rec, 'end', '23:59')
  if (!isHHmm(start)) {
    start = '00:00'
  }
  if (!isHHmm(end)) {
    end = '23:59'
  }
  const schedule: MemorySchedule = { enabled: enabled, start: start, end: end }
  return schedule
}

export function parseMemoryConfig(raw: string): MemoryConfig | undefined {
  const parsed: Object | undefined = parseJsonObject(raw)
  const rec: Record<string, Object> | undefined = asRecord(parsed)
  if (rec === undefined) {
    hilog.warn(DOMAIN, TAG, 'config 不是 JSON 对象')
    return undefined
  }
  const aiRec: Record<string, Object> | undefined = asRecord(rec['ai'])
  if (aiRec === undefined) {
    hilog.warn(DOMAIN, TAG, 'config.ai 缺失')
    return undefined
  }
  const promptsRec: Record<string, Object> | undefined = asRecord(aiRec['prompts'])
  const schemaRec: Record<string, Object> | undefined = asRecord(aiRec['schema'])
  const baseURL: string = strOf(aiRec, 'baseURL', '')
  const model: string = strOf(aiRec, 'model', '')
  const framePrompt: string = promptsRec === undefined ? '' : strOf(promptsRec, 'frame', '')
  const segmentPrompt: string = promptsRec === undefined ? '' : strOf(promptsRec, 'segment', '')
  if (baseURL === '' || model === '' || framePrompt === '') {
    // 硬约束：prompt 只能来自 Web 下发，这里缺一不可
    hilog.warn(DOMAIN, TAG, 'config 关键字段缺失 baseURL/model/prompts.frame')
    return undefined
  }
  let intervalSec: number = numOf(rec, 'intervalSec', 60)
  if (intervalSec < 10) {
    intervalSec = 60
  }
  if (intervalSec > 600) {
    intervalSec = 600
  }
  let stillEverySec: number = numOf(rec, 'stillEverySec', 300)
  if (stillEverySec < 30) {
    stillEverySec = 300
  }
  let hashThreshold: number = numOf(rec, 'hashThreshold', 6)
  if (hashThreshold < 0) {
    hashThreshold = 6
  }
  if (hashThreshold > 64) {
    hashThreshold = 64
  }
  let temperature: number = numOf(aiRec, 'temperature', 0.2)
  if (temperature < 0 || temperature > 2) {
    temperature = 0.2
  }
  let maxTokens: number = numOf(aiRec, 'maxTokens', 256)
  if (maxTokens < 32) {
    maxTokens = 256
  }
  const budgetRec: Record<string, Object> | undefined = asRecord(rec['budget'])
  const privacyRec: Record<string, Object> | undefined = asRecord(rec['privacy'])
  let dailyCalls: number = budgetRec === undefined ? 600 : numOf(budgetRec, 'dailyCalls', 600)
  if (dailyCalls <= 0) {
    dailyCalls = 600
  }
  let dailyTokens: number = budgetRec === undefined ? 1200000 : numOf(budgetRec, 'dailyTokens', 1200000)
  if (dailyTokens <= 0) {
    dailyTokens = 1200000
  }
  const frameSchema: FrameJsonSchema = schemaRec === undefined
    ? defaultFrameSchema()
    : (parseFrameSchema(schemaRec['frame']) ?? defaultFrameSchema())
  const segmentSchema: FrameJsonSchema = schemaRec === undefined
    ? emptyFrameSchema()
    : (parseFrameSchema(schemaRec['segment']) ?? emptyFrameSchema())
  const keywords: string[] = privacyRec === undefined ? [] : stringsOf(privacyRec, 'keywords')
  const ai: MemoryAiConfig = {
    baseURL: baseURL,
    apiKey: strOf(aiRec, 'apiKey', ''),
    model: model,
    temperature: temperature,
    maxTokens: maxTokens,
    prompts: { frame: framePrompt, segment: segmentPrompt },
    schema: { frame: frameSchema, segment: segmentSchema },
    headers: strOf(aiRec, 'headers', '')
  }
  const budget: MemoryBudget = { dailyCalls: dailyCalls, dailyTokens: dailyTokens }
  const privacy: MemoryPrivacy = {
    sensitiveDefault: privacyRec === undefined ? true : boolOf(privacyRec, 'sensitiveDefault', true),
    keywords: keywords
  }
  // 新增字段：旧配置可能没有，缺省 schedule=null（全天）、keepFramesDays=1（仅当天）
  const schedule: MemorySchedule | null = parseMemorySchedule(rec['schedule'])
  let keepFramesDays: number = numOf(rec, 'keepFramesDays', 1)
  if (keepFramesDays < 0) {
    keepFramesDays = 0
  }
  if (keepFramesDays > 30) {
    keepFramesDays = 30
  }
  const cfg: MemoryConfig = {
    version: strOf(rec, 'version', ''),
    enabled: boolOf(rec, 'enabled', false),
    intervalSec: intervalSec,
    stillEverySec: stillEverySec,
    adaptive: boolOf(rec, 'adaptive', true),
    hashThreshold: hashThreshold,
    ai: ai,
    budget: budget,
    privacy: privacy,
    schedule: schedule,
    keepFramesDays: keepFramesDays
  }
  // pauseUntil 兼容两种写法：顶层 pauseUntil 或 spec §10.1 的 pause.until
  let pauseUntil: string = strOf(rec, 'pauseUntil', '')
  if (pauseUntil === '') {
    const pauseRec: Record<string, Object> | undefined = asRecord(rec['pause'])
    if (pauseRec !== undefined) {
      pauseUntil = strOf(pauseRec, 'until', '')
    }
  }
  if (pauseUntil !== '') {
    cfg.pauseUntil = pauseUntil
  }
  return cfg
}

export function readMemoryConfigRaw(ctx: common.Context): string {
  return readTextSafe(memoryConfigPath(ctx))
}

export function readMemoryConfig(ctx: common.Context): MemoryConfig | undefined {
  const raw: string = readMemoryConfigRaw(ctx)
  if (raw === '') {
    return undefined
  }
  return parseMemoryConfig(raw)
}

/**
 * 原子替换 config.json（先校验是合法 JSON 对象 + 关键字段齐全，再 tmp+rename）。
 * 返回 false 表示内容不可用，调用方应保留旧配置。
 */
export function writeMemoryConfigAtomic(ctx: common.Context, raw: string): boolean {
  const cfg: MemoryConfig | undefined = parseMemoryConfig(raw)
  if (cfg === undefined) {
    return false
  }
  if (!ensureMemoryDirs(ctx)) {
    return false
  }
  return writeTextAtomic(memoryConfigPath(ctx), raw.trim())
}

/** config 内容哈希（FNV-1a 32bit hex），写进 meta.configVersion 供 Web/原生比对 */
export function configHashOf(raw: string): string {
  let hash: number = 0x811c9dc5
  for (let i = 0; i < raw.length; i++) {
    hash = hash ^ raw.charCodeAt(i)
    hash = (hash * 16777619) >>> 0
  }
  let hex: string = hash.toString(16)
  while (hex.length < 8) {
    hex = '0' + hex
  }
  return hex
}

// ---------------------------------------------------------------------------
// meta.json
// ---------------------------------------------------------------------------

export function defaultMemoryMeta(): MemoryMeta {
  const meta: MemoryMeta = {
    metaVersion: MEMORY_META_VERSION,
    storeVersion: MEMORY_STORE_VERSION,
    configVersion: '',
    cursor: '',
    framesCursor: '',
    callsToday: 0,
    tokensToday: 0,
    framesToday: 0,
    analyzedToday: 0,
    dayKey: dateKeyOf(Date.now()),
    pauseUntil: '',
    lastErr: '',
    lastErrAt: '',
    lastFrameAt: 0,
    lastWakeAt: 0,
    wakeCount: 0,
    schemaFailStreak: 0,
    skippedBySchedule: 0,
    taskMode: 'none',
    capsuleRect: ''
  }
  return meta
}

/** 读取 meta.json：缺字段用默认值兜底（结构版本升级不丢数据） */
export function readMemoryMeta(ctx: common.Context): MemoryMeta {
  const meta: MemoryMeta = defaultMemoryMeta()
  const raw: string = readTextSafe(memoryMetaPath(ctx))
  if (raw === '') {
    return meta
  }
  const rec: Record<string, Object> | undefined = asRecord(parseJsonObject(raw))
  if (rec === undefined) {
    return meta
  }
  meta.metaVersion = numOf(rec, 'metaVersion', MEMORY_META_VERSION)
  meta.storeVersion = strOf(rec, 'storeVersion', MEMORY_STORE_VERSION)
  meta.configVersion = strOf(rec, 'configVersion', '')
  meta.cursor = strOf(rec, 'cursor', '')
  meta.framesCursor = strOf(rec, 'framesCursor', '')
  meta.callsToday = numOf(rec, 'callsToday', 0)
  meta.tokensToday = numOf(rec, 'tokensToday', 0)
  meta.framesToday = numOf(rec, 'framesToday', 0)
  meta.analyzedToday = numOf(rec, 'analyzedToday', 0)
  meta.dayKey = strOf(rec, 'dayKey', dateKeyOf(Date.now()))
  meta.pauseUntil = strOf(rec, 'pauseUntil', '')
  meta.lastErr = strOf(rec, 'lastErr', '')
  meta.lastErrAt = strOf(rec, 'lastErrAt', '')
  meta.lastFrameAt = numOf(rec, 'lastFrameAt', 0)
  meta.lastWakeAt = numOf(rec, 'lastWakeAt', 0)
  meta.wakeCount = numOf(rec, 'wakeCount', 0)
  meta.schemaFailStreak = numOf(rec, 'schemaFailStreak', 0)
  meta.skippedBySchedule = numOf(rec, 'skippedBySchedule', 0)
  meta.taskMode = strOf(rec, 'taskMode', 'none')
  meta.capsuleRect = strOf(rec, 'capsuleRect', '')
  return meta
}

export function writeMemoryMeta(ctx: common.Context, meta: MemoryMeta): boolean {
  if (!ensureMemoryDirs(ctx)) {
    return false
  }
  meta.metaVersion = MEMORY_META_VERSION
  meta.storeVersion = MEMORY_STORE_VERSION
  return writeTextAtomic(memoryMetaPath(ctx), JSON.stringify(meta))
}

// ---------------------------------------------------------------------------
// L0 帧卡
// ---------------------------------------------------------------------------

/** 逐字段重建 L0Frame（避免 JSON.parse 后裸对象直接回写导致字段漂移） */
export function parseL0Frame(line: string): L0Frame | undefined {
  const rec: Record<string, Object> | undefined = asRecord(parseJsonObject(line))
  if (rec === undefined) {
    return undefined
  }
  const id: string = strOf(rec, 'id', '')
  const ts: string = strOf(rec, 'ts', '')
  if (id === '' || ts === '') {
    return undefined
  }
  const frame: L0Frame = {
    id: id,
    ts: ts,
    kind: strOf(rec, 'kind', 'change'),
    hash: strOf(rec, 'hash', ''),
    app: strOf(rec, 'app', ''),
    appSource: strOf(rec, 'appSource', 'none'),
    title: strOf(rec, 'title', ''),
    intervalSec: numOf(rec, 'intervalSec', 60),
    state: strOf(rec, 'state', 'pending'),
    skipReason: strOf(rec, 'skipReason', ''),
    err: strOf(rec, 'err', '')
  }
  const img: string = strOf(rec, 'img', '')
  if (img !== '') {
    frame.img = img
  }
  const thumb: string = strOf(rec, 'thumb', '')
  if (thumb !== '') {
    frame.thumb = thumb
  }
  const frameRec: Record<string, Object> | undefined = asRecord(rec['frame'])
  if (frameRec !== undefined) {
    frame.frame = parseFrameAnalysis(frameRec)
  }
  const modelRec: Record<string, Object> | undefined = asRecord(rec['model'])
  if (modelRec !== undefined) {
    const modelMeta: FrameModelMeta = {
      name: strOf(modelRec, 'name', ''),
      ms: numOf(modelRec, 'ms', 0),
      tokens: numOf(modelRec, 'tokens', 0),
      promptVer: strOf(modelRec, 'promptVer', '')
    }
    frame.model = modelMeta
  }
  return frame
}

/** 显式重建帧卡 JSON：可选字段缺失时不输出，skipReason/err 固定输出 null */
export function stringifyL0Frame(frame: L0Frame): string {
  const out: L0Frame = {
    id: frame.id,
    ts: frame.ts,
    kind: frame.kind,
    hash: frame.hash,
    app: frame.app,
    appSource: frame.appSource,
    title: frame.title,
    intervalSec: frame.intervalSec,
    state: frame.state,
    skipReason: frame.skipReason,
    err: frame.err
  }
  if (frame.img !== undefined && frame.img !== '') {
    out.img = frame.img
  }
  if (frame.thumb !== undefined && frame.thumb !== '') {
    out.thumb = frame.thumb
  }
  if (frame.frame !== undefined) {
    out.frame = frame.frame
  }
  if (frame.model !== undefined) {
    out.model = frame.model
  }
  return JSON.stringify(out)
}

export function parseFrameAnalysis(rec: Record<string, Object>): FrameAnalysis {
  const analysis: FrameAnalysis = {
    activity: strOf(rec, 'activity', 'other'),
    category: strOf(rec, 'category', '其他'),
    title: strOf(rec, 'title', ''),
    detail: strOf(rec, 'detail', ''),
    entities: stringsOf(rec, 'entities'),
    sensitivity: strOf(rec, 'sensitivity', 'none'),
    confidence: numOf(rec, 'confidence', 0)
  }
  return analysis
}

export function appendL0Frame(ctx: common.Context, frame: L0Frame): boolean {
  const dateKey: string = frame.ts.length >= 10 ? frame.ts.substring(0, 10) : dateKeyOf(Date.now())
  if (!ensureDir(memoryL0Dir(ctx))) {
    return false
  }
  return appendLine(memoryL0Path(ctx, dateKey), stringifyL0Frame(frame))
}

/** 读取某天全部 L0 帧卡（已丢弃坏行） */
export function readL0Frames(ctx: common.Context, dateKey: string): L0Frame[] {
  const out: L0Frame[] = []
  const lines: string[] = readLines(memoryL0Path(ctx, dateKey))
  for (let i = 0; i < lines.length; i++) {
    const frame: L0Frame | undefined = parseL0Frame(lines[i])
    if (frame !== undefined) {
      out.push(frame)
    }
  }
  return out
}

/**
 * 分页拉取某天帧卡（cursor 形如 `<dateKey>#<line>`，与 Web 侧 memoryPullFrames 对应）。
 * 帧卡只追加不改写，因此行号即稳定游标。
 */
export function pullL0Page(ctx: common.Context, dateKey: string, cursor: string, limit: number): MemoryPage {
  const page: MemoryPage = { items: [], next: cursor, hasMore: false }
  if (limit <= 0) {
    return page
  }
  const lines: string[] = readLines(memoryL0Path(ctx, dateKey))
  let start: number = 0
  const cur: string[] = cursor.split('#')
  if (cur.length === 2 && cur[0] === dateKey) {
    const n: number = parseInt(cur[1], 10)
    if (!Number.isNaN(n) && n > 0) {
      start = n
    }
  }
  let index: number = start
  while (index < lines.length && page.items.length < limit) {
    const obj: Object | undefined = parseJsonObject(lines[index])
    if (obj !== undefined) {
      page.items.push(obj)
    }
    index++
  }
  page.next = dateKey + '#' + index.toString()
  page.hasMore = index < lines.length
  return page
}

/** 统计指定 state 的帧卡数（今天用） */
export function countL0ByState(ctx: common.Context, dateKey: string, state: string): number {
  let count: number = 0
  const lines: string[] = readLines(memoryL0Path(ctx, dateKey))
  for (let i = 0; i < lines.length; i++) {
    const rec: Record<string, Object> | undefined = asRecord(parseJsonObject(lines[i]))
    if (rec !== undefined && strOf(rec, 'state', '') === state) {
      count++
    }
  }
  return count
}

/** 读取待补分析的帧卡（state=pending 且有原图），供引擎重启/联网后补析 */
export function readPendingFrames(ctx: common.Context, dateKey: string): L0Frame[] {
  const out: L0Frame[] = []
  const lines: string[] = readLines(memoryL0Path(ctx, dateKey))
  for (let i = 0; i < lines.length; i++) {
    const frame: L0Frame | undefined = parseL0Frame(lines[i])
    if (frame === undefined || frame.state !== 'pending') {
      continue
    }
    if (frame.img !== undefined && frame.img !== '') {
      out.push(frame)
    }
  }
  return out
}

// ---------------------------------------------------------------------------
// 结果队列 queue/results-<date>.jsonl
// ---------------------------------------------------------------------------

export function appendMemoryResult(ctx: common.Context, record: MemoryResultRecord): boolean {
  const dateKey: string = dateKeyOf(Date.now())
  if (!ensureDir(memoryQueueDir(ctx))) {
    return false
  }
  return appendLine(memoryResultPath(ctx, dateKey), JSON.stringify(record))
}

/** 结果文件名 -> 日期键；非法名返回 '' */
function dateKeyOfResultFileName(name: string): string {
  if (name.length !== 'results-YYYY-MM-DD.jsonl'.length) {
    return ''
  }
  if (!name.startsWith('results-') || !name.endsWith('.jsonl')) {
    return ''
  }
  const dateKey: string = name.substring('results-'.length, name.length - '.jsonl'.length)
  return isDateKey(dateKey) ? dateKey : ''
}

/** 全部结果文件（按日期升序，返回文件名而非路径） */
export function listResultFileNames(ctx: common.Context): string[] {
  const dir: string = memoryQueueDir(ctx)
  const names: string[] = listNames(dir)
  const out: string[] = []
  for (let i = 0; i < names.length; i++) {
    if (dateKeyOfResultFileName(names[i]) !== '') {
      out.push(names[i])
    }
  }
  out.sort((a: string, b: string): number => a < b ? -1 : (a > b ? 1 : 0))
  return out
}

export function countResultLines(ctx: common.Context): number {
  const names: string[] = listResultFileNames(ctx)
  let total: number = 0
  for (let i = 0; i < names.length; i++) {
    total += countLines(joinPath(memoryQueueDir(ctx), names[i]))
  }
  return total
}

/**
 * 分页拉取结果队列（cursor 形如 `<dateKey>#<line>`）。
 * 跨天连续：cursor 日期文件不存在时从下一个存在的文件开始（已被清理的旧文件不再回读）。
 */
export function pullResultsPage(ctx: common.Context, cursor: string, limit: number): MemoryPage {
  const page: MemoryPage = { items: [], next: cursor, hasMore: false }
  if (limit <= 0) {
    return page
  }
  const names: string[] = listResultFileNames(ctx)
  if (names.length === 0) {
    return page
  }
  const cur: string[] = cursor.split('#')
  const curDate: string = cur.length === 2 && isDateKey(cur[0]) ? cur[0] : ''
  let startIndex: number = 0
  let startLine: number = 0
  if (curDate !== '') {
    let found: number = -1
    for (let i = 0; i < names.length; i++) {
      const dk: string = dateKeyOfResultFileName(names[i])
      if (dk >= curDate) {
        found = i
        break
      }
    }
    if (found < 0) {
      return page
    }
    startIndex = found
    if (dateKeyOfResultFileName(names[found]) === curDate) {
      const n: number = parseInt(cur[1], 10)
      if (!Number.isNaN(n) && n > 0) {
        startLine = n
      }
    }
  }
  let nextDate: string = curDate
  let nextLine: number = startLine
  for (let i = startIndex; i < names.length; i++) {
    const dateKey: string = dateKeyOfResultFileName(names[i])
    const lines: string[] = readLines(joinPath(memoryQueueDir(ctx), names[i]))
    const begin: number = (i === startIndex) ? startLine : 0
    for (let j = begin; j < lines.length; j++) {
      if (page.items.length >= limit) {
        break
      }
      const obj: Object | undefined = parseJsonObject(lines[j])
      if (obj !== undefined) {
        page.items.push(obj)
        nextDate = dateKey
        nextLine = j + 1
      }
    }
    if (page.items.length >= limit) {
      break
    }
  }
  if (nextDate !== '') {
    page.next = nextDate + '#' + nextLine.toString()
  }
  if (page.items.length >= limit) {
    page.hasMore = true
  }
  return page
}

// ---------------------------------------------------------------------------
// L1 / L2 / L4（Web 聚合后回写；原生只做落盘与读取）
// ---------------------------------------------------------------------------

/** 写入某天 L1 事件块（Web 传入 JSON 数组文本）；返回写入行数，-1 表示格式不合法 */
export function writeL1Blocks(ctx: common.Context, dateKey: string, jsonArrayText: string): number {
  const parsed: Object | undefined = parseJsonObject(jsonArrayText)
  if (parsed === undefined || !Array.isArray(parsed)) {
    return -1
  }
  const arr: Object[] = parsed as Object[]
  if (!ensureDir(memoryL1Dir(ctx))) {
    return -1
  }
  // L1 是 append-only 多版本日志（同 id 旧记录保留 validFrom、新记录带 invalidAt），
  // 因此这里绝不能整份替换；只跳过与已有行完全相同的记录，防止分片重试造成重复。
  const path: string = memoryL1Path(ctx, dateKey)
  let existing: string[] = []
  try {
    existing = readLines(path)
  } catch (e) {
    existing = []
  }
  const fresh: string[] = []
  for (let i = 0; i < arr.length; i++) {
    const line: string = JSON.stringify(arr[i])
    if (stringArrayHas(existing, line) || stringArrayHas(fresh, line)) {
      continue
    }
    fresh.push(line)
  }
  for (let i = 0; i < fresh.length; i++) {
    if (!appendLine(path, fresh[i])) {
      return -1
    }
  }
  return fresh.length
}

export function readL1Raw(ctx: common.Context, dateKey: string): string {
  return readTextSafe(memoryL1Path(ctx, dateKey))
}

/** 写入某天 L2 日记忆（单个 JSON 对象文本） */
export function writeL2(ctx: common.Context, dateKey: string, jsonText: string): boolean {
  const parsed: Object | undefined = parseJsonObject(jsonText)
  if (parsed === undefined) {
    return false
  }
  if (!ensureDir(memoryL2Dir(ctx))) {
    return false
  }
  return writeTextAtomic(memoryL2Path(ctx, dateKey), JSON.stringify(parsed))
}

export function readL2Raw(ctx: common.Context, dateKey: string): string {
  return readTextSafe(memoryL2Path(ctx, dateKey))
}

export function readProfileRaw(ctx: common.Context): string {
  return readTextSafe(memoryProfilePath(ctx))
}

export function writeProfile(ctx: common.Context, jsonText: string): boolean {
  const parsed: Object | undefined = parseJsonObject(jsonText)
  if (parsed === undefined) {
    return false
  }
  if (!ensureDir(memoryL4Dir(ctx))) {
    return false
  }
  return writeTextAtomic(memoryProfilePath(ctx), JSON.stringify(parsed))
}

// ---------------------------------------------------------------------------
// 清理策略（spec §9 / §12）
// ---------------------------------------------------------------------------

/** 原图只保留当天：删除 frames/ 下非今天的日期目录；返回删除字节数 */
export function cleanupFrames(ctx: common.Context, now: number, keepDays: number): number {
  const root: string = memoryFramesRoot(ctx)
  let keep: number = Math.floor(keepDays)
  if (keep < 1) {
    // keepFramesDays=0 也至少留当天（当天确认门要用原图）
    keep = 1
  }
  const todayStart: number = dayStartMs(dateKeyOf(now))
  const cutoff: number = todayStart - (keep - 1) * 86400000
  const names: string[] = listNames(root)
  let removed: number = 0
  for (let i = 0; i < names.length; i++) {
    const name: string = names[i]
    if (!isDateKey(name)) {
      continue
    }
    if (dayStartMs(name) >= cutoff) {
      continue
    }
    const path: string = joinPath(root, name)
    removed += dirSizeBytes(path)
    deletePathRecursive(path)
  }
  return removed
}

/** 扫描 l0 目录的日期键（升序） */
export function listL0DateKeys(ctx: common.Context): string[] {
  const names: string[] = listNames(memoryL0Dir(ctx))
  const out: string[] = []
  for (let i = 0; i < names.length; i++) {
    const name: string = names[i]
    if (!name.endsWith('.jsonl')) {
      continue
    }
    const dateKey: string = name.substring(0, name.length - '.jsonl'.length)
    if (isDateKey(dateKey)) {
      out.push(dateKey)
    }
  }
  out.sort((a: string, b: string): number => a < b ? -1 : (a > b ? 1 : 0))
  return out
}

/**
 * L0 清理：30 天前删除；7~30 天的帧卡抹掉 thumb 载荷（缩略图只留 7 天），
 * 同时把 img 清空（原图早已按当天策略删除，避免 Web 拿到过期路径）。
 * 注意：重写不改变行数，行号游标仍然稳定。
 */
export function cleanupL0(ctx: common.Context, now: number): number {
  const today: string = dateKeyOf(now)
  const keep7: string = shiftDateKey(today, -7)
  const keep30: string = shiftDateKey(today, -30)
  const keys: string[] = listL0DateKeys(ctx)
  let removedBytes: number = 0
  for (let i = 0; i < keys.length; i++) {
    const dateKey: string = keys[i]
    const path: string = memoryL0Path(ctx, dateKey)
    if (dateKey < keep30) {
      removedBytes += fileSizeBytes(path)
      deletePathRecursive(path)
      continue
    }
    if (dateKey < keep7) {
      const lines: string[] = readLines(path)
      const out: string[] = []
      let changed: boolean = false
      for (let j = 0; j < lines.length; j++) {
        const frame: L0Frame | undefined = parseL0Frame(lines[j])
        if (frame === undefined) {
          out.push(lines[j])
          continue
        }
        if ((frame.thumb !== undefined && frame.thumb !== '') || (frame.img !== undefined && frame.img !== '')) {
          frame.thumb = ''
          frame.img = ''
          changed = true
        }
        out.push(stringifyL0Frame(frame))
      }
      if (changed) {
        const text: string = out.length === 0 ? '' : out.join('\n') + '\n'
        writeTextAtomic(path, text)
      }
    }
  }
  return removedBytes
}

/**
 * 队列清理：已确认（游标日期之前）的结果文件直接删除；兜底删除 7 天前的文件。
 * ackCursor 形如 `<dateKey>#<line>`，'' 表示从未确认（此时只按 7 天兜底）。
 */
export function cleanupQueue(ctx: common.Context, ackCursor: string, now: number): number {
  const names: string[] = listResultFileNames(ctx)
  const cur: string[] = ackCursor.split('#')
  const ackDate: string = cur.length === 2 && isDateKey(cur[0]) ? cur[0] : ''
  const keep7: string = shiftDateKey(dateKeyOf(now), -7)
  let removed: number = 0
  for (let i = 0; i < names.length; i++) {
    const dateKey: string = dateKeyOfResultFileName(names[i])
    if (dateKey === '') {
      continue
    }
    const consumed: boolean = ackDate !== '' && dateKey < ackDate
    const expired: boolean = dateKey < keep7
    if (!consumed && !expired) {
      continue
    }
    const path: string = joinPath(memoryQueueDir(ctx), names[i])
    removed += fileSizeBytes(path)
    deletePathRecursive(path)
  }
  return removed
}

/** 存储超限应急（§12：>200MB 依次清缩略图 → 清原图）：抹掉全部 thumb/img 载荷 */
export function clearThumbPayloads(ctx: common.Context): number {
  const keys: string[] = listL0DateKeys(ctx)
  let freed: number = 0
  for (let i = 0; i < keys.length; i++) {
    const path: string = memoryL0Path(ctx, keys[i])
    const before: number = fileSizeBytes(path)
    const lines: string[] = readLines(path)
    if (lines.length === 0) {
      continue
    }
    const out: string[] = []
    for (let j = 0; j < lines.length; j++) {
      const frame: L0Frame | undefined = parseL0Frame(lines[j])
      if (frame === undefined) {
        out.push(lines[j])
        continue
      }
      frame.thumb = ''
      frame.img = ''
      out.push(stringifyL0Frame(frame))
    }
    writeTextAtomic(path, out.join('\n') + '\n')
    freed += Math.max(0, before - fileSizeBytes(path))
  }
  return freed
}

/** 存储超限应急第二步：删除全部原图目录 */
export function clearAllFrameImages(ctx: common.Context): number {
  const root: string = memoryFramesRoot(ctx)
  const bytes: number = dirSizeBytes(root)
  deletePathRecursive(root)
  ensureDir(root)
  return bytes
}

/** 统计当前占用（供 MemoryNativeStats.storageBytes / queueBytes） */
export function collectMemoryStats(ctx: common.Context, dateKey: string): MemoryFileStats {
  const stats: MemoryFileStats = {
    framesToday: countLines(memoryL0Path(ctx, dateKey)),
    analyzedToday: countL0ByState(ctx, dateKey, 'analyzed'),
    pendingFrames: countL0ByState(ctx, dateKey, 'pending'),
    resultLines: countResultLines(ctx),
    frameFiles: countFiles(memoryFramesDir(ctx, dateKey)),
    queueBytes: dirSizeBytes(memoryQueueDir(ctx)),
    storageBytes: dirSizeBytes(memoryRoot(ctx))
  }
  return stats
}

// ---------------------------------------------------------------------------
// 清除记忆（Web 侧 memoryClear：range = today | 7d | all）
// ---------------------------------------------------------------------------

/**
 * 清理指定范围：today=今天；7d=近 7 天（含今天）；all=全部（保留 config.json）。
 * 返回各层删除的文件数与释放字节数（粗略值，仅用于提示）。
 */
export function clearMemoryRange(ctx: common.Context, range: string): MemoryClearResult {
  const result: MemoryClearResult = {
    range: range,
    removedFrames: 0,
    removedL0: 0,
    removedL1: 0,
    removedL2: 0,
    removedL4: 0,
    removedQueue: 0,
    bytes: 0
  }
  const today: string = dateKeyOf(Date.now())
  const root: string = memoryRoot(ctx)
  const before: number = dirSizeBytes(root)
  if (range === 'all') {
    // 全部：保留 config.json（Web 下次下发会覆盖，但保留可减少一次配置往返）
    const names: string[] = listNames(root)
    for (let i = 0; i < names.length; i++) {
      if (names[i] === 'config.json') {
        continue
      }
      deletePathRecursive(joinPath(root, names[i]))
    }
    ensureMemoryDirs(ctx)
    result.bytes = Math.max(0, before - dirSizeBytes(root))
    hilog.info(DOMAIN, TAG, 'clearMemory all 释放 %{public}d 字节', result.bytes)
    return result
  }
  const keepDays: number = range === '7d' ? 6 : 0
  const fromKey: string = shiftDateKey(today, -keepDays)
  // 原图
  const frameDirs: string[] = listNames(memoryFramesRoot(ctx))
  for (let i = 0; i < frameDirs.length; i++) {
    const name: string = frameDirs[i]
    if (isDateKey(name) && name >= fromKey) {
      deletePathRecursive(joinPath(memoryFramesRoot(ctx), name))
      result.removedFrames++
    }
  }
  // L0
  const l0Keys: string[] = listL0DateKeys(ctx)
  for (let i = 0; i < l0Keys.length; i++) {
    if (l0Keys[i] >= fromKey) {
      deletePathRecursive(memoryL0Path(ctx, l0Keys[i]))
      result.removedL0++
    }
  }
  // L1 / L2
  const l1Names: string[] = listNames(memoryL1Dir(ctx))
  for (let i = 0; i < l1Names.length; i++) {
    const name: string = l1Names[i]
    if (name.endsWith('.jsonl') && name.substring(0, 10) >= fromKey) {
      deletePathRecursive(joinPath(memoryL1Dir(ctx), name))
      result.removedL1++
    }
  }
  const l2Names: string[] = listNames(memoryL2Dir(ctx))
  for (let i = 0; i < l2Names.length; i++) {
    const name: string = l2Names[i]
    if (name.endsWith('.json') && name.substring(0, 10) >= fromKey) {
      deletePathRecursive(joinPath(memoryL2Dir(ctx), name))
      result.removedL2++
    }
  }
  // 队列
  const resultNames: string[] = listResultFileNames(ctx)
  for (let i = 0; i < resultNames.length; i++) {
    const dateKey: string = dateKeyOfResultFileName(resultNames[i])
    if (dateKey !== '' && dateKey >= fromKey) {
      deletePathRecursive(joinPath(memoryQueueDir(ctx), resultNames[i]))
      result.removedQueue++
    }
  }
  // L4 画像：today/7d 不清（画像不是按天存储）；只有 all 全清
  result.bytes = Math.max(0, before - dirSizeBytes(root))
  hilog.info(DOMAIN, TAG, 'clearMemory %{public}s 释放 %{public}d 字节', range, result.bytes)
  return result
}

/**
 * 读取文件全部字节（pending 帧补分析时把原图读回内存再转 dataURL）。
 * 文件不存在 / 读取失败返回 undefined，由调用方按失败处理（不伪造数据）。
 */
export function readBytes(path: string): ArrayBuffer | undefined {
  try {
    if (!fs.accessSync(path)) {
      return undefined
    }
    const file: fs.File = fs.openSync(path, fs.OpenMode.READ_ONLY)
    try {
      const stat: fs.Stat = fs.statSync(file.fd)
      if (stat.size <= 0) {
        return undefined
      }
      const buf: ArrayBuffer = new ArrayBuffer(stat.size)
      fs.readSync(file.fd, buf)
      return buf
    } finally {
      fs.closeSync(file)
    }
  } catch (e) {
    return undefined
  }
}
