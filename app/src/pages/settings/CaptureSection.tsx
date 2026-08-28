import { useEffect, useMemo, useState } from 'react'
import { Camera, Clock, Trash2, Sparkles, Images, Eye } from 'lucide-react'
import { notify } from '@/lib/toast'
import { useCaptureStore } from '@/store/useCaptureStore'
import { getCaptureInterval, isEnabled, manualCapture, setCaptureInterval, setEnabled, isThumbEnabled, setThumbEnabled, getKeepaliveStatus, onKeepaliveChange, restartKeepalive, getDeadlineHour, setDeadlineHour, type CaptureInterval, type KeepaliveStatus } from '@/lib/captureCollector'
import { checkCapturePermission, requestCapturePermission, openPermissionSettings } from '@/lib/screenCapture'
import { SettingCard, GhostButton, PrimaryButton, SecondaryButton } from './controls'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import CapturePreviewDialog from './CapturePreviewDialog'

/** 设置页 · 自动记录 — 定时截图 + AI 视觉 + 分类入库 */
export default function CaptureSection() {
  const records = useCaptureStore((s) => s.records)
  const clearOld = useCaptureStore((s) => s.clearOld)
  const clearAll = useCaptureStore((s) => s.clearAll)
  const [enabled, setEnabledState] = useState<boolean>(() => isEnabled())
  const [interval, setIntervalState] = useState<CaptureInterval>(() => getCaptureInterval())
  const [perm, setPerm] = useState<'granted' | 'prompt' | 'denied' | 'unsupported' | 'checking'>('checking')
  const [capturing, setCapturing] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [thumbEnabled, setThumbEnabledState] = useState<boolean>(() => isThumbEnabled())
  const thumbCount = useMemo(() => records.filter((r) => !!r.screenshotThumb).length, [records])
  const [keepalive, setKeepalive] = useState<KeepaliveStatus>(() => getKeepaliveStatus())
  const [deadline, setDeadlineState] = useState<number>(() => getDeadlineHour())

  const refreshPerm = async () => {
    try {
      const p = await checkCapturePermission()
      setPerm(p as typeof perm)
    } catch { setPerm('prompt') }
  }

  useEffect(() => { void refreshPerm() }, [])

  // 保活状态：事件驱动 + 5s 兜底轮询（事件只在状态变化时派发）
  useEffect(() => {
    const off = onKeepaliveChange((s) => setKeepalive(s))
    const id = window.setInterval(() => setKeepalive(getKeepaliveStatus()), 5000)
    return () => { off(); clearInterval(id) }
  }, [])

  const stats = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10)
    const todayCount = records.filter((r) => r.startedAt.slice(0, 10) === today).length
    return { total: records.length, today: todayCount }
  }, [records])

  const onToggle = async (v: boolean) => {
    if (v) {
      try {
        const permState = await checkCapturePermission()
        if (permState === 'prompt') {
          await requestCapturePermission()
          const next = await checkCapturePermission().catch(() => permState)
          setPerm(next as typeof perm)
        }
      } catch { /* ignore */ }
    }
    setEnabled(v)
    setEnabledState(v)
    notify.success(v ? '已开启自动记录' : '已关闭自动记录')
  }

  const onInterval = (v: string) => {
    const sec = Number(v) as CaptureInterval
    setCaptureInterval(sec)
    setIntervalState(sec)
    notify.success(`记录间隔已设为 ${sec < 60 ? `${sec}s` : `${sec / 60}min`}`)
  }

  const onDeadline = (v: string) => {
    const h = Number(v)
    setDeadlineHour(h)
    setDeadlineState(h)
    notify.success(`日报截稿时间已设为 ${String(h).padStart(2, '0')}:00，到点生成最终版日报`)
  }

  const onManual = async () => {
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

  return (
    <SettingCard title={<span className="flex items-center gap-2"><Camera size={18} />自动记录</span>} caption="定时截屏 → AI 视觉摘要 → 自动分类 → 日报草稿每 10 分钟刷新，到截稿时间生成最终版。">
      <div className="flex flex-col gap-4">
        {/* 开关 + 间隔 */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-subtle px-3 py-3">
          <div className="flex items-center gap-3">
            <Switch checked={enabled} onCheckedChange={onToggle} aria-label="开启自动记录" />
            <div>
              <div className="text-body font-medium text-ink-900">{enabled ? '已开启' : '已关闭'}</div>
              <div className="text-sm text-ink-400">页面保持打开时运行，关闭标签即暂停</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Clock size={14} className="text-ink-400" />
            <Select value={String(interval)} onValueChange={onInterval}>
              <SelectTrigger className="h-8 w-[120px] border-line-strong bg-surface text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="30">30 秒</SelectItem>
                <SelectItem value="60">60 秒</SelectItem>
                <SelectItem value="300">5 分钟</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center gap-2">
            <span className="text-sm text-ink-400">截稿</span>
            <Select value={String(deadline)} onValueChange={onDeadline}>
              <SelectTrigger className="h-8 w-[96px] border-line-strong bg-surface text-sm">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="20">20:00</SelectItem>
                <SelectItem value="21">21:00</SelectItem>
                <SelectItem value="22">22:00</SelectItem>
                <SelectItem value="23">23:00</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        {/* 权限状态 */}
        {perm === 'denied' && (
          <div className="flex items-center justify-between gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <span>截屏权限未授予，请在系统设置中开启「获取屏幕图像」。</span>
            <SecondaryButton onClick={async () => {
              const ok = await openPermissionSettings()
              if (!ok) notify.error('请手动操作：设置 → 应用 → 应用管理 → 鱼记 → 权限 → 获取屏幕图像 → 允许')
              setTimeout(() => void refreshPerm(), 1200)
            }}>前往系统设置</SecondaryButton>
          </div>
        )}
        {perm === 'prompt' && (
          <div className="flex items-center justify-between gap-2 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-800">
            <span>首次记录需授权截屏权限。</span>
            <SecondaryButton onClick={async () => {
              const ok = await requestCapturePermission()
              await refreshPerm()
              if (ok) notify.success('已授权')
              else notify.error('未授予，请稍后重试')
            }}>请求授权</SecondaryButton>
          </div>
        )}

        {/* 保活状态：原生心跳驱动，后台被清/常驻任务被收时红条提示并可一键恢复 */}
        <div className={`rounded-md border px-3 py-2 text-sm ${keepalive === 'dead' ? 'border-red-200 bg-red-50' : 'border-line bg-subtle'}`}>
          {enabled && keepalive === 'web' && (
            <span className="text-ink-500">浏览器模式：页面保持打开即自动记录，关闭页面即暂停（无后台保活）。</span>
          )}
          {enabled && keepalive === 'ok' && (
            <span className="flex items-center gap-2 text-emerald-700">
              <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
              后台保活运行中（常驻任务 + 定时心跳监控，心跳异常将自动恢复）
            </span>
          )}
          {enabled && keepalive === 'degraded' && (
            <span className="flex items-center gap-2 text-amber-700">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-amber-500" />
              后台保活异常，正在自动恢复…
            </span>
          )}
          {enabled && keepalive === 'dead' && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0 flex-1 text-red-700">
                后台保活已失效（常驻任务可能被系统收回），自动记录已停止。请点击右侧按钮重新开启，或在系统设置中允许鱼记后台运行。
              </span>
              <SecondaryButton onClick={() => {
                restartKeepalive()
                notify.info('正在重新开启保活…')
              }}>重新开启保活</SecondaryButton>
            </div>
          )}
          {!enabled && <span className="text-ink-400">自动记录已关闭，保活未运行。</span>}
        </div>

        {/* 日报机制说明 */}
        <div className="text-sm leading-[20px] text-ink-500">
          日报机制：全天每 10 分钟把最新记录补充进「草稿」日报（报告中心可见）；到截稿时间 {String(deadline).padStart(2, '0')}:00 自动生成一版固定不变、结构清晰的「最终版」日报（AI 二次总结，无 AI 时本地聚合）。若在截稿前退出应用，会立即以当前数据定稿。
        </div>

        {/* 缩略图开关 + 预览 */}
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-line bg-subtle px-3 py-2">
          <Images size={14} className="text-ink-500" />
          <span className="text-sm text-ink-700">缩略图 {thumbCount}/12</span>
          <Switch
            checked={thumbEnabled}
            onCheckedChange={(v) => { setThumbEnabled(v); setThumbEnabledState(v) }}
            aria-label="保存缩略图"
          />
          <span className="text-xs text-ink-400">保存</span>
          <SecondaryButton className="ml-auto" onClick={() => setPreviewOpen(true)}>
            <Eye size={14} /> 查看
          </SecondaryButton>
        </div>

        {/* 手动触发 + 统计 */}
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton onClick={onManual} disabled={capturing}>
            <Sparkles size={14} />
            {capturing ? '记录中…' : '手动记录一次'}
          </PrimaryButton>
          <SecondaryButton onClick={() => { const n = clearOld(7, 200); notify.success(`已清理 ${n} 条旧记录`) }}>
            <Trash2 size={14} /> 清理旧记录
          </SecondaryButton>
          <GhostButton onClick={() => { clearAll(); notify.success('已清空') }}>清空全部</GhostButton>
          <span className="ml-auto text-sm text-ink-400">
            共 {stats.total} 条 · 今日 {stats.today} 条
          </span>
        </div>
      </div>
      <CapturePreviewDialog open={previewOpen} onOpenChange={setPreviewOpen} />
    </SettingCard>
  )
}
