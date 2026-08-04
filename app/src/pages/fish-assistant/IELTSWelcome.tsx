import { useEffect, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import { BookOpen, ListTodo, PenLine, Timer } from 'lucide-react'

const FEATURES = [
  { key: 'writing', icon: PenLine, iconBg: 'bg-ai-50 text-ai-500', title: '写作批改', desc: 'AI 评分 + 逐句建议，精准提升' },
  { key: 'plan', icon: ListTodo, iconBg: 'bg-brand-50 text-brand-600', title: '学习计划', desc: '基于目标和日期生成备考方案' },
  { key: 'vocab', icon: BookOpen, iconBg: 'bg-blue-soft text-blue', title: '词汇闪卡', desc: '从文章中提取词汇，翻卡复习' },
  { key: 'pomodoro', icon: Timer, iconBg: 'bg-amber-soft text-amber', title: '番茄钟', desc: '专注计时，关联学习任务' },
]

interface Props {
  /** 是否播放小鱼钻出动效（首次进入雅思模式为 true，从子页面返回为 false） */
  showAnimation: boolean
  onSelectFeature: (feature: string) => void
}

/** IELTS 模式欢迎页 — 严格基于 EmptyWelcome 的布局结构 */
export default function IELTSWelcome({ showAnimation, onSelectFeature }: Props) {
  const [phase, setPhase] = useState<'book' | 'emerge' | 'ready'>(showAnimation ? 'book' : 'ready')
  const timerRef = useRef<ReturnType<typeof setTimeout>[]>([])

  useEffect(() => {
    if (!showAnimation) { setPhase('ready'); return }
    // 阶段控制
    const t1 = setTimeout(() => setPhase('emerge'), 400)
    const t2 = setTimeout(() => setPhase('ready'), 2000)
    timerRef.current = [t1, t2]
    return () => timerRef.current.forEach(clearTimeout)
  }, [showAnimation])

  return (
    <div className="flex flex-col items-center px-4 pb-12 pt-[5vh]">
      {/* ── 书插图 + 小鱼（animate-float-breathe 在父容器上，鱼和书一起浮动）── */}
      <motion.div
        initial={{ y: 12, opacity: 0 }}
        animate={{ y: 0, opacity: 1 }}
        transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
      >
        <div className="relative">
          {/* 回忆书（与 EmptyWelcome 完全一致的浮动动画） */}
          <div className="animate-float-breathe">
            <img
              src="./empty-memory.svg"
              alt=""
              width={240}
              height={180}
            />
          </div>

          {/* 小鱼 — 定位于书中央，独立浮动相位（3.2s vs 书4s = 视觉相位差）。
              出现后常驻：不做条件挂载/退场动画，钻出动画播完即保持。
              用 flex 居中代替 -translate-1/2 —— framer-motion 用内联 transform
              覆盖 className 的 translate，原先会导致鱼偏移；ready 阶段显式保留
              scale/opacity=1，保证动画放到最大最清晰后鱼不掉帧、不消失。 */}
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <motion.img
              src="./mascot-fish-ielts.svg"
              alt=""
              style={{ width: 96 }}
              initial={showAnimation ? { scale: 0, opacity: 0, y: 0, rotate: 25 } : { scale: 1, opacity: 1 }}
              animate={
                phase === 'emerge'
                  ? { scale: [0, 1.3, 1.05, 1], opacity: [0, 1, 1, 1], y: [0, -36, -24, -18], rotate: [0, -14, 6, 0] }
                  : phase === 'ready'
                    ? { scale: 1, opacity: 1, y: [-22, -14, -22], rotate: 0 }
                    : {}
              }
              transition={
                phase === 'emerge'
                  ? { duration: 1.4, times: [0, 0.4, 0.75, 1], ease: 'easeOut' }
                  : phase === 'ready'
                    ? { y: { duration: 3.2, ease: 'easeInOut', repeat: Infinity, delay: 0.6 }, scale: { duration: 0.2 }, opacity: { duration: 0.2 }, rotate: { duration: 0.2 } }
                    : { duration: 0.2 }
              }
            />
          </div>

          {/* 气泡（仅动画阶段） */}
          {phase === 'emerge' &&
            [0, 1, 2].map((i) => (
              <motion.span
                key={i}
                className="absolute left-1/2 top-1/2 h-2 w-2 rounded-full bg-ai-400/60 pointer-events-none"
                initial={{ opacity: 0, y: 0, x: 0, scale: 0 }}
                animate={{ opacity: [0, 0.7, 0], y: [0, -48 - i * 18], x: [0, (i - 1) * 13], scale: [0, 1, 0.3] }}
                transition={{ delay: 0.2 + i * 0.18, duration: 1.3, ease: 'easeOut' }}
              />
            ))}
        </div>
      </motion.div>

      {/* ── 标题（与 EmptyWelcome 样式完全一致）── */}
      <h1 className="mt-6 flex text-4xl font-bold leading-8 text-ink-900">
        {'雅思备考助手'.split('').map((ch, i) => (
          <motion.span
            key={i}
            aria-hidden
            initial={{ y: 10, opacity: 0 }}
            animate={phase === 'ready' ? { y: 0, opacity: 1 } : {}}
            transition={{ delay: 0.1 + i * 0.06, duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
          >
            {ch}
          </motion.span>
        ))}
      </h1>
      <motion.p
        initial={{ y: 8, opacity: 0 }}
        animate={phase === 'ready' ? { y: 0, opacity: 1 } : {}}
        transition={{ delay: 0.5, duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
        className="mt-2 text-md leading-[22px] text-ink-500"
      >
        选择一项功能开始备考，或直接在下方向小鱼提问
      </motion.p>

      {/* ── 功能卡片 2×2（与 EmptyWelcome 建议卡样式完全一致）── */}
      <div className="mt-7 grid w-full max-w-[560px] grid-cols-2 gap-3">
        {FEATURES.map((f, i) => (
          <motion.button
            key={f.key}
            type="button"
            initial={{ y: 12, opacity: 0 }}
            animate={phase === 'ready' ? { y: 0, opacity: 1 } : {}}
            transition={{ delay: 0.56 + i * 0.08, type: 'spring', stiffness: 320, damping: 24 }}
            whileHover={{ y: -2 }}
            whileTap={{ scale: 0.97 }}
            onClick={() => onSelectFeature(f.key)}
            className="flex items-center gap-3 rounded-lg border border-line bg-surface p-4 text-left shadow-card transition-shadow duration-200 hover:shadow-ai"
          >
            <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[10px] ${f.iconBg}`}>
              <f.icon size={18} strokeWidth={2} />
            </span>
            <div className="min-w-0">
              <span className="text-md font-medium leading-[22px] text-ink-700">{f.title}</span>
              <p className="text-xs leading-4 text-ink-400 mt-0.5 line-clamp-1">{f.desc}</p>
            </div>
          </motion.button>
        ))}
      </div>

    </div>
  )
}
