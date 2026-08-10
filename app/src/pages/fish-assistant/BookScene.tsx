import { motion } from 'framer-motion'

/** 小鱼钻出阶段：book（静止）→ emerge（钻出）→ ready（悬浮），由父组件驱动 */
export type BookPhase = 'book' | 'emerge' | 'ready'

interface BookSceneProps {
  /** 是否叠加雅思小鱼（仅雅思模式） */
  showFish: boolean
  /** 小鱼是否从「书内钻出」开始（首次进入雅思模式为 true；刷新/子页返回为 false） */
  animateEmergence: boolean
  /** 钻出阶段 */
  phase: BookPhase
}

/**
 * 回忆书场景 — 由小鱼助手父组件常驻挂载（跨雅思模式开关、跨功能子页往返均不卸载），
 * 保证 animate-float-breathe 的浮动相位不重置；小鱼按阶段叠加在书中央。
 */
export default function BookScene({ showFish, animateEmergence, phase }: BookSceneProps) {
  return (
    <div className="relative">
      {/* 回忆书（4s 呼吸浮动，常驻不重挂） */}
      <div className="animate-float-breathe">
        <img src="./empty-memory.svg" alt="" width={240} height={180} />
      </div>

      {/* 小鱼 — 定位于书中央，独立浮动相位（3.2s vs 书4s = 视觉相位差）。
          出现后常驻：不做条件挂载/退场动画，钻出动画播完即保持。
          用 flex 居中代替 -translate-1/2 —— framer-motion 用内联 transform
          覆盖 className 的 translate，原先会导致鱼偏移；ready 阶段显式保留
          scale/opacity=1，保证动画放到最大最清晰后鱼不掉帧、不消失。 */}
      {showFish && (
        <>
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <motion.img
              src="./mascot-fish-ielts.svg"
              alt=""
              style={{ width: 96 }}
              initial={animateEmergence ? { scale: 0, opacity: 0, y: 0, rotate: 25 } : { scale: 1, opacity: 1 }}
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
        </>
      )}
    </div>
  )
}
