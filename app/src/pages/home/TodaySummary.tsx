import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { innerEnter } from '@/lib/motion'
import { Check, Flag, TriangleAlert, type LucideIcon } from 'lucide-react'
import CountUp from '@/components/shared/CountUp'
import { format } from 'date-fns'
import { buildDigestForDate } from '@/lib/dailyDigest'
import { dateKey, parseDateKey } from '@/lib/date'
import { useNotesStore } from '@/store/useNotesStore'
import type { DailyDigest } from '@/types'
import DateSwitcher from './DateSwitcher'

const COLS: Array<{
  key: keyof DailyDigest
  title: string
  icon: LucideIcon
  color: string
  bg: string
}> = [
  { key: 'done', title: '完成事项', icon: Check, color: 'var(--brand-500)', bg: 'var(--brand-50)' },
  { key: 'issues', title: '问题记录', icon: TriangleAlert, color: 'var(--amber)', bg: 'var(--amber-soft)' },
  // 第三列不再是「明日计划」：按日期切换后它表示这一天要做的事
  // （该日绑定的未完成计划条目 + 前一日日报里写下的明日计划），见 lib/dailyDigest.ts
  { key: 'plans', title: '计划', icon: Flag, color: 'var(--ai-500)', bg: 'var(--ai-50)' },
]

function DigestColumn({
  col,
  items,
  index,
  flash,
  empty,
}: {
  col: (typeof COLS)[number]
  items: string[]
  index: number
  flash: boolean
  empty: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const shown = expanded ? items : items.slice(0, 3)
  const extra = items.length - 3

  return (
    <div className="min-w-0 flex-1 px-5 first:pl-0 last:pr-0">
      <div className="flex items-center gap-2">
        <span className="flex h-6 w-6 items-center justify-center rounded-full" style={{ background: col.bg }}>
          <col.icon size={13} style={{ color: col.color }} strokeWidth={2.5} />
        </span>
        <span className="text-body font-medium text-ink-700">{col.title}</span>
      </div>

      {empty ? (
        <div className="mt-4 flex flex-col items-start gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-full border border-dashed border-line-strong" />
          <span className="text-sm text-ink-400">待记录</span>
        </div>
      ) : (
        <>
          <motion.span
            animate={flash ? { backgroundColor: ['var(--brand-100)', 'transparent'] } : {}}
            transition={{ duration: 0.6 }}
            className="mt-3 inline-block rounded-sm px-1"
          >
            <span className="tnum font-display text-5xl font-bold leading-8 text-ink-900">
              <CountUp value={items.length} duration={800} delay={index * 0.15} separator={false} />
            </span>
          </motion.span>
          <div className="mt-2.5 flex flex-col gap-1.5">
            <AnimatePresence initial={false}>
              {shown.map((item, i) => (
                <motion.div
                  key={item}
                  {...innerEnter(i + 1)}
                  className="flex min-w-0 items-start gap-2"
                >
                  <span className="mt-[6px] h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: col.color }} />
                  {/* 不截断：摘要要能看全，长条目自动换行 */}
                  <span className="break-words text-sm leading-[18px] text-ink-500">{item}</span>
                </motion.div>
              ))}
            </AnimatePresence>
            {extra > 0 && (
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="self-start text-sm font-medium text-brand-600 hover:underline"
              >
                {expanded ? '收起' : `+${extra} 更多`}
              </button>
            )}
          </div>
        </>
      )}
    </div>
  )
}

/**
 * R4 · 摘要：完成 / 问题 / 计划 三栏。
 * 数据按「查看日期」取（与计划卡共享同一个 date）：完成/问题来自该日创建的日报便签，
 * 计划来自该日未完成计划条目 + 前一天日报里的明日计划。
 */
export default function TodaySummary({
  date,
  onChangeDate,
}: {
  /** 查看日期（yyyy-MM-dd 本地日期键，由 Home 持有并与计划卡共享） */
  date: string
  onChangeDate: (d: string) => void
}) {
  const navigate = useNavigate()
  const notes = useNotesStore((s) => s.notes)
  const isToday = date === dateKey()
  const digest = useMemo(() => buildDigestForDate(notes, date), [notes, date])
  const isEmpty = digest.done.length === 0 && digest.issues.length === 0 && digest.plans.length === 0

  // 保存成功 → 对应列数字 +1 绿色闪烁（订阅 store 外部事件驱动）。
  // effect 依赖 date：切换日期时重建基线，否则会拿上一天的计数做差、误闪一列
  const [flashCol, setFlashCol] = useState<keyof DailyDigest | null>(null)
  useEffect(() => {
    const countsOf = () => {
      const d = buildDigestForDate(useNotesStore.getState().notes, date)
      return [d.done.length, d.issues.length, d.plans.length]
    }
    let prev = countsOf()
    const unsub = useNotesStore.subscribe(() => {
      const curr = countsOf()
      const keys: Array<keyof DailyDigest> = ['done', 'issues', 'plans']
      for (let i = 0; i < 3; i++) {
        if (curr[i] > prev[i]) {
          setFlashCol(keys[i])
          break
        }
      }
      prev = curr
    })
    return unsub
  }, [date])
  useEffect(() => {
    if (!flashCol) return
    const t = setTimeout(() => setFlashCol(null), 700)
    return () => clearTimeout(t)
  }, [flashCol])

  return (
    <motion.section
      {...innerEnter(3)}
      className="col-span-12 flex flex-col rounded-xl border border-line bg-surface p-6 shadow-card xl:col-span-7"
    >
      <div className="flex shrink-0 items-center justify-between">
        <div className="flex items-center gap-3">
          <h3 className="text-xl font-semibold leading-6 text-ink-900">摘要</h3>
          <DateSwitcher date={date} onChange={onChangeDate} />
        </div>
        {!isEmpty && (
          <button
            type="button"
            onClick={() => navigate('/reports')}
            className="rounded-sm px-2 py-1 text-body text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900"
          >
            查看 {format(parseDateKey(date), 'M月d日')} 报告
          </button>
        )}
      </div>

      {/* key=date：切换日期时内容做一次轻微的淡入 + 上移，明确「已经换了另一天」 */}
      <motion.div
        key={date}
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.18, ease: [0.16, 1, 0.3, 1] }}
        className="flex flex-1 items-center divide-x divide-line"
      >
        {isEmpty ? (
          isToday ? (
            <div className="flex flex-1 items-center justify-center px-4 py-4">
              <p className="text-center text-body leading-5 text-ai-500">
                在上方快速记录，AI 帮你生成这一天的摘要 ✦
              </p>
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center gap-2 py-4">
              <span className="flex h-10 w-10 items-center justify-center rounded-full border border-dashed border-line-strong">
                <Flag size={16} className="text-ink-300" />
              </span>
              <p className="text-center text-body leading-5 text-ink-400">
                {format(parseDateKey(date), 'M月d日')}还没有留下摘要记录
              </p>
            </div>
          )
        ) : (
          COLS.map((col, i) => (
            <DigestColumn
              key={col.key}
              col={col}
              items={digest[col.key]}
              index={i}
              flash={flashCol === col.key}
              empty={digest[col.key].length === 0}
            />
          ))
        )}
      </motion.div>
    </motion.section>
  )
}
