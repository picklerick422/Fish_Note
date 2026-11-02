/**
 * 长期画像：项目脉络列表 + 活跃节奏侧栏 + 可验证事实。
 * 所有画像变化仍需用户审阅；证据可跳回时间线对应事件块。
 */
import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Activity,
  ArrowRight,
  ArrowUpRight,
  Brain,
  Check,
  EyeOff,
  FolderGit2,
  Gauge,
  Loader2,
  Pin,
  Search,
  Sparkles,
  X,
  Zap,
} from 'lucide-react'
import SegmentedControl from '@/components/shared/SegmentedControl'
import FactsGraph from './FactsGraph'
import { dateKey } from '@/lib/date'
import { fmtMinutes } from '@/lib/dailySummary'
import { autoDayShort } from '@/pages/reports/reportUtils'
import { recomputeProfileSafe } from '@/lib/memory/dayReport'
import { applyThreadOverrides } from '@/lib/memory/threads'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import type { ProfileFact, ProjectThread } from '@/types/memory'
import { HourBars, MemoryButton, MemoryEmptyState, MemoryFold } from './shared'
import { findBlock, memoryState, useMemory } from './store'

const EMPTY_THREADS: ProjectThread[] = []

const THREAD_STATUS: Record<ProjectThread['status'], { label: string; className: string; dot: string }> = {
  active: { label: '进行中', className: 'bg-ok-soft text-ok', dot: 'bg-ok' },
  paused: { label: '暂停', className: 'bg-amber-soft text-amber', dot: 'bg-amber' },
  done: { label: '已完成', className: 'bg-subtle text-ink-500', dot: 'bg-ink-300' },
}

const FACT_KIND: Record<ProfileFact['kind'], { label: string; className: string }> = {
  thread: { label: '项目线索', className: 'bg-brand-50 text-brand-700' },
  rhythm: { label: '节奏', className: 'bg-blue-soft text-blue' },
  preference: { label: '偏好', className: 'bg-ai-50 text-ai-600' },
}

const FACTS_VIEW_OPTIONS: Array<{ value: 'list' | 'graph'; label: string }> = [
  { value: 'list', label: '列表' },
  { value: 'graph', label: '脑图' },
]

function dayKeyOf(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : dateKey(new Date(value))
}

function fmtPercent(ratio: number): string {
  return `${Math.round(ratio * 100)}%`
}

interface ProfileViewProps {
  onOpenBlock: (blockId: string) => void
  onOpenDay: (day: string) => void
  onOpenThread: (threadId: string) => void
}

export default function ProfileView({ onOpenBlock, onOpenDay, onOpenThread }: ProfileViewProps) {
  const navigate = useNavigate()
  const reduceMotion = useReducedMotion()
  const [factsView, setFactsView] = useState<'list' | 'graph'>('list')
  const profile = useMemory((state) => state.profile)
  const blocks = useMemory((state) => state.blocks)
  const days = useMemory((state) => state.days)
  const settings = useMemory((state) => state.settings)
  const syncing = useMemory((state) => state.syncing)
  const patchThreadOverride = useMemory((state) => state.patchThreadOverride)
  const [recomputing, setRecomputing] = useState(false)
  const [showHidden, setShowHidden] = useState(false)
  const [query, setQuery] = useState('')
  const [statusFilter, setStatusFilter] = useState<'all' | ProjectThread['status']>('all')

  const threadBundle = useMemo(
    () => (profile ? applyThreadOverrides(profile.threads, profile.threadOverrides, blocks) : null),
    [profile, blocks],
  )
  const threads = threadBundle?.visible ?? EMPTY_THREADS
  const hiddenThreads = threadBundle?.hidden ?? EMPTY_THREADS
  const facts = useMemo(() => (profile ? [...profile.facts].sort((a, b) => b.validFrom.localeCompare(a.validFrom)) : []), [profile])
  // 时间线上的事件块（最近优先）：脑图把这些块也画成节点
  const timelineBlockIds = useMemo(() => {
    const ordered: string[] = []
    for (const key of Object.keys(days).sort().reverse()) {
      for (const blockId of days[key].blockIds ?? []) ordered.push(blockId)
    }
    return ordered
  }, [days])
  const diff = profile?.pendingDiff

  const factsById = useMemo(() => {
    const map = new Map<string, ProfileFact>()
    for (const fact of profile?.facts ?? []) map.set(fact.id, fact)
    return map
  }, [profile])

  const hours = useMemo(() => {
    const base = Array.from({ length: 24 }, (_, hour) => ({ hour, minutes: 0 }))
    for (const item of profile?.rhythm.activeHours ?? []) {
      if (item.hour >= 0 && item.hour < 24) base[item.hour] = { hour: item.hour, minutes: item.minutes }
    }
    return base
  }, [profile])
  const peakHour = useMemo(
    () => hours.reduce((peak, item) => (item.minutes > peak.minutes ? item : peak), hours[0]),
    [hours],
  )

  const visibleThreads = useMemo(() => {
    const normalized = query.trim().toLowerCase()
    return threads
      .filter((thread) => statusFilter === 'all' || thread.status === statusFilter)
      .filter((thread) => !normalized || thread.name.toLowerCase().includes(normalized) || thread.aliases.some((alias) => alias.toLowerCase().includes(normalized)))
      .sort((a, b) => {
        const pinA = profile?.threadOverrides?.[a.id]?.pinned ? 1 : 0
        const pinB = profile?.threadOverrides?.[b.id]?.pinned ? 1 : 0
        return pinB - pinA || b.lastSeen.localeCompare(a.lastSeen)
      })
  }, [threads, statusFilter, query, profile?.threadOverrides])

  const recompute = async () => {
    setRecomputing(true)
    try {
      const ok = await recomputeProfileSafe()
      notify[ok ? 'success' : 'error'](ok ? '已重算画像' : '重算失败，请稍后重试')
    } finally {
      setRecomputing(false)
    }
  }

  const acceptFact = (fact: ProfileFact) => {
    memoryState().acceptProfileDiff([fact.id])
    notify.success('已接受该画像事实')
  }
  const rejectFact = (fact: ProfileFact) => {
    memoryState().rejectProfileDiff([fact.id])
    notify.success('已忽略该画像事实')
  }
  /** 确认旧事实失效（从画像中移除） */
  const acceptInvalidated = (id: string) => {
    memoryState().acceptProfileDiff([id])
    notify.success('已确认该画像事实失效')
  }
  /** 保留旧事实（拒绝本次失效建议） */
  const keepInvalidated = (id: string) => {
    memoryState().rejectProfileDiff([id])
    notify.success('已保留该画像事实')
  }
  /**
   * 全部处理必须同时覆盖 added 与 invalidated：
   * 只处理新增会让「将失效」条目永远留在待确认区，点「全部接受」看起来毫无变化。
   */
  const acceptAll = () => {
    if (!diff) return
    memoryState().acceptProfileDiff([...diff.added.map((fact) => fact.id), ...diff.invalidated])
    notify.success(`已接受 ${diff.added.length + diff.invalidated.length} 处画像变化`)
  }
  const rejectAll = () => {
    if (!diff) return
    memoryState().rejectProfileDiff([...diff.added.map((fact) => fact.id), ...diff.invalidated])
    notify.success('已忽略本周期全部画像变化')
  }

  if (!settings.enabled && !profile) {
    return (
      <MemoryEmptyState
        icon={Brain}
        title="画像需要自动记录"
        description="开启自动记录并确认几天的记忆后，这里会生长出项目线与工作节奏。"
        action={<MemoryButton variant="primary" onClick={() => navigate('/settings#capture')}>去开启自动记录</MemoryButton>}
      />
    )
  }

  if (!profile) {
    return (
      <MemoryEmptyState
        icon={Sparkles}
        title="画像还在养成中"
        description="至少需要 3 天已确认的记忆，才会生成项目线与节奏基线。"
        action={
          <>
            <MemoryButton variant="primary" disabled={recomputing} onClick={() => void recompute()}>
              {recomputing ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              {recomputing ? '重算中…' : '重算画像'}
            </MemoryButton>
            <MemoryButton onClick={() => void memoryState().syncNow().catch(() => undefined)}>立即同步</MemoryButton>
          </>
        }
      />
    )
  }

  const diffCount = (diff?.added.length ?? 0) + (diff?.invalidated.length ?? 0)
  const activeCount = threads.filter((thread) => thread.status === 'active').length

  return (
    <div className="flex flex-col gap-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="mb-1 text-xs font-medium tracking-[0.12em] text-brand-500">LONG-TERM PATTERNS</p>
          <h2 className="text-4xl font-semibold leading-8 tracking-[-0.025em] text-ink-900">长期画像</h2>
          <p className="mt-2 text-body text-ink-500">从已确认的记忆中，看见持续推进的项目与稳定节奏。</p>
        </div>
        <MemoryButton variant="secondary" disabled={recomputing || syncing} onClick={() => void recompute()}>
          {recomputing || syncing ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
          {recomputing ? '重算中…' : syncing ? '同步中…' : '重算画像'}
        </MemoryButton>
      </header>

      <AnimatePresence initial={false}>
        {diff && diffCount > 0 && (
          <motion.section
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: 'auto', opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            transition={{ duration: reduceMotion ? 0 : 0.2 }}
            className="overflow-hidden rounded-xl border border-ai-200 bg-surface shadow-card"
            aria-label="待确认画像变化"
          >
            <header className="flex flex-wrap items-center gap-3 border-b border-ai-100 bg-ai-50/70 px-4 py-3.5">
              <span className="flex size-9 items-center justify-center rounded-md bg-surface text-ai-600"><Sparkles size={16} /></span>
              <div className="min-w-0">
                <h3 className="text-md font-semibold text-ink-900">画像有 {diffCount} 处待确认变化</h3>
                <p className="text-xs text-ink-500">接受后写入画像，忽略则本周期不再提示</p>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <MemoryButton size="sm" variant="ghost" onClick={rejectAll}>全部忽略</MemoryButton>
                <MemoryButton size="sm" variant="primary" onClick={acceptAll}><Check size={13} />全部接受</MemoryButton>
              </div>
            </header>
            <div className="divide-y divide-line px-4">
              {diff.added.map((fact) => (
                <div key={fact.id} className="flex flex-wrap items-start gap-2.5 py-3 sm:flex-nowrap sm:items-center">
                  <span className={cn('inline-flex h-5 shrink-0 items-center rounded-xs px-1.5 text-xs font-medium', FACT_KIND[fact.kind].className)}>{FACT_KIND[fact.kind].label}</span>
                  <p className="min-w-[220px] flex-1 text-body leading-5 text-ink-700">{fact.text}</p>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    <MemoryButton size="sm" variant="ghost" className="size-8 px-0" onClick={() => rejectFact(fact)} title="忽略" aria-label="忽略该画像变化"><X size={13} /></MemoryButton>
                    <MemoryButton size="sm" onClick={() => acceptFact(fact)}>接受</MemoryButton>
                  </div>
                </div>
              ))}
              {diff.invalidated.map((id) => {
                const fact = factsById.get(id)
                return (
                  <div key={id} className="flex flex-wrap items-start gap-2.5 py-3 sm:flex-nowrap sm:items-center">
                    <span className="inline-flex h-5 shrink-0 items-center rounded-xs bg-red-soft px-1.5 text-xs font-medium text-red">将失效</span>
                    <p className="min-w-[220px] flex-1 text-body leading-5 text-ink-500 line-through">{fact?.text ?? '（该事实已不在画像中）'}</p>
                    <div className="ml-auto flex shrink-0 items-center gap-1">
                      <MemoryButton size="sm" variant="ghost" onClick={() => keepInvalidated(id)} title="保留该事实，不接受本次失效" aria-label="保留该画像事实">保留</MemoryButton>
                      <MemoryButton size="sm" onClick={() => acceptInvalidated(id)}>接受失效</MemoryButton>
                    </div>
                  </div>
                )
              })}
            </div>
          </motion.section>
        )}
      </AnimatePresence>

      <dl className="grid grid-cols-2 overflow-hidden rounded-xl border border-line bg-surface shadow-card sm:grid-cols-4">
        <SummaryMetric label="项目线" value={`${threads.length} 条`} />
        <SummaryMetric label="持续推进" value={`${activeCount} 条`} />
        <SummaryMetric label="连续记录" value={`${profile.rhythm.streakDays} 天`} />
        <SummaryMetric label="专注中位数" value={fmtMinutes(profile.rhythm.focusMedianMinutes)} />
      </dl>

      <div className="grid items-start gap-6 2xl:grid-cols-[minmax(0,1fr)_320px]">
        <section className="min-w-0" aria-labelledby="memory-projects-title">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div>
              <h3 id="memory-projects-title" className="text-2xl font-semibold text-ink-900">项目脉络</h3>
              <p className="mt-1 text-xs text-ink-400">相同项目的事件沿时间连成一条线</p>
            </div>
            <span className="text-sm text-ink-400 tnum">{visibleThreads.length} / {threads.length} 条</span>
          </div>

          {threads.length > 0 && (
            <div className="mb-3 flex flex-col gap-2 rounded-lg border border-line bg-surface p-2.5 sm:flex-row sm:items-center">
              <label className="relative flex min-w-0 flex-1 items-center">
                <Search size={14} className="pointer-events-none absolute left-3 text-ink-400" />
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="搜索项目或别名"
                  aria-label="搜索项目线"
                  className="h-9 w-full rounded-md border border-transparent bg-subtle pl-9 pr-9 text-body text-ink-900 outline-none transition-[border-color,background-color] placeholder:text-ink-400 focus:border-brand-400 focus:bg-surface"
                />
                {query && <button type="button" aria-label="清空项目线搜索" onClick={() => setQuery('')} className="absolute right-3 text-ink-400 hover:text-ink-900"><X size={13} /></button>}
              </label>
              <SegmentedControl
                value={statusFilter}
                onChange={(value) => setStatusFilter(value as 'all' | ProjectThread['status'])}
                options={[{ value: 'all', label: '全部' }, { value: 'active', label: '进行中' }, { value: 'paused', label: '暂停' }, { value: 'done', label: '已完成' }]}
              />
            </div>
          )}

          {threads.length === 0 ? (
            <div className="rounded-xl border border-dashed border-line bg-surface px-5 py-12 text-center">
              <FolderGit2 size={22} className="mx-auto text-ink-300" />
              <p className="mt-3 text-md font-medium text-ink-700">还没有成型的项目线</p>
              <p className="mt-1 text-sm text-ink-400">多确认几天记忆后，同名项目会在这里连成一条线。</p>
            </div>
          ) : visibleThreads.length === 0 ? (
            <MemoryEmptyState
              icon={Search}
              title="没有符合条件的项目线"
              description="尝试其他关键词，或清空状态筛选。"
              action={<MemoryButton onClick={() => { setQuery(''); setStatusFilter('all') }}>清空筛选</MemoryButton>}
              className="min-h-[280px]"
            />
          ) : (
            <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
              {visibleThreads.map((thread) => {
                const status = THREAD_STATUS[thread.status]
                const pinned = !!profile.threadOverrides?.[thread.id]?.pinned
                const latestBlock = thread.progress.map((id) => findBlock(blocks, id)).find(Boolean)
                return (
                  <article key={thread.id} className="group relative border-b border-line last:border-0">
                    <span className={cn('absolute inset-y-0 left-0 w-[2px] opacity-0 transition-opacity group-hover:opacity-100', status.dot)} aria-hidden />
                    <div className="grid gap-3 px-4 py-4 transition-colors group-hover:bg-subtle/50 md:grid-cols-[minmax(170px,1fr)_minmax(180px,1fr)_auto] md:items-center md:px-5">
                      <div className="flex min-w-0 items-start gap-3">
                        <span className={cn('mt-2 size-2 shrink-0 rounded-full', status.dot)} aria-hidden />
                        <div className="min-w-0">
                          <button type="button" onClick={() => onOpenThread(thread.id)} className="block max-w-full text-left" title="查看项目线详情">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate text-lg font-semibold leading-6 text-ink-900 group-hover:text-brand-700">{thread.name}</span>
                              {pinned && <Pin size={11} className="shrink-0 -rotate-45 fill-brand-100 text-brand-500" />}
                            </span>
                            <span className="mt-1 block truncate text-xs text-ink-400">
                              {thread.aliases.length > 0 ? `别名 ${thread.aliases.join('、')}` : `${autoDayShort(dayKeyOf(thread.firstSeen))} 开始记录`}
                            </span>
                          </button>
                        </div>
                      </div>

                      <div className="min-w-0 md:border-l md:border-line md:pl-4">
                        {latestBlock ? (
                          <button type="button" onClick={() => onOpenBlock(latestBlock.id)} className="group/progress block max-w-full text-left" title="在时间线中查看最新进展">
                            <span className="block text-xs text-ink-400">最新进展 · {autoDayShort(latestBlock.dateKey)}</span>
                            <span className="mt-1 flex items-center gap-1 text-body font-medium text-ink-700 group-hover/progress:text-brand-700">
                              <span className="truncate">{latestBlock.title}</span><ArrowUpRight size={12} className="shrink-0 text-ink-300" />
                            </span>
                          </button>
                        ) : <span className="text-xs text-ink-400">暂无进展摘要</span>}
                      </div>

                      <div className="flex items-center justify-between gap-3 md:justify-end">
                        <div className="text-left md:text-right">
                          <span className={cn('inline-flex h-5 items-center rounded-xs px-1.5 text-xs font-medium', status.className)}>{status.label}</span>
                          <p className="mt-1 whitespace-nowrap text-xs text-ink-400 tnum">{thread.evidenceBlockIds.length} 块证据</p>
                        </div>
                        <button
                          type="button"
                          aria-label={pinned ? `取消置顶 ${thread.name}` : `置顶 ${thread.name}`}
                          aria-pressed={pinned}
                          onClick={() => void patchThreadOverride(thread.id, { pinned: !pinned })}
                          className={cn('flex size-8 items-center justify-center rounded-md transition-colors', pinned ? 'text-brand-500' : 'text-ink-400 hover:bg-subtle hover:text-ink-900')}
                        ><Pin size={14} /></button>
                        <button type="button" onClick={() => onOpenThread(thread.id)} aria-label={`查看 ${thread.name} 详情`} className="flex size-8 items-center justify-center rounded-md text-ink-400 transition-colors hover:bg-brand-50 hover:text-brand-600"><ArrowRight size={15} /></button>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          )}

          {hiddenThreads.length > 0 && (
            <div className="mt-3">
              <button type="button" onClick={() => setShowHidden(!showHidden)} aria-expanded={showHidden} className="inline-flex items-center gap-1.5 text-sm text-ink-400 hover:text-ink-700">
                <EyeOff size={13} />已隐藏 {hiddenThreads.length} 条<ArrowRight size={12} className={cn('transition-transform', showHidden && 'rotate-90')} />
              </button>
              <MemoryFold open={showHidden} className="mt-2 rounded-lg border border-dashed border-line bg-surface" contentClassName="px-4">
                {hiddenThreads.map((thread) => (
                  <div key={thread.id} className="flex items-center gap-3 border-b border-line py-2.5 text-sm text-ink-500 last:border-0">
                    <span className="min-w-0 flex-1 truncate">{thread.name}</span>
                    <button type="button" onClick={() => void patchThreadOverride(thread.id, { hidden: false })} className="shrink-0 text-brand-600 hover:text-brand-700">恢复显示</button>
                  </div>
                ))}
              </MemoryFold>
            </div>
          )}
        </section>

        <aside className="rounded-xl border border-line bg-surface p-5 shadow-card 2xl:sticky 2xl:top-[64px]" aria-labelledby="memory-rhythm-title">
          <header className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="flex size-8 items-center justify-center rounded-md bg-blue-soft text-blue"><Activity size={15} /></span>
              <h3 id="memory-rhythm-title" className="text-lg font-semibold text-ink-900">活跃节奏</h3>
            </div>
            <span className="text-xs text-ink-400">近{profile.rhythm.window === 'week' ? '一周' : '一月'}</span>
          </header>
          <div className="mt-5 rounded-lg bg-brand-50/70 px-3 py-3">
            <p className="text-xs text-ink-500">最活跃时段</p>
            <p className="mt-1 text-lg font-semibold text-ink-900 tnum">{peakHour.minutes > 0 ? `${String(peakHour.hour).padStart(2, '0')}:00 · ${fmtMinutes(peakHour.minutes)}` : '还没有足够记录'}</p>
          </div>
          <HourBars hours={hours} className="mt-5 h-24" />
          <div className="mt-1 flex justify-between text-xs text-ink-400 tnum"><span>0:00</span><span>6:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>
          <div className="mt-5 grid grid-cols-2 gap-2">
            <Metric icon={<Gauge size={12} />} label="切换频率" value={`${profile.rhythm.switchRatePerHour.toFixed(1)} 次/时`} />
            <Metric icon={<Zap size={12} />} label="会议占比" value={fmtPercent(profile.rhythm.meetingRatio)} />
            <Metric label="沟通占比" value={fmtPercent(profile.rhythm.communicationRatio)} />
            <Metric label="画像版本" value={`v${profile.version}`} />
          </div>
        </aside>
      </div>

      <section className="rounded-xl border border-line bg-surface shadow-card" aria-labelledby="memory-facts-title">
        <header className="flex items-center gap-3 border-b border-line px-5 py-4">
          <span className="flex size-8 items-center justify-center rounded-md bg-ai-50 text-ai-600"><Sparkles size={15} /></span>
          <div>
            <h3 id="memory-facts-title" className="text-lg font-semibold text-ink-900">事实与证据</h3>
            <p className="text-xs text-ink-400">只保留有记录可佐证的长期信息</p>
          </div>
          <div className="ml-auto flex items-center gap-3">
            <SegmentedControl
              size="sm"
              options={FACTS_VIEW_OPTIONS}
              value={factsView}
              onChange={setFactsView}
              aria-label="事实与证据展示方式"
            />
            <span className="text-sm text-ink-400 tnum">{facts.length} 条</span>
          </div>
        </header>
        {facts.length === 0 ? (
          <p className="px-5 py-10 text-center text-sm text-ink-400">还没有可验证的事实，确认几天记忆后会自动汇总。</p>
        ) : factsView === 'graph' ? (
          <div className="px-4 py-4 sm:px-5">
            <FactsGraph
              facts={facts}
              blocks={blocks}
              timelineBlockIds={timelineBlockIds}
              onOpenBlock={onOpenBlock}
              onOpenDay={onOpenDay}
            />
          </div>
        ) : (
          <div className="grid md:grid-cols-2">
            {facts.map((fact, index) => (
              <article key={fact.id} className={cn('border-line p-5', index % 2 === 0 && 'md:border-r', index < facts.length - 1 && 'border-b')}>
                <span className={cn('inline-flex h-5 items-center rounded-xs px-1.5 text-xs font-medium', FACT_KIND[fact.kind].className)}>{FACT_KIND[fact.kind].label}</span>
                <p className="mt-2.5 text-body leading-6 text-ink-700">{fact.text}</p>
                <div className="mt-3 flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 text-xs text-ink-400">证据</span>
                  {fact.evidence.map((evidence, evidenceIndex) => (
                    <button
                      key={`${evidence.dayKey}-${evidence.blockId ?? evidenceIndex}`}
                      type="button"
                      onClick={() => (evidence.blockId ? onOpenBlock(evidence.blockId) : onOpenDay(evidence.dayKey))}
                      className="rounded-xs bg-subtle px-1.5 py-0.5 text-xs text-ink-500 transition-colors hover:bg-brand-50 hover:text-brand-700 tnum"
                      title="跳到对应记忆证据"
                    >{autoDayShort(dayKeyOf(evidence.dayKey))}</button>
                  ))}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  )
}

function SummaryMetric({ label, value }: { label: string; value: string }) {
  return (
    <div className="border-b border-r border-line px-4 py-4 last:border-r-0 sm:border-b-0 sm:px-5 [&:nth-child(2)]:border-r-0 sm:[&:nth-child(2)]:border-r">
      <dt className="text-xs text-ink-400">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold text-ink-900 tnum">{value}</dd>
    </div>
  )
}

function Metric({ icon, label, value }: { icon?: React.ReactNode; label: string; value: string }) {
  return (
    <div className="rounded-md bg-subtle px-3 py-2.5">
      <div className="flex items-center gap-1 text-xs text-ink-400">{icon}{label}</div>
      <div className="mt-1 text-body font-semibold text-ink-900 tnum">{value}</div>
    </div>
  )
}
