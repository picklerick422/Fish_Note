/**
 * 设置页 · 记忆与采集（spec §8.5）：采集 / 分析 / 隐私 / 记忆 / 诊断 五组。
 *
 * 采集与分析写进 MemorySettings，由 useMemoryStore 统一 sanitize 后下发原生；
 * 诊断默认只露「结论 + 数字」，链路现场与旧截图管线工具收进 DiagPanel，
 * 排查时按需展开——它们平时是噪音，出事时是唯一能定位的证据。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import {
  Activity,
  BrainCircuit,
  Camera,
  Clock,
  Eye,
  Gauge,
  Images,
  MonitorPlay,
  Pause,
  Pin,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { notify } from '@/lib/toast'
import { relTime } from '@/lib/date'
import { cn } from '@/lib/utils'
import { useCaptureStore } from '@/store/useCaptureStore'
import { useMemoryStore } from '@/store/useMemoryStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import {
  fetchNativeState,
  getCaptureInterval,
  getDeadlineHour,
  getKeepaliveStatus,
  getNativeError,
  isCapsuleEnabled,
  isEnabled as isLegacyEnabled,
  isThumbEnabled,
  manualCapture,
  onKeepaliveChange,
  restartKeepalive,
  setCaptureInterval,
  setCapsuleEnabled,
  setDeadlineHour,
  setEnabled as setLegacyEnabled,
  setThumbEnabled,
  showCapsule,
  type CaptureInterval,
  type KeepaliveStatus,
  type NativeKeepaliveState,
} from '@/lib/captureCollector'
import {
  captureRegionPick,
  checkCapturePermission,
  openPermissionSettings,
  requestCapturePermission,
} from '@/lib/screenCapture'
import type { MemorySettings } from '@/types/memory'
import ConfirmDialog from '@/pages/reports/ConfirmDialog'
import {
  DangerButton,
  DiagPanel,
  GhostButton,
  PrimaryButton,
  SecondaryButton,
  SettingCard,
  SettingRow,
  SgSelect,
  SgSwitch,
} from './controls'
import CapturePreviewDialog from './CapturePreviewDialog'

/** 与 AISection 同源的输入框样式（语义令牌） */
const inputCls =
  'h-[38px] w-full rounded-sm border border-line-strong bg-surface px-3 text-body text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-500 focus:ring-[3px] focus:ring-brand-50'

/** 诊断区小字 */
const DIAG = 'text-xs leading-[16px] text-ink-400'
/** 卡片内次级说明 */
const SUB = 'text-sm leading-[18px] tracking-[0.02em] text-ink-400'

const INTERVALS: { value: string; label: string }[] = [
  { value: '30', label: '30 秒' },
  { value: '60', label: '60 秒' },
  { value: '120', label: '2 分钟' },
]

const STILL_OPTIONS: { value: string; label: string }[] = [
  { value: '60', label: '1 分钟' },
  { value: '120', label: '2 分钟' },
  { value: '300', label: '5 分钟' },
  { value: '600', label: '10 分钟' },
]

const SENSITIVITY_OPTIONS: { value: string; label: string }[] = [
  { value: '2', label: '极敏感（2）' },
  { value: '4', label: '敏感（4）' },
  { value: '6', label: '标准（6）' },
  { value: '8', label: '保守（8）' },
  { value: '12', label: '很保守（12）' },
]

const CONFIRM_AT_OPTIONS = [
  '19:00',
  '19:30',
  '20:00',
  '20:30',
  '21:00',
  '21:30',
  '22:00',
  '22:30',
  '23:00',
].map((t) => ({ value: t, label: t }))

const AUTO_CONFIRM_OPTIONS = [1, 3, 7, 14].map((d) => ({ value: String(d), label: `${d} 天` }))
/** AI 智能整理每日调用上限（独立预算，不占用采集链路的每日配额） */
const AI_MERGE_BUDGET_OPTIONS = [12, 24, 50, 100].map((n) => ({ value: String(n), label: `${n} 次/天` }))
const AI_MERGE_INTERVAL_OPTIONS = [30, 60, 120, 180].map((n) => ({ value: String(n), label: `${n} 分钟` }))

const KEEP_FRAMES_OPTIONS = [
  { value: '1', label: '仅当天' },
  { value: '3', label: '3 天' },
  { value: '7', label: '7 天' },
]

const DEADLINE_OPTIONS = [20, 21, 22, 23].map((h) => ({ value: String(h), label: `${h}:00` }))

const HOUR_OPTIONS = Array.from({ length: 24 }, (_, i) => {
  const t = `${String(i).padStart(2, '0')}:00`
  return { value: t, label: t }
})

/** 统一数字格式化（千分位） */
function fmt(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n)) return '—'
  return n.toLocaleString('zh-CN')
}

export default function CaptureSection({ tab = 'collect' }: { tab?: string }) {
  const navigate = useNavigate()

  /* ---------------- 记忆设置（唯一真源：useMemoryStore） ---------------- */
  const settings = useMemoryStore((s) => s.settings)
  const stats = useMemoryStore((s) => s.stats)
  const pauseUntil = useMemoryStore((s) => s.pauseUntil)
  const syncing = useMemoryStore((s) => s.syncing)
  const lastSyncAt = useMemoryStore((s) => s.lastSyncAt)
  const updateSettings = useMemoryStore((s) => s.updateSettings)
  const pauseMemory = useMemoryStore((s) => s.pauseMemory)
  const syncNow = useMemoryStore((s) => s.syncNow)
  const recomputeProfile = useMemoryStore((s) => s.recomputeProfile)
  const clearMemory = useMemoryStore((s) => s.clearMemory)
  const aiModel = useSettingsStore((s) => s.ai.model)

  const [busy, setBusy] = useState<'sync' | 'profile' | 'pause' | 'clear' | null>(null)
  const [clearRange, setClearRange] = useState<'today' | '7d' | 'all' | null>(null)

  /** 数字/文本输入的本地草稿：失焦或回车才提交，避免每次击键都下发 config */
  const [callsDraft, setCallsDraft] = useState(String(settings.dailyCalls))
  const [tokensDraft, setTokensDraft] = useState(String(settings.dailyTokens))
  const [frameModelDraft, setFrameModelDraft] = useState(settings.frameModel ?? '')
  const [segmentModelDraft, setSegmentModelDraft] = useState(settings.segmentModel ?? '')
  useEffect(() => setCallsDraft(String(settings.dailyCalls)), [settings.dailyCalls])
  useEffect(() => setTokensDraft(String(settings.dailyTokens)), [settings.dailyTokens])
  useEffect(() => setFrameModelDraft(settings.frameModel ?? ''), [settings.frameModel])
  useEffect(() => setSegmentModelDraft(settings.segmentModel ?? ''), [settings.segmentModel])

  /* ---------------- 旧截图管线（兼容：记忆关闭时由它兜底日报） ---------------- */
  const records = useCaptureStore((s) => s.records)
  const clearOld = useCaptureStore((s) => s.clearOld)
  const clearAll = useCaptureStore((s) => s.clearAll)
  const [legacyOn, setLegacyOnState] = useState<boolean>(() => isLegacyEnabled())
  const [legacyInterval, setLegacyIntervalState] = useState<CaptureInterval>(() => getCaptureInterval())
  const [deadline, setDeadlineState] = useState<number>(() => getDeadlineHour())
  const [thumbEnabled, setThumbEnabledState] = useState<boolean>(() => isThumbEnabled())
  const [thumbPreview, setThumbPreview] = useState(false)
  const [capsuleEnabled, setCapsuleEnabledState] = useState<boolean>(() => isCapsuleEnabled())
  const [perm, setPerm] = useState<'granted' | 'prompt' | 'denied' | 'unsupported' | 'checking'>('checking')
  const [capturing, setCapturing] = useState(false)
  const [keepalive, setKeepalive] = useState<KeepaliveStatus>(() => getKeepaliveStatus())
  const [native, setNative] = useState<NativeKeepaliveState | null>(null)

  const refreshPerm = useCallback(async () => {
    try {
      const p = await checkCapturePermission()
      setPerm(p as typeof perm)
    } catch {
      setPerm('prompt')
    }
  }, [])
  useEffect(() => {
    void refreshPerm()
  }, [refreshPerm])

  // 保活状态：事件驱动 + 5s 兜底轮询（事件只在状态变化时派发）
  useEffect(() => {
    const off = onKeepaliveChange((s) => setKeepalive(s))
    const id = window.setInterval(() => setKeepalive(getKeepaliveStatus()), 5000)
    return () => {
      off()
      clearInterval(id)
    }
  }, [])

  // 壳侧实时状态（原生定时 / 长时任务 / 待补传队列）：记忆采集开启时 5s 轮询
  useEffect(() => {
    if (!settings.enabled && !legacyOn) return
    let alive = true
    const tick = () => {
      void fetchNativeState().then((s) => {
        if (alive) setNative(s)
      })
    }
    tick()
    const id = window.setInterval(tick, 5000)
    return () => {
      alive = false
      clearInterval(id)
    }
  }, [settings.enabled, legacyOn])

  /* ---------------- 派生数据 ---------------- */
  const thumbCount = useMemo(() => records.filter((r) => !!r.screenshotThumb).length, [records])
  const legacyStats = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10)
    return {
      total: records.length,
      today: records.filter((r) => r.startedAt.slice(0, 10) === today).length,
    }
  }, [records])

  /** 新管线今日用量（预算进度） */
  const callsPct = stats && settings.dailyCalls > 0 ? Math.min(100, (stats.callsToday / settings.dailyCalls) * 100) : 0
  const tokensPct = stats && settings.dailyTokens > 0 ? Math.min(100, (stats.tokensToday / settings.dailyTokens) * 100) : 0

  /** 旧管线最近一次视觉分析失败原因 */
  const visionIssue = useMemo(() => {
    const last = records[records.length - 1]
    if (!last?.details) return ''
    try {
      const d = JSON.parse(last.details) as { visionFailed?: boolean; visionErr?: string; visionTries?: number }
      if (!d.visionFailed) return ''
      const tries = typeof d.visionTries === 'number' && d.visionTries > 1 ? `（已重投 ${d.visionTries} 次仍失败）` : ''
      return `${d.visionErr || '未知原因'}${tries}`
    } catch {
      return ''
    }
  }, [records])

  /* ---------------- 设置提交 ---------------- */
  async function patch(p: Partial<MemorySettings>) {
    try {
      await updateSettings(p)
    } catch {
      /* store 已回滚并 toast，这里只吞掉 promise */
    }
  }

  async function onToggleEnabled(v: boolean) {
    if (v) {
      try {
        const state = await checkCapturePermission()
        if (state === 'prompt') {
          await requestCapturePermission()
          await refreshPerm()
        }
      } catch {
        /* 权限查询失败不阻塞开关 */
      }
    }
    await patch({ enabled: v })
    notify.success(v ? '已开启记忆采集' : '已关闭记忆采集')
  }

  function onToggleSchedule(v: boolean) {
    const prev = settings.schedule
    void patch({
      schedule: v
        ? { enabled: true, start: prev?.start ?? '09:00', end: prev?.end ?? '19:00' }
        : null,
    })
  }

  function commitCalls() {
    const n = Math.round(Number(callsDraft))
    if (!Number.isFinite(n) || n < 0) {
      setCallsDraft(String(settings.dailyCalls))
      return
    }
    void patch({ dailyCalls: n })
  }

  function commitTokens() {
    const n = Math.round(Number(tokensDraft))
    if (!Number.isFinite(n) || n < 0) {
      setTokensDraft(String(settings.dailyTokens))
      return
    }
    void patch({ dailyTokens: n })
  }

  function commitModel(kind: 'frameModel' | 'segmentModel') {
    const raw = kind === 'frameModel' ? frameModelDraft : segmentModelDraft
    const value = raw.trim()
    if ((settings[kind] ?? '') === value) return
    void patch({ [kind]: value || undefined } as Partial<MemorySettings>)
  }

  async function onPause(mode: 'hour' | 'tomorrow' | 'resume') {
    setBusy('pause')
    try {
      if (mode === 'resume') await pauseMemory(null)
      else {
        const until =
          mode === 'hour'
            ? new Date(Date.now() + 3600_000)
            : (() => {
                const d = new Date()
                d.setHours(24, 0, 0, 0)
                return d
              })()
        await pauseMemory(until.toISOString())
        notify.info(`已暂停自动采集，${mode === 'hour' ? '1 小时后' : '明天 0:00'}恢复`)
      }
    } catch {
      /* store 已提示 */
    } finally {
      setBusy(null)
    }
  }

  async function onSync() {
    setBusy('sync')
    try {
      await syncNow()
    } catch {
      notify.error('同步失败，请稍后重试')
    } finally {
      setBusy(null)
    }
  }

  async function onRecompute() {
    setBusy('profile')
    try {
      await recomputeProfile()
      notify.ai('画像已按当前事件块重算')
    } catch {
      notify.error('重算画像失败，请稍后重试')
    } finally {
      setBusy(null)
    }
  }

  async function doClear(range: 'today' | '7d' | 'all') {
    setBusy('clear')
    try {
      await clearMemory(range)
    } catch {
      notify.error('清除失败，请稍后重试')
    } finally {
      setBusy(null)
      setClearRange(null)
    }
  }

  /* ---------------- 旧管线动作 ---------------- */
  async function onToggleLegacy(v: boolean) {
    if (v) {
      try {
        const state = await checkCapturePermission()
        if (state === 'prompt') {
          await requestCapturePermission()
          await refreshPerm()
        }
      } catch {
        /* ignore */
      }
    }
    setLegacyEnabled(v)
    setLegacyOnState(v)
    notify.success(v ? '已开启旧截图管线' : '已关闭旧截图管线')
  }

  async function onManual() {
    if (capturing) return
    setCapturing(true)
    try {
      await manualCapture()
      notify.success('手动记录已完成')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      notify.error(`记录失败：${msg.slice(0, 80)}`)
    } finally {
      setCapturing(false)
    }
  }

  async function onPickRegion() {
    try {
      notify.info('请在系统弹出的框选中选择要截取的区域…')
      const r = await captureRegionPick()
      if (r.dataUrl) notify.success('框选截屏成功（仅用于验证，未入库）')
      else notify.error(`框选截屏失败${r.err ? `：${r.err}` : ''}`)
    } catch (e) {
      notify.error(`框选截屏失败：${e instanceof Error ? e.message : String(e)}`)
    }
  }

  const paused = !!pauseUntil
  const pausedAt = pauseUntil ? new Date(pauseUntil) : null
  const pauseLabel =
    pausedAt && !Number.isNaN(pausedAt.getTime())
      ? `${String(pausedAt.getHours()).padStart(2, '0')}:${String(pausedAt.getMinutes()).padStart(2, '0')} 恢复`
      : ''

  return (
    <div className="flex flex-col gap-5">
      {/* ============================ 采集 ============================ */}
      <div data-sg-panel="collect" style={{ display: tab === 'collect' ? 'contents' : 'none' }}>
      <SettingCard
        id="capture-collect"
        title={
          <span className="flex items-center gap-2">
            <Camera size={18} />
            采集
          </span>
        }
        caption="整屏定时截图 → 变化检测 → 事件块；后台由原生保活，页面关闭也不断。"
      >
        <div className="flex flex-col gap-4">
          {/* 总开关 */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-subtle px-3 py-3">
            <div className="flex items-center gap-3">
              <SgSwitch checked={settings.enabled} onChange={(v) => void onToggleEnabled(v)} aria-label="开启记忆采集" />
              <div>
                <div className="text-body font-medium text-ink-900">{settings.enabled ? '记忆采集已开启' : '记忆采集已关闭'}</div>
                <div className={SUB}>
                  {paused
                    ? `已暂停自动采集 · ${pauseLabel}`
                    : settings.enabled
                      ? '按间隔截图，变更聚合为事件块，日报改用已确认记忆生成'
                      : '关闭后回退旧截图管线（页面打开时才记录）'}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {paused ? (
                <PrimaryButton disabled={busy !== null} onClick={() => void onPause('resume')}>
                  <Play size={14} /> 恢复采集
                </PrimaryButton>
              ) : (
                <>
                  <SecondaryButton disabled={!settings.enabled || busy !== null} onClick={() => void onPause('hour')}>
                    <Pause size={14} /> 暂停 1 小时
                  </SecondaryButton>
                  <SecondaryButton disabled={!settings.enabled || busy !== null} onClick={() => void onPause('tomorrow')}>
                    暂停到明天
                  </SecondaryButton>
                </>
              )}
            </div>
          </div>

          {/* 频率与灵敏度 */}
          <SettingRow label="采集间隔" hint="画面变化时最快多久记一帧；30 秒最细，2 分钟最省">
            <SgSelect
              value={String(settings.intervalSec)}
              options={INTERVALS}
              onChange={(v) => void patch({ intervalSec: Number(v) })}
              aria-label="采集间隔"
            />
          </SettingRow>
          <SettingRow label="静止帧间隔" hint="长时间没变化也补一帧，避免时间线断裂">
            <SgSelect
              value={String(settings.stillEverySec)}
              options={STILL_OPTIONS}
              onChange={(v) => void patch({ stillEverySec: Number(v) })}
              aria-label="静止帧间隔"
            />
          </SettingRow>
          <SettingRow label="自适应降频" hint="连续静止时自动拉长间隔，恢复变化后回到常规间隔">
            <SgSwitch
              checked={settings.adaptive}
              onChange={(v) => void patch({ adaptive: v })}
              aria-label="自适应降频"
            />
          </SettingRow>
          <SettingRow label="变化灵敏度" hint="汉明距离阈值：越小越敏感（保留更多细节），越大越省调用">
            <SgSelect
              value={String(settings.hashThreshold)}
              options={SENSITIVITY_OPTIONS}
              onChange={(v) => void patch({ hashThreshold: Number(v) })}
              aria-label="变化灵敏度"
            />
          </SettingRow>

          {/* 时段限制 */}
          <div className={cn('rounded-md border border-line px-3 py-3', settings.schedule?.enabled ? 'bg-subtle' : 'bg-surface')}>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-body font-medium text-ink-900">时段限制</div>
                <div className={SUB}>只在设定时间段内采集，夜间与休息时间自动停</div>
              </div>
              <SgSwitch
                checked={!!settings.schedule?.enabled}
                onChange={onToggleSchedule}
                aria-label="时段限制"
              />
            </div>
            {settings.schedule?.enabled && (
              <div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-ink-500">
                <Clock size={14} className="text-ink-400" />
                <span>从</span>
                <SgSelect
                  value={settings.schedule.start}
                  options={HOUR_OPTIONS}
                  onChange={(v) => void patch({ schedule: { ...settings.schedule!, start: v } })}
                  className="w-[96px]"
                  aria-label="时段开始"
                />
                <span>到</span>
                <SgSelect
                  value={settings.schedule.end}
                  options={HOUR_OPTIONS}
                  onChange={(v) => void patch({ schedule: { ...settings.schedule!, end: v } })}
                  className="w-[96px]"
                  aria-label="时段结束"
                />
              </div>
            )}
          </div>

          {/* 权限告警 */}
          {perm === 'denied' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-amber-soft px-3 py-2 text-sm text-amber">
              <span>截屏权限未授予，请在系统设置中开启「获取屏幕图像」。</span>
              <SecondaryButton
                onClick={async () => {
                  const ok = await openPermissionSettings()
                  if (!ok) notify.error('请手动操作：设置 → 应用 → 应用管理 → 鱼记 → 权限 → 获取屏幕图像 → 允许')
                  setTimeout(() => void refreshPerm(), 1200)
                }}
              >
                前往系统设置
              </SecondaryButton>
            </div>
          )}
          {perm === 'prompt' && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line bg-amber-soft px-3 py-2 text-sm text-amber">
              <span>首次采集需授权截屏权限（系统弹窗选择「仅本次/始终允许」）。</span>
              <SecondaryButton
                onClick={async () => {
                  const ok = await requestCapturePermission()
                  await refreshPerm()
                  if (ok) notify.success('已授权')
                  else notify.error('未授予，请稍后重试')
                }}
              >
                请求授权
              </SecondaryButton>
            </div>
          )}

          {/* 后台保活：胶囊是前台锚，长时任务防回收 */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-subtle px-3 py-3">
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <Pin size={16} className="mt-0.5 shrink-0 text-ink-400" />
              <div className="min-w-0">
                <div className="text-body font-medium text-ink-900">后台保活（置顶胶囊）</div>
                <div className={SUB}>
                  退到后台出现小胶囊钉住前台，切回自动收起；关掉等于放弃后台采集。
                </div>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <SgSwitch
                checked={capsuleEnabled}
                onChange={(v) => {
                  setCapsuleEnabledState(v)
                  void setCapsuleEnabled(v)
                  notify.info(v ? '已开启置顶胶囊' : '已关闭置顶胶囊：后台将停止采集')
                }}
                aria-label="置顶胶囊"
              />
              <SecondaryButton
                onClick={async () => {
                  const r = await showCapsule()
                  if (r.ok) notify.success(`已显示${r.rect ? `（${r.rect} px）` : ''}，按住左侧「≡」可拖动`)
                  else notify.error(`胶囊显示失败：${r.err ?? '未知原因'}`)
                }}
              >
                立即验证
              </SecondaryButton>
            </div>
          </div>

          {/* 保活状态：记忆引擎开启时看原生引擎；记忆关闭时看旧管线心跳 */}
          {settings.enabled ? (
            <div
              className={cn(
                'rounded-md border px-3 py-2 text-sm',
                stats?.running ? 'border-line bg-subtle' : 'border-amber bg-amber-soft',
              )}
            >
              {stats?.running ? (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span className="flex items-center gap-2 text-ok">
                    <span className="h-1.5 w-1.5 rounded-full bg-ok" />
                    原生引擎运行中
                  </span>
                  <span className={DIAG}>
                    保活任务
                    {stats.continuousRunning
                      ? stats.continuousMode === 'taskKeeping'
                        ? ' 计算任务'
                        : ' 数据传输'
                      : ' 未注册（自动重试中）'}
                  </span>
                  <span className={DIAG}>悬浮窗{stats.capsuleVisible ? '显示中' : '待命（回前台自动收起）'}</span>
                  {stats.continuousRetryCount ? (
                    <span className={DIAG}>重试 {stats.continuousRetryCount} 次</span>
                  ) : null}
                </div>
              ) : (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 text-amber">
                    原生引擎未运行，正在自动恢复（回前台会立即拉起，每 20 秒也会自愈一次）。
                    {stats?.lastErr ? ` 最近错误：${stats.lastErr}` : ''}
                  </span>
                  <SecondaryButton
                    onClick={() => {
                      void useMemoryStore
                        .getState()
                        .ensureEngine()
                        .then((ok) => {
                          if (ok) notify.success('原生引擎已恢复')
                          else notify.info('恢复失败，稍后会自动重试')
                        })
                    }}
                  >
                    立即恢复
                  </SecondaryButton>
                </div>
              )}
            </div>
          ) : (
          <div
            className={cn(
              'rounded-md border px-3 py-2 text-sm',
              keepalive === 'dead' ? 'border-red bg-red-soft' : 'border-line bg-subtle',
            )}
          >
            <span className="text-ink-400">记忆采集已关闭，此处显示旧截图管线的保活状态。</span>
            {keepalive === 'web' && native === null && (
              <span className="text-ink-500">浏览器模式：保持页面打开即采集，关闭页面即暂停。</span>
            )}
            {keepalive === 'web' && native !== null && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1 text-amber">
                  原生采集未启用，已降级为页面内定时，切到后台即暂停。
                  {getNativeError() ? ` 原因：${getNativeError()}` : ''}
                </span>
                <SecondaryButton
                  onClick={() => {
                    restartKeepalive()
                    notify.info('正在重新拉起原生采集…')
                  }}
                >
                  重试原生采集
                </SecondaryButton>
              </div>
            )}
            {keepalive === 'ok' && (
              <span className="flex items-center gap-2 text-ok">
                <span className="h-1.5 w-1.5 rounded-full bg-ok" />
                后台保活运行中
              </span>
            )}
            {keepalive === 'degraded' && (
              <span className="flex items-center gap-2 text-amber">
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber" />
                后台保活异常，正在自动恢复…
              </span>
            )}
            {keepalive === 'dead' && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1 text-red">
                  后台保活已失效，自动记录已停止。请重新开启，或在系统设置中允许鱼记后台运行。
                </span>
                <SecondaryButton
                  onClick={() => {
                    restartKeepalive()
                    notify.info('正在重新开启保活…')
                  }}
                >
                  重新开启保活
                </SecondaryButton>
              </div>
            )}
          </div>          )}

        </div>
      </SettingCard>
      </div>

      {/* ============================ 分析 ============================ */}
      <div data-sg-panel="analyze" style={{ display: tab === 'analyze' ? 'contents' : 'none' }}>
      <SettingCard
        id="capture-analyze"
        title={
          <span className="flex items-center gap-2">
            <Gauge size={18} />
            分析
          </span>
        }
        caption="帧级识别「在做什么」，段级归纳「做成什么」；模型留空沿用 AI 设置。"
      >
        <div className="flex flex-col">
          <SettingRow label="帧级模型" hint={`逐帧识别用，留空沿用当前模型（${aiModel || '未配置'}）`}>
            <input
              value={frameModelDraft}
              onChange={(e) => setFrameModelDraft(e.target.value)}
              onBlur={() => commitModel('frameModel')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
              placeholder={aiModel || '沿用 AI 设置'}
              spellCheck={false}
              className={cn(inputCls, 'w-[200px] font-mono')}
              aria-label="帧级模型"
            />
          </SettingRow>
          <SettingRow label="段级模型" hint="事件块归并摘要用；可换更强模型，成本更高">
            <input
              value={segmentModelDraft}
              onChange={(e) => setSegmentModelDraft(e.target.value)}
              onBlur={() => commitModel('segmentModel')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
              placeholder={aiModel || '沿用 AI 设置'}
              spellCheck={false}
              className={cn(inputCls, 'w-[200px] font-mono')}
              aria-label="段级模型"
            />
          </SettingRow>
          <SettingRow label="每日调用预算" hint="超出后当天停止调用模型，只留帧与本地聚合">
            <input
              value={callsDraft}
              onChange={(e) => setCallsDraft(e.target.value)}
              onBlur={commitCalls}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
              inputMode="numeric"
              className={cn(inputCls, 'w-[120px] text-right tnum')}
              aria-label="每日调用预算"
            />
          </SettingRow>
          <SettingRow label="每日 token 预算" hint="用量口径以原生侧统计为准">
            <input
              value={tokensDraft}
              onChange={(e) => setTokensDraft(e.target.value)}
              onBlur={commitTokens}
              onKeyDown={(e) => {
                if (e.key === 'Enter') (e.target as HTMLInputElement).blur()
              }}
              inputMode="numeric"
              className={cn(inputCls, 'w-[150px] text-right tnum')}
              aria-label="每日 token 预算"
            />
          </SettingRow>

          {/* 今日用量 */}
          <div className="mt-1 rounded-md border border-line bg-subtle px-3 py-3">
            <div className="mb-2 flex items-center justify-between text-sm">
              <span className="flex items-center gap-1.5 text-ink-700">
                <Activity size={14} className="text-ink-400" />
                今日用量
              </span>
              <span className={SUB}>
                {stats ? `${fmt(stats.callsToday)} 次调用 · ${fmt(stats.tokensToday)} tokens` : '统计加载中'}
              </span>
            </div>
            <div className="flex flex-col gap-2">
              <div>
                <div className="mb-1 flex justify-between text-xs text-ink-400">
                  <span>调用</span>
                  <span className="tnum">
                    {fmt(stats?.callsToday)} / {fmt(settings.dailyCalls)}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
                  <div
                    className={cn('h-full rounded-full transition-[width] duration-300', callsPct > 90 ? 'bg-amber' : 'bg-brand-500')}
                    style={{ width: `${callsPct}%` }}
                  />
                </div>
              </div>
              <div>
                <div className="mb-1 flex justify-between text-xs text-ink-400">
                  <span>tokens</span>
                  <span className="tnum">
                    {fmt(stats?.tokensToday)} / {fmt(settings.dailyTokens)}
                  </span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
                  <div
                    className={cn('h-full rounded-full transition-[width] duration-300', tokensPct > 90 ? 'bg-amber' : 'bg-brand-500')}
                    style={{ width: `${tokensPct}%` }}
                  />
                </div>
              </div>
            </div>
          </div>
        </div>
      </SettingCard>
      </div>

      {/* ============================ 隐私 ============================ */}
      <div data-sg-panel="privacy" style={{ display: tab === 'privacy' ? 'contents' : 'none' }}>
      <SettingCard
        id="capture-privacy"
        title={
          <span className="flex items-center gap-2">
            <ShieldCheck size={18} />
            隐私
          </span>
        }
        caption="截图与摘要只在本机；敏感画面跳过分析，原图到期由原生清理。"
      >
        <div className="flex flex-col">
          <SettingRow label="敏感内容跳过" hint="识别到支付、密码、健康等敏感画面时不送模型，仅记录时间与分类">
            <SgSwitch
              checked={settings.skipSensitive}
              onChange={(v) => void patch({ skipSensitive: v })}
              aria-label="敏感内容跳过"
            />
          </SettingRow>
          <SettingRow label="原图保留" hint="原图仅本地短期保留，用于重算；确认后长期只保留 L2 摘要，原始帧按期删除">
            <SgSelect
              value={String(settings.keepFramesDays)}
              options={KEEP_FRAMES_OPTIONS}
              onChange={(v) => void patch({ keepFramesDays: Number(v) })}
              aria-label="原图保留"
            />
          </SettingRow>
          <SettingRow label="清除记忆" hint="只删本机记忆（事件块 / 日记忆 / 画像），不影响便签与日报">
            <div className="flex items-center gap-2">
              <SecondaryButton disabled={busy !== null} onClick={() => setClearRange('today')}>
                今天
              </SecondaryButton>
              <SecondaryButton disabled={busy !== null} onClick={() => setClearRange('7d')}>
                近 7 天
              </SecondaryButton>
              <DangerButton disabled={busy !== null} onClick={() => setClearRange('all')}>
                <Trash2 size={14} /> 全部
              </DangerButton>
            </div>
          </SettingRow>
        </div>
      </SettingCard>
      </div>

      {/* ============================ 记忆 ============================ */}
      <div data-sg-panel="memory" style={{ display: tab === 'memory' ? 'contents' : 'none' }}>
      <SettingCard
        id="capture-memory"
        title={
          <span className="flex items-center gap-2">
            <BrainCircuit size={18} />
            记忆
          </span>
        }
        caption="每天的事件块聚成日记忆，确认后进入画像与检索；画像会随确认自动更新。"
      >
        <div className="flex flex-col">
          <SettingRow label="确认提醒" hint="到点提醒今日记忆待确认；默认 21:30，与截稿错开">
            <SgSelect
              value={settings.confirmAt}
              options={CONFIRM_AT_OPTIONS}
              onChange={(v) => void patch({ confirmAt: v })}
              aria-label="确认提醒时间"
            />
          </SettingRow>
          <SettingRow label="自动降级天数" hint="连续 N 天未确认的日记忆降级为积压，仍可批量确认">
            <SgSelect
              value={String(settings.autoConfirmAfterDays)}
              options={AUTO_CONFIRM_OPTIONS}
              onChange={(v) => void patch({ autoConfirmAfterDays: Number(v) })}
              aria-label="自动降级天数"
            />
          </SettingRow>
          <SettingRow
            label="AI 智能整理"
            hint="后台定时把零碎事件块归成工作段、识别并行任务与关联；打开时间线即可看结果，融合仍需你确认"
          >
            <SgSwitch
              checked={settings.aiMergeAuto !== false}
              onChange={(v) => void patch({ aiMergeAuto: v })}
              aria-label="AI 智能整理"
            />
          </SettingRow>
          <SettingRow label="整理调用上限" hint="每天最多分析几次（独立记账，不影响采集链路的预算）">
            <SgSelect
              value={String(settings.aiMergeDailyCalls ?? 24)}
              options={AI_MERGE_BUDGET_OPTIONS}
              onChange={(v) => void patch({ aiMergeDailyCalls: Number(v) })}
              aria-label="整理调用上限"
            />
          </SettingRow>

          <SettingRow label="自动整理间隔" hint="后台整理「今天」的最短间隔；有新记录且到间隔才重跑，避免反复分析烧预算">
            <SgSelect
              value={String(settings.aiMergeIntervalMin ?? 60)}
              options={AI_MERGE_INTERVAL_OPTIONS}
              onChange={(v) => void patch({ aiMergeIntervalMin: Number(v) })}
              aria-label="自动整理间隔"
            />
          </SettingRow>

          <div className="mt-1 flex flex-wrap items-center gap-2 rounded-md border border-line bg-subtle px-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-body font-medium text-ink-900">画像与同步</div>
              <div className={SUB}>
                {stats
                  ? `今日 ${stats.blocksToday} 块事件 · 待确认 ${stats.unreviewedToday} 块 · 积压 ${stats.backlogDays} 天`
                  : '加载中…'}
                {lastSyncAt ? ` · 上次同步 ${relTime(lastSyncAt)}` : ''}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <SecondaryButton disabled={busy !== null || syncing} onClick={() => void onSync()}>
                {syncing || busy === 'sync' ? <RefreshCw size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                立即同步
              </SecondaryButton>
              <SecondaryButton disabled={busy !== null} onClick={() => void onRecompute()}>
                {busy === 'profile' ? <RefreshCw size={14} className="animate-spin" /> : <RotateCcw size={14} />}
                重算画像
              </SecondaryButton>
              <PrimaryButton onClick={() => navigate('/memory')}>
                <BrainCircuit size={14} />
                打开记忆时间线
              </PrimaryButton>
            </div>
          </div>
        </div>
      </SettingCard>
      </div>

      {/* ============================ 诊断 ============================ */}
      <div data-sg-panel="diag" style={{ display: tab === 'diag' ? 'contents' : 'none' }}>
      <SettingCard
        id="capture-diag"
        title={
          <span className="flex items-center gap-2">
            <Activity size={18} />
            诊断
          </span>
        }
        caption="只看结论与数字；链路现场、旧截图管线工具与排查信息收进折叠区。"
      >
        <div className="flex flex-col gap-3">
          {/* 结论行 */}
          <div className="rounded-md border border-line bg-subtle px-3 py-3">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
              <span className={cn('flex items-center gap-1.5 font-medium', stats?.running ? 'text-ok' : 'text-ink-500')}>
                <span className={cn('h-1.5 w-1.5 rounded-full', stats?.running ? 'bg-ok' : 'bg-ink-300')} />
                {stats?.running ? '原生采集运行中' : settings.enabled ? '已开启 · 引擎未运行（自动恢复中）' : '采集已关闭'}
              </span>
              <span className={DIAG}>今日帧 {fmt(stats?.framesToday)}</span>
              <span className={DIAG}>已分析 {fmt(stats?.analyzedToday)}</span>
              <span className={DIAG}>
                调用 {fmt(stats?.callsToday)} / {fmt(settings.dailyCalls)}
              </span>
              <span className={DIAG}>待补帧 {fmt(stats?.pendingFrames)}</span>
              <span className={DIAG}>队列 {stats ? `${(stats.queueBytes / 1024).toFixed(1)} KB` : '—'}</span>
              {stats?.lastErr && <span className={cn(DIAG, 'text-red')}>最近错误 {stats.lastErr}</span>}
              {settings.enabled && stats !== null && !stats.running && (
                <SecondaryButton
                  onClick={() => {
                    void useMemoryStore
                      .getState()
                      .ensureEngine()
                      .then((ok) => {
                        if (ok) notify.success('原生采集已恢复')
                        else notify.info('恢复失败，稍后会自动重试')
                      })
                  }}
                >
                  恢复原生采集
                </SecondaryButton>
              )}
            </div>
          </div>

          {/* 旧截图管线（兼容） */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line px-3 py-3">
            <div className="min-w-0 flex-1">
              <div className="text-body font-medium text-ink-900">旧截图管线（仅记忆关闭时兜底）</div>
              <div className={SUB}>
                记忆采集关闭时用它兜底日报：页面打开才记录，共 {legacyStats.total} 条 · 今日 {legacyStats.today} 条
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <SgSelect
                value={String(legacyInterval)}
                options={INTERVALS}
                onChange={(v) => {
                  const sec = Number(v) as CaptureInterval
                  setCaptureInterval(sec)
                  setLegacyIntervalState(sec)
                  notify.success(`旧管线间隔已设为 ${sec < 60 ? `${sec}s` : `${sec / 60}min`}`)
                }}
                aria-label="旧截图管线间隔"
              />
              <span className="text-sm text-ink-400">截稿</span>
              <SgSelect
                value={String(deadline)}
                options={DEADLINE_OPTIONS}
                onChange={(v) => {
                  const h = Number(v)
                  setDeadlineHour(h)
                  setDeadlineState(h)
                  notify.success(`旧管线截稿时间已设为 ${String(h).padStart(2, '0')}:00`)
                }}
                aria-label="旧截图管线截稿时间"
              />
              <SgSwitch checked={legacyOn} onChange={(v) => void onToggleLegacy(v)} aria-label="旧截图管线开关" />
            </div>
          </div>

          {/* 旧管线工具 */}
          <div className="flex flex-wrap items-center gap-2">
            <PrimaryButton onClick={() => void onManual()} disabled={capturing}>
              <Sparkles size={14} />
              {capturing ? '记录中…' : '手动记录一次'}
            </PrimaryButton>
            <SecondaryButton onClick={() => void onPickRegion()}>
              <MonitorPlay size={14} /> 框选截屏
            </SecondaryButton>
            <SecondaryButton
              onClick={() => {
                const n = clearOld(7, 200)
                notify.success(`已清理 ${n} 条旧记录`)
              }}
            >
              <Trash2 size={14} /> 清理旧记录
            </SecondaryButton>
            <GhostButton
              onClick={() => {
                clearAll()
                notify.success('已清空旧截图记录')
              }}
            >
              清空全部
            </GhostButton>
            <span className="ml-auto flex items-center gap-2 text-sm text-ink-400">
              <Images size={14} className="text-ink-500" />
              缩略图 {thumbCount}/12
              <SgSwitch
                checked={thumbEnabled}
                onChange={(v) => {
                  setThumbEnabled(v)
                  setThumbEnabledState(v)
                }}
                aria-label="保存缩略图"
              />
              <SecondaryButton onClick={() => setThumbPreview(true)}>
                <Eye size={14} /> 查看
              </SecondaryButton>
            </span>
          </div>

          {/* 视觉分析告警 */}
          {visionIssue && (
            <div className="flex flex-col gap-1 rounded-md border border-red bg-red-soft px-3 py-2 text-sm leading-[20px] text-red">
              <span className="font-medium">最近一次视觉分析失败，旧管线摘要由本地兜底生成</span>
              <span className="break-all text-xs opacity-80">{visionIssue}</span>
            </div>
          )}

          {/* 折叠诊断：链路现场 */}
          <DiagPanel label="链路诊断">
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className={DIAG}>运行 {stats?.running ? '是' : '否'}</span>
              <span className={DIAG}>常驻任务 {stats?.taskMode === 'keeping' ? '计算任务' : stats?.taskMode === 'dataTransfer' ? '数据传输' : '未注册'}</span>
              <span className={DIAG}>帧数 {fmt(stats?.framesToday)}</span>
              <span className={DIAG}>已分析 {fmt(stats?.analyzedToday)}</span>
              <span className={DIAG}>调用 {fmt(stats?.callsToday)}</span>
              <span className={DIAG}>tokens {fmt(stats?.tokensToday)}</span>
              <span className={DIAG}>待补帧 {fmt(stats?.pendingFrames)}</span>
              <span className={DIAG}>队列 {stats ? `${stats.queueBytes} B` : '—'}</span>
              <span className={DIAG}>游标 {stats?.cursor || '—'}</span>
              <span className={DIAG}>存储 {stats ? `${(stats.storageBytes / 1024).toFixed(1)} KB` : '—'}</span>
              <span className={DIAG}>版本 {stats?.version || '—'}</span>
              <span className={DIAG}>胶囊矩形 {stats?.capsuleRect || '—'}</span>
              <span className={DIAG}>最近错误 {stats?.lastErr || '无'}</span>
              {stats?.lastErrAt && <span className={DIAG}>错误时间 {relTime(stats.lastErrAt)}</span>}
            </div>
            {native && (
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line pt-1.5">
                <span className={DIAG}>原生定时 {native.nativeCollecting ? `运行中（${native.intervalSec || legacyInterval}s）` : '未运行'}</span>
                <span className={DIAG}>
                  长时任务 {native.continuousRunning
                    ? `已注册${native.continuousMode === 'taskKeeping' ? '（计算任务）' : native.continuousMode === 'dataTransfer' ? '（数据传输）' : ''}`
                    : '未注册'}
                </span>
                <span className={DIAG}>待补传 {native.queueLen} 条</span>
                {native.resumeHealCount > 0 && <span className={cn(DIAG, 'text-ok')}>已自动恢复 {native.resumeHealCount} 次</span>}
                <span className={DIAG}>
                  置顶胶囊 {!native.capsuleEnabled ? '已关闭' : native.capsule ? (native.capsuleVisible ? '显示中' : '已就绪') : '未创建'}
                  {native.capsuleRect ? `（${native.capsuleRect} px）` : ''}
                </span>
                {native.capsuleErr && <span className={cn(DIAG, 'text-amber')}>胶囊错误 {native.capsuleErr}</span>}
                {native.cancelReason && <span className={cn(DIAG, 'text-amber')}>最近任务取消 {native.cancelReason}</span>}
                {native.lastErr && <span className={cn(DIAG, 'text-amber')}>最近截屏错误 {native.lastErr}</span>}
              </div>
            )}
            {stats && (
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-line pt-1.5">
                <span className={DIAG}>
                  保活任务 {stats.continuousRunning ? '已注册' : '未注册'}
                  {stats.continuousMode === 'taskKeeping' ? '（计算任务）' : stats.continuousMode === 'dataTransfer' ? '（数据传输·降级）' : ''}
                </span>
                <span className={DIAG}>短时任务 {stats.transientTaskActive ? `进行中（剩余 ${Math.round((stats.transientQuotaMs ?? 0) / 1000)}s）` : '未持有'}</span>
                <span className={DIAG}>锁屏跳过 {fmt(stats.screenOffSkips)}</span>
                {(stats.continuousRetryCount ?? 0) > 0 && (
                  <span className={cn(DIAG, 'text-amber')}>重申请 {stats.continuousRetryCount} 次</span>
                )}
                {stats.userStopped && <span className={cn(DIAG, 'text-amber')}>已由用户停止，需在应用内恢复</span>}
                {stats.suspendState && <span className={cn(DIAG, 'text-amber')}>系统判定未执行业务而挂起</span>}
                {(stats.capsuleShowFailCount ?? 0) > 0 && (
                  <span className={cn(DIAG, 'text-amber')}>胶囊显示失败 {stats.capsuleShowFailCount} 次</span>
                )}
              </div>
            )}
            <p className={DIAG}>
              切后台 / 锁屏期间原生定时继续采集，截图先暂存、回前台自动补传；休眠唤醒后自动重注册长时任务并续上采集。
            </p>
            <p className={DIAG}>
              保活顺序：置顶胶囊（钉住前台，脚本才不被冻结）→ 长时任务（防进程被回收）。截屏走系统「全屏截图」，
              截的是整块屏幕的合成结果，与鱼记窗口是否被遮住无关；偶发失败跳过这一拍，下个周期自动重试。
            </p>
          </DiagPanel>
        </div>
      </SettingCard>
      </div>

      <CapturePreviewDialog open={thumbPreview} onOpenChange={setThumbPreview} />

      {/* 清除记忆确认 */}
      <ConfirmDialog
        open={clearRange !== null}
        danger={clearRange === 'all'}
        title={
          clearRange === 'all'
            ? '清除全部记忆？'
            : clearRange === '7d'
              ? '清除近 7 天记忆？'
              : '清除今天的记忆？'
        }
        description="事件块、日记忆与画像会一并删除；便签、旧截图记录与日报不受影响。此操作不可撤销。"
        confirmLabel="确认清除"
        onCancel={() => setClearRange(null)}
        onConfirm={() => {
          if (clearRange) void doClear(clearRange)
        }}
      />
    </div>
  )
}
