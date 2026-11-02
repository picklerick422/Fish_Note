// GENERATED from FishNotePhone/entry/src/main/ets/core/db/Rdb.ets @ sha256:381a8a5a15c8d936e6a40730683235e9c1e2c5afe988661b30ada37f323963f3
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · RelationalStore 单例
 *
 * 唯一初始化入口：`await Rdb.init(this.context)`（EntryAbility.onCreate 调用）。
 * 其他层（RdbSyncStore / ChatRepo / MetaRepo）只通过 `Rdb.get()` 取已就绪的 store，
 * 避免每处都重复 getRdbStore（多实例会让事务/索引行为不可预期）。
 */
import { relationalStore } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { Migrations } from './Migrations'
import { Logger } from '../util/Logger'

const TAG = 'Rdb'
const STORE_NAME = 'fishnote.db'

export class Rdb {
  private static store: relationalStore.RdbStore | null = null

  /** 初始化数据库（幂等：重复调用直接返回） */
  static async init(context: common.UIAbilityContext): Promise<void> {
    if (Rdb.store !== null) {
      return
    }
    const config: relationalStore.StoreConfig = {
      name: STORE_NAME,
      securityLevel: relationalStore.SecurityLevel.S1
    }
    const store: relationalStore.RdbStore = await relationalStore.getRdbStore(context, config)
    await Migrations.run(store)
    Rdb.store = store
    Logger.info(TAG, '数据库就绪：' + STORE_NAME + ' version=' + store.version.toString())
  }

  /** 是否已初始化（UI 可以据此提示"数据层未就绪"） */
  static isReady(): boolean {
    return Rdb.store !== null
  }

  /** 取已就绪的 store；未初始化直接抛错，避免静默写入失败 */
  static get(): relationalStore.RdbStore {
    const store: relationalStore.RdbStore | null = Rdb.store
    if (store === null) {
      throw new Error('Rdb 未初始化：请先在 EntryAbility 中 await Rdb.init(context)')
    }
    return store
  }
}
