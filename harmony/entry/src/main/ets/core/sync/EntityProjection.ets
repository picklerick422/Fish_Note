// GENERATED from FishNotePhone/entry/src/main/ets/core/sync/EntityProjection.ets @ sha256:eb433907046294680afee9ff98101e89ced666fdac592a0d06093698648bc4b6
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · 实体投影（纯函数、无 IO，可被 Node 回归测试直接 import）
 *
 * 背景：entities 表有 sub / pinned 两个冗余列。RdbSyncStore 曾把 rawField 的
 * 实参顺序写反（rawField(json, entity, field)），导致所有实体 sub 恒空、pinned 恒 0。
 * 这里统一收敛投影规则，顺序一次性写对，并由 tools/verify/p0-fixes.mjs 回归。
 */

import { rawField } from './DocCodec'
import { ENTITY_MESSAGE, ENTITY_NOTE } from '../model/Types'

/** 解码 DocCodec 字段编码值（字符串带引号、布尔为 true/false） */
function decodeText(encoded: string): string {
  if (encoded === '') {
    return ''
  }
  try {
    const value: string = JSON.parse(encoded) as string
    return value
  } catch (e) {
    return ''
  }
}

/** entities.sub：消息存 threadId、便签存 notebookId（其余实体为空串） */
export function subFieldOf(entity: string, docJson: string): string {
  if (entity === ENTITY_MESSAGE) {
    return decodeText(rawField(docJson, entity, 'threadId'))
  }
  if (entity === ENTITY_NOTE) {
    return decodeText(rawField(docJson, entity, 'notebookId'))
  }
  return ''
}

/** entities.pinned：仅便签有置顶语义（1=置顶，其余实体恒 0，查询排序用） */
export function pinnedFlagOf(entity: string, docJson: string): number {
  if (entity !== ENTITY_NOTE) {
    return 0
  }
  return rawField(docJson, entity, 'pinned') === 'true' ? 1 : 0
}
