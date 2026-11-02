/**
 * Web 侧的快照链路（**主路径**：页面自己读 localStorage，分片推给壳侧）。
 *
 * 为什么是「推」：壳侧的拉取靠 `runJavaScript` 求值取回字符串，而这条回传**多包了一层 JSON**
 * （脚本 `return JSON.stringify(o)`，回调拿到的是 `"{\"__k\":...}"` 这种带引号的字面量，
 * 必须先解包 —— 壳侧 `unwrapJsResult()` 就是干这个的）。推送走 `fishnote://` URL 参数，
 * **完全不依赖返回值语义**，页面 → 壳侧那条桥一直是好的（其它功能如 cloudStatus 也走它）。
 * 两条路互为兜底：推送失败回退拉取，拉取失败还有推送。
 *
 * 载荷形如 `{"__k":[键名...],键名:值...}`，与壳侧拉取路径**完全同构**，因此壳侧的脱敏、
 * 上云、指纹逻辑一行都不用改。
 *
 * 分片原因：`fishnote://` URL 是这条桥唯一可用的通道（javaScriptProxy 在真机上报
 * non-injected object），单片过大会有风险，所以按 8K 原文分片、逐片等回执。
 */
import { inHarmonyShell, shellBridge, triggerShellSnapshot } from '@/lib/screenCapture'
import { assembleSnapshotPayload } from '@/lib/snapshotPolicy'

/** 周期：与壳侧 AUTOSAVE_PERIOD_MS 保持一致 */
const TICK_MS = 5 * 60_000
/** 首次延迟：等 store 水合、迁移/seed 写完再打第一份，避免推一份空载荷 */
const FIRST_TICK_MS = 20_000
/** 事件触发（隐藏 / pagehide）的最小间隔，与壳侧 AUTOSAVE_MIN_GAP_MS 同义 */
const MIN_GAP_MS = 60_000
/**
 * Web 侧快照链路**版本戳**，与壳侧 `Index.ets` 的 `SNAP_SHELL_VERSION` 成对。
 * 设置页把两者并排显示：不一致就说明「Web 产物 / 原生壳有一侧没更新」——
 * 「代码没改对」和「装了旧包」在界面上长得一样，但查错方向完全不同。
 * ⚠ 只要动了本文件或 Index.ets 的推送/拉取/写盘逻辑，就把两边一起 +1。
 */
export const SNAP_WEB_VERSION = 'v5'
/** 与各 store 的 persist key 一致 */
const SG_PREFIX = 'sg-'
/** 每片原始字符数：URL 会被 percent-encode，中文最坏 ×9，8K 原文 ⇒ URL 上限约 24K */
const CHUNK_CHARS = 8000
/** 分片上限（≈7MB 原文）。超了说明数据异常，直接报错而不是发上千次导航 */
const MAX_CHUNKS = 900
/** 单片桥调用超时 */
const CHUNK_TIMEOUT_MS = 8000

export interface WebStorageProbe {
  /** localStorage 里键总数 */
  total: number
  /** 其中 sg-* 键数量 */
  sg: number
  /** 写-读-删一次探针键是否成功（探针键刻意不带 sg- 前缀，绝不能进快照载荷） */
  writeOk: boolean
  err: string
}

/**
 * Web 端存储自检：**页面自己的** main world 里 localStorage 到底有没有数据、能不能写。
 * 存在的理由：壳侧「拉取」看到的和我这边看到的不一定是同一个存储 ——
 * 「壳侧说 0 个键 / 我这边说 24 个键」这个矛盾摆到界面上，就不用再猜是哪一层的问题。
 */
export function probeWebStorage(): WebStorageProbe {
  let total = 0
  let sg = 0
  let writeOk = false
  let err = ''
  try {
    total = localStorage.length
    for (let i = 0; i < total; i++) {
      const k = localStorage.key(i)
      if (k && k.startsWith(SG_PREFIX)) sg++
    }
  } catch (e) {
    err = String(e)
  }
  try {
    localStorage.setItem('fishnote-probe', '1')
    writeOk = localStorage.getItem('fishnote-probe') === '1'
    localStorage.removeItem('fishnote-probe')
  } catch (e) {
    err = err ? `${err} | ${String(e)}` : String(e)
  }
  return { total, sg, writeOk, err }
}

/**
 * 按 sg-* 键名拼出与壳侧完全同构的载荷。
 *
 * 键的取舍走 `snapshotPolicy`（**不是**「所有 sg-*」）：版本键 / 一次性迁移标记 /
 * 可重建缓存与临时态不进载荷 —— 否则恢复时会把 `sg-data-version` 写回，触发
 * `migrate.ts` 清空全部数据（审计 A1），或用旧缓存覆盖新缓存（C2）。
 */
export function buildSnapshotPayload(): { json: string; keys: number } {
  const names: string[] = []
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i)
    if (k && k.startsWith(SG_PREFIX)) names.push(k)
  }
  return assembleSnapshotPayload(names, (n) => localStorage.getItem(n))
}

/**
 * 按**码点**切分，绝不在代理对中间断开 —— 否则 `encodeURIComponent` 遇到落单的
 * 高/低代理会抛 URIError（笔记里带 emoji / 生僻字时就会踩到）。
 */
function splitByCodePoints(s: string, size: number): string[] {
  const out: string[] = []
  let buf = ''
  for (const ch of Array.from(s)) {
    buf += ch
    if (buf.length >= size) {
      out.push(buf)
      buf = ''
    }
  }
  if (buf) out.push(buf)
  return out
}

export interface PushResult {
  ok: boolean
  keys: number
  bytes: number
  chunks: number
  err: string
}

/** 把全部 sg-* 分片推给壳侧；壳侧集齐并校验长度后才落盘 */
export async function pushSnapshot(): Promise<PushResult> {
  if (!inHarmonyShell()) return { ok: false, keys: 0, bytes: 0, chunks: 0, err: 'not in harmony shell' }
  let payload: { json: string; keys: number }
  try {
    payload = buildSnapshotPayload()
  } catch (e) {
    return { ok: false, keys: 0, bytes: 0, chunks: 0, err: `读 localStorage 失败：${String(e)}` }
  }
  if (payload.keys === 0) {
    return { ok: false, keys: 0, bytes: 0, chunks: 0, err: '页面里没有 sg-* 键' }
  }
  const parts = splitByCodePoints(payload.json, CHUNK_CHARS)
  if (parts.length > MAX_CHUNKS) {
    return { ok: false, keys: payload.keys, bytes: payload.json.length, chunks: parts.length, err: `载荷过大（${parts.length} 片 > ${MAX_CHUNKS}）` }
  }
  const stamp = `${Date.now().toString(36)}-${parts.length.toString(36)}`
  for (let i = 0; i < parts.length; i++) {
    try {
      await shellBridge(
        'snapshotPut',
        { seq: i, total: parts.length, len: payload.json.length, stamp, data: parts[i] },
        CHUNK_TIMEOUT_MS,
      )
    } catch (e) {
      return {
        ok: false,
        keys: payload.keys,
        bytes: payload.json.length,
        chunks: parts.length,
        err: `第 ${i + 1}/${parts.length} 片失败：${String(e)}`,
      }
    }
  }
  return { ok: true, keys: payload.keys, bytes: payload.json.length, chunks: parts.length, err: '' }
}

export interface SnapshotReport {
  ok: boolean
  /** Web 端自检 */
  total: number
  sg: number
  writeOk: boolean
  keys: number
  bytes: number
  chunks: number
  slot: number
  stage: string
  err: string
}

/**
 * 「写一份快照」的统一入口：先自检 → 推 → 失败才退回壳侧拉取。
 * 设置页「立即备份一次」与后台心跳都用它，返回的报告直接把两侧的现场事实摆出来。
 */
export async function snapshotNowFromWeb(): Promise<SnapshotReport> {
  const p = probeWebStorage()
  const base: SnapshotReport = {
    ok: false, total: p.total, sg: p.sg, writeOk: p.writeOk,
    keys: 0, bytes: 0, chunks: 0, slot: -1, stage: '', err: p.err,
  }
  if (!inHarmonyShell()) return { ...base, stage: 'no-shell', err: '不在鸿蒙壳内' }
  if (p.sg === 0) {
    // 页面自己都没有 sg-* ⇒ 这不是备份的问题，是数据根本没落在 localStorage 里
    return { ...base, stage: 'storage-empty', err: `页面 localStorage 里没有 sg-* 键（共 ${p.total} 个键）` }
  }
  const r = await pushSnapshot()
  if (r.ok) {
    return { ...base, ok: true, keys: r.keys, bytes: r.bytes, chunks: r.chunks, stage: 'push-ok', err: '' }
  }
  // 推失败：再试壳侧「拉」（那条路能用就用），两条路的结论合起来看
  const pull = await triggerShellSnapshot()
  if (pull === null) return { ...base, stage: 'push-failed', err: r.err }
  if (pull.ok) return { ...base, ok: true, slot: pull.slot, bytes: pull.bytes, stage: 'pull-ok', err: r.err }
  return { ...base, stage: `push-failed+${pull.stage}`, err: `${r.err} · 回退拉取：${pull.err}` }
}

let started = false
let ticking = false
let lastTickAt = 0

async function tick(minGapMs: number): Promise<void> {
  const now = Date.now()
  if (ticking || now - lastTickAt < minGapMs) return
  ticking = true
  lastTickAt = now
  try {
    await snapshotNowFromWeb()
  } catch {
    /* 失败不影响前台使用：现场记录在壳侧链路诊断里，设置页可见 */
  } finally {
    ticking = false
  }
}

/** 启动 Web 侧快照心跳。仅鸿蒙壳内生效，幂等 */
export function startShellAutosave(): void {
  if (started || !inHarmonyShell()) return
  started = true
  window.setTimeout(() => void tick(0), FIRST_TICK_MS)
  window.setInterval(() => {
    if (document.visibilityState === 'visible') void tick(MIN_GAP_MS)
  }, TICK_MS)
  window.addEventListener('pagehide', () => void tick(MIN_GAP_MS))
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void tick(MIN_GAP_MS)
  })
}
