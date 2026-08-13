import { useEffect, useState } from 'react'
import { motion, useMotionValue, useSpring, useTransform } from 'framer-motion'
import { Timer, Play, Pause, Square, Check, ChevronsLeft } from 'lucide-react'
import { usePomodoroStore, getElapsedSeconds } from '@/store/usePomodoroStore'
import type { PomodoroSession } from '@/types'
import { notify } from '@/lib/toast'
import { isToday } from '@/lib/date'
import { cn } from '@/lib/utils'

/**
 * 首页番茄钟卡：独立可交互组件，不跳转任何页面。
 *
 * 双卡面 3D 翻转（rotateY，整卡翻转）+ 计时面右侧「滑出」控制条：
 *   卡面 A（空闲：时长/任务名/开始）──开始专注──▶ 卡面 B（计时：大环 + 大字时间）
 *   卡面 B 鼠标靠近右缘时，控制条（暂停/继续 · 停止）从右缘滑出（useSpring 阻尼）；
 *   点停止 → 3D 翻转回卡面 A；自然到点 → toast 提示并停在卡面 B（已完成态），点击卡面返回
 *
 * 翻转实现：只旋转 0°↔180°，前槽固定放卡面 A、后槽固定放卡面 B（内容永不交换），
 * 无半程换槽、无 busy 标记。上一版三卡面方案依赖 onAnimationComplete 在 90° 半程
 * 换槽，React 19 渲染批处理下该回调可能被重复触发，累计旋转角被多推进 180°
 * （停止后再次开始时又翻回空闲面，而会话已在运行，只有重挂载才恢复）——
 * 双卡面 + 内容固定从结构上消除了这个问题。
 *
 * 控制条滑出：曾尝试复刻 canvas-ui Peel 的 WebGL 卷曲效果（curl/bow/shine），
 * 视觉与性能不达标，回退为按钮层从右缘滑入的轻量方案。
 */
const PRESETS = [15, 20, 25, 30, 45]
/** 完整翻转时长（秒） */
const FLIP_DURATION = 0.4
const FLIP_EASE: [number, number, number, number] = [0.16, 1, 0.3, 1]
/** 控制条宽度（px），闭合时整体滑出卡片右缘外 */
const PEEL_OPEN_C = 115
/** 指针距右缘超过该距离（px）时控制条完全闭合 */
const PEEL_REACH = 195

type Face = 'idle' | 'timer'

export default function PomodoroCard() {
  const activeSessionId = usePomodoroStore((s) => s.activeSessionId)
  const sessions = usePomodoroStore((s) => s.sessions)
  const defaultMinutes = usePomodoroStore((s) => s.defaultMinutes)
  const setDefaultMinutes = usePomodoroStore((s) => s.setDefaultMinutes)
  const lastTaskName = usePomodoroStore((s) => s.lastTaskName)
  const setLastTaskName = usePomodoroStore((s) => s.setLastTaskName)
  const createSession = usePomodoroStore((s) => s.createSession)
  const startSession = usePomodoroStore((s) => s.startSession)
  const pauseSession = usePomodoroStore((s) => s.pauseSession)
  const resumeSession = usePomodoroStore((s) => s.resumeSession)
  const cancelSession = usePomodoroStore((s) => s.cancelSession)
  const checkAndComplete = usePomodoroStore((s) => s.checkAndComplete)

  const [taskName, setTaskName] = useState(lastTaskName)
  const [minutes, setMinutes] = useState(defaultMinutes)
  const [custom, setCustom] = useState('')

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null

  // 完成/取消后 activeSessionId 置空，但卡面还需展示最后状态 → 用 state 兜底展示（在事件回调中更新）
  const [lastSession, setLastSession] = useState<PomodoroSession | null>(activeSession)
  const displaySession = activeSession ?? lastSession
  // 运行/暂停判断以 store 实时会话为准（停止后兜底副本不会让计时 interval 空转）
  const isRunning = activeSession?.status === 'running'
  const isPaused = activeSession?.status === 'paused'
  const isCompleted = displaySession?.status === 'completed'

  // ═══ 3D 翻转状态机 ═══
  // flipped：false = 卡面 A（前槽 0°）可见；true = 卡面 B（后槽 180°）可见。
  // 两槽内容固定不交换，动画只在 0°↔180° 之间来回；刷新时若会话进行中直接落在 B 面。
  const [flipped, setFlipped] = useState(!!activeSessionId)
  const flipTo = (target: Face) => setFlipped(target === 'timer')

  // ═══ 控制条滑出 ═══
  // peel：0~1 目标值（指针距右缘越近越大）；springPeel 阻尼跟随；slideX 换算滑出位移。
  const peel = useMotionValue(0)
  const springPeel = useSpring(peel, { stiffness: 260, damping: 34 })
  const slideX = useTransform(springPeel, (v) => (1 - v) * PEEL_OPEN_C)
  const [peelOpen, setPeelOpen] = useState(false)
  const closePeel = () => {
    peel.set(0)
    setPeelOpen(false)
  }

  // 剩余时间/进度
  const elapsedSeconds = displaySession ? getElapsedSeconds(displaySession) : 0
  const totalSeconds = (displaySession?.targetMinutes ?? minutes) * 60
  const remainingSeconds = Math.max(0, totalSeconds - elapsedSeconds)
  const progress = totalSeconds > 0 ? Math.min(1, elapsedSeconds / totalSeconds) : 0
  const mm = String(Math.floor(remainingSeconds / 60)).padStart(2, '0')
  const ss = String(Math.floor(remainingSeconds % 60)).padStart(2, '0')

  const todayCompleted = sessions.filter(
    (s) => isToday(s.createdAt) && s.status === 'completed',
  ).length

  // 每秒刷新进度 + 到点判定（与 store 的 checkAndComplete 共用，保证在首页也能正常「完成」）
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!isRunning) return
    const i = setInterval(() => {
      const done = checkAndComplete()
      if (done) {
        setLastSession(done)
        // 完成态不滑出控制条
        peel.set(0)
        setPeelOpen(false)
        notify.success(`番茄钟完成！${done.taskName} ✓`)
      } else {
        setTick((t) => t + 1)
      }
    }, 1000)
    return () => clearInterval(i)
  }, [isRunning, checkAndComplete, peel])

  const handleStart = () => {
    const name = taskName.trim() || '专注'
    setLastTaskName(name)
    setDefaultMinutes(minutes)
    const session = createSession(name, minutes)
    startSession(session.id)
    setLastSession(session)
    closePeel()
    flipTo('timer')
  }

  const handlePause = () => {
    if (!displaySession) return
    pauseSession(displaySession.id)
  }

  const handleResume = () => {
    if (!displaySession) return
    resumeSession(displaySession.id)
  }

  const handleStop = () => {
    if (!displaySession) return
    // 先记下已停止副本：activeSessionId 置空后，翻转前半程卡面 B 展示冻结时间 + 「已停止」
    setLastSession({ ...displaySession, status: 'cancelled' as const })
    cancelSession(displaySession.id)
    closePeel()
    flipTo('idle')
  }

  const stroke = isCompleted ? 'var(--ok)' : isPaused ? 'var(--amber)' : 'var(--brand-500)'

  /* ═══ 卡面 A：空闲（时长预设/自定义 + 任务名 + 开始） ═══ */
  const idleFace = (
    <div className="flex h-full flex-col justify-between p-5">
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
          <Timer size={14} className="text-brand-500" />
          番茄钟
        </h3>
        {todayCompleted > 0 && (
          <span className="flex items-center gap-1 text-xs font-medium text-ok">
            <Check size={11} />
            今日 {todayCompleted} 个
          </span>
        )}
      </div>

      {/* 时长预设 + 自定义 */}
      <div className="flex flex-wrap items-center gap-1">
        {PRESETS.map((m) => (
          <button
            key={m}
            onClick={() => { setMinutes(m); setCustom('') }}
            className={cn(
              'rounded-full px-2 py-0.5 text-xs font-medium transition-colors',
              minutes === m && !custom
                ? 'bg-brand-50 text-brand-700 ring-1 ring-inset ring-brand-200'
                : 'bg-subtle text-ink-500 hover:bg-line hover:text-ink-700',
            )}
          >
            {m}
          </button>
        ))}
        <input
          value={custom}
          onChange={(e) => {
            const v = e.target.value.replace(/\D/g, '').slice(0, 3)
            setCustom(v)
            const n = parseInt(v)
            if (n > 0 && n <= 180) setMinutes(n)
          }}
          placeholder="自定义"
          title="自定义分钟数"
          className="h-6 w-14 rounded-full border border-dashed border-line-strong bg-surface px-2 text-center text-xs text-ink-700 outline-none transition-[border-color,box-shadow] placeholder:text-ink-300 focus:border-brand-400 focus:shadow-[0_0_0_3px_var(--brand-100)]"
        />
      </div>

      {/* 任务名 + 开始 */}
      <div className="flex items-center gap-2">
        <input
          value={taskName}
          onChange={(e) => setTaskName(e.target.value)}
          placeholder="任务名（可选）…"
          maxLength={30}
          className="h-7 min-w-0 flex-1 rounded-md border border-line bg-subtle px-2.5 text-body text-ink-900 outline-none transition-[border-color,box-shadow] placeholder:text-ink-400 focus:border-brand-400 focus:shadow-[0_0_0_3px_var(--brand-100)]"
        />
        <button
          onClick={handleStart}
          className="flex h-7 shrink-0 items-center gap-1 rounded-md bg-brand-500 px-3 text-sm font-medium text-white transition-colors hover:bg-brand-600"
        >
          <Play size={12} />
          开始专注
        </button>
      </div>
    </div>
  )

  /* ═══ 卡面 B：计时（大环 + 大字时间；已完成态整面可点返回） ═══ */
  const timerFace = (
    <div
      className={cn('relative h-full w-full', isCompleted && 'cursor-pointer')}
      onPointerMove={(e) => {
        if (isCompleted) return
        // 距右缘越近，滑出目标值越大（0 闭合 → 1 全开）
        const u = e.currentTarget.getBoundingClientRect().right - e.clientX
        const t = Math.min(1, Math.max(0, 1 - u / PEEL_REACH))
        peel.set(t)
        setPeelOpen((prev) => ((t > 0.5) === prev ? prev : t > 0.5))
      }}
      onPointerLeave={isCompleted ? undefined : closePeel}
      role={isCompleted ? 'button' : undefined}
      tabIndex={isCompleted ? 0 : undefined}
      onClick={isCompleted ? () => flipTo('idle') : undefined}
      onKeyDown={
        isCompleted
          ? (e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault()
                flipTo('idle')
              }
            }
          : undefined
      }
    >
      {/* 静态计时面 */}
      <div className="flex h-full w-full select-none items-center gap-4 p-4">
        {/* 大进度环：中心显示剩余分钟数 + 状态小图标 */}
        <div className="relative shrink-0">
          <svg width="92" height="92" viewBox="0 0 92 92" className="-rotate-90">
            <circle cx="46" cy="46" r="42" fill="none" stroke="var(--bg-subtle)" strokeWidth="6" />
            <circle
              cx="46" cy="46" r="42" fill="none"
              stroke={stroke}
              strokeWidth="6"
              strokeLinecap="round"
              strokeDasharray={2 * Math.PI * 42}
              strokeDashoffset={2 * Math.PI * 42 * (1 - progress)}
              className="transition-all duration-1000 ease-linear"
            />
          </svg>
          <div className="absolute inset-0 flex flex-col items-center justify-center">
            {isPaused ? (
              <Pause size={13} className="text-amber" />
            ) : isCompleted ? (
              <Check size={13} className="text-ok" />
            ) : (
              <Play size={13} className="text-brand-500" />
            )}
            <span className="mt-0.5 text-base font-bold leading-none text-ink-900 tabular-nums">{mm}</span>
          </div>
        </div>

        <div className="min-w-0 flex-1">
          <p className="text-4xl font-bold leading-none tracking-tight text-ink-900 tabular-nums">
            {mm}<span className="mx-0.5 text-ink-300">:</span>{ss}
          </p>
          <p className="mt-1.5 flex items-center gap-1.5 truncate text-sm text-ink-500">
            {isRunning && <span className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-red" />}
            <span className="truncate">{displaySession?.taskName ?? ''}</span>
            <span className="shrink-0 text-ink-300">·</span>
            <span className="shrink-0">{isRunning ? '进行中' : isPaused ? '已暂停' : isCompleted ? '已完成' : '已停止'}</span>
          </p>
          <p className="mt-1 truncate text-xs text-ink-400">
            {isRunning ? '悬停右侧 · 露出暂停/停止' : isPaused ? '已暂停 · 悬停右侧继续/停止' : isCompleted ? '已完成 · 点击卡面返回' : '已停止'}
          </p>
        </div>
      </div>

      {/* 控制条：从右缘滑入（两个圆形图标按钮：暂停/继续 + 停止） */}
      {!isCompleted && (
        <motion.div
          style={{ x: slideX }}
          className={cn(
            'absolute inset-y-0 right-0 flex w-14 flex-col items-center justify-center gap-3',
            peelOpen ? 'pointer-events-auto' : 'pointer-events-none',
          )}
        >
          {/* 折叠线投影：滑出的控制条与计时面交界有深度 */}
          <div className="pointer-events-none absolute inset-y-0 left-0 w-3 bg-gradient-to-r from-black/25 to-transparent" />
          {isPaused ? (
            <button
              onClick={handleResume}
              title="继续"
              aria-label="继续"
              className="flex h-10 w-10 items-center justify-center rounded-full bg-brand-500 text-white shadow-btn transition-[background-color,box-shadow,transform] hover:bg-brand-600 hover:shadow-btn-hover"
            >
              <Play size={15} className="ml-0.5" />
            </button>
          ) : (
            <button
              onClick={handlePause}
              title="暂停"
              aria-label="暂停"
              className="flex h-10 w-10 items-center justify-center rounded-full bg-brand-500 text-white shadow-btn transition-[background-color,box-shadow,transform] hover:bg-brand-600 hover:shadow-btn-hover"
            >
              <Pause size={15} />
            </button>
          )}
          <button
            onClick={handleStop}
            title="停止"
            aria-label="停止"
            className="flex h-10 w-10 items-center justify-center rounded-full bg-red-soft text-red shadow-btn transition-[background-color,box-shadow,transform] hover:bg-red/15 hover:shadow-btn-hover"
          >
            <Square size={13} />
          </button>
        </motion.div>
      )}

      {/* 滑出提示：右缘小箭头，控制条滑出后淡出 */}
      {!isCompleted && (
        <div
          className={cn(
            'pointer-events-none absolute right-1.5 top-1/2 -translate-y-1/2 text-ink-300 transition-opacity duration-200',
            peelOpen ? 'opacity-0' : 'opacity-100',
          )}
        >
          <ChevronsLeft size={14} />
        </div>
      )}
    </div>
  )

  return (
    <motion.section
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: 0.48, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="col-span-12 h-32 sm:col-span-6 xl:col-span-3"
    >
      {/* 透视容器：翻转的是整张卡片（边框/背景/阴影都在 motion.div 上，随翻转一起转） */}
      <div className="h-full w-full" style={{ perspective: 1100 }}>
        <motion.div
          className="relative h-full w-full rounded-lg border border-line bg-surface shadow-card transition-shadow hover:shadow-hover"
          style={{ transformStyle: 'preserve-3d' }}
          animate={{ rotateY: flipped ? 180 : 0 }}
          transition={{ duration: FLIP_DURATION, ease: FLIP_EASE }}
        >
          {/* 前槽（0°）：卡面 A（空闲），内容固定 */}
          <div
            aria-hidden={flipped}
            inert={flipped}
            className="absolute inset-0 overflow-hidden rounded-lg text-left [-webkit-backface-visibility:hidden] [backface-visibility:hidden]"
          >
            {idleFace}
          </div>
          {/* 后槽（180°）：卡面 B（计时 + 滑出控制条），内容固定 */}
          <div
            aria-hidden={!flipped}
            inert={!flipped}
            className="absolute inset-0 overflow-hidden rounded-lg text-left [transform:rotateY(180deg)] [-webkit-backface-visibility:hidden] [backface-visibility:hidden]"
          >
            {timerFace}
          </div>
        </motion.div>
      </div>
    </motion.section>
  )
}
