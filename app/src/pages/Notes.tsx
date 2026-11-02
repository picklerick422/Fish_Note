/**
 * 便签页 /notes —— 三栏沉浸式编辑器：
 * 左 笔记本导航（240px）｜中 便签列表（260~560px 可拖，列表/便签墙双视图）｜右 Markdown 编辑器。
 * URL 协议：?new=1 新建 · ?open=<id> 打开 · ?date=yyyy-MM-dd 按日期筛选。
 */
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { INNER_DURATION, innerEnter } from '@/lib/motion'
import { format, isToday, parseISO } from 'date-fns'
import { List, X } from 'lucide-react'
import { useHeaderlessLayout } from '@/components/Layout'
import PageHeading from '@/components/shared/PageHeading'
import { wordCount } from '@/lib/date'
import { cn } from '@/lib/utils'
import { useNoteById, useNotesStore } from '@/store/useNotesStore'
import { notify } from '@/lib/toast'
import type { Note, NoteKind, KnowledgeLevel } from '@/types'
import EditorPane from './notes/EditorPane'
import PlanNoteEditor from './notes/PlanNoteEditor'
import NotebookNav, { type NavCounts } from './notes/NotebookNav'
import NoteListPanel, { type ListView } from './notes/NoteListPanel'
import type { NavSel, SortBy } from './notes/constants'
import ConfirmCardDialog from './knowledge/ConfirmCardDialog'

export default function Notes() {
  const [searchParams, setSearchParams] = useSearchParams()

  const allNotes = useNotesStore((s) => s.notes)
  const notebooks = useNotesStore((s) => s.notebooks)
  const addNote = useNotesStore((s) => s.addNote)

  // 知识卡片（kind='knowledge'）由独立「知识库」页管理，便签页不显示
  const notes = useMemo(() => allNotes.filter((n) => n.kind !== 'knowledge'), [allNotes])

  /* ---------------- 页面状态 ---------------- */
  const [sel, setSel] = useState<NavSel>({ t: 'quick', k: 'all' })
  const [query, setQuery] = useState('')
  const [sortBy, setSortBy] = useState<SortBy>('new')
  const [view, setView] = useState<ListView>('list')
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [focusMode, setFocusMode] = useState(false)
  const [listOpen, setListOpen] = useState(false) // 移动端（<lg）列表抽屉
  const [listWidth, setListWidth] = useState(300)
  const [flashId, setFlashId] = useState<string | undefined>()
  const [dateFilter, setDateFilter] = useState<string | null>(null)
  // 沉淀为知识卡片：待确认的源便签
  const [converting, setConverting] = useState<Note | null>(null)

  const selectedNote = useNoteById(selectedId)

  // 已有知识分类（转卡弹窗 datalist 自动补全）
  const knowledgeCategories = useMemo(() => {
    const set = new Set<string>()
    for (const n of allNotes) {
      if (n.kind === 'knowledge' && n.category?.trim()) set.add(n.category.trim())
    }
    return [...set]
  }, [allNotes])

  /* ---------------- 新建便签 ---------------- */
  const createNote = useCallback(() => {
    const kind = sel.t === 'kind' ? sel.k : 'memo'
    const notebookId = sel.t === 'notebook' ? sel.id : undefined
    const note = addNote({ title: '', contentMarkdown: '', kind, notebookId })
    if (sel.t === 'trash') setSel({ t: 'quick', k: 'all' })
    setSelectedId(note.id)
    setFlashId(note.id)
    setTimeout(() => setFlashId(undefined), 900)
    return note
  }, [sel, addNote])

  /* ---------------- 沉淀为知识卡片（复制生成，原便签保留） ---------------- */
  const handleConvertConfirm = useCallback(
    (title: string, category: string, tags: string[], contentMarkdown: string, level: KnowledgeLevel) => {
      if (!converting) return
      addNote({
        title,
        contentMarkdown,
        kind: 'knowledge',
        category: category || undefined,
        tags,
        source: {
          type: 'note',
          refId: converting.id,
          aiLevel: level,
          // 保存提炼源文本（前 4000 字），供后续「重新提炼」复用
          draftRaw: converting.contentMarkdown.slice(0, 4000),
        },
      })
      setConverting(null)
      notify.success('已沉淀为知识卡片，可在「知识库」查看')
    },
    [converting, addNote],
  )

  /* ---------------- URL 协议：?new=1 / ?open=<id> / ?date=yyyy-MM-dd ---------------- */
  useEffect(() => {
    const isNew = searchParams.get('new')
    const openId = searchParams.get('open')
    const date = searchParams.get('date')
    if (!isNew && !openId && !date) return
    if (isNew) {
      createNote()
    } else if (openId) {
      const n = useNotesStore.getState().getById(openId)
      if (n) {
        if (n.deletedAt) setSel({ t: 'trash' })
        else setSelectedId(n.id)
      }
    } else if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      setDateFilter(date)
      setSel({ t: 'quick', k: 'all' })
    }
    setSearchParams({}, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams])

  /* 选中的便签被删除/不存在时，关闭编辑器 */
  useEffect(() => {
    if (!selectedId) return
    const n = useNotesStore.getState().getById(selectedId)
    if (!n || (n.deletedAt && sel.t !== 'trash')) setSelectedId(undefined)
  }, [notes, selectedId, sel.t])

  /* ---------------- 全局快捷键：⌘N 新建 ---------------- */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        createNote()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [createNote])


  /* ---------------- 派生数据 ---------------- */
  const counts = useMemo<NavCounts>(() => {
    const kinds: Record<NoteKind, number> = { daily: 0, weekly: 0, monthly: 0, memo: 0, plan: 0, knowledge: 0 }
    const tagFreq = new Map<string, number>()
    // 单次遍历同时统计活跃数 / 今日 / 置顶 / 分类 / 标签频率（旧实现是 4 次 filter+loop）
    let live = 0
    let today = 0
    let pinned = 0
    for (const n of notes) {
      if (n.deletedAt) continue
      live += 1
      kinds[n.kind] += 1
      if (isToday(parseISO(n.createdAt))) today += 1
      if (n.pinned) pinned += 1
      for (const t of n.tags) tagFreq.set(t, (tagFreq.get(t) ?? 0) + 1)
    }
    return {
      all: live,
      today,
      pinned,
      kinds,
      tags: [...tagFreq.entries()].sort((a, b) => b[1] - a[1]),
      trash: notes.length - live,
    }
  }, [notes])

  const filtered = useMemo(() => {
    let list = useNotesStore.getState().searchNotes({
      query: query || undefined,
      notebookId: sel.t === 'notebook' ? sel.id : undefined,
      kind: sel.t === 'kind' ? sel.k : undefined,
      tag: sel.t === 'tag' ? sel.tag : undefined,
    })
    // 知识卡片（kind='knowledge'）由独立「知识库」页管理，便签列表也不显示
    list = list.filter((n) => n.kind !== 'knowledge')
    if (sel.t === 'quick' && sel.k === 'today') list = list.filter((n) => isToday(parseISO(n.createdAt)))
    if (sel.t === 'quick' && sel.k === 'pinned') list = list.filter((n) => n.pinned)
    if (dateFilter) list = list.filter((n) => format(parseISO(n.createdAt), 'yyyy-MM-dd') === dateFilter)
    // searchNotes 已返回按「置顶优先 → updatedAt 倒序」排好的新数组，后续 filter 也返回新数组，
    // 故 list 恒为全新数组：sortBy=new 直接复用（省掉一次拷贝+排序），old/words 原地重排即可
    if (sortBy === 'old') {
      list.sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : a.updatedAt.localeCompare(b.updatedAt)))
    } else if (sortBy === 'words') {
      list.sort(
        (a, b) =>
          (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : 0) ||
          wordCount(b.contentMarkdown) - wordCount(a.contentMarkdown),
      )
    }
    return list
    // searchNotes 内部经 getState() 读 store 的 notes，此处依赖不可见但语义上必须随 notes 重算
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [notes, sel, query, sortBy, dateFilter])

  const trashNotes = useMemo(() => {
    let list = notes.filter((n) => n.deletedAt)
    if (query.trim()) {
      const q = query.trim().toLowerCase()
      list = list.filter((n) => `${n.title}\n${n.contentMarkdown}`.toLowerCase().includes(q))
    }
    return [...list].sort((a, b) => (b.deletedAt ?? '').localeCompare(a.deletedAt ?? ''))
  }, [notes, query])

  // 移动端抽屉回调：多一步关闭抽屉（保持引用稳定，配合 NoteListCard 行 memo）
  const selectFromDrawer = useCallback((id: string) => { setSelectedId(id); setListOpen(false) }, [])
  const newFromDrawer = useCallback(() => { createNote(); setListOpen(false) }, [createNote])
  const convertFromDrawer = useCallback((n: Note) => { setConverting(n); setListOpen(false) }, [])

  /* ---------------- 视图/筛选联动 ---------------- */
  const onViewChange = (v: ListView) => {
    setView(v)
    setListWidth(v === 'wall' ? 560 : 300) // 便签墙时面板扩展（notes.md §二）
  }

  const kindValue: NoteKind | 'all' = sel.t === 'kind' ? sel.k : 'all'
  const onKindChange = (k: NoteKind | 'all') =>
    setSel(k === 'all' ? { t: 'quick', k: 'all' } : { t: 'kind', k })

  /* ---------------- 渲染 ---------------- */
  // 三栏全高 + 去全局顶栏：Layout 归零 gutter 与 --system-btn-height，根高度直接吃 --content-h。
  // 页头（便签 / 随手记录，AI 整理）落在左栏顶部，与左栏同色、同一道 border 分隔。
  useHeaderlessLayout()

  return (
    <div className="flex h-[var(--content-h)] w-full flex-col bg-surface">
      {/* 小屏（768–1023，<lg）兜底页头：左栏收进抽屉后，标题与抽屉入口都在这里 */}
      <PageHeading
        className="lg:hidden"
        title="便签"
        subtitle="随手记录，AI 整理"
        actions={
          <button
            type="button"
            onClick={() => setListOpen(true)}
            className="flex h-7 items-center gap-1.5 rounded-sm px-3 text-sm font-medium text-ink-500 transition-colors hover:bg-subtle"
          >
            <List size={15} />
            列表
          </button>
        }
      />

      <div className="flex min-h-0 flex-1">
        {/* 一、笔记本导航（<lg 隐藏，改由移动端抽屉承载） */}
        <AnimatePresence>
          {!focusMode && (
            <motion.div {...innerEnter(0)} exit={{ opacity: 0, transition: { duration: INNER_DURATION } }} className="hidden h-full shrink-0 lg:block">
              <NotebookNav
                sel={sel}
                onSelect={setSel}
                notebooks={notebooks}
                counts={counts}
                header={<PageHeading title="便签" subtitle="随手记录，AI 整理" />}
              />
            </motion.div>
          )}
        </AnimatePresence>

        {/* 二、便签列表（<lg 隐藏，改由移动端抽屉承载） */}
        <AnimatePresence>
          {!focusMode && (
            <motion.div {...innerEnter(1)} exit={{ opacity: 0, transition: { duration: INNER_DURATION } }} className="hidden h-full shrink-0 lg:block">
              <NoteListPanel
                width={listWidth}
                onResize={setListWidth}
                kind={kindValue}
                onKindChange={onKindChange}
                query={query}
                onQueryChange={setQuery}
                sortBy={sortBy}
                onSortByChange={setSortBy}
                view={view}
                onViewChange={onViewChange}
                notes={filtered}
                isTrash={sel.t === 'trash'}
                trashNotes={trashNotes}
                selectedId={selectedId}
                onSelect={setSelectedId}
                onNew={createNote}
                onConvert={setConverting}
                flashId={flashId}
                dateFilter={dateFilter}
                onClearDateFilter={() => setDateFilter(null)}
              />
            </motion.div>
          )}
        </AnimatePresence>

        {/* 三、编辑器区 */}
        <motion.div {...innerEnter(2)} className="h-full min-w-0 flex-1">
          <div className={cn('h-full w-full', focusMode && 'mx-auto max-w-[860px] border-x border-line')}>
            {selectedNote?.kind === 'plan' && !selectedNote.deletedAt ? (
              <PlanNoteEditor note={selectedNote} />
            ) : (
              <EditorPane
                note={selectedNote && !selectedNote.deletedAt ? selectedNote : undefined}
                onRequestNew={createNote}
                focusMode={focusMode}
                onToggleFocus={() => setFocusMode((f) => !f)}
              />
            )}
          </div>
        </motion.div>

      </div>

      {/* 移动端（<lg）列表抽屉：导航 + 列表折叠为左侧滑入浮层 */}
      <AnimatePresence>
        {listOpen && (
          <>
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.16 }}
              className="fixed inset-0 z-[70] lg:hidden"
              style={{ background: 'var(--overlay)' }}
              onClick={() => setListOpen(false)}
            />
            <motion.div
              initial={{ x: -340 }}
              animate={{ x: 0 }}
              exit={{ x: -340 }}
              transition={{ type: 'spring', stiffness: 400, damping: 34 }}
              className="fixed inset-y-0 left-0 z-[80] flex w-[min(88vw,420px)] flex-col bg-surface shadow-pop lg:hidden"
            >
              <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4">
                <span className="text-body font-medium text-ink-900">便签</span>
                <button
                  type="button"
                  aria-label="关闭列表"
                  onClick={() => setListOpen(false)}
                  className="flex h-8 w-8 items-center justify-center rounded-sm text-ink-400 transition-colors hover:bg-subtle hover:text-ink-700"
                >
                  <X size={16} />
                </button>
              </div>
              <div className="max-h-[38vh] shrink-0 overflow-y-auto border-b border-line">
                <NotebookNav sel={sel} onSelect={(s) => { setSel(s); setListOpen(false) }} notebooks={notebooks} counts={counts} />
              </div>
              <div className="min-h-0 flex-1 overflow-hidden">
                <NoteListPanel
                  width={420}
                  onResize={() => {}}
                  kind={kindValue}
                  onKindChange={onKindChange}
                  query={query}
                  onQueryChange={setQuery}
                  sortBy={sortBy}
                  onSortByChange={setSortBy}
                  view={view}
                  onViewChange={onViewChange}
                  notes={filtered}
                  isTrash={sel.t === 'trash'}
                  trashNotes={trashNotes}
                  selectedId={selectedId}
                  onSelect={selectFromDrawer}
                  onNew={newFromDrawer}
                  onConvert={convertFromDrawer}
                  flashId={flashId}
                  dateFilter={dateFilter}
                  onClearDateFilter={() => setDateFilter(null)}
                />
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* 沉淀为知识卡片确认面板 */}
      <ConfirmCardDialog
        open={converting !== null}
        onOpenChange={(o) => !o && setConverting(null)}
        raw={converting?.contentMarkdown ?? ''}
        rawTitle={converting?.title ?? ''}
        source={{ type: 'note', refId: converting?.id }}
        categories={knowledgeCategories}
        onConfirm={handleConvertConfirm}
      />
    </div>
  )
}
