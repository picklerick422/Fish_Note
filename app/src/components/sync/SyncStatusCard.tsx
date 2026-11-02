/**
 * 增量同步状态卡（DESIGN §7.7）：状态文案 / 立即同步 / 自动同步开关 / 冲突入口 / 诊断面板。
 * 由设置页「备份与迁移」面板承载；浏览器直接打开时只提示「仅鸿蒙壳内启用」。
 */
import { useState } from 'react'
import { AlertTriangle, ChevronDown, CloudOff, Loader2, RefreshCw, Zap } from 'lucide-react'
import { refreshSyncDiagnostics, setAutoSyncFromWeb, syncNowFromWeb, openConflictCenter } from '@/lib/syncBridge'
import { useSyncStore } from '@/store/useSyncStore'
import { cn } from '@/lib/utils'
import SyncConflictCenter from './SyncConflictCenter'

function formatBytes(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function formatTime(ts: number | null | undefined): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

const BTN = 'inline-flex items-center gap-1.5 rounded-md border border-line px-2.5 py-1.5 text-xs text-ink-700 transition-colors hover:bg-brand-50 hover:text-brand-700 disabled:opacity-50'
const HINT = 'text-xs leading-5 text-ink-400'

export default function SyncStatusCard() {
  const inShell = useSyncStore((s) => s.inShell)
  const view = useSyncStore((s) => s.view)
  const busy = useSyncStore((s) => s.busy)
  const diagnostics = useSyncStore((s) => s.diagnostics)
  const [diagOpen, setDiagOpen] = useState(false)

  if (!inShell) {
    return (
      <div className="space-y-2">
        <p className={HINT}>增量同步在鸿蒙壳内自动运行（手机端 ↔ 二合一）。浏览器预览模式下不启用。</p>
      </div>
    )
  }

  const phaseText = view?.text ?? '同步未启动'
  const isError = Boolean(view?.banner) || view?.phase === 'error'
  const syncing = view?.phase === 'syncing' || view?.phase === 'starting' || view?.phase === 'hydrating'

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span
          className={cn(
            'h-2 w-2 shrink-0 rounded-full',
            isError ? 'bg-red' : view?.paused ? 'bg-amber' : syncing ? 'bg-brand-400' : 'bg-ok',
          )}
          aria-hidden="true"
        />
        <span className={cn('text-sm', isError ? 'text-red' : 'text-ink-900')}>{phaseText}</span>
        {view?.lastSyncAt ? <span className={cn(HINT, 'tnum')}>上次 {formatTime(view.lastSyncAt)}</span> : null}
        {view?.deviceId ? <span className={cn(HINT, 'tnum')}>设备 {view.deviceId}</span> : null}
        {view ? <span className={cn(HINT, 'tnum')}>对端 {view.peerCount}</span> : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className={BTN} disabled={busy || syncing} onClick={syncNowFromWeb}>
          {syncing ? <Loader2 size={13} className="animate-spin" /> : <Zap size={13} />}
          立即同步
        </button>
        <button
          type="button"
          role="switch"
          aria-checked={view?.autoSync !== false}
          aria-label="自动同步"
          className={cn(BTN, 'gap-2')}
          disabled={busy || !view}
          onClick={() => void setAutoSyncFromWeb(view?.autoSync === false)}
        >
          <span
            className={cn(
              'relative h-3.5 w-6 rounded-full transition-colors',
              view?.autoSync === false ? 'bg-ink-300' : 'bg-brand-500',
            )}
          >
            <span
              className={cn(
                'absolute top-0.5 h-2.5 w-2.5 rounded-full bg-white transition-all',
                view?.autoSync === false ? 'left-0.5' : 'left-3',
              )}
            />
          </span>
          自动同步
        </button>
        {view && view.conflicts > 0 ? (
          <button type="button" className={cn(BTN, 'border-red/40 text-red hover:bg-red-soft hover:text-red')} onClick={() => void openConflictCenter()}>
            <AlertTriangle size={13} />
            处理 {view.conflicts} 处冲突
          </button>
        ) : null}
        {view && !view.cloudAvailable ? (
          <span className="inline-flex items-center gap-1 text-xs text-amber">
            <CloudOff size={13} /> 云空间不可用
          </span>
        ) : null}
        <button
          type="button"
          className={BTN}
          onClick={() => {
            const next = !diagOpen
            setDiagOpen(next)
            if (next) void refreshSyncDiagnostics()
          }}
        >
          <ChevronDown size={13} className={cn('transition-transform', diagOpen && 'rotate-180')} />
          诊断
        </button>
        {diagOpen ? (
          <button type="button" className={BTN} onClick={() => void refreshSyncDiagnostics()}>
            <RefreshCw size={13} /> 刷新
          </button>
        ) : null}
      </div>

      {diagOpen ? (
        <div className="space-y-1 rounded-lg border border-line p-3 text-xs text-ink-700">
          <div className="tnum">
            上次同步耗时 {diagnostics?.lastDurationMs ?? '—'} ms · 读 {formatBytes(diagnostics?.bytesRead)} · 写{' '}
            {formatBytes(diagnostics?.bytesWritten)}
          </div>
          <div className="tnum">
            待发 op {view?.pendingOps ?? 0} · 段 {diagnostics?.segments ?? '—'} · 快照{' '}
            {diagnostics?.snapshots ?? '—'} · 时钟偏移 {diagnostics?.clockSkewMs ?? '—'} ms
          </div>
          {diagnostics?.peers?.length ? (
            <div>
              {diagnostics.peers.map((peer) => (
                <div key={peer.deviceId} className="tnum">
                  {peer.deviceName || peer.deviceId} · {peer.platform} · protocol {peer.protocol} · 数据版本{' '}
                  {peer.dataVersion}
                </div>
              ))}
            </div>
          ) : (
            <div className="text-ink-400">暂无对端记录</div>
          )}
          {diagnostics?.errors?.length ? (
            <div className="max-h-32 space-y-0.5 overflow-y-auto">
              {diagnostics.errors.slice(-8).map((item, index) => (
                <div key={`${item.at}-${index}`} className="text-red">
                  {formatTime(item.at)} {item.code} {item.msg}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <SyncConflictCenter />
    </div>
  )
}
