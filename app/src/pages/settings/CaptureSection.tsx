import { useEffect, useMemo, useState } from 'react'
import { Camera, Clock, Trash2, Sparkles } from 'lucide-react'
import { notify } from '@/lib/toast'
import { useCaptureStore } from '@/store/useCaptureStore'
import { getCaptureInterval, isEnabled, manualCapture, setCaptureInterval, setEnabled, type CaptureInterval } from '@/lib/captureCollector'
import { checkCapturePermission } from '@/lib/screenCapture'
import { SettingCard, GhostButton, PrimaryButton, SecondaryButton } from './controls'
import { Switch } from '@/components/ui/switch'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'

/** 设置页 · 自动截屏（实验）— 对标小黑定时截图 + Vision + 分类入库 */
export default function CaptureSection() {
  const records = useCaptureStore((s) => s.records)
  const clearOld = useCaptureStore((s) => s.clearOld)
  const clearAll = useCaptureStore((s) => s.clearAll)
  const [enabled, setEnabledState] = useState<boolean>(() => isEnabled())
  const [interval, setIntervalState] = useState<CaptureInterval>(() => getCaptureInterval())
  const [perm, setPerm] = useState<'granted' | 'prompt' | 'denied' | 'unsupported' | 'checking'>('checking')
  const [capturing, setCapturing] = useState(false)

  useEffect(() => {
    void checkCapturePermission().then(setPerm).catch(() => setPerm('prompt'))
  }, [])

  const stats = useMemo(() => {
    const today = new Date().toISOString().slice(0, 10)
    const todayCount = records.filter((r) => r.startedAt.slice(0, 10) === today).length
    const catMap = new Map<string, number>()
    for (const r of records) catMap.set(r.category, (catMap.get(r.category) ?? 0) + 1)
    const top = [...catMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
    return { total: records.length, today: todayCount, top }
  }, [records])

  const onToggle = (v: boolean) => {
    setEnabled(v)
    setEnabledState(v)
    notify.success(v ? '已开启自动截屏（实验）' : '已关闭自动截屏')
  }
  const onInterval = (v: string) => {
    const sec = Number(v) as CaptureInterval
    setCaptureInterval(sec)
    setIntervalState(sec)
    notify.success(`截图间隔已设为 ${sec < 60 ? `${sec}s` : `${sec / 60}min`}`)
  }
  const onManual = async () => {
    if (capturing) return
    setCapturing(true)
    try {
      await manualCapture()
      notify.success('手动截屏已完成')
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      notify.error(`截屏失败：${msg.slice(0, 80)}`)
    } finally {
      setCapturing(false)
    }
  }

  return (
    <SettingCard title={<span className="flex items-center gap-2"><Camera size={18} />自动截屏（实验）</span>} caption="对标小黑：定时截屏 → Vision 摘要 → 分类入库 → 18:00 自动报告。Web 侧优先 getDisplayMedia（需授权），回退为页面快照。">
      <div className="flex flex-col gap-4">
        {/* 开关 + 间隔 */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-md border border-line bg-subtle px-3 py-3">
          <div className="flex items-center gap-3">
            <Switch checked={enabled} onCheckedChange={onToggle} aria-label="开启自动截屏" />
            <div>
              <div className="text-body font-medium text-ink-900">{enabled ? '已开启' : '已关闭'}</div>
              <div className="text-sm text-ink-400">浏览器需保持打开，关闭标签即暂停（与小黑常驻进程不同）</div>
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
        </div>

        {/* 权限/环境提示 */}
        <div className="rounded-sm bg-amber-50 px-3 py-2 text-sm leading-[18px] text-amber-800">
          {perm === 'unsupported' && '当前浏览器不支持屏幕捕获（getDisplayMedia），将回退为页面快照（仅当前 Web 内容）。'}
          {perm === 'denied' && '屏幕录制权限被拒绝，请在浏览器地址栏左侧重新授权，或改用页面快照模式。'}
          {perm === 'prompt' && '首次截屏需用户点击授权（浏览器安全限制：定时任务中无法静默弹授权，需至少一次手动触发）。'}
          {perm === 'granted' && '屏幕捕获已授权，可后台定时运行。'}
          {perm === 'checking' && '正在检测权限…'}
          <span className="ml-1 text-xs text-ink-400">鸿蒙壳内将自动走原生快照桥（预留 fishNoteShell.captureScreen）。</span>
        </div>

        {/* 手动触发 + 统计 */}
        <div className="flex flex-wrap items-center gap-2">
          <PrimaryButton onClick={onManual} disabled={capturing}>
            <Sparkles size={14} />
            {capturing ? '截屏分析中…' : '手动截屏一次'}
          </PrimaryButton>
          <SecondaryButton onClick={() => { const n = clearOld(7, 200); notify.success(`已清理 ${n} 条旧记录（保留 7天/200条）`) }}>
            <Trash2 size={14} />
            清理旧记录
          </SecondaryButton>
          <GhostButton onClick={() => { if (confirm('确定清空全部截屏记录？')) { clearAll(); notify.success('已清空') } }}>清空全部</GhostButton>
          <span className="ml-auto text-sm text-ink-400">
            共 {stats.total} 条 · 今日 {stats.today} 条{stats.top.length ? ` · Top ${stats.top.map(([k, n]) => `${k}${n}`).join(' ')}` : ''}
          </span>
        </div>

        {/* 最近 3 条时间线预览 */}
        {records.length > 0 && (
          <div className="rounded-md border border-line">
            <div className="border-b border-line bg-subtle px-3 py-2 text-sm font-medium text-ink-700">最近时间线（预览）</div>
            <ul className="max-h-[180px] overflow-y-auto">
              {records.slice(-3).reverse().map((r) => (
                <li key={r.id} className="flex items-start gap-2 border-b border-line px-3 py-2 text-sm last:border-b-0">
                  <span className="shrink-0 rounded bg-brand-100 px-1.5 py-0.5 text-xs font-medium text-brand-700">{r.category}</span>
                  <span className="min-w-0 flex-1 leading-[18px] text-ink-700">{r.summary.slice(0, 80)}</span>
                  <span className="shrink-0 text-xs text-ink-400">{new Date(r.startedAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </SettingCard>
  )
}
