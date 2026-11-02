import { addDays, differenceInCalendarDays, differenceInHours, format, isValid, parse } from 'date-fns'

export const WEEKDAYS_CN = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

/** 日期键格式（本地时区的 yyyy-MM-dd），计划/摘要按天归档统一用它 */
export const DATE_KEY_FORMAT = 'yyyy-MM-dd'

/**
 * 本地日期键（yyyy-MM-dd）。
 * ⚠ 不要用 `new Date().toISOString().slice(0, 10)`：那是 UTC 口径，东八区凌晨会算成前一天。
 */
export function dateKey(d: Date = new Date()): string {
  return format(d, DATE_KEY_FORMAT)
}

/** 日期键 → 本地 00:00 的 Date；非法输入回退到今天 */
export function parseDateKey(key: string): Date {
  const d = parse(key, DATE_KEY_FORMAT, new Date())
  return isValid(d) ? d : new Date()
}

/** 日期键加减天数（跨月/跨年安全） */
export function addDaysToKey(key: string, days: number): string {
  return dateKey(addDays(parseDateKey(key), days))
}

/** 两个日期键相差的天数（a - b，正数表示 a 更晚） */
export function diffDaysByKey(a: string, b: string): number {
  return differenceInCalendarDays(parseDateKey(a), parseDateKey(b))
}

/**
 * 计划/摘要头部用的日期标题：今天 / 昨天 / 明天 / M月d日 周X。
 * 「今天/昨天/明天」之外一律带完整月日与星期，方便左右切换时确认在看哪天。
 */
export function planDateLabel(key: string): string {
  const d = parseDateKey(key)
  const now = new Date()
  const delta = differenceInCalendarDays(d, now)
  if (delta === 0) return '今天'
  if (delta === -1) return '昨天'
  if (delta === 1) return '明天'
  return `${format(d, 'M月d日')} ${WEEKDAYS_CN[d.getDay()]}`
}


/** 列表用相对时间：刚刚 / N 小时前 / 昨天 HH:mm / N 天前 / M月d日 */
export function relTime(iso: string): string {
  const date = new Date(iso)
  const now = new Date()
  const days = differenceInCalendarDays(now, date)
  if (days === 0) {
    const hours = differenceInHours(now, date)
    if (hours < 1) return '刚刚'
    return `${hours} 小时前`
  }
  if (days === 1) return `昨天 ${format(date, 'HH:mm')}`
  if (days < 7) return `${days} 天前`
  return format(date, 'M月d日')
}

/** 正文字数（去除 Markdown 标记与空白） */
export function wordCount(markdown: string): number {
  return markdown.replace(/[#>*`\-|[\]()~]/g, '').replace(/\s/g, '').length
}

/** 判断 ISO 字符串是否为本地时区的「今天」（与 slice(0,10) 的 UTC 口径区分） */
export function isToday(iso: string): boolean {
  const d = new Date(iso)
  const now = new Date()
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate()
}

/** 按时段问候语 */
export function greetingByHour(hour: number): string {
  if (hour < 6) return '夜深了'
  if (hour < 12) return '早上好'
  if (hour < 18) return '下午好'
  if (hour < 23) return '晚上好'
  return '夜深了'
}
