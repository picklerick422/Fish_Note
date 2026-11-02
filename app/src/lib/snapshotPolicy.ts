/**
 * 快照 / 云备份载荷的**键策略**（P0 止血，对应审计缺陷 A1 / A5 / C2）。
 *
 * 现状缺陷：`shellAutosave.buildSnapshotPayload()` 与壳侧拉取路径都把 localStorage 里
 * 所有 `sg-*` **原样**打进载荷，于是混进了三类绝不能进快照的键：
 *   1. 生命周期 / 版本键（`sg-data-version`）：恢复时逐键写回，而 `migrate.ts` 发现版本
 *      不符会立刻清空全部 `sg-*` —— 升级后首启「恢复旧载荷 → 再清库」，数据全灭。
 *   2. 可重建缓存 / 临时态（`sg-memory-cache` 的 cursors/blockHashes、`sg-ai-completion`、
 *      `sg-capture-deadline` …）：体积大、可重算，恢复时反而用旧缓存覆盖新缓存（C2）。
 *
 * 这里只做**键级**白名单：保留一切用户内容与设备态，剔除上面三类。
 *
 * ⚠ 本模块必须保持「零 import 的纯函数」，原因有两个：
 *   - Web 侧快照链路与壳侧都要用同一套判据；
 *   - `scripts/verify/p0-webapp.mjs` 用 Node 24 的类型擦除直接 import 本文件做断言。
 * 壳侧 `harmony/.../Index.ets` 里有一份等价常量（ArkTS 不能 import TS），改动时**两边同步**。
 */

/** 明确排除的完整键名 */
export const SNAPSHOT_EXCLUDED_KEYS: readonly string[] = [
  // ① 版本键：恢复旧值会触发 migrate 清库（A1）
  'sg-data-version',
  // ② 可重建缓存 / 临时态（A5、C2）
  'sg-memory-cache',
  'sg-memory-config-cache',
  'sg-memory-aimerge-knowledge',
  'sg-metrics',
  'sg-ai-completion',
  'sg-capture-deadline',
  'sg-stats-badge-seen',
  'sg-assistant-typed',
  'sg-auto-stack-hint',
  'sg-weread-skill-tmp',
]

/**
 * ⚠ 刻意**不**排除 `sg-interactions-migrated`：它标记的是 `sg-interactions` 的内容状态，
 * 两者必须同进同出 —— 只恢复数据不恢复标记会让 `migrate.ts` 重跑 daily-history 迁移并产生重复。
 */
/** 排除的键名前缀（每次会话 / 每条记录一个键的临时态） */
export const SNAPSHOT_EXCLUDED_PREFIXES: readonly string[] = ['sg-ai-session-', 'sg-memory-mock-']

/** 载荷里**必须保留**的键：恢复判据依赖它（见 canRestoreSnapshot） */
export const SNAPSHOT_CAT_KEY = 'sg-data-created-at'

/** 该 localStorage 键是否应该进快照载荷 */
export function isSnapshotKey(name: string): boolean {
  if (!name.startsWith('sg-')) return false
  if (SNAPSHOT_EXCLUDED_KEYS.includes(name)) return false
  for (const prefix of SNAPSHOT_EXCLUDED_PREFIXES) {
    if (name.startsWith(prefix)) return false
  }
  return true
}

/** 过滤键名清单（保持原顺序；未知新键默认保留，前向兼容） */
export function filterSnapshotKeys(names: readonly string[]): string[] {
  return names.filter((name) => isSnapshotKey(name))
}

/**
 * 从载荷 JSON 读数据生命周期标记 `sg-data-created-at`。
 * 解析失败 / 字段缺失 / 非字符串一律返回 ''（调用方据此拒绝恢复）。
 */
export function readSnapshotCat(payloadJson: string): string {
  try {
    const parsed = JSON.parse(payloadJson) as Record<string, unknown>
    const value = parsed[SNAPSHOT_CAT_KEY]
    return typeof value === 'string' ? value : ''
  } catch {
    return ''
  }
}

/**
 * 恢复闸门：只有「快照生命周期严格早于当前生命周期」才允许整包恢复。
 * 与壳侧 `readRestoreSnapshot()` 的 `if(!snapCat||snapCat>=curCat) continue` 同义，
 * 额外显式要求 curCat 非空（老版本 Web 没有该键时绝不自动恢复）。
 */
export function canRestoreSnapshot(snapCat: string, curCat: string): boolean {
  if (!snapCat || !curCat) return false
  return snapCat < curCat
}

/**
 * 按键名清单 + 读值函数拼出与壳侧完全同构的载荷 `{"__k":[...],键:值...}`。
 *
 * 抽成纯函数是为了让「哪些键会进载荷」这件事**可测**：`buildSnapshotPayload()`
 * 只负责从 localStorage 收集键名，拼装与过滤都走这里。
 * 值一律 JSON.stringify（null → 空串），与既有实现逐字节一致，壳侧逻辑无需改动。
 */
export function assembleSnapshotPayload(
  names: readonly string[],
  read: (name: string) => string | null,
): { json: string; keys: number } {
  const kept = filterSnapshotKeys(names)
  let json = `{"__k":[${kept.map((name) => JSON.stringify(name)).join(',')}]`
  for (const name of kept) {
    json += `,${JSON.stringify(name)}:${JSON.stringify(read(name) ?? '')}`
  }
  json += '}'
  return { json, keys: kept.length }
}
