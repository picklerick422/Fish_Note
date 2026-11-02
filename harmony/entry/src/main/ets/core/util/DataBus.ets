// GENERATED from FishNotePhone/entry/src/main/ets/core/util/DataBus.ets @ sha256:9a6b4f76959b1cec60a78baf2152c66a288056fe73ce8d0207d5e353fcc382ee
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 数据变更事件总线（纯逻辑，ArkTS/TS 双兼容）
 *
 * 约定：
 * - Repo 写入本地后 notify 对应 topic；
 * - 同步引擎 apply 远端 op 后同样 notify（UI 无感刷新）；
 * - 页面在 aboutToAppear 订阅、aboutToDisappear 取消订阅；
 * - 回调里只做「重新拉取 + 重新赋值」，不要做耗时操作。
 */

type VoidFn = () => void

class Topic {
  listeners: Array<VoidFn> = []

  on(cb: VoidFn): void {
    if (this.listeners.indexOf(cb) < 0) {
      this.listeners.push(cb)
    }
  }

  off(cb: VoidFn): void {
    const i: number = this.listeners.indexOf(cb)
    if (i >= 0) {
      this.listeners.splice(i, 1)
    }
  }

  emit(): void {
    const copy: Array<VoidFn> = this.listeners.slice()
    for (let i = 0; i < copy.length; i++) {
      try {
        copy[i]()
      } catch (e) {
        console.error('[FishNote][DataBus] listener error: ' + e)
      }
    }
  }
}

export class DataBus {
  private static notesTopic: Topic = new Topic()
  private static notebooksTopic: Topic = new Topic()
  private static reportsTopic: Topic = new Topic()
  private static chatTopic: Topic = new Topic()
  private static syncTopic: Topic = new Topic()

  static onNotes(cb: VoidFn): void {
    DataBus.notesTopic.on(cb)
  }

  static offNotes(cb: VoidFn): void {
    DataBus.notesTopic.off(cb)
  }

  static notifyNotes(): void {
    DataBus.notesTopic.emit()
  }

  static onNotebooks(cb: VoidFn): void {
    DataBus.notebooksTopic.on(cb)
  }

  static offNotebooks(cb: VoidFn): void {
    DataBus.notebooksTopic.off(cb)
  }

  static notifyNotebooks(): void {
    DataBus.notebooksTopic.emit()
  }

  static onReports(cb: VoidFn): void {
    DataBus.reportsTopic.on(cb)
  }

  static offReports(cb: VoidFn): void {
    DataBus.reportsTopic.off(cb)
  }

  static notifyReports(): void {
    DataBus.reportsTopic.emit()
  }

  static onChat(cb: VoidFn): void {
    DataBus.chatTopic.on(cb)
  }

  static offChat(cb: VoidFn): void {
    DataBus.chatTopic.off(cb)
  }

  static notifyChat(): void {
    DataBus.chatTopic.emit()
  }

  static onSync(cb: VoidFn): void {
    DataBus.syncTopic.on(cb)
  }

  static offSync(cb: VoidFn): void {
    DataBus.syncTopic.off(cb)
  }

  static notifySync(): void {
    DataBus.syncTopic.emit()
  }
}
