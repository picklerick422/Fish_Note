import { useEffect, useRef, useState, type DragEvent, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, CloudUpload, Download, FileDown, RotateCw, Trash2, Upload } from 'lucide-react'
import JSZip from 'jszip'
import { format } from 'date-fns'
import { downloadBlob } from '@/lib/download'
import { notify } from '@/lib/toast'
import {
  getCloudBackupStatus,
  openCloudSpaceSettings,
  restoreFromCloudBackup,
  type CloudBackupStatus,
} from '@/lib/cloudBackup'
import {
  describeSnapshotStage,
  listShellSnapshots,
  restoreShellSnapshot,
  shellBridge,
  type ShellSnapshotList,
} from '@/lib/screenCapture'
import { SNAP_WEB_VERSION, probeWebStorage, snapshotNowFromWeb, type WebStorageProbe } from '@/lib/shellAutosave'
import { cn } from '@/lib/utils'
import SyncStatusCard from '@/components/sync/SyncStatusCard'
import type { Note } from '@/types'
import { useChatStore } from '@/store/useChatStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useReportsStore } from '@/store/useReportsStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useStatsStore } from '@/store/useStatsStore'
import { loadLocalPrefs, useLocalPrefs } from './localPrefs'
import { DangerButton, DiagPanel, GhostButton, SecondaryButton, SettingCard, SettingRow, SgModal, SgSelect } from './controls'

const LS_KEYS = {
  notes: 'sg-notes',
  reports: 'sg-reports',
  chat: 'sg-chat',
  stats: 'sg-stats',
  settings: 'sg-settings',
} as const

/** 统一的辅助文案 / 折叠诊断文案（避免同一串 class 在文件里抄十遍） */
const HINT = 'text-sm leading-[18px] tracking-[0.02em] text-ink-400'
const DIAG = 'text-xs leading-[16px] text-ink-400'

const LIMIT_BYTES = 5 * 1024 * 1024 // localStorage 上限约 5 MB

/** localStorage 实测字节；persist 尚未落盘时按内存中的状态估算 */
function bytesOf(key: string, fallback?: unknown): number {
  const raw = localStorage.getItem(key)
  if (raw != null) return raw.length * 2 // UTF-16
  return fallback === undefined ? 0 : JSON.stringify(fallback).length * 2
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`
  return `${(n / 1024).toFixed(1)} KB`
}

const KIND_DIR: Record<Note['kind'], string> = { daily: '日报', weekly: '周报', monthly: '月报', memo: '随手记', plan: '计划', knowledge: '知识卡' }

interface BackupPayload {
  app: 'fishnote'
  version: 1
  exportedAt: string
  data: {
    notes: Note[]
    notebooks: unknown[]
    reports: unknown[]
    messages: unknown[]
    stats: Record<string, unknown>
    settings: Record<string, unknown>
    localPrefs: unknown
  }
}

/** 子区块标题行：标题 + 一句辅助说明 + 右侧操作 */
function BlockHeader({ title, hint, action }: { title: string; hint?: string; action?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <span className="text-body font-medium text-ink-800">{title}</span>
      {hint && <span className={HINT}>{hint}</span>}
      {action && <div className="ml-auto flex items-center gap-2">{action}</div>}
    </div>
  )
}

/** 云备份的两条通道各占一行：序号 + 通道名 + 一句状态 */
function CloudChannel({
  index,
  title,
  status,
  tone = 'muted',
  hint,
}: {
  index: string
  title: string
  status: ReactNode
  tone?: 'ok' | 'muted' | 'warn'
  hint?: ReactNode
}) {
  return (
    <div className="flex items-start gap-3 py-2.5">
      <span className="mt-px text-sm text-ink-300">{index}</span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <span className="text-sm font-medium text-ink-700">{title}</span>
          <span
            className={cn(
              'text-sm',
              tone === 'ok' ? 'font-medium text-brand-600' : tone === 'warn' ? 'text-amber-600' : 'text-ink-500',
            )}
          >
            {status}
          </span>
        </div>
        {hint && <p className={cn('mt-0.5', DIAG)}>{hint}</p>}
      </div>
    </div>
  )
}

/** 组 4 · 数据管理（settings.md）：存储概况 / 备份迁移 / 回收站 / 危险区 */
export default function DataSection({ tab = 'storage' }: { tab?: string }) {
  const notes = useNotesStore((s) => s.notes)
  const notebooks = useNotesStore((s) => s.notebooks)
  const destroyNote = useNotesStore((s) => s.destroyNote)
  const reports = useReportsStore((s) => s.reports)
  const messages = useChatStore((s) => s.messages)
  const [prefs, updatePrefs] = useLocalPrefs()

  const [importOpen, setImportOpen] = useState(false)
  const [importData, setImportData] = useState<BackupPayload | null>(null)
  const [importError, setImportError] = useState<string | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [trashConfirm, setTrashConfirm] = useState(false)
  const [autoWipeConfirm, setAutoWipeConfirm] = useState(false)
  const [resetOpen, setResetOpen] = useState(false)
  const [resetText, setResetText] = useState('')
  const [resetting, setResetting] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  /* ---------- 壳侧本地快照（filesDir/fishnote-autosave） ---------- */
  const [snaps, setSnaps] = useState<ShellSnapshotList | null>(null)
  const [snapLoading, setSnapLoading] = useState(true)
  const [snapConfirmIdx, setSnapConfirmIdx] = useState<number | null>(null)
  const [snapInShell, setSnapInShell] = useState(true)
  /** 「立即备份一次」进行中 */
  const [snapBusy, setSnapBusy] = useState(false)
  /** Web 端存储自检结果（页面自己的 localStorage 里到底有没有东西） */
  const [probe, setProbe] = useState<WebStorageProbe | null>(null)

  const refreshSnaps = async () => {
    setSnapLoading(true)
    // 自检先做：它读的是**页面自己**的 localStorage，与壳侧看到的有可能不是一回事
    setProbe(probeWebStorage())
    const r = await listShellSnapshots()
    setSnapInShell(r !== null)
    setSnaps(r)
    setSnapConfirmIdx(null)
    setSnapLoading(false)
  }

  /**
   * 让壳侧立刻写一份快照。存在的理由有两个：
   * ① 用户不必等 5 分钟才知道备份到底有没有在工作；
   * ② 链路失败时把「卡在哪一步」当场弹出来 —— 以前这条链路失败是静默的，只能连 hdc 捞 hilog。
   *
   * 走的是 `snapshotNowFromWeb`：页面自己读 + 分片推送为主，壳侧拉取仅作回退。
   */
  const doSnapshotNow = async () => {
    setSnapBusy(true)
    try {
      const r = await snapshotNowFromWeb()
      if (r.ok) {
        const how = r.stage === 'push-ok'
          ? `页面推送 ${r.keys} 个键${r.chunks ? ` / ${r.chunks} 片` : ''}`
          : `壳侧拉取 ${formatBytes(r.bytes)}`
        notify.success(`已写入快照 #${r.slot < 0 ? 0 : r.slot}（${how}）`)
      } else {
        notify.error(`备份失败：${describeSnapshotStage(r.stage)}${r.err ? `（${r.err}）` : ''}`)
      }
    } finally {
      setSnapBusy(false)
      await refreshSnaps()
    }
  }

  /* ---------- 华为云空间备份（系统「备份恢复框架」） ---------- */
  const [cloud, setCloud] = useState<CloudBackupStatus | null>(null)
  const [cloudLoading, setCloudLoading] = useState(true)
  const [cloudInShell, setCloudInShell] = useState(true)
  const [cloudConfirm, setCloudConfirm] = useState(false)
  const [cloudBusy, setCloudBusy] = useState(false)

  const refreshCloud = async () => {
    setCloudLoading(true)
    const r = await getCloudBackupStatus()
    setCloudInShell(r !== null)
    setCloud(r)
    setCloudConfirm(false)
    setCloudLoading(false)
  }

  useEffect(() => { void refreshSnaps(); void refreshCloud() }, [])

  const doRestoreCloud = async () => {
    setCloudConfirm(false)
    setCloudBusy(true)
    try {
      const r = await restoreFromCloudBackup()
      if (r?.ok) notify.success(`已用云空间备份恢复 ${r.keys ?? 0} 项数据，页面即将重载`)
      else notify.error(`恢复失败：${r?.err || '未知原因'}`)
    } catch (e) {
      notify.error(`恢复失败：${e instanceof Error ? e.message : String(e)}`)
    } finally {
      setCloudBusy(false)
    }
  }

  const openCloudSpace = async () => {
    try {
      const r = await openCloudSpaceSettings()
      if (!r?.ok) notify.info('没能直接打开云空间，请手动前往「设置 > 华为账号 > 云空间 > 云备份」')
    } catch {
      notify.info('没能直接打开云空间，请手动前往「设置 > 华为账号 > 云空间 > 云备份」')
    }
  }

  const doRestoreSnap = async (idx: number) => {
    setSnapConfirmIdx(null)
    try {
      const r = await restoreShellSnapshot(idx)
      if (r?.ok) notify.success(`已用快照 #${idx} 恢复 ${r.keys ?? 0} 项数据，页面即将重载`)
      else notify.error(`恢复失败：${r?.err || '未知原因'}`)
    } catch (e) {
      notify.error(`恢复失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  /* ---------- 存储概况（每次渲染从 localStorage 实测，开销极小） ---------- */
  const storage = (() => {
    const parts = [
      { key: 'notes', label: '便签', bytes: bytesOf(LS_KEYS.notes, { notes, notebooks }), color: 'var(--brand-500)' },
      { key: 'reports', label: '报告', bytes: bytesOf(LS_KEYS.reports, { reports }), color: 'var(--blue)' },
      { key: 'chat', label: '对话', bytes: bytesOf(LS_KEYS.chat, { messages }), color: 'var(--ai-500)' },
      {
        key: 'settings',
        label: '设置与统计',
        bytes:
          bytesOf(LS_KEYS.settings, useSettingsStore.getState()) +
          bytesOf(LS_KEYS.stats, useStatsStore.getState()) +
          bytesOf('sg-local-prefs', loadLocalPrefs()),
        color: 'var(--ink-300)',
      },
    ]
    const total = parts.reduce((s, p) => s + p.bytes, 0)
    return { parts, total, pct: (total / LIMIT_BYTES) * 100 }
  })()

  const over80 = storage.pct > 80
  // 端云文件协同的 location：1=仅本地 2=仅云端 3=本地+云端 —— 3 即「已同步到华为云空间」
  const cloudSynced = cloud?.sync.location === 3
  const deletedCount = notes.filter((n) => n.deletedAt).length
  /** 自动记录日报（收录里那些）：status 有值即为自动生成，手动报告不带 status */
  const autoReports = reports.filter((r) => r.status === 'draft' || r.status === 'final')

  /* ---------- 导出 ---------- */
  const exportJSON = () => {
    const stats = useStatsStore.getState()
    const settings = useSettingsStore.getState()
    const payload: BackupPayload = {
      app: 'fishnote',
      version: 1,
      exportedAt: new Date().toISOString(),
      data: {
        notes,
        notebooks,
        reports,
        messages,
        stats: {
          activity: stats.activity,
          inspiration: stats.inspiration,
          inspirationWeek: stats.inspirationWeek,
          inspirationSeries: stats.inspirationSeries,
          level: stats.level,
          xp: stats.xp,
          tokenUsage: stats.tokenUsage,
          achievements: stats.achievements,
          counters: stats.counters,
        },
        settings: { theme: settings.theme, userName: settings.userName, ai: settings.ai, welcomed: settings.welcomed },
        localPrefs: loadLocalPrefs(),
      },
    }
    void downloadBlob(
      `fishnote-backup-${format(new Date(), 'yyyyMMdd')}.json`,
      new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }),
    )
    notify.success('已导出完整数据 JSON')
  }

  const exportMarkdown = async () => {
    const zip = new JSZip()
    const live = notes.filter((n) => !n.deletedAt)
    for (const n of live) {
      const safe = n.title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || '未命名便签'
      const header = `# ${n.title}\n\n> 类型：${KIND_DIR[n.kind]} · 创建于 ${format(new Date(n.createdAt), 'yyyy-MM-dd HH:mm')}${n.tags.length ? ` · 标签：${n.tags.map((t) => '#' + t).join(' ')}` : ''}\n\n---\n\n`
      zip.file(`${KIND_DIR[n.kind]}/${safe}.md`, header + n.contentMarkdown)
    }
    const blob = await zip.generateAsync({ type: 'blob' })
    await downloadBlob(`fishnote-notes-${format(new Date(), 'yyyyMMdd')}.zip`, blob)
    notify.success(`已导出 ${live.length} 条便签（Markdown 打包）`)
  }

  /* ---------- 导入 ---------- */
  const parseImport = (text: string): BackupPayload => {
    const parsed = JSON.parse(text) as BackupPayload
    if (!parsed || typeof parsed !== 'object' || !parsed.data || !Array.isArray(parsed.data.notes)) {
      throw new Error('invalid')
    }
    return parsed
  }

  const handleFile = async (file: File) => {
    setImportError(null)
    try {
      const text = await file.text()
      const payload = parseImport(text)
      setImportData(payload)
      setImportOpen(true)
    } catch {
      setImportError('文件校验失败：不是有效的 FishNote 备份 JSON')
    }
  }

  const onDrop = (e: DragEvent) => {
    e.preventDefault()
    setDragOver(false)
    const file = e.dataTransfer.files?.[0]
    if (file) void handleFile(file)
  }

  const confirmImport = () => {
    if (!importData) return
    const d = importData.data
    try {
      localStorage.setItem(LS_KEYS.notes, JSON.stringify({ state: { notes: d.notes, notebooks: d.notebooks ?? [] }, version: 1 }))
      localStorage.setItem(LS_KEYS.reports, JSON.stringify({ state: { reports: d.reports ?? [] }, version: 1 }))
      localStorage.setItem(LS_KEYS.chat, JSON.stringify({ state: { messages: d.messages ?? [] }, version: 1 }))
      if (d.stats) localStorage.setItem(LS_KEYS.stats, JSON.stringify({ state: d.stats, version: 1 }))
      if (d.settings) localStorage.setItem(LS_KEYS.settings, JSON.stringify({ state: d.settings, version: 1 }))
      if (d.localPrefs) localStorage.setItem('sg-local-prefs', JSON.stringify(d.localPrefs))
    } catch (err) {
      // 备份过大 / 存储配额满：中止导入并提示，避免静默丢数据
      const isQuota = err instanceof DOMException && (err.name === 'QuotaExceededError' || err.code === 22)
      setImportError(isQuota ? '存储空间不足，无法导入全部数据。请先清理回收站或导出更小范围的备份。' : '导入写入失败，请重试')
      notify.error('导入失败，未写入任何数据')
      return
    }
    setImportOpen(false)
    notify.success(`已导入 ${d.notes.length} 条便签`)
    setTimeout(() => location.reload(), 800)
  }

  /* ---------- 回收站 ---------- */
  const emptyTrash = () => {
    notes.filter((n) => n.deletedAt).forEach((n) => destroyNote(n.id))
    setTrashConfirm(false)
    notify.success('回收站已清空')
  }

  /* ---------- 自动记录收录（只删 status 有值的日报，手动报告不动） ---------- */
  const wipeAutoReports = () => {
    autoReports.forEach((r) => useReportsStore.getState().deleteReport(r.id))
    setAutoWipeConfirm(false)
    notify.success('已清空自动记录收录')
  }

  /* ---------- 危险区 ---------- */
  const doReset = () => {
    if (resetText !== '确认清空') return
    setResetting(true)
    // 清空数据前同步清掉壳侧自动快照（仅鸿蒙壳内生效，浏览器下 reject 忽略），
    // 否则下次启动壳检测到「数据比快照新」会把旧数据恢复回来，清空功能形同虚设
    void shellBridge('purgeAutosave').catch(() => {})
    // 统一走 useSettingsStore.resetAllData：按 sg- 前缀清空全部 key 并整页重载
    setTimeout(() => useSettingsStore.getState().resetAllData(), 600)
  }

  const inputCls =
    'h-[38px] w-full rounded-sm border border-line-strong bg-surface px-3 text-body text-ink-700 outline-none transition-colors focus:border-red focus:ring-[3px] focus:ring-red-soft'

  return (
    <div className="flex flex-col gap-5">
      {/* 子页签「存储概况」：包裹层 display:contents 不产生盒子，父级 flex 布局与改造前一致 */}
      <div data-sg-panel="storage" style={{ display: tab === 'storage' ? 'contents' : 'none' }}>
      {/* 卡片 A · 存储概况 */}
      <SettingCard
        title="存储概况"
        caption={
          <>
            共占用 {formatBytes(storage.total)} · localStorage 上限约 5 MB
            {over80 && <span className="ml-2 font-medium text-amber">空间不足，建议导出备份后清理</span>}
          </>
        }
      >
        <div className="flex h-3 w-full overflow-hidden rounded-full bg-subtle">
          {storage.parts.map((p) => (
            <motion.span
              key={p.key}
              className="h-full"
              style={{ background: over80 ? 'var(--amber)' : p.color }}
              initial={{ width: 0 }}
              animate={{ width: `${Math.max((p.bytes / Math.max(storage.total, 1)) * 100, 1.5)}%` }}
              transition={{ duration: 0.8, ease: [0.16, 1, 0.3, 1] }}
              title={`${p.label} ${formatBytes(p.bytes)}`}
            />
          ))}
        </div>
        <div className="mt-3 flex flex-wrap gap-x-5 gap-y-1.5">
          {storage.parts.map((p) => (
            <span key={p.key} className="flex items-center gap-1.5 text-sm leading-[18px] tracking-[0.02em] text-ink-500">
              <span className="h-2 w-2 rounded-full" style={{ background: over80 ? 'var(--amber)' : p.color }} />
              {p.label} <span className="tnum text-ink-400">{formatBytes(p.bytes)}</span>
            </span>
          ))}
          <span className="tnum ml-auto text-sm text-ink-400">{storage.pct.toFixed(1)}%</span>
        </div>
      </SettingCard>
      </div>

      {/* 子页签「备份与迁移」 */}
      <div data-sg-panel="backup" style={{ display: tab === 'backup' ? 'contents' : 'none' }}>
      {/* 卡片 B · 备份与迁移 */}
      <SettingCard title="备份与迁移" caption="导出、迁移、恢复都在本地完成；华为云空间备份是可选的额外一层">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="rounded-md border border-line p-4">
            <SecondaryButton onClick={exportJSON} className="w-full">
              <Download size={15} /> 导出 JSON
            </SecondaryButton>
            <p className="mt-2 text-sm leading-[18px] tracking-[0.02em] text-ink-400">完整数据（便签 / 报告 / 对话 / 统计 / 设置）</p>
          </div>
          <div className="rounded-md border border-line p-4">
            <SecondaryButton onClick={() => void exportMarkdown()} className="w-full">
              <FileDown size={15} /> 导出 Markdown
            </SecondaryButton>
            <p className="mt-2 text-sm leading-[18px] tracking-[0.02em] text-ink-400">全部便签打包 .zip，按分类分文件夹</p>
          </div>
          <div
            className={cn(
              'rounded-md border border-dashed p-4 transition-colors',
              dragOver ? 'border-brand-500 bg-brand-50' : 'border-line-strong',
            )}
            onDragOver={(e) => {
              e.preventDefault()
              setDragOver(true)
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={onDrop}
          >
            <SecondaryButton onClick={() => fileRef.current?.click()} className="w-full">
              <Upload size={15} /> 导入数据
            </SecondaryButton>
            <p className="mt-2 text-sm leading-[18px] tracking-[0.02em] text-ink-400">拖拽备份 JSON 到此处，或点击选择文件</p>
            <input
              ref={fileRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                if (f) void handleFile(f)
                e.target.value = ''
              }}
            />
          </div>
        </div>
        <AnimatePresence>
          {importError && (
            <motion.div
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.24 }}
              className="mt-3 flex items-center gap-2 rounded-sm bg-red-soft px-3.5 py-2.5 text-body font-medium text-red"
            >
              <AlertTriangle size={15} /> {importError}
            </motion.div>
          )}
        </AnimatePresence>

        {/* 壳侧本地快照：防「系统清理缓存连 localStorage 一起删」的兜底备份。
            它挡不住卸载重装（重装会连 filesDir 一起清），所以这里显式告诉用户有没有备份。 */}
        <div className="mt-3 rounded-md border border-line p-4">
          <BlockHeader
            title="本地快照"
            hint="自动保留最近 5 份"
            action={
              <>
                {snapInShell ? (
                  <GhostButton onClick={() => void doSnapshotNow()} disabled={snapBusy || snapLoading}>
                    <CloudUpload size={14} /> {snapBusy ? '备份中…' : '立即备份一次'}
                  </GhostButton>
                ) : null}
                <SecondaryButton onClick={() => void refreshSnaps()} disabled={snapLoading}>
                  <RotateCw size={14} /> {snapLoading ? '读取中…' : '刷新'}
                </SecondaryButton>
              </>
            }
          />
          {!snapInShell ? (
            <p className={cn('mt-2', HINT)}>未检测到鸿蒙壳，浏览器内没有本地快照。</p>
          ) : snaps && snaps.count > 0 ? (
            <ul className="mt-1.5 divide-y divide-line">
              {snaps.slots.map((s) => (
                <li key={s.idx} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <span className="tnum text-sm font-medium text-ink-700">#{s.idx}</span>
                  <span className="tnum text-sm text-ink-500">{format(new Date(s.mtime), 'MM-dd HH:mm')}</span>
                  <span className="tnum text-sm text-ink-400">{formatBytes(s.size)} · {s.keys} 项</span>
                  <span className="text-xs text-ink-400">
                    {!s.valid ? '已损坏' : s.keys === 0 ? '旧版本快照' : ''}
                  </span>
                  <GhostButton
                    className={cn('ml-auto', snapConfirmIdx === s.idx && 'text-red hover:bg-red-soft hover:text-red')}
                    disabled={!s.valid}
                    onClick={() => {
                      if (snapConfirmIdx !== s.idx) {
                        setSnapConfirmIdx(s.idx)
                        notify.info(`再点一次「确认覆盖」：会用快照 #${s.idx} 覆盖当前全部数据`)
                        return
                      }
                      void doRestoreSnap(s.idx)
                    }}
                  >
                    {snapConfirmIdx === s.idx ? '确认覆盖' : '恢复'}
                  </GhostButton>
                </li>
              ))}
            </ul>
          ) : (
            <p className={cn('mt-2', HINT)}>
              还没有快照。应用被卸载或清除数据时，沙箱目录会连同快照一起删除。
            </p>
          )}

          {/* 唯一需要常驻的异常信号：装的应用不是最新构建时，后面所有排查都是白费 */}
          {snapInShell && snaps?.ver && snaps.ver !== SNAP_WEB_VERSION ? (
            <p className="mt-2 text-sm text-red">
              ⚠ 应用不是最新构建（壳 {snaps.ver} / Web {SNAP_WEB_VERSION}），请在 DevEco Studio 重新构建安装
            </p>
          ) : null}

          {/* 排查用的现场事实收进折叠区：平时是噪音，出事时是唯一的证据 */}
          {snapInShell ? (
            <DiagPanel label="链路诊断">
              <p className={DIAG}>
                版本 Web <span className="tnum">{SNAP_WEB_VERSION}</span> · 壳{' '}
                <span className="tnum">{snaps?.ver ?? '无版本戳'}</span>
              </p>
              {probe ? (
                <p className={DIAG}>
                  Web 存储自检：sg-* 键 <span className="tnum">{probe.sg}</span> 个（共{' '}
                  <span className="tnum">{probe.total}</span> 个）· 读写 {probe.writeOk ? '正常' : '失败'}
                  {probe.err ? ` · ${probe.err}` : ''}
                </p>
              ) : null}
              {snaps?.diag ? (
                <p className={DIAG}>
                  尝试 <span className="tnum">{snaps.diag.attempts}</span> 次 · 成功{' '}
                  <span className="tnum">{snaps.diag.okCount}</span> 次 · 最近 {snaps.diag.lastReason || '—'} →{' '}
                  {describeSnapshotStage(snaps.diag.lastStage)}
                  {snaps.diag.lastStage === 'ok'
                    ? `（槽位 #${snaps.diag.lastSlot} · ${formatBytes(snaps.diag.lastBytes)}）`
                    : snaps.diag.lastErr
                      ? `（${snaps.diag.lastErr}）`
                      : ''}
                  {snaps.diag.lastEndAt ? ` · ${format(new Date(snaps.diag.lastEndAt), 'HH:mm:ss')}` : ''}
                </p>
              ) : null}
              {snaps && !snaps.ok && snaps.err ? <p className={cn(DIAG, 'text-red')}>读取异常：{snaps.err}</p> : null}
              <p className={DIAG}>
                目录 {snaps?.dir || '—'}
                {snaps?.ctxReady === false || snaps?.webviewReady === false ? ' · 上下文/WebView 未就绪' : ''}
              </p>
            </DiagPanel>
          ) : null}
        </div>

        {/* 华为云空间备份：两条互补通道，可见性完全不同，别混。
            ① 系统「备份恢复框架」（云备份 / 数据克隆 / 换机迁移）——为备份与迁移设计，
               但**不会**在「设置 > 云空间」产生应用级开关，看不到鱼记条目是正常现象。
            ② 端云文件协同（app.json5 的 cloudFileSyncEnabled）——写 el2/cloud 即自动上云，
               **会**在「设置 > 云空间」出现鱼记的同步开关。
            两者载荷同源同内容，且都剔除了 AI API Key（凭证不随备份上云）。 */}
        <div className="mt-3 rounded-md border border-line p-4">
          <BlockHeader
            title="华为云空间备份"
            hint="换机 / 重装后可找回，载荷不含 AI Key"
            action={
              <SecondaryButton onClick={() => void refreshCloud()} disabled={cloudLoading}>
                <RotateCw size={14} /> {cloudLoading ? '读取中…' : '刷新'}
              </SecondaryButton>
            }
          />

          {!cloudInShell ? (
            <p className={cn('mt-2', HINT)}>未检测到鸿蒙壳，浏览器内没有系统云备份。</p>
          ) : !cloud ? (
            <p className={cn('mt-2', HINT)}>读取失败，稍后重试。</p>
          ) : (
            <div className="mt-1.5 flex flex-col divide-y divide-line">
              <CloudChannel
                index="①"
                title="系统云备份 / 数据克隆"
                tone={cloud.latest.exists && !cloud.latest.ours ? 'ok' : 'muted'}
                status={
                  !cloud.latest.exists ? (
                    '尚无备份'
                  ) : (
                    <>
                      <span className="tnum">
                        {format(new Date(cloud.latest.writtenAt || cloud.latest.mtime), 'MM-dd HH:mm')}
                      </span>
                      <span className="tnum"> · {formatBytes(cloud.latest.size)} · {cloud.latest.keys} 项</span>
                    </>
                  )
                }
                hint={
                  !cloud.latest.exists
                    ? '应用开启后会自动刷新一份，无需手动操作'
                    : !cloud.latest.ours
                      ? '检测到一份由系统还原回来的备份，点下方「用云空间备份恢复」应用它'
                      : '由系统调度（熄屏 + 充电 + WLAN），应用无法主动触发'
                }
              />
              <CloudChannel
                index="②"
                title="云空间文件同步"
                tone={cloudSynced ? 'ok' : cloud.sync.supported ? 'muted' : 'warn'}
                status={
                  !cloud.sync.supported
                    ? '本机不支持'
                    : !cloud.sync.exists
                      ? '尚未写入云空间目录'
                      : cloudSynced
                        ? `已同步到云空间 · ${formatBytes(cloud.sync.size)}`
                        : cloud.sync.location === 2
                          ? '仅云端（本地已释放）'
                          : `仅本地，尚未上云 · ${formatBytes(cloud.sync.size)}`
                }
                hint={
                  !cloud.sync.supported
                    ? '需 HarmonyOS 6.0.0.115+ 且云空间 6.0.0.300+'
                    : !cloud.sync.exists
                      ? cloud.write?.at === 0
                        ? '这份载荷还没刷新过，等一个自动周期或点上方的「刷新」'
                        : cloud.write?.err || '稍后重试或点「刷新」'
                      : '「设置 > 云空间」里的鱼记开关就在这一路'
                }
              />
            </div>
          )}

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <GhostButton onClick={() => void openCloudSpace()}>
              <CloudUpload size={14} /> 打开云空间设置
            </GhostButton>
            {cloudInShell && cloud?.latest.exists ? (
              <GhostButton
                className={cn(cloudConfirm && 'text-red hover:bg-red-soft hover:text-red')}
                disabled={cloudBusy}
                onClick={() => {
                  if (!cloudConfirm) {
                    setCloudConfirm(true)
                    notify.info('再点一次「确认覆盖」：会用云空间备份覆盖当前全部数据')
                    return
                  }
                  void doRestoreCloud()
                }}
              >
                {cloudConfirm ? '确认覆盖' : '用云空间备份恢复'}
              </GhostButton>
            ) : null}
          </div>

          {cloudInShell && cloud ? (
            <DiagPanel label="链路诊断">
              {cloud.write ? (
                <p className={DIAG}>
                  最近刷新{' '}
                  <span className="tnum">
                    {cloud.write.at ? format(new Date(cloud.write.at), 'MM-dd HH:mm:ss') : '从未'}
                  </span>{' '}
                  · filesDir {cloud.write.latestOk ? '已写入' : '未写入'}
                  {cloud.write.err ? ` · 错误 ${cloud.write.err}` : ''}
                  {cloud.write.syncDir ? ` · 目标 ${cloud.write.syncDir}` : ''}
                </p>
              ) : null}
              <p className={DIAG}>
                ① 由系统调度，不会在「设置 &gt; 云空间」出现鱼记条目（属正常）；② 的同步开关才会出现在那里。
              </p>
              {!cloud.ok && cloud.err ? <p className={cn(DIAG, 'text-red')}>读取异常：{cloud.err}</p> : null}
            </DiagPanel>
          ) : null}
        </div>
      </SettingCard>

      {/* 卡片 · 增量同步 v2（壳内同步守护的 Web 端：状态 / 冲突 / 诊断入口） */}
      <SettingCard
        title="增量同步"
        caption="手机端与二合一之间按字段合并，本地数据始终可用"
        id="sync"
        keywords="同步 增量 云备份 设备 冲突"
      >
        <SyncStatusCard />
      </SettingCard>
      </div>

      {/* 子页签「清理与危险区」：同页签内三张卡片，各包一层同名面板（均保持挂载，供搜索索引） */}
      <div data-sg-panel="cleanup" style={{ display: tab === 'cleanup' ? 'contents' : 'none' }}>
      {/* 卡片 C · 回收站 */}
      <SettingCard title="回收站" caption={`当前回收站内有 ${deletedCount} 条已删除便签`}>
        <div className="divide-y divide-line">
          <SettingRow label="自动清理" hint="超过期限的已删除便签将被自动清除">
            <SgSelect
              aria-label="自动清理"
              value={prefs.trashAutoClean}
              options={[
                { value: '7d', label: '7 天' },
                { value: '30d', label: '30 天' },
                { value: 'never', label: '从不' },
              ]}
              onChange={(v) => updatePrefs((p) => ({ ...p, trashAutoClean: v }))}
            />
          </SettingRow>
          <SettingRow label="立即清空回收站" hint="彻底删除，无法恢复">
            <GhostButton onClick={() => setTrashConfirm(true)} disabled={deletedCount === 0} className="text-red hover:bg-red-soft hover:text-red">
              <Trash2 size={14} /> 清空回收站
            </GhostButton>
          </SettingRow>
        </div>
      </SettingCard>
      </div>

      <div data-sg-panel="cleanup" style={{ display: tab === 'cleanup' ? 'contents' : 'none' }}>
      {/* 卡片 C2 · 自动记录收录 */}
      <SettingCard
        title="自动记录收录"
        caption={`已收录 ${autoReports.length} 天自动生成的日报（在报告中心以卡片堆展示，不占列表位置）`}
      >
        <div className="divide-y divide-line">
          <SettingRow label="清空收录" hint="只删除自动记录的日报，手动生成的报告不受影响；当天的最新一天会在下个刷新周期重建">
            <GhostButton
              onClick={() => setAutoWipeConfirm(true)}
              disabled={autoReports.length === 0}
              className="text-red hover:bg-red-soft hover:text-red"
            >
              <Trash2 size={14} /> 清空收录
            </GhostButton>
          </SettingRow>
        </div>
      </SettingCard>
      </div>

      <div data-sg-panel="cleanup" style={{ display: tab === 'cleanup' ? 'contents' : 'none' }}>
      {/* 卡片 D · 危险区 */}
      <SettingCard danger title="危险区" caption="此操作不可撤销，建议先导出备份">
        <div className="flex items-center justify-between gap-4">
          <div className="text-md font-medium text-ink-900">
            清空全部数据
            <p className="mt-0.5 text-sm font-normal leading-[18px] tracking-[0.02em] text-ink-400">
              删除所有便签、报告、对话与统计数据（保留外观与 AI 设置）
            </p>
          </div>
          <DangerButton onClick={() => { setResetText(''); setResetOpen(true) }} className="shrink-0 border border-red">
            清空全部数据
          </DangerButton>
        </div>
      </SettingCard>
      </div>

      {/* 导入二次确认 */}
      <SgModal open={importOpen} onClose={() => setImportOpen(false)}>
        <h3 className="text-xl font-semibold text-ink-900">导入备份</h3>
        <p className="mt-2 text-body leading-5 text-ink-500">
          将覆盖当前全部本地数据，确认导入吗？
        </p>
        {importData && (
          <div className="mt-3 rounded-md bg-subtle px-4 py-3 text-body text-ink-700">
            便签 <span className="tnum font-semibold">{importData.data.notes.length}</span> · 报告{' '}
            <span className="tnum font-semibold">{importData.data.reports?.length ?? 0}</span> · 对话{' '}
            <span className="tnum font-semibold">{importData.data.messages?.length ?? 0}</span>
            <span className="mt-1 block text-sm text-ink-400">
              {importData.exportedAt && !Number.isNaN(new Date(importData.exportedAt).getTime())
                ? `导出于 ${format(new Date(importData.exportedAt), 'yyyy-MM-dd HH:mm')}`
                : '导出时间未知'}
            </span>
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <GhostButton onClick={() => setImportOpen(false)}>取消</GhostButton>
          <SecondaryButton onClick={confirmImport} className="border-brand-500 text-brand-600 hover:bg-brand-50">
            确认导入
          </SecondaryButton>
        </div>
      </SgModal>

      {/* 清空回收站二次确认 */}
      <SgModal open={trashConfirm} onClose={() => setTrashConfirm(false)} width={400}>
        <h3 className="text-xl font-semibold text-ink-900">清空回收站</h3>
        <p className="mt-2 text-body leading-5 text-ink-500">
          将彻底删除回收站内的 {deletedCount} 条便签，无法恢复。
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <GhostButton onClick={() => setTrashConfirm(false)}>取消</GhostButton>
          <DangerButton onClick={emptyTrash} className="bg-red text-white hover:bg-red">
            确认清空
          </DangerButton>
        </div>
      </SgModal>

      {/* 清空收录二次确认 */}
      <SgModal open={autoWipeConfirm} onClose={() => setAutoWipeConfirm(false)} width={400}>
        <h3 className="text-xl font-semibold text-ink-900">清空自动记录收录</h3>
        <p className="mt-2 text-body leading-5 text-ink-500">
          将删除 {autoReports.length} 天自动生成的日报，无法恢复；手动生成的报告不受影响。
        </p>
        <div className="mt-5 flex justify-end gap-2">
          <GhostButton onClick={() => setAutoWipeConfirm(false)}>取消</GhostButton>
          <DangerButton onClick={wipeAutoReports} className="bg-red text-white hover:bg-red">
            确认清空
          </DangerButton>
        </div>
      </SgModal>

      {/* 危险区确认 Modal */}
      <SgModal open={resetOpen} onClose={() => !resetting && setResetOpen(false)}>
        <h3 className="flex items-center gap-2 text-xl font-semibold text-red">
          <AlertTriangle size={17} /> 清空全部数据
        </h3>
        <p className="mt-2 text-body leading-5 text-ink-500">
          所有便签、报告、对话与统计数据将被删除，此操作不可撤销。请输入
          <span className="mx-1 rounded-sm bg-red-soft px-1.5 py-0.5 font-mono text-sm font-semibold text-red">确认清空</span>
          以解锁操作。
        </p>
        <input
          value={resetText}
          onChange={(e) => setResetText(e.target.value)}
          placeholder="确认清空"
          disabled={resetting}
          className={cn(inputCls, 'mt-4')}
        />
        {resetting && (
          <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-subtle">
            <motion.div
              className="h-full rounded-full bg-red"
              initial={{ width: 0 }}
              animate={{ width: '100%' }}
              transition={{ duration: 0.6, ease: 'easeInOut' }}
            />
          </div>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <GhostButton onClick={() => setResetOpen(false)} disabled={resetting}>
            取消
          </GhostButton>
          <motion.button
            type="button"
            whileTap={{ scale: 0.97 }}
            disabled={resetText !== '确认清空' || resetting}
            onClick={doReset}
            className={cn(
              'inline-flex h-9 items-center rounded-sm px-4 text-md font-medium transition-colors duration-150',
              resetText === '确认清空' ? 'bg-red text-white hover:bg-red' : 'cursor-not-allowed bg-subtle text-ink-300',
            )}
          >
            {resetting ? '正在清空…' : '永久删除全部数据'}
          </motion.button>
        </div>
      </SgModal>
    </div>
  )
}
