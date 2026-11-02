/**
 * 项目线的人工覆盖层（项目线详情抽屉用）。
 *
 * 背景：`ProjectThread` 是**纯派生**数据——`recomputeProfile()` 每次都从标签/产出重新聚类，
 * 整体覆盖 `profile.threads`。用户改名、合并、置顶、隐藏、写备注如果直接改 threads，
 * 下次重算就全丢。所以人工编辑单独存在 `profile.threadOverrides`（按 thread id 挂），
 * 由本文件在渲染前套一层：派生值 → 覆盖 → 合并 → 排序/分组。
 *
 * 约定：
 * - 覆盖只影响展示与导出，不改 blocks/tags ⇒ 重算不会破坏它，撤销 = 删掉覆盖项；
 * - 合并是单向 `mergedInto`（源 → 目标），目标侧记 `mergedFrom` 反向表用于撤销；
 * - 证据剔除按块 id（`excludedBlockIds`），用于修正错归；
 * - 隐藏只影响画像网格，时间线筛选仍可命中（别让用户以为数据丢了）。
 */
import type { EventBlock, ProjectThread, ThreadOverride, ThreadOverrides } from '@/types/memory'

/**
 * 项目线派生规则版本。
 * 旧画像（没有该字段或低于当前值）里的 threads 是按旧规则算的，前端本地重算一次即可，
 * 不需要重新调 AI（`ensureThreadSchema`）。
 */
export const THREAD_SCHEMA = 2

export interface ThreadsBundle {
  /** 画像网格里展示的线（已套覆盖、已合并、已排序） */
  visible: ProjectThread[]
  /** 用户隐藏的线（网格不展示，标题旁「已隐藏 N」入口可恢复） */
  hidden: ProjectThread[]
  /** 已并入其它线的源线（详情抽屉「已并入」列表 + 撤销用） */
  mergedAway: ProjectThread[]
  overrides: ThreadOverrides
}

function dedupe(list: string[]): string[] {
  return [...new Set(list.map((s) => s.trim()).filter(Boolean))]
}

/** 按块开始时间倒序取最近 n 条作为「最近进展」 */
function latestEvidence(ids: string[], blocks: Record<string, EventBlock>, n = 3): string[] {
  return ids
    .map((id) => ({ id, at: blocks[id]?.startAt ?? '' }))
    .sort((a, b) => b.at.localeCompare(a.at))
    .slice(0, n)
    .map((x) => x.id)
}

export function threadOverrideOf(overrides: ThreadOverrides | undefined, id: string): ThreadOverride {
  return overrides?.[id] ?? {}
}

/**
 * 把人工覆盖套到派生项目线上。
 * 纯函数：同一个 (threads, overrides) 必须得到同一结果，供 useMemo 直接用。
 */
export function applyThreadOverrides(
  threads: ProjectThread[],
  overrides: ThreadOverrides | undefined,
  blocks: Record<string, EventBlock>,
): ThreadsBundle {
  const ov = overrides ?? {}
  const byId = new Map<string, ProjectThread>()
  for (const t of threads) {
    byId.set(t.id, {
      ...t,
      aliases: [...t.aliases],
      evidenceBlockIds: [...t.evidenceBlockIds],
      progress: [...t.progress],
    })
  }

  // 1) 元信息覆盖 + 证据剔除
  for (const t of byId.values()) {
    const o = ov[t.id]
    if (!o) continue
    if (o.name && o.name.trim()) t.name = o.name.trim()
    if (o.aliases) t.aliases = dedupe(o.aliases)
    if (o.status) t.status = o.status
    const excluded = new Set(o.excludedBlockIds ?? [])
    if (excluded.size > 0) {
      t.evidenceBlockIds = t.evidenceBlockIds.filter((id) => !excluded.has(id))
    }
    if (t.evidenceBlockIds.length > 0) {
      const sorted = [...t.evidenceBlockIds].sort((a, b) =>
        (blocks[b]?.startAt ?? '').localeCompare(blocks[a]?.startAt ?? ''),
      )
      t.progress = sorted.slice(0, 3)
      t.lastSeen = blocks[sorted[0]]?.dateKey ?? t.lastSeen
      const first = sorted[sorted.length - 1]
      t.firstSeen = blocks[first]?.dateKey ?? t.firstSeen
    }
  }

  // 2) 合并：源并入目标；链式（A→B→C）按最终目标合并，成环则忽略
  const mergedInto = new Map<string, string>()
  for (const [srcId, o] of Object.entries(ov)) {
    if (o.mergedInto && o.mergedInto !== srcId && byId.has(srcId) && byId.has(o.mergedInto)) {
      mergedInto.set(srcId, o.mergedInto)
    }
  }
  const resolveTarget = (id: string): string | null => {
    let cur = mergedInto.get(id)
    const seen = new Set<string>([id])
    while (cur) {
      if (seen.has(cur)) return null
      seen.add(cur)
      const next = mergedInto.get(cur)
      if (!next) return cur
      cur = next
    }
    return null
  }
  const mergedAway: ProjectThread[] = []
  for (const srcId of [...mergedInto.keys()]) {
    const targetId = resolveTarget(srcId)
    if (!targetId) continue
    const src = byId.get(srcId)
    const tgt = byId.get(targetId)
    if (!src || !tgt) continue
    const excluded = new Set(ov[targetId]?.excludedBlockIds ?? [])
    tgt.aliases = dedupe([...tgt.aliases, src.name, ...src.aliases])
    tgt.evidenceBlockIds = dedupe([...tgt.evidenceBlockIds, ...src.evidenceBlockIds]).filter(
      (id) => !excluded.has(id),
    )
    tgt.progress = latestEvidence(tgt.evidenceBlockIds, blocks)
    if (src.firstSeen < tgt.firstSeen) tgt.firstSeen = src.firstSeen
    if (src.lastSeen > tgt.lastSeen) tgt.lastSeen = src.lastSeen
    mergedAway.push(src)
    byId.delete(srcId)
  }

  // 3) 排序：置顶 → 最近活跃 → 证据数；再按隐藏拆两组
  const list = [...byId.values()].sort((a, b) => {
    const pa = ov[a.id]?.pinned ? 1 : 0
    const pb = ov[b.id]?.pinned ? 1 : 0
    if (pa !== pb) return pb - pa
    return b.lastSeen.localeCompare(a.lastSeen) || b.evidenceBlockIds.length - a.evidenceBlockIds.length
  })
  return {
    visible: list.filter((t) => !ov[t.id]?.hidden),
    hidden: list.filter((t) => ov[t.id]?.hidden),
    mergedAway,
    overrides: ov,
  }
}

/** 时间线按项目线筛选时要命中的词（名字 + 别名，已含被并入源线的名字） */
export function threadMatchTokens(thread: ProjectThread): string[] {
  return dedupe([thread.name, ...thread.aliases]).map((t) => t.toLowerCase())
}

/** 事件块是否命中项目线筛选（标签/产出名精确匹配任一别名） */
export function blockMatchesThread(block: EventBlock, tokens: string[]): boolean {
  if (tokens.length === 0) return true
  const set = new Set(tokens)
  for (const t of block.tags) if (set.has(t.trim().toLowerCase())) return true
  for (const o of block.outputs) if (set.has(o.name.trim().toLowerCase())) return true
  return false
}

/** 某条线当前被并入的源线 id 列表（撤销合并时用） */
export function mergedSourceIds(overrides: ThreadOverrides | undefined, targetId: string): string[] {
  return Object.entries(overrides ?? {})
    .filter(([srcId, o]) => o.mergedInto === targetId && srcId !== targetId)
    .map(([srcId]) => srcId)
}
