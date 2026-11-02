import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import { Search } from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import AISparkleButton from '@/components/shared/AISparkleButton'
import Kbd from '@/components/shared/Kbd'
import { dateKey } from '@/lib/date'
import { useUIStore } from '@/store/useUIStore'
import GreetingBanner from './home/GreetingBanner'
import StatusCards from './home/StatusCards'
import QuickCapture from './home/QuickCapture'
import RecentNotes from './home/RecentNotes'
import TodaySummary from './home/TodaySummary'
import TodayPlan from './home/TodayPlan'
import HeatmapCard from './home/HeatmapCard'
import AssistantCard from './home/AssistantCard'
import PomodoroCard from './home/PomodoroCard'
import WelcomeBubble from './home/WelcomeBubble'

/** +20 灵感收益飞行数字：从按钮弧线飞到收益卡 */
function FlyingGain({ x, y, amount, onDone }: { x: number; y: number; amount: number; onDone: () => void }) {
  const target = document.getElementById('inspiration-card')
  const rect = target?.getBoundingClientRect()
  const tx = rect ? rect.left + rect.width / 2 : x
  const ty = rect ? rect.top + rect.height / 2 : y - 120
  const dx = tx - x
  const dy = ty - y
  return (
    <motion.span
      className="pointer-events-none fixed z-[80] font-display text-2xl font-bold text-brand-500"
      style={{ left: x, top: y }}
      initial={{ opacity: 0 }}
      animate={{
        x: [0, dx * 0.35, dx],
        y: [0, -96, dy],
        opacity: [0, 1, 1],
        scale: [0.6, 1.15, 0.9],
      }}
      transition={{ duration: 0.6, ease: 'easeOut', times: [0, 0.45, 1] }}
      onAnimationComplete={onDone}
    >
      +{amount}
    </motion.span>
  )
}

interface Flight {
  id: number
  x: number
  y: number
  amount: number
}

/** 工作台首页（home.md：R1 问候 → R5 热力图/助手） */
export default function Home() {
  const navigate = useNavigate()
  const togglePalette = useUIStore((s) => s.togglePalette)
  const [flights, setFlights] = useState<Flight[]>([])
  // 页面级「查看日期」：计划与摘要两张卡共享（在任一卡上切换日期，另一张同步）。
  // 不放持久化 store：每次进入首页都回到今天，避免「回来发现看不到今天」的困惑
  const [viewDate, setViewDate] = useState(() => dateKey())

  usePageHeader({
    title: '工作台',
    subtitle: '让每一段碎碎念，都沉淀成知识',
    actions: (
      <>
        <button
          type="button"
          onClick={togglePalette}
          className="flex h-7 w-[280px] items-center gap-2 rounded-sm border border-line bg-surface px-3 text-sm text-ink-400 shadow-card transition-colors hover:border-line-strong"
        >
          <Search size={14} />
          <span className="flex-1 text-left">搜索便签、页面、AI 操作…</span>
          <Kbd className="h-5 text-xs">⌘K</Kbd>
        </button>
        <AISparkleButton size="sm" onClick={() => navigate('/notes?new=1')}>新建便签</AISparkleButton>
      </>
    ),
  })

  // +20 飞行收益事件
  useEffect(() => {
    const handler = (e: Event) => {
      const { x, y, amount } = (e as CustomEvent<{ x: number; y: number; amount: number }>).detail
      const id = Date.now() + Math.random()
      setFlights((f) => [...f, { id, x, y, amount }])
    }
    window.addEventListener('sg:gain', handler)
    return () => window.removeEventListener('sg:gain', handler)
  }, [])

  // 不做首屏假骨架：首页数据全部同步可得，加载态只会让每次回首页都白闪一下
  return (
    <>
      <div className="grid grid-cols-12 gap-[1.5vw]">
        <GreetingBanner />
        <StatusCards />
        <PomodoroCard />
        <QuickCapture
          // 计划生成后自动把查看日期切到最早的目标日：刚排的计划立刻可见
          onPlanGenerated={(dates) => {
            if (dates.length > 0) setViewDate(dates[0])
          }}
        />
        <TodayPlan date={viewDate} onChangeDate={setViewDate} />
        <RecentNotes />
        <TodaySummary date={viewDate} onChangeDate={setViewDate} />
        <HeatmapCard />
        <AssistantCard />
      </div>

      {/* 首次欢迎气泡 */}
      <WelcomeBubble />

      {/* 飞行收益层 */}
      {flights.map((f) => (
        <FlyingGain
          key={f.id}
          x={f.x}
          y={f.y}
          amount={f.amount}
          onDone={() => setFlights((list) => list.filter((x) => x.id !== f.id))}
        />
      ))}
    </>
  )
}
