import { type ReactNode } from 'react'
import { motion } from 'framer-motion'
import { ArrowLeft } from 'lucide-react'
import { EASE } from './ui'

interface FeatureShellProps {
  title: string
  /** 副标题：与全站 usePageHeader 的 title/subtitle 结构保持一致 */
  subtitle?: string
  onBack: () => void
  /** 返回键文案：多级子功能（如写作批改结果态）可传「返回编辑」提示返回上一级 */
  backLabel?: string
  /** 返回栏右侧的页面级操作 */
  actions?: ReactNode
  children: ReactNode
}

/**
 * 雅思功能子页统一外壳：返回栏 + 12 栅格滚动内容区。
 *
 * 内容区固定为 `grid grid-cols-12 gap-6`，与 Stats 页同构——
 * 子页只需给每张卡片声明跨度（col-span-12 xl:col-span-8 之类），
 * 就能在平板/二合一宽屏下自动分栏，不再是一条到底的单列。
 */
export default function FeatureShell({ title, subtitle, onBack, backLabel = '返回', actions, children }: FeatureShellProps) {
  return (
    <motion.div
      initial={{ opacity: 0, x: 24 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, x: -24 }}
      transition={{ duration: 0.25, ease: EASE }}
      className="flex flex-1 flex-col overflow-hidden"
    >
      {/* 返回栏：高度与全站页面头对齐 */}
      <div className="flex h-12 shrink-0 items-center gap-3 border-b border-line">
        <button
          type="button"
          onClick={onBack}
          className="flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-body font-medium text-ink-500 transition-colors hover:bg-subtle hover:text-ink-700"
        >
          <ArrowLeft size={15} />
          {backLabel}
        </button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-xl font-semibold leading-6 text-ink-900">{title}</h2>
        </div>
        {subtitle && (
          <span className="hidden shrink-0 text-sm leading-[18px] tracking-[0.02em] text-ink-400 sm:block">
            {subtitle}
          </span>
        )}
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>

      {/* 内容区：12 栅格，与 Stats 页一致 */}
      <div className="flex-1 overflow-y-auto overscroll-contain pr-1 pt-5">
        <div className="grid grid-cols-12 gap-6 pb-8">{children}</div>
      </div>
    </motion.div>
  )
}
