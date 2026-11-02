import { Suspense, lazy, useCallback, useEffect, useRef } from 'react'
import { HashRouter, Navigate, Route, Routes, useLocation, useNavigate } from 'react-router'
import { MotionConfig } from 'framer-motion'
import { Toaster } from 'sonner'
import Layout from '@/components/Layout'
import RouteFallback from '@/components/shared/RouteFallback'
import ThemeRipple, { isRippling } from '@/components/ThemeRipple'
import { clearShotCache } from '@/lib/themeShot'
import { notify } from '@/lib/toast'
import { consumeJustRestoredMarker } from '@/lib/cloudBackup'
import { startShellAutosave } from '@/lib/shellAutosave'
import { startWebSync } from '@/lib/syncBridge'
import { dateKey } from '@/lib/date'

const Home = lazy(() => import('@/pages/Home'))
const Notes = lazy(() => import('@/pages/Notes'))
const Knowledge = lazy(() => import('@/pages/knowledge'))
const FishAssistant = lazy(() => import('@/pages/fish-assistant'))
const MemoryPage = lazy(() => import('@/pages/memory'))
const Reports = lazy(() => import('@/pages/Reports'))
const Stats = lazy(() => import('@/pages/Stats'))
const Settings = lazy(() => import('@/pages/Settings'))
const History = lazy(() => import('@/pages/History'))
const Reading = lazy(() => import('@/pages/reading'))
const BookDetail = lazy(() => import('@/pages/reading/BookDetail'))
import { useSettingsStore } from '@/store/useSettingsStore'
import { useNotesStore } from '@/store/useNotesStore'
import { loadLocalPrefs, onLocalPrefsChange } from '@/pages/settings/localPrefs'
import { cleanupFocus, setFocusKey, startFocusTracker } from '@/lib/focusTracker'
import { isEnabled as isCaptureEnabled, startCollector as startCaptureCollector, scheduleDailyReport } from '@/lib/captureCollector'
import { cleanupWallpaperRecords, runStartupCheck } from '@/lib/permissionCheck'
import { refreshDailyReport, finalizeDailyReport, reconcileAutoReports } from '@/lib/dailyCaptureReport'
import { finalizeDayReport, reconcileDayReports, refreshDayDraft } from '@/lib/memory/dayReport'
import { startMemoryHealthWatch, startMemorySync, useMemoryStore } from '@/store/useMemoryStore'
import { installMemoryShellBridge } from '@/lib/memory/shellBridge'
import { scheduleAiMerge } from '@/lib/memory/aiMergeScheduler'
import { pauseIdlePrefetch, prefetchPagesIdle } from '@/lib/prefetch'

type FishNoteShell = { setDarkMode?: (dark: boolean) => void }

/** 路由变化 → 主题位图缓存失效：截图含整页内容，跨页切换复用旧页截图会在水波里露馅 */
function ShotCacheGuard() {
  const { pathname } = useLocation()
  useEffect(() => {
    clearShotCache()
  }, [pathname])
  return null
}

/** 专注追踪：路由变化即切换焦点，60s 心跳切片 */
function FocusTrackerGuard() {
  const { pathname } = useLocation()
  useEffect(() => {
    // 规范化 key：/ → home，/notes → notes 等
    const key = pathname === '/' ? 'home' : pathname.replace(/^\//, '').split('/')[0] || 'home'
    const labelMap: Record<string, string> = {
      home: '工作台',
      notes: '便签',
      knowledge: '知识库',
      'fish-assistant': '小鱼助手',
      memory: '记忆',
      reports: '报告中心',
      stats: '统计',
      settings: '设置',
      history: '历史',
      reading: '阅读',
    }
    setFocusKey(key, labelMap[key] ?? key)
  }, [pathname])
  return null
}

/** 壳侧记忆桥：把原生悬浮窗/引擎转发的全局回调接到路由与同步（浏览器里是空挂） */
function MemoryShellBridge() {
  const navigate = useNavigate()
  useEffect(() => installMemoryShellBridge((to) => navigate(to)), [navigate])
  return null
}

/** 空闲预取页面 chunk：首屏之后再下载/求值其余路由，首次进入页面不用等 chunk */
function RoutePrefetchGuard() {
  const { pathname } = useLocation()
  const firstRender = useRef(true)
  useEffect(() => prefetchPagesIdle(), [])
  // 路由切换后让空闲预取先停一会儿：入场动画与首帧渲染期间主线程只服务当前页
  useEffect(() => {
    if (firstRender.current) {
      firstRender.current = false
      return
    }
    pauseIdlePrefetch()
  }, [pathname])
  return null
}

/** 存储配额告警节流：多个 store 几乎同时写满时，5 秒内只提示一次 */
let lastQuotaToast = 0

export default function App() {
  const theme = useSettingsStore((s) => s.theme)
  const setTheme = useSettingsStore((s) => s.setTheme)

  // 应用启动时清理回收站中超过保留期（30 天）的便签 + 专注会话旧数据（7天/2000条）
  useEffect(() => {
    useNotesStore.getState().purgeExpired()
    cleanupFocus()
    startFocusTracker()
    // 记忆开启时采集由记忆管线（原生配置）负责，旧采集器不再并行，避免两条日报管线互相覆盖
    if (isCaptureEnabled() && !useMemoryStore.getState().settings.enabled) startCaptureCollector()
    // 记忆：首屏水合 + 恢复「回前台轻同步」；开启时立即拉一次引擎状态
    void startMemorySync().catch(() => {})
    // 引擎健康看门狗：系统回收/取消长时任务后自动把原生采集拉回来，不必用户手动点
    startMemoryHealthWatch()
    // Web 侧快照心跳（鸿蒙壳内才生效）：与壳侧定时器互为兜底，任一条活着备份就不会停
    startShellAutosave()
    // 增量同步 v2：壳内同步守护的 Web 端（实体适配 + 变更上报 + 应用合并结果）
    startWebSync()
    // 壁纸垃圾清理 + 启动自检
    try { const removed = cleanupWallpaperRecords(); if (removed) console.info('[fishnote] 清理壁纸记录', removed) } catch { /* ignore */ }
    void runStartupCheck().then((r) => console.info('[fishnote] 自检', r.verdict)).catch(() => {})
    // 刚从华为云空间备份恢复完（壳侧注入数据后 reload，留了一次性标记）：告知用户数据已回来
    try {
      const restored = consumeJustRestoredMarker()
      if (restored && restored.keys > 0) {
        notify.success(`已从华为云空间备份恢复 ${restored.keys} 项数据`)
        // 上云载荷刻意剔除了 AI API Key（凭证不随备份上云，见 lib/cloudBackup.ts），
        // 若用户本来用的是真实供应商，恢复后 Key 会是空的 —— 明确说一声，免得以为功能坏了
        const ai = useSettingsStore.getState().ai
        if (ai.provider === 'openai' && !ai.apiKey.trim()) {
          setTimeout(() => notify.info('AI Key 出于安全未随云备份上传，请在「设置 > AI」重新填写'), 1600)
        }
      }
    } catch { /* ignore */ }
    // 收录：过去日期遗留的草稿就地补定稿（调度只处理「今天」，否则那些 draft 永远显示「自动刷新中」）
    try { reconcileAutoReports() } catch { /* ignore */ }
    // 记忆管线的日报：把过去日期遗留的草稿按确认口径补齐，避免永远显示「草稿」
    try { void reconcileDayReports().catch(() => {}) } catch { /* ignore */ }
    // 日报调度：草稿每 10 分钟刷新最新记录；到截稿时间（默认 22:00，设置页可改）定稿最终版
    // 调度分流：记忆开启时「草稿刷新 / 定稿」都由 dayReport 接管（确认门 + L2 概览优先）
    const memoryEnabled = () => useMemoryStore.getState().settings.enabled
    try {
      scheduleDailyReport(
        () => {
          if (memoryEnabled()) void refreshDayDraft().catch(() => {})
          else void refreshDailyReport().catch(() => {})
        },
        () => {
          if (memoryEnabled()) void finalizeDayReport().catch(() => {})
          else void finalizeDailyReport().catch(() => {})
        },
      )
    } catch { /* ignore */ }
    // 退出前只把最新记录补进草稿，不提前定稿（最终版只在截稿时间生成）
    const onBeforeUnload = () => {
      if (useMemoryStore.getState().settings.enabled) void refreshDayDraft().catch(() => {})
      else void refreshDailyReport().catch(() => {})
    }
    window.addEventListener('beforeunload', onBeforeUnload)
    // 清理由框架卸载时自动移除？此处返回移除以防 HMR 重复注册
    // 注意：useEffect 清理函数在 HMR 时会执行
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [])

  // AI 智能整理后台调度：定时把「今天」整理成工作段（静默跑；融合仍等用户确认）
  useEffect(() => scheduleAiMerge(), [])

  // 本地存储写满提示：persistStorage 写失败（配额不足）时派发该事件，
  // 提醒用户清理旧数据或导出备份，避免后续数据静默丢失
  useEffect(() => {
    const onQuota = () => {
      const now = Date.now()
      if (now - lastQuotaToast < 5000) return
      lastQuotaToast = now
      notify.error('本地存储空间不足，部分内容可能无法保存，请到设置页导出备份或清理旧数据')
    }
    window.addEventListener('fishnote:storage-quota', onQuota)
    return () => window.removeEventListener('fishnote:storage-quota', onQuota)
  }, [])

  // 日终确认提醒：到「确认提醒时间」后若今天的记忆还没确认，提醒一次（每天最多一次）。
  // 只做提示，不自动确认 —— 记忆是否入库由用户在时间线/日报里拍板（spec §7）。
  useEffect(() => {
    let remindedDay = ''
    const tick = () => {
      const s = useMemoryStore.getState()
      if (!s.settings.enabled) return
      const now = new Date()
      const [hhText, mmText] = (s.settings.confirmAt || '21:30').split(':')
      const hh = parseInt(hhText, 10)
      const mm = parseInt(mmText, 10)
      const due = new Date(now)
      due.setHours(Number.isFinite(hh) ? hh : 21, Number.isFinite(mm) ? mm : 30, 0, 0)
      if (now.getTime() < due.getTime()) return
      const key = dateKey(now)
      if (remindedDay === key) return
      // 当天没有待审块（含还没生成日记忆）就什么都不做，别打扰用户
      if (s.pendingCount <= 0) return
      remindedDay = key
      notify.info(`今天的记忆可以确认了 · ${s.pendingCount} 块待审，确认后才进入日报与检索`)
    }
    tick()
    const timer = window.setInterval(tick, 60_000)
    return () => window.clearInterval(timer)
  }, [])

  // 深浅主题切换（涟漪动画期间跳过 CSS 过渡，因为克隆 DOM + mask 本身就是过渡）
  useEffect(() => {
    if (isRippling) return
    const root = document.documentElement
    const wantDark = theme === 'dark'
    // 涟漪/水波收尾（handleImmediateSwitch）已在 DOM 上瞬时切好 .dark：此时不能再补挂
    // theme-anim——已完成的切换不需要过渡，补挂会在收尾后开出 320ms 强制过渡窗口，
    // 窗口期内任何主题派生的颜色变化都会被拖成 200ms 过渡（部分组件颜色闪动）
    const alreadyApplied = root.classList.contains('dark') === wantDark
    if (!alreadyApplied) {
      root.classList.add('theme-anim')
      root.classList.toggle('dark', wantDark)
    }
    const timer = alreadyApplied
      ? 0
      : setTimeout(() => root.classList.remove('theme-anim'), 320)
    // 同步系统状态栏/导航栏图标颜色到 ArkWeb 壳
    const shell = (window as unknown as { fishNoteShell?: FishNoteShell }).fishNoteShell
    if (shell?.setDarkMode) {
      shell.setDarkMode(wantDark)
    }
    return () => clearTimeout(timer)
  }, [theme])

  // 涟漪动画立即切换回调：直接操作 DOM 切换主题（因为 useEffect 被 isRippling 跳过）
  const handleImmediateSwitch = useCallback(
    (target: 'light' | 'dark') => {
      const root = document.documentElement
      // 涟漪收尾原子切：挂临时禁过渡类，让 live 所有元素瞬时到位（与圆盘孔内 clone 一致），
      // 避免带 transition-colors 的元素在收尾瞬间自发渐变造成「闪一下」
      root.classList.add('theme-freeze')
      // 直接切换 .dark（涟漪动画本身就是视觉过渡，不需要 CSS transition）
      root.classList.toggle('dark', target === 'dark')
      // 同步壳暗色模式
      const shell = (window as unknown as { fishNoteShell?: FishNoteShell }).fishNoteShell
      if (shell?.setDarkMode) {
        shell.setDarkMode(target === 'dark')
      }
      // 同时更新 zustand（其他订阅者仍能感知主题变化）
      setTheme(target)
      // 下一帧颜色已瞬时到位，移除禁过渡类（此时无颜色变化，不会触发二次过渡）
      requestAnimationFrame(() => root.classList.remove('theme-freeze'))
    },
    [setTheme],
  )

  // 全局系统主题跟随：本应用中唯一的 system 模式监听点。
  // 同时订阅 localPrefs，使「任意位置切到跟随系统」都能立刻对齐系统深浅色。
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const applyIfSystem = () => {
      if (loadLocalPrefs().themeMode === 'system') {
        setTheme(mq.matches ? 'dark' : 'light')
      }
    }
    applyIfSystem()
    mq.addEventListener('change', applyIfSystem)
    const unsubscribe = onLocalPrefsChange(applyIfSystem)
    return () => {
      mq.removeEventListener('change', applyIfSystem)
      unsubscribe()
    }
  }, [setTheme])

  return (
    <MotionConfig reducedMotion="user">
      <HashRouter>
        <Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route element={<Layout />}>
              <Route index element={<Home />} />
              <Route path="notes" element={<Notes />} />
              <Route path="knowledge" element={<Knowledge />} />
              <Route path="memory" element={<MemoryPage />} />
              <Route path="fish-assistant" element={<FishAssistant />} />
              <Route path="reports" element={<Reports />} />
              <Route path="stats" element={<Stats />} />
              <Route path="settings" element={<Settings />} />
              <Route path="history" element={<History />} />
              <Route path="reading" element={<Reading />} />
              <Route path="reading/:bookId" element={<BookDetail />} />
            </Route>
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
        <ShotCacheGuard />
        <RoutePrefetchGuard />
        <FocusTrackerGuard />
        <MemoryShellBridge />
        <ThemeRipple onImmediateSwitch={handleImmediateSwitch} />
        {/* Toast 走设计令牌：浅色主题下不再固定黑底白字（原写死 rgba(16,20,24,.92)） */}
        <Toaster
          position="top-center"
          theme={theme}
          gap={8}
          offset={16}
          toastOptions={{
            style: {
              background: 'var(--toast-bg)',
              color: 'var(--toast-fg)',
              border: '1px solid var(--toast-border)',
              boxShadow: 'var(--shadow-pop)',
              borderRadius: '12px',
              fontSize: '14px',
            },
          }}
        />
      </HashRouter>
    </MotionConfig>
  )
}
