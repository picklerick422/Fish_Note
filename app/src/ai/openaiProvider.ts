/**
 * OpenAI 兼容 Chat Completions Provider（fetch + SSE 流式）。
 * 读取 useSettingsStore 中的 baseURL / apiKey / model / temperature。
 */
import { format } from 'date-fns'
import type { NoteSource, PlanScenario, PlanTimeRange, ThinkingStep, CorrectWritingInput, CorrectWritingResult, GenerateVocabInput, VocabItem, GenerateStudyPlanInput, StudyPlanGroup, PlanItem, KnowledgeDraft, KnowledgeLevel, WritingTopic, WritingTopicType, GenerateWritingTopicInput, GenerateModelAnswerInput } from '@/types'
import { KNOWLEDGE_LEVELS, DEFAULT_KNOWLEDGE_LEVEL } from '@/types'
import type {
  AIChatMessage,
  AIProvider,
  AskOptions,
  AskResult,
  ExtractKnowledgeInput,
  GenerateReportInput,
  RefinePlanItemInput,
  RefinePlanItemResult,
  StreamOptions,
  StructureOptions,
} from './provider'
import { retrieveNotes } from './mockEngine'
import { parsePlanOutput } from '@/lib/plan'
import { buildSearchQuery, searchWeb } from '@/lib/search'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useStatsStore } from '@/store/useStatsStore'
import { loadLocalPrefs } from '@/pages/settings/localPrefs'

function cfg() {
  return useSettingsStore.getState().ai
}

function recordTokens(input: string, output: string) {
  useStatsStore.getState().addTokenUsage(Math.ceil(input.length / 2), Math.ceil(output.length / 2))
}

/**
 * 联网搜索第一段：让 AI 决定必应搜索词（基于用户指令 + 目标条目 + 今日计划全量上下文）。
 * 模型最清楚「相关内容」指什么主题；规则分词仅作 AI 异常时的兜底。
 */
async function deriveSearchQuery(
  instruction: string,
  itemText: string,
  contextText: string,
  signal?: AbortSignal,
): Promise<string> {
  const sys = `你是搜索关键词提炼器。用户想在「今日计划」中找网络资料，需要你用必应搜索。
目标条目：${itemText}
今日计划全量：
${contextText}
用户指令：${instruction}
输出 1 个最适合必应搜索的关键词短语（不超过 20 字，中英皆可；聚焦主题词，去掉语气词与请求句式；若指令未明确主题，用目标条目的主题）。只输出关键词本身，不要引号、不要解释。`
  try {
    const raw = await callChat(
      [
        { role: 'system', content: sys },
        { role: 'user', content: instruction },
      ],
      { signal },
    )
    const query = raw.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, '').replace(/\s+/g, ' ').slice(0, 60)
    if (query.length >= 2) {
      return query
    }
  } catch {
    // AI 提取失败不阻断搜索，回退规则提取
  }
  return buildSearchQuery(instruction, itemText)
}

/** 调用 chat/completions，stream=true，逐 token 回调，返回完整文本 */
async function callChat(messages: AIChatMessage[], opts?: StreamOptions): Promise<string> {
  const { baseURL, apiKey, model, temperature } = cfg()
  if (!apiKey.trim()) throw new Error('请先在「设置 → AI 供应商」中填写 API Key')

  const res = await fetch(`${baseURL.replace(/\/+$/, '')}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model, temperature, messages, stream: true }),
    signal: opts?.signal,
  })
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => '')
    throw new Error(`AI 请求失败（${res.status}）：${text.slice(0, 200)}`)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let full = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed.startsWith('data:')) continue
        const payload = trimmed.slice(5).trim()
        if (payload === '[DONE]') continue
        try {
          const json = JSON.parse(payload)
          const delta: string = json.choices?.[0]?.delta?.content ?? ''
          if (delta) {
            full += delta
            opts?.onToken?.(delta, full)
          }
        } catch {
          // 忽略不完整的 SSE 片段
        }
      }
    }
  } finally {
    // 正常读完 / 中断 / onToken 抛错都要释放底层流，避免 ReadableStream 保持锁定泄漏
    reader.cancel().catch(() => {})
  }
  recordTokens(messages.map((m) => m.content).join('\n'), full)
  return full
}

/**
 * FishNote 内置功能清单（注入计划类提示词，引导 AI 把任务落地到具体功能动作，
 * 而不是泛泛的「复习单词」「练写作」——软件里能直接做的事就不需要额外找工具）。
 * 与雅思备考相关的条目重点列出，学习/雅思场景生成计划时优先引用。
 */
const FISHNOTE_FEATURES_PROMPT = `FishNote 内置功能（生成计划时尽量把任务落到这些具体功能上，计划才可执行）：
- 便签：Markdown 笔记，支持笔记本/标签/置顶，随手记录与检索
- 回忆书：AI 对话式记忆检索，用自然语言提问即可召回历史便签
- 报告：AI 自动生成日报/周报/月报
- 雅思备考助手（学习场景重点利用）：
  · 词汇闪卡：从文章提取生词，翻卡复习，词库管理，可双向复习
  · 写作批改：AI 四维度评分（TR/CC/LR/GRA）+ 逐句修改建议，可练历年真题
  · 学习计划：按目标分数与考试日期生成分阶段备考方案，到期任务自动出现在首页今日计划
  · 番茄钟：专注计时，可与学习任务绑定

落地写法：学习/雅思类任务优先写成具体功能动作（如「用词汇闪卡复习 20 个生词」「在写作批改中完成一篇 Task 2 并查看逐句建议」「开 25 分钟番茄钟做精听」），不要写泛泛的「复习单词」「练写作」。`

/** 根据场景和时间范围构建计划生成 system prompt */
function buildPlanSystemPrompt(today: string, timeRange: PlanTimeRange, scenario: PlanScenario): string {
  const timeLabels: Record<PlanTimeRange, string> = {
    today: '今日',
    week: '本周',
    month: '本月',
  }
  const timeLabel = timeLabels[timeRange]

  // 各时间范围策略差异：今日可执行、本周均衡排期、本月里程碑
  const rangePrompts: Record<PlanTimeRange, string> = {
    today:
      '今日计划要具体到当天能照做：每条必须填 period（morning/afternoon/evening），note 必填预估耗时（如 "预估 30 分钟"）。一天安排张弛有度，不要排太满。',
    week:
      '本周计划不用 period 字段。任务应在一周内均衡分布，避免头两天堆满；note 可写排期提示（如 "周三前完成"）。',
    month:
      '本月计划不用 period 字段。以月目标为纲，拆成关键里程碑（数量随目标复杂度而定），每条有明确交付物；note 写目标产出描述，不写单次耗时。',
  }

  const scenarioPrompts: Record<PlanScenario, { label: string; extra: string }> = {
    work: {
      label: '高效工作',
      extra: '按优先级排列（高/中/低）。工作计划要具体可执行，产出明确。',
    },
    study: {
      label: '学习充电',
      extra:
        '把学习目标拆解为可执行的步骤，每步有明确的学习产出（如"完成第三章练习题""整理 React hooks 笔记"）。安排复习回顾时间点。' +
        '涉及雅思备考的任务，优先落在「雅思备考助手」的具体功能上（词汇闪卡/写作批改/学习计划/番茄钟，见下方功能清单）。',
    },
    life: {
      label: '生活综合',
      extra:
        '涵盖日常杂务、身体健康、社交提醒。语气温和，注重生活节奏和平衡感（如"下班后去超市买水果 🍎""晚上 9 点做 15 分钟拉伸"）。',
    },
  }

  const { label, extra } = scenarioPrompts[scenario]
  const range = rangePrompts[timeRange]

  return `你是「FishNote」的计划助手。今天是${today}。根据用户的输入，生成一份${timeLabel}计划（场景：${label}）。

计划格式要求：
1. 先输出一个简短的自然语言摘要（1-2 句概括计划要点）
2. 然后输出一个 JSON 代码块 \`\`\`plan-json\n[...]\n\`\`\`，每条计划项的字段：
   - id: 唯一标识（字符串，如 "pi-1"）
   - text: 计划内容（一句清晰可执行的话）
   - done: false
   - order: 序号（从 0 开始递增）
   - priority: "high" | "medium" | "low"
   - period: "morning" | "afternoon" | "evening"（仅今日计划必填，本周/本月省略该字段）
   - note: 补充说明或预估耗时（今日计划必填，如 "预估 30 分钟"）

${range}

${extra}

${FISHNOTE_FEATURES_PROMPT}

计划条数由输入内容自然决定：覆盖输入中的全部要点，模糊的事项可拆成可执行的子步骤；最多补充 1~2 条与输入强相关的衍生项（如准备、复盘），严禁添加与输入无关的任务。不要为了凑数凭空添加或强行合并。

只输出上述格式，不要额外解释。`
}

class OpenAIProvider implements AIProvider {
  readonly name = 'openai' as const

  chat(messages: AIChatMessage[], opts?: StreamOptions): Promise<string> {
    return callChat(messages, opts)
  }

  structure(raw: string, opts?: StructureOptions): Promise<string> {
    const today = format(new Date(), 'yyyy年M月d日')
    const isMemo = opts?.target === 'memo'
    const isPlan = opts?.target === 'plan'
    const isDetailed = opts?.style === 'detailed'
    const prefs = loadLocalPrefs()

    let systemPrompt: string
    if (isPlan) {
      const planScenario = opts?.planScenario ?? 'work'
      const planTimeRange = opts?.planTimeRange ?? 'today'
      systemPrompt = buildPlanSystemPrompt(today, planTimeRange, planScenario)
    } else if (isMemo) {
      systemPrompt =
        `你是「FishNote」的整理助手。今天是${today}。把用户的碎碎念整理成一篇自然的随手记。\n` +
        '随手记风格要求：\n' +
        '- 像随手写在便签上的个人笔记，语气轻松自然，保留用户的口语化表达和情绪\n' +
        '- 用 # 标题概括核心内容（10字以内）\n' +
        '- 正文用一两段流畅的短文字把要点串起来，不要用无序列表\n' +
        '- 如果用户提到时间/地点/人物，保留这些细节\n' +
        '- 末尾附 1-3 个 #标签\n' +
        '只输出 Markdown，不要解释。'
    } else {
      // 检查是否有自定义完整 Prompt
      const customFull = isDetailed ? prefs.ai.dailyPromptDetailed : prefs.ai.dailyPromptConcise
      if (customFull?.trim()) {
        systemPrompt = customFull.trim()
      } else {
        systemPrompt =
          `你是「FishNote」的整理助手。今天是${today}。把用户的碎碎念整理成结构化 Markdown 日报。\n` +
          '日报格式要求：\n' +
          `- 标题：## ${format(new Date(), 'M月d日')} · 日报（不要编造序号）\n` +
          (isDetailed
            ? '- ### ✅ 完成事项（逐条详细展开，包含背景、过程和成果，每条 2-3 句叙述）\n'
            : '- ### ✅ 完成事项（润色为成果导向表述，每条一行精简要点）\n') +
          (isDetailed
            ? '- ### ⚠️ 问题记录（逐条展开说明阻塞原因、影响范围和当前进展，没有则写"暂无"）\n'
            : '- ### ⚠️ 问题记录（阻塞、风险、待确认事项，没有则写"暂无"）\n') +
          (isDetailed
            ? '- ### 📌 明日计划（逐条展开说明目标和预期产出，没有则写"暂无"）\n'
            : '- ### 📌 明日计划（未完成或待推进的事项，没有则写"暂无"）\n') +
          `- ${isDetailed ? '总字数 500 字左右' : '总字数 200 字以内，每栏最多 3 条'}\n` +
          '- 末尾附 2-4 个 #标签\n' +
          '只输出 Markdown，不要解释。'
      }
    }
    // 追加用户自定义指令
    const extra = prefs.ai.dailyPromptExtra?.trim()
    if (extra && !extra.startsWith('你是')) {
      systemPrompt += `\n额外要求：${extra}`
    }
    return callChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: raw },
      ],
      opts,
    )
  }

  complete(context: string, opts?: StreamOptions): Promise<string> {
    return callChat(
      [
        {
          role: 'system',
          content: '你是写作助手，根据用户笔记的上文自然续写 1-3 句话，保持原文语言与风格，只输出续写内容。',
        },
        { role: 'user', content: context.slice(-2000) },
      ],
      opts,
    )
  }

  summarize(markdown: string, opts?: StreamOptions): Promise<string> {
    return callChat(
      [
        { role: 'system', content: '用一两句话总结这篇笔记的核心内容，中文输出，不要前缀。' },
        { role: 'user', content: markdown.slice(0, 4000) },
      ],
      opts,
    )
  }

  async extractTodos(markdown: string): Promise<string[]> {
    const out = await callChat([
      {
        role: 'system',
        content: '从笔记中提取所有待办事项，每行一条，只输出待办列表，不要编号不要解释。',
      },
      { role: 'user', content: markdown.slice(0, 4000) },
    ])
    return out
      .split('\n')
      .map((l) => l.replace(/^[-*\d.\s]+/, '').trim())
      .filter(Boolean)
  }

  generateReport(input: GenerateReportInput, opts?: StreamOptions): Promise<string> {
    const typeLabel = input.type === 'daily' ? '日报' : input.type === 'weekly' ? '周报' : '月报'
    const material = input.notes
      .map((n) => `【${n.title}】\n${n.contentMarkdown}`)
      .join('\n\n---\n\n')
      .slice(0, 8000)
    return callChat(
      [
        {
          role: 'system',
          content:
            `你是「FishNote」的报告助手。根据用户提供的便签素材，聚合生成一篇结构清晰的${typeLabel}（Markdown）。` +
            '包含：概览数据、完成事项、问题与风险、后续计划。只输出 Markdown。',
        },
        { role: 'user', content: `日期范围：${input.dateRange.start} ~ ${input.dateRange.end}\n\n${material}` },
      ],
      opts,
    )
  }

  async ask(question: string, opts?: AskOptions): Promise<AskResult> {
    const hits = retrieveNotes(question, 4, opts?.scope)
    const steps: ThinkingStep[] = []
    const push = (label: string, detail: string, durationMs: number) => {
      steps.push({ id: `step-${steps.length}`, label, detail, durationMs })
      opts?.onThinking?.([...steps])
    }
    push('解析问题意图', '提取问题关键词', 0)
    push('检索相关便签', `本地检索匹配到 ${hits.length} 篇相关内容`, 0)
    const context = hits.map((h) => `【${h.note.title}】\n${h.note.contentMarkdown.slice(0, 600)}`).join('\n\n')
    push('组织回答', '结合检索内容调用 AI 生成回答', 0)

    const answer = await callChat(
      [
        {
          role: 'system',
          content:
            '你是「FishNote」的回忆书助手。基于提供的用户便签内容回答问题，' +
            '回答中用【便签标题】标注引用来源；若便签内容与问题无关，如实说明没有找到。中文回答。',
        },
        { role: 'user', content: `问题：${question}\n\n相关便签：\n${context || '（无匹配便签）'}` },
      ],
      opts,
    )
    const sources: NoteSource[] = hits.map((h) => ({ noteId: h.note.id, title: h.note.title, excerpt: h.excerpt }))
    return { answer, sources, thinkingSteps: steps }
  }

  /* ---------------- 个人知识库：知识卡片提炼 ---------------- */

  async extractKnowledge(input: ExtractKnowledgeInput, opts?: StreamOptions): Promise<KnowledgeDraft> {
    const level = input.level ?? DEFAULT_KNOWLEDGE_LEVEL
    const lv = KNOWLEDGE_LEVELS.find((l) => l.value === level) ?? KNOWLEDGE_LEVELS[1]
    const src = input.sourceHint?.trim() ? `素材来源：${input.sourceHint}` : ''
    // 深入以上生成「深入分析」，专家再生成「拓展延伸」；字段按级别决定是否要求
    const analysisReq = lv.hasAnalysis
      ? '- analysis：深入分析（字符串，Markdown 段落，2-4 段，用 ## 小标题组织，围绕素材做结构化剖析：原理拆解 / 因果链 / 优缺点权衡等）\n'
      : ''
    const expandReq = lv.hasExpand
      ? '- expand：拓展延伸（字符串，Markdown 段落，2-3 段，用 ## 小标题组织，补充相关概念、实际应用场景、延伸阅读方向）\n'
      : ''
    const jsonShape = lv.hasExpand
      ? '{"title": "...", "summary": "...", "points": ["..."], "keywords": ["..."], "category": "...", "analysis": "…\\n…", "expand": "…\\n…"}'
      : lv.hasAnalysis
        ? '{"title": "...", "summary": "...", "points": ["..."], "keywords": ["..."], "category": "...", "analysis": "…\\n…"}'
        : '{"title": "...", "summary": "...", "points": ["..."], "keywords": ["..."], "category": "..."}'
    const systemPrompt =
      `你是「FishNote」的知识整理助手。把用户提供的原始素材按「${lv.label}」级别提炼为一张知识卡片（适合沉淀与后续检索）。\n` +
      '要求：\n' +
      '- title：精炼标题（30 字内）\n' +
      `- summary：${lv.summaryMax} 字内摘要（精简/标准一句话即可；深入/专家可多句成段）\n` +
      `- points：${lv.pointsMin}-${lv.pointsMax} 条核心要点（字符串数组，每条 ≤ 40 字）\n` +
      `- keywords：${lv.keywordMin}-${lv.keywordMax} 个关键词（字符串数组）\n` +
      '- category：1 个建议分类（2-8 字，如「学习」「产品」「生活」「技术」；不确定则返回空字符串）\n' +
      analysisReq +
      expandReq +
      `${src}\n` +
      '只输出 JSON（不要代码块包裹）；analysis/expand 内含换行的 Markdown，字符串内的换行必须用 \\n 转义：\n' +
      jsonShape
    const reply = await callChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input.raw.slice(0, 4000) },
      ],
      opts,
    )
    return this._parseKnowledgeDraft(reply, level)
  }

  private _parseKnowledgeDraft(reply: string, level: KnowledgeLevel = 'standard'): KnowledgeDraft {
    const lv = KNOWLEDGE_LEVELS.find((l) => l.value === level) ?? KNOWLEDGE_LEVELS[1]
    try {
      const json = reply.replace(/```json\s*|```/g, '').trim()
      const obj = JSON.parse(json)
      return {
        title: String(obj.title ?? '').trim().slice(0, 30) || '未命名知识卡',
        summary: String(obj.summary ?? '').trim().slice(0, lv.summaryMax),
        points: Array.isArray(obj.points)
          ? obj.points.map((p: unknown) => String(p).trim()).filter(Boolean).slice(0, lv.pointsMax)
          : [],
        keywords: Array.isArray(obj.keywords)
          ? obj.keywords.map((k: unknown) => String(k).trim()).filter(Boolean).slice(0, lv.keywordMax)
          : [],
        category: String(obj.category ?? '').trim().slice(0, 8),
        analysis: lv.hasAnalysis ? String(obj.analysis ?? '').trim() || undefined : undefined,
        expand: lv.hasExpand ? String(obj.expand ?? '').trim() || undefined : undefined,
      }
    } catch {
      // JSON 解析失败兜底：首行作标题，回复作摘要（截断到级别字数上限）
      const firstLine = reply.split('\n').find((l) => l.trim())?.replace(/^#+\s*/, '').trim() ?? ''
      return {
        title: firstLine.slice(0, 30) || '未命名知识卡',
        summary: reply.replace(/[#>*`\-\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, lv.summaryMax),
        points: [],
        keywords: [],
        category: '',
      }
    }
  }

  /* ---------------- 今日计划单条 AI 完善 ---------------- */

  async refinePlanItem(input: RefinePlanItemInput, opts?: StreamOptions): Promise<RefinePlanItemResult> {
    const today = format(new Date(), 'yyyy年M月d日')
    const context = input.context
      .map(
        (pi, i) =>
          `${i + 1}. [${pi.priority}${pi.period ? `/${pi.period}` : ''}] ${pi.text}${pi.note ? `（备注：${pi.note}）` : ''}`,
      )
      .join('\n')
    const historyText = input.history.map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${m.content}`).join('\n')
    // 今日计划完整笔记（含摘要等），让 AI 对当天计划有整体认识；截断控制 token
    const fullPlan = input.fullPlanMarkdown?.trim() ? input.fullPlanMarkdown.trim().slice(0, 3000) : ''
    // 联网搜索（两段式）：先让 AI 决定搜索词，再检索必应；结果注入 prompt（URL 来自真实搜索结果，AI 不得编造）
    let searchNote = ''
    if (input.search) {
      const query = await deriveSearchQuery(input.instruction, input.item.text, context, opts?.signal)
      const hits = await searchWeb(query)
      if (hits.length > 0) {
        searchNote =
          '\n网络搜索结果（必应实时检索，供挑选真实资料）：\n' +
          hits
            .map((r, i) => `${i + 1}. ${r.title} — ${r.url}${r.summary ? `\n   ${r.summary.slice(0, 100)}` : ''}`)
            .join('\n') +
          '\n若用户指令涉及找文章/资料/链接，请从以上结果中挑选最合适的 1 条：标题写入计划 text，真实 URL 写入该条 note；不要编造搜索结果中不存在的链接。'
      } else {
        searchNote = '\n联网搜索未找到相关结果，请如实告知用户未找到合适的文章。'
      }
    }
    const systemPrompt =
      `你是「FishNote」的计划助手。今天是${today}。用户正在「今日计划」卡片中对一条计划进行对话式修改。\n` +
      `今日计划全量（供参考）：\n${context || '（空）'}\n\n` +
      (fullPlan ? `今日计划完整笔记（含摘要，供整体理解当天计划）：\n${fullPlan}\n\n` : '') +
      `用户当前选中的条目：${input.item.text}（优先级 ${input.item.priority}${input.item.period ? `，时段 ${input.item.period}` : ''}${input.item.note ? `，备注：${input.item.note}` : ''}）\n\n` +
      (input.history.length > 0 ? `对话历史（供连贯修改参考）：\n${historyText}\n\n` : '') +
      `${FISHNOTE_FEATURES_PROMPT}\n\n` +
      '请按用户指令修改选中条目，规则：\n' +
      '1. 先输出一句简短中文说明（50 字内，说明修改思路）\n' +
      '2. 再输出 JSON 代码块 ```plan-json\n[{...}]\n```，数组为修改后的计划条目（1~N 条，替换原条目；多条时按执行顺序排列）。字段：\n' +
      '   - id: 唯一标识（字符串，如 "pi-1"）\n' +
      '   - text: 计划内容（一句清晰可执行的话）\n' +
      '   - done: false\n' +
      '   - order: 序号（从 0 开始递增）\n' +
      '   - priority: "high" | "medium" | "low"\n' +
      '   - period: "morning" | "afternoon" | "evening"（保留原条目的时段；拆分出的子项继承原时段）\n' +
      '   - note: 补充说明或预估耗时（可选）\n' +
      `只修改与指令相关的条目，其余信息（备注、优先级、时段）除非用户要求否则保持原样。${searchNote}\n只输出上述格式。`
    const reply = await callChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input.instruction },
      ],
      opts,
    )
    const { planItems, contentMarkdown } = parsePlanOutput(reply)
    if (planItems.length === 0) throw new Error('AI 未返回有效的计划条目，请重试或换一种说法')
    return { reply: contentMarkdown || '已根据你的指令完成修改。', planItems }
  }

  /* ---------------- IELTS 写作批改 ---------------- */

  async correctWriting(input: CorrectWritingInput, opts?: StreamOptions): Promise<CorrectWritingResult> {
    const systemPrompt = `你是 IELTS 写作批改专家。严格按评分标准对作文进行四维度评分（TR/CC/LR/GRA），每项 0-9。
返回 JSON 包裹在 \`\`\`ielts-write 代码块中：
{
  "score": { "tr": 7, "cc": 6.5, "lr": 7, "gra": 6.5, "total": 6.8 },
  "suggestions": [
    { "original": "原文句子", "suggestion": "修改建议", "explanation": "说明", "category": "tr", "severity": "minor" }
  ],
  "correctedContent": "润色后的完整作文",
  "generalFeedback": "总体评价（中文，100-200字）",
  "summary": "一句话中文概要（不超过30字，概括作文主题与文体，用于列表展示）"
}
参数说明：category 为 tr|cc|lr|gra，severity 为 minor|major|critical。`
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `题目：${input.topic}\n\n作文：${input.content}` },
    ], opts)
    return this._parseWritingResult(reply)
  }

  private _parseWritingResult(reply: string): CorrectWritingResult {
    try {
      const m = reply.match(/```ielts-write\s*\n([\s\S]*?)```/)
      if (m) {
        const parsed = JSON.parse(m[1].trim())
        return {
          score: parsed.score || { tr: 0, cc: 0, lr: 0, gra: 0, total: 0 },
          suggestions: parsed.suggestions || [],
          correctedContent: parsed.correctedContent || '',
          generalFeedback: parsed.generalFeedback || 'AI 评分完成',
          // 模型未输出概要时留空，前端回退显示原标题
          summary: parsed.summary || '',
        }
      }
    } catch { /* fallback */ }
    return {
      score: { tr: 6, cc: 6, lr: 6, gra: 6, total: 6 },
      suggestions: [],
      correctedContent: reply,
      generalFeedback: 'AI 评分完成（JSON 解析失败，显示原始回复）',
      summary: '',
    }
  }

  /* ---------------- IELTS 写作：随机出题 + 范文 ---------------- */

  async generateWritingTopic(input: GenerateWritingTopicInput, opts?: StreamOptions): Promise<WritingTopic> {
    const typeDesc = input.type === 'task1' ? 'Task 1 图表描述题' : 'Task 2 议论文题'
    const excludeHint = input.exclude.length > 0
      ? `\n以下是已出过的题目，必须生成话题与题干都不同的新题（避免雷同）：\n${input.exclude.map((t) => `- ${t}`).join('\n')}`
      : ''
    const systemPrompt = `你是 IELTS 写作出题专家。生成一道贴近真题风格、有代表性的 ${typeDesc}。
返回 JSON 包裹在 \`\`\`ielts-topic 代码块中：
{
  "title": "一句话标题（不超过 30 字，用于列表展示）",
  "description": "完整题目"
}
要求：Task 2 的 description 为完整题干（含观点立场与提问）；Task 1 的 description 为图表场景的具体文字描述（图表类型、对象、时间范围、关键特征）。${excludeHint}`
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `请生成一道 IELTS ${input.type === 'task1' ? 'Task 1' : 'Task 2'} 题目` },
    ], opts)
    return this._parseTopicResult(reply, input.type)
  }

  private _parseTopicResult(reply: string, type: WritingTopicType): WritingTopic {
    try {
      const m = reply.match(/```ielts-topic\s*\n([\s\S]*?)```/)
      if (m) {
        const parsed = JSON.parse(m[1].trim())
        const title = String(parsed.title ?? '').trim()
        const description = String(parsed.description ?? '').trim()
        if (title && description) {
          return { type, title, description }
        }
      }
    } catch { /* fallback */ }
    throw new Error('AI 未返回有效题目，请重试')
  }

  async generateModelAnswer(input: GenerateModelAnswerInput, opts?: StreamOptions): Promise<string> {
    const isTask1 = input.type === 'task1'
    const systemPrompt = `你是 IELTS 写作范文专家，按 8.5-9.0 分标准写一篇${isTask1 ? 'Task 1 图表描述' : 'Task 2 议论文'}范文。
要求：结构清晰（引言-主体-结论），Task 2 明确立场并展开论证；词汇多样、句式复杂多变；直接输出范文正文，不要任何前后缀或解释说明。`
    return callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: isTask1
        ? `图表题：${input.topic}\n请写 Task 1 范文（约 150-180 词）：概述总体趋势 + 2-3 个关键数据对比，使用数据比较句式。`
        : `题目：${input.topic}\n请写 Task 2 范文（250-350 词）。` },
    ], opts)
  }

  /* ---------------- IELTS 词汇生成 ---------------- */

  async generateVocabList(input: GenerateVocabInput, opts?: StreamOptions): Promise<VocabItem[]> {
    const diffHint = input.difficulty === 'easy' ? '四级核心词' : input.difficulty === 'medium' ? '雅思 6-7 分高频词' : '雅思 7.5+ 学术词汇'
    const excludeHint = input.excludeWords?.length ? `排除以下词（太简单）：${input.excludeWords.join(', ')}` : ''
    const systemPrompt = `你是 IELTS 词汇老师。从文章中挑选 ${input.count || 8} 个${diffHint}。${excludeHint}
返回纯 JSON 数组（不要代码块包裹），每项含：word, phonetic(音标), meaning(中文释义), exampleSentence(文章原文例句), difficulty("${input.difficulty}")`
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: input.text },
    ], opts)
    return this._parseVocabList(reply, input.difficulty)
  }

  private _parseVocabList(reply: string, difficulty: VocabItem['difficulty']): VocabItem[] {
    try {
      const json = reply.replace(/```json\s*|```/g, '').trim()
      const arr = JSON.parse(json)
      if (Array.isArray(arr)) {
        return arr.map((item, i) => ({
          id: `ov-${i}-${Date.now()}`,
          word: item.word || 'unknown',
          phonetic: item.phonetic || '',
          meaning: item.meaning || '',
          exampleSentence: item.exampleSentence || '',
          tag: 'IELTS',
          starred: false,
          mastery: 0,
          nextReview: new Date().toISOString(),
          difficulty,
          sourceText: item.exampleSentence || '',
          createdAt: new Date().toISOString(),
        }))
      }
    } catch { /* fallback */ }
    return []
  }

  /* ---------------- IELTS 学习计划生成 ---------------- */

  async generateStudyPlan(input: GenerateStudyPlanInput, opts?: StreamOptions): Promise<StudyPlanGroup[]> {
    const { currentScore, targetScore, examDate, weeklyHours } = input
    // 必须告诉模型「今天」与剩余备考时长：LLM 不知道当前日期，否则会按
    // 默认周期（约 15 周）规划，与用户实际考试日期脱节
    const today = format(new Date(), 'yyyy-MM-dd')
    const examTs = new Date(examDate).getTime()
    const remainingDays = Number.isFinite(examTs) ? Math.max(0, Math.ceil((examTs - Date.now()) / 86400000)) : 45
    const remainingWeeks = Math.max(1, Math.ceil(remainingDays / 7))
    const phaseRule =
      remainingWeeks <= 2
        ? `仅剩约 ${remainingWeeks} 周：只安排 1-2 个冲刺阶段，以真题模拟与查漏补缺为主`
        : remainingWeeks <= 6
          ? `剩余约 ${remainingWeeks} 周：安排 3 个阶段（基础夯实 / 强化突破 / 冲刺模拟）`
          : `剩余约 ${remainingWeeks} 周：安排 4 个阶段（基础 / 强化 / 提升 / 冲刺）`
    const systemPrompt = `你是 IELTS 学习规划师。今天是 ${today}，用户考试日期 ${examDate}，距考试约 ${remainingDays} 天（约 ${remainingWeeks} 周）。用户当前 ${currentScore} 分，目标 ${targetScore} 分，每周 ${weeklyHours}h。
${phaseRule}。各阶段标题中的周数区间必须落在 ${today} 起的剩余 ${remainingWeeks} 周内，且各阶段周数之和约等于 ${remainingWeeks} 周，不得按更长的备考周期规划。每阶段含 4-6 个 PlanItem。
每条 item 必须填 dueDate（ISO 格式 yyyy-MM-dd，今天及以后，最晚不超过考试前一天）：按所属阶段标题中的周数区间分配日期，第 1 周从 ${today} 起算，同一阶段内的条目分散到该阶段内不同的日期，不要全部挤在同一天。
返回纯 JSON 数组（不要代码块包裹）：
[{
  "title": "🎯 强化突破（第 3-5 周）",
  "description": "当前 6.0 → 目标 7.5，每周 10h，持续 3 周",
  "items": [{
    "id": "sp-0", "text": "每日听力练习 30 分钟", "done": false, "order": 0, "priority": "high",
    "note": "BBC / Cambridge 真题", "planType": "ielts", "dueDate": "2026-08-17",
    "category": "listening", "durationMinutes": 30, "description": "重点训练 Section 3-4"
  }]
}]`
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `请生成完整学习计划` },
    ], opts)
    return this._parseStudyPlan(reply)
  }

  private _parseStudyPlan(reply: string): StudyPlanGroup[] {
    try {
      const json = reply.replace(/```json\s*|```/g, '').trim()
      const arr = JSON.parse(json)
      if (Array.isArray(arr)) {
        return arr.map((g) => ({
          id: g.id || `spg-${Date.now()}`,
          title: g.title || '',
          description: g.description || '',
          items: (g.items || []).map((item: Record<string, unknown>) => ({
            id: (item.id as string) || '',
            text: (item.text as string) || '',
            done: (item.done as boolean) || false,
            order: (item.order as number) || 0,
            priority: (item.priority as PlanItem['priority']) || 'medium',
            note: (item.note as string) || '',
            planType: (item.planType as PlanItem['planType']) || 'ielts',
            dueDate: (item.dueDate as string) || undefined,
            category: (item.category as PlanItem['category']),
            durationMinutes: (item.durationMinutes as number),
            description: (item.description as string),
          })),
          createdAt: g.createdAt || new Date().toISOString(),
        }))
      }
    } catch { /* fallback */ }
    return []
  }
}

export const openaiProvider = new OpenAIProvider()
