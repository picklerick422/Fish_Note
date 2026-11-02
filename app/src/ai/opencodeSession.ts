/**
 * OpenCode Go / Zen 网关适配。
 *
 * 官方要求客户端「为每个会话发送稳定的 x-opencode-session」，用于路由亲和与 prompt 缓存；
 * 缺失时网关返回 400 MissingSessionID（"cannot be routed efficiently"），请求直接失败。
 * 浏览器 fetch 无法自定义 User-Agent（forbidden header），因此这里只补会话头。
 *
 * 会话 id 按「用途」分桶持久化：同一桶内始终复用同一个 id（稳定才有缓存收益），
 * 不同桶互不干扰（自动记录的 Vision 与对话各自成会话）。
 */

const SESSION_KEY_PREFIX = 'sg-ai-session-'

/** 该 baseURL 是否指向 OpenCode 网关（只有它需要 x-opencode-session） */
export function isOpenCodeGateway(baseURL: string): boolean {
  try {
    const host = new URL(baseURL).hostname.toLowerCase()
    return host === 'opencode.ai' || host.endsWith('.opencode.ai')
  } catch {
    // baseURL 尚未填成合法 URL 时退化为字符串匹配，避免设置页测试直接炸掉
    return /opencode\.ai/i.test(baseURL)
  }
}

/** 生成一个会话 id（优先 UUID；file:// 等环境降级到随机串） */
function newSessionId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const bytes = crypto.getRandomValues(new Uint8Array(16))
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
    }
  } catch { /* 继续降级 */ }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * 取（必要时生成并持久化）某用途的稳定会话 id。
 * 持久化保证跨刷新/重启稳定；写入失败时返回内存兜底值，不影响请求发出。
 */
export function getOpenCodeSessionId(scope = 'default'): string {
  const key = `${SESSION_KEY_PREFIX}${scope}`
  try {
    const existing = localStorage.getItem(key)
    if (existing) return existing
    const id = newSessionId()
    localStorage.setItem(key, id)
    return id
  } catch {
    return 'fishnote'
  }
}

/**
 * 统一的 AI 请求头。
 * opencode 网关额外附带稳定的 x-opencode-session；其他供应商保持原样
 * （不向第三方网关发送无关注解）。
 */
export function buildAIHeaders(
  baseURL: string,
  apiKey: string,
  scope = 'default',
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
  }
  if (isOpenCodeGateway(baseURL)) {
    headers['x-opencode-session'] = getOpenCodeSessionId(scope)
  }
  return headers
}
