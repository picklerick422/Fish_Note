/**
 * 记忆工作台：常驻状态侧栏 + 时间线 / 长期画像 / 待确认工作区。
 * 页面只负责导航、今日摘要和跨视图定位，具体操作留在各视图内完成。
 */
import { useMemo, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  ArrowRight,
  BookOpen,
  Brain,
  CheckCheck,
  Clock3,
  Inbox,
  Loader2,
  RefreshCw,
  Settings2,
  ShieldCheck,
} from 'lucide-react'
import PageHeading from '@/components/shared/PageHeading'
import { useHeaderlessLayout } from '@/components/Layout'
import { dateKey } from '@/lib/date'
import { MOTION_EASE } from '@/lib/motion'
import { useSlidingPill } from '@/lib/useSlidingPill'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { approveAllToday } from '@/lib/memory/dayReport'
import TimelineView from './TimelineView'
import ProfileView from './ProfileView'
import BacklogView from './BacklogView'
import ThreadDrawer from './ThreadDrawer'
import { DayReviewBadge, MemoryButton, MemoryEmptyState, fmtDuration, type MemoryTab } from './shared'
import { dayReviewOf, groupBlocksByDay, memoryState, useHydrateMemory, useMemory } from './store'

function parseTab(raw: string | null): MemoryTab {
  return raw === 'profile' || raw === 'backlog' ? raw : 'timeline'
}

function isPauseActive(until: string | null | undefined): boolean {
  return !!until && new Date(until).getTime() > Date.now()
}

const NAV_ITEMS = [
  { value: 'timeline' as const, label: '时间线', description: '按天浏览与整理', icon: BookOpen },
  { value: 'profile' as const, label: '长期画像', description: '项目与节奏脉络', icon: Brain },
  { value: 'backlog' as const, label: '待确认', description: '集中处理待审记忆', icon: Inbox },
]

export default function MemoryPage() {
  useHeaderlessLayout()
  useHydrateMemory()
  const navigate = useNavigate()
  const reduceMotion = useReducedMotion()
  const [params, setParams] = useSearchParams()
  const tab = parseTab(params.get('tab'))

  // 视图切换的选中底色：实测一次 + CSS 过渡（见 lib/useSlidingPill 注释）
  const { containerRef: navRef, pillStyle: navPillStyle } = useSlidingPill(tab)
  const focusDate = params.get('date')
  const focusBlockId = params.get('block')
  const focusThreadId = params.get('thread')
  const settings = useMemory((state) => state.settings)
  const pendingCount = useMemory((state) => state.pendingCount)
  const lastSyncAt = useMemory((state) => state.lastSyncAt)
  const syncing = useMemory((state) => state.syncing)
  const pauseUntil = useMemory((state) => state.pauseUntil)
  const lastErr = useMemory((state) => state.lastErr)
  const blocks = useMemory((state) => state.blocks)
  const days = useMemory((state) => state.days)
  const profile = useMemory((state) => state.profile)
  const [bulk, setBulk] = useState(false)

  const groups = useMemo(() => groupBlocksByDay(blocks), [blocks])
  const today = dateKey()
  const todayGroup = groups.find((group) => group.day === today)
  const todayBlocks = todayGroup?.blocks ?? []
  const approvedToday = todayBlocks.filter((block) => block.review === 'approved').length
  const confirmPercent = todayBlocks.length > 0 ? Math.round((approvedToday / todayBlocks.length) * 100) : 0
  const totalPendingCount = groups.reduce((sum, group) => sum + group.pending, 0)
  const confirmedDays = Object.keys(days).filter((day) => dayReviewOf(days, day) !== 'pending').length
  const hasData = Object.keys(blocks).length > 0 || Object.keys(days).length > 0 || profile !== null
  const paused = isPauseActive(pauseUntil)
  const recording = settings.enabled && !paused
  const todayReview = dayReviewOf(days, today) ?? (todayBlocks.length > 0 && pendingCount === 0 ? 'confirmed' : 'pending')
  const weekActivity = useMemo(() => groups.slice(0, 7).reverse(), [groups])
  const weekMax = Math.max(1, ...weekActivity.map((group) => group.minutes))

  function update(next: { tab?: MemoryTab; date?: string | null; block?: string | null }) {
    const nextParams = new URLSearchParams(params)
    if (next.tab) {
      if (next.tab === 'timeline') nextParams.delete('tab')
      else nextParams.set('tab', next.tab)
      nextParams.delete('thread')
    }
    if (next.date !== undefined) {
      if (next.date) nextParams.set('date', next.date)
      else nextParams.delete('date')
    }
    if (next.block !== undefined) {
      if (next.block) nextParams.set('block', next.block)
      else nextParams.delete('block')
    }
    setParams(nextParams, { replace: true })
  }

  async function approveToday() {
    setBulk(true)
    try {
      const result = await approveAllToday()
      if (result.approved === 0) notify.info('今天没有可确认的待审块')
      else notify.success(`已全收今日 ${result.approved} 块记忆`)
    } catch (error) {
      notify.error(error instanceof Error ? error.message : '一键全收失败')
    } finally {
      setBulk(false)
    }
  }

  async function sync() {
    try {
      await memoryState().syncNow({ force: true })
      notify.success('记忆已同步')
    } catch (error) {
      notify.error(error instanceof Error ? error.message : '同步失败')
    }
  }

  function moveTab(index: number, direction: -1 | 1) {
    const next = NAV_ITEMS[(index + direction + NAV_ITEMS.length) % NAV_ITEMS.length]
    update({ tab: next.value })
    requestAnimationFrame(() => document.getElementById(`memory-tab-${next.value}`)?.focus())
  }

  const primaryAction = pendingCount > 0 ? (
    <MemoryButton variant="primary" className="w-full" disabled={bulk} onClick={() => void approveToday()}>
      {bulk ? <Loader2 size={14} className="animate-spin" /> : <CheckCheck size={14} />}
      {bulk ? '正在收纳…' : `全收今日 ${pendingCount} 块`}
    </MemoryButton>
  ) : totalPendingCount > 0 ? (
    <MemoryButton variant="primary" className="w-full" onClick={() => update({ tab: 'backlog' })}>
      处理待确认 {totalPendingCount} 块<ArrowRight size={14} />
    </MemoryButton>
  ) : (
    <MemoryButton className="w-full" onClick={() => update({ tab: 'timeline', date: today })}>
      查看今日时间线<ArrowRight size={14} />
    </MemoryButton>
  )

  return (
    <div className="min-h-[100dvh] bg-base">
      <PageHeading
        title="记忆"
        subtitle="把零散日常，整理成可回看的个人脉络"
        actions={(
          <>
            <span className="mr-1 hidden items-center gap-1.5 text-xs text-ink-400 xl:inline-flex" aria-live="polite">
              <Clock3 size={12} />
              {syncing ? '正在同步' : lastSyncAt ? `同步于 ${new Date(lastSyncAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}` : '尚未同步'}
            </span>
            <MemoryButton size="sm" variant="ghost" disabled={!settings.enabled || syncing} onClick={() => void sync()} aria-label="立即同步记忆">
              <RefreshCw size={14} className={syncing ? 'animate-spin' : ''} />
              <span className="hidden sm:inline">同步</span>
            </MemoryButton>
            <MemoryButton size="sm" variant="ghost" onClick={() => navigate('/settings#capture')}>
              <Settings2 size={14} /><span className="hidden sm:inline">记忆设置</span>
            </MemoryButton>
          </>
        )}
      />

      <div
        className="mx-auto grid w-full max-w-[1540px] items-start gap-5 pb-12 pt-5 lg:grid-cols-[220px_minmax(0,1fr)] xl:grid-cols-[236px_minmax(0,1fr)] xl:gap-7"
        style={{ paddingInline: 'var(--gutter-x)' }}
      >
        <aside className="lg:sticky lg:top-5" aria-label="记忆导航与今日状态">
          <div className="overflow-hidden rounded-xl border border-line bg-surface shadow-card">
            <div className="flex items-center justify-between gap-3 px-4 py-3.5 lg:block">
              <div className="flex items-center gap-2.5">
                <span className={cn('relative flex size-10 items-center justify-center rounded-md', recording ? 'bg-ok-soft text-ok' : 'bg-subtle text-ink-400')}>
                  <ShieldCheck size={19} />
                </span>
                <div>
                  <p className="text-body font-medium leading-5 text-ink-900">
                    {!settings.enabled ? '自动记录已关闭' : paused ? '自动记录已暂停' : '自动记录中'}
                  </p>
                  <p className="text-xs leading-4 text-ink-400">本地整理 · 确认后沉淀</p>
                </div>
              </div>
              <span className={cn('size-2 rounded-full lg:hidden', recording ? 'bg-ok' : 'bg-ink-300')} aria-hidden />
            </div>

            <nav className="border-t border-line p-2" role="tablist" aria-label="记忆视图">
              <div ref={navRef} className="relative grid grid-cols-3 gap-1 lg:flex lg:flex-col">
                <span aria-hidden className="pointer-events-none absolute rounded-md bg-brand-50" style={navPillStyle} />
                {NAV_ITEMS.map((item, index) => {
                  const selected = tab === item.value
                  const count = item.value === 'backlog' ? totalPendingCount : item.value === 'profile' ? profile?.threads.length ?? 0 : null
                  return (
                    <button
                      key={item.value}
                      id={`memory-tab-${item.value}`}
                      type="button"
                      role="tab"
                      aria-selected={selected}
                      aria-controls={`memory-panel-${item.value}`}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => update({ tab: item.value })}
                      onKeyDown={(event) => {
                        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
                          event.preventDefault()
                          moveTab(index, 1)
                        } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
                          event.preventDefault()
                          moveTab(index, -1)
                        }
                      }}
                      data-pill-active={selected || undefined}
                      className={cn(
                        'relative flex min-w-0 items-center justify-center gap-2.5 rounded-md px-2.5 py-2.5 text-left transition-colors duration-150 lg:justify-start lg:px-3 lg:py-2.5',
                        selected ? 'text-brand-700' : 'text-ink-500 hover:bg-subtle hover:text-ink-900',
                      )}
                    >
                      <item.icon size={20} strokeWidth={1.8} className="relative z-10 shrink-0" />
                      <span className="relative z-10 min-w-0 flex-1">
                        <span className="block truncate text-body font-medium leading-5">{item.label}</span>
                        <span className="mt-0 hidden truncate text-xs font-normal leading-4 text-ink-400 lg:block">{item.description}</span>
                      </span>
                      {count !== null && count > 0 && (
                        <span className={cn('relative z-10 hidden min-w-5 rounded-xs px-1 text-center text-xs font-semibold tnum sm:inline-flex sm:justify-center', item.value === 'backlog' ? 'bg-amber-soft text-amber' : 'bg-brand-100 text-brand-700')}>
                          {count}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            </nav>

            <section className="hidden border-t border-line px-4 py-4 lg:block" aria-label="今日记忆摘要">
              <div className="flex items-center justify-between gap-2">
                <h2 className="text-body font-semibold text-ink-900">今日摘要</h2>
                {(todayBlocks.length > 0 || days[today]) && <DayReviewBadge review={todayReview} />}
              </div>
              <div className="mt-4 grid grid-cols-2 gap-y-3">
                <div>
                  <p className="text-xs text-ink-400">记录时长</p>
                  <p className="mt-0.5 text-lg font-semibold text-ink-900 tnum">{todayGroup ? fmtDuration(todayGroup.minutes) : '0min'}</p>
                </div>
                <div>
                  <p className="text-xs text-ink-400">事件块</p>
                  <p className="mt-0.5 text-lg font-semibold text-ink-900 tnum">{todayBlocks.length}</p>
                </div>
              </div>
              <div className="mt-4">
                <div className="mb-1.5 flex items-center justify-between text-xs text-ink-400">
                  <span>确认进度</span><span className="tnum">{confirmPercent}%</span>
                </div>
                <div className="h-1.5 overflow-hidden rounded-full bg-subtle" role="progressbar" aria-label="今日记忆确认进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={confirmPercent}>
                  <motion.div
                    className="h-full w-full origin-left rounded-full bg-brand-500"
                    initial={{ scaleX: 0 }}
                    animate={{ scaleX: confirmPercent / 100 }}
                    transition={{ duration: reduceMotion ? 0 : 0.35, ease: MOTION_EASE }}
                  />
                </div>
              </div>
              <div className="mt-4">{primaryAction}</div>
            </section>

            <section className="hidden border-t border-line px-4 py-4 lg:block" aria-label="最近七天记录">
              <div className="flex items-center justify-between text-xs text-ink-400">
                <span>近 7 天活动</span><span>{confirmedDays} 天已沉淀</span>
              </div>
              <div className="mt-3 flex h-10 items-end gap-1.5" role="img" aria-label="最近七天记录时长分布">
                {weekActivity.length > 0 ? weekActivity.map((group, index) => (
                  <span key={group.day} className="flex h-full flex-1 items-end" title={`${group.day} · ${fmtDuration(group.minutes)}`} aria-hidden>
                    <motion.span
                      initial={{ scaleY: 0 }}
                      animate={{ scaleY: 1 }}
                      transition={{ duration: reduceMotion ? 0 : 0.28, delay: reduceMotion ? 0 : index * 0.02, ease: MOTION_EASE }}
                      style={{ height: `${Math.max(12, (group.minutes / weekMax) * 100)}%`, transformOrigin: 'bottom' }}
                      className="w-full rounded-[2px] bg-brand-200"
                    />
                  </span>
                )) : <span className="text-xs text-ink-300">还没有活动记录</span>}
              </div>
            </section>
          </div>
          <p className="mt-3 hidden items-center gap-1.5 px-1 text-xs leading-5 text-ink-400 lg:flex">
            <ShieldCheck size={12} className="shrink-0" />原始截图默认仅保留当天
          </p>
        </aside>

        <main className="min-w-0">
          <AnimatePresence initial={false}>
            {lastErr && (
              <motion.div
                initial={{ height: 0, opacity: 0 }}
                animate={{ height: 'auto', opacity: 1 }}
                exit={{ height: 0, opacity: 0 }}
                className="mb-4 overflow-hidden rounded-md border border-red/20 bg-red-soft px-4 text-body text-red"
                role="alert"
              >
                <div className="py-3">最近一次同步失败：{lastErr}</div>
              </motion.div>
            )}
          </AnimatePresence>

          <AnimatePresence initial={false}>
            {!settings.enabled && hasData && (
              <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="mb-4 overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-brand-50 px-4 py-3 text-body text-ink-700">
                  <span>自动记录已关闭，已有记忆仍可浏览、编辑与确认。</span>
                  <MemoryButton size="sm" variant="ghost" onClick={() => navigate('/settings#capture')}>重新开启<ArrowRight size={13} /></MemoryButton>
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {!settings.enabled && !hasData ? (
            <div>
              <MemoryEmptyState
                title="从第一个值得记住的片段开始"
                description="鱼记在本机把屏幕活动整理成事件块。你可以修改、合并或否决，确认后的内容才会进入日报、检索与长期画像。"
                action={<MemoryButton variant="primary" onClick={() => navigate('/settings#capture')}>去设置开启<ArrowRight size={14} /></MemoryButton>}
              />
              <div className="mt-4 grid overflow-hidden rounded-xl border border-line bg-surface sm:grid-cols-3">
                {[
                  ['01', '自动整理', '零散活动归纳为清晰事件'],
                  ['02', '由你确认', '每段记忆都可修改或否决'],
                  ['03', '持续沉淀', '形成日报、项目线与节奏'],
                ].map(([step, title, description], index) => (
                  <div key={step} className={cn('flex gap-3 p-5', index > 0 && 'border-t border-line sm:border-l sm:border-t-0')}>
                    <span className="font-display text-xs font-semibold text-brand-400 tnum">{step}</span>
                    <div><h3 className="text-body font-semibold text-ink-900">{title}</h3><p className="mt-1 text-xs leading-5 text-ink-400">{description}</p></div>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <motion.div
              key={tab}
              id={`memory-panel-${tab}`}
              role="tabpanel"
              aria-labelledby={`memory-tab-${tab}`}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: reduceMotion ? 0 : 0.14 }}
            >
                {tab === 'timeline' && (
                  <TimelineView
                    focusDate={focusDate}
                    focusBlockId={focusBlockId}
                    onFocusHandled={() => update({ date: null })}
                    projectFilterId={params.get('threadFilter')}
                    onClearProjectFilter={() => {
                      const nextParams = new URLSearchParams(params)
                      nextParams.delete('threadFilter')
                      setParams(nextParams, { replace: true })
                    }}
                  />
                )}
                {tab === 'profile' && (
                  <ProfileView
                    onOpenBlock={(blockId) => update({ tab: 'timeline', block: blockId })}
                    onOpenDay={(day) => update({ tab: 'timeline', date: day })}
                    onOpenThread={(threadId) => {
                      const nextParams = new URLSearchParams(params)
                      nextParams.set('thread', threadId)
                      setParams(nextParams, { replace: true })
                    }}
                  />
                )}
                {tab === 'backlog' && (
                  <BacklogView onOpenTimeline={(day) => update({ tab: 'timeline', date: day })} onOpenBlock={(blockId) => update({ tab: 'timeline', block: blockId })} />
                )}
            </motion.div>
          )}
        </main>
      </div>

      <AnimatePresence>
        {focusThreadId && (
          <ThreadDrawer
            threadId={focusThreadId}
            onClose={() => {
              const nextParams = new URLSearchParams(params)
              nextParams.delete('thread')
              setParams(nextParams, { replace: true })
            }}
            onOpenBlock={(blockId) => {
              const nextParams = new URLSearchParams(params)
              nextParams.delete('thread')
              nextParams.delete('tab')
              nextParams.set('block', blockId)
              setParams(nextParams, { replace: true })
            }}
            onFilterTimeline={(threadId) => {
              const nextParams = new URLSearchParams(params)
              nextParams.delete('thread')
              nextParams.delete('tab')
              nextParams.delete('block')
              nextParams.set('threadFilter', threadId)
              setParams(nextParams, { replace: true })
            }}
          />
        )}
      </AnimatePresence>
    </div>
  )
}
