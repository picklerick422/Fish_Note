// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/TextMerge.ets @ sha256:24f3e259bf8907dd928eb095c1c3af25d1eed609e52b7ba1a2cdf6e9c338ed48
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 行级三方文本合并（diff3）
 *
 * 用途：contentMarkdown 字段并发修改时，用 bases 表的干净基线做 3-way 合并。
 * 纯逻辑，无 IO、无 @kit import：ArkTS 与 TS/Node 双兼容（已被 unit-merge 单测覆盖）。
 *
 * 算法：
 *   1. 分别对 base→local、base→remote 做 LCS diff，得到「变更块」列表（每块是 base 的
 *      [start,end) 行区间被替换成若干行）；
 *   2. 按 base 位置归并两侧变更块：只有一侧覆盖的区域直接采用；只有**区间相交**且结果不同
 *      才判冲突（相邻但不重叠的两处修改自动合并，C4）；超大文本用唯一行锚点分块递归（C5）；
 *   3. 两侧改了同一段但结果完全相同 → 视为同一修改，去重采纳。
 */

const MAX_DP_CELLS: number = 4000000

export interface TextMergeResult {
  /** 合并后的文本；冲突时为「本地」全文（由 Merge 层决定落冲突表并保留本地） */
  text: string
  conflict: boolean
}

/** 一个变更块：base[start, end) 这段行被替换为 lines */
export interface TextHunk {
  start: number
  end: number
  lines: string[]
}

/** 分块锚点：base 侧唯一行下标 bIdx，及其在 variant 侧的对应下标 vIdx */
interface AnchorPoint {
  bIdx: number
  vIdx: number
}

function splitLines(text: string): string[] {
  return text.split('\n')
}

function joinLines(lines: string[]): string {
  return lines.join('\n')
}

function makeResult(text: string, conflict: boolean): TextMergeResult {
  const r: TextMergeResult = { text: text, conflict: conflict }
  return r
}

function sliceArr(src: string[], from: number, to: number): string[] {
  const out: string[] = []
  for (let i = from; i < to; i++) {
    out.push(src[i])
  }
  return out
}

/** 超大文本分块合并的最大递归深度 */
const MAX_CHUNK_DEPTH: number = 32

/** 区间内每行出现次数（分块锚点用） */
function lineCounts(lines: string[], from: number, to: number): Map<string, number[]> {
  const map: Map<string, number[]> = new Map<string, number[]>()
  for (let i = from; i < to; i++) {
    const line: string = lines[i]
    const arr: number[] | undefined = map.get(line)
    if (arr === undefined) {
      map.set(line, [i])
    } else {
      arr.push(i)
    }
  }
  return map
}

/** 在两侧区间里找唯一行作为分块锚点；找不到返回 null */
function findAnchor(base: string[], variant: string[], bFrom: number, bTo: number, vFrom: number, vTo: number): AnchorPoint | null {
  const bMap: Map<string, number[]> = lineCounts(base, bFrom, bTo)
  const vMap: Map<string, number[]> = lineCounts(variant, vFrom, vTo)
  const mid: number = Math.floor((bFrom + bTo) / 2)
  // 从中间向两侧找，尽量让分块均衡；最多试 512 个候选，避免大文本 O(n^2)
  const maxTries: number = 512
  let tries: number = 0
  for (let off = 0; off < bTo - bFrom && tries < maxTries; off++) {
    let idx: number = mid + off
    if (idx >= bTo) {
      idx = mid - off
    }
    if (idx < bFrom || idx >= bTo) {
      continue
    }
    tries++
    const line: string = base[idx]
    const bPos: number[] | undefined = bMap.get(line)
    const vPos: number[] | undefined = vMap.get(line)
    if (bPos !== undefined && vPos !== undefined && bPos.length === 1 && vPos.length === 1) {
      const anchor: AnchorPoint = { bIdx: idx, vIdx: vPos[0] }
      return anchor
    }
  }
  return null
}

/** 小区间：经典 LCS DP + 回溯，产出相对绝对下标的变更块 */
function diffSmall(
  base: string[], variant: string[],
  bStart: number, bn: number, vStart: number, vm: number,
  hunks: TextHunk[]
): void {
  const cols: number = vm + 1
  const dp = new Int32Array((bn + 1) * cols)
  for (let i = 1; i <= bn; i++) {
    const baseLine: string = base[bStart + i - 1]
    for (let j = 1; j <= vm; j++) {
      if (baseLine === variant[vStart + j - 1]) {
        dp[i * cols + j] = dp[(i - 1) * cols + (j - 1)] + 1
      } else {
        const up: number = dp[(i - 1) * cols + j]
        const left: number = dp[i * cols + (j - 1)]
        dp[i * cols + j] = up >= left ? up : left
      }
    }
  }
  const kinds: number[] = []
  const vIdx: number[] = []
  let i: number = bn
  let j: number = vm
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && base[bStart + i - 1] === variant[vStart + j - 1]) {
      kinds.push(0)
      vIdx.push(j - 1)
      i--
      j--
    } else if (j > 0 && (i === 0 || dp[(i - 1) * cols + j] < dp[i * cols + (j - 1)])) {
      kinds.push(2)
      vIdx.push(j - 1)
      j--
    } else {
      kinds.push(1)
      vIdx.push(-1)
      i--
    }
  }
  kinds.reverse()
  vIdx.reverse()
  let bIndex: number = bStart
  let k: number = 0
  while (k < kinds.length) {
    if (kinds[k] === 0) {
      bIndex++
      k++
      continue
    }
    const start: number = bIndex
    const lines: string[] = []
    while (k < kinds.length && kinds[k] !== 0) {
      if (kinds[k] === 1) {
        bIndex++
      } else {
        lines.push(variant[vStart + vIdx[k]])
      }
      k++
    }
    const h: TextHunk = { start: start, end: bIndex, lines: lines }
    hunks.push(h)
  }
}

/**
 * 区间级 diff：先裁掉首尾相同行；剩余区间小就 DP，大就找唯一行锚点分块递归，
 * 实在无法对齐才整段替换（确定性，不静默丢内容）。C5 修复点。
 */
function diffRange(
  base: string[], variant: string[],
  bStart: number, bCount: number, vStart: number, vCount: number,
  hunks: TextHunk[], depth: number
): void {
  let pre: number = 0
  while (pre < bCount && pre < vCount && base[bStart + pre] === variant[vStart + pre]) {
    pre++
  }
  let suf: number = 0
  while (suf < bCount - pre && suf < vCount - pre &&
    base[bStart + bCount - 1 - suf] === variant[vStart + vCount - 1 - suf]) {
    suf++
  }
  const b0: number = bStart + pre
  const b1: number = bStart + bCount - suf
  const v0: number = vStart + pre
  const v1: number = vStart + vCount - suf
  const bn: number = b1 - b0
  const vm: number = v1 - v0
  if (bn === 0 && vm === 0) {
    return
  }
  if (bn === 0) {
    hunks.push({ start: b0, end: b0, lines: sliceArr(variant, v0, v1) })
    return
  }
  if (vm === 0) {
    hunks.push({ start: b0, end: b1, lines: [] })
    return
  }
  if (bn * vm <= MAX_DP_CELLS || depth >= MAX_CHUNK_DEPTH) {
    diffSmall(base, variant, b0, bn, v0, vm, hunks)
    return
  }
  const anchor: AnchorPoint | null = findAnchor(base, variant, b0, b1, v0, v1)
  if (anchor === null) {
    // 无唯一锚点：整段替换（保留 4e6 DP 保护，不做不可控的大矩阵）
    hunks.push({ start: b0, end: b1, lines: sliceArr(variant, v0, v1) })
    return
  }
  const a: number = anchor.bIdx
  const av: number = anchor.vIdx
  diffRange(base, variant, b0, a - b0, v0, av - v0, hunks, depth + 1)
  diffRange(base, variant, a + 1, b1 - (a + 1), av + 1, v1 - (av + 1), hunks, depth + 1)
}

/** base → variant 的变更块（按 base 位置升序） */
export function diffHunks(base: string[], variant: string[]): TextHunk[] {
  const hunks: TextHunk[] = []
  diffRange(base, variant, 0, base.length, 0, variant.length, hunks, 0)
  return hunks
}

/** 在 base[start,end) 区间内应用某一侧的变更块，返回替换后的行 */
function sideReplacement(base: string[], start: number, end: number, hunks: TextHunk[]): string[] {
  const out: string[] = []
  let pos: number = start
  for (let i = 0; i < hunks.length; i++) {
    const h: TextHunk = hunks[i]
    let from: number = h.start > pos ? h.start : pos
    while (pos < from) {
      out.push(base[pos])
      pos++
    }
    for (let j = 0; j < h.lines.length; j++) {
      out.push(h.lines[j])
    }
    if (h.end > pos) {
      pos = h.end
    }
  }
  while (pos < end) {
    out.push(base[pos])
    pos++
  }
  return out
}

/**
 * 三方合并。约定：
 *   - 无重叠变更 → 合并，conflict=false；
 *   - 重叠且结果不同 → conflict=true，text 返回 local 全文（保持「保留本地值」语义）；
 *   - 两侧相同修改 / 相邻不重叠 → 正常合并。
 */
export function merge3(baseText: string, localText: string, remoteText: string): TextMergeResult {
  if (localText === remoteText) {
    return makeResult(localText, false)
  }
  if (baseText === localText) {
    return makeResult(remoteText, false)
  }
  if (baseText === remoteText) {
    return makeResult(localText, false)
  }
  const base: string[] = splitLines(baseText)
  const local: string[] = splitLines(localText)
  const remote: string[] = splitLines(remoteText)
  const hLocal: TextHunk[] = diffHunks(base, local)
  const hRemote: TextHunk[] = diffHunks(base, remote)
  if (hLocal.length === 0) {
    return makeResult(remoteText, false)
  }
  if (hRemote.length === 0) {
    return makeResult(localText, false)
  }
  const out: string[] = []
  let pos: number = 0
  let ia: number = 0
  let ib: number = 0
  while (ia < hLocal.length || ib < hRemote.length) {
    let start: number = -1
    if (ia < hLocal.length && ib < hRemote.length) {
      start = hLocal[ia].start < hRemote[ib].start ? hLocal[ia].start : hRemote[ib].start
    } else if (ia < hLocal.length) {
      start = hLocal[ia].start
    } else {
      start = hRemote[ib].start
    }
    if (start < pos) {
      start = pos
    }
    while (pos < start) {
      out.push(base[pos])
      pos++
    }
    // 收集真正重叠（区间相交）的变更块；相邻但区间不重叠 → 不进同一簇，两侧顺序采用（C4 修复）
    let end: number = start
    const clusterLocal: TextHunk[] = []
    const clusterRemote: TextHunk[] = []
    while (ia < hLocal.length && hLocal[ia].start <= start) {
      clusterLocal.push(hLocal[ia])
      if (hLocal[ia].end > end) {
        end = hLocal[ia].end
      }
      ia++
    }
    while (ib < hRemote.length && hRemote[ib].start <= start) {
      clusterRemote.push(hRemote[ib])
      if (hRemote[ib].end > end) {
        end = hRemote[ib].end
      }
      ib++
    }
    let growing: boolean = true
    while (growing) {
      growing = false
      while (ia < hLocal.length && hLocal[ia].start < end) {
        clusterLocal.push(hLocal[ia])
        if (hLocal[ia].end > end) {
          end = hLocal[ia].end
        }
        ia++
        growing = true
      }
      while (ib < hRemote.length && ib < hRemote.length && hRemote[ib].start < end) {
        clusterRemote.push(hRemote[ib])
        if (hRemote[ib].end > end) {
          end = hRemote[ib].end
        }
        ib++
        growing = true
      }
    }
    if (end < start) {
      end = start
    }
    if (clusterLocal.length > 0 && clusterRemote.length > 0) {
      const localLines: string[] = sideReplacement(base, start, end, clusterLocal)
      const remoteLines: string[] = sideReplacement(base, start, end, clusterRemote)
      if (joinLines(localLines) === joinLines(remoteLines)) {
        for (let x = 0; x < localLines.length; x++) {
          out.push(localLines[x])
        }
      } else {
        return makeResult(localText, true)
      }
    } else if (clusterLocal.length > 0) {
      const localLines: string[] = sideReplacement(base, start, end, clusterLocal)
      for (let x = 0; x < localLines.length; x++) {
        out.push(localLines[x])
      }
    } else {
      const remoteLines: string[] = sideReplacement(base, start, end, clusterRemote)
      for (let x = 0; x < remoteLines.length; x++) {
        out.push(remoteLines[x])
      }
    }
    pos = end
  }
  while (pos < base.length) {
    out.push(base[pos])
    pos++
  }
  return makeResult(joinLines(out), false)
}

/** 文本差异块（调试/测试用，返回 base 行下标区间） */
export function describeHunks(baseText: string, variantText: string): string {
  const hunks: TextHunk[] = diffHunks(splitLines(baseText), splitLines(variantText))
  const parts: string[] = []
  for (let i = 0; i < hunks.length; i++) {
    parts.push('[' + hunks[i].start + ',' + hunks[i].end + ')')
  }
  return parts.join(',')
}

/** 静态门面（与 Hlc 保持一致的门面风格） */
export class TextMerge {
  static merge3(base: string, local: string, remote: string): TextMergeResult {
    return merge3(base, local, remote)
  }

  static diffHunks(baseText: string, variantText: string): TextHunk[] {
    return diffHunks(splitLines(baseText), splitLines(variantText))
  }
}
