/**
 * M6 记忆检索：自然语言意图 → 结构化过滤 → 上下文构建 → AI 回答。
 *
 * 设计依据（docs/aegis/specs/2026-10-27-auto-record-redesign.md §8.5）：
 * - 无向量库：先按时间 / 分类 / 项目做结构化过滤，再按关键词相关度排序，最多取 40 条；
 * - 未确认的 L2 日记忆一律不进检索；被否决（rejected）或已失效（invalidAt）的事件块一律排除；
 * - 上下文有硬预算（约 6000 字符），超出按时间倒序截断，并在上下文里显式说明省略了多少条；
 * - 纯函数优先：parse / filter / build 不读 store、不读时间以外的全局状态，便于 mock 演示与单测。
 *   读记忆的职责在调用方：把 useMemoryStore() 的 MemoryStoreApi 子集作为 ctx 传进来即可。
 */
import type { AIChatMessage } from '@/ai/provider'
import { getAIProvider } from '@/ai'
import { runWithInteractionLog } from '@/lib/aiLog'
import type { WorkCategory } from '@/lib/classifier'
import { addDaysToKey, dateKey, diffDaysByKey, parseDateKey } from '@/lib/date'
import type { DayMemory, EventBlock, EventOutputType, MemoryProfile } from '@/types/memory'

/** 上下文注入预算（字符）。超出后先丢最早的事件块，再丢最旧的日记忆。 */
export const MEMORY_CONTEXT_BUDGET = 6000
/** 单次检索返回的事件块上限（spec §8.5：≤ 40 条块摘要） */
export const MAX_RESULT_BLOCKS = 40
/** 日记忆摘要条数上限 */
export const MAX_RESULT_DAYS = 14
/** 未命中时间词时的默认检索窗口（近 30 天） */
export const DEFAULT_WINDOW_DAYS = 30
/** 画像 + 日记忆摘要的预留预算（字符） */
const AUX_CONTEXT_BUDGET = 1600
/** 单行块摘要的最大长度（防止一条超长摘要吃掉整个预算） */
const BLOCK_LINE_MAX = 220

/* ────────────────────────── 类型 ────────────────────────── */

/** 结构化检索意图。from/to 为本地日期键（yyyy-MM-dd）闭区间。 */
export interface MemoryIntent {
  /** 起始日期键 */
  from: string
  /** 结束日期键 */
  to: string
  /** 命中的分类（12 类，任一匹配即可） */
  categories: WorkCategory[]
  /** 项目名候选（引号内文本、「XX项目」后缀、画像项目线名称/别名） */
  projects: string[]
  /** 关键词（含引号内文本，用于相关度排序） */
  keywords: string[]
  /** 原始问题（项目线匹配与提示词用） */
  raw: string
  /** 命中的时间词（如「上周」「10月20日」），未命中为「近 30 天」 */
  timeLabel: string
}

/** 检索所需的记忆快照。结构上是 MemoryStoreApi 的子集，可直接传整个 store。 */
export interface MemoryQueryContext {
  blocks: Record<string, EventBlock>
  days: Record<string, DayMemory>
  profile: MemoryProfile | null
}

/** filterMemories 的产物（含检索统计，便于 UI 回显）。 */
export interface MemoryResult {
  /** 排序后的事件块（≤ MAX_RESULT_BLOCKS） */
  blocks: EventBlock[]
  /** 已确认的日记忆（≤ MAX_RESULT_DAYS，按日期倒序） */
  days: DayMemory[]
  /** 去重后的有效画像；无画像时为 undefined */
  profile?: MemoryProfile
  intent: MemoryIntent
  /** 实际参与项目过滤的项目名（含画像项目线展开） */
  projects: string[]
  /** 时间窗内有效事件块总数（截断前） */
  totalBlocks: number
}

/** askMemory 的可选参数 */
export interface MemoryAskOptions {
  /** 中止信号（转发给 provider.chat） */
  signal?: AbortSignal
  /** 流式回调（转发给 provider.chat） */
  onToken?: (chunk: string, fullText: string) => void
  /** 注入「现在」（单测用），缺省 new Date() */
  now?: Date
}

/** askMemory 的产物 */
export interface MemoryAskResult {
  answer: string
  /** 回答引用到的事件块（模型未写引用时退回本次检索到的全部块） */
  sources: EventBlock[]
  /** 回答引用到的日记忆 */
  days: DayMemory[]
  intent: MemoryIntent
  /** 因上下文预算被省略的事件块数（0 表示全部注入） */
  truncatedBlocks: number
}

/* ────────────────────────── 时间意图 ────────────────────────── */

interface TimeRange {
  from: string
  to: string
  label: string
}

/** 本周一（周一为一周之始，与国内习惯一致） */
function mondayOfToday(today: string): string {
  const idx = (parseDateKey(today).getDay() + 6) % 7
  return addDaysToKey(today, -idx)
}

/** 某日范围（校验非法日期，避免「2月30日」被 Date 静默进位） */
function specificDayRange(year: number, month: number, day: number): TimeRange | null {
  const probe = new Date(year, month - 1, day)
  if (probe.getFullYear() !== year || probe.getMonth() !== month - 1 || probe.getDate() !== day) return null
  const key = dateKey(probe)
  return { from: key, to: key, label: `${month}月${day}日` }
}

/** 解析 1–99 的简单中文数字（「三天」「两周」「三个月」「23」）；无法解析返回 NaN */
function parseSmallNumber(raw: string): number {
  const text = (raw ?? '').trim()
  if (!text) return Number.NaN
  if (/^\d+$/.test(text)) return Number(text)
  const digits: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
  if (text === '十') return 10
  const tenIndex = text.indexOf('十')
  if (tenIndex >= 0) {
    const tens = tenIndex === 0 ? 1 : (digits[text[tenIndex - 1]] ?? Number.NaN)
    const onesText = text.slice(tenIndex + 1)
    const ones = onesText ? (digits[onesText] ?? Number.NaN) : 0
    if (!Number.isFinite(tens) || !Number.isFinite(ones)) return Number.NaN
    return tens * 10 + ones
  }
  return digits[text] ?? Number.NaN
}

interface TimeRule {
  re: RegExp
  resolve: (m: RegExpMatchArray, today: string) => TimeRange | null
}

/** 时间词规则：按顺序匹配，先命中先用；显式日期优先于相对范围 */
const TIME_RULES: TimeRule[] = [
  // 近 N 天 / 最近三天 / 过去 14 天（支持阿拉伯数字与中文数字）
  {
    re: /(?:最近|近|过去|这)\s*([一二两三四五六七八九十\d]{1,3})\s*[天日]/,
    resolve: (m, today) => {
      const n = parseSmallNumber(m[1])
      if (!Number.isFinite(n) || n <= 0) return null
      const days = Math.min(n, 90)
      return { from: addDaysToKey(today, -(days - 1)), to: today, label: `近 ${days} 天` }
    },
  },
  // 最近两周 / 近 3 个星期 / 过去一周
  {
    re: /(?:最近|近|过去|这)\s*([一二两三四五六七八九十\d]{1,3})\s*(?:个)?(?:周|星期|礼拜)/,
    resolve: (m, today) => {
      const n = parseSmallNumber(m[1])
      if (!Number.isFinite(n) || n <= 0) return null
      const weeks = Math.min(n, 12)
      const days = weeks * 7
      return { from: addDaysToKey(today, -(days - 1)), to: today, label: `近 ${weeks} 周` }
    },
  },
  // 最近一个月 / 近 3 个月
  {
    re: /(?:最近|近|过去|这)\s*([一二两三四五六七八九十\d]{1,3})\s*个?月/,
    resolve: (m, today) => {
      const n = parseSmallNumber(m[1])
      if (!Number.isFinite(n) || n <= 0) return null
      const months = Math.min(n, 3)
      const days = Math.min(months * 30, 90)
      return { from: addDaysToKey(today, -(days - 1)), to: today, label: `近 ${months} 个月` }
    },
  },
  // 2026年10月20日
  {
    re: /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/,
    resolve: (m) => specificDayRange(Number(m[1]), Number(m[2]), Number(m[3])),
  },
  // 10月20日（不带年份：默认今年；若落在未来则按去年）
  {
    re: /(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/,
    resolve: (m, today) => {
      const month = Number(m[1])
      const day = Number(m[2])
      const thisYear = Number(today.slice(0, 4))
      const current = specificDayRange(thisYear, month, day)
      if (!current) return null
      return current.from > today ? specificDayRange(thisYear - 1, month, day) : current
    },
  },
  // 今天 / 昨天 / 前天
  {
    re: /(今天|今日|本日)/,
    resolve: (_m, today) => ({ from: today, to: today, label: '今天' }),
  },
  {
    re: /(昨天|昨日)/,
    resolve: (_m, today) => {
      const key = addDaysToKey(today, -1)
      return { from: key, to: key, label: '昨天' }
    },
  },
  {
    re: /(前天)/,
    resolve: (_m, today) => {
      const key = addDaysToKey(today, -2)
      return { from: key, to: key, label: '前天' }
    },
  },
  // 本周 / 上周
  {
    re: /(本周|这周|这个星期|这星期|本星期|这一周)/,
    resolve: (_m, today) => ({ from: mondayOfToday(today), to: today, label: '本周' }),
  },
  {
    re: /(上上周|上上星期|上上个星期|上上礼拜)/,
    resolve: (_m, today) => {
      const monday = mondayOfToday(today)
      return { from: addDaysToKey(monday, -14), to: addDaysToKey(monday, -8), label: '上上周' }
    },
  },
  {
    re: /(上周|上个星期|上星期|上一周|上个周)/,
    resolve: (_m, today) => {
      const monday = mondayOfToday(today)
      return { from: addDaysToKey(monday, -7), to: addDaysToKey(monday, -1), label: '上周' }
    },
  },
  // 本月 / 上个月
  {
    re: /(本月|这个月|当月)/,
    resolve: (_m, today) => {
      const d = parseDateKey(today)
      return { from: dateKey(new Date(d.getFullYear(), d.getMonth(), 1)), to: today, label: '本月' }
    },
  },
  {
    re: /(上个月|上月)/,
    resolve: (_m, today) => {
      const d = parseDateKey(today)
      return {
        from: dateKey(new Date(d.getFullYear(), d.getMonth() - 1, 1)),
        to: dateKey(new Date(d.getFullYear(), d.getMonth(), 0)),
        label: '上个月',
      }
    },
  },
]

/* ────────────────────────── 分类 / 项目 / 关键词 ────────────────────────── */

/**
 * 12 类分类的「检索词表」。
 * 刻意比 classifier 的全量关键词表保守：像「计划 / 总结 / 笔记 / 安排」这类通用词
 * 在造标签时有用，但用户在问句里说出来不等于要筛选该分类，放进检索词表会误杀结果。
 */
const CATEGORY_INTENT_WORDS: Record<WorkCategory, string[]> = {
  开发: ['开发', '写代码', '编码', '编程', '调试', '重构', '修 bug', '提 PR', '部署'],
  会议: ['会议', '开会', '评审', '评审会', '周会', '晨会', '站会', '例会', '复盘会', '讨论', '汇报', '碰头'],
  沟通: ['沟通', '聊天', '消息', '邮件', '回复', '协作', '对接', '通话'],
  文档: ['文档', '写文档', '写方案', '整理资料', '手册', '纪要', '大纲', '归档'],
  测试: ['测试', '验收', '回归', '冒烟', '缺陷', 'bug 修复', '单元测试'],
  设计: ['设计', '界面', '原型', '交互', '视觉稿', '切图', '配色', '动效'],
  数据分析: ['数据分析', '报表', '仪表盘', '指标', '埋点', '看数据', '统计'],
  学习: ['学习', '阅读', '看书', '课程', '培训', '调研', '研究', '刷题'],
  管理: ['管理', '排期', '进度', '团队', '协调', '分工', '绩效', '面试'],
  产品: ['产品', '需求', 'PRD', '竞品', '用户调研', '功能设计', '迭代'],
  生活: ['生活', '休息', '吃饭', '购物', '娱乐', '散步', '运动'],
  其他: [],
}

/** 识别问句里提到的分类（12 类词表，命中即加入） */
function parseCategories(q: string): WorkCategory[] {
  const text = q.toLowerCase()
  const hits: Array<{ category: WorkCategory; count: number }> = []
  for (const category of Object.keys(CATEGORY_INTENT_WORDS) as WorkCategory[]) {
    let count = 0
    for (const word of CATEGORY_INTENT_WORDS[category]) {
      if (word && text.includes(word.toLowerCase())) count += 1
    }
    if (count > 0) hits.push({ category, count })
  }
  // 「开了什么会」这类不含「会议」二字的说法，用句式兜底
  if (!hits.some((hit) => hit.category === '会议') && /(?:开了?|开过)[^，。；\s]{0,6}(?:会|碰头)/.test(text)) {
    hits.push({ category: '会议', count: 1 })
  }
  // 命中词多的分类排前面（剩下的只是排序，过滤时任一匹配即可）
  hits.sort((a, b) => b.count - a.count)
  return hits.map((h) => h.category)
}

/** 识别问句里提到的项目候选名（引号文本、「关于 X」、「X 项目/工程/系统」） */
function parseProjects(q: string): string[] {
  const out: string[] = []
  const push = (raw: string) => {
    const name = raw
      .trim()
      .replace(/^[的了和与及关于在]+/, '')
      .replace(/(的)?(进展|进度|情况|内容)$/, '')
      .trim()
    if (name.length < 2 || name.length > 16) return
    // 纯数字/纯时间词不算项目名
    if (/^\d+$/.test(name) || TIME_WORD_RE.test(` ${name} `)) return
    // 疑问词残留不是项目名（「在忙哪些项目」会被截出「在忙哪些」）
    if (/[哪些什么啥]/.test(name) || /(?:怎么|如何|多少)$/.test(name)) return
    if (!out.includes(name)) out.push(name)
  }

  // 引号内文本：项目名最可靠的信号
  for (const m of q.matchAll(/[「『“"']([^」』”"']{2,16})[」』”"']/g)) push(m[1])
  // 「关于自动记录」「做鱼记的…」
  for (const m of q.matchAll(/关于\s*([\u4e00-\u9fa5A-Za-z0-9_-]{2,16})/g)) push(m[1])
  // 「鱼记项目」「记忆系统」
  for (const m of q.matchAll(/([\u4e00-\u9fa5A-Za-z0-9_-]{2,12})\s*(项目|工程|系统)/g)) {
    push(m[1])
    push(m[1] + m[2])
  }
  return out
}

/** 时间词（清洗关键词前先整段剥掉，避免「今天」「上周」被当成检索词） */
const TIME_WORD_RE = /今天|今日|本日|昨天|昨日|前天|本周|这周|这个星期|这星期|本星期|这一周|上上周|上上星期|上上个星期|上上礼拜|上周|上个星期|上星期|上一周|上个周|本月|这个月|当月|上个月|上月/

/** 关键词清洗用的时间词正则（全局） */
const TIME_CLEAN_RES: RegExp[] = [
  /(?:最近|近|过去|这)\s*[一二两三四五六七八九十\d]{1,3}\s*[天日]/g,
  /(?:最近|近|过去|这)\s*[一二两三四五六七八九十\d]{1,3}\s*(?:个)?(?:周|星期|礼拜)/g,
  /(?:最近|近|过去|这)\s*[一二两三四五六七八九十\d]{1,3}\s*个?月/g,
  /\d{4}\s*年\s*\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g,
  /\d{1,2}\s*月\s*\d{1,2}\s*[日号]/g,
  new RegExp(TIME_WORD_RE.source, 'g'),
]

/** 问句里的口水词：先整段剥掉，剩下的才可能是有意义的关键词 */
const STOP_PHRASES = [
  '帮我回忆', '帮我查', '帮我找', '帮我看看', '帮我整理', '帮我', '请问', '告诉我',
  '我想知道', '我想看', '回忆一下', '看一下', '查一下', '找一下', '看看',
  '记录里', '记忆里', '我的记忆', '记忆', '记录',
  '做过什么', '做了什么', '做了哪些', '干了什么', '干了哪些', '在做什么', '忙什么',
  '发生了哪些', '有哪些', '是什么', '怎么样', '如何', '为什么', '是不是', '有没有',
  '哪些', '什么', '怎么', '多少', '大概', '关于', '一下', '这段时间', '那段时间',
]

/** 单字口水词：中文没有分词器，逐字剔除最稳 */
const STOP_CHARS = '我你他她它的了吗呢啊呀吧么嘛啥和与及在于是有过都就还又这那个些天周年月日时秒点上下里'

/** 中文查询没有分词器：剥掉时间词/口水词后，把剩下的连续片段当关键词 */
function parseKeywords(q: string): string[] {
  let text = q
  for (const re of TIME_CLEAN_RES) text = text.replace(re, ' ')
  // 引号内文本已进项目候选，不重复进关键词
  text = text.replace(/[「『“"']([^」』”"']{1,24})[」』”"']/g, ' ')
  for (const phrase of STOP_PHRASES) text = text.split(phrase).join(' ')
  text = text.replace(/[^\u4e00-\u9fa5A-Za-z0-9]+/g, ' ')

  const out: string[] = []
  for (const raw of text.split(/\s+/)) {
    let chunk = raw
    for (const ch of STOP_CHARS) chunk = chunk.split(ch).join('')
    if (chunk.length < 2 || /^\d+$/.test(chunk)) continue
    const keyword = chunk.slice(0, 16)
    if (!out.includes(keyword)) out.push(keyword)
  }
  return out.slice(0, 8)
}

/* ────────────────────────── 意图解析 ────────────────────────── */

/**
 * 解析「问记忆」的自然语言，产出结构化检索意图。
 * now 必须显式传入（纯函数，便于单测固定「今天」）。
 */
export function parseMemoryIntent(q: string, now: Date): MemoryIntent {
  const today = dateKey(now)
  const raw = (q ?? '').trim()
  let range: TimeRange | null = null
  for (const rule of TIME_RULES) {
    const m = raw.match(rule.re)
    if (!m) continue
    const resolved = rule.resolve(m, today)
    if (resolved) {
      range = resolved
      break
    }
  }
  const finalRange: TimeRange =
    range ?? { from: addDaysToKey(today, -(DEFAULT_WINDOW_DAYS - 1)), to: today, label: `近 ${DEFAULT_WINDOW_DAYS} 天` }

  const categories = parseCategories(raw)
  const projects = parseProjects(raw)
  // 关键词里剔除已解析的项目名与分类词，避免「鱼记项目进展」这类冗余检索词
  const keywords = parseKeywords(raw).filter(
    (word) =>
      !projects.some((project) => word.includes(project)) &&
      !categories.some((category) => CATEGORY_INTENT_WORDS[category].includes(word)),
  )

  return {
    from: finalRange.from,
    to: finalRange.to,
    categories,
    projects,
    keywords,
    raw,
    timeLabel: finalRange.label,
  }
}

/** 意图的人话描述（面板回显筛选条件用） */
export function describeMemoryIntent(intent: MemoryIntent): string {
  const parts = [intent.timeLabel]
  if (intent.categories.length) parts.push(intent.categories.join('、'))
  if (intent.projects.length) parts.push(`项目：${intent.projects.slice(0, 3).join('、')}`)
  if (intent.keywords.length) parts.push(`关键词：${intent.keywords.slice(0, 3).join('、')}`)
  return parts.join(' · ')
}

/* ────────────────────────── 结构化过滤 ────────────────────────── */

/** 块的可检索文本（标题/摘要/标签/动作/产出） */
function blockText(block: EventBlock): string {
  const parts: string[] = [block.title, block.summary, ...(block.tags ?? []), ...(block.keyActions ?? [])]
  for (const output of block.outputs ?? []) parts.push(output.name)
  return parts.join(' ').toLowerCase()
}

/** 项目名展开：用户问句里提到的画像项目线（名称/别名）也纳入过滤 */
function resolveProjects(intent: MemoryIntent, profile: MemoryProfile | null | undefined): string[] {
  const terms = new Set<string>(intent.projects.filter(Boolean))
  if (!profile) return [...terms]
  for (const thread of profile.threads) {
    const keys = [thread.name, ...(thread.aliases ?? [])].filter(Boolean)
    if (!keys.length) continue
    const hit = keys.some((key) => {
      const k = key.toLowerCase()
      if (!k) return false
      if (intent.raw.toLowerCase().includes(k)) return true
      // 反向：问句里只写了别名的一部分（如「鱼记」对「鱼记项目」）
      return [...terms].some((term) => k.includes(term.toLowerCase()))
    })
    if (hit) {
      terms.add(thread.name)
      for (const alias of thread.aliases ?? []) terms.add(alias)
    }
  }
  return [...terms]
}

function matchesAnyProject(block: EventBlock, projects: string[]): boolean {
  if (!projects.length) return false
  const text = blockText(block)
  return projects.some((p) => p && text.includes(p.toLowerCase()))
}

/** 单块相关度：关键词命中 > 项目命中 > 分类命中，另加少量「越新越靠前」的时间权重 */
function scoreBlock(block: EventBlock, intent: MemoryIntent, projects: string[]): number {
  let score = 0
  const title = (block.title ?? '').toLowerCase()
  const text = blockText(block)
  for (const keyword of intent.keywords) {
    const k = keyword.toLowerCase()
    if (!k) continue
    if (title.includes(k)) score += 6
    else if (text.includes(k)) score += 3
  }
  if (intent.categories.includes(block.category)) score += 4
  if (matchesAnyProject(block, projects)) score += 6
  // 时间权重 0–3：最近一周内 +3，两周内 +2，三周内 +1
  const age = Math.max(0, diffDaysByKey(intent.to, block.dateKey))
  score += Math.max(0, 3 - Math.floor(age / 7))
  return score
}

/** 画像去噪：只保留有效事实（被 invalid 的事实不能用来回答） */
function sanitizeProfile(profile: MemoryProfile): MemoryProfile {
  // 检索只消费已接受的记忆：pendingDiff 是待确认增量，不能当作既有事实注入
  return {
    version: profile.version,
    threads: profile.threads ?? [],
    rhythm: profile.rhythm,
    facts: (profile.facts ?? []).filter((fact) => !fact.invalidAt),
  }
}

/**
 * 按意图过滤记忆。纯函数：只读 ctx，不改任何入参。
 * 规则：有效版本块（无 invalidAt、review≠rejected）→ 时间窗 → 项目/分类 → 相关度排序 → 上限 40。
 */
export function filterMemories(intent: MemoryIntent, ctx: MemoryQueryContext): MemoryResult {
  const allBlocks = Object.values(ctx.blocks ?? {})
  // 1) 双时态/否决兜底（store.blocks 契约上已排除无效版本，这里防御旧数据与并发写入）
  const valid = allBlocks.filter((block) => block && !block.invalidAt && block.review !== 'rejected')
  // 2) 时间窗（yyyy-MM-dd 字典序即时间序）
  const inRange = valid.filter((block) => block.dateKey >= intent.from && block.dateKey <= intent.to)

  // 3) 项目过滤：块上的项目信息来自 tags/标题，可能不完整；
  //    只有确实命中了块才硬过滤，否则退回不加项目条件（避免「项目名没打上标签」导致空结果）
  const projects = resolveProjects(intent, ctx.profile)
  let filtered = inRange
  if (projects.length) {
    const hit = inRange.filter((block) => matchesAnyProject(block, projects))
    if (hit.length) filtered = hit
  }

  // 4) 分类过滤：分类是明确的筛选条件，命中 0 条就如实返回空
  if (intent.categories.length) {
    filtered = filtered.filter((block) => intent.categories.includes(block.category))
  }

  // 5) 相关度 + 时间排序，取前 40
  const totalBlocks = filtered.length
  const sorted = filtered
    .map((block) => ({ block, score: scoreBlock(block, intent, projects) }))
    .sort((a, b) => b.score - a.score || b.block.startAt.localeCompare(a.block.startAt))
  const blocks = sorted.slice(0, MAX_RESULT_BLOCKS).map((item) => item.block)

  // 6) 日记忆：只认已确认（confirmed / auto_confirmed），未确认 L2 一律不进检索；
  //    被重新生成取代的版本（supersededBy）也不用
  const days = Object.values(ctx.days ?? {})
    .filter(
      (day) =>
        day &&
        !day.supersededBy &&
        (day.review === 'confirmed' || day.review === 'auto_confirmed') &&
        day.dateKey >= intent.from &&
        day.dateKey <= intent.to,
    )
    .sort((a, b) => b.dateKey.localeCompare(a.dateKey))
    .slice(0, MAX_RESULT_DAYS)

  return {
    blocks,
    days,
    profile: ctx.profile ? sanitizeProfile(ctx.profile) : undefined,
    intent,
    projects,
    totalBlocks,
  }
}

/* ────────────────────────── 上下文构建 ────────────────────────── */

const OUTPUT_TYPE_LABELS: Record<EventOutputType, string> = {
  doc: '文档',
  code: '代码',
  design: '设计稿',
  data: '数据',
  message: '消息',
  other: '产出',
}

function truncateText(text: string, max: number): string {
  const t = (text ?? '').replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  return `${t.slice(0, Math.max(max - 1, 1))}…`
}

/** ISO → 本地 HH:mm */
export function formatClock(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return '--:--'
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 单块注入行：`- [e_xxx] 2026-10-27 14:00–15:30 · 文档 · 标题：摘要` */
export function formatBlockLine(block: EventBlock): string {
  const head = `- [${block.id}] ${block.dateKey} ${formatClock(block.startAt)}–${formatClock(block.endAt)} · ${block.category} · `
  const body = block.summary
    ? `${truncateText(block.title, 24)}：${truncateText(block.summary, 90)}`
    : truncateText(block.title, 60)
  const tags = block.tags?.length ? ` · 标签：${block.tags.slice(0, 3).join('、')}` : ''
  const outputs = block.outputs?.length
    ? ` · 产出：${block.outputs
        .slice(0, 2)
        .map((output) => `${OUTPUT_TYPE_LABELS[output.type]}《${truncateText(output.name, 20)}》`)
        .join('、')}`
    : ''
  return truncateText(`${head}${body}${tags}${outputs}`, BLOCK_LINE_MAX)
}

interface ContextParts {
  text: string
  keptBlocks: number
  totalBlocks: number
}

/** 画像 + 日记忆摘要（末尾附注，单独限预算） */
function buildAuxSection(days: DayMemory[], profile: MemoryProfile | undefined): string {
  const sections: string[] = []

  if (days.length) {
    const lines: string[] = []
    let used = 0
    for (const day of days) {
      const highlights = (day.highlights ?? []).slice(0, 3).map((h) => truncateText(h, 28)).join('；')
      const line = `- ${day.dateKey}：${truncateText(day.overview, 80)}｜专注 ${Math.round(day.focusMinutes)} 分钟 · 切换 ${day.switches} 次${
        highlights ? `｜要点：${highlights}` : ''
      }`
      if (used + line.length > AUX_CONTEXT_BUDGET / 2) break
      lines.push(line)
      used += line.length + 1
    }
    if (lines.length) sections.push(`【日记忆摘要（已确认）】\n${lines.join('\n')}`)
  }

  if (profile) {
    const lines: string[] = []
    const threads = (profile.threads ?? []).filter((thread) => thread.status !== 'done').slice(0, 5)
    if (threads.length) {
      lines.push(
        `- 项目线：${threads
          .map((thread) => `${thread.name}（${thread.status === 'active' ? '进行中' : '已暂停'}，最近 ${truncateText(thread.lastSeen, 10)}）`)
          .join('；')}`,
      )
    }
    const facts = (profile.facts ?? []).filter((fact) => !fact.invalidAt).slice(0, 6)
    if (facts.length) {
      lines.push(`- 长期事实：${facts.map((fact) => truncateText(fact.text, 40)).join('；')}`)
    }
    const rhythm = profile.rhythm
    if (rhythm && Array.isArray(rhythm.activeHours) && rhythm.activeHours.length) {
      lines.push(
        `- 节奏基线：中位专注 ${Math.round(rhythm.focusMedianMinutes)} 分钟 · 每小时切换 ${rhythm.switchRatePerHour.toFixed(1)} 次 · 会议占比 ${Math.round(
          rhythm.meetingRatio * 100,
        )}%`,
      )
    }
    if (lines.length) sections.push(`【个人画像（长期记忆）】\n${lines.join('\n')}`)
  }

  if (!sections.length) return ''
  return sections.join('\n\n')
}

/**
 * 构建注入给 AI 的记忆上下文（纯函数）。
 * 结构：检索头（范围/筛选/命中数）→ 事件块（时间正序，带 id 与时间段）→ 日记忆摘要 → 画像。
 * 预算：总长 ≈ MEMORY_CONTEXT_BUDGET；超出时按时间倒序丢最早的块，并在正文里注明省略条数。
 */
export function buildMemoryContext(result: MemoryResult): string {
  return buildContextParts(result).text
}

function buildContextParts(result: MemoryResult): ContextParts {
  const { blocks, days, profile, intent, projects } = result

  const filters: string[] = []
  if (intent.categories.length) filters.push(`分类：${intent.categories.join('、')}`)
  if (projects.length) filters.push(`项目：${projects.slice(0, 4).join('、')}`)
  if (intent.keywords.length) filters.push(`关键词：${intent.keywords.slice(0, 5).join('、')}`)

  const headerLines = [
    '【记忆检索上下文】',
    `范围：${intent.from} 至 ${intent.to}（${intent.timeLabel}）`,
  ]
  if (filters.length) headerLines.push(`筛选：${filters.join('｜')}`)
  headerLines.push(`命中：${blocks.length} 个事件块、${days.length} 条已确认日记忆`)
  const header = headerLines.join('\n')

  if (!blocks.length && !days.length) {
    return { text: `${header}\n\n（这段时间没有已确认的记忆）`, keptBlocks: 0, totalBlocks: result.totalBlocks }
  }

  const aux = buildAuxSection(days, profile)
  // 块预算 = 总预算 - 头部 - 末尾摘要 - 固定分隔开销
  const blockBudget = Math.max(600, MEMORY_CONTEXT_BUDGET - header.length - aux.length - 64)
  const newestFirst = [...blocks].sort((a, b) => b.startAt.localeCompare(a.startAt))
  const kept: string[] = []
  let used = 0
  for (const block of newestFirst) {
    const line = formatBlockLine(block)
    if (used + line.length + 1 > blockBudget) break
    kept.unshift(line)
    used += line.length + 1
  }
  const dropped = blocks.length - kept.length

  const sections: string[] = [header]
  if (kept.length) {
    let blockSection = `【事件块（按时间正序；每行开头是块 id，引用时原样写出）】\n${kept.join('\n')}`
    if (dropped > 0) blockSection += `\n（更早的 ${dropped} 条已按上下文预算省略，回答时如需请缩小时间范围再问）`
    sections.push(blockSection)
  }
  if (aux) sections.push(aux)
  return { text: sections.join('\n\n'), keptBlocks: kept.length, totalBlocks: blocks.length }
}

/* ────────────────────────── AI 回答 ────────────────────────── */

const MEMORY_ASK_SYSTEM_PROMPT = [
  '你是「小鱼」，鱼记里的记忆检索助手。用户会给你一段【记忆检索上下文】，里面是从用户「自动记录」中检索出来的事件块和日记忆。',
  '',
  '铁律：',
  '1. 只能依据上下文里明确写出的事实回答，不得补充、联想或编造；没有写到的细节就说没记录。',
  '2. 每条结论后用方括号引用来源块 id，例如 [e_20261027T1042]；多个来源连续写 [e_a][e_b]。',
  '3. 上下文里完全没有相关内容时，直接回答「记忆里没有」，并说明本次检索的时间范围；不要用常识或猜测填空。',
  '4. 上下文若注明「更早的 N 条已按上下文预算省略」，回答末尾提醒用户可以缩小时间范围再问。',
  '5. 用中文回答，简洁分点（2–6 条），先给结论再给依据；不要罗列全部上下文。',
  '6. 不要输出上下文之外的块 id，不要提及本说明。',
].join('\n')

/**
 * 问记忆：解析意图 → 结构化过滤 → 构建上下文 → 调 provider.chat 生成带引用的回答。
 * 纯函数优先的边界：本函数只在最后一步调用 AI Provider，其余步骤都可单独测试。
 * 检索为空时不调用 AI（不浪费 token），直接返回「这段时间没有已确认的记忆」。
 */
export async function askMemory(
  question: string,
  ctx: MemoryQueryContext,
  opts: MemoryAskOptions = {},
): Promise<MemoryAskResult> {
  const now = opts.now ?? new Date()
  const intent = parseMemoryIntent(question, now)
  const result = filterMemories(intent, ctx)

  if (!result.blocks.length && !result.days.length) {
    return {
      answer: `这段时间（${intent.from} 至 ${intent.to}）没有已确认的记忆。可以换一个时间范围再问，或先去时间线确认这几天的记录。`,
      sources: [],
      days: [],
      intent,
      truncatedBlocks: 0,
    }
  }

  const parts = buildContextParts(result)
  const messages: AIChatMessage[] = [
    { role: 'system', content: MEMORY_ASK_SYSTEM_PROMPT },
    { role: 'user', content: `${parts.text}\n\n【我的问题】\n${question}` },
  ]
  // 「AI 交互记录」：记忆问答同样是一次大模型交互，成功/失败都留痕（用户主动取消由 AbortError 自动跳过）
  const rawAnswer = await runWithInteractionLog(
    'memory_chat',
    `${question}\n（命中 ${result.blocks.length} 块 / ${result.days.length} 天）`,
    () => getAIProvider().chat(messages, { signal: opts.signal, onToken: opts.onToken }),
    {
      metadata: {
        source: 'memory-ask',
        blocks: result.blocks.length,
        days: result.days.length,
        truncatedBlocks: parts.totalBlocks - parts.keptBlocks,
      },
    },
  )
  const answer = (rawAnswer ?? '').trim() || '记忆里没有找到可以直接回答的内容。'

  // 只展示回答真正引用到的来源；模型没写引用时退回本次检索到的全部块，避免「来源」为空
  const citedIds = new Set(answer.match(/e_[0-9A-Za-z_]+/g) ?? [])
  const citedBlocks = result.blocks.filter((block) => citedIds.has(block.id))
  const citedDays = result.days.filter((day) => answer.includes(day.dateKey))
  const sources = citedBlocks.length ? citedBlocks : result.blocks
  const days = citedDays.length ? citedDays : sources.length === 0 ? result.days : []

  return {
    answer,
    sources,
    days,
    intent,
    truncatedBlocks: parts.totalBlocks - parts.keptBlocks,
  }
}
