/**
 * ShellCloudFs.ets —— 壳侧云目录文件系统适配器（2in1 端云文件协同目录）
 *
 * 移植自手机端 `core/sync/cloud/CloudFs.ets`（DeviceCloudFs）：
 * 同一套「端云文件协同」语义在 2in1 上同样可用（cloudFileDir 由系统同步到云盘），
 * 差异只是壳侧不自己写 devices/<id>.json（那是生成内核的行为），本类只提供 CloudFsPort 的能力。
 *
 * 约定（与生成内核 CloudFileStore 的端口契约一致）：
 * - 所有方法不抛异常：文件不存在读空、写失败返回 false，云目录不可用属于预期内情况；
 * - location===2 表示「仅云端元数据」，读前必须 CloudFileCache.start 触发实体缓存，否则读空；
 * - 原子写 = 写 <path>.tmp → close（落盘）→ unlink 目标 → rename。
 */

import { cloudSync, fileIo as fs, fileUri } from '@kit.CoreFileKit'
import { BusinessError } from '@kit.BasicServicesKit'
import { Logger } from '../../core/util/Logger'
import type { ShellCloudPort, ShellCloudStat, ShellWatchHandle } from '../ShellSyncPorts'

const TAG: string = 'ShellCloudFs'
/** 监听全部事件（创建/删除/修改/移动），只当作「有变化」信号，不解析文件名 */
const WATCH_FLAGS: number = 0x0fff

/** statSync 的 mtime 在部分版本/机型上是秒、部分是毫秒，统一归一到毫秒 */
function normalizeMtime(raw: number): number {
  if (raw > 1e12) {
    return raw
  }
  return Math.round(raw * 1000)
}

/** 取父目录 */
function parentDir(path: string): string {
  const idx: number = path.lastIndexOf('/')
  if (idx <= 0) {
    return ''
  }
  return path.substring(0, idx)
}

/** 确保目录存在（已存在算成功；失败返回 false，不抛） */
function ensureDir(dir: string): boolean {
  if (dir === '') {
    return false
  }
  try {
    if (fs.accessSync(dir)) {
      return true
    }
    fs.mkdirSync(dir, true)
    return true
  } catch (e) {
    try {
      fs.mkdirSync(dir, true)
      return true
    } catch (e2) {
      const err: BusinessError = e2 as BusinessError
      Logger.warn(TAG, 'mkdir 失败 ' + dir + ' code=' + err.code.toString() + ' msg=' + err.message)
      return false
    }
  }
}

/** 目录监听句柄：只保存 stop 函数，避免显式书写 Watcher 类型 */
class ShellFsWatchHandle implements ShellWatchHandle {
  private stopper: () => void
  private closed: boolean = false

  constructor(stopper: () => void) {
    this.stopper = stopper
  }

  close(): void {
    if (this.closed) {
      return
    }
    this.closed = true
    try {
      this.stopper()
    } catch (e) {
      // 句柄已失效：忽略
    }
  }
}

/** 壳侧云目录端口实现（CloudFsPort） */
export class ShellCloudFs implements ShellCloudPort {
  async readFile(path: string): Promise<string> {
    if (path === '') {
      return ''
    }
    try {
      if (!fs.accessSync(path)) {
        return ''
      }
      const cached: boolean = await this.ensureCached(path)
      if (!cached) {
        return ''
      }
      return fs.readTextSync(path)
    } catch (e) {
      const err: BusinessError = e as BusinessError
      Logger.warn(TAG, 'readFile 失败 ' + path + ' code=' + err.code.toString() + ' msg=' + err.message)
      return ''
    }
  }

  /** 仅云端元数据（location===2）时先触发实体缓存，再读才有内容 */
  private async ensureCached(path: string): Promise<boolean> {
    let location: number = 0
    try {
      location = fs.statSync(path).location
    } catch (e) {
      return true
    }
    if (location !== 2) {
      return true
    }
    try {
      const cache: cloudSync.CloudFileCache = new cloudSync.CloudFileCache()
      const uri: string = fileUri.getUriFromPath(path)
      await cache.start(uri)
      return true
    } catch (e) {
      const err: BusinessError = e as BusinessError
      Logger.warn(TAG, '云端文件缓存失败 ' + path + ' code=' + err.code.toString() + ' msg=' + err.message)
      return false
    }
  }

  async writeFileAtomic(path: string, content: string): Promise<boolean> {
    if (path === '') {
      return false
    }
    const dir: string = parentDir(path)
    if (!ensureDir(dir)) {
      return false
    }
    const tmp: string = path + '.tmp'
    try {
      const file = fs.openSync(tmp, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
      try {
        fs.writeSync(file.fd, content)
      } finally {
        fs.closeSync(file)
      }
      try {
        fs.unlinkSync(path)
      } catch (e) {
        // 目标不存在：正常
      }
      fs.renameSync(tmp, path)
      return true
    } catch (e) {
      const err: BusinessError = e as BusinessError
      Logger.warn(TAG, 'writeFileAtomic 失败 ' + path + ' code=' + err.code.toString() + ' msg=' + err.message)
      try {
        fs.unlinkSync(tmp)
      } catch (e2) {
        // 清理临时文件失败：忽略
      }
      return false
    }
  }

  /** 原地覆盖写（只给 presence 心跳用）：不落 .tmp、不 unlink、不 rename，避免云盘冲突副本 */
  async writeFileInPlace(path: string, content: string): Promise<boolean> {
    if (path === '') {
      return false
    }
    const dir: string = parentDir(path)
    if (!ensureDir(dir)) {
      return false
    }
    try {
      const file = fs.openSync(path, fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC)
      try {
        fs.writeSync(file.fd, content)
      } finally {
        fs.closeSync(file)
      }
      return true
    } catch (e) {
      const err: BusinessError = e as BusinessError
      Logger.warn(TAG, 'writeFileInPlace 失败 ' + path + ' code=' + err.code.toString() + ' msg=' + err.message)
      return false
    }
  }

  async listDir(dir: string): Promise<string[]> {
    const out: string[] = []
    if (dir === '') {
      return out
    }
    try {
      if (!fs.accessSync(dir)) {
        return out
      }
      const names: string[] = fs.listFileSync(dir)
      for (let i = 0; i < names.length; i += 1) {
        out.push(names[i])
      }
    } catch (e) {
      const err: BusinessError = e as BusinessError
      Logger.warn(TAG, 'listDir 失败 ' + dir + ' code=' + err.code.toString() + ' msg=' + err.message)
    }
    return out
  }

  async stat(path: string): Promise<ShellCloudStat> {
    const out: ShellCloudStat = { exists: false, size: 0, mtime: 0, location: 0 }
    if (path === '') {
      return out
    }
    try {
      if (!fs.accessSync(path)) {
        return out
      }
      const st = fs.statSync(path)
      out.exists = true
      out.size = st.size
      out.mtime = normalizeMtime(st.mtime)
      out.location = st.location
    } catch (e) {
      return out
    }
    return out
  }

  async mkdir(dir: string): Promise<void> {
    ensureDir(dir)
  }

  async exists(path: string): Promise<boolean> {
    if (path === '') {
      return false
    }
    try {
      return fs.accessSync(path)
    } catch (e) {
      return false
    }
  }

  async remove(path: string): Promise<void> {
    if (path === '') {
      return
    }
    try {
      if (fs.accessSync(path)) {
        fs.unlinkSync(path)
      }
    } catch (e) {
      // 删除失败（不存在/被占用）：同步链路不关心
    }
  }

  /** 云端上传状态（0..5 / -1 未知）；失败降级为 -1，绝不拖垮调链路 */
  async uploadState(path: string): Promise<number> {
    if (path === '') {
      return -1
    }
    try {
      const uri: string = fileUri.getUriFromPath(path)
      const state: cloudSync.FileState = cloudSync.getCoreFileSyncState(uri)
      return state as number
    } catch (e) {
      return -1
    }
  }

  watch(dir: string, callback: () => void): ShellWatchHandle | null {
    if (dir === '' || !ensureDir(dir)) {
      return null
    }
    try {
      const watcher = fs.createWatcher(dir, WATCH_FLAGS, (): void => {
        callback()
      })
      watcher.start()
      const handle: ShellWatchHandle = new ShellFsWatchHandle((): void => {
        try {
          watcher.stop()
        } catch (stopErr) {
          // watcher 已随目录失效：忽略
        }
      })
      return handle
    } catch (e) {
      const err: BusinessError = e as BusinessError
      Logger.warn(TAG, 'watch 不可用 ' + dir + ' code=' + err.code.toString() + ' msg=' + err.message)
      return null
    }
  }
}
