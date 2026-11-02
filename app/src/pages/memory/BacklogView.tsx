/**
 * 待确认收件箱：左侧日期队列 + 右侧单日明细。
 * 按天批量确认 / 丢弃；逐块编辑仍在时间线完成。
 */
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { Archive, ArrowRight, ArrowUpRight, CheckCheck, Clock3, Inbox, Loader2, Trash2 } from 'lucide-react'
import ConfirmDialog from '@/pages/reports/ConfirmDialog'
import { addDaysToKey } from '@/lib/date'
import { MOTION_EASE } from '@/lib/motion'
import { confirmDayWithReport } from '@/lib/memory/dayReport'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { autoDayLabel, todayKey } from '@/pages/reports/reportUtils'
import type { DayReview, EventBlock } from '@/types/memory'
import {
  CategoryChip,
  DayReviewBadge,
  DistributionBar,
  MemoryButton,
  MemoryEmptyState,
  MemorySkeleton,
  fmtClock,
  fmtDuration,
} from './shared'
import { dayReviewOf, groupBlocksByDay, memoryState, useMemory, type DayGroup } from './store'

interface BacklogViewProps {
  onOpenTimeline: (day?: string) => void
  onOpenBlock: (blockId: string) => void
}

function PendingBlockRow({ block, onOpen }: { block: EventBlock; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="group flex w-full items-center gap-4 border-b border-line px-5 py-3.5 text-left transition-colors last:border-0 hover:bg-subtle/60"
      title="在时间线中查看并处理"
    >
      <span className="w-[92px] shrink-0 font-mono text-xs text-ink-500 tnum">{fmtClock(block.startAt)}–{fmtClock(block.endAt)}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-body font-medium text-ink-900 group-hover:text-brand-700">{block.title}</span>
        <span className="mt-1 block truncate text-xs text-ink-400">{block.summary || block.tags.join(' · ') || '暂无摘要'}</span>
      </span>
      <CategoryChip category={block.category} />
      <ArrowUpRight size={14} className="shrink-0 text-ink-300 transition-[color,transform] group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-brand-500" />
    </button>
  )
}

export default function BacklogView({ onOpenTimeline, onOpenBlock }: BacklogViewProps) {
  const navigate = useNavigate()
  const reduceMotion = useReducedMotion()
  const blocks = useMemory((state) => state.blocks)
  const days = useMemory((state) => state.days)
  const settings = useMemory((state) => state.settings)
  const initialized = useMemory((state) => state.initialized)
  const syncing = useMemory((state) => state.syncing)
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [busyDay, setBusyDay] = useState<string | null>(null)
  const [bulk, setBulk] = useState(false)
  const [bulkProgress, setBulkProgress] = useState<{ done: number; total: number } | null>(null)
  const [discardTarget, setDiscardTarget] = useState<string | null>(null)

  const groups = useMemo(() => groupBlocksByDay(blocks), [blocks])
  const pending = useMemo(() => groups.filter((group) => group.pending > 0), [groups])
  const pendingBlocks = useMemo(() => pending.reduce((total, group) => total + group.pending, 0), [pending])
  const activeGroup = pending.find((group) => group.day === selectedDay) ?? pending[0] ?? null
  const activePendingBlocks = useMemo(
    () => activeGroup?.blocks.filter((block) => block.review === 'unreviewed' || block.review === 'edited') ?? [],
    [activeGroup],
  )

  const buckets = useMemo(() => {
    const today = todayKey()
    const yesterday = addDaysToKey(today, -1)
    return [
      {
        key: 'today',
        label: '今天',
        hint: '进行中的一天',
        groups: pending.filter((group) => group.day === today),
      },
      {
        key: 'yesterday',
        label: '昨天',
        hint: '建议尽快确认',
        groups: pending.filter((group) => group.day === yesterday),
      },
      {
        key: 'earlier',
        label: '更早',
        hint: `超过 ${settings.autoConfirmAfterDays} 天会自动降级`,
        groups: pending.filter((group) => group.day !== today && group.day !== yesterday),
      },
    ].filter((bucket) => bucket.groups.length > 0)
  }, [pending, settings.autoConfirmAfterDays])

  async function approveDay(day: string) {
    setBusyDay(day)
    try {
      await confirmDayWithReport(day, 'bulk')
      notify.success('已全收当日记忆，日报草稿已刷新')
    } catch {
      notify.error('确认失败，请重试')
    } finally {
      setBusyDay(null)
    }
  }

  async function approveAll() {
    if (pendingBlocks === 0) return
    setBulk(true)
    setBulkProgress({ done: 0, total: pending.length })
    let doneDays = 0
    let doneBlocks = 0
    try {
      for (const group of pending) {
        await confirmDayWithReport(group.day, 'bulk')
        doneDays += 1
        doneBlocks += group.pending
        setBulkProgress({ done: doneDays, total: pending.length })
      }
      notify.success(`已全收 ${doneDays} 天 · ${doneBlocks} 块记忆`)
    } catch {
      notify.error(doneDays > 0 ? `已收 ${doneDays} 天，剩余积压未确认` : '确认失败，请重试')
    } finally {
      setBulk(false)
      setBulkProgress(null)
    }
  }

  async function discardDay(day: string) {
    setDiscardTarget(null)
    try {
      await memoryState().discardDay(day)
      notify.success('已丢弃当日记忆')
    } catch {
      notify.error('丢弃失败，请重试')
    }
  }

  if (!initialized) return <MemorySkeleton days={2} />

  if (settings.enabled === false && Object.keys(blocks).length === 0) {
    return (
      <MemoryEmptyState
        icon={Inbox}
        title="记忆功能未开启"
        description="开启自动记录后，每一天的屏幕活动会被整理成可确认的事件块；确认后的记忆才会进入日报、检索与画像。"
        action={<MemoryButton variant="primary" onClick={() => navigate('/settings#capture')}>去设置开启</MemoryButton>}
      />
    )
  }

  if (pendingBlocks === 0) {
    return (
      <MemoryEmptyState
        icon={CheckCheck}
        title="全部确认完毕"
        description="没有跨天积压的事件块。已确认的记忆会进入日报、检索与画像，随时可以在时间线回看。"
        action={<MemoryButton onClick={() => onOpenTimeline(todayKey())}>查看今日时间线<ArrowRight size={14} /></MemoryButton>}
      />
    )
  }

  const oldestDays = Math.max(0, Math.round((new Date(`${todayKey()}T00:00:00`).getTime() - new Date(`${pending[pending.length - 1].day}T00:00:00`).getTime()) / 86_400_000))

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="mb-1 text-xs font-medium tracking-[0.12em] text-amber">REVIEW INBOX</p>
          <h2 className="text-4xl font-semibold leading-8 tracking-[-0.025em] text-ink-900">待确认</h2>
          <p className="mt-2 text-body text-ink-500">按天集中判断待审记忆，处理结果会同步刷新日报草稿。</p>
        </div>
        <div className="flex items-center gap-2">
          <MemoryButton onClick={() => onOpenTimeline(todayKey())}>今日时间线</MemoryButton>
          <MemoryButton variant="primary" onClick={() => void approveAll()} disabled={bulk} className="min-w-[128px]">
            {bulk ? <Loader2 size={14} className="animate-spin" /> : <CheckCheck size={14} />}
            {bulk && bulkProgress ? `全收中 ${bulkProgress.done}/${bulkProgress.total} 天` : `全收 ${pendingBlocks} 块`}
          </MemoryButton>
        </div>
      </header>

      <section className="overflow-hidden rounded-xl border border-line bg-surface shadow-card" aria-label="待确认概览">
        <div className="grid grid-cols-3 divide-x divide-line text-center sm:text-left">
          <Overview label="涉及天数" value={`${pending.length} 天`} />
          <Overview label="待审事件" value={`${pendingBlocks} 块`} />
          <Overview label="最久未确认" value={oldestDays === 0 ? '今天' : `${oldestDays} 天前`} icon={<Clock3 size={13} />} />
        </div>
        <div
          className={cn('h-[3px] overflow-hidden bg-amber-soft transition-opacity duration-150', bulkProgress ? 'opacity-100' : 'opacity-0')}
          role={bulkProgress ? 'progressbar' : undefined}
          aria-hidden={!bulkProgress}
          aria-label={bulkProgress ? '批量确认进度' : undefined}
          aria-valuemin={0}
          aria-valuemax={bulkProgress?.total ?? 0}
          aria-valuenow={bulkProgress?.done ?? 0}
        >
          <motion.div
            className="h-full origin-left bg-amber"
            initial={false}
            animate={{ scaleX: bulkProgress ? bulkProgress.done / Math.max(1, bulkProgress.total) : 0 }}
            transition={{ duration: reduceMotion ? 0 : 0.2, ease: MOTION_EASE }}
          />
        </div>
      </section>

      <div className="grid items-start gap-5 lg:grid-cols-[252px_minmax(0,1fr)]">
        <aside className="overflow-hidden rounded-xl border border-line bg-surface shadow-card lg:sticky lg:top-[64px]" aria-label="待确认日期队列">
          <div className="border-b border-line px-4 py-3">
            <h3 className="text-md font-semibold text-ink-900">日期队列</h3>
            <p className="mt-0.5 text-xs text-ink-400">{syncing ? '正在同步最新记录…' : '选择一天处理'}</p>
          </div>
          <div className="max-h-[60vh] overflow-y-auto p-2">
            {buckets.map((bucket) => (
              <section key={bucket.key} className="mb-3 last:mb-0" aria-label={bucket.label}>
                <div className="mb-1 flex items-center gap-1.5 px-2 text-xs text-ink-400">
                  <Archive size={11} /><span className="font-medium text-ink-500">{bucket.label}</span><span>{bucket.hint}</span>
                </div>
                <div className="flex gap-1 overflow-x-auto lg:flex-col lg:overflow-visible">
                  {bucket.groups.map((group) => {
                    const active = activeGroup?.day === group.day
                    return (
                      <button
                        key={group.day}
                        type="button"
                        onClick={() => setSelectedDay(group.day)}
                        aria-pressed={active}
                        className={cn(
                          'relative min-w-[128px] rounded-md px-3 py-2.5 text-left transition-colors lg:min-w-0',
                          active ? 'bg-brand-50 text-brand-700' : 'text-ink-500 hover:bg-subtle hover:text-ink-900',
                        )}
                      >
                        {active && <motion.span layoutId="backlog-active-day" className="absolute inset-y-2 left-0 w-[3px] rounded-full bg-brand-500" transition={reduceMotion ? { duration: 0 } : { duration: 0.2, ease: MOTION_EASE }} />}
                        <span className="block pl-1 text-body font-semibold">{autoDayLabel(group.day)}</span>
                        <span className="mt-1 block pl-1 text-xs tnum">{group.pending} 块待审 · {fmtDuration(group.minutes)}</span>
                      </button>
                    )
                  })}
                </div>
              </section>
            ))}
          </div>
        </aside>

        {activeGroup && (
          <DayDetail
            key={activeGroup.day}
            group={activeGroup}
            pendingBlocks={activePendingBlocks}
            review={dayReviewOf(days, activeGroup.day)}
            busy={busyDay === activeGroup.day || bulk}
            onOpen={() => onOpenTimeline(activeGroup.day)}
            onOpenBlock={onOpenBlock}
            onApprove={() => void approveDay(activeGroup.day)}
            onDiscard={() => setDiscardTarget(activeGroup.day)}
          />
        )}
      </div>

      <ConfirmDialog
        open={discardTarget !== null}
        title="丢弃当日记忆？"
        description={discardTarget ? `${autoDayLabel(discardTarget)}的事件块、日记忆与画像增量都会被清除，不进日报与检索，且无法恢复。` : ''}
        confirmLabel="丢弃"
        danger
        onConfirm={() => { if (discardTarget) void discardDay(discardTarget) }}
        onCancel={() => setDiscardTarget(null)}
      />
    </div>
  )
}

function Overview({ label, value, icon }: { label: string; value: string; icon?: React.ReactNode }) {
  return (
    <div className="px-4 py-4 sm:px-5">
      <div className="text-xs text-ink-400">{label}</div>
      <div className="mt-1 flex items-center justify-center gap-1.5 text-lg font-semibold text-ink-900 tnum sm:justify-start">{icon}{value}</div>
    </div>
  )
}

function DayDetail({
  group,
  pendingBlocks,
  review,
  busy,
  onOpen,
  onOpenBlock,
  onApprove,
  onDiscard,
}: {
  group: DayGroup
  pendingBlocks: EventBlock[]
  review: DayReview | undefined
  busy: boolean
  onOpen: () => void
  onOpenBlock: (blockId: string) => void
  onApprove: () => void
  onDiscard: () => void
}) {
  return (
    <motion.section
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      className="overflow-hidden rounded-xl border border-line bg-surface shadow-card"
      aria-labelledby={`backlog-detail-${group.day}`}
    >
      <header className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-4">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={`backlog-detail-${group.day}`} className="text-2xl font-semibold leading-7 text-ink-900">{autoDayLabel(group.day)}</h3>
            {review && <DayReviewBadge review={review} />}
          </div>
          <p className="mt-1 text-xs text-ink-400 tnum">{pendingBlocks.length} 块待审 · {fmtDuration(group.minutes)} · {group.distribution.length} 类活动</p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <MemoryButton size="sm" variant="ghost" onClick={onOpen}>查看时间线<ArrowRight size={13} /></MemoryButton>
          <MemoryButton size="sm" variant="primary" disabled={busy} onClick={onApprove} className="min-w-[88px]">
            {busy && <Loader2 size={13} className="animate-spin" />}{busy ? '收纳中…' : '确认当日'}
          </MemoryButton>
          <MemoryButton size="sm" variant="ghost" disabled={busy} onClick={onDiscard} title="丢弃当日记忆" aria-label={`丢弃 ${autoDayLabel(group.day)} 记忆`} className="size-8 px-0 text-ink-400 hover:bg-red-soft hover:text-red">
            <Trash2 size={14} />
          </MemoryButton>
        </div>
      </header>

      <div className="max-h-[62vh] overflow-y-auto">
        <AnimatePresence initial={false}>
          {pendingBlocks.map((block) => <PendingBlockRow key={block.id} block={block} onOpen={() => onOpenBlock(block.id)} />)}
        </AnimatePresence>
      </div>

      {group.distribution.length > 0 && (
        <footer className="border-t border-line px-5 py-4">
          <div className="mb-2 flex items-center justify-between text-xs text-ink-400"><span>分类投入分布</span><span>{group.distribution.length} 类</span></div>
          <DistributionBar items={group.distribution} />
        </footer>
      )}
    </motion.section>
  )
}
