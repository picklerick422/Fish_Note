import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { motion } from 'framer-motion'
import { Star, Volume2 } from 'lucide-react'
import type { ReviewSession, VocabDifficulty, VocabItem } from '@/types'
import { useVocabStore } from '@/store/useVocabStore'
import { speak } from '@/lib/speak'
import { cn } from '@/lib/utils'
import { EASE, ProgressRing } from './ui'
import { DIFF_LABELS } from './vocab'

/** 难度色点（右栏队列预览） */
const DIFF_COLOR: Record<VocabDifficulty, string> = {
  easy: 'var(--ok)',
  medium: 'var(--amber)',
  hard: 'var(--red)',
}

export interface VocabReviewProps {
  /** 初始队列（父组件从会话快照或洗牌构造） */
  queue: VocabItem[]
  /** 恢复会话时的进度快照，null = 新会话 */
  initial?: Pick<ReviewSession, 'idx' | 'correct' | 'wrong' | 'retriedIds' | 'startedAt'> | null
  /** 退出复习（父组件负责保存会话快照） */
  onExit: (snapshot: ReviewSession) => void
  /** 队列全部判定完成 */
  onDone: () => void
}

/** 将毫秒格式化为 分:秒 */
function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const m = Math.floor(total / 60)
  const s = total % 60
  return `${m} 分 ${String(s).padStart(2, '0')} 秒`
}

/**
 * 判定按钮区动画过渡：
 * 出现时（翻牌完成后）高度/透明度延迟 0.42s 展开——翻牌 0.5s 内不抢视线；
 * 收起时（判定瞬间）无延迟立即让位给反馈动画。
 */
const BTN_TRANSITION = (show: boolean) => ({
  height: { delay: show ? 0.42 : 0, duration: 0.3, ease: EASE },
  opacity: { delay: show ? 0.42 : 0, duration: 0.2, ease: EASE },
  y: { delay: show ? 0.42 : 0, duration: 0.25, ease: EASE },
})

/**
 * 闪卡复习模式（词汇页子层级）：
 * - 真 3D 翻转（perspective + preserve-3d + backface）
 * - 判定动画反馈：认识=绿光上移淡出，不认识=红色抖动
 * - 错词回炉：首次答错的词插回队列尾部重练一次（不重复计数）
 * - 队列走完进入小结面板：正确率 / 用时 / 本轮错词清单
 * - 卸载时自动保存会话快照（顶部返回键 / 退出按钮 / 切 tab 均不丢进度）
 */
export default function VocabReview({ queue, initial, onExit, onDone }: VocabReviewProps) {
  const reviewItem = useVocabStore((s) => s.reviewItem)
  const recordTodayReview = useVocabStore((s) => s.recordTodayReview)
  const toggleStar = useVocabStore((s) => s.toggleStar)

  const [items, setItems] = useState<VocabItem[]>(queue)
  const [idx, setIdx] = useState(initial?.idx ?? 0)
  const [flipped, setFlipped] = useState(false)
  const [results, setResults] = useState({ correct: initial?.correct ?? 0, wrong: initial?.wrong ?? 0 })
  const [retried, setRetried] = useState<Set<string>>(() => new Set(initial?.retriedIds ?? []))
  const [feedback, setFeedback] = useState<'correct' | 'wrong' | null>(null)
  const [done, setDone] = useState(false)
  const [firstWrongIds, setFirstWrongIds] = useState<string[]>([])
  const [expandedWrong, setExpandedWrong] = useState<string | null>(null)

  // 首次判定总数 = 去重后的单词数（回炉词会重复出现在队列中，不重复计入）
  const [initialTotal] = useState(() => new Set(queue.map((i) => i.id)).size)
  /** 判定动画期间屏蔽按键与点击，避免连点跳卡 */
  const busy = useRef(false)
  /** 判定动画延迟计时器（退出时清理） */
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [startedAt] = useState(() => initial?.startedAt ?? new Date().toISOString())
  /** 结束时的时间戳（事件中写入，渲染期读取） */
  const [endTime, setEndTime] = useState<number | null>(null)
  /** 右栏用时显示：秒级 tick（渲染期禁止调 Date.now，走 state；结束后停止） */
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (done) return
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [done])

  const current = items[idx]

  /* ── 卸载时保存会话快照（完成路径已由父级清会话，跳过）── */
  const doneRef = useRef(false)
  useEffect(() => { doneRef.current = done }, [done])
  const exitRef = useRef<() => void>(() => {})
  const exit = useCallback(() => {
    if (timer.current) clearTimeout(timer.current)
    onExit({
      queueIds: items.map((i) => i.id),
      retriedIds: [...retried],
      idx,
      correct: results.correct,
      wrong: results.wrong,
      startedAt,
    })
  }, [items, retried, idx, results, startedAt, onExit])
  useEffect(() => { exitRef.current = exit }, [exit])
  useEffect(() => () => { if (!doneRef.current) exitRef.current() }, [])

  /* ── 判定：更新词条 + 统计 + 回炉/推进 ── */
  const judge = useCallback(
    (correct: boolean) => {
      if (!current || busy.current) return
      busy.current = true
      setFeedback(correct ? 'correct' : 'wrong')

      const isFirst = !retried.has(current.id)
      if (isFirst) {
        retried.add(current.id)
        setRetried(new Set(retried))
        setResults((r) => (correct ? { ...r, correct: r.correct + 1 } : { ...r, wrong: r.wrong + 1 }))
        if (!correct) setFirstWrongIds((ids) => [...ids, current.id])
        reviewItem(current.id, correct)
        recordTodayReview(correct)
      } else {
        // 回炉重练的判定：更新词条但不计统计、不再回炉
        reviewItem(current.id, correct)
      }

      // 首次答错 → 插回队列尾部重练一次
      const requeue = isFirst && !correct
      timer.current = setTimeout(() => {
        setFeedback(null)
        let nextItems = items
        if (requeue) {
          nextItems = [...items, current]
          setItems(nextItems)
        }
        setFlipped(false)
        busy.current = false
        if (idx + 1 >= nextItems.length) {
          setEndTime(Date.now())
          setDone(true)
        } else {
          setIdx(idx + 1)
        }
      }, 380)
    },
    [current, items, idx, retried, reviewItem, recordTodayReview],
  )

  /* ── 键盘快捷键：空格/Enter 翻转，←/→ 或 1/2 判定，Esc 退出 ── */
  useEffect(() => {
    if (done) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); exit(); return }
      if (!current) return
      if (!flipped) {
        if (e.key === ' ' || e.key === 'Enter') { e.preventDefault(); setFlipped(true) }
      } else {
        if (e.key === 'ArrowRight' || e.key === '1') { e.preventDefault(); judge(true) }
        else if (e.key === 'ArrowLeft' || e.key === '2') { e.preventDefault(); judge(false) }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [done, flipped, current, judge, exit])

  const answeredTotal = results.correct + results.wrong
  const accuracy = answeredTotal > 0 ? Math.round((results.correct / answeredTotal) * 100) : 100
  const wrongItems = firstWrongIds
    .map((id) => items.find((i) => i.id === id))
    .filter((i): i is VocabItem => Boolean(i))

  /* ═══ 小结面板 ═══ */
  if (done) {
    return (
      <div className="flex min-h-[420px] flex-col items-center justify-center">
        <motion.div
          initial={{ opacity: 0, y: 14 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.3, ease: EASE }}
          className="w-full max-w-[440px] rounded-xl border border-line bg-surface p-6 text-center shadow-card"
        >
          <h3 className="text-xl font-semibold text-ink-900">本轮复习完成</h3>
          <p className="mt-1 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
            共 {answeredTotal} 词 · 用时 {formatDuration((endTime ?? 0) - Date.parse(startedAt))}
          </p>

          <div className="mt-5 flex items-center justify-center gap-8">
            <ProgressRing value={accuracy / 100} size={96} strokeWidth={9} color="var(--ok)">
              <span className="text-2xl font-bold text-ink-900 tabular-nums">{accuracy}%</span>
              <span className="text-2xs text-ink-400">正确率</span>
            </ProgressRing>
            <div className="flex flex-col gap-2 text-left">
              <span className="flex items-center gap-2 text-md text-ok">
                <span className="h-2 w-2 rounded-full bg-ok" />认识 {results.correct}
              </span>
              <span className="flex items-center gap-2 text-md text-red">
                <span className="h-2 w-2 rounded-full bg-red" />不认识 {results.wrong}
              </span>
            </div>
          </div>

          {/* 错词清单：本轮复习最有价值的沉淀 */}
          {wrongItems.length > 0 && (
            <div className="mt-5 text-left">
              <p className="mb-1.5 text-sm font-medium text-ink-700">本轮没记住的词（{wrongItems.length}）</p>
              <div className="max-h-44 space-y-1 overflow-y-auto rounded-md bg-subtle p-2">
                {wrongItems.map((w) => (
                  <div key={w.id}>
                    <button
                      onClick={() => setExpandedWrong((id) => (id === w.id ? null : w.id))}
                      className="flex w-full items-baseline gap-2 rounded px-2 py-1.5 text-left transition-colors hover:bg-line"
                    >
                      <span className="shrink-0 text-md font-semibold text-ink-900">{w.word}</span>
                      {w.phonetic && <span className="shrink-0 text-sm text-ink-400">{w.phonetic}</span>}
                      <span className="min-w-0 flex-1 truncate text-body text-ink-500">{w.meaning}</span>
                    </button>
                    {expandedWrong === w.id && (
                      <p className="mx-2 mb-1.5 text-sm leading-relaxed text-ink-500">
                        {w.exampleSentence ? `"${w.exampleSentence}"` : '暂无例句'}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          <button
            onClick={onDone}
            className="mt-6 w-full rounded-md bg-blue-soft py-2.5 text-md font-medium text-blue transition-opacity hover:opacity-90"
          >
            完成，回到词汇页
          </button>
        </motion.div>
      </div>
    )
  }

  if (!current) return null

  const progress = answeredTotal / Math.max(1, initialTotal)
  /** 后续堆叠卡：当前卡背后露出的待判卡边缘 */
  const stackCards = items.slice(idx + 1, idx + 3)
  /** 队列预览：当前卡之后的所有待判卡（含回炉重练的卡） */
  const upcoming = items.slice(idx + 1)

  /* ═══ 闪卡（宽屏双栏：左闪卡主区 + 右当前词详情，填满宽屏空白）═══ */
  return (
    <div className="flex min-h-[420px] flex-col items-center">
      <motion.div className="grid w-full gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* 左：闪卡主区（窄屏占满单列居中，宽屏占左列） */}
        <motion.div className="flex w-full max-w-[420px] flex-col items-center justify-self-center">
        {/* 进度条：只按首次判定推进 */}
        <div className="h-1.5 w-full overflow-hidden rounded-full bg-subtle">
          <motion.div
            className="h-full rounded-full"
            style={{ background: 'var(--blue)' }}
            animate={{ width: `${Math.min(100, progress * 100)}%` }}
            transition={{ duration: 0.3, ease: EASE }}
          />
        </div>

        {/* 统计 + 当前词信息 */}
        <div className="mt-3 flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1.5 text-body">
          <div className="flex items-center gap-3">
            <span className="rounded-full bg-subtle px-3 py-1 font-medium text-ink-500 tabular-nums">
              {answeredTotal} / {initialTotal}
            </span>
            <span className="flex items-center gap-1 font-medium text-ok">
              <span className="h-1.5 w-1.5 rounded-full bg-ok" />认识 {results.correct}
            </span>
            <span className="flex items-center gap-1 font-medium text-red">
              <span className="h-1.5 w-1.5 rounded-full bg-red" />不认识 {results.wrong}
            </span>
          </div>
          <div className="flex items-center gap-2 text-2xs text-ink-400">
            <span className="rounded-full bg-subtle px-2 py-0.5 font-medium text-ink-500">
              {DIFF_LABELS[current.difficulty]}
            </span>
            <span className="flex items-center gap-0.5" title={`掌握度 ${current.mastery}/5`}>
              {Array.from({ length: 5 }).map((_, i) => (
                <span key={i} className={cn('h-1.5 w-1.5 rounded-full', i < current.mastery ? 'bg-brand-500' : 'bg-line')} />
              ))}
            </span>
            <button
              onClick={() => toggleStar(current.id)}
              aria-label={current.starred ? '取消收藏' : '收藏此词'}
              className={cn('rounded-sm p-0.5 transition-colors hover:text-amber', current.starred ? 'text-amber' : 'text-ink-300')}
            >
              <Star size={13} fill={current.starred ? 'currentColor' : 'none'} />
            </button>
            {(current.reviewCount ?? 0) > 0 && <span>复习 {current.reviewCount} 次</span>}
          </div>
        </div>

        {/* 卡片 + 背后堆叠（抽牌效果：牌堆摊在上方，当前卡完整显示在下方前景，
            牌堆只露上缘 26/36px —— 顶部留 40px 净空给探出的堆叠边） */}
        <div className="relative mt-10 w-full">
          {/* 堆叠卡：顶部向上探出容器（露出牌面上边缘），底部收进主卡之下被实底盖住。
              牌堆层次 = 逐张收窄（bottom 递增）+ 左右错位 + 微旋转 + 透明度递减。
              ⚠️ 偏移/旋转必须走 framer 的 x/rotate 属性——style.transform 字符串会被
              motion 的动画重建覆盖而失效（旧实现里两张卡完全重叠，无堆叠层次）；
              initial={false}：切卡时牌堆直接就位，不重播入场动画，避免每切一张闪烁。 */}
          <div className="pointer-events-none absolute inset-0 z-0" aria-hidden>
            {stackCards.map((next, i) => (
              <motion.div
                key={`stack-${next.id}-${idx + i}`}
                initial={false}
                animate={{
                  opacity: 0.95 - i * 0.25,
                  x: i % 2 === 0 ? -12 * (i + 1) : 12 * (i + 1),
                  rotate: i % 2 === 0 ? -1.6 * (i + 1) : 1.6 * (i + 1),
                }}
                transition={{ duration: 0.3, ease: EASE }}
                className="absolute inset-x-0 rounded-xl border border-line bg-surface shadow-lg"
                style={{ top: -(26 + i * 10), bottom: 26 + i * 10 }}
              />
            ))}
          </div>

          {/* 外层：切卡进入 + 判定反馈动画。必须显式宽度——flex 容器内子项宽度由内容决定，
              而 w-full 遇到「父宽由内容决定」的循环解析会退化为 auto，卡片会塌缩成窄列。
              z-10 盖住背后堆叠卡 */}
          <motion.div
            key={current.id}
            initial={{ opacity: 0, scale: 0.97, rotateY: -8 }}
            animate={
              feedback === 'correct'
                ? { opacity: 0, y: -16, scale: 0.96, rotateY: 0 }
                : feedback === 'wrong'
                  ? { x: [0, -10, 10, -6, 6, 0], opacity: [1, 1, 1, 1, 1, 0.25], rotateY: 0 }
                  : { opacity: 1, y: 0, scale: 1, rotateY: 0 }
            }
            transition={{ duration: 0.35, ease: EASE }}
            style={{ perspective: 1000 }}
            className="relative z-10 w-full"
          >
            {/* 内层：3D 翻转（正反两面同卡镜像）。
                grid 同格重叠：容器宽由外层钳制，高取两面较高者——内容自适应，不会塌缩 */}
            <motion.div
              animate={{ rotateY: flipped ? 180 : 0 }}
              transition={{ duration: 0.5, ease: EASE }}
              style={{ transformStyle: 'preserve-3d' }}
              onClick={() => setFlipped((f) => !f)}
              className={cn(
                'grid w-full cursor-pointer rounded-xl border-2 shadow-lg transition-shadow hover:shadow-xl',
                // 边框用固定深色（不随主题深浅变浅）：正面主题蓝深边、翻面更深蓝边；
                // 反馈态整卡变绿/红，边框同色放大反馈信息。
                // 阴影不用 shadow-card/hover —— 深色下它们带白色外发光，彩底卡边缘会发亮
                feedback === 'correct' ? 'border-ok'
                  : feedback === 'wrong' ? 'border-red'
                    : flipped ? 'border-[#2F4A73]' : 'border-[#3D5D8C]',
              )}
            >
              {/* 正面（主题蓝）：底色铺满整张卡面（此前渐变只在内层 padding 矩形内，
                  外圈透出透明底）——背景移到此层直接占满 grid 区域，白字保证对比度 */}
              <div
                style={{
                  backfaceVisibility: 'hidden',
                  WebkitBackfaceVisibility: 'hidden',
                  background:
                    feedback === 'correct' ? 'var(--ok)'
                      : feedback === 'wrong' ? 'var(--red)'
                        : 'linear-gradient(135deg, #4A6FA5, #3D5D8C)',
                }}
                className="col-start-1 row-start-1 flex min-h-[280px] w-full flex-col items-center overflow-y-auto rounded-xl px-6 py-8"
              >
                <div className="my-auto flex flex-col items-center text-center">
                  <span className="max-w-full break-words text-[44px] font-bold leading-none tracking-tight text-white">
                    {current.word}
                  </span>
                  <span className="mt-3 flex items-center gap-1.5 text-md text-white/75">
                    <button
                      onClick={(e) => { e.stopPropagation(); speak(current.word) }}
                      aria-label={`朗读 ${current.word}`}
                      className="rounded-sm p-0.5 text-white/70 transition-colors hover:text-white"
                    >
                      <Volume2 size={15} />
                    </button>
                    {current.phonetic && <span>{current.phonetic}</span>}
                  </span>
                  <span className="mt-6 text-sm leading-[18px] tracking-[0.02em] text-white/60">
                    点击翻转查看释义 · 空格键翻转
                  </span>
                </div>
              </div>

              {/* 背面（主题深蓝，镜像 180°，翻面后颜色加深区分正反）。my-auto 居中：内容超高时 auto margin 塌缩为 0，顶部仍可滚动到 */}
              <div
                style={{
                  backfaceVisibility: 'hidden',
                  WebkitBackfaceVisibility: 'hidden',
                  transform: 'rotateY(180deg)',
                  background:
                    feedback === 'correct' ? 'var(--ok)'
                      : feedback === 'wrong' ? 'var(--red)'
                        : 'linear-gradient(135deg, #3D5D8C, #2F4A73)',
                }}
                className="col-start-1 row-start-1 flex min-h-[280px] w-full flex-col items-center overflow-y-auto rounded-xl px-6 py-8"
              >
                <div className="my-auto flex flex-col items-center px-2 text-center">
                  <span className="text-md font-semibold text-white/85">{current.word}</span>
                  <p className="mt-2 text-[20px] font-semibold leading-relaxed text-white">{current.meaning}</p>
                  {current.exampleSentence && (
                    <p className="mt-3 max-w-sm text-body leading-relaxed italic text-white/80">
                      "{current.exampleSentence}"
                    </p>
                  )}
                  {current.exampleTranslation && (
                    <p className="mt-2 max-w-sm text-body leading-relaxed text-white/70">
                      {current.exampleTranslation}
                    </p>
                  )}
                </div>
              </div>
            </motion.div>
          </motion.div>
        </div>

        {/* 判定按钮：常驻渲染 + height 0↔auto 动画。
            按钮区出现/消失时父卡片高度随之平滑伸缩（真实高度动画，不依赖 layout FLIP）。
            堆叠卡只向上探出，不再遮挡下方按钮区，无需定位提升 */}
        <motion.div
          initial={false}
          animate={{
            height: flipped && !feedback ? 'auto' : 0,
            opacity: flipped && !feedback ? 1 : 0,
            y: flipped && !feedback ? 0 : 8,
          }}
          transition={BTN_TRANSITION(Boolean(flipped && !feedback))}
          className="overflow-hidden"
        >
          <div className="mt-5 flex items-center justify-center gap-3">
            <button
              onClick={() => judge(false)}
              className="flex items-center gap-1.5 rounded-md bg-red-soft px-6 py-2.5 text-md font-medium text-red transition-opacity hover:opacity-90"
            >
              不认识<span className="text-sm opacity-60">←</span>
            </button>
            <button
              onClick={() => judge(true)}
              className="flex items-center gap-1.5 rounded-md bg-ok-soft px-6 py-2.5 text-md font-medium text-ok transition-opacity hover:opacity-90"
            >
              认识<span className="text-sm opacity-60">→</span>
            </button>
          </div>
        </motion.div>

        {/* 快捷键提示卡 */}
        <div className="mt-4 flex flex-wrap items-center justify-center gap-x-4 gap-y-1.5 rounded-md bg-subtle px-4 py-2.5 text-sm text-ink-500">
          <span className="flex items-center gap-1.5"><Kbd>空格</Kbd>翻转</span>
          <span className="flex items-center gap-1.5"><Kbd>←</Kbd>不认识</span>
          <span className="flex items-center gap-1.5"><Kbd>→</Kbd>认识</span>
          <span className="flex items-center gap-1.5"><Kbd>Esc</Kbd>退出</span>
        </div>

        <button
          onClick={exit}
          className="mt-3 text-sm text-ink-400 transition-colors hover:text-ink-700 hover:underline"
        >
          退出复习（进度已保存）
        </button>
        </motion.div>

        {/* 右：复习情报面板（lg+ 显示）。
            只展示进度/统计/队列预览与当前词题目，不显示释义例句——答案留给翻牌验证 */}
        <div className="hidden items-start lg:block">
          <div className="rounded-xl border border-line bg-surface p-5 shadow-card">
            <div className="flex items-center justify-between gap-2">
              <span className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">本轮进度</span>
              <span className="rounded-full bg-subtle px-2 py-0.5 text-2xs font-medium text-ink-500 tabular-nums">
                {answeredTotal} / {initialTotal}
              </span>
            </div>
            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-subtle">
              <motion.div
                className="h-full rounded-full"
                style={{ background: 'var(--blue)' }}
                animate={{ width: `${Math.min(100, progress * 100)}%` }}
                transition={{ duration: 0.3, ease: EASE }}
              />
            </div>
            <div className="mt-3 flex items-center justify-between gap-2 text-body">
              <span className="font-medium text-ok">认识 {results.correct}</span>
              <span className="text-ink-400 tabular-nums">正确率 {accuracy}%</span>
              <span className="font-medium text-red">不认识 {results.wrong}</span>
            </div>
            <p className="mt-1.5 text-2xs text-ink-400 tabular-nums">已用时 {formatDuration(now - Date.parse(startedAt))}</p>

            {/* 当前词：题目本身，不含答案 */}
            <div className="mt-4 border-t border-line pt-4">
              <p className="text-2xs text-ink-400">当前词 · {DIFF_LABELS[current.difficulty]}</p>
              <div className="mt-1.5 flex items-center gap-2">
                <h3 className="min-w-0 truncate text-lg font-semibold leading-none text-ink-900">{current.word}</h3>
                {current.phonetic && <span className="shrink-0 text-sm text-ink-400">{current.phonetic}</span>}
                <button
                  onClick={() => speak(current.word)}
                  aria-label={`朗读 ${current.word}`}
                  className="ml-auto shrink-0 rounded-sm p-0.5 text-ink-300 transition-colors hover:text-ink-700"
                >
                  <Volume2 size={15} />
                </button>
              </div>
            </div>

            {/* 队列预览：纯单词名，方便预判剩余量（回炉词重复出现并标注） */}
            <div className="mt-4 border-t border-line pt-4">
              <p className="text-2xs text-ink-400">接下来 · {upcoming.length} 张</p>
              <div className="mt-2 max-h-40 space-y-1 overflow-y-auto pr-1">
                {upcoming.map((w, i) => (
                  <div key={`${w.id}-${i}`} className="flex items-center gap-2 rounded px-1.5 py-1 text-body">
                    <span
                      className="h-1.5 w-1.5 shrink-0 rounded-full"
                      style={{ background: DIFF_COLOR[w.difficulty] }}
                    />
                    <span className="min-w-0 flex-1 truncate text-ink-700">{w.word}</span>
                    {retried.has(w.id) && (
                      <span className="shrink-0 rounded-full bg-red-soft px-1.5 py-0.5 text-2xs font-medium text-red">
                        回炉
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      </motion.div>
    </div>
  )
}

/** 键位样式小块 */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded border border-line bg-surface px-1.5 py-0.5 font-mono text-2xs text-ink-600">
      {children}
    </kbd>
  )
}
