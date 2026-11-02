# L1.5 工作段（Episode）派生层 · 设计说明

> 日期：2026-10-28 · 状态：Web 侧已实现（本地规则派生，未落盘） ·
> 关联：`docs/aegis/specs/2026-10-27-auto-record-redesign.md`（L0/L1/L2/L4 四层）、
> `docs/aegis/specs/2026-10-28-frame-context-v2.md`（原生帧级上下文 Phase 2）

## 0. 一句话

在 L1 事件块（1–2 分钟、按 activity/category 变化切断）与 L2 日记忆之间加一层**工作段**：
按主题词 / 文件 / 标签 / 时间邻近把同一天的碎块合并成「一段连续在做什么」（10–20 分钟量级），
纯粹本地派生、零 AI 成本、不落 localStorage；日报时间线、专注/投入口径、评语输入都改用它。

## 1. 为什么需要

用户 10/28 的自动记录日报有 152 条 timeline 条目 / 27 个碎块，标题大量近义重复
（配置自动记录采集参数 / 调整采集设置 / 调采集参数 / 配置自动记录设置…），时间线不可读。

根因不在渲染，在数据：

1. `groupFrames`（`app/src/lib/memory/aggregate.ts`）只要 activity 或 category 变化就断块 ⇒
   在编辑器→终端→AI 对话之间来回切就会碎成 1–2 分钟块；
2. 段级 AI（`requestSegmentDraft`）只喂块内帧，看不到前一块在做什么 ⇒ 标题不收敛、同义漂移；
3. 日报的 `segmentsOf()` 本来把每个 EventBlock 1:1 铺成时间线 ⇒ 碎块 = 流水账；
4. 没有跨块/跨天的「同一件事」概念，重复投入、持续多天推进都表达不出来。

## 2. 数据流位置

```
屏幕帧 L0（原生，图片+分析）
  → EventBlock L1（Web 聚合，碎）/ 或 takeaway
  → Episode L1.5（本层，纯派生，不入库）
  → DayMemory L2（概览/分布/专注/切换）
  → MemoryProfile L4（项目线/画像）
```

- L1.5 **不写 localStorage、不进 `useMemoryStore` 的持久化状态**：每次由 `blocks` 现算，
  因此调参即历史生效，不会出现「旧段和新块不一致」的迁移问题。
- 但 `EventBlock.topic?` / `continued?`（AI 段级 v2 给的主题词与延续标记）会落盘，
  它们是 Episode 的**首选输入**；没有时退回标题动词剥离。

## 3. 接口（`app/src/lib/memory/episodes.ts`）

| 导出 | 说明 |
| --- | --- |
| `topicOfTitle(title)` | 去动词前缀（排查/调试/调整/配置/查看/浏览/整理/重构…）+ 标点，≤16 字 |
| `buildEpisodes(blocks, {gapMs?, prevEpisodes?})` | 全天块 → 工作段 |
| `buildEpisodesForDay(blocks, day, prevEpisodes?)` | 只取某天 + 跨天延续标记 |
| `longestEpisodeMinutes` / `totalEpisodeMinutes` | 最长一段 / 当日累计投入 |
| `episodeSwitches` | 按段计的切换次数（旧口径按块计，17 次是虚高） |
| `repeatedWork(episodes)` | 同一 topic 一天里分 ≥2 段做（返工/被打断证据） |
| `continuedEpisodes(episodes)` | 跨天接续（`continuedFrom`） |
| `episodeTimeLine(episode)` | 「09:05–09:26」 |

阈值常量：`EPISODE_GAP_MS=20min`（跨这段就断开）、`EPISODE_MICRO_MS=3min`、
`EPISODE_SIM_THRESHOLD=0.34`、`MAX_BLOCKS_PER_EPISODE=40`、`EPISODE_TOPIC_MAX=16`、
`CHAIN_GAP_MS=6min`、`CHAIN_MICRO_MINUTES=3min`。

## 4. 算法（四步后处理）

1. **首轮分组**：按 startAt 排序逐块吸收，断点条件
   - 与当前段末块间隔 > 20min → 新段；
   - 且（AI `continued===true` || 与最近 3 个成员的最高签名相似度 ≥ 0.34 ||
     共享 ≥2 个 tag || 共享同一源文件且间隔 ≤10min || 微块同族吸附）才继续并入。
   签名相似度 = `0.42*topic 词面 + 0.22*tag + 0.20*file + 0.16*bigram`。
2. **unifyTopics**：按出现次数贪心，把 `textSim≥0.55` 的近义 topic 归一（`DeepSeek Harne` / `deepseek-harne` 视为同一件）。
3. **bridgeEpisodes**：最多 4 轮补救——相邻两段间隔 ≤8min 且（相似度 ≥0.3 || 共享文件 || 共享 ≥2 tag || 一方是 ≤2 块/≤3min 的碎段且有 tag/file 交集）就桥接。
4. **chainSessions**：把「同一段连续时间里的先后小动作」串成一段会话，额外规则（`!生活`、间隔 ≤6min、总块数 ≤40）：
   - 同 category 直接并；
   - 上一段是 ≤3min 且 ≤3 块的进场热身（且不是学习）→ 并入下一段；
   - 分类「没主见」（段内 ≥2 分类且最多分类未过半）的 ≤3 块/≤3min 小段 + 间隔 ≤2min → 并入上一段；
   - 主题/文件/标签可链接（topic 相似 ≥0.25 或共享 tag/file）→ 并入。
5. **跨天延续**（`linkContinuations`）：今天某段与更早某天某段 `textSim≥0.5` → 标 `continuedFrom`，日报出「延续线索」。

## 5. 对上层的影响

- **日报**（`app/src/lib/memory/dayReport.ts`）：
  - 「记录条数」保留 L1 块数（152，事实层不变）；新增「工作段：22 段」「累计投入：2.9h」「重复投入」；
  - 活动时间线的 ```timeline JSON 改为工作段（`count`=成员记录条数，`minutes`=段投入分钟）；
  - 评语输入从「每块一行」改成「每段一行 + 重复投入 + 跨天延续」，token 更少、指代更准；
  - 「最长连续专注」仍用 L2 口径（块间隔 <5min 才累计、生活不计），不用段时长替代——
    段内允许 20 分钟间隙，直接用会虚增。
- **记忆页时间线**（`app/src/pages/memory/TimelineView.tsx`）：已按段分组、可折叠——
  组头显示时间区间/分类/标题/`Nmin · M 块`/待确认数，组内仍是原来的块行，
  编辑、合并多选、拆分、否决、逐块确认行为不变；过滤/搜索/项目线筛选后重新分组，派生失败自动退化平铺。
- **渲染契约**：`parseAutoDaily` 只认「记录条数」行 + ```timeline 块 + 分类分布表，
  新增 section 不影响既有报告页；`TimelineSegment.minutes?` 为可选字段，旧数据自动省略。

## 6. 验收与实测（10/28 真实数据回放）

用用户贴出的草稿还原 152 个块（`review=confirmed`、无 tag/outputs——比真实情况更苛刻）：

| 指标 | 改造前 | 改造后 |
| --- | --- | --- |
| 时间线行数 | 152 | 22 |
| 重复/近义标题 | 大量（10+ 组同义） | 0（同主题合并成段） |
| 最长一段 | 8min | 19min（12:30–13:10 顶栏重构） |
| 任务切换口径 | 按块 152 块 → 17 次 | 按段 22 段 → 21 次（几乎等于段数，无信息量，日报已移除该行） |
| 日报渲染 | 通过 | `parseAutoDaily` 通过，timeline 22 段 |

注：`episodeSwitches` 按段计，但同一天先分后合的总段数往往接近原来的切换数，
所以日报**移除了「任务切换」行**（信息量低、口径易误读）；「重复投入」才是这一层的价值。

## 7. 已知边界 / 下一步

1. **本地规则认不出「同一件事换了说法」**：01:33 调试自动记录 / 01:39 核对 DevEco / 01:45 悬浮胶囊焦点
   这类要靠段级 prompt v2 的 `continued`（AI 看前序块）才能收；已在 `memoryPrompts.ts` 落地，等真机数据验证。
2. **无标签/无产出的块**（fixture 情况）只能靠标题与时间，宁可少并不误并；真实数据的 tag/outputs 会显著提升合并质量。
3. **原生帧级上下文**（`frame-context-v2.md`，Phase 2）：让 L0 帧分析也看最近几条结果，减少 activity/category 抖动，
   从上游减少碎块，而不是全靠下游补。
4. **确认门分组**：记忆页时间线已按段折叠（Web 已实现）；「整段一起确认」与撤销语义仍是 Phase 2（需要定义批量确认后的回退粒度）。
5. **跨天延续的更多证据**：目前 topic 相似 ≥0.5；后续可加「同一项目线的 block 证据」。
6. **口径二选一待拍板**：日报的「累计投入」是否替换「最长连续专注」为主指标（当前并列展示）。

## 8. 回滚

本层不落盘、不改数据契约（`topic/continued/minutes/episodeIds` 均为可选字段），
回滚只需还原 `dayReport.ts` 的 segments 来源（`segmentsOf(episodes)` → `segmentsOf(blocks)`）；
`episodes.ts` 可整体删除，类型字段可留着不影响旧数据。
