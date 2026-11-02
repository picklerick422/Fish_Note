import { memo, useEffect, useRef, useState, type ReactNode } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { motion } from 'framer-motion'
import { MOTION_EASE_CSS, innerEnter } from '@/lib/motion'
import { useSlidingPill } from '@/lib/useSlidingPill'
import { BookOpen, Camera, Database, FileClock, Info, Keyboard, SlidersHorizontal, Sparkles, type LucideIcon } from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import { cn } from '@/lib/utils'
import { defaultTabOf, parseSettingsHash, sectionDefOf, type SettingsSectionId, type SettingsTabDef } from './settings/sectionTabs'
import PreferencesSection from './settings/PreferencesSection'
import AISection from './settings/AISection'
import WereadSection from './settings/WereadSection'
import ShortcutsSection from './settings/ShortcutsSection'
import CaptureSection from './settings/CaptureSection'
import DataSection from './settings/DataSection'
import AboutSection from './settings/AboutSection'

type SectionId = SettingsSectionId

/**
 * 分组组件 memo 化：滚动高亮（active）与页签状态变化只会让 Settings 自身重渲染，
 * 各分组内部状态、订阅都不变时跳过整段重渲染，避免长滚动页每帧白白跑 7 个分组的 render。
 */
const MemoPreferences = memo(PreferencesSection)
const MemoAI = memo(AISection)
const MemoWeread = memo(WereadSection)
const MemoShortcuts = memo(ShortcutsSection)
const MemoCapture = memo(CaptureSection)
const MemoData = memo(DataSection)
const MemoAbout = memo(AboutSection)

/**
 * 分组懒挂载：右侧 7 个分组里「自动记录」「数据管理」最重（1000+ 行、挂载即轮询 / 读存储），
 * 但它们都在首屏之外。首屏只挂当前锚点分组，其余分组进入视口前 900px 内再挂载，
 * 进入页面的首次提交因此只创建首屏所需的节点。
 */
const SECTION_MOUNT_MARGIN = '900px 0px'
/** 首次访问的占位高度估计；挂载后会把真实高度写入缓存，回访时占位与真实高度一致，滚动不跳动。 */
/** 占位高度估值 = 分组「内容区」高度（不含 h2 与组内页签），1440 宽实测；
 *  实际挂载后会用 ResizeObserver 缓存真实高度覆盖，这里的值只影响补挂前的占位。 */
const SECTION_HEIGHT_ESTIMATE: Record<SectionId, number> = {
  prefs: 309,
  ai: 703,
  weread: 531,
  shortcuts: 598,
  capture: 810,
  data: 158,
  about: 415,
}
const sectionHeightCache = new Map<SectionId, number>()

function LazySectionBody({ id, eager, children }: { id: SectionId; eager: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [mounted, setMounted] = useState(eager)

  useEffect(() => {
    if (eager) setMounted(true)
  }, [eager])

  // 离视口 900px 内（含首屏）就挂载；没有 IntersectionObserver 时直接挂载，功能优先
  useEffect(() => {
    if (mounted) return
    const el = ref.current
    if (!el || typeof IntersectionObserver === 'undefined') {
      setMounted(true)
      return
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setMounted(true)
      },
      { rootMargin: SECTION_MOUNT_MARGIN },
    )
    io.observe(el)
    return () => io.disconnect()
  }, [mounted])

  // 挂载后缓存真实高度（宽度/页签变化时同步更新）
  useEffect(() => {
    const el = ref.current
    if (!mounted || !el) return
    const save = () => {
      const height = el.offsetHeight
      if (height > 0) sectionHeightCache.set(id, height)
    }
    save()
    const ro = new ResizeObserver(save)
    ro.observe(el)
    return () => ro.disconnect()
  }, [mounted, id])

  if (mounted) return <div ref={ref} className="min-w-0">{children}</div>

  const height = sectionHeightCache.get(id) ?? SECTION_HEIGHT_ESTIMATE[id]
  return (
    <div ref={ref} className="min-w-0" style={{ height }} aria-busy="true">
      {/* 占位骨架：高度与真实内容一致，避免补挂时滚动跳动 */}
      <div className="h-full rounded-xl border border-line/70 bg-surface/60 p-5 shadow-card">
        <div className="h-3 w-1/3 rounded-full bg-subtle" />
        <div className="mt-3 h-3 w-4/5 rounded-full bg-subtle/70" />
        <div className="mt-2 h-3 w-2/3 rounded-full bg-subtle/50" />
      </div>
    </div>
  )
}

/**
 * 组内子页签：下划线用「实测 + CSS 过渡」替代 framer 的 layoutId 共享布局动画。
 * layoutId 每次挂载都要走一遍投影批次，而投影批次会强制整页布局——这是长页面进入卡顿的一个来源。
 */
function SettingsTabList({
  groupId,
  groupLabel,
  tabDefs,
  currentTab,
  onSelect,
}: {
  groupId: SectionId
  groupLabel: string
  tabDefs: SettingsTabDef[]
  currentTab: string
  onSelect: (id: SectionId, tabId: string) => void
}) {
  const { containerRef, pillStyle } = useSlidingPill(currentTab, { paddingX: 4, mode: 'underline' })
  return (
    <div
      ref={containerRef}
      role="tablist"
      aria-label={`${groupLabel}分组内页签`}
      className="relative mb-4 flex items-center gap-1 overflow-x-auto border-b border-line px-1"
    >
      <span aria-hidden className="pointer-events-none absolute rounded-full bg-brand-500" style={pillStyle} />
      {tabDefs.map((t) => {
        const selected = currentTab === t.id
        return (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={selected}
            data-pill-active={selected || undefined}
            onClick={() => onSelect(groupId, t.id)}
            className={cn(
              'relative h-9 shrink-0 rounded-t-sm px-3 text-md transition-colors duration-150',
              selected ? 'font-medium text-ink-900' : 'text-ink-400 hover:text-ink-700',
            )}
          >
            {t.label}
          </button>
        )
      })}
    </div>
  )
}

const NAV: Array<{ id: SectionId | 'history'; label: string; icon: LucideIcon; aiBadge?: boolean; external?: boolean }> = [
  { id: 'prefs', label: '偏好', icon: SlidersHorizontal },
  { id: 'ai', label: 'AI 供应商', icon: Sparkles, aiBadge: true },
  { id: 'weread', label: '微信读书', icon: BookOpen },
  { id: 'shortcuts', label: '快捷键', icon: Keyboard },
  { id: 'capture', label: '自动记录', icon: Camera },
  { id: 'data', label: '数据管理', icon: Database },
  { id: 'history', label: 'AI 交互记录', icon: FileClock, external: true },
  { id: 'about', label: '关于', icon: Info },
]

/** 组合锚点：'capture' / 'capture-analyze' */
function keyOf(section: SectionId, tab?: string) {
  return tab ? `${section}-${tab}` : section
}

/**
 * 设置页：整体保持「左侧子导航（sticky）+ 右侧长滚动」的原结构，
 * 只为内容长的分组在组内加一行左右切换的子页签（偏好 / 自动记录 / 数据管理），
 * 页签留在该分组在滚动流中的原位置，其余分组仍是原来的整段呈现。
 *
 * 锚点 URL：/settings#ai 定位分组；/settings#capture-analyze 定位分组并选中「分析」子页签。
 */
export default function Settings() {
  const location = useLocation()
  const navigate = useNavigate()
  // 初始 active / 子页签直接取当前 hash，避免打开 /settings#ai 时先高亮 prefs 再切换的闪烁
  const [active, setActive] = useState<SectionId>(() => parseSettingsHash(location.hash)?.section ?? 'prefs')
  // 左侧导航选中序号：指示条按固定节距（38px 行高 + 4px 间距）平移，外部项不会命中
  const navActiveIndex = NAV.findIndex((item) => item.id === active)
  const [tabs, setTabs] = useState<Record<string, string>>(() => {
    const next: Record<string, string> = {}
    for (const item of NAV) {
      if (item.external) continue
      const fallback = defaultTabOf(item.id as SectionId)
      if (fallback) next[item.id] = fallback
    }
    const deep = parseSettingsHash(location.hash)
    if (deep?.tab) next[deep.section] = deep.tab
    return next
  })
  const scrollingLockRef = useRef(false)
  const sectionRefs = useRef<Record<SectionId, HTMLElement | null>>({
    prefs: null,
    ai: null,
    weread: null,
    shortcuts: null,
    capture: null,
    data: null,
    about: null,
  })

  // 需要立刻挂载的分组：初始深链目标 + 用户主动跳转的目标
  const [eagerSections, setEagerSections] = useState<Set<SectionId>>(() => {
    const parsed = parseSettingsHash(location.hash)
    return new Set(parsed ? [parsed.section] : [])
  })

  usePageHeader({ title: '设置', subtitle: '让 FishNote 按你的方式工作' })

  // 打开 /settings#section 或 #section-tab → 滚动定位（切页签时已经是目标位置，只同步状态）。
  // selfNavRef 标记「本次 hash 变化是页面自己造成的」，此时 jump()/selectTab() 已经处理过，
  // effect 必须跳过，否则 120ms 后会再滚一次，出现二次跳动。
  const selfNavRef = useRef<string | null>(null)
  useEffect(() => {
    const raw = location.hash.replace('#', '')
    if (!raw) return
    const parsed = parseSettingsHash(raw)
    if (!parsed) return
    if (selfNavRef.current === raw) {
      selfNavRef.current = null
      return
    }
    const t = setTimeout(() => {
      setActive(parsed.section)
      setEagerSections((prev) => (prev.has(parsed.section) ? prev : new Set(prev).add(parsed.section)))
      const tab = parsed.tab
      if (tab) {
        setTabs((prev) => (prev[parsed.section] === tab ? prev : { ...prev, [parsed.section]: tab }))
      }
      sectionRefs.current[parsed.section]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }, 120)
    return () => clearTimeout(t)
  }, [location.hash])

  // 滚动 spy：高亮当前可视分组（程序化滚动期间暂停，避免与 layoutId 动画竞争）。
  // 偏移量交给 ResizeObserver 在布局完成后异步缓存，滚动事件只做纯计算 + rAF 合帧，
  // 入场时不再同步读取 7 个分组的 offsetTop（那会逼着浏览器提前做一次整页布局）。
  useEffect(() => {
    const ids = NAV.filter((item) => !item.external).map((item) => item.id as SectionId)
    const offsets = new Map<SectionId, number>()

    const measure = () => {
      for (const id of ids) {
        const el = sectionRefs.current[id]
        if (el) offsets.set(id, el.offsetTop)
      }
    }
    const compute = () => {
      if (scrollingLockRef.current) return
      const probe = window.scrollY + 140
      let current: SectionId = 'prefs'
      for (const id of ids) {
        const top = offsets.get(id)
        if (top !== undefined && top <= probe) current = id
      }
      // 滚到底时最后一段常常追不上 probe（页尾留白有限），直接高亮最后一段
      const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 8
      if (atBottom) current = ids[ids.length - 1]
      setActive(current)
    }
    let frame = 0
    const sync = () => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        compute()
      })
    }
    const ro = new ResizeObserver(() => {
      measure()
      sync()
    })
    for (const id of ids) {
      const el = sectionRefs.current[id]
      if (el) ro.observe(el)
    }
    window.addEventListener('scroll', sync, { passive: true })
    window.addEventListener('resize', sync)
    // 首帧之后再测量，避免和入场渲染抢主线程
    const raf = requestAnimationFrame(() => {
      measure()
      compute()
    })
    return () => {
      if (frame) cancelAnimationFrame(frame)
      cancelAnimationFrame(raf)
      ro.disconnect()
      window.removeEventListener('scroll', sync)
      window.removeEventListener('resize', sync)
    }
  }, [])

  const jump = (id: SectionId | 'history') => {
    if (id === 'history') {
      navigate('/history')
      return
    }
    scrollingLockRef.current = true
    selfNavRef.current = id
    setActive(id)
    // 目标分组可能还没挂载（懒挂载占位高度只是估计值），先挂载再等一帧布局完成才滚动
    setEagerSections((prev) => (prev.has(id) ? prev : new Set(prev).add(id)))
    navigate(`#${id}`, { replace: true })
    requestAnimationFrame(() => {
      sectionRefs.current[id]?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    })
    // smooth scroll 大约需要 300-600ms，锁 800ms 确保动画完成后再恢复 spy
    setTimeout(() => { scrollingLockRef.current = false }, 800)
  }

  // 组内子页签切换：只换面板 + 写锚点（不滚动，页签本来就在眼前）
  const selectTab = (section: SectionId, tab: string) => {
    setTabs((prev) => ({ ...prev, [section]: tab }))
    setActive(section)
    selfNavRef.current = keyOf(section, tab)
    navigate(`#${keyOf(section, tab)}`, { replace: true })
  }

  const renderSection = (id: SectionId, tab: string | undefined) => {
    switch (id) {
      case 'prefs':
        return <MemoPreferences tab={tab} />
      case 'ai':
        return <MemoAI />
      case 'weread':
        return <MemoWeread />
      case 'shortcuts':
        return <MemoShortcuts />
      case 'capture':
        return <MemoCapture tab={tab} />
      case 'data':
        return <MemoData tab={tab} />
      case 'about':
        return <MemoAbout />
      default:
        return null
    }
  }

  return (
    <div className="flex items-start gap-[2vw]">
      {/* 左侧子导航（响应式宽度 sticky） */}
      <nav className="sticky top-24 shrink-0" style={{ width: 'clamp(160px, 15vw, 220px)' }}>
        <ul className="relative flex flex-col gap-1">
          {/* 选中指示条：单条常驻元素 + transform 过渡。原来用 layoutId 在项之间共享布局动画，
              每次挂载/切换都会触发 framer 的投影批次并强制整页布局，这里用固定节距平移得到同样的滑动。 */}
          {navActiveIndex >= 0 && (
            <span
              aria-hidden
              className="pointer-events-none absolute left-0 h-5 w-[3px] rounded-full bg-brand-500 motion-reduce:transition-none"
              style={{
                top: 9,
                transform: `translate3d(0, ${navActiveIndex * 42}px, 0)`,
                transition: `transform 300ms ${MOTION_EASE_CSS}`,
              }}
            />
          )}
          {NAV.map((item) => {
            const selected = active === item.id
            return (
              <li key={item.id}>
                <button
                  type="button"
                  aria-current={selected ? 'true' : undefined}
                  onClick={() => jump(item.id)}
                  className={cn(
                    'relative flex h-[38px] w-full items-center gap-2.5 rounded-sm px-3 text-md transition-colors duration-150',
                    selected ? 'layer-sel bg-brand-50 font-medium text-brand-700' : 'text-ink-500 hover:bg-subtle dark:hover:bg-[var(--hover-bg)] hover:text-ink-900',
                  )}
                >
                  <item.icon size={16} strokeWidth={selected ? 2.2 : 1.8} className={selected && item.aiBadge ? 'text-ai-500' : undefined} />
                  {item.label}
                  {item.aiBadge && <span className="ml-auto h-1.5 w-1.5 rounded-full bg-ai-500" />}
                </button>
              </li>
            )
          })}
        </ul>
      </nav>

      {/* 右侧设置卡片区：整体长滚动，组内页签只压缩局部高度 */}
      <div className="min-w-0 w-full flex-1 pb-[4vh]" style={{ maxWidth: '65vw' }}>
        {NAV.filter((item) => !item.external).map((item, groupIdx) => {
          const id = item.id as SectionId
          const def = sectionDefOf(id)
          const tabDefs = def.tabs ?? []
          const currentTab = tabs[id] ?? defaultTabOf(id)
          return (
            <section
              key={item.id}
              id={item.id}
              ref={(el) => {
                sectionRefs.current[id] = el
              }}
              data-sg-section={id}
              data-sg-section-label={item.label}
              className="scroll-mt-24"
            >
              <motion.div {...innerEnter(groupIdx)} className={groupIdx > 0 ? 'mt-8' : ''}>
                <h2 className={cn('px-1 text-body font-semibold tracking-[0.02em] text-ink-500', tabDefs.length > 0 ? 'mb-2' : 'mb-3')}>
                  {item.label}
                </h2>

                {/* 组内子页签：只在内容长的分组出现，位置即该分组在滚动流中的原位置 */}
                {tabDefs.length > 0 && (
                  <SettingsTabList
                    groupId={id}
                    groupLabel={item.label}
                    tabDefs={tabDefs}
                    currentTab={currentTab}
                    onSelect={selectTab}
                  />
                )}
                <LazySectionBody id={id} eager={id === 'prefs' || eagerSections.has(id)}>
                  {renderSection(id, tabDefs.length > 0 ? currentTab : undefined)}
                </LazySectionBody>
              </motion.div>
            </section>
          )
        })}
      </div>
    </div>
  )
}
