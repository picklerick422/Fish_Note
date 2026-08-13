/** 读书模块展示格式化：微信读书回包多为 Unix 秒、阅读时长秒、百分制评分。 */

/** Unix 秒 → 展示日期（跨年显示年份，否则 M月d日）；0/空返回空串 */
export function unixToDate(sec: number | undefined): string {
  if (!sec) return ''
  const d = new Date(sec * 1000)
  const now = new Date()
  const mmdd = `${d.getMonth() + 1}月${d.getDate()}日`
  return d.getFullYear() === now.getFullYear() ? mmdd : `${d.getFullYear()}年${mmdd}`
}

/** 阅读时长（秒）→ 「X小时Y分钟」/「Y分钟」 */
export function formatReadingTime(sec: number): string {
  if (!sec) return '0 分钟'
  const m = Math.round(sec / 60)
  if (m < 60) return `${m} 分钟`
  const h = Math.floor(m / 60)
  const r = m % 60
  return r ? `${h} 小时 ${r} 分钟` : `${h} 小时`
}

/** 百分制评分（20/40/60/80/100）→ 星级字符串；0 返回空串 */
export function starsFromScore(score: number | undefined): string {
  if (!score) return ''
  return '★★★★★'.slice(0, Math.max(1, Math.round(score / 20)))
}

/** 星级展示用数字（1-5，用于 aria 与文本），score 0 返回 0 */
export function starLevel(score: number | undefined): number {
  return Math.max(0, Math.round((score ?? 0) / 20))
}
