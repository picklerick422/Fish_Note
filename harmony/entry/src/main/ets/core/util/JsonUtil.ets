// GENERATED from FishNotePhone/entry/src/main/ets/core/util/JsonUtil.ets @ sha256:7e891a4d0f72456100ddcd16627afde96c985fd2e4319c2daf809be4b7c3d1ca
// 本文件由 scripts/sync-kernel.mjs 生成，勿手改；改源码请改手机端 core/ 或壳侧 sync/ 手写层。
/**
 * 鱼记手机端 · JSON 工具（纯逻辑，ArkTS/TS 双兼容）
 */

/** 对象 → JSON 字符串（紧凑） */
export function toJson(value: Object): string {
  return JSON.stringify(value)
}

/** 对象 → 缩进 JSON（导出备份用） */
export function toPrettyJson(value: Object): string {
  return JSON.stringify(value, null, 2)
}

/** JSON 字符串 → 指定类型（调用方负责类型安全；ArkTS 官方样例通用写法） */
export function fromJson<T>(text: string): T {
  return JSON.parse(text) as T
}

/** 安全取字符串字段：解析失败返回空对象语义（用于读 meta 表） */
export function safeParseObject(text: string): Object {
  if (text === undefined || text === null || text.length === 0) {
    return new Object()
  }
  try {
    return JSON.parse(text) as Object
  } catch (e) {
    return new Object()
  }
}

/** 截断长文本（列表预览用） */
export function truncate(text: string, max: number): string {
  if (text === undefined || text === null) {
    return ''
  }
  if (text.length <= max) {
    return text
  }
  return text.substring(0, max) + '…'
}
