import type { VocabDifficulty } from '@/types'

/** 词汇难度选项（提取表单用） */
export const DIFF_OPTIONS: { value: VocabDifficulty; label: string }[] = [
  { value: 'medium', label: '雅思 6–7 分' },
  { value: 'hard', label: '雅思 7.5+' },
  { value: 'easy', label: '基础词汇' },
]

/** 难度短标签（词库行 / 小结列表用） */
export const DIFF_LABELS: Record<VocabDifficulty, string> = {
  easy: '基础',
  medium: '中级',
  hard: '高级',
}
