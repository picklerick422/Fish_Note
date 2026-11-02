import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type CSSProperties,
  type ReactNode,
} from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import { Languages, MonitorX } from 'lucide-react'
import { MOTION_EASE, PAGE_ENTER } from '@/lib/motion'
import RouteFallback from './shared/RouteFallback'
import SidebarRail from './SidebarRail'
import CommandPalette from './CommandPalette'
import ImportProgressPill from './ImportProgressPill'
import NotePreviewLayer from './NotePreviewLayer'
import IELTSPolishWindow from './IELTSPolishWindow'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useUIStore } from '@/store/useUIStore'

export interface PageHeaderConfig {
  title: string
  subtitle?: string
  actions?: ReactNode
}

type SetHeader = (cfg: PageHeaderConfig | null) => void
type FishNoteShell = { startMoving?: () => void }

const PageHeaderContext = createContext<SetHeader>(() => {})

/**
 * 内容区模式：
 *  - `flow`       默认，吃 --gutter-x / --gutter-y 版心（文档流页：首页/统计/设置/历史/报告中心列表…）
 *  - `fill`       贴满、但保留全局 PageHeader（旧口径，仍兼容）
 *  - `headerless` 贴满 + **去掉全局 PageHeader**：页面自带页头（PageHeading）落在自己的栏目里
 */
export type LayoutMode = 'flow' | 'fill' | 'headerless'

type SetLayoutMode = (mode: LayoutMode) => void
const LayoutModeContext = createContext<SetLayoutMode>(() => {})

/**
 * 页面声明「内容区自己贴满，不要 Layout 的版心内边距」（但仍保留全局顶栏）。
 *
 * 声明后 <main> 的 --gutter-x / --gutter-y 归零，页面根用 height: var(--content-h)
 * 即可精确铺满「顶栏以下的可用高度」。**不要再手写 marginInline: -gutter / width: 100%+2gutter
 * 这类反向出血 calc** —— 那是错位（内容与顶栏不同基线）与露缝（写错一处就一条白边）的来源。
 * 页面自带内边距时自己加 px-[var(--gutter-x)]，需要浮动卡片时自己加 pb。
 */
export function useFillLayout(enabled = true) {
  const setMode = useContext(LayoutModeContext)
  useLayoutEffect(() => {
    setMode(enabled ? 'fill' : 'flow')
    return () => setMode('flow')
  }, [setMode, enabled])
}

/**
 * 页面声明「满高 + 不要全局顶栏」：Layout 不渲染 PageHeader，
 * <main> 的 gutter 归零、--system-btn-height 归零（页面内 sticky top-[var(--system-btn-height)]
 * 自动贴到窗口顶边）、--content-h = 100dvh。
 *
 * 用它的页面（2026-10-28 起）：便签 / 知识库 / 小鱼助手 / 读书详情 / 日报收录 / 报告阅读。
 * 它们各自在栏目里渲染 <PageHeading />（44px 紧凑双行），页头与主体同色同一道分隔线，
 * 不再出现「顶栏 bg-base + 主体 bg-surface」的配色断层。
 *
 * ⚠ 小屏（768–1023，<lg）左栏会收进抽屉：这类页面要自己在根节点顶部补一条 `lg:hidden` 的
 * PageHeading 兜底条（标题 + 抽屉入口），否则小屏上既没有标题也没有入口。
 */
export function useHeaderlessLayout(enabled = true) {
  const setMode = useContext(LayoutModeContext)
  useLayoutEffect(() => {
    setMode(enabled ? 'headerless' : 'flow')
    return () => setMode('flow')
  }, [setMode, enabled])
}

/**
 * 按状态动态切换内容区模式（同一页面内不同视图用不同模式时使用）。
 *
 * 典型：小鱼助手 —— 首页聊天视图要全局顶栏（`fill`，旧样式），
 * 雅思功能子页 / 记忆检索子页有自己的返回栏（`headerless`，不要全局顶栏）。
 * 分别调 useFillLayout / useHeaderlessLayout 会互相覆盖（两个 effect 都往同一个 mode 写），
 * 所以这种场景**必须**用本 hook 单一入口。
 */
export function useLayoutMode(mode: LayoutMode) {
  const setMode = useContext(LayoutModeContext)
  useLayoutEffect(() => {
    setMode(mode)
    return () => setMode('flow')
  }, [setMode, mode])
}

/**
 * 页面设置共享 PageHeader 内容。
 * 注意：config.actions 在 title/subtitle 或 deps 变化时重新捕获；
 * 若 actions 依赖页面内变化的状态，请把相关值放进 deps。
 */
export function usePageHeader(config: PageHeaderConfig | null, deps: unknown[] = []) {
  const setHeader = useContext(PageHeaderContext)
  useEffect(() => {
    setHeader(config)
    return () => setHeader(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.title, config?.subtitle, setHeader, ...deps])
}

/** G then X 跳转表。补齐设置(,)与历史(y)：原先这两页只能靠鼠标进入 */
const G_SHORTCUTS: Record<string, string> = {
  h: '/',
  n: '/notes',
  b: '/reading',
  m: '/fish-assistant',
  j: '/memory',
  r: '/reports',
  s: '/stats',
  ',': '/settings',
  y: '/history',
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  return (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target.isContentEditable
  )
}

/** App Shell：左侧 SidebarRail + PageHeader + 内容区（design.md §6） */
export default function Layout() {
  const [header, setHeader] = useState<PageHeaderConfig | null>(null)
  const [scrolled, setScrolled] = useState(false)
  /** 当前页面的内容区模式（见 useFillLayout / useHeaderlessLayout） */
  const [mode, setMode] = useState<LayoutMode>('flow')
  const navigate = useNavigate()
  const location = useLocation()
  const setHeaderCb = useCallback<SetHeader>((cfg) => setHeader(cfg), [])
  const setModeCb = useCallback<SetLayoutMode>((m) => setMode(m), [])
  /** 贴满（fill / headerless）：<main> 不再加版心内边距 */
  const fillLayout = mode !== 'flow'
  /** 去全局顶栏：页面自带页头 */
  const headerless = mode === 'headerless'
  const ieltsEnabled = useIELTSStore((s) => s.enabled)
  const polishOpen = useUIStore((s) => s.polishOpen)
  const setPolishOpen = useUIStore((s) => s.setPolishOpen)

  // 舞台 key 只认一级路径：页内视图切换（?id= / ?archive=1 / /reading/:bookId）不重播入场
  const stageKey = location.pathname.split('/')[1] || 'home'

  // 换页回到顶部；hash 锚点（如 /stats#heatmap）由页面自己定位，这里让路
  useEffect(() => {
    if (location.hash) return
    window.scrollTo(0, 0)
  }, [stageKey, location.hash])

  // header 吸顶阴影
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 4)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [])

  // G then X 页面跳转快捷键
  useEffect(() => {
    let armed = false
    let timer: ReturnType<typeof setTimeout>
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || isTypingTarget(e.target)) return
      if (!armed && e.key.toLowerCase() === 'g') {
        armed = true
        timer = setTimeout(() => (armed = false), 800)
        return
      }
      if (armed) {
        armed = false
        clearTimeout(timer)
        const to = G_SHORTCUTS[e.key.toLowerCase()]
        if (to) {
          e.preventDefault()
          navigate(to)
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      clearTimeout(timer)
    }
  }, [navigate])

  // 舞台内容只随一级路由重建：header / scrolled / mode 这些 Layout 自身状态变化时返回同一个元素引用，
  // React 会跳过整棵页面子树的重新渲染（否则页面挂载时的 setHeader 会让重页面白跑一遍 render）。
  // 路由变化仍会经 Router context 让 <Outlet /> 自己更新。
  const stage = useMemo(
    () => (
      <Suspense fallback={<RouteFallback />}>
        <motion.div
          key={stageKey}
          initial={PAGE_ENTER.initial}
          animate={PAGE_ENTER.animate}
          transition={PAGE_ENTER.transition}
        >
          <Outlet />
        </motion.div>
      </Suspense>
    ),
    [stageKey],
  )

  return (
    <PageHeaderContext.Provider value={setHeaderCb}>
      <LayoutModeContext.Provider value={setModeCb}>
        <div className="min-h-[100dvh] bg-base">
          <SidebarRail />

          <div style={{ minWidth: 0, paddingLeft: 'var(--rail-w)' }}>
            {/* PageHeader：sticky 吸顶，滚动时出现 shadow-card。整个 header 可拖拽（actions 区除外）
                左右内边距必须与内容区同源：左 = gutter-x（= 正文左边界），
                右 = max(系统三键宽度, gutter-x)（壳内要给系统按钮让位，浏览器里 = gutter-x，
                否则操作区会紧贴窗口右边缘，与正文右边界差一个 gutter）。
                ⚠ 满高页（便签/知识库/小鱼助手/读书详情/日报收录/报告阅读）声明了 useHeaderlessLayout，
                这里整块不渲染 —— 页头由页面自己的 <PageHeading /> 落在栏目里。 */}
            {!headerless && (
            <header
              data-app-header
              className={`sticky top-0 z-30 flex items-center justify-between gap-[1vw] border-b border-line bg-base backdrop-blur transition-shadow duration-200 ${
                scrolled ? 'shadow-card' : ''
              }`}
              style={{
                height: 'var(--system-btn-height, 44px)',
                paddingLeft: 'var(--gutter-x)',
                paddingRight: 'max(var(--system-btn-width, 0px), var(--gutter-x))',
              }}
              onPointerDown={() => {
                const shell = (window as unknown as { fishNoteShell?: FishNoteShell }).fishNoteShell
                if (shell?.startMoving) shell.startMoving()
              }}
            >

              {/* 标题与内容同帧同参数入场：不再等旧标题淡出（mode="wait" 会留出 120ms 空档） */}
              <motion.div
                key={header?.title ?? ''}
                initial={PAGE_ENTER.initial}
                animate={PAGE_ENTER.animate}
                transition={PAGE_ENTER.transition}
                className="min-w-0 select-none flex items-end self-end gap-2.5"
              >
                <h1 className="text-[26px] font-bold leading-7 text-ink-900">{header?.title ?? ''}</h1>
                {header?.subtitle && (
                  <span className="truncate text-body leading-none tracking-[0.02em] text-ink-400">
                    {header.subtitle}
                  </span>
                )}
              </motion.div>
              <motion.div
                key={`actions-${stageKey}`}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: PAGE_ENTER.transition.duration, ease: MOTION_EASE }}
                className="flex shrink-0 items-center gap-3"
                onPointerDown={(e) => e.stopPropagation()}
              >
                {/* 全局导入进度：后台导入/待确认时跨页面常驻 */}
                <ImportProgressPill />
                {/* 雅思润色悬浮小窗入口：仅雅思模式开启时全局可见 */}
                {ieltsEnabled && (
                  <button
                    type="button"
                    onClick={() => setPolishOpen(!polishOpen)}
                    aria-pressed={polishOpen}
                    title={polishOpen ? '关闭润色小窗' : 'AI 润色悬浮小窗'}
                    className={`flex h-7 items-center gap-1.5 rounded-sm px-3 text-sm font-medium transition-colors hover:bg-subtle ${
                      polishOpen ? 'text-ai-600' : 'text-ink-500 hover:text-ink-900'
                    }`}
                  >
                    <Languages size={14} />
                    润色
                  </button>
                )}
                {header?.actions}
              </motion.div>
            </header>
            )}

          {/* 内容区：
              · 默认（文档流页）吃 --gutter-x / --gutter-y 版心，正文宽 = 窗口 − 导轨 − 2×gutter，
                **不再套 max-width: 92vw** —— 那层收窄是随窗口漂移的，且会让正文左边界比顶栏标
                题右移半个残留量（(8vw − rail-w)/2，实测 0~62px），是「标题与正文不齐」的真因。
              · 页面调用 useFillLayout() / useHeaderlessLayout() 时内边距归零，页面自己用
                height: var(--content-h) 铺满。
              · headerless 额外把 --system-btn-height 归零：顶栏没了，页面内所有
                sticky top-[var(--system-btn-height,44px)]（日报收录/报告阅读的二级顶栏、
                正文目录侧栏）自动贴到窗口顶边，不用逐处改。 */}
          <main
            className="w-full"
            style={
              {
                paddingInline: fillLayout ? 0 : 'var(--gutter-x)',
                paddingBlock: fillLayout ? 0 : 'var(--gutter-y)',
                ...(headerless ? { '--system-btn-height': '0px' } : {}),
                '--content-h': 'calc(100dvh - var(--system-btn-height, 44px))',
              } as CSSProperties
            }
          >

            {/* 内层边界：切换路由时导轨与 PageHeader 保持可见，只有内容区显示加载态。
                舞台：所有路由页共用同一次入场（旧页瞬时卸载，不做交叉淡出）。
                ⚠ 这里的 transform 会在入场窗口期（220ms）内成为页内 fixed 浮层的定位基准，
                所以「进入即显示的 fixed 常驻浮层」必须提到 Layout 层或延后挂载。 */}
            {stage}
          </main>
        </div>

        <CommandPalette />

        {/* 便签悬浮预览单例浮层（所有陈列位 hover 共用） */}
        <NotePreviewLayer />

        {/* 雅思润色悬浮小窗（全局常驻；组件内部按 雅思模式+打开状态 自裁） */}
        <IELTSPolishWindow />

        {/* <768px 兜底提示 */}
        <div className="fixed inset-0 z-[100] flex flex-col items-center justify-center gap-4 bg-base px-8 text-center md:hidden">
          <MonitorX size={40} className="text-ink-300" />
          <div>
            <p className="text-xl font-semibold text-ink-900">请使用桌面端访问</p>
            <p className="mt-1 text-body text-ink-500">FishNote 为平板/桌面体验设计，请在宽度 ≥ 768px 的窗口中使用</p>
          </div>
        </div>
        </div>
      </LayoutModeContext.Provider>
    </PageHeaderContext.Provider>
  )
}
