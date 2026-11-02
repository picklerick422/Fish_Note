/**
 * 华为云空间备份 —— Web 侧出口。**两条互补的路径**，别把它们的可见性搞混：
 *
 * ① **系统「备份恢复框架」**（`BackupExtensionAbility` + `backup_config.json`）
 *    官方为「备份 / 迁移」设计的机制，华为云空间的**云备份**、数据克隆、换机迁移都走它。
 *    ⚠ 它在「设置 > 云空间」里**不会**产生任何应用级开关 —— 用户看不到「鱼记」这个条目是
 *    预期行为，不是没配好。官方文档里「在设置-云空间内即可看到应用开关」这句话只出现在
 *    `cloudStructuredDataSyncEnabled`（端云同步）与 `cloudFileSyncEnabled`（端云文件协同）两处。
 *    载荷：`filesDir/fishnote-cloud/latest.json`。
 *
 * ② **端云文件协同**（`AppScope/app.json5` 的 `cloudFileSyncEnabled: true`）
 *    写进 `/data/storage/el2/cloud` 的文件由系统自动上云，**并且**「设置 > 云空间」里会出现
 *    鱼记的同步开关（用户能自己开关/管理）。载荷：`cloudFileDir/fishnote/latest.json`，
 *    与 ① 同源同内容。生效条件：系统 ≥ HarmonyOS 6.0.0.115、云空间 ≥ 6.0.0.300、SDK API 21+。
 *
 * 两条路的载荷都由壳侧 `Index.ets` 在每次自动快照之后顺手刷新。
 * ⚠ **上云载荷会剔除 AI API Key**（`sg-settings.state.ai.apiKey`）：凭证不随备份上云，
 *    本地自动快照仍保留完整内容。恢复后 Web 端会提示重新填写（见 `App.tsx` 的恢复提示）。
 *
 * 浏览器环境下这些能力全部不可用（没有系统备份框架），调用方按 `null` / `false` 处理。
 */
import { inHarmonyShell, shellBridge } from '@/lib/screenCapture'

/**
 * 「刚完成一次云空间恢复」的一次性提示键。
 * ⚠ 必须与壳侧 `Index.ets` 的 `CLOUD_JUST_RESTORED_KEY` 保持一致；刻意**不带 `sg-` 前缀**
 * —— 它不能被自动快照采集（否则会被卷进下一份备份，来回传染）。
 */
const JUST_RESTORED_KEY = 'fishnote-just-restored'

/** 盘上云备份载荷的实测信息 */
export interface CloudBackupLatest {
  exists: boolean
  /** 文件 mtime（毫秒） */
  mtime: number
  size: number
  /** 载荷包含的 sg-* 键数量 */
  keys: number
  /** 载荷里的数据生命周期起点（sg-data-created-at） */
  cat: string
  /** true = 本机自己刷新的；false = 被系统还原（云备份 / 数据克隆）替换过 */
  ours: boolean
  /** 本机上次刷新载荷的时刻（毫秒；0 = 无指纹记录） */
  writtenAt: number
}

/**
 * 端云文件协同副本的状态（`cloudFileDir/fishnote/latest.json`）。
 * 这份是「设置 > 云空间」里那个鱼记同步开关管辖的数据。
 * `location` 语义取自官方《端云文件协同适配指导》：1=仅本地（尚未上云）2=仅云端 3=本地+云端；
 * 本地新建文件**上云成功后为 3**，所以 3 即「已同步到华为云空间」。
 */
export interface CloudSyncInfo {
  /** 设备是否暴露 cloudFileDir（API 12+；false = 该设备不支持端云文件协同） */
  supported: boolean
  exists: boolean
  location: number
  size: number
  mtime: number
  dir: string
}

/**
 * 最近一次刷新上云载荷的现场。回答「② 那一路为什么没有文件」：
 * 是设备不支持（拿不到 cloudFileDir）、filesDir 那份写失败，还是 cloudFileDir 那份写失败。
 * `at === 0` 表示**进程起来后从未刷新过** ⇒ 快照链路一次都没成功过（载荷与快照同源）。
 */
export interface CloudWriteDiag {
  at: number
  latestOk: boolean
  syncOk: boolean
  /** 实际使用的云文件目录（'' = 设备/版本不支持端云文件协同） */
  syncDir: string
  bytes: number
  err: string
}

export interface CloudBackupStatus {
  ok: boolean
  /** 系统「备份恢复框架」的载荷（云备份 / 数据克隆 / 换机迁移搬的就是它） */
  latest: CloudBackupLatest
  /** 端云文件协同的副本（云空间里的那份） */
  sync: CloudSyncInfo
  /** 最近一次刷新载荷的现场（见 CloudWriteDiag） */
  write?: CloudWriteDiag
  err: string
}

/** 是否处于鸿蒙壳内（浏览器没有系统备份框架，整块功能不适用） */
export function cloudBackupSupported(): boolean {
  return inHarmonyShell()
}

/** 读取云备份载荷状态；非壳环境或桥失败返回 null */
export async function getCloudBackupStatus(): Promise<CloudBackupStatus | null> {
  if (!inHarmonyShell()) return null
  try {
    return await shellBridge<CloudBackupStatus>('cloudStatus', undefined, 8000)
  } catch {
    return null
  }
}

/** 用云备份载荷覆盖 localStorage。壳侧注入完毕会自行 `location.reload()`。 */
export async function restoreFromCloudBackup(): Promise<{ ok: boolean; keys?: number; err?: string }> {
  return shellBridge<{ ok: boolean; keys?: number; err?: string }>('cloudRestore', undefined, 20000)
}

/** 拉起系统「设置 > 云空间」，让用户管理云备份开关与云端数据 */
export async function openCloudSpaceSettings(): Promise<{ ok: boolean; err?: string }> {
  return shellBridge<{ ok: boolean; err?: string }>('openCloudSpace', undefined, 10000)
}

/**
 * 读取并清除「刚完成一次云空间恢复」的一次性提示（壳侧注入恢复时写入）。
 * 返回 null 表示本次启动没有发生过恢复，调用方不必打扰用户。
 */
export function consumeJustRestoredMarker(): { source: string; keys: number; at: number } | null {
  try {
    const raw = localStorage.getItem(JUST_RESTORED_KEY)
    if (!raw) return null
    localStorage.removeItem(JUST_RESTORED_KEY)
    const parsed = JSON.parse(raw) as { source?: string; keys?: number; at?: number }
    return {
      source: String(parsed.source ?? ''),
      keys: Number(parsed.keys ?? 0),
      at: Number(parsed.at ?? 0),
    }
  } catch {
    // 内容损坏也一并清掉，避免每次启动都重试
    try { localStorage.removeItem(JUST_RESTORED_KEY) } catch { /* 忽略 */ }
    return null
  }
}
