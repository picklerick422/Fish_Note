import { useCallback, useMemo, useRef, useState, type FormEvent } from 'react'
import { BookOpen, Languages, Plus, Search, Star, Trash2, Volume2 } from 'lucide-react'
import type { VocabDifficulty, VocabItem } from '@/types'
import { getAIProvider } from '@/ai'
import { useVocabStore } from '@/store/useVocabStore'
import { speak } from '@/lib/speak'
import { uid } from '@/lib/utils'
import { notify } from '@/lib/toast'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { cn } from '@/lib/utils'
import { CardHead, ChipGroup, CountPill, FieldLabel, RowList, fieldClass } from './ui'
import { DIFF_LABELS, DIFF_OPTIONS } from './vocab'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'

type ListFilter = 'all' | 'due' | 'starred'
type DiffFilter = 'all' | VocabDifficulty
type SortKey = 'due' | 'difficulty' | 'created'

const FILTER_OPTIONS: { value: ListFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'due', label: '待复习' },
  { value: 'starred', label: '收藏' },
]

const DIFF_FILTER_OPTIONS: { value: DiffFilter; label: string }[] = [
  { value: 'all', label: '全部难度' },
  ...DIFF_OPTIONS.map((o) => ({ value: o.value as DiffFilter, label: o.label })),
]

const SORT_OPTIONS: { value: SortKey; label: string }[] = [
  { value: 'due', label: '到期优先' },
  { value: 'difficulty', label: '按难度' },
  { value: 'created', label: '最新添加' },
]

/** 词库卡片：搜索 / 过滤 / 排序 / 删除（两段式确认）/ 手动添加 / TTS / 空状态 */
export default function VocabLibrary() {
  const vocabList = useVocabStore((s) => s.vocabList)
  const addVocabItems = useVocabStore((s) => s.addVocabItems)
  const removeVocabItem = useVocabStore((s) => s.removeVocabItem)
  const toggleStar = useVocabStore((s) => s.toggleStar)
  const updateVocabItem = useVocabStore((s) => s.updateVocabItem)
  const { record } = useRecordInteraction()

  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<ListFilter>('all')
  const [diff, setDiff] = useState<DiffFilter>('all')
  const [sort, setSort] = useState<SortKey>('due')
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null)
  const deleteTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  // 手动添加对话框
  const [addOpen, setAddOpen] = useState(false)
  const [word, setWord] = useState('')
  const [phonetic, setPhonetic] = useState('')
  const [meaning, setMeaning] = useState('')
  const [example, setExample] = useState('')
  const [exampleTranslation, setExampleTranslation] = useState('')
  const [addDiff, setAddDiff] = useState<VocabDifficulty>('medium')

  // 一键补齐翻译：有例句但缺翻译的词条，批量一次 AI 调用生成并落盘
  const [translating, setTranslating] = useState(false)
  const missingTranslations = useMemo(
    () => vocabList.filter((v) => v.exampleSentence && !v.exampleTranslation),
    [vocabList],
  )
  const handleFillTranslations = useCallback(async () => {
    if (translating || missingTranslations.length === 0) return
    setTranslating(true)
    try {
      const translations = await record(
        'translate',
        `词汇例句批量翻译（${missingTranslations.length} 条）`,
        getAIProvider().translate(missingTranslations.map((v) => v.exampleSentence)),
        { kind: 'vocab-example' },
      )
      let filled = 0
      missingTranslations.forEach((v, i) => {
        const t = translations[i]?.trim()
        if (t) {
          updateVocabItem(v.id, { exampleTranslation: t })
          filled++
        }
      })
      notify.success(filled > 0 ? `已补齐 ${filled} 条例句翻译` : '未生成新的翻译，请重试')
    } catch {
      notify.error('翻译生成失败，请重试')
    } finally {
      setTranslating(false)
    }
  }, [translating, missingTranslations, updateVocabItem, record])

  const dueCount = useMemo(
    () => vocabList.filter((v) => v.nextReview <= new Date().toISOString()).length,
    [vocabList],
  )

  const filtered = useMemo(() => {
    let list = vocabList
    const now = new Date().toISOString()
    if (filter === 'due') list = list.filter((v) => v.nextReview <= now)
    if (filter === 'starred') list = list.filter((v) => v.starred)
    if (diff !== 'all') list = list.filter((v) => v.difficulty === diff)
    const q = query.trim().toLowerCase()
    if (q) {
      list = list.filter(
        (v) => v.word.toLowerCase().includes(q) || v.meaning.toLowerCase().includes(q),
      )
    }
    const sorted = [...list]
    if (sort === 'due') sorted.sort((a, b) => a.nextReview.localeCompare(b.nextReview))
    else if (sort === 'difficulty') {
      const order: Record<VocabDifficulty, number> = { easy: 0, medium: 1, hard: 2 }
      sorted.sort((a, b) => order[a.difficulty] - order[b.difficulty])
    } else sorted.sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    return sorted
  }, [vocabList, filter, diff, query, sort])

  /* ── 两段式删除确认：第一次点变「确认删除」，再点执行；3 秒自动复位 ── */
  const handleDelete = (id: string) => {
    if (confirmDeleteId === id) {
      if (deleteTimer.current) clearTimeout(deleteTimer.current)
      setConfirmDeleteId(null)
      removeVocabItem(id)
      notify.success('已删除该单词')
    } else {
      setConfirmDeleteId(id)
      if (deleteTimer.current) clearTimeout(deleteTimer.current)
      deleteTimer.current = setTimeout(() => setConfirmDeleteId(null), 3000)
    }
  }

  /* ── 手动添加提交 ── */
  const handleAdd = (e: FormEvent) => {
    e.preventDefault()
    const w = word.trim()
    const m = meaning.trim()
    if (!w || !m) { notify.error('单词与释义为必填项'); return }
    const item: VocabItem = {
      id: uid('vocab'),
      word: w,
      phonetic: phonetic.trim(),
      meaning: m,
      exampleSentence: example.trim(),
      exampleTranslation: exampleTranslation.trim() || undefined,
      tag: 'IELTS',
      starred: false,
      mastery: 0,
      // 新词立即进入待复习队列
      nextReview: new Date().toISOString(),
      difficulty: addDiff,
      createdAt: new Date().toISOString(),
    }
    addVocabItems([item])
    notify.success(`已添加 "${w}"，可立即开始复习`)
    setAddOpen(false)
    setWord(''); setPhonetic(''); setMeaning(''); setExample(''); setExampleTranslation(''); setAddDiff('medium')
  }

  return (
    <>
      <CardHead
        title="词汇库"
        aside={
          <div className="flex items-center gap-2">
            <CountPill>{vocabList.length} 词</CountPill>
            {dueCount > 0 && <CountPill tone="blue">{dueCount} 待复习</CountPill>}
          </div>
        }
      />

      {/* 搜索 + 排序 + 手动添加 */}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-300" />
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索单词或释义…"
            aria-label="搜索词汇"
            className={cn(fieldClass('brand'), 'h-9 py-1.5 pl-8')}
          />
        </div>
        <select
          value={sort}
          onChange={(e) => setSort(e.target.value as SortKey)}
          aria-label="排序方式"
          className={cn(fieldClass('brand'), 'h-9 w-auto cursor-pointer py-1.5 pl-2.5 pr-7 text-sm')}
        >
          {SORT_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
        <button
          onClick={() => setAddOpen(true)}
          className="flex h-9 shrink-0 items-center gap-1.5 rounded-md bg-blue-soft px-3.5 text-md font-medium text-blue transition-shadow hover:shadow-btn-hover"
        >
          <Plus size={15} />手动添加
        </button>
        {missingTranslations.length > 0 && (
          <button
            onClick={() => void handleFillTranslations()}
            disabled={translating}
            className="flex h-9 shrink-0 items-center gap-1.5 rounded-md border border-line-strong px-3.5 text-md font-medium text-ink-600 transition-colors hover:border-blue hover:bg-blue-soft hover:text-blue disabled:cursor-not-allowed disabled:opacity-50"
            title="为有例句但缺中文翻译的词条批量生成翻译"
          >
            <Languages size={14} className={cn(translating && 'animate-pulse')} />
            {translating ? '翻译中…' : `补齐翻译（${missingTranslations.length}）`}
          </button>
        )}
      </div>

      {/* 过滤 chips */}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <ChipGroup accent="blue" value={filter} onChange={setFilter} options={FILTER_OPTIONS} />
        <ChipGroup accent="blue" value={diff} onChange={setDiff} options={DIFF_FILTER_OPTIONS} />
      </div>

      {/* 空状态 / 列表 */}
      {vocabList.length === 0 ? (
        <div className="mt-5 flex flex-col items-center rounded-lg border border-dashed border-line py-10 text-center">
          <BookOpen size={28} className="text-ink-300" />
          <p className="mt-3 text-md font-medium text-ink-700">词库还是空的</p>
          <p className="mt-1 max-w-sm text-sm leading-[18px] tracking-[0.02em] text-ink-400">
            两种入词方式：在左侧粘贴 IELTS 文章让 AI 提取词汇，或点击下方按钮手动添加
          </p>
          <button
            onClick={() => setAddOpen(true)}
            className="mt-4 flex items-center gap-1.5 rounded-md bg-blue-soft px-4 py-2 text-md font-medium text-blue transition-shadow hover:shadow-card"
          >
            <Plus size={15} />手动添加单词
          </button>
        </div>
      ) : (
        <RowList className="mt-4 max-h-80 overflow-y-auto">
          {filtered.map((w) => (
            <div
              key={w.id}
              className="group flex items-center gap-2.5 px-2 py-2.5 transition-colors hover:bg-subtle"
            >
              <button
                onClick={() => toggleStar(w.id)}
                aria-label={w.starred ? `取消收藏 ${w.word}` : `收藏 ${w.word}`}
                className={cn('shrink-0 transition-colors hover:text-amber', w.starred ? 'text-amber' : 'text-ink-300')}
              >
                <Star size={13} fill={w.starred ? 'currentColor' : 'none'} />
              </button>
              <button
                onClick={() => speak(w.word)}
                aria-label={`朗读 ${w.word}`}
                title="朗读"
                className="shrink-0 text-ink-300 transition-colors hover:text-ink-700"
              >
                <Volume2 size={13} />
              </button>
              <span className="w-24 shrink-0 truncate text-md font-medium text-ink-900">{w.word}</span>
              <span className="flex-1 truncate text-body text-ink-400">{w.meaning}</span>
              <span className="hidden shrink-0 rounded-full bg-subtle px-1.5 py-0.5 text-2xs text-ink-400 sm:inline">
                {DIFF_LABELS[w.difficulty]}
              </span>
              <div className="flex shrink-0 items-center gap-0.5" title={`掌握度 ${w.mastery}/5`}>
                {Array.from({ length: 5 }).map((_, i) => (
                  <span
                    key={i}
                    className={cn('h-1.5 w-1.5 rounded-full', i < w.mastery ? 'bg-brand-500' : 'bg-line')}
                  />
                ))}
              </div>
              {/* 复习次数 hover 可见 */}
              {(w.reviewCount ?? 0) > 0 && (
                <span className="shrink-0 text-2xs text-ink-400 opacity-0 transition-opacity group-hover:opacity-100">
                  复习 {w.reviewCount} 次
                </span>
              )}
              <button
                onClick={() => handleDelete(w.id)}
                aria-label={`删除 ${w.word}`}
                className={cn(
                  'shrink-0 rounded-sm p-1.5 text-sm transition-colors',
                  confirmDeleteId === w.id
                    ? 'bg-red-soft font-medium text-red'
                    : 'text-ink-300 opacity-0 transition-opacity group-hover:opacity-100 hover:bg-red-soft hover:text-red',
                )}
              >
                {confirmDeleteId === w.id ? '确认删除' : <Trash2 size={13} />}
              </button>
            </div>
          ))}
          {filtered.length === 0 && (
            <div className="px-2 py-8 text-center text-sm text-ink-400">没有符合条件的词汇</div>
          )}
        </RowList>
      )}

      {/* 手动添加对话框 */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-w-lg rounded-lg">
          <DialogHeader>
            <DialogTitle>手动添加单词</DialogTitle>
          </DialogHeader>
          <form onSubmit={handleAdd} className="mt-2 space-y-4">
            <div>
              <FieldLabel htmlFor="add-word">单词 *</FieldLabel>
              <input
                id="add-word"
                value={word}
                onChange={(e) => setWord(e.target.value)}
                placeholder="如：elaborate"
                className={fieldClass('blue')}
              />
            </div>
            <div>
              <FieldLabel htmlFor="add-phonetic">音标</FieldLabel>
              <input
                id="add-phonetic"
                value={phonetic}
                onChange={(e) => setPhonetic(e.target.value)}
                placeholder="如：/ɪˈlæbərət/（可选）"
                className={fieldClass('blue')}
              />
            </div>
            <div>
              <FieldLabel htmlFor="add-meaning">释义 *</FieldLabel>
              <textarea
                id="add-meaning"
                value={meaning}
                onChange={(e) => setMeaning(e.target.value)}
                rows={2}
                placeholder="如：v. 精心制作；详尽阐述"
                className={fieldClass('blue', 'resize-y leading-relaxed')}
              />
            </div>
            <div>
              <FieldLabel htmlFor="add-example">例句</FieldLabel>
              <input
                id="add-example"
                value={example}
                onChange={(e) => setExample(e.target.value)}
                placeholder="可选"
                className={fieldClass('blue')}
              />
            </div>
            <div>
              <FieldLabel htmlFor="add-example-translation">例句翻译</FieldLabel>
              <input
                id="add-example-translation"
                value={exampleTranslation}
                onChange={(e) => setExampleTranslation(e.target.value)}
                placeholder="例句的中文翻译（可选，闪卡背面显示）"
                className={fieldClass('blue')}
              />
            </div>
            <div>
              <FieldLabel>难度</FieldLabel>
              <ChipGroup
                accent="blue"
                value={addDiff}
                onChange={(v) => setAddDiff(v)}
                options={DIFF_OPTIONS}
              />
            </div>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                onClick={() => setAddOpen(false)}
                className="h-9 rounded-md px-4 text-md font-medium text-ink-500 transition-colors hover:bg-subtle"
              >
                取消
              </button>
              <button
                type="submit"
                className="h-9 rounded-md bg-blue px-5 text-md font-medium text-white shadow-btn transition-shadow hover:shadow-btn-hover"
              >
                添加
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  )
}
