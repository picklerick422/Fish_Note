import type { WritingSuggestion } from '@/types'

/**
 * 作文句子定位：把逐句批改建议（模型回填的原文句子文本，无位置信息）
 * 模糊匹配回原文的句子块上，支撑「建议 ↔ 原文」双向联动。
 *
 * 数据来源：WritingSuggestion.original 由 LLM 从原文复制，可能被截断、
 * 微调（大小写/标点/合并句子），不能字符串精确匹配，需归一化 + 打分。
 * 纯运行期计算：不改数据结构、不迁移历史数据，旧批改记录同样可联动。
 */

/** 原文中一个句子块 + 命中它的建议（允许多条建议指向同一句） */
export interface SentenceBlock {
  /** 句子块下标（blocks 内的位置，即 DOM 引用键） */
  index: number
  /** 原文句子文本（保留原文，不归一化） */
  text: string
  /** 命中此句的建议下标（对应传入 suggestions 数组） */
  suggestionIds: number[]
}

export interface AlignResult {
  /** 按原文顺序的句子块 */
  blocks: SentenceBlock[]
  /** 未定位到任何句子的建议下标 */
  unmatched: number[]
}

/** 分句：与 mockEngine 同一正则，句末标点或换行切分 */
export function splitSentences(text: string): string[] {
  return text.split(/(?<=[.。!！?？\n])/).filter((s) => s.trim().length > 0)
}

/** 归一化：小写 + 全角标点转半角 + 压缩空白，消除模型回填时的表面差异 */
export function normalizeSentence(s: string): string {
  return s
    .toLowerCase()
    .replace(/[。．]/g, '.')
    .replace(/[，]/g, ',')
    .replace(/[！]/g, '!')
    .replace(/[？]/g, '?')
    .replace(/[：]/g, ':')
    .replace(/[；]/g, ';')
    .replace(/[“”‘’]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 建议句 vs 候选句的相似度 0~1（越高越可能同一句） */
function matchScore(orig: string, sent: string): number {
  const a = normalizeSentence(orig)
  const b = normalizeSentence(sent)
  if (!a || !b) return 0
  if (a === b) return 1
  // 模型截断 / 省略句首连接词：原文句子包含建议句
  if (a.length >= 6 && b.includes(a)) return 0.92
  // 模型合并相邻句子：建议句包含整句
  if (b.length >= 6 && a.includes(b)) return 0.88
  // 词级 Jaccard（英文空格分词；中文无空格退化为字符级）
  const tokensA = a.includes(' ') ? a.split(' ') : [...a]
  const tokensB = b.includes(' ') ? b.split(' ') : [...b]
  if (tokensA.length < 2) return 0
  const setA = new Set(tokensA)
  const setB = new Set(tokensB)
  let inter = 0
  for (const t of setA) if (setB.has(t)) inter += 1
  const union = setA.size + setB.size - inter
  return union === 0 ? 0 : inter / union
}

/** 命中阈值：低于此分视为「未定位」（模型改写严重或 mock 截断） */
const MIN_SCORE = 0.55

export function alignSuggestions(content: string, suggestions: WritingSuggestion[]): AlignResult {
  const sentences = splitSentences(content)
  const blocks: SentenceBlock[] = sentences.map((text, index) => ({ index, text, suggestionIds: [] }))
  const unmatched: number[] = []
  suggestions.forEach((sug, sugIdx) => {
    let best = -1
    let bestScore = 0
    for (const b of blocks) {
      const score = matchScore(sug.original, b.text)
      if (score > bestScore) {
        bestScore = score
        best = b.index
      }
    }
    if (bestScore >= MIN_SCORE && best >= 0) blocks[best].suggestionIds.push(sugIdx)
    else unmatched.push(sugIdx)
  })
  return { blocks, unmatched }
}
