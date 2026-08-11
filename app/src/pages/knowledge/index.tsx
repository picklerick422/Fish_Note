import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { FolderUp, List, Plus, Sparkles, X } from 'lucide-react'
import { usePageHeader } from '@/components/Layout'
import { Button } from '@/components/ui/button'
import RollingNumber from '@/components/shared/RollingNumber'
import { useNotesStore } from '@/store/useNotesStore'
import { useImportStore } from '@/store/useImportStore'
import { notify } from '@/lib/toast'
import type { Note, KnowledgeLevel } from '@/types'
import CategoryTree, { type CategorySel, type FolderGroupEntry } from './CategoryTree'
import CardList from './CardList'
import CardDetail, { CardDetailEmpty } from './CardDetail'
import CardEditor, { type CardEditorSave } from './CardEditor'
import ImportModal from './ImportModal'
import ConfirmCardDialog from './ConfirmCardDialog'

const colIn = (i: number) => ({
  initial: { x: -16, opacity: 0 },
  animate: { x: 0, opacity: 1 },
  transition: { delay: i * 0.09, duration: 0.3, ease: [0.16, 1, 0.3, 1] as [number, number, number, number] },
})

const SOURCE_LABELS: Record<'manual' | 'note' | 'chat' | 'file', string> = {
  manual: '手动',
  note: '便签',
  chat: '回忆书',
  file: '文件',
}

/** 知识库 —— 独立知识条目层（分类树｜卡片列表｜详情），三栏镜像 Notes，紫色主题 */
export default function KnowledgePage() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const allNotes = useNotesStore((s) => s.notes)
  const addNote = useNotesStore((s) => s.addNote)
  const updateNote = useNotesStore((s) => s.updateNote)
  const deleteNote = useNotesStore((s) => s.deleteNote)
  const togglePin = useNotesStore((s) => s.togglePin)

  // 活跃知识卡片（回收站内容不显示）
  const knowledgeNotes = useMemo(() => allNotes.filter((n) => n.kind === 'knowledge' && !n.deletedAt), [allNotes])

  // 分类派生：name -> count；未分类（category 为空）单独计数
  const categories = useMemo(() => {
    const map = new Map<string, number>()
    let uncat = 0
    for (const n of knowledgeNotes) {
      const c = n.category?.trim() || ''
      if (c) map.set(c, (map.get(c) ?? 0) + 1)
      else uncat += 1
    }
    return { list: [...map.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })), uncat }
  }, [knowledgeNotes])

  // 导入文件夹分组：按来源文件夹（folderUri 顶层目录 || folderName）聚合，最新导入在前
  const folderGroups = useMemo<FolderGroupEntry[]>(() => {
    const map = new Map<string, FolderGroupEntry>()
    for (const n of knowledgeNotes) {
      const s = n.source
      if (s?.type !== 'file' || !s.folderName) continue
      const key = s.folderUri || s.folderName
      const g = map.get(key)
      if (g) {
        g.count += 1
        if (s.folderImportedAt && s.folderImportedAt > g.importedAt) g.importedAt = s.folderImportedAt
        g.folderName = s.folderName
      } else {
        map.set(key, {
          key,
          folderName: s.folderName,
          folderUri: s.folderUri,
          importedAt: s.folderImportedAt ?? n.createdAt,
          count: 1,
        })
      }
    }
    return [...map.values()].sort((a, b) => b.importedAt.localeCompare(a.importedAt))
  }, [knowledgeNotes])

  // 统计条：来源分布 / 置顶数
  const sourceCounts = useMemo(() => {
    const c = { manual: 0, note: 0, chat: 0, file: 0 }
    for (const n of knowledgeNotes) c[n.source?.type ?? 'manual'] += 1
    return c
  }, [knowledgeNotes])
  const pinnedCount = useMemo(() => knowledgeNotes.filter((n) => n.pinned).length, [knowledgeNotes])

  /* ---------------- 页面状态 ---------------- */
  const [categorySel, setCategorySel] = useState<CategorySel>({ type: 'all' })
  const [query, setQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | undefined>()
  const [editing, setEditing] = useState(false)
  const [reextractCard, setReextractCard] = useState<Note | undefined>() // 重新提炼目标卡片
  const openImport = useImportStore((s) => s.openModal)
  const [listOpen, setListOpen] = useState(false) // 移动端（<lg）列表抽屉
  const [flashId, setFlashId] = useState<string | undefined>() // 新建卡片高亮闪烁

  // URL 协议：?open=<id>
  useEffect(() => {
    const open = searchParams.get('open')
    if (open) {
      setSelectedId(open)
      setEditing(false)
    }
  }, [searchParams])

  /* ---------------- 派生数据 ---------------- */
  const filtered = useMemo(() => {
    let list = knowledgeNotes
    if (categorySel.type === 'uncat') list = list.filter((n) => !n.category?.trim())
    else if (categorySel.type === 'cat') list = list.filter((n) => n.category?.trim() === categorySel.name)
    else if (categorySel.type === 'folder')
      list = list.filter((n) => n.source?.type === 'file' && !!n.source.folderName && (n.source.folderUri || n.source.folderName) === categorySel.key)
    const q = query.trim().toLowerCase()
    if (q)
      list = list.filter((n) =>
        `${n.title}\n${n.source?.fileName ?? ''}\n${n.contentMarkdown}\n${n.tags.join(' ')}`.toLowerCase().includes(q),
      )
    return [...list].sort((a, b) => (a.pinned !== b.pinned ? (a.pinned ? -1 : 1) : b.updatedAt.localeCompare(a.updatedAt)))
  }, [knowledgeNotes, categorySel, query])

  const selected = useMemo(() => knowledgeNotes.find((n) => n.id === selectedId), [knowledgeNotes, selectedId])

  /* ---------------- 操作 ---------------- */
  const createCard = useCallback(() => {
    const card = addNote({
      title: '',
      contentMarkdown: '',
      kind: 'knowledge',
      category: categorySel.type === 'cat' ? categorySel.name : undefined,
    })
    setSelectedId(card.id)
    setEditing(true)
    setFlashId(card.id)
    setTimeout(() => setFlashId(undefined), 900)
  }, [addNote, categorySel])

  const saveCard = useCallback(
    (patch: CardEditorSave) => {
      if (!selectedId) return
      updateNote(selectedId, {
        title: patch.title,
        contentMarkdown: patch.contentMarkdown,
        category: patch.category || undefined,
        tags: patch.tags,
      })
      setEditing(false)
      notify.success('知识卡片已保存')
    },
    [selectedId, updateNote],
  )

  // 稳定回调内读取最新选中值：removeCard 依赖 selectedId 会导致选中切换时全列表重渲染
  const selectedIdRef = useRef(selectedId)
  useEffect(() => { selectedIdRef.current = selectedId })

  const removeCard = useCallback(
    (id: string) => {
      deleteNote(id)
      if (selectedIdRef.current === id) {
        setSelectedId(undefined)
        setEditing(false)
      }
      notify.success('已移入回收站')
    },
    [deleteNote],
  )

  // 重新提炼确认：以新级别重跑 AI，覆盖卡片内容与级别（提炼源文本沿用卡片已存的 draftRaw）
  const handleReextractConfirm = useCallback(
    (title: string, category: string, tags: string[], contentMarkdown: string, level: KnowledgeLevel) => {
      if (!reextractCard) return
      const raw = reextractCard.source?.draftRaw ?? reextractCard.contentMarkdown
      const nextSource: Note['source'] = reextractCard.source
        ? { ...reextractCard.source, aiLevel: level, draftRaw: raw.slice(0, 4000) }
        : { type: 'manual', aiLevel: level, draftRaw: raw.slice(0, 4000) }
      updateNote(reextractCard.id, {
        title,
        contentMarkdown,
        category: category || undefined,
        tags,
        aiGenerated: true,
        source: nextSource,
      })
      setReextractCard(undefined)
      notify.success('知识卡片已重新提炼')
    },
    [reextractCard, updateNote],
  )

  // 分类管理：改名 / 删除（卡片归未分类）
  const addCategory = useCallback(
    (name: string) => {
      notify.success(`分类「${name}」已创建，编辑卡片时选择即可`)
    },
    [],
  )
  const renameCategory = useCallback(
    (oldName: string, newName: string) => {
      for (const n of knowledgeNotes) {
        if (n.category?.trim() === oldName) updateNote(n.id, { category: newName })
      }
      if (categorySel.type === 'cat' && categorySel.name === oldName) setCategorySel({ type: 'cat', name: newName })
      notify.success(`分类已重命名为「${newName}」`)
    },
    [knowledgeNotes, updateNote, categorySel],
  )
  const deleteCategory = useCallback(
    (name: string) => {
      for (const n of knowledgeNotes) {
        if (n.category?.trim() === name) updateNote(n.id, { category: undefined })
      }
      if (categorySel.type === 'cat' && categorySel.name === name) setCategorySel({ type: 'uncat' })
      notify.success(`分类「${name}」已删除，卡片归入未分类`)
    },
    [knowledgeNotes, updateNote, categorySel],
  )

  /* 稳定回调：CardList 行组件 memo 依赖引用稳定（选中/编辑等不触发全列表重渲染） */
  const handleSelect = useCallback((id: string) => { setSelectedId(id); setEditing(false) }, [])
  const handleEdit = useCallback((id: string) => { setSelectedId(id); setEditing(true) }, [])
  const handleReextract = useCallback(
    (id: string) => { setReextractCard(knowledgeNotes.find((n) => n.id === id)) },
    [knowledgeNotes],
  )
  // 移动端抽屉版：多一步关闭抽屉（同样保持引用稳定）
  const handleSelectFromDrawer = useCallback((id: string) => { setSelectedId(id); setEditing(false); setListOpen(false) }, [])
  const handleEditFromDrawer = useCallback((id: string) => { setSelectedId(id); setEditing(true); setListOpen(false) }, [])
  const handleNewFromDrawer = useCallback(() => { createCard(); setListOpen(false) }, [createCard])

  // 导入文件夹管理：重命名仅改展示名（同步组内所有卡片）；删除仅解除关联，卡片保留
  const renameFolder = useCallback(
    (key: string, newName: string) => {
      for (const n of knowledgeNotes) {
        const s = n.source
        if (s?.type === 'file' && !!s.folderName && (s.folderUri || s.folderName) === key) {
          updateNote(n.id, { source: { ...s, folderName: newName } })
        }
      }
      if (categorySel.type === 'folder' && categorySel.key === key) {
        setCategorySel({ type: 'folder', key })
      }
      notify.success(`文件夹已重命名为「${newName}」`)
    },
    [knowledgeNotes, updateNote, categorySel],
  )
  const deleteFolder = useCallback(
    (key: string) => {
      for (const n of knowledgeNotes) {
        const s = n.source
        if (s?.type === 'file' && !!s.folderName && (s.folderUri || s.folderName) === key) {
          const next = { ...s }
          delete next.folderName
          delete next.folderImportedAt
          updateNote(n.id, { source: next })
        }
      }
      if (categorySel.type === 'folder' && categorySel.key === key) setCategorySel({ type: 'all' })
      notify.success('已解除文件夹关联，卡片保留为普通卡片')
    },
    [knowledgeNotes, updateNote, categorySel],
  )

  /* ---------------- 页头 ---------------- */
  usePageHeader(
    {
      title: '知识库',
      subtitle: '沉淀知识，随时取用',
      actions: (
        <>
          {/* 移动端（<lg）：从抽屉打开分类树 + 卡片列表 */}
          <button
            type="button"
            onClick={() => setListOpen(true)}
            className="flex h-7 items-center gap-1.5 rounded-sm px-3 text-sm font-medium text-ink-500 transition-colors hover:bg-subtle lg:hidden"
          >
            <List size={15} />
            列表
          </button>
          <button
            type="button"
            onClick={() => navigate('/settings#ai')}
            className="hidden h-7 items-center gap-1.5 rounded-sm px-3 text-sm font-medium text-ai-500 transition-colors hover:bg-ai-50 lg:flex"
          >
            <Sparkles size={14} />
            AI 设置
          </button>
          <Button
            variant="outline"
            onClick={openImport}
            size="sm"
            className="h-7 rounded-sm border-ai-200 text-ai-600 hover:bg-ai-50 hover:text-ai-700"
          >
            <FolderUp size={15} />
            导入
          </Button>
          <Button onClick={createCard} size="sm" className="h-7 rounded-sm bg-ai-500 text-white hover:bg-ai-600">
            <Plus size={15} />
            新建知识卡
          </Button>
        </>
      ),
    },
    [navigate, createCard],
  )

  /* ---------------- 渲染 ---------------- */
  // 全高：反向抵消 Layout <main> 的 --gutter-x / --gutter-y（同 Notes）。顶部为统计条，其下为三栏。
  return (
    <div
      className="flex flex-col bg-surface"
      style={{
        marginInline: 'calc(var(--gutter-x) * -1)',
        marginBottom: 'calc(var(--gutter-y) * -1)',
        width: 'calc(100% + var(--gutter-x) * 2)',
        height: 'calc(100dvh - var(--system-btn-height, 44px) - var(--gutter-y))',
      }}
    >
      {/* 页头统计条：总卡片 / 分类 / 置顶 + 来源分布（RollingNumber 滚动） */}
      <div className="flex h-11 shrink-0 items-center gap-7 overflow-x-auto border-b border-line px-5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className="flex items-baseline gap-1.5">
          <span className="text-sm text-ink-400">总卡片</span>
          <span className="text-lg font-bold tabular-nums leading-none text-ink-900">
            <RollingNumber value={knowledgeNotes.length} />
          </span>
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-sm text-ink-400">分类</span>
          <span className="text-lg font-bold tabular-nums leading-none text-ink-900">
            <RollingNumber value={categories.list.length} />
          </span>
          {categories.uncat > 0 && <span className="text-xs text-ink-400">（未分类 {categories.uncat}）</span>}
        </div>
        <div className="flex items-baseline gap-1.5">
          <span className="text-sm text-ink-400">置顶</span>
          <span className="text-lg font-bold tabular-nums leading-none text-ink-900">
            <RollingNumber value={pinnedCount} />
          </span>
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-3 text-sm text-ink-400">
          {(['manual', 'note', 'chat', 'file'] as const).map((k) => (
            <span key={k} className="inline-flex items-center gap-1">
              <span className="h-1.5 w-1.5 rounded-full bg-ai-400" />
              {SOURCE_LABELS[k]}
              <span className="tabular-nums text-ink-700">
                <RollingNumber value={sourceCounts[k]} />
              </span>
            </span>
          ))}
        </div>
      </div>

      {/* 三栏 */}
      <div className="flex min-h-0 flex-1">
        {/* 一、分类树（对齐便签页：宽 240、bg-surface，栏目仅靠 border-line 分割） */}
        <motion.div {...colIn(0)} className="hidden h-full w-[240px] shrink-0 border-r border-line lg:block">
          <CategoryTree
            categories={categories.list}
            folders={folderGroups}
            total={knowledgeNotes.length}
            uncatCount={categories.uncat}
            selected={categorySel}
            onSelect={setCategorySel}
            onAdd={addCategory}
            onRename={renameCategory}
            onDelete={deleteCategory}
            onRenameFolder={renameFolder}
            onDeleteFolder={deleteFolder}
          />
        </motion.div>

        {/* 二、卡片列表（文件夹分类下用文件管理器样式） */}
        <motion.div {...colIn(1)} className="hidden h-full w-[280px] shrink-0 border-r border-line lg:block">
          <CardList
            cards={filtered}
            selectedId={selectedId}
            query={query}
            onQueryChange={setQuery}
            onSelect={handleSelect}
            onTogglePin={togglePin}
            onEdit={handleEdit}
            onDelete={removeCard}
            onNew={createCard}
            onReextract={handleReextract}
            flashId={flashId}
            viewKey={categorySel.type === 'cat' ? `cat:${categorySel.name}` : categorySel.type === 'folder' ? `folder:${categorySel.key}` : categorySel.type}
          />
        </motion.div>

        {/* 三、详情 / 编辑（切换卡片时 AnimatePresence 淡入淡出） */}
        <motion.div {...colIn(2)} className="h-full min-w-0 flex-1">
          <AnimatePresence mode="wait">
            <motion.div
              key={selected?.id ?? 'empty'}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -4 }}
              transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
              className="h-full"
            >
              {selected && editing ? (
                <CardEditor
                  key={selected.id}
                  card={selected}
                  categories={categories.list.map((c) => c.name)}
                  onSave={saveCard}
                  onCancel={() => setEditing(false)}
                />
              ) : selected ? (
                <CardDetail
                  card={selected}
                  onEdit={() => setEditing(true)}
                  onDelete={removeCard}
                  onTogglePin={togglePin}
                  onReextract={() => setReextractCard(selected)}
                />
              ) : (
                <CardDetailEmpty onNew={createCard} />
              )}
            </motion.div>
          </AnimatePresence>
        </motion.div>
      </div>

      {/* 移动端（<lg）列表抽屉：分类树 + 卡片列表 */}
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
                <span className="text-body font-medium text-ink-900">知识库</span>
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
                <CategoryTree
                  categories={categories.list}
                  folders={folderGroups}
                  total={knowledgeNotes.length}
                  uncatCount={categories.uncat}
                  selected={categorySel}
                  onSelect={(s) => { setCategorySel(s); setListOpen(false) }}
                  onAdd={addCategory}
                  onRename={renameCategory}
                  onDelete={deleteCategory}
                  onRenameFolder={renameFolder}
                  onDeleteFolder={deleteFolder}
                />
              </div>
              <div className="min-h-0 flex-1 overflow-hidden">
                <CardList
                  cards={filtered}
                  selectedId={selectedId}
                  query={query}
                  onQueryChange={setQuery}
                  onSelect={handleSelectFromDrawer}
                  onTogglePin={togglePin}
                  onEdit={handleEditFromDrawer}
                  onDelete={removeCard}
                  onNew={handleNewFromDrawer}
                  onReextract={handleReextract}
                  flashId={flashId}
                  viewKey={categorySel.type === 'cat' ? `cat:${categorySel.name}` : categorySel.type === 'folder' ? `folder:${categorySel.key}` : categorySel.type}
                />
              </div>
            </motion.div>
          </>
        )}
      </AnimatePresence>

      {/* 本地文件/文件夹批量导入（任务与弹窗状态由全局 useImportStore 驱动，支持后台导入） */}
      <ImportModal categories={categories.list.map((c) => c.name)} />

      {/* 重新提炼确认面板（复用沉淀面板；raw 取卡片已存的提炼源文本，默认当前级别） */}
      <ConfirmCardDialog
        open={reextractCard !== undefined}
        onOpenChange={(o) => !o && setReextractCard(undefined)}
        raw={reextractCard?.source?.draftRaw ?? reextractCard?.contentMarkdown ?? ''}
        rawTitle={reextractCard?.title ?? ''}
        source={reextractCard?.source ?? { type: 'manual' }}
        categories={categories.list.map((c) => c.name)}
        defaultLevel={reextractCard?.source?.aiLevel}
        onConfirm={handleReextractConfirm}
      />
    </div>
  )
}
