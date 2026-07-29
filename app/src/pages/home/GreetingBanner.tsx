import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { Flame } from 'lucide-react'
import { greetingByHour, WEEKDAYS_CN } from '@/lib/date'
import { useSettingsStore } from '@/store/useSettingsStore'
import { computeStreak, useStatsStore } from '@/store/useStatsStore'
import RollingNumber from '@/components/shared/RollingNumber'

/** 判断两个 Date 是否为同一天 */
function isSameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/** R1 · 问候横幅：问候语逐字入场 + 日期行 + 迷你日历 + 连续天数火焰徽章 */
export default function GreetingBanner() {
  const navigate = useNavigate()
  const userName = useSettingsStore((s) => s.userName)
  const activity = useStatsStore((s) => s.activity)
  const streak = computeStreak(activity).current

  const [now, setNow] = useState<Date>(() => new Date())
  const greeting = userName ? `${greetingByHour(now.getHours())}，${userName}` : '你好'
  const tickRef = useRef<ReturnType<typeof setInterval>>(undefined)

  const checkDate = useCallback(() => {
    setNow((prev) => {
      const next = new Date()
      return isSameDay(prev, next) ? prev : next
    })
  }, [])

  // 前台可见时立即检测 + 每分钟定时检测
  useEffect(() => {
    checkDate()
    tickRef.current = setInterval(checkDate, 60_000)

    const onVisible = () => {
      if (document.visibilityState === 'visible') checkDate()
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => {
      clearInterval(tickRef.current)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [checkDate])

  const weekdayKey = WEEKDAYS_CN[now.getDay()]

  return (
    <div className="col-span-12 flex items-end justify-between">
      <div>
        {/* 问候语：按字 stagger 70ms，y 16→0 */}
        <h2 className="text-[32px] font-bold leading-10 tracking-[-0.02em] text-ink-900">
          {greeting.split('').map((ch, i) => (
            <motion.span
              key={`${i}-${ch}`}
              className="inline-block"
              initial={{ y: 16, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              transition={{ delay: i * 0.07, duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
            >
              {ch}
            </motion.span>
          ))}
        </h2>
        <motion.p
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          transition={{ delay: 0.3, duration: 0.3 }}
          className="mt-1.5 flex items-baseline gap-0.5 text-[12px] leading-[18px] tracking-[0.02em] text-ink-400"
        >
          <span>今天是</span>
          <RollingNumber value={now.getMonth() + 1} className="tnum text-[12px] leading-[18px]" />
          <span>月</span>
          <RollingNumber value={now.getDate()} className="tnum text-[12px] leading-[18px]" />
          <span>日</span>
          <AnimatePresence mode="popLayout">
            <motion.span
              key={weekdayKey}
              initial={{ y: 8, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              exit={{ y: -8, opacity: 0 }}
              transition={{ duration: 0.28, ease: [0.16, 1, 0.3, 1] }}
            >
              {weekdayKey}
            </motion.span>
          </AnimatePresence>
        </motion.p>
      </div>

      <div className="flex items-center gap-3">
        {/* 迷你日历 chip */}
        <motion.div
          initial={{ opacity: 0, y: 8 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ delay: 0.4, duration: 0.3 }}
          className="flex items-center gap-2.5 rounded-r-md border border-line bg-surface px-3.5 py-2 shadow-card"
        >
          <span className="flex items-baseline gap-0.5 text-[12px] font-medium text-ink-500">
            <RollingNumber value={now.getMonth() + 1} className="tnum text-[12px] font-medium" />
            <span>月</span>
          </span>
          <span className="tnum font-display text-[22px] font-bold leading-none text-ink-900">
            <RollingNumber value={now.getDate()} className="tnum font-display text-[22px] font-bold" />
          </span>
        </motion.div>

        {/* 连续天数火焰徽章 */}
        <motion.button
          type="button"
          onClick={() => navigate('/stats#heatmap')}
          initial={{ scale: 0.6, opacity: 0 }}
          animate={{ scale: 1, opacity: 1 }}
          transition={{ delay: 0.5, type: 'spring', stiffness: 500, damping: 22 }}
          className="flex items-center gap-1.5 rounded-r-pill bg-amber-soft px-3.5 py-2"
        >
          <motion.span
            animate={{ rotate: [0, 6, -6, 0] }}
            transition={{ duration: 2.4, repeat: Infinity, ease: 'easeInOut', delay: 1.2 }}
            className="flex"
          >
            <Flame size={16} className="text-amber" fill="var(--amber)" fillOpacity={0.25} />
          </motion.span>
          <span className="text-[13px] text-amber">
            连续记录 <span className="tnum font-display text-[15px] font-semibold">{streak}</span> 天
          </span>
        </motion.button>
      </div>
    </div>
  )
}
