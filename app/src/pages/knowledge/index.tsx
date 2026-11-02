import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useSearchParams } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { innerEnter } from '@/lib/motion'
import { List, X } from 'lucide-react'
import { useHeaderlessLayout } from '@/components/Layout'
import PageHeading from '@/components/shared/PageHeading'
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

const SOURCE_LABELS: Record<'manual' | 'note' | 'chat' | 'file', string> = {
  manual: '手动',
  note: '便签',
  chat: '回忆书',
  file: '文件',
}

/** 知识库 —— 独立知识条目层（分类树｜卡片列表｜详情），三栏镜像 Notes，紫色主题 */
export default function KnowledgePage() {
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

  /* ---------------- 渲染 ---------------- */
  // 全高 + 去全局顶栏：Layout 归零 gutter 与 --system-btn-height，根高度吃 --content-h。
  // 页头（知识库 / 共 N 张 · 置顶 M）落在左栏顶部；原「统计条」那行数字并入页头副标题，
  // 来源分布降为分类树底部的一行小字图例 —— 省掉一整行 44px 的横条。
  useHeaderlessLayout()

  return (
    <div className="flex h-[var(--content-h)] w-full flex-col bg-surface">
      {/* 小屏（768–1023，<lg）兜底页头：左栏收进抽屉后，标题与抽屉入口都在这里 */}
      <PageHeading
        className="lg:hidden"
        title="知识库"
        subtitle={`共 ${knowledgeNotes.length} 张 · 置顶 ${pinnedCount}`}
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

      {/* 三栏 */}
      <div className="flex min-h-0 flex-1">
        {/* 一、分类树（对齐便签页：宽 240、bg-surface，栏目仅靠 border-line 分割） */}
        <motion.div {...innerEnter(0)} className="hidden h-full w-[240px] shrink-0 border-r border-line lg:block">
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
            header={
              <PageHeading
                title="知识库"
                subtitle={`共 ${knowledgeNotes.length} 张 · 置顶 ${pinnedCount}`}
              />
            }
            footer={
              /* 来源分布：原统计条最右侧那组数字，降级为栏底一行小字图例（不占独立横条） */
              <div className="shrink-0 border-t border-line px-3 py-2.5">
                <div className="mb-1 text-2xs uppercase tracking-[0.06em] text-ink-400">来源分布</div>
                <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-2xs text-ink-400">
                  {(['manual', 'note', 'chat', 'file'] as const).map((k) => (
                    <div key={k} className="flex items-center gap-1">
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ai-400" />
                      <span className="truncate">{SOURCE_LABELS[k]}</span>
                      <span className="ml-auto tabular-nums text-ink-700">{sourceCounts[k]}</span>
                    </div>
                  ))}
                </div>
              </div>
            }
          />
        </motion.div>

        {/* 二、卡片列表（文件夹分类下用文件管理器样式） */}
        <motion.div {...innerEnter(1)} className="hidden h-full w-[280px] shrink-0 border-r border-line lg:block">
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
            onImport={openImport}
            onReextract={handleReextract}
            flashId={flashId}
            viewKey={categorySel.type === 'cat' ? `cat:${categorySel.name}` : categorySel.type === 'folder' ? `folder:${categorySel.key}` : categorySel.type}
          />
        </motion.div>

        {/* 三、详情 / 编辑（切换卡片时 AnimatePresence 淡入淡出） */}
        <motion.div {...innerEnter(2)} className="h-full min-w-0 flex-1">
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
                  onImport={openImport}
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
