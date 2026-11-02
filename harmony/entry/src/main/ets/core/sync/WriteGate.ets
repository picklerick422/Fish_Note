// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/WriteGate.ets @ sha256:a7469747216e9d5f6f38b7448e46a73c87a48f47cad7b55c033d0a5a465c1a6a
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 写队列（WriteGate，纯逻辑，无 @kit 依赖，Node 可测）
 *
 * 目的：把「UI 本地写」（Repo.save / remove）与「pull 应用」（CloudSyncEngine.applyRemotePayload /
 * importDoc）串行化，禁止两路并发写 entities/bases —— 否则「读旧版本 → 打时钟 → 写回」的竞态
 * 会让一方的修改被整篇覆盖（DESIGN-v2 §8 M6 / §10 INV-3、INV-5）。
 *
 * 约定：
 * - 临界区里只调用一次存储事务（BaseRepo.writeLocalUngated / RdbSyncStore.writeLocal），
 *   保证「合并前读到的本地文档」不会被另一路写插队；
 * - 不可重入！持有 gate 的临界区内必须调用 *Ungated 的内部写方法，否则会死锁；
 * - 任务抛错会向调用方传播，队列自动释放，失败不阻塞后续写入。
 */
export class WriteGate {
  private chain: Promise<void> = Promise.resolve()

  /** 排队执行；返回的 Promise 反映该任务自身的成功/失败，永不污染后续排队任务 */
  run(task: () => Promise<void>): Promise<void> {
    const next: Promise<void> = this.chain.then((): Promise<void> => task())
    this.chain = next.then((): void => {
    }, (): void => {
    })
    return next
  }
}

/** 全局唯一写队列：所有写入口共用一把（进程内单实例） */
export const writeGate: WriteGate = new WriteGate()
