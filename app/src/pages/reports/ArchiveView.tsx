import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { ArrowLeft, ChevronLeft, ChevronRight, Copy, Download, ListTree, Trash2, X } from 'lucide-react'
import { useHeaderlessLayout } from '@/components/Layout'
import { useFocusTrap } from '@/hooks/useFocusTrap'
import type { Report } from '@/types'
import { wordCount } from '@/lib/date'
import { cn } from '@/lib/utils'
import { copyReportMarkdown, exportReportMarkdown } from './ReportCard'
import ReportMarkdown from './ReportMarkdown'
import MemoryPendingBar from './MemoryPendingBar'
import {
  autoDayLabel,
  autoDayShort,
  fmtNum,
  groupAutoByMonth,
  parseAutoDaily,
  sortAutoDays,
  todayKey,
} from './reportUtils'
import { WHEEL_NOTCH, WHEEL_STEP, wheelDeltaPx } from './wheelStep'

const SIDEBAR_TOP = 'calc(var(--system-btn-height,44px)+88px)'

/** 状态徽章：草稿（今天更新中）/ 已截稿 */
function StatusBadge({ report }: { report: Report }) {
  const today = report.dateRange.start === todayKey()
  if (report.status === 'draft') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2 py-0.5 text-[11px] font-medium leading-4 text-amber">
        <span className="relative flex h-1.5 w-1.5">
          <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber opacity-60" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-amber" />
        </span>
        {today ? '今天 · 更新中' : '草稿'}
      </span>
    )
  }
  return <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium leading-4 text-emerald-700">已截稿</span>
}

interface IndexRowProps {
  report: Report
  active: boolean
  surface: 'nav' | 'drawer'
  onClick: () => void
  register?: (id: string, el: HTMLButtonElement | null) => void
}

/** 日期索引行：10月26日 + 状态徽章 + 字数（Q8：一天一行） */
function IndexRow({ report, active, surface, onClick, register }: IndexRowProps) {
  return (
    <button
      ref={(el) => {
        register?.(report.id, el)
      }}
      type="button"
      onClick={onClick}
      aria-current={active ? 'date' : undefined}
      className={cn(
        'relative flex w-full items-center gap-2 rounded-sm px-2.5 py-1.5 text-left text-body transition-colors duration-150',
        active ? 'bg-brand-50 font-medium text-brand-700' : 'text-ink-500 hover:bg-subtle hover:text-ink-900',
      )}
    >
      {active && (
        <motion.span
          layoutId={`archive-index-bar-${surface}`}
          className="absolute bottom-1 left-0 top-1 w-[2px] rounded-full bg-brand-500"
          transition={{ type: 'spring', stiffness: 500, damping: 35 }}
        />
      )}
      <span className="shrink-0">{autoDayShort(report.dateRange.start)}</span>
      <span
        className={cn(
          'shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium leading-4',
          report.status === 'draft' ? 'bg-amber-soft text-amber' : 'bg-emerald-100 text-emerald-700',
        )}
      >
        {report.status === 'draft' ? '更新中' : '已截稿'}
      </span>
      <span className="ml-auto shrink-0 font-display text-xs tracking-[0.02em] text-ink-400">
        {fmtNum(wordCount(report.contentMarkdown))} 字
      </span>
    </button>
  )
}

interface ArchiveViewProps {
  /** 收录中的全部天（已过滤掉待删除项） */
  reports: Report[]
  /** 当前选中的那天 */
  selected: Report
  onSelect: (report: Report) => void
  onBack: () => void
  onDelete: (report: Report) => void
}

/**
 * 日报收录详情页（Q8）：宽屏 = 左日期索引 + 右正文；窄屏 = 索引收进抽屉。
 * 换天方式：点索引行 / 顶部 ‹ 前一天 · 后一天 › / 索引栏滚轮 / 键盘 ← →（← 更早、→ 更新）。
 * 滚轮只在索引栏上换天，正文区滚轮正常滚动正文。
 */
export default function ArchiveView({ reports, selected, onSelect, onBack, onDelete }: ArchiveViewProps) {
  const days = useMemo(() => sortAutoDays(reports), [reports])
  const groups = useMemo(() => groupAutoByMonth(days), [days])
  const index = Math.max(0, days.findIndex((r) => r.id === selected.id))
  const meta = useMemo(() => parseAutoDaily(selected.contentMarkdown), [selected.contentMarkdown])
  const words = wordCount(selected.contentMarkdown)
  const isToday = selected.dateRange.start === todayKey()
  /** 今天的日报会被自动刷新/定稿重建，删了没有意义 —— 只允许删往期已截稿的 */
  const canDelete = !isToday
  const bodyMarkdown = useMemo(() => selected.contentMarkdown.replace(/^#\s.*(\n|$)/, ''), [selected.contentMarkdown])

  const [drawer, setDrawer] = useState(false)
  const drawerRef = useFocusTrap<HTMLElement>(drawer)
  const navRef = useRef<HTMLElement>(null)
  const rowRefs = useRef(new Map<string, HTMLButtonElement>())

  const registerRow = useCallback((id: string, el: HTMLButtonElement | null) => {
    if (el) rowRefs.current.set(id, el)
    else rowRefs.current.delete(id)
  }, [])

  // 换天游标：滚轮每来一格就同步前进（requestedRef 立即 +1），rAF 只负责每帧提交一次 onSelect。
  // 这样快滚时不会因为「URL/selected 更新还没回来」而把第二格算成同一格，也不会丢格。
  const requestedRef = useRef<number | null>(null)
  const rafRef = useRef<number | null>(null)
  const move = useCallback(
    (dir: 1 | -1) => {
      const base = requestedRef.current ?? index
      const next = base + dir
      if (next < 0 || next >= days.length) return false
      requestedRef.current = next
      if (rafRef.current === null) {
        rafRef.current = requestAnimationFrame(() => {
          rafRef.current = null
          const target = requestedRef.current
          if (target === null) return
          const report = days[Math.max(0, Math.min(days.length - 1, target))]
          if (report) onSelect(report)
        })
      }
      return true
    },
    [days, index, onSelect],
  )
  // 选中被外部改掉（点索引行 / 撤销跳回）时清掉游标
  useEffect(() => {
    const req = requestedRef.current
    if (req !== null && days[req]?.id !== selected.id) requestedRef.current = null
  }, [selected.id, days])
  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
    },
    [],
  )

  // 键盘 ← / → 换天（← = 前一天更早，→ = 后一天更新）
  const moveRef = useRef(move)
  useEffect(() => {
    moveRef.current = move
  }, [move])
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (drawer) return
      const el = e.target as HTMLElement | null
      if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) return
      if (e.metaKey || e.ctrlKey || e.altKey) return
      if (e.key === 'ArrowLeft') {
        e.preventDefault()
        moveRef.current(1)
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        moveRef.current(-1)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawer])

  // 索引栏滚轮换天：接管事件并 preventDefault，索引自身滚动由选中行 scrollIntoView 负责。
  // 鼠标一格 = 一天（无动画锁）；触控板连续小位移才累计。
  useEffect(() => {
    const el = navRef.current
    if (!el) return
    let acc = 0
    let lastTs = 0
    const handler = (e: WheelEvent) => {
      if (days.length <= 1) return
      const dy = wheelDeltaPx(e)
      if (dy === 0) return
      const dir: 1 | -1 = dy > 0 ? 1 : -1 // 向下滚 = 往更早
      const base = requestedRef.current ?? index
      // 两端：不接管，让页面自然滚动
      if (base + dir < 0 || base + dir >= days.length) {
        acc = 0
        return
      }
      e.preventDefault()
      const now = performance.now()
      // 停顿超过 260ms 视为新的一段滚动，清掉累计
      if (now - lastTs > 260) acc = 0
      lastTs = now
      if (Math.abs(dy) >= WHEEL_NOTCH) {
        acc = 0
        move(dir)
        return
      }
      acc += dy
      if (Math.abs(acc) >= WHEEL_STEP) {
        acc = 0
        move(dir)
      }
    }
    el.addEventListener('wheel', handler, { passive: false })
    return () => el.removeEventListener('wheel', handler)
  }, [days.length, index, move])

  // 选中行始终在索引可视区内
  useEffect(() => {
    rowRefs.current.get(selected.id)?.scrollIntoView({ block: 'nearest' })
  }, [selected.id])

  const iconBtn =
    'flex h-9 items-center gap-1.5 rounded-sm px-2.5 text-body font-medium text-ink-500 transition-colors duration-150 hover:bg-subtle hover:text-ink-900 disabled:pointer-events-none disabled:opacity-30'
  const borderBtn =
    'flex h-9 items-center gap-1.5 rounded-sm border border-line-strong bg-surface px-3 text-body font-medium text-ink-700 transition-colors duration-150 hover:bg-subtle'

  const indexList = (surface: 'nav' | 'drawer') =>
    groups.map((group) => (
      <div key={group.key}>
        <div className="sticky top-0 z-10 bg-base px-2.5 pb-1 pt-2 text-sm font-semibold tracking-[0.06em] text-ink-400">
          {group.label}
        </div>
        <div className="flex flex-col gap-0.5 pb-1.5">
          {group.days.map((r) => (
            <IndexRow
              key={r.id}
              report={r}
              active={r.id === selected.id}
              surface={surface}
              register={surface === 'nav' ? registerRow : undefined}
              onClick={() => {
                onSelect(r)
                if (surface === 'drawer') setDrawer(false)
              }}
            />
          ))}
        </div>
      </div>
    ))

  // 整宽二级顶栏 + 去全局顶栏：Layout 归零 gutter 与 --system-btn-height ——
  // 本页的二级顶栏因此自动贴到窗口顶边（top-[var(--system-btn-height,44px)] → top:0）。
  // 原先 -mx-8 -my-8 只抵掉 32px 的固定值，既抵不掉旧的 92vw 居中偏移、也跟着 2vw 漂移。
  useHeaderlessLayout()

  return (
    <div className="w-full">
      {/* 顶栏 */}
      <motion.div
        initial={{ y: -8, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
        className="sticky top-[var(--system-btn-height,44px)] z-20 flex h-16 items-center justify-between gap-4 border-b border-line bg-surface pl-[var(--gutter-x)] backdrop-blur"
        style={{ paddingRight: 'max(var(--system-btn-width, 0px), var(--gutter-x))' }}
      >
        <div className="flex min-w-0 items-center gap-3">
          <button type="button" onClick={onBack} aria-label="返回报告中心" className={iconBtn}>
            <ArrowLeft size={15} />
            返回
          </button>
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 truncate text-2xl font-semibold leading-6 text-ink-900">
              <ListTree size={16} className="shrink-0 text-brand-500" />
              日报收录
            </h2>
            <p className="truncate text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              共 {days.length} 天 · 自动记录生成 · 最新 {autoDayShort(days[0]?.dateRange.start ?? selected.dateRange.start)}
            </p>
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" onClick={() => setDrawer(true)} title="日期索引" className={cn(iconBtn, 'lg:hidden')}>
            <ListTree size={15} />
            <span className="hidden xl:inline">日期</span>
          </button>
          <button
            type="button"
            onClick={() => move(1)}
            disabled={index >= days.length - 1}
            title="前一天"
            aria-label="前一天"
            className={iconBtn}
          >
            <ChevronLeft size={16} />
          </button>
          <button
            type="button"
            onClick={() => move(-1)}
            disabled={index <= 0}
            title="后一天"
            aria-label="后一天"
            className={iconBtn}
          >
            <ChevronRight size={16} />
          </button>
          <span className="mx-1 h-5 w-px bg-line" aria-hidden />
          <button type="button" onClick={() => void copyReportMarkdown(selected)} title="复制 Markdown" className={borderBtn}>
            <Copy size={14} />
            <span className="hidden xl:inline">复制 Markdown</span>
          </button>
          <button type="button" onClick={() => exportReportMarkdown(selected)} title="导出 .md" className={borderBtn}>
            <Download size={14} />
            <span className="hidden xl:inline">导出 .md</span>
          </button>
          {canDelete && (
            <button
              type="button"
              onClick={() => onDelete(selected)}
              title="删除这一天"
              className="flex h-9 items-center gap-1.5 rounded-sm px-2.5 text-body font-medium text-red transition-colors duration-150 hover:bg-red-soft"
            >
              <Trash2 size={14} />
              <span className="hidden xl:inline">删除</span>
            </button>
          )}
        </div>
      </motion.div>

      <div className="mx-auto grid max-w-[1240px] grid-cols-1 gap-8 px-[var(--gutter-x)] py-[var(--gutter-y)] lg:grid-cols-[236px_minmax(0,1fr)]">
        {/* 左 · 日期索引（宽屏） */}
        <nav ref={navRef} aria-label="日报日期索引" className="hidden lg:block">
          <div className="sticky overflow-y-auto pr-1" style={{ top: SIDEBAR_TOP, maxHeight: 'calc(100vh - 190px)' }}>
            {indexList('nav')}
            <p className="px-2.5 pb-2 pt-2 text-xs text-ink-300">滚轮切换日期</p>
          </div>
        </nav>

        {/* 右 · 当天日报全文 */}
        <article className="min-w-0">
          <div className="mx-auto max-w-[720px]">
            {/* 今天仍在刷新时才提示记忆确认状态；往期已截稿不再打扰 */}
            {selected.dateRange.start === todayKey() && <MemoryPendingBar compact />}
            <motion.div
              key={selected.id}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ duration: 0.1 }}
            >
              <header className="flex flex-wrap items-center gap-3">
                <h1 className="text-2xl font-semibold leading-8 text-ink-900">{autoDayLabel(selected.dateRange.start)}</h1>
                <StatusBadge report={selected} />
              </header>
              <p className="mt-1 text-sm tracking-[0.02em] text-ink-400">
                日报 · {meta.records !== null ? `${fmtNum(meta.records)} 条记录` : '记录待生成'} · {fmtNum(words)} 字
              </p>
              <div className="mt-6">
                <ReportMarkdown markdown={bodyMarkdown} stagger={false} />
              </div>
              <div className="mt-8 flex items-center gap-2 border-t border-line pt-4 text-sm tracking-[0.02em] text-ink-400">
                自动记录日报 · {isToday ? '今天仍在自动刷新' : '往期已截稿'} · 键盘 ← → 或索引栏滚轮换天
              </div>
            </motion.div>
          </div>
        </article>
      </div>

      {/* 窄屏 · 日期索引抽屉 */}
      <AnimatePresence>
        {drawer && (
          <motion.div
            key="archive-drawer-overlay"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="fixed inset-0 z-[70] lg:hidden"
            style={{ background: 'var(--overlay)' }}
            onClick={() => setDrawer(false)}
          >
            <motion.aside
              ref={drawerRef}
              role="dialog"
              aria-modal="true"
              aria-label="日报日期索引"
              onKeyDown={(e) => {
                if (e.key === 'Escape') setDrawer(false)
              }}
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
              className="absolute left-0 top-0 flex h-full w-[280px] max-w-[86vw] flex-col border-r border-line bg-surface shadow-pop"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between border-b border-line px-4 py-3">
                <span className="text-lg font-semibold text-ink-900">日期索引</span>
                <button
                  type="button"
                  onClick={() => setDrawer(false)}
                  aria-label="关闭"
                  className="flex h-8 w-8 items-center justify-center rounded-sm text-ink-400 transition-colors duration-150 hover:bg-subtle hover:text-ink-700"
                >
                  <X size={16} />
                </button>
              </div>
              <div className="flex-1 overflow-y-auto px-2 py-2">{indexList('drawer')}</div>
            </motion.aside>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
