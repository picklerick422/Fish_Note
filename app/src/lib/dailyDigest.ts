/**
 * 从日报 Markdown 中解析「完成事项 / 问题记录 / 明日计划」三栏摘要。
 * 依赖统一的章节标题约定（mockEngine 与种子数据均遵循该格式）。
 */
import { format } from 'date-fns'
import type { DailyDigest, Note } from '@/types'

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

/** 今日日报便签（kind=daily 且今天创建、未删除） */
export function isTodayDaily(note: Note): boolean {
  return (
    note.kind === 'daily' &&
    !note.deletedAt &&
    format(new Date(note.createdAt), 'yyyy-MM-dd') === format(new Date(), 'yyyy-MM-dd')
  )
}

/** 今日计划便签（kind=plan 且今天创建、未删除） */
export function isTodayPlan(note: Note): boolean {
  return (
    note.kind === 'plan' &&
    !note.deletedAt &&
    format(new Date(note.createdAt), 'yyyy-MM-dd') === format(new Date(), 'yyyy-MM-dd')
  )
}

/** 判断是否属于今日摘要数据源（日报 + 计划） */
export function isTodayDigestSource(note: Note): boolean {
  return isTodayDaily(note) || isTodayPlan(note)
}

/** 合并多篇日报的摘要（去重）。同时从今日 plan Note 的 planItems 中提取计划项。 */
export function mergeDigests(notes: Note[]): DailyDigest {
  const merged: DailyDigest = { done: [], issues: [], plans: [] }
  for (const note of notes) {
    // 从日报 Markdown 解析
    const d = parseDailyDigest(note.contentMarkdown)
    for (const key of ['done', 'issues', 'plans'] as const) {
      for (const item of d[key]) {
        if (!merged[key].includes(item)) merged[key].push(item)
      }
    }
    // 从 plan Note 的 planItems 中提取未完成计划
    if (note.kind === 'plan' && note.planItems) {
      for (const pi of note.planItems) {
        if (!pi.done && !merged.plans.includes(pi.text)) {
          merged.plans.push(pi.text)
        }
      }
    }
  }
  return merged
}
