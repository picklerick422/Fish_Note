import { useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import { Timer, Play } from 'lucide-react'
import { usePomodoroStore, getElapsedSeconds } from '@/store/usePomodoroStore'
import { useIELTSStore } from '@/store/useIELTSStore'
import { notify } from '@/lib/toast'
import { isToday } from '@/lib/date'
import { useEffect, useState } from 'react'

export default function PomodoroCard() {
  const navigate = useNavigate()
  const activeSessionId = usePomodoroStore((s) => s.activeSessionId)
  const sessions = usePomodoroStore((s) => s.sessions)
  const checkAndComplete = usePomodoroStore((s) => s.checkAndComplete)
  const setIELTSView = useIELTSStore((s) => s.setIELTSView)
  const setActiveFeature = useIELTSStore((s) => s.setActiveFeature)
  const setIELTSEnabled = useIELTSStore((s) => s.setEnabled)

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null
  const isRunning = activeSession?.status === 'running'

  // 每秒刷新进度 + 到点判定（与 PomodoroTab 共用 store 的 checkAndComplete，
  // 保证在首页也能正常「完成」，避免倒计时归零后卡在 00）
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!isRunning) return
    const i = setInterval(() => {
      const done = checkAndComplete()
      if (done) {
        notify.success(`番茄钟完成！${done.taskName} ✓`)
      } else {
        setTick((t) => t + 1)
      }
    }, 1000)
    return () => clearInterval(i)
  }, [isRunning, checkAndComplete])

  const elapsedSeconds = activeSession ? getElapsedSeconds(activeSession) : 0
  const totalSeconds = (activeSession?.targetMinutes ?? 25) * 60
  const remainingSeconds = Math.max(0, totalSeconds - elapsedSeconds)
  const progress = totalSeconds > 0 ? Math.min(1, elapsedSeconds / totalSeconds) : 0
  const min = Math.floor(remainingSeconds / 60)

  const todaySessions = sessions.filter((s) => isToday(s.createdAt))
  const todayCompleted = todaySessions.filter((s) => s.status === 'completed').length

  const handleClick = () => {
    setIELTSEnabled(true)
    setIELTSView('feature')
    setActiveFeature('pomodoro')
    navigate('/fish-assistant')
  }

  return (
    <motion.section
      initial={{ y: 14, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: 0.48, duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
      className="col-span-12 flex h-32 cursor-pointer flex-col justify-between rounded-lg border border-line bg-surface p-5 text-left shadow-card transition-shadow hover:shadow-hover sm:col-span-6 xl:col-span-3"
      onClick={handleClick}
      style={{ boxShadow: 'var(--shadow-card)' }}
    >
      <div className="flex items-center justify-between">
        <h3 className="flex items-center gap-1.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
          <Timer size={14} className="text-brand-500" />
          番茄钟
        </h3>
        {isRunning && (
          <span className="flex h-1.5 w-1.5 animate-pulse rounded-full bg-red" />
        )}
      </div>

      {activeSession ? (
        <div className="flex items-center gap-3">
          {/* 迷你进度环 */}
          <div className="relative flex items-center justify-center">
            <svg width="42" height="42" viewBox="0 0 42 42" className="-rotate-90">
              <circle cx="21" cy="21" r="17" fill="none" stroke="var(--bg-subtle)" strokeWidth="3.5" />
              <circle cx="21" cy="21" r="17" fill="none" stroke="var(--brand-500)"
                strokeWidth="3.5" strokeLinecap="round"
                strokeDasharray={`${2 * Math.PI * 17}`}
                strokeDashoffset={`${2 * Math.PI * 17 * (1 - progress)}`}
                className="transition-all duration-1000 ease-linear"
              />
            </svg>
            <span className="absolute text-xs font-bold text-ink-900 tabular-nums">
              {String(min).padStart(2, '0')}
            </span>
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-body font-medium text-ink-700">{activeSession.taskName}</p>
            <p className="text-xs text-ink-400">
              {isRunning ? '进行中' : '已暂停'} · {activeSession.targetMinutes}min
            </p>
          </div>
        </div>
      ) : (
        <div>
          <p className="text-body font-medium text-ink-700">
            {todayCompleted > 0 ? `已完成 ${todayCompleted} 个番茄` : '开始专注一段吧'}
          </p>
          <p className="mt-0.5 flex items-center gap-1 text-xs text-brand-600">
            <Play size={10} />
            点击开始番茄钟
          </p>
        </div>
      )}
    </motion.section>
  )
}
