import { useMemo, useState } from 'react'
import { Copy, Trash2, ImageOff, X } from 'lucide-react'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { useCaptureStore } from '@/store/useCaptureStore'
import { notify } from '@/lib/toast'

interface Props {
  open: boolean
  onOpenChange: (o: boolean) => void
}

export default function CapturePreviewDialog({ open, onOpenChange }: Props) {
  const records = useCaptureStore((s) => s.records)
  const remove = useCaptureStore((s) => s.remove)
  const [selected, setSelected] = useState<string | null>(null)

  const withThumb = useMemo(() => {
    return [...records]
      .filter((r) => !!r.screenshotThumb)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 12)
  }, [records])
  const selectedRec = withThumb.find((r) => r.id === selected) ?? null

  const onCopy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text)
      notify.success('已复制摘要')
    } catch {
      notify.error('复制失败')
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[880px] max-h-[85vh] overflow-hidden flex flex-col p-0 gap-0">
        <DialogHeader className="px-6 pt-6 pb-3 shrink-0">
          <DialogTitle>近期记录预览</DialogTitle>
          <DialogDescription className="text-xs">
            最多 12 张缩略图，7 天/200 条自动淘汰。
          </DialogDescription>
        </DialogHeader>

        <div className="px-6 pb-2 shrink-0 flex items-center justify-between text-xs text-ink-500">
          <span>共 {withThumb.length} 张缩略图 · 自动 {withThumb.filter((r) => r.source === 'screenshot').length} / 手动 {withThumb.filter((r) => r.source === 'manual').length}</span>
          {withThumb.length > 0 && (
            <button
              className="inline-flex items-center gap-1 text-ink-500 hover:text-ink-700"
              onClick={() => {
                const n = useCaptureStore.getState().clearThumbs()
                notify.success(n > 0 ? `已清空 ${n} 张缩略图` : '暂无缩略图')
              }}
            >
              <Trash2 size={12} /> 清空缩略图
            </button>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-6 pb-6">
          {withThumb.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-sm text-ink-400 gap-2">
              <ImageOff size={28} className="opacity-60" />
              <div>暂无缩略图</div>
              <div className="text-xs max-w-[360px] text-center leading-[18px]">
                开启缩略图保存后，新的自动/手动记录会生成缩略图。点“手动记录一次”可立即生成。
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
              {withThumb.map((r) => {
                let det: { captureSource?: string; captureErr?: string; visionFailed?: boolean; visionErr?: string } | undefined
                try { det = r.details ? JSON.parse(r.details) as { captureSource?: string; captureErr?: string; visionFailed?: boolean; visionErr?: string } : undefined } catch { det = undefined }
                const isSystem = det?.captureSource === 'system'
                const time = new Date(r.startedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
                return (
                  <div
                    key={r.id}
                    className="group relative overflow-hidden rounded-md border border-line bg-surface cursor-pointer hover:border-line-strong transition-colors"
                    onClick={() => setSelected(r.id)}
                  >
                    <div className="relative aspect-[16/10] bg-subtle overflow-hidden">
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={r.screenshotThumb} alt={r.summary.slice(0, 20)} className="h-full w-full object-cover" loading="lazy" />
                      <div className="absolute left-1.5 top-1.5 flex items-center gap-1">
                        <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium leading-none ${isSystem ? 'bg-emerald-600 text-white' : 'bg-slate-700 text-white'}`}>
                          {isSystem ? '全屏' : '应用内'}
                        </span>
                        <span className={`rounded px-1 py-0.5 text-[10px] ${r.source === 'manual' ? 'bg-amber-500 text-white' : 'bg-black/60 text-white'}`}>
                          {r.source === 'manual' ? '手动' : '自动'}
                        </span>
                        {det?.visionFailed && (
                          <span className="rounded bg-red-600 px-1 py-0.5 text-[10px] font-medium leading-none text-white">视觉失败</span>
                        )}
                      </div>
                      <span className="absolute right-1.5 top-1.5 rounded bg-black/55 px-1 py-0.5 text-[10px] text-white">{time}</span>
                      {det?.captureErr ? (
                        <span className="absolute bottom-1 left-1 right-1 truncate rounded bg-amber-500/90 px-1 py-0.5 text-[10px] text-white">{det.captureErr.slice(0, 32)}</span>
                      ) : null}
                    </div>
                    <div className="p-2">
                      <div className="flex items-center gap-1.5 mb-1">
                        <span className="rounded bg-brand-100 px-1 py-0.5 text-[10px] font-medium text-brand-700">{r.category}</span>
                        <span className="text-[10px] text-ink-400">{new Date(r.startedAt).toLocaleDateString('zh-CN')}</span>
                      </div>
                      <div className="line-clamp-2 text-xs leading-[16px] text-ink-700">{r.summary}</div>
                    </div>
                    <div className="absolute right-1 bottom-1 flex items-center gap-1 opacity-90">
                      <button
                        className="rounded bg-white/90 p-1.5 shadow hover:bg-white"
                        onClick={(e) => { e.stopPropagation(); void onCopy(r.summary) }}
                        title="复制摘要"
                      >
                        <Copy size={12} className="text-ink-600" />
                      </button>
                      <button
                        className="rounded bg-white/90 p-1.5 shadow hover:bg-white"
                        onClick={(e) => { e.stopPropagation(); remove(r.id); notify.success('已删除') }}
                        title="删除"
                      >
                        <Trash2 size={12} className="text-red-500" />
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        {selectedRec && (
          <div className="absolute inset-0 z-10 flex flex-col bg-surface">
            <div className="flex items-center justify-between border-b border-line px-4 py-3 shrink-0">
              <div className="min-w-0">
                <div className="text-sm font-medium text-ink-900 truncate">{selectedRec.summary.slice(0, 40)}</div>
                <div className="text-xs text-ink-400">{new Date(selectedRec.startedAt).toLocaleString('zh-CN')} · {selectedRec.category}</div>
              </div>
              <button className="rounded-md border border-line p-1.5 hover:bg-subtle" onClick={() => setSelected(null)} aria-label="关闭">
                <X size={16} />
              </button>
            </div>
            <div className="flex-1 overflow-auto p-4 flex flex-col gap-3">
              <div className="rounded-md border border-line overflow-hidden bg-subtle">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={selectedRec.screenshotThumb} alt="preview" className="w-full h-auto" />
              </div>
              <div className="rounded-md border border-line bg-subtle px-3 py-2 text-sm leading-[20px] text-ink-700">{selectedRec.summary}</div>
              {selectedRec.details && (() => {
                try {
                  const d = JSON.parse(selectedRec.details) as {
                    provider?: string; model?: string; app?: string; windowTitle?: string
                    captureSource?: string; captureErr?: string; visionFailed?: boolean; visionErr?: string
                  }
                  return (
                    <div className="flex flex-col gap-2">
                      <div className="text-xs text-ink-500 leading-[18px]">
                        来源 {d.captureSource ?? '?'} {d.captureErr ? `· ${d.captureErr}` : ''} · {d.provider}/{d.model}
                        {d.app ? ` · 上下文 ${d.app}${d.windowTitle ? ` / ${d.windowTitle}` : ''}` : ''}
                      </div>
                      {d.visionFailed && (
                        <div className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs leading-[18px] text-red-700">
                          <span className="font-medium">视觉分析失败</span>，本条摘要由本地兜底生成，不含画面信息。
                          {d.visionErr ? <div className="mt-1 break-all text-red-600">{d.visionErr}</div> : null}
                        </div>
                      )}
                    </div>
                  )
                } catch { return null }
              })()}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
