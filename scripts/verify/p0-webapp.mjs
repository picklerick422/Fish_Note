/**
 * 2in1 侧 P0 止血验证（对应审计缺陷 A1 / A4 / A5 / C2 / E1）。
 *
 * 跑法：node scripts/verify/p0-webapp.mjs
 * 手段：Node 24 的类型擦除直接 import 真实 .ts 纯模块（不 copy、不 mock 实现），
 *       再对改动过的源码做**契约级**静态检查（关键字/顺序），防止「修了逻辑但壳侧漏改」。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

import {
  isSnapshotKey,
  filterSnapshotKeys,
  readSnapshotCat,
  canRestoreSnapshot,
  assembleSnapshotPayload,
  SNAPSHOT_EXCLUDED_KEYS,
  SNAPSHOT_CAT_KEY,
} from '../../app/src/lib/snapshotPolicy.ts'
import {
  writeRetryDelay,
  shouldRetryWrite,
  MAX_WRITE_RETRIES,
  WRITE_RETRY_MAX_MS,
} from '../../app/src/lib/flushRetryPolicy.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '../..')
const read = (rel) => readFileSync(path.join(root, rel), 'utf8')

let passed = 0
const cases = []
const test = (name, fn) => cases.push([name, fn])
function run() {
  for (const [name, fn] of cases) {
    try {
      fn()
      passed++
    } catch (e) {
      console.error(`✗ ${name}\n  ${e.message}`)
      process.exitCode = 1
    }
  }
  console.log(`\n${passed}/${cases.length} 断言通过`)
  if (passed === cases.length) console.log('P0-webapp: PASS')
}

// ---------- 一、载荷键白名单（A1 / A5 / C2） ----------
test('版本键 sg-data-version 不进载荷', () => assert.equal(isSnapshotKey('sg-data-version'), false))
test('迁移标记 sg-interactions-migrated 与内容同进同出（保留）', () =>
  assert.equal(isSnapshotKey('sg-interactions-migrated'), true))
test('生命周期键 sg-data-created-at 必须保留（恢复判据）', () => {
  assert.equal(isSnapshotKey(SNAPSHOT_CAT_KEY), true)
})
test('用户内容键 sg-notes / sg-reports / sg-books 保留', () => {
  for (const k of ['sg-notes', 'sg-reports', 'sg-books', 'sg-captures', 'sg-ui']) {
    assert.equal(isSnapshotKey(k), true, k)
  }
})
test('可重建缓存 sg-memory-cache 不进载荷（C2 游标污染）', () =>
  assert.equal(isSnapshotKey('sg-memory-cache'), false))
test('会话临时键前缀 sg-ai-session- 全排除', () => {
  assert.equal(isSnapshotKey('sg-ai-session-abc123'), false)
  assert.equal(isSnapshotKey('sg-memory-mock-xyz'), false)
})
test('非 sg- 前缀键一律不进载荷', () => {
  assert.equal(isSnapshotKey('fishnote-just-restored'), false)
  assert.equal(isSnapshotKey('fishnote-probe'), false)
})
test('未知的 sg- 新键默认保留（前向兼容）', () =>
  assert.equal(isSnapshotKey('sg-some-future-store'), true))
test('filterSnapshotKeys 保持顺序且剔除排除项', () => {
  const input = ['sg-notes', 'sg-data-version', 'sg-reports', 'sg-memory-cache', 'sg-ui']
  assert.deepEqual(filterSnapshotKeys(input), ['sg-notes', 'sg-reports', 'sg-ui'])
})
test('排除键清单本身不含任何 sg- 之外的键', () => {
  for (const k of SNAPSHOT_EXCLUDED_KEYS) assert.ok(k.startsWith('sg-'), k)
})

// ---------- 二、载荷拼装（A1 的写侧修复） ----------
test('拼装载荷时版本键被剔除、其余键值原样保留', () => {
  const store = {
    'sg-notes': '{"state":{"notes":[]},"version":1}',
    'sg-data-version': '1',
    'sg-memory-cache': '{"cursors":[]}',
    'sg-data-created-at': '2026-01-01T00:00:00.000Z',
  }
  const { json, keys } = assembleSnapshotPayload(Object.keys(store), (n) => store[n] ?? null)
  const parsed = JSON.parse(json)
  assert.equal(keys, 2)
  assert.deepEqual(parsed.__k, ['sg-notes', 'sg-data-created-at'])
  assert.equal(parsed['sg-notes'], store['sg-notes'])
  assert.equal(parsed['sg-data-version'], undefined)
  assert.equal(parsed['sg-memory-cache'], undefined)
})
test('拼装的载荷结构与壳侧读取口径一致（__k 为字符串数组）', () => {
  const { json } = assembleSnapshotPayload(['sg-ui'], () => 'x')
  const parsed = JSON.parse(json)
  assert.ok(Array.isArray(parsed.__k))
  assert.equal(typeof parsed.__k[0], 'string')
})
test('值读取为 null 时写入空串（与壳侧 typeof v === string 判据兼容）', () => {
  const { json } = assembleSnapshotPayload(['sg-notes'], () => null)
  const parsed = JSON.parse(json)
  assert.equal(parsed['sg-notes'], '')
})
test('空键清单产出合法空载荷', () => {
  const { json, keys } = assembleSnapshotPayload(['sg-data-version'], () => '1')
  assert.equal(keys, 0)
  assert.equal(json, '{"__k":[]}')
})

// ---------- 三、恢复闸门（A1 的读侧保险） ----------
test('readSnapshotCat 读取载荷里的生命周期标记', () => {
  const payload = assembleSnapshotPayload(['sg-data-created-at'], () => '2026-02-02T00:00:00.000Z').json
  assert.equal(readSnapshotCat(payload), '2026-02-02T00:00:00.000Z')
})
test('readSnapshotCat 对缺失 / 坏 JSON / 非字符串一律返回空串', () => {
  assert.equal(readSnapshotCat('{"__k":[]}'), '')
  assert.equal(readSnapshotCat('not-json'), '')
  assert.equal(readSnapshotCat('{"sg-data-created-at":123}'), '')
})
test('canRestoreSnapshot：快照更旧才允许恢复', () => {
  assert.equal(canRestoreSnapshot('2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'), true)
})
test('canRestoreSnapshot：同生命周期 / 更新的快照都拒绝', () => {
  assert.equal(canRestoreSnapshot('2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'), false)
  assert.equal(canRestoreSnapshot('2026-03-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'), false)
})
test('canRestoreSnapshot：任一侧为空串都拒绝（老 Web 产物无 cat 不自动恢复）', () => {
  assert.equal(canRestoreSnapshot('', '2026-02-01T00:00:00.000Z'), false)
  assert.equal(canRestoreSnapshot('2026-01-01T00:00:00.000Z', ''), false)
})

// ---------- 四、写盘重试策略（A4） ----------
test('重试延迟指数退避且封顶', () => {
  assert.equal(writeRetryDelay(1), 2000)
  assert.equal(writeRetryDelay(2), 4000)
  assert.equal(writeRetryDelay(3), 8000)
  assert.equal(writeRetryDelay(4), 16000)
  assert.equal(writeRetryDelay(6), WRITE_RETRY_MAX_MS)
  assert.equal(writeRetryDelay(100), WRITE_RETRY_MAX_MS)
})
test('自动重试额度为 MAX_WRITE_RETRIES 次，超出后不再定时重试', () => {
  for (let i = 1; i <= MAX_WRITE_RETRIES; i++) assert.equal(shouldRetryWrite(i), true, String(i))
  assert.equal(shouldRetryWrite(MAX_WRITE_RETRIES + 1), false)
})

// ---------- 五、源码契约（防止「改了库但调用点没跟上」） ----------
const shellAutosave = read('app/src/lib/shellAutosave.ts')
const persistStorage = read('app/src/lib/persistStorage.ts')
const indexEts = read('harmony/entry/src/main/ets/pages/Index.ets')

test('Web 快照链路的版本戳已升到 v5 且与壳侧一致', () => {
  assert.match(shellAutosave, /SNAP_WEB_VERSION = 'v5'/)
  assert.match(indexEts, /SNAP_SHELL_VERSION = 'v5'/)
})
test('buildSnapshotPayload 走 assembleSnapshotPayload（不再手工拼接全部 sg-*）', () => {
  assert.match(shellAutosave, /import \{ assembleSnapshotPayload \} from '@\/lib\/snapshotPolicy'/)
  // 旧实现手工拼接：json += `,${JSON.stringify(n)}:${JSON.stringify(localStorage.getItem(n) ?? '')}`
  assert.equal(/json \+= `,\$\{JSON\.stringify\(n\)\}/.test(shellAutosave), false)
})
test('persistStorage 失败路径保留 pending 并按策略重试', () => {
  assert.match(persistStorage, /shouldRetryWrite/)
  assert.match(persistStorage, /writeRetryDelay/)
  // 旧实现的特征是 catch 内 `pending.delete(name)`；现在写盘失败的 catch 块里不能再删 pending。
  // 注意：文件里还有 flushAllPersist 的兜底 catch，必须先锚定到写盘失败的那个 catch
  //（特征：紧跟 failures.set(name, ...)），否则会命中错块。
  const flushCatch = persistStorage.indexOf('failures.set(name, failuresSoFar)')
  assert.ok(flushCatch > 0, '未找到写盘失败计数逻辑')
  const catchBlock = persistStorage.slice(persistStorage.lastIndexOf('} catch (err) {', flushCatch))
  const blockEnd = catchBlock.indexOf('return false')
  assert.ok(blockEnd > 0, 'catch 块应以 return false 结束')
  assert.equal(catchBlock.slice(0, blockEnd).includes('pending.delete'), false)
})
test('壳侧恢复注入会跳过排除键（旧载荷的 sg-data-version 不写回）', () => {
  assert.match(indexEts, /const skipKeysJs = JSON\.stringify\(SNAP_EXCLUDED_KEYS\)/)
  assert.match(indexEts, /if\(sk\.indexOf\(k\)>=0\)\{continue;\}/)
  assert.match(indexEts, /for\(var j=0;j<sp\.length;j\+\+\)/)
})
test('壳侧分片拉取按 isSnapshotKey 过滤键名', () => {
  assert.match(indexEts, /if \(isSnapshotKey\(name\)\) \{\s*keys\.push\(name\)/)
})
test('壳侧原子写改为 rename 优先（unlink 只作兜底）', () => {
  const fnStart = indexEts.indexOf('function writeFileAtomic(')
  const fn = indexEts.slice(fnStart, fnStart + 1600)
  const renameIdx = fn.indexOf('fs.renameSync(tmp, target)')
  const unlinkIdx = fn.indexOf('fs.unlinkSync(target)')
  assert.ok(renameIdx > 0 && unlinkIdx > renameIdx, '应先 rename，unlink 在兜底分支')
  assert.match(fn, /catch \(_\) \{\s*\/\/ 个别文件系统不覆盖目标/)
})
test('壳侧上云载荷判重 + prev 备份 + 盘上更大时跳过覆盖（A2/A3/E1）', () => {
  assert.match(indexEts, /lastCloudPayloadSig/)
  assert.match(indexEts, /CLOUD_PREV_FILE = 'latest\.prev\.json'/)
  assert.match(indexEts, /fs\.copyFileSync\(latestPath, cloudDir\(\) \+ '\/' \+ CLOUD_PREV_FILE\)/)
  assert.match(indexEts, /existing\.length > payload\.length \* 1\.5/)
  assert.match(indexEts, /盘上已有更大载荷/)
})
test('壳侧写前读覆盖两条路径（filesDir + cloudFileDir）且只在外生命周期时读盘（A2/A3）', () => {
  assert.match(indexEts, /const meta = readCloudMeta\(\)/)
  assert.match(indexEts, /const external = meta === null \|\| meta\.cat === ''/)
  assert.match(indexEts, /candidates\.push\(sdProbe \+ '\/' \+ CLOUD_LATEST_FILE\)/)
  assert.match(indexEts, /if \(skipReason !== ''\)/)
})

run()
