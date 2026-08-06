import { useState } from 'react'
import {
  Check,
  FileText,
  Files,
  FolderInput,
  Loader2,
  Minimize2,
  Trash2,
  UploadCloud,
  X,
} from 'lucide-react'
import { useImportStore, type ImportJob, type ImportRow } from '@/store/useImportStore'
import type { KnowledgeLevel } from '@/types'
import { KNOWLEDGE_LEVELS, DEFAULT_KNOWLEDGE_LEVEL } from '@/types'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { cn } from '@/lib/utils'

interface ImportModalProps {
  /** 已有分类（确认列表 datalist 自动补全） */
  categories: string[]
}

/**
 * 从文件/文件夹导入知识（进度界面 + 后台导入）。
 * 读取/提炼任务由全局 useImportStore 驱动：弹窗只负责渲染当前 job 的进度/确认视图，
 * 点「后台进行」关弹窗后任务继续，顶栏进度胶囊可随时点回。
 */
export default function ImportModal({ categories }: ImportModalProps) {
  const job = useImportStore((s) => s.job)
  const modalOpen = useImportStore((s) => s.modalOpen)
  const closeModal = useImportStore((s) => s.closeModal)
  const startImport = useImportStore((s) => s.startImport)
  const startImportFromFiles = useImportStore((s) => s.startImportFromFiles)
  const cancelImport = useImportStore((s) => s.cancelImport)
  const minimizeToBackground = useImportStore((s) => s.minimizeToBackground)
  const commitImport = useImportStore((s) => s.commitImport)
  const patchRow = useImportStore((s) => s.patchRow)
  const toggleRow = useImportStore((s) => s.toggleRow)
  const toggleAll = useImportStore((s) => s.toggleAll)
  const [dragOver, setDragOver] = useState(false)
  // 提炼级别：整批共享，导入开始前可选，任务开始后锁定
  const [level, setLevel] = useState<KnowledgeLevel>(DEFAULT_KNOWLEDGE_LEVEL)

  const running = job?.phase === 'reading' || job?.phase === 'extracting'
  const includedCount = job ? job.rows.filter((r) => r.included && r.ok).length : 0

  const handleDrop = async (e: React.DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const files = Array.from(e.dataTransfer.files ?? [])
    if (files.length > 0) void startImportFromFiles(files, level)
  }

  return (
    <Dialog open={modalOpen} onOpenChange={(o) => !o && closeModal()}>
      <DialogContent className="flex max-h-[80vh] max-w-2xl flex-col rounded-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-md font-semibold">
            <FileText size={16} className="text-ai-500" />
            从文件导入知识
          </DialogTitle>
          <DialogDescription className="text-sm text-ink-500">
            {running
              ? job!.phase === 'reading'
                ? `正在读取文件（${job!.doneCount}/${job!.total || '…'}）…`
                : `AI 正在提炼（${job!.doneCount}/${job!.total}）…`
              : job?.phase === 'ready'
                ? 'AI 已预填标题/分类/摘要，可逐卡修改后导入'
                : '支持选择整个文件夹；文件夹内每个文件（含子文件夹）都会生成一张知识卡片'}
          </DialogDescription>
        </DialogHeader>

        {/* 提炼级别：整批共享；导入开始后锁定（避免并发提炼中途换级别造成不一致） */}
        <div className="flex shrink-0 items-center gap-2">
          <span className="shrink-0 text-sm text-ink-500">提炼深度</span>
          <div className="flex rounded-md bg-subtle p-0.5">
            {KNOWLEDGE_LEVELS.map((l) => (
              <button
                key={l.value}
                type="button"
                disabled={!!job}
                onClick={() => setLevel(l.value)}
                className={cn(
                  'h-6 rounded-sm px-2 text-xs font-medium transition-colors',
                  level === l.value ? 'bg-ai-500 text-white shadow-card' : 'text-ink-500 hover:text-ink-900',
                )}
              >
                {l.label}
              </button>
            ))}
          </div>
          {job && <span className="shrink-0 text-xs text-ink-400">（导入中已锁定）</span>}
        </div>

        {/* ── 选择来源（无任务时） ── */}
        {!job && (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto py-2">
            <div
              onDragOver={(e) => { e.preventDefault(); setDragOver(true) }}
              onDragLeave={() => setDragOver(false)}
              onDrop={handleDrop}
              className={cn(
                'flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed px-6 py-10 text-center transition-colors',
                dragOver ? 'border-ai-400 bg-ai-50/60' : 'border-line-strong',
              )}
            >
              <UploadCloud size={30} className={cn('transition-colors', dragOver ? 'text-ai-500' : 'text-ink-300')} />
              <p className="text-sm text-ink-500">{dragOver ? '松开鼠标导入' : '拖拽文件到此处'}</p>
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                <button
                  type="button"
                  onClick={() => void startImport('folder', level)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-sm bg-ai-500 px-3 text-sm font-medium text-white shadow-card transition-colors hover:bg-ai-600"
                >
                  <FolderInput size={14} />
                  选择文件夹
                </button>
                <button
                  type="button"
                  onClick={() => void startImport('files', level)}
                  className="inline-flex h-8 items-center gap-1.5 rounded-sm border border-line-strong bg-surface px-3 text-sm font-medium text-ink-600 transition-colors hover:border-ai-400 hover:bg-ai-50 hover:text-ai-600"
                >
                  <Files size={14} />
                  选择文件
                </button>
              </div>
              <p className="mt-2 text-xs text-ink-400">
                支持选择整个文件夹（含子文件夹内全部文件，每文件一张知识卡）；导入过程中可后台进行
              </p>
            </div>
          </div>
        )}

        {/* ── 读取/提炼进度列表 ── */}
        {running && job && <ProgressView job={job} />}

        {/* ── 待确认编辑列表 ── */}
        {job?.phase === 'ready' && (
          <ConfirmView job={job} categories={categories} patchRow={patchRow} toggleRow={toggleRow} toggleAll={toggleAll} />
        )}

        <DialogFooter>
          {running ? (
            <>
              <Button variant="ghost" size="sm" className="h-7 rounded-sm text-red hover:text-red" onClick={cancelImport}>
                <Trash2 size={14} />
                取消导入
              </Button>
              <Button variant="outline" size="sm" className="h-7 gap-1.5 rounded-sm" onClick={minimizeToBackground}>
                <Minimize2 size={14} />
                后台进行
              </Button>
            </>
          ) : job?.phase === 'ready' ? (
            <>
              <Button variant="ghost" size="sm" className="h-7 rounded-sm text-ink-500 hover:text-ink-900" onClick={closeModal}>
                关闭
              </Button>
              <Button
                size="sm"
                className="h-7 rounded-sm bg-ai-500 text-white hover:bg-ai-600"
                disabled={includedCount === 0}
                onClick={commitImport}
              >
                <Check size={14} />
                导入 {includedCount} 张卡片
              </Button>
            </>
          ) : (
            <Button variant="ghost" size="sm" className="h-7 rounded-sm text-ink-500 hover:text-ink-900" onClick={closeModal}>
              取消
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/* ---------------- 进度视图（读取/提炼） ---------------- */

function ProgressView({ job }: { job: ImportJob }) {
  const pct = job.total > 0 ? Math.min(100, Math.round((job.doneCount / job.total) * 100)) : 0
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* 整体进度条 */}
      <div className="shrink-0 border-b border-line px-1 pb-3 pt-1">
        <div className="flex items-center justify-between text-sm">
          <span className="text-ink-500">
            {job.phase === 'reading' ? '读取文件' : 'AI 提炼'} {job.doneCount}/{job.total || '…'}
          </span>
          <span className="tabular-nums text-ink-700">{pct}%</span>
        </div>
        <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-subtle">
          <div className="h-full rounded-full bg-ai-500 transition-all duration-300" style={{ width: `${pct}%` }} />
        </div>
        {job.failCount > 0 && (
          <p className="mt-1 text-xs text-ink-400">{job.failCount} 个文件提炼失败</p>
        )}
      </div>

      {/* 每文件进度 */}
      <div className="min-h-0 flex-1 space-y-1.5 overflow-y-auto py-2">
        {job.rows.map((row) => (
          <RowProgress key={row.id} row={row} />
        ))}
      </div>
    </div>
  )
}

function RowProgress({ row }: { row: ImportRow }) {
  return (
    <div className="rounded-md border border-line bg-surface p-2.5">
      <div className="flex items-center gap-2">
        <FileText size={13} className={cn('shrink-0', row.status === 'failed' ? 'text-red' : 'text-ink-400')} />
        <span className="min-w-0 flex-1 truncate text-sm text-ink-700" title={row.path ?? row.fileName}>
          {row.path ?? row.fileName}
        </span>
        <StatusChip status={row.status} />
      </div>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-subtle">
        {row.status === 'done' ? (
          <div className="h-full w-full rounded-full bg-green-500" />
        ) : row.status === 'failed' ? (
          <div className="h-full w-full rounded-full bg-red-500" />
        ) : (
          <div className="sg-bar-running h-full w-1/3 rounded-full bg-ai-500" />
        )}
      </div>
    </div>
  )
}

function StatusChip({ status }: { status: ImportRow['status'] }) {
  const map = {
    reading: { label: '读取中', cls: 'text-ink-400' },
    extracting: { label: '提炼中', cls: 'text-ai-600' },
    done: { label: '完成', cls: 'text-green-600' },
    failed: { label: '失败', cls: 'text-red' },
  } as const
  const m = map[status]
  return (
    <span className={cn('flex shrink-0 items-center gap-1 text-xs', m.cls)}>
      {(status === 'reading' || status === 'extracting') && <Loader2 size={11} className="animate-spin" />}
      {status === 'done' && <Check size={11} />}
      {status === 'failed' && <X size={11} />}
      {m.label}
    </span>
  )
}

/* ---------------- 待确认编辑列表 ---------------- */

function ConfirmView({
  job,
  categories,
  patchRow,
  toggleRow,
  toggleAll,
}: {
  job: ImportJob
  categories: string[]
  patchRow: (id: string, patch: Partial<ImportRow>) => void
  toggleRow: (id: string) => void
  toggleAll: (on: boolean) => void
}) {
  const okCount = job.rows.filter((r) => r.ok).length
  const includedCount = job.rows.filter((r) => r.included && r.ok).length
  return (
    <>
      <div className="flex shrink-0 items-center justify-between border-b border-line px-1 pb-2">
        <span className="flex min-w-0 items-center gap-2 text-sm text-ink-500">
          {job.folderMeta?.folderName && (
            <span className="inline-flex max-w-[180px] shrink-0 items-center gap-1 truncate rounded-full bg-ai-50 px-2 py-0.5 text-xs font-medium text-ai-600">
              <FolderInput size={11} />
              <span className="truncate">{job.folderMeta.folderName}</span>
            </span>
          )}
          <span className="truncate">共 {job.rows.length} 个文件，将导入 {includedCount} 张卡片</span>
        </span>
        <button
          type="button"
          onClick={() => toggleAll(includedCount < okCount)}
          className="flex items-center gap-1 text-sm text-ai-600 transition-colors hover:text-ai-700"
        >
          <Check size={14} />
          {includedCount === okCount ? '取消全选' : '全选'}
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-2 overflow-y-auto py-2">
        {job.rows.map((d) => (
          <div key={d.id} className={cn('rounded-md border border-line bg-surface p-2.5', !d.ok && 'opacity-60')}>
            <div className="flex items-center gap-2">
              <input
                type="checkbox"
                checked={d.included}
                disabled={!d.ok}
                onChange={() => toggleRow(d.id)}
                className="h-3.5 w-3.5 accent-ai-500"
              />
              <span className="min-w-0 flex-1 truncate text-sm text-ink-400" title={d.path ?? d.fileName}>
                {d.path ?? d.fileName}
              </span>
              {d.status === 'failed' && <span className="shrink-0 text-xs text-red">提炼失败</span>}
              {!d.ok && <span className="shrink-0 text-xs text-ink-400">无法提取文字</span>}
            </div>
            <div className="mt-2 grid grid-cols-[1fr_1fr_1.2fr] gap-1.5">
              <input
                value={d.title}
                onChange={(e) => patchRow(d.id, { title: e.target.value })}
                disabled={!d.ok}
                placeholder="标题"
                className="h-7 min-w-0 rounded-sm border border-line bg-surface px-2 text-sm text-ink-700 outline-none focus:border-ai-500 disabled:opacity-60"
              />
              <div className="relative">
                <input
                  value={d.category}
                  onChange={(e) => patchRow(d.id, { category: e.target.value })}
                  list="import-categories"
                  disabled={!d.ok}
                  placeholder="分类"
                  className="h-7 w-full rounded-sm border border-line bg-surface px-2 text-sm text-ink-700 outline-none focus:border-ai-500 disabled:opacity-60"
                />
                <datalist id="import-categories">
                  {categories.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </div>
              <input
                value={d.tags.join(', ')}
                onChange={(e) =>
                  patchRow(d.id, {
                    tags: e.target.value
                      .split(/[,，\s]+/)
                      .map((t) => t.trim().replace(/^#/, ''))
                      .filter(Boolean),
                  })
                }
                disabled={!d.ok}
                placeholder="关键词（逗号分隔）"
                className="h-7 min-w-0 rounded-sm border border-line bg-surface px-2 text-sm text-ink-700 outline-none focus:border-ai-500 disabled:opacity-60"
              />
            </div>
          </div>
        ))}
      </div>
    </>
  )
}
