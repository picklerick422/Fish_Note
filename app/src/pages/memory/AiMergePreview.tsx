/**
 * AI 智能整理预览（对话框）。
 *
 * 一天一份结果：工作段变化（融合/拆分/改名）+ 关联 + 并行 + 贯穿链 + 提示。
 * 融合会改写事件块结构，默认不勾选；关联/拆分/改名默认勾选。
 * 应用后可整批撤销（store 里保留最近一次的差异）。
 */
import { useEffect, useMemo, useState } from 'react'
import { motion, useReducedMotion } from 'framer-motion'
import {
  AlertTriangle,
  GitMerge,
  Link2,
  Loader2,
  RefreshCw,
  Scissors,
  Sparkles,
  Tag,
  TriangleAlert,
  Undo2,
} from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { cn } from '@/lib/utils'
import type { AiMergeDayResult, AiMergeOp, AiWorkSegment } from '@/types/memory'
import { MemoryButton } from './shared'
import { memoryState, useMemory } from './store'

interface AiMergePreviewProps {
  /** 要预览的日期（null = 关闭） */
  dateKey: string | null
  onClose: () => void
}

const OP_LABEL: Record<AiMergeOp['op'], string> = {
  fuse: '合并',
  split: '拆分',
  relate: '关联',
  rename: '改名',
}

const OP_HINT: Record<AiMergeOp['op'], string> = {
  fuse: '会改写事件块结构（原块进入双时态历史，可整批撤销）',
  split: '把一个工作段拆成多个，不改事件块；拆分后各段仍属同一件事',
  relate: '只建立关系、保留两段，不改事件块',
  rename: '统一工作段命名，不改事件块',
}

const RELATION_TEXT: Record<AiMergeDayResult['relations'][number]['type'], string> = {
  'same-line': '同一件事的另一段',
  continued: '跨天接续',
  parallel: '并行推进',
  interrupted: '被它打断',
}

function OpIcon({ op }: { op: AiMergeOp['op'] }) {
  const size = 14
  if (op === 'fuse') return <GitMerge size={size} />
  if (op === 'split') return <Scissors size={size} />
  if (op === 'relate') return <Link2 size={size} />
  return <Tag size={size} />
}

/** op 涉及的段名（融合/拆分/关联/改名都从 baseSegments + segments 里取） */
function opTitle(op: AiMergeOp, lookup: Map<string, AiWorkSegment>): string {
  const name = (id: string) => lookup.get(id)?.title ?? id
  if (op.op === 'fuse') return `${op.segments.length} 段合成「${op.title}」`
  if (op.op === 'split') {
    return `「${name(op.from)}」${op.summary ?? `拆出「${op.title}」（${op.blockIds.length} 块）`}`
  }
  if (op.op === 'relate') return `${RELATION_TEXT[op.relation]}：${name(op.a)} ↔ ${name(op.b)}`
  return `「${name(op.segment)}」→「${op.title ?? op.topic ?? '同名'}」`
}

function opDetail(op: AiMergeOp): string {
  if (op.op === 'fuse') {
    const c = op.conditions
    return [
      c.sameDay ? '同一天' : '跨天',
      `最大空隙 ${c.gapMinutes}min`,
      c.noBlocksInGap ? '空隙内无其他块' : '空隙内有其他块',
      c.noParallel ? '无并行证据' : '存在并行证据',
    ].join(' · ')
  }
  if (op.op === 'relate' && op.switches && op.switches > 0) return `${op.reason}（交替 ${op.switches} 次）`
  return op.reason
}

export default function AiMergePreview({ dateKey, onClose }: AiMergePreviewProps) {
  const days = useMemory((s) => s.days)
  const busy = useMemory((s) => s.syncing)
  const reduceMotion = useReducedMotion()
  const [picked, setPicked] = useState<Record<string, boolean>>({})
  const [working, setWorking] = useState(false)

  const result = dateKey ? days[dateKey]?.aiMerge : undefined
  const lookup = useMemo(() => {
    const map = new Map<string, AiWorkSegment>()
    for (const seg of result?.baseSegments ?? []) map.set(seg.id, seg)
    for (const seg of result?.segments ?? []) map.set(seg.id, seg)
    return map
  }, [result])

  // 默认勾选：融合默认不勾（改写块结构需逐条确认），其余默认勾
  useEffect(() => {
    if (!result) {
      setPicked({})
      return
    }
    const next: Record<string, boolean> = {}
    for (const op of result.ops) next[op.id] = op.op !== 'fuse'
    setPicked(next)
  }, [result])

  if (!result || !dateKey) return null

  const pickedIds = result.ops.filter((op) => picked[op.id]).map((op) => op.id)
  const busyNow = working || busy

  const apply = async () => {
    setWorking(true)
    try {
      await memoryState().applyAiMerge(dateKey, pickedIds)
      onClose()
    } finally {
      setWorking(false)
    }
  }

  const undo = async () => {
    setWorking(true)
    try {
      await memoryState().undoAiMerge(dateKey)
    } finally {
      setWorking(false)
    }
  }

  const rerun = async () => {
    setWorking(true)
    try {
      await memoryState().runAiMerge(dateKey)
    } finally {
      setWorking(false)
    }
  }

  return (
    <Dialog open={!!dateKey} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        style={{ animation: 'none' }}
        className="max-h-[88vh] -translate-x-1/2 -translate-y-1/2 overflow-hidden rounded-xl border-line bg-surface p-0 sm:max-w-3xl"
      >
        <motion.div
          initial={reduceMotion ? false : { scale: 0.96, y: 8, opacity: 0 }}
          animate={{ scale: 1, y: 0, opacity: 1 }}
          transition={reduceMotion ? { duration: 0 } : { type: 'spring', stiffness: 400, damping: 30 }}
          className="flex max-h-[88vh] flex-col gap-4 overflow-y-auto p-6"
        >
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Sparkles size={16} className="text-brand-500" />
              AI 智能整理 · {dateKey}
              {result.status === 'stale' && (
                <span className="inline-flex items-center gap-1 rounded-full bg-amber-soft px-2 py-0.5 text-xs font-medium text-amber">
                  <TriangleAlert size={11} />
                  块已变更
                </span>
              )}
            </DialogTitle>
            <DialogDescription className="leading-5">
              {result.analysis.overview || 'AI 已按「同一件事 / 并行 / 被间隔」重新梳理这一天。'}
            </DialogDescription>
          </DialogHeader>

          {result.analysis.narrative && (
            <p className="rounded-lg border border-line bg-subtle px-4 py-3 text-sm leading-6 text-ink-500">
              {result.analysis.narrative}
            </p>
          )}

          {result.analysis.warnings.length > 0 && (
            <ul className="flex flex-col gap-2 rounded-lg border border-amber/40 bg-amber-soft px-4 py-3">
              {result.analysis.warnings.map((w, i) => (
                <li key={i} className="flex items-start gap-1.5 text-sm leading-5 text-amber">
                  <AlertTriangle size={12} className="mt-1 shrink-0" />
                  <span>{w}</span>
                </li>
              ))}
            </ul>
          )}

          {result.ops.length === 0 ? (
            <p className="py-6 text-center text-sm text-ink-400">这一天的记录已经比较完整，AI 没有提出结构改动。</p>
          ) : (
            <ul className="flex flex-col gap-1.5">
              {result.ops.map((op) => (
                <li
                  key={op.id}
                  className={cn(
                    'flex items-start gap-3 rounded-lg border px-3.5 py-3 transition-colors',
                    picked[op.id] ? 'border-brand-300 bg-brand-50/40' : 'border-line bg-surface',
                  )}
                >
                  <input
                    type="checkbox"
                    className="mt-1 size-4 shrink-0 accent-[var(--brand-500)]"
                    checked={!!picked[op.id]}
                    onChange={(e) => setPicked((prev) => ({ ...prev, [op.id]: e.target.checked }))}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="inline-flex items-center gap-1 rounded-xs bg-subtle px-1.5 py-0.5 text-xs font-medium text-ink-500">
                        <OpIcon op={op.op} />
                        {OP_LABEL[op.op]}
                      </span>
                      <span className="text-sm font-medium text-ink-900">{opTitle(op, lookup)}</span>
                      <span className="tnum text-xs text-ink-300">置信 {Math.round(op.confidence * 100)}%</span>
                    </div>
                    <p className="mt-0.5 text-xs leading-4 text-ink-400">{opDetail(op)}</p>
                    {op.op === 'fuse' && <p className="mt-0.5 text-xs leading-4 text-amber">{OP_HINT.fuse}</p>}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {result.focusChains.length > 0 && (
            <div className="rounded-lg border border-line bg-subtle/50 px-4 py-3">
              <p className="text-xs font-medium text-ink-400">贯穿这一天的重点</p>
              <ul className="mt-1 flex flex-col gap-1">
                {result.focusChains.map((chain) => (
                  <li key={chain.id} className="text-sm leading-5 text-ink-700">
                    <span className={cn('mr-1 rounded-sm px-1 text-xs', chain.kind === 'main' ? 'bg-brand-50 text-brand-600' : 'bg-subtle text-ink-400')}>
                      {chain.kind === 'main' ? '主线' : '支线'}
                    </span>
                    {chain.title}
                    {chain.summary && <span className="text-ink-400"> · {chain.summary}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2 border-t border-line pt-4">
            <span className="text-xs text-ink-400">
              已选 {pickedIds.length}/{result.ops.length} 项
              {result.applied ? ` · 上次应用 ${result.applied.at.slice(11, 16)}` : ''}
            </span>
            <div className="ml-auto flex flex-wrap items-center gap-1.5">
              {result.applied && (
                <MemoryButton size="sm" variant="ghost" disabled={busyNow} onClick={() => void undo()} title="撤销上一次应用">
                  <Undo2 size={13} />
                  撤销应用
                </MemoryButton>
              )}
              <MemoryButton size="sm" variant="ghost" disabled={busyNow} onClick={() => void rerun()} title="重新分析这一天">
                {working ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />}
                重新分析
              </MemoryButton>
              <MemoryButton size="sm" variant="secondary" onClick={onClose}>
                关闭
              </MemoryButton>
              <MemoryButton size="sm" variant="primary" disabled={busyNow || pickedIds.length === 0} onClick={() => void apply()}>
                {working ? <Loader2 size={13} className="animate-spin" /> : null}
                应用选中项
              </MemoryButton>
            </div>
          </div>

          <p className="text-xs leading-4 text-ink-300">
            默认只勾选不改写事件块的动作；勾选「合并」后应用，会把多段合成一个事件块（可整批撤销）。
          </p>
        </motion.div>
      </DialogContent>
    </Dialog>
  )
}
