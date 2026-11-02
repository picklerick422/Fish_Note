// GENERATED from FishNotePhone/entry/src/main/ets/core/util/Logger.ets @ sha256:c9447ebd5d7f342b0c1bd3099ef96a125cb838c7e01ed5ff8f8fdfdcd5479790
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 日志（纯逻辑，用 console，避免 @kit 依赖导致 Node 不可跑）
 * 设备侧 console 输出会进 hilog，可在 DevEco Log 窗口查看。
 */

const PREFIX: string = '[FishNote]'

export class Logger {
  static debug(tag: string, msg: string): void {
    console.debug(PREFIX + '[' + tag + '] ' + msg)
  }

  static info(tag: string, msg: string): void {
    console.info(PREFIX + '[' + tag + '] ' + msg)
  }

  static warn(tag: string, msg: string): void {
    console.warn(PREFIX + '[' + tag + '] ' + msg)
  }

  static error(tag: string, msg: string): void {
    console.error(PREFIX + '[' + tag + '] ' + msg)
  }

  /** 把未知异常转成人话（UI 直接展示） */
  static describeError(e: Object): string {
    if (e === undefined || e === null) {
      return '未知错误'
    }
    const err = e as Error
    if (err !== undefined && err.message !== undefined && err.message.length > 0) {
      return err.message
    }
    return e.toString()
  }
}
