import { cn } from '@/lib/utils'
import type { WereadBook, WereadChapter } from '@/types'

/**
 * 章节树：按 level 缩进展示目录，点击过滤右侧划线/想法（selectedChapterUid = null 表示全部）。
 * 当前阅读章节（book.currentChapterUid）高亮描点，hover 高亮整行。
 */
export default function ChapterTree({
  book,
  selected,
  onSelect,
}: {
  book: WereadBook
  selected: number | null
  onSelect: (uid: number | null) => void
}) {
  const chapters = book.chapters
  if (chapters.length === 0) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-sm text-ink-400">
        暂无章节目录
      </div>
    )
  }

  const Item = ({ c }: { c: WereadChapter }) => {
    const active = selected === c.chapterUid
    const current = book.currentChapterUid === c.chapterUid
    return (
      <button
        type="button"
        onClick={() => onSelect(active ? null : c.chapterUid)}
        style={{ paddingLeft: 12 + (c.level - 1) * 14 }}
        className={cn(
          'flex w-full items-center gap-1.5 rounded-r-sm py-[5px] pr-3 text-left text-sm leading-[18px] transition-colors duration-150',
          active
            ? 'layer-sel bg-brand-50 font-medium text-brand-700'
            : 'text-ink-500 hover:bg-subtle hover:text-ink-900 dark:hover:bg-[var(--hover-bg)]',
        )}
      >
        <span className="truncate">{c.title}</span>
        {current && !active && <span className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-brand-400" />}
      </button>
    )
  }

  return (
    <div className="flex flex-col gap-0.5 py-2">
      <button
        type="button"
        onClick={() => onSelect(null)}
        className={cn(
          'flex w-full items-center rounded-r-sm py-[5px] pr-3 text-left text-sm font-medium transition-colors duration-150',
          selected === null
            ? 'layer-sel bg-brand-50 text-brand-700'
            : 'text-ink-700 hover:bg-subtle dark:hover:bg-[var(--hover-bg)]',
        )}
        style={{ paddingLeft: 12 }}
      >
        全部章节
      </button>
      {chapters.map((c) => (
        <Item key={c.chapterUid} c={c} />
      ))}
    </div>
  )
}
