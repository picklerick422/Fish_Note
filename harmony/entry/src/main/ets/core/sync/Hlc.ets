// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/Hlc.ets @ sha256:e5964d8422cb930cd8f65773bef306fc0a0ccbcbb37f7d676bd91d586270cc86
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 混合逻辑时钟（HLC）
 *
 * 编码：<毫秒 13 位补零>-<计数 6 位补零>-<deviceId>
 *   - 定长补零保证「字典序 == 因果序」，跨设备比较只做字符串比较即可；
 *   - 末尾 deviceId 同时充当同毫秒同计数时的确定性兜底（HLC 不允许完全相等却来自不同设备）。
 *
 * 纯逻辑、无 IO、无 @kit import：ArkTS 与 TS/Node 双兼容。
 */

const MILLIS_WIDTH: number = 13
const COUNTER_WIDTH: number = 6

function padLeft(text: string, width: number, fill: string): string {
  let out: string = text
  while (out.length < width) {
    out = fill + out
  }
  return out
}

function encode(millis: number, counter: number, deviceId: string): string {
  return padLeft(String(millis), MILLIS_WIDTH, '0') + '-' + padLeft(String(counter), COUNTER_WIDTH, '0') + '-' + deviceId
}

/** 解析结果（约定：millis/counter 缺省为 0，deviceId 缺省为空串） */
export interface HlcParts {
  millis: number
  counter: number
  deviceId: string
}

/** 解析 HLC 字符串；非法输入退化为全 0（不抛异常，保证同步链路健壮） */
export function parseHlc(hlc: string): HlcParts {
  const parts: HlcParts = { millis: 0, counter: 0, deviceId: '' }
  if (hlc === '' || hlc === undefined || hlc === null) {
    return parts
  }
  const first: number = hlc.indexOf('-')
  if (first <= 0) {
    return parts
  }
  const second: number = hlc.indexOf('-', first + 1)
  if (second <= first) {
    return parts
  }
  const m: number = Number(hlc.substring(0, first))
  const c: number = Number(hlc.substring(first + 1, second))
  if (!isNaN(m)) {
    parts.millis = m
  }
  if (!isNaN(c)) {
    parts.counter = c
  }
  parts.deviceId = hlc.substring(second + 1)
  return parts
}

/**
 * 生成一个严格大于 prev 的本地时钟。
 * 物理时钟回拨时用 prev 抬升，保证「同一设备单调递增」。
 */
export function nowHlc(deviceId: string, prev: string): string {
  const wall: number = Date.now()
  const p: HlcParts = parseHlc(prev)
  let millis: number = wall
  let counter: number = 0
  if (p.millis > millis) {
    millis = p.millis
    counter = p.counter + 1
  } else if (p.millis === millis) {
    counter = p.counter + 1
  }
  return encode(millis, counter, deviceId)
}

/**
 * 收到远端时钟后推进本地时钟：返回严格大于 local 与 remote 的时钟（因果一致性）。
 */
export function recvHlc(local: string, remote: string, deviceId: string): string {
  const l: HlcParts = parseHlc(local)
  const r: HlcParts = parseHlc(remote)
  const wall: number = Date.now()
  let millis: number = l.millis
  if (r.millis > millis) {
    millis = r.millis
  }
  if (wall > millis) {
    millis = wall
  }
  let counter: number = 0
  if (millis === l.millis && millis === r.millis) {
    counter = Math.max(l.counter, r.counter) + 1
  } else if (millis === l.millis) {
    counter = l.counter + 1
  } else if (millis === r.millis) {
    counter = r.counter + 1
  }
  return encode(millis, counter, deviceId)
}

/**
 * 字典序比较（定长补零后等价于因果序）：
 *   a < b => -1，a == b => 0，a > b => 1；空串最小。
 */
export function compareHlc(a: string, b: string): number {
  const left: string = a === undefined || a === null ? '' : a
  const right: string = b === undefined || b === null ? '' : b
  if (left === right) {
    return 0
  }
  if (left === '') {
    return -1
  }
  if (right === '') {
    return 1
  }
  return left < right ? -1 : 1
}

/** 取较大时钟（空串视为最小） */
export function maxHlc(a: string, b: string): string {
  return compareHlc(a, b) >= 0 ? a : b
}

/** 取 HLC 的物理毫秒部分（用于展示/排序，不参与冲突判定） */
export function hlcMillis(hlc: string): number {
  return parseHlc(hlc).millis
}

/** HLC 静态门面（同步内核统一从这里取时钟） */
export class Hlc {
  static now(deviceId: string, prev: string): string {
    return nowHlc(deviceId, prev)
  }

  static recv(local: string, remote: string, deviceId: string): string {
    return recvHlc(local, remote, deviceId)
  }

  static compare(a: string, b: string): number {
    return compareHlc(a, b)
  }

  static max(a: string, b: string): string {
    return maxHlc(a, b)
  }

  static millis(hlc: string): number {
    return hlcMillis(hlc)
  }

  static parts(hlc: string): HlcParts {
    return parseHlc(hlc)
  }
}
