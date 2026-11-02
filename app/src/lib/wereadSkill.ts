/**
 * 微信读书官方 Skill 包的纯工具层（无 store / 网络 / DOM 副作用依赖，可在 node 下直接测试）。
 *
 * 背景：网关每次请求都会带 `skill_version`，官方版本号升级后回包会带 `upgrade_info`，
 * 老的硬编码版本会一直失败。这里提供版本比较、升级 URL 容错解析、包内容路径安全、
 * MD5（纯 TS 实现，不依赖 crypto.subtle，便于 node 测试与壳内 file:// 环境）等能力。
 *
 * 安全约定：Skill 包只当作「只读文本资源」，解析只用 JSZip 且不执行包内任何内容；
 * 更新地址只放行 https 与官方 host 白名单（见 `isAllowedSkillUrl`）。
 */

/** 应用内置的 Skill 版本（官方 2026-10 的 1.0.5；运行时以安装包版本优先） */
export const BUNDLED_SKILL_VERSION = '1.0.5'
/** 官方 Skill 包下载地址（网关没给出可用 upgrade_url 时的兜底） */
export const WEREAD_SKILL_FALLBACK_URL = 'https://cdn.weread.qq.com/skills/weread-skills.zip'
/** 自动检查更新的最小间隔（12 小时） */
export const SKILL_CHECK_TTL_MS = 12 * 60 * 60 * 1000
/** 单次下载体积上限 1MB（官方包约 28KB） */
export const SKILL_DOWNLOAD_MAX_BYTES = 1 * 1024 * 1024
/** 单个 Skill 文件体积上限 256KB */
export const SKILL_FILE_MAX_BYTES = 256 * 1024
/** Skill 包内文件数上限 */
export const SKILL_MAX_FILES = 64

export interface WereadSkillFile {
  /** 归一化后的相对路径（如 `SKILL.md` / `notes.md`） */
  name: string
  size: number
  md5: string
  content: string
}

export interface WereadSkillPackage {
  version: string
  sourceUrl: string
  installedAt: string
  etag?: string
  contentLength?: number
  /** 下载物（zip 或单文件）字节的 MD5，用于排查/校验安装源 */
  zipMd5?: string
  files: WereadSkillFile[]
}

export interface WereadSkillUpgradeInfo {
  message: string
  upgradeUrl?: string
  /** 网关返回的原始对象（schema 未确认，保留现场便于排查） */
  raw: Record<string, unknown>
}

export interface SkillDownload {
  bytes: Uint8Array
  contentType?: string
  etag?: string
  contentLength?: number
  sourceUrl: string
}

/** 网关要求升级 Skill 时抛出的错误（携带 upgrade_info，供 UI 展示 message / URL） */
export class WereadUpgradeRequiredError extends Error {
  readonly upgradeInfo: WereadSkillUpgradeInfo

  constructor(message: string, upgradeInfo: WereadSkillUpgradeInfo) {
    super(message)
    this.name = 'WereadUpgradeRequiredError'
    this.upgradeInfo = upgradeInfo
  }
}

/* ── upgrade_info 容错解析 ── */

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

/**
 * 解析网关回包的 `upgrade_info`。
 * schema 未确认，兼容三种形态：字符串（提示文案）/ 对象（可能含 message、upgrade_url）/ 其他。
 * 返回 null 表示「没有升级要求」。
 */
export function parseUpgradeInfo(v: unknown): WereadSkillUpgradeInfo | null {
  if (v === null || v === undefined) return null
  if (typeof v === 'string') {
    const message = v.trim()
    return message ? { message, raw: {} } : null
  }
  if (typeof v !== 'object' || Array.isArray(v)) return null
  const raw = v as Record<string, unknown>
  // 空对象不是升级信号（网关字段裁剪后可能残留 {}）：交给 errcode 判定，避免误报升级
  if (Object.keys(raw).length === 0) return null
  const message =
    firstNonEmptyString(raw['message'], raw['msg'], raw['errmsg'], raw['upgrade_message']) ??
    '请按官方指引升级微信读书 Skill'
  const upgradeUrl = firstNonEmptyString(
    raw['upgrade_url'],
    raw['upgradeUrl'],
    raw['download_url'],
    raw['downloadUrl'],
    raw['url'],
    raw['link'],
  )
  return { message, upgradeUrl, raw }
}

/** 官方 Skill 更新地址的 host 白名单 */
const ALLOWED_SKILL_HOSTS = ['cdn.weread.qq.com', 'weread.qq.com', 'i.weread.qq.com']

/**
 * 更新地址安全校验：仅 https、host 白名单、无 userinfo、端口只能是 443。
 * （Skill 包会落进 localStorage 并在后续请求里读取，不能被任意来源覆盖）
 */
export function isAllowedSkillUrl(url: string): boolean {
  if (typeof url !== 'string' || !url.trim()) return false
  let parsed: URL
  try {
    parsed = new URL(url.trim())
  } catch {
    return false
  }
  if (parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  if (parsed.port && parsed.port !== '443') return false
  return ALLOWED_SKILL_HOSTS.includes(parsed.hostname.toLowerCase())
}

/** 去掉文案里 URL 末尾可能粘连的中文/英文标点 */
function trimUrlTail(raw: string): string {
  return raw.replace(/[)\]}>.,;:!?，。；：！？、）】》]+$/g, '')
}

/**
 * 解析更新地址，顺序：网关显式 upgrade_url → message 里的 URL → 官方兜底地址。
 * message 中的 URL 同样要过安全白名单，不合法则继续下一条。
 */
export function resolveUpgradeUrl(info: WereadSkillUpgradeInfo | null): {
  url: string
  source: 'gateway' | 'message' | 'fallback'
} {
  if (info?.upgradeUrl && isAllowedSkillUrl(info.upgradeUrl)) {
    return { url: info.upgradeUrl, source: 'gateway' }
  }
  if (info?.message) {
    const re = /https?:\/\/[^\s"'<>]+/g
    let m: RegExpExecArray | null
    while ((m = re.exec(info.message)) !== null) {
      const candidate = trimUrlTail(m[0])
      if (isAllowedSkillUrl(candidate)) return { url: candidate, source: 'message' }
    }
  }
  return { url: WEREAD_SKILL_FALLBACK_URL, source: 'fallback' }
}

/* ── 版本号 ── */

/** 合法版本号：纯数字三段（1.0.5） */
export function isValidVersion(v: string): boolean {
  return typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v.trim())
}

/** semver 数字段比较：a>b 返回 1，a<b 返回 -1，相等 0（非法段按 0 处理） */
export function compareVersion(a: string, b: string): number {
  const pa = a.split('.').map((s) => {
    const n = Number.parseInt(s, 10)
    return Number.isFinite(n) && n >= 0 ? n : 0
  })
  const pb = b.split('.').map((s) => {
    const n = Number.parseInt(s, 10)
    return Number.isFinite(n) && n >= 0 ? n : 0
  })
  const len = Math.max(pa.length, pb.length)
  for (let i = 0; i < len; i++) {
    const x = pa[i] ?? 0
    const y = pb[i] ?? 0
    if (x !== y) return x > y ? 1 : -1
  }
  return 0
}

/**
 * 从 SKILL.md 的 YAML front-matter 里读 `version:`。
 * 只接受文件开头的 front-matter（允许 BOM），返回去掉引号的原始字符串，合法性交给调用方判断。
 */
export function readVersionFromSkillMd(text: string): string | null {
  if (typeof text !== 'string') return null
  const src = text.replace(/^\uFEFF/, '')
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(src)
  if (!m) return null
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^version\s*:\s*(.+)$/.exec(line.trim())
    if (kv) {
      const value = kv[1].trim().replace(/^['"]|['"]$/g, '').trim()
      return value || null
    }
  }
  return null
}

/* ── 包内路径归一化 ── */

/**
 * 归一化 zip 内路径：去掉官方 `weread-skills/` 顶层目录、`./` 前缀，统一 `/`；
 * 拒绝绝对路径、`..` 穿越、非 `.md` 文件（返回 null 表示忽略该条目）。
 */
export function normalizeSkillPath(name: string): string | null {
  if (typeof name !== 'string') return null
  const raw = name.trim()
  if (!raw) return null
  // 绝对路径 / Windows 盘符：直接拒绝（而不是「取相对部分」，避免歧义）
  if (raw.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(raw)) return null
  const parts = raw.replace(/\\/g, '/').split('/').filter((p) => p !== '' && p !== '.')
  if (!parts.length) return null
  if (parts.some((p) => p === '..')) return null
  const rel = parts[0] === 'weread-skills' ? parts.slice(1) : parts
  if (!rel.length) return null
  const joined = rel.join('/')
  if (!/\.md$/i.test(joined)) return null
  return joined
}

/* ── MD5（纯 TS 实现）── */

const MD5_SHIFTS = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]

/** K[i] = floor(|sin(i+1)| * 2^32)（RFC 1321 常量表，用公式生成避免手抄错误） */
const MD5_K = (() => {
  const table = new Uint32Array(64)
  for (let i = 0; i < 64; i++) table[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0
  return table
})()

function rotl32(x: number, c: number): number {
  return ((x << c) | (x >>> (32 - c))) >>> 0
}

/** 计算字节的 MD5 十六进制小写串（RFC 1321，纯 JS 32 位实现） */
export function md5Hex(bytes: Uint8Array): string {
  const bitLen = bytes.length * 8
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLen)
  padded.set(bytes)
  padded[bytes.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLen - 8, bitLen >>> 0, true)
  view.setUint32(paddedLen - 4, Math.floor(bitLen / 0x100000000), true)

  let a0 = 0x67452301
  let b0 = 0xefcdab89
  let c0 = 0x98badcfe
  let d0 = 0x10325476
  const words = new Uint32Array(16)

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) words[i] = view.getUint32(off + i * 4, true)
    let A = a0
    let B = b0
    let C = c0
    let D = d0
    for (let i = 0; i < 64; i++) {
      let F: number
      let g: number
      if (i < 16) {
        F = (B & C) | (~B & D)
        g = i
      } else if (i < 32) {
        F = (D & B) | (~D & C)
        g = (5 * i + 1) % 16
      } else if (i < 48) {
        F = B ^ C ^ D
        g = (3 * i + 5) % 16
      } else {
        F = C ^ (B | ~D)
        g = (7 * i) % 16
      }
      const sum = (A + (F >>> 0) + MD5_K[i] + words[g]) >>> 0
      const rotated = rotl32(sum, MD5_SHIFTS[i])
      A = D
      D = C
      C = B
      B = (B + rotated) >>> 0
    }
    a0 = (a0 + A) >>> 0
    b0 = (b0 + B) >>> 0
    c0 = (c0 + C) >>> 0
    d0 = (d0 + D) >>> 0
  }

  let out = ''
  for (const word of [a0, b0, c0, d0]) {
    for (let i = 0; i < 4; i++) {
      const byte = (word >>> (i * 8)) & 0xff
      out += byte.toString(16).padStart(2, '0')
    }
  }
  return out
}

/* ── UTF-8 / Base64（不依赖 DOM API，node 下同样可用）── */

/** 严格 UTF-8 解码：非法字节序列返回 null（避免把二进制当文本装进包） */
export function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const B64_LOOKUP = (() => {
  const table = new Uint8Array(256).fill(255)
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i
  return table
})()

/** 字节 → base64（壳桥传二进制用；分块处理避免超长字符串拼接） */
export function uint8ToBase64(bytes: Uint8Array): string {
  let out = ''
  const len = bytes.length
  for (let i = 0; i < len; i += 3) {
    const has2 = i + 1 < len
    const has3 = i + 2 < len
    const triple = (bytes[i] << 16) | ((has2 ? bytes[i + 1] : 0) << 8) | (has3 ? bytes[i + 2] : 0)
    out += B64_ALPHABET[(triple >> 18) & 63] + B64_ALPHABET[(triple >> 12) & 63]
    out += has2 ? B64_ALPHABET[(triple >> 6) & 63] : '='
    out += has3 ? B64_ALPHABET[triple & 63] : '='
  }
  return out
}

/** base64 → 字节（忽略空白等非法字符；壳桥回包可能带换行） */
export function base64ToUint8(b64: string): Uint8Array {
  if (typeof b64 !== 'string' || !b64) return new Uint8Array(0)
  let clean = ''
  for (let i = 0; i < b64.length; i++) {
    const code = b64.charCodeAt(i)
    if (b64[i] === '=' || B64_LOOKUP[code] !== 255) clean += b64[i]
  }
  const bytes = new Uint8Array(Math.floor((clean.length * 3) / 4) + 3)
  let offset = 0
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = B64_LOOKUP[clean.charCodeAt(i)]
    const c1 = i + 1 < clean.length ? B64_LOOKUP[clean.charCodeAt(i + 1)] : 255
    const c2 = i + 2 < clean.length ? B64_LOOKUP[clean.charCodeAt(i + 2)] : 255
    const c3 = i + 3 < clean.length ? B64_LOOKUP[clean.charCodeAt(i + 3)] : 255
    const triple = (c0 << 18) | ((c1 === 255 ? 0 : c1) << 12) | ((c2 === 255 ? 0 : c2) << 6) | (c3 === 255 ? 0 : c3)
    bytes[offset++] = (triple >> 16) & 0xff
    if (c2 !== 255) bytes[offset++] = (triple >> 8) & 0xff
    if (c3 !== 255) bytes[offset++] = triple & 0xff
  }
  return bytes.subarray(0, offset)
}
