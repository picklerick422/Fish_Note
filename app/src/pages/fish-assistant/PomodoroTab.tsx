import { useState, useCallback, useEffect, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { Play, Pause, Square, ListTodo, Clock, CheckCircle2, Flame } from 'lucide-react'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { usePomodoroStore, getElapsedSeconds } from '@/store/usePomodoroStore'
import { isToday } from '@/lib/date'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useNotesStore } from '@/store/useNotesStore'
import {
  ActionButton,
  CardHead,
  CountPill,
  EASE,
  FeatureCard,
  FieldLabel,
  ProgressRing,
  RowList,
  fieldClass,
} from './ui'

/** 本页强调色：专注 = 品牌雾蓝；运行中环色按状态切换 */
const A = 'brand' as const

const PRESETS = [15, 25, 30, 45, 60]

export default function PomodoroTab() {
  const sessions = usePomodoroStore((s) => s.sessions)
  const activeSessionId = usePomodoroStore((s) => s.activeSessionId)
  const createSession = usePomodoroStore((s) => s.createSession)
  const startSession = usePomodoroStore((s) => s.startSession)
  const pauseSession = usePomodoroStore((s) => s.pauseSession)
  const resumeSession = usePomodoroStore((s) => s.resumeSession)
  const checkAndComplete = usePomodoroStore((s) => s.checkAndComplete)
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

  // 每秒重渲染 + 到点判定（完成逻辑收敛到 store.checkAndComplete，与首页卡片共用）
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!isRunning || !activeSession) return
    intervalRef.current = setInterval(() => {
      const done = checkAndComplete()
      if (done) {
        if (intervalRef.current) { clearInterval(intervalRef.current); intervalRef.current = null }
        notify.success(`番茄钟完成！${done.taskName} ✓`)
      } else {
        setTick((t) => t + 1)
      }
    }, 1000)
    return () => { if (intervalRef.current) clearInterval(intervalRef.current) }
  }, [isRunning, activeSession?.id, checkAndComplete])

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

  const todaySessions = sessions.filter((s) => isToday(s.createdAt))
  const todayCompleted = todaySessions.filter((s) => s.status === 'completed').length
  const todayTotalMin = todaySessions.reduce((acc, s) => acc + (s.status === 'completed' ? s.targetMinutes : 0), 0)

  // 大号计时器
  const ringColor = isRunning ? 'var(--brand-500)' : isPaused ? 'var(--amber)' : 'var(--ai-500)'

  return (
    <>
      {/* ═══ 左：计时器 ═══ */}
      <FeatureCard span="col-span-12 xl:col-span-5" index={0}>
        <CardHead
          title="番茄时钟"
          aside={
            todayCompleted > 0 ? (
              <span className="flex items-center gap-1 text-sm font-medium text-brand-600">
                <Flame size={12} />今日 {todayCompleted} 个
              </span>
            ) : undefined
          }
        />
        <div className="mt-4 flex flex-col items-center gap-5">
          <ProgressRing value={progress} size={260} strokeWidth={8} color={ringColor} delay={0}>
            {activeSession ? (
              <>
                <span className="flex items-baseline text-[52px] font-bold leading-none tabular-nums tracking-tight text-ink-900">
                  {String(min).padStart(2, '0')}
                  <span className={cn('mx-1 text-ink-300 transition-opacity duration-500', isRunning && 'opacity-40')}>:</span>
                  {String(sec).padStart(2, '0')}
                </span>
                <span className="mt-2 max-w-[180px] truncate text-md font-medium text-ink-500">
                  {activeSession.taskName}
                </span>
                <span className="mt-0.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
                  {isRunning ? '进行中' : isPaused ? '已暂停' : ''} · {activeSession.targetMinutes} 分钟
                </span>
              </>
            ) : (
              <>
                <span className="text-[52px] font-bold leading-none tabular-nums tracking-tight text-ink-300">
                  00:00
                </span>
                <span className="mt-2 text-md text-ink-400">准备开始</span>
                {todayCompleted > 0 && (
                  <span className="mt-0.5 flex items-center gap-1 text-sm font-medium text-brand-600">
                    <Flame size={12} />今日已完成 {todayCompleted} 个番茄
                  </span>
                )}
              </>
            )}
          </ProgressRing>

          {/* 控制按钮 */}
          <div className="flex items-center gap-3">
            {!activeSession ? (
              <ActionButton
                accent="brand"
                onClick={handleStart}
                disabled={!taskName.trim()}
                icon={<Play size={16} />}
              >
                开始专注
              </ActionButton>
            ) : isRunning ? (
              <ActionButton
                accent="amber"
                onClick={() => activeSession && pauseSession(activeSession.id)}
                icon={<Pause size={16} />}
              >
                暂停
              </ActionButton>
            ) : isPaused ? (
              <>
                <ActionButton
                  accent="brand"
                  onClick={() => activeSession && resumeSession(activeSession.id)}
                  icon={<Play size={16} />}
                >
                  继续
                </ActionButton>
                <button
                  onClick={() => activeSession && cancelSession(activeSession.id)}
                  className="inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-md bg-red-soft px-4 text-md font-medium text-red transition-opacity hover:opacity-90"
                >
                  <Square size={15} /> 结束
                </button>
              </>
            ) : null}
          </div>
        </div>
      </FeatureCard>

      {/* ═══ 右：配置 / 记录 ═══ */}

      {/* 配置卡片（无进行中会话时） */}
      <AnimatePresence>
        {!activeSession && (
          <FeatureCard key="plan-config" span="col-span-12 xl:col-span-7" index={1}>
            <CardHead title="专注配置" desc="设置任务名称与时长，开始一段专注" />
            <div className="mt-5">
              <FieldLabel htmlFor="pomo-task">任务名称</FieldLabel>
              <div className="relative flex items-center gap-2">
                <input
                  id="pomo-task"
                  value={taskName}
                  onChange={(e) => setTaskName(e.target.value)}
                  placeholder="任务名称…"
                  className={fieldClass(A)}
                />
                <button
                  onClick={() => setShowTaskPicker(!showTaskPicker)}
                  className={cn(
                    'shrink-0 rounded-md p-2.5 transition-colors',
                    showTaskPicker ? 'bg-brand-50 text-brand-600' : 'bg-subtle text-ink-400 hover:bg-line',
                  )}
                  title="关联计划任务"
                >
                  <ListTodo size={17} />
                </button>
              </div>
            </div>

            <AnimatePresence>
              {showTaskPicker && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  transition={{ duration: 0.2, ease: EASE }}
                  className="overflow-hidden"
                >
                  {availableTasks.length > 0 ? (
                    <div className="mt-2 max-h-40 space-y-0.5 overflow-y-auto rounded-md border border-line bg-surface p-1.5 shadow-card">
                      {availableTasks.map((t, i) => (
                        <button
                          key={i}
                          onClick={() => { setTaskName(t.text); setShowTaskPicker(false) }}
                          className="block w-full truncate rounded-sm px-3 py-2 text-left text-body text-ink-700 transition-colors hover:bg-subtle"
                        >
                          {t.text}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="mt-2 rounded-md border border-line bg-subtle px-3 py-3 text-center text-sm text-ink-400">
                      暂无待办任务可关联
                    </div>
                  )}
                </motion.div>
              )}
            </AnimatePresence>

            <div className="mt-4">
              <FieldLabel>专注时长</FieldLabel>
              <div className="flex flex-wrap items-center gap-1.5">
                {PRESETS.map((m) => (
                  <button
                    key={m}
                    onClick={() => { setTargetMinutes(m); setCustomMinutes('') }}
                    className={cn(
                      'rounded-full px-3.5 py-1.5 text-body font-medium transition-colors',
                      targetMinutes === m && !customMinutes
                        ? 'bg-brand-50 text-brand-700 ring-1 ring-inset ring-brand-200'
                        : 'bg-subtle text-ink-500 hover:bg-line hover:text-ink-700',
                    )}
                  >
                    {m} min
                  </button>
                ))}
                <input
                  value={customMinutes}
                  onChange={(e) => { setCustomMinutes(e.target.value); const n = parseInt(e.target.value); if (n > 0) setTargetMinutes(n) }}
                  placeholder="自定义"
                  className="w-[76px] rounded-full border border-dashed border-line-strong bg-surface px-3 py-1.5 text-center text-body text-ink-700 outline-none transition-[border-color,box-shadow] focus:border-brand-400 focus:shadow-[0_0_0_3px_var(--brand-100)]"
                />
              </div>
            </div>
          </FeatureCard>
        )}
      </AnimatePresence>

      {/* 今日记录 */}
      {todaySessions.length > 0 && (
        <FeatureCard span="col-span-12 xl:col-span-7" index={2}>
          <CardHead
            title="今日记录"
            aside={<CountPill tone={A}>完成 {todayCompleted} · {todayTotalMin} min</CountPill>}
          />
          <div className="mt-4 grid grid-cols-2 gap-3">
            <div className="rounded-lg bg-subtle p-4">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">完成番茄</span>
              <p className="mt-1 text-4xl font-bold leading-none text-ink-900 tabular-nums">{todayCompleted}</p>
            </div>
            <div className="rounded-lg bg-subtle p-4">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">专注时长</span>
              <p className="mt-1 text-4xl font-bold leading-none text-ink-900 tabular-nums">{todayTotalMin}<span className="ml-1 text-body font-normal text-ink-400">min</span></p>
            </div>
          </div>
          <RowList className="mt-4">
            {todaySessions.map((s) => {
              const sElapsed = getElapsedSeconds(s)
              const sTotal = s.targetMinutes * 60
              const sProgress = sTotal > 0 ? Math.min(1, sElapsed / sTotal) : 0
              return (
                <div
                  key={s.id}
                  className="flex items-center justify-between px-2 py-2.5 transition-colors hover:bg-subtle"
                >
                  <span className={cn(
                    'flex min-w-0 flex-1 items-center gap-2 text-body',
                    s.status === 'completed' ? 'text-ink-700' : 'text-ink-500',
                  )}>
                    {s.status === 'completed' ? (
                      <CheckCircle2 size={14} className="shrink-0 text-ok" />
                    ) : s.status === 'running' ? (
                      <span className="flex h-2.5 w-2.5 shrink-0 rounded-full bg-brand-500 animate-pulse" />
                    ) : (
                      <Clock size={14} className="shrink-0 text-ink-300" />
                    )}
                    <span className="truncate">{s.taskName}</span>
                    {s.status === 'running' && (
                      <span className="ml-auto h-1 w-24 shrink-0 overflow-hidden rounded-full bg-subtle">
                        <motion.span
                          className="block h-full rounded-full bg-brand-500"
                          animate={{ width: `${sProgress * 100}%` }}
                          transition={{ duration: 0.3 }}
                        />
                      </span>
                    )}
                  </span>
                  <span className="ml-3 shrink-0 text-sm tabular-nums text-ink-300">
                    {Math.floor(sElapsed / 60)}/{s.targetMinutes}min
                  </span>
                </div>
              )
            })}
          </RowList>
        </FeatureCard>
      )}
    </>
  )
}
