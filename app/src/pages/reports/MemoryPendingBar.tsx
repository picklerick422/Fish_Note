/**
 * 日报页顶部「今日记忆待确认」条（spec §8.4 / 任务 C）。
 *
 * 三种态：
 * - 有未审块：提示日报当前是草稿，提供「一键全收」与「进入时间线」；
 * - 已确认未定稿：提供「确认并定稿」（确认记忆 + 生成当日评语，一步到位）；
 * - 已定稿：收敛为一行状态，不打扰。
 *
 * 记忆未启用 / 今天没有事件块时整条不渲染（日报回退旧截图管线）。
 */
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { CheckCheck, ChevronRight, FileCheck2, Hourglass, RefreshCw } from 'lucide-react'
import { approveAllToday, dayBlocks, finalizeDayReport, isDayConfirmed, pendingBlocksOf } from '@/lib/memory/dayReport'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useReportsStore } from '@/store/useReportsStore'
import { MemoryButton } from '@/pages/memory/shared'
import { useMemory } from '@/pages/memory/store'
import { isAutoReport, todayKey } from './reportUtils'

interface MemoryPendingBarProps {
  /** 收录详情页内使用：只保留单行提示，按钮收窄 */
  compact?: boolean
}

export default function MemoryPendingBar({ compact = false }: MemoryPendingBarProps) {
  const navigate = useNavigate()
  const enabled = useMemory((s) => s.settings.enabled)
  const pendingFromStore = useMemory((s) => s.pendingCount)
  const reports = useReportsStore((s) => s.reports)
  const [busy, setBusy] = useState<'approve' | 'finalize' | null>(null)

  const today = todayKey()
  const report = useMemo(
    () => reports.find((r) => isAutoReport(r) && r.dateRange.start === today && r.dateRange.end === today),
    [reports, today],
  )
  const pending = pendingFromStore || pendingBlocksOf(today)
  const blocksToday = dayBlocks(today).length
  const confirmed = isDayConfirmed(today)
  const isFinal = report?.status === 'final'

  if (!enabled) return null
  if (blocksToday === 0 && !report) return null
  if (compact && isFinal) return null
  if (compact && pending === 0 && confirmed && !report) return null

  async function approveAll() {
    setBusy('approve')
    try {
      const result = await approveAllToday(today)
      if (result.approved === 0 && !result.reportId) notify.info('今天还没有可确认的事件块')
      else notify.success(`已全收今日 ${result.approved} 块记忆`)
    } catch {
      notify.error('一键全收失败，请重试')
    } finally {
      setBusy(null)
    }
  }

  async function finalize() {
    setBusy('finalize')
    try {
      const result = await finalizeDayReport(today, { confirm: true, useAI: true })
      if (result.pendingBlocks > 0) notify.info('还有待确认的事件块，请先确认记忆')
      else if (!result.reportId) notify.error('定稿失败，请稍后重试')
      else if (result.aiOk) notify.ai('日报已定稿，已生成当日评语')
      else notify.info('AI 不可用，已用本地评语定稿日报')
    } catch {
      notify.error('定稿失败，请稍后重试')
    } finally {
      setBusy(null)
    }
  }

  const tone = pending > 0 ? 'border-line bg-amber-soft' : 'border-line bg-surface shadow-card'
  const Icon = pending > 0 ? Hourglass : isFinal ? CheckCheck : FileCheck2
  const iconClass = pending > 0 ? 'text-amber' : 'text-ok'

  return (
    <div
      className={cn(
        'flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-4 py-2.5 text-body',
        tone,
        compact ? 'mb-4' : 'mb-5',
      )}
    >
      <span className="flex items-center gap-1.5 font-medium text-ink-900">
        <Icon size={15} className={iconClass} />
        {pending > 0 ? `今日记忆待确认 · ${pending} 块` : isFinal ? '今日日报已定稿' : '今日记忆已确认'}
      </span>
      <span className="min-w-0 text-sm text-ink-500">
        {pending > 0
          ? '日报当前是草稿；确认后正文改用已确认的概览、亮点与时间线分段。'
          : isFinal
            ? '正文由已确认的记忆生成，不再随采集刷新。'
            : '日报仍是草稿：定稿会写入已确认的 L2 概览与当日评语。'}
      </span>

      <div className="ml-auto flex flex-wrap items-center gap-2">
        {pending > 0 ? (
          <MemoryButton size="sm" variant="primary" disabled={busy !== null} onClick={() => void approveAll()}>
            {busy === 'approve' ? <RefreshCw size={13} className="animate-spin" /> : <CheckCheck size={14} />}
            {busy === 'approve' ? '收纳中…' : '一键全收'}
          </MemoryButton>
        ) : !isFinal ? (
          <MemoryButton size="sm" variant="primary" disabled={busy !== null} onClick={() => void finalize()}>
            {busy === 'finalize' ? <RefreshCw size={13} className="animate-spin" /> : <FileCheck2 size={14} />}
            {busy === 'finalize' ? '定稿中…' : '确认并定稿'}
          </MemoryButton>
        ) : null}
        <MemoryButton size="sm" variant="ghost" onClick={() => navigate(`/memory?date=${today}`)}>
          进入时间线
          <ChevronRight size={13} />
        </MemoryButton>
      </div>
    </div>
  )
}
