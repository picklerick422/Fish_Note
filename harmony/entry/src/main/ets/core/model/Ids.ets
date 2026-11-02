// GENERATED from FishNotePhone/entry/src/main/ets/core/model/Ids.ets @ sha256:bf52e678c9e521a3b5eb456592741ef9639f4c2ef4e1a6bee19c2ae9482eeeed
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · ID 与设备标识
 * 纯函数、无 IO；ArkTS 与 TS 双兼容。
 */

let counter: number = 0

/** 生成带前缀的全局唯一 id：<prefix>_<毫秒36>_<随机36>_<自增> */
export function newId(prefix: string): string {
  counter = counter + 1
  const t: string = Date.now().toString(36)
  const r: string = Math.floor(Math.random() * 1679616).toString(36)
  const c: string = counter.toString(36)
  return prefix + '_' + t + r + c
}

/** 设备 id：FN 前缀 + 12 位随机，持久化在 meta 表，跨启动不变 */
export function newDeviceId(): string {
  let s: string = ''
  const alphabet: string = '0123456789abcdef'
  for (let i = 0; i < 12; i++) {
    s = s + alphabet.charAt(Math.floor(Math.random() * 16))
  }
  return 'dev-' + s
}

/** 判断字符串是否为非空 */
export function hasText(s: string): boolean {
  return s !== undefined && s !== null && s.length > 0
}
