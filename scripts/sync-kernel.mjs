#!/usr/bin/env node
// sync-kernel.mjs —— 把手机端同步内核（FishNotePhone/entry/src/main/ets/core）复制进 2in1 壳，
// 生成物统一带 GENERATED 头 + 哈希清单，防止"复制粘贴腐化"（DESIGN-v2.md §4.3）。
//
// 用法：
//   node scripts/sync-kernel.mjs           # 复制（默认同时清理过期生成文件）
//   node scripts/sync-kernel.mjs --check   # 只校验：源码哈希与清单不一致 → exit 1
//   node scripts/sync-kernel.mjs --list    # 打印将复制的文件与大小
//
// 规则：
//   - 入口 seeds 的闭包（相对 import 递归）才会被复制；@kit/@ohos 视为外部依赖，不复制。
//   - 纯逻辑红线：`core/sync/**`（不含 cloud/）中出现 @kit/@ohos import → 直接失败（壳侧无法裸跑）。
//   - 壳侧手写代码只允许放 `harmony/entry/src/main/ets/sync/`，`ets/core/` 是生成目录，勿手改。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '..')
const SRC_CORE = join(ROOT, 'FishNotePhone/entry/src/main/ets/core')
const DST_CORE = join(ROOT, 'harmony/entry/src/main/ets/core')
const MANIFEST = join(DST_CORE, '.kernel-manifest.json')

const SEEDS = [
  'sync/CloudSyncEngine.ets',
  'sync/WriteGate.ets',
  'sync/TriggerPolicy.ets',
  'sync/SyncStore.ets',
  'sync/Protocol.ets',
  'db/RdbSyncStore.ets',
  'db/Migrations.ets',
  'model/Types.ets',
  'model/Ids.ets',
  'util/JsonUtil.ets',
  'util/DateUtil.ets',
  'util/DataBus.ets',
  'util/Logger.ets'
]

const KIT_RE = /from\s+['"](@(?:kit|ohos)\.[^'"]+)['"]/g
const REL_IMPORT_RE = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?['"](\.\.?\/[^'"]+)['"]/g

function relPathOf(abs) {
  return relative(SRC_CORE, abs).split(sep).join('/')
}

function readImports(file) {
  const text = readFileSync(file, 'utf8')
  const rel = []
  for (const m of text.matchAll(REL_IMPORT_RE)) rel.push(m[1])
  const kits = []
  for (const m of text.matchAll(KIT_RE)) kits.push(m[1])
  return { rel, kits }
}

function resolveImport(fromAbs, spec) {
  const base = resolve(dirname(fromAbs), spec)
  for (const cand of [base + '.ets', base, join(base, 'index.ets')]) {
    if (existsSync(cand) && statSync(cand).isFile()) return cand
  }
  return null
}

function collect() {
  const included = new Map() // rel -> {abs, kits}
  const queue = SEEDS.map((s) => join(SRC_CORE, s))
  const missing = []
  while (queue.length) {
    const abs = queue.pop()
    if (!existsSync(abs)) { missing.push(abs); continue }
    const rel = relPathOf(abs)
    if (included.has(rel)) continue
    const { rel: imports, kits } = readImports(abs)
    included.set(rel, { abs, kits })
    for (const spec of imports) {
      const next = resolveImport(abs, spec)
      if (!next) missing.push(`${rel} -> ${spec}`)
      else queue.push(next)
    }
  }
  return { included, missing }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

function headerFor(rel, hash) {
  return `// GENERATED from FishNotePhone/entry/src/main/ets/core/${rel} @ sha256:${hash}\n// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。\n`
}

function main() {
  const args = new Set(process.argv.slice(2))
  const checkOnly = args.has('--check')
  const listOnly = args.has('--list')

  const { included, missing } = collect()
  const fatal = []
  if (missing.length) fatal.push(`未解析到文件/import: \n  - ${missing.join('\n  - ')}`)

  // 纯逻辑红线：sync/**（非 cloud）不得 import @kit/@ohos
  for (const [rel, info] of included) {
    if (rel.startsWith('sync/') && !rel.startsWith('sync/cloud/') && info.kits.length) {
      fatal.push(`纯逻辑红线被破坏：${rel} import 了 ${info.kits.join(', ')}（应放到 cloud/ 或壳侧 adapters/）`)
    }
  }
  if (fatal.length) {
    console.error('[sync-kernel] FAIL\n' + fatal.join('\n'))
    process.exit(1)
  }

  const rows = [...included.entries()]
    .map(([rel, info]) => ({ rel, info, raw: readFileSync(info.abs, 'utf8') }))
    .sort((a, b) => a.rel.localeCompare(b.rel))

  const manifest = {
    generatedAt: new Date().toISOString(),
    source: 'FishNotePhone/entry/src/main/ets/core',
    files: {}
  }
  for (const row of rows) manifest.files[row.rel] = sha256(row.raw)

  if (listOnly) {
    let total = 0
    for (const row of rows) {
      const size = Buffer.byteLength(row.raw, 'utf8')
      total += size
      console.log(`${row.rel}  ${size}B${row.info.kits.length ? '  [kit: ' + row.info.kits.join(',') + ']' : ''}`)
    }
    console.log(`\n共 ${rows.length} 文件 / ${(total / 1024).toFixed(1)} KB`)
    return
  }

  if (checkOnly) {
    if (!existsSync(MANIFEST)) { console.error('[sync-kernel] FAIL: 缺少生成清单，先跑一次同步'); process.exit(1) }
    const saved = JSON.parse(readFileSync(MANIFEST, 'utf8'))
    const diffs = []
    for (const row of rows) {
      if (saved.files[row.rel] !== sha256(row.raw)) diffs.push(`源码变更未同步: ${row.rel}`)
      const dstAbs = join(DST_CORE, row.rel)
      if (!existsSync(dstAbs)) { diffs.push(`生成物缺失: ${row.rel}`); continue }
      const dst = readFileSync(dstAbs, 'utf8')
      if (!dst.includes(`@ sha256:${sha256(row.raw)}`)) diffs.push(`生成物内容过期: ${row.rel}`)
    }
    for (const rel of Object.keys(saved.files || {})) {
      if (!manifest.files[rel]) diffs.push(`生成清单存在但闭包已不含: ${rel}`)
    }
    if (diffs.length) { console.error('[sync-kernel] FAIL\n  - ' + diffs.join('\n  - ')); process.exit(1) }
    console.log(`[sync-kernel] OK：${rows.length} 文件与源码一致`)
    return
  }

  // 复制
  for (const row of rows) {
    const dstAbs = join(DST_CORE, row.rel)
    mkdirSync(dirname(dstAbs), { recursive: true })
    const hash = sha256(row.raw)
    writeFileSync(dstAbs, headerFor(row.rel, hash) + row.raw, 'utf8')
  }

  // 清理过期生成文件（保留 .kernel-manifest.json）
  const stale = []
  if (existsSync(DST_CORE)) {
    const walk = (dir) => {
      for (const name of readdirSync(dir)) {
        const abs = join(dir, name)
        if (statSync(abs).isDirectory()) { walk(abs); continue }
        if (name === '.kernel-manifest.json') continue
        const rel = relative(DST_CORE, abs).split(sep).join('/')
        if (!manifest.files[rel]) stale.push(abs)
      }
    }
    walk(DST_CORE)
  }
  for (const abs of stale) rmSync(abs, { force: true })

  mkdirSync(DST_CORE, { recursive: true })
  writeFileSync(MANIFEST, JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  console.log(`[sync-kernel] 已复制 ${rows.length} 文件 -> harmony/entry/src/main/ets/core/`)
  if (stale.length) console.log(`[sync-kernel] 已清理 ${stale.length} 个过期生成文件`)
  const kitFiles = rows.filter((r) => r.info.kits.length).map((r) => r.rel)
  if (kitFiles.length) console.log(`[sync-kernel] 含系统 API 依赖（壳侧可直接用）: ${kitFiles.join(', ')}`)
}

main()
