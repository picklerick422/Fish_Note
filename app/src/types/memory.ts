/**
 * 自动记录 2.0 —— 记忆系统共享类型（Web 与原生契约的唯一真源）
 *
 * 设计文档：docs/aegis/specs/2026-10-27-auto-record-redesign.md
 * 约束：
 * - 本文件只放类型与常量，不放实现；Web 侧与 ArkTS 侧字段名必须逐字一致（契约）。
 * - 12 类分类沿用 app/src/lib/classifier.ts 的 WorkCategory。
 * - 日期时间一律 ISO 字符串；dateKey 一律本地日期键（lib/date.ts 的 dateKey()）。
 */
import type { WorkCategory } from '@/lib/classifier'

/** L0 帧卡类型：变化帧 / 静止帧（每 5min 一张，保证时间线不断裂）/ 边界帧（唤醒、应用切换） */
export type FrameKind = 'change' | 'still' | 'boundary'

/** L0 帧卡状态：已分析 / 待分析（离线或超预算）/ 敏感跳过 / 重试后失败 */
export type FrameState = 'analyzed' | 'pending' | 'skipped' | 'failed'

export type FrameActivity =
  | 'coding'
  | 'writing'
  | 'reading'
  | 'meeting'
  | 'communication'
  | 'design'
  | 'research'
  | 'browsing'
  | 'media'
  | 'idle'
  | 'other'

export type SensitivityTag = 'none' | 'chat' | 'payment' | 'health' | 'private'

/** 帧级模型输出（严格 JSON schema，不符合即丢弃并记 schema_mismatch） */
export interface FrameAnalysis {
  activity: FrameActivity
  category: WorkCategory
  /** ≤16 字：这件事在做什么（不是界面描述） */
  title: string
  /** ≤40 字：屏幕上能看到的产物/对象/进展 */
  detail: string
  /** ≤3 个：项目名、文档名、代码文件名等 */
  entities: string[]
  sensitivity: SensitivityTag
  /** 0–1 */
  confidence: number
}

export interface FrameModelMeta {
  name: string
  ms: number
  tokens: number
  /** prompt 版本，如 frame-v1 */
  promptVer: string
}

/**
 * L0 帧卡。原生写 filesDir/fishmemory/l0/YYYY-MM-DD.jsonl。
 * 红线：app/title 默认为空（原生拿不到前台应用），由模型从截图识别，UI 标「识别」。
 */
export interface L0Frame {
  id: string // f_20261027T104203
  ts: string // 采集时刻（ISO）
  kind: FrameKind
  hash: string // dHash 64bit hex
  app: string
  appSource: 'none' | 'system' | 'model'
  title: string
  intervalSec: number
  /** 相对 fishmemory/ 的路径；still 帧无图 */
  img?: string
  /** 96px JPEG base64 */
  thumb?: string
  frame?: FrameAnalysis
  model?: FrameModelMeta
  state: FrameState
  skipReason?: SensitivityTag | null
  err?: string | null
}

export type EventOutputType = 'doc' | 'code' | 'design' | 'data' | 'message' | 'other'

export interface EventOutput {
  type: EventOutputType
  name: string
}

export type ReviewState = 'unreviewed' | 'edited' | 'approved' | 'rejected'

/** L1 事件块：记忆的基本单位，可编辑/合并/拆分/否决；双时态。 */
export interface EventBlock {
  id: string // e_20261027T1042
  dateKey: string
  startAt: string
  endAt: string
  /** ≤20 字 */
  title: string
  /** ≤80 字，事实陈述 */
  summary: string
  category: WorkCategory
  /** ≤4 */
  tags: string[]
  /** ≤5，「做了什么」 */
  keyActions: string[]
  outputs: EventOutput[]
  frameIds: string[]
  /** 中断该块的其他块 id（≤3） */
  interruptedBy?: string[]
  confidence: number
  review: ReviewState
  editedFields?: string[]
  source: 'auto' | 'manual'
  mergedFrom?: string[]
  /** 双时态：本条从何时起有效 */
  validFrom: string
  /** 被合并/否决的时间 */
  invalidAt?: string
  /**
   * 稳定主题词（≤16 字，名词短语）：段级 AI 在**前序块上下文**下归纳的「这件事叫什么」。
   * 同一件事在不同时间/不同天出现时应刻意复用同一个词——这是 L1.5 工作段合并、
   * 重复投入统计与命名收敛的键。Web 侧扩展字段（原生不消费 L1），旧数据缺省。
   */
  topic?: string
  /** 段级 AI 判断：本块是否延续前一个块在做同一件事（Web 侧扩展，旧数据缺省） */
  continued?: boolean
}

export interface MemoryDistribution {
  category: WorkCategory
  minutes: number
}

export type MemoryGapReason = 'idle' | 'paused' | 'sensitive' | 'no-data'

export interface MemoryGap {
  startAt: string
  endAt: string
  reason: MemoryGapReason
}

export type DayReview = 'pending' | 'confirmed' | 'auto_confirmed'

/**
 * L1.5 工作段（Episode）：把相邻的 L1 事件块按「时间相邻 + 语义同源」合并出的「一件事」。
 *
 * 为什么需要这一层：
 * - L1 块是「一次屏幕变化」的粒度（1–15 分钟）。用户在同一件事里在编辑器 / 终端 / AI 对话之间来回切换，
 *   L1 就会被切得很碎（10/28 实测：152 条记录 → 27 块，其中大量 1–2 分钟的碎块）；
 * - 日报、检索、画像真正需要的是「这件事做了多久、分几轮、接着昨天的哪件事」，
 *   而不是「第 37 秒看了一眼设置」。
 *
 * 因此 Episode 是**派生数据**（`lib/memory/episodes.ts` 由 blocks 纯函数合并，不单独落盘）：
 * 日报时间线、重复投入、专注/切换口径、跨天接续都以它为单位，L1 块降级为可下钻的「证据层」。
 */
export interface Episode {
  /** 稳定 id：`ep_YYYYMMDDTHHmm`（由起始时间派生，同一批块重算恒定） */
  id: string
  dateKey: string
  startAt: string
  endAt: string
  /** 成员块时长之和（分钟） */
  minutes: number
  /** 起始→结束的时间跨度（分钟，含块间空隙） */
  spanMinutes: number
  /** ≤20 字：代表标题（取信息量最大的成员块） */
  title: string
  /** ≤80 字：代表摘要（取信息量最大的成员块） */
  summary: string
  /** 主分类 = 成员块里累计时长最长的分类 */
  category: WorkCategory
  /** 出现过的全部分类（按首次出现排序） */
  categories: WorkCategory[]
  /** ≤16 字：稳定主题词（同一件事的命名收敛键，跨天复用） */
  topic: string
  blockIds: string[]
  /** 成员块数 */
  count: number
  /** 跨天接续：同一主题在更早一天出现过（「接着昨天那件事」） */
  continuedFrom?: { dateKey: string; episodeId: string; title: string }
  /** 0–1 */
  confidence: number
}

/** L2 日记忆：日终确认后写库；未确认不参与检索、不被次日引用、不进画像。 */
export interface DayMemory {
  dateKey: string
  /** ≤80 字，事实性概述 */
  overview: string
  /** ≤5，值得记住的具体产出/事件 */
  highlights: string[]
  /** 已确认的 L1 块 id */
  blockIds: string[]
  distribution: MemoryDistribution[]
  /** 最长连续不中断工作时长（分钟） */
  focusMinutes: number
  /** 任务切换次数 */
  switches: number
  gaps: MemoryGap[]
  review: DayReview
  confirmedAt?: string
  confirmMode?: 'user' | 'bulk' | 'auto_n'
  /** AI 生成的概述/亮点版本号 */
  aiModel?: string
  promptVer?: string
  /** 重新生成时指向新版本 */
  supersededBy?: string
  /** 当日工作段 id（L1.5 派生，仅用于回溯/统计；未确认时也可写） */
  episodeIds?: string[]
  /**
   * AI 智能整理结果（Web 扩展字段）。
   * 语义约束：不参与日确认门、不进检索与画像，仅用于时间线渲染与日报工作段口径；
   * 未确认的草稿天也可携带（分析与日确认解耦，用户先看整理结果再决定确认）。
   */
  aiMerge?: AiMergeDayResult
}

export type ProfileFactKind = 'thread' | 'rhythm' | 'preference'

/** 画像事实：只存「带时间戳的可验证事实」，禁止形容词判断。 */
export interface ProfileFact {
  id: string
  kind: ProfileFactKind
  text: string
  /** 至少 2 条证据 */
  evidence: { dayKey: string; blockId?: string }[]
  confidence: number
  validFrom: string
  invalidAt?: string
}

export interface ProjectThread {
  id: string
  name: string
  aliases: string[]
  firstSeen: string
  lastSeen: string
  status: 'active' | 'paused' | 'done'
  /** 最近 3 条进展（引用块 id） */
  progress: string[]
  evidenceBlockIds: string[]
}

/**
 * 项目线的人工覆盖（用户编辑）。
 *
 * 为什么单独一层：threads 是**派生**的（每次重算画像都会重新聚类并整体覆盖），
 * 用户的改名/合并/置顶/备注若直接写进 threads 会在下次「重算画像」时被冲掉。
 * 所以人工编辑挂在这里，渲染时由 `lib/memory/threads.ts` 套一层。
 */
export interface ThreadOverride {
  /** 改名（空 = 沿用派生名） */
  name?: string
  /** 别名列表（用户增删后的完整列表；空数组 = 清空别名） */
  aliases?: string[]
  status?: ProjectThread['status']
  /** 置顶：画像网格里排在最前 */
  pinned?: boolean
  /** 隐藏：画像网格里不展示（「已隐藏」入口可恢复），数据不删 */
  hidden?: boolean
  /** 并入目标项目线 id（单向：源 → 目标；撤销 = 删掉本字段） */
  mergedInto?: string
  /** 反向表：本线吸收了哪些源线 id（撤销合并时按它找回来） */
  mergedFrom?: string[]
  /** 从证据里剔除的块 id（错归修正） */
  excludedBlockIds?: string[]
  /** 项目备注（Markdown，用户手写 + AI 总结可插入） */
  note?: string
}

export type ThreadOverrides = Record<string, ThreadOverride>

export interface RhythmBaseline {
  window: 'week' | 'month'
  /** 24 项，每小时累计分钟数 */
  activeHours: { hour: number; minutes: number }[]
  focusMedianMinutes: number
  switchRatePerHour: number
  meetingRatio: number
  communicationRatio: number
  streakDays: number
  generatedAt: string
}

export interface ProfileDiff {
  added: ProfileFact[]
  invalidated: string[]
  generatedAt: string
}

export interface MemoryProfile {
  version: number
  /** 项目线派生规则版本；缺省/低于 lib/memory/threads.ts 的 THREAD_SCHEMA 时前端本地重算（不调 AI） */
  threadSchema?: number
  threads: ProjectThread[]
  /** 用户对项目线的人工编辑（改名/别名/合并/置顶/隐藏/备注），重算画像时原样保留 */
  threadOverrides?: ThreadOverrides
  rhythm: RhythmBaseline
  facts: ProfileFact[]
  pendingDiff?: ProfileDiff
}

/** 记忆设置（Web 持久化 sg-memory-settings） */
export interface MemorySettings {
  enabled: boolean
  /** 采集间隔（秒）：30 / 60 / 120 */
  intervalSec: number
  /** 静止帧间隔（秒），保证时间线不断裂 */
  stillEverySec: number
  /** 连续静止自动降频 */
  adaptive: boolean
  /** 变化检测汉明距离阈值（0–64，越小越敏感） */
  hashThreshold: number
  /** 时段限制（默认关） */
  schedule?: { enabled: boolean; start: string; end: string } | null
  /** 敏感跳过（默认开） */
  skipSensitive: boolean
  /** 每日模型调用预算 */
  dailyCalls: number
  dailyTokens: number
  /** 帧级 / 段级模型名（空 = 沿用 ai.model） */
  frameModel?: string
  segmentModel?: string
  /** 日记忆确认提醒时间 HH:mm */
  confirmAt: string
  /** 连续 N 天未确认降级为积压记忆 */
  autoConfirmAfterDays: number
  /** 原图保留：仅当天 */
  keepFramesDays: number
  /** 在时间线打开/定稿前自动跑一次 AI 智能整理（默认开） */
  aiMergeAuto?: boolean
  /** 智能整理的每日调用上限（与捕获预算分开记账；0 = 不限） */
  aiMergeDailyCalls?: number
  /** 后台自动整理的间隔（分钟，默认 60；仅在有新记录时才会真正重跑） */
  aiMergeIntervalMin?: number
}

export const DEFAULT_MEMORY_SETTINGS: MemorySettings = {
  enabled: false,
  intervalSec: 60,
  stillEverySec: 300,
  adaptive: true,
  hashThreshold: 6,
  schedule: null,
  skipSensitive: true,
  dailyCalls: 600,
  dailyTokens: 1_200_000,
  confirmAt: '21:30',
  autoConfirmAfterDays: 3,
  keepFramesDays: 1,
  aiMergeAuto: true,
  aiMergeDailyCalls: 24,
  aiMergeIntervalMin: 60,
}

/** 原生侧配置（Web 下发，含 prompt/schema/模型参数；原生不硬编码 prompt） */
export interface MemoryConfig {
  /** 内容 hash；原生比对后原子替换 */
  version: string
  enabled: boolean
  intervalSec: number
  stillEverySec: number
  adaptive: boolean
  hashThreshold: number
  ai: {
    baseURL: string
    apiKey: string
    model: string
    temperature: number
    maxTokens: number
    prompts: { frame: string; segment: string }
    schema: { frame: FrameJsonSchema; segment: FrameJsonSchema }
    /**
     * 额外请求头（JSON 字符串）。Web 侧按 buildAIHeaders 生成，原生原样带上：
     * opencode 网关要求稳定的 x-opencode-session，缺失会 400 MissingSessionID（见 AGENTS.md）。
     */
    headers?: string
  }
  budget: { dailyCalls: number; dailyTokens: number }
  privacy: { sensitiveDefault: boolean; keywords: string[] }
  /** 时段限制（enabled=false 或省略 = 全天采集）；原生按本地时间判断，跨零点区间要支持 */
  schedule?: { enabled: boolean; start: string; end: string } | null
  /** 原图保留天数（默认 1 = 仅当天；日志/帧卡文本另按 L0 保留期清理） */
  keepFramesDays: number
  /** 暂停到某时刻 */
  pauseUntil?: string
}

/** 极简 JSON schema 描述（原生只需用它做字段存在性/枚举校验） */
export interface FrameJsonSchema {
  type: 'object'
  required: string[]
  properties: Record<string, { type: string; enum?: string[]; maxLength?: number }>
}

/** 原生统计（设置页诊断区） */
export interface MemoryNativeStats {
  running: boolean
  taskMode: 'keeping' | 'dataTransfer' | 'none'
  framesToday: number
  analyzedToday: number
  callsToday: number
  tokensToday: number
  pendingFrames: number
  queueBytes: number
  cursor: string
  lastErr: string | null
  lastErrAt: string | null
  capsuleRect: string
  version: string
  storageBytes: number
  // ---- 保活诊断（原生 memoryStats 新版下发；旧构建缺省） ----
  continuousRunning?: boolean
  continuousMode?: string
  cancelReason?: string
  cancelAt?: number
  suspendState?: boolean
  suspendReason?: string
  suspendAt?: number
  continuousRetryCount?: number
  continuousRetryAt?: number
  userStopped?: boolean
  transientTaskActive?: boolean
  transientQuotaMs?: number
  capsuleShowFailCount?: number
  screenOffSkips?: number
  /** 悬浮窗当前是否可见（原生 memoryStats 下发） */
  capsuleVisible?: boolean
}

export interface MemoryStats extends MemoryNativeStats {
  blocksToday: number
  unreviewedToday: number
  backlogDays: number
}

/** 同步结果 */
export interface MemorySyncResult {
  framesPulled: number
  blocksBuilt: number
  daysUpdated: string[]
  errors: string[]
}

/**
 * useMemoryStore 的对外契约（web-memory 实现、web-ui 消费，不得改名）。
 * 所有写操作先落 filesDir（经 shellMemory 桥），再更新内存态；失败时状态回滚并抛错。
 */
export interface MemoryStoreApi {
  /** 当前有效版本事件块（invalidAt 的不进这里） */
  blocks: Record<string, EventBlock>
  days: Record<string, DayMemory>
  profile: MemoryProfile | null
  settings: MemorySettings
  stats: MemoryStats | null
  syncing: boolean
  lastSyncAt: string | null
  /** 今天未审事件块数（胶囊/日报角标用） */
  pendingCount: number
  syncNow(opts?: { force?: boolean }): Promise<MemorySyncResult>
  updateBlock(id: string, patch: Partial<EventBlock>): Promise<void>
  mergeBlocks(ids: string[], title?: string): Promise<string | null>
  splitBlock(id: string, at: string): Promise<void>
  rejectBlock(id: string, reason?: string): Promise<void>
  approveBlock(id: string): Promise<void>
  confirmDay(dateKey: string, mode?: 'user' | 'bulk'): Promise<void>
  unconfirmDay(dateKey: string): Promise<void>
  discardDay(dateKey: string): Promise<void>
  regenerateDay(dateKey: string): Promise<void>
  acceptProfileDiff(ids: string[]): void
  rejectProfileDiff(ids: string[]): void
  /** 改项目线的人工覆盖（patch = null 时清空该线的全部覆盖，恢复自动派生） */
  patchThreadOverride(id: string, patch: Partial<ThreadOverride> | null): Promise<void>
  /** 把 sourceId 线并入 targetId 线（可撤销） */
  mergeThreads(sourceId: string, targetId: string): Promise<void>
  /** 撤销 sourceId → targetId 的合并 */
  unmergeThreads(sourceId: string, targetId: string): Promise<void>
  /** 旧画像快照（threadSchema 落后）时本地重算项目线，不改 facts、不调 AI */
  ensureThreadSchema(): Promise<void>
  updateSettings(patch: Partial<MemorySettings>): Promise<void>
  clearMemory(range: 'today' | '7d' | 'all'): Promise<void>
  refreshStats(): Promise<void>
  /** 引擎自愈：重下发配置（内容不变则原生不重启）、刷新统计，返回引擎是否在跑 */
  ensureEngine(): Promise<boolean>
  /* ---- AI 智能整理（v1：手动触发 + 打开当天时可选自动） ---- */
  /** 跑一次当天 AI 智能整理；写入 days[dateKey].aiMerge（失败/跳过返回 null，不写库） */
  runAiMerge(dateKey: string, opts?: { silent?: boolean }): Promise<AiMergeDayResult | null>
  /** 应用整理结果：acceptedOpIds 里勾选的 op；融合项真正合并块（可撤销）；返回合并出的块数 */
  applyAiMerge(dateKey: string, acceptedOpIds: string[], opts?: { silent?: boolean }): Promise<number>
  /** 拒绝单条 op（关系类默认生效，拒绝即移除并计入判例） */
  rejectAiMergeOp(dateKey: string, opId: string): Promise<void>
  /** 撤销最近一次应用（还原块双时态 + 回退整理结果） */
  undoAiMerge(dateKey: string): Promise<boolean>
}

/* ============================== AI 智能整理（Web 扩展，原生不消费） ============================== */

/** 关联类型：同一件事 / 跨天接续 / 并行多条线 / 被打断 */
export type AiMergeRelationType = 'same-line' | 'continued' | 'parallel' | 'interrupted'

/** 整理操作类型：融合（动物理块）/ 拆段 / 关联 / 改名 */
export type AiMergeOpKind = 'fuse' | 'split' | 'relate' | 'rename'

/** 工作段结果状态：新鲜 / 过期（成员块变过，需重整理） */
export type AiMergeStatus = 'fresh' | 'stale'

/** 融合五条件（全部满足才允许物理融合，否则降级为关联） */
export interface AiMergeFuseConditions {
  sameDay: boolean
  /** 两段之间最大空隙（分钟） */
  gapMinutes: number
  noBlocksInGap: boolean
  sameTask: boolean
  noParallel: boolean
}

interface AiMergeOpBase {
  /** 批次内唯一，如 op1 */
  id: string
  /** 人话依据（引用块 id / 标题片段），可审计 */
  reason: string
  confidence: number
}

export type AiMergeOp =
  | (AiMergeOpBase & {
      op: 'fuse'
      /** 被融合的段 id（本地 ep_id 或 AI 段 id） */
      segments: string[]
      newSegmentId: string
      title: string
      topic: string
      conditions: AiMergeFuseConditions
    })
  | (AiMergeOpBase & {
      op: 'split'
      /** 被拆的段 id */
      from: string
      /** 从段中拆出的块 */
      blockIds: string[]
      newSegmentId: string
      title: string
      topic: string
      /** 展示用摘要（同一段被切成多段时聚合为一条操作） */
      summary?: string
    })
  | (AiMergeOpBase & {
      op: 'relate'
      /** 引用：段 id 或块 id */
      a: string
      b: string
      aKind: 'segment' | 'block'
      bKind: 'segment' | 'block'
      relation: AiMergeRelationType
      switches?: number
      evidence?: string[]
    })
  | (AiMergeOpBase & {
      op: 'rename'
      segment: string
      title?: string
      topic?: string
    })

/** 段上挂的关联引用（双向各存一份，便于渲染徽标） */
export interface AiRelationRef {
  relationId: string
  type: AiMergeRelationType
  /** 对方段 id（同一天） */
  otherSegmentId?: string
  /** 对方跨天段 id / 块 id */
  otherDateKey?: string
  otherBlockId?: string
  /** 并行交替次数 */
  switches?: number
}

/** 一条关联（不改块、不改段归属） */
export interface AiRelation {
  id: string
  a: { segmentId: string; dateKey: string }
  b: { segmentId: string; dateKey: string; blockId?: string }
  type: AiMergeRelationType
  switches?: number
  reason: string
  confidence: number
  createdAt: string
}

export interface AiFocusChain {
  id: string
  title: string
  topic?: string
  blockIds: string[]
  kind: 'main' | 'side'
  /** 「上午推进主任务，午后被打断后回到主线」 */
  summary?: string
}

/** 一个工作段（AI 整理后的呈现口径） */
export interface AiWorkSegment {
  id: string
  /** ≤20 字 */
  title: string
  /** ≤16 字，命名收敛键 */
  topic: string
  blockIds: string[]
  startAt: string
  endAt: string
  /** 成员块时长之和（不虚增） */
  minutes: number
  /** 首尾跨度（含空隙） */
  spanMinutes: number
  category: WorkCategory
  relations: AiRelationRef[]
  confidence: number
  /** 依据（引用块 id / 标题片段） */
  basis: string[]
  /** 由哪些 op 产出（撤销/埋点用） */
  opIds: string[]
  /** 来源：本地派生 / AI 判定 / 融合产出 */
  source: 'local' | 'ai' | 'merged'
}

/** 应用记录（撤销用的差异，仅保留最近一次） */
export interface AiMergeApplied {
  at: string
  batchId: string
  opIds: string[]
  createdBlockIds: string[]
  invalidatedBlockIds: string[]
  /** 撤销所需：被改动/失效块的旧版本 + 新建块 id */
  undo: { restore: EventBlock[]; created: string[] }
}

/** 某天完整的整理结果（挂在 DayMemory.aiMerge） */
export interface AiMergeDayResult {
  dateKey: string
  promptVer: string
  model: string
  analyzedAt: string
  batchId: string
  scope: { blockIds: string[]; blockHashes: Record<string, string>; range: 'day' }
  /** AI 输入的基线段（本地工作段快照，对照用） */
  baseSegments: AiWorkSegment[]
  /** 应用后的最终工作段（未应用 = 基线副本） */
  segments: AiWorkSegment[]
  ops: AiMergeOp[]
  /** 关联默认生效（可逐条拒绝） */
  relations: AiRelation[]
  focusChains: AiFocusChain[]
  analysis: {
    overview: string
    narrative?: string
    warnings: string[]
    parallelGroups: string[][]
  }
  /** 0–1 */
  confidence: number
  status: AiMergeStatus
  staleReason?: 'blocks-changed' | 'manual-edit' | 'day-reset'
  acceptedOps: AiMergeOp[]
  rejectedOps?: AiMergeOp[]
  applied?: AiMergeApplied
}
