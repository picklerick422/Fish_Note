// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/cloud/CloudCompatImporter.ets @ sha256:b6d59e28b3dd9f080e5cc690928320158a4c59acc4f7758def186747dd796144
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * CloudCompatImporter.ets —— 把 2in1（ArkWeb 壳）写的整包快照反向导入手机端（纯逻辑）
 *
 * 为什么需要这个文件（v2.1 根因 1）：
 * 2in1 端把全部 Web 数据写在 `cloudFileDir/fishnote/latest.json`（整包快照），它是 ArkWeb 壳，
 * 不跑 ArkTS 同步内核，所以**从不写** `fishnote/devices/<deviceId>.json`。手机端之前只扫
 * devices/，于是永远看不到 2in1 的数据，用户看到的就是「已连接但便签全 0」。
 * 这里负责解析 2in1 的载荷并转成手机端实体，由 CloudSyncEngine.importCompat 走本地写入路径
 * 落库（产生自己的 oplog），这样导入的数据还能继续推给其它手机/平板。
 *
 * 载荷格式（2in1 侧由 writeCloudBackup 生成，见 harmony/entry/.../Index.ets）：
 * ```json
 * {"__k":["sg-notes","sg-reports","sg-chat","sg-settings"],
 *  "sg-notes":"{\"state\":{\"notes\":[...],\"notebooks\":[...]},\"version\":N}",
 *  "sg-reports":"{\"state\":{\"reports\":[...]},\"version\":N}",
 *  "sg-chat":"{\"state\":{\"messages\":[...],\"threads\":[...]},\"version\":N}",
 *  "sg-settings":"{...}"}
 * ```
 * 注意两点容易踩的坑：
 * 1) **值是 JSON 字符串（双重编码）**：外层是对象，字段值是「字符串形式的 JSON」，
 *    所以先按字符串取出，再 JSON.parse 一次；
 * 2) 外层键含连字符（sg-notes），ArkTS 禁止 interface 索引访问 / 动态键，所以顶层用
 *    手写扫描器取字符串值，而不是把整个对象 parse 成 Map。
 *
 * 容错策略：任何一段坏了都不影响其它段（单段返回空数组），缺失字段给默认值，绝不抛异常。
 * 之所以这么保守：这份数据来自另一个进程/另一个应用形态，格式漂移与半截写入都可能发生，
 * 导入失败也不该让手机端的同步主流程报错。
 *
 * 纯逻辑：不 import @kit.*，可被 node 直接执行（tools/verify/cloud-sync-test.mjs 覆盖）。
 */
import type { ChatMessage, ChatSource, ChatThread, Note, Notebook, PlanItem, PlanStep, Report } from '../../model/Types'
import { fromJson } from '../../util/JsonUtil'

/** 兼容实体的伪设备 ID：写进 SyncDoc 头，参与 LWW 平局时按字典序比较 */
export const COMPAT_DEVICE_ID: string = 'compat'

/** updatedAt 缺失/非法时的兜底时间（1970-01-01，保证确定性） */
const DEFAULT_TIME: string = '1970-01-01T00:00:00.000Z'

/** 导入结果：keys 用于排障（快照里到底带了哪几段） */
export interface CompatSnapshot {
  notes: Note[]
  notebooks: Notebook[]
  reports: Report[]
  threads: ChatThread[]
  messages: ChatMessage[]
  found: boolean
  keys: string[]
}

/* ───────────────────────── 2in1 / Web localStorage 原始形状 ───────────────────────── */
/* 全部字段可选且允许 null：数据来自另一应用形态，必须按「弱结构」读取（缺字段给默认值） */

interface WebSource {
  noteId?: string | null
  title?: string | null
  snippet?: string | null
}

interface WebDateRange {
  from?: string | null
  to?: string | null
}

interface WebNote {
  id?: string | null
  title?: string | null
  contentMarkdown?: string | null
  notebookId?: string | null
  kind?: string | null
  tags?: string[] | null
  color?: string | null
  pinned?: boolean | null
  aiGenerated?: boolean | null
  createdAt?: string | null
  updatedAt?: string | null
  deletedAt?: string | null
  source?: string | null
  /** 2in1 端的结构化计划条目（字段名与 PlanItem 完全一致） */
  planItems?: WebPlanItem[] | null
}

/** 2in1 快照里的计划条目（字段与 Types.ets 的 PlanItem 对齐，全部可选以便脏数据容忍） */
interface WebPlanItem {
  id?: string | null
  text?: string | null
  done?: boolean | null
  order?: number | null
  priority?: string | null
  note?: string | null
  planType?: string | null
  period?: string | null
  category?: string | null
  planDate?: string | null
  planDateEnd?: string | null
  steps?: WebPlanStep[] | null
  dueDate?: string | null
  durationMinutes?: number | null
  description?: string | null
}

interface WebPlanStep {
  id?: string | null
  text?: string | null
  done?: boolean | null
}

interface WebNotebook {
  id?: string | null
  name?: string | null
  icon?: string | null
  sort?: number | null
  createdAt?: string | null
  updatedAt?: string | null
}

interface WebReport {
  id?: string | null
  type?: string | null
  title?: string | null
  contentMarkdown?: string | null
  dateRange?: WebDateRange | null
  dateFrom?: string | null
  dateTo?: string | null
  sources?: WebSource[] | null
  createdAt?: string | null
  updatedAt?: string | null
}

interface WebThinkingStep {
  title?: string | null
  detail?: string | null
  content?: string | null
}

interface WebMessage {
  id?: string | null
  threadId?: string | null
  role?: string | null
  content?: string | null
  thinking?: string[] | null
  thinkingSteps?: WebThinkingStep[] | null
  sources?: WebSource[] | null
  createdAt?: string | null
}

interface WebThread {
  id?: string | null
  title?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  deletedAt?: string | null
  messageCount?: number | null
}

interface NotesState {
  notes?: WebNote[] | null
  notebooks?: WebNotebook[] | null
}

interface NotesEnvelope {
  state?: NotesState | null
}

interface ReportsState {
  reports?: WebReport[] | null
}

interface ReportsEnvelope {
  state?: ReportsState | null
}

interface ChatState {
  messages?: WebMessage[] | null
  threads?: WebThread[] | null
}

interface ChatEnvelope {
  state?: ChatState | null
}

/* ─────────────────────────────── 基础取值工具（容错） ─────────────────────────────── */

function str(value: string | null | undefined): string {
  if (value === undefined || value === null) {
    return ''
  }
  return value
}

function boolOf(value: boolean | null | undefined): boolean {
  return value === true
}

function intOf(value: number | null | undefined): number {
  if (value === undefined || value === null) {
    return 0
  }
  if (!(value >= 0)) {
    return 0
  }
  return Math.floor(value)
}

function stringArray(value: string[] | null | undefined): string[] {
  const out: string[] = []
  if (value === undefined || value === null) {
    return out
  }
  for (let i = 0; i < value.length; i++) {
    const item: string = value[i]
    if (typeof item === 'string' && item !== '') {
      out.push(item)
    }
  }
  return out
}

/** 时间兜底：优先 updatedAt，其次 createdAt，都空则用 epoch（保证 HLC 确定性） */
function pickTime(primary: string, secondary: string): string {
  if (primary !== '') {
    return primary
  }
  if (secondary !== '') {
    return secondary
  }
  return DEFAULT_TIME
}

function pickKind(kind: string): string {
  if (kind === 'daily' || kind === 'weekly' || kind === 'monthly') {
    // Web 端历史数据里 kind 可能是报告类型的值（早期 bug 数据），统一归到 memo，避免 UI 徽标错乱
    return 'memo'
  }
  if (kind === 'plan' || kind === 'knowledge' || kind === 'memo') {
    return kind
  }
  return 'memo'
}

/** Web 的 NoteSource → 手机端 ChatSource（字段名一致，只是容错兜底） */
function toChatSources(list: WebSource[] | null | undefined): ChatSource[] {
  const out: ChatSource[] = []
  if (list === undefined || list === null) {
    return out
  }
  for (let i = 0; i < list.length; i++) {
    const item: WebSource = list[i]
    if (item === undefined || item === null) {
      continue
    }
    const source: ChatSource = {
      noteId: str(item.noteId),
      title: str(item.title),
      snippet: str(item.snippet)
    }
    if (source.noteId !== '') {
      out.push(source)
    }
  }
  return out
}

function toNoteIds(list: WebSource[] | null | undefined): string[] {
  const out: string[] = []
  if (list === undefined || list === null) {
    return out
  }
  for (let i = 0; i < list.length; i++) {
    const item: WebSource = list[i]
    if (item === undefined || item === null) {
      continue
    }
    const id: string = str(item.noteId)
    if (id !== '') {
      out.push(id)
    }
  }
  return out
}

/* ───────────────────────────── 顶层 JSON 扫描器 ───────────────────────────── */
/* 为什么手写：ArkTS 禁止 interface 索引访问与动态键，而外层字段名是 "sg-notes" 这种连字符键。
 * 这里只需要「取顶层某个键对应的字符串值」与「取 __k 数组」，扫描器比分段 JSON.parse 更稳。 */

function skipWs(raw: string, from: number): number {
  let i: number = from
  while (i < raw.length) {
    const ch: string = raw.charAt(i)
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      i = i + 1
      continue
    }
    break
  }
  return i
}

/**
 * 找顶层 `"key":` 后面的第一个非空白字符下标。
 * 必须跳过 __k 数组里同名的字符串（如 ["sg-notes"]），所以要求该 key 后面跟的是冒号。
 */
function findValueStart(raw: string, key: string): number {
  const needle: string = '"' + key + '"'
  let search: number = 0
  while (search <= raw.length) {
    const idx: number = raw.indexOf(needle, search)
    if (idx < 0) {
      return -1
    }
    const after: number = skipWs(raw, idx + needle.length)
    if (after < raw.length && raw.charAt(after) === ':') {
      const start: number = skipWs(raw, after + 1)
      if (start >= raw.length) {
        return -1
      }
      return start
    }
    search = idx + needle.length
  }
  return -1
}

/** 从 start（指向 '"'）找到字符串字面量的结束引号；跳过 \\ 转义 */
function findStringEnd(raw: string, start: number): number {
  if (start < 0 || start >= raw.length || raw.charAt(start) !== '"') {
    return -1
  }
  let i: number = start + 1
  while (i < raw.length) {
    const ch: string = raw.charAt(i)
    if (ch === '\\') {
      i = i + 2
      continue
    }
    if (ch === '"') {
      return i
    }
    i = i + 1
  }
  return -1
}

/** 用 JSON.parse 解码一个 JSON 字符串字面量（处理 \" \n \uXXXX 等转义） */
function decodeStringLiteral(literal: string): string {
  try {
    const value: string = fromJson<string>(literal)
    if (typeof value === 'string') {
      return value
    }
  } catch (e) {
    return ''
  }
  return ''
}

/** 取顶层 `"key":"<json string>"` 里解出的字符串；不存在/格式不对返回 '' */
function readSection(raw: string, key: string): string {
  const pos: number = findValueStart(raw, key)
  if (pos < 0 || raw.charAt(pos) !== '"') {
    return ''
  }
  const end: number = findStringEnd(raw, pos)
  if (end < 0) {
    return ''
  }
  return decodeStringLiteral(raw.substring(pos, end + 1))
}

/** 取 __k 键列表（排障/日志用；解析失败返回空数组） */
function readKeys(raw: string): string[] {
  const out: string[] = []
  const pos: number = findValueStart(raw, '__k')
  if (pos < 0 || raw.charAt(pos) !== '[') {
    return out
  }
  let i: number = pos + 1
  while (i < raw.length) {
    const ch: string = raw.charAt(i)
    if (ch === ']') {
      break
    }
    if (ch === '"') {
      const end: number = findStringEnd(raw, i)
      if (end < 0) {
        break
      }
      const value: string = decodeStringLiteral(raw.substring(i, end + 1))
      if (value !== '') {
        out.push(value)
      }
      i = end + 1
      continue
    }
    i = i + 1
  }
  return out
}

/** 安全 JSON.parse：任何异常都退化为 null，保证单段坏数据不影响其它段 */
function parseJson<T>(text: string): T | null {
  if (text === '') {
    return null
  }
  try {
    return fromJson<T>(text)
  } catch (e) {
    return null
  }
}

/* ───────────────────────────── 实体映射 ───────────────────────────── */

/**
 * 2in1 快照 → 手机端 PlanItem。
 * 2in1 的可选字段为空时是**省略**而非空串，这里统一补成手机端的默认值（'' / 0 / []），
 * 反过来写回云端时 DocCodec.encodePlanItems 会把空值再省略掉，两端形状保持一致。
 */
function planItemsFromWeb(items: WebPlanItem[] | null | undefined): PlanItem[] {
  const out: PlanItem[] = []
  if (items === null || items === undefined || !Array.isArray(items)) {
    return out
  }
  for (let i = 0; i < items.length; i++) {
    const w: WebPlanItem = items[i]
    if (w === null || w === undefined) {
      continue
    }
    const text: string = str(w.text)
    if (text === '') {
      continue
    }
    const priority: string = w.priority === 'high' || w.priority === 'low' ? w.priority : 'medium'
    const steps: PlanStep[] = []
    if (Array.isArray(w.steps)) {
      for (let s = 0; s < w.steps.length; s++) {
        const ws: WebPlanStep = w.steps[s]
        if (ws === null || ws === undefined) {
          continue
        }
        const stext: string = str(ws.text)
        if (stext === '') {
          continue
        }
        steps.push({
          id: str(ws.id) === '' ? 'ps-' + (steps.length + 1).toString() : str(ws.id),
          text: stext,
          done: ws.done === true
        })
      }
    }
    out.push({
      id: str(w.id) === '' ? 'pi-compat-' + i.toString() : str(w.id),
      text: text,
      done: w.done === true,
      order: typeof w.order === 'number' ? w.order : i,
      priority: priority,
      note: str(w.note),
      planType: str(w.planType),
      period: str(w.period),
      category: str(w.category),
      planDate: str(w.planDate),
      planDateEnd: str(w.planDateEnd),
      steps: steps,
      dueDate: str(w.dueDate),
      durationMinutes: typeof w.durationMinutes === 'number' ? w.durationMinutes : 0,
      description: str(w.description)
    })
  }
  return out
}

function noteFromWeb(web: WebNote): Note | null {
  const id: string = str(web.id)
  if (id === '') {
    return null
  }
  const updatedAt: string = pickTime(str(web.updatedAt), str(web.createdAt))
  const note: Note = {
    id: id,
    // 确定性时钟：同一份快照无论导入多少次得到完全相同的 hlc → 重复导入天然幂等
    hlc: compatHlcOf(updatedAt),
    // fieldHlc 留空：DocCodec/Merge 对缺失字段时钟回退到文档 hlc，语义就是「整条记录在该时刻同步」
    fieldHlc: [],
    deviceId: COMPAT_DEVICE_ID,
    updatedAt: updatedAt,
    deletedAt: str(web.deletedAt),
    title: str(web.title),
    contentMarkdown: str(web.contentMarkdown),
    notebookId: str(web.notebookId),
    kind: pickKind(str(web.kind)),
    tags: stringArray(web.tags),
    color: str(web.color),
    pinned: boolOf(web.pinned),
    aiGenerated: boolOf(web.aiGenerated),
    createdAt: pickTime(str(web.createdAt), updatedAt),
    source: str(web.source),
    // 2in1 快照自带结构化计划清单：逐条映射，字段名与 Types.ets 一致（保证两端可互读）
    planItems: planItemsFromWeb(web.planItems)
  }
  return note
}

function notebookFromWeb(web: WebNotebook): Notebook | null {
  const id: string = str(web.id)
  if (id === '') {
    return null
  }
  const updatedAt: string = pickTime(str(web.updatedAt), str(web.createdAt))
  const notebook: Notebook = {
    id: id,
    hlc: compatHlcOf(updatedAt),
    fieldHlc: [],
    deviceId: COMPAT_DEVICE_ID,
    updatedAt: updatedAt,
    deletedAt: '',
    name: str(web.name),
    icon: str(web.icon),
    sort: intOf(web.sort)
  }
  return notebook
}

function reportFromWeb(web: WebReport): Report | null {
  const id: string = str(web.id)
  if (id === '') {
    return null
  }
  const updatedAt: string = pickTime(str(web.updatedAt), str(web.createdAt))
  let dateFrom: string = str(web.dateFrom)
  let dateTo: string = str(web.dateTo)
  const range: WebDateRange | null | undefined = web.dateRange
  if (range !== undefined && range !== null) {
    if (dateFrom === '') {
      dateFrom = str(range.from)
    }
    if (dateTo === '') {
      dateTo = str(range.to)
    }
  }
  const report: Report = {
    id: id,
    hlc: compatHlcOf(updatedAt),
    fieldHlc: [],
    deviceId: COMPAT_DEVICE_ID,
    updatedAt: updatedAt,
    deletedAt: '',
    type: str(web.type),
    title: str(web.title),
    contentMarkdown: str(web.contentMarkdown),
    dateFrom: dateFrom,
    dateTo: dateTo,
    sources: toNoteIds(web.sources),
    createdAt: pickTime(str(web.createdAt), updatedAt)
  }
  return report
}

function threadFromWeb(web: WebThread): ChatThread | null {
  const id: string = str(web.id)
  if (id === '') {
    return null
  }
  const updatedAt: string = pickTime(str(web.updatedAt), str(web.createdAt))
  const thread: ChatThread = {
    id: id,
    hlc: compatHlcOf(updatedAt),
    fieldHlc: [],
    deviceId: COMPAT_DEVICE_ID,
    updatedAt: updatedAt,
    deletedAt: str(web.deletedAt),
    title: str(web.title),
    createdAt: pickTime(str(web.createdAt), updatedAt),
    messageCount: intOf(web.messageCount)
  }
  return thread
}

/** 思考链：Web 是 {title,detail} 数组，手机端存 string[]，拍平成「标题：详情」 */
function flattenThinking(web: WebMessage): string[] {
  const flat: string[] = stringArray(web.thinking)
  const steps: WebThinkingStep[] | null | undefined = web.thinkingSteps
  if (steps === undefined || steps === null) {
    return flat
  }
  for (let i = 0; i < steps.length; i++) {
    const step: WebThinkingStep = steps[i]
    if (step === undefined || step === null) {
      continue
    }
    const title: string = str(step.title)
    const detail: string = str(step.detail) !== '' ? str(step.detail) : str(step.content)
    let line: string = title
    if (title !== '' && detail !== '') {
      line = title + '：' + detail
    } else if (line === '') {
      line = detail
    }
    if (line !== '') {
      flat.push(line)
    }
  }
  return flat
}

function messageFromWeb(web: WebMessage): ChatMessage | null {
  const id: string = str(web.id)
  if (id === '') {
    return null
  }
  let role: string = str(web.role)
  if (role !== 'user' && role !== 'assistant' && role !== 'system') {
    role = 'user'
  }
  const message: ChatMessage = {
    id: id,
    threadId: str(web.threadId),
    role: role,
    content: str(web.content),
    thinking: flattenThinking(web),
    sources: toChatSources(web.sources),
    createdAt: str(web.createdAt)
  }
  return message
}

/* ───────────────────────────── 对外：解析 + HLC ───────────────────────────── */

/**
 * 解析 2in1 快照原始文本。
 * 空串 → found=false（表示云端还没有 2in1 数据，属正常情况，不是错误）。
 */
export function parseCompatSnapshot(raw: string): CompatSnapshot {
  const snapshot: CompatSnapshot = {
    notes: [],
    notebooks: [],
    reports: [],
    threads: [],
    messages: [],
    found: false,
    keys: []
  }
  if (raw === undefined || raw === null || raw === '') {
    return snapshot
  }
  // 只认「顶层对象 + 有 __k 列表」的合法快照；否则视为没拿到（防止把损坏文件当成 2in1 数据）
  if (!isCompatPayload(raw)) {
    return snapshot
  }
  snapshot.found = true
  snapshot.keys = readKeys(raw)

  const notesText: string = readSection(raw, 'sg-notes')
  const notesEnvelope: NotesEnvelope | null = parseJson<NotesEnvelope>(notesText)
  if (notesEnvelope !== null && notesEnvelope.state !== undefined && notesEnvelope.state !== null) {
    const notes: WebNote[] | null | undefined = notesEnvelope.state.notes
    if (notes !== undefined && notes !== null) {
      for (let i = 0; i < notes.length; i++) {
        const note: Note | null = noteFromWeb(notes[i])
        if (note !== null) {
          snapshot.notes.push(note)
        }
      }
    }
    const notebooks: WebNotebook[] | null | undefined = notesEnvelope.state.notebooks
    if (notebooks !== undefined && notebooks !== null) {
      for (let i = 0; i < notebooks.length; i++) {
        const notebook: Notebook | null = notebookFromWeb(notebooks[i])
        if (notebook !== null) {
          snapshot.notebooks.push(notebook)
        }
      }
    }
  }

  const reportsText: string = readSection(raw, 'sg-reports')
  const reportsEnvelope: ReportsEnvelope | null = parseJson<ReportsEnvelope>(reportsText)
  if (reportsEnvelope !== null && reportsEnvelope.state !== undefined && reportsEnvelope.state !== null) {
    const reports: WebReport[] | null | undefined = reportsEnvelope.state.reports
    if (reports !== undefined && reports !== null) {
      for (let i = 0; i < reports.length; i++) {
        const report: Report | null = reportFromWeb(reports[i])
        if (report !== null) {
          snapshot.reports.push(report)
        }
      }
    }
  }

  const chatText: string = readSection(raw, 'sg-chat')
  const chatEnvelope: ChatEnvelope | null = parseJson<ChatEnvelope>(chatText)
  if (chatEnvelope !== null && chatEnvelope.state !== undefined && chatEnvelope.state !== null) {
    const threads: WebThread[] | null | undefined = chatEnvelope.state.threads
    if (threads !== undefined && threads !== null) {
      for (let i = 0; i < threads.length; i++) {
        const thread: ChatThread | null = threadFromWeb(threads[i])
        if (thread !== null) {
          snapshot.threads.push(thread)
        }
      }
    }
    const messages: WebMessage[] | null | undefined = chatEnvelope.state.messages
    if (messages !== undefined && messages !== null) {
      for (let i = 0; i < messages.length; i++) {
        const message: ChatMessage | null = messageFromWeb(messages[i])
        if (message !== null) {
          snapshot.messages.push(message)
        }
      }
    }
  }
  return snapshot
}

/**
 * 由 updatedAt 生成**确定性** HLC：`<13 位毫秒>-000000-compat`。
 * 为什么不用 nowHlc：
 * - nowHlc 每次调用都不同，重复导入会生成不同 hlc → 合并/oplog 永远不幂等；
 * - 用数据自带的时间戳做时钟，语义也正确（「这条记录代表 Web 端在那个时刻的版本」），
 *   与本地真实 HLC 的毫秒段可比：Web 端更新的记录能赢过本地旧记录，反之亦然。
 */
export function compatHlcOf(updatedAt: string): string {
  const millis: number = parseTimeMillis(updatedAt)
  return padMillis(millis) + '-000000-' + COMPAT_DEVICE_ID
}

/** ISO 时间 → 毫秒；非法/空串返回 0（epoch，保证确定性） */
function parseTimeMillis(iso: string): number {
  if (iso === '') {
    return 0
  }
  const parsed: number = Date.parse(iso)
  if (!(parsed >= 0)) {
    return 0
  }
  return Math.floor(parsed)
}

/** 13 位补零毫秒（HLC 定长约定，见 Hlc.ets） */
function padMillis(millis: number): string {
  let text: string = millis.toString()
  while (text.length < 13) {
    text = '0' + text
  }
  return text
}

/**
 * 快照内容哈希（FNV-1a 变体）：用于 meta 表 `compat.import.hash` 判断「内容没变就别重复导入」。
 * 为什么放在纯逻辑层：Node 测试会直接验证「第二次导入 imported=0」，哈希必须可复现。
 */
export function compatSnapshotHash(raw: string): string {
  let hash: number = 0
  for (let i = 0; i < raw.length; i++) {
    hash = (hash * 31 + raw.charCodeAt(i)) % 4294967296
  }
  return hash.toString(16)
}

/* ─────────────────────── 合并写（v2.1 补充） ───────────────────────
 * 为什么需要「合并写」：2in1（ArkWeb 壳）写的 latest.json 里除了手机端管辖的
 * sg-notes/sg-reports/sg-chat/sg-settings 四个键，还有它自己的
 * sg-data-created-at（云快照创建时间，2in1 的自动恢复靠它做生命周期比较）、
 * sg-stats、sg-ui、sg-daily-history 等键。
 *
 * 手机端若整文件覆盖写，会把 2in1 自己的键从云端快照里抹掉 —— 2in1 的
 * 「从云端自动恢复」会永久失效（拿不到 sg-data-created-at 就无法判断快照新旧），
 * 等于把 2in1 的云快照降级。所以写回时必须：
 *   1) 保留旧快照里所有「手机端不管辖」的键，原值原样（保持它本来的双重编码）；
 *   2) 只替换手机端管辖的四个业务键；
 *   3) __k 取并集（旧键在前，保持 2in1 的顺序语义）。
 * 旧快照不存在/结构非法时，退回「只写四个键」的整包写（首装场景）。
 */

/** 判断 key 在快照里是否以「字符串值」出现（值以 '"' 开头），避免把 __k 数组里的同名项误判 */
function hasStringSection(raw: string, key: string): boolean {
  const pos: number = findValueStart(raw, key)
  if (pos < 0) {
    return false
  }
  return raw.charAt(pos) === '"'
}

/** 读快照里某个键的字符串值（= 内层 JSON 文本）；不存在返回 '' */
export function readCompatSection(raw: string, key: string): string {
  if (raw === '') {
    return ''
  }
  try {
    if (!hasStringSection(raw, key)) {
      return ''
    }
    return readSection(raw, key)
  } catch (e) {
    return ''
  }
}

/** 结构合法性：顶层对象 + 有 __k 列表。不合法时调用方退回整包写 */
function isCompatPayload(raw: string): boolean {
  const trimmed: string = raw.trim()
  if (trimmed.length < 2) {
    return false
  }
  if (trimmed.charAt(0) !== '{' || trimmed.charAt(trimmed.length - 1) !== '}') {
    return false
  }
  return findValueStart(trimmed, '__k') >= 0
}

function containsKey(list: string[], key: string): boolean {
  for (let i = 0; i < list.length; i++) {
    if (list[i] === key) {
      return true
    }
  }
  return false
}

/**
 * 把手机端刚生成的 4 键快照（mine）合并进云端旧快照（oldRaw），返回合并后的整包 JSON。
 * - oldRaw 为空/结构非法 → 直接返回 mine（首装：没有旧数据可保留）
 * - mine 为空 → 返回 oldRaw（不写坏旧快照）
 * - 否则：旧键顺序优先，未管辖键用旧值，管辖键用新值，__k 取并集
 * 纯函数、无 IO，可 Node 直测。
 */
export function mergeCompatSnapshot(oldRaw: string, mine: string): string {
  if (mine === '') {
    return oldRaw
  }
  if (oldRaw === '' || !isCompatPayload(oldRaw)) {
    return mine
  }
  const oldKeys: string[] = readKeys(oldRaw)
  const mineKeys: string[] = readKeys(mine)
  const keys: string[] = []
  for (let i = 0; i < oldKeys.length; i++) {
    if (!containsKey(keys, oldKeys[i])) {
      keys.push(oldKeys[i])
    }
  }
  for (let i = 0; i < mineKeys.length; i++) {
    if (!containsKey(keys, mineKeys[i])) {
      keys.push(mineKeys[i])
    }
  }
  if (keys.length === 0) {
    return mine
  }
  let out: string = '{"__k":['
  for (let i = 0; i < keys.length; i++) {
    if (i > 0) {
      out = out + ','
    }
    out = out + JSON.stringify(keys[i])
  }
  out = out + ']'
  for (let i = 0; i < keys.length; i++) {
    const key: string = keys[i]
    const inMine: boolean = hasStringSection(mine, key)
    const inOld: boolean = hasStringSection(oldRaw, key)
    if (!inMine && !inOld) {
      continue
    }
    const text: string = inMine ? readSection(mine, key) : readSection(oldRaw, key)
    out = out + ',' + JSON.stringify(key) + ':' + JSON.stringify(text)
  }
  out = out + '}'
  return out
}
