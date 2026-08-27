/**
 * 埋点轻量层 — PR-A 度量：分类准确率 + 报表采纳率。
 * 存 sg-metrics（独立于主 store，避免污染 data-version），浏览器可导出分析。
 * 分类准确率 = 1 - 纠错率；纠错指用户在自动分类后 10 分钟内手动改标签/标题导致分类变化。
 * 报表采纳率 = 真实保存的报表 / 生成尝试总数（含本地兜底）。
 */

export interface MetricsState {
  reportAttempts: number // 生成尝试（AI+本地）
  reportAdopted: number  // 用户点“保存到报告中心”的次数
  reportLocalFallback: number
  categoryAutoTotal: number // 自动打标总数
  categoryCorrected: number // 用户纠错数（粗略：手动改 tags 时若触发重分类且类别不同）
  updatedAt: string
}

const KEY = 'sg-metrics'
const empty: MetricsState = {
  reportAttempts: 0,
  reportAdopted: 0,
  reportLocalFallback: 0,
  categoryAutoTotal: 0,
  categoryCorrected: 0,
  updatedAt: new Date().toISOString(),
}

function load(): MetricsState {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return { ...empty }
    const p = JSON.parse(raw) as Partial<MetricsState>
    return { ...empty, ...p }
  } catch { /* ignore */ return { ...empty } }
}
function save(s: MetricsState) {
  s.updatedAt = new Date().toISOString()
  try { localStorage.setItem(KEY, JSON.stringify(s)) } catch { /* ignore */ }
  try { window.dispatchEvent(new CustomEvent('fishnote:metrics', { detail: s })) } catch { /* ignore */ }
}

export function trackReportAttempt(isFallback: boolean) {
  const m = load()
  m.reportAttempts += 1
  if (isFallback) m.reportLocalFallback += 1
  save(m)
}
export function trackReportAdopted() {
  const m = load()
  m.reportAdopted += 1
  save(m)
}
export function trackCategoryAuto() {
  const m = load()
  m.categoryAutoTotal += 1
  save(m)
}
export function trackCategoryCorrected() {
  const m = load()
  m.categoryCorrected += 1
  save(m)
}
export function getMetrics(): MetricsState { return load() }
export function resetMetrics() { save({ ...empty }) }
