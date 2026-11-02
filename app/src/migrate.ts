/**
 * 数据版本迁移：版本不符时清空全部 sg-* 数据（含旧示例内容），由新 seed 重新注入。
 * 必须是 main.tsx 的第一个 import——ES 模块按 import 顺序求值，
 * 保证本模块在任何 store（zustand persist 水合）之前执行。
 */
const DATA_VERSION = '2'
try {
  if (localStorage.getItem('sg-data-version') !== DATA_VERSION) {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith('sg-')) localStorage.removeItem(key)
    }
    localStorage.setItem('sg-data-version', DATA_VERSION)
    // 数据生命周期起点：仅在本分支（存储为空/版本变更）写入。
    // 鸿蒙壳侧自动快照（Index.ets）据此判断「当前数据是否为清空后重新播种」：
    // 快照里的 created-at 早于当前值 ⇒ 当前是新生命周期 ⇒ 启动时注入快照恢复旧数据。
    localStorage.setItem('sg-data-created-at', new Date().toISOString())
    // 本分支连本地数据一起清了，那么「刚从云空间恢复」的提示就是假的（恢复进来的数据
    // 已被这里清掉），必须一并消费掉，否则 App 启动会弹一条说数据恢复成功的假提示。
    localStorage.removeItem('fishnote-just-restored')
  } else {
    // 旧版本升级补写：现存数据视为既有数据的起点（同一生命周期内不再变化）
    if (!localStorage.getItem('sg-data-created-at')) {
      localStorage.setItem('sg-data-created-at', new Date().toISOString())
    }
    // 一次性迁移：sg-daily-history → sg-interactions
    if (!localStorage.getItem('sg-interactions-migrated')) {
      const raw = localStorage.getItem('sg-daily-history')
      if (raw) {
        try {
          const parsed = JSON.parse(raw)
          const oldRecords: Array<Record<string, unknown>> =
            parsed?.state?.records ?? []
          if (oldRecords.length > 0) {
            const newRecords = oldRecords.map((r) => ({
              id: `ir_${(r.id as string) || ''}`,
              category: 'daily_report',
              input: (r.input as string) || '',
              output: (r.output as string) || '',
              metadata: r.style ? { style: r.style } : undefined,
              saved: (r.saved as boolean) || false,
              createdAt: (r.createdAt as string) || new Date().toISOString(),
            }))
            // 写入新 store 格式（zustand persist 的 state wrapper）
            const existing_raw = localStorage.getItem('sg-interactions')
            let existing: Array<Record<string, unknown>> = []
            if (existing_raw) {
              try {
                existing = JSON.parse(existing_raw)?.state?.records ?? []
              } catch { /* ignore */ }
            }
            const merged = [...newRecords, ...existing]
            localStorage.setItem(
              'sg-interactions',
              JSON.stringify({ state: { records: merged }, version: 1 }),
            )
          }
        } catch { /* ignore */ }
      }
      localStorage.setItem('sg-interactions-migrated', '1')
    }
  }
} catch {
  /* ignore */
}

export {}
