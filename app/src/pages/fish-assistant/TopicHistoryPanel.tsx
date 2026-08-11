import { useEffect, useRef, useState, type RefObject } from 'react'
import { History, Trash2 } from 'lucide-react'
import type { WritingTopicRecord } from '@/types'
import { cn } from '@/lib/utils'

/** 悬浮预览窗宽度与视口留白（与便签悬浮预览同口径） */
const TIP_WIDTH = 340
const GAP = 8
const EDGE = 8
/** 预览窗高度上限（内容超出内部滚动） */
const TIP_MAX_H = 260

interface TopicHistoryPanelProps {
  topics: WritingTopicRecord[]
  /** 点击外部 / 滚动 / 缩放时关闭（父组件负责清 hover 预览） */
  onClose: () => void
  /** 点击条目：回填题目框 + 关闭面板 */
  onPick: (t: WritingTopicRecord) => void
  onDelete: (key: string) => void
  /** 触发按钮 DOM 节点：外部点击判定时按钮自身不算「外部」 */
  triggerRef: RefObject<HTMLButtonElement | null>
}

/**
 * 出题历史下拉浮层（absolute 定位在触发按钮下方）。
 * 条目为概要（AI 标题 + 类型徽标 + 日期），hover 条目出现悬浮预览小窗
 * 显示完整题目；点击条目回填题目，可删除（二次确认由父组件统一弹）。
 */
export default function TopicHistoryPanel({ topics, onClose, onPick, onDelete, triggerRef }: TopicHistoryPanelProps) {
  const panelRef = useRef<HTMLDivElement>(null)
  // hover 条目的悬浮预览：记录条目矩形，fixed 小窗跟随定位
  const [tip, setTip] = useState<{ t: WritingTopicRecord; rect: DOMRect } | null>(null)

  // 点击面板/按钮外部 → 关闭；页面滚动（面板内滚动除外）/窗口缩放 → 关闭并清预览
  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node
      if (panelRef.current?.contains(target) || triggerRef.current?.contains(target)) return
      onClose()
    }
    const onHide = () => {
      onClose()
      setTip(null)
    }
    document.addEventListener('pointerdown', onPointerDown)
    window.addEventListener('scroll', onHide, true)
    window.addEventListener('resize', onHide)
    return () => {
      document.removeEventListener('pointerdown', onPointerDown)
      window.removeEventListener('scroll', onHide, true)
      window.removeEventListener('resize', onHide)
    }
  }, [onClose, triggerRef])

  return (
    <div
      ref={panelRef}
      className="absolute right-0 top-full z-20 mt-2 w-[min(380px,90vw)] rounded-xl border border-line bg-surface shadow-hover"
    >
      <div className="flex items-center justify-between border-b border-line px-3.5 py-2.5">
        <span className="flex items-center gap-1.5 text-body font-medium text-ink-700">
          <History size={14} className="text-ink-400" />
          出题历史
        </span>
        <span className="rounded-full bg-subtle px-2 py-0.5 text-xs text-ink-400 tabular-nums">{topics.length}</span>
      </div>
      <ul className="max-h-[300px] overflow-y-auto overscroll-contain p-1.5" onScroll={() => setTip(null)}>
        {topics.map((t) => (
          <li
            key={`${t.createdAt}-${t.title}`}
            className="group/item flex items-center gap-2 rounded-md px-2 py-1.5 transition-colors hover:bg-subtle"
            onMouseEnter={(e) => setTip({ t, rect: e.currentTarget.getBoundingClientRect() })}
            onMouseLeave={() => setTip((prev) => (prev?.t === t ? null : prev))}
          >
            <button
              type="button"
              onClick={() => onPick(t)}
              className="flex min-w-0 flex-1 items-center gap-2 text-left"
            >
              <span
                className={cn(
                  'shrink-0 rounded-full px-1.5 py-0.5 text-2xs font-medium',
                  t.type === 'task1' ? 'bg-blue-soft text-blue' : 'bg-amber-soft text-amber',
                )}
              >
                {t.type === 'task1' ? 'T1' : 'T2'}
              </span>
              <span className="min-w-0 flex-1 truncate text-sm text-ink-700">{t.title}</span>
              <span className="shrink-0 text-xs text-ink-300">{t.createdAt.slice(5, 10)}</span>
            </button>
            <button
              type="button"
              onClick={() => onDelete(t.createdAt)}
              className="shrink-0 rounded-sm p-1 text-ink-300 opacity-0 transition-colors hover:bg-red-soft hover:text-red focus-visible:opacity-100 group-hover/item:opacity-100"
              title="删除"
              aria-label={`删除题目 ${t.title}`}
            >
              <Trash2 size={13} />
            </button>
          </li>
        ))}
      </ul>

      {/* 悬浮预览：fixed 小窗跟随 hover 条目，垂直方向放不下自动翻转 */}
      {tip && <TopicTip t={tip.t} rect={tip.rect} />}
    </div>
  )
}

/** 悬浮预览小窗：完整题目（标题 + 题干描述 + 类型 + 日期） */
function TopicTip({ t, rect }: { t: WritingTopicRecord; rect: DOMRect }) {
  const below = rect.bottom + GAP + TIP_MAX_H <= window.innerHeight - EDGE
  const left = Math.min(Math.max(rect.left, EDGE), window.innerWidth - TIP_WIDTH - EDGE)
  const top = below ? rect.bottom + GAP : Math.max(rect.top - GAP - TIP_MAX_H, EDGE)
  return (
    <div className="fixed z-30" style={{ left, top, width: TIP_WIDTH, maxHeight: TIP_MAX_H }} role="tooltip">
      <div className="max-h-[260px] overflow-y-auto rounded-xl border border-line bg-surface p-3 shadow-hover">
        <div className="mb-1.5 flex items-center gap-2">
          <span
            className={cn(
              'rounded-full px-1.5 py-0.5 text-2xs font-medium',
              t.type === 'task1' ? 'bg-blue-soft text-blue' : 'bg-amber-soft text-amber',
            )}
          >
            {t.type === 'task1' ? 'Task 1 图表描述' : 'Task 2 议论文'}
          </span>
          <span className="text-xs text-ink-400">{t.createdAt.slice(5, 10)}</span>
        </div>
        <p className="text-md font-medium leading-snug text-ink-900">{t.title}</p>
        <p className="mt-1.5 whitespace-pre-wrap text-sm leading-relaxed text-ink-600">{t.description}</p>
      </div>
    </div>
  )
}
