/**
 * 微信读书 Skill 包的解析、校验与原子安装。
 *
 * 本地没有真实 skill 文件（应用是纯 Web 包），所以官方 zip 的 10 个 Markdown
 * 会被解析成纯文本存进 localStorage：主键 `sg-weread-skill` 存
 * `{ current, previous }`，临时键 `sg-weread-skill-tmp` 用于原子落盘。
 *
 * 这两个键刻意不使用 createThrottledStorage：安装是「先 tmp → 读回校验 → 写主键 →
 * 删 tmp」的同步事务，节流会把中间态延后落盘、破坏原子性。
 *
 * 安全：只当只读文本资源解析（JSZip，不执行包内任何内容）；路径归一化拒绝 `..`/
 * 绝对路径；ETag（32hex）与重算 MD5 必须一致。
 */
import JSZip from 'jszip'
import {
  SKILL_DOWNLOAD_MAX_BYTES,
  SKILL_FILE_MAX_BYTES,
  SKILL_MAX_FILES,
  base64ToUint8,
  compareVersion,
  decodeUtf8,
  isValidVersion,
  md5Hex,
  normalizeSkillPath,
  readVersionFromSkillMd,
  type SkillDownload,
  type WereadSkillFile,
  type WereadSkillPackage,
} from './wereadSkill'

/** 主键：`{ current, previous }` 信封（同步原子写，不走节流存储） */
export const SKILL_STORAGE_KEY = 'sg-weread-skill'
/** 临时键：原子安装的中间文件 */
export const SKILL_TMP_KEY = 'sg-weread-skill-tmp'

export interface StoredSkillEnvelope {
  current: WereadSkillPackage
  previous?: WereadSkillPackage
}

/* ── 基础工具 ── */

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function getStorage(): Storage | null {
  try {
    if (typeof localStorage === 'undefined') return null
    return localStorage
  } catch {
    return null
  }
}

function isZipBytes(bytes: Uint8Array): boolean {
  // PK\x03\x04（普通）/ PK\x05\x06（空包）/ PK\x07\x08（分卷）
  return bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)
}

function isQuotaError(err: unknown): boolean {
  if (!isRecord(err) && typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown; message?: unknown }
  if (typeof e.name === 'string' && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED')) return true
  if (e.code === 22 || e.code === 1014) return true
  return typeof e.message === 'string' && /quota/i.test(e.message)
}

/** ETag 归一化：去弱校验前缀与引号；只有 32hex（即 MD5）才有比较意义 */
function normalizeEtag(etag?: string): string | null {
  if (typeof etag !== 'string' || !etag.trim()) return null
  const value = etag.trim().replace(/^W\//i, '').replace(/^"|"$/g, '').toLowerCase()
  return /^[0-9a-f]{32}$/.test(value) ? value : null
}

/* ── 解析：下载物 → 包 ── */

interface RawEntry {
  name: string
  load: () => Promise<Uint8Array>
}

function firstString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return undefined
}

async function readZipEntries(bytes: Uint8Array): Promise<RawEntry[]> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes, { checkCRC32: true })
  } catch {
    throw new Error('下载内容校验失败（压缩包损坏或 CRC 错误）')
  }
  const entries: RawEntry[] = []
  for (const entry of Object.values(zip.files)) {
    if (entry.dir) continue
    // 跳过 macOS 压缩产生的 AppleDouble 元数据（不是真实内容，且非 UTF-8）
    if (entry.name.startsWith('__MACOSX/') || /(^|\/)\._/.test(entry.name)) continue
    // zip 内显式 `..` 段会被 JSZip 归一化掉（归一后 entry.name 里已看不到 ..），
    // 必须用原始路径 entry.unsafeOriginalName 判断；和 JSON manifest 的路径口径保持一致，
    // 直接拒绝整包（官方包不会出现，宁可失败也不接受可疑路径）
    const originalName = entry.unsafeOriginalName ?? entry.name
    if (originalName.split('/').includes('..')) throw new Error('Skill 包包含非法文件路径（..）')
    const name = normalizeSkillPath(entry.name)
    if (!name) continue
    entries.push({ name, load: () => entry.async('uint8array') })
  }
  return entries
}

function parseJsonManifestEntries(obj: Record<string, unknown>): RawEntry[] {
  const files = Array.isArray(obj.files) ? obj.files : null
  if (!files) throw new Error('无法识别的 Skill 包格式（JSON 缺少 files）')
  const entries: RawEntry[] = []
  for (const raw of files) {
    if (!isRecord(raw)) continue
    const name = normalizeSkillPath(firstString(raw.name, raw.path) ?? '')
    if (!name) continue
    const text = typeof raw.content === 'string' ? raw.content : null
    const base64 = firstString(raw.contentBase64, raw.content_base64, raw.base64)
    if (text === null && !base64) throw new Error(`Skill 包 JSON 中的文件缺少内容：${name}`)
    entries.push({
      name,
      load: async () => (text !== null ? new TextEncoder().encode(text) : base64ToUint8(base64 as string)),
    })
  }
  return entries
}

async function extractEntries(bytes: Uint8Array, depth: number): Promise<RawEntry[]> {
  if (depth > 2) throw new Error('Skill 包嵌套层级过深')
  if (isZipBytes(bytes)) return readZipEntries(bytes)
  const text = decodeUtf8(bytes)
  if (text === null) throw new Error('下载内容不是合法的 UTF-8 文本')
  const trimmed = text.replace(/^\uFEFF/, '').trim()
  if (trimmed.startsWith('{')) {
    let obj: unknown
    try {
      obj = JSON.parse(trimmed)
    } catch {
      throw new Error('Skill 包 JSON 解析失败')
    }
    if (!isRecord(obj)) throw new Error('Skill 包 JSON 结构异常')
    const nested = firstString(obj.zipBase64, obj.zip_base64)
    if (nested) {
      const nestedBytes = base64ToUint8(nested)
      if (!nestedBytes.length) throw new Error('Skill 包 zipBase64 解码为空')
      if (nestedBytes.length > SKILL_DOWNLOAD_MAX_BYTES) throw new Error('下载内容过大（内嵌 zip 超出 1MB 上限）')
      return extractEntries(nestedBytes, depth + 1)
    }
    return parseJsonManifestEntries(obj)
  }
  // 单文件形态：本身就是一个带 front-matter 的 SKILL.md
  if (/^---\r?\n/.test(trimmed)) return [{ name: 'SKILL.md', load: async () => bytes }]
  throw new Error('无法识别的下载内容类型（既不是 zip、JSON manifest，也不是 SKILL.md）')
}

/** 未来官方包若换了顶层目录名（不是 weread-skills/），按「共同顶层目录」再剥一层 */
function stripCommonTopDir(entries: RawEntry[]): RawEntry[] {
  if (entries.some((e) => e.name === 'SKILL.md')) return entries
  const tops = new Set(entries.map((e) => e.name.split('/')[0]))
  if (tops.size !== 1) return entries
  const top = [...tops][0]
  const stripped = entries
    .map((e) => ({ ...e, name: e.name.slice(top.length + 1) }))
    .filter((e) => e.name.length > 0)
  return stripped.some((e) => e.name === 'SKILL.md') ? stripped : entries
}

async function buildFiles(entries: RawEntry[]): Promise<WereadSkillFile[]> {
  const rooted = stripCommonTopDir(entries)
  if (!rooted.length) throw new Error('Skill 包为空（没有任何 .md 文件）')
  if (rooted.length > SKILL_MAX_FILES) throw new Error(`Skill 包文件数超出上限（${rooted.length} > ${SKILL_MAX_FILES}）`)
  const files: WereadSkillFile[] = []
  for (const entry of rooted) {
    const bytes = await entry.load()
    if (bytes.length > SKILL_FILE_MAX_BYTES) {
      throw new Error(`Skill 文件过大：${entry.name}（${Math.round(bytes.length / 1024)}KB > 256KB）`)
    }
    const content = decodeUtf8(bytes)
    if (content === null) throw new Error(`Skill 文件不是合法的 UTF-8 文本：${entry.name}`)
    files.push({ name: entry.name, size: bytes.length, md5: md5Hex(bytes), content })
  }
  return files
}

function finalizePackage(
  files: WereadSkillFile[],
  meta: { sourceUrl: string; etag?: string; contentLength?: number; zipMd5: string },
  opts: { currentVersion?: string; forceInstall?: boolean },
): WereadSkillPackage {
  const skillMd = files.find((f) => f.name === 'SKILL.md')
  if (!skillMd) throw new Error('Skill 包缺少 SKILL.md')
  if (files.length < 2) throw new Error('Skill 包不完整（仅有 SKILL.md，缺少子说明文件）')
  const version = readVersionFromSkillMd(skillMd.content)
  if (!version || !isValidVersion(version)) throw new Error('SKILL.md 缺少合法版本号（front-matter version）')

  const current = opts.currentVersion
  if (current && isValidVersion(current) && !opts.forceInstall) {
    if (compareVersion(version, current) <= 0) {
      throw new Error(`候选版本 v${version} 不高于当前版本 v${current}，已拒绝安装`)
    }
  }

  return {
    version,
    sourceUrl: meta.sourceUrl,
    installedAt: new Date().toISOString(),
    etag: meta.etag,
    contentLength: meta.contentLength,
    zipMd5: meta.zipMd5,
    files,
  }
}

/**
 * 解析下载物为 Skill 包（zip / JSON manifest / 单 SKILL.md 三种形态）。
 * 任何校验失败抛 `Error`（中文原因，可直接展示给用户）。
 */
export async function parseSkillPackage(
  dl: SkillDownload,
  opts: { currentVersion?: string; forceInstall?: boolean } = {},
): Promise<WereadSkillPackage> {
  const bytes = dl?.bytes
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) throw new Error('下载内容为空')
  if (bytes.length > SKILL_DOWNLOAD_MAX_BYTES) {
    throw new Error(`下载内容过大（${Math.round(bytes.length / 1024)}KB > 1MB 上限）`)
  }
  if (typeof dl.contentLength === 'number' && dl.contentLength > 0 && dl.contentLength !== bytes.length) {
    throw new Error(`下载内容校验失败（声明 ${dl.contentLength} 字节，实际 ${bytes.length} 字节）`)
  }
  const zipMd5 = md5Hex(bytes)
  const expected = normalizeEtag(dl.etag)
  if (expected && expected !== zipMd5) throw new Error('下载内容校验失败（ETag 与内容不一致）')

  const entries = await extractEntries(bytes, 0)
  const files = await buildFiles(entries)
  return finalizePackage(
    files,
    { sourceUrl: dl.sourceUrl, etag: dl.etag, contentLength: dl.contentLength, zipMd5 },
    opts,
  )
}

/* ── 本地存储：校验 / 原子安装 / 回滚 ── */

/** 校验已存储的包（版本合法、路径安全、文件 MD5 与内容一致、含 SKILL.md） */
function normalizeStoredPackage(v: unknown): WereadSkillPackage | null {
  if (!isRecord(v)) return null
  const version = typeof v.version === 'string' ? v.version.trim() : ''
  if (!isValidVersion(version)) return null
  const filesRaw = Array.isArray(v.files) ? v.files : []
  // 完整包 = SKILL.md + 至少一个子说明文件（与 finalizePackage 的校验保持一致）
  if (filesRaw.length < 2 || filesRaw.length > SKILL_MAX_FILES) return null
  const files: WereadSkillFile[] = []
  for (const item of filesRaw) {
    if (!isRecord(item)) return null
    const name = typeof item.name === 'string' ? normalizeSkillPath(item.name) : null
    const content = typeof item.content === 'string' ? item.content : null
    if (!name || content === null) return null
    const bytes = new TextEncoder().encode(content)
    if (bytes.length > SKILL_FILE_MAX_BYTES) return null
    const md5 = md5Hex(bytes)
    if (typeof item.md5 === 'string' && item.md5.toLowerCase() !== md5) return null
    files.push({ name, size: bytes.length, md5, content })
  }
  if (!files.some((f) => f.name === 'SKILL.md')) return null
  return {
    version,
    sourceUrl: typeof v.sourceUrl === 'string' ? v.sourceUrl : '',
    installedAt: typeof v.installedAt === 'string' ? v.installedAt : '',
    etag: typeof v.etag === 'string' ? v.etag : undefined,
    contentLength: typeof v.contentLength === 'number' ? v.contentLength : undefined,
    zipMd5: typeof v.zipMd5 === 'string' ? v.zipMd5 : undefined,
    files,
  }
}

function parseEnvelope(raw: string): StoredSkillEnvelope | null {
  let obj: unknown
  try {
    obj = JSON.parse(raw)
  } catch {
    return null
  }
  if (!isRecord(obj)) return null
  const current = normalizeStoredPackage(obj.current)
  if (!current) return null
  const previous = obj.previous === undefined || obj.previous === null ? null : normalizeStoredPackage(obj.previous)
  return { current, previous: previous ?? undefined }
}

const EMPTY_ENVELOPE = { current: null, previous: null } as const

/**
 * 读取已安装包（含 previous 备份）：启动/升级后调用。
 * 顺带清理 tmp 残留；主包损坏时清掉主键并返回 null（调用方回落到内置版本）。
 */
export function loadInstalledEnvelope(): { current: WereadSkillPackage | null; previous: WereadSkillPackage | null } {
  const storage = getStorage()
  if (!storage) return { ...EMPTY_ENVELOPE }
  try {
    storage.removeItem(SKILL_TMP_KEY)
  } catch {
    /* 清不掉 tmp 不影响主键读取 */
  }
  let raw: string | null
  try {
    raw = storage.getItem(SKILL_STORAGE_KEY)
  } catch {
    return { ...EMPTY_ENVELOPE }
  }
  if (!raw) return { ...EMPTY_ENVELOPE }
  const envelope = parseEnvelope(raw)
  if (!envelope) {
    try {
      storage.removeItem(SKILL_STORAGE_KEY)
    } catch {
      /* ignore */
    }
    return { ...EMPTY_ENVELOPE }
  }
  return { current: envelope.current, previous: envelope.previous ?? null }
}

/** 已安装的当前包（损坏返回 null） */
export function loadInstalledPackage(): WereadSkillPackage | null {
  return loadInstalledEnvelope().current
}

/** 原子写：tmp 写入并读回校验 → 写主键 → 删 tmp；任一步失败都不动主键 */
function atomicWrite(storage: Storage, envelope: StoredSkillEnvelope): void {
  const raw = JSON.stringify(envelope)
  try {
    storage.setItem(SKILL_TMP_KEY, raw)
    const readBack = storage.getItem(SKILL_TMP_KEY)
    if (readBack !== raw) throw new Error('临时写入校验失败（读回内容不一致）')
    if (!parseEnvelope(readBack)) throw new Error('临时写入校验失败（内容无法解析）')
    storage.setItem(SKILL_STORAGE_KEY, raw)
    storage.removeItem(SKILL_TMP_KEY)
  } catch (err) {
    try {
      storage.removeItem(SKILL_TMP_KEY)
    } catch {
      /* ignore */
    }
    throw err
  }
}

/**
 * 原子安装 Skill 包；成功返回 true，失败返回 false（旧包保持完整）。
 * 配额不足时按契约先丢弃 previous 备份重试一次。
 */
export function installSkillPackage(pkg: WereadSkillPackage): boolean {
  const storage = getStorage()
  if (!storage) return false
  const sane = normalizeStoredPackage(pkg)
  if (!sane) return false
  const { current, previous } = loadInstalledEnvelope()
  const backup = current ?? previous
  const withPrevious: StoredSkillEnvelope = backup ? { current: sane, previous: backup } : { current: sane }

  try {
    atomicWrite(storage, withPrevious)
    return true
  } catch (err) {
    if (!isQuotaError(err)) return false
  }
  // 配额不足：丢掉 previous 再试一次（体积约减半）
  try {
    atomicWrite(storage, { current: sane })
    return true
  } catch {
    return false
  }
}

/** 回滚到 previous 备份；没有 previous 返回 false */
export function rollbackSkillPackage(): boolean {
  const storage = getStorage()
  if (!storage) return false
  const { previous } = loadInstalledEnvelope()
  if (!previous) return false
  try {
    atomicWrite(storage, { current: previous })
    return true
  } catch {
    return false
  }
}
