#!/usr/bin/env node
/**
 * 壳内同步守护 · 静态契约校验（task-8 验收 2/3）
 *
 * 本机无法整包编译 2in1 壳（CLI SDK API23 vs 工程 API26，见 P0-report「壳侧编译验证情况」），
 * 因此用「静态断言 + code-linter」替代：
 *  1) 90+ 个断言覆盖 BRIDGE-v2 的动作名 / 信封错误码 / 上限常量 / 推送帧 / hydrate 流控 / §7 D1–D14；
 *  2) 分层红线：sync/*.ets（手写层）禁 @kit、禁 any/unknown/enum；@kit 只允许在 adapters/；
 *  3) 生成内核未被手工改动（文件数 = 清单数，逐文件 GENERATED 头哈希）；
 *  4) Index.ets 的接入点（onLoadIntercept / aboutToAppear / aboutToDisappear / 前后台钩子）存在；
 *  5) 手写层相对 import 目标文件与导出名可解析、接口成员全部实现（codelinter 不做类型检查）。
 *
 * 用法：node scripts/verify/shell-sync-check.mjs
 */
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ETS = join(ROOT, 'harmony/entry/src/main/ets')
const SYNC = join(ETS, 'sync')
const ADAPTERS = join(SYNC, 'adapters')
const CORE = join(ETS, 'core')
const PAGES = join(ETS, 'pages/Index.ets')

const results = []
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond, detail })
  const mark = cond ? 'PASS' : 'FAIL'
  console.log(`  ${mark}  ${name}${cond || !detail ? '' : '  ← ' + detail}`)
  return !!cond
}
function read(p) {
  return existsSync(p) ? readFileSync(p, 'utf8') : ''
}
function has(file, ...needles) {
  const src = read(file)
  return needles.every((n) => src.includes(n))
}

/** 手写层 import 目标文件 + 导出名解析（静态，不执行 ArkTS） */
function etsFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) etsFiles(p, out)
    else if (e.name.endsWith('.ets')) out.push(p)
  }
  return out
}
function collectExports(src) {
  const names = new Set()
  for (const m of src.matchAll(/export\s+(?:default\s+)?(?:abstract\s+|async\s+)*(?:class|interface|type|const|let|function|enum)\s+([A-Za-z0-9_$]+)/g)) names.add(m[1])
  return names
}
function checkImportsOK() {
  const problems = []
  const targetDirs = [SYNC, ADAPTERS, PAGES]
  const exportCache = new Map()
  const exportsOf = (file) => {
    if (!exportCache.has(file)) exportCache.set(file, collectExports(read(file)))
    return exportCache.get(file)
  }
  for (const dir of targetDirs) {
    const files = statSync(dir).isFile() ? [dir] : etsFiles(dir)
    for (const f of files) {
      const src = read(f)
      for (const m of src.matchAll(/import\s+(?:type\s+)?(?:\{([^}]*)\}\s+from\s+)?['"]([^'"]+)['"]/g)) {
        const spec = m[2]
        if (!spec.startsWith('.')) continue
        if (spec.endsWith('.ets')) {
          problems.push(`${f}: 禁止 .ets 扩展名 (${spec})`)
          continue
        }
        const target = resolve(dirname(f), spec) + '.ets'
        if (!existsSync(target)) {
          problems.push(`${f}: 缺少目标文件 ${spec}`)
          continue
        }
        if (!m[1]) continue
        const names = exportsOf(target)
        for (const part of m[1].split(',')) {
          const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]
          if (name && !names.has(name)) problems.push(`${f}: ${name} 未从 ${spec} 导出`)
        }
      }
    }
  }
  return problems
}

console.log('\n[shell-sync-check] 1. 文件存在性')
const FILES = [
  'ShellSyncTypes.ets', 'ShellSyncPorts.ets', 'ShellSyncCodec.ets', 'ShellFramePusher.ets',
  'WebOpWriter.ets', 'WebBridge.ets', 'SyncDaemon.ets', 'SyncDiag.ets',
]
for (const f of FILES) {
  check(`sync/${f} 存在`, existsSync(join(SYNC, f)), join(SYNC, f))
}
check('sync/adapters/ShellRdb.ets 存在', existsSync(join(ADAPTERS, 'ShellRdb.ets')))
check('sync/adapters/ShellCloudFs.ets 存在', existsSync(join(ADAPTERS, 'ShellCloudFs.ets')))

const typesSrc = read(join(SYNC, 'ShellSyncTypes.ets'))
const bridgeSrc = read(join(SYNC, 'WebBridge.ets'))
const codecSrc = read(join(SYNC, 'ShellSyncCodec.ets'))
const pusherSrc = read(join(SYNC, 'ShellFramePusher.ets'))
const daemonSrc = read(join(SYNC, 'SyncDaemon.ets'))
const writerSrc = read(join(SYNC, 'WebOpWriter.ets'))
const portsSrc = read(join(SYNC, 'ShellSyncPorts.ets'))
const rdbSrc = read(join(ADAPTERS, 'ShellRdb.ets'))
const cfsSrc = read(join(ADAPTERS, 'ShellCloudFs.ets'))
const indexSrc = read(PAGES)

console.log('\n[shell-sync-check] 2. BRIDGE-v2 协议常量')
check('protocol 固定为 2', typesSrc.includes("SHELL_SYNC_PROTOCOL: number = 2"))
check('dataVersion 期望值 = 2', typesSrc.includes("SHELL_SYNC_DATA_VERSION: string = '2'"))
const ACTIONS = ['syncHello', 'syncPush', 'syncPull', 'syncAck', 'syncStatus', 'syncDiag', 'syncNow',
  'syncSetConfig', 'syncConflicts', 'syncResolve', 'syncHydrateStep']
check('11 个动作常量齐全', ACTIONS.every((a) => typesSrc.includes(`'${a}'`)),
  ACTIONS.filter((a) => !typesSrc.includes(`'${a}'`)).join(','))
const ACTION_CONSTS = ['HELLO', 'PUSH', 'PULL', 'ACK', 'STATUS', 'DIAG', 'NOW', 'SET_CONFIG', 'CONFLICTS', 'RESOLVE', 'HYDRATE_STEP']
const missingDispatch = ACTION_CONSTS.filter((c) => !bridgeSrc.includes(`SHELL_ACTION_${c}`))
check('WebBridge 分发覆盖 11 个动作', missingDispatch.length === 0, missingDispatch.join(','))
const CODES = ['E_NOT_READY', 'E_BAD_REQUEST', 'E_BUSY', 'E_NO_CLOUD', 'E_DATA_VERSION', 'E_PROTOCOL', 'E_INTERNAL']
check('7 个信封错误码齐全', CODES.every((c) => typesSrc.includes(`'${c}'`)),
  CODES.filter((c) => !typesSrc.includes(`'${c}'`)).join(','))
check('信封函数 ok/err/okOnly 三件', ['shellOkEnvelope', 'shellErrEnvelope', 'shellOkOnlyEnvelope']
  .every((f) => typesSrc.includes(`export function ${f}`)))
check('错误码在桥/守护中实际使用（非死常量）',
  CODES.every((c) => bridgeSrc.includes(`SHELL_${c}`) || daemonSrc.includes(`SHELL_${c}`)),
  CODES.filter((c) => !bridgeSrc.includes(`SHELL_${c}`) && !daemonSrc.includes(`SHELL_${c}`)).join(','))

console.log('\n[shell-sync-check] 3. 上限 / 流控 / 幂等')
check('Web→壳 单片 ≤6000 字符', typesSrc.includes('SHELL_MAX_PUSH_CHUNK_CHARS: number = 6000'))
check('壳→Web 单帧 ≤64KB', typesSrc.includes('SHELL_MAX_FRAME_BYTES: number = 65536'))
check('hydrate 分片 ≤32KB', typesSrc.includes('SHELL_MAX_HYDRATE_CHUNK_BYTES: number = 32768'))
check('pull limit 上限 200 / 缺省 100',
  typesSrc.includes('SHELL_MAX_PULL_LIMIT: number = 200') && typesSrc.includes('SHELL_DEFAULT_PULL_LIMIT: number = 100'))
check('push 幂等窗口 32', typesSrc.includes('SHELL_PUSH_IDEMPOTENT_WINDOW: number = 32'))
check('WebBridge 用幂等窗口裁剪缓存', bridgeSrc.includes('SHELL_PUSH_IDEMPOTENT_WINDOW') && /while \(this\.resultOrder\.length >/.test(bridgeSrc))
check('push 分片上限校验接入 bridge', bridgeSrc.includes('SHELL_MAX_PUSH_CHUNK_CHARS') && bridgeSrc.includes('SHELL_E_BAD_REQUEST'))
check('hydrate staging 键前缀 __fishsync_hyd_', typesSrc.includes('__fishsync_hyd_'))
check('hydrate 片写 localStorage.setItem', codecSrc.includes('localStorage.setItem') && codecSrc.includes('__fishsync_hyd_'))
check('帧全局 window.__fishsync', codecSrc.includes('window.__fishsync') && pusherSrc.includes('window.__fishsync'))
check('hydrate 帧含 {t,batchId,i,n}', codecSrc.includes('shellHydrateFrameJson') &&
  codecSrc.includes('"t":"hydrate"') && codecSrc.includes('"batchId"') && codecSrc.includes('"i"') && codecSrc.includes('"n"'))
check('applyPatches 帧含 {t,patches,seq}', codecSrc.includes('shellApplyPatchesFrameJson') &&
  codecSrc.includes('"t":"applyPatches"') && codecSrc.includes('"patches"') && codecSrc.includes('"seq"'))

console.log('\n[shell-sync-check] 4. 握手 / 稳态语义')
check('syncHello 判定含 dataVersion/instanceId/forceHydrate',
  bridgeSrc.includes('dataVersion') && bridgeSrc.includes('instanceId') && bridgeSrc.includes('forceHydrate'))
check('空壳不 hydrate：docs 为空 → needHydrate=false（避免空快照被 Web 判失败）',
  bridgeSrc.includes('docs.length > 0') && bridgeSrc.includes('forceHydrate ignored') &&
  !/needHydrate: boolean = force \|\| docs\.length === 0/.test(bridgeSrc))
check('新 Web 实例未注入过全量 → needHydrate=true',
  /previousInstance !== instanceId && hydratedInstance !== instanceId/.test(bridgeSrc))
check('hydrate 末片由壳侧就地 finalize（Web 末片后不发 step）',
  bridgeSrc.includes('finalizeHydration(state)') &&
  /state\.next >= chunks\.length/.test(bridgeSrc) &&
  /state\.next >= state\.chunks\.length/.test(bridgeSrc) &&
  bridgeSrc.includes('SHELL_META_HYDRATED_INSTANCE'))
check('syncAck 先落盘语义：bridge 记录 ack 水位', bridgeSrc.includes('SHELL_META_WEB_ACK_SEQ') || bridgeSrc.includes('webAckSeq'))
check('syncPull 合并后字段全集（payload 转 patch）', codecSrc.includes('shellOplogRowToPatch') && codecSrc.includes('docToFields'))
const diagSrc = read(join(SYNC, 'SyncDiag.ets'))
check('syncConflict 分页 offset/limit', bridgeSrc.includes('offset') && bridgeSrc.includes('limit') && diagSrc.includes('shellConflictPage'))
check('syncResolve 支持 local/remote/both', bridgeSrc.includes("'local'") && bridgeSrc.includes("'remote'") && bridgeSrc.includes("'both'"))
check('syncSetConfig 支持 autoSync', bridgeSrc.includes('autoSync') && daemonSrc.includes('setAutoSync'))
check('daemon 开场有首轮同步（firstSync）', daemonSrc.includes('firstSync'))
check('daemon autoSync=false 不启动调度', /if \(this\.autoSync\)/.test(daemonSrc) && daemonSrc.includes('startSchedule'))
check('daemon 拉到的对端变更才推帧', daemonSrc.includes('getLastResult()') && /result\.pulled <= 0/.test(daemonSrc))
check('daemon 前后台钩子存在', daemonSrc.includes('onAppBackground') && daemonSrc.includes('onAppForeground'))

console.log('\n[shell-sync-check] 5. 分层红线（DESIGN-v2 §4.4）')
const kitUse = FILES.map((f) => [f, /^\s*import\s[^\n]*@(kit|ohos)/m.test(read(join(SYNC, f)))])
  .filter(([, bad]) => bad).map(([f]) => f)
check('sync/*.ets 手写层无 @kit/@ohos 依赖', kitUse.length === 0, kitUse.join(','))
check('adapters 才允许 @kit（ShellRdb 用 ArkData/AbilityKit）',
  rdbSrc.includes("'@kit.ArkData'") && rdbSrc.includes("'@kit.AbilityKit'"))
check('受控系统 API 集中：ShellCloudFs 用 CoreFileKit', cfsSrc.includes("'@kit.CoreFileKit'"))
const anyBad = [...FILES.map((f) => join(SYNC, f)), join(ADAPTERS, 'ShellRdb.ets'), join(ADAPTERS, 'ShellCloudFs.ets')]
  .filter((p) => /:\s*any\b|<any>|as any/.test(read(p)))
check('禁用 any（全部手写层）', anyBad.length === 0, anyBad.join(','))
const enumBad = [...FILES.map((f) => join(SYNC, f)), join(ADAPTERS, 'ShellRdb.ets'), join(ADAPTERS, 'ShellCloudFs.ets')]
  .filter((p) => /\benum\s+[A-Za-z]/.test(read(p)))
check('禁用 enum（全部手写层）', enumBad.length === 0, enumBad.join(','))
check('adapters 实现端口', rdbSrc.includes('implements ShellStorePort') && cfsSrc.includes('implements ShellCloudPort'))
check('ShellRdb 复用生成内核（Rdb.init + RdbSyncStore）',
  rdbSrc.includes('Rdb.init') && rdbSrc.includes('RdbSyncStore'))
check('ShellCloudFs 移植 createWatcher/原子写', cfsSrc.includes('createWatcher') && cfsSrc.includes('renameSync'))

console.log('\n[shell-sync-check] 6. 生成内核未被手改')
const manifestPath = join(CORE, '.kernel-manifest.json')
check('.kernel-manifest.json 存在', existsSync(manifestPath))
let manifest = null
try {
  manifest = JSON.parse(read(manifestPath))
} catch (e) {
  manifest = null
}
const manifestCount = manifest && manifest.files ? Object.keys(manifest.files).length : 0
const coreDirs = ['sync', 'sync/cloud', 'db', 'model', 'util']
let coreCount = 0
for (const d of coreDirs) {
  const dir = join(CORE, d)
  if (!existsSync(dir)) continue
  coreCount += readdirSync(dir).filter((f) => f.endsWith('.ets') && statSync(join(dir, f)).isFile()).length
}
// 动态校验：不硬编码内核文件数与文件名，内核随手机端演进（如 task-6 新增
// sync/ProtocolV2.ets、sync/Sha256.ets）时本脚本不误报。
check('清单文件数 > 0 且与 core/ 实际文件数一致', manifestCount > 0 && coreCount === manifestCount,
  `manifest=${manifestCount} core=${coreCount}`)
let missingFiles = 0
let stampedFiles = 0
const kitViolations = []
if (manifest && manifest.files) {
  for (const rel of Object.keys(manifest.files)) {
    const filePath = join(CORE, rel)
    if (!existsSync(filePath)) {
      missingFiles += 1
      continue
    }
    const text = read(filePath)
    if (text.includes('// GENERATED from FishNotePhone/') && text.includes(manifest.files[rel])) {
      stampedFiles += 1
    }
    // 纯逻辑红线（动态）：sync/ 下（非 sync/cloud/）的生成文件不得 import @kit/@ohos
    if (rel.startsWith('sync/') && !rel.startsWith('sync/cloud/') &&
      /^\s*import[^\n]*['"](@kit\.|@ohos\.)/m.test(text)) {
      kitViolations.push(rel)
    }
  }
}
check('清单内文件全部存在且 GENERATED 头哈希匹配', missingFiles === 0 && stampedFiles === manifestCount,
  `missing=${missingFiles} stamped=${stampedFiles}/${manifestCount}`)
check('生成内核纯逻辑红线：sync/（非 cloud）无 @kit/@ohos 导入', kitViolations.length === 0, kitViolations.join(','))

console.log('\n[shell-sync-check] 7. Index.ets 接入点')
check('Index 引入守护/桥/适配器', ['SyncDaemon', 'WebBridge', 'ShellRdb', 'ShellCloudFs']
  .every((n) => indexSrc.includes(n)))
check('onLoadIntercept 拦截 fishnote://sync', indexSrc.includes("url.startsWith('fishnote://sync')") &&
  indexSrc.includes('this.handleSyncBridge(url)'))
check('桥 handler 解析 d 参数并回调 __fishShellCb', indexSrc.includes('parseQueryValue(url') &&
  indexSrc.includes('shellErrEnvelope'))
check('aboutToAppear 启动守护', /aboutToAppear\(\): void \{[\s\S]*?startShellSync\(\)/.test(indexSrc))
check('aboutToDisappear 停止守护', /aboutToDisappear\(\): void \{[\s\S]*?daemon\.stop\(\)/.test(indexSrc))
check('前后台标记通知守护', /onAppBackgroundMark\(\): void \{[\s\S]*?onAppBackground\(\)/.test(indexSrc) &&
  /onAppForegroundMark\(\): void \{[\s\S]*?onAppForeground\(\)/.test(indexSrc))
check('evalPort 用 runJavaScript 包装', /class ShellEvalForWebview implements ShellEvalPort/.test(indexSrc))
check('hydrate 中断恢复：新 hello 作废旧轮 + staging 清理', bridgeSrc.includes('abortHydration') &&
  bridgeSrc.includes("'hello restart'") && bridgeSrc.includes('SHELL_HYDRATE_IDLE_TIMEOUT_MS'))
check('hydrate 看门狗防永久 E_BUSY', bridgeSrc.includes('armHydrateWatchdog') &&
  bridgeSrc.includes('onHydrateWatchdog') && typesSrc.includes('SHELL_HYDRATE_IDLE_TIMEOUT_MS'))
check('页面销毁释放桥定时器（WebBridge.dispose）', bridgeSrc.includes('dispose(): void') &&
  indexSrc.includes('bridge.dispose()'))


console.log('\n[shell-sync-check] 8. BRIDGE-v2 §7 补遗（D1/D3/D5/D6/D7/D8/D14）+ v2 内核适配')
check('D1 webVersion 主版本闸门（>1 → E_PROTOCOL）',
  typesSrc.includes('SHELL_WEB_VERSION: number = 1') && bridgeSrc.includes('SHELL_WEB_VERSION') &&
  /webVersionNum > SHELL_WEB_VERSION/.test(bridgeSrc))
check('D3 布尔参数兼容字符串（forceHydrate/autoSync）',
  typesSrc.includes('forceHydrate?: boolean | string') && typesSrc.includes('autoSync?: boolean | string') &&
  bridgeSrc.includes("req.forceHydrate === 'true'") && bridgeSrc.includes("req.autoSync === 'true'"))
check('D3 Index 侧 query → JSON 还原数字/布尔',
  indexSrc.includes('syncParamsJson') && indexSrc.includes('syncParamValueJson') && indexSrc.includes('isNumericText'))
check('D5 hydrate staging 固定形状 {"docs":[...]} 且不夹带 batchId',
  codecSrc.includes('{"docs":[') && codecSrc.includes('"deleted":') && !/shellHydrateChunkJson[\s\S]{0,400}"batchId"/.test(codecSrc))
check('D5 墓碑在 hydrate 快照中保留（fields 带 deletedAt）',
  codecSrc.includes('"deletedAt":') && writerSrc.includes('shellPatchesFromDocs'))
check('D6 staging 注入失败重试 2 次（共 3 次）',
  /for \(let attempt = 0; attempt < 3; attempt \+= 1\)/.test(bridgeSrc) &&
  codecSrc.includes('localStorage.setItem'))
check('D7 整批原子：失败补偿回滚 + E_INTERNAL',
  writerSrc.includes('rollback(written)') && writerSrc.includes('deleteOplogRow') &&
  bridgeSrc.includes("SHELL_E_INTERNAL, 'batch write failed'"))
check('D8 分片按 i 顺序字符串拼接后再解析',
  bridgeSrc.includes('current.parts.push(chunk)') && bridgeSrc.includes("current.parts.join('')") &&
  bridgeSrc.includes('shellParseWebOps(joined)'))
check('D14 dataVersion 闸门（壳 meta 与 Web 不一致 → E_DATA_VERSION）',
  bridgeSrc.includes('SHELL_META_DATA_VERSION') && bridgeSrc.includes('SHELL_E_DATA_VERSION') &&
  /storedVersion !== webVersion/.test(bridgeSrc))
check('pull 跳过 OP_SNAPSHOT 伪 op（水位前进但不出 patch）',
  writerSrc.includes('OP_SNAPSHOT') && writerSrc.includes('row.opType') &&
  typesSrc.includes('opType: string') && rdbSrc.includes('op_type'))
check('v2 泛型实体：无 6 实体白名单，按格式校验',
  !typesSrc.includes('SHELL_SYNC_ENTITIES') && /export function shellIsSyncEntity/.test(typesSrc) &&
  typesSrc.includes('SHELL_ENTITY_MAX_LEN'))
check('v2 未知字段透传：fields 用 Record + Object.keys，不按 fieldNames 裁剪',
  typesSrc.includes('ShellFieldTable = Record<string, string>') &&
  codecSrc.includes('Object.keys(raw)') && !codecSrc.includes('shellFilterFields'))
check('Web 契约 lastSyncAt 为毫秒数（hello/status/diag）',
  /lastSyncAt: number/.test(codecSrc) && daemonSrc.includes('shellIsoToMs') && diagSrc.includes('shellIsoToMs'))
check('ShellStorePort extends 内核 LocalWriteStore（v2 全量成员）',
  portsSrc.includes('extends LocalWriteStore') && rdbSrc.includes('implements ShellStorePort') &&
  ['syncedMaxSeq', 'resetSyncedAfter', 'opsAfterSeq', 'listDocsForSnapshot'].every((m) => rdbSrc.includes(m)))
check('hydrateStep 片序语义正确（i<next 幂等 / i!==next 报错 / 末片落标记）',
  bridgeSrc.includes('index < state.next') && bridgeSrc.includes('index !== state.next') &&
  bridgeSrc.includes('SHELL_META_HYDRATED_INSTANCE'))
check('手写层 import 目标与导出名可解析（无模块解析类静默错误）',
  checkImportsOK().length === 0, checkImportsOK().join(','))
check('手写层 shell*/SHELL_* 符号全部已 import 或本地声明（防 Cannot find name）',
  checkUndeclaredShellSymbols().length === 0, checkUndeclaredShellSymbols().join(','))

/**
 * 引用完整性：手写层用到的 `shell*` / `SHELL_*` 符号必须 import 或本地声明。
 * 为什么需要：ArkTS 只会报 `Cannot find name 'xxx'`（10505001），而源码静态检查脚本
 * 若只看 import 目标能否解析，会漏掉「用了但忘了 import」——2026-11-01 壳侧就因此编译失败过一次
 * （ShellSyncCodec 用了 shellIsSafeField 却没 import）。
 */
function stripCommentsAndStrings(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``')
}
function checkUndeclaredShellSymbols() {
  const problems = []
  for (const dir of [SYNC, PAGES]) {
    const files = statSync(dir).isFile() ? [dir] : etsFiles(dir)
    for (const f of files) {
      const body = stripCommentsAndStrings(read(f))
      const declared = new Set()
      for (const m of body.matchAll(/import\s+(?:type\s+)?(?:\{([^}]*)\}|(\w+))/g)) {
        if (m[2]) declared.add(m[2])
        if (!m[1]) continue
        for (const part of m[1].split(',')) {
          const name = part.trim().replace(/^type\s+/, '').split(/\s+as\s+/).pop()
          if (name) declared.add(name)
        }
      }
      for (const m of body.matchAll(/(?:^|\n)\s*(?:export\s+)?(?:async\s+)?(?:function|const|let|var|class|interface|type|enum|struct|namespace)\s+(\w+)/g)) {
        declared.add(m[1])
      }
      // 类成员（private/public 方法、字段）
      for (const m of body.matchAll(/(?:private|public|protected|static|readonly|async)\s+(\w+)\s*[:(]/g)) {
        declared.add(m[1])
      }
      const used = new Set()
      for (const m of body.matchAll(/\b(shell[A-Z]\w*|SHELL_[A-Z0-9_]+)\b/g)) used.add(m[1])
      for (const name of used) {
        if (!declared.has(name)) problems.push(`${f}: ${name} 未 import 也未本地声明`)
      }
    }
  }
  return problems
}

/** 提取 `export interface X { ... }` 的成员方法名 */
function ifaceMembers(file, name) {
  const src = read(file)
  const m = src.match(new RegExp('export interface ' + name + '[^{]*\\{([\\s\\S]*?)\\n\\}'))
  if (!m) return []
  return [...m[1].matchAll(/^\s{2}([A-Za-z0-9_]+)\s*\(/gm)].map((x) => x[1])
}
function implAll(file, names) {
  const src = read(file)
  return names.filter((n) => !new RegExp('\\b' + n + '\\s*\\(').test(src))
}
check('ShellRdb 实现内核 SyncStore + LocalWriteStore 全部成员',
  implAll(join(ADAPTERS, 'ShellRdb.ets'),
    [...new Set([...ifaceMembers(join(CORE, 'sync/SyncStore.ets'), 'SyncStore'),
      ...ifaceMembers(join(CORE, 'sync/SyncStore.ets'), 'LocalWriteStore')])]).length === 0)
check('ShellCloudFs 实现 CloudFsPort 全部成员',
  implAll(join(ADAPTERS, 'ShellCloudFs.ets'),
    ifaceMembers(join(CORE, 'sync/cloud/CloudFileStore.ets'), 'CloudFsPort')).length === 0)
check('SyncDaemon 实现 ShellBridgeHost 全部成员',
  implAll(join(SYNC, 'SyncDaemon.ets'), ifaceMembers(join(SYNC, 'WebBridge.ets'), 'ShellBridgeHost')).length === 0)
check('壳侧 pull 防御性跳过 OP_SNAPSHOT 伪 op 且推送水位正确推进',
  daemonSrc.includes('OP_SNAPSHOT') && daemonSrc.includes('visible') &&
  daemonSrc.includes('SHELL_META_WEB_PUSH_SEQ'))
check('Web ack 推进推送水位（避免回声重推）',
  /notifyWebAck[\s\S]{0,300}appliedSeq > this\.webPushSeq/.test(daemonSrc))

const passed = results.filter((r) => r.ok).length
const failed = results.length - passed
console.log(`\n[shell-sync-check] 结果：${passed}/${results.length} PASS，${failed} FAIL`)
if (failed > 0) {
  console.log('[shell-sync-check] FAIL 明细：')
  for (const r of results.filter((x) => !x.ok)) {
    console.log('  - ' + r.name + (r.detail ? '  ← ' + r.detail : ''))
  }
  process.exit(1)
}
console.log('[shell-sync-check] OK：' + results.length.toString() + ' 项静态断言全部通过')
