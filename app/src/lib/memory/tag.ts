/**
 * 事件块「项目标签」的截断规则（唯一出口）。
 *
 * 为什么单独抽出来：原来标签统一走 `truncateText(s, 12)` 按码点硬切，英文项目名
 * （deepseek-harness = 16 字符）会被切成 `deepseek-har`，看起来像「AI 识别不全」，
 * 实际是落库时被切掉了尾。12 个码点约合 4 个汉字，对中文够、对英文项目名必然不够。
 *
 * 规则：
 * 1. 上限 24 个码点（`Array.from` 计数，避免切断代理对产生乱码）；
 * 2. 超长时优先在词边界（`- _ . / 空格`）回退，且至少保留 60% —— 宁可短一点也不切出半个词；
 * 3. 没有可用分隔符（中文标签）才按码点硬切。
 */

/** 标签的码点上限。prompt 里要求模型每个 tag ≤16 字，这里是落库侧的硬上限。 */
export const TAG_MAX_LEN = 24

const WORD_BOUNDARY = /[-_./\s]/

/** 标签专用截断：按词边界回退，绝不切出半个英文单词 */
export function truncateTag(text: string, max: number = TAG_MAX_LEN): string {
  const chars = Array.from((text ?? '').trim())
  if (chars.length <= max) return chars.join('')

  const head = chars.slice(0, max).join('')
  const minKeep = Math.max(Math.ceil(max * 0.6), 1)
  for (let i = head.length - 1; i >= minKeep; i--) {
    if (WORD_BOUNDARY.test(head[i])) return head.slice(0, i)
  }
  return head
}
