/**
 * 首页「计划 / 摘要」共用的页面级查看日期控件：‹ 10月27日 周二 · 明天 ›。
 *
 * 两张卡共享同一个 viewDate（Home 持有），所以在哪张卡上翻日期另一张都会同步。
 * 交互：左右箭头逐天；点中间打开令牌化 DatePicker（原生 input[type=date] 的日历由
 * 浏览器绘制、不随主题，深色下一定是白底，已整体替换）；非今天时右侧出现「回到今天」。
 * 不做前后边界：允许翻到未来日期（未来日期的摘要展示空态）。
 */
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { format } from 'date-fns'
import { addDaysToKey, dateKey, diffDaysByKey, parseDateKey, WEEKDAYS_CN } from '@/lib/date'
import DatePicker from '@/components/shared/DatePicker'
import { cn } from '@/lib/utils'

const STEP_BTN =
  'flex h-7 w-7 shrink-0 items-center justify-center rounded-sm text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900'

/**
 * 与 h3（text-xl font-semibold）同排：文字略小、弱化，但点击区保持 h-7 便于点按。
 * 去掉 DatePicker 默认触发按钮的边框与底色，保持原来的纯文本手感。
 */
const DATE_BTN =
  'tnum h-7 border-0 bg-transparent px-2 text-body font-medium text-ink-500 hover:bg-subtle hover:text-ink-900'

/** 相对日期：只在与今天相差 -1/0/1 时补「昨天/今天/明天」，再远就只显示月日+星期 */
const RELATIVE_LABEL: Record<string, string> = { '-1': '昨天', '0': '今天', '1': '明天' }

export default function DateSwitcher({
  date,
  onChange,
  className,
}: {
  /** 当前查看日期（yyyy-MM-dd 本地日期键） */
  date: string
  onChange: (d: string) => void
  className?: string
}) {
  const today = dateKey()
  const d = parseDateKey(date)
  const delta = diffDaysByKey(date, today)
  const relative = RELATIVE_LABEL[String(delta)]
  const label = `${format(d, 'M月d日')} ${WEEKDAYS_CN[d.getDay()]}${relative ? ` · ${relative}` : ''}`

  const step = (days: number) => onChange(addDaysToKey(date, days))

  return (
    <div
      className={cn('flex items-center gap-0.5', className)}
      onKeyDown={(e) => {
        // 焦点在 DatePicker 面板里时，方向键/Enter 归它自己处理（它已 preventDefault）
        if (e.defaultPrevented) return
        if (e.key === 'ArrowLeft') {
          e.preventDefault()
          step(-1)
        } else if (e.key === 'ArrowRight') {
          e.preventDefault()
          step(1)
        }
      }}
    >
      <button type="button" aria-label="前一天" title="前一天" className={STEP_BTN} onClick={() => step(-1)}>
        <ChevronLeft size={15} />
      </button>

      <DatePicker
        value={date}
        onChange={onChange}
        label={label}
        ariaLabel="选择日期"
        triggerClassName={DATE_BTN}
      />

      <button type="button" aria-label="后一天" title="后一天" className={STEP_BTN} onClick={() => step(1)}>
        <ChevronRight size={15} />
      </button>

      {date !== today && (
        <button
          type="button"
          aria-label="回到今天"
          onClick={() => onChange(today)}
          className="ml-1 h-7 rounded-sm px-2 text-sm text-ink-400 transition-colors hover:bg-subtle hover:text-ink-900"
        >
          回到今天
        </button>
      )}
    </div>
  )
}
