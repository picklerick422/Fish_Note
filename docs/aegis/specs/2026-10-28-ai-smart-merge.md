# AI 智能合并 · 设计方案 v1（时间线记忆）

> 状态：**待实施**（可直接作为开发与提示词落地依据）
> 日期：2026-10-28 · 适用：`app/src/pages/memory/TimelineView.tsx`、`app/src/lib/memory/*`、`app/src/store/useMemoryStore.ts`
> 标注约定：`【已定】`= 访谈中用户确认；`【推荐】`= Lead 定值（可改，不属于编造）；`（待补充）`= 原提示词未给出且本方案未决，实施前必须填。

---

## 0. 一页纸

**问题**：现有「合并」是纯手工多选（仅同日、≥2 块、物理合并不可撤销），用户不知道自己该合什么、该连什么，工作段划分完全依赖人。

**答案**：新增「智能合并」按钮 → 大模型在**本地工作段**基础上做增量修正，产出**操作清单**（融合 / 拆分 / 关联 / 改名）与**主线洞察**；用户预览、逐条采纳、整批撤销。

**形态（用户已定）**：**双层**——
- **融合层**（破坏性）：同一天、空隙 ≤20 分钟、空隙内无其他块、确是同一件事、无并行证据 → 提议**物理融合**，逐条确认后才落盘；
- **关联层**（非破坏性）：被间隔开的时间块、跨天、并行任务、频繁切换 → **只关联、不融合**，段的成员块不动，时间线照常并列显示，靠段头徽标与主线视图体现关系。

**范围**：所见即所析（当前筛选下的全部块，按天切片逐天分析）；历史纵深 = 前后各 1 天全量 + 定向回溯最多 6 段 / 30 天；跨天只允许关联，不允许融合。

**成本**：每天 ≤2 次模型调用（Stage A 分段 + Stage B 融合校验按需），独立预算记账。

---

## 1. 功能定位

### 1.1 与原有「合并」的区别

| 维度 | 原有「合并」（手工） | 「智能合并」（AI） |
|---|---|---|
| 触发 | 用户自己发现「这几块是同一件事」 | 用户点一次按钮，AI 扫描全部 |
| 选择 | 手动多选（仅同日、≥2 块） | AI 提议，用户逐条采纳 / 丢弃 |
| 产物 | 只有物理合并（原块进入双时态、不可撤销） | 融合（需确认）+ 关联（可撤销标记）+ 拆分 + 改名 + 主线 |
| 粒度 | 块级 | 段级（工作段），块只是证据 |
| 依据 | 用户记忆 | 用户画像 + 上下文 + 前后时间线 + 块内容 + 并行/切换/间隔特征 |
| 可逆 | 无 `unmerge` | 整批撤销（原块快照回滚） |
| 智能性 | 无 | 命名词典 + 判例沉淀，越用越准（第 7 节） |

### 1.2 两者的关系

- **不是替代，是分工**：手工合并永远保留（用户最清楚哪两块是同一件事，且支持不想让 AI 读原文的场景）。
- **同一条链路**：AI 的「融合」最终**复用** `mergeBlocks` 的落盘语义（新块 `mergedFrom`、`source:'manual'`、`review:'edited'`、原块 `invalidAt` 双时态），只是提议者从人变成 AI、审核者仍是人。
- **分层归属**：AI 的「关联 / 拆分 / 改名」是**工作段层的覆盖**，不动事件块，因此不进双时态、不需要块级历史。

### 1.3 不做什么（边界，避免范围膨胀）

- 不做「工作大任务」层级（L2 日记忆的 `overview` 已覆盖）；只做**工作段**（Episode 级）。
- 不做跨天融合（跨天只关联）。
- 不自动改块内容（`title/summary` 由 AI 段级分析负责，本功能只改名工作段，不改块）。
- 不接管 L0 帧（不给模型看截图，只用块的文本证据）。

---

## 2. 分析维度

| # | 维度 | 输入形态 | 作用 | 影响的判定 |
|---|---|---|---|---|
| D1 | **用户画像** | `MemoryProfile`：`threads`（项目线/别名）、`rhythm`、`facts`、`threadOverrides` | 命名收敛（「这事叫『记忆时光轴』」）、判断两块是否在推进同一项目、识别跨项目并行 | 同一件事判定、段命名、topic 取值 |
| D2 | **上下文**（当天状态） | 当天块数、总时长、已确认/待确认、块密度、已有 AI 结果是否过期 | 决定分析值不值得做、粒度是否抬到「半天/全天」、输出保守度 | 是否降级（过少）、是否需要更强合并 |
| D3 | **前后时间线** | 前一天工作段标题/主题全量；后一天同；定向回溯最多 6 段（相似度召回，≤30 天） | 判断「接着昨天那件事」「重复投入」「这件事今天收尾」 | `continued` / `same-line` / 跨天关联 |
| D4 | **记录任务**（主证据） | 事件块全字段：`title`、`summary`、`category`、`tags`、`keyActions`、`outputs`、`topic`、`continued`、`interruptedBy`、时间与时长 | 唯一事实来源，一切判定必须能落到块证据 | 全部 |
| D5 | **并行任务** | 两条线的段交替出现、时间交叠、`interruptedBy` 互指、各自 `outputs` 不同 | 识别「同时推进两个大任务」这类用户明确要求的场景 | `parallel` 关联，禁止融合 |
| D6 | **界面切换 / 上下文重建** | 帧级不直接进模型（贵）；用派生指标：块内切换次数、块序列的 app/分类跳变频率、`keyActions` 中「回到 X 继续」类表述 | 区分「频繁切换 = 同一件事的反复推进」与「频繁切换 = 两条线并行」 | 融合五条件中的「无并行证据」、并行 `switches` 计数 |
| D7 | **时间间隔** | 相邻段/块的空隙分钟数、空隙内是否有其他块 | 融合与关联的核心闸门 | 融合（≤20min）vs 关联（无上限） |
| D8 | **产出物一致性** | `outputs`（文件/提交/文档/链接）是否同一族；`keyActions` 是否在推进同一目标 | 「同一件事」的强证据（比 category 相同强得多） | 融合候选、`same-line` |
| D9 | **命名与词典** | 命名词典（用户改过的段名/topic 别名）、判例表 | 同一件事第二次出现时用同一个词，不漂移 | `rename` 是否产出、段 `title/topic` |
| D10 | **证据完整度 / 不确定性** | 块数、`summary` 长度、`confidence`、是否有空标题 | 决定「少动」：证据不足不出 op，写 warnings | 全部（保守度） |

> 关键口径：**「同一件事」= 目标一致（推进同一项目/同一份产出）+ 证据链连续（前后块在内容上互相引用或推进），不是「同类工作」。仅凭 `category`/`tags` 相同不构成同一件事。**

---

## 3. 合并与关联规则

### 3.1 概念

| 概念 | 定义 | 存储 |
|---|---|---|
| 事件块 EventBlock | 现有 L1，事实单位 | 主存（原生 L1） |
| 本地工作段 Episode | `app/src/lib/memory/episodes.ts` 纯规则派生，不落盘 | 内存派生 |
| AI 工作段 AiWorkSegment | AI 在本地段上修正后的段，含命名/主线/关系 | `DayMemory.aiMerge`（正式落盘） |
| 关联 AiRelation | 段与段之间的关系：`same-line` / `continued` / `parallel` / `interrupted` | `DayMemory.aiMerge` |
| 融合 fuse | 把 ≥2 段物理合并成 1 段（新块生成、原块双时态） | 块级（走 mergeBlocks 语义） |

**分工**：本地段是「起点」不是「答案」；AI 只做增量修正（融合 / 拆分 / 关联 / 改名），保留本地段的全部连续块，避免模型把整天的段推倒重排（既贵又不稳）。允许 AI 主动推翻本地段，但每天 ≤3 处且必须给 `rationale`。

### 3.2 判定树（自上而下，命中即停）

```
对一个候选组（同日、按时间排序的块序列）：
1) 块数 < 2                    → 不动（无可整理）
2) 能否证明是「同一件事」？      → 否 → 走 5)
3) 同日？                      → 否 → relate(continued | same-line)，段独立
4) 满足融合五条件？             → 是 → fuse 候选（Stage B 复核 → 默认不勾选待确认）
                               → 否 → relate(same-line | continued | interrupted)，段独立
5) 时间交叠 / 交替 / 互相打断？  → 是 → relate(parallel)，两条线各自成段
                               → 否 → 无证据不产出（宁可漏，不可错）
```

### 3.3 融合五条件（全部满足才允许 fuse）**【已定】**

1. **同一天**（`dateKey` 相同）；
2. **空隙 ≤20 分钟**（对齐 `EPISODE_GAP_MS = 20*60_000`，见 `app/src/lib/memory/episodes.ts`）；
3. **空隙内没有任何其他当天有效块**（被别的块隔开 = 用户用行动否决了「这是连续的一件事」）；
4. **AI 判定同一件事**（D4/D8 证据，含 `outputs` 同族或 `keyActions` 承接）；
5. **没有并行推进的证据**（D5/D6 无交叠、无互指 `interruptedBy`、无「两条线来回切」的交替模式）。

任一不满足 → **降级为关联**。Stage B 校验器对每个 fuse 候选逐条复核这五条，复核不过 → 降级（见 4.5）。

### 3.4 关联类型与判定

| 类型 | 含义 | 判定依据 | 呈现 |
|---|---|---|---|
| `same-line` | 同一件事的不同时间段（含跨天），中间被别的事/休息隔开 | 目标/产出/命名一致，但空隙 >20min 或空隙内有块或跨天 | 「↳ 同一主线 · 前段 08:10–08:40」 |
| `continued` | 明确接续：前段产出成为后段输入；或后段开头有「接着刚才…」类动作 | `outputs` 链、`keyActions` 承接、`continued:true` | 「→ 接 08:10–08:40（中断 47 分钟）」 |
| `parallel` | 两条线交替推进 / 时间交叠 / 互相打断 | 交替次数 ≥2、块序列 app/分类跳变、`interruptedBy` 互指 | 「⇄ 与 09:40–10:02 交替推进（切换 5 次）」 |
| `interrupted` | 主动被打断、之后回到原任务 | 块内 `interruptedBy`、跨越中断的 `topic` 复现 | 「⏸ 被 11:20–11:35 打断」 |

关联默认**不进入块的双时态**，只挂在 `DayMemory.aiMerge.relations`，可一键删除（删除即埋点，用于迭代）。

### 3.5 并行任务（用户明确要求的能力）

识别三种模式：

1. **交替式**：A1 → B1 → A2 → B2（时间不交叠，但同一时间窗内两条线来回切）；
2. **交叠式**：A 段的块与 B 段的块在时间上互相包含 / 交叉；
3. **打断式**：B 块直接落在 A 的双时态空隙里，且 `interruptedBy` 指向 A。

处理：
- **两条线各自成段，绝不融合**；
- 产出一个 `parallel` 关联，携带 `switches` 次数与 `evidence`（引用块 id / 标题片段）；
- 在 `focusChains` 里标 `kind:'side'`，主力线标 `kind:'main'`；
- 呈现上用段头徽标 + 文字，**不做泳道 / 不折叠**（用户已选：避免布局复杂度与信息隐藏）。

### 3.6 被间隔开的时间块：「只关联、一并分析」

- **关联**：段独立、块独立，不生成新块、不移动块；
- **一并分析**：两条以上被间隔的段在 `focusChains` 里归到同一条主线，段头显示「同一主线 · 前段 …」，供用户整体理解；报告/统计的「重复投入」「上下文重建」指标把它们视为同一主线，但**不合并时长**（时长仍按实际块累计，避免虚增）。
- 若间隔期间用户在做**别的事**（间隙内有块）→ 只能 `same-line` 或 `parallel`，永远不 fuse（条件 3）。

### 3.7 频繁界面切换

| 情形 | 判定 | 处理 |
|---|---|---|
| 同一件事内部反复切界面（查资料→写代码→看文档） | 目标/产出一致，`topic` 复现 | 视为同一件事的推进，可 fuse（空隙条件仍要满足） |
| 两个任务之间来回切 | 两条线各自产出、命名不同 | `parallel`，禁止 fuse |
| 切换次数高但无产出、无标题 | 证据不足 | 不产出，`warnings` 记 `low-evidence-switchy` |

### 3.8 段命名与 topic 收敛

- 段 `title` ≤20 字、`topic` ≤16 字（对齐 `BLOCK_TITLE_MAX` / `EPISODE_TOPIC_MAX` 口径）。
- **命名词典命中即强制复用**：词典里有「项目线：记忆时光轴 / 别名：时间线、记忆版」，段名就写「记忆时光轴」，不换词。
- 用户改过的段名 / topic → **立即写入词典**（别名追加），下次同一天或次日分析直接注入提示词（第 7 节）。
- 词典未命中时，允许 AI 归纳新词，但**同一批输出内必须一致**，且不得使用「工作」「任务 1」这类空词（提示词硬约束）。

### 3.9 与本地派生层的分工

| 职责 | 本地 `episodes.ts` | AI |
|---|---|---|
| 20 分钟空隙分组、同主题合并、桥接、链式接续 | 已实现，零成本、确定性 | 作为起点，不做重复劳动 |
| 判断「是不是同一件事」 | 只做文本相似度（0.34 阈值），弱 | 主力 |
| 并行 / 打断 / 跨天 | 仅 `linkContinuations` 跨天接续 | 主力 |
| 命名收敛 | 无 | 词典 + 画像 |
| 推翻明显错误的本地段 | — | 每天 ≤3 处，须给理由 |

---

## 4. 提示词框架

### 4.1 调用形态

- **Stage A（每天 1 次）**：全量分段 + 关联 + 主线 → 输出 `ops` 与 `focusChains`。
- **Stage B（每个融合候选 1 次，仅当候选 ≥1）**：只喂候选段的块明细与空隙上下文，只回答「能否融合 + 理由 + 风险」，输出 `{allow, reasons, risk}`；`allow=false` → 该候选降级为关联。
- 两阶段共用 `AIProvider.chat`（`app/src/ai/provider.ts`），**不走 mockEngine**（memory 链路既有约束：未配置 AI 时按钮禁用）。
- 超时 45s、失败重试 1 次（对齐 `MEMORY_AI_TIMEOUT_MS` / `MEMORY_AI_ATTEMPTS`，`app/src/lib/memory/ai.ts:42`）。

### 4.2 输入字段（给模型的全部信息）

```ts
interface AiMergeInput {
  dateKey: string                 // 当天
  weekday: string                 // 周几（帮助理解作息，不参与判定）
  stats: { blockCount: number; totalMinutes: number; segmentCount: number; spanMinutes: number }
  profile: {
    threads: Array<{ id: string; name: string; aliases: string[]; status: string; lastActive: string }>  // ≤12 条，按活跃度
    rhythm: { workStart: string; workEnd: string; focusMinutes: number }                                 // 摘要
    facts: string[]               // ≤8 条，profile.facts 的 text
  }
  lexicon: Array<{ topic: string; canonicalTitle: string; aliases: string[] }>                            // 命名词典（≤40 条）
  cases: Array<{ type: 'same-task' | 'parallel' | 'continued'; a: string; b: string; note: string }>     // 判例（≤10 条）
  neighborhood: {
    prevDay: Array<{ dateKey: string; segments: Array<{ topic: string; title: string; startAt: string; endAt: string }> }>  // 全量
    nextDay: 同上                                                                                          // 全量
    recalled: Array<{ dateKey: string; similarity: number; segments: 同上 }>                              // 定向回溯 ≤6 段 / ≤30 天
  }
  day: {
    rawSegments: Array<{            // = deriveEpisodes(day)，本地派生，含 id
      id: string                    // ep_YYYYMMDDTHHmm
      title: string; topic: string; startAt: string; endAt: string
      minutes: number; spanMinutes: number; category: string
      blockIds: string[]
      confidence: number
    }>
    blocks: Array<{                 // 当天全部有效块（唯一事实来源）
      id: string; startAt: string; endAt: string; minutes: number
      title: string; summary: string; category: string; tags: string[]; keyActions: string[]
      outputs: Array<{ kind: string; title: string }>
      topic?: string; continued?: boolean; interruptedBy?: string[]
      confidence: number
    }>
  }
}
```

### 4.3 Stage A · System Prompt（可直接使用）

```text
你是「个人数字记忆」的时间线整理引擎。你的产出会直接改变用户看到的工作段划分，
因此准确率优先于覆盖：宁可少动，不可错融。

【输入说明】
- profile：用户画像（项目线、节奏、已知事实），用于命名收敛与「是否同一件事」判断。
- lexicon：命名词典。用户已认可的叫法，命中即复用，禁止换词。
- cases：判例，历史确认过的「同一件事 / 并行线 / 接续」样例，只作参考，不得硬套。
- neighborhood：前后时间线（工作段标题与主题摘要），用于判断接续与重复投入。
- day.blocks：当天全部有效事件块，是唯一事实来源。
- day.rawSegments：本地规则已派生的工作段，是你的分析起点，不保证正确。

【任务】
在 rawSegments 基础上做「增量修正」，把事件块组织成工作段，并识别工作段之间的关系。
输出一组可执行操作 ops + 主线观察 focusChains。不要输出任何解释性文字，只输出 JSON。

【硬约束】
C1 不得创造事件块、不得改写块内容；块只能通过 id 引用。
C2 每个块必须且只能属于一个工作段；不得遗漏、不得重复。rawSegments 里没覆盖的块，
   若你认为它单独成段，用 split 或保留原状；不得丢弃。
C3 fuse（物理融合）必须同时满足五条件，缺一即禁止：
   ① 同一天；② 两段之间空隙 ≤20 分钟；③ 空隙内没有任何其他当天事件块；
   ④ 你确信是同一件事（目标一致且证据链连续）；⑤ 没有并行推进的证据。
   任一不满足 → 改用 relate，不得 fuse。
C4 「同一件事但被间隔开 / 跨天」→ relate(same-line 或 continued)，两段保持独立，
   并在 focusChains 中归为同一条主线，让读者能一并理解。绝不 fuse。
C5 并行任务（两条线交替或交叠推进、互相打断）→ 分别成段 + relate(parallel)，
   给出 switches 次数与 evidence（引用块 id 或标题片段）。绝不把并行线 fuse 成一段。
C6 lexicon 命中时，段 title/topic 必须复用词典写法。
C7 你可以推翻 rawSegments 的明显错误（例：把不同项目硬捏成一段），每天最多 3 处，
   每个推翻必须给 rationale；超出 3 处请只保留最重要的 3 处。
C8 证据不足（块数少、summary 短、无产出线索）时选择「少动」：不出 op，
   在 analysis.warnings 里说明原因。禁止猜测性融合。
C9 段命名：title ≤20 字、topic ≤16 字，用名词短语；禁止「工作」「任务1」「其他」这类空词。
C10 输出必须是合法 JSON，符合给定 Schema；不要 markdown 代码块，不要前后缀说明。

【判定口径】
- 「同一件事」= 目标一致（推进同一个项目/同一份产出）+ 证据链连续（前后块内容互相引用或推进）。
  仅 category/tags 相同不构成同一件事。
- 「工作段」= 一次相对完整、可命名的工作单元，通常 20 分钟–3 小时；不要为凑数把半天捏成一段，
  也不要把一次连续专注切成碎段。
```

### 4.4 Stage A · User Prompt 模板（变量替换）

```text
【日期】{dateKey}（{weekday}）· 当天 {blockCount} 块 · 总时长 {totalMinutes} 分钟 · 本地段 {segmentCount} 个

## 用户画像
{profileDigest}

## 命名词典（命中即复用）
{lexiconLines}

## 判例（仅参考）
{casesLines}

## 前后时间线
前一天：
{prevDayLines}
后一天：
{nextDayLines}
定向回溯：
{recalledLines}

## 本地工作段（起点）
{rawSegmentLines}

## 当天事件块（唯一事实来源）
{blockLines}
```

行格式约定（示例）：

```text
- s1 ep_20261028T0905 | 09:05–09:47 (42min/跨度 42) [coding] 记忆时光轴·时间线合并 | blocks: e_a,e_b,e_c
- B1 e_a 09:05–09:20 (15min) [coding] 实现合并按钮 | 摘要: 给时间线加了合并模式… | tags: 合并,UI | actions: 写 runMerge; 改 TimelineView | outputs: code:TimelineView.tsx | topic: 记忆时光轴 | continued: 是
```

### 4.5 Stage B · 融合校验 Prompt

**System**

```text
你是融合校验器。判断给定的两段（或多段）是否满足「物理融合」五条件。只输出 JSON。
五条件：① 同一天；② 段间空隙 ≤20 分钟；③ 空隙内没有任何其他事件块；④ 同一件事
（目标一致 + 证据链连续，仅同类不算）；⑤ 无并行推进证据（交替/交叠/互相打断）。
倾向：任何一条存疑 → allow=false（宁缺勿错）。
```

**User 模板**

```text
候选融合组：{segmentIds}
段明细：
{segmentBlocks}
段间空隙明细（含空隙内块，若为空写「空」）：{gaps}
已知并行证据：{parallelEvidence}

输出：{"allow": true|false, "reasons": ["..."], "risk": "low|medium|high", "violated": ["条件编号"]}
```

### 4.6 Stage A 输出（JSON Schema，节选）

```json
{
  "type": "object",
  "required": ["version", "dateKey", "analysis", "ops", "focusChains"],
  "properties": {
    "version": { "const": "aimerge-v1" },
    "dateKey": { "type": "string" },
    "analysis": {
      "type": "object",
      "required": ["overview", "warnings"],
      "properties": {
        "overview": { "type": "string" },
        "narrative": { "type": "string" },
        "profileReliability": { "enum": ["good", "weak", "missing"] },
        "warnings": { "type": "array", "items": { "type": "string" } }
      }
    },
    "ops": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["id", "op", "reason", "confidence"],
        "properties": {
          "id": { "type": "string" },
          "op": { "enum": ["fuse", "split", "relate", "rename"] },
          "segments": { "type": "array", "items": { "type": "string" } },
          "from": { "type": "string" },
          "blockIds": { "type": "array", "items": { "type": "string" } },
          "newSegmentId": { "type": "string" },
          "a": { "$ref": "#/definitions/segRef" },
          "b": { "$ref": "#/definitions/segRef" },
          "relation": { "enum": ["same-line", "continued", "parallel", "interrupted"] },
          "switches": { "type": "integer" },
          "title": { "type": "string" },
          "topic": { "type": "string" },
          "reason": { "type": "string" },
          "confidence": { "type": "number" },
          "conditions": {
            "type": "object",
            "properties": {
              "sameDay": { "type": "boolean" },
              "gapMinutes": { "type": "number" },
              "noBlocksInGap": { "type": "boolean" },
              "sameTask": { "type": "boolean" },
              "noParallel": { "type": "boolean" }
            }
          }
        }
      }
    },
    "focusChains": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["id", "title", "blockIds", "kind"],
        "properties": {
          "id": { "type": "string" },
          "title": { "type": "string" },
          "topic": { "type": "string" },
          "blockIds": { "type": "array", "items": { "type": "string" } },
          "kind": { "enum": ["main", "side"] },
          "summary": { "type": "string" }
        }
      }
    }
  },
  "definitions": {
    "segRef": {
      "type": "object",
      "required": ["segmentId"],
      "properties": {
        "segmentId": { "type": "string" },
        "dateKey": { "type": "string" },
        "blockId": { "type": "string" }
      }
    }
  }
}
```

> 网关兼容性：若 provider 不支持 `oneOf/$ref`，退化为「单 op 对象 + `op` 字段枚举 + 可选字段全放开」（见 `app/src/ai/memoryPrompts.ts` 现有 `FrameJsonSchema` 的简化风格）。**【推荐】优先用上面的 `$ref` 版本，校验器做二次归一化。**

### 4.7 版本与参数

| 项 | 值 | 来源 |
|---|---|---|
| `AIMERGE_PROMPT_VERSION` | `'aimerge-v1'` | 【推荐】 |
| Stage A temperature | `0.2` | 【推荐】 |
| Stage B temperature | `0.0` | 【推荐】 |
| Stage A maxTokens | `4000` | 【推荐】 |
| Stage B maxTokens | `1200` | 【推荐】 |
| 单天最大 AI 调用 | `2`（A + B） | 【推荐】 |
| 词典注入上限 | `40` 条 | 【推荐】 |
| 判例注入上限 | `10` 条 | 【推荐】 |
| 定向回溯上限 | `6` 段 / `30` 天 | 【已定】 |
| 目标模型 | 沿用 `ai.model`，可加 `aiMergeModel`（空=沿用） | （待补充：是否新增独立模型设置项） |

---

## 5. 输出结果结构

### 5.1 模型必须返回（Stage A）

```ts
interface AiMergeOutput {
  version: 'aimerge-v1'
  dateKey: string
  analysis: {
    overview: string            // ≤80 字，当天的整体工作叙事
    narrative?: string          // 可选：2–4 句展开（主线如何推进、如何被中断）
    profileReliability: 'good' | 'weak' | 'missing'
    warnings: string[]          // 证据不足 / 降级 / 被裁剪
  }
  ops: AiMergeOp[]              // 见 5.2（有序执行）
  focusChains: FocusChain[]     // 全局洞察，只读，不改变段结构
}
```

### 5.2 操作（ops，有序执行；逐条可采纳）

```ts
type SegRef =
  | { segmentId: string; dateKey?: string }   // 本地段 ep_xxx，或本批次新段 w1...
  | { blockId: string }                       // 以块定位（跨天关联用）

interface AiMergeOpBase {
  id: string          // 批次内唯一，如 op1
  reason: string      // 人话依据（引用块 id / 标题片段）
  confidence: number  // 0–1
}

type AiMergeOp =
  | (AiMergeOpBase & {                 // 物理融合：把 ≥2 段并成 1 段
      op: 'fuse'
      segments: string[]
      newSegmentId: string
      title: string
      topic: string
      conditions: { sameDay: boolean; gapMinutes: number; noBlocksInGap: boolean; sameTask: boolean; noParallel: boolean }
    })
  | (AiMergeOpBase & {                 // 拆段：从段中取出若干块成新段
      op: 'split'
      from: string
      blockIds: string[]
      newSegmentId: string
      title: string
      topic: string
    })
  | (AiMergeOpBase & {                 // 关联：不改块、不改段归属
      op: 'relate'
      a: SegRef
      b: SegRef
      relation: 'same-line' | 'continued' | 'parallel' | 'interrupted'
      switches?: number
      evidence?: string[]
    })
  | (AiMergeOpBase & {                 // 改名 / 收敛主题（词典命中时通常不需要）
      op: 'rename'
      segment: string
      title?: string
      topic?: string
    })

interface FocusChain {
  id: string
  title: string
  topic?: string
  blockIds: string[]        // 块级引用，稳定
  kind: 'main' | 'side'
  summary?: string          // 「上午推进主任务，午后被打断后回到主线」
}
```

### 5.3 落盘结构（新结构，挂在 `DayMemory` 上，零原生改动）

```ts
// app/src/types/memory.ts
export interface AiWorkSegment {
  id: string                     // w_<dateKey>_<4位hash(成员块id串)>
  title: string                  // ≤20
  topic: string                  // ≤16
  blockIds: string[]
  startAt: string
  endAt: string
  minutes: number                // 成员块时长和（不虚增）
  spanMinutes: number            // 首尾跨度（含空隙）
  category: WorkCategory
  relations: AiRelationRef[]     // 本段挂的关系（双向都存一份，便于渲染）
  confidence: number
  basis: string[]                // 依据（引用块 id / 标题片段），可审计
  opIds: string[]                // 由哪些 op 产出（撤销/埋点用）
}

export interface AiRelation {
  id: string
  a: { segmentId: string; dateKey: string }
  b: { segmentId: string; dateKey: string }
  type: 'same-line' | 'continued' | 'parallel' | 'interrupted'
  switches?: number
  reason: string
  confidence: number
  createdAt: string
}

export interface AiMergeDayResult {
  dateKey: string
  promptVer: string
  model: string
  analyzedAt: string
  batchId: string
  scope: { blockIds: string[]; blockHashes: Record<string, string>; range: 'day' }
  segments: AiWorkSegment[]
  relations: AiRelation[]
  focusChains: FocusChain[]
  analysis: { overview: string; narrative?: string; warnings: string[] }
  confidence: number
  status: 'fresh' | 'stale'
  staleReason?: 'blocks-changed' | 'manual-edit' | 'day-reset'
  /** 已采纳的 op（追溯 + 埋点） */
  acceptedOps: AiMergeOp[]
  /** 被丢弃的 op（埋点，用于自学习；不参与渲染） */
  rejectedOps?: Array<{ op: AiMergeOp; rejectedAt: string }>
}

// DayMemory 扩展（不改变 DayMemory 既有语义：aiMerge 不参与检索/画像，仅 UI 与报告使用）
export interface DayMemory {
  // ...既有字段不变
  aiMerge?: AiMergeDayResult
}
```

### 5.4 预览呈现的来源（信 AI、但以确定性重算为准）

- 预览页展示的段 = `applyOps(rawSegments, acceptedOps)` 的**本地重算结果**（确定性、可逐条勾选即时刷新）；
- AI 返回的 `focusChains` 只读展示，不参与重算；
- 落盘时同样以重算结果写入 `aiMerge.segments`，保证「用户看到的 = 落盘的」；
- 一致性校验：重算后若出现块丢失/重复（C2 违反），整批作废并提示重试，**不写库**。

### 5.5 应用流程（Apply）

```
分析 → 校验（schema + 块覆盖 + 五条件自检）→ applyOps 预演 → 预览页
  → 用户逐条勾选（融合默认不勾 / 关联默认勾 / 拆分与改名默认勾，可在设置关）→ 应用
  → ① fuse 项：按 mergeBlocks 语义生成新块、原块 invalidAt（快照进 undo）
    ② relate/rename/split 项：只更新 DayMemory.aiMerge
  → 写 DayMemory（putDay）+ 写受影响的天（putEventBlocks）→ 记录 batch（undo 快照）
```

---

## 6. 边界与异常处理

| # | 情形 | 行为 | 用户可见 |
|---|---|---|---|
| E1 | AI 未配置 / 不可用（`isMemoryAIUsable()=false`） | 按钮禁用 | tooltip「需先在设置中配置 AI」 |
| E2 | 当天有效块 <2 | 按钮禁用 | 「至少需要 2 个事件块」 |
| E3 | 当天 <3 块且总时长 <30 分钟 | 仍可分析，但禁止 fuse 候选，只允许关联 | 预览横幅「记录过少，本次只做关联」 |
| E4 | 本地派生段为空（episodes 异常/全部失效） | 退化为「全量分段模式」：rawSegments=[]，AI 直接对块分段 | 无感 |
| E5 | 分片失败（相邻某天数据拉不到） | 跳过该天，继续当天分析 | 预览横幅「前后时间线部分缺失，接续判断可能偏弱」 |
| E6 | JSON 解析失败 / Schema 校验失败 | 重试 1 次（temperature=0.2）；仍失败 | 保留旧结果 + toast「AI 返回异常，已保留原划分」 |
| E7 | 超时（>45s） | 中断 | toast「分析超时，请重试」；不写库 |
| E8 | 预算耗尽（`aiMergeCallsPerDay`） | 阻止调用 | 「今日智能整理次数已用完（{used}/{cap}）」；定稿前自动整理跳过并标注 |
| E9 | 已有 fresh 结果且块未变更 | 直接复用，不重复调用 | 「已整理过，是否重新分析？」（按钮变「重新分析」） |
| E10 | 预览期间块被修改（外部/另一标签页） | 应用前比对 `scope.blockHashes` | 「数据已变更，请重新整理」；不写库 |
| E11 | 用户全部丢弃 | 只记录 `rejectedOps` 与埋点，不改变现状 | 「已丢弃全部建议」 |
| E12 | 跨天关联指向已失效块 | 过滤掉该关联 | 无感（warnings 记 `stale-ref`） |
| E13 | 当天块跨零点（罕见的 23:50–00:10） | 按 `dateKey` 归属，跨天一律关联 | 段头提示「跨天」 |
| E14 | 应用后块集合变化（新块落库） | 该天结果置 `stale`（`blocks-changed`） | 时间线黄标「AI 整理已过期，可重新整理」 |
| E15 | 用户手工合并/拆分/否决 | 同上，置 `stale` | 同上 |
| E16 | 画像缺失（新用户） | 只用块 + 词典分析 | `analysis.warnings` 带 `low-profile`，预览底部灰字「画像不足，命名可能不稳」 |
| E17 | 敏感内容 | 沿用采集侧敏感跳过策略；AI 输入只含块文本，不发 L0 帧 | 设置项文案说明 |
| E18 | 存储回退（原生丢未知字段） | 降级到 `localStorage` 缓存层（`sg-memory-aimerge`，可重建） | 设置里标「AI 整理结果未持久化（降级模式）」 |

---

## 7. 可迭代性（如何越用越准）

### 7.1 飞轮（第一版 = B 层：埋点 + 结构沉淀）

```
用户每次采纳/丢弃/改名/删关联
  ├─ 埋点（全部记录，暂不参与推理）
  ├─ 命名词典 ← 用户改过的段名 / topic（别名表，命中即复用）
  └─ 判例表   ← 用户确认过的「这两段是同一件事」「这两段是并行线」
        ↓ 下次分析注入提示词（lexicon / cases）
     → 命名不漂移、并行识别不重复犯错 → 采纳率上升 → 更多高置信判例
```

**为什么先做 B 而不是 C（反例 few-shot 回灌）**：反例回灌会让同一输入在两次点击间产生不同结果，与「重复分析结果稳定」冲突；且 prompt 膨胀、把差评样本反复放大。第一版只记录丢弃原因，**不自动回灌**。

### 7.2 三层沉淀

| 层 | 内容 | 存储 | 生命周期 |
|---|---|---|---|
| 埋点 | acceptedOps / rejectedOps / 用户改名 / 删除的关联 / 撤销整批 | `DayMemory.aiMerge`（随天） | 长期（可导出） |
| 词典 | `{topic, canonicalTitle, aliases[], hits, updatedAt}` | `MemoryProfile.aiMergeKnowledge.lexicon`（仿 `threadOverrides` 先例，重算画像时显式保留） | 长期 |
| 判例 | `{type, a, b, note, hits}` 上限 200 条，LRU | 同上 `.cases` | 长期 |

> `MemoryProfile` 走既有 `memoryProfilePut`（`app/src/lib/shellMemory.ts:491`）→ **零原生改动**。风险：原生侧若按强类型重建 JSON 会丢未知字段 → 开工第一步用一天数据做一次读写往返实测；失败则降级 `localStorage`（`sg-memory-aimerge-kb`，可重建）。

### 7.3 评测集（后续必做，非可选）

- **做法**：每周从真实数据里抽 2–3 天做人工金标（工作段划分 + 并行对 + 融合可行对），形成 `aimerge-eval` 固定集；
- **改 prompt / 换模型前后必跑回归**，指标：

| 指标 | 定义 | 目标（首版） |
|---|---|---|
| 融合采纳率 | 采纳的 fuse op / 全部 fuse op | ≥70% |
| 误融率 | 撤销或删除的 fuse / 已应用 fuse | ≤10% |
| 关联有用率 | 未删除的 relate / 应用 relate | ≥85% |
| 并行识别率 | 金标并行对中被识别 | ≥80% |
| 稳定性 | 同一天重复分析，ops 集合一致率 | ≥85% |
| 命名收敛率 | 复用词典命名的段占比 | 逐月上升 |

- **灰度**：新 `promptVer` 先在「预览页对照」里只展示差异（不落盘），连续 3 天指标不劣化再转正；`promptVer` 随每次分析写入 `aiMerge.promptVer`，可回溯。

### 7.4 回滚

- 每个 `batch` 保留 `undo`（原块快照 + 新建块 id），支持整批撤销；
- `promptVer` 升级失败 → 回退常量 + 重新分析一天即可（旧结果保留 `stale` 不删除）。

---

## 附录 A · 落点清单（实现时按此顺序）

| # | 文件 | 改动 |
|---|---|---|
| 1 | `app/src/types/memory.ts` | 新增 `AiMergeDayResult` / `AiWorkSegment` / `AiRelation` / `AiMergeOp` / `FocusChain`；`DayMemory.aiMerge?`；`MemoryProfile.aiMergeKnowledge?`；`MemorySettings.aiMergeAuto`、`aiMergeCallsPerDay`、`aiMergeTokensPerDay` |
| 2 | `app/src/ai/memoryPrompts.ts` | `AIMERGE_PROMPT_VERSION='aimerge-v1'`；`buildAiMergePrompt()`、`buildAiMergeUserPrompt(input)`、`buildAiMergeSchema()`、`buildFuseVerifyPrompt()`、`buildFuseVerifyUserPrompt()` |
| 3 | `app/src/lib/memory/ai.ts` | `requestAiMerge(ai, input)`、`requestFuseVerify(ai, candidate)`（复用 `MEMORY_AI_TIMEOUT_MS`/重试/`truncateText`） |
| 4 | `app/src/lib/memory/aiMerge.ts`（新） | `buildAiMergeInput(day)`、`validateOutput()`、`applyOps(rawSegments, ops)`、`materialize()`、`markStaleIfNeeded(day)`、`effectiveSegments(day)`（AI fresh 优先，否则 deriveEpisodes）、词典/判例读写 |
| 5 | `app/src/store/useMemoryStore.ts` | `analyzeAiMerge(day)`、`applyAiMerge(acceptedOpIds)`、`undoAiMergeBatch(batchId)`、`rejectAiMergeOp(opId)`；`pendingAiMerge` 状态 |
| 6 | `app/src/pages/memory/AiMergePreview.tsx`（新） | 整页预览：段列表（可折叠块明细）、逐条勾选、并行/间隔/主线区、应用/丢弃/重分析 |
| 7 | `app/src/pages/memory/TimelineView.tsx` | 工具条「合并」旁新增「智能合并」按钮（`:680` 区域）；段头徽标（`⇄`/`→`/`↳`/`⏸`）；`stale` 黄标；融合浮条沿用（`:823-840`） |
| 8 | `app/src/pages/settings/CaptureSection.tsx` | 设置项：`aiMergeAuto`（定稿前自动整理，默认开）、每日次数上限显示 |
| 9 | `app/src/lib/memory/dayReport.ts` | 定稿日报的工作段小节优先用 `aiMerge.segments`（fresh） |
| 10 | `app/src/lib/memory/episodes.ts` | 不改算法；仅被 `effectiveSegments` 调用（导出已有） |
| 11 | 原生 `harmony/entry/src/main/ets/memory/MemoryEngine.ets:2938` | **预期零改动**；仅当 E18 往返实测失败才动 `putMemoryL2` 序列化 |
| 12 | `scripts/sync-webapp.sh` | Web 改完必须跑一次，同步到鸿蒙壳 |

## 附录 B · 交互流程

```
[时间线工具条] 合并 | 智能合并(Sparkles)
   ↓ 点击
确认区（非模态，行内）：当天 14 块 · 预计 1 次 AI 调用 → [开始分析]  [取消]
   ↓
进度：分析中（Stage A）→ 需要时（Stage B 校验 2 处融合候选）
   ↓
AiMergePreview 整页
 ├ 顶部：AI 概述（overview）+ 一屏结论（工作段 X 个 / 融合 Y / 关联 Z / 并行 N 组）
 ├ 工作段卡（按时间）：名称 + topic + 时长 + 成员块（可展开）+ 徽标关系 + 置信度 + 依据
 ├ 变更清单：融合/拆分/改名/关联，每条可勾选（默认：关联✓、拆分✓、改名✓、融合✗）
 └ 底部：[应用 N 项] [全部丢弃] [重新分析]
   ↓ 应用
时间线刷新（段划分以 AI 为准）→ toast「已应用 5 项 · 撤销」
   ↓ 撤销
整批回滚（块快照恢复 + aiMerge 移除该 batch）
```

## 附录 C · 参数总表

| 参数 | 值 | 来源 |
|---|---|---|
| 融合空隙上限 | 20 分钟（= `EPISODE_GAP_MS`） | 【已定】 |
| 融合候选默认勾选 | 否（逐条确认） | 【已定】 |
| 关联项默认勾选 | 是 | 【已定】 |
| 应用后整批撤销 | 必须实现 | 【已定】 |
| 历史纵深 | 前后各 1 天全量 | 【已定】 |
| 定向回溯 | ≤6 段 / ≤30 天 | 【已定】 |
| 推翻本地段 | ≤3 处/天，须给理由 | 【已定】 |
| 分析范围 | 当前筛选下全部块，按天切片 | 【已定】 |
| 跨天 | 只关联、不融合 | 【已定】 |
| 触发 | 手动 + 定稿日报前自动（`aiMergeAuto` 默认开） | 【已定】 |
| 结果呈现 | 整页预览、逐条采纳 | 【已定】 |
| 自学习 | B 层（埋点 + 词典 + 判例）；评测集后置必做 | 【已定】 |
| 每日调用上限 | `aiMergeCallsPerDay = 12`（≈6 个天次） | 【推荐】 |
| 每日 token 上限 | `aiMergeTokensPerDay = 150_000` | 【推荐】 |
| 关联采纳阈值 | `confidence ≥ 0.6` | 【推荐】 |
| 低产降级阈值 | <3 块 且 <30 分钟 | 【推荐】 |
| 超时 / 重试 | 45s / 1 次 | 【推荐】 |
| `stale` 触发 | 块的 hash 集合变化、手工合并/拆分/否决 | 【推荐】 |
| 段的 id | `w_<dateKey 紧凑>_<shortHash(排序块id串)>`（稳定） | 【推荐】 |

## 附录 D · 验收清单

- [ ] 并行任务：同一天两条线交替推进 → 分别成段 + `parallel` 关联，**无 fuse**；
- [ ] 「关联但不融合」：被间隔块（空隙 >20min 或空隙内有块）→ 段独立、同主线、徽标可见；
- [ ] 跨天同一件事 → `same-line`/`continued`，不新建块；
- [ ] 融合仅在五条件全满足时出现，且默认不勾选、需用户确认；
- [ ] 提示词与 Schema 可直接复制使用；模型输出非法时降级不写库；
- [ ] 应用后可整批撤销，块内容逐字段还原；
- [ ] 词典命中时命名稳定（同一件事跨天同一叫法）；
- [ ] 预算/超时/未配置 AI 三种失败路径均有明确提示；
- [ ] `npm run build` 通过 + `bash scripts/sync-webapp.sh` 同步完成。

## 附录 E · 待补充清单

1. （待补充：`aiMergeModel` 是否独立于 `ai.model`，默认是否沿用）；
2. （待补充：词典 40 条 / 判例 200 条的裁剪策略——按 `hits` + 时间衰减还是纯 LRU）；
3. （待补充：原生 `putMemoryL2` 是否会丢弃 `DayMemory` 未知扩展字段——开工首日实测）；
4. （待补充：`aiMerge` 的调用是否计入既有 `dailyCalls`/`dailyTokens`（当前两者是采集链路预算，Web 侧 AI 无统一记账点））；
5. （待补充：评测集规模与标注成本——每周 2–3 天，多久形成首版回归集）；
6. （待补充：`focusChains` 是否进入定稿日报正文，还是仅预览可见）。

---

## 附录 F 实现状态（2026-10-28 首批落地）

| 文件 | 状态 |
|---|---|
| `app/src/lib/memory/aiMerge.ts` | 新增：输入构建 / 输出收敛 / 融合五条件 / Stage B 校验 / 知识库 / 预算 |
| `app/src/pages/memory/AiMergePreview.tsx` | 新增：预览确认态（融合默认不勾、其余默认勾、可撤销） |
| `app/src/ai/memoryPrompts.ts` | 追加 `aimerge-v1` / `aimerge-verify-v1`：System Prompt、User 模板、JSON Schema |
| `app/src/lib/memory/ai.ts` | 追加 `requestAiMergeJson`（复用同一超时/重试/预算闸门） |
| `app/src/types/memory.ts` | 追加 `AiMergeDayResult` 等类型、`DayMemory.aiMerge`、`aiMerge*` 设置项、store 接口 |
| `app/src/store/useMemoryStore.ts` | 追加 `runAiMerge` / `applyAiMerge` / `rejectAiMergeOp` / `undoAiMerge`，跨天接续随 sync 搬运 |
| `app/src/pages/memory/TimelineView.tsx` | AI 工作段替代本地段呈现、关系徽标、每日「AI 整理」入口、定稿日报前自动整理 |
| `app/src/pages/settings/CaptureSection.tsx` | 追加「AI 智能整理」总开关 + 每日次数 |

验证：`tsc -b` 全绿；以 esbuild 打 node 包做端到端冒烟（桩 fetch）8 组用例通过——并行识别、跨天接续、Stage B 融合/否决、拆段/改名、撤销还原、知识沉淀、预算封顶；`scripts/sync-webapp.sh` 已同步 125 个文件到鸿蒙壳。

未验证：真机交互（无浏览器自动化依赖）、真实大模型输出质量与成本（需配置 key 实测）。

## 附录 F2 第二批（2026-10-28 晚，反馈驱动）

线上首跑暴露 4 个问题，按下面口径修掉，并把「定时自动整理」补成后台调度：

| 问题 | 根因 | 修法 |
|---|---|---|
| 218 块只整理了 27 块，弹窗却像整理完了 | 单批 48 块输出过长被供应商截断 → 后几批解析失败；失败只计数、不上报 | 单批降到 32 块；失败批次**自动拆半重试一次**；仍失败则记下「N 个记录没整理」并在警告里给一句人话；气泡改为按覆盖度说话 |
| 同一段被反复「拆出」同名段（7 条拆分全是「A 拆出 A」） | 每个 AI 片各发一条 split op | 同一基线段的多个片**聚合为一条** op，带 `summary` 展示（「拆成 2 段：A / B」或「按时间切成 2 段（任务名不变）」） |
| 警告里出现「本批仅含 26/218」「continuations 序号未提供」这类内部话术 | 提示词里的分批说明被模型抄进 warnings | 警告出口统一过滤内部话术（批次/序号/证据强弱等），只留用户能行动的信息 |
| 概览出现「。；」断句、末尾被硬截断 | 多批 overview 直接 join('；') 后 truncate | 去尾标点、去重后拼接，超长按 120 字截断加省略号 |
| 整理一次几十秒，用户要干等 | 只有手动按钮 + 定稿前一次 | 新增 `lib/memory/aiMergeScheduler.ts`：**60s tick 的后台定时整理**，只跑「今天」，新增 ≥6 块且距上次 ≥`aiMergeIntervalMin`（默认 60 分钟）才重跑；静默失败不打扰；融合仍不自动应用 |

后台调度边界（实现即规格）：只在 `settings.aiMergeAuto` 开、记忆已 hydrate、当前无整理任务时触发；启动 20s 后先跑一次；打开时间线时若结果过期（`aiMergeStale`）只显示黄色「块已变更」提示，不自动覆盖；设置页新增「自动整理间隔」30/60/120/180 分钟。
