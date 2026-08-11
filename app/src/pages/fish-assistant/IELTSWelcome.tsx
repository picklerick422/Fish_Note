import { motion } from 'framer-motion'
import { BookOpen, ListTodo, PenLine, Timer } from 'lucide-react'
import type { BookPhase } from './BookScene'

const FEATURES = [
  { key: 'writing', icon: PenLine, iconBg: 'bg-ai-50 text-ai-500', title: '写作批改', desc: 'AI 评分 + 逐句建议，精准提升' },
  { key: 'plan', icon: ListTodo, iconBg: 'bg-brand-50 text-brand-600', title: '学习计划', desc: '基于目标和日期生成备考方案' },
  { key: 'vocab', icon: BookOpen, iconBg: 'bg-blue-soft text-blue', title: '词汇闪卡', desc: '从文章中提取词汇，翻卡复习' },
  { key: 'pomodoro', icon: Timer, iconBg: 'bg-amber-soft text-amber', title: '番茄钟', desc: '专注计时，关联学习任务' },
]

interface Props {
  /** 钻出阶段（由父组件驱动：book→emerge→ready），ready 前标题/卡片保持隐藏 */
  phase: BookPhase
  onSelectFeature: (feature: string) => void
  /** 词汇闪卡待复习数量（>0 时在入口卡右上显示角标） */
  vocabDueCount?: number
}

/** IELTS 模式欢迎页正文 — 书场景（回忆书+小鱼）由父组件 BookScene 常驻渲染，
 *  本组件仅负责标题与功能卡，样式严格对齐 EmptyWelcome 布局结构。 */
export default function IELTSWelcome({ phase, onSelectFeature, vocabDueCount = 0 }: Props) {
  return (
    <div className="flex flex-col items-center">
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
            className="relative flex items-center gap-3 rounded-lg border border-line bg-surface p-4 text-left shadow-card transition-shadow duration-200 hover:shadow-ai"
          >
            {f.key === 'vocab' && vocabDueCount > 0 && (
              <span className="absolute -right-1.5 -top-1.5 rounded-full bg-amber-soft px-2 py-0.5 text-2xs font-semibold text-amber ring-1 ring-inset ring-amber/30">
                {vocabDueCount} 待复习
              </span>
            )}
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
