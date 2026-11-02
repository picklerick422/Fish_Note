// GENERATED from FishNotePhone/entry/src/main/ets/core/util/DateUtil.ets @ sha256:d739c118b6a77d31bb581112e4cb0115fabaa95888a788947060146e8f104fab
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 日期工具（纯逻辑，ArkTS/TS 双兼容，无 @kit 依赖）
 */

function pad2(n: number): string {
  return n < 10 ? '0' + n.toString() : n.toString()
}

/** 当前时间 ISO 字符串 */
export function nowIso(): string {
  return new Date().toISOString()
}

/** 毫秒时间戳 → ISO */
export function isoOf(ms: number): string {
  return new Date(ms).toISOString()
}

/** 本地日期 key：YYYY-MM-DD */
export function dayKeyOf(ms: number): string {
  const d: Date = new Date(ms)
  return d.getFullYear().toString() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate())
}

/** ISO 字符串 → 本地日期 key */
export function dayKey(iso: string): string {
  const ms: number = Date.parse(iso)
  if (isNaN(ms)) {
    return ''
  }
  return dayKeyOf(ms)
}

/** 今天日期 key */
export function todayKey(): string {
  return dayKeyOf(Date.now())
}

/** 当天 00:00 的毫秒时间戳 */
export function startOfDayMs(ms: number): number {
  const d: Date = new Date(ms)
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/** 加 n 天（n 可为负） */
export function addDaysMs(ms: number, n: number): number {
  return ms + n * 86400000
}

/** 最近 n 天的日期 key（从早到晚，含今天） */
export function lastNDayKeys(n: number): string[] {
  const out: string[] = []
  const base: number = startOfDayMs(Date.now())
  for (let i = n - 1; i >= 0; i--) {
    out.push(dayKeyOf(addDaysMs(base, -i)))
  }
  return out
}

/** 是否今天 */
export function isToday(iso: string): boolean {
  return dayKey(iso) === todayKey()
}

/** 是否本周（周一为一周起点） */
export function isThisWeek(iso: string): boolean {
  const ms: number = Date.parse(iso)
  if (isNaN(ms)) {
    return false
  }
  const start: number = weekStartMs(Date.now())
  return ms >= start && ms < start + 7 * 86400000
}

/** 本周一 00:00 毫秒 */
export function weekStartMs(ms: number): number {
  const d: Date = new Date(ms)
  const dow: number = d.getDay() === 0 ? 7 : d.getDay()
  return startOfDayMs(ms) - (dow - 1) * 86400000
}

/** 两个日期 key 之间相差天数（b - a） */
export function daysBetweenKey(a: string, b: string): number {
  const ma: number = Date.parse(a + 'T00:00:00')
  const mb: number = Date.parse(b + 'T00:00:00')
  if (isNaN(ma) || isNaN(mb)) {
    return 0
  }
  return Math.round((mb - ma) / 86400000)
}

/** 格式化为指定模板：yyyy / MM / dd / HH / mm */
export function formatDate(iso: string, pattern: string): string {
  const ms: number = Date.parse(iso)
  if (isNaN(ms)) {
    return ''
  }
  const d: Date = new Date(ms)
  let out: string = pattern
  out = out.split('yyyy').join(d.getFullYear().toString())
  out = out.split('MM').join(pad2(d.getMonth() + 1))
  out = out.split('dd').join(pad2(d.getDate()))
  out = out.split('HH').join(pad2(d.getHours()))
  out = out.split('mm').join(pad2(d.getMinutes()))
  return out
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / 昨天 / MM-dd */
export function formatRelative(iso: string): string {
  const ms: number = Date.parse(iso)
  if (isNaN(ms)) {
    return ''
  }
  const diff: number = Date.now() - ms
  if (diff < 60000) {
    return '刚刚'
  }
  if (diff < 3600000) {
    return Math.floor(diff / 60000).toString() + ' 分钟前'
  }
  if (diff < 86400000 && dayKey(iso) === todayKey()) {
    return Math.floor(diff / 3600000).toString() + ' 小时前'
  }
  const dk: string = dayKey(iso)
  const today: string = todayKey()
  if (daysBetweenKey(dk, today) === 1) {
    return '昨天'
  }
  if (daysBetweenKey(dk, today) < 7) {
    return formatDate(iso, 'MM-dd')
  }
  return formatDate(iso, 'yyyy-MM-dd')
}

/** 连续记录天数（dayKeys 为任意顺序的日期 key 列表，从今天或昨天开始往回数） */
export function streakDays(dayKeys: string[]): number {
  if (dayKeys.length === 0) {
    return 0
  }
  const set: Set<string> = new Set<string>()
  for (let i = 0; i < dayKeys.length; i++) {
    set.add(dayKeys[i])
  }
  const today: string = todayKey()
  let cursor: string = today
  if (!set.has(today)) {
    const ms: number = startOfDayMs(Date.now())
    const yk: string = dayKeyOf(addDaysMs(ms, -1))
    if (!set.has(yk)) {
      return 0
    }
    cursor = yk
  }
  let count: number = 0
  let ms2: number = Date.parse(cursor + 'T00:00:00')
  while (true) {
    const k: string = dayKeyOf(ms2)
    if (!set.has(k)) {
      break
    }
    count = count + 1
    ms2 = addDaysMs(ms2, -1)
  }
  return count
}

/** 报告日期范围文案 */
export function rangeText(fromIso: string, toIso: string): string {
  const a: string = formatDate(fromIso, 'MM-dd')
  const b: string = formatDate(toIso, 'MM-dd')
  if (a === b) {
    return a
  }
  return a + ' ~ ' + b
}

/** 一天中的问候语 */
export function greeting(): string {
  const h: number = new Date().getHours()
  if (h < 6) {
    return '夜深了'
  }
  if (h < 11) {
    return '早上好'
  }
  if (h < 14) {
    return '中午好'
  }
  if (h < 18) {
    return '下午好'
  }
  return '晚上好'
}
