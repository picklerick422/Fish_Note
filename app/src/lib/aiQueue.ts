/**
 * 全局 AI 调用串行队列
 * 自动记录 Vision 分析、日报 AI 总结等可能并发调用供应商，
 * 并发轰炸容易触发限流导致部分调用失败。这里用一把全局锁，
 * 所有 AI 请求排队串行执行（失败不阻塞队列）。
 */

let chain: Promise<unknown> = Promise.resolve()

export function enqueueAI<T>(fn: () => Promise<T>): Promise<T> {
  const next = chain.then(fn, fn)
  // 队列本身吞掉错误，错误由调用方自己的 catch 处理
  chain = next.catch(() => {})
  return next
}
