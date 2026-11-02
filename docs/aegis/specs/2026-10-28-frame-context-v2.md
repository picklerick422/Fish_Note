# Spec：帧级上下文窗口 frame-v2 —— 让每一帧知道「刚才在做什么」

Date: `2026-10-28`
Status: `designed`（设计定稿 · 未实现；原生侧属第二期）
Kind: `spec`（原生帧级 AI 契约变更 + Web prompt/schema/类型小改；不改 L1 切分）

依据文档：
- `docs/aegis/specs/2026-10-27-auto-record-redesign.md`（§5.3 前台应用诚实边界、§5.5 帧级 prompt frame-v1、§6 事件块/段）
- 本文所有行号为 2026-10-28 实测，文件为：`harmony/entry/src/main/ets/memory/MemoryEngine.ets`（3159 行）、`harmony/entry/src/main/ets/memory/MemoryStore.ets`（1689 行）、`app/src/ai/memoryPrompts.ts`（383 行）、`app/src/lib/memory/aggregate.ts`（1179 行）、`app/src/lib/memory/episodes.ts`（687 行）、`app/src/types/memory.ts`（466 行）、`app/src/lib/memory/config.ts`（164 行）

## 0. 结论摘要

1. 现状：每一帧都是「一张图 + 静态 prompt」独立分析，模型不知道上一帧在做什么；同一件事的 `activity`/`category` 逐帧漂移，L1 按 `(activity, category, 时间间隔)` 切块（`aggregate.ts:248-253`），上游一抖块就碎——这就是「时间线很杂很乱」的根因。
2. 改动：在原生帧级调用的 user 文本里注入「最近 ≤6 条已分析结果」的纯文本摘要（N 默认 6、上限 8），图片仍单张且放最后；prompt/schema 增 `topic`/`continued`（**可选字段，不进 required**）。
3. 不碰：采集、变化检测、预算记账、L1 切分、段级 prompt（段级上下文属 Web 二期，另立 spec）。
4. 成本：约 150–200 输入 token/帧（同一任务折叠后 100–150），典型工作日 +23k–60k token/天（1.2M 预算的 2%–5%）；超预算自动降到 3 帧 → 0 帧。
5. 退路：`ai.frameContextFrames=0` 即恢复 v1，**只改 Web 下发的 config，不换 HAP**；版本错配的所有组合都自动降级（§2.8），无数据迁移。
6. 预期：同任务连续帧 topic 一致率 ≥80%，L1.5 Episode 数降 ≥30%；**L1 块数不变**（见 §4.3 口径修正）。

## 1. 现状与问题

### 1.1 帧分析链路（一条链上的 6 个接点）

| # | 环节 | 代码位置 | 事实 |
| --- | --- | --- | --- |
| 1 | 采集 + 变化检测 | `captureOnce` `MemoryEngine.ets:1818`；变化帧编码 `:1951` | 最长边 1280、JPEG q82（`:116-117`），直接拼 `data:image/jpeg;base64,` |
| 2 | 入队 | `:2004-2017`（`AiTask` → `aiQueue`） | 队列上限 8（`AI_QUEUE_LIMIT:166`），溢出/超预算转 pending 帧卡（`:1977`、`:1988-1996`） |
| 3 | 串行 worker | `aiWorkerLoop` `:1725-1743`（`:1732` `shift()`） | 单线程串行，无并发上下文 |
| 4 | 预算门 | `analyzeTask` `:1653-1728`（`:1660-1664`、`:1665-1674`）+ `hasBudget` `:896` | 超预算该帧退回 pending，不调模型 |
| 5 | 模型调用 | `callModelOnce` `:1461-1534` | 见 §1.2：单条 user、无 system、无历史 |
| 6 | 解析/校验/落库 | `parseChatResponse:1232`、`checkAnalysis:1320-1410`、`finalizeAnalyzed:1592-1618` | 校验通过后写 L0（`:1598`），`promptVer: cfg.version`（`:1594`） |

### 1.2 当前 messages 长什么样（真实代码）

`callModelOnce` 手工拼 body（`MemoryEngine.ets:1465-1469`），有效结构等价于：

```json
{
  "model": "…", "temperature": 0.x, "max_tokens": 700,
  "messages": [{
    "role": "user",
    "content": [
      { "type": "text", "text": "<cfg.ai.prompts.frame 全文>" },
      { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,…" } }
    ]
  }]
}
```

事实（逐条已核）：
- **没有 system 消息**，prompt 作为 user content 的第一个 text part 下发。
- **没有任何历史**：`messages` 数组长度恒为 1。
- 图片是完整 dataURL（`Base64Helper` 编码，`captureOnce:1951`）。
- 预算记账在 HTTP 2xx 之后（`:1499-1500`，用 `usage.total_tokens`，`parseChatResponse:1242`）。

### 1.3 问题定性：上游每一次抖动都被下游放大

模型每帧的输入只有「静态 prompt + 当前图」，帧间语义连续性只能靠单图猜，典型漂移：

- 同一件事读文档：滚动/切标签 → `activity` 从 `reading` 漂到 `browsing`，`title` 从「读自动记录设计」漂成「浏览网页」；
- 聊天窗口讨论完方案切到 IDE：单帧看不出「刚才在聊什么」，`title` 只能写「写代码」，`category` 可能从「沟通」翻到「开发」；
- 切回旧窗口：单帧无法区分「回到之前的任务」还是「新任务」。

下游放大链路：
1. `groupFrames`（`aggregate.ts:235-262`）的断开条件（`:248-253`）= `kind==='boundary'` \|\| `gapMs>=5min` \|\| `frame.activity!==prev.activity` \|\| `frame.category!==prev.category` \|\| `spanMs>=15min`——**不含 topic/continued**，所以上游一抖就断块；
2. L1.5 Episode（`episodes.ts`）靠 `sigSim`（`:285`）相似度把碎块重新粘回去，但块的 `title`/`label` 已碎，粘回来也是两段不同标题；
3. 用户看到的时间线 = 一串同任务碎片。

结论：修复点必须在**帧级输入**。只改段级 prompt 无效——段级拿到的已经是碎块，且 Web 侧段级目前根本没有「前序块上下文」实现（grep `segment-v2|priorContext|前序块` 仅命中 `types/memory.ts:118` 的注释）。

### 1.4 「promptVer」的真实现状（影响版本方案）

- `FRAME_PROMPT_VERSION='frame-v1'`（`memoryPrompts.ts:24`）**当前不下发**：`buildMemoryConfig`（`config.ts:71-121`）只把 `buildFramePrompt()` 的文本塞进 `ai.prompts.frame`（`config.ts:92`），版本字符串从未进 config。
- 原生 L0 的 `model.promptVer` 写的是 `cfg.version`（`MemoryEngine.ets:1594`、`:1622`），即 Web 侧 `stableHash(JSON.stringify(withPause))`（`config.ts:121`）——一段配置内容 hash。改 prompt 文本确实会变，但不可读、无法区分「frame 变了」还是「segment 变了」。
- 除常量定义本身外，唯一硬编码 `'frame-v1'` 的是 mock 桥 `app/src/lib/shellMemory.ts:748`。
- 推论：v1→v2 必须新增**可读版本字段**（§2.8），否则 A/B 只能靠时间戳切分。

### 1.5 运行状态盘点：有没有现成历史可复用

| 状态 | 位置 | 能否复用 |
| --- | --- | --- |
| `aiQueue: AiTask[]` | `:441`（上限 `:166`） | 否，只装待分析任务，成功/失败即 `shift` |
| `capActivity/capActivityMeta` | `:1610-1611` | 否，只存最后一条覆盖值，无列表 |
| `lastHash/lastMean` | 变化检测用 | 否 |
| 帧分析结果的**内存历史** | — | **不存在**：结果只写盘（`appendL0Frame:1598`、`appendMemoryResult:1607`） |
| L0 当天 JSONL | `MemoryStore.ets:1137-1159` | 可以，但 append-only：同 id 先写 pending 卡（`:1977`）后写 analyzed 卡（`:1598`）⇒ 回填必须按 id 去重取最后一条 |

线程模型：采集定时器与 AI worker 都在 UI 线程（`MemoryEngine.ets:310` 注释「定时器/回调都在 UI 线程，无需加锁」）⇒ 新 ring buffer 无需锁。

## 2. 方案：滑动窗口上下文注入（帧级）

### 2.1 上下文是什么 / 不是什么

| 是 | 不是 |
| --- | --- |
| 最近 ≤8 条**已分析**帧的纯文本摘要 | 最近截图 / 缩略图 / base64 |
| `HH:mm`、`activity`、`category`、`title`（≤16），有 topic 时附 `〔topic〕` | `detail`（≤40，逐帧更长、解释性文字最容易被带偏）、`entities`、`confidence` |
| 当前帧的「刚才」 | 跨天全量历史、L1 块文本、Episode 文本 |

理由：`title` 回答「这件事叫什么」，是 topic 的天然来源；`detail` 是逐帧解释，6 条 ≈ 100+ token 且噪声大。

### 2.2 行格式与折叠（含对 brief 的两处修正）

```
10:42 | reading | 开发 | 阅读自动记录设计文档〔时间线重构〕
10:47 | coding | 开发 | 修改 callModelOnce 请求体〔时间线重构〕
10:52 | reading | 开发 | 查看 hilog 输出〔日志排障〕
```

- **修正 1（行尾 `〔topic〕`）**：brief 要求「与最近记录同一件事时 topic 必须原样沿用」，但上下文行里若没有 topic，模型无从「沿用」只能重命名，锚定失效。故：该帧 topic 非空且 `topic !== title` 时追加 `〔topic〕`（≈5–10 token/行）；无 topic 时不加。
- **修正 2（折叠键）**：brief 说「同一 app 连续帧可折叠」，但原生 `buildFrameCard`（`:1575`）里 `app` 恒为 `''`、`appSource='none'`（spec §5.3 的诚实边界）——**没有 app 可用**。折叠键改为 `activity|category|topic||title`，连续同键合并为一行：

```
10:42–10:47 | coding | 开发 | 修改帧上下文方案 ×3
```

折叠收益：6 行典型折成 4–5 行，省 20%–30% 上下文 token，且重复行本身对模型无信息增量。

### 2.3 注入位置与拼装

改动点唯一：`callModelOnce` 的 text part（`MemoryEngine.ets:1468`）。

```ts
// 改前（:1468 所在拼装）
'{"type":"text","text":' + JSON.stringify(cfg.ai.prompts.frame) + '},'

// 改后
'{"type":"text","text":' + JSON.stringify(cfg.ai.prompts.frame + '\n\n' + ctxText) + '},'
// image_url 仍是 content 数组最后一项，不动（:1469）
```

`ctxText` 由 `analyzeTask` 传入，**不在 `callModelOnce` 里现取**：
1. 重试期间上下文必须稳定：同一帧的多次尝试（内容层最多 2 次，每次内部还有网络重试）必须看到同一上下文，否则重试结果不可复现；
2. 预算降级（§2.7）在 `analyzeTask` 已能读到 `engineMeta.tokensToday`。

签名变更（3 处，透传即可）：

| 函数 | 现签名 | 新签名 |
| --- | --- | --- |
| `callModelOnce` `:1461` | `(cfg: MemoryConfig, dataUrl: string): Promise<AiOutcome>` | 加第 3 参 `ctxText: string` |
| `callModelWithRetry` `:1537` | `(cfg, dataUrl)` | 加第 3 参 `ctxText: string` |
| `analyzeTask` `:1653` | 内部调用 `:1687` | 在 while 循环**外**算 `ctxText` 再透传 |

图片位置保持最后不改：多模态对「先文后图、图在末尾」的遵循更好，且零改动。

### 2.4 prompt 契约 frame-v2

`buildFramePrompt()`（`memoryPrompts.ts:74-115`）增量（全文见附录 A）：

1. 新增 `【最近记录】`段：说明它只用于判断「延续 / 新任务」，且**不是事实来源**；
2. 输出字段表新增两行（可选字段）；
3. 铁律从 5 条扩到 8 条（新增 6/7/8）。

| 字段 | 类型 | 必填 | 约束 | 缺省语义 |
| --- | --- | --- | --- | --- |
| `topic` | string | 否 | ≤16 字名词短语，去掉「正在/继续」类动词 | 空/缺省 = 未提供 → Web 侧 `topicOfTitle(block.title)` 兜底（已实现，`episodes.ts:234/259`） |
| `continued` | boolean | 否 | 仅在有【最近记录】时有意义；`true` = 延续最近一条 | 缺省视为 `false`/未知（原生不补默认值） |

新增铁律（接 frame-v1 的 5 条）：
6. 【最近记录】只是上下文，不是事实来源；与当前帧冲突时**一律以当前帧为准**。
7. 同一件事 → `continued=true`，且 `topic` **逐字沿用**最近记录行尾〔〕里的词；换了任务 → `continued=false`，`topic` 重新起。
8. 不得复述【最近记录】里在当前帧没出现的内容（防止把上文当画面写进 `detail`）。

### 2.5 schema 兼容：topic/continued **不进 required**（方案 A，推荐）

关键代码约束（`checkAnalysis` `:1320-1410`）：
- `required` 缺失 → `missing_<key>` 直接丢弃（`:1326-1333`），而此时预算**已扣**（2xx 记账在 `:1499-1500`）⇒ 一次漏字段 = 一帧白花；
- `properties` 缺值放行（`:1343-1345` 直接 `continue`）；类型分支支持 string/number/**boolean**/array（`:1346-1365`）；
- 注释 `:1334` 写「类型/枚举/maxLength」，但代码**没有 maxLength 分支** ⇒ `topic` 的 ≤16 必须由原生 `clipText` 收敛（照 `:1382` 对 title 的做法），不能指望 schema。

**方案 A（推荐）**：两字段只进 `properties`，`required` 不变。
- Web `buildFrameSchema()`（`memoryPrompts.ts:117-136`）：properties 加 `topic:{type:'string',maxLength:16}`、`continued:{type:'boolean'}`；`required`（`:120`）保持 7 字段不动。
- 原生 `checkAnalysis` 新增：`topic = clipText(recStr(rec,'topic',''),16)`，**非空才写**；`continued` 仅当 `typeof v === 'boolean'` 才写；`FrameAnalysis` 字面量（`:1399-1407`）加两个可选字段。
- `defaultFrameSchema()`（`MemoryStore.ets:763-780`，Web 未下发 schema 时的兜底）同步加两项 properties，`required` 同样不动。
- 失败语义：字段缺失 = **无增益**，不丢帧。这是不选 required 的核心。

**方案 B（不推荐）**：进 `required` + 原生在必填检查前补默认值。拒绝理由：`checkAnalysis` 是「配置即契约」的唯一守门人（注释 `:1316-1319`「绝不编造帧内容」），替模型补值即编造；且 required 失败计入 `schemaFailStreak`，连续 3 次触发 `SCHEMA_FAIL_LIMIT=3`（`:135`）熔断。

### 2.6 原生 ring buffer

```ts
// 新增（interface 放 :266 附近；常量放 :110-176 常量区尾部；状态放 :441 附近）
interface FrameCtxItem {
  frameId: string
  tsMs: number
  dateKey: string
  hhmm: string          // 复用现成 hhmmOf(ts) :1560
  activity: string
  category: string
  title: string
  topic: string         // '' = 无
  continued: boolean
}
const FRAME_CTX_MAX: number = 8        // 内存上限 = 可注入上限
const FRAME_CTX_SHORT: number = 3      // 预算紧张
let frameCtxRing: FrameCtxItem[] = []
```

| 动作 | 位置 | 规则 |
| --- | --- | --- |
| 写入 | `finalizeAnalyzed`（`:1592`）`appendL0Frame`（`:1598`）成功之后 | `pushFrameCtx(task, analysis)`；写入后裁剪到 ≤8（超则 `shift()`） |
| 不写入 | still 卡（`:1884-1900`，无 `frame` 字段、不调模型）、skipped（`:1925-1936`）、failed（`:1620`）、`activity==='idle'`（与 `aggregate.ts:405` 过滤口径一致） | — |
| 读取 | 新增 `buildFrameContextText(cfg)` | 返回带段头的文本；空环返「（暂无最近记录）」占位 |
| 回填 | 新增 `backfillFrameCtx(ctx)`，在 `startMemoryEngine`（`:2523`）里 `engineMeta = readMemoryMeta`（`:2550`）与 `ensureDayRollover()`（`:2551`）之后、`aiQueue = []`（`:2569`）之前调用 | `readL0Frames(ctx, todayKey)`（`MemoryStore.ets:1146`）→ 过滤 `state==='analyzed' && frame!==undefined && activity!=='idle'` → **按 frameId 去重取最后一条**（append-only：pending 卡在前、analyzed 卡在后）→ 按 tsMs 升序取尾部 8 条 |

边界与成本：
- 当天 L0 最多约 2×帧数行（10h@60s ≈ 600 帧 ≈ 1200 行，~1–2MB），启动读一次；仅在 `ai.frameContextFrames > 0` 时执行。
- 跨天：`ensureDayRollover`（`:839`）不清理 ring（允许跨零点任务延续）；格式化时 `dateKey !== 今天` 前缀 `昨·`（`23:58` → `昨·23:58`）。
- 进程被杀/重启：回填覆盖，无持久化需求（§3.1 说明为什么不写盘）。

### 2.7 频控与成本

单行 token（中英混排按 2–3 token/汉字、英文词 1–2 估）：

| 行形态 | token |
| --- | --- |
| `10:42 \| reading \| 开发 \| 阅读自动记录设计文档〔时间线重构〕` | 30–38 |
| 无 topic 行 | 22–28 |
| 折叠行（`10:42–10:47 \| … ×3`） | 24–30 |
| 6 行 + 段头（【最近记录】/【当前帧】） | **150–200** |
| 折叠后 4–5 行 | 100–150 |
| 空环占位 | ~15 |

日增量（默认 `dailyCalls=600` / `dailyTokens=1_200_000`，见 `app/src/types/memory.ts:332-333` 默认设置）：

| 场景 | 帧级调用/天 | 增量 token/天 | 占 1.2M |
| --- | --- | --- | --- |
| 轻度（3–4h 活跃） | 60–100 | +9k–20k | 0.8%–1.7% |
| 典型工作日 | 150–300 | +23k–60k | 2%–5% |
| 拉满（600 次） | 600 | +90k–120k | 7.5%–10% |

（brief 的「+3–7k/天」对应约 30–60 次折叠后调用；按 60s/帧理论上限 1440 帧/天并不成立——实际被 `dailyCalls` 与变化检测卡住。）

与预算的关系：`hasBudget`（`:896`）只看 `callsToday`/`tokensToday`；上下文增量经 `usage.total_tokens`（`:1242`）记账（`:1499-1500`）**自动计入**，无需新增计数，但会**提前触发 token 预算**把帧退回 pending。故按剩余预算降级：

```ts
function ctxWindowFor(cfg: MemoryConfig): number {
  const n: number = Math.min(FRAME_CTX_MAX, Math.max(0, cfg.ai.frameContextFrames))
  const budget: number = cfg.budget.dailyTokens
  if (budget <= 0 || n <= 0) return n
  const ratio: number = (budget - engineMeta.tokensToday) / budget
  if (ratio <= 0.05) return 0          // 不注入 → body 等价 v1
  if (ratio <= 0.20) return Math.min(n, FRAME_CTX_SHORT)
  return n
}
```

`0` 时仍下发 v2 prompt 但去掉【最近记录】段（v2 prompt 已写明「没有最近记录时按当前帧独立分析」）。

### 2.8 版本、兼容与迁移

新增两个 config 字段（`MemoryConfig.ai`，`types/memory.ts` 与 `MemoryStore.ets:66`）：

| 字段 | 类型 | 缺省 | 语义 |
| --- | --- | --- | --- |
| `frameContextFrames` | number | `0` | 0–8；**0 = 关闭（v1 行为）**。缺省 0 是刻意选择：旧 Web 不下发该字段 ⇒ 新原生自动保持 v1 |
| `framePromptVer` | string | `''` | 空 = 回退到 `cfg.version`；非空 = 直接写进 L0 `model.promptVer` |

- 原生 `parseMemoryConfig`（`MemoryStore.ets:810`）解析：`numOf(aiRec,'frameContextFrames',0)` 夹到 0–8；`strOf(aiRec,'framePromptVer','')`。
- `finalizeAnalyzed`/`finalizeFailed` 的 `promptVer`（`:1594`/`:1622`）改为 `cfg.ai.framePromptVer !== '' ? cfg.ai.framePromptVer : cfg.version` ⇒ 新数据 L0 直接显示 `frame-v2`，旧数据仍是 hash（兼容）。
- Web：`FRAME_PROMPT_VERSION`（`memoryPrompts.ts:24`）→ `'frame-v2'`；`buildMemoryConfig`（`config.ts:71`）ai 段写 `frameContextFrames: 6`、`framePromptVer: FRAME_PROMPT_VERSION`；`version` hash（`config.ts:121`）随内容自动变。

版本错配矩阵（**全组合安全，无需迁移**）：

| Web | 原生 | 结果 |
| --- | --- | --- |
| 新 | 新 | 全量：注入 + topic/continued 落 L0 |
| 新 | 旧 | 旧原生不读新字段、不注入；旧 `checkAnalysis` 用新 schema 校验但构造 7 字段字面量（`:1399-1407`）⇒ topic 静默丢失 ⇒ 等价 v1，不报错不丢帧 |
| 旧 | 新 | 旧 config 无两字段 ⇒ `frames=0`、`promptVer` 回退 hash ⇒ 不注入；旧 prompt 无 topic 规则 ⇒ 等价 v1 |
| 新 | 新（随后回滚） | `frames=0` + 回 v1 prompt 文本 ⇒ 立即 v1，HAP 不用重装 |

- 数据迁移：**无**。旧 L0 卡无 topic/continued；`parseFrameAnalysis`（`MemoryStore.ets:1124`）需容忍缺省；`EventBlock.topic` 缺省时 `episodes.ts:259` 的 `(block.topic ?? '').trim() \|\| topicOfTitle(block.title)` 已兜底（**已实现，不改**）。
- 上线顺序：先发 Web（携带 `frames=6`，旧原生忽略）→ 再发 HAP。反向（先 HAP）也安全（旧 Web 不下发 → 保持 v1）。

### 2.9 失败与隐私

| 场景 | 处理 |
| --- | --- |
| 上下文构建异常 | `buildFrameContextText` 内部 try/catch → 返回「（暂无最近记录）」占位，调用继续；**不因上下文失败丢帧** |
| 模型不给 topic/continued | 方案 A 放行，L0 无字段，Web 兜底 |
| 模型被前文带偏（锚定错误） | 铁律 6「以当前帧为准」+ Episode 相似度阈值（`sigSim`，`episodes.ts:285`）兜底；blast radius 有限——L1 切分不看 topic（`aggregate.ts:248-253`），topic 只影响 Episode 合并与命名 |
| 敏感帧（`captureOnce:1920-1940` 本地关键词命中 → `skipped` 卡、不调模型） | 推荐**占位行**：`14:03 \| — \| — \| （敏感已跳过）`。理由：① 完全跳过会让模型把跳过前后两个不同任务接成「延续」，恰是本方案要修的 bug；② 占位只泄漏「这一分钟被跳过」（该元信息已由时间空洞暴露），**不带 `skipReason`**（不写支付/健康等标签）。不做开关，少一个配置面；若用户要求更严再加 `ai.frameContextSensitive` |
| 日志 | 默认只记 `ctx=n/chars=m`（TAG `'FishNoteMemoryEngine'` `:111`、DOMAIN `0x0000` `:110`），**不记正文**；排障时临时加全文日志，验证完删除 |

### 2.10 topic 到 L1 / L1.5 的路径（只描述，本轮不实现）

现状断裂：帧级 topic **没有任何消费方**（全仓库 grep `frame.topic` 0 命中）；`EventBlock.topic`（`types/memory.ts:122`）只是声明，`makeBlock`（`aggregate.ts:360-398`）不写它 ⇒ 帧 topic 目前到不了 L1。

二期接法三步：
1. `makeBlock` 对 group 内各帧 `frame.topic` 取**非空多数票**写 `block.topic`；`block.continued = group[0].frame.continued === true`；
2. `episodes.ts:259` 的 `signatureOf` 自动吃到新字段（`block.topic ?? topicOfTitle(block.title)`），Episode 合并/命名变准；
3. 段级 prompt（`buildSegmentPrompt:144`）可用 `block.topic` 作为主键词，减少同义命名漂移。

不建议让 `groupFrames` 用 topic 切块：L1 定位是「时间/活动证据层」，用模型判断切块会把上游误差直接写进时间线（详见 §6 决策 1）。

## 3. 改动清单

期别：**A** = 二期原生注入（本 spec 主体）；**B** = 二期 Web 聚合（依赖 A 的数据）；**—** = 明确不改。

| # | 文件 | 函数 / 位置 | 改什么 | 期 |
| --- | --- | --- | --- | --- |
| 1 | `MemoryEngine.ets` | 常量区 `:110-176` | 新增 `FRAME_CTX_MAX=8` / `FRAME_CTX_SHORT=3`（默认 6 由 Web 下发，原生不带默认值） | A |
| 2 | `MemoryEngine.ets` | `:266` 附近 + `:441` 附近 | 新增 `interface FrameCtxItem`；`let frameCtxRing: FrameCtxItem[] = []` | A |
| 3 | `MemoryEngine.ets` | `finalizeAnalyzed` `:1592` | `appendL0Frame`（`:1598`）后 `pushFrameCtx(task, analysis)`；`promptVer` 改读 `cfg.ai.framePromptVer` | A |
| 4 | `MemoryEngine.ets` | `finalizeFailed` `:1620` | 仅 `promptVer` 同上（不写 ring） | A |
| 5 | `MemoryEngine.ets` | 新增函数 | `pushFrameCtx` / `buildFrameContextText` / `backfillFrameCtx` / `ctxWindowFor` | A |
| 6 | `MemoryEngine.ets` | `startMemoryEngine` `:2523` | `:2551` 之后调用 `backfillFrameCtx(ctx)` | A |
| 7 | `MemoryEngine.ets` | `analyzeTask` `:1653` | while 循环**外**算 `ctxText`（含 `ctxWindowFor` 降级），透传给 `callModelWithRetry`（`:1687`） | A |
| 8 | `MemoryEngine.ets` | `callModelWithRetry` `:1537` | 签名加 `ctxText: string` 透传 | A |
| 9 | `MemoryEngine.ets` | `callModelOnce` `:1461` | 签名加 `ctxText`；`:1468` text = `prompts.frame + '\n\n' + ctxText`；`:1469` 图片顺序不动 | A |
| 10 | `MemoryEngine.ets` | `checkAnalysis` `:1320` | 新增 `topic`（`clipText(...,16)`，非空才写）、`continued`（仅 boolean 才写）；`:1399-1407` 字面量加两可选字段 | A |
| 11 | `MemoryEngine.ets` | `captureOnce` 敏感分支 `:1920-1940` | skipped 卡落盘后 push 占位项（`activity/category='—'`，`title='（敏感已跳过）'`） | A |
| 12 | `MemoryStore.ets` | `MemoryAiConfig` `:66` / `MemoryConfig` `:96` | 加 `frameContextFrames?: number`、`framePromptVer?: string` | A |
| 13 | `MemoryStore.ets` | `parseMemoryConfig` `:810` | 解析两字段（frames 夹 0–8） | A |
| 14 | `MemoryStore.ets` | `FrameAnalysis` `:114` | 加 `topic?: string`、`continued?: boolean` | A |
| 15 | `MemoryStore.ets` | `parseFrameAnalysis` `:1124` | 读两字段（回填与 Web pull 都需要） | A |
| 16 | `MemoryStore.ets` | `defaultFrameSchema` `:763-780` | properties 加两项；`required` 不动 | A |
| 17 | `MemoryStore.ets` | `stringifyL0Frame` `:1095` | **不改**：`:1116` `out.frame = frame.frame` 整体赋值，新可选字段自动序列化 | — |
| 18 | `app/src/ai/memoryPrompts.ts` | `FRAME_PROMPT_VERSION` `:24` | `'frame-v1'` → `'frame-v2'` | A |
| 19 | `app/src/ai/memoryPrompts.ts` | `buildFramePrompt` `:74-115` | 加【最近记录】段 + 字段契约 topic/continued + 铁律 6/7/8（附录 A） | A |
| 20 | `app/src/ai/memoryPrompts.ts` | `buildFrameSchema` `:117-136` | properties 加两项；`required` `:120` 不动 | A |
| 21 | `app/src/types/memory.ts` | `FrameAnalysis` `:34-46` | 加可选 `topic`/`continued`（与原生对齐） | A |
| 22 | `app/src/lib/memory/config.ts` | `buildMemoryConfig` `:71-121` | ai 段写 `frameContextFrames: 6`、`framePromptVer: FRAME_PROMPT_VERSION`；`version` hash 自动跟随 | A |
| 23 | `app/src/lib/memory/aggregate.ts` | `makeBlock` `:360-398` | 帧 topic 多数票 → `block.topic`；首帧 `continued` → `block.continued`（**只描述，本轮不实现**） | B |
| 24 | `app/src/lib/memory/episodes.ts` | `signatureOf` `:258-259` | **不改**：`block.topic ?? topicOfTitle(block.title)` 已就绪 | — |
| 25 | `app/src/lib/shellMemory.ts` | mock 桥 `:748` | 可选：`promptVer` 改读常量而非硬编码 | B |

### 3.1 明确不做（及理由）

| 不做 | 理由 |
| --- | --- |
| 不持久化 ring buffer（不动 `MemoryStore` 写路径） | ring 是 ≤8 条派生缓存，L0 是真相源，启动回填一次即重建；写盘引入双写不一致与额外 IO |
| 不改采集/变化检测/预算记账 | 上下文只读 `tokensToday`，记账逻辑不变 |
| 不改 L1 切分 `groupFrames`（`aggregate.ts:248-253`） | 见 §6 决策 1，需用户拍板 |
| 不改 L0 `required`、不做数据迁移 | 方案 A 兼容旧数据；`topicOfTitle` 兜底已存在 |
| 不注入多帧图片 | token 成本 ×6，且会破坏「图在最后」的图文对齐 |
| 不做段级 prompt v2（L1.5 前序块上下文） | Web 二期独立 spec；且段级必须先拿到干净的 L1 块 |

## 4. 验证方案

### 4.1 为什么不能本地编译

实测本仓库根目录与 `harmony/` 下均无 `hvigorw`/`hvigorw.bat`，PATH 中无 `hdc`/`hvigorw`（只有 node）⇒ 无法在本环境 `hvigorw assembleHap`。可用的是：
- Web 侧：`cd app && npm run build`（`tsc -b`）能验类型（`FrameAnalysis`/`MemoryConfig`/schema 改动）；
- ArkTS 侧：只能 DevEco Studio 真机/模拟器跑。

### 4.2 真机验证步骤（P0–P4）

| 步骤 | 操作 | 判据 |
| --- | --- | --- |
| P0 | Web 改完 `bash scripts/sync-webapp.sh`；DevEco Run 到平板/二合一 | 应用启动，`hilog` 有 `FishNoteMemoryEngine` 行 |
| P1 基线 | `ai.frameContextFrames=0` 跑 1 天，或取历史 3 天 L0 | 得到 v1 的 Episode 数/块数与 token 均值 |
| P2 开启 | config 下发 `frames=6` + v2 prompt | `hdc shell hilog \| grep FishNoteMemoryEngine` 出现 `ctx=n/6 chars=…`；L0 `model.promptVer === 'frame-v2'` |
| P3 场景（每场景 10 分钟） | ① 同一文档阅读+滚动 15min；② 文档 → IDE 写代码；③ 聊天讨论方案 → 切 IDE 写代码；④ 敏感页（支付/相册）→ 回工作 | ①②`continued`/`topic` 切换正确；③ 同题沿用；④ 上下文出现占位行且前后不被接成延续 |
| P4 采数 | 取 3 天 `l0/<dateKey>.jsonl`（用 `hdc shell find /data/app/el2 -name '<dateKey>.jsonl'` 定位，路径以 `MemoryStore.ets:1137-1143` 的 `l0/<dateKey>.jsonl` 为准），`hdc file recv` 回主机 | 跑 §4.3 指标 |

### 4.3 可量化验收指标

| # | 指标 | 目标 | 取数方法 |
| --- | --- | --- | --- |
| M1 | 同任务连续帧 `topic` 一致率 | ≥80% | 按 `activity` 段内相邻 analyzed 帧比较 `frame.topic`，分母 = 人工标为「同一任务」的对 |
| M2 | `continued=true` 帧的 topic 逐字沿用率 | ≥95% | `frame.continued===true` 的帧 topic 与同段前一条 topic 字符串相等 |
| M3 | L1.5 Episode 数（同 3 天样本） | 下降 ≥30%（示例 45 → ≤31） | `buildEpisodes`（`episodes.ts:633`）输出计数 |
| M4 | 跨任务误并 | ≤5%（抽查 20 个 Episode ≤1 个） | 人工看 Episode 内块标题 |
| M5 | token 成本 | 日均 `engineMeta.tokensToday` 增幅 ≤10% | 新老样本 L0 `model.tokens` 均值；或 `tokensToday` 日终值 |
| M6 | 稳定性 | 无新增 `schema_mismatch`；`SCHEMA_FAIL_LIMIT` 熔断 0 次 | L0 `err` 字段 / `engineMeta.lastErr` |
| M7 | 隐私 | 日志与 L0 无 `detail`/`entities` 进入上下文；敏感帧后有占位行 | grep 抽查 |

**口径修正**：brief 示例的「L1 块数从 N 降到 ≤N/3」**不会发生**——`groupFrames`（`aggregate.ts:248-253`）的断开条件不含 topic/continued，帧级 topic 改变不了 L1 切分。指标改为 **L1.5 Episode 数**。若业务确实要 L1 块数下降，必须改 `groupFrames`（§6 决策 1）。

## 5. 风险与回滚

| # | 风险 | 触发条件 | 缓解 | 回滚动作 |
| --- | --- | --- | --- | --- |
| R1 | 锚定错误（新任务被判成延续） | 上下文最后一条与新帧弱相关 | 铁律 6/8 + Episode 相似度阈值兜底 + M4 抽查 | `frames=3` 或 0 |
| R2 | 上下文过长 | 折叠失效、title 超长 | title/topic 均 `clipText` 16；折叠；N≤8 硬上限；预算降级（§2.7） | `frames=3` |
| R3 | 模型漏字段 | 小模型 | 方案 A 不丢帧，缺失即无增益（M6 观察） | — |
| R4 | 上下文构建异常 | 拼接/回填异常 | try/catch 回退「暂无最近记录」= v1 行为 | 无需 |
| R5 | token 预算被挤占 | 维持 600 calls/day | 自动 6→3→0 帧；台账自动计入 | `frames=0` |
| R6 | 隐私泄漏 | 敏感标题进上下文 | 只带 title（受 frame-v1 铁律 4 约束）+ 敏感占位不带原因；敏感帧本身不调模型 | `frames=0` |
| R7 | 版本错配 | HAP 与 Web 不同步 | §2.8 矩阵，全组合安全 | 只改 config |

**回滚路径（不换 HAP，只改 Web 下发 config）**：① `frameContextFrames: 0`；② `prompts.frame` 回 v1 文本；③ `FRAME_PROMPT_VERSION='frame-v1'`；④ `version` hash 自动变，原生下次 `applyMemoryConfig`（`MemoryEngine.ets:2716`）即恢复 v1——无需卸载/重装。

## 6. 需用户拍板

1. **L1 切分要不要消费 topic/continued？**（最关键，直接改验收口径）
   - A（推荐）：不消费。L1 = 时间/活动证据层，收敛放在 L1.5 Episode。误差不进时间线、块数稳定可解释；代价是 L1 块数不降，时间线变短要靠 Episode 折叠体现。
   - B：`groupFrames` 增「同 topic 才续块」。块数立刻下降、时间线直接变短；代价是模型 topic 抖动直接写进时间线（误并不可逆），M3/M4 口径全变。
   - C（折中，可作二期开关）：仅当 `continued===true` 且 topic 相同才不断块——`continued` 是模型显式判断，比 topic 字符串稳；保留时间/活动断开条件。
2. 上下文行尾是否带 `〔topic〕`（§2.2 改良）：不带更省 token，但「逐字沿用」无从执行，锚定效果打折。
3. 敏感帧占位行是否可接受（§2.9）：推荐占位、不带 `skipReason`、不做开关。

## 附录 A：frame-v2 提示词增量（可粘贴实现）

在 `buildFramePrompt()`（`memoryPrompts.ts:74-115`）现有内容末尾、「只输出 JSON」之前插入：

```text
【最近记录】
user 消息可能由「【最近记录】…【当前帧】…」两段组成。最近记录是最近几帧已分析结果的摘要（只有时间/活动/分类/标题/〔主题词〕），
它只是上下文，用来判断当前帧是「延续」还是「新任务」：
- 同一件事 → continued=true，且 topic 逐字沿用最近记录行尾〔〕里的词；行尾没有〔〕时，从最近记录标题里提炼同一个主题词，不要重新命名。
- 换了任务 → continued=false，topic 按当前帧重新起（≤16 字名词短语，去掉「正在/继续/开始」这类动词）。
- 没有最近记录时 → 按当前帧独立分析，continued=false。
- 最近记录与当前帧冲突时，一律以当前帧为准。最近记录不是事实来源。

【新增字段】
- topic：这件事叫什么（≤16 字名词短语）。判定不了给空字符串。
- continued：布尔，当前帧是否延续最近记录的最后一条。
```

字段约束表追加两行（与 `buildFrameSchema()` properties 对应）：

| 字段 | 约束 |
| --- | --- |
| `topic` | ≤16 字名词短语；同一件事必须与最近记录〔〕内词逐字相同；无主题给 `""` |
| `continued` | boolean；无【最近记录】时必须 `false` |

铁律追加（接原 5 条）：

```text
6. 【最近记录】只是上下文，不是事实来源；与当前帧冲突时以当前帧为准。
7. 同一件事必须 continued=true 且 topic 逐字沿用最近记录的主题词；换任务必须 continued=false。
8. 不得复述【最近记录】里在当前帧没有出现的内容（detail 只能写当前帧可见的事实）。
```

正/反例（写入 prompt，各一条）：

```text
最近记录：
10:42 | coding | 开发 | 编辑 MemoryEngine 帧分析〔帧上下文注入〕
10:47 | coding | 开发 | 修改 callModelOnce 请求体〔帧上下文注入〕
10:52 | reading | 开发 | 查看 hilog 输出〔日志排障〕

正例（当前帧是同一文件继续改）：topic="帧上下文注入"，continued=true，detail 只写当前帧可见的代码行。
反例 1：当前帧是 IDE 报错页，detail 写「正在实现帧上下文注入」——错，detail 必须写当前帧可见的「构建失败，错误堆栈…」。
反例 2：当前帧切到聊天窗口聊别的事，却 continued=true 并沿用「帧上下文注入」——错，应 continued=false、topic 重新起。
```
