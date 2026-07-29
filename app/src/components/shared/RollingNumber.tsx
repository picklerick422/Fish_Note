import { AnimatePresence, motion } from 'framer-motion'

/** 单个数字位：旧数字向上滚出，新数字从下方滚入 */
function Digit({ value, className }: { value: string; className?: string }) {
  return (
    <span className="relative inline-block overflow-hidden" style={{ verticalAlign: 'top' }}>
      {/* 隐形占位，保证宽度稳定 */}
      <span className={className} style={{ visibility: 'hidden' }} aria-hidden>
        {value}
      </span>
      <AnimatePresence mode="popLayout">
        <motion.span
          key={value}
          className={`absolute inset-0 flex items-end ${className ?? ''}`}
          initial={{ y: '60%', opacity: 0 }}
          animate={{ y: 0, opacity: 1 }}
          exit={{ y: '-60%', opacity: 0 }}
          transition={{ duration: 0.32, ease: [0.16, 1, 0.3, 1] }}
        >
          {value}
        </motion.span>
      </AnimatePresence>
    </span>
  )
}

/**
 * 数字滚动组件：接收 number 值，每位数字独立做上下滚动动画。
 * padTo 指定最少位数（高位补 0）；className 应用到每位数字。
 */
export default function RollingNumber({
  value,
  padTo = 1,
  className,
}: {
  value: number
  padTo?: number
  className?: string
}) {
  const digits = String(value).padStart(padTo, '0').split('')
  return (
    <>
      {digits.map((d, i) => (
        <Digit key={i} value={d} className={className} />
      ))}
    </>
  )
}
