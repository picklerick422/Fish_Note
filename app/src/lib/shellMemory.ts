/**
 * 记忆桥客户端 —— Web 与原生记忆执行器之间的唯一通道。
 *
 * 设计文档：docs/aegis/specs/2026-10-27-auto-record-redesign.md §10/§11
 *
 * ─────────────────────────── 原生侧协议（task-4 原生实现按此对齐） ───────────────────────────
 * 全部走现有 `fishnote://<action>?...&req=` 通道（shellBridge），回调一个 JSON 字符串。
 *
 * 1) 写入类（分片，语义同 snapshotPut）：{seq,total,len,stamp,data} + 业务参数；原生收齐后
 *    按 seq 拼接、校验 len 再落盘（l1 追加、l2/l4 原子替换、config 原子替换并重启引擎）：
 *    - memoryConfig         {version} + data = 整份 MemoryConfig JSON → applyMemoryConfig(raw)
 *    - memoryPutEventBlocks {date} + data = EventBlock[] 的 JSON **数组**文本 → putMemoryEventBlocks
 *    - memoryPutL2          {date} + data = DayMemory JSON → putMemoryL2
 *    - memoryProfilePut     data = MemoryProfile JSON → putMemoryProfileJson
 *
 * 2) 拉取类（与原生 MemoryEngine.ets 已导出的函数一一对应，Index.ets 只需转发）：
 *    - memoryPullFrames  {date,cursor,limit,compact} → {ok,dateKey,items,next,hasMore}
 *        = pullFramesJson(ctx,date,cursor,limit)；compact=1 时原生返回前剥掉 thumb（省带宽，Web 不需要）
 *    - memoryPullResults {cursor,limit} → {ok,items,next,hasMore} = pullResultsJson
 *    - memoryRead        {path,offset,len} → {ok,text,total,done}
 *        path 相对 filesDir/fishmemory（Web 只用 l1/<date>.jsonl、l2/<date>.json、l4/profile.json）；
 *        offset/len 按 UTF-16 码元切片，done=true 表示读完
 *    - memoryProfileGet  → profile JSON 原文（不存在返回 "{}"）
 *    - memoryStats       → MemoryNativeStats（原样返回 getMemoryStatsJson）
 *
 * 3) 状态 / 展示类：
 *    - memoryAckCursor {cursor, kind} = ackMemoryCursor；results 游标驱动 cleanupQueue（frames 仅诊断）
 *    - memoryClear     {range: today|7d|all} 或 {date: YYYY-MM-DD}
 *        date 用于 discardDay/regenerateDay：删该天 frames/l0/l1/l2
 *    - memoryCapsule   {pending, activity?, activityMeta?} → {ok}
 *        悬浮窗收起态信息补充（spec §8.1：状态由原生维护，Web 通过桥补充「待确认数/当前活动」）。
 *        原生落到 CapsuleSnapshot 的独立字段 webPending/webActivity/webActivityMeta，绝不覆盖原生
 *        pending/activity；展示优先级 webPending>0 ? webPending : 原生 pending（activity 同理）。
 *        pending = 今天待确认事件块数，activity = 最近块标题，activityMeta = 分类
 *    - memoryPause     {until: ISO} 或 {minutes: N}（可选扩展，原生保留；Web 暂停目前走
 *        memoryConfig.pauseUntil，本客户端不调用此 op）
 *
 * 4) 兼容别名（Web 已不再调用，原生保留以避免旧 Web 产物报错）：
 *    - memoryQuery {path,offset,len,compact} → {data,total,offset,done}
 *        早期 task 书约定的路径读取；现由 memoryRead 取代（Web 只用 memoryRead）
 *
 * 5) 对齐事实（task-4 原生实现已回执）：
 *    - 原生共 14 个分发分支 = 上列 13 个正式 op + 1 个 memoryQuery 别名；
 *    - 写入类：900 片上限、缓冲 2min 过期、len 不一致整份作废、未集齐回 {ok:true}；
 *    - 读 L0 时同 id 可能同时返回 pending 与 analyzed 双卡（后写覆盖即可，本客户端按 id 去重取后到）；
 *    - memoryRead 对不存在的文件固定回 {ok:true,text:'',total:0,done:true}；
 *    - 原生只在 trim 后首字符为 `"` 且 JSON.parse 得字符串时才剥壳（≤2 层）：本客户端写入类
 *      data 一律传「裸 JSON 文本」（对象/数组），不会被误剥。
 *
 * 浏览器 dev 环境（无鸿蒙壳，或壳内还没有 memory* 桥）自动降级为 localStorage 适配器，
 * 键前缀 `sg-memory-mock-*`，接口与原生完全一致 —— store/aggregate 不需要感知环境。
 */
import { addDaysToKey, dateKey } from '@/lib/date'
import { inHarmonyShell, shellBridge } from '@/lib/screenCapture'
import type {
  DayMemory,
  EventBlock,
  FrameAnalysis,
  FrameModelMeta,
  FrameState,
  L0Frame,
  MemoryConfig,
  MemoryNativeStats,
  MemoryProfile,
} from '@/types/memory'

/* ============================== 错误分类 ============================== */

/** 桥错误分类：用于 store 做「回滚 + 提示」的差异化文案 */
export type MemoryBridgeErrorKind = 'no-shell' | 'timeout' | 'unknown-op' | 'io' | 'parse'

export class MemoryBridgeError extends Error {
  kind: MemoryBridgeErrorKind
  /** 出错的桥动作名，便于诊断面板定位 */
  action: string

  constructor(kind: MemoryBridgeErrorKind, action: string, message: string) {
    super(`[${action}] ${message}`)
    this.name = 'MemoryBridgeError'
    this.kind = kind
    this.action = action
  }
}

function classifyBridgeError(action: string, err: unknown): MemoryBridgeError {
  if (err instanceof MemoryBridgeError) return err
  const msg = err instanceof Error ? err.message : String(err)
  if (/not in harmony shell/i.test(msg)) return new MemoryBridgeError('no-shell', action, '当前不在鸿蒙壳内')
  if (/timeout/i.test(msg)) return new MemoryBridgeError('timeout', action, '原生壳无响应（超时）')
  if (/unknown action|unknown|不支持|not found|no such|404/i.test(msg)) {
    return new MemoryBridgeError('unknown-op', action, '原生壳未实现该记忆桥动作')
  }
  if (/JSON|parse/i.test(msg)) return new MemoryBridgeError('parse', action, msg)
  return new MemoryBridgeError('io', action, msg)
}

/* ============================== 环境与降级判定 ============================== */

export type MemoryBridgeMode = 'native' | 'mock'

const PROBE_TIMEOUT_MS = 4000
let resolvedMode: MemoryBridgeMode | null = null
let modePromise: Promise<MemoryBridgeMode> | null = null
let modeReason: string | null = null

/**
 * 解析当前桥模式（只探一次）。
 * 用内存占用最小的 memoryStats 做探针：能回即原生桥可用；超时/未实现则降级 mock，
 * 保证「Web 先合入、原生稍后到位」的联调期页面仍可用（数据落在 localStorage，可被后续重建）。
 */
export function resolveBridgeMode(): Promise<MemoryBridgeMode> {
  if (modePromise) return modePromise
  modePromise = (async (): Promise<MemoryBridgeMode> => {
    if (!inHarmonyShell()) {
      resolvedMode = 'mock'
      modeReason = '浏览器环境（不在鸿蒙壳内），使用本地模拟存储'
      return resolvedMode
    }
    try {
      await shellBridge<MemoryNativeStats>('memoryStats', undefined, PROBE_TIMEOUT_MS)
      resolvedMode = 'native'
      return resolvedMode
    } catch (e) {
      resolvedMode = 'mock'
      modeReason = `原生记忆桥不可用，已降级为本地模拟：${String(e)}`
      return resolvedMode
    }
  })()
  return modePromise
}

/** 已解析的模式（未解析时返回 null，UI 诊断用） */
export function getBridgeMode(): MemoryBridgeMode | null {
  return resolvedMode
}

/** 降级原因（native 模式下为 null） */
export function getBridgeModeReason(): string | null {
  return modeReason
}

/** 测试/诊断用：清空模式缓存，下次调用重新探测 */
export function resetBridgeMode(): void {
  resolvedMode = null
  modePromise = null
  modeReason = null
}

/* ============================== 分片常量与工具 ============================== */

/** 单次桥调用超时（任务书要求 15s） */
const BRIDGE_TIMEOUT_MS = 15_000
/** 写分片原文上限：URL 通道 percent-encode 后约 ×3，8K ⇒ ~24K URL，沿用 snapshotPut 的安全值 */
const WRITE_CHUNK_CHARS = 8000
/** 读分片长度：回调通道不经过 URL，可以放大到 16K，减少往返次数 */
const READ_CHUNK_CHARS = 16_000
/** 分片上限（≈7MB 原文），超了说明数据异常，直接报错而不是发上千次导航 */
const MAX_CHUNKS = 900
/** 单次读文件的最大往返次数（防止原生 done 字段异常导致死循环） */
const MAX_READ_LOOPS = 500

/**
 * 按**码点**切分，绝不在代理对中间断开 —— 否则 `encodeURIComponent` 遇到落单的
 * 高/低代理会抛 URIError（文本里带 emoji / 生僻字时就会踩到）。
 */
function splitByCodePoints(s: string, size: number): string[] {
  const out: string[] = []
  let buf = ''
  for (const ch of Array.from(s)) {
    buf += ch
    if (buf.length >= size) {
      out.push(buf)
      buf = ''
    }
  }
  if (buf) out.push(buf)
  return out
}

/** ISO 时间串 → 本地日期键（非法输入返回前 10 位兜底） */
export function dateKeyOfTs(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10)
  return dateKey(d)
}

/* ============================== 原生通道实现 ============================== */

type BridgeParams = Record<string, string | number>

async function nativeCall<T>(action: string, params?: BridgeParams, timeoutMs = BRIDGE_TIMEOUT_MS): Promise<T> {
  try {
    return await shellBridge<T>(action, params, timeoutMs)
  } catch (e) {
    throw classifyBridgeError(action, e)
  }
}

/** 分片写入：逐片等回执，任一片失败即整体失败（原生不会落半份数据） */
async function nativeWriteChunked(action: string, text: string, params: BridgeParams): Promise<void> {
  const parts = splitByCodePoints(text, WRITE_CHUNK_CHARS)
  if (parts.length > MAX_CHUNKS) {
    throw new MemoryBridgeError('io', action, `载荷过大（${parts.length} 片 > ${MAX_CHUNKS}）`)
  }
  const stamp = `${Date.now().toString(36)}-${parts.length.toString(36)}`
  for (let i = 0; i < parts.length; i++) {
    await nativeCall(action, { ...params, seq: i, total: parts.length, len: text.length, stamp, data: parts[i] })
  }
}

interface NativeReadResp {
  ok?: boolean
  text?: string
  total?: number
  done?: boolean
  err?: string
}

/** 按分片读完整个文件文本（path 相对 filesDir/fishmemory；文件不存在按空文本处理） */
async function nativeReadText(path: string): Promise<string> {
  let out = ''
  for (let loop = 0; loop < MAX_READ_LOOPS; loop++) {
    const resp = await nativeCall<NativeReadResp>('memoryRead', {
      path,
      offset: out.length,
      len: READ_CHUNK_CHARS,
    })
    if (!resp || typeof resp.text !== 'string') {
      // 原生明确回「文件不存在」时当空文件（首日无 l1/l2 很常见），其它情况按解析错误抛出
      if (resp && resp.err && /not_?found|enoent|不存在/i.test(resp.err)) return ''
      throw new MemoryBridgeError('parse', 'memoryRead', '响应缺少 text 字段')
    }
    out += resp.text
    const total = typeof resp.total === 'number' ? resp.total : out.length
    if (resp.done === true || out.length >= total || resp.text.length === 0) return out
  }
  throw new MemoryBridgeError('io', 'memoryRead', `读取分片次数超限（>${MAX_READ_LOOPS}）`)
}

/** 逐行解析 JSONL；坏行跳过（宁可丢一条也不让整天的数据全废） */
function parseJsonLines<T>(text: string): T[] {
  const out: T[] = []
  for (const line of text.split('\n')) {
    const t = line.trim()
    if (!t) continue
    try {
      out.push(JSON.parse(t) as T)
    } catch {
      /* 坏行跳过 */
    }
  }
  return out
}

/* ============================== localStorage 模拟适配器 ============================== */

const MOCK_PREFIX = 'sg-memory-mock-'

/** 原生分析结果行（queue/results-<date>.jsonl 的一行；types/memory.ts 未定义，Web 局部类型） */
export interface MemoryResultRow {
  frameId: string
  ts: string
  analysis: FrameAnalysis | null
  model?: FrameModelMeta
  latency?: number
  state?: FrameState
  err?: string
}

interface MockMeta {
  frameCursor?: string
  resultCursor?: string
}

function mockRead<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(MOCK_PREFIX + key)
    if (!raw) return fallback
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

function mockWrite(key: string, value: unknown): void {
  try {
    localStorage.setItem(MOCK_PREFIX + key, JSON.stringify(value))
  } catch (e) {
    throw new MemoryBridgeError('io', 'mockStorage', `本地模拟存储写入失败：${String(e)}`)
  }
}

function byTs(a: L0Frame, b: L0Frame): number {
  return a.ts.localeCompare(b.ts)
}

function dedupeFrames(frames: L0Frame[]): L0Frame[] {
  const map = new Map<string, L0Frame>()
  for (const f of frames) {
    if (!f || typeof f.id !== 'string') continue
    const old = map.get(f.id)
    // 后到的版本优先（原生补分析后同 id 会更新 frame/state）
    if (!old || old.ts <= f.ts) map.set(f.id, f)
  }
  return [...map.values()].sort(byTs)
}

/* ============================== 对外接口：拉取 ============================== */

export interface PullFramesOptions {
  /** 起始日期键（含）；通常传今天-1 或今天-保留天数 */
  sinceDate: string
  /** 上次游标（原生侧诊断用；Web 侧以 sinceDate + id 去重为准） */
  cursor?: string
}

export interface PullFramesResult {
  frames: L0Frame[]
  /** 本批最后一条帧 id（回写游标用；没有新帧时回传旧游标） */
  cursor: string
}

/** 原生分页响应（MemoryEngine.pullFramesJson / pullResultsJson 的返回形状） */
interface NativePageResp<T> {
  ok?: boolean
  dateKey?: string
  items?: T[]
  next?: string
  hasMore?: boolean
  err?: string
}

/** 单页条数：帧卡体积小（compact 已剥缩略图），400 条一页足够 */
const FRAME_PAGE_LIMIT = 400
/** 结果队列单页条数 */
const RESULT_PAGE_LIMIT = 400
/** 分页循环上限，防止原生 hasMore 字段异常导致死循环 */
const MAX_PAGES = 120

/** 拉某天 L0 帧卡：按页读到 hasMore=false（compact=1 让原生剥掉 thumb，省带宽） */
async function nativePullFramesByDay(day: string): Promise<{ frames: L0Frame[]; cursor: string }> {
  const frames: L0Frame[] = []
  let cursor = ''
  for (let loop = 0; loop < MAX_PAGES; loop++) {
    const resp = await nativeCall<NativePageResp<L0Frame>>('memoryPullFrames', {
      date: day,
      cursor,
      limit: FRAME_PAGE_LIMIT,
      compact: 1,
    })
    const items = Array.isArray(resp?.items) ? resp.items : []
    frames.push(...items)
    const next = typeof resp?.next === 'string' ? resp.next : ''
    if (!resp?.hasMore || !next) return { frames, cursor: next || cursor }
    cursor = next
  }
  throw new MemoryBridgeError('io', 'memoryPullFrames', `分页次数超限（>${MAX_PAGES} 页）`)
}

/** 拉取 sinceDate 之后的所有 L0 帧卡（compact 后不含缩略图，聚合时不需要原图） */
export async function pullFrames(opts: PullFramesOptions): Promise<PullFramesResult> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const all = dedupeFrames(mockRead<L0Frame[]>('frames', []))
    const frames = all.filter((f) => dateKeyOfTs(f.ts) >= opts.sinceDate)
    const cursor = frames.length > 0 ? frames[frames.length - 1].id : opts.cursor ?? ''
    return { frames, cursor }
  }
  // 原生只有按天分页入口（pullFramesJson），Web 侧按日期增量遍历；最多回溯 31 天防呆
  const today = dateKey()
  const days: string[] = []
  let day = opts.sinceDate
  for (let guard = 0; guard < 31 && day <= today; guard++) {
    days.push(day)
    day = addDaysToKey(day, 1)
  }
  const chunks: L0Frame[] = []
  let lastCursor = opts.cursor ?? ''
  for (const d of days) {
    const part = await nativePullFramesByDay(d)
    chunks.push(...part.frames)
    if (part.cursor) lastCursor = part.cursor
  }
  const frames = dedupeFrames(chunks).filter((f) => dateKeyOfTs(f.ts) >= opts.sinceDate)
  const cursor = frames.length > 0 ? lastCursor || frames[frames.length - 1].id : opts.cursor ?? ''
  return { frames, cursor }
}

export interface PullResultsResult {
  results: MemoryResultRow[]
  cursor: string
}

/** 拉取原生分析结果队列（自然排到 l0 之前，用于补 frame 字段） */
export async function pullResults(opts?: { cursor?: string }): Promise<PullResultsResult> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const all = mockRead<MemoryResultRow[]>('results', []).slice().sort((a, b) => a.ts.localeCompare(b.ts))
    const cursor = all.length > 0 ? all[all.length - 1].frameId : opts?.cursor ?? ''
    return { results: all, cursor }
  }
  const rows: MemoryResultRow[] = []
  let cursor = opts?.cursor ?? ''
  let last = cursor
  for (let loop = 0; loop < MAX_PAGES; loop++) {
    const resp = await nativeCall<NativePageResp<MemoryResultRow>>('memoryPullResults', {
      cursor,
      limit: RESULT_PAGE_LIMIT,
    })
    const items = Array.isArray(resp?.items) ? resp.items : []
    rows.push(...items)
    const next = typeof resp?.next === 'string' ? resp.next : ''
    last = next || cursor
    if (!resp?.hasMore || !next) break
    cursor = next
  }
  rows.sort((a, b) => a.ts.localeCompare(b.ts))
  const nextCursor = rows.length > 0 ? last || rows[rows.length - 1].frameId : opts?.cursor ?? ''
  return { results: rows, cursor: nextCursor }
}

/** 回写游标（处理成功后调用；失败不阻塞主流程，由 store 记录告警） */
export async function ackCursor(cursor: string, kind: 'frames' | 'results' = 'frames'): Promise<void> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const meta = mockRead<MockMeta>('meta', {})
    if (kind === 'frames') meta.frameCursor = cursor
    else meta.resultCursor = cursor
    mockWrite('meta', meta)
    return
  }
  await nativeCall('memoryAckCursor', { cursor, kind })
}

/* ============================== 对外接口：L1 事件块 ============================== */

/** 追加事件块版本记录（append-only）。重复写入由 store 侧按 id+内容去重。 */
export async function putEventBlocks(dateKeyValue: string, blocks: EventBlock[]): Promise<void> {
  if (blocks.length === 0) return
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const l1 = mockRead<Record<string, EventBlock[]>>('l1', {})
    const list = l1[dateKeyValue] ?? []
    l1[dateKeyValue] = [...list, ...blocks]
    mockWrite('l1', l1)
    return
  }
  // 原生 MemoryStore.writeL1Blocks 收的是 JSON 数组文本（内部再逐行追加），这里不能传 JSONL
  await nativeWriteChunked('memoryPutEventBlocks', JSON.stringify(blocks), { date: dateKeyValue })
}

/** 读取某天 l1 文件里的全部版本记录（含 invalidAt 的历史版本，由 store 归一） */
export async function getEventBlocks(dateKeyValue: string): Promise<EventBlock[]> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const l1 = mockRead<Record<string, EventBlock[]>>('l1', {})
    return l1[dateKeyValue] ?? []
  }
  const text = await nativeReadText(`l1/${dateKeyValue}.jsonl`)
  return parseJsonLines<EventBlock>(text)
}

/* ============================== 对外接口：L2 / L4 ============================== */

export async function putDay(day: DayMemory): Promise<void> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const l2 = mockRead<Record<string, DayMemory>>('l2', {})
    l2[day.dateKey] = day
    mockWrite('l2', l2)
    return
  }
  await nativeWriteChunked('memoryPutL2', JSON.stringify(day), { date: day.dateKey })
}

export async function getDay(dateKeyValue: string): Promise<DayMemory | null> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const l2 = mockRead<Record<string, DayMemory>>('l2', {})
    return l2[dateKeyValue] ?? null
  }
  const text = (await nativeReadText(`l2/${dateKeyValue}.json`)).trim()
  if (!text) return null
  try {
    return JSON.parse(text) as DayMemory
  } catch {
    return null
  }
}

export async function putProfile(profile: MemoryProfile): Promise<void> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    mockWrite('l4', profile)
    return
  }
  await nativeWriteChunked('memoryProfilePut', JSON.stringify(profile), {})
}

export async function getProfile(): Promise<MemoryProfile | null> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    return mockRead<MemoryProfile | null>('l4', null)
  }
  const text = (await nativeReadText('l4/profile.json')).trim()
  if (!text) return null
  try {
    return JSON.parse(text) as MemoryProfile
  } catch {
    return null
  }
}

/* ============================== 对外接口：清理 / 统计 / 配置 / 暂停 ============================== */

export type MemoryClearRange = 'today' | '7d' | 'all'

/** 清除记忆：范围删除（today/7d/all）或精确到某一天（discardDay 用） */
export async function clearMemory(target: MemoryClearRange | { date: string }): Promise<void> {
  const isDate = typeof target === 'object'
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const keys = isDate ? new Set([target.date]) : rangeDateKeys(target)
    const inRange = (dk: string): boolean => (isDate ? dk === target.date : keys.has(dk))
    const frames = mockRead<L0Frame[]>('frames', []).filter((f) => !inRange(dateKeyOfTs(f.ts)))
    mockWrite('frames', frames)
    const results = mockRead<MemoryResultRow[]>('results', []).filter((r) => !inRange(dateKeyOfTs(r.ts)))
    mockWrite('results', results)
    const l1 = mockRead<Record<string, EventBlock[]>>('l1', {})
    for (const k of Object.keys(l1)) if (inRange(k)) delete l1[k]
    mockWrite('l1', l1)
    const l2 = mockRead<Record<string, DayMemory>>('l2', {})
    for (const k of Object.keys(l2)) if (inRange(k)) delete l2[k]
    mockWrite('l2', l2)
    if (!isDate && target === 'all') mockWrite('l4', null)
    return
  }
  await nativeCall('memoryClear', isDate ? { date: target.date } : { range: target })
}

/** 某个清除范围覆盖的日期键集合（本地日期口径） */
function rangeDateKeys(range: MemoryClearRange): Set<string> {
  const today = dateKey()
  const out = new Set<string>()
  if (range === 'today') {
    out.add(today)
    return out
  }
  const days = range === '7d' ? 7 : 30
  for (let i = 0; i < days; i++) out.add(addDaysToKey(today, -i))
  return out
}

/** 原生执行器统计（浏览器 mock 下返回一份按本地数据推算的假统计） */
export async function getStats(): Promise<MemoryNativeStats | null> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    const frames = mockRead<L0Frame[]>('frames', [])
    const today = dateKey()
    const meta = mockRead<MockMeta>('meta', {})
    const framesToday = frames.filter((f) => dateKeyOfTs(f.ts) === today)
    const analyzedToday = framesToday.filter((f) => f.state === 'analyzed').length
    const pendingFrames = framesToday.filter((f) => f.state === 'pending').length
    const storageBytes = [
      MOCK_PREFIX + 'frames',
      MOCK_PREFIX + 'results',
      MOCK_PREFIX + 'l1',
      MOCK_PREFIX + 'l2',
      MOCK_PREFIX + 'l4',
    ].reduce((sum, k) => sum + (localStorage.getItem(k)?.length ?? 0), 0)
    return {
      running: false,
      taskMode: 'none',
      framesToday: framesToday.length,
      analyzedToday,
      callsToday: 0,
      tokensToday: 0,
      pendingFrames,
      queueBytes: 0,
      cursor: meta.frameCursor ?? '',
      lastErr: modeReason,
      lastErrAt: modeReason ? new Date().toISOString() : null,
      capsuleRect: '',
      version: 'web-mock',
      storageBytes,
    }
  }
  // 原生 getMemoryStatsJson 返回的是类型超集（多了 enabled/intervalSec/paused/lastCaptureAt 等，
  // 且错误字段名为 lastError 而非类型里的 lastErr），这里做一次归一，其余字段原样透传。
  const raw = await nativeCall<MemoryNativeStats & { lastError?: string | null }>('memoryStats')
  if (raw && !raw.lastErr && raw.lastError) return { ...raw, lastErr: raw.lastError }
  return raw
}

/** 最近一次推送的配置（pause 需要基于它打补丁；未推送过为 null） */
let lastPushedConfig: MemoryConfig | null = null

export function getLastPushedConfig(): MemoryConfig | null {
  return lastPushedConfig
}

/** 下发配置（分片；原生比对 version 后原子替换） */
export async function pushConfig(config: MemoryConfig): Promise<void> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    mockWrite('config', config)
    lastPushedConfig = config
    return
  }
  await nativeWriteChunked('memoryConfig', JSON.stringify(config), { version: config.version })
  lastPushedConfig = config
}

/**
 * 暂停采集：minutesOrUntil 为分钟数（如 60）或 ISO 时间串。
 * 实现为「在最近一次下发的 config 上打 pauseUntil 补丁再推送」——原生只认 config，
 * 不必为暂停单开一条桥；未推送过配置时先抛错，让 store 先做一次完整下发。
 */
export async function pause(minutesOrUntil: number | string): Promise<void> {
  const base = lastPushedConfig
  if (!base) throw new MemoryBridgeError('io', 'pause', '配置尚未下发，无法暂停')
  const until =
    typeof minutesOrUntil === 'number'
      ? new Date(Date.now() + Math.max(1, minutesOrUntil) * 60_000).toISOString()
      : minutesOrUntil
  const next: MemoryConfig = { ...base, version: `${base.version}-p${Date.parse(until) || until}`, pauseUntil: until }
  await pushConfig(next)
}

/** 恢复采集：清掉 pauseUntil 并重新下发 */
export async function resume(): Promise<void> {
  const base = lastPushedConfig
  if (!base) throw new MemoryBridgeError('io', 'resume', '配置尚未下发，无法恢复采集')
  const next: MemoryConfig = { ...base }
  delete next.pauseUntil
  next.version = `${base.version}-resume`
  await pushConfig(next)
}

/* ============================== 悬浮窗补充信息（spec §8.1） ============================== */

/** 胶囊收起态补充信息：待确认块数 + 当前活动（状态本体由原生维护，Web 只补充这两项） */
export interface CapsuleInfo {
  /** 今天待确认的事件块数（角标） */
  pending: number
  /** 当前活动标题（最近一个事件块的 title；无则空串） */
  activity?: string
  /** 活动元信息（分类，如图标/颜色映射用） */
  activityMeta?: string
}

/**
 * 把待确认数/当前活动推给原生悬浮窗。
 * 失败不影响主流程（悬浮窗只是展示，同步/确认状态才是真相）。
 */
export async function pushCapsuleInfo(info: CapsuleInfo): Promise<void> {
  const mode = await resolveBridgeMode()
  if (mode === 'mock') {
    mockWrite('capsule', info)
    return
  }
  await nativeCall<{ ok?: boolean }>('memoryCapsule', {
    pending: Math.max(0, Math.round(info.pending)),
    ...(info.activity ? { activity: info.activity } : {}),
    ...(info.activityMeta ? { activityMeta: info.activityMeta } : {}),
  })
}

/* ============================== 浏览器 mock：演示数据注入 ============================== */

/** 直接向 mock 存储追加 L0 帧卡（仅 dev / 演示用） */
export function mockWriteFrames(frames: L0Frame[]): void {
  const old = mockRead<L0Frame[]>('frames', [])
  mockWrite('frames', dedupeFrames([...old, ...frames]))
}

/** 直接向 mock 存储追加分析结果（仅 dev / 演示用） */
export function mockWriteResults(results: MemoryResultRow[]): void {
  const old = mockRead<MemoryResultRow[]>('results', [])
  mockWrite('results', [...old, ...results])
}

/** 是否浏览器 mock 模式（同步读缓存；未探测时按环境预判） */
export function isMockMode(): boolean {
  if (resolvedMode) return resolvedMode === 'mock'
  return !inHarmonyShell()
}

interface DemoFrameSpec {
  hour: number
  minute: number
  activity: FrameAnalysis['activity']
  category: FrameAnalysis['category']
  title: string
  detail: string
  entities: string[]
}

/** 演示数据分镜：一天里三段工作 + 午休空档 + 下午两段，用于浏览器联调 */
const DEMO_SPECS: DemoFrameSpec[] = [
  { hour: 9, minute: 12, activity: 'coding', category: '开发', title: '改记忆桥分片逻辑', detail: '编辑器里在改 shellMemory.ts 分片上传代码', entities: ['shellMemory.ts', '记忆桥'] },
  { hour: 9, minute: 42, activity: 'coding', category: '开发', title: '补记忆桥超时重试', detail: '在 shellMemory.ts 里补错误分类与重试分支', entities: ['shellMemory.ts'] },
  { hour: 10, minute: 6, activity: 'communication', category: '沟通', title: '沟通日历模块需求', detail: '工作群里在确认日历视图的交互细节', entities: ['日历模块'] },
  { hour: 10, minute: 12, activity: 'writing', category: '文档', title: '写自动记录设计文档', detail: '文档里在写「四层记忆」章节', entities: ['自动记录', '设计文档'] },
  { hour: 10, minute: 48, activity: 'writing', category: '文档', title: '写存储章节', detail: '文档里在补文件布局与保留策略', entities: ['设计文档'] },
  { hour: 11, minute: 20, activity: 'browsing', category: '学习', title: '查后台任务文档', detail: '浏览器里在查长时任务类型说明', entities: ['HarmonyOS'] },
  { hour: 13, minute: 40, activity: 'coding', category: '开发', title: '实现聚合边界规则', detail: '编辑器里在写 aggregate.ts 的块边界判断', entities: ['aggregate.ts'] },
  { hour: 14, minute: 20, activity: 'communication', category: '沟通', title: '对接 UI 契约', detail: '在沟通时间线页需要的块字段', entities: ['记忆时间线'] },
  { hour: 14, minute: 45, activity: 'reading', category: '文档', title: '核对接口契约', detail: '在浏览器里核对 MemoryStoreApi 定义', entities: ['types/memory.ts'] },
  { hour: 15, minute: 10, activity: 'design', category: '设计', title: '画两态悬浮窗', detail: '设计稿里在画收起与展开两种形态', entities: ['悬浮窗'] },
]

function localIso(dayKey: string, hour: number, minute: number): string {
  const d = new Date(`${dayKey}T00:00:00`)
  if (Number.isNaN(d.getTime())) return new Date().toISOString()
  d.setHours(hour, minute, 0, 0)
  return d.toISOString()
}

/** 生成一天的演示帧卡（09:00–15:30，间隔 6 分钟一条，跨活动切换） */
export function buildDemoFrames(dayKeyValue: string): L0Frame[] {
  const frames: L0Frame[] = []
  for (const spec of DEMO_SPECS) {
    // 每个分镜生成 5 帧（间隔 6min），保证块内有多帧、块间有活动切换
    for (let i = 0; i < 5; i++) {
      const minuteTotal = spec.hour * 60 + spec.minute + i * 6
      const ts = localIso(dayKeyValue, Math.floor(minuteTotal / 60), minuteTotal % 60)
      const stamp = ts.replace(/[-:]/g, '').replace(/\.\d+Z$/, '').replace('T', 'T')
      const frame: FrameAnalysis = {
        activity: spec.activity,
        category: spec.category,
        title: spec.title,
        detail: spec.detail,
        entities: [...spec.entities],
        sensitivity: 'none',
        confidence: 0.8,
      }
      frames.push({
        id: `f_${stamp.slice(0, 15).replace(/[-:]/g, '')}${String(i).padStart(2, '0')}`,
        ts,
        kind: i === 0 ? 'change' : 'still',
        hash: `demo${i}`,
        app: '',
        appSource: 'none',
        title: '',
        intervalSec: 60,
        frame,
        model: { name: 'demo', ms: 0, tokens: 0, promptVer: 'frame-v1' },
        state: 'analyzed',
        skipReason: null,
        err: null,
      })
    }
  }
  return frames
}

/**
 * 注入浏览器演示数据（仅 mock 模式生效）：今天 + 昨天各一天帧卡。
 * UI 联调时先调它再 syncNow，就能在时间线/画像里看到成块的演示数据。
 */
export function seedMockDemoFrames(): { today: string; yesterday: string; frames: number } {
  const today = dateKey()
  const yesterday = addDaysToKey(today, -1)
  const frames = [...buildDemoFrames(today), ...buildDemoFrames(yesterday)]
  mockWriteFrames(frames)
  return { today, yesterday, frames: frames.length }
}

/** 清空 mock 存储全部键（仅 dev / 测试用；真机为原生文件，不受影响） */
export function mockClearAll(): void {
  const names: string[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k && k.startsWith(MOCK_PREFIX)) names.push(k)
  }
  for (const k of names) {
    try { localStorage.removeItem(k) } catch { /* ignore */ }
  }
  lastPushedConfig = null
}
