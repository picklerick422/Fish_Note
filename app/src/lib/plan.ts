/**
 * 计划清单共享逻辑：PlanItem ↔ Markdown、日期区间（planDate/planDateEnd）与子计划（steps）。
 * ai 层（解析 AI 输出）、store 层（卡片操作后同步正文）、UI 层（优先级/日期徽章）共用，
 * 独立成模块避免 ai ↔ store 循环依赖。
 */
import { format } from 'date-fns'
import type { Note, PlanItem, PlanPriority, PlanStep, StudyPlanGroup } from '@/types'
import { dateKey, diffDaysByKey, parseDateKey } from '@/lib/date'

/** 计划日期键格式（yyyy-MM-dd，本地） */
const PLAN_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

/**
 * 单条计划的区间最大跨度（含首尾，14 天）。
 * 超过就不铺满整段：只保留开始日，把绝对截止日写进正文。
 * 否则「本月/下月」这种表达会让同一条横跨 30 天天天挂在首页，把「今天做什么」稀释成噪音。
 */
export const PLAN_RANGE_MAX_DAYS = 14

/** 子计划条数上限（AI 侧 prompt 限制 4 条；手工编辑放宽到这里） */
export const PLAN_STEPS_MAX = 8

/** 归一化 AI 给出的日期键：格式不合法一律丢弃（读取路径会回退到便签创建日） */
function normalizePlanDate(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined
  const s = v.trim()
  return PLAN_DATE_RE.test(s) ? s : undefined
}

/** Markdown 清单中的优先级标记 */
export const PLAN_PRIORITY_LABEL: Record<PlanPriority, string> = {
  high: '高优',
  medium: '中优',
  low: '低优',
}

/** 卡片/气泡 UI 的优先级徽章配置（颜色为 CSS 变量） */
export const PLAN_PRIORITY_UI: Record<PlanPriority, { label: string; color: string; bg: string; dot: string }> = {
  high: { label: '高优', color: 'var(--red)', bg: 'var(--red-soft)', dot: 'var(--red)' },
  medium: { label: '中优', color: 'var(--amber)', bg: 'var(--amber-soft)', dot: 'var(--amber)' },
  low: { label: '低优', color: 'var(--ink-500)', bg: 'var(--bg-subtle)', dot: 'var(--ink-300)' },
}

/** 区间文案：同一天只显示一个日期，跨天显示「10.27–10.28」 */
export function planRangeLabel(start: string, end: string): string {
  const fmt = (k: string) => format(parseDateKey(k), 'M.d')
  return start === end ? fmt(start) : `${fmt(start)}–${fmt(end)}`
}

/** 单条条目的日期后缀：跨天条目才附带（单日不写，避免每行重复同一日期） */
function itemDateSuffix(item: PlanItem): string {
  if (!item.planDate || !item.planDateEnd || item.planDateEnd <= item.planDate) return ''
  return ` · ${planRangeLabel(item.planDate, item.planDateEnd)}`
}

/** 从 planItems 生成 Markdown checkbox 清单（按 order 排序；子计划缩进两格嵌套） */
export function planItemsToMarkdown(items: PlanItem[]): string {
  return [...items]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((pi) => {
      const head = `- [${pi.done ? 'x' : ' '}] ${pi.text}${itemDateSuffix(pi)} ${PLAN_PRIORITY_LABEL[pi.priority]}`
      const steps = (pi.steps ?? [])
        .map((st) => `  - [${st.done ? 'x' : ' '}] ${st.text}`)
        .join('\n')
      return steps ? `${head}\n${steps}` : head
    })
    .join('\n')
}

/** 从 IELTS 计划组生成便签正文：阶段标题/描述 + 清单（按 order 排序，备注附在行尾） */
export function studyPlanGroupsToMarkdown(groups: StudyPlanGroup[]): string {
  return groups
    .map(
      (g) =>
        `## ${g.title}\n> ${g.description}\n\n${[...g.items]
          .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
          .map((pi) => `- [${pi.done ? 'x' : ' '}] ${pi.text} ${PLAN_PRIORITY_LABEL[pi.priority]}${pi.note ? ` _(${pi.note})_` : ''}`)
          .join('\n')}`,
    )
    .join('\n\n')
}

/** 重建计划便签正文：保留原正文中清单之前的头部（标题/摘要），清单由 planItems 生成，保证正文与卡片一致 */
export function rebuildPlanMarkdown(prevContent: string, items: PlanItem[]): string {
  const head = prevContent.split(/^\s*[-*]\s+\[[ xX]\]\s+/m)[0].replace(/\s+$/, '')
  const list = planItemsToMarkdown(items)
  if (!list) return head
  return head ? `${head}\n\n${list}` : list
}

/* ---------------- 按日期归档（首页计划卡片 / 摘要卡「计划」列） ---------------- */

/** 待展示的「条目 + 所属便签」：勾选/编辑/删除都要回写便签，所以必须成对携带 noteId */
export interface DatedPlanItem {
  note: Note
  item: PlanItem
}

/** 雅思学习计划便签判定：雅思有独立的学习中心与「今日任务」组，不参与日常计划按日汇总 */
export function isIeltsPlanNote(note: Note): boolean {
  return (
    note.kind === 'plan' &&
    (!!note.tags?.includes('IELTS') || !!note.planItems?.some((pi) => pi.planType === 'ielts'))
  )
}

/**
 * 条目的有效计划日期（起点）：planDate 优先；历史数据没有 planDate 时回退到便签 createdAt 的本地日期。
 * ⚠ 不要在读取/迁移时把它写回 planDate——「回退」只应发生在计算处，这样老数据始终保持原样。
 */
export function planItemDate(note: Note, item: PlanItem): string {
  return item.planDate ?? dateKey(new Date(note.createdAt))
}

/** 条目的有效结束日：planDateEnd 合法且不早于起点时生效，否则等于开始日（单日条目） */
export function planItemEnd(note: Note, item: PlanItem): string {
  const start = planItemDate(note, item)
  const end = item.planDateEnd
  return end && end >= start ? end : start
}

/** 条目是否覆盖某一天（区间内任一天都算） */
export function planItemCoversDate(note: Note, item: PlanItem, date: string): boolean {
  const start = planItemDate(note, item)
  return date >= start && date <= planItemEnd(note, item)
}

/** 条目的区间徽章文案（单日返回 undefined，不显示） */
export function planItemRangeLabel(note: Note, item: PlanItem): string | undefined {
  const start = planItemDate(note, item)
  const end = planItemEnd(note, item)
  return end > start ? planRangeLabel(start, end) : undefined
}

/** 同一天条目的稳定顺序：先按便签创建时间升序（先记的在前），同一便签内按 order 升序 */
function compareDatedItems(a: DatedPlanItem, b: DatedPlanItem): number {
  const na = new Date(a.note.createdAt).getTime()
  const nb = new Date(b.note.createdAt).getTime()
  if (na !== nb) return na - nb
  return (a.item.order ?? 0) - (b.item.order ?? 0)
}

/** 汇总某一天的通用计划条目（跨便签；不含雅思学习计划、回收站、已删除） */
export function collectPlanItemsOnDate(notes: Note[], date: string): DatedPlanItem[] {
  const out: DatedPlanItem[] = []
  for (const note of notes) {
    if (note.kind !== 'plan' || note.deletedAt || isIeltsPlanNote(note)) continue
    for (const item of note.planItems ?? []) {
      if (!planItemCoversDate(note, item, date)) continue
      // 已完成的区间条目只在开始日出现：避免同一件事在后续每一天重复占位
      if (item.done && date > planItemDate(note, item)) continue
      out.push({ note, item })
    }
  }
  return out.sort(compareDatedItems)
}

/** 逾期未完成条目：区间结束日早于 today（单日条目即 planDate 早于 today） */
export function collectOverduePlanItems(notes: Note[], today: string): DatedPlanItem[] {
  const out: DatedPlanItem[] = []
  for (const note of notes) {
    if (note.kind !== 'plan' || note.deletedAt || isIeltsPlanNote(note)) continue
    for (const item of note.planItems ?? []) {
      if (!item.done && planItemEnd(note, item) < today) out.push({ note, item })
    }
  }
  return out.sort(compareDatedItems)
}

/** 按日期分组（升序），供生成后预览/跳转使用；空数组返回空 Map */
export function groupPlanItemsByDate(items: PlanItem[], note: Pick<Note, 'createdAt'>): Map<string, PlanItem[]> {
  const map = new Map<string, PlanItem[]>()
  for (const item of [...items].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
    const key = item.planDate ?? dateKey(new Date(note.createdAt))
    const arr = map.get(key)
    if (arr) arr.push(item)
    else map.set(key, [item])
  }
  return new Map([...map.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)))
}

/* ---------------- AI 输出归一化 ---------------- */

/**
 * 归一化子计划：丢掉空文本、补齐 id、限制条数。
 * 返回 undefined 表示这条计划没有步骤（避免存空数组）。
 */
export function normalizePlanSteps(steps: unknown, limit = PLAN_STEPS_MAX): PlanStep[] | undefined {
  if (!Array.isArray(steps)) return undefined
  const out: PlanStep[] = []
  for (const raw of steps) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as { id?: unknown; text?: unknown; done?: unknown }
    const text = typeof rec.text === 'string' ? rec.text.trim() : ''
    if (!text) continue
    const id = typeof rec.id === 'string' && rec.id.trim() ? rec.id.trim() : `ps-${out.length + 1}`
    out.push({ id, text, done: rec.done === true })
    if (out.length >= limit) break
  }
  return out.length ? out : undefined
}

/**
 * 归一化条目的归属日期与区间：
 * - 开始日早于今天 → clamp 到今天（「昨天忘了做」这类表达统一归今天）
 * - 结束日早于/等于开始日 → 丢弃（当单日）
 * - 区间跨度超过 PLAN_RANGE_MAX_DAYS → 丢弃结束日，把绝对截止日追加进 text
 * 返回新对象（不改入参）。
 */
export function normalizePlanItemDates(item: PlanItem, todayKey: string): PlanItem {
  const start0 = normalizePlanDate(item.planDate) ?? todayKey
  const start = start0 < todayKey ? todayKey : start0
  const end0 = normalizePlanDate(item.planDateEnd)
  if (!end0 || end0 <= start) return { ...item, planDate: start, planDateEnd: undefined }
  if (diffDaysByKey(end0, start) > PLAN_RANGE_MAX_DAYS - 1) {
    const deadline = format(parseDateKey(end0), 'M月d日')
    const marker = `（${deadline}前）`
    const text = item.text.includes(marker) ? item.text : `${item.text}${marker}`
    return { ...item, text, planDate: start, planDateEnd: undefined }
  }
  return { ...item, planDate: start, planDateEnd: end0 }
}

const PLAN_JSON_BLOCK_RE = /```(?:plan-)?json\s*\n([\s\S]*?)```/

/**
 * 从 AI 输出的 Markdown 中解析计划 JSON 数据块。
 * - 优先查找 ```plan-json（兼容 ```json）代码块
 * - 若找不到，回退到 Markdown checkbox 解析（- [ ] text）
 * @param todayKey 传入时顺便按「不早于今天」归一化日期、校验区间与步骤条数
 * @returns { planItems, contentMarkdown } — contentMarkdown 为去除 JSON 块后的正文，
 *   清单由 planItems 程序化重建（保证正文、卡片、子步骤一致）
 */
export function parsePlanOutput(
  markdown: string,
  todayKey?: string,
): { planItems: PlanItem[]; contentMarkdown: string } {
  const match = markdown.match(PLAN_JSON_BLOCK_RE)

  if (match) {
    try {
      const items: PlanItem[] = JSON.parse(match[1].trim())
      // 验证必填字段
      if (Array.isArray(items) && items.every((i) => typeof i.id === 'string' && typeof i.text === 'string')) {
        const normalized = items.map((i) => {
          const withSteps: PlanItem = { ...i, steps: normalizePlanSteps((i as { steps?: unknown }).steps) }
          return todayKey ? normalizePlanItemDates(withSteps, todayKey) : withSteps
        })
        const clean = markdown.replace(PLAN_JSON_BLOCK_RE, '').trim()
        return { planItems: normalized, contentMarkdown: rebuildPlanMarkdown(clean, normalized) }
      }
    } catch {
      // JSON 解析失败 → 回退
    }
  }

  // 回退：从 Markdown checkbox 解析
  const items: PlanItem[] = []
  let idx = 0
  for (const line of markdown.split('\n')) {
    const m = line.match(/^\s*[-*]\s+\[([ xX])\]\s+(.+)$/)
    if (m) {
      const text = m[2].trim()
      if (text) {
        items.push({ id: `pi-fallback-${idx}`, text, done: m[1] !== ' ', order: idx, priority: 'medium' as const, note: '' })
        idx++
      }
    }
  }

  return { planItems: items, contentMarkdown: markdown }
}

/** 从流式输出中隐藏 JSON 数据块（从代码块起始处截断，用于流式预览） */
export function stripPlanJsonFromStream(full: string): string {
  return full.replace(/```[a-z-]*json[\s\S]*$/m, '')
}
