/**
 * OpenAI 兼容 Chat Completions Provider（fetch + SSE 流式）。
 * 读取 useSettingsStore 中的 baseURL / apiKey / model / temperature。
 */
import { format } from 'date-fns'
import type { NoteSource, DailyStyle, ThinkingStep, CorrectWritingInput, CorrectWritingResult, GenerateVocabInput, VocabItem, GenerateStudyPlanInput, StudyPlanGroup, PlanItem, KnowledgeDraft, KnowledgeLevel, WritingTopic, WritingTopicChart, WritingTopicType, GenerateWritingTopicInput, GenerateModelAnswerInput, ModelEssayAnalysisItem, AnalyzeModelEssayInput, SpeakingTopic, GenerateSpeakingTopicInput, GradeSpeakingInput, GradeSpeakingResult, SpeakingAssistInput, GenerateSpeakingKeySentencesInput } from '@/types'
import { KNOWLEDGE_LEVELS, DEFAULT_KNOWLEDGE_LEVEL } from '@/types'
import type {
  AIChatMessage,
  AIProvider,
  AnalyzeScreenshotInput,
  AnalyzeScreenshotResult,
  AskOptions,
  AskResult,
  ExtractKnowledgeInput,
  GenerateReportInput,
  PolishSpeechInput,
  PolishSpeechResult,
  PolishTextInput,
  PolishTextResult,
  RefinePlanItemInput,
  RefinePlanItemResult,
  StreamOptions,
  StructureOptions,
  SuggestPolishDirectionsInput,
  SuggestPolishDirectionsResult,
} from './provider'
import { isAbortError } from './provider'
import { buildAIHeaders } from './opencodeSession'
import { retrieveNotes } from './mockEngine'
import { addDaysToKey, dateKey, parseDateKey } from '@/lib/date'
import { parsePlanOutput } from '@/lib/plan'
import { buildSearchQuery, searchWeb } from '@/lib/search'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useStatsStore } from '@/store/useStatsStore'
import { loadLocalPrefs } from '@/pages/settings/localPrefs'

function cfg() {
  return useSettingsStore.getState().ai
}

/**
 * 宽容解析口语子分：接受数字或数字字符串（"6"、"6.0"、"6,5"、"6.5" 均可），
 * 就近取 0.5 档并钳制到 4–9；无效返回 NaN（由调用方过滤）。
 * 原因：模型对 JSON 中的数值经常输出字符串、整数或轻微越界（如发音 4.0），
 * 严格按 number + [4.5,9] 校验会把整项维度滤掉，导致四个维度卡片缺失。
 */
function normalizeBandScore(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(String(v ?? '').trim().replace(/[，,]/g, '.'))
  if (!Number.isFinite(n) || n < 4 || n > 9.5) return Number.NaN
  return Math.min(9, Math.max(4, Math.round(n * 2) / 2))
}

/** 规范化总分档位显示：数字/数字字符串 → 一位小数（"6" → "6.0"、6.5 → "6.5"），非法保持原样 */
function formatBandHint(v: unknown): string {
  const raw = String(v ?? '').trim()
  const n = Number(raw)
  return Number.isFinite(n) && raw !== '' ? n.toFixed(1) : raw
}

/**
 * 从模型回复中提取第一个平衡的 JSON 对象文本（忽略字符串内的括号）。
 * 模型经常不按契约把 JSON 放进指定代码块，或前后混入说明文字，裸扫描兜底。
 */
function extractJsonObjectText(text: string): string | null {
  const start = text.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null // 未闭合（截断）→ 交给调用方重试
}

/**
 * 修复模型 JSON 的两类高频格式漂移后再 parse：
 * 1. 字符串值内出现未转义的换行/制表符（Task 1 图表描述多段时尤其常见）；
 * 2. 尾随逗号（",}" / ",]"）。
 */
function tryParseLooseJson(text: string): Record<string, unknown> | null {
  const candidates = [text]
  // 字符串内控制字符转义（逐字符扫描，只在引号内替换）
  let inStr = false
  let esc = false
  let fixed = ''
  for (const ch of text) {
    if (inStr) {
      if (esc) { esc = false; fixed += ch; continue }
      if (ch === '\\') { esc = true; fixed += ch; continue }
      if (ch === '"') { inStr = false; fixed += ch; continue }
      if (ch === '\n') { fixed += '\\n'; continue }
      if (ch === '\r') { fixed += ''; continue }
      if (ch === '\t') { fixed += '\\t'; continue }
      fixed += ch
      continue
    }
    if (ch === '"') inStr = true
    fixed += ch
  }
  candidates.push(fixed, fixed.replace(/,\s*([}\]])/g, '$1'))
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>
    } catch { /* 试下一个候选 */ }
  }
  return null
}

/**
 * 多策略解码出题回复：契约块 ```ielts-topic → 任意代码块 → 裸 JSON 平衡扫描。
 * 任一策略解析成功即返回；全部失败返回 null（调用方自动重试一次）。
 */
function decodeTopicReply(reply: string): Record<string, unknown> | null {
  const fenced = [...reply.matchAll(/```[a-z-]*\s*\n?([\s\S]*?)```/gi)].map((m) => m[1])
  for (const seg of [...fenced, reply]) {
    const objText = seg.includes('{') ? (seg.trim().startsWith('{') ? seg.trim() : extractJsonObjectText(seg)) : null
    if (!objText) continue
    const parsed = tryParseLooseJson(objText)
    if (parsed && ('title' in parsed || 'description' in parsed)) return parsed
  }
  return null
}

/** 规范化 Task 1 配图数据：结构不合法（kind 不支持/数据不足）时整体丢弃，只展示题干 */
function normalizeTopicChart(raw: unknown): WritingTopicChart | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const o = raw as Record<string, unknown>
  const kind = ['line', 'bar', 'pie', 'table', 'process', 'map'].includes(String(o.kind))
    ? (String(o.kind) as WritingTopicChart['kind'])
    : undefined
  if (!kind) return undefined

  /* 流程图 / 地图：只看 steps（有序要点），无数值 */
  if (kind === 'process' || kind === 'map') {
    const steps = Array.isArray(o.steps)
      ? o.steps.map((s) => String(s).trim()).filter(Boolean).slice(0, 8)
      : []
    if (steps.length < 3) return undefined
    return { kind, steps: steps.map((s) => s.slice(0, 160)) }
  }

  /* 数据图（line/bar/pie/table）：categories × series */
  const categories = Array.isArray(o.categories)
    ? o.categories.map((c) => String(c).trim()).filter(Boolean).slice(0, 10)
    : []
  if (categories.length < 2) return undefined
  const series = (Array.isArray(o.series) ? o.series : [])
    .slice(0, 6)
    .map((s) => {
      const so = (s ?? {}) as Record<string, unknown>
      const name = String(so.name ?? '').trim() || 'Data'
      const rawVals = Array.isArray(so.values) ? so.values : []
      // values 与 categories 一一对齐，非法数值落 0（避免错位）
      const values = categories.map((_c, i) => {
        const n = Number(rawVals[i])
        return Number.isFinite(n) ? n : 0
      })
      return { name: name.slice(0, 30), values }
    })
    .filter((s) => s.name.length > 0)
  if (series.length === 0) return undefined
  const unitRaw = String(o.unit ?? '').trim()
  return {
    kind,
    unit: unitRaw ? unitRaw.slice(0, 12) : undefined,
    categories,
    // pie 最多两个系列（两年份/两地区对比双饼）
    series: kind === 'pie' ? series.slice(0, 2) : series,
  }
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
    // opencode 等网关要求稳定的 x-opencode-session，统一由 buildAIHeaders 注入
    headers: buildAIHeaders(baseURL, apiKey),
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
 * 计划生成的 system prompt。
 * 契约见 docs/aegis/specs/2026-10-26-quick-capture-plan-confirm-redesign.md §4：
 * - 事项严格 1:1：不新增用户没提的事，也不替用户安排日期
 * - 相对日期/区间以「今天」为锚换算成本地日期键；区间最宽 14 天，超宽只留开始日并把绝对截止日写进 text
 * - 简洁档只有一级条目（全中优、无步骤/备注/摘要）；详细档可补执行步骤与备注，开头一句事实性摘要
 * 换算边界（明天/下周/本周日/月末）直接写死具体日期键，减少模型自己算星期几 / 月末的误差。
 */
function buildPlanSystemPrompt(today: string, todayKey: string, style: DailyStyle): string {
  const todayDate = parseDateKey(todayKey)
  // 一周以周一为起点：ISO 星期（周一 1 … 周日 7）
  const isoWeekday = todayDate.getDay() === 0 ? 7 : todayDate.getDay()
  const tomorrowKey = addDaysToKey(todayKey, 1)
  const dayAfterKey = addDaysToKey(todayKey, 2)
  const dayAfterNextKey = addDaysToKey(todayKey, 3)
  const weekEndKey = addDaysToKey(todayKey, 7 - isoWeekday)
  const nextMondayKey = addDaysToKey(todayKey, 8 - isoWeekday)
  const nextSundayKey = addDaysToKey(nextMondayKey, 6)
  const monthEndKey = dateKey(new Date(todayDate.getFullYear(), todayDate.getMonth() + 1, 0))
  const fence = '```'
  const outputLead = style === 'detailed' ? '开头先写一句 40 字以内的事实性摘要，再接一个' : '只输出一个'

  return `你是「FishNote」的计划整理助手。今天是 ${today}（日期键 ${todayKey}）。
任务：把用户随手写下的一段话整理成计划条目。你只负责理解与补齐字段，不替用户规划人生。

【铁律】
1. 事项数 = 用户原话里能独立完成的事情数，严格 1:1。不新增用户没提的事（包括「复盘」「整理」「准备」「总结」这类衍生项）。
2. 日期只能来自用户原话。text 里不保留「明天/后天/下周」等相对时间词——日期一律落到 planDate。
3. 不编造用户没说的事实（地点、公司、工具、人数、金额、建议、判断）。步骤里可以补执行过程，但不得补事实与判断。

【日期换算】今天 = ${todayKey}；明天 = ${tomorrowKey}、后天 = ${dayAfterKey}、大后天 = ${dayAfterNextKey}；这周X / 下周X 以周一为一周起点；
明后两天 → planDate=${tomorrowKey}、planDateEnd=${dayAfterKey}；下周 / 下一周 → ${nextMondayKey} 到 ${nextSundayKey}；本周 / 这周 → ${todayKey} 到 ${weekEndKey}；
月底 / 本月 → ${todayKey} 到 ${monthEndKey}；明确的「11月3日」「11月3日到5日」按字面；用户说的日期已过 → 一律归今天 ${todayKey}；
没有任何日期线索 → planDate=${todayKey}。
区间跨度不得超过 14 天；超过（本月 / 下月 / 今年）→ 只给 planDate=${todayKey}，把绝对截止日写进 text 末尾（如「（11月30日前）」）。
区间类要求（「这周内写完 X」「下周三前交 Y」）→ planDate=${todayKey}，绝对截止日写进 text 末尾括号。

【字段】id / text（保留用户说过的限定条件）/ planDate（必填）/ planDateEnd（仅区间）/
priority（high|medium|low）/ period（morning|afternoon|evening，仅用户明说才填）/ note（仅详细档）/
steps（仅详细档，2~4 条 {id,text,done:false}，不得引入其他事项与日期）

【详略】
- 简洁：只输出一级条目；不输出 steps、note 留空、不写摘要；priority 一律 medium
- 详细：可补 steps；note 可写「预估 X 分钟」或执行建议；开头一句 ≤40 字事实性摘要（不写「我帮你安排了」）

【禁止】按「工作 / 学习 / 生活」模板塞任务；把一条计划拆成多条；给用户没说的事安排日期。

【示例】
输入：明天看一下 boss 直聘上的 deepseek 职位信息，主要是了解职位情况以及一个完整的 ai 项目的分工情况
简洁输出：
${fence}plan-json
[{"id":"pi-1","text":"了解 Boss 直聘上 DeepSeek 职位情况与 AI 项目分工","planDate":"${tomorrowKey}","priority":"medium"}]
${fence}
详细输出：先写摘要「明天调研 DeepSeek 岗位与 AI 项目分工」，再输出同一条目 + steps：
${fence}plan-json
[{"id":"pi-1","text":"了解 Boss 直聘上 DeepSeek 职位情况与 AI 项目分工","planDate":"${tomorrowKey}","priority":"medium","note":"预估 45 分钟","steps":[{"id":"ps-1","text":"浏览 DeepSeek 及相关岗位 JD","done":false},{"id":"ps-2","text":"记录岗位职责/技能要求/薪资范围","done":false},{"id":"ps-3","text":"梳理大模型项目的角色分工","done":false}]}]
${fence}

输入：明后两天收拾房间，把书桌和衣柜整理一下
输出：
${fence}plan-json
[{"id":"pi-1","text":"收拾房间：整理书桌和衣柜","planDate":"${tomorrowKey}","planDateEnd":"${dayAfterKey}","priority":"medium"}]
${fence}

输入：下周准备面试，主要复习算法和项目经历
输出：
${fence}plan-json
[{"id":"pi-1","text":"准备面试：复习算法与项目经历","planDate":"${nextMondayKey}","planDateEnd":"${nextSundayKey}","priority":"medium"}]
${fence}

输出格式：${outputLead} ${fence}plan-json 代码块（JSON 数组），元素字段见【字段】。只输出该格式，不要额外解释。`
}

/** Vision 单次请求硬超时（毫秒）：避免挂死拖垮全局 AI 串行队列 */
const VISION_TIMEOUT_MS = 45_000
/**
 * Vision 单次响应的 token 上限。
 * 不能用 1000：推理型模型（MiMo / o 系列 / R1 类）会先把 token 全部烧在 reasoning_content 上，
 * 正文还没开始写就被 max_tokens 截断，表现为「HTTP 200 但 content 为空」。
 */
const VISION_MAX_TOKENS = 2048

/**
 * 把视觉接口的失败翻译成可执行的建议。
 * 最高频的两种：模型不支持图像输入（如纯文本主模型）、图片过大被拒收 —— 原始 body
 * 往往是英文 JSON，直接透出对用户没有指导意义。
 */
function describeVisionFailure(status: number, body: string, model: string): string {
  const t = body.slice(0, 200)
  if (/does not support image|not support.{0,20}image|image.{0,20}not support|不支持.{0,6}图(片|像)|multimodal/i.test(body)) {
    return `当前模型「${model}」不支持图像输入，自动记录的视觉分析会全部失败，请在「AI 供应商」中改用支持视觉的模型。原始响应：${t}`
  }
  if (status === 401) return `API Key 无效或已过期。原始响应：${t}`
  if (status === 404) return `接口不存在，请检查 Base URL（应到 /v1 为止）或模型名是否正确。原始响应：${t}`
  if (status === 413) return `图片过大被拒收。原始响应：${t}`
  if (status === 429) return `触发供应商限流，请稍后重试或降低记录频率。原始响应：${t}`
  return t
}

/**
 * Vision 响应形状。除标准 content 外，还要看三处：
 * - finish_reason：`length` = 被 max_tokens 截断（推理模型最常见）；
 * - message.reasoning_content：推理型模型把思考放这里，正文可能为空；
 * - usage.completion_tokens_details.reasoning_tokens：量化「token 被推理吃掉多少」。
 */
interface VisionChatResponse {
  choices?: Array<{
    finish_reason?: string
    message?: { content?: string | null; reasoning_content?: string | null; refusal?: string | null }
  }>
  usage?: { completion_tokens?: number; completion_tokens_details?: { reasoning_tokens?: number } }
  error?: { message?: string; type?: string }
}

export const SCREENSHOT_SYSTEM_PROMPT_ZH = `根据当前电脑屏幕截图，记录此刻正在进行的工作活动。

核心目标：
1. 尽可能记录有日报价值的工作内容。
2. 保留工作主题、任务名称、项目方向、需求内容、技术问题、交付物、进展、待办。
3. 保护员工隐私：不记录私人聊天细节，不记录联系人身份，不记录账号、密钥、完整链接等敏感信息。
4. 不要因为隐私保护而把所有内容都写成空泛描述。只需要脱敏"身份信息"和"敏感字段"，工作任务本身要尽量保留。

优先级：
1. 隐私与敏感信息脱敏
2. 保留工作任务信息
3. 准确描述当前活动
4. 简洁输出

你应该记录什么：
1. 当前正在做的具体工作任务。
2. 当前正在阅读、编辑、核对、调试、整理、沟通的内容主题。
3. 当前任务属于哪个工作方向，例如：产品设计、代码开发、运营分析、数据复盘、客户支持、项目管理、日报整理、资料研究等。
4. 能用于日报的具体进展。
5. 如果是在聊天工具里处理工作，要提取"工作事项"和"任务含义"，但不要复述聊天原文。

你不应该记录什么：
1. 不要描述桌面壁纸、系统状态栏、时间、电量、天气、Dock、任务栏等无关信息。
2. 不要输出联系人昵称、群名、备注名、头像文字、账号名。
3. 不要逐字复述聊天消息。
4. 不要输出私人聊天细节。
5. 不要输出手机号、邮箱、身份证、银行卡、地址、验证码、密码、Token、API Key、Cookie。
6. 不要输出客户个人身份、员工个人身份、具体薪酬绩效、敏感财务明细。

关于聊天和沟通界面的处理：
如果截图中出现微信、飞书、钉钉、Slack、Telegram、邮件、私信、群聊、文件传输助手、评论区等沟通界面：
允许输出：沟通的工作主题/任务方向/可识别的工作需求待办结论文件用途。
禁止输出：联系人是谁/群名是什么/对方原话/聊天逐字内容/完整链接账号等。

示例：
如果截图里聊天内容是："做一个 ios 的原生 app 原型"
可以输出："正在整理或沟通 iOS 原生 App 原型设计相关任务。"
如果截图里聊天内容是："做海龟策略回测"
可以输出："正在处理量化交易策略回测相关任务。"
如果截图里聊天内容是私人闲聊：只输出："当前包含私人沟通内容，具体内容已脱敏，不纳入日报。"
输出要求：内容要对日报有用；允许保留工作任务细节；不要泄露敏感字段；不要逐字复述；不要输出无关桌面环境；不要编造；隐私与工作冲突时优先保留脱敏后的工作事项。输出格式：只输出 1-2 句工作摘要（60 字以内），不要分段、不要列表、不要引导语、不要提及"截图""屏幕"字样。`;

export function buildScreenshotUserPrompt(app?: string, windowTitle?: string): string {
  if (app) {
    const ctx = [`【当前活跃应用】${app}`]
    if (windowTitle) ctx.push(`【当前窗口标题】${windowTitle}`)
    return ctx.join("\n") + "\n\n请重点分析上述活跃应用窗口中的工作内容，其他窗口仅作辅助参考。窗口标题可帮你判断具体在操作哪个文件/网页/对话场景，但不要逐字复述标题内容，也不要泄露其中的账号/路径等敏感信息。用中文描述当前正在进行的工作活动。"
  }
  return "请分析这张屏幕截图，用中文描述当前正在进行的工作活动。"
}

/**
 * 多策略 JSON 数组解析：AI 经常在 JSON 外包裹 ```json 代码块、
 * 附加解释文字、或返回格式不完全合规的响应。
 * 依次尝试：直接解析 → 去代码块 → 正则提取 [...] → 逐行提取。
 */
function parseJsonArray(text: string, expectedLen: number): string[] | null {
  // 策略 1：直接解析（AI 完全合规时）
  try {
    const arr = JSON.parse(text.trim())
    if (Array.isArray(arr) && arr.length === expectedLen) return arr
  } catch { /* continue */ }

  // 策略 2：去掉 ```json ... ``` 代码块后解析
  const stripped = text.replace(/```json\s*|```/g, '').trim()
  try {
    const arr = JSON.parse(stripped)
    if (Array.isArray(arr) && arr.length === expectedLen) return arr
  } catch { /* continue */ }

  // 策略 3：用正则提取第一个 [...] JSON 数组（处理 "以下是翻译：[...]" 这类前缀）
  const arrayMatch = stripped.match(/\[[\s\S]*\]/)
  if (arrayMatch) {
    try {
      const arr = JSON.parse(arrayMatch[0])
      if (Array.isArray(arr) && arr.length === expectedLen) return arr
    } catch { /* continue */ }
  }

  // 策略 4：尝试从每行提取独立的 JSON 字符串（处理每行一个翻译的情况）
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  const fromLines = lines
    .map((l) => {
      try { return JSON.parse(l) } catch { return null }
    })
    .filter((v): v is string => typeof v === 'string')
  if (fromLines.length === expectedLen) return fromLines

  return null
}

class OpenAIProvider implements AIProvider {
  readonly name = 'openai' as const

  chat(messages: AIChatMessage[], opts?: StreamOptions): Promise<string> {
    return callChat(messages, opts)
  }

  structure(raw: string, opts?: StructureOptions): Promise<string> {
    const today = format(new Date(), 'yyyy年M月d日')
    // 计划条目要按日期归属，prompt 里需要本地日期键（yyyy-MM-dd）作换算锚点
    const todayKey = dateKey()
    const isMemo = opts?.target === 'memo'
    const isPlan = opts?.target === 'plan'
    const isDetailed = opts?.style === 'detailed'
    const prefs = loadLocalPrefs()

    let systemPrompt: string
    if (isPlan) {
      systemPrompt = buildPlanSystemPrompt(today, todayKey, opts?.style ?? 'concise')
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
        { role: 'user', content: `日期范围：${input.dateRange.start} ~ ${input.dateRange.end}\n\n${material}${input.extraContext ? `\n\n${input.extraContext}` : ''}` },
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

  /* ---------------- 截屏视觉分析 ---------------- */

  async analyzeScreenshot(input: AnalyzeScreenshotInput, opts?: StreamOptions): Promise<AnalyzeScreenshotResult> {
    const { baseURL, apiKey, model } = cfg()
    if (!apiKey.trim()) throw new Error('请先在「设置 → AI 供应商」中填写 API Key')
    const systemPrompt = SCREENSHOT_SYSTEM_PROMPT_ZH
    const userText = buildScreenshotUserPrompt(input.app, input.windowTitle)
    // 组装多模态消息：文本 + image_url
    const messages: Array<{ role: string; content: unknown }> = [
      { role: 'system', content: systemPrompt },
      {
        role: 'user',
        content: [
          { type: 'text', text: userText },
          { type: 'image_url', image_url: { url: input.dataUrl } },
        ],
      },
    ]
    // 硬超时：自动记录的 Vision 走全局串行队列，一次挂死会把日报 AI 总结一起堵住
    const ctrl = new AbortController()
    const timer = window.setTimeout(() => ctrl.abort(), VISION_TIMEOUT_MS)
    const relayAbort = () => ctrl.abort()
    opts?.signal?.addEventListener('abort', relayAbort)
    // 直接 fetch（非 SSE，截图分析为单次返回）
    let res: Response
    try {
      res = await fetch(`${baseURL.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST',
        // 自动记录自成一条会话（scope=capture）：会话稳定才能吃到网关的路由亲和与 prompt 缓存
        headers: buildAIHeaders(baseURL, apiKey, 'capture'),
        body: JSON.stringify({ model, messages, max_tokens: VISION_MAX_TOKENS, stream: false }),
        signal: ctrl.signal,
      })
    } catch (e) {
      if (opts?.signal?.aborted) throw e
      if (ctrl.signal.aborted) {
        throw new Error(`Vision 请求超时（${VISION_TIMEOUT_MS / 1000}s 无响应），请检查网络或供应商可用性`)
      }
      throw e
    } finally {
      window.clearTimeout(timer)
      opts?.signal?.removeEventListener('abort', relayAbort)
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '')
      throw new Error(`Vision 请求失败（${res.status}）：${describeVisionFailure(res.status, t, model)}`)
    }
    // 先取文本再解析：非 JSON 响应（网关 HTML 错误页、被中间层改写）原先只会抛一句
    // 无信息量的 JSON 解析错误，日志里完全看不出发生了什么
    const raw = await res.text()
    let json: VisionChatResponse
    try {
      json = JSON.parse(raw) as VisionChatResponse
    } catch {
      throw new Error(`Vision 返回非 JSON（HTTP ${res.status}）：${raw.slice(0, 200) || '（空响应体）'}`)
    }
    const choice = json.choices?.[0]
    const content = choice?.message?.content?.trim()
    if (content) return { summary: content, provider: 'openai', model }

    // ===== 正文为空：把「为什么空」查清楚，别再抛一句没有信息量的「Vision 返回为空」=====
    const reasoning = choice?.message?.reasoning_content?.trim()
    const finish = choice?.finish_reason ?? 'unknown'
    const completionTokens = json.usage?.completion_tokens ?? 0
    const reasoningTokens = json.usage?.completion_tokens_details?.reasoning_tokens ?? 0
    if (reasoning && finish === 'length') {
      throw new Error(
        `Vision 正文为空：模型把 ${reasoningTokens || completionTokens} 个 token 全用在推理上，` +
        `被 max_tokens(${VISION_MAX_TOKENS}) 截断（finish_reason=length）。` +
        '该模型是推理型模型，不适合做逐条截屏摘要，请在「设置 → AI 供应商」改用支持视觉的非推理模型。',
      )
    }
    // 正文空但推理通道有内容：部分网关把答案整体放在 reasoning_content，直接采用
    if (reasoning) return { summary: reasoning, provider: 'openai', model }
    if (choice?.message?.refusal) {
      throw new Error(`Vision 被模型拒绝（${finish}）：${choice.message.refusal.slice(0, 200)}`)
    }
    if (json.error?.message) {
      throw new Error(`Vision 返回空正文（HTTP ${res.status}）：${json.error.message.slice(0, 200)}`)
    }
    throw new Error(
      `Vision 返回空正文（finish_reason=${finish}，completion_tokens=${completionTokens}）：` +
      '模型未输出任何内容。最常见原因是该模型不支持图像输入，或网关丢弃了多模态消息 —— ' +
      '请在「设置 → AI 供应商 → 测试连接」跑一次视觉探针确认。',
    )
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
      '隐私脱敏（优先级高于信息保留）：\n' +
      '- 不输出联系人昵称/群名/账号、手机号、邮箱、身份证、银行卡、地址、验证码、密码、Token、API Key、Cookie、完整链接/订单号\n' +
      '- 不逐字复述聊天原文：若素材含微信/飞书/钉钉/Slack/邮件等沟通内容，只提炼「工作主题/任务方向/待办结论」，不写对方原话\n' +
      '- 私人闲聊（家庭/情感/生活琐事）只概括为「私人沟通已脱敏，不纳入知识」\n' +
      '- 脱敏后仍尽量保留可执行的工作要点，不要因脱敏而把内容写成空泛描述\n' +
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

  /* ---------------- 口语语音识别修复 ---------------- */

  async polishSpeech(input: PolishSpeechInput, opts?: StreamOptions): Promise<PolishSpeechResult> {
    const systemPrompt = `你是英语口语练习的语音识别修复助手。考生正在进行 IELTS Speaking Part 1 练习，通过语音输入回答问题。
你的任务是修复语音识别产生的错误，同时保留说话者的真实表达意图。

修复范围（仅限以下类型，不要改变句子意思或风格）：
- 语音识别错误（如 "sevent" → "student"、"wash" → "watch"）
- 口胡/重复词（如 "I I I went" → "I went"）
- 无意义填充词（um, uh, er, ah, you know）的残留
- 断断续续导致的不完整句子碎片
- 明显的语法断裂（因犹豫/改口导致的半截句子）

不要做的事：
- 不要改变用词风格或句式结构
- 不要添加内容或美化表达
- 不要纠正口音导致的拼写（如 "wanna" 保留）
- 不要改变说话者的意思

输出格式（严格 JSON，不要代码块包裹）：
{"polished": "修复后的完整文本", "hasChanges": true/false}

hasChanges = false 表示原文无需修改。`

    const userMsg = `话题：${input.topic}\n题目：${input.question}\n\n语音输入原文：\n${input.answer}`

    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userMsg },
    ], opts)

    // 宽容解析 JSON
    try {
      const jsonMatch = reply.match(/\{[\s\S]*\}/)
      if (jsonMatch) {
        const obj = JSON.parse(jsonMatch[0])
        const polished = String(obj.polished ?? input.answer).trim()
        const hasChanges = polished !== input.answer.trim()
        return { polished, hasChanges }
      }
    } catch { /* 解析失败兜底 */ }
    return { polished: input.answer, hasChanges: false }
  }

  /* ---------------- 计划单条 AI 完善 ---------------- */

  async refinePlanItem(input: RefinePlanItemInput, opts?: StreamOptions): Promise<RefinePlanItemResult> {
    const today = format(new Date(), 'yyyy年M月d日')
    // 条目日期以本地日期键传递（yyyy-MM-dd）：AI 需保留原日期，改日期时也按日期键换算
    const todayKey = dateKey()
    const tomorrowKey = addDaysToKey(todayKey, 1)
    const dayAfterKey = addDaysToKey(todayKey, 2)
    const context = input.context
      .map((pi, i) => {
        const steps = pi.steps?.length ? `（步骤：${pi.steps.map((st) => st.text).join('；')}）` : ''
        return `${i + 1}. [${pi.priority}${pi.period ? `/${pi.period}` : ''} · ${pi.planDate ?? '日期未指定'}${pi.planDateEnd ? `→${pi.planDateEnd}` : ''}] ${pi.text}${pi.note ? `（备注：${pi.note}）` : ''}${steps}`
      })
      .join('\n')
    const historyText = input.history.map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${m.content}`).join('\n')
    // 当前计划完整笔记（含摘要等），让 AI 对当天的计划有整体认识；截断控制 token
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
      `你是「FishNote」的计划助手。今天是${today}（日期键 ${todayKey}）。用户正在「计划」卡片中对一条计划进行对话式修改。\n` +
      `当前计划全量（供参考）：\n${context || '（空）'}\n\n` +
      (fullPlan ? `当前计划完整笔记（含摘要，供整体理解当天计划）：\n${fullPlan}\n\n` : '') +
      `用户当前选中的条目：${input.item.text}（优先级 ${input.item.priority}${input.item.period ? `，时段 ${input.item.period}` : ''}${input.item.note ? `，备注：${input.item.note}` : ''}，日期 ${input.item.planDate ?? '未指定（默认今天）'}${input.item.planDateEnd ? ` 至 ${input.item.planDateEnd}` : ''}${input.item.steps?.length ? `，步骤：${input.item.steps.map((st) => st.text).join('；')}` : ''}）\n\n` +
      (input.history.length > 0 ? `对话历史（供连贯修改参考）：\n${historyText}\n\n` : '') +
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
      '   - planDate: 条目所属日期（"yyyy-MM-dd" 本地日期键；【保留原条目的日期】，只有用户明确要求改日期时才调整；拆分出的子条目继承原日期）\n' +
      '   - planDateEnd: 区间结束日（"yyyy-MM-dd" 本地日期键；仅跨天区间才填，单日不填，保留原条目的区间）\n' +
      '   - steps: 子计划（可选；[{id,text,done:false}]，保留原条目已有的步骤）\n' +
      '3. 日期规则：默认保留原条目日期与区间；用户明确要求改日期时按今天的日期键换算相对日期（明天 = ' + tomorrowKey + '，后天 = ' + dayAfterKey + '），且不得早于今天。\n' +
      '4. 保留 planDateEnd 与 steps：不得因为完善措辞而丢掉区间或步骤；拆分出的子条目继承原条目的 planDate、planDateEnd 与 steps。\n' +
      `只修改与指令相关的条目，其余信息（备注、优先级、时段、日期、区间、步骤）除非用户要求否则保持原样。${searchNote}\n只输出上述格式。`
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

  /* ---------------- 雅思句子润色：方向建议 + 整段润色 ---------------- */

  async suggestPolishDirections(
    input: SuggestPolishDirectionsInput,
    opts?: StreamOptions,
  ): Promise<SuggestPolishDirectionsResult> {
    const systemPrompt = `你是 IELTS 表达教练。用户会输入一段自己写的英文（写作/口语练习中的表达）。请分析这段文字，给出 3~4 个最贴合它的优化方向。
要求：
1. 每个方向为中文标签，2~6 个字，例如：更学术、更地道、更简洁、更正式、词汇升级、拆长句
2. 方向之间不得同义重复，只挑真正对这段文字有意义的优化点
3. 段落过短（不足 8 个字符）或没有明显优化空间时，directions 返回空数组
返回 JSON 包裹在 \`\`\`polish-dir 代码块中：
{
  "directions": ["更学术", "更地道"]
}`
    const reply = await callChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: input.text },
      ],
      opts,
    )
    return this._parsePolishDirections(reply)
  }

  /** 解析方向建议：去重 + 限幅 3~4 个；解析失败静默降级为空数组 */
  private _parsePolishDirections(reply: string): SuggestPolishDirectionsResult {
    try {
      const m = reply.match(/```polish-dir\s*\n([\s\S]*?)```/)
      if (m) {
        const parsed = JSON.parse(m[1].trim())
        const raw: unknown[] = Array.isArray(parsed?.directions) ? parsed.directions : []
        const unique: string[] = []
        for (const d of raw) {
          if (typeof d !== 'string') continue
          const t = d.trim().slice(0, 8)
          if (t && !unique.includes(t)) unique.push(t)
          if (unique.length >= 4) break
        }
        return { directions: unique }
      }
    } catch {
      /* 解析失败静默降级，前端隐藏 chip */
    }
    return { directions: [] }
  }

  async polishText(input: PolishTextInput, opts?: StreamOptions): Promise<PolishTextResult> {
    const target = useIELTSStore.getState().targetScore
    const targetNote = target > 0
      ? `\n用户雅思目标分为 ${target}，词汇/句式升级请朝该分数段水平靠拢（例如 6.5→7 的重点是句式多样性与衔接词）。`
      : ''
    const historyText = input.history
      .map((m) => `${m.role === 'user' ? '用户' : 'AI'}：${m.content}`)
      .join('\n')
    const systemPrompt =
      `你是 IELTS 表达教练。对用户输入的英文段落进行整段润色。\n` +
      `规则（必须全部遵守）：\n` +
      `1. 保留原意与全部信息点，禁止添加原文没有的事实、结论或细节\n` +
      `2. 中等改写自由度：允许句式重组、拆分长句、合并短句、更换连接词、升级词汇；不得改变逻辑顺序与立场\n` +
      `3. polishedText 输出润色后的完整英文段落，覆盖原文全部信息点\n` +
      `4. comment 为中文点评：只针对实际改动点，1~3 条要点，每条 30 字内；几乎无改动时可省略\n` +
      targetNote +
      (historyText ? `\n对话历史（供连贯参考；润色对象始终是用户首次给出的段落）：\n${historyText}` : '') +
      `\n返回 JSON 包裹在 \`\`\`polish-text 代码块中：\n{\n  "polishedText": "润色后的整段英文",\n  "comment": "中文点评（可选）"\n}\n只输出上述格式。`
    const reply = await callChat(
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: `段落：${input.text}\n\n方向/指令：${input.instruction}` },
      ],
      opts,
    )
    return this._parsePolishText(reply)
  }

  /** 解析润色结果；无有效 JSON/空 polishedText 时抛错（前端 toast，不落记录） */
  private _parsePolishText(reply: string): PolishTextResult {
    try {
      const m = reply.match(/```polish-text\s*\n([\s\S]*?)```/)
      if (m) {
        const parsed = JSON.parse(m[1].trim())
        const polished = typeof parsed?.polishedText === 'string' ? parsed.polishedText.trim() : ''
        if (polished) {
          return {
            polishedText: polished,
            comment: typeof parsed?.comment === 'string' ? parsed.comment.trim() : undefined,
          }
        }
      }
    } catch {
      /* fallthrough */
    }
    throw new Error('AI 未返回有效的润色结果，请重试或换一种说法')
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
    const isTask1 = input.type === 'task1'
    const typeDesc = isTask1 ? 'Task 1 图表描述题' : 'Task 2 议论文题'
    const excludeHint = input.exclude.length > 0
      ? `\n以下是已出过的题目，必须生成话题与题干都不同的新题（避免雷同）：\n${input.exclude.map((t) => `- ${t}`).join('\n')}`
      : ''
    // Task 1 需要同步给出与题干一致的图表示意数据，供前端渲染在题干旁
    const chartContract = isTask1
      ? `,
  "chart": {
    "kind": "line",
    "unit": "%",
    "categories": ["2000", "2005", "2010", "2015", "2020"],
    "series": [ { "name": "Underground", "values": [12, 18, 25, 30, 34] }, { "name": "Bus", "values": [38, 33, 28, 24, 21] }, { "name": "Bicycle", "values": [8, 11, 15, 19, 22] } ],
    "steps": ["Step 1 ..."]
  }`
      : ''
    const chartRule = isTask1
      ? `
- Task 1 必须同时输出 chart 字段：与 description 完全一致的合理示意数据。kind 按题意从六类中选择，并在连续出题时轮换类型（不要每次都是折线图）：
  · line 折线图：3-5 条 series 做多对象趋势对比（至少 3 条），categories 为 5-8 个连续时间点；
  · bar 柱状图：1-4 条 series，categories 为 4-8 个分组；
  · pie 饼图：1-2 条 series（单饼，或两年份/两地区对比双饼），每条 3-6 个扇区且各值之和约等于 100；
  · table 表格：categories 为 4-8 个行标签，series 为 1-6 个数据列；
  · process 流程图：categories/series 留空数组，steps 给 4-7 个按先后顺序的英文短句描述完整流程；
  · map 地图题：categories/series 留空数组，steps 给 3-6 条英文要点描述两个时期布局的主要变化。
- series 的 values 个数必须与 categories 一一对应，数值只给纯数字（不带单位符号）；数据走势/分布要能体现 description 概括的关键特征；unit 用简短单位说明（%、hours、km 等）。
- Task 1 的 description 中不要罗列具体数值，只描述图表类型、对象、时间范围与总体趋势（具体数值由图表呈现）。`
      : `
- Task 2 不要输出 chart 字段；description 为完整题干（含观点立场与提问）。`
    const systemPrompt = `你是 IELTS 写作出题专家。生成一道贴近真题风格、有代表性的 ${typeDesc}。
返回 JSON 包裹在 \`\`\`ielts-topic 代码块中：
{
  "title": "一句话标题（不超过 30 字，用于列表展示）",
  "description": "完整题目"${chartContract}
}
要求：${chartRule}${excludeHint}`
    const messages: AIChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `请生成一道 IELTS ${isTask1 ? 'Task 1' : 'Task 2'} 题目` },
    ]
    // 解析失败自动重试一次：模型偶发截断/格式漂移，避免用户看到一次性失败
    try {
      const reply = await callChat(messages, opts)
      return this._parseTopicResult(reply, input.type)
    } catch (err) {
      if (isAbortError(err)) throw err
      const retried = await callChat(messages, opts)
      return this._parseTopicResult(retried, input.type)
    }
  }

  private _parseTopicResult(reply: string, type: WritingTopicType): WritingTopic {
    // 多策略宽容解码：契约块 → 任意代码块 → 裸 JSON（含字符串内换行/尾随逗号修复）
    const parsed = decodeTopicReply(reply)
    if (!parsed) throw new Error('AI 未返回有效题目，请重试')
    const title = String(parsed.title ?? '').trim()
    const description = String(parsed.description ?? '').trim()
    if (!description) throw new Error('AI 未返回有效题目，请重试')
    // 标题缺失时从题干首句截取兜底，不再整体判失败
    const fallbackTitle =
      description.split(/[.\n]/)[0]?.trim().slice(0, 30) || description.trim().slice(0, 30) || 'AI 新题'
    const topic: WritingTopic = { type, title: title || fallbackTitle, description }
    // 仅 Task 1 附带配图；结构不合法时静默丢弃（不影响出题成功）
    if (type === 'task1') {
      const chart = normalizeTopicChart(parsed.chart)
      if (chart) topic.chart = chart
    }
    return topic
  }

  /* ---------------- IELTS 口语：AI 出题 + 表达评分 + 思路提示/答题大纲 ---------------- */

  async generateSpeakingTopic(input: GenerateSpeakingTopicInput, opts?: StreamOptions): Promise<SpeakingTopic> {
    const partDesc = input.part === 'part1' ? 'Part 1 日常问答' : input.part === 'part2' ? 'Part 2 话题卡独白' : 'Part 3 讨论观点'
    const excludeHint = input.exclude.length > 0
      ? `\n以下是已出过的题目，必须生成题干不同的新题（避免雷同）：\n${input.exclude.map((t) => `- ${t}`).join('\n')}`
      : ''
    const systemPrompt = `你是 IELTS 口语出题专家。生成一道贴近真题风格、有代表性的${partDesc}题目。
返回 JSON 包裹在 \`\`\`speaking-topic 代码块中：
{
  "topic": "话题名（不超过 12 字，用于记录归属）",
  "question": "完整题目（英文，与真题风格一致）"${input.part === 'part2' ? ',\n  "prompts": ["提示要点 1", "提示要点 2", "提示要点 3", "提示要点 4"]' : ''}
}
${input.part === 'part2' ? 'Part 2 的 question 为 "Describe ..." 形式的话题卡主句，prompts 给出 4 个展开提示要点。' : ''}${excludeHint}`
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `请生成一道 IELTS 口语${input.part === 'part1' ? ' Part 1' : input.part === 'part2' ? ' Part 2' : ' Part 3'} 题目` },
    ], opts)
    try {
      const m = reply.match(/```speaking-topic\s*\n([\s\S]*?)```/)
      if (m) {
        const parsed = JSON.parse(m[1].trim())
        const topic = String(parsed.topic ?? '').trim()
        const question = String(parsed.question ?? '').trim()
        if (question) {
          const prompts = Array.isArray(parsed.prompts)
            ? parsed.prompts.map((p: unknown) => String(p).trim()).filter(Boolean).slice(0, 6)
            : []
          return { part: input.part, topic: topic || 'AI 新题', question, prompts: prompts.length ? prompts : undefined }
        }
      }
    } catch { /* fallback */ }
    throw new Error('AI 未返回有效题目，请重试')
  }

  async gradeSpeaking(input: GradeSpeakingInput, opts?: StreamOptions): Promise<GradeSpeakingResult> {
    const partDesc = input.part === 'part1' ? 'Part 1 日常问答' : input.part === 'part2' ? 'Part 2 话题卡独白' : 'Part 3 讨论观点'
    const recheckHint = input.recheck
      ? '\n本轮是「根据反馈重写」后的复查：重点检查考生是否用上了上一轮建议的句式与表达，指出仍可提升的地方，语气以鼓励为主。'
      : ''
    const refLengthHint = input.part === 'part1'
      ? '30-60 词（Part 1 简短自然对话，2-4 句即可，不要冗长）'
      : input.part === 'part2'
      ? '120-180 词（Part 2 独白要覆盖话题卡所有要点，充分展开细节和个人感受）'
      : '60-100 词（Part 3 讨论要有观点+论据+例子，体现分析深度）'
    const overallJson = input.recheck
      ? ''
      : `"overall": "整体点评（80-120 字，指出最大提升空间）",
    "bandHint": "6.0",
    "criteria": [
      { "name": "流利度与连贯性 Fluency and Coherence", "score": 6.0, "comment": "评分依据一句话" },
      { "name": "词汇资源 Lexical Resource", "score": 6.0, "comment": "评分依据一句话" },
      { "name": "语法范围与准确性 Grammatical Range and Accuracy", "score": 6.0, "comment": "评分依据一句话" },
      { "name": "发音 Pronunciation", "score": 6.0, "comment": "评分依据一句话" }
    ],
`
    const systemPrompt = `你是资深 IELTS 口语考官兼表达教练。你的目标不是打分，而是帮考生练出更地道的表达和更高级的句式。${recheckHint}
考生正在练习${partDesc}。对考生的每个回答给出：
1. diagnosis：一段问题诊断，**以口语句式多样性、逻辑连贯性与表达地道度为主**；不要纠结拼写或轻微语法口误（口语允许少量不完美），只在这些问题严重影响理解时才提一句。引用考生原句具体指出；
2. upgrades：2 条句式升级建议（before 为考生原句摘录，after 为改写后的高分句式，note 用中文说明升级了什么手法，如从句、强调句、虚拟语气倒装；translation 为 after 的中文翻译）；
3. expressions：2-3 个高分表达替换（phrase 为地道短语、meaning 为中文释义、example 为例句）；
4. referenceAnswer：一段 ${refLengthHint} 的参考回答，体现上述句式与表达；${input.part === 'part2' ? '按话题卡提示要点逐一展开，用连接词串联，模拟真实考试独白节奏' : '语言地道自然、结构完整'}
${input.recheck ? '' : `另外给出：
- overall：整体点评（80-120 字，指出最大提升空间）
- bandHint：总分档位（4.5–9.0，0.5 档，如 6.5）
- criteria：按 IELTS 口语官方四项标准评子分——流利度与连贯性 Fluency and Coherence、词汇资源 Lexical Resource、语法范围与准确性 Grammatical Range and Accuracy、发音 Pronunciation。每项 score 给 0.5 档位分（4.5–9.0），comment 用一句中文写清评分依据

【评分要求】bandHint 与各 score 必须依据考生实际回答逐项独立评定，严禁照抄示例数值；bandHint 取四项子分平均后就近取 0.5 档；评分要有区分度。`}
返回 JSON 包裹在 \`\`\`speaking-grade 代码块中，items 数量与输入题目一一对应：
{
    ${overallJson}"items": [
    { "diagnosis": "...", "upgrades": [{ "before": "...", "after": "...", "note": "...", "translation": "..." }], "expressions": [{ "phrase": "...", "meaning": "...", "example": "..." }], "referenceAnswer": "..." }
  ]
}`
    const payload = input.items
      .map((it, i) => `【第${i + 1}题】${it.question}${it.prompts?.length ? `\n提示要点：${it.prompts.join('；')}` : ''}\n考生回答：\n${it.answer}`)
      .join('\n\n')
    const inputMsgs: AIChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `话题：${input.topic}\n\n${payload}` },
    ]
    const reply = await callChat(inputMsgs, opts)
    try {
      return this._parseSpeakingGrade(reply, input)
    } catch {
      // 评分输出体量大（诊断/升级/表达/参考回答），模型偶发截断或格式漂移导致解析失败时自动重试一次，避免用户看到一次性失败
      const retried = await callChat(inputMsgs, opts)
      return this._parseSpeakingGrade(retried, input)
    }
  }

  private _parseSpeakingGrade(reply: string, input: GradeSpeakingInput): GradeSpeakingResult {
    /* 模型 JSON 原始形状：字段一律 unknown，逐项清洗 */
    interface RawUpgrade { before?: unknown; after?: unknown; note?: unknown; translation?: unknown }
    interface RawExpression { phrase?: unknown; meaning?: unknown; example?: unknown }
    interface RawGradeItem { diagnosis?: unknown; upgrades?: unknown; expressions?: unknown; referenceAnswer?: unknown }
    interface RawCriteria { name?: unknown; score?: unknown; comment?: unknown }
    try {
      // 先按契约块解析；失败再容忍 ```json / 无代码块裸 JSON（与文件内其余结构化解析器一致）
      const decode = (text: string): { items?: unknown; overall?: unknown; bandHint?: unknown; criteria?: unknown } => {
        const m = text.match(/```speaking-grade\s*\n([\s\S]*?)```/)
        if (m) return JSON.parse(m[1].trim())
        return JSON.parse(text.replace(/```json\s*|```/g, '').trim())
      }
      const parsed = decode(reply)
        const items = Array.isArray(parsed.items)
          ? parsed.items.slice(0, input.items.length).map((it: RawGradeItem) => ({
              diagnosis: String(it?.diagnosis ?? '').trim(),
              upgrades: Array.isArray(it?.upgrades)
                ? it.upgrades.slice(0, 4).map((u: RawUpgrade) => ({
                    before: String(u?.before ?? '').trim(),
                    after: String(u?.after ?? '').trim(),
                    note: String(u?.note ?? '').trim(),
                    translation: String(u?.translation ?? '').trim(),
                  })).filter((u) => u.after.length > 0)
                : [],
              expressions: Array.isArray(it?.expressions)
                ? it.expressions.slice(0, 5).map((e: RawExpression) => ({
                    phrase: String(e?.phrase ?? '').trim(),
                    meaning: String(e?.meaning ?? '').trim(),
                    example: String(e?.example ?? '').trim(),
                  })).filter((e) => e.phrase.length > 0)
                : [],
              referenceAnswer: String(it?.referenceAnswer ?? '').trim(),
            }))
          : []
        if (items.length > 0) {
          const overall = input.recheck ? undefined : String(parsed.overall ?? '').trim()
          const bandHint = input.recheck ? undefined : formatBandHint(parsed.bandHint)
          const criteria = input.recheck
            ? undefined
            : Array.isArray(parsed.criteria)
              ? parsed.criteria.slice(0, 4).map((c: RawCriteria) => ({
                  name: String(c?.name ?? '').trim(),
                  score: normalizeBandScore(c?.score),
                  comment: String(c?.comment ?? '').trim(),
                })).filter((c) => c.name.length > 0 && Number.isFinite(c.score))
              : undefined
          return { overall, bandHint, criteria, items }
        }
    } catch { /* fallback */ }
    throw new Error('AI 未返回有效评分，请重试')
  }

  async speakingHint(input: SpeakingAssistInput, opts?: StreamOptions): Promise<string> {
    const partDesc = input.part === 'part1' ? 'Part 1 日常问答' : input.part === 'part2' ? 'Part 2 话题卡独白' : 'Part 3 讨论观点'
    const isPart1 = input.part === 'part1'
    const systemPrompt = isPart1
      ? `你是 IELTS 口语陪练导师。考生正在练习 Part 1 日常问答，需要快速答题思路。
Part 1 回答要简短自然（2-3 句话），像和朋友聊天一样。
请用中文给出 2-3 条简短思路，每条一行、总字数 80 字以内，括号内附 1 个英文关键词。
- 直接给出具体内容方向，不写空话；
- 只输出 markdown 无序列表，不要标题、不要任何前后缀解释。`
      : `你是 IELTS 口语陪练导师。考生正在练习${partDesc}，需要快速的答题思路引导。请用中文给出 3-5 条简明思路要点，每条一行、总字数 180 字以内，说明「说什么、往哪个方向展开」，并在括号内附 1-2 个可直接使用的英文关键词或句式片段。

要求：
- 要点间逻辑递进，避免「多练习、多积累」这类空话；
- 每个思路都给出具体内容方向，不与题干原文重复；
- ${input.part === 'part2' ? '覆盖话题卡上的全部提示要点，并给出个人经历/故事线的组织方向' : '给出 2 个论点方向 + 1 个例子方向，Part 3 额外提示可用的对比/举例/让步手法'};
- 只输出 markdown 无序列表，不要标题、不要任何前后缀解释。`
    return await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `话题：${input.topic}\n题目：${input.question}${input.prompts?.length ? `\n提示要点：${input.prompts.join('；')}` : ''}` },
    ], opts)
  }

  async speakingOutline(input: SpeakingAssistInput, opts?: StreamOptions): Promise<string> {
    const partDesc = input.part === 'part1' ? 'Part 1 日常问答' : input.part === 'part2' ? 'Part 2 话题卡独白' : 'Part 3 讨论观点'
    const isPart1 = input.part === 'part1'
    const systemPrompt = isPart1
      ? `你是 IELTS 口语陪练导师。考生正在练习 Part 1 日常问答。
Part 1 回答要简短自然（2-3 句话），像和朋友聊天。

请为这道题生成一个简短的参考回答范例（英文）：
- 直接给出 2-3 句话的完整参考回答（可直接照说）；
- 末尾加 1 个高分表达（英文短语 + 中文释义）。
- 只输出参考回答本身，不要标题、不要前后缀解释。`
      : `你是 IELTS 口语陪练导师。考生正在练习${partDesc}。请为这道题生成一份「具体、详细、清晰」的英文答题大纲，作为考生展开作答的脚手架。

【格式】markdown 结构化输出：
- 开场：加粗行给 1 句英文开场模板，括号内中文注释说明开场手法；
- 主体分点：每个要点一行加粗小标题或要点，英文要点 1-2 句 + 括号中文注释（说明怎么展开、举什么例子、用什么连接词）；
- 结尾：1 句英文收尾 + 括号中文注释；
- 最后加「**高分表达**」区块：3-4 个本话题可用的短语/句式，英文 + 中文释义。

【要求】
- 主体内容用英文（可直接照说），中文只出现在括号注释里；
- ${input.part === 'part2' ? '主体分点覆盖话题卡全部提示要点，按提示顺序组织成连贯的故事线' : '主体分 2-3 个论点，Part 3 可用「对比/举例/让步」手法组织'};
- 每点给出具体内容方向（含例子方向），不写空话；
- 只输出大纲本身，不要任何前后缀解释。`
    return await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `话题：${input.topic}\n题目：${input.question}${input.prompts?.length ? `\n提示要点：${input.prompts.join('；')}` : ''}` },
    ], opts)
  }

  async generateSpeakingKeySentences(input: GenerateSpeakingKeySentencesInput, opts?: StreamOptions): Promise<string> {
    const partDesc = input.part === 'part1' ? 'Part 1 日常问答' : input.part === 'part2' ? 'Part 2 话题卡独白' : 'Part 3 讨论观点'
    const systemPrompt = `你是 IELTS 口语陪练导师。考生正在练习${partDesc}，需要掌握「${input.topic}」这个主题的关键句子。
生成 6-8 句该主题在口语考试中值得掌握的高分关键句，覆盖：观点句、经历/细节句、对比/转折句、收尾升华句。
每句格式：英文原句（可直接照说）+ 中文翻译。
【要求】
- 句子要地道、口语化，符合真实说话节奏，不要书面化的长难句堆砌；
- 结合考生本次练习的题目方向，让句子能直接迁移到答题中；
- 只输出 markdown 无序列表，不要标题外的前后缀解释。`
    const questions = input.questions.length > 0 ? `\n本次练习题目：\n${input.questions.map((q, i) => `${i + 1}. ${q}`).join('\n')}` : ''
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `话题：${input.topic}${questions}` },
    ], opts)
    recordTokens(`speaking-key-sentences ${input.part}`, reply)
    return reply
  }

  async generateModelAnswer(input: GenerateModelAnswerInput, opts?: StreamOptions): Promise<string> {
    const isTask1 = input.type === 'task1'
    const systemPrompt = isTask1
      ? `你是 IELTS 写作范文专家，按 8.5-9.0 分标准撰写 Task 1 图表描述范文。

【结构】引言（改写题干）→ Overview 段（概括总体趋势与显著特征，不含具体数字）→ 主体 1-2 段（按类别或时间段分组，选 2-3 个关键数据做对比：最大值/最小值、最大增幅/降幅、交叉点、转折点）。只描述图表事实，不推测原因。

【语言】时态与图表时间一致（过去数据用过去时）；使用趋势动词与程度副词（rise/climb/plunge/level off 等）和比较句式（while/compared with/three times as...as）；避免机械重复 "it can be seen that"。开头必须改写题干，禁止 "The chart shows that..." 直抄式开头。

【输出】只输出范文正文（约 150-180 词），分段落，不要任何标题、前后缀或解释。`
      : `你是 IELTS 写作范文专家，按 8.5-9.0 分标准撰写 Task 2 议论文范文。

【结构】先识别题型并采用对应结构：
- Discuss both views：引言（改写题干 + 表明己见）→ 第一方观点段 → 第二方观点段 → 己见段 → 结论
- Opinion（agree/disagree / extent）：引言（明确立场）→ 两个论证段 → 让步+反驳段 → 结论
- Problem-solution：引言 → 问题段（2-3 个问题）→ 解决方案段（对应问题逐一回应）→ 结论
主体段每段一个中心论点，按「主题句 → 展开解释 → 具体例证」推进，观点要有延展深度而非空洞罗列。

【语言】
- 开头必须改写题干（paraphrase），禁止 "Nowadays"、"With the development of..." 等模板化开头
- 词汇精确多样，使用自然搭配与学术表达，避免中式英语与空泛套话，不堆砌生僻词
- 句式长短交错，复合句、分词、从句、条件句等混合使用，句式多样但不牺牲准确性
- 衔接自然，段间逻辑递进，连接词使用多样，避免 first/second/finally 机械罗列
- 结论总结全文观点，不引入新论点

【输出】只输出范文正文（约 280-320 词），分段落，不要任何标题、前后缀或解释。`
    return callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: isTask1
        ? `图表题：${input.topic}\n请写 Task 1 范文。`
        : `题目：${input.topic}\n请写 Task 2 范文。` },
    ], opts)
  }

  /* ---------------- IELTS 范文解析 ---------------- */

  /** 范文解析：分析范文中值得学习的优秀之处，5-8 条按难度由简入深（入门→进阶→高阶），并返回亮点所在句子序号供原文标注 */
  async analyzeModelEssay(input: AnalyzeModelEssayInput, opts?: StreamOptions): Promise<ModelEssayAnalysisItem[]> {
    const systemPrompt = `你是 IELTS 写作老师，专门帮备考雅思的考生从范文中提取能直接复用的提升点。
分析下面这篇范文，找出 5-8 条优秀、值得学习的地方，返回纯 JSON 数组（不要代码块包裹），按学习难度由简入深排序：
- basic（入门）：地道词汇、固定搭配、自然表达 —— 目标 6 分以下的考生优先补这些
- advanced（进阶）：句式结构、语法亮点 —— 目标 6-7 分的考生重点学
- expert（高阶）：衔接手法、论证逻辑、段落推进 —— 目标 7.5+ 冲高分的考生钻研

每项固定字段：
{ "level": "basic" 或 "advanced" 或 "expert",
  "sentenceIndex": 亮点所在句在范文中的序号（整数，从 0 开始数；句子按句号/问号/感叹号后跟空格或换行为界切分，一条解析对应一个句子序号），
  "excerpt": "原文摘录（必须与范文原句逐字一致，含标点）",
  "highlight": "亮点说明：结合 IELTS 四项评分标准（Task Response / Coherence & Cohesion / Lexical Resource / Grammatical Range）讲清楚它好在哪、主要提升了哪个维度；面向考生写——「考官眼里这句话意味着什么」「6 分考生通常只写 XXX，差别在哪」，不要空泛套话",
  "transfer": "迁移建议：先说明怎么用进自己的作文，再必须给出「例句：」开头的完整可套用例句——用范文中的这个句式/搭配/论证手法，写一个考生作文里能直接替换使用的同构句子" }

每个 sentenceIndex 只能出现一次；同一句里有多个亮点时只保留最重要的一条。`
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `题目：${input.topic}\n\n范文：\n${input.essay}` },
    ], opts)
    try {
      const json = reply.replace(/```json\s*|```/g, '').trim()
      const arr = JSON.parse(json)
      if (Array.isArray(arr)) {
        const items = arr
          .filter((it) => it && typeof it.excerpt === 'string' && it.highlight)
          .map((it) => ({
            level: (['basic', 'advanced', 'expert'].includes(it.level) ? it.level : 'basic') as ModelEssayAnalysisItem['level'],
            // 序号非法（非整数/负数）则置 undefined，前端走字符串匹配兜底
            sentenceIndex:
              typeof it.sentenceIndex === 'number' && Number.isInteger(it.sentenceIndex) && it.sentenceIndex >= 0
                ? it.sentenceIndex
                : undefined,
            excerpt: String(it.excerpt ?? '').trim(),
            highlight: String(it.highlight ?? '').trim(),
            transfer: String(it.transfer ?? '').trim(),
          }))
          .filter((it) => it.excerpt && it.highlight)
        // 防御：按难度由简入深排序（basic → advanced → expert），保证展示顺序稳定
        const order = { basic: 0, advanced: 1, expert: 2 } as const
        return items.sort((a, b) => order[a.level] - order[b.level])
      }
    } catch { /* fallback */ }
    throw new Error('范文解析结果解析失败')
  }

  /* ---------------- IELTS 写作：中译辅助 ---------------- */

  /** 中译辅助：一次调用翻译 N 段英文，返回与输入一一对应的中文数组（JSON 交换） */
  async translate(texts: string[], opts?: StreamOptions): Promise<string[]> {
    if (texts.length === 0) return []
    const systemPrompt = `你是中英翻译专家。把用户提供的每段英文翻译成地道、通顺的中文，保留原段落结构（段落内换行保留）。
只返回一个纯 JSON 数组，不要代码块、不要解释文字，例如：["第一段译文", "第二段译文"]`
    const reply = await callChat([
      { role: 'system', content: systemPrompt },
      { role: 'user', content: JSON.stringify(texts) },
    ], opts)
    // 多策略解析：AI 经常在 JSON 外包裹代码块或附加说明文字
    const parsed = parseJsonArray(reply, texts.length)
    if (parsed) return parsed.map((t) => String(t ?? ''))
    throw new Error('翻译结果解析失败')
  }

  /* ---------------- IELTS 词汇生成 ---------------- */

  async generateVocabList(input: GenerateVocabInput, opts?: StreamOptions): Promise<VocabItem[]> {
    const diffHint = input.difficulty === 'easy' ? '四级核心词' : input.difficulty === 'medium' ? '雅思 6-7 分高频词' : '雅思 7.5+ 学术词汇'
    const excludeHint = input.excludeWords?.length ? `排除以下词（太简单）：${input.excludeWords.join(', ')}` : ''
    const systemPrompt = `你是 IELTS 词汇老师。从文章中挑选 ${input.count || 8} 个${diffHint}。${excludeHint}
返回纯 JSON 数组（不要代码块包裹），每项含：word, phonetic(音标), meaning(中文释义), exampleSentence(文章原文例句), exampleTranslation(例句的中文翻译), difficulty("${input.difficulty}")`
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
          exampleTranslation: item.exampleTranslation || '',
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
