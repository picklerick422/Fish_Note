# Spec：自动记录 2.0 —— 准实时采集 · 四层记忆 · 确认门 · 仪器光晕

Date: `2026-10-27`
Status: `designed`（设计定稿；实现进行中，验收记录见文末 §17）
Kind: `spec`（大改动：原生执行器 + 记忆数据模型 + 确认交互 + 日报/画像/检索 + 悬浮窗视觉）

依据文档：
- `docs/aegis/research/2026-10-27-auto-record/01-current-implementation.md`（现状审计，493 行）
- `docs/aegis/research/2026-10-27-auto-record/02-harmony-api26.md`（平台能力，653 行）
- `docs/aegis/research/2026-10-27-auto-record/03-benchmark.md`（小黑日报助手与开源竞品，375 行）

## 1. 背景与目标

### 1.1 现状（已核代码，详见审计）

自动记录 = 原生壳每 30/60s 调 `screenshot.capture` 截全屏 → 推给 Web → Web 调 Vision 出 60 字摘要 → 本地关键词分类 → 落 `sg-captures` → 每 10min 本地模板重建日报草稿 → 22:00 定稿时 AI 补两段评语。

三个结构性问题：

1. **后台不分析**：`harmony/entry/src/main/ets/pages/Index.ets:2258` 当 `!pageVisible` 时把截图塞进 30 条上限的队列就 `return`，回前台才补分析（`:3307` 延迟 600ms flush）。而「后台 JS 被冻结」这个注释理由已被官方口径推翻（`onInactive` 明写不暂停 JS；定时器冻结的判据是进程有无调度），且胶囊的存在本来就是为了让进程保持前台——**设计自相矛盾**。
2. **分析质量差**：错误锚点（把鱼记自己的路由当成【当前活跃应用】喂给模型，`App.tsx:43-61` + `captureCollector.ts:463-471`）、三级截断（60 字摘要 → 90 字入日报 → 日报只取 90 条）、日报的 segments 恒为本地模板、Vision 与日报共用串行队列。
3. **没有记忆**：`sg-captures` 是流水账，定稿后 3 天清旧、缩略图全局只有 12 张；没有任何跨天沉淀，也没有用户纠正入口。

### 1.2 目标

1. **准实时记录**：离开鱼记后仍在记录与分析，回前台即见；「实时」的可交付定义 = 准实时 10–60s/拍（API26 无连续帧流，录屏已被否决）。
2. **记忆式分析**：帧 → 事件块 → 日记忆 → 长期画像，四层递进；分析结果**先进待确认区**，用户确认后才进入可检索的记忆。
3. **可信的长期使用**：用户随时能改、能删、能否决；不打扰、成本可控、隐私可跳过。
4. **悬浮窗重设计**：从「记录中 · N」的进度条，变成「记忆系统的眼睛」——两态（胶囊 + 卡片）、五态色、仪器×光晕的视觉。

## 2. Grilling 决策记录

| # | 议题 | 结论 |
| --- | --- | --- |
| Q1 | 产品形态 | **D：记忆做底座，日报是第一视图**——主线是「可纠正的个人工作记忆」，日报只是它的一个渲染 |
| Q2 | 分析频率/成本 | **B：变化检测 + 两级分析**——原生侧像素差/窗口切换判定；仅变化帧调轻量模型出结构化 JSON；每 15min 大模型做段级综合 |
| Q3 | 执行载体 | **A2：原生执行 + Web 供智**——原生维护通用调用器（读配置→截图→变化检测→POST→写结果队列）；prompt/schema/模型参数由 Web 单点维护并下发缓存 |
| Q4 | 记忆分层 | **C：L0 帧卡 → L1 事件块 → L2 日记忆 → L4 画像**（L3 历史视图由 L2 派生，不单独存）；L1 可编辑，L4 变更需确认 |
| Q5 | 确认门 | **B：两层**——L1 自动入库标「未审」可改；L2 日终一次确认，未确认不进检索、不被次日引用；L4 变更单独确认（带 diff）。必须有「一键全收」与「连续 N 天未确认自动降级」 |
| Q6 | 记录边界 | **C：时段（默认关）+ 敏感跳过（默认开）+ 保留分层**（原图仅当日、缩略图 7 天、事件块文本长期、日报/画像永久）+ 暂停 1 小时/到明天 |
| Q7 | 画像粒度 | **B：项目线 + 工作节奏基线**；目标只从便签/计划导入；不记协作网络；只存带时间戳的可验证事实，双时态 |
| Q8 | 悬浮窗 | **B：两态（胶囊 + 卡片）**，待确认数显示在收起态；形态要更有美感（→ 最终视觉 = 仪器 × 光晕） |
| Q9 | 读取入口 | **C：日报/画像 + 记忆时间线页 + 小鱼助手对话检索**；不引向量库 |
| Q10 | 视觉 | **仪器（深墨、等宽数字）× 光晕（渐变发丝描边、呼吸）**，五态色 |
| Q11 | 交付节奏 | **A：一次做完再交付**（内部按 M1–M7 里程碑推进） |

## 3. 设计理念（四条原则）

1. **记忆优先于报告**。产品的本体是记忆，日报是记忆的第一次「显影」。凡是只在日报里出现、事后无法回查与纠正的判断，都不算成品。
2. **事实与判断分离**。采集与分析阶段只产事实（发生了什么、留下什么、和什么有关）；判断（「你今天很专注」）只出现在日报评语层，且必须引用事实条目。画像里禁止形容词。
3. **用户是记忆的最终作者**。任何进入长期记忆的内容，要么经过一次显式确认，要么可一键撤销；自动降级也必须可见。
4. **克制**。记录无感、浮出不打扰、成本有上限、隐私可跳过；不为了「看起来智能」而虚构。

## 4. 总体架构

```
              30–60s                      变化检测                  轻模型（帧级）
 屏幕 ──────────────▶ 原生采集器 ────────────▶ 帧卡 L0 ────────────▶ FrameAnalysis
                          │                      │                        │
                          │ 敏感判定(关键词+模型) │                        ▼
                          └─────────▶ skipped    │              filesDir/fishmemory/l0/*.jsonl
                                                 │
                            Web 供智(配置下发) ◀──┘
                                                 ▼
                                      原生结果队列 results-*.jsonl
                                                 │  按游标拉取
                                                 ▼
                        Web：L1 事件块聚合（15min/边界）→ L2 日记忆（待确认）
                                                 │
                                     ┌───────────┼───────────┬──────────────┐
                                     ▼           ▼           ▼              ▼
                                  确认门      日报改造     时间线页      画像/对话检索
```

职责边界（硬约束）：

- **原生（ArkTS）**：截图、变化检测、敏感跳过、AI HTTP 调用、文件读写、队列与游标、悬浮窗、长时任务与生命周期自愈。
- **Web（React）**：config 下发（prompt/schema/模型参数/预算）、结果拉取、L1/L2 聚合、确认门、展示与编辑、检索。
- **禁止**：Web 侧在后台做分析（没有 API 能保活）；原生侧硬编码 prompt 文本（改一次要重编译）。

## 5. 原生执行器

### 5.1 运行循环

```
startMemoryEngine(config) →
  requestBackgroundRunning(MODE_TASK_KEEPING，2in1 免 ACL；失败降级 DATA_TRANSFER + 8min 续签)
  startCapsule()（预创建，退后台 showWindow({focusOnShow:false})）
  loop every config.intervalSec:
     cap = screenshot.capture()           // 全屏，失败按错误码分类处理
     if pausedUntil > now: 跳过
     frame = packCapture(cap)             // 最长边 1280、JPEG q82 单次编码（不再二次 canvas）
     sig = dHash(frame) + meta
     if shouldAnalyze(sig, lastSig, gap):
         status = analyzing
         enqueueAI(frame, 'frame')        // 原生内部串行队列
         ...
     else:
         写 still 帧卡（不调模型）
```

### 5.2 变化检测与自适应

- 指纹：32×32 灰度 dHash（64bit）+ 图像均值差 + 标题变化（若可得）。
- 判定：汉明距离 ≤ 6 且均值差 < 2.5 ⇒ 静止；否则变化。
- 静止时**不调模型**，但仍每 `stillEverySec`（默认 300s）写一张 `kind:'still'` 帧卡，保证「连续写作 40 分钟」在时间线上不断裂。
- 自适应降频：连续 4 帧静止 ⇒ 采集间隔 ×2（上限 120s）；检测到变化立刻回到基础间隔。用户可关。
- 唤醒后首帧强制分析（`kind:'boundary'`），避免「回来第一眼」缺失。

### 5.3 前台应用与窗口标题（诚实边界）

枚举他应用前台窗口需要 `VISIBLE_WINDOW_INFO`（受限 ACL，上架必驳）。因此：

- **默认不填** `app` / `title`，由模型从截图识别（「看起来像 VS Code / 文档编辑器」），UI 上标注来源为「识别」。
- 若用户有 ACL 能力，原生 `getVisibleWindowInfo()` 有值才填，并标 `appSource:'system'`。
- **红线**：绝不把鱼记自己的路由/标题填进去（现状 D4 的根因）。

### 5.4 帧卡 L0（`l0/YYYY-MM-DD.jsonl`）

```json
{"id":"f_20261027T104203","ts":"2026-10-27T10:42:03","kind":"change",
 "hash":"9f3c1a...","app":"","appSource":"none","title":"","intervalSec":60,
 "img":"frames/2026-10-27/104203.jpg","thumb":"…base64 96px…",
 "frame":{"activity":"writing","category":"文档","title":"写自动记录设计文档",
          "detail":"编辑器里在写「四层记忆」章节","entities":["自动记录","spec"],
          "sensitivity":"none","confidence":0.82},
 "model":{"name":"gpt-4o-mini","ms":840,"tokens":1310,"promptVer":"frame-v1"},
 "state":"analyzed|pending|skipped|failed","skipReason":null,"err":null}
```

- `kind`：`change` | `still` | `boundary`（唤醒/应用切换）
- `state`：`analyzed` 已分析 / `pending` 有图未分析（离线、超预算）/ `skipped` 敏感跳过 / `failed` 重试后失败
- 原图：仅当天保留（确认门用）；`still` 帧不存图，只存缩略图占位。

### 5.5 帧级 prompt（`frame-v1`，Web 下发）

输出严格 JSON（不符合 schema 则原生丢弃并记 `schema_mismatch`）：

```ts
interface FrameAnalysis {
  activity: 'coding'|'writing'|'reading'|'meeting'|'communication'|'design'|'research'|'browsing'|'media'|'idle'|'other'
  category: string        // 12 类之一：开发/会议/沟通/文档/测试/设计/数据分析/学习/管理/产品/生活/其他
  title: string           // ≤16 字：这件事在做什么（不是界面描述）
  detail: string          // ≤40 字：屏幕上能看到的产物/对象/进展
  entities: string[]      // ≤3：项目名、文档名、代码文件名等
  sensitivity: 'none'|'chat'|'payment'|'health'|'private'
  confidence: number      // 0–1
}
```

铁律（写进 prompt）：

1. 只描述屏幕可见事实，不推测身份、情绪、健康状况、人际关系。
2. 不输出评价（「很专注」「效率高」一律禁止）。
3. 识别不出就 `activity:'other'` + `title:''`，不编造。
4. 聊天界面只提炼工作主题，不复述对话内容与姓名。
5. 一句话，不用「截图/屏幕」自称。

### 5.6 段级综合（`segment-v1`，每 15min 或块结束时由 Web 聚合）

> 注：Q3=A2 的「通用调用器」保留了段级调用的能力（`scope:'segment'`），但一期段级综合放在 Web 侧读队列后执行——Web 只在前台运行，段级调用发生在用户打开鱼记时，不涉及后台保活。

段级输入：一个时间窗内的帧卡（≤24 条，压成 `时间 | 类别 | 标题 · 细节` 行）→ 输出 `EventBlock`（见 §6.2）。块边界：活动类型切换、连续空闲 ≥5min、跨 15min 窗口。

### 5.7 预算与限流

- `budget.dailyCalls`（默认 600）、`budget.dailyTokens`（默认 1.2M），原生侧计数落 `meta.json`；超限后只采不析（`state:'pending'`），界面黄条提示「今日分析额度已用完，仍会记录」。
- 重试：失败重试 2 次（退避 2s/6s）；网络类失败不消耗预算计数。
- 敏感跳过：本地关键词（支付/密码/健康/私密相册/聊天应用特征）+ 模型 `sensitivity` 双保险；命中即删原图、写 `skipped` 帧卡（只留 `skipReason`，无标题细节）。

## 6. 记忆数据模型

文件全部在 `filesDir/fishmemory/`：

```
config.json            # Web 下发：prompt 版本、schema、模型、预算、间隔、敏感规则
meta.json              # 游标、计数器、版本、暂停状态
frames/2026-10-27/*.jpg
l0/2026-10-27.jsonl     # 帧卡
l1/2026-10-27.jsonl     # 事件块（append-only，编辑走 sup 记录）
l2/2026-10-27.json      # 日记忆（单文件）
l4/profile.json         # 画像 + 变更队列
queue/results-*.jsonl   # 原生分析结果（Web 拉取后删）
```

### 6.1 为什么不用 localStorage / IndexedDB

- localStorage 在 ArkWeb 沙箱 cache 目录，系统清缓存会删（已有自动快照兜底，但那是「备份」不是「主存」）。
- IndexedDB 需要 `databaseAccess(true)`（当前未开），且同样落在 cache。
- 记忆是用户不可再生的资产 → 必须落在 `filesDir`，并被现有云备份链路覆盖（`writeCloudBackup` 增加记忆载荷，见 §10.3）。

### 6.2 L1 事件块

```ts
interface EventBlock {
  id: string                 // e_20261027T1042
  dateKey: string            // 本地日期键
  startAt: string; endAt: string
  title: string              // ≤20 字
  summary: string            // ≤80 字，事实陈述
  category: CaptureCategory  // 12 类
  tags: string[]             // ≤4
  keyActions: string[]       // ≤5，「做了什么」
  outputs: { type: 'doc'|'code'|'design'|'data'|'message'|'other'; name: string }[]
  frameIds: string[]
  interruptedBy?: string[]   // 中断该块的其他块 id（≤3）
  confidence: number
  review: 'unreviewed' | 'edited' | 'approved' | 'rejected'
  editedFields?: string[]
  source: 'auto' | 'manual'
  mergedFrom?: string[]      // 合并来源
  validFrom: string          // 双时态：本条从何时起有效
  invalidAt?: string         // 被合并/否决的时间
}
```

编辑规则：编辑写新版本（同 id + `validFrom` 更新、旧版本 `invalidAt`），不物理改写历史；合并 = 新块 + 被合并块 `invalidAt`；否决 = `review:'rejected'`（保留 30 天后清）。

### 6.3 L2 日记忆

```ts
interface DayMemory {
  dateKey: string
  overview: string           // ≤80 字，事实性概述
  highlights: string[]       // ≤5，值得记住的具体产出/事件
  blockIds: string[]         // 已确认的 L1
  distribution: { category: string; minutes: number }[]
  focusMinutes: number       // 最长连续不中断工作时长
  switches: number           // 任务切换次数
  gaps: { startAt: string; endAt: string; reason: 'idle'|'paused'|'sensitive'|'no-data' }[]
  review: 'pending' | 'confirmed' | 'auto_confirmed'
  confirmedAt?: string
  confirmMode?: 'user' | 'bulk' | 'auto_n'
  aiModel?: string; promptVer?: string
  supersededBy?: string      // 重新生成时指向新版本
}
```

- 未 `confirmed` 的 L2：**不进检索**、不被次日分析引用、不进画像；UI 显示为草稿 + 待确认条。
- 连续 `autoConfirmAfterDays`（默认 3）天未确认 ⇒ 降级为「积压记忆」：可「全部确认/全部丢弃」，不自动确认。

### 6.4 L4 画像

```ts
interface ProfileFact {
  id: string
  kind: 'thread' | 'rhythm' | 'preference'
  text: string                  // 事实陈述，带数字/时间
  evidence: { dayKey: string; blockId?: string }[]   // 至少 2 条证据
  confidence: number
  validFrom: string; invalidAt?: string
}

interface ProjectThread {
  id: string; name: string; aliases: string[]
  firstSeen: string; lastSeen: string
  status: 'active' | 'paused' | 'done'
  progress: string[]            // 最近 3 条进展（引用块 id）
  evidenceBlockIds: string[]
}

interface Profile {
  version: number
  threads: ProjectThread[]
  rhythm: {
    window: 'week' | 'month'
    activeHours: { hour: number; minutes: number }[]   // 24 项
    focusMedianMinutes: number
    switchRatePerHour: number
    meetingRatio: number
    communicationRatio: number
    streakDays: number
    generatedAt: string
  }
  facts: ProfileFact[]
  pendingDiff?: { added: ProfileFact[]; invalidated: string[]; generatedAt: string }
}
```

红线：

- 只存「带时间戳的可验证事实」（「周三下午 14:00–16:30 在写自动记录模块，累计 3 次」），禁止形容词（「高效」「专注型选手」）。
- 目标/计划**只从便签与计划导入**（`kind:'plan'` 便签、`PlanItem`），不从截图推断。
- 不记协作网络（不提取人名/组织关系），聊天界面只留工作主题。
- 每次重算产出 `pendingDiff`，用户确认后才落地（可单条接受/拒绝）。

## 7. 确认门

### 7.1 状态机

```
L0 帧卡 ──自动──▶ L1(unreviewed) ──自动──▶ L2(pending) ──用户──▶ L2(confirmed) ──▶ 检索/画像/次日引用
                     │ 编辑/合并/否决                                          │
                     └──────────▶ edited / rejected                            └─ 连续 N 天未确认 → 积压记忆(降级)
L4 diff ──自动──▶ pendingDiff ──用户──▶ profile 落地 / 部分拒绝 / 忽略
```

### 7.2 交互

- **L1**：时间线里逐条可编辑（标题/摘要/分类/标签/合并/拆分/否决）；批量选择。
- **L2**：日报页与时间线页顶部「今日记忆待确认 · N 块」条 → 一键全收 / 进入逐条审阅。确认动作 = 一次点击，不要求逐条读（「全收」是主路径，逐条审阅是可选深度）。
- **L4**：画像页「本周期有 3 处变化」→ diff 面板（新增/失效），可逐条接受。
- **撤销**：确认后 7 天内可「撤销确认」回到 pending。

### 7.3 生成时机

- L1：Web 打开时增量聚合（游标后拉取帧卡）；日期切换/关闭页面时也触发一次本地聚合。
- L2：当天 21:30（可配）生成草稿并提醒；00:05 兜底生成（未确认保持 pending）。
- L4：每周日 22:00 重算（或手动「重算画像」），产出 pendingDiff。

## 8. UI/UX

### 8.1 悬浮窗（两态，仪器 × 光晕）

尺寸与结构：

| 形态 | 尺寸 | 内容 |
| --- | --- | --- |
| 收起 | 200×44vp | 状态点 + 「记录中」+ 时长/计数 + 待确认角标；整条可拖，轻点展开 |
| 展开 | 300×176vp | 头部（状态 + 时长）→ 当前活动卡（标题 + 时间/分类）→ 最近 2 条 → 操作行（确认今日记忆 · N / 暂停 1 小时 / 打开） |

视觉：

- 底色：浅色桌面 `#1D2939`（与现有 toast 同源）、深色桌面 `#151B23`；始终是深色物件。
- 描边：1px 渐变发丝 `#7DA2D4 → #A78BFA`（不透明度 60–75%）；外发光 `0 14px 34px -16px rgba(8,12,18,.85)` + 品牌微光。
- 数字：等宽（`font-mono`，tabular-nums）；文字 `#E6EAF0`，次要 `#A8B2C0`，弱 `#7C8797`。
- 状态色：记录中 `#32D583` / 分析中 `#A78BFA` / 待确认 `#FDB022` / 已暂停 `#6B7686` / 异常 `#F97066`。
- 动效：呼吸只给「记录中」（3.2s）；「分析中」紫色明暗循环 2.4s；其余静止；系统减少动态效果时全部关闭。
- 圆角：窗口 `setWindowCornerRadius(24)`（**vp**，不再传 px）；阴影 `setWindowShadowRadius` 单位 px。

行为：

- `showWindow({ focusOnShow: false })`（API 20+）——修掉退后台抢焦点（现状 bug）。
- 拖动：整条 `onTouch TouchType.Down → startMoving()`，Up/Cancel `stopMoving()` 并记位置（去掉左侧抓手）。
- 状态由原生维护（采集循环直接写 `AppStorage`），Web 通过桥补充「待确认数/当前活动标题」（Web 在前台或回前台时更新）。
- 点击 → 展开；展开态操作经 `fishnote://` deep link 唤起主窗口（`focusOnShow: true`）：`openMemory?date=` / `pause?minutes=` / `confirm?date=`。

### 8.2 记忆时间线页（新页面 `/memory`）

- 导航新增「记忆」（`SidebarRail`，icon 用 `BrainCircuit`，shortcut **`G then J`**——「记」的拼音首字母；`y` 继续留给历史页，不打断既有肌肉记忆）。
- 三个视图：**时间线** / **画像** / **待确认**（Tab 或分段控件）。
- 时间线：按天分组；事件块卡（时间段、标题、摘要、分类 chip、项目 chip、确认状态、来源标记）；行内编辑；顶部筛选（日期范围/分类/项目/状态）+ 搜索。
- 待确认：跨天积压列表（今天/昨天/更早），批量确认与丢弃。
- 空态：引导开启自动记录 + 说明「数据只在本机」。

### 8.3 日报改造

- 顶部：「今日记忆待确认 · N 块」条（未确认时日报显示为**草稿**并标注）。
- 内容结构：概览 → 亮点 → 时间线分段（来自 L1，不再用本地模板拼）→ 分类分布/专注与切换 → 空白时段说明。
- 定稿 = 确认记忆 + 生成日报评语（评语必须引用具体块）；两个动作可一键合并，也可分开。
- 旧 `reconcileAutoReports` / `isAutoReport` 兼容保留。

### 8.4 画像页

- 项目线卡片：名称、状态、最近进展（引用块）、首末出现时间。
- 节奏基线：24 小时活跃热力条、专注中位数、切换频率、会议/沟通占比、连续记录天数。
- 每条事实可点开证据（跳到对应日块）；顶部 diff 提示。

### 8.5 小鱼助手对话检索

- 意图解析（时间范围/项目/分类/关键词）→ 结构化过滤记忆文件（近 30 天 L1 + 已确认 L2 + L4）→ 注入上下文（≤40 条块摘要 + 画像摘要）→ 回答并引用块。
- 无向量库：一周 ~150 块可直接按时间/项目过滤；超出 30 天的走 L2 摘要。
- 回答下方「来源」chips，点击跳时间线。

### 8.6 设置页（CaptureSection 重写）

按组：**采集**（间隔、变化检测灵敏度、静止帧间隔、自适应降频、时段限制）/ **分析**（帧级模型、段级模型、每日预算、当前用量）/ **隐私**（敏感类别、原图保留、清空范围）/ **记忆**（确认时间、自动降级天数、重算画像）/ **诊断**（折叠：队列长度、游标、调用计数、最近错误、胶囊矩形、版本戳）。

用户可见文案保持「结论 + 数字」，实现细节进折叠区。

## 9. 隐私与保留

| 数据 | 保留 |
| --- | --- |
| 原图 | 当天（确认或次日 03:00 清理） |
| 缩略图 | 7 天滚动 |
| L0 帧卡（文本） | 30 天 |
| L1 事件块 | 长期（否决项 30 天后清） |
| L2 日记忆 | 永久 |
| L4 画像 | 永久（失效条目保留历史） |

- 敏感跳过默认开：聊天/支付/健康/私人相册/密码管理；命中即删原图，只留 `skipped` 记录与原因。
- 「暂停 1 小时 / 暂停到明天」：暂停期间不截图，胶囊显示灰态。
- 清除记忆：设置页提供「清除范围」（今天/近 7 天/全部），同时清 `fishmemory/` 与云备份里的记忆载荷。
- AI Key：Web 下发明文到原生 config（沙箱内文件）；**原生 config 不参与导出与云备份**（`redactCloudSecrets` 逻辑同步扩展）。

## 10. 接口契约

### 10.1 配置下发（Web → 原生）

`fishnote://memoryConfig`（POST JSON，分片复用 `snapshotPut` 模式）：

```ts
interface MemoryConfig {
  version: string          // 内容 hash；原生比对后原子替换
  intervalSec: number
  stillEverySec: number
  adaptive: boolean
  ai: {
    baseURL: string; apiKey: string; model: string; temperature: number
    scope: 'frame' | 'segment'
    prompts: { frame: string; segment: string }
    schema: { frame: object; segment: object }
    maxTokens: number
  }
  budget: { dailyCalls: number; dailyTokens: number }
  privacy: { sensitiveDefault: boolean; keywords: string[] }
  pause?: { until: string }
  enabled: boolean
}
```

### 10.2 结果队列（原生 → Web）

原生每完成一次分析，append `queue/results-<date>.jsonl`（含 `frameId/ts/analysis/model/latency/state`）；Web 打开时按 `meta.cursor` 拉取（分片，复用现有 `runJsWithTimeout` + `unwrapJsResult` 经验），处理完回写游标。

### 10.3 备份

`writeCloudBackup` 载荷增加 `memory: { profile, l2Recent(30), l1Recent(7), settings }`（脱敏后）；恢复时写回 `fishmemory/`。快照（localStorage）保持原样。

## 11. 兼容与迁移

- 旧 `sg-captures`（`useCaptureStore`）：**只读保留**，自动记录新链路不再写入；设置页提供「导入旧记录为事件块」一次性动作（可选）。
- 旧日报（`Report.status='draft'|'final'`）：保留；新日报带 `memoryDateKey` 字段标识来自记忆系统。
- 新增设置键：`sg-memory-settings`（采集/分析/隐私偏好）；`sg-memory-cache`（Web 侧缓存的事件块，可重建）。
- **不 bump `DATA_VERSION`**（无破坏性 schema 变更）。
- 原生桥新增：`memoryConfig` / `memoryPullFrames` / `memoryPullResults` / `memoryAckCursor` / `memoryPutEventBlocks` / `memoryPutL2` / `memoryQuery` / `memoryProfileGet` / `memoryProfilePut` / `memoryClear` / `memoryStats`；统一 `fishnote://` scheme + 分片。

## 12. 失败与降级

| 场景 | 行为 |
| --- | --- |
| 长时任务被系统收回 | 胶囊变灰「已暂停」+ 通知栏提示；自动重新申请（用户主动取消则不自动拉起）；注册 `continuousTaskCancel/Suspend/Active` |
| 网络断 | 帧卡 `pending`，联网补分析（受预算）；>24h 未分析只保留文本帧卡，删原图 |
| AI 返回非 JSON / schema 不符 | 丢弃该次结果、记 `schema_mismatch`、重试 1 次；连续 3 次失败 → 原生上报「模型不可用」，Web 提示 |
| 存储占用 > 200MB | 依次清缩略图 → 清原图 → 停采集并提示 |
| 截图权限被撤 | 红色异常态，点击跳系统设置 |
| 唤醒/休眠 | 采集 tick 迟到 >3 个周期即视为唤醒：立即补一拍（`boundary` 帧）并重置自适应状态 |
| 敏感判定冲突 | 本地关键词优先（宁跳过不误记） |

## 13. 验收标准

1. 后台 1 小时（60s 档）：`l0/` 中帧卡 ≥ 60（含 still 帧）；回前台 5s 内时间线出现新块，且帧时间戳与采集时刻一致。
2. 原生写盘不依赖 Web：退后台期间 Web 被冻结也能在 `queue/` 看到分析结果（真机验证）。
3. 确认门：未确认 L2 不出现在小鱼助手检索结果与画像中；确认后 ≤1s 可见。
4. 悬浮窗：退后台弹出不抢焦点（`focusOnShow:false`）；拖动位置重启后保留；展开/收起无闪烁、不重载页面；圆角与阴影在真机无黑边。
5. 成本：默认配置下每日调用 ≤ 600 次，超限后仍持续记录（`pending`）。
6. 隐私：敏感帧 `state:'skipped'` 且原图不存在；暂停期间无帧。
7. 兼容：旧 `sg-captures` 不影响启动；清空数据同时清记忆文件；云备份可恢复记忆。
8. 构建：Web `npm run build && npm run lint` 通过；`bash scripts/sync-webapp.sh` 同步；ArkTS 由用户在 DevEco 构建验证。

## 14. 工作量与顺序（一次交付，内部里程碑）

| 里程碑 | 内容 | 主要文件 |
| --- | --- | --- |
| M1 原生执行器 | 采集循环、变化检测、AI 调用、队列/游标、config 读取、长时任务自愈 | `harmony/entry/src/main/ets/memory/MemoryEngine.ets`（新）、`memory/FrameStore.ets`（新）、`pages/Index.ets`（接入） |
| M2 Web 供智 | config 下发、prompt/schema、拉取结果、帧→块聚合 | `app/src/lib/memory/config.ts`（新）、`app/src/ai/memoryPrompts.ts`（新）、`app/src/lib/memory/sync.ts`（新） |
| M3 记忆与确认门 | L1/L2/L4 存取、确认状态机、时间线页与待确认 | `app/src/store/useMemoryStore.ts`（新）、`app/src/pages/memory/*`（新）、`app/src/lib/memory/aggregate.ts`（新） |
| M4 日报/画像 | 日报接 L2、画像页、diff 确认 | `app/src/pages/reports/*`、`app/src/pages/memory/ProfileView.tsx`（新） |
| M5 悬浮窗 | 两态、状态谱、拖动、动效、deep link | `harmony/.../pages/FloatCapsule.ets`、`window/FloatCapsule.ets` |
| M6 对话检索 | 意图解析 + 结构化检索 + 引用 | `app/src/pages/fish-assistant/*`、`app/src/lib/memory/retrieve.ts`（新） |
| M7 设置/迁移/验收 | CaptureSection 重写、迁移、诊断、验收 | `app/src/pages/settings/CaptureSection.tsx` |

### 14.1 实际落地文件（2026-10-28 集成完成）

| 里程碑 | 实际文件 | 规模 |
| --- | --- | --- |
| M1 原生执行器 | `harmony/entry/src/main/ets/memory/MemoryEngine.ets`（2741 行）、`memory/MemoryStore.ets`（1671 行，替代原计划的 FrameStore.ets，帧/块/日/画像/队列合一）、`pages/Index.ets`（5202 行，14 个 memory* 分支） | 原生 +2700 |
| M5 悬浮窗 | `harmony/.../pages/FloatCapsule.ets`（633 行）、`window/FloatCapsule.ets`（464 行） | 原生 +1097 |
| M2 Web 供智 | `app/src/ai/memoryPrompts.ts`(322)、`app/src/lib/shellMemory.ts`(761，替代 sync.ts)、`lib/memory/config.ts`(160)、`lib/memory/cache.ts`(99)、`lib/memory/hash.ts`(25) | Web +1367 |
| M3 记忆与确认门 | `app/src/store/useMemoryStore.ts`(1110)、`lib/memory/aggregate.ts`(1109)、`lib/memory/ai.ts`(291)、`app/src/pages/memory/`(7 文件：MemoryPage/TimelineView/ProfileView/BacklogView/shared/store/index) | Web +2500+ |
| M4 日报/画像 | `app/src/pages/reports/MemoryPendingBar.tsx`、`lib/memory/dayReport.ts`(20.5K)、`pages/reports/ReportList|ArchiveView` 接入 | — |
| M6 对话检索 | `app/src/lib/memory/retrieve.ts`(744)、`pages/fish-assistant/MemoryAskPanel.tsx`(364)、`pages/fish-assistant/index.tsx`(+50/−22) | Web +1158 |
| M7 设置/迁移 | `app/src/pages/settings/CaptureSection.tsx`（五组 + DiagPanel）、`App.tsx` / `SidebarRail.tsx` / `Layout.tsx` 接线、`app/src/types/memory.ts`(347，契约) | — |

与原计划的偏差（均为实现期简化，契约未变）：① 帧卡与记忆条目合并进 `MemoryStore.ets`（原计划拆 FrameStore）；② Web 桥客户端命名 `shellMemory.ts`（原计划 sync.ts）；③ 新增 `memoryCapsule` 通道（Web → 原生，推送浮窗「真实待确认数 + 当前活动标题」，原生存 `webPending/webActivity/webActivityMeta` 独立字段，与原生待分析帧数分开）；④ `MemoryConfig` 增加 `schedule`（跨零点时段停采）与 `keepFramesDays`（原图滚动保留天数）。

## 15. 未验证清单（需真机探针）

1. 全局悬浮窗退后台 `showWindow({focusOnShow:false})` 是否成功且不抢焦点（官方文档未逐字承诺）。
2. 后台进程前台时 ArkWeb 页面 JS 是否仍可 `runJavaScript`（只影响 Web 主动拉取的时机，不影响原生写盘）。
3. `MODE_TASK_KEEPING` 在 2in1 上免 ACL 实测；非 2in1 降级路径的进度更新。
4. `filesDir` 后台写配额（24h 上限）与实际吞吐；JPEG 编码耗时（30s 档）。
5. 原生 `@ohos.net.http` 在后台调用多模态 API 的可用性与超时特性。
6. `screenshot.capture` 30s 频率下的功耗与温升（用户体感优先）。
7. deep link 从浮窗唤起主窗口并定位到指定日期。

## 16. 风险

- **ACL 上架风险**：`SYSTEM_FLOAT_WINDOW` 与 `VISIBLE_WINDOW_INFO` 均受限，后者默认不申请（降级为模型识别应用）。
- **成本失控**：必须有预算上限 + 自适应降频；模型档位在设置页可换。
- **原生代码量大且本 VM 无法编译**：一次交付意味着真机联调轮次多；以「契约先行 + 每模块可独立验证」降低返工。
- **确认疲劳**：默认「一键全收」为主路径；3 天降级策略兜底。
- **记忆可信度**：模型误识别会在 L1 阶段被用户看到并纠正；无法纠正的字段（如 entities）标低置信度。

## 17. 验收记录

（实现完成后填写：逐条对应 §13，附真机证据与命令输出。）

### 17.1 Web 侧（2026-10-28 00:30 本机验证）

| 项 | 结果 |
| --- | --- |
| `cd app && npx tsc -b` | 通过（0 error；集成期修掉 2 处：`dayReport.ts` 的 `planDateLabel` 导入、`TimelineView.tsx:100` 未用变量） |
| `cd app && npm run build` | 通过（58.71s / 46.03s 两轮；仅既有 chunk 体积警告） |
| `npx eslint src` | 16 problems 全部落在**本次未改动的既有文件**（`captureCollector.ts`、`screenCapture.ts` mtime 2026-09-13；`EssayAnalysis.tsx`、`SpeakingChat.tsx`、`GenerateModal.tsx` 2026-08-28；`CapturePreviewDialog.tsx` 2026-09-12 的 `@next/next/no-img-element` 规则未定义）。本次新增/改动文件 scoped lint 0 problem |
| 契约对齐 | `app/src/types/memory.ts` ↔ `shellMemory.ts` ↔ `Index.ets` 14 个分支逐条核对（分片 seq/total/len/stamp/data、码点切分、len 校验、`memoryRead` 空文件语义、results 游标 frameId 翻译、`compact` 剥 img/thumb、L1 append-only 多版本） |
| 烟雾测试 | memory-core：mock provider A–E 全链路 + 假原生壳 12 op；memory-retrieval：esbuild+node 全链路（60 块截 40、上下文 4057/6000 token） |
| `bash scripts/sync-webapp.sh` | 通过（产物已同步到 `harmony/entry/src/main/resources/resfile/webapp/`） |

### 17.2 ArkTS 侧（待用户在 DevEco 验证）

本 VM 无法编译 ArkTS。请按 P0–P5 顺序验证，每步失败时的诊断线索见 `docs/aegis/research/2026-10-27-auto-record/02-harmony-api26.md` 与本 spec §12：

- **P0 构建**：DevEco Run。最可能报错点：`@kit.*` import、`window.Configuration`、`preferences.getPreferencesSync`、`PixelMap` 编码 API。
- **P1 授权与启动**：设置 → 自动记录 → 打开开关（默认关闭）。首拍应落 `filesDir/fishmemory/l0/`，诊断区可见帧数/调用数/游标。
- **P2 前台两拍**：同一画面连续两拍应被去重（变化检测），窗口切换/画面大改应产生新帧卡；`queue/results-<date>.jsonl` 出现模型结果。
- **P3 退后台 10min**：2in1 上应持续采集；胶囊出现（不抢焦点），角标显示待确认数；回前台时间线出现新事件块。
- **P4 敏感/预算**：聊天/支付/密码界面应 `state:'skipped'` 且原图不落盘；把 `dailyCalls` 调到 2，超限后应只记帧不调模型（pending 增长）。
- **P5 时段/暂停/清理/自愈**：设 09:00–18:00 后区间外不截图；「暂停 1 小时」生效；`keepFramesDays` 到点清原图；杀进程重启后游标不跳帧。

### 17.3 P0 首次真机构建（2026-10-28 01:0x，DevEco + SDK 26.0.0）

首轮 `assembleHap` 失败：`COMPILE RESULT:FAIL {ERROR:23 WARN:10}`，全部错误只有两类，已修：

1. **`10605038 arkts-no-untyped-obj-literals`（19 处）**：`const out: Record<string, Object> = { ok: true, ... }` —— ArkTS 只允许对象字面量对应**显式声明的 class/interface**，`Record<K,V>` 不接受非空字面量初始化（空 `{}` 可以，带引号键的 `{ 'Content-Type': ... }` 也可以，但标识符键不行）。修法：`MemoryEngine.ets` 顶部新增 `PauseReply / ConfigReply / FramesReply / ResultsReply / PutBlocksReply / PutDayReply / OkReply / ClearReply / ClearDateReply / EngineStateReply` 十个回包 interface；`pages/Index.ets` 新增 `MemoryWriteReply / MemoryReadReply / MemoryQueryReply`；`memory/MemoryStore.ets` 的 `defaultFrameSchema()` 改用 `makeSchemaProp / makeSchemaEnumProp / makeSchemaMaxProp` 三个工厂函数往空 `Record` 里逐项赋值。所有 `out['err'] =` 同步改为 `out.err =`（interface 不支持索引访问）。
2. **`10505001 FrameSchemaProperty` 无 `enum` 字段（3 处）**：ArkTS 侧字段名刻意避开关键字，实际字段是 `enumValues: string[]`（解析层 `parseSchemaProperty` 已把 Web schema 的 `enum` 映射到 `enumValues`）；首版 `defaultFrameSchema` 误写成 `enum:`，已改为 `enumValues`。

**经验（已写入 AGENTS.md）**：ArkTS 里凡是「拼 JSON 回包」的代码，一律先声明 interface 再赋字面量；不要为了少写类型用 `Record<string, Object>`。`WARN`（10 条）不阻断构建：`SYSTEM_FLOAT_WINDOW` 权限提示、`screenX/screenY` 已废弃、`API unavailable to 2in1/phone,tablet` 的平台可用性提示。

### 17.4 真机首轮运行反馈与修复（2026-10-28 01:0x–01:1x）

用户在 DevEco 构建通过并真机运行后，出现两类问题：**「一直无记录 + 最近错误 http_404」** 与 **悬浮窗体验（无光晕、拖动误展开、无动画、排版/定位错乱、「×」显示不全）**。已全部定位并修复：

**A. `http_404` 根因：原生请求 URL 少了 `/chat/completions`**

`MemoryEngine.callModelOnce` 原实现 `request.request(cfg.ai.baseURL, options)` —— 直接 POST 到 API 根（如 `https://api.openai.com/v1`）⇒ 404，表现为「帧在采、已分析 0、调用 0/600、永远无记录」。Web 侧的约定见 `app/src/ai/openaiProvider.ts`：`fetch(`${baseURL.replace(/\/+$/,'')}/chat/completions`)`，即下发的 baseURL 是 API 根。修复：

| 位置 | 改动 |
|---|---|
| `MemoryEngine.ets` | 新增 `resolveChatUrl(baseURL)`（去尾斜杠；已含 `/chat/completions` 原样；否则拼接） |
| `MemoryEngine.ets` | 新增 `buildRequestHeaders(cfg)`：`Content-Type` → 合并 Web 下发的 `ai.headers`（JSON，逐键且仅 string）→ 最后覆盖 `Authorization: Bearer <apiKey>` |
| `app/src/types/memory.ts` | `MemoryConfig.ai` 增 `headers?: string` |
| `app/src/lib/memory/config.ts` | `headers: JSON.stringify(buildAIHeaders(baseURL, apiKey, 'capture'))`，与 Web 的 AI 请求同源（opencode 网关缺 `x-opencode-session` 会 400） |
| `MemoryStore.ets` | `MemoryAiConfig.headers?: string` + `parseMemoryConfig` 解析 |
| `MemoryEngine.ets` | `CapsuleSnapshot` 增 `analyzed/lastErr`；`finalizeFailed` 对 `auth_* / model_* / http_*` 一律进入 `setCapError`（异常态），不再停在「记录中 + 暂无记录」，让失败可见 |

诊断口径保持不变：`memoryStats` 的 `lastErr` 是最新失败原因，设置页「诊断」可见；悬浮窗活动卡在异常态显示「分析失败 + 人话原因」（`humanizeErr`：404→接口地址不正确、401/403→Key 未配置或被拒绝、400/422→模型不支持图片或参数有误、429→调用过于频繁、5xx→服务临时异常、config→AI 配置未下发…）。

**B. 悬浮窗全面重做（窗口层 + 页面层）**

旧实现为什么难看、难用：① `if (expanded) 二选一` 渲染 ⇒ 展开/收起是瞬切，没有动画可做；② `Window.startMoving()` 必须在 `onTouch` 的 **Down** 同步调用 ⇒ 想拖动就必然先触发展开；③ 窗口尺寸恰好等于内容 ⇒ 没有画光晕/阴影的空间，四角还被矩形窗口裁掉；④ 尺寸变化以左上角为基准 ⇒ 展开/收起位置乱跳；⑤ 「×」用字符塞在 14vp 高度里，被裁切。

新实现（单位口径：ArkUI 用 vp；`resize/moveWindowTo` 用 px；`setWindowCornerRadius` 用 vp）：

| 层 | 设计 |
|---|---|
| 窗口层 `window/FloatCapsule.ets` | 窗口 = 内容 + `2×GLOW_PAD_VP(20)`（收起 240×84vp / 展开 340×216vp）；**锚点 = 内容中心**（px），展开/收起只改尺寸，中心不动，越界 `clampPos` 夹回屏内且不篡改锚点；窗口透明 + `setWindowShadowRadius(0)` + `setWindowCornerRadius(24vp)`（光晕/描边/圆角全部页面自绘）；**自定义拖动** `beginCapsuleDrag / dragCapsuleMove / endCapsuleDrag`（`moveWindowTo` 跟手，结束写回锚点并持久化）；展开先放大窗口再通知页面动画、收起先动画再 `setTimeout(330)` 缩窗口；**`showWindow({ focusOnShow: true })` 必须获焦**（见 §17.5）；显式 `setWindowTouchable(true)` / `setWindowFocusable(true)` |
| 页面 `pages/FloatCapsule.ets` | 收起/展开**两个固定尺寸视图常驻 Stack、交叉淡入 + scale**（300ms，`curves.cubicBezierCurve(0.16,1,0.3,1)`）——固定宽度保证文字不重排；`glowLayer()` = **与内容同尺寸的圆角矩形**（状态色 0x26/0x30）+ `blur(24/30)` + 呼吸 opacity（记录中 3.2s、分析中 2.4s，其余静止），另加贴边 `shadow`（radius 18/24，状态色 0x4D/0x47）；**8vp 位移阈值 + 仅 Up 判定轻点**（跨阈值时重置拖动起点，避免跳一下/轻点漂移）；按下态底色提亮（`CAPSULE_BG_PRESSED`）作为触摸链路肉眼反馈 + `hilog` 留痕；活动卡给真实状态（无活动且已采集→「已采集 N 帧，等待分析」；异常→「分析失败 + 原因」）；关闭按钮固定 24×24；展开态渐变描边用外层 1px `linearGradient` 容器实现 |
| 深链闭环 `app/src/lib/memory/shellBridge.ts` | 原生 `forwardMemoryToWeb` 推的三个全局回调此前 Web 侧**无人消费**（点了胶囊「确认今日记忆/打开」只会把窗口拉到前台）。新增 `installMemoryShellBridge(navigate)`：`__fishMemoryDeepLink` → `/memory?tab=backlog|timeline&date=…`；`__fishMemoryEvent`（analyzed/failed）→ 6s 去抖 `syncNow`；`__fishMemoryStats` 预留。App.tsx 挂 `<MemoryShellBridge />`；`Index.ets` 转发后清空 AppStorage 标记（否则同一个按钮连点不触发 `@Watch`）；`EntryAbility.onNewWant` 把 `fishnote://` uri 写入 AppStorage（已有进程被再次拉起时也能落到前端路由） |

**C. 本轮验证**

| 项 | 结果 |
|---|---|
| `cd app && npx tsc -b` | 0 error |
| `npx eslint src/App.tsx src/lib/memory/shellBridge.ts src/lib/memory/config.ts src/types/memory.ts` | 0 problem |
| `bash scripts/sync-webapp.sh` | 通过（build ~59s，同步 124 文件） |
| ArkTS 语法面 | `MemoryEngine.ets` / `MemoryStore.ets` / `window/FloatCapsule.ets` TS parse 0 syntax error；页面走 ArkUI DSL，无法在 VM 编译，待 DevEco |

**D. 待用户在 DevEco 重 build 验证**

1. 设置 → 自动记录 → 诊断：「调用」开始增长（>0），「最近错误」不再是 `http_404`；`/memory` 时间线出现事件块、日报出现概览。
2. 悬浮窗：收起态有外发光/呼吸，轻点展开有 300ms 动画、卡片文字不重排；**按住拖动不展开**、松手落点正确；展开态「×」完整可点；展开/收起位置不漂移。
3. 悬浮窗「确认今日记忆」→ 落到记忆页「待确认」；「打开」→ 落到时间线；「暂停 1 小时」→ 提示 + 引擎 `paused`。
4. 若仍无记录，先看胶囊/诊断的「最近错误」：`auth_401`（Key）、`model_*`（模型名）、`http_400/422`（模型不支持图片）、`empty_content`（推理 token 用尽）各有独立人话文案。

### 17.5 真机第二轮：光晕色块 + 悬浮窗整体点不动（2026-10-28 01:2x）

用户重 build 后的现象：收起胶囊周围是一块**圆角矩形暗色光块**（不是设计稿的柔光），且**点击/拖动全部无响应**（原话「光晕显示异常，且无法点击，无法拖动」）。

**A. 光晕色块 = `radialGradient` 半径与组件尺寸不匹配（已证）**

`glowLayer()` 原实现给 240×84vp 的组件配 `radius: 130（展开 190）` 的 `radialGradient`，颜色断点 `[0.66α, 0] → [0.2Eα, 0.5] → [透明, 1]`。`radialGradient` 的断点是**相对 radius 的 0–1**，而半径最远角约 127vp ⇒ 断点 1 落在组件外，组件内基本只渲染到中间色 ⇒ 整块被状态色填满，再 `blur(16)` 就成了「圆角矩形色块」。截图佐证：外框 ≈ 240vp、内层 ≈ 200vp，比例 0.82 与 `200/240` 吻合。

修复：`glowLayer()` 改为**与内容同尺寸**的圆角矩形（收起 200×44 / 展开 300×176，radius 22）+ 状态色 0x26/0x30 底 + `blur(24/30)` —— 光晕的「形」= 胶囊/卡片轮廓本身，blur 只负责向外扩散；再叠一层贴边 `shadow`（radius 18/24，状态色 0x4D/0x47）给「仪器感」的发丝光。

**B. 点不动/拖不动 = 窗口失焦（决定性证据，官方《窗口焦点》文档）**

MCP（`harmonyos_knowledge`）检索与本地文档核对均确认：**窗口焦点状态决定窗口能否接收用户输入**。原文：

> 窗口焦点状态（Focus State）表示当前窗口是否能接收用户输入事件（如点击、按键等）。WINDOW_ACTIVE：窗口已获焦，可响应用户操作；**WINDOW_INACTIVE：窗口失焦，无法接收输入**。

而上一轮为了「不抢焦点」把 `showWindow` 传成 `focusOnShow: false`（官方默认值是 `true`）⇒ 悬浮窗以失焦态显示 ⇒ 触摸事件根本到不了页面。旧构建（默认 `true`）触摸正常，与更早「点击过于敏感」的现象吻合。

修复：`showCapsule` 改回 `focusOnShow: true`，并在 `createCapsule` 里显式 `setWindowTouchable(true)` + `setWindowFocusable(true)`。**代价（必须接受）**：切后台首次弹出胶囊会短暂抢一次焦点 —— 这是平台约束下的取舍：要可交互就必须获焦。

**C. 本轮同时加的可观测性**

- 按下提亮：收起态/展开态底色在 `TouchType.Down` 切到 `CAPSULE_BG_PRESSED`（`#26374B`），松手恢复 —— 用户不用看日志就能判断「事件有没有进来」。
- `hilog.info(DOMAIN=0, TAG='FishNoteCapsulePage', 'touch type=%{public}d allowTap=%{public}s', …)`；根 Stack 另有一条 `root touch down`（区分「事件没到窗口」与「到了窗口但页面没处理」）。抓取：`hdc shell hilog | grep FishNoteCapsule`。

**D. 待验证（用户重 build 后）**

1. 光晕是柔和外发光（跟随胶囊轮廓），不再是矩形色块；「记录中」时呼吸、其余状态静止。
2. 轻点收起胶囊：立刻提亮 → 展开动画 300ms；按住拖动：不展开，跟手且松手落点正确。
3. 展开态「×」完整可点，收起动画结束后窗口才缩回。
4. 若仍点不动：抓 `hilog` 看有没有 `FishNoteCapsulePage` 的 `touch` / `root touch down` —— 都没有 ⇒ 窗口仍未获焦（记录 `focusOnShow` 实际值与系统版本）；只有 `root touch down` ⇒ 事件到了但命中判定/层级有问题。

### 17.6 真机第三轮：焦点已修但仍点不动 —— 真因是页面命中链（2026-10-28 09:1x）

用户重 build 后：光晕正常了（柔和外发光），AI 也在跑（胶囊「分析中 · 100 · 17」），但**依旧无法拖拽点击**（原话「光晕正常了，但是依旧无法拖拽点击」）。

**A. 排除项**

| 检查 | 结论 |
|---|---|
| 窗口是否重复创建、两个浮窗叠压 | `window/FloatCapsule.ets:367` 幂等守卫，只有一个窗口 |
| `enabled(false)` / 组件被禁用 | 页面无此设置 |
| 焦点 | 已 `focusOnShow: true` + `setWindowTouchable/Focusable(true)`；且 Build#1（旧的 `if` 二选一页面）触摸是通的 ⇒ 窗口本身能收事件 |
| git 版本对比 | 页面与窗口模块都是 untracked 新文件，无法 diff 旧实现；`build/default/intermediates` 是 10-26 的旧产物，不可用 |

**B. 真因：两个状态视图常驻 + `HitTestMode` 的兄弟阻塞语义**

旧页面用 `if (expanded) 二选一`，任何时刻只有一棵子树在树上 ⇒ 能点（且 `startMoving` 在 Down 触发导致「点击过于敏感」）。新页面为了做交叉淡入，让收起/展开两个固定尺寸视图**常驻 Stack**，只用 `opacity/scale` 切换：

- 官方《交互基础机制说明》：`HitTestMode.Default`（未显式配置时的默认值）——「自身如果命中会阻塞兄弟组件，但是不阻塞子组件」；而 `HitTestMode.None` 只保证「自身不接收事件、不阻塞兄弟与子组件」，**它的后代仍会参与触摸测试**。
- 于是收起态下：`expandedView` 根虽然是 `None`，但它里面那些默认 `Default` 的普通容器（活动卡、最近列表、按钮行）仍然命中并**阻塞兄弟节点**（下方的 `collapsedView`）⇒ 落在胶囊上的按压被不可见的卡片子树吞掉，页面收不到 Down ⇒ 表现为「看得见、点不动、拖不动」。
- 证据链吻合：Build#1（单子树）可点 → Build#2（改 `focusOnShow:false`）死 → Build#3（焦点修好、但仍双子树常驻 + `None`）仍死。

修复（不要用 `if`，会丢掉交叉淡入）：

```ts
// 收起态根：展开时让整棵收起子树退出触摸测试
.hitTestBehavior(this.expanded ? HitTestMode.BLOCK_DESCENDANTS : HitTestMode.Default)

// 展开态根：未展开时让整棵卡片子树退出触摸测试
.hitTestBehavior(this.expanded ? HitTestMode.Default : HitTestMode.BLOCK_DESCENDANTS)
```

`HitTestMode.BLOCK_DESCENDANTS`（API 20+）：**自身不响应触摸测试，并且所有后代也不响应，但不影响祖先/兄弟** —— 正好是「非激活态整棵子树退出命中链」的语义，且保留 `opacity/scale` 动画。等价替代（也可用）：给非激活态套 `Visibility.None`，或 `if` 切换子树，但前者会打断淡出动画、后者做不了交叉淡入。

**C. 本轮补的输入链路可观测性**

| 位置 | 内容 |
|---|---|
| 窗口层 | `win.on('windowEvent')` 记录最近窗口事件；`createCapsule` / `showCapsule` 后调 `win.isFocused()` 记录焦点 |
| 页面 | `TouchType.Down` 时 `touchTick += 1` 并写 `AppStorage['fishCapsuleTouchTick']`（另保留 `hilog` 每次触摸） |
| 诊断出口 | `getCapsuleRectText()` 末尾追加 ` f=<0|1> e=<最近窗口事件> t=<页面触摸次数>`，设置页「自动记录 → 诊断 → 链路诊断 → 胶囊矩形」一行即可看到 |

判读：**`t` 不涨 = 事件没到页面**（窗口没焦点/事件没分发）；**`t` 涨但仍无反应 = 页面命中/层级问题**；`f=0` 直接说明窗口没获焦。

**D. 待用户在 DevEco 重 build 验证**

1. 轻点收起胶囊：立即提亮 → 300ms 展开；按住拖动：不展开、跟手、落点正确。
2. 展开态：`×` 可点，三个按钮（确认今日记忆/暂停 1 小时/打开）可点并跳转。
3. 收起后再次点击/拖动均正常（证明两态切换后命中链正确恢复）。
4. 若仍异常：看设置页「胶囊矩形」那一行 —— `t=0` 与 `t>0` 指向完全不同的故障面；同时 `hdc shell hilog | grep FishNoteCapsule` 抓 `touch` / `root touch down` / `windowEvent` 三类日志。

### 17.7 真机第四轮：拖动抽搐 + 贴边展开/收起位置跳变（2026-10-28 11:5x）

用户原话（附 15.7MB 录屏）：「能够点击了，但是拖动会导致悬浮窗大范围的抽搐、闪烁，而且悬浮窗临近边缘是，展开再关闭悬浮窗会导致缩小状态的悬浮窗位置发生移动，然后会闪现到原位置」。VM 内没有 ffmpeg/ffprobe，无法抽帧，按文档 + 代码定位，两个故障各有独立成因。

**A. 拖动抽搐 = 用了窗口相对坐标做屏幕坐标**

`TouchObject.screenX/screenY` **自 API 10 起废弃**，官方语义是「触摸点在**当前应用窗口坐标系**中的坐标（vp）」；真正的屏幕坐标是 `displayX/displayY`（API 10+，「触摸点在当前应用屏幕坐标系中的坐标」，vp）。拖动公式 `新位置 = 窗口起点 + (当前坐标 - 按下坐标)`：窗口一移动，窗口相对坐标反向变化 ⇒ 正反馈振荡（幅度可达几十~上百 vp）＝「大范围抽搐、闪烁」。

修复：`pages/FloatCapsule.ets` 的 `handleTouch` 改用 `t.displayX / t.displayY`，再 `getUIContext().vp2px(...)` 送窗口层（`moveWindowTo` 单位 px）。

**B. 贴边展开再收起 = 窗口尺寸瞬变与页面动画不同步**

`applyCapsuleGeometry(expanded)` 以「内容中心」为锚点并 `clampPos` 夹回屏内（margin 8vp）。贴边时展开态被夹回，展开窗中心 E ≠ 收起窗中心 C，差 S = C − E（横/纵最多各 50/66vp）。原收起流程：先写 `expanded=false` → 页面在**仍是展开尺寸**的窗口里播 300ms 动画，胶囊最终停在展开窗中心 E → 330ms 后窗口缩回并移到 C ⇒ 视觉上「胶囊先移动一段、再闪现回原位」。

修复（窗口算 S、页面补偿）：

| 层 | 改动 |
|---|---|
| 窗口 `window/FloatCapsule.ets` | 新增 `CAPSULE_SHIFT_X_KEY='fishCapsuleShiftXvP'` / `CAPSULE_SHIFT_Y_KEY='fishCapsuleShiftYvP'` / `CAPSULE_GEOMETRY_TICK_KEY='fishCapsuleGeometryTick'`；`pxToVp()`、`ensureAnchor()`、`capsulePosFor(expanded)`、`publishAnimShift()`（S = 收起中心 − 展开中心，写两个 key）；`applyCapsuleGeometry` 先 `publishAnimShift()` 再 `Promise.all([resize, moveWindowTo])`，落位后递增 geometry tick；拖动结束时也重算 S（展开态被拖动后锚点变了） |
| 页面 `pages/FloatCapsule.ets` | `@StorageProp('fishCapsuleExpanded') @Watch('onExpandedChanged')` + `@StorageProp('fishCapsuleGeometryTick') @Watch('onGeometryTick')`；补偿值**直接读 AppStorage**（`fishCapsuleShiftXvP/YvP`）而不是 `@StorageProp` 字段——同一批 AppStorage 写入时字段值不保证已在 `@Watch` 回调里同步；`@State animShiftXvP/YvP` 作用在根 Stack `.translate()`：展开时先瞬移 S 再 `animateTo` 归 0，收起时 0→S，动画结束后归零 |
| 拖动 | `moveWindowTo` 合并：`dragMoveBusy + dragHasPending + pendingX/Y`，一次只发一个请求，回来若有新目标再发；`endCapsuleDrag` 收尾补一次最终落点 |
| 展开瞬变 | `resize` 与 `moveWindowTo` 从串行 await 改为并发，少让出 1–2 帧 |

判读：非贴边时 S=0（两个状态同心），补偿自动跳过；贴边时胶囊在屏幕上「原地不动」，只有透明窗口在变尺寸。收起端除了 `geometry tick` 兜底，页面还会在与窗口层同一个 `CAPSULE_EXPAND_ANIM_MS + 30ms` 定时点清零补偿——窗口缩回与内容归位必须落在同一帧，否则会出现「窗口已回到 C、内容还偏 S」的单帧闪现。

**C. 待用户在 DevEco 重 build 验证**

1. 按住拖动：跟手、不抽搐、不闪烁，落点与手指一致（松手不回弹）。
2. 拖到屏幕边缘 → 展开 → 收起：胶囊不再「先移动再闪现」，全程停在同一点。
3. 非贴边展开/收起：与上一版观感一致（无额外位移）。
4. 快速连点 + 拖动混合操作：不叠加动画、不漂移（geometry tick 会兜底清零）。

---

## 18. 后台保活加固（2026-10-28）

> 起因：用户反馈「后台保活手段还不够稳定」，要求查官方文档找更多保活方式（模拟定位、任务保持、数据传输、下载任务等）。
> 调研：`docs/aegis/research/2026-10-28-keepalive/`（01 长时任务谱系与准入矩阵 / 02 非长时任务类机制全集 / 03 现有实现脆弱点审计）。

### 18.1 结论：平台只有四类后台任务，没有第五种「保活 API」

| 机制 | 官方能力 | 对本项目 |
|---|---|---|
| 长时任务 ContinuousTask | 11 种类型；仅 2in1 的 TASK_KEEPING 免 ACL；DATA_TRANSFER 要求实况窗进度、首更超 10 分钟即取消 | 2in1 主路径；非 2in1 结构性受限 |
| 短时任务 TransientTask | 单次 ≤3 分钟（低电 1 分钟）、日配额 10 分钟、同时 ≤3 个、仅前台/onBackground 申请 | 退后台瞬间的缓冲 |
| 延迟任务 WorkScheduler | 最小 2h（按活跃分组）、单次回调 2 分钟、独立 Extension 进程、不能续长时任务 | P1 兜底自检/提示 |
| 代理提醒 ReminderAgent | 到点只发通知、不执行代码 | 日终确认提醒 |

- **「模拟定位」不是保活手段（证伪）**：官方入口是 hdc `testhelper enable-location-mock` / `set-mocked-locations`，`Location.isFromMock`（26.0.0）只是标记字段，不改变进程调度；用它撑 `MODE_LOCATION` 属伪造业务，命中「恶意保活」违规条款。
- **「下载任务」不能借来保活**：官方原文「在数据传输时，若应用使用 `@ohos.request` 托管给系统，即使申请 DATA_TRANSFER 的后台任务，应用退后台时还是会被挂起」。
- **被低估的官方杠杆**：《组件启动规则》原文——「对于 2in1 和 Tablet 设备：从 API version 18 开始，如果应用已创建在前台显示的悬浮窗，当该应用退至后台时，无需校验 BACKGROUND 权限也可以拉起其他 Ability。」⇒ 胶囊可见本身就是保活资产。
- **没有任何机制保证「进程被杀后自动重启并继续采集」**：延迟任务回调跑在独立 Extension 进程、单次 2 分钟上限、且 Stage 长时任务仅 UIAbility 可申请。

### 18.2 现状实现的 16 条失效路径（详见 03-audit.md）

最关键的 5 条：

1. 手机/平板 DATA_TRANSFER：业务类型不符（截屏 + AI ≠ 数据传输）+ 首更超 10 分钟取消（API26 原因码 12）；现有 8 分钟 `stop+start` 是「重置首更」而非进度更新。
2. 系统取消后 2 秒就自动重申请 —— 命中官方违规边界「系统取消/暂停后不得立即再次申请」。
3. 用户划掉长时任务通知（`USER_CANCEL_REMOVE_NOTIFICATION=3`）＝系统停止长时任务；旧实现「永不自动拉起」且无引导。
4. 胶囊显示失败只打日志、无重试；胶囊不可见 ⇒ 进程失去「前台状态」与 2in1 拉起豁免。
5. 诊断缺口：Web 从不解析 `memoryEngine`；`continuousRunning / cancelReason / suspendState / capsuleVisible / capsuleShowFailCount` 都拿不到。

### 18.3 本轮改动（P0）

| 层 | 改动 |
|---|---|
| 长时任务状态机 `MemoryEngine.ets` | 取消分类：用户取消（1/3）→ `userStopped`，不自动拉起；系统取消 → `scheduleContinuousRetry` 线性退避（60s×N，上限 10 分钟，会话 3 次，超限报 `continuous_retry_exhausted`）；2in1 只申请 `TASK_KEEPING`、**删除 30 分钟周期续签**；仅 DATA_TRANSFER 保留 8 分钟续签；suspend → `engineSuspended` 暂停采集，active 恢复 |
| 短时任务 | `requestTransientTask()/cancelTransientTask()`：退后台（`setMemoryPageVisible(false)`）申请一次；回前台/停引擎/超时回调取消；`transientTaskActive/transientQuotaMs` 上报 |
| 胶囊自愈 | 看门狗每 30s 检查「后台 + 胶囊未显示」→ 重试 show，最多 5 次/会话；`capsuleShowFailCount` 上报 |
| 锁屏/息屏 | `isScreenOffNow()` 读 `display.getDefaultDisplaySync().state === STATE_OFF` → 跳过这一拍（`screenOffSkips` 计数）；`1400003` 也只计数不污染错误态 |
| 被杀感知 | `EntryAbility.onCreate` 读 `launchParam.lastExitReason / lastExitMessage` → AppStorage `fishLastExitReason` |
| Web 诊断 | `MemoryNativeStats` 增加 14 个可选保活字段；设置页「链路诊断」新增一行：保活任务 / 短时任务 / 锁屏跳过 / 重申请次数 / 用户停止 / 系统挂起 / 胶囊失败 |

### 18.4 待真机验证（DevEco 重 build）

1. 2in1 退桌面 10 分钟：设置页显示「保活任务 已注册（计算任务）」，帧数持续增长。
2. 划掉长时任务通知：胶囊变「已暂停」、诊断出现「已由用户停止」，且**不会自动重申请**（重开应用后恢复）。
3. 亮屏锁定/合盖期间：`锁屏跳过` 计数增长，不产生无意义帧。
4. 断网/弱网 10 分钟：`重申请` 不出现；恢复后连续增长。
5. `memoryStats` 里 `continuousRunning / cancelReason / suspendState / transientQuotaMs` 均有值。

### 18.5 明确不做 / 不做假设

- 不做模拟定位、静音播放、假蓝牙等「伪造业务」保活（违规，可能被禁用长时任务）。
- 不用 `@ohos.request` 常驻下载续命（托管任务同样被挂起）。
- 手机/平板不承诺 7×24 无感采集：需受限 ACL `KEEP_BACKGROUND_RUNNING_SYSTEM`；未获批时 DATA_TRANSFER 降级有合规隐患，后续需产品级预期管理。
- 延迟任务兜底（每 2h 自检 + 通知）尚未实现（P1，需新增 `WorkSchedulerExtensionAbility` 与 `extensionAbilities` 配置）。

### 18.6 真机第二轮：胶囊消失 / 记录模式抖动 / 必须手动恢复（2026-10-28 下午）

用户反馈：「原生采集的稳定性还是不够，胶囊浮窗消失、记录模式切换成兼容模式的事情时常发生，但只要回到应用界面并点击重新尝试拉起原生识别立刻就会恢复正常。」

**根因（三条叠加）**

1. **配置下发 = 重启引擎**：Web 每次 `syncNow` 都会 `pushMemoryConfig(...)`（回前台 `visibilitychange`、每个 `analyzed/failed` 事件、设置页操作都会触发）；原生 `applyMemoryConfig` 收到配置后**无条件** `stopMemoryEngine()` → `startMemoryEngine()`。于是每次回前台都会：销毁悬浮窗 → 注销长时任务 → 清采集定时器 → 重新申请。任何一次 stop 与「退后台显示胶囊」的竞态，都会留下「胶囊没/引擎停」的状态。
2. **引擎停了没人拉起**：`onAppForegroundMark` 只调 `setMemoryPageVisible(true)`，而该函数在 `!engineRunning` 时直接 `return`；`EntryAbility.onForeground` 也只写 AppStorage。Web 侧同样没有健康检查——于是只能靠用户去设置页点「重新尝试拉起原生」。
3. **旧管线误导**：设置页把「旧截图管线（兼容）」放在诊断区，用户会把它理解成「记录模式被切成兼容模式」（实际旧管线只在记忆采集关闭时才跑）。

**修复**

| 层 | 改动 |
|---|---|
| 原生 `MemoryEngine.ets` | 新增 `runningConfigVersion`：`startMemoryEngine` 成功时记录、`stopMemoryEngine` 时清空；`applyMemoryConfig` 先算 `configHashOf(raw)`，**`cfg.enabled && engineRunning && runningConfigVersion === incoming` 直接返回 ok（不重启）** |
| 原生自愈 | 新增导出 `resumeMemoryEngine(ctx)`：配置启用而引擎没跑 → `startMemoryEngine`；在跑 → 只体检长时任务/胶囊/统计。`EntryAbility.onForeground` 直接调用（不等 Web 桥） |
| Web 自愈 | `MemoryStoreApi.ensureEngine()`（重下发配置 + 刷新统计；内容不变时原生不重启）+ `startMemoryHealthWatch()`：每 45s + 回前台各一次，发现「统计拿得到但 `running=false`」就自动恢复（20s 内不重复、toast 60s 节流、mock 模式跳过） |
| UI | 状态行改为「已开启 · 引擎未运行（自动恢复中）」+「恢复原生采集」按钮；旧管线标题改为「旧截图管线（仅记忆关闭时兜底）」 |

**待真机验证**

1. 反复切前台/后台 10 次：胶囊不再闪、长时任务不反复注销（诊断里 `cancelReason` 不应出现成串 `system_cancel`）；`configVersion` 不变时应无 `stopped/started` 事件。
2. 后台锁屏 30 分钟后回来：统计仍 `running=true`，帧数补上（自愈生效）。
3. 模拟引擎停止（划掉长时任务通知/强停进程后回前台）：应自动恢复，无需点按钮；失败时按钮仍在。
4. 设置页诊断：`保活任务 已注册（计算任务）` 长期稳定。

### 18.7 真机第三轮：设置页「原生采集未启用」误报 + 胶囊常驻（2026-10-31）

用户反馈（原话）：「现在还是时常会出现这样的问题，提示原生采集未启用，但是我只要点击一下重试就会启用成功，能不能再想办法提升一下这个的稳定性，任何人保证悬浮窗的稳定性与常驻，出现异常的时候可以在悬浮窗上提示。」

**根因（UI 串线，不是引擎真的没跑）**

- 设置页「保活状态」块读的是**旧截图管线**的状态：`captureCollector.getKeepaliveStatus()`（`nativeMode=false` → `'web'`），但外层门控用的是**记忆设置** `settings.enabled`。
- 记忆采集开启时，`App.tsx` 不再启动旧采集器 ⇒ `nativeMode` 永远为 `false` ⇒ 该行永远显示「原生采集未启用，已降级为页面内定时，切到后台即暂停」。
- 「重试原生采集」按钮调的是旧管线的 `restartKeepalive()`（重启旧原生采集器），与记忆引擎无关；点完 `nativeMode=true`、文案恢复正常，于是用户以为「点一下就好了」。

**修复**

| 层 | 改动 |
|---|---|
| 设置页 `CaptureSection.tsx` | 「保活状态」改为二分支：记忆开启 → 用 `useMemoryStore.stats` 渲染真实引擎状态（运行中 / 未运行 + 立即恢复；保活任务 计算任务·数据传输·未注册；悬浮窗 显示中·待命；重试次数；最近错误）；记忆关闭 → 保留旧管线心跳块（文案注明「此处显示旧截图管线」） |
| 原生 `MemoryEngine.ets` | 新增 `capErrorLabel(reason)`：`setCapError` 的胶囊 label 从固定「异常」改为具体人话（`auth/401/403→Key 需重填`、`404→接口地址错`、`429→调用太频繁`、`400/422→模型不支持图`、`config/missing_baseurl→配置未下发`、`timeout/socket→网络超时`、`schema→返回格式错`、`empty→模型无返回`、`img_missing→截图不可用`、`screenshot→截图无权限`、`continuous→保活失败`、兜底「异常」）——收起态胶囊即可看到异常原因 |
| 原生 `MemoryEngine.ets` | 新增 `export superviseMemoryEngine(ctx)`：配置启用而引擎没跑 → `startMemoryEngine`；在跑且后台态胶囊不可见 → `showEngineCapsule`；长时任务未注册且非用户停止/非挂起 → `ensureContinuousTask` |
| `pages/Index.ets` | 新增 `MEM_SUPERVISOR_MS = 20_000` 与 `memSupervisorTimer`：`aboutToAppear` 启动、`aboutToDisappear` 清理，每 20s 调 `superviseMemoryEngine(shellContext)`。这样即使引擎被停/胶囊窗口被杀，页面定时器仍会把它拉回来（页面定时器随进程前台状态运行；胶囊存在时进程即前台） |

**待真机验证**

1. 设置页不再出现「原生采集未启用，已降级为页面内定时」；记忆开启时显示「原生引擎运行中 · 保活任务 · 悬浮窗」。
2. 退后台 30 分钟后回来，引擎/胶囊应自动在位（引擎停了 20s 内被监督拉起）。
3. AI 报错时收起胶囊显示具体原因（如「Key 需重填」），点开看详情。
4. 「立即恢复」按钮应恢复记忆引擎（不再启动旧采集器）。
