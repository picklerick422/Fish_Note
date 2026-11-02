/**
 * 项目线总结：本地模板 + Markdown 渲染。
 *
 * AI 可用时走 `requestProjectSummary`（ai.ts）；AI 不可用、超时或输出不合法时用这里兜底。
 * 口径与记忆层其它回退一致：只列材料里的事实（标题 + 摘要 + 产出），
 * 不编造下一步与问题，也不写形容词。
 */
import type { EventBlock, ProjectThread } from '@/types/memory'
import type { ProjectSummaryDraft } from './ai'

/** 本地兜底：最近 3 块证据当「进展」，产出名当「下一步」 */
export function buildLocalProjectSummary(blocks: EventBlock[]): ProjectSummaryDraft {
  const sorted = [...blocks].sort((a, b) => b.startAt.localeCompare(a.startAt))
  const progress = sorted.slice(0, 3).map((b) => {
    const summary = b.summary.trim()
    return `${b.dateKey} ${b.title}${summary ? `：${summary}` : ''}`
  })
  const outputs = [...new Set(sorted.flatMap((b) => b.outputs.map((o) => o.name)))].slice(0, 4)
  return {
    progress,
    nextActions: outputs.length > 0 ? [`继续推进：${outputs.join('、')}`] : [],
    questions: [],
  }
}

const STATUS_TEXT: Record<ProjectThread['status'], string> = {
  active: '进行中',
  paused: '暂停',
  done: '已完成',
}

/** 渲染成 Markdown（存为便签 / 周报都用这一份） */
export function formatProjectSummary(thread: ProjectThread, draft: ProjectSummaryDraft): string {
  const lines = [
    `## ${thread.name} · 项目总结`,
    '',
    `- 状态：${STATUS_TEXT[thread.status]}`,
    `- 范围：${thread.firstSeen} — ${thread.lastSeen}（${thread.evidenceBlockIds.length} 条事件）`,
  ]
  if (draft.progress.length > 0) {
    lines.push('', '### 本周进展', ...draft.progress.map((item) => `- ${item}`))
  }
  if (draft.nextActions.length > 0) {
    lines.push('', '### 下一步', ...draft.nextActions.map((item) => `- ${item}`))
  }
  if (draft.questions.length > 0) {
    lines.push('', '### 待拍板', ...draft.questions.map((item) => `- ${item}`))
  }
  return lines.join('\n')
}

/** 纯文本（复制到剪贴板用，不带 Markdown 标记） */
export function summaryPlainText(draft: ProjectSummaryDraft): string {
  const parts: string[] = []
  if (draft.progress.length > 0) parts.push(['进展', ...draft.progress.map((x) => `· ${x}`)].join('\n'))
  if (draft.nextActions.length > 0) parts.push(['下一步', ...draft.nextActions.map((x) => `· ${x}`)].join('\n'))
  if (draft.questions.length > 0) parts.push(['待拍板', ...draft.questions.map((x) => `· ${x}`)].join('\n'))
  return parts.join('\n\n')
}
