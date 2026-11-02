/**
 * AI Provider 统一接口。
 * 页面层只依赖本文件 + `getAIProvider()`，不关心底层是模拟引擎还是 OpenAI 兼容 API。
 * 所有方法返回完整文本的 Promise；流式输出通过 opts.onToken 回调逐段推送。
 */
import type {
  Note, NoteSource, PlanItem, ReportType, ThinkingStep,
  CorrectWritingInput, CorrectWritingResult,
  GenerateVocabInput, VocabItem,
  GenerateStudyPlanInput, StudyPlanGroup,
  KnowledgeDraft, KnowledgeLevel,
  WritingTopic, GenerateWritingTopicInput, GenerateModelAnswerInput,
  ModelEssayAnalysisItem, AnalyzeModelEssayInput,
  SpeakingTopic, GenerateSpeakingTopicInput, GradeSpeakingInput, GradeSpeakingResult,
  SpeakingAssistInput, GenerateSpeakingKeySentencesInput,
} from '@/types'
import type { MemoryScope } from '@/pages/memory/scope'

export interface AIChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface StreamOptions {
  /** 取消信号（Esc 取消生成等场景） */
  signal?: AbortSignal
  /** 流式回调：chunk 为新增片段，fullText 为累计全文 */
  onToken?: (chunk: string, fullText: string) => void
}

/**
 * 结构化整理选项。
 * target='plan' 时产出的 PlanItem 带 planDate（yyyy-MM-dd 本地日期键）+ 可选的 planDateEnd / steps：
 * AI 以「今天」为锚点换算用户原话里的相对日期与区间（今天/明天/明后两天/下周X/下周/月底…），
 * 事项严格 1:1、不新增用户没提的事项或日期；解析层只做归一化（非法丢弃、区间超长降级），
 * 默认日期由落库/读取侧回退。
 */
export interface StructureOptions extends StreamOptions {
  /** 整理目标：daily = 结构化日报；memo = 条理清晰的随手记；plan = 结构化计划清单 */
  target?: 'daily' | 'memo' | 'plan'
  /** 整理风格：concise = 简洁（计划：只保留条目）；detailed = 详细（计划：可补子步骤/备注/摘要） */
  style?: 'concise' | 'detailed'
}

export interface GenerateReportInput {
  type: ReportType
  /** 参与聚合的便签（通常已按日期范围过滤） */
  notes: Note[]
  dateRange: { start: string; end: string }
  /** 附加上下文（如微信读书阅读统计 Markdown），注入到聚合素材末尾 */
  extraContext?: string
}

export interface AskOptions extends StreamOptions {
  /** 深度思考步骤回调（回忆书）：步骤逐步追加时触发 */
  onThinking?: (steps: ThinkingStep[]) => void
  /** 检索范围（如 'knowledge' 仅检索知识卡片；默认全部便签 + 知识卡） */
  scope?: MemoryScope
}

export interface AskResult {
  answer: string
  sources: NoteSource[]
  thinkingSteps: ThinkingStep[]
}

/** 知识卡片提炼输入（沉淀/导入时调用） */
export interface ExtractKnowledgeInput {
  /** 原始素材（便签 Markdown / 聊天答案 / 文件提取文本） */
  raw: string
  /** 来源提示（如来源类型、文件名），帮助 AI 生成更贴切的提炼 */
  sourceHint?: string
  /** 提炼级别（默认 standard）：精简 / 标准 / 深入 / 专家，决定产出深度 */
  level?: KnowledgeLevel
}

/** 计划单条 AI 完善输入（多轮对话） */
export interface RefinePlanItemInput {
  /** 被选中的计划条目（planDate 为所属日期键 yyyy-MM-dd；undefined 表示未显式指定，读取侧回退到便签创建日） */
  item: PlanItem
  /** 当前计划全量条目（供 AI 参考上下文；每条可带 planDate） */
  context: PlanItem[]
  /** 当前计划完整笔记 Markdown（含摘要与生成信息），供 AI 整体理解当天的计划 */
  fullPlanMarkdown?: string
  /** 本轮用户指令 */
  instruction: string
  /** 前序对话历史（不含本轮指令；首轮为空数组） */
  history: AIChatMessage[]
  /** 本轮是否启用联网搜索（鸿蒙壳内可用，浏览器 preview 会报错） */
  search?: boolean
}

export interface RefinePlanItemResult {
  /** AI 的文字说明（展示在对话气泡中） */
  reply: string
  /** 修改后的条目（1~N 条，替换原条目） */
  planItems: PlanItem[]
}

/** 雅思句子润色：方向建议输入（打字防抖自动分析，轻量） */
export interface SuggestPolishDirectionsInput {
  /** 待润色的英文段落 */
  text: string
}

/** 雅思句子润色：方向建议结果（3~4 个中文优化方向标签） */
export interface SuggestPolishDirectionsResult {
  directions: string[]
}

/** 雅思句子润色输入（多轮对话；点方向 chip 或自定义指令） */
export interface PolishTextInput {
  /** 会话 subject：待润色的英文段落（会话内固定，后续轮仍是它在润色） */
  text: string
  /** 方向标签（如「更学术」）或自由输入指令 */
  instruction: string
  /** 前序对话历史（不含本轮；首轮为空数组） */
  history: AIChatMessage[]
}

/** 雅思句子润色结果 */
export interface PolishTextResult {
  /** 润色后的整段英文 */
  polishedText: string
  /** 中文点评（可选；只针对实际改动点，1~3 条） */
  comment?: string
}

/** 口语语音识别修复输入 */
export interface PolishSpeechInput {
  /** 当前题目（上下文） */
  question: string
  /** 话题 */
  topic: string
  /** 用户原始回答（可能含口胡/识别错误） */
  answer: string
}

/** 截屏视觉分析输入 */
export interface AnalyzeScreenshotInput {
  /** base64 dataUrl（data:image/png;base64,...） */
  dataUrl: string
  /** 前台应用上下文（Web 侧为路由/标题） */
  app?: string
  windowTitle?: string
}

/** 截屏视觉分析结果 */
export interface AnalyzeScreenshotResult {
  /** 中文工作摘要（已脱敏） */
  summary: string
  provider: string
  model: string
}

/** 口语语音识别修复结果 */
export interface PolishSpeechResult {
  /** 修正后的文本（若无错误则与原 answer 相同） */
  polished: string
  /** 是否有实际改动 */
  hasChanges: boolean
}

export interface AIProvider {
  readonly name: 'mock' | 'openai'

  /** 自由对话（消息历史完整传入） */
  chat(messages: AIChatMessage[], opts?: StreamOptions): Promise<string>

  /** 碎碎念 → 结构化 Markdown（首页快速记录核心能力） */
  structure(raw: string, opts?: StructureOptions): Promise<string>

  /** 编辑器内 AI 续写补全（根据上文生成后续内容） */
  complete(context: string, opts?: StreamOptions): Promise<string>

  /** 长文摘要 */
  summarize(markdown: string, opts?: StreamOptions): Promise<string>

  /** 从 Markdown 中提取待办事项 */
  extractTodos(markdown: string): Promise<string[]>

  /** 聚合便签生成日报/周报/月报 */
  generateReport(input: GenerateReportInput, opts?: StreamOptions): Promise<string>

  /** 回忆书问答：检索本地便签，生成带引用溯源的回答 */
  ask(question: string, opts?: AskOptions): Promise<AskResult>

  /** IELTS 写作批改：四维度评分 + 逐句建议 + 润色 */
  correctWriting(input: CorrectWritingInput, opts?: StreamOptions): Promise<CorrectWritingResult>

  /** IELTS 词汇生成：从阅读文章中智能提取适合学习的词汇 */
  generateVocabList(input: GenerateVocabInput, opts?: StreamOptions): Promise<VocabItem[]>

  /** IELTS 学习计划生成：根据当前/目标分数和备考时间生成阶段性计划 */
  generateStudyPlan(input: GenerateStudyPlanInput, opts?: StreamOptions): Promise<StudyPlanGroup[]>

  /** IELTS 写作随机出题（Task 1/2，prompt 级避开历史题目） */
  generateWritingTopic(input: GenerateWritingTopicInput, opts?: StreamOptions): Promise<WritingTopic>

  /** IELTS 口语出题：按 Part 生成一道新题（题干级避开历史题目） */
  generateSpeakingTopic(input: GenerateSpeakingTopicInput, opts?: StreamOptions): Promise<SpeakingTopic>

  /** IELTS 口语评分：表达优化诊断 + 句式升级 + 高分表达替换 + 参考回答（组题统一评分 / 单题重写复查） */
  gradeSpeaking(input: GradeSpeakingInput, opts?: StreamOptions): Promise<GradeSpeakingResult>

  /** IELTS 口语思路提示：中文主导的简短答题方向（每条附英文关键词/句式） */
  speakingHint(input: SpeakingAssistInput, opts?: StreamOptions): Promise<string>

  /** IELTS 口语答题大纲：英文骨架 + 中文注释的结构化大纲（开场 → 分点 → 结尾 → 高分表达） */
  speakingOutline(input: SpeakingAssistInput, opts?: StreamOptions): Promise<string>

  /** IELTS 口语主题关键句：按话题生成需掌握的高频/高分句子（英文 + 中文翻译） */
  generateSpeakingKeySentences(input: GenerateSpeakingKeySentencesInput, opts?: StreamOptions): Promise<string>

  /** IELTS 写作范文生成（按题目生成 9 分风格范文，支持流式） */
  generateModelAnswer(input: GenerateModelAnswerInput, opts?: StreamOptions): Promise<string>

  /** IELTS 范文解析：分析范文中值得学习的优秀之处，返回 5-8 条由简入深分级的解析 */
  analyzeModelEssay(input: AnalyzeModelEssayInput, opts?: StreamOptions): Promise<ModelEssayAnalysisItem[]>

  /** 中译辅助：把若干段英文翻译成中文（返回与输入一一对应的翻译数组）。
   *  润色双语对照与词汇例句「一键补齐翻译」共用。 */
  translate(texts: string[], opts?: StreamOptions): Promise<string[]>

  /** 今日计划单条 AI 完善：多轮对话修改/拆分单条计划 */
  refinePlanItem(input: RefinePlanItemInput, opts?: StreamOptions): Promise<RefinePlanItemResult>

  /** 雅思句子润色：方向建议（打字防抖自动分析，轻量；mock 用关键词规则） */
  suggestPolishDirections(input: SuggestPolishDirectionsInput, opts?: StreamOptions): Promise<SuggestPolishDirectionsResult>

  /** 雅思句子润色：整段润色（多轮对话；保留原意，中等改写自由度） */
  polishText(input: PolishTextInput, opts?: StreamOptions): Promise<PolishTextResult>

  /** 口语语音识别修复：检测口胡/语音识别错误并修正，保留原意不改结构 */
  polishSpeech(input: PolishSpeechInput, opts?: StreamOptions): Promise<PolishSpeechResult>

  /** 截屏视觉分析：多模态模型根据截图+前台上下文输出工作摘要 */
  analyzeScreenshot(input: AnalyzeScreenshotInput, opts?: StreamOptions): Promise<AnalyzeScreenshotResult>

  /** 个人知识库：从原始素材提炼知识卡片草稿（标题/摘要/关键词/分类） */
  extractKnowledge(input: ExtractKnowledgeInput, opts?: StreamOptions): Promise<KnowledgeDraft>
}

/** 判断错误是否为用户主动取消 */
export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError'
}
