// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/cloud/CloudPaths.ets @ sha256:bbd69d013e000b9631078b9ce46bc5eddde54286034565a3d12bf2deacf2690e
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * CloudPaths.ets —— 华为云空间「端云文件协同」目录布局（纯函数，零依赖）
 *
 * 为什么单独抽一个文件：
 * 1) 路径拼接是最容易被写错、也最需要单元测试的部分。本文件不 import 任何
 *    @kit.* / fs / 存储，所以可以被 node 直接跑（tools/verify/cloud-sync-test.mjs
 *    覆盖了云端路径拼接与文件名解析）。
 * 2) 布局契约集中在一处：所有模块（CloudFileStore / CloudFileTransport /
 *    SyncCenter / 测试）都从本文件取路径，避免各处字符串拼出不一致的目录。
 *
 * 云目录 = UIAbilityContext.cloudFileDir（= /data/storage/el2/cloud）。
 * 系统对「应用沙箱内的 CloudFileDir」提供跨设备文件级双向同步：文件内容由系统
 * 负责上云/下行，应用不需要跑服务器、不需要网络代码、不需要处理账号与鉴权。
 *
 * 目录布局（2026-10 与 2in1 壳对齐后的最终版）：
 *
 *   <cloudFileDir>/fishnote/
 *     devices/<deviceId>.json    每台设备只写自己的追加式 oplog（op 数组，按 opId 去重）
 *     presence/<deviceId>.json   每台设备只写自己的在线/编辑状态（秒级更新；原地覆盖，不产生副本）
 *     latest.json                兼容 2in1（ArkWeb 壳）的整包快照，与 2in1 共用同一路径
 *
 * 为什么「每台设备只写自己的文件」：端云文件协同是文件级同步，没有服务端做合并。
 * 若两台设备写同一个文件，系统无法判断谁新谁旧（LWW 由文件 mtime 决定），会丢数据。
 * 让每台设备独占一个文件、读取时扫描所有设备文件做逻辑合并（复用 v1 的字段级 LWW +
 * 正文 3-way + 墓碑复活内核），就从根上消除了文件级冲突——文件级永不冲突。
 *
 * 为什么存在 devices/ 与 presence/ 两个子目录：presence 是秒级心跳，oplog 是分钟级增量；
 * 分开目录后 watch 回调可以按目录区分，且 presence 文件频繁改写不会污染 oplog 的 mtime 逻辑。
 */

/** 云目录下属于本应用的根目录名（与 2in1 壳的 CLOUD_SYNC_DIR_NAME 保持一致） */
export const CLOUD_ROOT_NAME: string = 'fishnote'
/** 设备 oplog 子目录 */
export const CLOUD_DEVICES_DIR_NAME: string = 'devices'
/** 设备 presence 子目录 */
export const CLOUD_PRESENCE_DIR_NAME: string = 'presence'
/** 兼容 2in1 的整包快照文件名（与 2in1 壳的 CLOUD_LATEST_FILE 保持一致） */
export const CLOUD_LATEST_FILE_NAME: string = 'latest.json'
/** 原子写用的临时文件后缀：先写 .tmp 再 rename，避免读到写了一半的 JSON */
export const CLOUD_TMP_SUFFIX: string = '.tmp'
/** 设备文件 schema 版本：将来若布局升级，靠它识别旧文件 */
export const CLOUD_SCHEMA_VERSION: number = 1
/** 本地写入后的合并推送防抖（毫秒）：避免连续编辑时频繁读整个云目录 */
export const CLOUD_DEBOUNCE_MS: number = 3000
/** 兼容快照最小重写间隔（毫秒）：latest.json 是整包数据，没必要每次同步都重写 */
export const CLOUD_COMPAT_MIN_INTERVAL_MS: number = 300000
/** 兼容快照大小上限（字节）：超过就跳过，避免把 2in1 的备份通道拖垮 */
export const CLOUD_COMPAT_MAX_BYTES: number = 2 * 1024 * 1024
/** presence 超过该秒数视为离线（不同设备时钟可能有偏差，取宽松值） */
export const CLOUD_PRESENCE_TTL_SEC: number = 120
/**
 * presence 心跳的最小重写间隔（毫秒）：内容没变时，最多这么久刷一次文件里的 `at` 时间戳。
 *
 * 为什么允许这么稀疏：对端判活只看 `at` + CLOUD_PRESENCE_TTL_SEC（时间戳判活），
 * 不依赖文件被频繁重写。取 TTL 的一半（60s）既能把「在线」维持住，又把写入频率
 * 从 4 次/分压到 1 次/分——presence 是每 15s 触发一次的心跳，但绝大多数心跳不需要落盘。
 */
export const CLOUD_PRESENCE_REFRESH_MS: number = 60000
/** 单次同步最多拉取的页数（每页 PULL_PAGE_LIMIT=200，40 页 = 8000 op，足够覆盖首装） */
export const CLOUD_PULL_MAX_PAGES: number = 40

/* ─────────────── v2 布局常量（DESIGN-v2 §5.1） ─────────────── */
/** 域级元信息文件名：<cloud>/fishnote/meta.json */
export const CLOUD_META_FILE_NAME: string = 'meta.json'
/** 设备目录名（v2：devices/<deviceId>/ 是目录，里面放 head.json 与段文件） */
export const CLOUD_HEAD_FILE_NAME: string = 'head.json'
/** 设备水位目录名（GC 依据） */
export const CLOUD_ACKS_DIR_NAME: string = 'acks'
/** 快照根目录名 */
export const CLOUD_SNAPSHOTS_DIR_NAME: string = 'snapshots'

/** 设备文件 id 的合法字符：deviceId 由本地 uuid 生成（dev-xxxx），只可能是这些 */
const SAFE_ID_PATTERN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-'

/** 去掉末尾斜杠（cloudFileDir 有时带、有时不带，统一后再拼接） */
export function stripTrailingSlash(path: string): string {
  let out: string = path
  while (out.length > 1 && out.charAt(out.length - 1) === '/') {
    out = out.substring(0, out.length - 1)
  }
  // 单独的 '/' 根目录保留原样
  if (out === '/') {
    return out
  }
  return out
}

/** <cloudFileDir>/fishnote；cloudBaseDir 为空时返回空串（表示云空间不可用） */
export function cloudRootDir(cloudBaseDir: string): string {
  const base: string = stripTrailingSlash(cloudBaseDir)
  if (base === '') {
    return ''
  }
  return base + '/' + CLOUD_ROOT_NAME
}

/** <cloudFileDir>/fishnote/devices */
export function cloudDevicesDir(cloudBaseDir: string): string {
  const root: string = cloudRootDir(cloudBaseDir)
  if (root === '') {
    return ''
  }
  return root + '/' + CLOUD_DEVICES_DIR_NAME
}

/** <cloudFileDir>/fishnote/presence */
export function cloudPresenceDir(cloudBaseDir: string): string {
  const root: string = cloudRootDir(cloudBaseDir)
  if (root === '') {
    return ''
  }
  return root + '/' + CLOUD_PRESENCE_DIR_NAME
}

/** <cloudFileDir>/fishnote/latest.json（兼容 2in1 的整包快照） */
export function cloudLatestPath(cloudBaseDir: string): string {
  const root: string = cloudRootDir(cloudBaseDir)
  if (root === '') {
    return ''
  }
  return root + '/' + CLOUD_LATEST_FILE_NAME
}

/** 设备 id 内的非法字符替换成 '_'；空 id 统一成 'unknown'（永远不会静默拼出空文件名） */
export function sanitizeDeviceId(deviceId: string): string {
  const raw: string = deviceId.trim()
  if (raw === '') {
    return 'unknown'
  }
  let out: string = ''
  for (let i = 0; i < raw.length; i++) {
    const ch: string = raw.charAt(i)
    if (SAFE_ID_PATTERN.indexOf(ch) >= 0) {
      out = out + ch
    } else {
      out = out + '_'
    }
  }
  if (out === '') {
    return 'unknown'
  }
  return out
}

/** <cloudFileDir>/fishnote/devices/<deviceId>.json */
export function cloudDevicePath(cloudBaseDir: string, deviceId: string): string {
  const dir: string = cloudDevicesDir(cloudBaseDir)
  if (dir === '') {
    return ''
  }
  return dir + '/' + sanitizeDeviceId(deviceId) + '.json'
}

/** <cloudFileDir>/fishnote/presence/<deviceId>.json（写路径与读侧解析共用 presenceFileName，避免两边拼出不一致的名字） */
export function cloudPresencePath(cloudBaseDir: string, deviceId: string): string {
  const dir: string = cloudPresenceDir(cloudBaseDir)
  if (dir === '') {
    return ''
  }
  return dir + '/' + presenceFileName(deviceId)
}

/**
 * 从 presence 文件名反解 deviceId：只接受规范名 `<安全id>.json`，其它一律返回 ''。
 *
 * 为什么必须严格：华为云空间在「同一文件本地与云端都被改过」时会把其中一份改名保留，
 * 形如 `dev-xxx(1).json`、`dev-xxx(2).json`（括号 + 数字）。旧版 presence 心跳用的是
 * 「写 .tmp → unlink 目标 → rename」的原子写，等于每次心跳都删掉再重建文件，于是云盘不断
 * 生成这种冲突副本（真机上堆到过 (1)…(10)）。这些副本内容与 canonical 文件同源、会随心跳
 * 过期，既不该参与判活，也不该留在云目录里撑长文件列表。
 */
export function presenceFileDeviceId(fileName: string): string {
  if (!fileName.endsWith('.json')) {
    return ''
  }
  const stem: string = fileName.substring(0, fileName.length - '.json'.length)
  if (stem === '') {
    return ''
  }
  for (let i = 0; i < stem.length; i++) {
    if (SAFE_ID_PATTERN.indexOf(stem.charAt(i)) < 0) {
      return ''
    }
  }
  return stem
}

/** 合法 presence 文件名（写路径与读侧解析共用同一规则，避免两边拼出不一致的名字） */
export function presenceFileName(deviceId: string): string {
  return sanitizeDeviceId(deviceId) + '.json'
}

/**
 * 是否 presence 目录里的垃圾文件：云盘冲突副本（`dev-xxx(1).json`）、旧版原子写残留的
 * `.tmp`、以及其它非法名。读侧遇到就跳过并顺手删除（presence 是纯状态广播，canonical
 * 文件丢了下次心跳会重建，删副本零风险）。
 */
export function isPresenceJunkFile(fileName: string): boolean {
  if (fileName === '') {
    return false
  }
  if (fileName.endsWith(CLOUD_TMP_SUFFIX)) {
    return true
  }
  if (!fileName.endsWith('.json')) {
    return false
  }
  return presenceFileDeviceId(fileName) === ''
}

/* ─────────────── v2 路径（纯函数，DESIGN-v2 §5.1） ─────────────── */

/** <cloud>/fishnote/meta.json */
export function cloudMetaPath(cloudBaseDir: string): string {
  const root: string = cloudRootDir(cloudBaseDir)
  if (root === '') {
    return ''
  }
  return root + '/' + CLOUD_META_FILE_NAME
}

/** <cloud>/fishnote/acks */
export function cloudAcksDir(cloudBaseDir: string): string {
  const root: string = cloudRootDir(cloudBaseDir)
  if (root === '') {
    return ''
  }
  return root + '/' + CLOUD_ACKS_DIR_NAME
}

/** <cloud>/fishnote/acks/<deviceId>.json（每台设备只写自己的水位） */
export function cloudAckPath(cloudBaseDir: string, deviceId: string): string {
  const dir: string = cloudAcksDir(cloudBaseDir)
  if (dir === '') {
    return ''
  }
  return dir + '/' + sanitizeDeviceId(deviceId) + '.json'
}

/** <cloud>/fishnote/snapshots */
export function cloudSnapshotsDir(cloudBaseDir: string): string {
  const root: string = cloudRootDir(cloudBaseDir)
  if (root === '') {
    return ''
  }
  return root + '/' + CLOUD_SNAPSHOTS_DIR_NAME
}

/** <cloud>/fishnote/snapshots/<deviceId> */
export function cloudDeviceSnapshotsDir(cloudBaseDir: string, deviceId: string): string {
  const dir: string = cloudSnapshotsDir(cloudBaseDir)
  if (dir === '') {
    return ''
  }
  return dir + '/' + sanitizeDeviceId(deviceId)
}

/** <cloud>/fishnote/snapshots/<deviceId>/<fileName> */
export function cloudSnapshotPath(cloudBaseDir: string, deviceId: string, fileName: string): string {
  const dir: string = cloudDeviceSnapshotsDir(cloudBaseDir, deviceId)
  if (dir === '') {
    return ''
  }
  return dir + '/' + fileName
}

/** <cloud>/fishnote/devices/<deviceId>（v2 设备目录） */
export function cloudDeviceDir(cloudBaseDir: string, deviceId: string): string {
  const dir: string = cloudDevicesDir(cloudBaseDir)
  if (dir === '') {
    return ''
  }
  return dir + '/' + sanitizeDeviceId(deviceId)
}

/** <cloud>/fishnote/devices/<deviceId>/head.json */
export function cloudHeadPath(cloudBaseDir: string, deviceId: string): string {
  const dir: string = cloudDeviceDir(cloudBaseDir, deviceId)
  if (dir === '') {
    return ''
  }
  return dir + '/' + CLOUD_HEAD_FILE_NAME
}

/** <cloud>/fishnote/devices/<deviceId>/<segmentFileName> */
export function cloudSegmentPath(cloudBaseDir: string, deviceId: string, fileName: string): string {
  const dir: string = cloudDeviceDir(cloudBaseDir, deviceId)
  if (dir === '') {
    return ''
  }
  return dir + '/' + fileName
}

/**
 * 从目录名反解 v2 deviceId：只接受安全字符的设备目录名（纯 id，不含 .json/.tmp）。
 * listDir(devices/) 会同时返回 v1 的 <id>.json 文件和 v2 的 <id>/ 目录，靠此区分。
 */
export function cloudDeviceDirId(dirName: string): string {
  if (dirName === '' || dirName.endsWith('.json') || dirName.endsWith(CLOUD_TMP_SUFFIX)) {
    return ''
  }
  for (let i = 0; i < dirName.length; i++) {
    if (SAFE_ID_PATTERN.indexOf(dirName.charAt(i)) < 0) {
      return ''
    }
  }
  return dirName
}

/**
 * 从文件名反解 deviceId：只接受 `<安全id>.json`，其它文件（.tmp/.corrupt/子目录）一律返回 ''。
 * 为什么需要：listDir 返回的是整目录，里面可能混着其他应用误写的文件或系统临时文件。
 */
export function cloudDeviceFileId(fileName: string): string {
  if (!fileName.endsWith('.json')) {
    return ''
  }
  const stem: string = fileName.substring(0, fileName.length - '.json'.length)
  if (stem === '' || stem === 'latest') {
    return ''
  }
  for (let i = 0; i < stem.length; i++) {
    if (SAFE_ID_PATTERN.indexOf(stem.charAt(i)) < 0) {
      return ''
    }
  }
  return stem
}
