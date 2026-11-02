// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/Epoch.ets @ sha256:f1e49c7d6f33a413ac242cdb4382b1dc2006ff9f784dd60aeace9ce9627180a5
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · opId epoch（纯函数、无 IO，可被 Node 回归测试直接 import）
 *
 * 背景：opId 原本是 `<deviceId>:<seq>`，seq 持久化在 RDB meta `oplog.seq`。
 * 备份恢复 / 换机迁移会把整个 databases/ 搬回来，seq 随之回退；云端设备文件按 opId
 * 去重（CloudFileStore.appendOwnOps），命中重复后仍然 ack，导致新编辑被静默丢弃。
 *
 * 解法（最小侵入、保持云格式向前兼容）：
 * - opId 改为三段式 `<deviceId>:<epoch>:<seq>`；
 * - 本地 meta 保存 `device.epoch`（默认 1）；
 * - 启动 / 首轮同步前，用云端自己设备文件的 (epoch, maxSeq) 与本地 (epoch, nextSeq)
 *   校正，只前进不回退；校正后 (deviceId, epoch, seq) 永不复用；
 * - 旧两段式 opId 仍可解析（epoch = 0），历史 op 不重写、去重不受影响。
 */

/** meta 键：本机 opId epoch（首次启动默认 1） */
export const META_DEVICE_EPOCH: string = 'device.epoch'
/** meta 键：oplog 自增序号（最后用掉的 seq；'' = 从未写过） */
export const META_OPLOG_SEQ: string = 'oplog.seq'
/** epoch 缺省值：旧库升级 / 首次启动 */
export const DEFAULT_EPOCH: number = 1

/** 校正结果：下一次写入应使用的 epoch / seq */
export interface EpochState {
  epoch: number
  nextSeq: number
}

/** opId 解析结果（旧两段式 epoch = 0） */
export interface ParsedOpId {
  deviceId: string
  epoch: number
  seq: number
}

/** 正整数兜底（非有限数 / <=0 一律回退） */
function safePositiveInt(v: number, fallback: number): number {
  if (!Number.isFinite(v)) {
    return fallback
  }
  const n: number = Math.floor(v)
  if (n <= 0) {
    return fallback
  }
  return n
}

/** 编码 opId：`<deviceId>:<epoch>:<seq>`（epoch < 1 视为 1） */
export function opIdOf(deviceId: string, epoch: number, seq: number): string {
  const ep: number = safePositiveInt(epoch, DEFAULT_EPOCH)
  return deviceId + ':' + ep.toString() + ':' + seq.toString()
}

/**
 * 解析 opId；兼容旧两段式 `<deviceId>:<seq>`（epoch = 0）。
 * 非法输入返回全空 / 0（调用方按「不认识的历史 opId」处理，不要据此删数据）。
 */
export function parseOpId(opId: string): ParsedOpId {
  const empty: ParsedOpId = { deviceId: '', epoch: 0, seq: 0 }
  if (opId === '') {
    return empty
  }
  const parts: string[] = opId.split(':')
  if (parts.length < 2) {
    return empty
  }
  const seqText: string = parts[parts.length - 1]
  const seq: number = Number(seqText)
  if (seqText.trim() === '' || !Number.isFinite(seq) || seq <= 0) {
    return empty
  }
  if (parts.length === 2) {
    const legacy: ParsedOpId = { deviceId: parts[0], epoch: 0, seq: Math.floor(seq) }
    return legacy
  }
  const epochText: string = parts[parts.length - 2]
  const epoch: number = Number(epochText)
  if (epochText.trim() === '' || !Number.isFinite(epoch) || epoch < 0) {
    return empty
  }
  const prefix: string[] = parts.slice(0, parts.length - 2)
  const parsed: ParsedOpId = {
    deviceId: prefix.join(':'),
    epoch: Math.floor(epoch),
    seq: Math.floor(seq)
  }
  return parsed
}

/** 本地 meta `oplog.seq`（最后用掉的 seq）→ 下一次可用的 nextSeq（'' / 非法 → 1） */
export function nextSeqFromMeta(raw: string): number {
  const last: number = Number(raw)
  if (!Number.isFinite(last) || last <= 0) {
    return 1
  }
  return Math.floor(last) + 1
}

/** 本地 meta `device.epoch` → epoch（'' / 非法 / <1 → 1） */
export function epochFromMeta(raw: string): number {
  const ep: number = Number(raw)
  if (!Number.isFinite(ep) || ep < DEFAULT_EPOCH) {
    return DEFAULT_EPOCH
  }
  return Math.floor(ep)
}

/** nextSeq → 要写回 `oplog.seq` 的最后 seq（nextSeq - 1，最小 0） */
export function lastSeqOf(nextSeq: number): number {
  return safePositiveInt(nextSeq, 1) - 1
}

/**
 * 校正本地 (epoch, nextSeq)：只有云端更「新」时前进，绝不回退。
 * 触发条件（满足任一即需要校正）：
 * - cloudEpoch > localEpoch：云端文件已经被更高 epoch 写过；
 * - cloudMaxSeq >= localNextSeq：下一次分配的 seq 会撞上云端已有的 seq。
 * 结果：nextSeq = cloudMaxSeq + 1（保证后续 seq 一定大于云端已见）；
 *       epoch = max(localEpoch, cloudEpoch + 1)（保证不与云端已见 epoch 复用，且不回退）。
 */
export function reconcileEpoch(localEpoch: number, localNextSeq: number,
  cloudEpoch: number, cloudMaxSeq: number): EpochState {
  const localEp: number = epochFromMeta(localEpoch.toString())
  const localNext: number = safePositiveInt(localNextSeq, 1)
  let cloudEp: number = 0
  if (Number.isFinite(cloudEpoch) && cloudEpoch > 0) {
    cloudEp = Math.floor(cloudEpoch)
  }
  let cloudMax: number = 0
  if (Number.isFinite(cloudMaxSeq) && cloudMaxSeq > 0) {
    cloudMax = Math.floor(cloudMaxSeq)
  }
  if (!(cloudEp > localEp || cloudMax >= localNext)) {
    const same: EpochState = { epoch: localEp, nextSeq: localNext }
    return same
  }
  let nextEpoch: number = cloudEp + 1
  if (localEp > nextEpoch) {
    nextEpoch = localEp
  }
  const next: EpochState = { epoch: nextEpoch, nextSeq: cloudMax + 1 }
  return next
}
