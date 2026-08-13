import { useState } from 'react'
import { motion } from 'framer-motion'
import { BookOpenText, Headphones } from 'lucide-react'
import { cn } from '@/lib/utils'
import type { WereadBook } from '@/types'

/**
 * 书架单本：3D 书本卡片（封面 + 右侧书页块 + 书脊阴影）。
 * 封面加载失败回退到「墨色渐变 + 衬线书名」占位。底部叠阅读进度细条 + 笔记数角标。
 */
export default function BookCard({ book, index, onOpen }: { book: WereadBook; index: number; onOpen: (id: string) => void }) {
  const [coverFailed, setCoverFailed] = useState(false)
  const noteCount = book.highlights.length + book.reviews.length
  const isAlbum = book.type === 'album'
  const hasContent = book.highlights.length > 0 || book.reviews.length > 0

  return (
    <motion.article
      initial={{ y: 18, opacity: 0 }}
      animate={{ y: 0, opacity: 1 }}
      transition={{ delay: Math.min(index * 0.04, 0.6), duration: 0.4, ease: [0.16, 1, 0.3, 1] }}
      className="group cursor-pointer select-none"
      onClick={() => onOpen(book.id)}
    >
      {/* 书封：2:3 近似比例，右侧书页块 + 左书脊，hover 抬升微倾 */}
      <div
        className="relative aspect-[3/4.4] w-full transition-transform duration-300 ease-out-emphasized"
        style={{ perspective: '800px', transform: 'rotateY(0deg)' }}
      >
        <div
          className={cn(
            'relative h-full w-full overflow-hidden rounded-r-md shadow-card transition-all duration-300 ease-out-emphasized',
            'group-hover:-translate-y-1.5 group-hover:shadow-hover',
          )}
          style={{ transformStyle: 'preserve-3d' }}
        >
          {/* 封面图 / 占位 */}
          {book.cover && !coverFailed ? (
            <img
              src={book.cover}
              alt={book.title}
              loading="lazy"
              draggable={false}
              onError={() => setCoverFailed(true)}
              className="absolute inset-0 h-full w-full object-cover"
            />
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-gradient-to-br from-brand-400 to-brand-700 px-3 text-center">
              <BookOpenText size={22} className="text-white/70" />
              <span className="reading-serif line-clamp-3 text-sm leading-snug text-white">{book.title}</span>
            </div>
          )}

          {/* 右侧书页块 */}
          <div className="book-page-edge absolute inset-y-0 right-0 w-[7px]" />
          {/* 左书脊阴影 */}
          <div className="book-spine absolute inset-y-0 left-0 w-[5px]" />

          {/* 有声书标签 */}
          {isAlbum && (
            <span className="absolute left-1.5 top-1.5 flex items-center gap-0.5 rounded-sm bg-black/55 px-1.5 py-0.5 text-2xs font-medium text-white backdrop-blur-sm">
              <Headphones size={9} />
              有声书
            </span>
          )}

          {/* 笔记数角标 */}
          {hasContent && (
            <span className="absolute right-1 top-1 rounded-sm bg-black/55 px-1.5 py-0.5 text-2xs font-medium tabular-nums text-white backdrop-blur-sm">
              {noteCount} 笔记
            </span>
          )}
        </div>
      </div>

      {/* 底部：书名 + 作者 + 进度细条 */}
      <div className="mt-2.5">
        <h3 className="reading-serif truncate text-md font-semibold leading-5 text-ink-900">{book.title}</h3>
        <p className="truncate text-sm leading-[16px] text-ink-400">{book.author}</p>
        <div className="mt-1.5 flex items-center gap-2">
          <div className="h-[3px] flex-1 overflow-hidden rounded-full bg-subtle dark:bg-line">
            <div
              className="h-full rounded-full bg-brand-500 transition-[width] duration-500"
              style={{ width: `${book.progress}%` }}
            />
          </div>
          <span className="font-display text-2xs tabular-nums text-ink-400">{book.progress}%</span>
        </div>
      </div>
    </motion.article>
  )
}
