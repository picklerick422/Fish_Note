import { useState, useCallback, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Play, Pause, Square, ListTodo, Clock, CheckCircle2, Flame } from 'lucide-react'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { usePomodoroStore, getElapsedSeconds } from '@/store/usePomodoroStore'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useNotesStore } from '@/store/useNotesStore'

const PRESETS = [15, 25, 30, 45, 60]

export default function PomodoroTab() {
  const sessions = usePomodoroStore((s) => s.sessions)
  const activeSessionId = usePomodoroStore((s) => s.activeSessionId)
  const createSession = usePomodoroStore((s) => s.createSession)
  const startSession = usePomodoroStore((s) => s.startSession)
  const pauseSession = usePomodoroStore((s) => s.pauseSession)
  const resumeSession = usePomodoroStore((s) => s.resumeSession)
  const completeSession = usePomodoroStore((s) => s.completeSession)
  const cancelSession = usePomodoroStore((s) => s.cancelSession)

  const studyPlans = useIELTSStore((s) => s.studyPlans)
  const notes = useNotesStore((s) => s.notes)

  const [taskName, setTaskName] = useState('')
  const [targetMinutes, setTargetMinutes] = useState(25)
  const [customMinutes, setCustomMinutes] = useState('')
  const [showTaskPicker, setShowTaskPicker] = useState(false)
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null
  const isRunning = activeSession?.status === 'running'
  const isPaused = activeSession?.status === 'paused'

  // 可关联的任务
  const availableTasks = (() => {
    const tasks: Array<{ text: string; id?: string }> = []
    for (const note of notes) {
      if (note.planItems) {
        for (const item of note.planItems) {
          if (!item.done) tasks.push({ text: item.text, id: item.id })
        }
      }
    }
    for (const plan of studyPlans) {
      for (const item of plan.items) {
        if (!item.done && !tasks.some((t) => t.id === item.id)) {
          tasks.push({ text: item.text, id: item.id })
        }
      }
    }
    return tasks.slice(0, 15)
  })()

  // 每秒重渲染（时间基于 startedAt 时间戳动态计算）
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!isRunning || !activeSession) return
    intervalRef.current = setInterval(() => {
      setTick((t) => t + 1)
      const s = usePomodoroStore.getState().sessions.find((ses) => ses.id === activeSession.id)
      if (!s) return
      if (getElapsedSeconds(s) >= s.targetMinutes * 60) {
        completeSession(s.id)
        if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null }
        notify.success(`番茄钟完成！${s.taskName} ✓`)
      }
    }, 1000)
    return () => { if (intervalRef.current) clearInterval(intervalRef.current) }
  }, [isRunning, activeSession?.id, completeSession])

  const handleStart = useCallback(() => {
    const name = taskName.trim() || '专注学习'
    const mins = targetMinutes
    const session = createSession(name, mins)
    startSession(session.id)
  }, [taskName, targetMinutes, createSession, startSession])

  const elapsedSeconds = activeSession ? getElapsedSeconds(activeSession) : 0
  const totalSeconds = (activeSession?.targetMinutes || targetMinutes) * 60
  const remainingSeconds = Math.max(0, totalSeconds - elapsedSeconds)
  const progress = totalSeconds > 0 ? Math.min(1, elapsedSeconds / totalSeconds) : 0
  const min = Math.floor(remainingSeconds / 60)
  const sec = Math.floor(remainingSeconds % 60)

  const todaySessions = sessions.filter((s) => s.createdAt.slice(0, 10) === new Date().toISOString().slice(0, 10))
  const todayCompleted = todaySessions.filter((s) => s.status === 'completed').length
  const todayTotalMin = todaySessions.reduce((acc, s) => acc + (s.status === 'completed' ? s.targetMinutes : 0), 0)

  // 大号计时器参数
  const SIZE = 280
  const R = 122
  const circumference = 2 * Math.PI * R
  const strokeColor = isRunning ? 'var(--brand-500)' : isPaused ? 'var(--amber)' : 'var(--ai-500)'

  /* ═══ 左侧：计时器 ═══ */
  const timerColumn = (
    <div className="flex shrink-0 flex-col items-center gap-5">
      <div className="relative flex items-center justify-center">
        <svg width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} className="-rotate-90">
          <circle cx={SIZE / 2} cy={SIZE / 2} r={R} fill="none" stroke="var(--bg-subtle)" strokeWidth="7" />
          <motion.circle
            cx={SIZE / 2} cy={SIZE / 2} r={R} fill="none"
            stroke={strokeColor}
            strokeWidth="7" strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - progress)}
            transition={{ duration: 0.5, ease: 'easeOut' }}
          />
        </svg>

        <div className="absolute inset-0 flex flex-col items-center justify-center">
          {activeSession ? (
            <>
              <span className="flex items-baseline text-[56px] font-bold leading-none tabular-nums tracking-tight text-ink-900">
                {String(min).padStart(2, '0')}
                <span className={cn('mx-1 text-ink-300 transition-opacity duration-500', isRunning && 'opacity-40')}>
                  :
                </span>
                {String(sec).padStart(2, '0')}
              </span>
              <span className="mt-2 max-w-[180px] truncate text-[14px] font-medium text-ink-500">
                {activeSession.taskName}
              </span>
              <span className="mt-0.5 text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
                {isRunning ? '进行中' : isPaused ? '已暂停' : ''} · {activeSession.targetMinutes} 分钟
              </span>
            </>
          ) : (
            <>
              <span className="text-[56px] font-bold leading-none tabular-nums tracking-tight text-ink-300">
                00:00
              </span>
              <span className="mt-2 text-[14px] text-ink-400">准备开始</span>
              {todayCompleted > 0 && (
                <span className="mt-0.5 flex items-center gap-1 text-[12px] font-medium text-brand-600">
                  <Flame size={12} />今日已完成 {todayCompleted} 个番茄
                </span>
              )}
            </>
          )}
        </div>
      </div>

      {/* 控制按钮 */}
      <div className="flex items-center gap-3">
        {!activeSession ? (
          <button
            onClick={handleStart}
            disabled={!taskName.trim()}
            className="flex items-center gap-2 rounded-r-lg bg-brand-500 px-6 py-2.5 text-[14px] font-semibold text-white shadow-card transition-all hover:bg-brand-600 hover:shadow-hover disabled:opacity-40"
          >
            <Play size={16} /> 开始专注
          </button>
        ) : isRunning ? (
          <button
            onClick={() => activeSession && pauseSession(activeSession.id)}
            className="flex items-center gap-2 rounded-r-lg bg-amber px-5 py-2.5 text-[14px] font-semibold text-white shadow-card transition-all hover:bg-amber/90"
          >
            <Pause size={16} /> 暂停
          </button>
        ) : isPaused ? (
          <>
            <button
              onClick={() => activeSession && resumeSession(activeSession.id)}
              className="flex items-center gap-2 rounded-r-lg bg-brand-500 px-5 py-2.5 text-[14px] font-semibold text-white shadow-card transition-all hover:bg-brand-600"
            >
              <Play size={16} /> 继续
            </button>
            <button
              onClick={() => activeSession && cancelSession(activeSession.id)}
              className="flex items-center gap-2 rounded-r-lg bg-red-soft px-4 py-2.5 text-[14px] font-medium text-red transition-colors hover:bg-red-soft/70"
            >
              <Square size={15} /> 结束
            </button>
          </>
        ) : null}
      </div>
    </div>
  )

  /* ═══ 右侧：配置 / 记录 ═══ */
  const sideColumn = (
    <div className="flex min-w-0 flex-1 flex-col gap-5">
      {/* 配置卡片 */}
      <AnimatePresence>
        {!activeSession && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            className="overflow-hidden"
          >
            <div className="rounded-r-xl border border-line bg-surface p-5 shadow-card">
              <div className="mb-4 flex items-center gap-3">
                <span className="flex h-8 w-8 items-center justify-center rounded-[10px] bg-brand-50 text-brand-600">
                  <Clock size={16} />
                </span>
                <div>
                  <h3 className="text-[15px] font-semibold text-ink-900">专注配置</h3>
                  <p className="text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
                    设置任务名称与时长，开始一段专注
                  </p>
                </div>
              </div>

              {/* 任务输入 */}
              <div className="relative mb-3 flex items-center gap-2">
                <input
                  value={taskName}
                  onChange={(e) => setTaskName(e.target.value)}
                  placeholder="任务名称…"
                  className="flex-1 rounded-r-md border border-line bg-surface px-3.5 py-2.5 text-[14px] text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-400 focus:shadow-[0_0_0_3px_var(--brand-100)]"
                />
                <button
                  onClick={() => setShowTaskPicker(!showTaskPicker)}
                  className={cn(
                    'shrink-0 rounded-r-sm p-2 transition-colors',
                    showTaskPicker ? 'bg-brand-50 text-brand-600' : 'text-ink-400 hover:bg-subtle',
                  )}
                  title="关联计划任务"
                >
                  <ListTodo size={17} />
                </button>
              </div>

              <AnimatePresence>
                {showTaskPicker && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    className="overflow-hidden"
                  >
                    {availableTasks.length > 0 ? (
                      <div className="mb-3 max-h-40 space-y-0.5 overflow-y-auto rounded-r-md border border-line bg-surface p-1.5 shadow-pop">
                        {availableTasks.map((t, i) => (
                          <button
                            key={i}
                            onClick={() => { setTaskName(t.text); setShowTaskPicker(false) }}
                            className="block w-full truncate rounded-r-sm px-3 py-2 text-left text-[13px] text-ink-600 transition-colors hover:bg-subtle"
                          >
                            {t.text}
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="mb-3 rounded-r-md border border-line bg-subtle px-3 py-3 text-center text-[12px] text-ink-400">
                        暂无待办任务可关联
                      </div>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>

              {/* 时间预设 */}
              <div className="flex flex-wrap items-center gap-1.5">
                {PRESETS.map((m) => (
                  <button
                    key={m}
                    onClick={() => { setTargetMinutes(m); setCustomMinutes('') }}
                    className={cn(
                      'rounded-r-pill px-3.5 py-1.5 text-[13px] font-medium transition-colors',
                      targetMinutes === m && !customMinutes
                        ? 'bg-brand-100 text-brand-700 border border-brand-200'
                        : 'bg-subtle text-ink-500 hover:bg-line',
                    )}
                  >
                    {m} min
                  </button>
                ))}
                <input
                  value={customMinutes}
                  onChange={(e) => { setCustomMinutes(e.target.value); const n = parseInt(e.target.value); if (n > 0) setTargetMinutes(n) }}
                  placeholder="自定义"
                  className="w-[76px] rounded-r-pill border border-dashed border-line-strong bg-surface px-3 py-1.5 text-center text-[13px] text-ink-700 outline-none transition-colors focus:border-brand-400"
                />
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 今日记录 */}
      {todaySessions.length > 0 && (
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.28, delay: 0.1 }}
          className="rounded-r-xl border border-line bg-surface p-5 shadow-card"
        >
          <div className="mb-3 flex items-center justify-between">
            <h4 className="text-[13px] font-semibold text-ink-700">今日记录</h4>
            <span className="text-[12px] leading-[18px] tracking-[0.02em] text-ink-400">
              完成 {todayCompleted} 个 · 共 {todayTotalMin} min
            </span>
          </div>
          <div className="divide-y divide-line">
            {todaySessions.map((s) => {
              const sElapsed = getElapsedSeconds(s)
              const sTotal = s.targetMinutes * 60
              const sProgress = sTotal > 0 ? Math.min(1, sElapsed / sTotal) : 0
              return (
                <div
                  key={s.id}
                  className="flex items-center justify-between rounded-r-md px-2 py-2.5 transition-colors hover:bg-subtle"
                >
                  <span className={cn(
                    'flex min-w-0 flex-1 items-center gap-2 text-[13px]',
                    s.status === 'completed' ? 'text-ink-700' : 'text-ink-500',
                  )}>
                    {s.status === 'completed' ? (
                      <CheckCircle2 size={14} className="shrink-0 text-emerald-500" />
                    ) : s.status === 'running' ? (
                      <span className="flex h-2.5 w-2.5 shrink-0 rounded-full bg-brand-500 animate-pulse" />
                    ) : (
                      <Clock size={14} className="shrink-0 text-ink-300" />
                    )}
                    <span className="truncate">{s.taskName}</span>
                    {s.status === 'running' && (
                      <span className="ml-auto h-1 w-24 shrink-0 overflow-hidden rounded-r-pill bg-subtle">
                        <motion.span
                          className="block h-full rounded-r-pill bg-brand-500"
                          animate={{ width: `${sProgress * 100}%` }}
                          transition={{ duration: 0.3 }}
                        />
                      </span>
                    )}
                  </span>
                  <span className="ml-3 shrink-0 text-[12px] tabular-nums text-ink-300">
                    {Math.floor(sElapsed / 60)}/{s.targetMinutes}min
                  </span>
                </div>
              )
            })}
          </div>
        </motion.div>
      )}
    </div>
  )

  return (
    <motion.div
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-col items-center gap-8 pb-6 pt-[1vh] lg:flex-row lg:items-start"
    >
      {timerColumn}
      {sideColumn}
    </motion.div>
  )
}
