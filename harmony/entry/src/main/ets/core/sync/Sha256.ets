// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/Sha256.ets @ sha256:e9a565e3fb6434e18da0afe54ac28ac2ef1a14741fe519120784207606f08fa7
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * Sha256.ets —— 纯 TypeScript SHA-256（无 @kit / 无 Node crypto）
 *
 * 为什么自己实现：云目录 v2 的封段、快照分片都带 sha256 校验（DESIGN-v2 §5.5/§5.6），
 * 但 `@ohos.security.cryptoFramework` 是系统 Kit，纯逻辑层（core/sync 非 cloud/）必须零
 * @kit 依赖才能被 Node 测试与 2in1 壳复用。SHA-256 是纯算法，放这里最合适。
 *
 * 覆盖：标准 FIPS 180-4；输入按 UTF-8 字节处理（中文/emoji 与系统侧一致）。
 * 测试向量见 tools/verify/p1-protocol.mjs（"abc" 已知摘要）。
 */

const K: number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
]

function utf8Bytes(text: string): number[] {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    let code: number = text.charCodeAt(i)
    // 代理对（emoji 等）合并成一个码点
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const low: number = text.charCodeAt(i + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) * 0x400) + (low - 0xdc00) + 0x10000
        i++
      }
    }
    if (code < 0x80) {
      out.push(code)
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6))
      out.push(0x80 | (code & 0x3f))
    } else if (code < 0x10000) {
      out.push(0xe0 | (code >> 12))
      out.push(0x80 | ((code >> 6) & 0x3f))
      out.push(0x80 | (code & 0x3f))
    } else {
      out.push(0xf0 | (code >> 18))
      out.push(0x80 | ((code >> 12) & 0x3f))
      out.push(0x80 | ((code >> 6) & 0x3f))
      out.push(0x80 | (code & 0x3f))
    }
  }
  return out
}

/** UTF-8 字节长度（段体积/快照分片预算用；不做数组分配，避免大文本开销） */
export function utf8Length(text: string): number {
  let n: number = 0
  for (let i = 0; i < text.length; i++) {
    const code: number = text.charCodeAt(i)
    if (code < 0x80) {
      n += 1
    } else if (code < 0x800) {
      n += 2
    } else if (code >= 0xd800 && code <= 0xdbff) {
      n += 4
      i++
    } else {
      n += 3
    }
  }
  return n
}

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n))
}

function toHex32(v: number): string {
  let s: string = (v >>> 0).toString(16)
  while (s.length < 8) {
    s = '0' + s
  }
  return s
}

/**
 * UTF-8 文本的 SHA-256 十六进制小写摘要。
 * 空串返回标准空串摘要 e3b0c442...；调用方无需特殊处理。
 */
export function sha256Hex(text: string): string {
  const bytes: number[] = utf8Bytes(text)
  const bitLen: number = bytes.length * 8
  const withPad: number[] = bytes.slice()
  withPad.push(0x80)
  while (withPad.length % 64 !== 56) {
    withPad.push(0)
  }
  // 64 位大端长度（JS 数字精度足够：<=2^53 位）
  const hi: number = Math.floor(bitLen / 0x100000000)
  const lo: number = bitLen >>> 0
  withPad.push((hi >>> 24) & 0xff)
  withPad.push((hi >>> 16) & 0xff)
  withPad.push((hi >>> 8) & 0xff)
  withPad.push(hi & 0xff)
  withPad.push((lo >>> 24) & 0xff)
  withPad.push((lo >>> 16) & 0xff)
  withPad.push((lo >>> 8) & 0xff)
  withPad.push(lo & 0xff)

  let h0: number = 0x6a09e667
  let h1: number = 0xbb67ae85
  let h2: number = 0x3c6ef372
  let h3: number = 0xa54ff53a
  let h4: number = 0x510e527f
  let h5: number = 0x9b05688c
  let h6: number = 0x1f83d9ab
  let h7: number = 0x5be0cd19
  const w: number[] = []
  for (let i = 0; i < 64; i++) {
    w.push(0)
  }
  for (let off = 0; off < withPad.length; off += 64) {
    for (let i = 0; i < 16; i++) {
      const j: number = off + i * 4
      w[i] = ((withPad[j] << 24) | (withPad[j + 1] << 16) | (withPad[j + 2] << 8) | withPad[j + 3]) | 0
    }
    for (let i = 16; i < 64; i++) {
      const s0: number = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3)
      const s1: number = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10)
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0
    }
    let a: number = h0
    let b: number = h1
    let c: number = h2
    let d: number = h3
    let e: number = h4
    let f: number = h5
    let g: number = h6
    let h: number = h7
    for (let i = 0; i < 64; i++) {
      const S1: number = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)
      const ch: number = (e & f) ^ (~e & g)
      const temp1: number = (h + S1 + ch + K[i] + w[i]) | 0
      const S0: number = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)
      const maj: number = (a & b) ^ (a & c) ^ (b & c)
      const temp2: number = (S0 + maj) | 0
      h = g
      g = f
      f = e
      e = (d + temp1) | 0
      d = c
      c = b
      b = a
      a = (temp1 + temp2) | 0
    }
    h0 = (h0 + a) | 0
    h1 = (h1 + b) | 0
    h2 = (h2 + c) | 0
    h3 = (h3 + d) | 0
    h4 = (h4 + e) | 0
    h5 = (h5 + f) | 0
    h6 = (h6 + g) | 0
    h7 = (h7 + h) | 0
  }
  return toHex32(h0) + toHex32(h1) + toHex32(h2) + toHex32(h3) +
    toHex32(h4) + toHex32(h5) + toHex32(h6) + toHex32(h7)
}
