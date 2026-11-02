/**
 * 设置页全局搜索（2026-10-28 布局重构）。
 *
 * 为什么按 DOM 建索引，而不是维护一份「设置项清单」：
 * 设置项分散在 9 个 Section 组件里且经常增删，手写清单必然和 UI 漂移
 * （搜得到却点不到、新加的设置搜不到）。这里只依赖控件上的 data-sg-* 属性，
 * UI 改完搜索自动跟上。
 *
 * 结构约定：
 *   [data-sg-section] 分组容器（Settings.tsx）
 *   [data-sg-panel]   子页签容器（各 Section，包裹该子页的卡片）
 *   [data-sg-card]    卡片（SettingCard），标题取 data-sg-title 或 header h3
 *   [data-sg-row]     设置行（SettingRow），标题取 data-sg-label 或首列文本
 *
 * 点选结果只做一件事：把「分组 + 页签 + 目标元素」交给外壳（onJump），
 * 由外壳切面板、滚到目标、做高亮 —— 搜索组件不碰路由与滚动细节。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { Search, X } from 'lucide-react'
import { useClickOutside } from '@/hooks/use-click-outside'
import { cn } from '@/lib/utils'
import type { SettingsSectionDef, SettingsSectionId } from './sectionTabs'

interface SearchItem {
  key: string
  kind: 'section' | 'tab' | 'row'
  section: SettingsSectionId
  /** 命中的子页签 id（分组/无页签卡片为 undefined） */
  panel?: string
  label: string
  hint?: string
  /** 结果分组小标题：分组名 · 页签名 */
  breadcrumb: string
  /** 跳转目标（分组/页签条目为 null，跳到面板顶部） */
  el: HTMLElement | null
  /** 匹配用全文（已归一化） */
  haystack: string
  rank: number
}

/** 层级：同样命中时先给分组 / 页签（更像「打开那块」），再给具体设置行 */
const KIND_RANK = { section: 0, tab: 1, row: 2 } as const

const LIST_ID = 'settings-search-list'

/** 归一化：压缩空白 + 小写 */
function norm(text: string) {
  return text.replace(/\s+/g, ' ').trim().toLowerCase()
}

/** 设置行标题：优先 data-sg-label，其次 SettingRow 左列第一行文本，最后整行前 24 字 */
function rowLabelOf(row: HTMLElement) {
  if (row.dataset.sgLabel) return norm(row.dataset.sgLabel)
  const left = row.firstElementChild?.firstElementChild?.textContent ?? row.textContent ?? ''
  return norm(left).slice(0, 24)
}

/** 卡片标题：优先 data-sg-title，其次标题区 h3 */
function cardTitleOf(card: HTMLElement) {
  return norm(card.dataset.sgTitle ?? card.querySelector('header h3')?.textContent ?? '')
}

/** 结果分组小标题 */
function breadcrumbOf(section: SettingsSectionDef, panelId?: string) {
  const tabLabel = panelId ? section.tabs?.find((t) => t.id === panelId)?.label : undefined
  return tabLabel ? `${section.label} · ${tabLabel}` : section.label
}

/** 扫描设置页 DOM + 分组配置，生成搜索索引 */
function buildIndex(root: HTMLElement | null, sections: readonly SettingsSectionDef[]): SearchItem[] {
  if (!root) return []
  const items: SearchItem[] = []
  const sectionById = new Map(sections.map((s) => [s.id, s]))

  // 1) 分组 / 页签级条目（配置里有、DOM 里没有独立文本）
  for (const s of sections) {
    items.push({
      key: `section:${s.id}`,
      kind: 'section',
      section: s.id,
      label: s.label,
      hint: s.desc,
      breadcrumb: s.label,
      el: null,
      rank: KIND_RANK.section,
      haystack: norm([s.label, s.desc, ...(s.keywords ?? [])].join(' ')),
    })
    for (const t of s.tabs ?? []) {
      items.push({
        key: `tab:${s.id}:${t.id}`,
        kind: 'tab',
        section: s.id,
        panel: t.id,
        label: t.label,
        hint: s.label,
        breadcrumb: s.label,
        el: null,
        rank: KIND_RANK.tab,
        haystack: norm([s.label, t.label, ...(t.keywords ?? [])].join(' ')),
      })
    }
  }

  // 2) 卡片 / 设置行级条目（DOM 扫描；卡片没有设置行时用它自身兜底）
  let seq = 0
  for (const card of Array.from(root.querySelectorAll<HTMLElement>('[data-sg-card]'))) {
    const sectionId = card.closest<HTMLElement>('[data-sg-section]')?.dataset.sgSection
    const section = sectionId ? sectionById.get(sectionId as SettingsSectionId) : undefined
    if (!section) continue
    const panelId = card.closest<HTMLElement>('[data-sg-panel]')?.dataset.sgPanel
    const breadcrumb = breadcrumbOf(section, panelId)
    const title = cardTitleOf(card)
    const cardKeywords = norm(card.dataset.sgKeywords ?? '')
    const rows = Array.from(card.querySelectorAll<HTMLElement>('[data-sg-row]'))

    if (rows.length === 0) {
      const full = norm(card.textContent ?? '')
      const rest = title && full.startsWith(title) ? full.slice(title.length).trim() : full
      items.push({
        key: `card:${seq++}`,
        kind: 'row',
        section: section.id,
        panel: panelId,
        label: title || full.slice(0, 20),
        hint: rest.slice(0, 60),
        breadcrumb,
        el: card,
        rank: KIND_RANK.row,
        haystack: norm([title, cardKeywords, full].join(' ')),
      })
      continue
    }

    for (const row of rows) {
      const label = rowLabelOf(row)
      const full = norm(row.textContent ?? '')
      const rest = label && full.startsWith(label) ? full.slice(label.length).trim() : full
      items.push({
        key: `row:${seq++}`,
        kind: 'row',
        section: section.id,
        panel: panelId,
        label,
        hint: rest.slice(0, 60),
        breadcrumb,
        el: row,
        rank: KIND_RANK.row,
        haystack: norm([title, cardKeywords, label, full].join(' ')),
      })
    }
  }
  return items
}

/** 打分：多个关键词是 AND 语义；命中位置越靠前分越高 */
function matchScore(item: SearchItem, tokens: string[]): number {
  let score = 0
  for (const token of tokens) {
    const label = item.label.toLowerCase()
    let s = 0
    if (label === token) s = 120
    else if (label.startsWith(token)) s = 90
    else if (label.includes(token)) s = 70
    else if (item.haystack.includes(token)) s = 40
    if (s === 0) return 0
    score += s
  }
  return score + (KIND_RANK.section - item.rank) * 2
}

export interface SettingsSearchProps {
  /** 设置页根容器（用于扫描 data-sg-* 索引） */
  rootRef: RefObject<HTMLDivElement | null>
  /** 分组配置（分组/页签的名称、说明与同义词都从这里取） */
  sections: readonly SettingsSectionDef[]
  /** 命中后交给外壳：切分组/页签、滚到目标、高亮 */
  onJump: (section: SettingsSectionId, panelId: string | undefined, el: HTMLElement | null) => void
  className?: string
}

export default function SettingsSearch({ rootRef, sections, onJump, className }: SettingsSearchProps) {
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState<SearchItem[]>([])
  const [cursor, setCursor] = useState(0)

  useClickOutside(boxRef, () => setOpen(false))

  // 挂载后扫一次 DOM 建索引（设置项随交互变化的内容对搜索不关键，不必每次击键重建）
  useEffect(() => {
    setIndex(buildIndex(rootRef.current, sections))
  }, [rootRef, sections])

  const results = useMemo(() => {
    const tokens = norm(query).split(' ').filter(Boolean)
    if (tokens.length === 0) return []
    return index
      .map((item) => ({ item, score: matchScore(item, tokens) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.item.label.length - b.item.label.length)
      .slice(0, 24)
      .map((x) => x.item)
  }, [index, query])

  // 键盘上下移动时保证高亮项在可视区内
  useEffect(() => {
    if (!open) return
    document.getElementById(`settings-search-opt-${cursor}`)?.scrollIntoView({ block: 'nearest' })
  }, [cursor, open])

  useEffect(() => setCursor(0), [query])

  const choose = (item: SearchItem) => {
    setOpen(false)
    setQuery('')
    inputRef.current?.blur()
    onJump(item.section, item.panel, item.el)
  }

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Escape') {
      setOpen(false)
      inputRef.current?.blur()
      return
    }
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      setOpen(true)
      setCursor((c) => (results.length ? (c + 1) % results.length : 0))
      return
    }
    if (e.key === 'ArrowUp') {
      e.preventDefault()
      setCursor((c) => (results.length ? (c - 1 + results.length) % results.length : 0))
      return
    }
    if (e.key === 'Enter') {
      const item = results[cursor]
      if (item) {
        e.preventDefault()
        choose(item)
      }
    }
  }

  return (
    <div ref={boxRef} className={cn('relative', className)}>
      <div className="relative">
        <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-300" aria-hidden />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setOpen(true)
          }}
          onFocus={() => {
            if (index.length === 0) setIndex(buildIndex(rootRef.current, sections))
            setOpen(true)
          }}
          onKeyDown={onKeyDown}
          placeholder="搜索设置"
          aria-label="搜索设置"
          role="combobox"
          aria-expanded={open}
          aria-controls={LIST_ID}
          aria-autocomplete="list"
          aria-activedescendant={open && results[cursor] ? `settings-search-opt-${cursor}` : undefined}
          className="h-9 w-full rounded-sm border border-line-strong bg-surface pl-8 pr-8 text-body text-ink-900 outline-none transition-colors placeholder:text-ink-300 focus:border-brand-500 focus:ring-[3px] focus:ring-brand-100"
        />
        {query && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => {
              setQuery('')
              inputRef.current?.focus()
            }}
            className="absolute right-2 top-1/2 grid h-5 w-5 -translate-y-1/2 place-items-center rounded-full text-ink-300 transition-colors hover:bg-subtle hover:text-ink-700"
          >
            <X size={12} />
          </button>
        )}
      </div>

      <AnimatePresence>
        {open && (
          <motion.div
            initial={{ opacity: 0, y: 4 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 4 }}
            transition={{ duration: 0.16 }}
            className="absolute right-0 top-[calc(100%+8px)] z-40 w-[min(420px,calc(100vw-32px))] overflow-hidden rounded-lg border border-line bg-surface shadow-pop"
          >
            <div
              id={LIST_ID}
              role="listbox"
              aria-label="设置搜索结果"
              className="max-h-[min(420px,60vh)] overflow-y-auto p-1.5"
              // 点结果时不让输入框先失焦（否则 click 之前浮层已被点外关闭逻辑收掉）
              onMouseDown={(e) => e.preventDefault()}
            >
              {results.length === 0 ? (
                <p className="px-3 py-5 text-center text-sm leading-[20px] text-ink-400">
                  {query.trim() ? '没有找到匹配的设置项' : '输入关键词搜索设置项，例如「截图间隔」「主题」「清空」'}
                </p>
              ) : (
                results.map((item, i) => (
                  <div key={item.key}>
                    {(i === 0 || results[i - 1].breadcrumb !== item.breadcrumb) && (
                      <p className="px-3 pb-1 pt-2.5 text-xs font-medium tracking-[0.06em] text-ink-300">{item.breadcrumb}</p>
                    )}
                    <button
                      type="button"
                      id={`settings-search-opt-${i}`}
                      role="option"
                      aria-selected={i === cursor}
                      onMouseEnter={() => setCursor(i)}
                      onClick={() => choose(item)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-sm px-3 py-2 text-left transition-colors duration-100',
                        i === cursor ? 'bg-subtle' : 'hover:bg-subtle',
                      )}
                    >
                      <span className="shrink-0 text-md font-medium text-ink-900">{item.label}</span>
                      {item.hint && <span className="min-w-0 truncate text-sm text-ink-400">{item.hint}</span>}
                    </button>
                  </div>
                ))
              )}
            </div>
            <div className="flex items-center gap-3 border-t border-line px-3 py-2 text-xs text-ink-300">
              <span>↑↓ 选择</span>
              <span>↵ 跳转</span>
              <span>Esc 关闭</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
