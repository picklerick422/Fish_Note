// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/Merge.ets @ sha256:d1945e04c0d799e7b82d4aa630775c428a88701d0d06a3e2449e1a7f5b9fc1f3
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 文档级合并（纯逻辑，无 @kit 依赖，Node 可测）
 *
 * 核心保证（unit-merge 会验证）：
 * 1) 交换律：mergeDoc(A,B) 与 mergeDoc(B,A) 得到的 doc 等价（业务字段 + 同步头）；
 * 2) 幂等：把合并结果再次与同一远端合并，doc 不变、changed=false；
 * 3) 确定性：时钟相等时用 deviceId 字典序、再退化为值字典序打破平局；
 * 4) 墓碑：一边删除、另一边有更晚修改 → 复活；两边都删 → 保持删除。
 *
 * 实现说明（与任务书的一处有意偏差，已在回报中说明）：
 * 合并结果的 updatedAt 取双方 updatedAt 的字典序最大值，而不是调用时刻 nowIso。
 * 原因：两端各自并发合并时，nowIso 不同会破坏「最终文档 JSON 完全一致」的收敛断言；
 * 而 max(updatedAt) 是输入的确定函数，既保留「最后修改时间」语义，又保证收敛。
 * nowIso 仍用于生成冲突记录的 createdAt。
 */
import { Hlc } from './Hlc.ets'
import { docToFields, fieldNames, fieldsToDoc, readHeader, withHeader } from './DocCodec.ets'
import type { DocHeader } from './DocCodec.ets'
import { merge3 } from './TextMerge.ets'
import type { TextMergeResult } from './TextMerge.ets'
import type { ConflictAudit, ConflictRecord, FieldClock } from '../model/Types.ets'

/** 合并结果 */
export interface MergeOutcome {
  /** 合并后完整实体 JSON（含 SyncDoc 头） */
  doc: string
  /** 需要落库的冲突记录（可能为空数组） */
  conflicts: ConflictRecord[]
  /** 本地是否需要更新（false 表示 localJson 已是合并结果，可直接复用） */
  changed: boolean
  /** 墓碑被编辑复活 */
  revived: boolean
  /** 正文走了 3-way 合并且无冲突 */
  textMerged: boolean
  /** 非正文字段真并发自动裁决痕迹（不阻塞，仅留痕；DESIGN-v2 §6.4） */
  audits: ConflictAudit[]
}

const SIDE_LOCAL: number = 0
const SIDE_REMOTE: number = 1
const FIELD_CONTENT: string = 'contentMarkdown'

/* ------------------------------ 基础工具 ------------------------------ */

function mapOf(): Map<string, string> {
  return new Map<string, string>()
}

function valueOf(m: Map<string, string>, key: string): string {
  const v: string | undefined = m.get(key)
  if (v === undefined) {
    return ''
  }
  return v
}

function decodeText(encoded: string): string {
  if (encoded === '') {
    return ''
  }
  try {
    const v = JSON.parse(encoded) as string
    if (typeof v === 'string') {
      return v
    }
  } catch (e) {
    return ''
  }
  return ''
}

function maxText(a: string, b: string): string {
  if (a === '') {
    return b
  }
  if (b === '') {
    return a
  }
  return a > b ? a : b
}

/** 取某字段的时钟：fieldHlc 里没有则回退文档 hlc */
function clockOf(header: DocHeader, field: string): string {
  for (let i = 0; i < header.fieldHlc.length; i++) {
    const c: FieldClock = header.fieldHlc[i]
    if (c.field === field) {
      return c.hlc
    }
  }
  return header.hlc
}

/** 字段值胜者：时钟大者胜 → deviceId 大者胜 → 值字典序大者胜（保证交换律） */
function winnerSide(
  localClock: string,
  remoteClock: string,
  localDevice: string,
  remoteDevice: string,
  localValue: string,
  remoteValue: string
): number {
  const c: number = Hlc.compare(localClock, remoteClock)
  if (c !== 0) {
    return c > 0 ? SIDE_LOCAL : SIDE_REMOTE
  }
  if (localDevice !== remoteDevice) {
    return localDevice > remoteDevice ? SIDE_LOCAL : SIDE_REMOTE
  }
  if (localValue === remoteValue) {
    return SIDE_LOCAL
  }
  return localValue > remoteValue ? SIDE_LOCAL : SIDE_REMOTE
}

/** 整体文档头胜者（时钟大者胜，平局 deviceId 大者胜） */
function headerWinnerSide(localHeader: DocHeader, remoteHeader: DocHeader): number {
  const c: number = Hlc.compare(localHeader.hlc, remoteHeader.hlc)
  if (c !== 0) {
    return c > 0 ? SIDE_LOCAL : SIDE_REMOTE
  }
  if (localHeader.deviceId === remoteHeader.deviceId) {
    return SIDE_LOCAL
  }
  return localHeader.deviceId > remoteHeader.deviceId ? SIDE_LOCAL : SIDE_REMOTE
}

/** 同名字段 Map 是否等值（用于判断本地是否需要更新） */
function sameFieldMap(a: Map<string, string>, b: Map<string, string>): boolean {
  const keysA: string[] = Array.from(a.keys())
  const keysB: string[] = Array.from(b.keys())
  if (keysA.length !== keysB.length) {
    return false
  }
  for (let i = 0; i < keysA.length; i++) {
    const k: string = keysA[i]
    const va: string | undefined = a.get(k)
    const vb: string | undefined = b.get(k)
    if (va === undefined) {
      return false
    }
    if (vb === undefined) {
      return false
    }
    if (va !== vb) {
      return false
    }
  }
  return true
}

/** 业务字段是否一致（引擎用来判断合并结果是否需要回推） */
export function sameFields(entity: string, a: string, b: string): boolean {
  if (a === b) {
    return true
  }
  if (a === '' || b === '') {
    return a === b
  }
  return sameFieldMap(docToFields(entity, a), docToFields(entity, b))
}

/** 完整文档是否一致（业务字段 + 头，忽略 updatedAt 之外的字段差异不做忽略） */
export function sameDoc(a: string, b: string): boolean {
  if (a === b) {
    return true
  }
  return false
}

/** fieldHlc 并集：同字段取时钟大者，按字段名排序保证 JSON 稳定 */
function unionClocks(localHeader: DocHeader, remoteHeader: DocHeader): FieldClock[] {
  const map: Map<string, string> = mapOf()
  for (let i = 0; i < localHeader.fieldHlc.length; i++) {
    const c: FieldClock = localHeader.fieldHlc[i]
    map.set(c.field, c.hlc)
  }
  for (let i = 0; i < remoteHeader.fieldHlc.length; i++) {
    const c: FieldClock = remoteHeader.fieldHlc[i]
    const prev: string | undefined = map.get(c.field)
    if (prev === undefined) {
      map.set(c.field, c.hlc)
    } else if (Hlc.compare(c.hlc, prev) > 0) {
      map.set(c.field, c.hlc)
    }
  }
  const keys: string[] = Array.from(map.keys())
  keys.sort()
  const out: FieldClock[] = []
  for (let i = 0; i < keys.length; i++) {
    const hlc: string | undefined = map.get(keys[i])
    if (hlc !== undefined) {
      const clock: FieldClock = { field: keys[i], hlc: hlc }
      out.push(clock)
    }
  }
  return out
}

function clocksEqual(a: FieldClock[], b: FieldClock[]): boolean {
  if (a.length !== b.length) {
    return false
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i].field !== b[i].field || a[i].hlc !== b[i].hlc) {
      return false
    }
  }
  return true
}

/* ------------------------------ 墓碑判定 ------------------------------ */

/** 未删除一侧是否存在比「删除时刻」更晚的字段修改 */
function hasNewerEdit(docJson: string, deletionHlc: string, deletionIso: string): boolean {
  if (docJson === '') {
    return false
  }
  const header: DocHeader = readHeader(docJson)
  if (Hlc.compare(header.hlc, deletionHlc) > 0) {
    return true
  }
  for (let i = 0; i < header.fieldHlc.length; i++) {
    if (Hlc.compare(header.fieldHlc[i].hlc, deletionHlc) > 0) {
      return true
    }
  }
  if (deletionHlc === '' && deletionIso !== '' && header.updatedAt !== '') {
    return header.updatedAt > deletionIso
  }
  return false
}

/* ------------------------------ 冲突记录 ------------------------------ */

function makeConflict(
  entity: string,
  id: string,
  field: string,
  localValue: string,
  remoteValue: string,
  baseValue: string,
  localHlc: string,
  remoteHlc: string,
  nowIso: string
): ConflictRecord {
  const record: ConflictRecord = {
    // id 只按 (entity, entityId, field) 唯一：同一字段的重复冲突只更新值，不再堆行（DESIGN-v2 §6.4）
    id: entity + ':' + id + ':' + field,
    entity: entity,
    entityId: id,
    field: field,
    localValue: localValue,
    remoteValue: remoteValue,
    baseValue: baseValue,
    localHlc: localHlc,
    remoteHlc: remoteHlc,
    createdAt: nowIso
  }
  return record
}

/** 自动裁决痕迹：同一 (entity, entityId, field) 唯一，重复合并覆盖为最新一次 */
function makeAudit(
  entity: string,
  id: string,
  field: string,
  localValue: string,
  remoteValue: string,
  decidedValue: string,
  localHlc: string,
  remoteHlc: string,
  nowIso: string
): ConflictAudit {
  const record: ConflictAudit = {
    id: entity + ':' + id + ':' + field,
    entity: entity,
    entityId: id,
    field: field,
    localValue: localValue,
    remoteValue: remoteValue,
    decidedValue: decidedValue,
    localHlc: localHlc,
    remoteHlc: remoteHlc,
    createdAt: nowIso
  }
  return record
}

/* --------------------------- 通用（未知实体）合并 --------------------------- */

function mergeGeneric(
  entity: string,
  localJson: string,
  remoteJson: string,
  nowIso: string
): MergeOutcome {
  const localHeader: DocHeader = readHeader(localJson)
  const remoteHeader: DocHeader = readHeader(remoteJson)
  const winner: number = headerWinnerSide(localHeader, remoteHeader)
  const winnerHeader: DocHeader = winner === SIDE_LOCAL ? localHeader : remoteHeader
  const mergedHlc: string = Hlc.max(localHeader.hlc, remoteHeader.hlc)
  const mergedDevice: string = winner === SIDE_LOCAL ? localHeader.deviceId : remoteHeader.deviceId
  const merged: DocHeader = {
    id: winnerHeader.id,
    hlc: mergedHlc,
    fieldHlc: unionClocks(localHeader, remoteHeader),
    deviceId: mergedDevice,
    updatedAt: maxText(localHeader.updatedAt, remoteHeader.updatedAt),
    deletedAt: winnerHeader.deletedAt
  }
  const candidate: string = withHeader(entity, winner === SIDE_LOCAL ? localJson : remoteJson, merged)
  let changed: boolean = true
  if (localJson !== '') {
    const localMerged: DocHeader = readHeader(localJson)
    changed = !(candidate === localJson) &&
      !(mergedHlc === localMerged.hlc &&
        merged.deletedAt === localMerged.deletedAt &&
        merged.updatedAt === localMerged.updatedAt &&
        clocksEqual(merged.fieldHlc, localMerged.fieldHlc))
  }
  const outcome: MergeOutcome = {
    doc: changed ? candidate : localJson,
    conflicts: [],
    changed: changed,
    revived: false,
    textMerged: false,
    audits: []
  }
  return outcome
}


/** 文档头字段（不属于业务字段集） */
const HEADER_FIELD_KEYS: string[] = ['id', 'hlc', 'fieldHlc', 'deviceId', 'updatedAt', 'deletedAt']

function isHeaderFieldKey(key: string): boolean {
  for (let i = 0; i < HEADER_FIELD_KEYS.length; i++) {
    if (HEADER_FIELD_KEYS[i] === key) {
      return true
    }
  }
  return false
}

/** 文档里出现过的业务字段名（v1 顶层键 / v2 wire fields 都能取到） */
function rawFieldKeys(json: string): string[] {
  const keys: string[] = []
  if (json === '') {
    return keys
  }
  const raw: Map<string, string> = docToFields('', json)
  raw.forEach((_value: string, key: string): void => {
    if (key !== '' && !isHeaderFieldKey(key)) {
      keys.push(key)
    }
  })
  keys.sort()
  return keys
}

/**
 * 合并字段集 = 实体白名单 ∪ 文档里出现过的未知字段（DESIGN-v2 §6.1 / §8 M8）。
 * 未知字段不能丢：对端新版本新增的字段即使本端不认识，也要参与字段级 LWW 并原样保留。
 */
function mergeFieldNames(entity: string, localJson: string, remoteJson: string): string[] {
  const out: string[] = []
  const seen: Set<string> = new Set<string>()
  const known: string[] = fieldNames(entity)
  for (let i = 0; i < known.length; i++) {
    if (!seen.has(known[i])) {
      seen.add(known[i])
      out.push(known[i])
    }
  }
  const extras: string[] = []
  const localKeys: string[] = rawFieldKeys(localJson)
  const remoteKeys: string[] = rawFieldKeys(remoteJson)
  for (let i = 0; i < localKeys.length; i++) {
    if (!seen.has(localKeys[i])) {
      seen.add(localKeys[i])
      extras.push(localKeys[i])
    }
  }
  for (let i = 0; i < remoteKeys.length; i++) {
    if (!seen.has(remoteKeys[i])) {
      seen.add(remoteKeys[i])
      extras.push(remoteKeys[i])
    }
  }
  extras.sort()
  for (let i = 0; i < extras.length; i++) {
    out.push(extras[i])
  }
  return out
}

/* ------------------------------ 主入口 ------------------------------ */

export function mergeDoc(
  entity: string,
  id: string,
  localJson: string,
  remoteJson: string,
  baseJson: string,
  nowIso: string
): MergeOutcome {
  const localHeader: DocHeader = readHeader(localJson)
  const remoteHeader: DocHeader = readHeader(remoteJson)
  const localDeleted: boolean = localHeader.deletedAt !== ''
  const remoteDeleted: boolean = remoteHeader.deletedAt !== ''
  const localFields: Map<string, string> = docToFields(entity, localJson)
  const remoteFields: Map<string, string> = docToFields(entity, remoteJson)
  const baseFields: Map<string, string> = baseJson === '' ? mapOf() : docToFields(entity, baseJson)
  const names: string[] = mergeFieldNames(entity, localJson, remoteJson)

  if (names.length === 0) {
    const generic: MergeOutcome = mergeGeneric(entity, localJson, remoteJson, nowIso)
    // 墓碑逻辑在通用路径也生效（未知实体只同步头）
    const mergedGeneric = mergeTombstoneOnly(localHeader, remoteHeader, generic.doc, entity, nowIso)
    return mergedGeneric
  }

  const out: Map<string, string> = mapOf()
  const conflicts: ConflictRecord[] = []
  const audits: ConflictAudit[] = []
  let textMerged: boolean = false

  for (let i = 0; i < names.length; i++) {
    const name: string = names[i]
    const lv: string = valueOf(localFields, name)
    const rv: string = valueOf(remoteFields, name)
    if (lv === rv) {
      out.set(name, lv)
      continue
    }
    const localClock: string = clockOf(localHeader, name)
    const remoteClock: string = clockOf(remoteHeader, name)
    const baseExists: boolean = baseJson !== ''
    const baseValue: string = baseExists ? valueOf(baseFields, name) : ''

    // 正文特例：双方都相对 base 改了 → 行级 3-way
    if (name === FIELD_CONTENT && baseExists && baseValue !== '' && lv !== baseValue && rv !== baseValue) {
      const merged3: TextMergeResult = merge3(decodeText(baseValue), decodeText(lv), decodeText(rv))
      if (!merged3.conflict) {
        out.set(name, JSON.stringify(merged3.text))
        textMerged = true
        continue
      }
      // 行级冲突：文档取确定性胜者（保证两端收敛），原始三份值进冲突表由 UI 处理
      const winner: number = winnerSide(
        localClock, remoteClock, localHeader.deviceId, remoteHeader.deviceId, lv, rv
      )
      out.set(name, winner === SIDE_LOCAL ? lv : rv)
      conflicts.push(
        makeConflict(entity, id, name, lv, rv, baseValue, localClock, remoteClock, nowIso)
      )
      continue
    }

    // 普通字段：字段级 LWW
    const winner: number = winnerSide(
      localClock, remoteClock, localHeader.deviceId, remoteHeader.deviceId, lv, rv
    )
    const picked: string = winner === SIDE_LOCAL ? lv : rv
    out.set(name, picked)
    // 真并发（双方都相对 base 改过、值不同）→ LWW 自动取，但留痕（不进 conflicts 阻塞）
    if (baseExists && lv !== baseValue && rv !== baseValue) {
      audits.push(makeAudit(entity, id, name, lv, rv, picked, localClock, remoteClock, nowIso))
    }
  }

  // ------- 墓碑 -------
  let deletedAt: string = ''
  let revived: boolean = false
  if (localDeleted && remoteDeleted) {
    const winner: number = headerWinnerSide(localHeader, remoteHeader)
    deletedAt = winner === SIDE_LOCAL ? localHeader.deletedAt : remoteHeader.deletedAt
    if (deletedAt === '') {
      deletedAt = winner === SIDE_LOCAL ? remoteHeader.deletedAt : localHeader.deletedAt
    }
  } else if (localDeleted && !remoteDeleted) {
    if (hasNewerEdit(remoteJson, localHeader.hlc, localHeader.deletedAt)) {
      deletedAt = ''
      revived = true
    } else {
      deletedAt = localHeader.deletedAt
    }
  } else if (!localDeleted && remoteDeleted) {
    if (hasNewerEdit(localJson, remoteHeader.hlc, remoteHeader.deletedAt)) {
      deletedAt = ''
      revived = true
    } else {
      deletedAt = remoteHeader.deletedAt
    }
  } else {
    deletedAt = ''
  }

  // ------- 合并后的同步头 -------
  const mergedHlc: string = Hlc.max(localHeader.hlc, remoteHeader.hlc)
  const headerWinner: number = headerWinnerSide(localHeader, remoteHeader)
  const mergedHeader: DocHeader = {
    id: id,
    hlc: mergedHlc,
    fieldHlc: unionClocks(localHeader, remoteHeader),
    deviceId: headerWinner === SIDE_LOCAL ? localHeader.deviceId : remoteHeader.deviceId,
    updatedAt: maxText(localHeader.updatedAt, remoteHeader.updatedAt),
    deletedAt: deletedAt
  }
  const candidate: string = withHeader(entity, fieldsToDoc(entity, out), mergedHeader)

  // ------- 本地是否需要更新 -------
  let changed: boolean = true
  if (localJson !== '') {
    const candidateFields: Map<string, string> = docToFields(entity, candidate)
    const sameBusiness: boolean = sameFieldMap(localFields, candidateFields)
    const sameHlc: boolean = mergedHlc === localHeader.hlc
    const sameDeleted: boolean = deletedAt === localHeader.deletedAt
    const sameClocks: boolean = clocksEqual(mergedHeader.fieldHlc, localHeader.fieldHlc)
    const sameDevice: boolean = mergedHeader.deviceId === localHeader.deviceId
    changed = !(sameBusiness && sameHlc && sameDeleted && sameClocks && sameDevice)
  }

  const outcome: MergeOutcome = {
    doc: changed ? candidate : localJson,
    conflicts: conflicts,
    changed: changed,
    revived: revived,
    textMerged: textMerged,
    audits: audits
  }
  return outcome
}

/** 供通用路径复用墓碑规则：仅同步头的实体 */
function mergeTombstoneOnly(
  localHeader: DocHeader,
  remoteHeader: DocHeader,
  candidate: string,
  entity: string,
  nowIso: string
): MergeOutcome {
  const localDeleted: boolean = localHeader.deletedAt !== ''
  const remoteDeleted: boolean = remoteHeader.deletedAt !== ''
  let deletedAt: string = ''
  let revived: boolean = false
  if (localDeleted && remoteDeleted) {
    deletedAt = localHeader.deletedAt !== '' ? localHeader.deletedAt : remoteHeader.deletedAt
    if (Hlc.compare(localHeader.deletedAt, remoteHeader.deletedAt) < 0) {
      deletedAt = remoteHeader.deletedAt
    }
  } else if (localDeleted) {
    if (hasNewerEdit(candidate, localHeader.hlc, localHeader.deletedAt)) {
      revived = true
    } else {
      deletedAt = localHeader.deletedAt
    }
  } else if (remoteDeleted) {
    if (hasNewerEdit(candidate, remoteHeader.hlc, remoteHeader.deletedAt)) {
      revived = true
    } else {
      deletedAt = remoteHeader.deletedAt
    }
  }
  const header: DocHeader = readHeader(candidate)
  const fixed: DocHeader = {
    id: header.id,
    hlc: header.hlc,
    fieldHlc: header.fieldHlc,
    deviceId: header.deviceId,
    updatedAt: header.updatedAt,
    deletedAt: deletedAt
  }
  const doc: string = withHeader(entity, candidate, fixed)
  const outcome: MergeOutcome = {
    doc: doc,
    conflicts: [],
    changed: doc !== candidate,
    revived: revived,
    textMerged: false,
    audits: []
  }
  return outcome
}
