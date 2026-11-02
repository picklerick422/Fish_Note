/**
 * 写盘失败重试策略（P0 止血，对应审计缺陷 A4）。
 *
 * 现状：`persistStorage.flush()` 写入失败只 console.error + toast，随后**把 pending 删掉**
 * —— 这次编辑就永久消失；之后快照/云备份把旧值当成真相推上去，进一步扩散。
 * 修法：失败时保留 pending，按指数退避重试有限次；仍失败则留在 pending 等下一次
 * 事件（visibilitychange / 下一次编辑）再碰运气，而不是直接丢弃。
 *
 * 纯函数、零 import，供 `persistStorage.ts` 与 `scripts/verify/p0-webapp.mjs` 共用。
 */

/** 失败后最多自动重试次数（不含首次写入） */
export const MAX_WRITE_RETRIES = 4

/** 首次重试延迟（毫秒） */
export const WRITE_RETRY_BASE_MS = 2000

/** 退避上限（毫秒）：配额满时不要越重试越密 */
export const WRITE_RETRY_MAX_MS = 60_000

/**
 * 第 `failures` 次失败之后应等待多久再重试（failures 从 1 开始）。
 * 2s → 4s → 8s → 16s → 32s → …，上限 60s。
 */
export function writeRetryDelay(failures: number): number {
  if (failures <= 0) return WRITE_RETRY_BASE_MS
  const raw = WRITE_RETRY_BASE_MS * 2 ** (failures - 1)
  return Math.min(raw, WRITE_RETRY_MAX_MS)
}

/** 还有自动重试额度吗（超过额度仍保留 pending，只是不再定时重试） */
export function shouldRetryWrite(failures: number): boolean {
  return failures <= MAX_WRITE_RETRIES
}
