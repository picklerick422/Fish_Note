import { useEffect, useState } from 'react'
import { Trash2 } from 'lucide-react'
import type { WritingEssay } from '@/types'
import { CardHead, CountPill, FeatureCard, RowList } from './ui'
import { cn } from '@/lib/utils'

/** 每页条数：历史列表按页加载，避免大列表一次全渲染 */
const PAGE_SIZE = 20

/** 分数 → 语义色：≥7 优秀（ai）/ ≥6 达标（brand）/ 其余待提升（amber） */
export function scoreTone(total: number) {
  if (total >= 7) return { stroke: 'var(--ai-500)', pill: 'bg-ai-50 text-ai-600' }
  if (total >= 6) return { stroke: 'var(--brand-500)', pill: 'bg-brand-50 text-brand-600' }
  return { stroke: 'var(--amber)', pill: 'bg-amber-soft text-amber' }
}

interface EssayHistoryListProps {
  /** 全部批改记录（新在前）；内部按页展示 */
  essays: WritingEssay[]
  activeId: string | null
  onOpen: (id: string) => void
  /** 请求删除（父组件负责二次确认） */
  onDelete: (id: string) => void
  span: string
  index: number
  maxHeight?: string
  /** 等高模式：卡片纵向撑满父容器，列表区 flex-1 吃满剩余空间（编辑态右栏等高布局用） */
  fill?: boolean
  className?: string
}

/** 批改历史列表：编辑态右栏（4col）与结果态底部（12col 通栏）共用 */
export default function EssayHistoryList({
  essays,
  activeId,
  onOpen,
  onDelete,
  span,
  index,
  maxHeight = 'max-h-[420px]',
  fill = false,
  className,
}: EssayHistoryListProps) {
  const [visible, setVisible] = useState(PAGE_SIZE)
  // 挂载（编辑态 ⇄ 结果态切换）时回到首页
  useEffect(() => setVisible(PAGE_SIZE), [])

  const shown = essays.slice(0, visible)
  return (
    <FeatureCard span={span} index={index} className={cn(fill && 'flex min-h-0 flex-col', className)}>
      <CardHead title="批改历史" aside={<CountPill>{essays.length} 篇</CountPill>} />
      <RowList className={cn('mt-3 overflow-y-auto', fill ? 'min-h-0 flex-1' : maxHeight)}>
        {shown.map((e) => {
          const tone = scoreTone(e.score.total)
          return (
            <div
              key={e.id}
              className={cn(
                'group flex items-center gap-3 rounded-md px-2 py-2.5 transition-colors hover:bg-subtle',
                activeId === e.id && 'bg-subtle',
              )}
            >
              <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums', tone.pill)}>
                {e.score.total > 0 ? e.score.total.toFixed(1) : '—'}
              </span>
              <button
                onClick={() => onOpen(e.id)}
                className="flex min-w-0 flex-1 flex-col items-start text-left"
              >
                <span className="w-full truncate text-md font-medium text-ink-900">{e.summary ?? e.title}</span>
                <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
                  {e.createdAt.slice(0, 10)}
                </span>
              </button>
              <button
                onClick={() => onDelete(e.id)}
                className="shrink-0 rounded-sm p-1.5 text-ink-300 opacity-0 transition-colors hover:bg-red-soft hover:text-red focus-visible:opacity-100 group-hover:opacity-100"
                title="删除"
                aria-label={`删除 ${e.title}`}
              >
                <Trash2 size={14} />
              </button>
            </div>
          )
        })}
      </RowList>
      {visible < essays.length && (
        <button
          type="button"
          onClick={() => setVisible((v) => v + PAGE_SIZE)}
          className="mt-3 w-full rounded-md border border-line py-2 text-sm font-medium text-ink-500 transition-colors hover:border-ai-400 hover:bg-subtle hover:text-ink-700"
        >
          加载更多（还有 {essays.length - visible} 篇）
        </button>
      )}
    </FeatureCard>
  )
}
