/**
 * 稳定短 hash —— 配置版本号、事实 id、线程 id 用。
 *
 * 不用 crypto.subtle（异步 + 需要安全上下文，file:// 下不一定可用），
 * 用两路 FNV-1a/Murmur 常量混合出 16 位十六进制：足够避免碰撞，纯同步、零依赖。
 */
export function stableHash(input: string): string {
  let h1 = 0x811c9dc5 | 0
  let h2 = 0xc2b2ae35 | 0
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i)
    h1 ^= c
    h1 = Math.imul(h1, 0x01000193)
    h2 ^= c + i
    h2 = Math.imul(h2, 0x85ebca6b)
    h2 ^= h2 >>> 13
  }
  const hex = (n: number): string => (n >>> 0).toString(16).padStart(8, '0')
  return hex(h1) + hex(h2)
}

/** 稳定短 hash（默认 10 位，用于 id 前缀） */
export function shortHash(input: string, len = 10): string {
  return stableHash(input).slice(0, Math.max(4, Math.min(16, len)))
}
