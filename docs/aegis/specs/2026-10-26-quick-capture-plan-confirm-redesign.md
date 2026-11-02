# Spec：首页「快速记录 · 计划」交互与提示词重构（确认制 + 区间 + 子计划）

Date: `2026-10-26`
Status: `implemented`（2026-10-27 实现完成；验收记录见文末 §16）
Kind: `spec`（大改动：数据模型 + AI 契约 + 首页交互 + 计划卡/便签编辑器 + 设计令牌）

## 1. 背景与目标

现状（已核代码）：
- 快速记录的「计划」是四个模式里唯一**生成即落库**的：`QuickCapture.handleGenerate` 成功后就 `addNote({kind:'plan'})` + `addXP` + `recordActivity` + 切首页 `viewDate`，所以预览区主按钮只能是「查看计划」。
- 由此产生重复落库 bug：点「重新整理」或连续生成会**再写一份计划便签**（`planNoteIdRef` 被覆盖，旧便签留在库里）。
- 「过度扩充」是提示词制度化出来的：`buildPlanSystemPrompt` 要求「最多补充 1~2 条衍生项」「本周/本月把条目分布到不同日期」「note 填预估耗时」；`FISHNOTE_FEATURES_PROMPT` 诱导按场景塞功能任务；mock 还镜像了「补一条晚间复盘」「学习场景补一条词汇闪卡任务」。
- 计划条目只有 `planDate` 一个日期，无法表达「明后两天」「下周」这类区间。

目标（设计理念）：**首页输入是随意的，AI 负责理解与补齐字段，不替用户规划人生。**
- 生成 → 可编辑预览 → **点确认才落库**。
- 事项层严格 1:1；执行层可用子计划补步骤；日期区间按用户原话识别。
- 移除「今日/本周/本月」与「工作/学习/生活」；新增「简洁/详细」。
- 计划链路的 UI 去除 emoji、时段改 ins 风淡色、日期选择器自建（深浅色适配）。

## 2. Grilling 决策记录

| # | 议题 | 结论 |
| --- | --- | --- |
| Q1 | 详略分工 | 简洁 = 用户事项 1:1 改写（不拆、无步骤、无备注、无摘要、全中优）；详细 = 可有子步骤 + 备注 + 一句摘要。共同红线：**不新增事项、不新增日期** |
| Q2 | 详细档字段白名单 | 时段仅用户明说；耗时预估允许；**执行建议允许写进备注**；优先级按措辞；摘要 ≤40 字 |
| Q3 | 跨天区间 | 方案 A：`planDate`（起）+ 新增 `planDateEnd`（止）。区间内每天显示；逾期按止日判；最宽 14 天；超出落开始日 + 截止日写进 text |
| Q4 | 子计划 | `steps[]`；拆不拆/给不给步骤交给模型；步骤可补执行过程，**不补事实与判断**；AI ≤4 步、手工 ≤8 步；步骤无日期与时段 |
| Q5 | 生成后交互 | 预览 = **可编辑草稿**（全行内 + 渐进披露）；确认才落库；奖励移到确认时 |
| Q6 | 分批 | 全上（含日期选择器替换全站 8 处） |
| Q7 | 选项 | 删「今日/本周/本月」与「工作/学习/生活」，留 `简洁/详细` |
| Q8 | 视觉 | 计划链路零 emoji（`✦` 保留）；时段标签用 ins 淡色令牌；日期选择器自建 |

## 3. 数据模型变更（`app/src/types/index.ts`）

```ts
/** 子计划（步骤）：只服务父条目，无日期/时段/优先级 */
export interface PlanStep {
  id: string
  text: string
  done: boolean
}

export interface PlanItem {
  // …既有字段不变…
  planDate?: string       // 起（=归属日；旧语义不变）
  planDateEnd?: string    // 新增：止；缺省 = 单日
  steps?: PlanStep[]      // 新增：子计划；缺省 = 无步骤
}
```

删除：`PlanTimeRange`、`PlanScenario` 类型及其在 `StructureOptions`（`app/src/ai/provider.ts`）的 `planTimeRange` / `planScenario` 字段。

`useQuickCaptureStore`（`sg-quick-capture`）：
- 删 `planTimeRange` / `planScenario` 及其 setter（persist 残留键自动忽略，**不 bump `DATA_VERSION`**）
- 加 `planStyle: DailyStyle`（`'concise' | 'detailed'`，默认 concise）
- 加 `planDraft: { items: PlanItem[]; generatedAt: number; style: DailyStyle; edited: boolean } | null`

## 4. 提示词契约（`ai/openaiProvider.ts`，mock 同步）

删除：`FISHNOTE_FEATURES_PROMPT` 注入、`weekEndKeyOf` / `monthEndKeyOf` / 时间范围分支、场景分支、「最多补充 1~2 条衍生项」。
新增 `buildPlanSystemPrompt(today, todayKey, style)`：

```text
你是「FishNote」的计划整理助手。今天是 {today}（日期键 {todayKey}）。
任务：把用户随手写下的一段话整理成计划条目。你只负责理解与补齐字段，不替用户规划人生。

【铁律】
1. 事项数 = 用户原话里能独立完成的事情数，严格 1:1。不新增用户没提的事（包括「复盘」「整理」「准备」「总结」这类衍生项）。
2. 日期只能来自用户原话。text 里不保留「明天/后天/下周」等相对时间词——日期一律落到 planDate。
3. 不编造用户没说的事实（地点、公司、工具、人数、金额、建议、判断）。步骤里可以补执行过程，但不得补事实与判断。

【日期换算】今天 = {todayKey}；明天/后天/大后天按 +1/+2/+3；这周X/下周X 按周一为一周起点；
明后两天 → planDate=明天、planDateEnd=后天；下周/下一周 → 下周一到下周日；本周/这周 → 今天到本周日；
月底/本月 → 今天到本月最后一天；明确的「11月3日」「11月3日到5日」按字面；用户说的日期已过 → 一律归今天；
没有任何日期线索 → planDate=今天。
区间跨度不得超过 14 天；超过（本月/下月/今年）→ 只给 planDate=今天，把绝对截止日写进 text 末尾（如「（11月30日前）」）。
区间类要求（「这周内写完 X」「下周三前交 Y」）→ planDate=今天，绝对截止日写进 text 末尾括号。

【字段】id / text（保留用户说过的限定条件）/ planDate（必填）/ planDateEnd（仅区间）/
priority（high|medium|low）/ period（morning|afternoon|evening，仅用户明说才填）/ note（仅详细档）/
steps（仅详细档，2~4 条 {id,text,done:false}，不得引入其他事项与日期）

【详略】
- 简洁：只输出一级条目；不输出 steps、note 留空、不写摘要；priority 一律 medium
- 详细：可补 steps；note 可写「预估 X 分钟」或执行建议；开头一句 ≤40 字事实性摘要（不写「我帮你安排了」）

【禁止】按「工作/学习/生活」模板塞任务；把一条计划拆成多条；给用户没说的事安排日期。

输出：摘要（仅详细档）+ 一个 ```plan-json 代码块（JSON 数组）。
```

Few-shot（写进 prompt）：
```text
输入：明天看一下 boss 直聘上的 deepseek 职位信息，主要是了解职位情况以及一个完整的 ai 项目的分工情况
简洁输出：[{"id":"pi-1","text":"了解 Boss 直聘上 DeepSeek 职位情况与 AI 项目分工","planDate":"明天","priority":"medium"}]
详细输出：摘要「明天调研 DeepSeek 岗位与 AI 项目分工」+ 同一条目 + steps：
  ["浏览 DeepSeek 及相关岗位 JD","记录岗位职责/技能要求/薪资范围","梳理大模型项目的角色分工"]

输入：明后两天收拾房间，把书桌和衣柜整理一下
输出：[{"id":"pi-1","text":"收拾房间：整理书桌和衣柜","planDate":"明天","planDateEnd":"后天"}]

输入：下周准备面试，主要复习算法和项目经历
输出：[{"id":"pi-1","text":"准备面试：复习算法与项目经历","planDate":"下周一","planDateEnd":"下周日"}]
```

`refinePlanItem`（首页条目「AI 完善」）同步：保留 `planDateEnd`、`steps`，不得因完善而丢区间或步骤。

`mockEngine.buildPlanMock` 重写：按句子切条（1:1）、按文本线索算区间、详细档按动词给出 2~3 步；删除「补复盘」「补词汇闪卡」「spread 到本周/本月」等加戏。

## 5. 归一化与汇总（`app/src/lib/plan.ts`）

新增/修改：

```ts
export function planItemEnd(note: Note, item: PlanItem): string      // planDateEnd 合法时返回，否则 = planItemDate
export function planItemCoversDate(note: Note, item: PlanItem, date: string): boolean
export function planRangeLabel(start: string, end: string): string    // "10.27–10.28"、"10.27"（单日不显示）
export function normalizePlanItemDates(item: PlanItem, todayKey: string): PlanItem
```

- `collectPlanItemsOnDate`：改为 `planItemCoversDate` 判定；**已完成区间条目不在 start 之后的日期重复出现**（`item.done && date > start` → 跳过）。
- `collectOverduePlanItems`：`!done && planItemEnd < today`。
- `groupPlanItemsByDate`（生成预览用）：按 start 归组，区间不重复铺到每天。
- `planItemsToMarkdown`：区间追加 ` · 10.27–10.28`（仅跨天）；`steps` 输出两空格缩进嵌套清单。
- `rebuildPlanMarkdown`：同上（head 保留摘要）。
- `parsePlanOutput`：归一化 `steps`（无 id 补 id、text 空丢弃、上限 8）与日期（end < start 丢弃 end；区间 >14 天丢弃 end 并把截止日追加进 text；早于今天 clamp 到今天）。
- `PLAN_PRIORITY_LABEL` 去掉 `🔴🟡🟢`（→「高优/中优/低优」）。旧便签正文里的 emoji 不回溯；`lib/search.ts` 剥离正则**保留**以兼容旧数据。

## 6. 交互时序（`pages/home/QuickCapture.tsx` + 新增 `pages/home/PlanDraftEditor.tsx`）

1. 输入 → 目标选「计划」→ 选 `简洁/详细` → 「生成计划」（⌘/Ctrl+Enter 同）。
2. 生成中：预览区只显示轻量状态「AI 正在整理…」+ 计时，Esc 取消（沿用 abort）。
3. 解析 → 归一化 → **不落库**。0 条：显示「没识别出可添加的条目，试试写明哪天做什么」，不出确认。
4. 有结果：展开「待添加计划」草稿编辑器（见 §7）。草稿写入 `planDraft`（持久化，切页回来还在）。
5. 底部：[确认添加 N 条]（主）[重新整理][取消]。
   - 确认：`addNote({title:'计划 M月D日', kind:'plan', notebookId:'nb-plan', tags:['计划'], aiGenerated:true, planItems})`；`addXP(20)`、`addInspiration(20)`（延迟 + 飞行动效）、`recordActivity()`；`markRecordSaved`（生成时已 `addRecord({category:'plan'})`）；`onPlanGenerated(dates)` 切首页 viewDate 到最早日期；清空输入与草稿；toast「已添加 N 条计划」；预览收起为状态条「已添加 N 条 · 10.27–10.28 · 查看计划」（点「查看计划」滚到计划卡，不自动滚动）。
   - 取消：清草稿、保留输入、无奖励。
   - 重新整理：草稿 `edited=true` 时先二次确认；否则直接重新生成覆盖。
6. 输入框内容变化**不再自动清空草稿**；点「生成计划」时若已有未确认草稿 → 二次确认覆盖。
7. AI 失败：内联错误横幅 + 重试（沿用现有样式）。
8. 编辑输入后旧的「已完成」状态条不影响（无状态）。

## 7. 预览编辑器 UI（新组件 `PlanDraftEditor`）

- 容器：`bg-ai-50` 卡片内，最大高度 `max-h-[420px]` 内部滚动；顶部「待添加计划」+ 条数 + 涉及天数。
- 按日期分组：组头 `10月27日 周一 · 明天`（相对词仅 ±1 天）；区间条目归 start 组，行内 badge `10.27–10.28`。
- 行内（渐进披露，默认只露 文字 + 一条压缩 meta 行）：
  - 文字：点击原地变 textarea（自动增高，Esc/失焦保存，空文本禁止）。
  - meta chips：优先级（高/中/低，点开小菜单）、时段（上午/下午/晚上/未设，点开小菜单）、日期（起→止，点开 `DatePicker`）、备注（有则显示摘要，点开输入框）、步骤（`1/3`，点开展开）。
  - 步骤区：缩进列表，每行可原地改文字、可删除；底部「添加步骤」（手工上限 8）。步骤不可勾选（未入库，完成状态从入库后开始）。
  - 行尾 hover 操作：上移 / 下移 / 删除。
- 底部：「添加一条计划」（新增空条目，默认 `planDate=今天`、`medium`、无步骤）。
- 底部操作行：[确认添加 N 条][重新整理][取消]，N 实时跟随增删。
- 不出现完成勾选、不做拖拽。

## 8. 首页计划卡 / 便签编辑器 / 摘要 适配

`pages/home/TodayPlan.tsx`
- 区间条目：行内日期 badge 显示范围；今天卡内「区间覆盖今天且未完成」归当天组；逾期 = `end < today && !done`；已完成区间条目不在后续日期重复。
- 步骤：父行显示 `1/3` 进度，点开缩进显示步骤，可单独勾选。完成语义（修正 Q4 口径，见 §13）：
  - 父项勾选 → 全部步骤 `done=true`；父项取消 → 全部步骤 `done=false`。
  - 步骤全勾 → 父项自动 `done=true`；任一取消 → 父项自动 `done=false`。
- 编辑弹窗（`EditPopover`）：日期字段变「起 → 止」（`DatePicker` ×2，止可清空 = 单日）；新增「子计划」编辑区（增删改）。
- 行渲染必需的公共字段编辑抽成 `components/shared/PlanItemFields.tsx`，供预览行、首页编辑弹窗、便签编辑器弹窗三处复用。

`pages/notes/PlanNoteEditor.tsx`
- 显示：区间 badge、步骤（缩进 + 可勾）、跨天判断按 start/end 计算。
- 编辑弹窗升级：起止日期 + 子计划增删改。
- 新增条目默认 `planDate` = 该便签最晚日期（沿用现有逻辑），不设 end。

`lib/dailyDigest.ts` / `TodaySummary`：无需改（`collectPlanItemsOnDate` 生效后自动继承区间语义；步骤不参与摘要）。

`pages/home/TodayPlan.tsx` 新建计划便签标题 `计划 M月D日`（去 `📋`）。

## 9. 自建日期选择器（新 `components/shared/DatePicker.tsx`）

- 触发：按钮（显示 `yyyy-MM-dd` 或占位），点开 Popover 月历。
- 月历：`‹ 2026年10月 ›` 年月切换（上/下月）+ 7×6 网格 + 「今天」「清除」；非本月日期 `ink-300`；今天 `border-strong` 描边；选中 `brand-500` 底白字；圆角 `xs`；`shadow-pop`。
- 键盘：方向键移动、Enter 选中、Esc 关闭；`aria-label`。
- 复用现有 Popover/`useClickOutside` 模式，深浅色全走令牌。
- 替换全部 8 处原生 `type="date"`：
  - `pages/home/DateSwitcher.tsx`（1，含透明 overlay 方案一并删除）
  - `pages/home/TodayPlan.tsx`（2：日期 + 到期日）
  - `pages/notes/PlanNoteEditor.tsx`（1）
  - `pages/stats/TimeRangeControl.tsx`（2）
  - `pages/fish-assistant/PlanTab.tsx`（2）

## 10. 视觉规范

**emoji**：计划链路用户可见文案零 emoji（`QuickCapture` 便签标题与场景档、`TodayPlan` 时段/标题、`lib/plan.ts` 优先级 label、`mockEngine` 计划条目）；`✦` 保留（既有 AI 语言）；代码注释里的 `⚠️/✅` 不动。日报/报告 markdown 的 emoji 不在本轮。

**时段标签**（去 emoji icon，`inline-flex rounded-full px-2 py-0.5 text-xs` + 令牌上色）：

| 时段 | 浅色 底 / 字 | 深色 底 / 字 |
| --- | --- | --- |
| 上午 | `#EDF4EF` / `#4A6B57`（5.3:1） | `#25332C` / `#9AC9AC`（7.1:1） |
| 下午 | `#FBF2E8` / `#8A6234`（4.9:1） | `#352A1B` / `#E0BB8C`（7.8:1） |
| 晚上 | `#F1EFF8` / `#63538C`（5.9:1） | `#2E2A45` / `#C0B2E6`（7.0:1） |

`index.css` 新增 6 个令牌（`:root/.theme-light` 与 `.dark` 各一套）：`--period-morning-bg/-fg`、`--period-afternoon-bg/-fg`、`--period-evening-bg/-fg`。组件用内联 `style={{ backgroundColor:'var(--period-morning-bg)', color:'var(--period-morning-fg)' }}`（与现有 tag 写法一致），`tailwind.config.js` **不需要**改。

**选项区**：`[随手记|日报|计划|读书笔记]` + 计划模式下 `[简洁|详细]`；移除时间范围与场景两档；无 emoji。

## 11. 兼容与迁移

- `PlanItem` 两个新字段均可选：无 `planDateEnd` = 单日、无 `steps` = 普通条目；**不 bump `DATA_VERSION`**、不清库。
- 旧计划便签正文中的 `🔴🟡🟢` emoji 保留（不回溯）；新写入用「高优/中优/低优」。
- `sg-quick-capture` 删除的键自动忽略；新增键默认值经 persist merge 补齐。
- 旧「📋 计划 …」标题不改名（迁移会抖库，不做）。
- `harmony/` 壳侧零改动；完成后跑 `bash scripts/sync-webapp.sh`。

## 12. 影响面清单

| 文件 | 变更 |
| --- | --- |
| `app/src/types/index.ts` | `PlanStep`、`PlanItem.planDateEnd/steps`；删 `PlanTimeRange`/`PlanScenario` |
| `app/src/ai/provider.ts` | `StructureOptions` 删两字段、`style` 语义扩展到 plan |
| `app/src/ai/openaiProvider.ts` | 计划 prompt 重写；删 FEATURES/时间范围/场景；`refinePlanItem` 保区间与步骤 |
| `app/src/ai/mockEngine.ts` | `buildPlanMock` 重写（1:1 + 区间 + 步骤，去加戏） |
| `app/src/lib/plan.ts` | 区间/步骤 helper、collect/逾期/分组/markdown/parse 改造、优先级 label 去 emoji |
| `app/src/store/useQuickCaptureStore.ts` | 删 2 字段、加 `planStyle` + `planDraft` |
| `app/src/pages/home/QuickCapture.tsx` | 选项区、生成不落库、确认流、状态条、奖励时机、草稿持久化 |
| `app/src/pages/home/PlanDraftEditor.tsx` | **新增**：可编辑计划草稿（全行内渐进披露） |
| `app/src/components/shared/PlanItemFields.tsx` | **新增**：条目字段编辑块（内容/优先级/时段/起止/备注/步骤），三处复用 |
| `app/src/components/shared/DatePicker.tsx` | **新增**：令牌化日期选择器 |
| `app/src/pages/home/TodayPlan.tsx` | 区间 badge/逾期/步骤进度与勾选/编辑弹窗升级/标题去 emoji |
| `app/src/pages/home/DateSwitcher.tsx` | 换 DatePicker |
| `app/src/pages/notes/PlanNoteEditor.tsx` | 区间/步骤显示与编辑、编辑弹窗升级、换 DatePicker |
| `app/src/pages/stats/TimeRangeControl.tsx` | 2 处换 DatePicker |
| `app/src/pages/fish-assistant/PlanTab.tsx` | 2 处换 DatePicker |
| `app/src/index.css` | 6 个时段色令牌（浅/深） |
| `AGENTS.md` | 追加：计划模型（区间/步骤）、确认制契约、提示词红线、视觉规范 |

不改：`harmony/`、`lib/stores` 其他切片、IELTS 学习计划模型（`generateStudyPlan` 与 `PlanTab` 仅换日期控件）。

## 13. 待你点头的开放项（我已按默认写进规格，不同意就否）

1. **输入框改动不清空草稿**；点「生成计划」时若有未确认草稿 → 二次确认覆盖。
2. **完成语义修正**：之前 Q4 说「取消父项保留步骤勾选状态」，会造成「父项未完成但步骤全勾」的矛盾，改为 §8 的派生规则（父项 = 全部步骤完成状态）。
3. **区间条目已完成 → 不在后续日期重复出现**（仅在 start 当天可见）。
4. 预览区最大高度 `420px` 内部滚动。
5. 验收时我临时起 `vite dev`（`0.0.0.0:3000`）给你局域网地址自查，看完即关；不常驻。
6. 仓库当前有大量未提交改动（含本次要动的同几个文件），我在其之上叠加实现，**不 commit / 不 stash / 不回滚**。

## 14. 验收标准

1. `cd app && npm run build && npm run lint` 通过。
2. 提示词场景（mock 与真实 Provider 各走一遍）：
   - 「明天看一下 boss 直聘的 deepseek 职位信息…」→ 简洁 1 条无步骤；详细 1 条 + 2~4 步骤。
   - 「明后两天收拾房间」→ 明天、后天两张卡都出现，行内 `10.27–10.28`。
   - 「下周准备面试」→ 下周一–下周日整周；「这周内写完文档」→ 今天起，text 末尾带绝对截止日。
   - 无日期输入 → 落今天；「昨天…」→ clamp 今天。
3. 预览编辑：改文字/优先级/时段/起止日期/备注；加删步骤；删除条目；添加一条；上下移；确认按钮计数实时正确。
4. 确认 → 新计划便签（无 emoji 标题）+ 首页计划卡 + 摘要「计划」列 + 逾期组正确；奖励（XP/灵感/活跃度）只在确认时发生；取消/重新整理不落库、不奖励；重新整理有编辑时弹确认。
5. 区间：勾选后不在后续日期重复；逾期按止日判；步骤全勾父项自动完成，取消步骤父项自动取消。
6. 草稿持久化：生成后切页回来草稿仍在；确认/取消后清空。
7. 视觉：计划链路零 emoji（除 `✦`）；时段标签深浅色均可辨；自建日期选择器在 8 处生效且深浅色正常。
8. `bash scripts/sync-webapp.sh` 同步成功（Web 产物进壳）。

## 15. 非目标（明确不做）

- 每天/每周重复（recurrence）与提醒通知
- 拖拽排序、富文本步骤、步骤级日期
- 旧便签标题/正文 emoji 的数据迁移
- 日报/报告 markdown 的 emoji 清理（另开一轮）
- IELTS 学习计划（`generateStudyPlan`）的模型改造
- 个性化提示词编辑器里新增字段（沿用现有 `dailyPromptExtra`）

## 16. 实现与验收记录（2026-10-27）

- 代码：`npm run build` / `tsc --noEmit` / 本次文件的 scoped ESLint 全通过；`bash scripts/sync-webapp.sh` 已同步 116 个文件到鸿蒙壳 resfile。
- Playwright 端到端（mock Provider，dev server 3000）：生成 → 可编辑草稿（无便签、零奖励）→ 改字段/加步骤 → 重新整理二次确认 → 确认落库（XP/灵感各 +20、状态条、计划卡、摘要列、跳日）→ 取消（保留输入、无奖励）→ 区间「明后两天」在 10.27/10.28 两张卡都出现 → 深浅色与自建日期选择器，全程 0 console error。
- 已知偏差与遗留：
  1. 草稿预览的「展开字段」会让内部滚动容器临时改为 overflow-visible（否则 DatePicker 浮层被 `max-h-[420px]` 裁掉）；收起后恢复滚动。要常驻滚动需给 DatePicker 加 portal。
  2. 计划便签编辑器在同一 overflow 容器内的编辑弹窗仍可能被裁下半部分（历史定位方式限制，未改）。
  3. mock 引擎为规则实现，长文本下流式模拟较慢（真实 Provider 不受影响）。
  4. 旧便签标题/正文里的 emoji 不回溯；新写入已去 emoji。
  5. 区间/步骤/确认制均不 bump `DATA_VERSION`，旧数据零迁移。
