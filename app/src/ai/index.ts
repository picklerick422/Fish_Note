/**
 * AI 入口：根据设置返回当前 Provider。
 * 页面层用法：
 *   import { getAIProvider } from '@/ai'
 *   const ai = getAIProvider()
 *   const md = await ai.structure(text, { onToken: (_, full) => setPreview(full) })
 */
import type { PlanItem } from '@/types'
import type { AIProvider } from './provider'
import { mockEngine } from './mockEngine'
import { openaiProvider } from './openaiProvider'
import { selectAIReady, useSettingsStore } from '@/store/useSettingsStore'

export function getAIProvider(): AIProvider {
  const { ai } = useSettingsStore.getState()
  if (ai.provider === 'openai' && ai.apiKey.trim()) return openaiProvider
  return mockEngine
}

/** AI 功能当前是否可用（用于按钮降级） */
export function isAIReady(): boolean {
  return selectAIReady(useSettingsStore.getState())
}

export type { AIProvider } from './provider'
export type {
  AIChatMessage,
  StreamOptions,
  StructureOptions,
  GenerateReportInput,
  AskOptions,
  AskResult,
} from './provider'
export type {
  CorrectWritingInput,
  CorrectWritingResult,
  GenerateVocabInput,
  GenerateStudyPlanInput,
} from '@/types'
export { isAbortError } from './provider'
export { retrieveNotes } from './mockEngine'

/**
 * 从 AI 输出的 Markdown 中解析计划 JSON 数据块。
 * - 优先查找 \`\`\`plan-json ... \`\`\` 代码块
 * - 若找不到，回退到 Markdown checkbox 解析（- [ ] text）
 * @returns { planItems, contentMarkdown } — contentMarkdown 为去除 JSON 块后的纯文本
 */
export function parsePlanOutput(markdown: string): { planItems: PlanItem[]; contentMarkdown: string } {
  // 尝试匹配 ```plan-json ... ``` 代码块
  const jsonBlockRe = /```plan-json\s*\n([\s\S]*?)```/
  const match = markdown.match(jsonBlockRe)

  if (match) {
    try {
      const items: PlanItem[] = JSON.parse(match[1].trim())
      // 验证必填字段
      if (Array.isArray(items) && items.every((i) => typeof i.id === 'string' && typeof i.text === 'string')) {
        const clean = markdown.replace(jsonBlockRe, '').trim()
        return { planItems: items, contentMarkdown: clean }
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
