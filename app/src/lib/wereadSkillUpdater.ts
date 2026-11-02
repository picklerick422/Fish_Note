/**
 * 微信读书 Skill 更新编排层（契约 §4）：
 * - 单飞：并发触发复用同一个 Promise；`upgrading` 陈旧锁（>2min）自动释放
 * - 失败降级：保持本地版本不变、写 lastError，返回中文原因供 UI 直接展示
 * - 自动更新：TTL 预检（同步前）+ 网关 upgrade_info 触发 + 失败静默
 * - 原请求重试：升级成功后把触发 upgrade_info 的请求重试一次（绝不无限重试）
 *
 * 本层只做编排；解析/校验/原子安装分别在 lib/wereadSkillPackage.ts，网络在 lib/weread.ts。
 */
import {
  SKILL_CHECK_TTL_MS,
  WEREAD_SKILL_FALLBACK_URL,
  WereadUpgradeRequiredError,
  isAllowedSkillUrl,
  resolveUpgradeUrl,
  type WereadSkillPackage,
  type WereadSkillUpgradeInfo,
} from './wereadSkill'
import { installSkillPackage, parseSkillPackage, rollbackSkillPackage } from './wereadSkillPackage'
import { getActiveSkillVersion, useWereadSkillStore, type WereadSkillStage, type WereadSkillTrigger } from '@/store/useWereadSkillStore'
import { useSettingsStore } from '@/store/useSettingsStore'
import { wereadSkillDownload } from './weread'

/** 升级结果（UI 直接用 message 展示；error 与 message 同义，保留契约字段） */
export interface UpgradeResult {
  ok: boolean
  fromVersion: string
  toVersion?: string
  /** 成功=「已更新到 vX」；失败=中文原因（不含「更新失败：」前缀，由 UI 拼接） */
  message: string
  error?: string
  /** 下载到的官方包版本不高于本地（不是故障，是「无需更新」） */
  upToDate?: boolean
}

export interface RequestSkillUpgradeOptions {
  trigger: WereadSkillTrigger
  /** 仅 manual 允许强制重装同版本（契约 §三：仅 manual+force 允许） */
  force?: boolean
  /** 显式升级地址（优先于 store.upgradeInfo / message 里的 URL） */
  upgradeUrl?: string
}

/** 手动升级总预算（下载 30s 读超时 + 解析安装余量） */
const MANUAL_TIMEOUT_MS = 90_000
/** 同步前自动更新预算（契约 §4：20s） */
const AUTO_BUDGET_MS = 20_000
/** upgrading 陈旧锁：超过 2min 视为孤儿（契约 §三） */
const STALE_LOCK_MS = 2 * 60_000

/** 单飞：in-flight 任务与其启动时间 */
let inFlight: Promise<UpgradeResult> | null = null
let inFlightStartedAt = 0
/** 代号：新任务启动即 +1，旧任务迟到的状态更新据此丢弃，避免覆盖新任务 */
let generation = 0

/** 带超时的 Promise；超时 reject 后原 Promise 的 rejection 已被消费，不会产生未处理拒绝 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (err: unknown) => {
        clearTimeout(timer)
        reject(err instanceof Error ? err : new Error(message))
      },
    )
  })
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 判断是否是「需要升级 Skill」的网关错误（兼容跨 bundle 的 duck typing） */
export function isWereadUpgradeError(e: unknown): e is WereadUpgradeRequiredError {
  if (e instanceof WereadUpgradeRequiredError) return true
  return (
    e instanceof Error &&
    e.name === 'WereadUpgradeRequiredError' &&
    isRecord(e) &&
    isRecord((e as unknown as { upgradeInfo?: unknown }).upgradeInfo)
  )
}

/**
 * 解析下载地址（契约 §4 顺序）：显式 URL → store.upgradeInfo.upgradeUrl →
 * upgrade_info.message 里的 URL → 官方兜底地址。非白名单地址一律回落兜底。
 * 显式传了非白名单地址时抛错（手动/后端给错地址要能看见）。
 */
export function resolveSkillDownloadUrl(
  explicitUrl?: string,
  info?: WereadSkillUpgradeInfo | null,
): { url: string; source: 'explicit' | 'gateway' | 'message' | 'fallback' } {
  const explicit = explicitUrl?.trim()
  if (explicit) {
    if (!isAllowedSkillUrl(explicit)) {
      throw new Error('更新地址不在微信读书官方域名白名单内，已拒绝下载')
    }
    return { url: explicit, source: 'explicit' }
  }
  const resolved = resolveUpgradeUrl(info ?? useWereadSkillStore.getState().upgradeInfo)
  if (resolved.source !== 'fallback' && isAllowedSkillUrl(resolved.url)) {
    return { url: resolved.url, source: resolved.source }
  }
  return { url: resolved.url, source: 'fallback' }
}

/** 阶段推进（旧代任务不应覆盖新任务状态） */
function setStage(gen: number, stage: WereadSkillStage, progress: number | null, message: string): void {
  if (gen !== generation) return
  useWereadSkillStore.getState().setStage(stage, progress, message)
}

/** 网络/超时类错误 → 契约 §三的「已继续使用本地版本」话术 */
function friendlyFailure(raw: string, fromVersion: string): string {
  // 超时文案本身已带「…已继续使用本地版本」，必须保留（否则用户只看到「无法连接」，与成因不符）
  if (/超时|timed out/i.test(raw)) return raw
  if (/Failed to fetch|NetworkError|Load failed|无法连接更新服务器|timed out|offline/i.test(raw)) {
    return `无法连接更新服务器，已继续使用本地版本 v${fromVersion}`
  }
  return raw
}

/** 候选版本不高于本地（parseSkillPackage 的版本回退防护） */
function parseNotNewerVersion(raw: string): string | null {
  const m = /候选版本 v(\d+\.\d+\.\d+) 不高于当前版本 v\d+\.\d+\.\d+/.exec(raw)
  return m ? m[1] : null
}

async function runUpgrade(
  opts: RequestSkillUpgradeOptions,
  gen: number,
  fromVersion: string,
): Promise<UpgradeResult> {
  const isManual = opts.trigger === 'manual'
  const force = opts.force === true && isManual
  try {
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      throw new Error(`无法连接更新服务器，已继续使用本地版本 v${fromVersion}`)
    }

    // 1) 更新地址
    setStage(gen, 'checking', null, '正在检查更新地址…')
    const { url } = resolveSkillDownloadUrl(opts.upgradeUrl)

    // 2) 下载（壳桥 / dev 代理）+ 3) 校验（长度 / ETag / MD5 / CRC / 结构 / 版本回退防护）
    const fetchAndParse = async (targetUrl: string): Promise<WereadSkillPackage> => {
      setStage(gen, 'downloading', -1, '正在下载 Skill 包…')
      const download = await wereadSkillDownload(targetUrl)
      setStage(gen, 'validating', -1, '正在校验 Skill 包…')
      return parseSkillPackage(download, { currentVersion: fromVersion, forceInstall: force })
    }

    let pkg: WereadSkillPackage
    try {
      pkg = await fetchAndParse(url)
    } catch (firstErr) {
      if (url === WEREAD_SKILL_FALLBACK_URL) throw firstErr
      // 网关给的 upgrade_url 可能指向落地页/文档（白名单内但不是 zip），或该地址临时不可用：
      // 回退到官方唯一分发地址再试一次，避免「有地址反而更差」
      setStage(gen, 'checking', null, '更新地址不可用，改用官方下载地址重试…')
      pkg = await fetchAndParse(WEREAD_SKILL_FALLBACK_URL)
    }

    // 4) 原子安装（tmp → 回读校验 → 主键 → 删 tmp；配额不足降级丢 previous）
    // 落盘前再确认本代仍有效：超时/新一轮已开始时内层任务可能迟到完成，
    // 若此时已走完下载+校验，绝不能让它把包写进去（否则 UI 报失败但本地已被替换）
    if (gen !== generation) throw new Error('更新已取消（超时或新一轮更新已开始）')
    setStage(gen, 'installing', -1, '正在安装 Skill 包…')
    if (!installSkillPackage(pkg)) {
      throw new Error('写入本地存储失败（可能空间不足），已继续使用本地版本')
    }

    if (gen === generation) useWereadSkillStore.getState().applyInstalled(pkg)
    return { ok: true, fromVersion, toVersion: pkg.version, message: `已更新到 v${pkg.version}` }
  } catch (err) {
    const raw = err instanceof Error ? err.message : '未知错误'
    const notNewer = parseNotNewerVersion(raw)
    const message = notNewer
      ? `当前已是最新版本 v${fromVersion}（官方包 v${notNewer}），无需更新`
      : friendlyFailure(raw, fromVersion)
    if (gen === generation) useWereadSkillStore.getState().failUpgrade(message)
    return {
      ok: false,
      fromVersion,
      message,
      error: message,
      ...(notNewer ? { upToDate: true } : {}),
    }
  }
}

/**
 * 触发一次 Skill 更新（单飞）。并发调用直接复用进行中的 Promise。
 * 失败不抛错（除地址白名单这类参数错误在 resolveSkillDownloadUrl 内部抛出并被捕获成结果）。
 */
export function requestSkillUpgrade(opts: RequestSkillUpgradeOptions = { trigger: 'manual' }): Promise<UpgradeResult> {
  const store = useWereadSkillStore.getState()
  // 单飞：未过期的进行中任务直接复用
  if (inFlight && Date.now() - inFlightStartedAt < STALE_LOCK_MS) return inFlight
  if (inFlight) {
    // 陈旧锁：放弃旧任务的状态上报，另起一代
    generation += 1
    inFlight = null
  }
  const fromVersion = getActiveSkillVersion()
  // 上一轮若有残留的 upgrading（页面重载/异常中断），先复位再抢锁
  if (store.upgrading) useWereadSkillStore.setState({ upgrading: false })
  if (!useWereadSkillStore.getState().beginUpgrade()) {
    // 理论上不会走到（beginUpgrade 与上面的复位互斥），兜底返回空结果
    return Promise.resolve({ ok: false, fromVersion, message: '更新正在进行中，请稍候' })
  }

  const gen = ++generation
  const budget = opts.trigger === 'manual' ? MANUAL_TIMEOUT_MS : AUTO_BUDGET_MS
  const timed = withTimeout(runUpgrade(opts, gen, fromVersion), budget, '更新超时，已继续使用本地版本')
  // 超时/内层异常一律转成失败结果：requestSkillUpgrade 永不 reject（UI 与自动路径都直接 await，
  // 不能让超时变成 unhandledRejection）。同时 generation++ 作废本代，内层迟到任务
  // 的 applyInstalled/failUpgrade/setStage 全部被 gen 校验丢弃，避免状态被旧任务回写。
  const task: Promise<UpgradeResult> = timed.catch((err: unknown) => {
    const raw = err instanceof Error ? err.message : '更新超时，已继续使用本地版本'
    const message = friendlyFailure(raw, fromVersion)
    if (gen === generation) {
      generation += 1
      useWereadSkillStore.getState().failUpgrade(message)
    }
    return { ok: false, fromVersion, message, error: message }
  })
  inFlight = task
  inFlightStartedAt = Date.now()
  void task.then(
    () => {
      if (inFlight === task) {
        inFlight = null
        inFlightStartedAt = 0
      }
    },
    () => {
      if (inFlight === task) {
        inFlight = null
        inFlightStartedAt = 0
      }
    },
  )
  return task
}

/**
 * 同步前自动更新（契约 §4）：autoUpdate 开 && 距上次检查超过 TTL 才做；
 * 预算 20s；任何异常吞掉返回 null（自动更新失败绝不能阻断同步）。
 */
export async function maybeAutoUpdateBeforeSync(): Promise<UpgradeResult | null> {
  try {
    const autoUpdate = useSettingsStore.getState().wereadAutoUpdate !== false
    if (!autoUpdate) return null
    const state = useWereadSkillStore.getState()
    if (state.upgrading) return null
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return null
    if (state.lastCheckAt && Date.now() - state.lastCheckAt < SKILL_CHECK_TTL_MS) return null
    const result = await withTimeout(
      requestSkillUpgrade({ trigger: 'before-sync' }),
      AUTO_BUDGET_MS,
      '自动更新超时',
    )
    return result.ok ? result : null
  } catch {
    return null
  }
}

/**
 * 包裹一次微信读书请求：捕获 `WereadUpgradeRequiredError` → 自动升级 → 成功后重试一次。
 * 重试仍要求升级时抛明确错误（不得无限重试）。
 */
export async function withSkillAutoUpgrade<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn()
  } catch (err) {
    if (!isWereadUpgradeError(err)) throw err
    const info = err.upgradeInfo
    useWereadSkillStore.getState().setUpgradeInfo(info)
    const result = await requestSkillUpgrade({ trigger: 'gateway-error', upgradeUrl: info.upgradeUrl })
    if (!result.ok) {
      if (result.upToDate) {
        const fromVersion = getActiveSkillVersion()
        const message = `当前 Skill 已是最新版本 v${fromVersion}，但网关仍要求升级，请等待官方新版本或更新应用`
        useWereadSkillStore.getState().setLastError(message)
        // 该分支抛出的是普通 Error，外层 syncAll 的 isWereadUpgradeError 判定不到；
        // 显式登记待重试请求，保证用户手动更新成功后仍能自动重放上次同步。
        setPendingRequest('syncAll')
        throw new Error(message)
      }
      // 升级失败：保留原升级错误（含 upgrade_info，UI 可展示 URL/说明）
      throw err
    }
    try {
      return await fn()
    } catch (retryErr) {
      if (isWereadUpgradeError(retryErr)) {
        const version = result.toVersion ?? getActiveSkillVersion()
        const message = `已更新到 v${version} 但仍被要求升级，请等待官方新版本或更新应用`
        useWereadSkillStore.getState().setLastError(message)
        setPendingRequest('syncAll')
        throw new Error(message)
      }
      throw retryErr
    }
  }
}

/**
 * 回滚到上一版 Skill（契约 §1 rollbackSkillPackage 的编排版）：
 * 写盘成功后立刻用原始键回读刷新内存镜像，保证 getActiveSkillVersion 与落盘一致。
 */
export function rollbackSkill(): boolean {
  const ok = rollbackSkillPackage()
  if (ok) useWereadSkillStore.getState().hydrateFromStorage()
  return ok
}

/** 记录「失败后需要重试的业务请求」（目前仅 syncAll） */
export function setPendingRequest(kind: 'syncAll' | null): void {
  useWereadSkillStore.getState().setPendingRequest(kind)
}

/**
 * 升级成功后重放待重试请求：有 pendingRequest='syncAll' 时执行一次全量同步。
 * 返回是否真的执行过；动态 import 避免 updater ↔ useBooksStore 的静态循环依赖。
 */
export async function retryPendingRequest(): Promise<boolean> {
  if (useWereadSkillStore.getState().pendingRequest !== 'syncAll') return false
  // 先清空，避免重试失败后又被同一链路重复领取；失败时 syncAll 会重新置位
  useWereadSkillStore.getState().setPendingRequest(null)
  try {
    const { useBooksStore } = await import('@/store/useBooksStore')
    await useBooksStore.getState().syncAll()
    return true
  } catch {
    return false
  }
}
