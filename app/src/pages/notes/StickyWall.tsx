/**
 * 便签墙视图（notes.md §二 便签墙）：2 列瀑布流彩色便签纸，
 * pastel 底 + 顶部胶带条 + ±1° 微倾；hover 揭起（回正 + 上浮 + shadow-hover）；
 * 置顶角标 + AI 生成紫标；Framer Motion layout 平滑重排。
 */
import { memo, useMemo } from 'react'
import { motion } from 'framer-motion'
import { useProgressiveReveal } from '@/hooks/useProgressiveReveal'
import { Pin, Sparkles } from 'lucide-react'
import Tag from '@/components/shared/Tag'
import AutoLink from '@/components/shared/AutoLink'
import { format } from 'date-fns'
import { useNotePreview } from '@/hooks/useNotePreview'
import { cn } from '@/lib/utils'
import type { Note } from '@/types'
import { noteBgVars, plainExcerpt, wallColor, wallTilt } from './constants'

interface StickyCardProps {
  note: Note
  index: number
  active: boolean
  /** 行点击（行内绑定 note.id，回调引用稳定以配合 memo） */
  onSelect: (id: string) => void
}

const StickyCard = memo(function StickyCard({ note, index, active, onSelect }: StickyCardProps) {
  const tilt = wallTilt(note.id)
  const bgVars = noteBgVars(note.color ?? wallColor(note.id))
  // 行内派生文本只在便签内容变化时重算（行组件 memo 后，其余行不再连带计算）
  const excerpt = useMemo(() => plainExcerpt(note.contentMarkdown, 160) || '（空白便签）', [note.contentMarkdown])
  // 悬浮预览：hover/focus 触发，见 NotePreviewLayer
  const preview = useNotePreview(note.id)
  return (
    <motion.div
      {...preview}
      layout="position"
      initial={{ scale: 0.9, rotate: 0, opacity: 0 }}
      animate={{ scale: 1, rotate: tilt, opacity: 1 }}
      exit={{ opacity: 0, scale: 0.9, transition: { duration: 0.18 } }}
      transition={{ type: 'spring', stiffness: 300, damping: 24, delay: Math.min(index * 0.06, 0.6) }}
      whileHover={{ rotate: 0, y: -4, boxShadow: 'var(--shadow-hover)', transition: { duration: 0.18 } }}
      whileTap={{ scale: 0.98 }}
      onClick={() => onSelect(note.id)}
      className={cn(
        'note-bg relative mb-4 cursor-pointer break-inside-avoid rounded-md p-4 pt-5 shadow-card',
        active && 'ring-2 ring-brand-500',
      )}
      style={bgVars}
    >
      {/* 胶带条 */}
      <span
        aria-hidden
        className="absolute -top-2 left-1/2 h-[18px] w-[72px] -translate-x-1/2 rotate-[-3deg] rounded-sm bg-white/55 shadow-sm backdrop-blur-[1px] dark:bg-white/15"
      />

      {/* 角标：置顶 / AI */}
      <div className="absolute right-2.5 top-2.5 flex items-center gap-1">
        {note.pinned && (
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-amber-soft text-amber" title="已置顶">
            <Pin size={11} fill="currentColor" />
          </span>
        )}
        {note.aiGenerated && (
          <span
            className="flex h-5 items-center gap-0.5 rounded-full px-1.5 text-2xs font-medium text-white"
            style={{ backgroundImage: 'var(--ai-gradient)' }}
            title="AI 生成"
          >
            <Sparkles size={10} />
            AI
          </span>
        )}
      </div>

      {note.kind === 'daily' && (
        <div className="mb-1.5">
          <Tag type="daily" className="h-5 px-2 text-xs" />
        </div>
      )}

      <div className="text-lg font-semibold leading-6 text-ink-900">
        <AutoLink text={note.title} />
      </div>
      <div className="mt-1.5 line-clamp-6 whitespace-pre-line text-body leading-[22px] text-ink-700/80">
        {excerpt}
      </div>
      <div className="mt-2.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
        {format(new Date(note.createdAt), 'M月d日')}
        {note.tags.length > 0 && <span className="ml-2 text-ai-400">#{note.tags[0]}</span>}
      </div>
    </motion.div>
  )
})

/* memo：父级重渲染（选中切换等）时，未变化的便签纸跳过渲染 */
interface StickyWallProps {
  notes: Note[]
  selectedId?: string
  onSelect: (id: string) => void
}

export default function StickyWall({ notes, selectedId, onSelect }: StickyWallProps) {
  // 墙视图瀑布流无法虚拟化：分帧渐进渲染（首帧 36 张 + 每帧 6 张），
  // 避免一次性挂载几百张便签纸卡死首帧；筛选/搜索仍即时全量
  const visible = useProgressiveReveal(notes, 36, 6)
  // 2 列瀑布流：按奇偶分列
  const cols: Note[][] = [[], []]
  visible.forEach((n, i) => cols[i % 2].push(n))
  return (
    <div className="grid grid-cols-2 gap-4 p-4">
      {cols.map((col, ci) => (
        <div key={ci} className="min-w-0">
          {col.map((n, i) => (
            <StickyCard
              key={n.id}
              note={n}
              index={ci + i * 2}
              active={n.id === selectedId}
              onSelect={onSelect}
            />
          ))}
        </div>
      ))}
    </div>
  )
}
