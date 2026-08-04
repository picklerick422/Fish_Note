import { Check, Loader2 } from 'lucide-react'
import { useImportStore } from '@/store/useImportStore'

/**
 * 顶栏全局导入进度胶囊：后台导入（弹窗已关闭）或待确认时跨页面常驻，
 * 底部细进度条显示整体进度，点击重开导入弹窗。
 */
export default function ImportProgressPill() {
  const job = useImportStore((s) => s.job)
  const openModal = useImportStore((s) => s.openModal)
  // 弹窗打开且正在运行时不显示（弹窗内已有整体进度条）；后台最小化或待确认时跨页面常驻
  if (!job) return null
  if (!job.minimized && job.phase !== 'ready') return null

  const running = job.phase === 'reading' || job.phase === 'extracting'
  const pct = job.total > 0 ? Math.min(100, Math.round((job.doneCount / job.total) * 100)) : 0
  const label = running
    ? `${job.phase === 'reading' ? '读取' : '提炼'} ${job.doneCount}/${job.total || '…'}`
    : `待确认 ${job.rows.length} 张卡片`

  return (
    <button
      type="button"
      onClick={openModal}
      className="relative flex h-7 items-center gap-1.5 overflow-hidden rounded-sm border border-line bg-surface px-3 text-sm text-ink-600 shadow-card transition-colors hover:border-line-strong"
      title={running ? '点击查看导入进度' : '点击确认导入'}
    >
      {running ? (
        <Loader2 size={13} className="shrink-0 animate-spin text-ai-500" />
      ) : (
        <Check size={13} className="shrink-0 text-ai-500" />
      )}
      <span className="shrink-0">{label}</span>
      {running && (
        <span className="absolute inset-x-0 bottom-0 h-[2px] bg-subtle">
          <span className="block h-full bg-ai-500 transition-all duration-300" style={{ width: `${pct}%` }} />
        </span>
      )}
    </button>
  )
}
