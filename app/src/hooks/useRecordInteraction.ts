import { useCallback } from 'react'
import { runWithInteractionLog } from '@/lib/aiLog'
import type { InteractionCategory } from '@/types'

/**
 * 统一 AI 交互记录 Hook。
 * 用法：const { record } = useRecordInteraction()
 *       const output = await record('daily_report', input, aiPromise)
 *
 * 内部走 lib/aiLog.runWithInteractionLog：成功/失败都会写入「AI 交互记录」，
 * 并带上 provider、模型、耗时；用户主动取消（AbortError）不记录。
 */
export function useRecordInteraction() {
  const record = useCallback(
    async <T,>(
      category: InteractionCategory,
      input: string,
      outputPromise: Promise<T>,
      metadata?: Record<string, unknown>,
    ): Promise<T> => runWithInteractionLog(category, input, () => outputPromise, { metadata }),
    [],
  )

  return { record }
}
