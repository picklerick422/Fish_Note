import { createJSONStorage } from 'zustand/middleware'
import type { PersistStorage, StorageValue } from 'zustand/middleware'
import { shouldRetryWrite, writeRetryDelay } from '@/lib/flushRetryPolicy'

/**
 * 各 store 的 flushAll 注册表（供同步 hydrate 后立刻落盘用）。
 * 注意：persistStorage 实例在 store 模块 import 时创建，浏览器环境下才会注册。
 */
const persistFlushers = new Set<() => void>()

/** 立刻把所有节流中的 zustand 持久化写入落盘（同步 hydrate 写回后必须调用，否则 reload 会丢） */
export function flushAllPersist(): void {
  for (const flush of persistFlushers) {
    try {
      flush()
    } catch (err) {
      console.error('[persistStorage] flushAllPersist 失败', err)
    }
  }
}

/**
 * localStorage 写盘节流：同一 key 在 delay 窗口内的多次 set 只落盘最后一次。
 * 避免流式输出/连续击键时每个 set 都同步 JSON.stringify + 写盘。
 *
 * 失败处理（审计 A4）：写入失败（多为配额已满）时**保留 pending**，按指数退避重试有限次，
 * 而不是直接丢掉 —— 丢掉意味着这次编辑永久消失，而随后的快照/云备份会把旧值当真相推上去。
 * 超过自动重试额度后 pending 仍保留，等下一次事件（visibilitychange / 下一次编辑）再试。
 */
export function createThrottledStorage(delay = 1000): PersistStorage<unknown> {
  const base = createJSONStorage(() => localStorage)!
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  const pending = new Map<string, StorageValue<unknown>>()
  /** 每个 key 连续失败次数（成功后清零） */
  const failures = new Map<string, number>()

  const clearTimer = (name: string) => {
    const t = timers.get(name)
    if (t) clearTimeout(t)
    timers.delete(name)
  }

  /** 落盘一次。返回 true = 已写入；false = 写入失败（pending 已保留，可能已排重试） */
  const flush = (name: string): boolean => {
    const value = pending.get(name)
    clearTimer(name)
    if (value === undefined) return true
    try {
      // stringify 延迟到真正落盘时由 base.setItem 执行，窗口内的中间值不付出序列化成本
      base.setItem(name, value)
      pending.delete(name)
      failures.delete(name)
      return true
    } catch (err) {
      const failuresSoFar = (failures.get(name) ?? 0) + 1
      failures.set(name, failuresSoFar)
      const retry = shouldRetryWrite(failuresSoFar)
      console.error(
        `[persistStorage] 写入失败（可能存储已满）: ${name} 第 ${failuresSoFar} 次，` +
          `${retry ? `将在 ${writeRetryDelay(failuresSoFar)}ms 后重试` : '已超自动重试额度，保留待下次事件重试'}`,
        err,
      )
      if (typeof window !== 'undefined') {
        // UI 据此提示用户清理数据；detail 里额外带 attempt/retry，便于诊断「点了几次没救回来」
        window.dispatchEvent(
          new CustomEvent('fishnote:storage-quota', {
            detail: { name, attempt: failuresSoFar, retry },
          }),
        )
      }
      if (retry) {
        timers.set(
          name,
          setTimeout(() => {
            flush(name)
          }, writeRetryDelay(failuresSoFar)),
        )
      }
      return false
    }
  }

  if (typeof window !== 'undefined') {
    const flushAll = () => {
      for (const name of [...pending.keys()]) flush(name)
    }
    persistFlushers.add(flushAll)
    // beforeunload 在 HarmonyOS ArkWeb 壳 / 移动端后台被杀时不一定触发，
    // 额外监听 pagehide 与 visibilitychange(hidden) 提高落盘可靠性。
    window.addEventListener('beforeunload', flushAll)
    window.addEventListener('pagehide', flushAll)
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushAll()
    })
  }

  return {
    getItem: base.getItem,
    removeItem: (name: string) => {
      // removeItem 的语义是「这个 key 不要了」：连同尚未落盘的值与重试状态一起清掉
      pending.delete(name)
      failures.delete(name)
      clearTimer(name)
      base.removeItem(name)
    },
    setItem: (name: string, value: StorageValue<unknown>) => {
      pending.set(name, value)
      clearTimer(name)
      timers.set(name, setTimeout(() => flush(name), delay))
    },
  }
}
