import { useCallback } from 'react'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import type { InteractionCategory } from '@/types'

/**
 * 统一 AI 交互记录 Hook。
 * 用法：const { record } = useRecordInteraction()
 *       const output = await record('daily_report', input, aiPromise)
 */
export function useRecordInteraction() {
  const addRecord = useInteractionHistoryStore((s) => s.addRecord)

  const record = useCallback(
    async <T extends string | object>(
      category: InteractionCategory,
      input: string,
      outputPromise: Promise<T>,
      metadata?: Record<string, unknown>,
    ): Promise<T> => {
      const output = await outputPromise
      const outputStr = typeof output === 'string' ? output : JSON.stringify(output)
      addRecord({ category, input, output: outputStr, metadata })
      return output
    },
    [addRecord],
  )

  return { record }
}
