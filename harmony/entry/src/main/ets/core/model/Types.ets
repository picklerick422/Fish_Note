// GENERATED from FishNotePhone/entry/src/main/ets/core/model/Types.ets @ sha256:91f5bf4295a7b63dfb1eb92e95105fbd3d1fa13dae270a79322f9e45746c807b
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 数据模型（同步契约层）
 *
 * 设计要点：
 * 1) 所有可同步实体共享 SyncDoc 头（hlc / fieldHlc / deviceId / updatedAt / deletedAt）。
 * 2) fieldHlc 用「数组」而非 Record：ArkTS 对 Record 字面量与动态键限制较多，数组最稳，
 *    且序列化 / 比较 / 合并都能写成纯函数（可被 Node 直接执行做收敛性验证）。
 * 3) 本文件只放类型与工厂函数，不含 IO、不含 UI，ArkTS 与 TS 双兼容。
 */

/** 实体类型（同步流的 entity 字段取值） */
export const ENTITY_NOTE: string = 'note'
export const ENTITY_NOTEBOOK: string = 'notebook'
export const ENTITY_REPORT: string = 'report'
export const ENTITY_CHAT: string = 'chat'
export const ENTITY_CHAT_THREAD: string = 'chat_thread'
export const ENTITY_MESSAGE: string = 'message'
export const ENTITY_SETTINGS: string = 'settings'

/** 便签种类 */
export const NOTE_KIND_DAILY: string = 'daily'
export const NOTE_KIND_MEMO: string = 'memo'
export const NOTE_KIND_PLAN: string = 'plan'
export const NOTE_KIND_KNOWLEDGE: string = 'knowledge'

/** 报告类型 */
export const REPORT_DAILY: string = 'daily'
export const REPORT_WEEKLY: string = 'weekly'
export const REPORT_MONTHLY: string = 'monthly'

/** op 类型 */
export const OP_UPSERT: string = 'upsert'
export const OP_DELETE: string = 'delete'

/** 对话角色 */
export const ROLE_USER: string = 'user'
export const ROLE_ASSISTANT: string = 'assistant'

/** AI 供应商 */
export const AI_PROVIDER_MOCK: string = 'mock'
export const AI_PROVIDER_OPENAI: string = 'openai'

/** 字段级时钟：记录「某个字段最后一次被谁、在什么逻辑时刻修改」 */
export interface FieldClock {
  field: string
  hlc: string
}

/** 所有可同步实体的公共头 */
export interface SyncDoc {
  id: string
  hlc: string
  fieldHlc: FieldClock[]
  deviceId: string
  /** ISO 时间，仅用于展示与排序，不参与冲突判定 */
  updatedAt: string
  /** 非空 = 墓碑（软删）；空串 = 存活 */
  deletedAt: string
}

/* ───────────────── 计划子系统常量（与 2in1 端 types/index.ts + lib/plan.ts 逐字对齐） ─────────────────
 * 字段名/取值**不可改**：云端 latest.json 与 2in1 端共用同一套 planItems 结构，
 * 改名即等于两端数据互不可读。
 */

/** 计划优先级 */
export const PLAN_PRIORITY_HIGH: string = 'high'
export const PLAN_PRIORITY_MEDIUM: string = 'medium'
export const PLAN_PRIORITY_LOW: string = 'low'
/** 时段 */
export const PLAN_PERIOD_MORNING: string = 'morning'
export const PLAN_PERIOD_AFTERNOON: string = 'afternoon'
export const PLAN_PERIOD_EVENING: string = 'evening'
/** 计划类型 */
export const PLAN_TYPE_GENERAL: string = 'general'
export const PLAN_TYPE_IELTS: string = 'ielts'
/** 单条计划的区间最大跨度（含首尾，14 天） */
export const PLAN_RANGE_MAX_DAYS: number = 14
/** 子计划条数上限 */
export const PLAN_STEPS_MAX: number = 8

/** 计划子步骤：同一件事的执行分解，无日期与时段 */
export interface PlanStep {
  id: string
  text: string
  done: boolean
}

/**
 * 计划清单条目（结构化存放在 Note.planItems，正文里同时以 Markdown 任务列表表达）。
 * 与 2in1 端 `app/src/types/index.ts` 的 PlanItem 逐字段一致：
 * 2in1 的扩展字段是可选的，手机端一律给默认值（'' / 0 / []），读写时再按需省略，
 * 这样两端互读都不会丢字段。
 */
export interface PlanItem {
  /** 稳定 id（AI 产出 pi-N；手工新增 pi-new-*） */
  id: string
  /** 计划内容（保留用户说过的限定条件） */
  text: string
  /** 是否已完成 */
  done: boolean
  /** 排序序号（越小越靠前） */
  order: number
  /** 优先级：high | medium | low */
  priority: string
  /** 备注/补充说明 */
  note: string
  /** 计划类型：general | ielts */
  planType: string
  /** 时段：morning | afternoon | evening；空串 = 未指定 */
  period: string
  /** IELTS 技能分类；空串 = 未指定 */
  category: string
  /** 归属日期 yyyy-MM-dd；空串 = 回退到便签创建日（回退只在计算处发生，不写回） */
  planDate: string
  /** 区间结束日 yyyy-MM-dd；空串 = 单日 */
  planDateEnd: string
  /** 子计划 */
  steps: PlanStep[]
  /** 截止日期（ISO 字符串） */
  dueDate: string
  /** 预估耗时（分钟）；0 = 未指定 */
  durationMinutes: number
  /** 详细说明 */
  description: string
}

/** 便签 / 知识卡片 */
export interface Note extends SyncDoc {
  title: string
  contentMarkdown: string
  notebookId: string
  kind: string
  tags: string[]
  color: string
  pinned: boolean
  aiGenerated: boolean
  createdAt: string
  source: string
  /** 计划清单（kind=plan 的便签使用；其他便签为空数组） */
  planItems: PlanItem[]
}

/** 笔记本（手机端作为顶部筛选 chip） */
export interface Notebook extends SyncDoc {
  name: string
  icon: string
  sort: number
}

/** AI 报告 */
export interface Report extends SyncDoc {
  type: string
  title: string
  contentMarkdown: string
  dateFrom: string
  dateTo: string
  sources: string[]
  createdAt: string
}

/** 回忆书引用来源 */
export interface ChatSource {
  noteId: string
  title: string
  snippet: string
}

/** 回忆书消息 */
export interface ChatMessage {
  id: string
  threadId: string
  role: string
  content: string
  thinking: string[]
  sources: ChatSource[]
  createdAt: string
}

/** 回忆书会话线程 */
export interface ChatThread extends SyncDoc {
  title: string
  createdAt: string
  messageCount: number
}

/** AI 配置（apiKey 永不同步） */
export interface AiSettings {
  provider: string
  baseUrl: string
  apiKey: string
  model: string
  temperature: number
  mockEnabled: boolean
}

/** 同步配置（serverUrl / token 永不同步） */
export interface SyncSettings {
  serverUrl: string
  token: string
  deviceName: string
  autoSync: boolean
  intervalSec: number
  wifiOnly: boolean
}

/** 冲突记录（进入人工裁决） */
export interface ConflictRecord {
  id: string
  entity: string
  entityId: string
  field: string
  localValue: string
  remoteValue: string
  baseValue: string
  localHlc: string
  remoteHlc: string
  createdAt: string
}

/**
 * 自动裁决痕迹（非正文字段真并发 LWW 的留痕，不阻塞用户）。
 * 与 ConflictRecord 的区别：冲突进冲突中心等人工裁决；痕迹只是可追溯记录，
 * 供诊断页/最近列表展示「这里曾经自动选了谁」。
 */
export interface ConflictAudit {
  id: string
  entity: string
  entityId: string
  field: string
  localValue: string
  remoteValue: string
  decidedValue: string
  localHlc: string
  remoteHlc: string
  createdAt: string
}

/** 在线设备（协同感知） */
export interface PeerInfo {
  deviceId: string
  deviceName: string
  editing: string
  lastSeen: string
}

/** 同步状态（UI 只读这个） */
export interface SyncState {
  pending: number
  lastSyncAt: string
  lastError: string
  serverCursor: string
  conflictCount: number
  online: boolean
  syncing: boolean
  deviceId: string
  peers: PeerInfo[]
  /** 系统端云同步（cloudSync.FileSync）的进度/错误提示，一次性文案；'' = 无提示 */
  message: string
}

/** 本地待同步操作日志 */
export interface OplogEntry {
  opId: string
  deviceId: string
  seq: number
  hlc: string
  entity: string
  entityId: string
  opType: string
  payload: string
  createdAt: string
  synced: boolean
}

/** 上传 / 下载的 op 线格式（协议层，见 docs/02-sync-protocol.md） */
export interface SyncOp {
  opId: string
  deviceId: string
  seq: number
  hlc: string
  entity: string
  entityId: string
  opType: string
  payload: string
  createdAt: string
}

/** 便签列表查询参数 */
export interface NoteQuery {
  includeDeleted: boolean
  kind: string
  notebookId: string
  keyword: string
  limit: number
}

/** 统计快照（首页 / 我的页数字卡） */
export interface StatsSnapshot {
  totalNotes: number
  todayNotes: number
  weekNotes: number
  streakDays: number
  reportCount: number
  threadCount: number
}

// ───────────────────────── 工厂函数（保证字段齐全、避免缺省 undefined） ─────────────────────────

export function emptyFieldClocks(): FieldClock[] {
  return []
}

export function blankNote(id: string, nowIso: string): Note {
  const n: Note = {
    id: id,
    hlc: '',
    fieldHlc: emptyFieldClocks(),
    deviceId: '',
    updatedAt: nowIso,
    deletedAt: '',
    title: '',
    contentMarkdown: '',
    notebookId: '',
    kind: NOTE_KIND_MEMO,
    tags: [],
    color: '',
    pinned: false,
    aiGenerated: false,
    createdAt: nowIso,
    source: '',
    planItems: []
  }
  return n
}

export function blankNotebook(id: string, name: string, nowIso: string): Notebook {
  const nb: Notebook = {
    id: id,
    hlc: '',
    fieldHlc: emptyFieldClocks(),
    deviceId: '',
    updatedAt: nowIso,
    deletedAt: '',
    name: name,
    icon: 'folder',
    sort: 0
  }
  return nb
}

export function blankReport(id: string, nowIso: string): Report {
  const r: Report = {
    id: id,
    hlc: '',
    fieldHlc: emptyFieldClocks(),
    deviceId: '',
    updatedAt: nowIso,
    deletedAt: '',
    type: REPORT_DAILY,
    title: '',
    contentMarkdown: '',
    dateFrom: '',
    dateTo: '',
    sources: [],
    createdAt: nowIso
  }
  return r
}

export function blankChatThread(id: string, nowIso: string): ChatThread {
  const t: ChatThread = {
    id: id,
    hlc: '',
    fieldHlc: emptyFieldClocks(),
    deviceId: '',
    updatedAt: nowIso,
    deletedAt: '',
    title: '新的回忆',
    createdAt: nowIso,
    messageCount: 0
  }
  return t
}

export function blankChatMessage(id: string, threadId: string, role: string, content: string, nowIso: string): ChatMessage {
  const m: ChatMessage = {
    id: id,
    threadId: threadId,
    role: role,
    content: content,
    thinking: [],
    sources: [],
    createdAt: nowIso
  }
  return m
}

export function defaultAiSettings(): AiSettings {
  const s: AiSettings = {
    provider: AI_PROVIDER_MOCK,
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    temperature: 0.7,
    mockEnabled: true
  }
  return s
}

export function defaultSyncSettings(): SyncSettings {
  const s: SyncSettings = {
    serverUrl: '',
    token: '',
    deviceName: '',
    autoSync: true,
    intervalSec: 30,
    wifiOnly: false
  }
  return s
}

export function emptySyncState(): SyncState {
  const s: SyncState = {
    pending: 0,
    lastSyncAt: '',
    lastError: '',
    serverCursor: '',
    conflictCount: 0,
    online: true,
    syncing: false,
    deviceId: '',
    peers: [],
    message: ''
  }
  return s
}

export function defaultNoteQuery(): NoteQuery {
  const q: NoteQuery = {
    includeDeleted: false,
    kind: '',
    notebookId: '',
    keyword: '',
    limit: 500
  }
  return q
}
