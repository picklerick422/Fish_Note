/**
 * 自动记录 2.0 —— Web 下发给原生 / Web 自用的 AI prompt 与 JSON schema。
 *
 * 设计文档：docs/aegis/specs/2026-10-27-auto-record-redesign.md §5.5 / §5.6 / §6.4
 *
 * 约定：
 * - prompt 是**唯一真源**，原生侧不硬编码任何文案（config.json 里整段下发）；
 * - 所有输出都是严格 JSON，原生/Web 都按 schema 做字段存在性与枚举校验，
 *   不符合即丢弃（记 schema_mismatch），**绝不做「尽量解析」**；
 * - 版本常量进 model.promptVer，用于事后对比「这批数据是哪版 prompt 产出的」。
 * - 铁律（§5.5 五条）直接写进 prompt，不要只在文档里写。
 */
import type { WorkCategory } from '@/lib/classifier'
import type {
  DayMemory,
  EventBlock,
  FrameActivity,
  FrameJsonSchema,
  L0Frame,
  ProjectThread,
} from '@/types/memory'

/** 帧级 prompt 版本（写入 L0 帧卡 model.promptVer，原生据此记录来源） */
export const FRAME_PROMPT_VERSION = 'frame-v1'
/** 段级综合 prompt 版本（Web 侧把帧卡合成事件块时调用） */
export const SEGMENT_PROMPT_VERSION = 'segment-v2'
/** L2 日记忆概述 prompt 版本 */
export const DAY_SUMMARY_PROMPT_VERSION = 'day-v1'
/** L4 画像事实抽取 prompt 版本 */
export const PROFILE_PROMPT_VERSION = 'profile-v1'

/** 12 类分类白名单：与 app/src/lib/classifier.ts 的 WorkCategory 逐字一致 */
export const MEMORY_CATEGORIES: readonly WorkCategory[] = [
  '开发',
  '会议',
  '沟通',
  '文档',
  '测试',
  '设计',
  '数据分析',
  '学习',
  '管理',
  '产品',
  '生活',
  '其他',
]

/** 活动类型白名单：与 types/memory.ts 的 FrameActivity 逐字一致 */
export const FRAME_ACTIVITIES: readonly FrameActivity[] = [
  'coding',
  'writing',
  'reading',
  'meeting',
  'communication',
  'design',
  'research',
  'browsing',
  'media',
  'idle',
  'other',
]

/** 敏感类别白名单：与 types/memory.ts 的 SensitivityTag 逐字一致 */
export const SENSITIVITY_TAGS = ['none', 'chat', 'payment', 'health', 'private'] as const

/** 事件产物类型白名单：与 types/memory.ts 的 EventOutputType 逐字一致 */
export const EVENT_OUTPUT_TYPES = ['doc', 'code', 'design', 'data', 'message', 'other'] as const

/**
 * 帧级 system prompt（frame-v1）。
 * 原生把「system = 本函数返回值、user = 图片 + 设备侧可选上下文」发给多模态模型。
 * 注意：这里刻意**不出现「截图」「屏幕」的自称**，避免模型在 title/detail 里写「截图中…」。
 */
export function buildFramePrompt(): string {
  return `你是「鱼记」自动记录系统的帧级分析器。输入是用户电脑当前画面的一帧，请把这一帧里正在进行的工作活动抽成结构化 JSON。

【输出格式】
只输出一个 JSON 对象，不要 Markdown 代码块、不要解释、不要前后缀，字段固定为：
{"activity":"coding","category":"开发","title":"实现记忆桥分片","detail":"编辑器里在改 shellMemory.ts 的分片上传逻辑","entities":["shellMemory.ts","记忆桥"],"sensitivity":"none","confidence":0.82}

【字段约束】
- activity：只能是 coding / writing / reading / meeting / communication / design / research / browsing / media / idle / other 之一。
- category：只能是 ${MEMORY_CATEGORIES.join(' / ')} 之一。
- title：≤16 字，写「这件事在做什么」，不是界面描述，例如「写自动记录设计文档」。
- detail：≤40 字，写画面里能看到的产物、对象或进展，例如「编辑器里在写「四层记忆」章节」。
- entities：≤3 个，项目名、文档名、代码文件名等可判定的名词；判定不了就给空数组。
- sensitivity：只能是 none / chat / payment / health / private 之一。
- confidence：0 到 1 的数字，表示你对本次判断的把握。

【铁律，任何一条都不能违反】
1. 只描述画面里能看到的事实。不推测人物身份、职务、情绪、健康状况、人际关系，也不推测画面外发生的事。
2. 不输出任何评价。禁止「很专注」「效率高」「进展顺利」「气氛紧张」这类判断，只写事实。
3. 识别不出来就 activity 用 other、title 用空字符串、confidence 给低值，不编造工作内容。
4. 聊天、私信、评论区等界面：只提炼「工作主题 / 任务方向 / 待办结论」，不复述对话原文，不输出联系人姓名、群名、昵称、头像文字。
5. 不要用「截图」「屏幕」「画面」「图中」自称，直接陈述看到的工作活动。

【隐私与脱敏】
- 不输出手机号、邮箱、身份证号、银行卡号、地址、验证码、密码、Token、API Key、Cookie、完整链接。
- 遇到支付、健康、私密相册、密码管理等界面，sensitivity 标记为对应类别（payment / health / private）。
- 聊天类界面 sensitivity 标记为 chat（工作沟通同样是 chat，但 title/detail 仍要提炼工作主题）。
- 只在确实无法给出任何工作信息时，才把 title/detail 留空。

【正例】
- 代码编辑器里在改一个 TypeScript 文件 → {"activity":"coding","category":"开发","title":"修改记忆桥分片逻辑","detail":"编辑器里在改 shellMemory.ts 分片上传代码","entities":["shellMemory.ts"],"sensitivity":"none","confidence":0.86}
- 文档界面在写设计文档 → {"activity":"writing","category":"文档","title":"写自动记录设计文档","detail":"文档里在写「四层记忆」章节","entities":["自动记录","设计文档"],"sensitivity":"none","confidence":0.8}
- 工作群聊在讨论需求 → {"activity":"communication","category":"沟通","title":"沟通日历模块需求","detail":"工作群里在确认日历视图的交互细节","entities":["日历模块"],"sensitivity":"chat","confidence":0.72}
- 私人闲聊 → {"activity":"communication","category":"生活","title":"","detail":"","entities":[],"sensitivity":"chat","confidence":0.4}
- 锁屏 / 纯桌面 → {"activity":"idle","category":"其他","title":"","detail":"","entities":[],"sensitivity":"none","confidence":0.6}

只输出 JSON。`
}

/**
 * 帧级 JSON schema（极简版，原生只用它做字段存在性 / 枚举 / 长度校验）。
 * required 覆盖全部字段：缺字段、枚举越界、超长即整条丢弃（schema_mismatch）。
 */
export function buildFrameSchema(): FrameJsonSchema {
  return {
    type: 'object',
    required: ['activity', 'category', 'title', 'detail', 'entities', 'sensitivity', 'confidence'],
    properties: {
      activity: { type: 'string', enum: [...FRAME_ACTIVITIES] },
      category: { type: 'string', enum: [...MEMORY_CATEGORIES] },
      title: { type: 'string', maxLength: 16 },
      detail: { type: 'string', maxLength: 40 },
      // 数组元素条数（≤3）由 prompt 约束；极简 schema 只校验「是数组」
      entities: { type: 'array' },
      sensitivity: { type: 'string', enum: [...SENSITIVITY_TAGS] },
      confidence: { type: 'number' },
    },
  }
}

/**
 * 段级 system prompt（segment-v2）。
 * 输入分两段：【前序块】（可选，≤6 行，形如 `10:42-10:57 | 开发 | 改分片逻辑 | 记忆桥分片`）
 * 与【本块】帧卡行（≤24 行，形如 `10:42 | 开发 | 写记忆桥 · 编辑器里在改分片逻辑`）。
 * 输出一个 EventBlock 的草稿字段（id/时间/状态由 Web 侧补，模型只负责内容）。
 *
 * v2 相对 v1 的两个增量（目的：让 1–2 分钟的碎块能被 L1.5 工作段层正确合回「一件事」）：
 * - topic：≤16 字的稳定主题词（做什么的宾语、不带动词），同一件事在后续块里必须逐字复用；
 * - continued：本块是否延续最近一个前序块的同一件事（工作段层的强合并信号）。
 */
export function buildSegmentPrompt(): string {
  return `你是「鱼记」自动记录系统的段级综合器。输入分两段，请先读懂格式再开始：
- 【前序块】（可选，最多 6 行）：本次要分析的块**之前**已经发生过的事件块，每行形如「时间 | 分类 | 标题 | 主题词」。它只用来判断「当前块是不是上一件事的延续」，**不得**把其中任何内容写进本块结果；
- 【本块】：本次要综合的帧卡记录，每行形如「时间 | 分类 | 标题 · 细节」，最多 24 行。请把它们综合成**一个**工作事件块。

【命名与延续规则（最重要，逐条执行）】
1. 先判断：【本块】与【前序块】里**最近一个**块是不是同一件事。
   - 是同一件事 → topic **逐字沿用**前序块的「主题词」（不改写、不加动词），continued 为 true；
   - 是新任务 → continued 为 false，并给出本块自己的 topic；
   - 没有【前序块】→ 按新任务处理，continued 为 false；
   - 前序块的主题词显示为「（无）」时无法沿用：标题明显是同一件事可 continued 为 true 并自己给 topic，否则按新任务处理。
2. topic 是「做什么的宾语」：≤16 字，**不带动词**。反例（禁止这么写）：排查、调整、配置、查看、重构；正例：「悬浮胶囊触摸拖拽」「自动记录采集参数」「日报时间线」。
3. 同一件事在之后所有块里都必须用同一个 topic 字符串——它是上层合并工作段、统计重复投入的键；换个近义说法就会把同一件事拆成多条。
4. 前序块只用于判断「延续 / 新任务」，**绝不**照抄前序块的标题、摘要或产物。

【综合规则】
1. 只使用【本块】输入行里出现过的事实，不添加输入里没有的项目、文件、人名或结论。
2. 如果输入行明显是同一件事的不同时刻，合并描述；不要逐帧罗列。
3. 不输出评价与情绪判断，禁止「专注」「高效」「顺利」这类形容词，只写做了什么。
4. 聊天类输入只保留工作主题，不复述对话内容，不写联系人姓名。
5. 标题写「动作 + 对象」，摘要写事实性的对象/进展。
6. 输入信息不足时把 confidence 给低值，不要编造；title 至少给出能指认该段活动的短语。
7. 输出里不要出现「截图」「屏幕」「画面」自称。

【输出格式】
只输出一个 JSON 对象，不要 Markdown 代码块、不要解释：
{"title":"改记忆桥分片逻辑","summary":"在 shellMemory.ts 中实现分片上传与超时重试，处理桥回执失败的分支","category":"开发","tags":["记忆桥","自动记录"],"keyActions":["实现分片上传","补超时重试"],"outputs":[{"type":"code","name":"shellMemory.ts"}],"topic":"记忆桥分片","continued":true,"confidence":0.84}

【字段约束】
- title：≤20 字，动作 + 对象。
- summary：≤80 字，事实陈述，不评价。
- category：只能是 ${MEMORY_CATEGORIES.join(' / ')} 之一。
- tags：≤4 个，项目名 / 文档名 / 主题词，去重；每个 ≤16 字，用完整名称不要缩写（如「deepseek-harness」而不是「deepseek-har」）。
- keyActions：≤5 条，「做了什么」的动词短语。
- outputs：≤3 条，每条 {"type":"${EVENT_OUTPUT_TYPES.join('|')}","name":"产物名"}；没有可见产物就给空数组。
- topic：≤16 字，稳定主题词，不带动词；与前序块同一件事时必须逐字沿用前序块的主题词。
- continued：true 或 false，本块是否延续最近一个前序块的同一件事；没有前序块给 false。
- confidence：0 到 1 的数字。

只输出 JSON。`
}

/**
 * 段级 JSON schema。shape 与 FrameJsonSchema 一致（原生/Web 共用极简校验器），
 * required 覆盖 EventBlock 草稿字段；outputs 里的 type 枚举由 prompt 约束。
 */
export function buildSegmentSchema(): FrameJsonSchema {
  return {
    type: 'object',
    required: ['title', 'summary', 'category', 'tags', 'keyActions', 'outputs', 'confidence'],
    properties: {
      title: { type: 'string', maxLength: 20 },
      summary: { type: 'string', maxLength: 80 },
      category: { type: 'string', enum: [...MEMORY_CATEGORIES] },
      tags: { type: 'array' },
      keyActions: { type: 'array' },
      outputs: { type: 'array' },
      confidence: { type: 'number' },
    },
  }
}

/**
 * L2 日记忆概述 prompt：输入当天事件块行，输出 overview（≤80）与 highlights（≤5）。
 * 只做「事实性归纳」，禁止评价与推测；失败时 Web 侧回退本地模板（aggregate.buildDayMemory）。
 */
export function buildDaySummaryPrompt(): string {
  return `你是「鱼记」的日记忆归纳器。输入是用户某一天已记录的事件块（每行形如「时间段 | 分类 | 标题：摘要 | 标签」），请归纳出当天的事实性概述与值得记住的具体产出。

【规则】
1. 只依据输入事实，不补充输入之外的任何信息。
2. 不输出评价、情绪、能力判断，禁止「专注」「高效」「状态好」这类词。
3. 概述写「做了什么 + 覆盖哪些主题」，不写「今天很充实」。
4. 亮点只挑具体产出或具体事件（文档、代码、结论、决定），不写「完成了一些工作」。
5. 如果输入很少，概述如实写「记录较少，主要包含…」，亮点可以给空数组。
6. 不出现「截图」「屏幕」「画面」自称。

【输出格式】
只输出一个 JSON 对象，不要 Markdown 代码块、不要解释：
{"overview":"上午改记忆桥并补单元验证，下午整理自动记录设计文档的存储章节","highlights":["实现 shellMemory.ts 分片上传与超时重试","补齐 L1 事件块聚合边界规则","整理存储章节的四个层级说明"]}

【字段约束】
- overview：≤80 字，事实性概述。
- highlights：≤5 条，每条 ≤30 字，具体产出或具体事件；没有就给空数组。

只输出 JSON。`
}

/** L2 概述 JSON schema（Web 侧校验用） */
export function buildDaySummarySchema(): FrameJsonSchema {
  return {
    type: 'object',
    required: ['overview', 'highlights'],
    properties: {
      overview: { type: 'string', maxLength: 80 },
      highlights: { type: 'array' },
    },
  }
}

/**
 * L4 画像事实抽取 prompt：输入近 N 天的日记忆与事件块，输出**带证据的事实**。
 * 红线（spec §6.4）：只存带时间戳的可验证事实、禁止形容词、不记协作网络。
 */
export function buildProfilePrompt(): string {
  return `你是「鱼记」的个人工作画像抽取器。输入是用户近一段时间的事件块与日记忆，请抽取可以长期复用的**事实**，每条事实必须附带至少 2 条证据。

【事实类型】
- thread：项目线 / 持续事项（例如「记忆桥」在 3 个不同日期出现）。
- rhythm：作息与工作节奏（例如「多数工作发生在 09:00–11:00」）。
- preference：可验证的工作方式偏好（例如「写文档时集中在文档编辑器，单次 40 分钟以上」）。

【硬性规则】
1. 每条事实必须能从输入里找到证据，evidence 至少 2 条，且每条证据给 dayKey（日期键）与可选 blockId。
2. 事实文本里必须有具体数字或具体时间范围，禁止形容词与主观判断（禁止「高效」「专注型」「擅长」「喜欢」这类词）。
3. 不提取人名、组织名、协作关系、职位、客户信息；聊天类内容只保留工作主题。
4. 不从画面推断目标、计划、情绪、健康状态。
5. 证据不足就少输出甚至输出空数组，不要凑数。

【输出格式】
只输出一个 JSON 对象，不要 Markdown 代码块、不要解释：
{"facts":[{"kind":"thread","text":"「记忆桥」在 10-25、10-26、10-27 三个日期出现，累计 6 个事件块","evidence":[{"dayKey":"2026-10-25","blockId":"e_20261025T1042"},{"dayKey":"2026-10-26","blockId":"e_20261026T0931"}]},{"kind":"rhythm","text":"近 7 天中 5 天的最长连续工作时段出现在 09:00–11:30","evidence":[{"dayKey":"2026-10-24"},{"dayKey":"2026-10-26"}]}]}

【字段约束】
- facts：最多 8 条。
- kind：thread / rhythm / preference 之一。
- text：≤60 字，事实陈述，含数字或时间。
- evidence：至少 2 条，每条 {"dayKey":"YYYY-MM-DD","blockId":"可选"}。

只输出 JSON。`
}

/* ============ user 消息构造（Web 侧段级/日记忆/画像调用共用） ============ */

/** 把 ISO 时间转成本地 HH:mm（当日摘要与段级输入都用本地钟点，避免跨时区错觉） */
export function hhmm(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '--:--'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 段级输入的前序块上下文：只取「上一件事是什么」需要的最小字段（EventBlock 可直接传入） */
export interface SegmentPrevBlock {
  startAt: string
  endAt: string
  title: string
  category: string
  /** 上一块的主题词；旧数据 / 未跑过段级 AI 的块可能没有 */
  topic?: string
}

/** 前序块最多带几个（控制 token：只给标题/分类/主题词，不给摘要与图片描述） */
export const SEGMENT_PREV_BLOCK_LIMIT = 6

/** 前序块行：`HH:mm-HH:mm | 分类 | 标题 | 主题词`；主题词缺失写（无），让模型知道无法沿用 */
function prevBlockRow(block: SegmentPrevBlock): string {
  const title = block.title.trim() || '（未识别）'
  const topic = (block.topic ?? '').trim() || '（无）'
  return `${hhmm(block.startAt)}-${hhmm(block.endAt)} | ${block.category} | ${title} | ${topic}`
}

/**
 * 段级输入：先【前序块】（可选，最近 ≤6 个，只给标题/分类/主题词），再【本块】帧卡行
 * （`时间 | 分类 | 标题 · 细节`，≤24 行，超出取最新的）。
 * 没有前序块时整段省略，【本块】段与 v1 保持相同的逐帧格式。
 */
export function buildSegmentUserPrompt(
  frames: L0Frame[],
  prevBlocks: SegmentPrevBlock[] = [],
): string {
  const rows = frames
    .filter((f) => !!f.frame)
    .slice(-24)
    .map((f) => {
      const a = f.frame
      if (!a) return ''
      const title = a.title.trim() || '（未识别）'
      const detail = a.detail.trim() ? ` · ${a.detail.trim()}` : ''
      return `${hhmm(f.ts)} | ${a.category} | ${title}${detail}`
    })
    .filter(Boolean)
  const prevRows = prevBlocks
    .slice()
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .slice(-SEGMENT_PREV_BLOCK_LIMIT)
    .map(prevBlockRow)
  const prevSection =
    prevRows.length > 0
      ? `【前序块】（共 ${prevRows.length} 条，只用于判断延续关系，不要把内容写进本块结果）：\n${prevRows.join('\n')}\n\n`
      : ''
  return `${prevSection}【本块】帧卡记录（共 ${rows.length} 条）：\n${rows.join('\n')}\n\n请综合成一个事件块，只输出 JSON。`
}

/** 日记忆输入：事件块压成行；focusMinutes/switches 由本地统计提供，模型只写概述与亮点 */
export function buildDaySummaryUserPrompt(
  dateKey: string,
  blocks: EventBlock[],
  local: Pick<DayMemory, 'focusMinutes' | 'switches'>,
): string {
  const rows = blocks
    .slice()
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .map((b) => {
      const tags = b.tags.length > 0 ? ` | 标签：${b.tags.join('、')}` : ''
      const summary = b.summary.trim() || b.title
      return `${hhmm(b.startAt)}-${hhmm(b.endAt)} | ${b.category} | ${b.title}：${summary}${tags}`
    })
  return `日期：${dateKey}
本地统计：最长连续专注 ${local.focusMinutes} 分钟，任务切换 ${local.switches} 次。
事件块（共 ${rows.length} 条）：
${rows.join('\n')}

请归纳日记忆，只输出 JSON。`
}

/** 画像输入：日记忆行 + 事件块行（事件块带上 blockId，供证据引用） */
export function buildProfileUserPrompt(days: DayMemory[], blocks: EventBlock[]): string {
  const dayRows = days
    .slice()
    .sort((a, b) => a.dateKey.localeCompare(b.dateKey))
    .map((d) => `${d.dateKey} | ${d.overview} | 专注 ${d.focusMinutes} 分钟 | 切换 ${d.switches} 次`)
  const blockRows = blocks
    .slice()
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .slice(-160)
    .map((b) => `${b.dateKey} ${hhmm(b.startAt)} | ${b.category} | ${b.title} | ${b.id}`)
  return `日记忆（共 ${dayRows.length} 天）：
${dayRows.join('\n')}

事件块（共 ${blockRows.length} 条）：
${blockRows.join('\n')}

请抽取画像事实，只输出 JSON。`
}

/** 项目线周报总结 prompt 版本 */
export const PROJECT_SUMMARY_PROMPT_VERSION = 'thread-v1'

/** 项目线总结（详情抽屉「让 AI 总结这一段」）：只基于证据块，固定三段结构 */
export function buildProjectSummaryPrompt(): string {
  return `你是严谨的项目复盘助手。任务：根据给定的项目线与本周事件块，输出这段工作的进展总结。

铁律：
1. 只写材料里有的事实，不编造产出、数字、人名、版本号；
2. 不写形容词评价（如「很重要」「非常顺利」「高效」）；
3. 每条都带日期（YYYY-MM-DD），能落到具体事件块上；
4. 输出严格 JSON，不要 Markdown 围栏、不要任何解释文字。

JSON 结构：
{
  "progress": ["本周进展，2-4 条"],
  "nextActions": ["下一步可做的具体动作，1-3 条；材料不足以判断就给空数组"],
  "questions": ["需要用户拍板的问题，0-2 条"]
}`
}

/** 项目线总结输入：只喂证据块（标题 + 摘要 + 产出 + 关键动作），一是省 token 二是防编造 */
export function buildProjectSummaryUserPrompt(thread: ProjectThread, blocks: EventBlock[]): string {
  const rows = blocks
    .slice()
    .sort((a, b) => a.startAt.localeCompare(b.startAt))
    .map((b) => {
      const outputs = b.outputs.length > 0 ? ` | 产出：${b.outputs.map((o) => o.name).join('、')}` : ''
      const actions = b.keyActions.length > 0 ? ` | 动作：${b.keyActions.join('、')}` : ''
      const summary = b.summary.trim() || b.title
      return `${b.dateKey} ${hhmm(b.startAt)} | ${b.category} | ${b.title}：${summary}${outputs}${actions}`
    })
  return `项目线：${thread.name}
别名：${thread.aliases.join('、') || '（无）'}
时间范围：${thread.firstSeen} — ${thread.lastSeen}
证据事件块（共 ${rows.length} 条）：
${rows.join('\n')}

请总结这段工作并只输出 JSON。`
}

/* ============================== AI 智能整理（工作段合并，aimerge-v1） ============================== */

/** AI 智能整理的 prompt 版本（改提示词/输出约定时递增；结果里会记录，便于回溯对比） */
export const AI_MERGE_PROMPT_VERSION = 'aimerge-v1'
/** 融合候选项二次校验的 prompt 版本 */
export const AI_MERGE_VERIFY_PROMPT_VERSION = 'aimerge-verify-v1'

/** 整理输入里的事件块行（只给判断「任务同一性」所需的最小字段，控制 token） */
export interface AiMergeBlockLine {
  id: string
  startAt: string
  endAt: string
  minutes: number
  title: string
  /** 稳定主题词；旧数据可能没有 */
  topic?: string
  category: WorkCategory
  tags: string[]
  outputs: string[]
  keyActions: string[]
}

/** 整理输入里的工作段行（本地 L1.5 基线） */
export interface AiMergeSegmentLine {
  ref: string
  startAt: string
  endAt: string
  minutes: number
  spanMinutes: number
  title: string
  topic: string
  category: string
  blockIds: string[]
}

/** 前后时间线上下文（前一天 / 后一天 / 定向回溯更早的某天） */
export interface AiMergeContextDay {
  dateKey: string
  /** 相对位置标签，如「前一天」「2026-10-24（4 天前）」 */
  label: string
  segments: AiMergeSegmentLine[]
}

/** 融合候选（Stage B 二次校验的输入行） */
export interface AiMergeFuseCandidateLine {
  aRef: string
  bRef: string
  aTitle: string
  bTitle: string
  gapMinutes: number
  /** 两段之间插入的其他块数（0 = 纯空隙） */
  blocksInGap: number
  /** 交替次数（≥2 视为并行证据） */
  switches: number
  categorySame: boolean
  sharedOutputs: string[]
}

export interface AiMergePromptInput {
  dateKey: string
  /** 星期几等本地化标签 */
  dayLabel: string
  /** 用户画像摘要（项目线 / 节奏 / 长期偏好，纯文本行） */
  profileText: string
  /** 命名词典行（`历史叫法 → 采用名`），空串表示没有 */
  lexiconText: string
  /** 既有判例行（并行/同一件事的人工裁决），空串表示没有 */
  casesText: string
  prevDay?: AiMergeContextDay
  nextDay?: AiMergeContextDay
  lookedBack: AiMergeContextDay[]
  baseSegments: AiMergeSegmentLine[]
  blocks: AiMergeBlockLine[]
  /** 数据缺口行（`13:20-14:10 无记录`） */
  gaps: string[]
  /** 输入侧提示（块过少 / 截断 / 跨零点等） */
  notes: string[]
}

/**
 * 智能整理的 system prompt（aimerge-v1）。
 * 核心口径：**大模型负责「哪些块属于同一件事」的判断，框架负责边界与落盘**；
 * 并行任务必须识别出来、被间隔的同一件事只关联不融合。
 */
export function buildAiMergePrompt(): string {
  return `你是「鱼记」自动记录系统的工作段整理器。输入是用户某一天已经记录下来的：事件块（1–15 分钟一次的工作片段）、本地工作段基线（由规则初步聚出的「一件事」）、用户画像摘要、以及前后几天的工作段。

你的任务：把这一天整理成比事件块更大、更有意义的「工作段」，并识别工作段之间的真实关系。

【三个层级，先分清再动手】
1. 事件块：一次连续工作（很短，常常只有 1–3 分钟）。它只是证据。
2. 工作段：一天里「同一件事」的完整推进过程。可以是连续的，也可以是**被打断后多轮回到这件事**。
3. 任务线：跨小时的同一件大事（常被别的任务穿插）。它由多个工作段 + 关联表达，**不要为了凑大任务而把不同的事合并**。

【输出格式】只输出一个 JSON 对象，不要 Markdown 代码块、不要解释、不要前后缀：
{"overview":"≤80字","narrative":"≤200字","segments":[{"key":"s1","title":"≤20字","topic":"≤16字","category":"开发","blocks":["e_xxx"],"confidence":0.8}],"relations":[{"type":"same-line","a":"s1","b":"s2","pattern":"gap-revisit","switches":0,"evidence":["e_a","e_b 同改 shellMemory.ts"],"confidence":0.75}],"continuations":[{"seg":"s1","from":"2026-10-27#2","evidence":["都是记忆桥分片"]}],"focusChains":[{"title":"≤20字","kind":"main","blocks":["e_xxx"],"summary":"≤60字"}],"warnings":["14:00-15:30 无记录"]}

【字段约束】
- overview：≤80 字，事实性概述（这一天主要在推进哪几件事）。
- narrative：≤200 字，写清「主任务是什么、被什么打断、后来回到了哪里」，可提及并行。
- segments：3–8 段为宜（块很少时 1–2 段也允许）。
  - key：段在本批次内的短标识（s1、s2…），唯一。
  - title：≤20 字，动词短语 + 具体对象，如「实现记忆桥分片上传」。
  - topic：≤16 字，名词短语（做什么的宾语，不带动词），如「记忆桥分片」；同一件事跨天必须复用同一 topic。
  - category：只能是 ${MEMORY_CATEGORIES.join(' / ')} 之一。
  - blocks：该段包含的事件块 id。**必须来自输入，禁止虚构**。
  - confidence：0–1，你对「这些块是同一件事」的把握。
- relations：段与段的关系，可为空数组。
  - type：same-line（同一件事的两段，被间隔/被打断，不合并）｜parallel（两条不同任务线交替推进）｜interrupted（a 被 b 打断，单向）｜continued（a 是 b 的同日后续）。
  - a / b：段 key（如 s1、s3）。parallel 的两段**必须都保留成独立段**，不得合并。
  - pattern：interleaved（反复交替 ≥2 次）｜gap-revisit（空一段时间后回到同一件事）｜task-splitting（大事被拆成并行的子任务）。
  - evidence：≤3 条，引用事件块 id 或标题片段，写「凭什么判断」。
- continuations：跨天接续（可选）。seg 是本段的 key；from 是输入里给出的「日期#段序号」，如 2026-10-27#2；没有就省略。
- focusChains：可选。贯穿全天的重点链（1–2 条），blocks 用事件块 id。
- warnings：数据缺口、判断不确定的地方，用短句写；不要写评价。

【硬约束，任何一条都不能违反】
C1 只能用输入中出现过的事件块 id 与「日期#段序号」；一个字符都不许虚构或改写。
C2 segments 必须覆盖当天**全部**事件块，且每个块只出现一次；段之间不能有块重叠。
C3 分段的唯一依据是「是不是同一件事」：产出物、操作对象、任务目标。仅时间连续但换了任务，必须分成两段。
C4 物理合并（把两段并成一段）只在同时满足时才做：同一天；两段之间空隙 ≤20 分钟；空隙内没有其他被记录的事件块；确实是同一件事；没有任何并行证据。缺一条就不要合并——把两段分开，用 same-line 关联表达。
C5 并行任务必须识别出来：如果用户在两个任务之间**反复交替**（交替 ≥2 次），这是并行推进，不是「一件事」。两个任务各自成段，用 parallel 关联，switches 写交替次数。
C6 被间隔开的同一件事（中途离开/暂停/做了别的事后又回来）：保持两段，用 same-line 关联；**绝不合成一段**，也绝不因为「看起来是同一件事」就删除其中一段。
C7 碎块处理：<3 分钟的块应并入相邻的同一件事段（若它确实属于别的任务，就单独成段并给低 confidence），避免把一天切成十几段。
C8 命名：title/topic 复用输入里「命名词典」与本地基线的既有叫法（同一件事不许换名字）；没有既有叫法时，优先用产出物/文件名/项目名命名。
C9 只写工作事实：不发评价（「效率高」「很专注」）、不推测身份/情绪/健康/人际关系、不复述聊天与私信原文、不输出联系方式与凭据。
C10 信息不足时宁可少判：块数 <3 时只输出 segments + overview，relations 留空；无法判断的关系不要硬编，写进 warnings。

【正例】
- 09:05-09:26 改记忆桥分片，10:02-10:20 又改同一文件 → 两段 + same-line（pattern=gap-revisit，证据：同一文件同一产出）。
- 09:05-09:26 改代码、09:40-10:02 写同一模块的文档、10:15-10:30 再改代码 → 三个段，代码两段 + same-line，文档段与代码段 parallel（task-splitting），switches 写实际交替次数。
- 08:30-09:00 改代码，09:00-09:40 开会，09:40-10:10 继续改代码 → 代码两段 same-line（gap-revisit），会议独立段，会议与代码之间 interrupted。

只输出 JSON。`
}

/** 智能整理输出 schema（极简版：字段存在性 / 枚举 / 长度；Web 侧仍会做逐条校验） */
export function buildAiMergeSchema(): FrameJsonSchema {
  return {
    type: 'object',
    required: ['overview', 'segments', 'relations'],
    properties: {
      overview: { type: 'string', maxLength: 80 },
      narrative: { type: 'string', maxLength: 200 },
      segments: { type: 'array' },
      relations: { type: 'array' },
      continuations: { type: 'array' },
      focusChains: { type: 'array' },
      warnings: { type: 'array' },
    },
  }
}

/** 融合候选二次校验的 system prompt（Stage B：只做「能不能合并」判定，不重新分段） */
export function buildAiMergeVerifyPrompt(): string {
  return `你是「鱼记」记忆系统的工作段合并审核员。输入是若干「融合候选」：两段相邻工作段，系统准备把它们物理合并成一段。

你的唯一任务：逐条判断这两段是否**真的是同一件事的一次中断**，从而允许合并。

【输出格式】只输出 JSON：
{"verdicts":[{"a":"seg1","b":"seg2","sameTask":true,"parallel":false,"reason":"≤40字","confidence":0.8}]}

【判定规则】
- sameTask=true 需要同时满足：产出物/操作对象相同；目标一致；中间那段空隙里没有别的任务；没有并行交替证据。四条缺一条就是 false。
- parallel=true 表示两段属于不同任务线（哪怕内容看起来相关，比如同一模块的代码与文档）。
- 拿不准时一律 false（宁可少合并，也不要错误合并——合并会破坏用户记忆的准确性）。
- reason 必须引用输入里的证据（块 id / 标题片段）。

只输出 JSON。`
}

/** 整段渲染一行：`时间-时间 | 分钟 | 标题 | 分类 | 块 n` */
function segmentRow(line: AiMergeSegmentLine): string {
  const blocks = line.blockIds.length > 0 ? `｜块 ${line.blockIds.length}` : ''
  return `- ${line.ref}｜${hhmm(line.startAt)}-${hhmm(line.endAt)}｜${line.minutes}min｜${line.title}｜${line.category}${blocks}`
}

/** 块行：`id｜时间-时间｜分钟｜分类｜标题｜topic=..｜tags=.｜产出=.｜动作=.` */
function mergeBlockRow(block: AiMergeBlockLine): string {
  const parts = [
    block.id,
    `${hhmm(block.startAt)}-${hhmm(block.endAt)}`,
    `${block.minutes}min`,
    block.category,
    block.title.trim() || '（未识别）',
  ]
  if (block.topic) parts.push(`topic=${block.topic}`)
  if (block.tags.length > 0) parts.push(`tags=${block.tags.slice(0, 3).join('、')}`)
  if (block.outputs.length > 0) parts.push(`产出=${block.outputs.slice(0, 2).join('、')}`)
  if (block.keyActions.length > 0) parts.push(`动作=${block.keyActions.slice(0, 2).join('、')}`)
  return `- ${parts.join('｜')}`
}

/** 上下文某天：只给段行（不给块，控制 token） */
function contextDaySection(day: AiMergeContextDay): string {
  const rows = day.segments.map((s) => `- ${day.dateKey}#${s.ref.replace(/^seg/, '')}｜${hhmm(s.startAt)}-${hhmm(s.endAt)}｜${s.title}｜${s.category}`)
  return `【${day.label} ${day.dateKey} 的工作段】\n${rows.join('\n')}`
}

/** 智能整理的 user 消息（信息按「画像 → 词典/判例 → 前后时间线 → 基线 → 块明细 → 缺口」排列） */
export function buildAiMergeUserPrompt(input: AiMergePromptInput): string {
  const sections: string[] = []
  sections.push(`【日期】${input.dateKey}（${input.dayLabel}）`)
  if (input.profileText.trim()) sections.push(`【用户画像摘要】\n${input.profileText.trim()}`)
  if (input.lexiconText.trim()) {
    sections.push(`【命名词典】（同一件事必须复用右侧名称）\n${input.lexiconText.trim()}`)
  }
  if (input.casesText.trim()) sections.push(`【既有判例】（人工裁过的，照此口径）\n${input.casesText.trim()}`)
  if (input.prevDay) sections.push(contextDaySection({ ...input.prevDay, label: '前一天' }))
  if (input.nextDay) sections.push(contextDaySection({ ...input.nextDay, label: '后一天' }))
  if (input.lookedBack.length > 0) {
    sections.push(
      `【定向回溯】（更早的相关工作段，仅用于判断「接着哪天的事」）\n${input.lookedBack
        .map((d) => contextDaySection(d).replace('【', '· ').replace('的工作段】', ''))
        .join('\n')}`,
    )
  }
  sections.push(`【本地工作段基线】（共 ${input.baseSegments.length} 段，仅供参考，你可以拆分/合并/改名）\n${input.baseSegments
    .map(segmentRow)
    .join('\n')}`)
  sections.push(`【事件块明细】（共 ${input.blocks.length} 条；必须全部覆盖且只覆盖一次）\n${input.blocks
    .map(mergeBlockRow)
    .join('\n')}`)
  if (input.gaps.length > 0) sections.push(`【数据缺口】\n${input.gaps.map((g) => `- ${g}`).join('\n')}`)
  if (input.notes.length > 0) sections.push(`【输入提示】\n${input.notes.map((n) => `- ${n}`).join('\n')}`)
  sections.push('请按 system 里的规则整理这一天，只输出 JSON。')
  return sections.join('\n\n')
}

/** 融合候选校验的 user 消息 */
export function buildAiMergeVerifyUserPrompt(candidates: AiMergeFuseCandidateLine[]): string {
  const rows = candidates.map(
    (c, i) =>
      `${i + 1}) a=${c.aRef}「${c.aTitle}」 b=${c.bRef}「${c.bTitle}」｜空隙 ${c.gapMinutes}min｜空隙内其他块 ${c.blocksInGap} 个｜交替 ${c.switches} 次｜同分类 ${c.categorySame ? '是' : '否'}｜共同产出：${
        c.sharedOutputs.length > 0 ? c.sharedOutputs.join('、') : '无'
      }`,
  )
  return `【融合候选（共 ${candidates.length} 条）】\n${rows.join('\n')}\n\n请逐条判断能否合并，只输出 JSON。`
}
