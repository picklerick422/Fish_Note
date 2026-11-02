/**
 * ShellFramePusher.ets —— 壳 → Web 推送帧（window.__fishsync）与 64KB 分层重试
 *
 * 契约（BRIDGE-v2 §4）：
 * - 帧脚本：`window.__fishsync(<json 字面量>)`，单片脚本 ≤ 64KB；
 * - applyPatches 超过上限时按条数二分重试，保证不整帧丢弃；
 * - 其它帧（status/conflict/hydrate/log）超限时只记诊断，绝不截断成非法 JSON。
 */

import type { ShellEvalPort } from './ShellSyncPorts'
import {
  ShellPatch,
  shellUtf8Length,
  SHELL_MAX_FRAME_BYTES
} from './ShellSyncTypes'
import {
  shellApplyPatchesFrameJson,
  shellConflictFrameJson,
  shellHydrateFrameJson,
  shellLogFrameJson,
  shellPushFrameScript,
  shellStatusFrameJson
} from './ShellSyncCodec'

/** 单帧推送结果（bytes 为脚本 UTF-8 字节数，便于诊断） */
export interface ShellPushResult {
  ok: boolean
  frames: number
  bytes: number
}

/** 推送器：把 JSON 帧转成 JS 脚本并交给 eval 端口 */
export class ShellFramePusher {
  private port: ShellEvalPort
  private webReady: boolean = false
  private bytesSent: number = 0
  private framesSent: number = 0

  constructor(port: ShellEvalPort) {
    this.port = port
  }

  /** Web 是否已注册 window.__fishsync（由收到 syncHello 置真） */
  setWebReady(ready: boolean): void {
    this.webReady = ready
  }

  isWebReady(): boolean {
    return this.webReady
  }

  /** 累计已发送字节（诊断） */
  getBytesSent(): number {
    return this.bytesSent
  }

  /** 累计帧数（诊断） */
  getFramesSent(): number {
    return this.framesSent
  }

  /** 发送一个帧；超限/未就绪/求值失败返回 false（不抛） */
  async pushFrame(frameJson: string): Promise<boolean> {
    if (!this.webReady) {
      return false
    }
    const script: string = shellPushFrameScript(frameJson)
    const bytes: number = shellUtf8Length(script)
    if (bytes > SHELL_MAX_FRAME_BYTES) {
      return false
    }
    let ok: boolean = false
    try {
      ok = await this.port.evalScript(script)
    } catch (e) {
      ok = false
    }
    if (ok) {
      this.bytesSent += bytes
      this.framesSent += 1
    }
    return ok
  }

  /** 补丁帧：按 64KB 上限切片 + 失败二分，全部成功才算成功 */
  async pushPatches(patches: ShellPatch[], seq: number): Promise<ShellPushResult> {
    const result: ShellPushResult = { ok: true, frames: 0, bytes: 0 }
    if (!this.webReady || patches.length === 0) {
      return result
    }
    await this.pushPatchRange(patches, 0, patches.length, seq, result)
    return result
  }

  /** 二分推送 [from,to)：先整段，失败且长度 >1 则折半递归 */
  private async pushPatchRange(patches: ShellPatch[], from: number, to: number, seq: number,
    result: ShellPushResult): Promise<boolean> {
    const slice: ShellPatch[] = patches.slice(from, to)
    const frame: string = shellApplyPatchesFrameJson(slice, seq)
    const script: string = shellPushFrameScript(frame)
    const bytes: number = shellUtf8Length(script)
    if (bytes <= SHELL_MAX_FRAME_BYTES) {
      let ok: boolean = false
      try {
        ok = await this.port.evalScript(script)
      } catch (e) {
        ok = false
      }
      if (ok) {
        this.bytesSent += bytes
        this.framesSent += 1
        result.frames += 1
        result.bytes += bytes
        return true
      }
    }
    if (to - from <= 1) {
      // 单条也放不下：放弃这一条（记诊断，由 Web 侧 pull 兜底）
      result.ok = false
      return false
    }
    const mid: number = from + Math.floor((to - from) / 2)
    const left: boolean = await this.pushPatchRange(patches, from, mid, seq, result)
    const right: boolean = await this.pushPatchRange(patches, mid, to, seq, result)
    return left && right
  }

  /** 状态帧 */
  async pushStatus(statusJson: string): Promise<boolean> {
    return this.pushFrame(shellStatusFrameJson(statusJson))
  }

  /** 冲突帧 */
  async pushConflict(conflictJson: string): Promise<boolean> {
    return this.pushFrame(shellConflictFrameJson(conflictJson))
  }

  /** hydrate 通知帧 */
  async pushHydrate(batchId: string, index: number, total: number): Promise<boolean> {
    return this.pushFrame(shellHydrateFrameJson(batchId, index, total))
  }

  /** 诊断日志帧（仅 diag 开启时由调用方决定是否发） */
  async pushLog(level: string, msg: string): Promise<boolean> {
    return this.pushFrame(shellLogFrameJson(level, msg))
  }
}
