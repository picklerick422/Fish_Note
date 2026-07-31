import { type ReactNode } from 'react'
import { motion } from 'framer-motion'
import { ArrowLeft } from 'lucide-react'

interface FeatureShellProps {
  title: string
  onBack: () => void
  children: ReactNode
}

/** 雅思功能子页面统一布局：返回栏 + 单一滚动内容区 */
export default function FeatureShell({ title, onBack, children }: FeatureShellProps) {
  return (
    <motion.div
      initial={{ opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -24 }}
      transition={{ duration: 0.25, ease: [0.16, 1, 0.3, 1] }}
      className="flex flex-1 flex-col"
    >
      {/* 返回栏 */}
      <div className="flex shrink-0 items-center gap-3 border-b border-line pb-3 pt-1">
        <button
          type="button"
          onClick={onBack}
          className="flex items-center gap-1.5 rounded-r-md px-2.5 py-1 text-[13px] font-medium text-ink-500 transition-colors hover:bg-subtle hover:text-ink-700"
        >
          <ArrowLeft size={15} />
          返回
        </button>
        <h2 className="text-[16px] font-semibold text-ink-900">{title}</h2>
      </div>

      {/* 内容区 */}
      <div className="flex-1 overflow-y-auto pr-1 pt-4">
        {children}
      </div>
    </motion.div>
  )
}
