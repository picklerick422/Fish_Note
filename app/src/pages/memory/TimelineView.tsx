/**
 * 时间线视图（M3）：按天分组的事件块列表 + 行内编辑 / 合并 / 拆分 / 否决 + 日确认。
 *
 * 交互口径（spec §7 确认门）：
 * - 单个事件块可「确认 / 编辑 / 否决」；确认只影响块本身，日确认要显式点「确认本日」；
 * - 合并：顶部开「合并」模式后多选（同日），批量合并成一块；
 * - 拆分：编辑面板里选一个时间点，在该点切成两块（两次确认门都保留）；
 * - 否决 = 二次确认，否决后不进日报/检索/画像；
 * - 定稿 = 确认记忆 + 生成评语（AI 不可用走本地评语兜底）。
 *
 * 分组口径：每天先按 status / 分类 / 标签 / 搜索 / 项目线过滤，再把过滤后的块交给
 * `lib/memory/episodes.ts` 现算工作段（Episode），每个工作段一个可折叠的紧凑分组头；
 * 组内仍是原来的块行。派生失败或当天没有工作段时退化为平铺列表。
 */
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion'
import {
  Ban,
  Check,
  CheckCheck,
  ChevronRight,
  FileCheck2,
  FolderGit2,
  GitMerge,
  Layers2,
  Loader2,
  MoreHorizontal,
  PencilLine,
  RotateCcw,
  Scissors,
  Search,
  SlidersHorizontal,
  Sparkles,
  X,
} from 'lucide-react'
import SegmentedControl from '@/components/shared/SegmentedControl'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { MOTION_EASE } from '@/lib/motion'
import ConfirmDialog from '@/pages/reports/ConfirmDialog'
import AiMergePreview from './AiMergePreview'
import { autoDayLabel, todayKey } from '@/pages/reports/reportUtils'
import { confirmDayWithReport, finalizeDayReport } from '@/lib/memory/dayReport'
import { buildEpisodesForDay as buildDayEpisodes, episodeTimeLine } from '@/lib/memory/episodes'
import { isAiMergeStale } from '@/lib/memory/aiMerge'
import { applyThreadOverrides } from '@/lib/memory/threads'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import type { WorkCategory } from '@/lib/classifier'
import type { AiMergeDayResult, AiRelation, AiWorkSegment, Episode, EventBlock, ReviewState } from '@/types/memory'
import {
  CategoryChip,
  CategorySelect,
  DayReviewBadge,
  DistributionBar,
  MemoryButton,
  MemoryEmptyState,
  MemoryFold,
  MemoryInput,
  MemorySkeleton,
  MemoryTextarea,
  ReviewBadge,
  SourceFlag,
  TagChips,
  TagSelect,
  blockMinutes,
  fmtClock,
  fmtDuration,
} from './shared'
import { groupBlocksByDay, memoryState, useMemory } from './store'

type StatusFilter = 'all' | 'pending' | 'approved' | 'rejected'

const STATUS_OPTIONS: Array<{ value: StatusFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'pending', label: '待确认' },
  { value: 'approved', label: '已确认' },
  { value: 'rejected', label: '已否决' },
]

function matchStatus(review: ReviewState, filter: StatusFilter): boolean {
  if (filter === 'all') return review !== 'rejected'
  if (filter === 'pending') return review === 'unreviewed' || review === 'edited'
  if (filter === 'approved') return review === 'approved'
  return review === 'rejected'
}

/* ---------------- 工作段（Episode）分组 ---------------- */

/**
 * 一天内的工作段分组。用过滤之后的块现算（`lib/memory/episodes.ts` 里纯本地派生、无 AI、不落盘）：
 * 只有分组头是新增的，组内仍然是原来的块行，编辑 / 合并多选 / 拆分 / 否决 / 确认行为不变。
 */
interface DayEpisodeGroup {
  /** 分组键 = episode.id（折叠状态用它），兜底组用 `day~orphan` */
  key: string
  /** null = 不属于任何工作段（派生漏掉时的兜底单列） */
  episode: Episode | null
  blocks: EventBlock[]
  /** 待确认块数（review = unreviewed | edited） */
  pending: number
  /** 组内块时长之和（分钟，按当前过滤后的块算） */
  minutes: number
  /** AI 整理后的工作段（存在 = 该组来自 AI 结果，而非本地派生） */
  aiSegment?: AiWorkSegment
  /** 关联徽标文案（并行 / 同一件事 / 被打断 / 跨天接续） */
  relationLabels?: string[]
}

function byStartAsc(a: EventBlock, b: EventBlock): number {
  return Date.parse(a.startAt) - Date.parse(b.startAt)
}

/** 组内的待确认块与分钟数，口径跟块行一致（blockMinutes 向上取整） */
function episodeGroupStats(list: EventBlock[]): { pending: number; minutes: number } {
  let pending = 0
  let minutes = 0
  for (const b of list) {
    if (matchStatus(b.review, 'pending')) pending++
    minutes += blockMinutes(b.startAt, b.endAt)
  }
  return { pending, minutes }
}

/**
 * 把某天（已按 status / 分类 / 标签 / 搜索 / 项目线过滤后的）块按工作段分组。
 * 派生抛错或没有工作段时返回 null —— 调用方退化为原来的平铺列表。
 */
function groupDayBlocksIntoEpisodes(day: string, dayBlocks: EventBlock[]): DayEpisodeGroup[] | null {
  if (dayBlocks.length === 0) return null
  try {
    const episodes = buildDayEpisodes(dayBlocks, day)
    if (episodes.length === 0) return null
    const byId = new Map(dayBlocks.map((b) => [b.id, b]))
    const covered = new Set<string>()
    const groups: DayEpisodeGroup[] = []
    for (const ep of episodes) {
      const members = ep.blockIds
        .map((id) => byId.get(id))
        .filter((b): b is EventBlock => !!b)
        .sort(byStartAsc)
      if (members.length === 0) continue
      for (const b of members) covered.add(b.id)
      groups.push({ key: ep.id, episode: ep, blocks: members, ...episodeGroupStats(members) })
    }
    // 兜底：万一有块没被任何工作段覆盖，单独成组，绝不丢块
    const orphan = dayBlocks.filter((b) => !covered.has(b.id)).sort(byStartAsc)
    if (orphan.length > 0) {
      groups.push({ key: `${day}~orphan`, episode: null, blocks: orphan, ...episodeGroupStats(orphan) })
    }
    return groups.length > 0 ? groups : null
  } catch {
    return null
  }
}

/* ---------------- AI 整理后的工作段（与本地派生同口径，只换数据源） ---------------- */

/**
 * 事件块行的渲染缓存：折叠某天只改变目录结构，不应重新创建其余 100 行的 React 元素。
 * 以块对象为弱引用键，只有块的视觉输入真正变化才重建；同一 element 引用会让 React
 * 跳过整棵子树（包括 40+ 个节点），这是折叠切换保持 60fps 的关键。
 */
const blockRowCache = new WeakMap<EventBlock, { signature: string; element: ReactElement }>()

function episodeFromAiSegment(day: string, seg: AiWorkSegment): Episode {
  return {
    id: seg.id,
    dateKey: day,
    startAt: seg.startAt,
    endAt: seg.endAt,
    minutes: seg.minutes,
    spanMinutes: seg.spanMinutes,
    title: seg.title,
    summary: '',
    category: seg.category,
    categories: [seg.category],
    topic: seg.topic,
    blockIds: seg.blockIds.slice(),
    count: seg.blockIds.length,
    confidence: seg.confidence,
  }
}

/** 一条关联翻成给用户看的一行字（不融合，只说明两段的关系） */
function relationText(
  rel: AiRelation,
  selfId: string,
  day: string,
  days: Record<string, { aiMerge?: AiMergeDayResult }>,
): string {
  const selfIsA = rel.a.segmentId === selfId
  const otherId = selfIsA ? rel.b.segmentId : rel.a.segmentId
  const otherDay = selfIsA ? rel.b.dateKey : rel.a.dateKey
  const pool = otherDay === day ? (days[day]?.aiMerge?.segments ?? []) : (days[otherDay]?.aiMerge?.segments ?? [])
  const title = pool.find((seg) => seg.id === otherId)?.title ?? '另一段'
  if (rel.type === 'parallel') return `⇄ 与「${title}」并行${rel.switches ? ` · 交替 ${rel.switches} 次` : ''}`
  if (rel.type === 'same-line') return `⋯ 与「${title}」是同一件事`
  if (rel.type === 'interrupted') return `⤵ 被「${title}」打断`
  return `↩ 接${otherDay === day ? '' : ` ${otherDay}`}「${title}」`
}

/**
 * 用 AI 整理结果分组：已整理过的一天优先展示 AI 工作段（融合后的段也能正确落到块上）。
 * 只展示当前过滤后仍可见的块，未被覆盖的块走兜底组，绝不丢块。
 */
function groupDayBlocksIntoSegments(
  day: string,
  dayBlocks: EventBlock[],
  result: AiMergeDayResult,
  days: Record<string, { aiMerge?: AiMergeDayResult }>,
): DayEpisodeGroup[] | null {
  if (dayBlocks.length === 0) return null
  const byId = new Map(dayBlocks.map((b) => [b.id, b]))
  const covered = new Set<string>()
  const groups: DayEpisodeGroup[] = []
  for (const seg of result.segments) {
    const members = seg.blockIds
      .map((id) => byId.get(id))
      .filter((b): b is EventBlock => !!b)
      .sort(byStartAsc)
    if (members.length === 0) continue
    for (const b of members) covered.add(b.id)
    const relationLabels = result.relations
      .filter((rel) => rel.a.segmentId === seg.id || rel.b.segmentId === seg.id)
      .map((rel) => relationText(rel, seg.id, day, days))
    groups.push({
      key: seg.id,
      episode: episodeFromAiSegment(day, seg),
      blocks: members,
      ...episodeGroupStats(members),
      aiSegment: seg,
      relationLabels,
    })
  }
  const orphan = dayBlocks.filter((b) => !covered.has(b.id)).sort(byStartAsc)
  if (orphan.length > 0) {
    groups.push({ key: `${day}~ai-orphan`, episode: null, blocks: orphan, ...episodeGroupStats(orphan) })
  }
  return groups.length > 0 ? groups : null
}

interface TimelineViewProps {
  /** URL ?date= 指定的定位日期 */
  focusDate: string | null
  /** 画像/待确认跳转过来的块 id（滚动高亮） */
  focusBlockId: string | null
  onFocusHandled: () => void
  /** 项目线筛选（来自项目线详情抽屉，null = 不过滤） */
  projectFilterId?: string | null
  onClearProjectFilter?: () => void
}

export default function TimelineView({
  focusDate,
  focusBlockId,
  onFocusHandled,
  projectFilterId = null,
  onClearProjectFilter,
}: TimelineViewProps) {
  const navigate = useNavigate()
  const reduceMotion = useReducedMotion()
  const blocks = useMemory((s) => s.blocks)
  const days = useMemory((s) => s.days)
  const settings = useMemory((s) => s.settings)
  const syncing = useMemory((s) => s.syncing)
  const profile = useMemory((s) => s.profile)

  const [query, setQuery] = useState('')
  const [status, setStatus] = useState<StatusFilter>('all')
  const [category, setCategory] = useState<WorkCategory | 'all'>('all')
  const [tag, setTag] = useState('all')
  const [filtersOpen, setFiltersOpen] = useState(false)
  const [mergeMode, setMergeMode] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState<{ title: string; summary: string; category: WorkCategory; tags: string }>({
    title: '',
    summary: '',
    category: '其他',
    tags: '',
  })
  const [splitAt, setSplitAt] = useState('')
  const [rejectTarget, setRejectTarget] = useState<EventBlock | null>(null)
  const [busyDay, setBusyDay] = useState<string | null>(null)
  const [highlightDay, setHighlightDay] = useState<string | null>(null)
  // 折叠的工作段（key = episode.id）：默认全部展开，只记被用户折叠的段
  const [collapsedEpisodes, setCollapsedEpisodes] = useState<Set<string>>(new Set())
  // AI 智能整理：正在分析的日期 / 预览中的日期
  const [aiBusyDay, setAiBusyDay] = useState<string | null>(null)
  const [aiPreviewDay, setAiPreviewDay] = useState<string | null>(null)
  const [collapsedDays, setCollapsedDays] = useState<Set<string>>(new Set())
  const [approvingId, setApprovingId] = useState<string | null>(null)
  const [busyEpisode, setBusyEpisode] = useState<string | null>(null)
  const [editBusy, setEditBusy] = useState(false)
  const [mergeBusy, setMergeBusy] = useState(false)
  const searchRef = useRef<HTMLInputElement>(null)


  const groups = useMemo(
    () => groupBlocksByDay(blocks, { includeRejected: status === 'rejected' }),
    [blocks, status],
  )
  const allTags = useMemo(() => {
    const counts = new Map<string, number>()
    for (const b of Object.values(blocks)) {
      for (const t of b.tags) counts.set(t, (counts.get(t) ?? 0) + 1)
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t)
  }, [blocks])

  // 项目线筛选：用「名字 + 别名」命中块的标签/产出（合并过的线别名里已带源线名）
  const projectFilter = useMemo(() => {
    if (!projectFilterId || !profile) return null
    const bundle = applyThreadOverrides(profile.threads, profile.threadOverrides, blocks)
    const thread = [...bundle.visible, ...bundle.hidden].find((t) => t.id === projectFilterId)
    if (!thread) return null
    return { name: thread.name, tokens: [...new Set([thread.name, ...thread.aliases])] }
  }, [projectFilterId, profile, blocks])
  const projectTokens = useMemo(() => new Set(projectFilter?.tokens ?? []), [projectFilter])

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase()
    return groups
      .map((g) => ({
        ...g,
        blocks: g.blocks.filter((b) => {
          if (!matchStatus(b.review, status)) return false
          if (category !== 'all' && b.category !== category) return false
          if (tag !== 'all' && !b.tags.includes(tag)) return false
          if (projectTokens.size > 0) {
            const hitTag = b.tags.some((t) => projectTokens.has(t))
            const hitOutput = b.outputs.some((o) => projectTokens.has(o.name))
            if (!hitTag && !hitOutput) return false
          }
          if (q) {
            const hay = `${b.title} ${b.summary} ${b.tags.join(' ')} ${b.keyActions.join(' ')}`.toLowerCase()
            if (!hay.includes(q)) return false
          }
          return true
        }),
      }))
      .filter((g) => g.blocks.length > 0)
  }, [groups, status, category, tag, query, projectTokens])

  const totalBlocks = useMemo(() => groups.reduce((acc, g) => acc + g.blocks.length, 0), [groups])
  const matchedBlocks = useMemo(() => visible.reduce((acc, g) => acc + g.blocks.length, 0), [visible])
  const advancedFilterCount = Number(category !== 'all') + Number(tag !== 'all') + Number(!!projectFilter)

  function clearFilters() {
    setQuery('')
    setStatus('all')
    setCategory('all')
    setTag('all')
    onClearProjectFilter?.()
  }

  // 每天的可见块再按工作段分组（分组基于过滤后的块，被过滤掉的块不会出现在组里）
  const visibleDays = useMemo(
    () =>
      visible.map((g) => {
        const ai = days[g.day]?.aiMerge
        const aiGroups = ai ? groupDayBlocksIntoSegments(g.day, g.blocks, ai, days) : null
        const groupsOfDay = aiGroups ?? groupDayBlocksIntoEpisodes(g.day, g.blocks)
        const dayBlocks = Object.values(blocks).filter(
          (b) => b.dateKey === g.day && !b.invalidAt && b.review !== 'rejected',
        )
        return { ...g, episodeGroups: groupsOfDay, aiResult: ai, aiStale: ai ? isAiMergeStale(ai, dayBlocks) : false }
      }),
    [visible, days, blocks],
  )

  const toggleEpisode = (key: string) => {
    setCollapsedEpisodes((prev) => {
      const next = new Set(prev)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  }

  const toggleDay = (day: string) => {
    setCollapsedDays((prev) => {
      const next = new Set(prev)
      if (next.has(day)) next.delete(day)
      else next.add(day)
      return next
    })
  }

  // 「/」从任意非输入位置聚焦搜索；与全站输入快捷键的打字保护口径一致。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target
      const typing = target instanceof HTMLElement && (
        target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target.isContentEditable
      )
      if (event.key === '/' && !typing && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault()
        searchRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  const selectedSameDay = useMemo(() => {
    if (selected.length === 0) return true
    const daySet = new Set(selected.map((id) => blocks[id]?.dateKey).filter(Boolean))
    return daySet.size <= 1
  }, [selected, blocks])

  // ?date= → 滚动定位到对应日组并短暂高亮
  useEffect(() => {
    if (!focusDate) return
    setCollapsedDays((prev) => {
      const next = new Set(prev)
      next.delete(focusDate)
      return next
    })
    setHighlightDay(focusDate)
    const scroll = window.setTimeout(() => {
      document.getElementById(`memory-day-${focusDate}`)?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
    }, 120)
    const clear = window.setTimeout(() => {
      setHighlightDay(null)
      onFocusHandled()
    }, 2600)
    return () => {
      window.clearTimeout(scroll)
      window.clearTimeout(clear)
    }
  }, [focusDate, onFocusHandled, reduceMotion])

  // ?block= → 滚动定位到块（目标可能落在已折叠的日组/工作段里 → 先展开，保证块行已渲染）
  const focusBlockDay = focusBlockId ? blocks[focusBlockId]?.dateKey : undefined
  useEffect(() => {
    if (!focusBlockId) return
    setCollapsedEpisodes(new Set())
    if (focusBlockDay) {
      setCollapsedDays((prev) => {
        const next = new Set(prev)
        next.delete(focusBlockDay)
        return next
      })
    }
    const t = window.setTimeout(() => {
      document.getElementById(`memory-block-${focusBlockId}`)?.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' })
    }, 200)
    return () => window.clearTimeout(t)
  }, [focusBlockId, focusBlockDay, visible.length, reduceMotion])

  // 分帧挂载：长列表（每块约 30–40 个节点）一次性挂载会明显拉长进入耗时，
  // 首帧只挂最近一天，其余日期在每个空闲帧补一天；筛选/搜索时结果通常很少，直接全挂。
  const filtering =
    query.trim().length > 0 || status !== 'all' || category !== 'all' || tag !== 'all' || projectTokens.size > 0
  // 深链目标日必须在首帧挂出来，否则 scrollIntoView 找不到节点
  const focusDayKey = focusDate ?? focusBlockDay ?? null
  const focusDayIndex = useMemo(
    () => (focusDayKey ? visibleDays.findIndex((g) => g.day === focusDayKey) : -1),
    [visibleDays, focusDayKey],
  )
  const [mountedDayCount, setMountedDayCount] = useState(1)

  useEffect(() => {
    const target = filtering ? visibleDays.length : Math.max(1, focusDayIndex + 1)
    setMountedDayCount((prev) => (prev >= target ? prev : target))
  }, [filtering, focusDayIndex, visibleDays.length])

  useEffect(() => {
    if (mountedDayCount >= visibleDays.length) return
    let cancelled = false
    const supportsIdle = typeof window.requestIdleCallback === 'function'
    const grow = () => {
      if (!cancelled) setMountedDayCount((n) => Math.min(visibleDays.length, n + 1))
    }
    const handle = supportsIdle ? window.requestIdleCallback(grow, { timeout: 400 }) : window.setTimeout(grow, 120)
    return () => {
      cancelled = true
      if (supportsIdle) window.cancelIdleCallback(handle)
      else window.clearTimeout(handle)
    }
  }, [mountedDayCount, visibleDays.length])

  const mountedDays = useMemo(() => visibleDays.slice(0, mountedDayCount), [visibleDays, mountedDayCount])


  /* ---------------- 事件块动作 ---------------- */

  const startEdit = (b: EventBlock) => {
    setEditingId(b.id)
    setDraft({ title: b.title, summary: b.summary, category: b.category, tags: b.tags.join('、') })
    const mid = new Date((new Date(b.startAt).getTime() + new Date(b.endAt).getTime()) / 2)
    setSplitAt(fmtClock(mid.toISOString()))
  }

  const saveEdit = async (b: EventBlock) => {
    if (editBusy) return
    setEditBusy(true)
    const tags = draft.tags
      .split(/[，,、\s]+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 4)
    const editedFields: string[] = []
    if (draft.title.trim() !== b.title) editedFields.push('title')
    if (draft.summary.trim() !== b.summary) editedFields.push('summary')
    if (draft.category !== b.category) editedFields.push('category')
    if (tags.join('|') !== b.tags.join('|')) editedFields.push('tags')
    try {
      await memoryState().updateBlock(b.id, {
        title: draft.title.trim().slice(0, 20) || b.title,
        summary: draft.summary.trim().slice(0, 80),
        category: draft.category,
        tags,
        review: editedFields.length > 0 ? 'edited' : b.review,
        editedFields: [...new Set([...(b.editedFields ?? []), ...editedFields])],
      })
      setEditingId(null)
      notify.success(editedFields.length > 0 ? '已保存修改，确认后进入记忆' : '内容没有变化')
    } catch {
      notify.error('保存失败，请重试')
    } finally {
      setEditBusy(false)
    }
  }

  const splitBlock = async (b: EventBlock) => {
    if (!splitAt || editBusy) return
    const at = new Date(`${b.dateKey}T${splitAt}:00`)
    const start = new Date(b.startAt).getTime()
    const end = new Date(b.endAt).getTime()
    if (at.getTime() <= start + 60_000 || at.getTime() >= end - 60_000) {
      notify.info('拆分点需要落在事件块内部，且两侧各留至少 1 分钟')
      return
    }
    setEditBusy(true)
    try {
      await memoryState().splitBlock(b.id, at.toISOString())
      setEditingId(null)
      notify.success('已拆分为两个事件块')
    } catch {
      notify.error('拆分失败，请重试')
    } finally {
      setEditBusy(false)
    }
  }

  const approveBlock = async (b: EventBlock) => {
    if (approvingId) return
    setApprovingId(b.id)
    try {
      await memoryState().approveBlock(b.id)
      notify.success('已确认该事件块')
    } catch {
      notify.error('确认失败，请重试')
    } finally {
      setApprovingId(null)
    }
  }

  const approveEpisode = async (group: DayEpisodeGroup) => {
    if (busyEpisode) return
    const pending = group.blocks.filter((b) => matchStatus(b.review, 'pending'))
    if (pending.length === 0) return
    setBusyEpisode(group.key)
    try {
      let approved = 0
      for (const block of pending) {
        await memoryState().approveBlock(block.id)
        approved += 1
      }
      notify.success(`已确认这个工作段的 ${approved} 块记忆`)
    } catch {
      notify.error('部分记忆未能确认，请重试')
    } finally {
      setBusyEpisode(null)
    }
  }

  const confirmReject = async () => {
    if (!rejectTarget) return
    const target = rejectTarget
    setRejectTarget(null)
    try {
      await memoryState().rejectBlock(target.id)
      notify.success('已否决，不再计入记忆')
    } catch {
      notify.error('否决失败，请重试')
    }
  }

  const toggleSelect = (id: string) => {
    setSelected((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]))
  }

  const mergeSelected = async () => {
    if (selected.length < 2 || mergeBusy) return
    if (!selectedSameDay) {
      notify.info('只能合并同一天的事件块')
      return
    }
    setMergeBusy(true)
    try {
      const merged = await memoryState().mergeBlocks(selected)
      setSelected([])
      setMergeMode(false)
      notify.success(merged ? `已合并 ${selected.length} 个事件块` : '合并未生效，请重试')
    } catch {
      notify.error('合并失败，请重试')
    } finally {
      setMergeBusy(false)
    }
  }

  /* ---------------- 日级动作 ---------------- */

  const confirmDay = async (day: string) => {
    setBusyDay(day)
    try {
      await confirmDayWithReport(day, 'user')
      notify.success(`${autoDayLabel(day)}记忆已确认，日报已更新`)
    } catch {
      notify.error('确认失败，请稍后重试')
    } finally {
      setBusyDay(null)
    }
  }

  const unconfirmDay = async (day: string) => {
    try {
      await memoryState().unconfirmDay(day)
      notify.success('已撤销确认，当天记忆回到待确认')
    } catch {
      notify.error('只有最近 7 天的记忆可以撤销确认')
    }
  }

  const finalizeDay = async (day: string) => {
    setBusyDay(day)
    try {
      // 定稿前自动整理一次（aiMergeAuto 默认开；已有结果就不重跑，免得白花预算）
      if (settings.aiMergeAuto && !days[day]?.aiMerge) {
        await memoryState().runAiMerge(day)
      }
      const result = await finalizeDayReport(day, { confirm: true })
      if (!result.reportId) {
        notify.error('定稿失败：当天还没有可用记忆')
        return
      }
      notify.success(result.aiOk ? '日报已定稿（AI 评语）' : '日报已定稿（本地评语）')
    } catch {
      notify.error('定稿失败，请稍后重试')
    } finally {
      setBusyDay(null)
    }
  }

  const regenerateDay = async (day: string) => {
    setBusyDay(day)
    try {
      await memoryState().regenerateDay(day)
      notify.success('已重新整理当日记忆')
    } catch {
      notify.error('重新整理失败，请稍后重试')
    } finally {
      setBusyDay(null)
    }
  }

  const runAiForDay = async (day: string) => {
    setAiBusyDay(day)
    try {
      const result = await memoryState().runAiMerge(day)
      if (result) setAiPreviewDay(day)
    } finally {
      setAiBusyDay(null)
    }
  }

  /* ---------------- 渲染 ---------------- */

  /* 块行渲染：分组头之外仍是原来的块行，编辑 / 合并多选 / 拆分 / 否决 / 确认行为不变 */
  const renderBlockRow = (b: EventBlock) => {
    const checked = selected.includes(b.id)
    const editing = editingId === b.id
    const approving = approvingId !== null
    const signature = JSON.stringify([
      checked,
      mergeMode,
      approving,
      editing,
      editing ? [draft.title, draft.summary, draft.category, draft.tags, splitAt, editBusy] : null,
    ])
    const cached = blockRowCache.get(b)
    if (cached?.signature === signature) return cached.element
    const element = (
      <article
        key={b.id}
        id={`memory-block-${b.id}`}
        className="group relative flex scroll-mt-32"
      >
        <div className="w-[96px] shrink-0 pb-5 pr-4 pt-5 text-right">
          <div className="whitespace-nowrap font-mono text-xs font-medium leading-5 text-ink-700 tnum">
            {fmtClock(b.startAt)}–{fmtClock(b.endAt)}
          </div>
          <div className="mt-1 text-xs text-ink-400 tnum">{fmtDuration(blockMinutes(b.startAt, b.endAt))}</div>
        </div>

        <div className={cn(
          'relative min-w-0 flex-1 border-b border-line px-4 py-4 transition-colors duration-150 last:border-b-0 group-hover:bg-subtle/60 sm:px-5',
          checked && 'bg-brand-50/70',
        )}>
          <span aria-hidden className="absolute bottom-0 left-0 top-0 w-px bg-line" />
          <span
            aria-hidden
            className={cn(
              'absolute -left-[4px] top-[25px] size-[9px] rounded-full border-2 border-surface ring-1 ring-line',
              b.review === 'approved' ? 'bg-ok' : b.review === 'rejected' ? 'bg-red' : 'bg-amber',
            )}
          />
          <div className="flex items-start gap-3">
            {mergeMode && (
              <button
                type="button"
                aria-label={`选择事件块：${b.title || '未命名事件'}`}
                aria-pressed={checked}
                onClick={() => toggleSelect(b.id)}
                className={cn(
                  'mt-0.5 grid size-5 shrink-0 place-items-center rounded-xs border transition-colors duration-150',
                  checked ? 'border-brand-500 bg-brand-500 text-white' : 'border-line-strong bg-surface text-transparent hover:border-brand-300',
                )}
              >
                <Check size={13} strokeWidth={3} />
              </button>
            )}

            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <h4 className={cn('text-lg font-medium leading-6 tracking-[-0.01em] text-ink-900', b.review === 'rejected' && 'text-ink-400 line-through')}>
                  {b.title || '未命名事件'}
                </h4>
                {b.review !== 'unreviewed' && <ReviewBadge review={b.review} />}
              </div>
              {b.summary && <p className="mt-1.5 line-clamp-2 max-w-[760px] text-body leading-5 text-ink-500">{b.summary}</p>}
              <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5">
                <CategoryChip category={b.category} />
                <TagChips tags={b.tags.slice(0, 2)} />
                {b.tags.length > 2 && <span className="text-xs text-ink-400">+{b.tags.length - 2}</span>}
                {b.outputs.length > 0 && <span className="truncate text-xs text-ink-400">产出：{b.outputs.map((output) => output.name).join('、')}</span>}
                <span className="ml-auto inline-flex items-center gap-2">
                  <SourceFlag source={b.source} />
                  {b.confidence < 0.6 && <span className="text-xs text-amber">低置信</span>}
                </span>
              </div>
              {b.review === 'rejected' && <p className="mt-2 text-xs text-red">已否决，不参与日报、检索与画像</p>}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {(b.review === 'unreviewed' || b.review === 'edited') && (
                <MemoryButton size="sm" variant="secondary" className="min-w-[68px]" disabled={approvingId !== null} onClick={() => void approveBlock(b)}>
                  {approvingId === b.id ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}
                  {approvingId === b.id ? '确认中' : '确认'}
                </MemoryButton>
              )}
              <div className="flex items-center gap-0.5 transition-opacity duration-150 lg:opacity-0 lg:group-focus-within:opacity-100 lg:group-hover:opacity-100">
                <MemoryButton size="sm" variant="ghost" className="size-8 px-0" onClick={() => startEdit(b)} title="编辑" aria-label={`编辑：${b.title || '未命名事件'}`}>
                  <PencilLine size={14} />
                </MemoryButton>
                {b.review !== 'rejected' && (
                  <MemoryButton size="sm" variant="ghost" className="size-8 px-0 text-ink-400 hover:bg-red-soft hover:text-red" onClick={() => setRejectTarget(b)} title="否决（二次确认）" aria-label={`否决：${b.title || '未命名事件'}`}>
                    <Ban size={14} />
                  </MemoryButton>
                )}
              </div>
            </div>
          </div>

          <MemoryFold open={editingId === b.id}>
                <div className="mt-4 rounded-lg border border-line bg-base p-4">
                  <div className="grid gap-3">
                    <label className="flex flex-col gap-1.5">
                      <span className="text-sm font-medium text-ink-500">标题（≤20 字）</span>
                      <MemoryInput value={draft.title} maxLength={20} onChange={(value) => setDraft({ ...draft, title: value })} aria-label="事件块标题" />
                    </label>
                    <label className="flex flex-col gap-1.5">
                      <span className="text-sm font-medium text-ink-500">摘要（≤80 字）</span>
                      <MemoryTextarea value={draft.summary} maxLength={80} rows={2} onChange={(value) => setDraft({ ...draft, summary: value })} aria-label="事件块摘要" />
                    </label>
                    <div className="flex flex-wrap items-end gap-3">
                      <div className="flex flex-col gap-1.5">
                        <span className="text-sm font-medium text-ink-500">分类</span>
                        <CategorySelect value={draft.category} onChange={(value) => setDraft({ ...draft, category: value === 'all' ? draft.category : value })} />
                      </div>
                      <label className="flex min-w-[220px] flex-1 flex-col gap-1.5">
                        <span className="text-sm font-medium text-ink-500">项目标签（逗号分隔，≤4）</span>
                        <MemoryInput value={draft.tags} onChange={(value) => setDraft({ ...draft, tags: value })} aria-label="事件块项目标签" />
                      </label>
                    </div>
                    <div className="flex flex-wrap items-end gap-3 rounded-md border border-line bg-surface p-3">
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-ink-700">拆分事件块</div>
                        <p className="mt-1 text-xs leading-5 text-ink-400">在 {fmtClock(b.startAt)}–{fmtClock(b.endAt)} 内选择时间点，两侧分别确认</p>
                      </div>
                      <input type="time" step={60} value={splitAt} onChange={(event) => setSplitAt(event.target.value)} aria-label="拆分时间点" className="h-9 w-[112px] rounded-md border border-line bg-surface px-2 text-body text-ink-900 outline-none transition-colors focus:border-brand-400 tnum" />
                      <MemoryButton size="sm" disabled={editBusy} onClick={() => void splitBlock(b)}>
                        {editBusy ? <Loader2 size={13} className="animate-spin" /> : <Scissors size={13} />}在此拆分
                      </MemoryButton>
                    </div>
                    <div className="flex items-center justify-end gap-2">
                      <MemoryButton size="sm" variant="ghost" disabled={editBusy} onClick={() => setEditingId(null)}>取消</MemoryButton>
                      <MemoryButton size="sm" variant="primary" disabled={editBusy} onClick={() => void saveEdit(b)} className="min-w-[88px]">
                        {editBusy && <Loader2 size={13} className="animate-spin" />}{editBusy ? '保存中…' : '保存修改'}
                      </MemoryButton>
                    </div>
                  </div>
                </div>
          </MemoryFold>
        </div>
      </article>
    )
    blockRowCache.set(b, { signature, element })
    return element
  }

  if (!settings.enabled && Object.keys(blocks).length === 0) {
    return (
      <MemoryEmptyState
        title="自动记录还没开启"
        description="开启后，鱼记会在本机把一天整理成可确认的记忆时间线，数据不上云。"
        action={<MemoryButton variant="primary" onClick={() => navigate('/settings#capture')}>去开启自动记录</MemoryButton>}
      />
    )
  }

  if (syncing && groups.length === 0) return <MemorySkeleton />

  if (Object.keys(blocks).length === 0) {
    return (
      <MemoryEmptyState
        title="今天还没有记忆"
        description="保持自动记录开启，设备上的活动会被整理成事件块并出现在这里。"
        action={
          <>
            <MemoryButton variant="primary" disabled={syncing} onClick={() => void memoryState().syncNow().catch(() => undefined)}>
              {syncing && <Loader2 size={14} className="animate-spin" />}
              {syncing ? '正在同步' : '立即同步'}
            </MemoryButton>
            <MemoryButton onClick={() => navigate('/settings#capture')}>采集设置</MemoryButton>
          </>
        }
      />
    )
  }

  return (
    <div className="pl-2 sm:pl-3">
      <header className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="mb-1 text-xs font-medium tracking-[0.12em] text-brand-500">MEMORY TIMELINE</p>
          <h2 className="text-4xl font-semibold leading-8 tracking-[-0.025em] text-ink-900">记忆时间线</h2>
          <p className="mt-2 text-body text-ink-500">按天回看活动，展开工作段即可下钻到每个事件。</p>
        </div>
        <span className="text-sm text-ink-400 tnum" aria-live="polite">
          {matchedBlocks === totalBlocks ? `共 ${totalBlocks} 块记忆` : `命中 ${matchedBlocks} / ${totalBlocks} 块`}
        </span>
      </header>

      <div className="sticky top-3 z-20 mb-7 rounded-lg border border-line bg-surface p-2.5 shadow-card">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative min-w-[200px] flex-1 xl:max-w-[340px]">
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-400" />
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Escape' && query) {
                  event.stopPropagation()
                  setQuery('')
                }
              }}
              placeholder="搜索事件、标签或产出"
              aria-label="搜索事件块，快捷键斜杠"
              className="h-9 w-full rounded-md border border-transparent bg-subtle pl-9 pr-9 text-body text-ink-900 outline-none transition-[border-color,background-color,box-shadow] duration-150 placeholder:text-ink-400 hover:border-line focus:border-brand-400 focus:bg-surface focus:ring-2 focus:ring-brand-100"
            />
            {query ? (
              <button type="button" onClick={() => setQuery('')} aria-label="清空搜索" className="absolute right-2.5 top-1/2 -translate-y-1/2 text-ink-400 hover:text-ink-900"><X size={14} /></button>
            ) : (
              <kbd className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 rounded-xs border border-line bg-surface px-1.5 font-sans text-xs leading-4 text-ink-400">/</kbd>
            )}
          </div>
          <SegmentedControl size="sm" options={STATUS_OPTIONS} value={status} onChange={(value) => setStatus(value)} aria-label="按确认状态筛选" />
          <MemoryButton size="sm" variant={filtersOpen || advancedFilterCount > 0 ? 'secondary' : 'ghost'} onClick={() => setFiltersOpen(!filtersOpen)} aria-expanded={filtersOpen}>
            <SlidersHorizontal size={14} />筛选{advancedFilterCount > 0 ? ` ${advancedFilterCount}` : ''}
          </MemoryButton>
          <MemoryButton size="sm" variant={mergeMode ? 'primary' : 'secondary'} className="ml-auto" aria-pressed={mergeMode} onClick={() => { setMergeMode(!mergeMode); setSelected([]) }}>
            <GitMerge size={14} />{mergeMode ? '退出合并' : '合并事件'}
          </MemoryButton>
        </div>

        <MemoryFold open={!!(filtersOpen || projectFilter)}>
              <div className="mt-2.5 flex flex-wrap items-center gap-2 border-t border-line pt-2.5">
                <CategorySelect value={category} onChange={setCategory} />
                <TagSelect value={tag} onChange={setTag} options={allTags} />
                {projectFilter && (
                  <span className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-brand-200 bg-brand-50 px-2.5 text-sm text-brand-700">
                    <FolderGit2 size={13} />
                    <span className="max-w-[180px] truncate" title={projectFilter.name}>{projectFilter.name}</span>
                    <button type="button" onClick={() => onClearProjectFilter?.()} className="text-brand-600 transition-colors hover:text-ink-900" title="清空项目线筛选" aria-label="清空项目线筛选"><X size={12} /></button>
                  </span>
                )}
                {(query || status !== 'all' || advancedFilterCount > 0) && <MemoryButton size="sm" variant="ghost" onClick={clearFilters}>清空全部</MemoryButton>}
              </div>
        </MemoryFold>
      </div>

      {visible.length === 0 ? (
        <MemoryEmptyState
          icon={Search}
          title="没有匹配的记忆块"
          description="换个关键词、分类或项目试试，或清空当前筛选。"
          action={<MemoryButton onClick={clearFilters}>清空筛选</MemoryButton>}
        />
      ) : (
        <div className="flex flex-col gap-8">
          {mountedDays.map((g) => {
            const review = days[g.day]?.review
            const confirmed = review === 'confirmed' || review === 'auto_confirmed'
            const isToday = g.day === todayKey()
            const aiResult: AiMergeDayResult | undefined = g.aiResult
            const aiStale = g.aiStale
            const dayFolded = collapsedDays.has(g.day)
            return (
              <section
                key={g.day}
                id={`memory-day-${g.day}`}
                className={cn(
                  'grid scroll-mt-32 gap-4 rounded-xl border border-transparent transition-colors duration-300 xl:gap-6',
                  dayFolded ? 'xl:grid-cols-1' : 'xl:grid-cols-[160px_minmax(0,1fr)]',
                  highlightDay === g.day && 'border-brand-200 bg-brand-50/60 p-3',
                )}
              >
                <header className={cn(
                  'relative rounded-xl border border-line bg-surface p-4 shadow-card',
                  !dayFolded && 'xl:sticky xl:top-[136px] xl:self-start xl:border-0 xl:bg-transparent xl:p-0 xl:shadow-none',
                )}>
                  <div className={cn('flex items-start gap-3', dayFolded ? 'flex-wrap items-center' : 'xl:block')}>
                    <button
                      type="button"
                      onClick={() => toggleDay(g.day)}
                      aria-expanded={!dayFolded}
                      className={cn(
                        'group/day flex min-w-0 flex-1 items-center gap-3 rounded-md text-left',
                        !dayFolded && 'xl:w-full xl:items-start',
                      )}
                      title={dayFolded ? '展开当日记忆' : '折叠当日记忆'}
                    >
                      <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-brand-50 text-brand-600 xl:hidden">
                        <Layers2 size={18} />
                      </span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <h3 className="text-2xl font-semibold leading-7 tracking-[-0.025em] text-ink-900">{autoDayLabel(g.day)}</h3>
                          {isToday && <span className="rounded-xs bg-brand-50 px-1.5 py-0.5 text-xs font-medium text-brand-600">今天</span>}
                        </div>
                        <p className="mt-1.5 text-xs leading-5 text-ink-400 tnum">{g.blocks.length} 块 · {fmtDuration(g.minutes)}</p>
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {review && <DayReviewBadge review={review} />}
                          {g.pending > 0 && <span className="text-xs text-amber">{g.pending} 块待确认</span>}
                        </div>
                      </div>
                      <ChevronRight size={15} className={cn('shrink-0 text-ink-400 transition-transform duration-200', dayFolded ? 'ml-auto' : 'ml-auto xl:absolute xl:right-1 xl:top-1', !dayFolded && 'rotate-90')} />
                    </button>
                    <div className={cn('flex shrink-0 items-center gap-1', dayFolded ? 'ml-auto' : 'xl:mt-4 xl:flex xl:w-full')}>
                      {!confirmed ? (
                        <MemoryButton size="sm" variant="primary" className={cn('min-w-[88px]', !dayFolded && 'xl:flex-1')} disabled={busyDay === g.day} onClick={() => void confirmDay(g.day)} title="确认当天全部记忆并更新日报">
                          {busyDay === g.day ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} />}确认本日
                        </MemoryButton>
                      ) : (
                        <MemoryButton size="sm" variant="secondary" className={cn('min-w-[88px]', !dayFolded && 'xl:flex-1')} disabled={busyDay === g.day} onClick={() => void finalizeDay(g.day)} title="生成评语并定稿日报">
                          {busyDay === g.day ? <Loader2 size={13} className="animate-spin" /> : <FileCheck2 size={13} />}{busyDay === g.day ? '定稿中…' : '定稿日报'}
                        </MemoryButton>
                      )}
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <MemoryButton size="sm" variant="ghost" className="size-8 px-0" aria-label={`${autoDayLabel(g.day)}更多操作`} title="更多操作"><MoreHorizontal size={16} /></MemoryButton>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-48 rounded-md border-line bg-surface p-1 shadow-pop">
                          <DropdownMenuItem disabled={aiBusyDay === g.day || busyDay === g.day} onSelect={() => void runAiForDay(g.day)}>
                            {aiBusyDay === g.day ? <Loader2 className="animate-spin" /> : <Sparkles />}{aiResult ? '重新进行 AI 整理' : 'AI 智能整理'}
                          </DropdownMenuItem>
                          {aiResult && <DropdownMenuItem onSelect={() => setAiPreviewDay(g.day)}><Sparkles />查看整理结果{aiStale ? '（已过期）' : ''}</DropdownMenuItem>}
                          {!confirmed && <DropdownMenuItem disabled={busyDay === g.day} onSelect={() => void finalizeDay(g.day)}><FileCheck2 />确认并定稿日报</DropdownMenuItem>}
                          <DropdownMenuItem disabled={busyDay === g.day} onSelect={() => void regenerateDay(g.day)}><RotateCcw />重新整理当日记忆</DropdownMenuItem>
                          {confirmed && <DropdownMenuItem onSelect={() => void unconfirmDay(g.day)}><X />撤销本日确认</DropdownMenuItem>}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                  <div className="mt-4 xl:mt-5">
                    <DistributionBar items={g.distribution} className="h-1.5" />
                    <p className="mt-2 text-xs text-ink-400">{g.distribution.length} 类活动投入</p>
                  </div>
                  {aiResult?.analysis.overview && (
                    <button type="button" onClick={() => setAiPreviewDay(g.day)} className="mt-4 flex w-full items-start gap-2 rounded-md bg-ai-50 px-3 py-2.5 text-left text-xs leading-5 text-ink-500 transition-colors hover:bg-ai-100">
                      <Sparkles size={13} className="mt-0.5 shrink-0 text-ai-500" />
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{aiResult.analysis.overview}</span>
                    </button>
                  )}
                </header>

                <MemoryFold
                  open={!dayFolded}
                  measured
                  persist
                  className="overflow-hidden rounded-xl border border-line bg-surface shadow-card"
                >
                {g.episodeGroups === null ? (
                  /* 兜底：工作段派生不可用 → 保持平铺列表 */
                  <div className="px-3 pb-2 pt-2 sm:px-4">{g.blocks.map(renderBlockRow)}</div>
                ) : (
                  <div className="flex flex-col px-3 pb-2 pt-2 sm:px-4">
                    {g.episodeGroups.map((group) => {
                      const ep = group.episode
                      const folded = ep ? collapsedEpisodes.has(ep.id) : false
                      return (
                        <div key={group.key} className="border-b border-line last:border-0">
                          {ep ? (
                            <div className="mt-1 rounded-md bg-subtle transition-colors duration-150 hover:bg-brand-50">
                              <div className="flex items-start gap-1 px-2 py-1.5">
                                <button
                                  type="button"
                                  aria-expanded={!folded}
                                  onClick={() => toggleEpisode(ep.id)}
                                  title={folded ? '展开该工作段' : '折叠该工作段'}
                                  className="flex min-w-0 flex-1 items-start gap-2 rounded-md px-1.5 py-1 text-left"
                                >
                                  <ChevronRight
                                    size={14}
                                    className={cn(
                                      'mt-0.5 shrink-0 text-ink-400 transition-transform duration-150',
                                      !folded && 'rotate-90',
                                    )}
                                  />
                                  <span className="min-w-0 flex-1">
                                    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                      <span className="tnum whitespace-nowrap text-sm font-medium text-ink-700">
                                        {episodeTimeLine(ep)}
                                      </span>
                                      <CategoryChip category={ep.category} />
                                      {group.aiSegment && (
                                        <span title="由 AI 整理判定" className="shrink-0 text-ai-500">
                                          <Sparkles size={12} />
                                        </span>
                                      )}
                                      <span className="tnum ml-auto shrink-0 text-xs text-ink-400">
                                        {group.minutes}min · {group.blocks.length} 块
                                      </span>
                                    </span>
                                    <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
                                      <span className="min-w-0 break-words text-sm font-medium leading-5 text-ink-900">
                                        {ep.title}
                                      </span>
                                      {group.relationLabels?.map((label) => (
                                        <span
                                          key={`${ep.id}-${label}`}
                                          className="inline-flex shrink-0 items-center rounded-full bg-surface px-1.5 py-0.5 text-xs font-medium text-ink-400"
                                        >
                                          {label}
                                        </span>
                                      ))}
                                    </span>
                                  </span>
                                </button>
                                {group.pending > 0 && (
                                  <MemoryButton
                                    size="sm"
                                    variant="ghost"
                                    className="mt-0.5 shrink-0 text-brand-600 hover:bg-brand-50 hover:text-brand-700"
                                    disabled={busyEpisode !== null}
                                    onClick={() => void approveEpisode(group)}
                                    title="确认这个工作段的全部待审块"
                                  >
                                    {busyEpisode === group.key ? <Loader2 size={12} className="animate-spin" /> : <CheckCheck size={12} />}
                                    {busyEpisode === group.key ? '确认中' : `全收 ${group.pending}`}
                                  </MemoryButton>
                                )}
                              </div>
                            </div>
                          ) : (
                            <div className="px-5 pt-4 text-xs text-ink-400">未归入工作段的 {group.blocks.length} 块</div>
                          )}
                          <MemoryFold open={!folded}>
                            {group.blocks.map(renderBlockRow)}
                          </MemoryFold>
                        </div>
                      )
                    })}
                  </div>
                )}
                </MemoryFold>
              </section>
            )
          })}
        </div>
      )}

      {/* 合并浮条：固定在选择上下文附近，不让用户滚回顶部找操作。 */}
      <AnimatePresence>
        {mergeMode && selected.length > 0 && (
          <div className="pointer-events-none fixed inset-x-0 bottom-5 z-40 flex justify-center px-5">
            <motion.div
              initial={{ opacity: 0, y: 12, scale: 0.98 }}
              animate={{ opacity: 1, y: 0, scale: 1 }}
              exit={{ opacity: 0, y: 8, scale: 0.98 }}
              transition={{ duration: reduceMotion ? 0 : 0.2, ease: MOTION_EASE }}
              className="pointer-events-auto flex w-full max-w-[680px] flex-wrap items-center gap-3 rounded-xl border border-line bg-surface px-4 py-3 shadow-pop"
              role="region"
              aria-label="合并事件块"
            >
              <span className="flex h-8 w-8 items-center justify-center rounded-md bg-brand-50 text-brand-600"><GitMerge size={15} /></span>
              <span className="text-md font-medium text-ink-900">已选 {selected.length} 个事件块</span>
              <span className="hidden text-sm text-ink-400 sm:inline">{selectedSameDay ? '原块会保留在历史版本中' : '只能合并同一天的事件块'}</span>
              <div className="ml-auto flex items-center gap-2">
                <MemoryButton size="sm" variant="ghost" disabled={mergeBusy} onClick={() => setSelected([])}>清空</MemoryButton>
                <MemoryButton size="sm" variant="primary" disabled={mergeBusy || !selectedSameDay || selected.length < 2} onClick={() => void mergeSelected()} className="min-w-[88px]">
                  {mergeBusy && <Loader2 size={13} className="animate-spin" />}
                  {mergeBusy ? '合并中…' : `合并 ${selected.length >= 2 ? `${selected.length} 块` : ''}`}
                </MemoryButton>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      <AiMergePreview dateKey={aiPreviewDay} onClose={() => setAiPreviewDay(null)} />

      <ConfirmDialog
        open={!!rejectTarget}
        title="否决这个事件块？"
        description={`「${rejectTarget?.title ?? ''}」将不再计入日报、检索与画像，已生成的日报不会被改写。`}
        confirmLabel="否决"
        danger
        onConfirm={() => void confirmReject()}
        onCancel={() => setRejectTarget(null)}
      />
    </div>
  )
}
