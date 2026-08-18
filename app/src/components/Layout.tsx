import {
  createContext,
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from 'react'
import { Outlet, useLocation, useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { Languages, MonitorX } from 'lucide-react'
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
  const navigate = useNavigate()
  const location = useLocation()
  const setHeaderCb = useCallback<SetHeader>((cfg) => setHeader(cfg), [])
  const ieltsEnabled = useIELTSStore((s) => s.enabled)
  const polishOpen = useUIStore((s) => s.polishOpen)
  const setPolishOpen = useUIStore((s) => s.setPolishOpen)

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

  return (
    <PageHeaderContext.Provider value={setHeaderCb}>
      <div className="min-h-[100dvh] bg-base">
        <SidebarRail />

        <div style={{ minWidth: 0, paddingLeft: 'var(--rail-w)' }}>
          {/* PageHeader：sticky 吸顶，滚动时出现 shadow-card。整个 header 可拖拽（actions 区除外） */}
          <header
            className={`sticky top-0 z-30 flex items-center justify-between gap-[1vw] border-b border-line bg-base px-[2vw] backdrop-blur transition-shadow duration-200 ${
              scrolled ? 'shadow-card' : ''
            }`}
            style={{ height: 'var(--system-btn-height, 44px)', paddingRight: 'var(--system-btn-width, 0px)' }}
            onPointerDown={() => {
              const shell = (window as unknown as { fishNoteShell?: FishNoteShell }).fishNoteShell
              if (shell?.startMoving) shell.startMoving()
            }}
          >
            <AnimatePresence mode="wait">
              <motion.div
                key={location.pathname + (header?.title ?? '')}
                initial={{ y: 8, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                exit={{ opacity: 0, transition: { duration: 0.12 } }}
                transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                className="min-w-0 select-none flex items-end self-end gap-2.5"
              >
                <h1 className="text-[26px] font-bold leading-7 text-ink-900">{header?.title ?? ''}</h1>
                {header?.subtitle && (
                  <span className="truncate text-body leading-none tracking-[0.02em] text-ink-400">
                    {header.subtitle}
                  </span>
                )}
              </motion.div>
            </AnimatePresence>
            <motion.div
              key={`actions-${location.pathname}`}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              transition={{ delay: 0.06, duration: 0.24 }}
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

          {/* 内容区 max-width 92vw 居中；min(…,100%) 防止导轨占位后横向溢出 */}
          <main
            className="mx-auto w-full"
            style={{
              maxWidth: 'min(92vw, 100%)',
              paddingInline: 'var(--gutter-x)',
              paddingBlock: 'var(--gutter-y)',
            }}
          >
            {/* 内层边界：切换路由时导轨与 PageHeader 保持可见，只有内容区显示加载态 */}
            <Suspense fallback={<RouteFallback />}>
              <Outlet />
            </Suspense>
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
    </PageHeaderContext.Provider>
  )
}
