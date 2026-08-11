/**
 * 便签页共享常量与小工具
 */
import type { CSSProperties } from 'react'
import type { LucideIcon } from 'lucide-react'
import {
  BookOpen,
  Briefcase,
  CalendarCheck,
  Coffee,
  Compass,
  FileText,
  Folder,
  Lightbulb,
  Star,
} from 'lucide-react'
import type { Note, NoteKind } from '@/types'
import { wordCount } from '@/lib/date'

/* ---------------- 便签颜色（pastel 六色，notes.md §二） ---------------- */

export interface NoteColor {
  key: string
  label: string
  /** 浅色主题底色 */
  light: string
  /** 深色主题底色（低透明度铺底，保证墨色可读）：
      透明度取「暗底上仍可辨出色相」的下限（反馈 0.10 太淡，提至 0.22） */
  dark: string
  /** 深色主题展示色（改色菜单色点用）：色相鲜明，保证暗底浮层上六色可辨，
      与 dark（实际铺底的柔和色）不同——所见即所得交给铺底，展示色负责「看得清」 */
  darkSwatch: string
}

export const NOTE_COLORS: NoteColor[] = [
  { key: 'white', label: '白', light: '#FFFFFF', dark: 'rgba(255,255,255,0.08)', darkSwatch: '#D7DDE6' },
  { key: 'yellow', label: '鹅黄', light: '#FEF9C3', dark: 'rgba(254,249,195,0.22)', darkSwatch: '#FBBF24' },
  { key: 'mint', label: '薄荷', light: '#DCFCE7', dark: 'rgba(220,252,231,0.22)', darkSwatch: '#4ADE80' },
  { key: 'sky', label: '天蓝', light: '#DBEAFE', dark: 'rgba(219,234,254,0.22)', darkSwatch: '#60A5FA' },
  { key: 'pink', label: '樱粉', light: '#FCE7F3', dark: 'rgba(252,231,243,0.22)', darkSwatch: '#F472B6' },
  { key: 'lavender', label: '薰紫', light: '#F3E8FF', dark: 'rgba(243,232,255,0.24)', darkSwatch: '#A78BFA' },
]

/** 便签底色 CSS 变量：浅/深主题两套值，由 .note-bg 类消费（见 index.css）。
    主题切换只翻转 .dark 类，不再触发 JS 按主题重算底色（避免便签多时切换主题重渲）。 */
export interface NoteBgVars extends CSSProperties {
  '--nc-light': string
  '--nc-dark': string
}

/** 用户设置的颜色存 light hex；映射为浅/深两套 CSS 变量（无颜色时均回退 var(--surface)） */
export function noteBgVars(hex: string | undefined): NoteBgVars {
  if (!hex) return { '--nc-light': 'var(--surface)', '--nc-dark': 'var(--surface)' }
  const c = NOTE_COLORS.find((x) => x.light.toLowerCase() === hex.toLowerCase())
  if (!c) return { '--nc-light': hex, '--nc-dark': hex }
  return { '--nc-light': c.light, '--nc-dark': c.dark }
}

/** 便签墙默认色：按 id 稳定散列取一枚 pastel（白色除外），让墙天然多彩 */
export function wallColor(id: string): string {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0
  return NOTE_COLORS[1 + (h % (NOTE_COLORS.length - 1))].light
}

/** 便签墙默认微倾角：±1°，按 id 稳定 */
export function wallTilt(id: string): number {
  let h = 7
  for (let i = 0; i < id.length; i++) h = (h * 131 + id.charCodeAt(i)) >>> 0
  return (h % 21) / 10 - 1 // -1.0 ~ +1.0
}

/* ---------------- 分类 ---------------- */

export const KIND_DOT: Record<NoteKind, string> = {
  daily: 'var(--brand-500)',
  weekly: 'var(--blue)',
  monthly: 'var(--ai-500)',
  memo: 'var(--ink-400)',
  plan: 'var(--amber)',
  knowledge: 'var(--ai-500)',
}

export const KIND_LABEL: Record<NoteKind, string> = {
  daily: '日报',
  weekly: '周报',
  monthly: '月报',
  memo: '随手记',
  plan: '计划',
  knowledge: '知识卡',
}

/* ---------------- 笔记本图标 ---------------- */

const NOTEBOOK_ICONS: Record<string, LucideIcon> = {
  CalendarCheck,
  Briefcase,
  BookOpen,
  Coffee,
  Compass,
  Folder,
  FileText,
  Lightbulb,
  Star,
}

export function notebookIcon(name: string): LucideIcon {
  return NOTEBOOK_ICONS[name] ?? Folder
}

/* ---------------- 文本工具 ---------------- */

/** 列表摘要：去掉 Markdown 标记后的纯文本 */
export function plainExcerpt(markdown: string, max = 80): string {
  const text = markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!?\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/[#>*`\-|[\]()/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

export function noteWordCount(note: Note): number {
  return wordCount(note.contentMarkdown)
}

/** AI 幽灵标题建议：取首个标题行或首行正文 */
export function suggestTitle(content: string): string {
  const lines = content
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
  const heading = lines.find((l) => /^#{1,6}\s+/.test(l))
  const plain = lines.find((l) => !l.startsWith('```') && !/^[-*>#|]/.test(l))
  let t = (heading ? heading.replace(/^#+\s*/, '') : plain) ?? ''
  t = t.replace(/[*`~]/g, '').trim()
  return t.slice(0, 30)
}

/** AI 标签建议：轻量关键词规则（与模拟引擎风格一致） */
const TAG_HINTS: Array<[RegExp, string]> = [
  [/接口|联调/, '联调'],
  [/后端|服务端/, '后端'],
  [/前端|React|Vue|组件|页面/i, '前端'],
  [/测试|用例/, '测试'],
  [/文档/, '文档'],
  [/bug|报错|修复/i, '调试'],
  [/学习|读书|笔记|书/, '学习'],
  [/需求|评审|站会|周会|工作|实习/, '工作'],
  [/健身|跑步|运动/, '健身'],
  [/生活|咖啡|电影|吃/, '生活'],
]

export function suggestTags(content: string, existing: string[]): string[] {
  const out: string[] = []
  for (const [re, tag] of TAG_HINTS) {
    if (re.test(content) && !existing.includes(tag) && !out.includes(tag)) out.push(tag)
    if (out.length >= 3) break
  }
  return out
}

/* ---------------- 排序/筛选类型 ---------------- */

export type SortBy = 'new' | 'old' | 'words'

export type NavSel =
  | { t: 'quick'; k: 'all' | 'today' | 'pinned' }
  | { t: 'notebook'; id: string }
  | { t: 'kind'; k: NoteKind }
  | { t: 'tag'; tag: string }
  | { t: 'trash' }

export function sameSel(a: NavSel, b: NavSel): boolean {
  if (a.t !== b.t) return false
  if (a.t === 'quick' && b.t === 'quick') return a.k === b.k
  if (a.t === 'notebook' && b.t === 'notebook') return a.id === b.id
  if (a.t === 'kind' && b.t === 'kind') return a.k === b.k
  if (a.t === 'tag' && b.t === 'tag') return a.tag === b.tag
  return true
}
