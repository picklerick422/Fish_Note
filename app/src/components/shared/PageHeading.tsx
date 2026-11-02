/**
 * 满高页的页内页头（替代全局 PageHeader，见 Layout 的 useHeaderlessLayout）。
 *
 * 为什么不再用全局顶栏：满高工作台页的内容从窗口顶边开始，全局顶栏会把它往下推 44px，
 * 并在顶栏与主体之间留下一道配色断层（顶栏 bg-base vs 主体 bg-surface）。
 * 现在页头直接落在页面自己的栏目里，与主体同色、同一条 border 分隔。
 *
 * 规格：与全局 PageHeader 逐项对齐——44px 高、26px 粗标题 + 13px 灰色副标题左右紧挨、
 * **底部对齐**（标题基线落在条带底边，而不是垂直居中）、左内边距同为 `--gutter-x`
 * （上限 32px：标题放在 240px 栏目里时再大就会把副标题挤截断）。
 * 有操作区时右内边距吃页面级 gutter（同全局顶栏），无操作区（栏目内标题）只留 12px。
 * 44px 与壳内系统三键同高，页头不会额外吞掉可视高度。
 *
 * 整行是窗口拖动把手（仅鸿蒙壳内生效）；操作区自己吞掉 pointerdown，
 * 否则点按钮会同时触发窗口拖动。
 */
import type { ReactNode } from 'react'
import { cn } from '@/lib/utils'

type FishNoteShell = { startMoving?: () => void }

interface PageHeadingProps {
  title: string
  subtitle?: string
  /** 右侧操作区（icon 按钮、字数、开关等） */
  actions?: ReactNode
  /** 外层附加类名：常见用法是 `lg:hidden` 做小屏兜底条，或 `hidden lg:flex` 只在宽屏出现 */
  className?: string
}

export default function PageHeading({ title, subtitle, actions, className }: PageHeadingProps) {
  return (
    <div
      data-page-heading
      className={cn(
        'flex h-11 shrink-0 select-none items-end justify-between gap-3 border-b border-line',
        className,
      )}
      style={{
        // 与全局顶栏同一条标题缩进线：--gutter-x，但在 240px 栏目里封顶 32px，避免副标题被挤断
        paddingLeft: 'min(var(--gutter-x), 32px)',
        // 有操作区时按页面级边距收尾（与全局顶栏一致），栏目内单标题只留 12px 给副标题让位
        paddingRight: actions ? 'max(var(--system-btn-width, 0px), var(--gutter-x))' : '12px',
      }}
      onPointerDown={() => {
        const shell = (window as unknown as { fishNoteShell?: FishNoteShell }).fishNoteShell
        if (shell?.startMoving) shell.startMoving()
      }}
    >
      {/* 与全局顶栏同一套排版：大标题 26px + 副标题紧随其后、底部对齐（不是上下两行） */}
      <div className="flex min-w-0 items-end gap-2.5">
        <h1 className="truncate text-[26px] font-bold leading-7 text-ink-900">{title}</h1>
        {subtitle && (
          <span className="truncate text-body leading-none tracking-[0.02em] text-ink-400">
            {subtitle}
          </span>
        )}
      </div>
      {actions && (
        <div
          className="flex shrink-0 items-center gap-1 self-center"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {actions}
        </div>
      )}
    </div>
  )
}
