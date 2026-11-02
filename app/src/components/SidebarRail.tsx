import { useCallback, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import {
  BookOpen,
  BrainCircuit,
  ChartPie,
  FileBarChart2,
  LayoutDashboard,
  LibraryBig,
  MessagesSquare,
  Monitor,
  Moon,
  NotebookPen,
  Settings2,
  Sun,
} from 'lucide-react'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/store/useSettingsStore'
import { computeStreak, useStatsStore, xpForNext } from '@/store/useStatsStore'
import {
  loadLocalPrefs,
  saveLocalPrefs,
  useLocalPrefsValue,
  type LocalPrefs,
} from '@/pages/settings/localPrefs'
import { triggerThemeRipple } from '@/components/ThemeRipple'
import { prefetchPage } from '@/lib/prefetch'
import { MOTION_EASE_CSS } from '@/lib/motion'

type ThemeMode = LocalPrefs['themeMode']

const THEME_CYCLE: ThemeMode[] = ['light', 'dark', 'system']
const THEME_ICON: Record<ThemeMode, typeof Sun> = { light: Sun, dark: Moon, system: Monitor }
const THEME_TOOLTIP: Record<ThemeMode, string> = {
  light: '浅色模式',
  dark: '深色模式',
  system: '跟随系统',
}

const NAV_ITEMS = [
  { to: '/', label: '工作台', icon: LayoutDashboard, shortcut: 'G then H', end: true },
  { to: '/notes', label: '便签', icon: NotebookPen, shortcut: 'G then N' },
  { to: '/knowledge', label: '知识库', icon: LibraryBig, shortcut: 'G then K' },
  { to: '/reading', label: '读书', icon: BookOpen, shortcut: 'G then B' },
  { to: '/fish-assistant', label: '小鱼助手', icon: MessagesSquare, shortcut: 'G then M', aiBadge: true },
  { to: '/memory', label: '记忆', icon: BrainCircuit, shortcut: 'G then J' },
  { to: '/reports', label: '报告', icon: FileBarChart2, shortcut: 'G then R' },
  { to: '/stats', label: '统计', icon: ChartPie, shortcut: 'G then S' },
]

/** 导轨节距：图标块 h-11（44px）+ gap-2（8px）= 52px，指示条 20px 高、垂直居中偏移 12px */
const RAIL_PITCH = 52
const RAIL_PILL_TOP = 12

/** 左侧图标导轨（design.md §6.1）：76px，md 断点缩为 64px */
export default function SidebarRail() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  // 与 NavLink 的激活判定保持一致（end 项要求全等，其余按前缀），
  // 这样指示条不用再挂在激活项内部，可以做成一条常驻的 CSS 过渡元素。
  const activeIndex = NAV_ITEMS.findIndex((item) =>
    item.end ? pathname === item.to : pathname === item.to || pathname.startsWith(`${item.to}/`),
  )
  const theme = useSettingsStore((s) => s.theme)
  const userName = useSettingsStore((s) => s.userName)
  const level = useStatsStore((s) => s.level)
  const xp = useStatsStore((s) => s.xp)
  const activity = useStatsStore((s) => s.activity)
  const [avatarOpen, setAvatarOpen] = useState(false)

  // themeMode 的唯一来源：localPrefs 订阅（设置页/边栏任一处修改都会同步）
  const themeMode: ThemeMode = useLocalPrefsValue().themeMode

  const cycleTheme = useCallback((e: React.MouseEvent) => {
    const prefs = loadLocalPrefs()
    const idx = THEME_CYCLE.indexOf(prefs.themeMode)
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length]
    saveLocalPrefs({ ...prefs, themeMode: next }) // 广播 → 图标立即更新
    // 确定实际切换的目标主题
    let target: 'light' | 'dark'
    if (next === 'light') target = 'light'
    else if (next === 'dark') target = 'dark'
    else target = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    // 触发涟漪动画，实际 setTheme 由 ThemeRipple 的 onMidpoint 回调执行
    triggerThemeRipple(e.clientX, e.clientY, target)
  }, [])

  const ThemeIcon = THEME_ICON[themeMode]
  const themeLabel =
    themeMode === 'system' ? `跟随系统（当前${theme === 'dark' ? '深色' : '浅色'}）` : THEME_TOOLTIP[themeMode]

  return (
    <TooltipProvider delayDuration={300}>
      <aside className="fixed inset-y-0 left-0 z-40 flex flex-col items-center border-r border-line bg-surface py-[2vh]" style={{ width: 'var(--rail-w)' }}>
        {/* Logo：hover 小鱼摇摆 400ms */}
        <motion.button
          type="button"
          aria-label="FishNote"
          onClick={() => navigate('/')}
          whileHover="hover"
          className="flex h-10 w-10 items-center justify-center overflow-hidden rounded-md bg-brand-500 shadow-card"
        >
          <motion.img
            src="./logo.svg"
            alt="FishNote"
            className="h-7 w-7"
            variants={{ hover: { rotate: [0, -10, 10, -5, 0], transition: { duration: 0.4 } } }}
          />
        </motion.button>

        {/* 导航组 */}
        <nav className="relative mt-10 flex flex-col gap-2">
          {/* 选中指示条：单条常驻元素 + transform 过渡。
              原来用 framer 的 layoutId 在激活项之间共享布局动画，每次路由切换都会在
              整个页面尺寸上逐帧做 layout 投影测量（挂载大页面时是主要长任务来源）；
              这里各项等高等距（44px + 8px），用固定节距的 translate3d 就能得到同样的滑动。 */}
          {activeIndex >= 0 && (
            <span
              aria-hidden
              className="pointer-events-none absolute h-5 w-[3px] rounded-full bg-brand-500 motion-reduce:transition-none"
              style={{
                // 贴在导轨最左缘：图标块 44px 居中于 var(--rail-w)，故左偏移 = -(rail-w - 44px)/2
                left: 'calc((var(--rail-w) - 2.75rem) / -2)',
                top: RAIL_PILL_TOP,
                transform: `translate3d(0, ${activeIndex * RAIL_PITCH}px, 0)`,
                transition: `transform 300ms ${MOTION_EASE_CSS}`,
              }}
            />
          )}
          {NAV_ITEMS.map((item) => (
            <Tooltip key={item.to}>
              <TooltipTrigger asChild>
                <NavLink
                  to={item.to}
                  end={item.end}
                  aria-label={item.label}
                  className="relative block"
                  // hover / 聚焦预加载目标页 chunk：点击切换时省去下载+解析等待
                  onPointerEnter={() => prefetchPage(item.to)}
                  onFocus={() => prefetchPage(item.to)}
                >
                  {({ isActive }) => (
                    <span
                      className={cn(
                        'group relative flex h-11 w-11 items-center justify-center rounded-md transition-colors duration-150',
                        isActive
                          ? 'layer-sel border border-line bg-surface shadow-card'
                          : 'border border-transparent hover:bg-subtle dark:hover:bg-[var(--hover-bg)]',
                      )}
                    >
                      <item.icon
                        size={20}
                        strokeWidth={isActive ? 2.2 : 1.8}
                        className={cn('transition-colors duration-150', isActive ? 'text-brand-600' : 'text-ink-400 group-hover:text-ink-900')}
                      />
                      {item.aiBadge && (
                        <span className="absolute right-1.5 top-1.5 h-1 w-1 rounded-full bg-ai-500" />
                      )}
                    </span>
                  )}
                </NavLink>
              </TooltipTrigger>
              <TooltipContent side="right" className="flex items-center gap-2">
                <span>{item.label}</span>
                <span className="text-xs text-ink-400">{item.shortcut}</span>
              </TooltipContent>
            </Tooltip>
          ))}
        </nav>

        {/* 底部组 */}
        <div className="mt-auto flex flex-col items-center gap-2">
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={`当前${themeLabel}，点击切换`}
                onClick={cycleTheme}
                className="flex h-11 w-11 items-center justify-center rounded-md text-ink-400 transition-colors duration-150 hover:bg-subtle hover:text-ink-900 dark:hover:bg-[var(--hover-bg)]"
              >
                <motion.span
                  key={themeMode}
                  initial={{ rotate: -180, opacity: 0 }}
                  animate={{ rotate: 0, opacity: 1 }}
                  transition={{ duration: 0.3, ease: [0.16, 1, 0.3, 1] }}
                  className="flex"
                >
                  <ThemeIcon size={20} strokeWidth={1.8} />
                </motion.span>
              </button>
            </TooltipTrigger>
            <TooltipContent side="right">
              {themeLabel}
              <span className="ml-1 text-xs text-ink-400">· 点击切换</span>
            </TooltipContent>
          </Tooltip>

          <Tooltip>
            <TooltipTrigger asChild>
              <NavLink
                to="/settings"
                aria-label="设置"
                onPointerEnter={() => prefetchPage('/settings')}
                onFocus={() => prefetchPage('/settings')}
              >
                {({ isActive }) => (
                  <span
                    className={cn(
                      'relative flex h-11 w-11 items-center justify-center rounded-md transition-colors duration-150',
                      isActive ? 'layer-sel border border-line bg-surface shadow-card' : 'border border-transparent hover:bg-subtle dark:hover:bg-[var(--hover-bg)]',
                    )}
                  >
                    <Settings2 size={20} strokeWidth={1.8} className={isActive ? 'text-brand-600' : 'text-ink-400'} />
                  </span>
                )}
              </NavLink>
            </TooltipTrigger>
            <TooltipContent side="right" className="flex items-center gap-2">
              <span>设置</span>
              <span className="text-xs text-ink-400">G then ,</span>
            </TooltipContent>
          </Tooltip>

          {/* 头像 + hover 用户卡 */}
          <div className="relative" onMouseEnter={() => setAvatarOpen(true)} onMouseLeave={() => setAvatarOpen(false)}>
            <button
              type="button"
              aria-label={`打开个人设置${userName ? `（${userName}）` : ''}`}
              aria-expanded={avatarOpen}
              onFocus={() => setAvatarOpen(true)}
              onBlur={() => setAvatarOpen(false)}
              onClick={() => navigate('/settings')}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-brand-500 text-body font-semibold text-white"
            >
              {userName ? userName.slice(0, 1) : '?'}
            </button>
            <AnimatePresence>
              {avatarOpen && (
                <motion.div
                  initial={{ opacity: 0, x: -4, scale: 0.97 }}
                  animate={{ opacity: 1, x: 0, scale: 1 }}
                  exit={{ opacity: 0, x: -4, scale: 0.97 }}
                  transition={{ duration: 0.14 }}
                  className="absolute bottom-0 left-11 z-50 w-44 rounded-lg border border-line bg-surface p-3 shadow-pop"
                >
                  <div className="flex items-center gap-2.5">
                    <span className="flex h-9 w-9 items-center justify-center rounded-full bg-brand-500 text-md font-semibold text-white">
                      {userName ? userName.slice(0, 1) : '?'}
                    </span>
                    <div>
                      <div className="text-md font-semibold text-ink-900">{userName || '未设置昵称'}</div>
                      <div className="font-display text-sm font-semibold text-brand-600">Lv.{level}</div>
                    </div>
                  </div>
                  <div className="mt-2.5 space-y-1 text-sm text-ink-500">
                    <div className="flex justify-between">
                      <span>经验值</span>
                      <span className="tnum font-medium text-ink-700">
                        {xp.toLocaleString()} / {xpForNext(level).toLocaleString()}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span>连续记录</span>
                      <span className="tnum font-medium text-ink-700">{computeStreak(activity).current} 天</span>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </aside>
    </TooltipProvider>
  )
}
