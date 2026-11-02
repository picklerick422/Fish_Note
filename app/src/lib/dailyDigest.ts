/**
 * 按日期解析首页「摘要」：完成事项 / 问题记录来自该日创建的日报便签；
 * 计划来自「该日绑定的未完成计划条目 + 前一日日报解析出的明日计划」。
 * 解析依赖统一的章节标题约定（mockEngine 与种子数据均遵循该格式）。
 */
import type { DailyDigest, Note } from '@/types'
import { addDaysToKey, dateKey } from '@/lib/date'
import { collectPlanItemsOnDate } from '@/lib/plan'

const SECTION_PATTERNS: Array<{ key: keyof DailyDigest; re: RegExp }> = [
  { key: 'done', re: /完成事项|今日完成|已完成|本周完成|本月完成/ },
  { key: 'issues', re: /问题记录|问题与风险|阻塞|遇到的坑/ },
  { key: 'plans', re: /明日计划|下周计划|待办|计划/ },
]

export function parseDailyDigest(markdown: string): DailyDigest {
  const digest: DailyDigest = { done: [], issues: [], plans: [] }
  let current: keyof DailyDigest | null = null
  for (const rawLine of markdown.split('\n')) {
    const line = rawLine.trim()
    const heading = line.match(/^#{1,4}\s*(.+)$/)
    if (heading) {
      current = null
      for (const s of SECTION_PATTERNS) {
        if (s.re.test(heading[1])) {
          current = s.key
          break
        }
      }
      continue
    }
    const item = line.match(/^[-*]\s+(?:\[[ xX]\]\s*)?(.+)$/)
    if (item && current) {
      const text = item[1].trim()
      if (text && !/^(暂无|无)/.test(text)) digest[current].push(text)
    }
  }
  return digest
}

/** 指定日期创建的日报便签（kind=daily，未删除；按本地日期键比较 createdAt） */
export function dailyNotesOnDate(notes: Note[], date: string): Note[] {
  return notes.filter((n) => n.kind === 'daily' && !n.deletedAt && dateKey(new Date(n.createdAt)) === date)
}

/** 去重追加（保持先后顺序） */
function pushUnique(target: string[], items: string[]): void {
  for (const item of items) {
    if (item && !target.includes(item)) target.push(item)
  }
}

/**
 * 某一天的摘要。
 * - 完成事项 / 问题记录 ← 该日创建的日报便签
 * - 计划 ← 该日未完成的计划条目（planDate = 该日）+ 前一日日报里写下的「明日计划」
 *   后者才是「为这一天做的计划」：晚上写的明日计划归到第二天，而不是留在当天。
 */
export function buildDigestForDate(notes: Note[], date: string): DailyDigest {
  const digest: DailyDigest = { done: [], issues: [], plans: [] }

  for (const note of dailyNotesOnDate(notes, date)) {
    const d = parseDailyDigest(note.contentMarkdown)
    pushUnique(digest.done, d.done)
    pushUnique(digest.issues, d.issues)
  }

  // 该日的计划条目：摘要里只列「还要做什么」，已完成的不占位
  pushUnique(
    digest.plans,
    collectPlanItemsOnDate(notes, date)
      .filter(({ item }) => !item.done)
      .map(({ item }) => item.text),
  )

  // 前一日日报里的「明日计划」= 为这一天准备的任务
  for (const note of dailyNotesOnDate(notes, addDaysToKey(date, -1))) {
    pushUnique(digest.plans, parseDailyDigest(note.contentMarkdown).plans)
  }

  return digest
}
