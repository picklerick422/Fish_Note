import SegmentedControl from '@/components/shared/SegmentedControl'
import { useStatsStore, type StatsScope } from '@/store/useStatsStore'

/** 统计口径选项：知识卡片/计划/AI 生成是否纳入统计（仅统计页生效） */
const SCOPE_OPTIONS: Array<{ value: StatsScope; label: string }> = [
  { value: 'all', label: '全部纳入' },
  { value: 'excludeKnowledge', label: '不含知识卡片' },
  { value: 'handwritten', label: '仅手写便签' },
]

/** 页头统计口径选择器（stats.md PageHeader）：默认不含知识卡片 */
export default function ScopeControl() {
  const scope = useStatsStore((s) => s.statsScope)
  const setStatsScope = useStatsStore((s) => s.setStatsScope)
  return (
    <SegmentedControl
      size="sm"
      options={SCOPE_OPTIONS}
      value={scope}
      onChange={setStatsScope}
    />
  )
}
