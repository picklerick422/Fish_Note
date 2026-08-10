/**
 * 计划清单共享逻辑：PlanItem ↔ Markdown。
 * ai 层（解析 AI 输出）、store 层（卡片操作后同步正文）、UI 层（优先级徽章）共用，
 * 独立成模块避免 ai ↔ store 循环依赖。
 */
import type { PlanItem, PlanPriority, StudyPlanGroup } from '@/types'

/** Markdown 清单中的优先级标记（与 mock 引擎输出格式一致） */
export const PLAN_PRIORITY_LABEL: Record<PlanPriority, string> = {
  high: '🔴 高优',
  medium: '🟡 中优',
  low: '🟢 低优',
}

/** 卡片/气泡 UI 的优先级徽章配置（颜色为 CSS 变量） */
export const PLAN_PRIORITY_UI: Record<PlanPriority, { label: string; color: string; bg: string; dot: string }> = {
  high: { label: '高优', color: 'var(--red)', bg: 'var(--red-soft)', dot: 'var(--red)' },
  medium: { label: '中优', color: 'var(--amber)', bg: 'var(--amber-soft)', dot: 'var(--amber)' },
  low: { label: '低优', color: 'var(--ink-500)', bg: 'var(--bg-subtle)', dot: 'var(--ink-300)' },
}

/** 从 planItems 生成 Markdown checkbox 清单（按 order 排序） */
export function planItemsToMarkdown(items: PlanItem[]): string {
  return [...items]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
    .map((pi) => `- [${pi.done ? 'x' : ' '}] ${pi.text} ${PLAN_PRIORITY_LABEL[pi.priority]}`)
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

const PLAN_JSON_BLOCK_RE = /```(?:plan-)?json\s*\n([\s\S]*?)```/

/**
 * 从 AI 输出的 Markdown 中解析计划 JSON 数据块。
 * - 优先查找 ```plan-json（兼容 ```json）代码块
 * - 若找不到，回退到 Markdown checkbox 解析（- [ ] text）
 * @returns { planItems, contentMarkdown } — contentMarkdown 为去除 JSON 块后的纯文本；
 *   若模型未输出 Markdown 清单，则用 planItems 程序化生成清单拼在摘要后，保证预览/正文与卡片一致
 */
export function parsePlanOutput(markdown: string): { planItems: PlanItem[]; contentMarkdown: string } {
  // 尝试匹配 ```plan-json ... ``` 代码块
  const match = markdown.match(PLAN_JSON_BLOCK_RE)

  if (match) {
    try {
      const items: PlanItem[] = JSON.parse(match[1].trim())
      // 验证必填字段
      if (Array.isArray(items) && items.every((i) => typeof i.id === 'string' && typeof i.text === 'string')) {
        const clean = markdown.replace(PLAN_JSON_BLOCK_RE, '').trim()
        // 模型输出里已有 Markdown 清单则直接用；否则用 planItems 程序化生成（防「清单丢失」）
        const hasList = /^\s*[-*]\s+\[[ xX]\]\s+/m.test(clean)
        return { planItems: items, contentMarkdown: hasList ? clean : rebuildPlanMarkdown(clean, items) }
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
