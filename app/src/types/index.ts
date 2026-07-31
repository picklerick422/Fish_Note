/**
 * FishNote — 全局类型定义
 * 所有日期时间统一使用 ISO 字符串（new Date().toISOString()），便于 localStorage 持久化。
 */

/** 便签类型：日报 / 周报 / 月报 / 随手记 / 计划 */
export type NoteKind = 'daily' | 'weekly' | 'monthly' | 'memo' | 'plan'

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
}

export interface Notebook {
  id: string
  name: string
  /** lucide 图标名（如 'BookOpen'），由渲染层映射 */
  icon: string
  count: number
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
