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
  /** 自动分类（12 类，增量兼容；缺失时实时推断） */
  autoCategory?: string
  /** 自动分类置信度 0.5–0.95 */
  autoConfidence?: number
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
  /** 自动记录日报状态：draft=每 10 分钟刷新的草稿；final=截稿后固定的最终版（历史数据无此字段） */
  status?: 'draft' | 'final'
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

/**
 * 子计划（步骤）：一条计划内部的执行分解。
 * 只服务父条目，自身没有日期/时段/优先级；完成状态由首页/便签编辑器各自勾选。
 */
export interface PlanStep {
  id: string
  /** 步骤内容 */
  text: string
  /** 是否已完成 */
  done: boolean
}

/** 计划条目优先级 */
export type PlanPriority = 'high' | 'medium' | 'low'

/** 计划时段（计划条目可选，按上午/下午/晚上展示） */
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
  /** 时段（计划卡片按此显示时段标签） */
  period?: PlanPeriod
  /** IELTS 技能分类 */
  category?: IELTSPlanCategory
  /**
   * 归属日期（yyyy-MM-dd 本地日期键）：这条计划属于哪一天，首页按日期汇总就靠它。
   * 历史数据没有该字段时回退到所属便签 createdAt 的日期（见 lib/plan.ts 的 planItemDate），
   * 因此**不要**在读取路径上把它写成便签创建日——回退只在计算时发生。
   */
  planDate?: string
  /**
   * 区间结束日（yyyy-MM-dd 本地日期键，可选）：与 planDate 组成跨天区间，缺省 = 单日。
   * 首页按「日期是否落在 [planDate, planDateEnd] 内」汇总，逾期按结束日判定。
   */
  planDateEnd?: string
  /** 子计划/步骤（可选）：同一件事的执行分解，无日期与时段 */
  steps?: PlanStep[]
  /** 截止日期（ISO 字符串；IELTS 计划用它排「今日任务」组） */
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
  /** 原文的中文翻译（润色卡双语对照：首次开启时懒生成并持久化，之后秒开） */
  translation?: string
  /** 润色版的中文翻译（同上） */
  correctedTranslation?: string
  createdAt: string
}

/** 范文解析输入：被解析的范文全文 + 题目（供 AI 理解语境） */
export interface AnalyzeModelEssayInput {
  topic: string
  essay: string
}

/* ===== 范文解析 ===== */

/** 解析条目学习难度分级：入门（词汇搭配）→ 进阶（句式）→ 高阶（论证衔接） */
export type AnalysisLevel = 'basic' | 'advanced' | 'expert'

/** 范文解析单条：三段式（原文摘录 + 亮点说明 + 迁移建议），带难度分级 */
export interface ModelEssayAnalysisItem {
  level: AnalysisLevel
  /** 亮点所在句子在范文中的序号（从 0 起，AI 返回，前端以 excerpt 校验修正；老记录无此字段走字符串匹配兜底） */
  sentenceIndex?: number
  /** 原文摘录（范文中的句子/短语） */
  excerpt: string
  /** 亮点说明：为什么好（面向考生） */
  highlight: string
  /** 迁移建议：怎么用进自己的作文（含「例句：」开头的可套用完整例句） */
  transfer: string
}

/** 范文解析记录：与批改记录同级的独立历史（生成范文 Dialog → 解析详情页入口） */
export interface ModelEssayAnalysisRecord {
  id: string
  topic: string
  /** 被解析的范文全文 */
  modelEssay: string
  /** 解析条目（生成前为空数组，生成完成后落盘） */
  items: ModelEssayAnalysisItem[]
  /** 范文中文翻译（双语对照：首次开启时懒生成并持久化，之后秒开） */
  translation?: string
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
  /** 例句中文翻译（AI 提取时顺带生成；手动添加可选；旧词条可经词库页「一键补齐」批量生成） */
  exampleTranslation?: string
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
  | 'ielts_speak'
  | 'ielts_polish'
  | 'memory_chat'
  | 'summary'
  /** 图像识别分析：自动记录的画面识别（截屏视觉分析 / 原生帧级分析） */
  | 'vision'
  /** 记忆整理后台 AI：段级综合、日记忆、画像、项目线、合并/校验 */
  | 'memory_ai'
  /** 读书助手：整书总结、高亮拓展、问书 */
  | 'reading'
  /** 翻译（写作/词汇/范文） */
  | 'translate'
  /** AI 连接测试与视觉能力探针（设置页） */
  | 'ai_test'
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

/**
 * Task 1 配图类型：覆盖真题六大图表——
 * 折线图 / 柱状图 / 饼图 / 表格 / 流程图 / 地图（前四种为数据图，后两种为步骤/要点式）
 */
export type WritingChartKind = 'line' | 'bar' | 'pie' | 'table' | 'process' | 'map'

/** Task 1 题目配套图表数据：AI 出题时同步生成，渲染在题干旁帮助理解图表场景 */
export interface WritingTopicChart {
  kind: WritingChartKind
  /** 数值单位说明（如 "%"、"hours"），仅展示用；process/map 无数值时省略 */
  unit?: string
  /** 数据图的横轴/类别标签（时间点或分组）；pie 时为各扇区名称；process/map 省略 */
  categories?: string[]
  /** 数据图的数据系列（values 与 categories 一一对应）；pie 取前两个系列画对比双饼；process/map 省略 */
  series?: Array<{ name: string; values: number[] }>
  /** process：按顺序的流程步骤；map：两时期布局的主要变化要点 */
  steps?: string[]
}

/** 一道写作题目（随机出题结果；历史记录为其 + createdAt） */
export interface WritingTopic {
  type: WritingTopicType
  /** 一句话标题（历史列表展示用，≤ 30 字） */
  title: string
  /** 完整题目：Task 2 为题干，Task 1 为图表场景文字描述 */
  description: string
  /** Task 1 专用：随题生成的可视化图表数据；缺省 = 无图（旧记录/解析失败时） */
  chart?: WritingTopicChart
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

/* ===== IELTS 口语练习 ===== */

/** 口语 Part：Part 1 日常问答 / Part 2 话题卡 / Part 3 讨论观点 */
export type SpeakingPart = 'part1' | 'part2' | 'part3'

/** 一道口语题（内置题库 / AI 出题共用） */
export interface SpeakingQuestion {
  id: string
  part: SpeakingPart
  /** 话题名（如「家乡」「人物」），用于分类展示与记录归属 */
  topic: string
  /** 题目正文；Part 2 为话题卡主句 */
  question: string
  /** Part 2 话题卡提示要点 */
  prompts?: string[]
}

/** 单题一轮反馈（初评 + 每次「根据反馈重写」复查各一轮） */
export interface SpeakingFeedback {
  /** 问题诊断：语法/用词/中式表达等 */
  diagnosis: string
  /** 句式升级：before → after 对比 + 升级说明 */
  upgrades: Array<{ before: string; after: string; note: string; translation?: string }>
  /** 高分表达替换：短语 + 释义 + 例句 */
  expressions: Array<{ phrase: string; meaning: string; example: string }>
  /** 参考回答 */
  referenceAnswer: string
  /** 本轮生成时间 */
  updatedAt: string
}

/** 练习记录中的单题：题目 + 作答 + 多轮反馈 */
export interface SpeakingAnswerRecord {
  questionId: string
  part: SpeakingPart
  topic: string
  question: string
  prompts?: string[]
  answer: string
  feedbacks: SpeakingFeedback[]
}

/** 口语评分四项维度子分（IELTS 口语官方评分标准） */
export interface SpeakingCriteria {
  /** 维度名，如「流利度与连贯性 Fluency and Coherence」 */
  name: string
  /** 0.5 档位分，4.5–9.0 */
  score: number
  /** 一句中文评分依据 */
  comment: string
}

/** 一次完整练习（组题连答 + 统一评分） */
export interface SpeakingRecord {
  id: string
  part: SpeakingPart
  topic: string
  items: SpeakingAnswerRecord[]
  /** 整体点评 */
  overall: string
  /** 总分档位（4.5–9.0，0.5 档；老记录可能为「约 6.0–6.5」式占位文案） */
  bandHint: string
  /** 四项维度子评分（旧记录无） */
  criteria?: SpeakingCriteria[]
  createdAt: string
}

/** 未完成练习草稿（组题答到一半退出时自动保存，下次进入可恢复） */
export interface SpeakingDraft {
  part: SpeakingPart
  topic: string
  /** 已答题目与作答 */
  answered: Array<Omit<SpeakingAnswerRecord, 'feedbacks'>>
  /** 剩余待答题目 */
  remaining: SpeakingQuestion[]
  startedAt: string
}

/** AI 出题返回：一道新题 */
export interface SpeakingTopic {
  part: SpeakingPart
  topic: string
  question: string
  prompts?: string[]
}

export interface GenerateSpeakingTopicInput {
  part: SpeakingPart
  /** 已出过的题目（题干全文），出题时需避开 */
  exclude: string[]
}

/** 口语评分输入：统一评分传一组题，重写复查传单题 */
export interface GradeSpeakingInput {
  part: SpeakingPart
  topic: string
  items: Array<{ question: string; prompts?: string[]; answer: string }>
  /** 重写复查模式：重点检查是否用上上一轮建议 */
  recheck?: boolean
}

/** 口语评分结果：items 与输入一一对应（不含 questionId，由调用方按序回填） */
export interface GradeSpeakingResult {
  /** 统一评分时的整体点评（复查模式无） */
  overall?: string
  /** 总分档位（4.5–9.0，0.5 档；统一评分时给出） */
  bandHint?: string
  /** 四项维度子评分（统一评分时给出；复查模式无） */
  criteria?: SpeakingCriteria[]
  items: Array<{
    diagnosis: string
    upgrades: Array<{ before: string; after: string; note: string; translation?: string }>
    expressions: Array<{ phrase: string; meaning: string; example: string }>
    referenceAnswer: string
  }>
}

/** 口语 AI 辅助入参（提示 / 大纲共用）：一道题的完整题面 */
export interface SpeakingAssistInput {
  part: SpeakingPart
  topic: string
  question: string
  prompts?: string[]
}

/** 口语主题关键句生成入参：按话题 + 本次练习题目生成需掌握的关键句 */
export interface GenerateSpeakingKeySentencesInput {
  part: SpeakingPart
  topic: string
  /** 该主题下本次练习的题目，供 AI 结合具体题目生成更贴合的关键句 */
  questions: string[]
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

/* ===== 微信读书（读书模块） ===== */

/** 书架条目类型：电子书 / 有声书专辑（专辑与电子书在官方接口中结构不同，内容同步仅支持电子书） */
export type WereadBookType = 'ebook' | 'album'

/** 章节节点（章节目录树，level 为目录层级，1=一级标题） */
export interface WereadChapter {
  chapterUid: number
  chapterIdx: number
  title: string
  level: number
  wordCount?: number
  /** 章节价格（0=免费） */
  price?: number
  /** 是否已购买 */
  paid?: boolean
  /** 是否公众号章节 */
  isMPChapter?: boolean
  /** 章节内锚点/子标题 */
  anchors?: string[]
}

/** 个人划线：原文只读（同步数据），localNote 为用户本地批注层（仅存本地，不参与同步） */
export interface WereadHighlight {
  bookmarkId: string
  bookId: string
  chapterUid: number
  /** 章节名（同步时由章节表映射回填，便于按章分组展示） */
  chapterTitle: string
  /** 划线原文 */
  markText: string
  /** 创建时间（Unix 秒） */
  createTime: number
  /** 划线位置范围（如 "2959-3007"） */
  range?: string
  /** 划线颜色样式 */
  colorStyle?: number
  /** 本地批注（用户可编辑） */
  localNote?: string
  localNoteUpdatedAt?: string
  /** 远端已删除标记：有本地批注的划线在远端消失后保留并灰显，可手动清理 */
  remoteDeleted?: boolean
}

/** 想法/点评归属：划线想法 / 章节点评 / 整本书评 / 其他（无法归类时） */
export type WereadReviewKind = 'highlight' | 'chapter' | 'book' | 'misc'

/** 个人想法/点评：远端 content 随同步更新；用户编辑存 localContent（编辑优先 + 冲突标记） */
export interface WereadReview {
  reviewId: string
  /** 远端内容（同步更新；用户编辑不覆盖它） */
  content: string
  /** 想法对应的划线原文（仅划线想法有值） */
  abstract?: string
  range?: string
  chapterUid?: number
  chapterTitle?: string
  /** 创建时间（Unix 秒） */
  createTime: number
  /** 评分 0-5（-1=无评分） */
  star?: number
  /** 是否读完（整本书评时有值） */
  isFinish?: boolean
  kind: WereadReviewKind
  /** 本地编辑层：用户编辑后的内容（展示优先显示；清空即恢复远端内容） */
  localContent?: string
  /** 用户首次编辑时记录的远端基线，用于同步时冲突检测 */
  remoteContentAtEdit?: string
  /** 远端内容在本地编辑后发生变化 → 冲突，等待用户保留本地/采用远端 */
  conflict?: boolean
  /** 本地编辑过的想法在远端被删除 */
  remoteDeleted?: boolean
}

/** 公开点评（他人书评；按需拉取，不落盘） */
export interface WereadPublicReview {
  reviewId: string
  content: string
  /** 百分制评分（20/40/60/80/100 → 1-5 星） */
  star: number
  isFinish?: boolean
  chapterName?: string
  createTime: number
  authorName: string
  authorAvatar?: string
}

/** 书内 AI 笔记类型：书评总结 / 划线延伸 / 单书问答 / 快速记录生成的读书笔记 */
export type WereadBookNoteKind = 'summary' | 'highlight' | 'qa' | 'quick'

/** 书内 AI 笔记（存于 WereadBook.aiNotes，随 sg-books 持久化） */
export interface WereadBookNote {
  id: string
  kind: WereadBookNoteKind
  title: string
  contentMarkdown: string
  /** kind='highlight' 时关联的划线 bookmarkId */
  highlightRef?: string
  createdAt: string
}

/** 热门划线（按需拉取，不落盘） */
export interface WereadPopularHighlight {
  bookmarkId: string
  chapterUid: number
  chapterTitle: string
  markText: string
  /** 划线人数 */
  totalCount: number
  range?: string
}

/** 微信读书书籍（书架条目 + 同步内容） */
export interface WereadBook {
  /** 内部 id：ebook 为 `b${bookId}`，album 为 `a${albumId}`（两套原始 id 空间可能重叠，加前缀区分） */
  id: string
  /** 微信读书原始 ID（ebook=bookId；album=albumId） */
  bookId: string
  type: WereadBookType
  title: string
  author: string
  cover: string
  /** 微信读书官方跳转链接（打开原书阅读；可能为 https 或 weread:// 自定义 scheme） */
  deepLink?: string
  category?: string
  /* 详情（/book/info 同步） */
  intro?: string
  translator?: string
  publisher?: string
  publishTime?: string
  isbn?: string
  wordCount?: number
  /** 评分（百分制） */
  rating?: number
  ratingCount?: number
  /* 进度（/book/getprogress 同步） */
  /** 阅读进度百分比（0-100 整数，100=读完） */
  progress: number
  currentChapterUid?: number
  currentChapterTitle?: string
  /** 累计阅读时长（秒） */
  recordReadingTime: number
  finishReading: boolean
  finishTime?: number
  readUpdateTime?: number
  isTop: boolean
  secret: boolean
  /* 同步内容 */
  chapters: WereadChapter[]
  highlights: WereadHighlight[]
  reviews: WereadReview[]
  /** 书内 AI 笔记（书评总结 / 划线延伸 / 问答 / 快速记录），倒序（最新在前） */
  aiNotes: WereadBookNote[]
  /** 该书内容最近同步时间（ISO） */
  lastContentSyncAt?: string
  /** 内容同步失败时的错误信息（下次同步成功清空） */
  syncError?: string
}

/** 阅读统计（/readdata/detail 映射；时长字段单位均为秒） */
export interface WereadReadStats {
  mode: 'weekly' | 'monthly' | 'annually' | 'overall'
  baseTime: number
  /** 周期内总阅读时长（秒） */
  totalReadTime: number
  /** 有效阅读天数（单日满 1 分钟计一天） */
  readDays: number
  /** 日均时长（秒，按自然日平均，非按阅读天数） */
  dayAverageReadTime: number
  /** 读得最多的书排行（≤10 条） */
  readLongest: Array<{ bookId: string; title: string; author: string; cover: string; readTime: number }>
  /** 统计摘要（读过/读完/阅读/笔记） */
  readStat: Array<{ stat: string; counts: string }>
}
