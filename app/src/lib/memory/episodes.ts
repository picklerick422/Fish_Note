/**
 * L1.5 工作段（Episode）合并层 —— 把碎块聚成「一件事」。
 *
 * 背景（为什么必须有这一层）：
 * - L1 事件块的断块条件是「activity 变化 / category 变化 / ≥5min 空档 / 满 15min」，
 *   而人做一件事时天然会在编辑器 / 终端 / AI 对话 / 文档之间来回切，
 *   于是同一件事被切成 1–2 分钟的碎块（10/28 实测：27 块里大半是 1–2 分钟块），
 *   日报时间线 1:1 铺块就是流水账。
 * - 记忆的目标不是「记录每一分钟」，而是「记住做过哪几件事、各做了多久、接着哪件事」。
 *   所以在这里把相邻块合成工作段，日报 / 专注 / 切换 / 重复投入 / 跨天接续都以工作段为单位，
 *   块降级为可下钻的证据（时间线仍可点开逐块编辑）。
 *
 * 设计约束：
 * - **纯函数、零 AI 成本**：只依赖块上的事实（时间、分类、标签、产出、标题、可选 topic），
 *   同一批块 + 同一个前序上下文 ⇒ 同一批工作段（可重放、可单测）；
 * - **不做不可逆合并**：工作段只派生、不落盘，块本身不动；
 * - 本文件**不允许有运行时 import**（只允许 `import type`），
 *   这样纯逻辑可以用 `node xxx.ts` 直接跑验证（Node 24 原生剥类型）。
 */
import type { Episode, EventBlock } from '@/types/memory'
import type { WorkCategory } from '@/lib/classifier'

/* ============================== 常量 ============================== */

/** 相邻块间隔超过 20 分钟就断段（一次「坐下干活」的合理空档） */
export const EPISODE_GAP_MS = 20 * 60_000
/** 微块阈值：不足 3 分钟视为碎块，优先吸附、不单列 */
export const EPISODE_MICRO_MS = 3 * 60_000
/** 语义同源阈值（主题词 / 标签 / 文件 / 词面 的加权分） */
export const EPISODE_SIM_THRESHOLD = 0.34
/** 单一工作段最多吸收多少个块（防极端数据把一段拉成一整天） */
export const MAX_BLOCKS_PER_EPISODE = 40
/** 主题词上限（码点） */
export const EPISODE_TOPIC_MAX = 16
/** 跨天接续的最低主题相似度（宁缺毋滥：只认「明显是同一件事」） */
const CONTINUE_THRESHOLD = 0.5
/** 二次桥接（后处理）的最高相似度门槛 */
const BRIDGE_SIM_THRESHOLD = 0.3
const BRIDGE_GAP_MS = 8 * 60_000

/**
 * 标题开头的动词前缀：主题词（topic）要去掉动词，只留「做什么的宾语」，
 * 这样「排查悬浮胶囊触摸拖拽 / 调试悬浮胶囊焦点问题」能归到同一个词面上。
 */
const VERB_PREFIXES = [
  '排查',
  '调试',
  '调整',
  '配置',
  '查看',
  '整理',
  '重构',
  '修改',
  '修复',
  '设计',
  '讨论',
  '浏览',
  '阅读',
  '使用',
  '记录',
  '确认',
  '调研',
  '审查',
  '核对',
  '分析',
  '检查',
  '预览',
  '体验',
  '处理',
  '编写',
  '执行',
  '运行',
  '打开',
  '关闭',
  '清理',
  '补录',
  '管理',
  '跟进',
  '梳理',
  '规划',
  '部署',
  '联调',
  '完善',
  '补充',
  '优化',
  '替换',
  '迁移',
  '删除',
  '新增',
  '沟通',
  '对比',
  '更新',
  '观察',
  '验证',
  '测试',
]

const VERB_RE = new RegExp(
  `^(?:${[...VERB_PREFIXES].sort((a, b) => b.length - a.length).join('|')})`,
)

/** 分类族：只在「微块吸附」这种弱合并里用，避免把生活/学习碎片并进工作段 */
type CategoryFamily = 'work' | 'learn' | 'life' | 'other'

const CATEGORY_FAMILY: Record<WorkCategory, CategoryFamily> = {
  开发: 'work',
  测试: 'work',
  设计: 'work',
  产品: 'work',
  文档: 'work',
  管理: 'work',
  会议: 'work',
  沟通: 'work',
  数据分析: 'work',
  学习: 'learn',
  生活: 'life',
  其他: 'other',
}

/* ============================== 本地小工具 ============================== */

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0
  return Math.min(Math.max(n, 0), 1)
}

/** 按码点截断（中文一个字算一个） */
function truncateByCodePoint(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

function codePointLength(text: string): number {
  return Array.from(text).length
}

/** 去掉空白与标点：句面相似度只关心字，不关心排版 */
const PUNCT_RE =
  /[\s\u3000·、，。；：！？（）()[\]【】<>《》/\\|'"“”‘’`~!?,.;:@#$%^&*+=_-]+/g

function compactText(text: string): string {
  return text.replace(PUNCT_RE, '')
}

/** 文件名归一：小写、去常见后缀、只留字母数字与汉字（`FloatCapsule.ets` → `floatcapsule`） */
function fileKey(name: string): string {
  const lower = name.trim().toLowerCase()
  const noExt = lower.replace(/\.(ets|tsx?|jsx?|json5?|md|py|css|scss|less|html|ya?ml)$/, '')
  return noExt.replace(/[^\p{Letter}\p{Number}]+/gu, '')
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/** `ep_20261028T0905`：由起始时间派生，同一批块重算恒定 */
function episodeIdFor(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return `ep_${compactText(iso).slice(0, 20)}`
  return `ep_${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}T${pad2(
    d.getHours(),
  )}${pad2(d.getMinutes())}`
}

function minutesOf(startAt: string, endAt: string): number {
  const a = Date.parse(startAt)
  const b = Date.parse(endAt)
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 1
  return Math.max(1, Math.round((b - a) / 60_000))
}

function byStart(a: EventBlock, b: EventBlock): number {
  return a.startAt.localeCompare(b.startAt)
}

function uniq<T>(list: T[]): T[] {
  return [...new Set(list)]
}

/* ============================== 词面相似度 ============================== */

/** 字符二元组（去掉标点空白后切）：中文短标题上比单字重合稳健得多 */
function bigrams(text: string): string[] {
  const chars = Array.from(compactText(text).toLowerCase())
  if (chars.length === 0) return []
  if (chars.length === 1) return [chars[0]]
  const out: string[] = []
  for (let i = 0; i + 1 < chars.length; i++) out.push(chars[i] + chars[i + 1])
  return out
}

function jaccardList(a: string[], b: string[]): number {
  if (a.length === 0 || b.length === 0) return 0
  const setA = new Set(a)
  const setB = new Set(b)
  let inter = 0
  for (const v of setA) if (setB.has(v)) inter++
  const union = setA.size + setB.size - inter
  return union === 0 ? 0 : inter / union
}

function jaccardSet(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let inter = 0
  for (const v of a) if (b.has(v)) inter++
  const union = a.size + b.size - inter
  return union === 0 ? 0 : inter / union
}

function intersectCount(a: Set<string>, b: Set<string>): number {
  let n = 0
  for (const v of a) if (b.has(v)) n++
  return n
}

/** 两个主题词（或标题）的相似度：二元组 Jaccard + 包含关系加成 */
function textSim(a: string, b: string): number {
  const ca = compactText(a).toLowerCase()
  const cb = compactText(b).toLowerCase()
  if (!ca || !cb) return 0
  if (ca === cb) return 1
  const j = jaccardList(bigrams(ca), bigrams(cb))
  const minLen = Math.min(codePointLength(ca), codePointLength(cb))
  // 短词被长词包含（「自动记录」⊂「自动记录采集参数」）时给加成，
  // 但词太短（<3 字）容易误判，不加成。
  const contain = minLen >= 3 && (ca.includes(cb) || cb.includes(ca)) ? 0.6 : 0
  return clamp01(Math.max(j, contain))
}

/**
 * 从标题里提取「主题词」：去掉动词前缀 + 标点，最多 16 字。
 * 例：「排查鸿蒙悬浮胶囊触摸拖拽」→「鸿蒙悬浮胶囊触摸拖拽」
 */
export function topicOfTitle(title: string): string {
  const text = compactText(title)
  if (!text) return ''
  const stripped = compactText(text.replace(VERB_RE, ''))
  const base = codePointLength(stripped) >= 2 ? stripped : text
  return truncateByCodePoint(base, EPISODE_TOPIC_MAX)
}

/* ============================== 块的语义签名 ============================== */

interface BlockSig {
  /** 稳定主题词：优先用段级 AI 的 topic，缺省由标题去动词派生 */
  topic: string
  /** 标签（精确词，用来判定「同一批关键词」） */
  tags: Set<string>
  /** 产出文件名（同文件 ⇒ 几乎肯定是同一件事，最强证据） */
  files: Set<string>
  /** 词面二元组（标题 + 主题词） */
  grams: Set<string>
  family: CategoryFamily
  minutes: number
  confidence: number
}

function signatureOf(block: EventBlock): BlockSig {
  const topic = (block.topic ?? '').trim() || topicOfTitle(block.title)
  const tags = new Set<string>()
  for (const t of block.tags) {
    const k = compactText(t).toLowerCase()
    if (k) tags.add(k)
  }
  const files = new Set<string>()
  for (const o of block.outputs) {
    const k = fileKey(o.name)
    if (k) files.add(k)
  }
  const grams = new Set<string>()
  for (const g of bigrams(topic.toLowerCase())) grams.add(g)
  for (const g of bigrams(topicOfTitle(block.title).toLowerCase())) grams.add(g)
  return {
    topic,
    tags,
    files,
    grams,
    family: CATEGORY_FAMILY[block.category] ?? 'other',
    minutes: minutesOf(block.startAt, block.endAt),
    confidence: Number.isFinite(block.confidence) ? clamp01(block.confidence) : 0.5,
  }
}

/** 两个签名的语义相似度（0–1）：主题 42% + 标签 22% + 文件 20% + 词面 16% */
function sigSim(a: BlockSig, b: BlockSig): number {
  const topicJ = textSim(a.topic, b.topic)
  const tagJ = jaccardSet(a.tags, b.tags)
  const fileJ = jaccardSet(a.files, b.files)
  const gramJ = jaccardList([...a.grams], [...b.grams])
  return clamp01(0.42 * topicJ + 0.22 * tagJ + 0.2 * fileJ + 0.16 * gramJ)
}

/* ============================== 合并判定 ============================== */

interface Cluster {
  blocks: EventBlock[]
  sigs: BlockSig[]
  endMs: number
  minutes: number
}

function shouldJoin(cluster: Cluster, block: EventBlock, sig: BlockSig, gapMs: number): boolean {
  const startMs = Date.parse(block.startAt)
  if (!Number.isFinite(startMs)) return false
  const gap = startMs - cluster.endMs
  if (gap > gapMs) return false
  if (gap < -60_000) return false // 乱序（时钟回拨）：不合并，另起一段
  if (cluster.blocks.length >= MAX_BLOCKS_PER_EPISODE) return false

  // 1) 段级 AI 明确说「延续上一块」→ 直接并（AI 看过前序上下文，比词面更可信）
  if (block.continued === true) return true

  // 2) 语义同源：只跟最近 3 个成员比（主题会沿任务链漂移，比全簇平均更稳）
  const tail = cluster.sigs.slice(-3)
  let best = 0
  for (const s of tail) best = Math.max(best, sigSim(s, sig))
  if (best >= EPISODE_SIM_THRESHOLD) return true

  // 3) 标签硬命中：与最近 3 个成员共享 ≥2 个标签（如都带「悬浮窗」「触摸」）
  let sharedTags = 0
  let sharedFiles = 0
  for (const s of tail) {
    sharedTags += intersectCount(s.tags, sig.tags)
    sharedFiles += intersectCount(s.files, sig.files)
  }
  if (sharedTags >= 2) return true

  // 4) 同一文件：动过同一个源文件 ⇒ 同一件事（间隔放宽到 10 分钟）
  if (sharedFiles >= 1 && gap <= 10 * 60_000) return true

  // 5) 微块链：两段都是 ≤2 分钟碎块、间隔 ≤2 分钟 ⇒ 并（只允许并到「碎块对」为止，防止一路吞下去）
  const last = cluster.sigs[cluster.sigs.length - 1]
  if (
    cluster.blocks.length <= 2 &&
    cluster.minutes <= 5 &&
    sig.minutes <= 2 &&
    last.minutes <= 2 &&
    gap <= 2 * 60_000
  ) {
    return true
  }

  // 6) 微块吸附：单块碎块（≤2 分钟、无产出）贴到同类工作段旁边，且与末尾成员共享 ≥1 标签
  if (
    sig.minutes <= 2 &&
    sig.files.size === 0 &&
    gap <= 3 * 60_000 &&
    sig.family === last.family &&
    intersectCount(last.tags, sig.tags) >= 1
  ) {
    return true
  }
  return false
}

/* ============================== 主题归一 ============================== */

/**
 * 跨工作段归一主题：同一天里「自动记录采集参数 / 调整自动记录采集设置 / 配置自动记录采集参数」
 * 这类近义命名只保留一个代表词，重复投入统计与时间线标题才会收敛。
 * 只做单向贪心（按出现次数从多到少），不链式扩散，避免把不相关的段串成一类。
 */
function unifyTopics(episodes: Episode[]): Episode[] {
  if (episodes.length <= 1) return episodes
  const freq = new Map<string, number>()
  for (const e of episodes) freq.set(e.topic, (freq.get(e.topic) ?? 0) + 1)
  const ordered = uniq(episodes.map((e) => e.topic))
    .filter(Boolean)
    .sort(
      (a, b) =>
        (freq.get(b) ?? 0) - (freq.get(a) ?? 0) || codePointLength(b) - codePointLength(a),
    )
  const rep = new Map<string, string>()
  for (const topic of ordered) {
    if (rep.has(topic)) continue
    let target = topic
    for (const [existing, existingRep] of rep) {
      if (textSim(topic, existing) >= 0.55) {
        target = existingRep
        break
      }
    }
    rep.set(topic, target)
  }
  for (const e of episodes) {
    const target = rep.get(e.topic)
    if (target && target !== e.topic) e.topic = target
  }
  return episodes
}

/* ============================== 工作段构造 ============================== */

/** 代表块：时长最长 → 帧最多 → 有摘要 */
function pickHead(blocks: EventBlock[]): EventBlock {
  let best = blocks[0]
  let bestScore = -1
  for (const b of blocks) {
    const score = minutesOf(b.startAt, b.endAt) * 2 + b.frameIds.length + (b.summary ? 1 : 0)
    if (score > bestScore) {
      best = b
      bestScore = score
    }
  }
  return best
}

/** 摘要：代表块摘要 + （另：未被代表块覆盖的小事项） */
function composeSummary(sorted: EventBlock[], head: EventBlock): string {
  const base = (head.summary || head.title).trim()
  const headTopic = (head.topic ?? '').trim() || topicOfTitle(head.title)
  const others: string[] = []
  for (const b of sorted) {
    if (b === head) continue
    const t = b.title.trim()
    if (!t || others.includes(t) || base.includes(t)) continue
    const topic = (b.topic ?? '').trim() || topicOfTitle(b.title)
    if (headTopic && topic && textSim(headTopic, topic) >= 0.55) continue
    others.push(t)
  }
  if (others.length === 0) return truncateByCodePoint(base, 80)
  const suffix = `（另：${others.slice(0, 3).join('、')}${others.length > 3 ? '…' : ''}）`
  const room = 80 - codePointLength(suffix)
  return truncateByCodePoint(base, Math.max(room, 12)) + suffix
}

function categoryByMinutes(blocks: EventBlock[]): WorkCategory {
  const acc = new Map<WorkCategory, number>()
  for (const b of blocks) {
    acc.set(b.category, (acc.get(b.category) ?? 0) + minutesOf(b.startAt, b.endAt))
  }
  let best = blocks[0].category
  let bestMinutes = -1
  for (const [category, minutes] of acc) {
    if (minutes > bestMinutes) {
      best = category
      bestMinutes = minutes
    }
  }
  return best
}

function makeEpisode(blocks: EventBlock[]): Episode {
  const sorted = [...blocks].sort(byStart)
  const first = sorted[0]
  const last = sorted[sorted.length - 1]
  const head = pickHead(sorted)
  const sigs = sorted.map(signatureOf)
  const minutes = sorted.reduce((sum, b) => sum + minutesOf(b.startAt, b.endAt), 0)
  const startMs = Date.parse(first.startAt)
  const endMs = Date.parse(last.endAt)
  const spanMinutes =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs
      ? Math.max(1, Math.round((endMs - startMs) / 60_000))
      : minutes
  const categories: WorkCategory[] = []
  for (const b of sorted) if (!categories.includes(b.category)) categories.push(b.category)
  const confidence = sigs.reduce((sum, s) => sum + s.confidence, 0) / sigs.length
  return {
    id: episodeIdFor(first.startAt),
    dateKey: first.dateKey,
    startAt: first.startAt,
    endAt: last.endAt,
    minutes: Math.max(1, minutes),
    spanMinutes: Math.max(minutes, spanMinutes),
    title: truncateByCodePoint(head.title, 20),
    summary: composeSummary(sorted, head),
    category: categoryByMinutes(sorted),
    categories,
    topic: ((head.topic ?? '').trim() || topicOfTitle(head.title)) as string,
    blockIds: sorted.map((b) => b.id),
    count: sorted.length,
    confidence: clamp01(confidence),
  }
}

/**
 * 二次桥接：首轮成段后，把「同一件事被一个无关碎段隔开」的相邻工作段再并回去。
 * 只允许间隔 ≤8 分钟且相似度够，或共享源文件 / ≥2 个标签。
 */
function bridgeEpisodes(episodes: Episode[], blockById: Map<string, EventBlock>): Episode[] {
  let list = episodes
  for (let round = 0; round < 4; round++) {
    if (list.length <= 1) break
    const out: Episode[] = [list[0]]
    let changed = false
    for (let i = 1; i < list.length; i++) {
      const prev = out[out.length - 1]
      const cur = list[i]
      const gap = Date.parse(cur.startAt) - Date.parse(prev.endAt)
      if (gap > BRIDGE_GAP_MS) {
        out.push(cur)
        continue
      }
      const prevBlocks = prev.blockIds
        .map((id) => blockById.get(id))
        .filter((b): b is EventBlock => !!b)
      const curBlocks = cur.blockIds
        .map((id) => blockById.get(id))
        .filter((b): b is EventBlock => !!b)
      if (prevBlocks.length === 0 || curBlocks.length === 0) {
        out.push(cur)
        continue
      }
      const prevSig = signatureOf(prevBlocks[prevBlocks.length - 1])
      const curSig = signatureOf(curBlocks[0])
      const sim = sigSim(prevSig, curSig)
      const shareFiles = intersectCount(prevSig.files, curSig.files) >= 1
      const shareTags = intersectCount(prevSig.tags, curSig.tags) >= 2
      const microBridge =
        cur.count <= 2 &&
        cur.minutes <= 3 &&
        (intersectCount(prevSig.tags, curSig.tags) >= 1 || shareFiles)
      if (sim >= BRIDGE_SIM_THRESHOLD || shareFiles || shareTags || microBridge) {
        const members = [...prev.blockIds, ...cur.blockIds]
          .map((id) => blockById.get(id))
          .filter((b): b is EventBlock => !!b)
          .sort(byStart)
        const merged = makeEpisode(members)
        merged.continuedFrom = prev.continuedFrom
        out[out.length - 1] = merged
        changed = true
      } else {
        out.push(cur)
      }
    }
    list = out
    if (!changed) break
  }
  return list
}

/**
 * 会话合并（二次聚合）：段与段之间只隔了几分钟、而且还在同一种工作里 →
 * 合成一个「工作会话」。这是日报从「每 1 分钟一条流水」变成「今天做了哪几件事」的关键：
 * - 同分类 + 间隔 ≤6min：视为同一段连续工作的自然延续（换工具/看文档/改代码都不算换事）；
 * - 不同分类但后一段只是 1–3 分钟插曲：只有当共享标签/源文件或主题词相近时才吸附，
 *   避免把「读微信读书」这类真实切换吞进工作段；
 * - 生活类永不合并（吃饭/休息是天然的段边界）。
 */
const CHAIN_GAP_MS = 6 * 60_000
const CHAIN_MICRO_MINUTES = 3

function linkableEpisodes(
  prev: Episode,
  prevBlocks: EventBlock[],
  cur: Episode,
  curBlocks: EventBlock[],
): boolean {
  const prevSigs = prevBlocks.map(signatureOf)
  const curSigs = curBlocks.map(signatureOf)
  for (const a of prevSigs) {
    for (const b of curSigs) {
      if (intersectCount(a.tags, b.tags) >= 1) return true
      if (intersectCount(a.files, b.files) >= 1) return true
    }
  }
  return textSim(prev.topic, cur.topic) >= 0.25
}

/**
 * 段内分类是否「没主见」：出现 ≥2 个分类，且最多的那个也没过半。
 * 这种段往往是切窗口/看两眼就走的碎片，不该单独成段。
 */
function neutralCat(blocks: EventBlock[]): boolean {
  if (blocks.length < 2) return false
  const byCat = new Map<string, number>()
  let total = 0
  for (const b of blocks) {
    const m = minutesOf(b.startAt, b.endAt)
    total += m
    byCat.set(b.category, (byCat.get(b.category) ?? 0) + m)
  }
  if (byCat.size < 2 || total <= 0) return false
  return Math.max(...byCat.values()) <= total / 2
}

function chainSessions(episodes: Episode[], blockById: Map<string, EventBlock>): Episode[] {
  if (episodes.length <= 1) return episodes
  const blocksOf = (ep: Episode): EventBlock[] =>
    ep.blockIds.map((id) => blockById.get(id)).filter((b): b is EventBlock => !!b)

  const out: Episode[] = [episodes[0]]
  for (let i = 1; i < episodes.length; i++) {
    const prev = out[out.length - 1]
    const cur = episodes[i]
    const gap = Date.parse(cur.startAt) - Date.parse(prev.endAt)
    const prevBlocks = blocksOf(prev)
    const curBlocks = blocksOf(cur)
    const life = prev.categories.includes('生活') || cur.categories.includes('生活')
    const familySame = prevBlocks.length > 0 && curBlocks.length > 0 &&
      CATEGORY_FAMILY[prev.category] === CATEGORY_FAMILY[cur.category]
    const curMicro = cur.minutes <= CHAIN_MICRO_MINUTES && cur.count <= 3
    const prevMicro = prev.minutes <= CHAIN_MICRO_MINUTES && prev.count <= 3
    const sameCategory = prev.category === cur.category

    let join = false
    if (!life && gap <= CHAIN_GAP_MS && prev.count + cur.count <= MAX_BLOCKS_PER_EPISODE) {
      if (sameCategory) {
        join = true
      } else if (prevMicro && gap <= 2 * 60_000 && prev.category !== '学习') {
        // 上一段只是刚开头的一两分钟碎块（看看工作台/翻了下便签）→ 算作进场热身，并入下一段
        join = true
      } else if (familySame && curMicro && gap <= 2 * 60_000 && neutralCat(curBlocks)) {
        // 紧接着开出来的一小段、且内部换了好几个分类（多半是切窗口/收尾动作）→ 归到上一段；
        // 分类明确的短段不并，避免把独立的小任务吞进大段里。
        join = true
      } else if (linkableEpisodes(prev, prevBlocks, cur, curBlocks)) {
        // 分类只是段内的分钟多数派（一两个小动作就能把归属翻过来），不可靠；
        // 真正同题时靠主题词/文件/标签的交集判定，跨分类也要并。
        join = true
      }
    }
    if (!join) {
      out.push(cur)
      continue
    }
    const members = [...prevBlocks, ...curBlocks].sort(byStart)
    const merged = makeEpisode(members)
    merged.continuedFrom = prev.continuedFrom ?? cur.continuedFrom
    out[out.length - 1] = merged
  }
  return out
}

/** 跨天接续：今天的工作段若与更早一天的工作段明显同题 → 标记「接着那件事」 */
function linkContinuations(episodes: Episode[], prevEpisodes: Episode[]): void {
  if (prevEpisodes.length === 0) return
  const prev = prevEpisodes.filter((e) => e.topic && e.dateKey)
  for (const episode of episodes) {
    let best: Episode | null = null
    let bestSim = CONTINUE_THRESHOLD
    for (const p of prev) {
      if (p.dateKey >= episode.dateKey) continue
      const sim = textSim(episode.topic, p.topic)
      if (sim >= bestSim) {
        best = p
        bestSim = sim
      }
    }
    if (best) {
      episode.continuedFrom = { dateKey: best.dateKey, episodeId: best.id, title: best.title }
    }
  }
}

export interface EpisodeOptions {
  /** 断段间隔（毫秒），默认 EPISODE_GAP_MS */
  gapMs?: number
  /** 更早的工作段（前一天），用于标记跨天接续 */
  prevEpisodes?: Episode[]
}

/**
 * 把一堆 L1 块合成工作段。
 *
 * @param blocks 任意范围的块（内部按 startAt 排序，忽略 invalidAt 的块）
 */
export function buildEpisodes(blocks: EventBlock[], opts: EpisodeOptions = {}): Episode[] {
  const active = blocks.filter((b) => !b.invalidAt).sort(byStart)
  if (active.length === 0) return []
  const gapMs = opts.gapMs ?? EPISODE_GAP_MS
  const clusters: Cluster[] = []
  for (const block of active) {
    const sig = signatureOf(block)
    const cur = clusters[clusters.length - 1]
    if (cur && shouldJoin(cur, block, sig, gapMs)) {
      cur.blocks.push(block)
      cur.sigs.push(sig)
      cur.endMs = Math.max(cur.endMs, Date.parse(block.endAt))
      cur.minutes += sig.minutes
    } else {
      clusters.push({
        blocks: [block],
        sigs: [sig],
        endMs: Date.parse(block.endAt),
        minutes: sig.minutes,
      })
    }
  }
  const blockById = new Map(active.map((b) => [b.id, b]))
  const episodes = chainSessions(
    bridgeEpisodes(
      unifyTopics(clusters.map((c) => makeEpisode(c.blocks))),
      blockById,
    ),
    blockById,
  )
  if (opts.prevEpisodes && opts.prevEpisodes.length > 0) {
    linkContinuations(episodes, opts.prevEpisodes)
  }
  return episodes
}

/** 只合成某一天的工作段（其余天的块不参与）；跨天接续请传前一天的工作段 */
export function buildEpisodesForDay(
  blocks: EventBlock[],
  day: string,
  prevEpisodes?: Episode[],
): Episode[] {
  return buildEpisodes(
    blocks.filter((b) => b.dateKey === day),
    { prevEpisodes },
  )
}

/* ============================== 派生指标与聚类 ============================== */

/** 最长的一段连续工作时长（分钟）：日报「专注时长」的口径 */
export function longestEpisodeMinutes(episodes: Episode[]): number {
  let best = 0
  for (const e of episodes) best = Math.max(best, e.minutes)
  return best
}

/** 任务切换次数：相邻工作段主题发生变化就算一次（不再被 1 分钟碎块放大） */
export function episodeSwitches(episodes: Episode[]): number {
  let n = 0
  for (let i = 1; i < episodes.length; i++) {
    if (episodes[i].topic !== episodes[i - 1].topic) n++
  }
  return n
}

/** 当天累计工作时长（分钟） */
export function totalEpisodeMinutes(episodes: Episode[]): number {
  return episodes.reduce((sum, e) => sum + e.minutes, 0)
}

export interface RepeatGroup {
  /** 归并后的主题词（同一件事的叫法） */
  topic: string
  /** 代表标题（该组里时长最长的一段） */
  title: string
  episodes: Episode[]
  /** 累计分钟数 */
  minutes: number
  /** 出现段数 */
  count: number
}

/**
 * 重复投入：同一件事当天出现 ≥2 段 ⇒ 值得在日报里单列（「这件事今天做了 3 轮」）。
 * 这是把「碎」变成「有意义」的关键视角：同一天来回切同一件事本身就是工作方式的信息。
 */
export function repeatedWork(episodes: Episode[]): RepeatGroup[] {
  const groups = new Map<string, RepeatGroup>()
  for (const e of episodes) {
    const key = e.topic || e.title
    const group = groups.get(key)
    if (group) {
      group.episodes.push(e)
      group.minutes += e.minutes
      group.count += 1
      if (e.minutes > group.episodes[0].minutes) group.title = e.title
    } else {
      groups.set(key, {
        topic: e.topic || e.title,
        title: e.title,
        episodes: [e],
        minutes: e.minutes,
        count: 1,
      })
    }
  }
  return [...groups.values()]
    .filter((g) => g.count >= 2)
    .sort((a, b) => b.minutes - a.minutes || b.count - a.count)
}

/** 未闭环/延续线索：接着更早一天做过的工作段 */
export function continuedEpisodes(episodes: Episode[]): Episode[] {
  return episodes.filter((e) => !!e.continuedFrom)
}

/** 工作段的时间戳文本，如 `09:05–09:26` */
export function episodeTimeLine(episode: Episode): string {
  const hhmm = (iso: string): string => {
    const d = new Date(iso)
    return Number.isNaN(d.getTime()) ? '' : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
  }
  return `${hhmm(episode.startAt)}–${hhmm(episode.endAt)}`
}
