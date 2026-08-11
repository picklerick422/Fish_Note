/**
 * FishNote — 全局类型定义
 * 所有日期时间统一使用 ISO 字符串（new Date().toISOString()），便于 localStorage 持久化。
 */

/** 便签类型：日报 / 周报 / 月报 / 随手记 / 计划 / 知识卡片 */
export type NoteKind = 'daily' | 'weekly' | 'monthly' | 'memo' | 'plan' | 'knowledge'

export interface Note {
  id: string
  title: string
  /** Markdown 源文 */
  contentMarkdown: string
  notebookId: string
  kind: NoteKind
  tags: string[]
  /** 卡片强调色（可选，hex 或 token，如 '#F59E0B'） */
  color?: string
  pinned: boolean
  createdAt: string
  updatedAt: string
  /** 软删除时间；null 表示未删除（回收站） */
  deletedAt: string | null
  /** 是否由 AI 生成/整理 */
  aiGenerated: boolean
  /** 计划条目列表（仅 kind='plan' 时使用） */
  planItems?: PlanItem[]
  /** 知识分类（仅 kind='knowledge' 使用；undefined 归「未分类」） */
  category?: string
  /** 知识卡片来源元数据（仅 kind='knowledge' 使用） */
  source?: KnowledgeSource
  /**
   * 双向关联出链（卡片 ⇄ 便签/卡片 知识网络）。
   * 只存出链（A→B、A→C），反向关联（B→A）由渲染时查询得出，天然双向一致。
   * 关联目标必须存在且未删除；kind='plan' 与回收站中的对象不可被关联。
   */
  relatedIds?: string[]
}

export interface Notebook {
  id: string
  name: string
  /** lucide 图标名（如 'BookOpen'），由渲染层映射 */
  icon: string
  count: number
}

/* ===== 个人知识库（知识卡片） ===== */

/** 知识卡片来源类型：手动 / 便签转卡 / 回忆书答案收藏 / 本地文件导入 */
export type KnowledgeSourceType = 'manual' | 'note' | 'chat' | 'file'

/** 知识卡片来源元数据（便于溯源与跳转） */
export interface KnowledgeSource {
  type: KnowledgeSourceType
  /** 来源便签 id / 回忆书消息 id */
  refId?: string
  /** 来源文件名（type='file' 时使用） */
  fileName?: string
  /** 源文件 mime 类型 */
  mimeType?: string
  /** 源文件大小（字节） */
  fileSize?: number
  /** 源文件所在文件夹的真实 URI（壳内可跳转打开；浏览器无此能力）——嵌套目录时为文件真实父目录 URI */
  sourcePath?: string
  /** 文件夹导入时顶层目录 URI（「导入文件夹」分组键；与 sourcePath 不同，后者定位到文件真实位置） */
  folderUri?: string
  /** 源文件真实 URI（壳内「打开源文件」跳转用；浏览器无此能力） */
  fileUri?: string
  /** 源文件夹名（文件夹导入时使用；重命名文件夹分类仅改此展示名） */
  folderName?: string
  /** 文件夹导入时间（ISO；同批次共享，用于「xx 导入」副行） */
  folderImportedAt?: string
  /** AI 提炼级别（沉淀/导入/重新提炼时记录，用于展示与再次提炼） */
  aiLevel?: KnowledgeLevel
  /** 提炼源文本（原始素材前 4000 字；重新提炼时复用，不随卡片正文变化） */
  draftRaw?: string
}

/** 知识卡片提炼级别：精简 → 标准 → 深入 → 专家（由简入深） */
export type KnowledgeLevel = 'concise' | 'standard' | 'deep' | 'expert'

/** 提炼级别配置：各级别产出规模（摘要字数上限 / 要点条数 / 关键词个数）与是否生成「深入分析」「拓展延伸」 */
export const KNOWLEDGE_LEVELS: Array<{
  value: KnowledgeLevel
  label: string
  summaryMax: number
  pointsMin: number
  pointsMax: number
  keywordMin: number
  keywordMax: number
  hasAnalysis: boolean
  hasExpand: boolean
}> = [
  { value: 'concise', label: '精简', summaryMax: 50, pointsMin: 1, pointsMax: 3, keywordMin: 2, keywordMax: 5, hasAnalysis: false, hasExpand: false },
  { value: 'standard', label: '标准', summaryMax: 100, pointsMin: 2, pointsMax: 4, keywordMin: 3, keywordMax: 6, hasAnalysis: false, hasExpand: false },
  { value: 'deep', label: '深入', summaryMax: 300, pointsMin: 3, pointsMax: 5, keywordMin: 4, keywordMax: 7, hasAnalysis: true, hasExpand: false },
  { value: 'expert', label: '专家', summaryMax: 500, pointsMin: 4, pointsMax: 6, keywordMin: 5, keywordMax: 8, hasAnalysis: true, hasExpand: true },
]

/** 默认提炼级别 */
export const DEFAULT_KNOWLEDGE_LEVEL: KnowledgeLevel = 'standard'

/** 知识卡片 AI 提炼草稿（沉淀/导入时预填，用户确认可改） */
export interface KnowledgeDraft {
  title: string
  /** 摘要（字数上限随提炼级别：精简 50 / 标准 100 / 深入 300 / 专家 500） */
  summary: string
  /** 核心要点（条数随级别：1-3 / 2-4 / 3-5 / 4-6；文件导入等不保留原文时作为卡片正文主体） */
  points: string[]
  /** 关键词（映射为 tags，个数随级别：2-5 / 3-6 / 4-7 / 5-8） */
  keywords: string[]
  /** 建议分类（可留空） */
  category: string
  /** 深入级别以上：对素材本身的深入分析（Markdown 段落，渲染为「## 深入分析」） */
  analysis?: string
  /** 专家级别：拓展到相关概念/应用场景/延伸阅读（Markdown 段落，渲染为「## 拓展延伸」） */
  expand?: string
}

export type ReportType = 'daily' | 'weekly' | 'monthly'

export interface Report {
  id: string
  type: ReportType
  title: string
  contentMarkdown: string
  /** 报告覆盖的日期范围（ISO 日期，yyyy-MM-dd） */
  dateRange: { start: string; end: string }
  createdAt: string
  /** 来源便签 id 列表（引用溯源） */
  sources: string[]
}

/** AI 深度思考的单个步骤（回忆书 ThinkingAccordion） */
export interface ThinkingStep {
  id: string
  /** 步骤标题，如「检索相关便签」 */
  label: string
  /** 步骤描述/结果摘要 */
  detail?: string
  durationMs: number
}

/** AI 回答引用的来源（回忆书溯源） */
export interface NoteSource {
  noteId: string
  title: string
  excerpt: string
}

export interface ChatMessage {
  id: string
  role: 'user' | 'assistant'
  content: string
  thinkingSteps?: ThinkingStep[]
  sources?: NoteSource[]
  timestamp: number
}

export interface AISettings {
  /** 'mock' = 内置模拟引擎（离线可演示）；'openai' = OpenAI 兼容 API */
  provider: 'mock' | 'openai'
  baseURL: string
  apiKey: string
  model: string
  temperature: number
  /** 模拟引擎开关（关闭且未配置 API 时，AI 功能降级） */
  mockEnabled: boolean
}

export interface TokenUsage {
  prompt: number
  completion: number
  total: number
}

export interface Achievement {
  id: string
  title: string
  description: string
  /** lucide 图标名 */
  icon: string
  unlockedAt: string | null
}

/** 统计页总览数据（由 store 派生） */
export interface StatsData {
  totalNotes: number
  totalWords: number
  inspiration: number
  inspirationWeek: number
  streakDays: number
  longestStreak: number
  level: number
  xp: number
  xpForNext: number
  /** 日期(yyyy-MM-dd) -> 记录条数（热力图） */
  activity: Record<string, number>
  tokenUsage: TokenUsage
}

/** 首页今日摘要（从当日日报便签解析） */
export interface DailyDigest {
  done: string[]
  issues: string[]
  plans: string[]
}

export type Theme = 'light' | 'dark'

/** 计划场景 */
export type PlanScenario = 'work' | 'study' | 'life'

/** 计划时间范围 */
export type PlanTimeRange = 'today' | 'week' | 'month'

/** 计划条目优先级 */
export type PlanPriority = 'high' | 'medium' | 'low'

/** 计划时段（仅今日计划使用，week/month 不填） */
export type PlanPeriod = 'morning' | 'afternoon' | 'evening'

/** 计划类型（统一模型） */
export type PlanType = 'general' | 'ielts'

/** IELTS 计划技能分类 */
export type IELTSPlanCategory = 'listening' | 'reading' | 'writing' | 'speaking' | 'vocabulary' | 'general'

/** 单条计划项 */
export interface PlanItem {
  id: string
  /** 计划内容 */
  text: string
  /** 是否已完成 */
  done: boolean
  /** 排序序号（越小越靠前） */
  order: number
  /** 优先级 */
  priority: PlanPriority
  /** 备注/补充说明 */
  note: string

  // ── 统一扩展字段（全部可选，向后兼容）──
  /** 计划类型，'general' 为日常计划，'ielts' 为学习计划 */
  planType?: PlanType
  /** 时段（今日计划按此分组展示；week/month 留空） */
  period?: PlanPeriod
  /** IELTS 技能分类 */
  category?: IELTSPlanCategory
  /** 截止日期（ISO 字符串） */
  dueDate?: string
  /** 预估耗时（分钟） */
  durationMinutes?: number
  /** 详细说明 */
  description?: string
}

/** 日报生成风格 */
export type DailyStyle = 'concise' | 'detailed'

/** 日报 AI 生成记录 */
export interface DailyRecord {
  id: string
  /** 用户输入 */
  input: string
  /** AI 生成输出 */
  output: string
  /** 生成风格 */
  style?: DailyStyle
  /** 是否已被用户保存 */
  saved: boolean
  createdAt: string
}

/* ===== IELTS 写作批改 ===== */

/** IELTS 写作四维度评分（0-9） */
export interface WritingScore {
  tr: number   // Task Response
  cc: number   // Coherence & Cohesion
  lr: number   // Lexical Resource
  gra: number  // Grammatical Range & Accuracy
  total: number
}

/** 逐句批改建议 */
export interface WritingSuggestion {
  /** 原文句子 */
  original: string
  /** 修改建议 */
  suggestion: string
  /** 问题说明 */
  explanation: string
  /** 问题类别 */
  category: 'tr' | 'cc' | 'lr' | 'gra'
  /** 严重程度 */
  severity: 'minor' | 'major' | 'critical'
}

/** 写作批改记录 */
export interface WritingEssay {
  id: string
  title: string
  topic: string
  content: string
  score: WritingScore
  suggestions: WritingSuggestion[]
  correctedContent: string
  generalFeedback: string
  /** AI 中文一句话概要（≤30 字，历史列表展示用）；旧记录无此字段时回退显示 title */
  summary?: string
  createdAt: string
}

/* ===== 词汇闪卡 ===== */

export type VocabDifficulty = 'easy' | 'medium' | 'hard'

export interface VocabItem {
  id: string
  word: string
  phonetic: string
  meaning: string
  exampleSentence: string
  tag: string
  starred: boolean
  /** 掌握度 0-5 */
  mastery: number
  nextReview: string
  difficulty: VocabDifficulty
  sourceText?: string
  createdAt: string
  /** 累计复习次数（旧数据缺失时按 0 处理） */
  reviewCount?: number
  /** 上次复习时间 */
  lastReviewedAt?: string
}

/** 进行中的复习会话快照（仅内存态，不持久化；24h 过期） */
export interface ReviewSession {
  /** 复习队列单词 id（按序，答错的词回炉追加在尾部） */
  queueIds: string[]
  /** 已回炉过的单词 id——回炉只允许一次，避免死循环 */
  retriedIds: string[]
  /** 当前判定位置 */
  idx: number
  /** 首次判定统计（回炉重练不计入） */
  correct: number
  wrong: number
  /** 会话开始时间，24h 过期清除用 */
  startedAt: string
}

/* ===== 番茄钟 ===== */

export interface PomodoroSession {
  id: string
  taskName: string
  targetMinutes: number
  elapsedSeconds: number
  status: 'idle' | 'running' | 'paused' | 'completed' | 'cancelled'
  startedAt: string | null
  completedAt: string | null
  planItemId?: string
  createdAt: string
}

/* ===== IELTS 学习计划 ===== */

export interface StudyPlanGroup {
  id: string
  title: string
  description: string
  items: PlanItem[]
  createdAt: string
}

/* ===== AI 交互记录 ===== */

export type InteractionCategory =
  | 'daily_report'
  | 'memo'
  | 'plan'
  | 'report'
  | 'knowledge'
  | 'ielts_write'
  | 'ielts_vocab'
  | 'ielts_plan'
  | 'ielts_chat'
  | 'memory_chat'
  | 'summary'
  | 'other'

export interface InteractionRecord {
  id: string
  category: InteractionCategory
  input: string
  output: string
  metadata?: Record<string, unknown>
  saved: boolean
  createdAt: string
}

/* ===== AI Provider 扩展输入/输出类型 ===== */

export interface CorrectWritingInput {
  topic: string
  content: string
}

export interface CorrectWritingResult {
  score: WritingScore
  suggestions: WritingSuggestion[]
  correctedContent: string
  generalFeedback: string
  /** AI 中文一句话概要（≤30 字），批改同一次调用顺带生成，供历史列表展示 */
  summary: string
}

/* ===== IELTS 写作：随机出题 + 范文 ===== */

/** IELTS 写作题型：Task 1 图表描述 / Task 2 议论文 */
export type WritingTopicType = 'task1' | 'task2'

/** 一道写作题目（随机出题结果；历史记录为其 + createdAt） */
export interface WritingTopic {
  type: WritingTopicType
  /** 一句话标题（历史列表展示用，≤ 30 字） */
  title: string
  /** 完整题目：Task 2 为题干，Task 1 为图表场景文字描述 */
  description: string
}

/** 写作出题历史记录（最新在前） */
export type WritingTopicRecord = WritingTopic & { createdAt: string }

export interface GenerateWritingTopicInput {
  type: WritingTopicType
  /** 已出过的题目（「标题\n完整题目」全文），出题时需避开 */
  exclude: string[]
}

export interface GenerateModelAnswerInput {
  type: WritingTopicType
  /** 完整题目（用户输入或随机出题填入） */
  topic: string
}

export interface GenerateVocabInput {
  text: string
  difficulty: VocabDifficulty
  count?: number
  excludeWords?: string[]
}

export interface GenerateStudyPlanInput {
  currentScore: number
  targetScore: number
  examDate: string
  weeklyHours: number
}
