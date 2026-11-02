import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import { ChevronUp } from 'lucide-react'
import type { Report } from '@/types'
import { CATEGORY_COLOR } from '@/lib/classifier'
import type { TimelineSegment } from '@/lib/dailyCaptureReport'
import { wordCount } from '@/lib/date'
import { cn } from '@/lib/utils'
import { autoDayLabel, fmtNum, parseAutoDaily, sortAutoDays, todayKey } from './reportUtils'
import { WHEEL_NOTCH, WHEEL_STEP, wheelDeltaPx } from './wheelStep'

/** 背后卡片每张露出的高度（px） */
const PEEK = 8
/** 卡面高度（px） */
const CARD_H = 152
/** 抽出→放回底层的总时长（ms）；参考 22 帧 @59.94fps ≈ 367ms，多给一点读「放回去」的时间 */
const EXIT_MS = 400
/** 翻卡特效清理时长（ms） */
const FX_CLEAR_MS = EXIT_MS + 80
/** 首次悬停提示只出现一次 */
const HINT_KEY = 'sg-auto-stack-hint'

/** 项目既有缓动约定（与 index.css 的对话框一致） */
const EASE_OUT: [number, number, number, number] = [0.16, 1, 0.3, 1]
/** 收回牌堆用 iOS drawer 曲线（回到原位属于「移动」，不是进场） */
const EASE_SETTLE: [number, number, number, number] = [0.32, 0.72, 0, 1]
/** 背后卡片的扇形姿态：轻微左右错开 + 旋转，像手里摊开的一叠卡 */
const FAN = [
  { x: 0, y: 0, rotate: 0, scale: 1 },
  { x: 5, y: -PEEK, rotate: 1.4, scale: 0.97 },
  { x: -5, y: -PEEK * 2, rotate: -1.4, scale: 0.94 },
]
/** 卡槽补位：带一点（约 3%）回弹，不是弹床 */
const SLOT_SPRING = { type: 'spring', stiffness: 320, damping: 30 } as const
/** 从牌堆底层抽到顶层：稍软，末速慢下来像被手放上去 */
const ENTER_SPRING = { type: 'spring', stiffness: 300, damping: 26 } as const

function parseHHMM(s?: string): number {
  if (!s) return NaN
  const m = s.match(/^(\d{1,2}):(\d{2})$/)
  if (!m) return NaN
  return Number(m[1]) * 60 + Number(m[2])
}

/** 4px 活动轮廓：按 24h 比例铺当天时间线（无时间线时退化为分类条数比例） */
function ActivityBand({ segments, categories }: { segments: TimelineSegment[]; categories: Array<{ category: string; count: number }> }) {
  if (segments.length > 0) {
    return (
      <div className="relative h-1 w-full overflow-hidden rounded-full bg-subtle" aria-hidden>
        {segments.map((s, i) => {
          const st = parseHHMM(s.start)
          const en = parseHHMM(s.end)
          const from = Number.isNaN(st) ? 0 : Math.max(0, Math.min(1440, st))
          const to = Number.isNaN(en) ? Math.min(1440, from + 60) : Math.max(from + 1, Math.min(1440, en))
          return (
            <span
              key={`${s.start}-${s.end}-${i}`}
              className="absolute top-0 h-full opacity-80"
              style={{
                left: `${(from / 1440) * 100}%`,
                width: `${Math.max(((to - from) / 1440) * 100, 1.2)}%`,
                background: CATEGORY_COLOR[s.category] ?? '#94a3b8',
              }}
            />
          )
        })}
      </div>
    )
  }
  const total = categories.reduce((sum, c) => sum + c.count, 0)
  if (total === 0) return <div className="h-1 w-full rounded-full bg-subtle" aria-hidden />
  return (
    <div className="flex h-1 w-full overflow-hidden rounded-full bg-subtle" aria-hidden>
      {categories.map((c) => (
        <span
          key={c.category}
          className="h-full opacity-80"
          style={{
            width: `${(c.count / total) * 100}%`,
            background: (CATEGORY_COLOR as Record<string, string>)[c.category] ?? '#d1d5db',
          }}
        />
      ))}
    </div>
  )
}

/** 一日摘要卡：日期 + 星期、状态徽章、两行概要、活动轮廓、记录条数/字数 */
function DayCardFace({ report }: { report: Report }) {
  const meta = useMemo(() => parseAutoDaily(report.contentMarkdown), [report.contentMarkdown])
  const draft = report.status === 'draft'
  const today = report.dateRange.start === todayKey()
  const words = wordCount(report.contentMarkdown)
  return (
    <div className="flex h-full flex-col px-4 pb-3 pt-3.5">
      <div className="flex items-center gap-2">
        <span className="text-[17px] font-semibold leading-6 text-ink-900">{autoDayLabel(report.dateRange.start)}</span>
        {draft ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2 py-0.5 text-[11px] font-medium leading-4 text-amber">
            <span className="relative flex h-1.5 w-1.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-amber opacity-60" />
              <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-amber" />
            </span>
            {today ? '今天 · 更新中' : '草稿'}
          </span>
        ) : (
          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-medium leading-4 text-emerald-700">已截稿</span>
        )}
      </div>
      <p className="mt-2 line-clamp-2 text-body leading-5 text-ink-500">
        {meta.summary || '今天还没有可汇总的记录，开始记录后这里会自动补上'}
      </p>
      <div className="mt-3">
        <ActivityBand segments={meta.segments} categories={meta.categories} />
      </div>
      <div className="mt-auto flex items-center gap-3 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
        <span>{meta.records !== null ? `${fmtNum(meta.records)} 条记录` : '记录待生成'}</span>
        <span className="font-display">{fmtNum(words)} 字</span>
      </div>
    </div>
  )
}

interface AutoReportStackProps {
  /** 自动记录日报（任意顺序，组件内部按日期新→旧排序） */
  reports: Report[]
  onOpen: (report: Report) => void
  className?: string
}

/**
 * 自动日报收录 — 微信相册式卡片堆（reports.md 收录形态）。
 *
 * 手感 / 动效约定（2026-10-26 二轮，参考 Appllama「animated-card-stack」与 CleverUI「Stack Shuffle Card」）：
 * - 滚轮**一格严格换一张**（离散事件 ≥ WHEEL_NOTCH 记一格；触控板才累计），rAF 按帧提交，不丢格。
 * - **向下（更早）**：顶卡被抽出 —— 先微微抬起并向右侧摆出，再缩到背后卡的扇形位置（z 层上以高 z 覆盖全程，
 *   落点正好是背后卡的露出位置）同时淡出 → 读起来就是「抽出后放回牌堆底层」；其余卡用 spring 补位。
 * - **向上（更晚）**：下一张从背后卡的位置（略高、略小、带背景扇形角度）被抽出来，spring 落到顶层；
 *   其余卡同步下沉。不再用「横向滑出」的假动作。
 * - 到两端不接管滚轮，让页面自然滚动；prefers-reduced-motion 时退化成立即切换。
 */
export default function AutoReportStack({ reports, onOpen, className }: AutoReportStackProps) {
  const days = useMemo(() => sortAutoDays(reports), [reports])
  const total = days.length
  const reduce = useReducedMotion()
  const [day, setDay] = useState<string | null>(null)
  const [hover, setHover] = useState(false)
  const [hint, setHint] = useState(false)
  /** 向下翻：被抽出的旧顶卡（盖在最上层飞回牌堆） */
  const [exitFx, setExitFx] = useState<{ report: Report; seq: number } | null>(null)
  /** 向上翻：从牌堆抽出来的新顶卡 id（挂载时从背后位置落位） */
  const [enterId, setEnterId] = useState<string | null>(null)
  const [hintSeen, setHintSeen] = useState(() => {
    try {
      return localStorage.getItem(HINT_KEY) === '1'
    } catch {
      return true
    }
  })
  const hintTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fxTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const exitSeq = useRef(0)
  const rafRef = useRef<number | null>(null)
  const targetRef = useRef<number | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const touchRef = useRef<{ x: number; y: number } | null>(null)

  const index = useMemo(() => {
    if (!day) return 0
    const i = days.findIndex((r) => r.dateRange.start === day)
    return i < 0 ? 0 : i
  }, [days, day])
  const current = days[index]

  // 事件回调里读最新位置，但监听器只注册一次
  const posRef = useRef({ index, total })
  useEffect(() => {
    posRef.current = { index, total }
  }, [index, total])

  /* ---------- 翻卡：按帧提交；特效只对「单步」翻卡播放，快速连滚时不叠特效 ---------- */
  const commit = useCallback(() => {
    rafRef.current = null
    const target = targetRef.current
    targetRef.current = null
    if (target === null) return
    const { index: from, total: n } = posRef.current
    const next = Math.max(0, Math.min(n - 1, target))
    if (next === from) return
    const dir = next > from ? 1 : -1
    if (!reduce) {
      if (fxTimer.current) clearTimeout(fxTimer.current)
      if (Math.abs(next - from) === 1) {
        if (dir === 1) {
          // 向下：旧顶卡从右侧抽出 → 放回牌堆底层（固定从右侧翻）
          const seq = ++exitSeq.current
          setExitFx({ report: days[from], seq })
          setEnterId(null)
        } else {
          // 向上：新顶卡从牌堆底层抽出来
          ++exitSeq.current
          setExitFx(null)
          setEnterId(days[next].id)
        }
        fxTimer.current = setTimeout(() => {
          setExitFx(null)
          setEnterId(null)
        }, FX_CLEAR_MS)
      } else {
        setExitFx(null)
        setEnterId(null)
      }
    }
    posRef.current = { index: next, total: n }
    setDay(days[next].dateRange.start)
  }, [days, reduce])

  const queueFlip = useCallback(
    (dir: 1 | -1) => {
      const totalNow = posRef.current.total
      const base = targetRef.current ?? posRef.current.index
      const next = base + dir
      if (next < 0 || next >= totalNow) return false
      targetRef.current = next
      if (rafRef.current === null) rafRef.current = requestAnimationFrame(commit)
      return true
    },
    [commit],
  )

  useEffect(
    () => () => {
      if (rafRef.current !== null) cancelAnimationFrame(rafRef.current)
      if (hintTimer.current) clearTimeout(hintTimer.current)
      if (fxTimer.current) clearTimeout(fxTimer.current)
    },
    [],
  )

  /* ---------- 首次悬停提示（只出现一次） ---------- */
  const showHint = useCallback(() => {
    if (hintSeen || total <= 1) return
    if (typeof window !== 'undefined' && !window.matchMedia('(pointer: fine)').matches) return
    setHintSeen(true)
    try {
      localStorage.setItem(HINT_KEY, '1')
    } catch {
      /* ignore */
    }
    setHint(true)
    if (hintTimer.current) clearTimeout(hintTimer.current)
    hintTimer.current = setTimeout(() => setHint(false), 2800)
  }, [hintSeen, total])

  /* ---------- 滚轮翻卡（原生监听 + passive:false；React 的 onWheel 挂在根节点是 passive，preventDefault 无效） ---------- */
  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    let acc = 0
    let lastTs = 0
    const handler = (e: WheelEvent) => {
      const { index: from, total: n } = posRef.current
      if (n <= 1) return
      const dy = wheelDeltaPx(e)
      if (dy === 0) return
      const dir: 1 | -1 = dy > 0 ? 1 : -1 // 向下滚 = 往更早
      const base = targetRef.current ?? from
      // 两端：不接管事件，让页面恢复自然滚动
      if (base + dir < 0 || base + dir >= n) {
        acc = 0
        return
      }
      e.preventDefault()
      const now = performance.now()
      // 停顿超过 260ms 视为新的一段滚动，清掉累计
      if (now - lastTs > 260) acc = 0
      lastTs = now
      // 鼠标滚轮：一次事件＝一格（不管这格是 100 还是 120），严格一张
      if (Math.abs(dy) >= WHEEL_NOTCH) {
        acc = 0
        queueFlip(dir)
        return
      }
      // 触控板 / 平滑滚轮：累计到 WHEEL_STEP 才换一张
      acc += dy
      if (Math.abs(acc) >= WHEEL_STEP) {
        acc = 0
        queueFlip(dir)
      }
    }
    el.addEventListener('wheel', handler, { passive: false })
    return () => el.removeEventListener('wheel', handler)
  }, [queueFlip])

  if (total === 0 || !current) return null

  const layers = days.slice(index, index + 3)
  const hoverLift = hover && !reduce

  return (
    <div
      ref={containerRef}
      role="group"
      tabIndex={0}
      aria-label={`自动日报收录，共 ${total} 天，当前 ${autoDayLabel(current.dateRange.start)}，${
        current.status === 'draft' ? '今天更新中' : '已截稿'
      }。上下方向键切换日期，回车展开`}
      onKeyDown={(e) => {
        if (e.key === 'ArrowDown') {
          e.preventDefault()
          queueFlip(1)
        } else if (e.key === 'ArrowUp') {
          e.preventDefault()
          queueFlip(-1)
        } else if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault()
          onOpen(current)
        }
      }}
      onMouseEnter={() => {
        setHover(true)
        showHint()
      }}
      onMouseLeave={() => {
        setHover(false)
        setHint(false)
      }}
      onTouchStart={(e) => {
        const t = e.touches[0]
        if (t) touchRef.current = { x: t.clientX, y: t.clientY }
      }}
      onTouchEnd={(e) => {
        const s = touchRef.current
        touchRef.current = null
        const t = e.changedTouches[0]
        if (!s || !t) return
        const dx = t.clientX - s.x
        const dy = t.clientY - s.y
        // 横滑超过 40px 且明显大于纵向位移才翻卡（纵向留给页面滚动）
        if (Math.abs(dx) < 40 || Math.abs(dx) < Math.abs(dy) * 1.2) return
        queueFlip(dx < 0 ? 1 : -1) // 左滑 = 往更早
      }}
      style={{ height: CARD_H + PEEK * 2, touchAction: 'pan-y' }}
      className={cn(
        'relative w-[370px] max-w-full select-none rounded-xl outline-none',
        'focus-visible:ring-[3px] focus-visible:ring-brand-100',
        className,
      )}
    >
      <span className="sr-only" aria-live="polite">
        {autoDayLabel(current.dateRange.start)}
      </span>

      {/* 卡片堆：depth 0 顶层。背后卡做轻微扇形（左右错开 + 旋转），补位走 spring */}
      {layers.map((report, depth) => {
        const top = depth === 0
        const fan = FAN[Math.min(depth, 2)]
        const entering = !reduce && enterId === report.id
        return (
          <motion.div
            key={report.id}
            initial={
              entering
                ? { y: -PEEK * 2 - 20, x: FAN[2].x, rotate: FAN[2].rotate * 1.6, scale: 0.9, opacity: 0.7 }
                : false
            }
            animate={{
              x: fan.x,
              y: fan.y - (hoverLift && top ? 4 : 0),
              rotate: fan.rotate,
              scale: fan.scale,
              opacity: 1 - depth * 0.16,
            }}
            transition={entering ? ENTER_SPRING : SLOT_SPRING}
            style={{
              top: PEEK * 2,
              height: CARD_H,
              zIndex: 10 - depth,
              transformOrigin: 'top center',
              willChange: 'transform',
            }}
            className={cn(
              'absolute inset-x-0 rounded-lg border border-line bg-surface shadow-card',
              top ? 'cursor-pointer' : 'pointer-events-none',
            )}
            aria-hidden={!top}
            onClick={top ? () => onOpen(report) : undefined}
          >
            <DayCardFace report={report} />
          </motion.div>
        )
      })}

      {/* 向下翻：旧顶卡被抽出 → 抬起来向一侧摆出 → 缩回背后卡的扇形位置并淡出（收回底层） */}
      {exitFx && !reduce && (
        <motion.div
          key={exitFx.seq}
          initial={{ x: 0, y: hover ? -4 : 0, rotate: 0, scale: 1, opacity: 1 }}
          animate={{
            x: [0, 34, FAN[2].x, FAN[2].x],
            y: [hover ? -4 : 0, -34, FAN[2].y, FAN[2].y],
            rotate: [0, 8, FAN[2].rotate, FAN[2].rotate],
            scale: [1, 1.02, FAN[2].scale, FAN[2].scale],
            opacity: [1, 1, 0.94, 0],
          }}
          transition={{ duration: EXIT_MS / 1000, times: [0, 0.42, 0.8, 1], ease: [EASE_OUT, EASE_SETTLE, 'linear'] }}
          onAnimationComplete={() => {
            setExitFx((g) => (g && g.seq === exitFx.seq ? null : g))
          }}
          className="pointer-events-none absolute inset-x-0 rounded-lg border border-line bg-surface shadow-pop"
          style={{ top: PEEK * 2, height: CARD_H, zIndex: 40, transformOrigin: 'top center' }}
          aria-hidden
        >
          <DayCardFace report={exitFx.report} />
        </motion.div>
      )}

      {/* 展开胶囊（微信相册同位置：右下角） */}
      <button
        type="button"
        onClick={() => onOpen(current)}
        aria-label={`展开收录，共 ${total} 天`}
        className="absolute bottom-3 right-3 z-50 inline-flex h-7 items-center gap-1 rounded-full bg-black/55 px-2.5 text-xs font-medium text-white shadow-sm backdrop-blur transition-colors duration-150 hover:bg-black/70"
      >
        <ChevronUp size={13} />
        展开 {total}
      </button>

      {/* 首次悬停提示 */}
      <AnimatePresence>
        {hint && (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16 }}
            className="pointer-events-none absolute -top-8 right-0 z-30 whitespace-nowrap rounded-full bg-black/80 px-2.5 py-1 text-xs text-white shadow-pop"
          >
            滚轮切换日期 · 点击展开
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
