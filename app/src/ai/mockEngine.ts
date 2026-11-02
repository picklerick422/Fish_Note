/**
 * 内置模拟 AI 引擎 —— 基于本地便签数据的规则式智能回复。
 * 所有 AI 功能在 mock 模式下即可完整演示：打字机延迟、结构化整理、回忆书检索问答。
 */
import { format, addDays, getISOWeek } from 'date-fns'
import type {
  Note, NoteSource, PlanItem, PlanPeriod, PlanStep, DailyStyle, ReportType, ThinkingStep,
  CorrectWritingInput, CorrectWritingResult,
  GenerateVocabInput, VocabItem,
  GenerateStudyPlanInput, StudyPlanGroup,
  KnowledgeDraft,
  WritingTopic, GenerateWritingTopicInput, GenerateModelAnswerInput,
  ModelEssayAnalysisItem, AnalyzeModelEssayInput,
  SpeakingTopic, GenerateSpeakingTopicInput, GradeSpeakingInput, GradeSpeakingResult, SpeakingCriteria,
  SpeakingAssistInput, GenerateSpeakingKeySentencesInput,
} from '@/types'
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
import { useNotesStore } from '@/store/useNotesStore'
import { useStatsStore } from '@/store/useStatsStore'
import { parseDailyDigest } from '@/lib/dailyDigest'
import { addDaysToKey, dateKey, diffDaysByKey, parseDateKey } from '@/lib/date'
import { PLAN_PRIORITY_LABEL, PLAN_RANGE_MAX_DAYS, planRangeLabel } from '@/lib/plan'
import { noteInScope, type MemoryScope } from '@/pages/memory/scope'

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function throwIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError')
}

/** 打字机流式输出：默认 28 字/秒（design.md §7 StreamingText） */
async function streamText(full: string, opts: StreamOptions | undefined, cps = 28): Promise<string> {
  const onToken = opts?.onToken
  throwIfAborted(opts?.signal)
  if (!onToken) {
    await sleep(320)
    throwIfAborted(opts?.signal)
    return full
  }
  let acc = ''
  let i = 0
  const stepMs = 1000 / cps
  while (i < full.length) {
    throwIfAborted(opts?.signal)
    const size = 1 + Math.floor(Math.random() * 3)
    const chunk = full.slice(i, i + size)
    acc += chunk
    onToken(chunk, acc)
    i += size
    await sleep(stepMs * size)
  }
  return full
}

function recordTokens(input: string, output: string) {
  useStatsStore.getState().addTokenUsage(Math.ceil(input.length / 2), Math.ceil(output.length / 2))
}

/* ---------------- 碎碎念结构化 ---------------- */

const PLAN_RE = /(明天|明日|下周|周末|待办|计划|别忘了|别忘|记得|准备|要约|约了|需要|索要|跟进|提醒)/
const ISSUE_RE = /(bug|Bug|BUG|问题|坑|报错|错误|失败|阻塞|待确认|待排查|偶发|告警|崩溃|卡顿|超时)/
const FIXED_RE = /(修复|修了|修好|解决|搞定|改完|处理完|排查完|消除)/

const CN_NUM: Record<string, string> = { 一: '1', 二: '2', 两: '2', 俩: '2', 三: '3', 四: '4', 五: '5' }

function splitSentences(raw: string): string[] {
  return raw
    .split(/[\n，。；;！!？?、,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
}

/** 轻量规则润色句子，使其更像日报条目 */
function polish(sentence: string): string {
  let s = sentence.replace(/^(今天|昨日|昨天|刚刚|刚才|早上|下午|晚上|中午|上午)/, '')
  const bugFix = s.match(/(.+?)\s*[bB][uU][gG]\s*修了?(\d+|[一二两俩三四五])/)
  if (bugFix) return `修复 ${CN_NUM[bugFix[2]] ?? bugFix[2]} 个${bugFix[1]}相关 Bug`
  const doneByBa = s.match(/把(.+?)(?:完了|好了|掉了)$/)
  if (doneByBa) return `${doneByBa[1]}完成`
  const learned = s.match(/(?:新)?学了(.+)/)
  if (learned) return `学习${learned[1]}`
  s = s
    .replace(/^(?:明天|明日)?(?:要|需要|得)?和/, '与')
    .replace(/^(?:明天|明日)/, '')
    .replace(/^(?:别忘了|别忘记|记得要?|需要)/, '')
    .replace(/^要/, '')
  return s.replace(/[。！？!?.]+$/, '')
}

const TAG_RULES: Array<[RegExp, string]> = [
  [/接口|联调/, '联调'],
  [/后端|服务端|接口/, '后端'],
  [/前端|React|Vue|页面|组件/, '前端'],
  [/测试|单测|用例/, '测试'],
  [/文档/, '文档'],
  [/bug|Bug|修复|报错/, '调试'],
  [/学习|新学|笔记|读书|书/, '学习'],
  [/需求|产品|评审|站会|周会|工作|实习/, '工作'],
  [/健身|跑步|运动/, '健身'],
  [/生活|吃|咖啡|电影/, '生活'],
]

function extractTags(raw: string): string[] {
  const tags: string[] = []
  for (const [re, tag] of TAG_RULES) {
    if (re.test(raw) && !tags.includes(tag)) tags.push(tag)
    if (tags.length >= 4) break
  }
  return tags.length > 0 ? tags : ['随手记']
}

function nextDailySeq(): number {
  const counters = useStatsStore.getState().counters
  const liveDaily = useNotesStore.getState().notes.filter((n) => n.kind === 'daily' && !n.deletedAt).length
  return counters.daily + liveDaily + 1
}

function buildDailyMarkdown(raw: string): string {
  const sentences = splitSentences(raw)
  const done: string[] = []
  const issues: string[] = []
  const plans: string[] = []
  for (const s of sentences) {
    if (PLAN_RE.test(s)) {
      plans.push(polish(s))
    } else if (ISSUE_RE.test(s) && !FIXED_RE.test(s)) {
      issues.push(polish(s))
    } else {
      done.push(polish(s))
    }
  }
  const seq = nextDailySeq()
  const dateLabel = format(new Date(), 'M月d日')
  const tags = extractTags(raw)
  const list = (arr: string[], empty: string) => (arr.length > 0 ? arr.map((i) => `- ${i}`).join('\n') : `- ${empty}`)
  return `## ${dateLabel} · 日报 #${seq}

### ✅ 完成事项
${list(done, '暂无记录')}

### ⚠️ 问题记录
${list(issues, '暂无阻塞')}

### 📌 明日计划
${list(plans, '暂无计划')}

${tags.map((t) => `#${t}`).join(' ')}`
}

function buildMemoMarkdown(raw: string): string {
  const sentences = splitSentences(raw)
  const title = sentences[0] ? sentences[0].slice(0, 20) : '随手记'
  const tags = extractTags(raw)
  const time = format(new Date(), 'HH:mm')
  // 随手记用自然段落而非列表，更像随手写下的笔记
  const prose = sentences.map((s) => polish(s)).join('。')
  return `# ${title}

${prose ? `${prose}。` : '暂无内容'}

> 🐟 ${time}

${tags.map((t) => `#${t}`).join(' ')}`
}

/* ---------------- 计划生成 ---------------- */

/** 中文星期字 → ISO 星期（周一=1 … 周日=7） */
const WEEKDAY_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 日: 7, 天: 7 }

/** 日期不得早于今天：过去日期归到今天（与真实 AI 的日期契约一致） */
function clampToToday(key: string, todayKey: string): string {
  return diffDaysByKey(key, todayKey) < 0 ? todayKey : key
}

/** 「M月D日」→ 今年的该日期键；月份/日期非法（如 2月30日）返回 undefined */
function monthDayToKey(month: number, day: number, todayKey: string): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined
  const base = parseDateKey(todayKey)
  const d = new Date(base.getFullYear(), month - 1, day)
  // 溢出日期（如 2月30日 会被 Date 顺延到 3 月）不算有效线索
  if (d.getFullYear() !== base.getFullYear() || d.getMonth() !== month - 1 || d.getDate() !== day) return undefined
  return dateKey(d)
}

/** 一条文本的日期线索：start/end 落到 planDate/planDateEnd；deadlineKey 表示只保留今天 + 把截止日写进 text */
interface PlanDateClue {
  start?: string
  end?: string
  deadlineKey?: string
}

/**
 * 生成单日或区间线索：
 * - 结束日不晚于开始日 → 单日
 * - 区间跨度超过 PLAN_RANGE_MAX_DAYS → 只给今天 + 截止日（不让一条计划铺满一个月）
 */
function rangeOrSingle(start: string, end: string, todayKey: string): PlanDateClue {
  const s = clampToToday(start, todayKey)
  const e = clampToToday(end, todayKey)
  if (e <= s) return { start: s }
  if (diffDaysByKey(e, s) > PLAN_RANGE_MAX_DAYS - 1) return { start: todayKey, deadlineKey: e }
  return { start: s, end: e }
}

/** 期限类要求（「下周三前交 Y」「这周内写完 X」「月底前…」）：返回绝对截止日；不是期限类返回 undefined */
function detectPlanDeadline(text: string, todayKey: string, isoWeekday: number): string | undefined {
  const base = parseDateKey(todayKey)
  const weekEndKey = addDaysToKey(todayKey, 7 - isoWeekday)
  const monthEndKey = dateKey(new Date(base.getFullYear(), base.getMonth() + 1, 0))
  // 下周X前 / 这周X前
  const weekday = text.match(/(下(?:个)?周|这周|本周)([一二三四五六日天])\s*(?:之前|以前|前)/)
  if (weekday) {
    const offset = weekday[1].startsWith('下')
      ? 8 - isoWeekday + WEEKDAY_NUM[weekday[2]] - 1
      : WEEKDAY_NUM[weekday[2]] - isoWeekday
    return clampToToday(addDaysToKey(todayKey, offset), todayKey)
  }
  // 这周内 / 本周内 / 这周之前
  if (/(?:这|本)周\s*(?:内|之前|以前)/.test(text)) return weekEndKey
  // 月底前 / 本月内
  if (/(?:月底|本月|这个月)\s*(?:之前|以前|前|内)/.test(text)) return monthEndKey
  // 明确日期 + 前：11月3日前
  const monthDay = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:之前|以前|前)/)
  if (monthDay) {
    const key = monthDayToKey(Number(monthDay[1]), Number(monthDay[2]), todayKey)
    if (key) return clampToToday(key, todayKey)
  }
  return undefined
}

/**
 * 按文本线索换算计划日期（镜像真实 AI 的日期契约）：
 * 今天/明天/后天/大后天、明后两天、下周X、下周、这周X、本周、月底、明确日期与日期区间。
 * 「X 前 / X 内」这类期限要求只给今天 + 绝对截止日（写进 text），不铺区间。
 */
function detectPlanDateClue(text: string, todayKey: string): PlanDateClue {
  const todayDate = parseDateKey(todayKey)
  const isoWeekday = todayDate.getDay() === 0 ? 7 : todayDate.getDay()
  const weekEndKey = addDaysToKey(todayKey, 7 - isoWeekday)
  const nextMondayKey = addDaysToKey(todayKey, 8 - isoWeekday)

  const deadline = detectPlanDeadline(text, todayKey, isoWeekday)
  if (deadline) return { start: todayKey, deadlineKey: deadline }

  // 明后两天 = 明天 → 后天；大后天必须先于后天判断，否则会被误判
  if (/明后两天|明后天/.test(text)) return rangeOrSingle(addDaysToKey(todayKey, 1), addDaysToKey(todayKey, 2), todayKey)
  if (/大后天/.test(text)) return { start: addDaysToKey(todayKey, 3) }
  if (/后天/.test(text)) return { start: addDaysToKey(todayKey, 2) }
  if (/明天|明日|明早|明晚/.test(text)) return { start: addDaysToKey(todayKey, 1) }
  if (/今天|今日|今晚|今早/.test(text)) return { start: todayKey }

  // 下周X / 这周X：先于「下周」「这周」的整周区间判断
  const nextWeekday = text.match(/下(?:个)?周([一二三四五六日天])/)
  if (nextWeekday) {
    return { start: clampToToday(addDaysToKey(todayKey, 8 - isoWeekday + WEEKDAY_NUM[nextWeekday[1]] - 1), todayKey) }
  }
  const thisWeekday = text.match(/(?:这|本)周([一二三四五六日天])/)
  if (thisWeekday) {
    return { start: clampToToday(addDaysToKey(todayKey, WEEKDAY_NUM[thisWeekday[1]] - isoWeekday), todayKey) }
  }

  // 下周 / 下一周：下周一 → 下周日；本周 / 这周：今天 → 本周日
  if (/下(?:个)?周/.test(text)) return rangeOrSingle(nextMondayKey, addDaysToKey(nextMondayKey, 6), todayKey)
  if (/(?:这|本)周/.test(text)) return rangeOrSingle(todayKey, weekEndKey, todayKey)
  // 月底 / 本月：今天 → 本月最后一天
  if (/月底|本月|这个月/.test(text)) {
    return rangeOrSingle(todayKey, dateKey(new Date(todayDate.getFullYear(), todayDate.getMonth() + 1, 0)), todayKey)
  }

  // 明确日期区间：「11月3日到5日」「11月3日到11月5日」
  const explicitRange = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]\s*(?:到|至|~|～|-|—|–)\s*(?:(\d{1,2})\s*月\s*)?(\d{1,2})\s*[日号]/)
  if (explicitRange) {
    const start = monthDayToKey(Number(explicitRange[1]), Number(explicitRange[2]), todayKey)
    if (start) {
      const endMonth = explicitRange[3] ? Number(explicitRange[3]) : Number(explicitRange[1])
      const end = monthDayToKey(endMonth, Number(explicitRange[4]), todayKey)
      if (end) return rangeOrSingle(start, end, todayKey)
      return { start: clampToToday(start, todayKey) }
    }
  }
  // 明确日期：「11月3日」
  const explicitDay = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/)
  if (explicitDay) {
    const start = monthDayToKey(Number(explicitDay[1]), Number(explicitDay[2]), todayKey)
    if (start) return { start: clampToToday(start, todayKey) }
  }
  return {}
}

/**
 * 清理条目文本里的相对时间词：日期已经落到 planDate，正文只留事情本身。
 * 处理句首（「明天开个会」「这周内写完文档」）、句中其余小句开头（「买菜，明天洗衣服」）与句尾（「收拾房间，明后两天」）。
 */
function cleanPlanText(sentence: string): string {
  const lead =
    '(?:今天|今日|明天|明日|明早|明晚|明后两天|明后天|后天|大后天|昨天|昨日|前天|下(?:个)?周[一二三四五六日天]?|这周[一二三四五六日天]?|本周[一二三四五六日天]?|上(?:个)?周[一二三四五六日天]?|月底|本月|这个月)'
  let s = sentence.trim()
  s = s.replace(new RegExp(`^${lead}\\s*[前内]?\\s*[，,、]?\\s*(?:要|得|需要)?`), '')
  s = s.replace(new RegExp(`[，,、]?\\s*${lead}\\s*[前内]?$`), '')
  s = s.replace(new RegExp(`([，,、；;]\\s*)${lead}\\s*[前内]?`, 'g'), '$1')
  s = s.replace(/[。！？!?]+$/, '').replace(/[，,、；;]\s*$/, '').trim()
  return s || sentence.trim()
}

/** 详细档优先级：按用户措辞判断（简洁档一律 medium，不调用这里） */
function detectPlanPriority(sentence: string): PlanItem['priority'] {
  if (/重要|必须|紧急|关键|核心|一定|务必|千万别忘|优先/.test(sentence)) return 'high'
  if (/考虑|可以|顺便|有空|或者|或许|可能/.test(sentence)) return 'low'
  return 'medium'
}

/** 时段只在用户明说时识别（上午 / 下午 / 晚上），没有提示就不填 */
function detectPlanPeriod(sentence: string): PlanPeriod | undefined {
  const cue: Array<[PlanPeriod, RegExp]> = [
    ['morning', /上午|早上|早晨|清早|明早/],
    ['afternoon', /下午|午后/],
    ['evening', /晚上|今晚|明晚|夜间|睡前|下班后/],
  ]
  return cue.find(([, re]) => re.test(sentence))?.[0]
}

/** 详细档耗时估算：优先复用句中已有时长表述，否则按优先级给默认值 */
function estimateDuration(text: string, priority: PlanItem['priority']): string {
  const m = text.match(/(\d+\s*(?:分钟|小时))/)
  if (m) return `预估 ${m[1]}`
  return ({ high: '预估 1 小时', medium: '预估 45 分钟', low: '预估 30 分钟' } as const)[priority]
}

/**
 * 详细档的执行步骤：按动词给出 2~3 条通用执行过程。
 * 只补「怎么做」的过程，不引入其他事项与日期，也不编造用户没说的事实与判断。
 */
function buildPlanSteps(text: string): PlanStep[] {
  let steps: string[]
  if (/收拾|打扫|收纳|清理|整理(?:房间|书桌|衣柜|桌子|屋子|家)|洗衣服/.test(text)) {
    steps = ['先清空并归位要整理区域的物品', '按类别收纳到固定位置', '检查并处理不需要的东西']
  } else if (/面试|复习|学习|背|刷题|算法|练习|口语|听力|写作|单词|词汇/.test(text)) {
    steps = ['梳理核心知识点与薄弱项', '按模块逐项练习', '复盘错题与表达']
  } else if (/写|文档|报告|方案|论文|总结|资料/.test(text)) {
    steps = ['搭出框架与要点', '按要点逐段写完', '通读检查并补充遗漏']
  } else if (/看|浏览|了解|调研|查|搜|研究|阅读|读/.test(text)) {
    steps = ['收集相关资料与关键信息', '浏览并筛出与目标相关的内容', '记录要点与下一步行动']
  } else if (/买|采购|下单|快递|寄/.test(text)) {
    steps = ['列出需要采购的清单', '比价并下单', '收货后核对']
  } else if (/见|约|沟通|联系|聊|开会|会议/.test(text)) {
    steps = ['确定时间与要沟通的重点', '按重点逐项沟通', '记录结论与后续事项']
  } else if (/准备|安排|规划|计划/.test(text)) {
    steps = ['明确目标与产出', '按优先级拆出要做的事', '逐项落实并检查结果']
  } else {
    steps = ['明确这件事的目标', '按顺序完成主要部分', '检查结果并补充遗漏']
  }
  const picked = text.length < 8 ? steps.slice(0, 2) : steps
  return picked.map((t, i) => ({ id: `ps-${i + 1}`, text: t, done: false }))
}

/** 详细档的一句事实性摘要（≤40 字，只陈述整理结果，不写「我帮你安排了」） */
function buildPlanSummary(items: PlanItem[], todayKey: string): string {
  const dates = items.flatMap((pi) => [pi.planDate ?? todayKey, pi.planDateEnd ?? pi.planDate ?? todayKey]).sort()
  const start = dates[0] ?? todayKey
  const end = dates[dates.length - 1] ?? start
  return `整理出 ${items.length} 条计划，日期 ${planRangeLabel(start, end)}`
}

/** 日期线索正则：判断一个小句是否自带独立日期（供切条判断，不参与具体换算） */
const PLAN_DATE_CUE_RE =
  /今天|今日|明天|明日|明早|明晚|后天|大后天|明后两天|明后天|下(?:个)?周|这周|本周|月底|本月|这个月|\d{1,2}\s*月\s*\d{1,2}\s*[日号]/

/**
 * 按句切条（事项 1:1）：句号/问号/感叹号/分号/换行是句子边界。
 * 句内逗号分隔的小句只有在各自都带独立日期线索时才算多条（「明天开会，后天交报告」→ 2 条），
 * 否则视为同一件事的补充说明、合并成 1 条（「明后两天收拾房间，把书桌和衣柜整理一下」→ 1 条）。
 */
function splitPlanSentences(raw: string): string[] {
  const out: string[] = []
  for (const sentence of raw.split(/[\n。；;！!？?]+/).map((s) => s.trim()).filter((s) => s.length >= 2)) {
    const clauses = sentence.split(/[，,、]/).map((s) => s.trim()).filter(Boolean)
    if (clauses.length > 1 && clauses.every((c) => PLAN_DATE_CUE_RE.test(c))) out.push(...clauses)
    else out.push(sentence)
  }
  return out
}

/**
 * 计划生成的离线镜像：按句切条（事项 1:1，不扩充），按文本线索换算 planDate / planDateEnd，
 * 详细档补执行步骤与耗时备注，简洁档一律 medium 且无步骤/备注/摘要。
 * 输出与真实 AI 同构：摘要（仅详细档）+ ```plan-json 数据块。
 */
function buildPlanMock(raw: string, style: DailyStyle): { markdown: string; planItems: PlanItem[] } {
  const todayKey = dateKey()
  const detailed = style === 'detailed'
  const items: PlanItem[] = splitPlanSentences(raw).map((sentence, i) => {
    const item: PlanItem = {
      id: `pi-${i}`,
      text: cleanPlanText(sentence),
      done: false,
      order: i,
      priority: detailed ? detectPlanPriority(sentence) : 'medium',
      note: '',
    }
    // 时段只在用户明说时填；日期线索要从原句识别（正文里的时间词随后清掉）
    const period = detectPlanPeriod(sentence)
    if (period) item.period = period
    const clue = detectPlanDateClue(sentence, todayKey)
    if (clue.deadlineKey) {
      // 期限要求 / 超长区间：只落在今天，绝对截止日写进 text 末尾
      item.planDate = todayKey
      item.text = `${item.text}（${format(parseDateKey(clue.deadlineKey), 'M月d日')}前）`
    } else {
      item.planDate = clue.start ?? todayKey
      if (clue.end && clue.end > item.planDate) item.planDateEnd = clue.end
    }
    if (detailed) {
      item.steps = buildPlanSteps(item.text)
      item.note = estimateDuration(item.text, item.priority)
    }
    return item
  })

  if (items.length === 0) return { markdown: '没识别出可添加的条目，试试写明哪天做什么', planItems: [] }

  const summary = detailed ? buildPlanSummary(items, todayKey) : ''
  const lines = items.map((pi) => {
    const range = pi.planDateEnd ? ` · ${planRangeLabel(pi.planDate ?? todayKey, pi.planDateEnd)}` : ''
    const head = `- [ ] ${pi.text}${range} ${PLAN_PRIORITY_LABEL[pi.priority]}`
    const steps = (pi.steps ?? []).map((st) => `  - [ ] ${st.text}`).join('\n')
    return steps ? `${head}\n${steps}` : head
  })
  const markdown = `${summary ? `${summary}\n\n` : ''}${lines.join('\n')}\n\n\`\`\`plan-json\n${JSON.stringify(items, null, 2)}\n\`\`\``
  return { markdown, planItems: items }
}

/* ---------------- 回忆书检索 ---------------- */

const STOP_GRAM = /[我你他她它的了和与及或是在有没着呢吗吧啊啊]|什么|哪些|怎么|如何|为什么|有没有/

export interface RetrievedNote {
  note: Note
  score: number
  excerpt: string
}

/** 本地关键词检索：n-gram 重叠打分，供 mock 问答与 openai 构建上下文共用 */
export function retrieveNotes(query: string, limit = 3, scope?: MemoryScope): RetrievedNote[] {
  const notes = useNotesStore.getState().notes.filter((n) => !n.deletedAt && (scope ? noteInScope(n, scope) : true))
  const grams = new Set<string>()
  // 统一先小写再生成 n-gram，后续循环内无需反复 toLowerCase
  const clean = query.replace(/[\s,，。？?！!、.:：;；「」『』"'‘’“”()（）]/g, '').toLowerCase()
  for (let len = 4; len >= 2; len--) {
    for (let i = 0; i + len <= clean.length; i++) {
      const gram = clean.slice(i, i + len)
      if (!STOP_GRAM.test(gram)) grams.add(gram)
    }
  }
  for (const w of query.match(/[a-zA-Z][a-zA-Z0-9+#.]*/g) ?? []) {
    grams.add(w.toLowerCase())
  }
  const scored: RetrievedNote[] = []
  for (const note of notes) {
    // 每篇 note 只小写一次标题/正文/标签，避免按 gram 重复小写（旧实现每 gram 都调 title.toLowerCase()）
    const titleLower = note.title.toLowerCase()
    const hay = `${titleLower}\n${note.contentMarkdown.toLowerCase()}\n${note.tags.join(' ').toLowerCase()}`
    let score = 0
    let firstHitLine = ''
    for (const g of grams) {
      if (!hay.includes(g)) continue
      score += g.length * (titleLower.includes(g) ? 3 : 1)
      if (!firstHitLine) {
        firstHitLine =
          note.contentMarkdown
            .split('\n')
            .map((l) => l.trim())
            .find((l) => l.toLowerCase().includes(g) && !l.startsWith('#') && l.length > 4) ?? ''
      }
    }
    if (score > 0) {
      const excerpt =
        firstHitLine.replace(/^[-*>\s[\]x]+/, '').slice(0, 60) ||
        note.contentMarkdown.replace(/[#>*`\-\n]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60)
      scored.push({ note, score, excerpt })
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit)
}

/* ---------------- 报告聚合 ---------------- */

function aggregateDigests(notes: Note[]) {
  // Set 去重 O(n)（旧实现 done.includes 为 O(n²)）；Set 保持插入顺序，展开后仍是首次出现顺序
  const done = new Set<string>()
  const issues = new Set<string>()
  const plans = new Set<string>()
  for (const note of notes) {
    const d = parseDailyDigest(note.contentMarkdown)
    for (const item of d.done) done.add(item)
    for (const item of d.issues) issues.add(item)
    for (const item of d.plans) plans.add(item)
  }
  return { done: [...done], issues: [...issues], plans: [...plans] }
}

function buildReportMarkdown(type: ReportType, notes: Note[], dateRange: { start: string; end: string }): string {
  const { done, issues, plans } = aggregateDigests(notes)
  const list = (arr: string[], empty: string, cap = 8) =>
    arr.length > 0 ? arr.slice(0, cap).map((i) => `- ${i}`).join('\n') : `- ${empty}`
  const noteWord = `${notes.length} 篇便签`

  if (type === 'daily') {
    const label = format(new Date(dateRange.end + 'T00:00:00'), 'M月d日')
    return `## ${label} · 日报

> 由小鱼根据今日 ${noteWord}自动整理生成 ✦

### ✅ 完成事项
${list(done, '暂无记录')}

### ⚠️ 问题记录
${list(issues, '暂无阻塞')}

### 📌 明日计划
${list(plans, '暂无计划')}`
  }

  if (type === 'weekly') {
    return `## 第 ${getISOWeek(new Date())} 周周报

> 覆盖本周 ${noteWord} · 由小鱼汇总生成 ✦

### 本周完成
${list(done, '暂无记录')}

### 关键数据
- 本周完成 ${done.length} 件事项 · 沉淀 ${noteWord}

### 问题与风险
${list(issues, '暂无风险', 4)}

### 下周计划
${list(plans, '暂无计划')}`
  }

  const monthLabel = format(new Date(), 'M月')
  return `## ${monthLabel}月报

> 覆盖本月 ${noteWord} · 由小鱼汇总生成 ✦

### 本月概览
- 沉淀 ${noteWord} · 完成 ${done.length} 件事项

### 本月完成
${list(done, '暂无记录')}

### 成长点
- 持续记录形成稳定复盘节奏，碎片想法逐步沉淀为结构化知识

### 待改进
${list(issues.slice(0, 3), '暂无，保持节奏即可')}`
}

/* ---------------- Mock Provider ---------------- */

class MockEngine implements AIProvider {
  readonly name = 'mock' as const

  async chat(messages: AIChatMessage[], opts?: StreamOptions): Promise<string> {
    const last = [...messages].reverse().find((m) => m.role === 'user')?.content ?? ''
    await sleep(500)
    let reply: string
    // 读书模块 AI（书评总结 / 划线延伸 / 单书问答）：识别系统提示「读书笔记助手」给出离线演示回复
    const isReading = messages.some((m) => m.role === 'system' && m.content.includes('读书笔记助手'))
    if (isReading) {
      await sleep(700)
      reply =
        '（离线演示）\n\n这本书的核心线索，可以从你的划线里抓出几个反复出现的主题，把它们串成自己的理解——真正读进去的，往往是那些能联系到自身经历的句子。\n\n配置 AI 供应商后，可生成贴合书内容的真实书评与延伸。'
      const out = await streamText(reply, opts, 28)
      recordTokens(last, out)
      return out
    }
    if (/你好|hi|hello|嗨/i.test(last)) {
      reply = '你好呀，我是小鱼 🌱 你可以把今天的碎碎念丢给我整理成日报，也可以问我「这个月我解决了哪些问题？」我会从你的便签里找答案。'
    } else {
      const hits = retrieveNotes(last, 2)
      if (hits.length > 0 && /便签|笔记|记录|找|查|回忆/.test(last)) {
        reply = `我在你的便签里找到了相关内容：\n\n${hits
          .map((h) => `- **${h.note.title}**：${h.excerpt}`)
          .join('\n')}\n\n想深入了解的话，可以去「回忆书」和我对话，我会展示完整的思考过程和引用。`
      } else {
        reply =
          '我可以帮你：\n\n- 把碎碎念整理成结构化日报（首页快速记录）\n- 汇总日报 / 周报 / 月报（报告中心）\n- 在编辑器里续写补全\n- 回答关于你历史便签的问题（回忆书）\n\n试试对我说：「帮我回忆一下这周做了什么」。'
      }
    }
    const out = await streamText(reply, opts, 32)
    recordTokens(last, out)
    return out
  }

  async structure(raw: string, opts?: StructureOptions): Promise<string> {
    await sleep(1200) // 模拟引擎思考延迟（home.md：1.2s）
    throwIfAborted(opts?.signal)
    let full: string
    if (opts?.target === 'memo') {
      full = buildMemoMarkdown(raw)
    } else if (opts?.target === 'plan') {
      // 计划模式：内嵌 planItems JSON，由调用方从 Markdown 中解析
      const { markdown } = buildPlanMock(raw, opts?.style ?? 'concise')
      full = markdown
    } else {
      full = buildDailyMarkdown(raw)
      // 详细版：在 Markdown 输出后追加「详细展开」标注（mock 模式下保持输出结构一致）
      if (opts?.style === 'detailed') {
        full = full.replace('### ✅ 完成事项', '### ✅ 完成事项（详细）')
          .replace('### ⚠️ 问题记录', '### ⚠️ 问题记录（详细）')
          .replace('### 📌 明日计划', '### 📌 明日计划（详细）')
      }
    }
    const out = await streamText(full, opts, 28)
    recordTokens(raw, out)
    return out
  }

  /** 计划单条 AI 完善：关键词规则模拟（拆分 / 备注 / 改优先级 / 措辞完善；条目继承原 planDate） */
  async refinePlanItem(input: RefinePlanItemInput, opts?: StreamOptions): Promise<RefinePlanItemResult> {
    await sleep(700)
    throwIfAborted(opts?.signal)
    const { item, instruction } = input
    let reply: string
    let items: PlanItem[]
    if (/拆分|拆成|分解|分成|细化|具体/.test(instruction)) {
      const parts = item.text.split(/[、，,;；/]/).map((s) => s.trim()).filter(Boolean)
      const texts = parts.length > 1 ? parts : [item.text, `${item.text}（细化步骤）`]
      items = texts.map((t, i) => ({ ...item, id: `${item.id}-r${i}`, text: t, done: false, order: i }))
      reply = `我把这条计划拆成了 ${items.length} 步，按执行顺序排列。`
    } else if (/备注|补充|完善|细化|耗时|时间/.test(instruction)) {
      const note = /预估|耗时|分钟|小时|预计/.test(instruction) ? '预估 30 分钟' : '补充说明待完善'
      items = [{ ...item, note, order: item.order }]
      reply = `已为这条计划补充备注：${note}。`
    } else if (/高优|重要|优先|紧急/.test(instruction)) {
      items = [{ ...item, priority: 'high', order: item.order }]
      reply = '已调整为高优（🔴）。'
    } else if (/中优/.test(instruction)) {
      items = [{ ...item, priority: 'medium', order: item.order }]
      reply = '已调整为中优（🟡）。'
    } else if (/低优|次要|不着急/.test(instruction)) {
      items = [{ ...item, priority: 'low', order: item.order }]
      reply = '已调整为低优（🟢）。'
    } else {
      items = [{ ...item, text: `${item.text}（已完善）`, order: item.order }]
      reply = '我帮你把这条计划的表述完善了一下。'
    }
    // 保留原条目的归属日期：修改/拆分出的子条目都继承原 planDate（原条目未指定时保持 undefined，由读取侧回退）
    items = items.map((pi) => ({ ...pi, planDate: pi.planDate ?? item.planDate }))
    const out = `**${reply}**\n\n\`\`\`plan-json\n${JSON.stringify(items, null, 2)}\n\`\`\``
    await streamText(out, opts, 30)
    recordTokens(input.instruction, out)
    return { reply, planItems: items }
  }

  /* ---------------- 雅思句子润色：方向建议 + 整段润色（规则模拟） ---------------- */

  async suggestPolishDirections(
    input: SuggestPolishDirectionsInput,
    opts?: StreamOptions,
  ): Promise<SuggestPolishDirectionsResult> {
    await sleep(500)
    throwIfAborted(opts?.signal)
    const text = input.text.trim()
    const directions: string[] = []
    if (text.length >= 8) {
      if (/very|really|\bso\b|quite|in order to/i.test(text)) directions.push('更简洁')
      if (/\b(get|got|do|make|thing|stuff|good|bad|nice)\b/i.test(text)) directions.push('更地道')
      if (text.split(/[.!?。！？]+/).some((s) => s.trim().split(/\s+/).length > 22)) directions.push('拆长句')
      if (!/(however|moreover|furthermore|consequently|demonstrate|significant|essential|crucial|beneficial)/i.test(text)) {
        directions.push('更学术')
      }
      if (directions.length === 0) directions.push('更自然', '更正式')
    }
    const out = directions.slice(0, 4)
    await streamText(`方向：${out.join('、')}`, opts, 30)
    recordTokens(input.text, out.join('、'))
    return { directions: out }
  }

  async polishText(input: PolishTextInput, opts?: StreamOptions): Promise<PolishTextResult> {
    await sleep(800)
    throwIfAborted(opts?.signal)
    const text = input.text
    const instruction = input.instruction
    const changes: string[] = []
    let polished = text

    // 规则表：每组按指令关键词应用；只记录真正发生了替换的规则
    const rules: Array<[RegExp, string, string]> = [
      // [0,2) 更简洁
      [/\bin order to\b/gi, 'to', 'in order to → to'],
      [/\bvery\b|\breally\b/gi, '', '删去口头冗余（very/really）'],
      // [2,7) 更正式
      [/don't/gi, 'do not', "don't → do not"],
      [/can't/gi, 'cannot', "can't → cannot"],
      [/\bgonna\b/gi, 'going to', 'gonna → going to'],
      [/\bwanna\b/gi, 'want to', 'wanna → want to'],
      [/\bI'm\b/gi, 'I am', "I'm → I am"],
      // [7,16) 更学术 / 词汇升级
      [/\bget\b/gi, 'obtain', 'get → obtain'],
      [/\bgood\b/gi, 'beneficial', 'good → beneficial'],
      [/\bbut\b/gi, 'however', 'but → however'],
      [/\bthink\b/gi, 'believe', 'think → believe'],
      [/\bimportant\b/gi, 'crucial', 'important → crucial'],
      [/\bmany\b/gi, 'numerous', 'many → numerous'],
      [/\bshow\b/gi, 'demonstrate', 'show → demonstrate'],
      [/\bbig\b/gi, 'significant', 'big → significant'],
      [/\bvery\b/gi, 'remarkably', 'very → remarkably'],
      // [16,19) 更地道 / 更自然
      [/\ba lot of\b/gi, 'plenty of', 'a lot of → plenty of'],
      [/\bin my opinion\b/gi, 'from my perspective', 'in my opinion → from my perspective'],
      [/\bkids\b/gi, 'children', 'kids → children'],
    ]
    const applyRules = (range: Array<[RegExp, string, string]>) => {
      for (const [re, to, note] of range) {
        const next = polished.replace(re, to)
        if (next !== polished) {
          polished = next
          changes.push(note)
        }
      }
    }

    if (/简洁/.test(instruction)) {
      applyRules(rules.slice(0, 2))
      polished = polished.replace(/\s{2,}/g, ' ').trim()
    }
    if (/正式/.test(instruction)) applyRules(rules.slice(2, 7))
    if (/学术|词汇|升级/.test(instruction)) applyRules(rules.slice(7, 16))
    if (/地道|自然/.test(instruction)) applyRules(rules.slice(16, 19))
    if (/长句|拆句/.test(instruction)) {
      const segs = text
        .split(/(?<=[.!?])\s+/)
        .map((s) => s.trim())
        .filter(Boolean)
      if (segs.length > 1) {
        polished = segs.map((s) => s.charAt(0).toUpperCase() + s.slice(1)).join('.')
        changes.push('长句按句意切分为短句')
      }
    }
    // 兜底（如默认「整体润色」）：做一轮词汇升级，保证演示中输出可见变化
    if (changes.length === 0) applyRules(rules.slice(7, 16))
    const comment =
      changes.length > 0
        ? `（离线演示）已按「${instruction}」方向调整：${changes.join('；')}。配置 AI 供应商后可获得真实润色与逐点点评。`
        : `（离线演示）这段表达本身已经很地道，无需大幅改动；配置 AI 供应商后可获得更专业的润色与点评。`
    await streamText(polished, opts, 30)
    recordTokens(`${input.text}｜${input.instruction}`, polished)
    return { polishedText: polished, comment }
  }

  async complete(context: string, opts?: StreamOptions): Promise<string> {
    await sleep(420)
    const tail = context.slice(-300)
    let suggestion: string
    if (/React|useState|useEffect|组件|hook/i.test(tail)) {
      suggestion = '另外要注意，effect 的依赖数组必须保持稳定引用，配合 useMemo 可以避免不必要的重渲染；如果订阅了外部 store，优先使用 useSyncExternalStore。'
    } else if (/Rust|所有权|借用/.test(tail)) {
      suggestion = '可以进一步用生命周期标注把这段借用关系显式化，编译器的报错信息其实已经给出了修复方向。'
    } else if (/接口|联调|后端/.test(tail)) {
      suggestion = '建议把字段约定同步到接口文档，并约前端同学过一次边界 case：空列表、超时重试和幂等键的生成规则。'
    } else {
      suggestion = '回过头看，今天这件事的关键在于先理清了边界条件再动手，下次可以把这个思路固化为 checklist。'
    }
    const out = await streamText(suggestion, opts, 34)
    recordTokens(tail, out)
    return out
  }

  async summarize(markdown: string, opts?: StreamOptions): Promise<string> {
    await sleep(600)
    const plain = markdown.replace(/[#>*`\-|[\]()#]/g, ' ').replace(/\s+/g, ' ').trim()
    const sentences = plain.split(/(?<=[。！？!?.])/).filter((s) => s.trim().length > 4)
    const main = sentences.slice(0, 2).join('').slice(0, 120)
    const reply = `这篇便签主要记录了：${main || plain.slice(0, 80) || '（内容较短）'}`
    const out = await streamText(reply, opts, 30)
    recordTokens(markdown, out)
    return out
  }

  async extractTodos(markdown: string): Promise<string[]> {
    await sleep(300)
    const todos: string[] = []
    for (const line of markdown.split('\n')) {
      const m = line.match(/^\s*[-*]\s+\[ \]\s+(.+)$/)
      if (m) todos.push(m[1].trim())
    }
    for (const plan of parseDailyDigest(markdown).plans) {
      if (!todos.includes(plan)) todos.push(plan)
    }
    recordTokens(markdown, todos.join(''))
    return todos
  }

  async generateReport(input: GenerateReportInput, opts?: StreamOptions): Promise<string> {
    await sleep(900)
    throwIfAborted(opts?.signal)
    const full = input.extraContext
      ? buildReportMarkdown(input.type, input.notes, input.dateRange) + `\n\n${input.extraContext}`
      : buildReportMarkdown(input.type, input.notes, input.dateRange)
    const out = await streamText(full, opts, 28)
    recordTokens(input.notes.map((n) => n.contentMarkdown).join('\n'), out)
    return out
  }

  async ask(question: string, opts?: AskOptions): Promise<AskResult> {
    const signal = opts?.signal
    const started = Date.now()
    const total = useNotesStore.getState().notes.filter((n) => !n.deletedAt).length
    const hits = retrieveNotes(question, 3, opts?.scope)
    const keywords = [...new Set(hits.flatMap((h) => h.note.tags))].slice(0, 4)

    const steps: ThinkingStep[] = []
    const pushStep = async (label: string, detail: string, durationMs: number) => {
      throwIfAborted(signal)
      await sleep(durationMs)
      steps.push({ id: `step-${steps.length}`, label, detail, durationMs })
      opts?.onThinking?.([...steps])
    }

    await pushStep('解析问题意图', keywords.length > 0 ? `提取关键词：${keywords.join('、')}` : '按语义提取问题关键词', 420)
    await pushStep('检索相关便签', `在 ${total} 篇便签中匹配到 ${hits.length} 篇相关内容`, 520)
    await pushStep('交叉验证信息', hits.length > 1 ? '按时间线比对多篇内容，确认一致性' : '核对引用内容与问题相关性', 380)
    await pushStep('组织回答', '生成带引用溯源的回答', 300)

    const elapsed = ((Date.now() - started) / 1000).toFixed(1)
    let answer: string
    if (hits.length > 0) {
      const lines = hits.map((h) => {
        const date = format(new Date(h.note.createdAt), 'M月d日')
        return `- 在 **${h.note.title}**（${date}）中记录：${h.excerpt}`
      })
      answer = `根据你的便签，我找到了 ${hits.length} 篇相关内容：\n\n${lines.join('\n')}\n\n（以上内容均由你的历史便签检索得出，耗时 ${elapsed}s）`
    } else {
      answer = `我在你的便签中没有找到与「${question.slice(0, 24)}」直接相关的内容。\n\n可以试试：\n- 换个更具体的关键词，比如技术名词或项目名\n- 先在首页快速记录一些相关内容，之后我就能帮你回忆了`
    }
    const out = await streamText(answer, opts, 28)
    recordTokens(question, out)

    const sources: NoteSource[] = hits.map((h) => ({
      noteId: h.note.id,
      title: h.note.title,
      excerpt: h.excerpt,
    }))
    return { answer: out, sources, thinkingSteps: steps }
  }

  /* ---------------- 个人知识库：知识卡片提炼（规则模拟） ---------------- */

  // 隐私脱敏：与 openaiProvider 同款规则，mock 阶段仅作数据清洗演示（去链接/手机号占位）
  async extractKnowledge(input: ExtractKnowledgeInput, opts?: StreamOptions): Promise<KnowledgeDraft> {
    await sleep(800)
    throwIfAborted(opts?.signal)
    const level = input.level ?? DEFAULT_KNOWLEDGE_LEVEL
    const lv = KNOWLEDGE_LEVELS.find((l) => l.value === level) ?? KNOWLEDGE_LEVELS[1]
    let raw = input.raw.trim()
    // 轻量脱敏：手机号/邮箱/长链接占位（mock 演示）
    raw = raw.replace(/1[3-9]\d{9}/g, '[手机号已脱敏]').replace(/[\w.-]+@[\w.-]+\.\w+/g, '[邮箱已脱敏]').replace(/https?:\/\/[^\s]{12,}/g, '[链接已脱敏]')
    // 标题：首个 # 标题，否则首行
    const titleLine = raw.split('\n').find((l) => l.trim().startsWith('#'))?.replace(/^#+\s*/, '').trim()
    const firstLine = raw.split('\n').find((l) => l.trim())?.trim() ?? ''
    const title = (titleLine ?? firstLine).slice(0, 30) || '未命名知识卡'
    // 摘要：句数随级别增加（精简/标准 1 句、深入 3 句、专家 5 句），截断到级别字数上限
    const plain = raw.replace(/[#>*`\-|[\]()]/g, ' ').replace(/\s+/g, ' ').trim()
    const sentences = plain.split(/(?<=[。！？!?.])/).filter((s) => s.trim().length > 4)
    const sentCount = level === 'expert' ? 5 : level === 'deep' ? 3 : 1
    const summary = sentences.slice(0, sentCount).join('').trim().slice(0, lv.summaryMax) || plain.slice(0, lv.summaryMax)
    // 要点：优先取原有列表行，否则补后段句子（每条 ≤ 30 字，条数随级别上限）
    const bulletLines = raw
      .split('\n')
      .map((l) => l.replace(/^\s*(?:[-*+]|\d+[.、])\s*/, '').trim())
      .filter((l) => l.length >= 6 && l.length <= 30 && !l.startsWith('#'))
    const fallback = sentences.slice(1, 8).map((s) => s.trim().slice(0, 30))
    const points = [...new Set([...bulletLines, ...fallback])].slice(0, lv.pointsMax)
    // 关键词：优先取 #标签，再补 2 字以上实词（去停用词），个数随级别上限
    const tagWords = [...raw.matchAll(/#([\p{L}\p{N}]+)/gu)].map((m) => m[1]).filter((w) => w.length >= 2)
    const keywords = [...new Set(tagWords)].slice(0, lv.keywordMax)
    const draft: KnowledgeDraft = {
      title,
      summary,
      points,
      keywords,
      category: '',
      analysis: lv.hasAnalysis
        ? `## 核心分析\n${sentences.slice(0, 2).join('').slice(0, 120)}（模拟：深入分析将围绕素材的因果关系、关键机制与内在逻辑展开结构化剖析。）`
        : undefined,
      expand: lv.hasExpand
        ? `## 应用与延伸\n围绕该主题补充相关概念、实际应用场景与延伸阅读方向。（模拟：专家级拓展。）`
        : undefined,
    }
    recordTokens(raw, JSON.stringify(draft))
    return draft
  }

  /* ---------------- 截屏视觉分析（mock） ---------------- */

  async analyzeScreenshot(input: AnalyzeScreenshotInput, opts?: StreamOptions): Promise<AnalyzeScreenshotResult> {
    await sleep(600)
    throwIfAborted(opts?.signal)
    const app = input.app ?? 'FishNote'
    const title = input.windowTitle ?? ''
    // 基于 app/标题的模板化摘要（脱敏后）
    const pools: Record<string, string[]> = {
      '开发': [
        `正在 ${app} 中进行代码开发/调试相关工作${title ? '（' + title.slice(0, 20) + '）' : ''}。`,
        `在 ${app} 内查看或编写项目代码，涉及接口/组件/构建流程。`,
      ],
      '沟通': [
        `正在 ${app} 内处理工作沟通事项，已脱敏具体对话内容。`,
        `在沟通工具中跟进任务进展与待办（主题已提炼，原话已脱敏）。`,
      ],
      '文档': [
        `正在 ${app} 中撰写或整理文档/方案资料。`,
      ],
      '默认': [
        `正在 ${app} 中处理${title ? '「' + title.slice(0, 16) + '」相关' : ''}工作任务。`,
        `当前在 ${app} 内进行的日常工作活动（已按隐私规则脱敏）。`,
      ],
    }
    // 简易按 app 关键词映射类别
    const lower = `${app} ${title}`.toLowerCase()
    let cat: keyof typeof pools = '默认'
    if (/code|vscode|idea|xcode|terminal|git/i.test(lower)) cat = '开发'
    else if (/微信|飞书|钉钉|slack|mail|outlook/i.test(lower)) cat = '沟通'
    else if (/notion|doc|word|wps|confluence/i.test(lower)) cat = '文档'
    const list = pools[cat]
    const summary = list[Math.floor(Math.random() * list.length)]
    return { summary, provider: 'mock', model: 'mock-vision' }
  }

  /* ---------------- 口语语音识别修复 ---------------- */

  async polishSpeech(input: PolishSpeechInput, opts?: StreamOptions): Promise<PolishSpeechResult> {
    await sleep(500)
    throwIfAborted(opts?.signal)
    let text = input.answer
    let changed = false

    // 规则 1：修复重复词（I I I went → I went）
    const repeatFixed = text.replace(/\b(\w+)(\s+\1){2,}\b/gi, (_, w: string) => {
      changed = true
      return w
    })
    text = repeatFixed

    // 规则 2：去除常见填充词（um, uh, like, you know, I mean）
    const fillerFixed = text.replace(/\b(um|uh|erm|ah|like|you know|I mean|sort of|kind of)\b[,.]?\s*/gi, (_, filler: string) => {
      // 只去除非句首的填充词，保留 like 作为动词的情况
      if (filler.toLowerCase() === 'like' && !/^[,.]?\s*(um|uh|erm|ah)/i.test(text.slice(text.indexOf(filler)))) return ''
      changed = true
      return ''
    })
    text = fillerFixed

    // 规则 3：修复双空格
    const spaceFixed = text.replace(/ {2,}/g, ' ')
    if (spaceFixed !== text) changed = true
    text = spaceFixed

    // 规则 4：修复句首小写
    const capitalFixed = text.replace(/(^|[.!?]\s+)([a-z])/g, (_m, pre: string, letter: string) => {
      changed = true
      return pre + letter.toUpperCase()
    })
    text = capitalFixed

    text = text.trim()

    return { polished: text, hasChanges: changed }
  }

  /* ---------------- IELTS 写作批改 ---------------- */

  async correctWriting(input: CorrectWritingInput, opts?: StreamOptions): Promise<CorrectWritingResult> {
    await sleep(1500)
    throwIfAborted(opts?.signal)
    const { content } = input
    const sentences = content.split(/(?<=[.。!！?？\n])/).filter((s) => s.trim().length > 5)
    const wordCount = content.split(/\s+/).filter(Boolean).length
    const baseTR = Math.min(9, 5 + wordCount / 80)
    const baseCC = Math.min(9, 5.5 + sentences.length / 8)
    const baseLR = Math.min(9, 5 + Math.min(20, wordCount / 40) * 0.2)
    const baseGRA = Math.min(9, 5.5 + sentences.filter((s) => s.length > 40).length * 0.3)
    const score = {
      tr: Math.round(baseTR * 2) / 2,
      cc: Math.round(baseCC * 2) / 2,
      lr: Math.round(baseLR * 2) / 2,
      gra: Math.round(baseGRA * 2) / 2,
      total: 0,
    }
    score.total = Math.round(((score.tr + score.cc + score.lr + score.gra) / 4) * 2) / 2

    const pool: Array<{ category: CorrectWritingResult['suggestions'][number]['category']; tips: string[] }> = [
      { category: 'tr', tips: ['题目核心论点未充分展开，建议增加具体例证', '部分段落与题目关联不够紧密'] },
      { category: 'cc', tips: ['段落间过渡略显生硬，建议使用更自然的衔接词', '文章结构逻辑性可加强'] },
      { category: 'lr', tips: ['部分词汇重复使用较多，建议替换同义词', '可适当升级部分基础词汇'] },
      { category: 'gra', tips: ['存在少量主谓一致错误', '建议丰富句型结构，交替使用简单句和复合句'] },
    ]

    const suggestions: CorrectWritingResult['suggestions'] = sentences.slice(0, 4).map((s, i) => {
      const p = pool[i % pool.length]
      return {
        // 必须返回完整原句（不截断），否则前端句子定位模块无法把建议匹配回原文
        original: s.trim(),
        suggestion: s.trim().slice(0, 60) + (p.category === 'lr' ? ' [建议：使用更地道表达]' : ' [修改建议]'),
        explanation: p.tips[i % p.tips.length],
        category: p.category,
        severity: (i === 0 ? 'major' : i === 3 ? 'critical' : 'minor') as 'minor' | 'major' | 'critical',
      }
    })

    const generalFeedback = `总体得分 ${score.total}。${score.total >= 7 ? '文章整体质量不错！' : score.total >= 6 ? '文章有一定基础，继续加油！' : '建议加强基础训练。'} Task Response ${score.tr >= 7 ? '论点回应充分' : '需更紧扣题目'}；词汇${score.lr >= 7 ? '丰富度不错' : '可多使用同义替换'}。`

    const correctedContent = content + '\n\n<!-- AI 润色版本（mock 模式仅演示结构） -->'
    // AI 中文概要：从题目/内容提取关键词套模板（mock 无真实语义理解，仅演示概要形式）
    const kw = (input.topic || content)
      .trim()
      .replace(/[^\w一-龥]+/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 4)
      .join(' ')
    const essaySummary = kw ? `围绕「${kw.slice(0, 14)}」的写作练习` : '雅思写作练习'
    const result = { score, suggestions, correctedContent, generalFeedback, summary: essaySummary }
    const summary = `## IELTS 写作批改\n\n**总分**: ${score.total} / 9.0\n\n| 维度 | 分数 |\n|------|------|\n| TR | ${score.tr} |\n| CC | ${score.cc} |\n| LR | ${score.lr} |\n| GRA | ${score.gra} |\n\n${generalFeedback}`
    await streamText(summary, opts, 28)
    recordTokens(JSON.stringify(input), JSON.stringify(result))
    return result
  }

  /* ---------------- IELTS 写作：随机出题 + 范文（固定题库演示） ---------------- */

  async generateWritingTopic(input: GenerateWritingTopicInput, opts?: StreamOptions): Promise<WritingTopic> {
    await sleep(900)
    throwIfAborted(opts?.signal)
    const bank = MOCK_TOPIC_BANK[input.type]
    // 避重：优先取未出过的题（按「标题\n完整题目」全文匹配）；题库出完则循环第一道
    const fresh = bank.find((t) => !input.exclude.includes(`${t.title}\n${t.description}`))
    const topic = fresh ?? bank[0]
    recordTokens(`${input.type} x${input.exclude.length}`, topic.title)
    return topic
  }

  /* ---------------- IELTS 口语：AI 出题 + 表达评分 + 思路提示/答题大纲（固定题库演示） ---------------- */

  async generateSpeakingTopic(input: GenerateSpeakingTopicInput, opts?: StreamOptions): Promise<SpeakingTopic> {
    await sleep(900)
    throwIfAborted(opts?.signal)
    const bank = MOCK_SPEAKING_BANK[input.part]
    // 避重：优先取未出过的题（按题干全文匹配）；题库出完则循环第一道
    const fresh = bank.find((t) => !input.exclude.includes(t.question))
    const topic = fresh ?? bank[0]
    recordTokens(`speaking-topic ${input.part}`, topic.question)
    return topic
  }

  async gradeSpeaking(input: GradeSpeakingInput, opts?: StreamOptions): Promise<GradeSpeakingResult> {
    await sleep(1200)
    throwIfAborted(opts?.signal)
    const items = input.items.map((it) => {
      const before = firstSentence(it.answer)
      if (input.recheck) {
        return {
          diagnosis: `复查：这一版比上一轮有明显进步，内容更具体、结构更完整。还可以继续打磨：句与句之间多用连接词衔接，收尾时回扣题目观点，让回答更有整体感。`,
          upgrades: [
            { before, after: `What strikes me most is that ${before.toLowerCase().replace(/[.!?。！？]$/, '')}, which has genuinely changed the way I look at things.`, note: '升级为「强调句 + 非限制性定语从句」，观点更突出、衔接更紧凑。', translation: '最让我印象深刻的是……，它确实改变了我看待事物的方式。' },
            { before, after: `Had I not gone through this, I would never have realised how much it could teach me.`, note: '虚拟语气倒装句式，适合在结尾升华观点，是 7+ 分的标志性句式。', translation: '如果我没有经历过这件事，我永远不会意识到它能教会我多少。' },
          ],
          expressions: [
            { phrase: 'on reflection', meaning: '回过头来看（替换 thinking about it now）', example: 'On reflection, I believe that decision was absolutely right.' },
            { phrase: 'a game changer', meaning: '带来质变的事物/经历', example: 'Learning to code turned out to be a game changer for my career.' },
          ],
          referenceAnswer: `Looking back at my answer, I would now say that this experience has been far more rewarding than I first realised. The most valuable part, I think, was the confidence it gave me — the confidence to express myself clearly and to embrace mistakes as part of growth. On reflection, I believe that is exactly what speaking practice is all about: not perfection, but progress.`,
        }
      }
      return {
        diagnosis: `诊断：整体意思表达清楚，提升重点在**句式多样性与逻辑连贯性**——①「${before.slice(0, 24)}…」句式偏平铺直叙，句间衔接还可以更顺；②用词较基础（good、important 等高频词反复出现），可以用更精准的地道表达替换。拼写或轻微语法口误不影响理解，不用纠结。`,
        upgrades: [
          { before, after: `What strikes me most about this is that ${before.toLowerCase().replace(/[.!?。！？]$/, '')}, which has genuinely shaped the way I see things.`, note: '把平铺直叙升级为「强调句 + 非限制性定语从句」，观点更突出、衔接更紧凑。', translation: '最让我印象深刻的是……，它确实塑造了我看待事物的方式。' },
          { before, after: `Were it not for this experience, I doubt I would have developed such a strong sense of it.`, note: '虚拟语气倒装句式，适合在 Part 2/3 结尾升华观点，是 7+ 分的标志性句式。', translation: '如果不是这段经历，我怀疑自己不会对它有如此强烈的体会。' },
        ],
        expressions: [
          { phrase: 'play a pivotal role in', meaning: '在…中起关键作用（比 play an important role 更书面）', example: 'Family education plays a pivotal role in shaping a child’s values.' },
          { phrase: 'It dawned on me that', meaning: '我逐渐意识到…（地道替换 I realized that）', example: 'It dawned on me that practice matters far more than talent.' },
          { phrase: 'a double-edged sword', meaning: '双刃剑（利弊类话题高频）', example: 'Social media is a double-edged sword for teenagers.' },
        ],
        referenceAnswer: input.part === 'part2'
          ? `To begin with, I would like to talk about ${input.topic}. The reason I feel strongly about this is that it has played a pivotal role in shaping who I am today. For instance, when I was younger, I used to think it was just an ordinary part of life, but over time I have come to realise how significant it truly is. What strikes me most is that it has taught me the value of consistency and hard work — qualities that I now apply in every aspect of my daily routine. Moreover, it has opened up new opportunities for me to connect with like-minded people and grow both personally and professionally. Looking back, I genuinely believe this is one of the most rewarding experiences I have ever had, and I would recommend it to anyone who is looking for meaningful growth.`
          : input.part === 'part3'
          ? `I think ${input.topic} is something that affects people in different ways. From my perspective, the most important aspect is that it encourages us to step out of our comfort zone and try new things. For example, I have noticed that people who embrace it tend to develop stronger problem-solving skills and a more open mindset. That said, it is not without its challenges — it requires patience and a willingness to learn from mistakes. Ultimately, I believe it is a valuable experience that can shape us in positive ways.`
          : `Well, I would say that ${input.topic} is something I feel quite strongly about. It has played a significant role in my life, and I have come to appreciate it more over time. What I like most is how it has helped me grow as a person and connect with others.`,
      }
    })
    const totalWords = input.items.reduce((acc, it) => acc + it.answer.trim().split(/\s+/).filter(Boolean).length, 0)
    const criteria = input.recheck ? undefined : mockSpeakingCriteria(input.items.map((it) => it.answer))
    // 综合分 = 四项子分平均后取 0.5 档（与 openai 提示词口径一致）
    const band = criteria
      ? Math.round((criteria.reduce((acc, c) => acc + c.score, 0) / criteria.length) * 2) / 2
      : mockSpeakingBand(totalWords)
    const overall = input.recheck
      ? undefined
      : `整体点评：本次 ${input.items.length} 道题都围绕「${input.topic}」展开。你的回答结构完整、态度真诚，最大的提升空间在于**句式多样性**与**词汇的地道度**——试着把答案中的平铺句改写为从句与强调句，并用给出的替换表达替换高频基础词。Part 2 注意用「总起 → 细节 → 感受升华」的结构撑满内容。`
    const bandHint = input.recheck ? undefined : band.toFixed(1)
    recordTokens(`speaking x${input.items.length}${input.recheck ? ' recheck' : ''}`, input.topic)
    return { overall, bandHint, criteria, items }
  }

  /** 口语思路提示（mock：固定演示要点，结构贴近真实输出） */
  async speakingHint(input: SpeakingAssistInput, opts?: StreamOptions): Promise<string> {
    await sleep(700)
    throwIfAborted(opts?.signal)
    const isPart1 = input.part === 'part1'
    const out = isPart1
      ? `- 直接回答 + 一个小细节（例如 *Yes, I do. I find it really relaxing.*）
- 补充一个具体例子或原因（例如 *For example, I usually…*）`
      : `- 开门见山点题：用「直接回应 + 感受词」开场，让考官立刻知道你理解了题目（例如 *To be honest, I've never really thought about it until now…*）
- 讲一个具体的小经历：细节越具体越有画面感，用时间顺序词串联（例如 *When I was in high school, …*），给「${input.topic}」这个主题一个真实的故事支点
- 补充对比视角：从「过去 vs 现在」或「他人 vs 自己」展开，丰富回答层次（例如 *Compared with my childhood, things have changed a lot…*）
- 收尾回扣题目：用一句感想或总结收束，体现观点完整（例如 *Overall, I would say it has shaped me in a positive way.*）`
    await streamText(`思路提示已生成`, opts, 28)
    recordTokens(`${input.part} ${input.question}`, out)
    return out
  }

  /** 口语答题大纲（mock：Part 1 简短参考回答 / Part 2/3 完整大纲） */
  async speakingOutline(input: SpeakingAssistInput, opts?: StreamOptions): Promise<string> {
    await sleep(900)
    throwIfAborted(opts?.signal)
    const isPart1 = input.part === 'part1'
    const out = isPart1
      ? `Yes, I do. I really enjoy it because it helps me relax after a busy day. For example, I usually spend about an hour on it every evening.

**高分表达**
- *after a busy day* — 忙碌的一天之后`
      : `**Opening — 直接回应 + 表态**（一句话点题并给出态度，避免"我要想一想"式的无效开场）
To be honest, this is a topic I feel quite strongly about.

**Point 1 — 具体经历**（讲一个 3-4 句的小故事：时间、地点、人物、当时的感受，用时间顺序词衔接）
When I was in high school, I first came across this in a very ordinary way…
- 细节 1：当时的环境与心情
- 细节 2：一件让你印象最深的小事

**Point 2 — 对比与反思**（从「过去 vs 现在」对比中提炼观点，体现思考深度）
Compared with that time, I now see it from a completely different angle…

**Ending — 回扣题目收尾**（一句感想或总结即可）
Overall, I would say this experience has shaped me in a positive way.

**高分表达**
- *To be honest* — 坦诚开场（替换 I think）
- *Compared with …* — 对比衔接（替换 But now）
- *It dawned on me that …* — 逐渐意识到（替换 I realized that）
- *step out of my comfort zone* — 突破舒适区（体验类话题高频）`
    await streamText(`大纲已生成`, opts, 28)
    recordTokens(`${input.part} ${input.question}`, out)
    return out
  }

  /** 口语主题关键句（mock：固定演示句，结构贴近真实输出） */
  async generateSpeakingKeySentences(input: GenerateSpeakingKeySentencesInput, opts?: StreamOptions): Promise<string> {
    await sleep(900)
    throwIfAborted(opts?.signal)
    const t = input.topic || '这个话题'
    const partTip = input.part === 'part1' ? '日常问答' : input.part === 'part2' ? '话题卡独白' : '观点讨论'
    const out = `以下是「${t}」在 IELTS 口语 ${partTip} 中值得掌握的关键句（离线演示）：

**观点句**
- *To be honest, I've never really thought about ${t} in that way before, but I'd say...* — 说实话，我以前还真没从这个角度想过${t}，但我会说……
- *What I value most about ${t} is that it gives me a chance to...* — 关于${t}我最看重的是，它给了我一个……的机会

**经历/细节句**
- *I can still remember the first time I came across ${t}; it was...* — 我还记得第一次接触${t}的时候，那是在……
- *What made it memorable was not the ... itself, but the way it ...* — 让它令人难忘的不是……本身，而是它……的方式

**对比/转折句**
- *Compared with my childhood, ${t} has changed dramatically...* — 和童年时相比，${t}已经发生了巨大的变化……
- *While some people argue that ..., I tend to believe that ...* — 虽然有人认为……，但我倾向于认为……

**收尾升华句**
- *Overall, I would say ${t} has shaped the way I see the world in a positive way.* — 总的来说，我认为${t}以积极的方式塑造了我看世界的方式。
- *On reflection, it is not the result but the process that really matters.* — 回过头看，真正重要的不是结果，而是过程。`
    await streamText(`主题关键句已生成`, opts, 28)
    recordTokens(`speaking-key-sentences ${input.part}`, out)
    return out
  }

  async generateModelAnswer(input: GenerateModelAnswerInput, opts?: StreamOptions): Promise<string> {
    await sleep(600)
    throwIfAborted(opts?.signal)
    const essay = input.type === 'task1' ? MOCK_MODEL_ANSWER_T1 : MOCK_MODEL_ANSWER_T2
    const out = await streamText(essay, opts, 28)
    recordTokens(input.topic, out)
    return out
  }

  /* ---------------- IELTS 范文解析 ---------------- */

  /** 范文解析（mock：从范文句子提取 canned 三段式解析，演示结构；sentenceIndex 保留原范文序号） */
  async analyzeModelEssay(input: AnalyzeModelEssayInput, opts?: StreamOptions): Promise<ModelEssayAnalysisItem[]> {
    await sleep(1200)
    throwIfAborted(opts?.signal)
    // 切分规则与前端渲染/提示词一致（句末标点后跟空格/换行）；filter/slice 时保留原始序号
    const sentences = input.essay
      .split(/(?<=[.!?])\s+/)
      .map((s, i) => ({ s: s.trim(), i }))
      .filter(({ s }) => s.length > 10 && !s.startsWith('<!--'))
      .slice(0, 6)
    const levels: ModelEssayAnalysisItem['level'][] = ['basic', 'advanced', 'expert']
    const items: ModelEssayAnalysisItem[] = sentences.map(({ s, i }, idx) => ({
      level: levels[idx % 3],
      sentenceIndex: i,
      excerpt: s,
      highlight: `（离线演示）这句${idx % 3 === 0 ? '用词准确地道（Lexical Resource），是值得积累的搭配' : idx % 3 === 1 ? '句式结构丰富（Grammatical Range），长短句交错有节奏感' : '作为段落论点的支撑（Coherence & Cohesion），逻辑衔接自然'}，6 分考生通常只会写平铺直叙的短句。`,
      transfer: `（离线演示）写作时在${idx % 3 === 0 ? '描述类段落' : idx % 3 === 1 ? '论述类段落' : '论点支撑处'}借鉴这种表达。例句：${s.slice(0, 40)}… 可以套用到你的作文里。`,
    }))
    await streamText(`解析完成，共 ${items.length} 条学习点（由简入深）`, opts, 28)
    recordTokens(input.topic, JSON.stringify(items))
    return items
  }

  /* ---------------- IELTS 写作：中译辅助 ---------------- */

  /** 中译辅助（mock 无真实语义理解，返回演示占位翻译） */
  async translate(texts: string[], opts?: StreamOptions): Promise<string[]> {
    await sleep(500)
    throwIfAborted(opts?.signal)
    const out = texts.map((t, i) => `（离线演示翻译 ${i + 1}）${t.slice(0, 12)}… 的中文译文`)
    await streamText(`翻译完成 ${out.length} 段`, opts, 28)
    recordTokens(JSON.stringify(texts), JSON.stringify(out))
    return out
  }

  /* ---------------- IELTS 词汇生成 ---------------- */

  async generateVocabList(input: GenerateVocabInput, opts?: StreamOptions): Promise<VocabItem[]> {
    await sleep(1000)
    throwIfAborted(opts?.signal)
    const { text, difficulty, excludeWords = [] } = input
    const words = text
      .split(/\s+/)
      .map((w) => w.replace(/^[^a-zA-Z]+|[^a-zA-Z]+$/g, ''))
      .filter((w) => w.length >= 4 && /[aeiou]/i.test(w) && !excludeWords.includes(w.toLowerCase()))
    const uniqueWords = [...new Set(words)]
    const diffFilter = { easy: (w: string) => w.length <= 6, medium: (w: string) => w.length >= 5 && w.length <= 9, hard: (w: string) => w.length >= 7 }
    const candidates = uniqueWords.filter(diffFilter[difficulty]).slice(0, input.count || 8)

    const mockDB: Record<string, { meaning: string; example: string; translation: string }> = {
      environment: { meaning: '环境', example: 'Protecting the environment is crucial.', translation: '保护环境至关重要。' },
      sustainable: { meaning: '可持续的', example: 'We need sustainable energy solutions.', translation: '我们需要可持续的能源解决方案。' },
      significant: { meaning: '显著的', example: 'There was a significant improvement.', translation: '情况有了显著改善。' },
      analysis: { meaning: '分析', example: 'A thorough analysis is required.', translation: '需要进行全面分析。' },
      government: { meaning: '政府', example: 'The government introduced new policies.', translation: '政府出台了新政策。' },
      technology: { meaning: '技术', example: 'Technology has transformed education.', translation: '技术已经改变了教育。' },
      research: { meaning: '研究', example: 'Recent research suggests new approaches.', translation: '最近的研究提出了新方法。' },
      evidence: { meaning: '证据', example: 'There is strong evidence to support this.', translation: '有强有力的证据支持这一点。' },
      approach: { meaning: '方法', example: 'A different approach might work better.', translation: '换个方法可能会更有效。' },
      demonstrate: { meaning: '展示', example: 'The study demonstrates the importance of practice.', translation: '该研究展示了实践的重要性。' },
      consequence: { meaning: '后果', example: 'Climate change has serious consequences.', translation: '气候变化会带来严重后果。' },
      phenomenon: { meaning: '现象', example: 'This is a common phenomenon.', translation: '这是一种常见现象。' },
      perspective: { meaning: '视角', example: 'From a global perspective, this matters.', translation: '从全球视角来看，这一点很重要。' },
      fundamental: { meaning: '基本的', example: 'Reading is a fundamental skill.', translation: '阅读是一项基本技能。' },
      comprehensive: { meaning: '全面的', example: 'We need a comprehensive review.', translation: '我们需要进行一次全面审查。' },
    }

    const items: VocabItem[] = candidates.map((word, i) => {
      const lower = word.toLowerCase()
      const mock = mockDB[lower] || { meaning: `(${difficulty === 'easy' ? '基础' : difficulty === 'medium' ? '进阶' : '高级'}词汇)`, example: `The concept of ${word} is widely discussed.`, translation: `「${word}」这一概念被广泛讨论。` }
      return {
        id: `vocab-${i}-${Date.now()}`, word, phonetic: `/${lower}/`, meaning: mock.meaning,
        exampleSentence: mock.example, exampleTranslation: mock.translation, tag: 'IELTS', starred: false, mastery: 0,
        nextReview: new Date().toISOString(), difficulty,
        sourceText: text.slice(Math.max(0, text.indexOf(word) - 30), text.indexOf(word) + word.length + 30),
        createdAt: new Date().toISOString(),
      }
    })
    await streamText(`从文章中提取了 ${items.length} 个${difficulty === 'easy' ? '基础' : difficulty === 'medium' ? '进阶' : '高级'}词汇`, opts, 28)
    recordTokens(JSON.stringify(input), JSON.stringify(items))
    return items
  }

  /* ---------------- IELTS 学习计划生成 ---------------- */

  async generateStudyPlan(input: GenerateStudyPlanInput, opts?: StreamOptions): Promise<StudyPlanGroup[]> {
    await sleep(1200)
    throwIfAborted(opts?.signal)
    const { currentScore, targetScore, examDate, weeklyHours } = input
    const daysUntilExam = Math.max(1, Math.ceil((new Date(examDate).getTime() - Date.now()) / 86400000))
    const weeks = Math.max(1, Math.ceil(daysUntilExam / 7))
    const phases = weeks <= 4
      ? [{ name: '基础夯实', icon: '📖', w: Math.ceil(weeks * 0.4) }, { name: '强化突破', icon: '🎯', w: Math.ceil(weeks * 0.4) }, { name: '冲刺模拟', icon: '🚀', w: Math.ceil(weeks * 0.2) }]
      : [{ name: '基础阶段', icon: '📖', w: Math.ceil(weeks * 0.3) }, { name: '强化阶段', icon: '🎯', w: Math.ceil(weeks * 0.3) }, { name: '提升阶段', icon: '📈', w: Math.ceil(weeks * 0.25) }, { name: '冲刺阶段', icon: '🚀', w: Math.ceil(weeks * 0.15) }]
    let order = 0
    const groups: StudyPlanGroup[] = []
    for (const phase of phases) {
      // 条目在阶段内均匀分散到各周的工作日（第 1 周从今天起算），供首页今日计划按 dueDate 取当天任务
      const due = (i: number) => format(addDays(new Date(), order * 7 + Math.floor(((phase.w * 7) / 5) * i)), 'yyyy-MM-dd')
      const items: PlanItem[] = [
        { id: `sp-${order}-1`, text: `每日听力练习 ${Math.round(weeklyHours * 0.25)} 分钟`, done: false, order: order * 10, priority: 'high', note: 'BBC / Cambridge 真题 Section 3-4', planType: 'ielts', dueDate: due(0), category: 'listening', durationMinutes: Math.round(weeklyHours * 0.25 * 60 / 7) },
        { id: `sp-${order}-2`, text: `阅读真题训练 ${Math.round(weeklyHours * 0.2)} 套/周`, done: false, order: order * 10 + 1, priority: 'high', note: '计时 20 分钟/篇', planType: 'ielts', dueDate: due(1), category: 'reading', durationMinutes: Math.round(weeklyHours * 0.2 * 60 / 7) },
        { id: `sp-${order}-3`, text: `Task 2 写作 ${Math.ceil(weeklyHours * 0.2)} 篇/周`, done: false, order: order * 10 + 2, priority: 'medium', note: `当前约 ${currentScore} 分，重点提升逻辑和词汇`, planType: 'ielts', dueDate: due(2), category: 'writing', durationMinutes: Math.round(weeklyHours * 0.2 * 60 / 7) },
        { id: `sp-${order}-4`, text: '口语话题练习 Part 2', done: false, order: order * 10 + 3, priority: 'medium', note: '每天 2 个话题，录音自评', planType: 'ielts', dueDate: due(3), category: 'speaking', durationMinutes: 15 },
        { id: `sp-${order}-5`, text: `词汇积累 ${Math.round(weeklyHours * 1.5)} 个/天`, done: false, order: order * 10 + 4, priority: 'medium', note: '闪卡复习搭配和例句', planType: 'ielts', dueDate: due(4), category: 'vocabulary', durationMinutes: 15 },
      ]
      groups.push({
        id: `spg-${order}`, title: `${phase.icon} ${phase.name}（第 ${order + 1}-${Math.min(order + phase.w, weeks)} 周）`,
        description: `当前 ${currentScore} → 目标 ${targetScore}，每周 ${weeklyHours}h`,
        items, createdAt: new Date().toISOString(),
      })
      order++
    }
    await streamText(`生成了 ${groups.length} 阶段备考计划：${currentScore} → ${targetScore}（+${(targetScore - currentScore).toFixed(1)}）`, opts, 28)
    recordTokens(JSON.stringify(input), JSON.stringify(groups))
    return groups
  }
}

/* ===== IELTS 写作 mock 素材：固定题库 + 范文模板（离线演示） ===== */

/** 随机出题固定题库：Task 1 五道（线/柱/饼/表/流程，均带配套示意数据）、Task 2 四道 */
const MOCK_TOPIC_BANK: Record<WritingTopic['type'], WritingTopic[]> = {
  task1: [
    {
      type: 'task1',
      title: '线图：城市交通方式占比变化',
      description:
        'The line graph below shows the percentage of commuters using four different modes of transport (underground, bus, bicycle and private car) in a city from 2000 to 2020.\n\nSummarise the information by selecting and reporting the main features, and make comparisons where relevant.',
      chart: {
        kind: 'line',
        unit: '%',
        categories: ['2000', '2005', '2010', '2015', '2020'],
        series: [
          { name: 'Underground', values: [12, 18, 25, 30, 34] },
          { name: 'Bus', values: [38, 33, 28, 24, 21] },
          { name: 'Bicycle', values: [8, 11, 15, 19, 22] },
          { name: 'Private car', values: [42, 38, 32, 27, 23] },
        ],
      },
    },
    {
      type: 'task1',
      title: '柱状图：各年龄段每周上网时长',
      description:
        'The bar chart below shows the average number of hours that people in different age groups spent online per week in 2021.\n\nSummarise the information by selecting and reporting the main features, and make comparisons where relevant.',
      chart: {
        kind: 'bar',
        unit: 'hours/week',
        categories: ['16-24', '25-34', '35-44', '45-54', '55-64', '65+'],
        series: [{ name: 'Hours online per week', values: [41, 38, 32, 26, 19, 12] }],
      },
    },
    {
      type: 'task1',
      title: '饼图：毕业生就业去向变化',
      description:
        'The pie charts below show the destinations of university graduates three years after graduation (full-time work, further study, part-time work and unemployment) in 2005 and 2020.\n\nSummarise the information by selecting and reporting the main features, and make comparisons where relevant.',
      chart: {
        kind: 'pie',
        unit: '%',
        categories: ['Full-time work', 'Further study', 'Part-time work', 'Unemployment'],
        series: [
          { name: '2005', values: [55, 25, 12, 8] },
          { name: '2020', values: [42, 36, 16, 6] },
        ],
      },
    },
    {
      type: 'task1',
      title: '表格：四国可再生能源发电占比',
      description:
        'The table below shows the percentage of electricity generated from renewable sources in four countries in 2010 and 2020.\n\nSummarise the information by selecting and reporting the main features, and make comparisons where relevant.',
      chart: {
        kind: 'table',
        unit: '%',
        categories: ['Denmark', 'Germany', 'Spain', 'Australia'],
        series: [
          { name: '2010', values: [21, 17, 16, 10] },
          { name: '2020', values: [48, 35, 24, 28] },
        ],
      },
    },
    {
      type: 'task1',
      title: '流程图：玻璃瓶回收再造',
      description:
        'The diagram below shows how waste glass bottles are recycled and turned into new glass products.\n\nSummarise the information by selecting and reporting the main features, and make comparisons where relevant.',
      chart: {
        kind: 'process',
        steps: [
          'Used bottles are collected from households and drop-off points',
          'Bottles are sorted by colour (clear, green and brown)',
          'Non-glass caps and labels are removed by hand',
          'Sorted glass is crushed into small pieces (cullet)',
          'Cullet is melted in a furnace at about 1,500°C',
          'Molten glass is moulded into new bottles',
          'New bottles are inspected, packed and distributed to shops',
        ],
      },
    },
  ],
  task2: [
    {
      type: 'task2',
      title: '儿童入学年龄之争',
      description:
        'Some people think that children should begin formal education at a very early age, while others believe that they should start school at least at the age of seven.\n\nDiscuss both views and give your own opinion.',
    },
    {
      type: 'task2',
      title: '居家办公的利弊',
      description:
        'Many companies now allow employees to work from home. Some people believe that this brings more benefits than drawbacks.\n\nDo the advantages of working from home outweigh the disadvantages?',
    },
    {
      type: 'task2',
      title: '塑料袋的环境问题与对策',
      description:
        'In many countries, the use of plastic bags is still very common.\n\nWhat problems does this cause and what solutions can you suggest?',
    },
    {
      type: 'task2',
      title: '科技让生活更复杂了吗',
      description:
        'Some people argue that technological developments have made our lives more complicated rather than easier.\n\nTo what extent do you agree or disagree?',
    },
  ],
}

/* ===== IELTS 口语 mock 素材：AI 出题固定题库（离线演示） ===== */

/** 取回答的首句（mock 反馈的 before 摘录用） */
/** 口语演示估分：按作答体量粗估档位（真实模式由 AI 按 IELTS 口语四项标准评分；仅离线演示，随回答内容变化，不再恒定 6.0–6.5） */
function mockSpeakingBand(totalWords: number): number {
  if (totalWords >= 110) return 7.5
  if (totalWords >= 85) return 7.0
  if (totalWords >= 60) return 6.5
  if (totalWords >= 40) return 6.0
  if (totalWords >= 22) return 5.5
  return 5.0
}

/**
 * mock 口语逐维模拟评分：基于作答文本特征（产出量/衔接词/口头语/词汇多样性/高级词/句式复杂度）
 * 在词数基准档上逐项微调，0.5 档、钳制 4.5–9.0。
 * 同一输入结果确定可复现；不同回答分数有真实区分度（不再"总是 6.0/6.5"）。
 */
function mockSpeakingCriteria(answers: string[]): SpeakingCriteria[] {
  const all = answers.join(' ')
  const totalWords = all.trim().split(/\s+/).filter(Boolean).length
  const sentences = all.split(/[.!?。！？]+/).map((s) => s.trim()).filter(Boolean)
  const sentenceCount = Math.max(1, sentences.length)
  const avgSentenceWords = totalWords / sentenceCount
  const base = mockSpeakingBand(totalWords)
  const connectorCount = (all.match(/\b(however|moreover|furthermore|therefore|although|because|which|who|while|whereas|in addition|as a result|on the other hand|for instance|for example)\b/gi) || []).length
  const fillerCount = (all.match(/\b(um+|uh+|you know|kind of|sort of|well|actually)\b/gi) || []).length
  const tokens = all.toLowerCase().match(/[a-z']+/g) || []
  const uniqueRatio = totalWords ? new Set(tokens).size / totalWords : 0
  const advancedCount = (all.match(/\b(significant|beneficial|crucial|essential|demonstrate|remarkable|inevitable|tremendous|substantial|fundamental|ultimately|consequently|nevertheless|whereas|pivotal|compelling|profound|genuinely|undermine|alleviate)\b/gi) || []).length
  const clamp = (v: number) => Math.min(9, Math.max(4.5, Math.round(v * 2) / 2))

  const fluency = clamp(base + (fillerCount >= 2 ? -0.5 : 0) + (connectorCount >= 2 ? 0.5 : 0) + (sentenceCount >= 4 ? 0.5 : 0))
  const lexical = clamp(base + (advancedCount >= 3 ? 0.5 : advancedCount === 0 ? -0.5 : 0) + (uniqueRatio >= 0.62 ? 0.5 : uniqueRatio < 0.45 ? -0.5 : 0))
  const grammar = clamp(base + (avgSentenceWords >= 14 ? 0.5 : avgSentenceWords < 8 ? -0.5 : 0) + (connectorCount >= 2 ? 0.5 : 0))
  const pronunciation = clamp(base)
  return [
    { name: '流利度与连贯性 Fluency and Coherence', score: fluency, comment: '整体能持续作答，句间衔接与展开节奏可再打磨，多使用过渡词与细节支撑。' },
    { name: '词汇资源 Lexical Resource', score: lexical, comment: '用词基本贴切，可继续把高频基础词替换为更地道、更精准的表达。' },
    { name: '语法范围与准确性 Grammatical Range and Accuracy', score: grammar, comment: '句式以简单句与并列句为主，可多尝试从句、强调句等复杂结构。' },
    { name: '发音 Pronunciation', score: pronunciation, comment: '文本作答无法评估语音语调（演示评分按表达维度折算）。' },
  ]
}

function firstSentence(text: string): string {
  const m = text.match(/[^.!?。！？]+[.!?。！？]?/)
  return (m ? m[0].trim() : text.trim()).slice(0, 80) || '（空）'
}

const MOCK_SPEAKING_BANK: Record<SpeakingTopic['part'], SpeakingTopic[]> = {
  part1: [
    { part: 'part1', topic: '音乐', question: 'What kind of music do you usually listen to, and when do you listen to it?' },
    { part: 'part1', topic: '运动', question: 'Do you prefer team sports or individual sports? Why?' },
    { part: 'part1', topic: '阅读', question: 'What was the last book you read? Would you recommend it?' },
    { part: 'part1', topic: '购物', question: 'Do you prefer shopping online or in physical stores?' },
    { part: 'part1', topic: '节日', question: 'Which festival do you look forward to the most every year?' },
  ],
  part2: [
    { part: 'part2', topic: '帮助他人的经历', question: 'Describe a time when you helped someone.', prompts: ['Who you helped', 'What you did to help', 'Why the person needed help', 'And explain how you felt about it'] },
    { part: 'part2', topic: '迟到的经历', question: 'Describe a time when you were late for something important.', prompts: ['When and where it happened', 'Why you were late', 'What happened as a result', 'And explain how you felt afterwards'] },
    { part: 'part2', topic: '团队合作', question: 'Describe a time when you worked in a team.', prompts: ['What the task was', 'Who you worked with', 'What your role was', 'And explain what you learned from it'] },
    { part: 'part2', topic: '放松的地方', question: 'Describe a place where you go to relax.', prompts: ['Where it is', 'What it looks like', 'How often you go there', 'And explain why you find it relaxing'] },
    { part: 'part2', topic: '有意义的礼物', question: 'Describe a gift that means a lot to you.', prompts: ['What the gift is', 'Who gave it to you', 'When you received it', 'And explain why it is special to you'] },
  ],
  part3: [
    { part: 'part3', topic: '城市生活', question: 'Why do so many young people prefer living in big cities?' },
    { part: 'part3', topic: '教育', question: 'Should schools focus more on practical skills than on academic knowledge?' },
    { part: 'part3', topic: '科技', question: 'How has the internet changed the way people communicate?' },
    { part: 'part3', topic: '环境', question: 'What can individuals do to protect the environment in daily life?' },
    { part: 'part3', topic: '工作', question: 'Do you think job satisfaction is more important than a high salary?' },
  ],
}

/** Task 1 范文模板（泛化图表描述结构，不引用具体数字，演示完整批改-范文闭环） */
const MOCK_MODEL_ANSWER_T1 = `The chart provided illustrates the distribution and changing trends of the subjects in question, allowing a number of meaningful comparisons to be drawn.

Overall, a clear divergence is visible: one category expanded steadily over the period, while another underwent a notable contraction. The remaining categories fluctuated within narrow bands and did not alter the general picture.

At the beginning of the period, the largest share belonged to a single dominant category, which stood well above the others. As time progressed, however, this lead gradually narrowed. The fastest-growing category rose consistently, overtaking its rival in the middle of the period and finishing well ahead by the final year.

By contrast, the smallest categories remained broadly unchanged throughout, with only marginal movements from one year to the next. These modest variations, while worth noting, had little overall impact.

In conclusion, the data highlight a clear and sustained shift away from the traditional preference towards a newer alternative, a change that appears set to continue into the future.`

/** Task 2 范文模板（观点讨论结构：引言-两方论证-己见-结论） */
const MOCK_MODEL_ANSWER_T2 = `The question of how best to approach the issue has sparked considerable debate in recent years. While there are persuasive arguments on both sides, I believe that a balanced consideration of the evidence points clearly in one direction.

On the one hand, those who support the first position argue that it brings immediate and tangible benefits. Proponents point out that the approach yields results quickly, requires fewer resources, and can be implemented without major disruption. For example, in many countries where this policy has already been adopted, the early outcomes have been encouraging, with measurable improvements within a short space of time. Moreover, this option aligns with existing practices, which reduces resistance and makes the transition smoother.

On the other hand, opponents maintain that the long-term costs of this choice outweigh its short-term gains. They contend that the alternative approach, though slower and more demanding initially, builds a more sustainable foundation. A case in point is the experience of education systems that prioritised breadth over speed: although the early results were modest, the cumulative effect has been far more impressive. Furthermore, this view takes into account the needs of future generations, rather than focusing narrowly on present convenience.

In my view, the arguments in favour of the second position are ultimately more convincing. While the convenience of the first option is undeniable, its drawbacks become increasingly apparent over time. The wiser course is therefore to combine the practicality of immediate measures with a clear long-term vision.

In conclusion, although the debate is far from settled, I remain convinced that the long-term perspective offers the more sustainable path. What matters most is not the speed of change, but its direction.`

export const mockEngine = new MockEngine()
