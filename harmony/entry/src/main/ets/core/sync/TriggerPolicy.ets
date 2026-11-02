// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/TriggerPolicy.ets @ sha256:e653ab85e9385acff686da21c9a56a3d2f0594cc264c62dd2f7b0b0b80f00954
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 同步触发策略（纯逻辑，无 @kit 依赖，Node 可测）
 *
 * 把「什么时候启动调度器 / 后台怎么降频 / 兜底间隔多少」从 UIAbility 与调度器里抽出来，
 * 便于 p1-kernel 直接断言（DESIGN-v2 §8 M12 / §11 P1）。
 */

/** 前台兜底同步间隔（秒）：watcher 失效时的保险（DESIGN-v2 要求 300 → 120） */
export const CLOUD_FALLBACK_SEC_FOREGROUND: number = 120
/** 后台降频后的兜底间隔（秒）：省电，回前台会立刻补一轮 */
export const CLOUD_FALLBACK_SEC_BACKGROUND: number = 300

/**
 * 冷启动是否启动调度器。
 * autoSync=false 时只保留本地能力：不跑启动同步、不挂 watcher、不写 presence
 * （此前 SyncCenter 只看 layoutOk，用户在设置里关掉自动同步也照样后台同步）。
 */
export function shouldStartScheduler(layoutOk: boolean, autoSync: boolean): boolean {
  return layoutOk && autoSync
}

/** 兜底定时器间隔：前后台不同 */
export function fallbackIntervalSec(background: boolean): number {
  return background ? CLOUD_FALLBACK_SEC_BACKGROUND : CLOUD_FALLBACK_SEC_FOREGROUND
}

/** 后台是否继续 presence 心跳（后台心跳没意义且费电/费云 IO） */
export function shouldHeartbeatPresence(background: boolean): boolean {
  return !background
}
