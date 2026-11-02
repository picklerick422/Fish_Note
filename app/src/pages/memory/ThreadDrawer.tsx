/**
 * 项目线详情弹窗（M4 详情）。
 *
 * 交互形态与 ⌘K 命令面板同构（居中卡片 + 遮罩 + ESC 关闭），宽度可容纳
 * 「左内容（证据时间线 / 本周总结）+ 右编辑（状态 / 别名 / 合并 / 备注）」两栏。
 *
 * 只做「人工编辑 + 联动」：改名 / 别名 / 状态 / 备注 / 证据剔除 / 合并与撤销 / 置顶 / 隐藏，
 * 外加「让 AI 总结这一段」→ 复制 / 存为便签 / 存为周报 / 跳时间线筛选。
 *
 * 数据口径：
 * - 项目线本身是派生数据（每次重算画像会重建），所以人工编辑一律写 `profile.threadOverrides`；
 * - 文本（名字 / 备注）本地 draft + 300ms debounce 落库，其余切换即时落库；
 * - 展示用的项目线 = `applyThreadOverrides(...)` 的结果，关闭弹窗没有「保存」动作；
 * - 剔除证据只影响画像/总结（override.excludedBlockIds），不动时间线里的块。
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { motion } from 'framer-motion'
import {
  ArrowUpRight,
  ClipboardCopy,
  EyeOff,
  FilePlus2,
  FileText,
  Link2,
  Loader2,
  Pin,
  Sparkles,
  Undo2,
  X,
} from 'lucide-react'
import { hhmm } from '@/ai/memoryPrompts'
import { requestProjectSummary, type ProjectSummaryDraft } from '@/lib/memory/ai'
import { applyThreadOverrides } from '@/lib/memory/threads'
import { buildLocalProjectSummary, formatProjectSummary, summaryPlainText } from '@/lib/memory/threadSummary'
import { MOTION_EASE } from '@/lib/motion'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { useFocusTrap } from '@/hooks/useFocusTrap'
import { useNotesStore } from '@/store/useNotesStore'
import { useReportsStore } from '@/store/useReportsStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import type { EventBlock, ProjectThread, ThreadOverride } from '@/types/memory'
import { blockMinutes, fmtDuration, MemoryButton } from './shared'
import { categoryColor, useMemory } from './store'

const STATUS_OPTIONS: Array<{ value: ProjectThread['status']; label: string }> = [
  { value: 'active', label: '进行中' },
  { value: 'paused', label: '暂停' },
  { value: 'done', label: '已完成' },
]

const STATUS_BADGE: Record<ProjectThread['status'], string> = {
  active: 'bg-ok-soft text-ok',
  paused: 'bg-amber-soft text-amber',
  done: 'bg-subtle text-ink-500',
}

/** 右栏小节的统一标题 */
function FieldLabel({ children, hint }: { children: React.ReactNode; hint?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-2">
      <span className="text-sm font-medium text-ink-500">{children}</span>
      {hint && <span className="text-sm text-ink-300">{hint}</span>}
    </div>
  )
}

/** 证据时间线的一行 */
function EvidenceRow({
  block,
  onOpen,
  onExclude,
}: {
  block: EventBlock
  onOpen: () => void
  onExclude: () => void
}) {
  return (
    <div className="group relative flex items-start gap-3 rounded-md px-3 py-2.5 transition-colors hover:bg-subtle/80">
      <span className="tnum mt-0.5 w-[86px] shrink-0 text-sm leading-[18px] text-ink-400">
        {block.dateKey.slice(5).replace('-', '/')} {hhmm(block.startAt)}
      </span>
      <span
        className="mt-[7px] h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ background: categoryColor(block.category) }}
        aria-hidden
      />
      <button type="button" onClick={onOpen} className="min-w-0 flex-1 text-left" title="在时间线中查看">
        <span className="flex items-center gap-1 text-body font-medium leading-[18px] text-ink-900">
          <span className="truncate">{block.title}</span>
          <ArrowUpRight size={12} className="shrink-0 text-ink-300 opacity-0 transition-opacity group-hover:opacity-100" />
        </span>
        <span className="mt-0.5 block truncate text-sm text-ink-400">{block.summary || '（无摘要）'}</span>
      </button>
      <span className="tnum mt-0.5 shrink-0 text-sm text-ink-300">
        {fmtDuration(blockMinutes(block.startAt, block.endAt))}
      </span>
      <button
        type="button"
        onClick={onExclude}
        className="mt-0.5 shrink-0 text-ink-300 opacity-0 transition-all hover:text-red group-hover:opacity-100"
        title="从这条项目线剔除（只影响画像与总结）"
      >
        <X size={13} />
      </button>
    </div>
  )
}

interface ThreadDrawerProps {
  threadId: string
  onClose: () => void
  /** 打开证据块（时间线定位 + 高亮） */
  onOpenBlock: (blockId: string) => void
  /** 用这条项目线筛选时间线 */
  onFilterTimeline: (threadId: string) => void
}

export default function ThreadDrawer({ threadId, onClose, onOpenBlock, onFilterTimeline }: ThreadDrawerProps) {
  const profile = useMemory((s) => s.profile)
  const blocks = useMemory((s) => s.blocks)
  const ai = useSettingsStore((s) => s.ai)
  const patchThreadOverride = useMemory((s) => s.patchThreadOverride)
  const mergeThreads = useMemory((s) => s.mergeThreads)
  const unmergeThreads = useMemory((s) => s.unmergeThreads)
  const addNote = useNotesStore((s) => s.addNote)
  const addReport = useReportsStore((s) => s.addReport)

  const bundle = useMemo(
    () => (profile ? applyThreadOverrides(profile.threads, profile.threadOverrides, blocks) : null),
    [profile, blocks],
  )
  const thread = useMemo(() => {
    if (!bundle) return null
    return bundle.visible.find((t) => t.id === threadId) ?? bundle.hidden.find((t) => t.id === threadId) ?? null
  }, [bundle, threadId])
  const override: ThreadOverride = profile?.threadOverrides?.[threadId] ?? {}
  const pinned = !!override.pinned

  const [nameDraft, setNameDraft] = useState(thread?.name ?? '')
  const [noteDraft, setNoteDraft] = useState(override.note ?? '')
  const [aliasDraft, setAliasDraft] = useState('')
  const [summary, setSummary] = useState<ProjectSummaryDraft | null>(null)
  const [summarizing, setSummarizing] = useState(false)
  const noteTimer = useRef<number | null>(null)
  const dialogRef = useFocusTrap<HTMLDivElement>(true)

  // 换线程时重置编辑态（依赖只挂 id：不然重算后覆盖用户正在输入的内容）
  useEffect(() => {
    setNameDraft(thread?.name ?? '')
    setNoteDraft(override.note ?? '')
    setAliasDraft('')
    setSummary(null)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threadId])

  useEffect(() => () => {
    if (noteTimer.current) window.clearTimeout(noteTimer.current)
  }, [])

  // 弹窗打开时锁定背景滚动；关闭后恢复，避免遮罩下的时间线继续移动。
  useEffect(() => {
    const previous = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => { document.body.style.overflow = previous }
  }, [])

  // ESC 关闭（与命令面板一致）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const evidence = useMemo(() => {
    if (!thread) return [] as EventBlock[]
    return thread.evidenceBlockIds
      .map((id) => blocks[id])
      .filter((b): b is EventBlock => !!b)
      .sort((a, b) => b.startAt.localeCompare(a.startAt))
  }, [thread, blocks])

  /** 按天分组，时间线更像「进展」而不是流水账 */
  const evidenceGroups = useMemo(() => {
    const groups = new Map<string, EventBlock[]>()
    for (const b of evidence) {
      const list = groups.get(b.dateKey) ?? []
      list.push(b)
      groups.set(b.dateKey, list)
    }
    return [...groups.entries()]
  }, [evidence])

  const mergedSources = useMemo(() => {
    const map = new Map<string, ProjectThread>()
    for (const t of bundle?.mergedAway ?? []) map.set(t.id, t)
    return (override.mergedFrom ?? []).map((id) => map.get(id)).filter((t): t is ProjectThread => !!t)
  }, [bundle, override.mergedFrom])

  const mergeCandidates = useMemo(
    () => (bundle?.visible ?? []).filter((t) => t.id !== threadId),
    [bundle, threadId],
  )

  const saveOverride = (patch: Partial<ThreadOverride> | null) => {
    void patchThreadOverride(threadId, patch)
  }

  const commitName = () => {
    if (!thread) return
    const next = nameDraft.trim()
    if (next === thread.name) return
    saveOverride({ name: next })
  }

  const commitNote = (value: string) => {
    if (noteTimer.current) window.clearTimeout(noteTimer.current)
    noteTimer.current = window.setTimeout(() => {
      saveOverride({ note: value.trim() ? value : '' })
    }, 300)
  }

  const addAlias = () => {
    if (!thread) return
    const value = aliasDraft.trim()
    if (!value) return
    if (thread.aliases.includes(value)) {
      setAliasDraft('')
      notify.info('这个别名已经存在')
      return
    }
    saveOverride({ aliases: [...thread.aliases, value] })
    setAliasDraft('')
  }

  const removeAlias = (alias: string) => {
    if (!thread) return
    saveOverride({ aliases: thread.aliases.filter((a) => a !== alias) })
  }

  const excludeBlock = (blockId: string) => {
    saveOverride({ excludedBlockIds: [...new Set([...(override.excludedBlockIds ?? []), blockId])] })
    notify.info('已从这条项目线剔除该块（时间线不变）')
  }

  const runSummary = async () => {
    if (!thread) return
    setSummarizing(true)
    try {
      const summaryDraft = await requestProjectSummary(ai, thread, evidence).catch(() => null)
      setSummary(summaryDraft ?? buildLocalProjectSummary(evidence))
      if (!summaryDraft) notify.info('AI 不可用，已用本地模板总结')
    } finally {
      setSummarizing(false)
    }
  }

  const copySummary = async () => {
    if (!summary) return
    try {
      await navigator.clipboard.writeText(summaryPlainText(summary))
      notify.success('已复制总结')
    } catch {
      notify.error('复制失败')
    }
  }

  const saveNote = () => {
    if (!thread || !summary) return
    addNote({
      title: `${thread.name} · 项目总结`,
      contentMarkdown: formatProjectSummary(thread, summary),
      kind: 'memo',
      tags: [thread.name, ...thread.aliases].slice(0, 6),
      aiGenerated: true,
    })
    notify.success('已存为便签')
  }

  const saveReport = () => {
    if (!thread || !summary) return
    addReport({
      type: 'weekly',
      title: `项目周报 · ${thread.name}`,
      contentMarkdown: formatProjectSummary(thread, summary),
      dateRange: { start: thread.firstSeen, end: thread.lastSeen },
      sources: [],
    })
    notify.success('已生成关联周报，可在报告中心查看')
  }

  if (!thread) return null

  const statusLabel = STATUS_OPTIONS.find((s) => s.value === thread.status)?.label ?? thread.status

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: 0.18 }}
      className="fixed inset-0 z-[80] flex items-start justify-center px-4 pt-[6vh]"
      style={{ background: 'var(--overlay)' }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose()
      }}
    >
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={`项目线详情：${thread.name}`}
        initial={{ opacity: 0, scale: 0.98, y: 8 }}
        animate={{ opacity: 1, scale: 1, y: 0 }}
        exit={{ opacity: 0, scale: 0.98, y: 6 }}
        transition={{ duration: 0.24, ease: MOTION_EASE }}
        className="flex max-h-[88vh] w-[1120px] max-w-full flex-col overflow-hidden rounded-xl border border-line bg-surface shadow-pop"
      >
        {/* 头部：状态 + 项目名（可改） + 快捷动作 */}
        <header className="flex shrink-0 items-start gap-3 border-b border-line px-6 py-4">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className={cn('h-2 w-2 shrink-0 rounded-full', thread.status === 'paused' ? 'bg-amber' : thread.status === 'done' ? 'bg-ink-300' : 'bg-ok')} />
              <input
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={commitName}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') e.currentTarget.blur()
                }}
                aria-label="项目线名称"
                title="点击可直接修改项目名"
                className="min-w-0 flex-1 truncate rounded-md bg-transparent text-2xl font-semibold leading-8 tracking-[-0.025em] text-ink-900 outline-none transition-colors hover:bg-subtle/60 focus:bg-subtle/60"
              />
              <span className={cn('shrink-0 rounded-full px-2 py-0.5 text-sm font-medium', STATUS_BADGE[thread.status])}>
                {statusLabel}
              </span>
            </div>
            <div className="tnum mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 pl-[16px] text-xs text-ink-400">
              <span>证据 {thread.evidenceBlockIds.length} 块</span>
              <span aria-hidden>·</span>
              <span>
                {thread.firstSeen} — {thread.lastSeen}
              </span>
              <span aria-hidden>·</span>
              <span>{thread.aliases.length} 个别名</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() => onFilterTimeline(thread.id)}
              className="mr-1 flex h-7 items-center gap-1.5 rounded-sm px-2.5 text-sm font-medium text-ink-500 transition-colors hover:bg-subtle hover:text-ink-900"
              title="用这条项目线筛选时间线"
            >
              <Link2 size={13} />
              时间线筛选
            </button>
            <button
              type="button"
              onClick={() => saveOverride({ pinned: !pinned })}
              aria-label={pinned ? '取消置顶' : '置顶项目线'}
              aria-pressed={pinned}
              className={cn(
                'flex h-7 w-7 items-center justify-center rounded-sm transition-colors hover:bg-subtle',
                pinned ? 'text-brand-500' : 'text-ink-400 hover:text-ink-900',
              )}
              title={pinned ? '取消置顶' : '置顶到网格最前'}
            >
              <Pin size={14} />
            </button>
            <button
              type="button"
              onClick={() => {
                saveOverride({ hidden: !override.hidden })
                if (!override.hidden) onClose()
              }}
              aria-label={override.hidden ? '取消隐藏项目线' : '隐藏项目线'}
              className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900"
              title={override.hidden ? '取消隐藏' : '从网格隐藏（可随时恢复）'}
            >
              <EyeOff size={14} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭项目线详情"
              className="flex h-7 w-7 items-center justify-center rounded-sm text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900"
              title="关闭（Esc）"
            >
              <X size={16} />
            </button>
          </div>
        </header>

        {/* 主体：左「进展/总结」右「编辑」 */}
        <div className="grid min-h-0 flex-1 grid-rows-[minmax(0,1fr)] overflow-y-auto md:grid-cols-[minmax(0,1fr)_320px] md:overflow-hidden">
          {/* 左：证据时间线 + 本周总结 */}
          <div className="flex min-h-0 min-w-0 flex-col gap-5 px-6 py-5 md:overflow-y-auto">
            <section className="flex min-h-0 flex-col gap-2">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-body font-semibold text-ink-900">进展</h3>
                <span className="text-sm text-ink-400">{evidence.length} 块 · 按天倒序</span>
              </div>
              {evidence.length === 0 ? (
                <p className="rounded-md border border-dashed border-line px-3 py-6 text-center text-sm text-ink-400">
                  还没有证据块（可能都被剔除了，可在右侧恢复）。
                </p>
              ) : (
                <div className="max-h-[40vh] min-h-0 overflow-y-auto pr-1">
                  {evidenceGroups.map(([day, items]) => (
                    <div key={day} className="mb-1.5 last:mb-0">
                      <div className="sticky top-0 z-[1] mb-0.5 flex items-center gap-2 bg-surface py-1">
                        <span className="tnum text-sm font-medium text-ink-500">{day}</span>
                        <span className="h-px flex-1 bg-line/70" aria-hidden />
                        <span className="tnum text-sm text-ink-300">{items.length} 条</span>
                      </div>
                      {items.map((b) => (
                        <EvidenceRow
                          key={b.id}
                          block={b}
                          onOpen={() => onOpenBlock(b.id)}
                          onExclude={() => excludeBlock(b.id)}
                        />
                      ))}
                    </div>
                  ))}
                </div>
              )}
              {(override.excludedBlockIds?.length ?? 0) > 0 && (
                <div className="flex items-center justify-between rounded-sm bg-subtle px-2.5 py-1.5 text-sm text-ink-500">
                  <span>已剔除 {override.excludedBlockIds?.length} 条</span>
                  <button
                    type="button"
                    onClick={() => saveOverride({ excludedBlockIds: [] })}
                    className="inline-flex items-center gap-1 text-brand-600 transition-colors hover:text-brand-700"
                  >
                    <Undo2 size={11} /> 全部恢复
                  </button>
                </div>
              )}
            </section>

            {/* 本周总结 */}
            <section className="rounded-lg border border-line bg-base p-4">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-baseline gap-2">
                  <h3 className="text-body font-semibold text-ink-900">本周总结</h3>
                  <span className="text-sm text-ink-400">只用这条项目线的证据</span>
                </div>
                <MemoryButton
                  size="sm"
                  variant="primary"
                  onClick={() => void runSummary()}
                  disabled={summarizing || evidence.length === 0}
                >
                  {summarizing ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                  {summarizing ? '总结中…' : '让 AI 总结这一段'}
                </MemoryButton>
              </div>
              {summary ? (
                <div className="mt-3 flex flex-col gap-2.5">
                  <SummaryList title="进展" items={summary.progress} />
                  <SummaryList title="下一步" items={summary.nextActions} />
                  <SummaryList title="待拍板" items={summary.questions} />
                  <div className="flex flex-wrap items-center gap-1.5 border-t border-line/60 pt-2.5">
                    <MemoryButton size="sm" onClick={() => void copySummary()}>
                      <ClipboardCopy size={12} /> 复制
                    </MemoryButton>
                    <MemoryButton size="sm" onClick={saveNote}>
                      <FileText size={12} /> 存为便签
                    </MemoryButton>
                    <MemoryButton size="sm" onClick={saveReport}>
                      <FilePlus2 size={12} /> 存为周报
                    </MemoryButton>
                  </div>
                </div>
              ) : (
                <p className="mt-2 text-sm leading-relaxed text-ink-400">
                  生成一段结构化进展（进展 / 下一步 / 待拍板）；AI 不可用时回退本地模板，只列事实不编造。
                </p>
              )}
            </section>
          </div>

          {/* 右：编辑区 */}
          <div className="flex flex-col gap-5 border-t border-line bg-subtle/40 px-5 py-5 md:overflow-y-auto md:border-l md:border-t-0">
            <section className="flex flex-col gap-1.5">
              <FieldLabel hint="改完失焦生效">状态</FieldLabel>
              <div className="flex gap-0.5 rounded-sm border border-line bg-surface p-0.5">
                {STATUS_OPTIONS.map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    onClick={() => saveOverride({ status: s.value })}
                    className={cn(
                      'h-7 flex-1 rounded-[6px] text-sm font-medium transition-colors',
                      thread.status === s.value ? 'bg-brand-50 text-brand-700' : 'text-ink-500 hover:text-ink-900',
                    )}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </section>

            <section className="flex flex-col gap-1.5">
              <FieldLabel hint="别名也参与筛选">别名</FieldLabel>
              <div className="flex flex-wrap items-center gap-1.5">
                {thread.aliases.map((alias) => (
                  <span
                    key={alias}
                    className="inline-flex h-6 items-center gap-1 rounded-sm bg-subtle px-2 text-sm text-ink-500"
                  >
                    {alias}
                    <button
                      type="button"
                      onClick={() => removeAlias(alias)}
                      className="text-ink-300 transition-colors hover:text-red"
                      title="移除别名"
                    >
                      <X size={10} />
                    </button>
                  </span>
                ))}
                <input
                  value={aliasDraft}
                  onChange={(e) => setAliasDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      addAlias()
                    }
                  }}
                  placeholder="+ 别名"
                  className="h-6 w-[96px] rounded-sm border border-dashed border-line bg-transparent px-2 text-sm text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-400"
                />
                {thread.aliases.length === 0 && (
                  <span className="text-sm text-ink-300">暂无别名，回车添加</span>
                )}
              </div>
            </section>

            <section className="flex flex-col gap-1.5">
              <FieldLabel hint="可撤销">合并同类项目线</FieldLabel>
              <select
                value=""
                onChange={(e) => {
                  if (!e.target.value) return
                  void mergeThreads(thread.id, e.target.value).then(() => notify.success('已合并，可撤销'))
                }}
                className="h-8 w-full rounded-sm border border-line bg-surface px-2 text-sm text-ink-700 outline-none transition-colors focus:border-brand-500"
              >
                <option value="">选择要并入本线的项目线…</option>
                {mergeCandidates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}（{t.evidenceBlockIds.length} 条）
                  </option>
                ))}
              </select>
              {mergedSources.length > 0 && (
                <div className="flex flex-col gap-1">
                  {mergedSources.map((t) => (
                    <div
                      key={t.id}
                      className="flex items-center justify-between gap-2 rounded-sm bg-subtle px-2 py-1 text-sm text-ink-500"
                    >
                      <span className="truncate">已并入：{t.name}</span>
                      <button
                        type="button"
                        onClick={() => void unmergeThreads(t.id, thread.id)}
                        className="inline-flex shrink-0 items-center gap-1 text-brand-600 transition-colors hover:text-brand-700"
                      >
                        <Undo2 size={11} /> 撤销
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="flex min-h-0 flex-col gap-1.5">
              <FieldLabel hint="自动保存">备注</FieldLabel>
              <textarea
                value={noteDraft}
                onChange={(e) => {
                  setNoteDraft(e.target.value)
                  commitNote(e.target.value)
                }}
                rows={4}
                placeholder="这条项目线的上下文、约定、待办…"
                className="w-full resize-y rounded-sm border border-line bg-surface px-2.5 py-2 text-sm leading-relaxed text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-500"
              />
            </section>
          </div>
        </div>

        {/* 底部：即时保存提示 + 关闭 */}
        <footer className="flex h-12 shrink-0 items-center justify-between gap-3 border-t border-line px-5">
          <span className="text-sm text-ink-400">所有修改即时保存，无需确认</span>
          <MemoryButton size="sm" onClick={onClose} aria-label="关闭项目线详情">
            关闭
          </MemoryButton>
        </footer>
      </motion.div>
    </motion.div>
  )
}

function SummaryList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null
  return (
    <div>
      <p className="text-sm font-medium text-ink-500">{title}</p>
      <ul className="mt-1 flex flex-col gap-1">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-1.5 text-sm leading-[18px] text-ink-700">
            <span className="mt-[7px] h-1 w-1 shrink-0 rounded-full bg-brand-300" aria-hidden />
            <span className="min-w-0">{item}</span>
          </li>
        ))}
      </ul>
    </div>
  )
}
