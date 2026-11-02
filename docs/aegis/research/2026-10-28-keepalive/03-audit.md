# 03 · 现有保活实现脆弱点审计（代码 × 官方语义）

- 审计对象：HarmonyOS NEXT / HarmonyOS 6.x，SDK **26.0.0**（API 26），鱼记 `harmony/` 原生壳
- 审计日期：2026-10-28；性质：**只读审计，不改代码**
- 同目录背景：[02-alternatives.md](./02-alternatives.md)（可作为「有哪些合法机制」的机制清单；本文只回答「现有实现会在哪里失效、怎么诊断、怎么加固」）
- 证据约定：
  - 【代码】=`harmony/entry/src/main/ets/` 内 `file:line`，以本文写作时 HEAD 为准
  - 【本地】=`/home/user/.dsh/skills/harmony-next/references/...` 离线资料
  - 【MCP】=harmonyos_knowledge 在线文档，标注文档 URI
  - 【未验证】= 文档未逐字覆盖 / 需真机实测，不当作结论
- 审计范围：长时任务申请/续签/取消/挂起/激活、tick 自愈、前后台联动、胶囊窗口、启停接缝、模块配置、设置页诊断字段与 Web 解析链路

---

## 0. 结论速览

1. **2in1 的主力路径（可见胶囊 + TASK_KEEPING）在官方语义上是自洽的**：TASK_KEEPING 在 PC/2in1 免 ACL、无进度约束（【MCP】`.../continuous-task`），可见悬浮窗还能把进程钉在「前台状态」（【MCP】`.../application-lifecycle` 进程状态表）。用户的「不稳定」大概率不来自这条主路径本身，而来自**降级链与接缝**（K1–K6）。
2. **手机/平板是结构性风险，不是 bug**：非 2in1 的 TASK_KEEPING 需要受限 ACL `KEEP_BACKGROUND_RUNNING_SYSTEM`（【MCP】`.../continuous-task`）；当前降级到 DATA_TRANSFER 去承载「截屏 + AI 分析」业务，而 DATA_TRANSFER 官方语义是「非托管上传下载」，且有**首次进度更新超 10 分钟即取消**的规则（【MCP】`.../continuous-task`；API 26 原因码 `SYSTEM_CANCEL_DATA_TRANSFER_NOT_UPDATE=12`，见【本地】`@ohos.resourceschedule.backgroundTaskManager.d.ts.md:1587`）。这段降级链在当前实现里既**没有实况窗进度**，也可能命中「场景范围外使用」的违规边界（【MCP】`.../bgtask-design-formula`）。
3. **三个最可能被系统收回/冻结的具体点**：
   - **K1/K2 手机平板 DATA_TRANSFER 降级**：业务不符 + 10 分钟首更规则；靠 8 分钟 `stop+start` 续签规避首更，但重启本身不产生真实进度，且 suspend 状态下 watchdog 根本跑不到（`MemoryEngine.ets:2251-2281`）。
   - **K3/K5 系统取消/挂起后的重申请方式**：系统取消后 2s 起自动重申请（`MemoryEngine.ets:2119-2126`），落在官方明列的「系统取消/暂停后不得立即再次申请」违规边界上；一旦被判违规，反而会被禁长时任务。
   - **K6 胶囊不可见/被 minimize/锁屏**：进程从「前台状态」掉到「后台状态」，长时任务一旦不可用就立即被挂起；而 `showEngineCapsule` 只在 `onBackground` 调一次、失败只打日志（`MemoryEngine.ets:856-869, 2438-2453`）。
4. **诊断链路是第二大的问题**：引擎其实已经把 `memoryEngine` 状态（`cancelReason/suspendReason/wakeCount/taskCancelled/intervalSec`）放进了 `getKeepaliveState` 回包（`pages/Index.ets:3643`），但 Web 侧 **grep 不到任何 `memoryEngine` 解析**（`app/src` 0 命中）；`__fishMemoryEvent` 除 `analyzed/failed` 外的事件被丢弃（`app/src/lib/memory/shellBridge.ts:72-79`），`__fishMemoryStats` 处理器是空实现（`:80-83`）。用户看到的「常驻任务」只来自 `memoryStats.taskMode`，看不到「为什么没在跑」。
5. **IO/CPU 是隐藏的长期杀手**：60s 档每变化帧一次 JPEG(≤1280/q82) + 96px 缩略图 + L0 双卡（pending + analyzed）+ results 一行；活跃使用下 24h 写放大可达 **百 MB 量级**，而后台 24h 磁盘写 IO 有配额、超限会被**直接终止**（【MCP】`.../background-task-overview`）；截屏 + JPEG 编码 + OCR 全部在 UI 线程串行，也落在「后台负载持续高于所申请类型的典型负载」的管控条款上（【MCP】`.../continuous-task` 运行限制⑤）。

**加固优先级（本文 §3 详表）**：P0 = 取消后长退避 + suspend 语义化 + 胶囊显示重试；P1 = 手机平板策略降级/ACL 决策 + 诊断字段补齐；P2 = IO/CPU 治理与被杀感知；P3 = 申请时机、2in1 无谓续签清理。

---

## 1. 失效路径表

> 「覆盖」列：✅=代码有对应处理且语义正确；⚠️=有处理但不足以自愈/无诊断；❌=未覆盖。

| # | 触发条件 | 现象（用户可见） | 官方依据 | 现有代码与覆盖判定 | 加固建议 |
|---|---|---|---|---|---|
| K1 | 手机/平板上 DATA_TRANSFER 长时任务超过 10 分钟没有「首次进度更新」 | 通知消失、任务被系统取消；若此时胶囊不可用，进程随即挂起、采集停摆 | 【MCP】`.../continuous-task`：「首次更新超过 10 分钟…长时任务会被取消，更新进度的通知类型必须为实况窗」；【本地】d.ts API26 `SYSTEM_CANCEL_DATA_TRANSFER_NOT_UPDATE=12`（`:1587`） | ⚠️ 用 8 分钟 `stop+start` 续签（`MemoryEngine.ets:140, 2270-2279`）把「首更」窗口重置，从未调用进度更新接口；且任务挂起时 watchdog 不运行 | 改用 API21+ `startBackgroundRunning(context, ContinuousTaskRequest)` + 实况窗进度（`updateBackgroundRunning`）；或在手机/平板明确不承诺后台采集 |
| K2 | 长时任务业务类型与实际行为不一致（截屏 + AI ≠ 数据传输） | 任务被判 suspend（后台立即被挂起）或直接终止；通知可能提示违规 | 【MCP】`.../continuous-task` 运行限制②「业务类型与申请不一致→挂起或终止」；【MCP】`.../bgtask-design-formula`「在长时任务类型规定的场景范围外使用」 | ❌ 降级链 `['taskKeeping','dataTransfer']`（`MemoryEngine.ets:2194-2206`）无业务对齐校验、无用户明示 | 手机/平板二选一：申请 ACL 用 TASK_KEEPING（真实「计算任务」语义可辩护），或产品上降级为「前台/亮屏才记录」；不要用 DATA_TRANSFER 硬撑 |
| K3 | 系统取消/挂起长时任务后立即再次申请 | 可能被判定恶意保活用，长时任务被禁用 → 比原来更不稳 | 【MCP】`.../bgtask-design-formula`：「在系统检测到应用不合理使用长时任务，并取消/暂停长时任务后，不得立即再次申请」 | ❌ `continuousTaskCancel` 里 2s×n（上限 60s）自动重申请（`MemoryEngine.ets:2119-2126`），把「系统取消」当成普通掉线 | 「系统取消」分类处理：记 `cancelReason/detailedReason` 落盘；退避 ≥10–30 分钟、每会话最多 2–3 次；用户主动取消则一律不再申请（已做到，见 K4） |
| K4 | 用户划掉长时任务通知（`USER_CANCEL_REMOVE_NOTIFICATION=3`） | 任务立即停止、通知消失；胶囊变「已暂停」，采集随即停 | 【MCP】`.../continuous-task`：「用户删除通知栏消息时，系统会自动停止长时任务」；违规条款「用户主动停止后立即再次申请」 | ✅ 当前会话置 `continuousUserCancelled` 并停止自动拉起（`MemoryEngine.ets:2108-2118`）；⚠️ 无用户引导、不持久化该意愿，重启应用后 `startMemoryEngine` 会重置（`:2337-2338`）再申请，用户会疑惑「怎么又亮了」 | meta 持久化 `userStopped`；胶囊/设置页给「恢复自动记录」按钮；恢复必须由用户点击（同时满足「用户主动行为触发」） |
| K5 | 系统检测到「未执行对应业务 / 后台负载持续高于典型负载」→ 先 suspend，再 cancel | suspend 后应用退后台即被挂起（定时器/网络全停），只有回前台才自动 active；用户看到胶囊「已暂停」但不知道为什么、也不知道啥时候恢复 | 【本地】d.ts `on('continuousTaskSuspend')` 注释：「…mark the task as suspended…**When a continuous task is suspended, the application will be suspended when switched to the background and automatically activated when brought back to the foreground**」；`ContinuousTaskSuspendInfo.suspendState`（`:517-545`） | ⚠️ 只更新胶囊文案与 `suspendReason` 字符串（`MemoryEngine.ets:2128-2133`），不停止采集状态机、不落盘、无诊断展示；suspend 期间 tick 冻结，回前台才被 `continuousTaskActive` 唤醒（`:2135-2140`） | 把 suspend 视为「不可自愈的降级」：胶囊改灰/红、`notifyEvent('task_suspend')` 持久化到 meta、回前台补拍并提示原因；同时按 suspendReason 决定是否降载（如 SYSTEM_LOAD_WARNING） |
| K6 | 胶囊显示失败 / 被 minimize / 锁屏遮挡 / 用户手动收起 | 进程从「前台状态」掉到「后台状态」；长时任务若不可用，进程立即挂起，采集停但 UI 无提示 | 【MCP】`.../application-lifecycle` 进程状态表：所有 UIAbility 后台 + 窗口**不可见** ⇒ 进程后台状态；窗口可见 ⇒ 前台状态。【MCP】`.../window-lifecycle`：全局悬浮窗不跟随主窗显示/隐藏；minimize 即不可见 | ⚠️ `showEngineCapsule` 只在退后台时调用一次，失败仅 `logWarn`（`MemoryEngine.ets:856-869`），无重试、无 `capsuleShowFailCount`；`hideCapsule()` 走 `minimize()`（`window/FloatCapsule.ets:554`） | `keepaliveTick` 每拍检查 `pageVisible===false && capsuleVisibleNow===false` → 重试 show（最多 N 次）并上报诊断；锁屏场景单独处理（见 K7） |
| K7 | 锁屏 / 息屏 | 应用进程被切后台；可能持续截到锁屏/黑屏帧（隐私与无效 AI 调用，且推高 IO/CPU） | 【MCP】`.../application-lifecycle`：「屏幕锁屏时，系统会将正在显示的应用进程切换到后台状态」；悬浮窗在锁屏上的可见性/可交互性【未验证】 | ❌ 无屏幕状态监听/无跳过逻辑；`captureOnce` 只看权限错误码（`MemoryEngine.ets:1920-1922`） | 监听 `windowStageLifecycleEvent`（PAUSED/HIDDEN）或屏幕状态，锁屏期间暂停截图与 AI；至少把锁屏帧标 `skipped` 不入 L0 |
| K8 | 整机切省电模式/应急模式 | 系统直接 SIGKILL（`PowerSaveClean`），无栈日志；用户看到「记录突然停了」 | 【MCP】`.../appkilled-guidelines` APP_KILLED reason 表：`PowerSaveClean`「整机切换到省电模式或应急模式」，标注「无需处理」 | ❌ 无电池/省电状态感知、无 APP_KILLED 订阅 | 订阅 `HiAppEvent` APP_KILLED，落盘 `lastKillReason=PowerSaveClean`；设置页提示「省电模式下可能停止」；不尝试对抗 |
| K9 | 进程因内存/CPU/IO/线程/FD 超限、整机低内存、恶意连续任务被终止 | 采集静默停止，重启应用后没有任何「上次为何中止」的信息 | 【MCP】`.../appkilled-guidelines` 触发场景①②③与 reason 表（`LowMemoryKill/CPUHighload/IOHighload/MaliciousContinuousTaskActive/ThreadKill/AppFreeze`…）；【MCP】`.../background-task-overview` 配额说明 | ❌ 全仓库 grep `LastExitReason/APP_KILLED/hiappevent` = 0；启动时只在 `captureOnce` 落截图错误，无法区分「被杀」与「自己停」 | 启动时读 `LaunchParam.LastExitReason`（`onCreate` 参数）写入 meta；订阅 APP_KILLED 落盘最近 1 条；设置页展示「上次中止原因」 |
| K10 | 后台 24h 磁盘写 IO 超配额 | 后台进程被系统终止（前台只 warning） | 【MCP】`.../background-task-overview`：「…**24 小时磁盘写的 IO 量**，均有对应的配额上限…如果进程处于后台，系统会终止该进程」 | ❌ 只有磁盘**占用**统计 `storageBytes`（`MemoryStore.collectMemoryStats`），没有 24h 写量/写次数；写放大见 §1.1 | 增加 `diskWriteBytes24h/writeOps24h`；治理写放大：pending 卡与 analyzed 卡合并、thumb 抽稀、缩小图/降质、results 合并；把「写预算」纳入 meta |
| K11 | 后台 CPU 负载高（截屏 + JPEG 编码 + OCR 全在 UI 线程串行） | 被列为 CPUHighload/MaliciousContinuousTaskActive 管控；掉帧、胶囊操作卡 | 【MCP】`.../continuous-task` 运行限制⑤；【MCP】`.../appkilled-guidelines` CPUHighload/MaliciousContinuousTaskActive | ⚠️ `captureOnce` 串行执行：`screenshot.capture`（`:1722`）→ `encodeJpeg`（`:902/1833`）→ `makeThumbDataUrl`（`:917/1838`）→ 可选 OCR；无单拍耗时统计、无降载 | 编码移 TaskPool；记录 `lastTickMs/p95TickMs`；单拍超阈值自动降频（后台时把 interval 下限提到 60–120s） |
| K12 | 退后台 2s 网络冻结、12s 释放 | 后台 AI 请求失败，帧停在 pending，长时间不分析 | 【MCP】`.../application-network-reconnection` 原文 | ⚠️ 网络失败保留 pending、5min 扫描补析（`analyzeTask`/`scanPendingFrames` `:1567/:1660`）；但无 `lastAiFailReason`、pending 积压不告警 | 诊断字段 `lastAiFailReason/pendingAgedCount`；pending 超 24h 走「只留文本删原图」（spec §12，已有 cleanup 但无告警） |
| K13 | 后台定时器冻结/节拍漂移 | 采集间隔变长或整段停摆；用户只看到计数不涨 | 【MCP】`.../js-apis-timer`：「应用被切换到后台后，定时器到期不会触发…如果没有调度，定时器会被冻结」 | ⚠️ 有 gap 自愈：`runTick` gap>3×interval 视为唤醒补拍（`:2030-2050`）、watchdog gap>3×120s（`:2251-2258`）；但无 `lastTickGapMs/maxTickGapMs/lastWakeReason` 字段；「慢拍」被误判为唤醒时会重置自适应并强制 boundary 分析（多花调用） | 诊断字段齐全化；误判条件加「连续 N 次才判唤醒」或阈值可配 |
| K14 | 在前台就申请长时任务（引擎随配置启用即申请） | 前台也常驻长时任务通知；用户感知差，且「非用户主动行为触发」有违规风险 | 【MCP】`.../continuous-task`：「如果应用在前台时不希望存在长时任务通知…推迟到 onBackground」；【MCP】`.../bgtask-design-formula`「非用户主动行为触发的场景下申请长时任务」 | ❌ `startMemoryEngine` 前台即 `ensureContinuousTask()`（`MemoryEngine.ets:2355-2356`）；开关是用户主动打开的，可辩护但通知体验差 | 改成「前台只置 readiness，`onBackground` 时再申请」；用户明确开启的记录写入 meta 作为「用户主动行为」证据 |
| K15 | 2in1 TASK_KEEPING 每 30 分钟被无谓 stop+start 续签 | 通知闪烁、任务重建瞬间；每次重建都重新走一次「申请」路径 | 【MCP】`.../continuous-task`：TASK_KEEPING 无进度/续期要求（与 DATA_TRANSFER 不同）；【本地】d.ts 无对应续签接口 | ⚠️ `TASK_KEEPING_REFRESH_MS=30min` 统一套用续签（`MemoryEngine.ets:141, 2270-2279`） | 仅 dataTransfer 续签；keeping 只做 watchdog 存活探测，不主动重建 |
| K16 | 发布包无 `SYSTEM_FLOAT_WINDOW` ACL / 悬浮窗被系统拒绝 | `createCapsule` 失败（运行期 201），只剩长时任务；手机/平板上本来就没有全局悬浮窗 | 【代码】`module.json5:38-59` 注释已载明：受限 ACL、调试可用、上架必驳；手机/平板全局悬浮窗不适用（【MCP】`.../window-type-overview`） | ⚠️ 胶囊失败只打日志，`capsuleVisible/capsuleErr` 有上报但 Web 未展示（§2） | 按设备分流：2in1 保留胶囊（上架前评估权限）；手机/平板用「通知 + 前台可见提示」替代；设置页显式展示「悬浮窗不可用」 |
| K17 | 用户在最近任务里上划清掉应用 | 进程被杀；直到用户再次打开才恢复 | 【MCP】`.../appkilled-guidelines` `UserRequest`「最近任务上划或清理」 | ✅ 属于用户主动结束，不应自动拉起；⚠️ 无提示 | 无需对抗；靠启动补偿（pending 扫描 + 唤醒补拍）恢复 |

### 1.1 三条最关键路径的证据链展开

#### A. 手机/平板 DATA_TRANSFER 降级（K1+K2）
- 降级来源：`ensureContinuousTask` 依次尝试 `taskKeeping → dataTransfer`（`MemoryEngine.ets:2170-2206`）；申请用的是旧单任务重载 `startBackgroundRunning(ctx, bgMode, wantAgent)`（`:2161`），**拿不到 `ContinuousTaskNotification`、没有 taskId，也没有任何进度更新**。
- 官方规则：DATA_TRANSFER 首次进度更新超过 10 分钟即取消，且进度通知必须是实况窗；API 26 该取消原因码为 `SYSTEM_CANCEL_DATA_TRANSFER_NOT_UPDATE=12`（【本地】d.ts 原文与【MCP】指南一致）。
- 现有规避：watchdog 每 60s 跑一次，dataTransfer 模式下 8 分钟 `stop+start` 重置任务（`MemoryEngine.ets:2270-2279`）——**重置 ≠ 进度更新**，只是让「首更计时」重新开始；一旦 watchdog 因进程挂起/调度延迟而迟到 >10 分钟，任务即被取消；取消后 2s 自动重申请（K3）又踩违规边界。
- 结论：手机/平板上这条链路「能跑但不合规、且依赖一个不可靠的定时器」，应作为产品级决策点（申请 ACL 或降预期），而不是继续叠补丁。

#### B. 系统取消/挂起后的处理方式（K3+K5）
- `continuousTaskCancel` 分支只区分「用户主动取消」与「其他」（`MemoryEngine.ets:2108-2126`）：用户取消 → 停止自动拉起；其他（含 `SYSTEM_CANCEL=2`、`SYSTEM_CANCEL_USE_ILLEGALLY=11`、`SYSTEM_CANCEL_DATA_TRANSFER_NOT_UPDATE=12`）→ 2s×n 重申请。
- 官方 suspend 语义是「先标记挂起，持续不执行才取消；挂起后应用退后台会被挂起，回前台自动激活」——这说明**suspend 不是掉线，而是系统在警告**；此时继续 `stop+start` 重申请可能被理解为规避管控。
- 官方违规标准明确禁止「系统取消/暂停后立即再次申请」。当前实现恰好做了这件事（2s）。
- 建议分类处理：`reason ∈ {USER_CANCEL, USER_CANCEL_REMOVE_NOTIFICATION}` → 用户意愿，不再申请；`suspendState===true` → 暂停采集、等 `continuousTaskActive`；`SYSTEM_CANCEL` 其他 → 长退避 + 只在回前台后重试；`USE_ILLEGALLY` → 直接停用并提示用户（不要再自动重申请）。

#### C. 胶囊可见性 = 进程状态（K6）
- 官方进程状态表（【MCP】`.../application-lifecycle`）：UIAbility 全部后台但窗口**可见** ⇒ 进程「前台状态」；窗口**不可见** ⇒ 「后台状态」。全局悬浮窗在应用退后台后仍可在前台显示（【MCP】`.../window-type-overview`）⇒ **胶囊是进程前台状态的直接来源**。
- 但它**不等于**「前台应用」：【MCP】`.../component-startup-rules` 定义「若应用进程获焦或所属 UIAbility 位于前台则判定为前台应用」，并给 2in1/Tablet API18+ 的悬浮窗豁免；`minimize()` 后窗口不可见，豁免条件「已创建在前台显示的悬浮窗」也不再满足（【运行期行为未验证】）。
- 代码现状：`showEngineCapsule()` 只在 `setMemoryPageVisible(false)` 时调用（`MemoryEngine.ets:2438-2453`），失败仅日志（`:856-869`），之后没有任何重试入口；`hideCapsule()` 用 `minimize()`（`window/FloatCapsule.ets:554`）。
- 结论：胶囊链路必须「自我急救」——watchdog 每拍确认胶囊可见性，不可见就重试 show；同时把 `capsuleVisible/capsuleFocused/capsuleShowFailCount` 暴露到诊断。

### 1.2 关于「胶囊 minimize 后进程是否仍算前台」的明确回答

- **窗口层面**：`minimize()` 后窗口 `isWindowShowing()===false`，全局悬浮窗「不跟随主窗口显示/隐藏，但跟随主窗口销毁」（【MCP】`.../window-lifecycle`）。⇒ 不显示。
- **进程层面**：按【MCP】`.../application-lifecycle` 的对应表，「所有 UIAbility 后台 + 窗口不可见」= 进程后台状态。⇒ **minimize 后不再享有「可见窗口 ⇒ 前台状态」的庇护**。
- **应用层面**：即使胶囊可见，也不满足【MCP】`.../component-startup-rules` 的「前台应用」判定（获焦或 UIAbility 前台）；悬浮窗豁免只对「已创建在前台显示的悬浮窗」且仅 2in1/Tablet（API18+）成立。
- ⇒ 保活的第一性依赖仍是**长时任务**；胶囊只能作为「进程前台状态 + 用户感知 + 2in1/Tablet 后台拉起豁免」的助攻，不能替代长时任务。

### 1.3 写放大估算（K10 的依据）

- 每个「变化帧」写入：1 张 JPEG（长边 ≤1280、q82，常见 100–300KB）+ L0 两张卡（pending 卡含 `img` 路径与 96px 缩略图 base64，约 2–6KB；analyzed 卡同样带 thumb）+ `queue/results-<date>.jsonl` 一行 + meta 偶发落盘。
- 静止帧：仅每 `stillEverySec`（默认 300s）写一张 still 卡（只含 thumb），≈288 张/天、约 1–2MB/天，可接受。
- 变化帧：活跃使用 60s 档、每小时 20–40 个变化帧 ⇒ 3–12MB/h ⇒ **70–290MB/24h**（估算，真机需实测）；叠加系统 24h 磁盘写配额（官方未公布具体阈值）与自家 200MB 存储上限，后台被 `IOHighload` 终止的概率不可忽视。
- 现有代码只有磁盘**占用**回收（`cleanupFrames/cleanupL0/cleanupQueue`，`MemoryEngine.ets:2002-2028`），**没有写量预算**，也没有「写放大」观测字段。

---

## 2. 诊断字段缺口

### 2.1 现状链路（谁在显示什么）

| 环节 | 已有内容 | 证据 |
|---|---|---|
| 原生 `memoryStats` | `running/taskMode/framesToday/analyzedToday/callsToday/tokensToday/pendingFrames/queueBytes/cursor/lastErr/lastErrAt/capsuleRect/version/storageBytes` + 扩展 `enabled/intervalSec/paused/pausedUntil/queueFiles/configVersion/lastCaptureAt/lastError/capsuleVisible/scheduleSkippedToday` | 【代码】`MemoryEngine.ets:665,740`（`buildStats`）、`:2859`（`getMemoryStatsJson`） |
| 原生 `getKeepaliveState` | legacy 字段（`nativeCollecting/continuousRunning(=旧链路)/cancelReason(=旧变量)/resumeHealCount/sleepGapMs/capsule*`）+ `memoryRunning` + `memoryEngine`（引擎状态 JSON） | 【代码】`pages/Index.ets:3643` 起、`MemoryEngine.ets:2859`（`EngineStateReply`） |
| Web 解析 | `memoryStats` 有强类型解析并做 `lastError→lastErr` 归一；`getKeepaliveState` 只解析 legacy 字段；**`memoryEngine` 0 处解析** | 【代码】`app/src/lib/shellMemory.ts:120,588-591`；`app/src/lib/captureCollector.ts:153,203` |
| 设置页展示 | `taskMode`（映射「计算任务/数据传输/未注册」）、`capsuleRect`、`lastErr`、`lastErrAt`、帧数/调用数/队列/存储；legacy 块：`cancelReason`(旧)、`lastErr`(旧)、`resumeHealCount` | 【代码】`app/src/pages/settings/CaptureSection.tsx:894,988,998-1000,1014-1018` |
| 事件推送 | 引擎 `notifyEvent(type,frameId,state,msg)` 写 AppStorage → Index 转发 `window.__fishMemoryEvent`；Web 端只对 `analyzed/failed` 安排同步，其余类型丢弃；`__fishMemoryStats` 处理器为空实现 | 【代码】`MemoryEngine.ets:592-605`、`pages/Index.ets`（`forwardMemoryToWeb`）、`app/src/lib/memory/shellBridge.ts:88-99` |

**结论**：引擎已经发出了足够多的「为什么停」的信号，但 **诊断 UI 只看得见 `taskMode` 和一句 `lastErr`**。用户说「不稳定」时，我们连「是没申请上、被 suspend、被取消、还是进程被杀」都区分不了。

### 2.2 应补的字段（按价值排序）

| 优先级 | 字段名 | 含义/来源 | 现状 |
|---|---|---|---|
| P0 | `continuousRunning` | 引擎侧长时任务真实注册态（区别于 legacy） | 有变量、`getMemoryEngineStateJson` 无此字段；Web 未解析 |
| P0 | `cancelReason` + `cancelDetailedReason` + `cancelAt` | API15 原因码 + API26 详细码 + 时间；区分「用户划通知 / 系统取消 / 违规 / 进度未更新 / 业务不符」 | 仅引擎内部字符串 `reason=2 id=…`，Web 未展示 |
| P0 | `suspendState` + `suspendReason` + `suspendAt` | suspend/active 语义（`suspendState=false` 激活、`true` 挂起） | `suspendReason` 拼接字符串存在于引擎 JSON，未展示；无 `suspendState` 字段 |
| P0 | `capsuleVisible` + `capsuleFocused` + `capsuleShowFailCount` | 胶囊是否真的显示/获焦/显示失败次数（K6） | `capsuleVisible` 在 stats 里但未展示；focus 只在 `capsuleRect` 文本 `f=0/1` 里；无失败计数 |
| P1 | `taskRegisteredAt` / `lastRenewAt` / `renewCount` / `continuousTaskId` | 任务生命周期与续签节奏（K1/K3/K15） | 均无 |
| P1 | `lastTickGapMs` / `maxTickGapMs` / `lastWakeReason` / `wakeCount` | 冻结/漂移与自愈质量（K13） | `wakeCount` 有、未展示；其余无 |
| P1 | `lastCaptureAt` / `lastCaptureOk` / `screenshotFailCountToday` | 采集是否还在发生、截屏失败分类 | `lastCaptureAt` 有未展示；计数无 |
| P1 | `diskWriteBytes24h` / `writeOps24h` / `pendingAgedCount` | IO 写放大与积压（K10/K12） | 只有 `storageBytes`（占用） |
| P2 | `lastKillReason` / `lastExitReason` / `powerSaveMode` / `batteryLevel` | 被杀与省电模式（K8/K9） | 全无（grep 0） |
| P2 | `userStopped` / `pausedByUser` | 用户主动停止 vs 系统取消（K4） | 仅 `continuousUserCancelled` 内存态 |
| P2 | `scheduleSkippedToday` / `skipReasonHistogram` | 时段外/敏感/预算等跳过原因 | `scheduleSkippedToday` 有未展示 |

### 2.3 展示层最小改动建议（不改协议也可做）

1. Web 的 `captureCollector.fetchNativeState` 增加解析 `memoryEngine`（字符串 JSON.parse）；`CaptureSection` 增加一行「引擎：{taskMode} · cancel={cancelReason} · suspend={suspendReason} · wake={wakeCount} · 最近拍={relTime(lastCaptureAt)}」。
2. `shellBridge.ts` 的 `onEvent` 不再只认 `analyzed/failed`：把 `task_started/task_cancelled/task_suspend/task_failed/config_missing/wake` 收进一个内存环形缓冲（最后 20 条），诊断面板展示；`onStats` 至少更新「实时 taskMode」。
3. 原生侧把上述 P0/P1 字段加入 `EngineStateReply` 与 `MemoryNativeStats`（均为追加字段，Web 旧解析不受影响）。

---

## 3. 加固方案（分 2in1 / 手机·平板）

> 「权限/ACL」列写明是否需要新增权限；「上架影响」列写明审核/合规风险。P0 优先级最高。

| 优先级 | 加固措施 | 2in1（主目标） | 手机 / 平板 | 权限 / ACL | 上架影响 |
|---|---|---|---|---|---|
| **P0-1** | 取消/挂起分类处理：用户取消→永不自动申请；`suspendState`→暂停采集等 active；系统取消→≥10–30min 退避、每会话上限 2–3 次；`USE_ILLEGALLY`→停用并提示 | 必须（避免违规禁用） | 必须 | 无 | **正面**：符合 `bgtask-design-formula`，降低被处罚风险 |
| **P0-2** | 胶囊自愈：watchdog 每拍检查「后台 + 胶囊不可见」→ 重试 show（≤3 次/会话），并上报失败计数；锁屏/息屏跳过截图 | 必须（主杠杆） | 不适用（无全局悬浮窗） | 无（沿用现有 `SYSTEM_FLOAT_WINDOW`） | 2in1 上架前需确认该 ACL 是否保留；删除则需降级方案 |
| **P0-3** | 诊断字段补齐 + 引擎事件入环形缓冲 + 设置页展示（§2.2 P0 字段） | 必须 | 必须 | 无 | 无 |
| **P1-1** | 手机/平板策略决策：`TASK_KEEPING` 需 ACL `KEEP_BACKGROUND_RUNNING_SYSTEM`（AGC 申请/受限权限流程）；拿不到则**产品降预期**（前台/亮屏记录、通知引导），不再用 DATA_TRANSFER 硬撑 | — | 二选一 | `KEEP_BACKGROUND_RUNNING_SYSTEM`（受限 ACL） | 需 AGC 申请，审批周期与通过率不确定；不申请则体验受限 |
| **P1-2** | 若坚持手机平板后台采集：DATA_TRANSFER 改用 `ContinuousTaskRequest` + 实况窗进度（`updateBackgroundRunning`），且业务描述必须自洽 | — | 可选 | 需要通知/实况窗权限（`NOTIFICATION_CONTROLLER`?【未验证】） | 实况窗有模板与合规要求；「截屏分析」仍可能被判场景不符 |
| **P1-3** | 申请时机：前台只置 readiness，`onBackground` 里再 `startBackgroundRunning`（减少前台常驻通知与「用户无预期」风险） | 建议 | 建议 | 无 | 正面 |
| **P1-4** | 短时任务兜底（`requestSuspendDelay`，24h 10 分钟配额、单次 3 分钟）覆盖「退后台瞬间 / 续签空窗」 | 可选 | 建议 | 无 | 无 |
| **P1-5** | 延迟任务 2h 级自检（WorkSchedulerExtensionAbility，2 分钟窗口，活跃分组降频）作为看门狗写通知/拉起 | 可选 | 建议（手机更依赖） | 需注册 extension（`type:"workScheduler"`） | 无 |
| **P2-1** | 被杀感知：`onCreate` 读 `LaunchParam.LastExitReason` 落 meta；订阅 `HiAppEvent` APP_KILLED 记录 `lastKillReason`（下次启动展示） | 必须 | 必须 | `HiAppEvent` 无需新权限（订阅接口免权限【未验证】） | 无 |
| **P2-2** | IO 写放大治理：合并 pending/analyzed 卡、thumb 按需，降低后台图质/尺寸、results 批量；增加 `diskWriteBytes24h` 预算并在超阈值时降频 | 必须 | 必须 | 无 | 无 |
| **P2-3** | CPU 治理：JPEG 编码/缩略图移 TaskPool，记录单拍耗时；后台单拍超阈值自动降频 | 必须 | 必须 | 无 | 无 |
| **P2-4** | 2in1 清理：TASK_KEEPING 不再周期性 stop+start（仅 watchdog 探测），只保留 DATA_TRANSFER 续签 | 必须 | — | 无 | 正面（减少任务重建/通知闪烁） |
| **P3-1** | 用户预期管理：设置页/胶囊明示「需保留长时任务通知」「划掉通知会停止记录」「恢复记录」按钮；手机端说明「不能 7×24 无感记录」 | 建议 | 必须 | 无 | 正面（合规） |
| **P3-2** | 上架风险评估：`SYSTEM_FLOAT_WINDOW` 为受限权限（`module.json5:38-59` 注释：open 场景上架必驳）；发布版需移除或走企业/MDM 渠道 | 决策点 | — | 受限 ACL | **高**：直接影响可发布性 |

**P0 落地顺序建议**：先做 P0-1（低风险、纯逻辑、立刻降违规）→ P0-2（胶囊自愈，最可能提升用户感知）→ P0-3（诊断，便于后续判断）→ 再按设备决策 P1。

---

## 4. 用户可自测最小步骤（无需 hdc）

> 前置：设置页已开启自动记录；手机/平板建议先锁定「已知限制」，否则预期本身就是「不稳」。每一步记录「胶囊状态 / 设置页诊断 / 通知栏」三处现象。

| # | 步骤 | 观察点（预期 vs 异常） | 记录内容 |
|---|---|---|---|
| S1 | 基线：退到桌面、不锁屏、等 10 分钟 | 胶囊在、计数增长；设置页「常驻任务」显示计算任务（2in1）/数据传输（手机）；帧数增长 | 10 分钟前后帧数差、taskMode |
| S2 | 划掉/删除长时任务通知 | 胶囊应变灰「已暂停」且不再采集；**再打开应用不应自动恢复**（用户主动停止） | 胶囊状态、是否自动恢复 |
| S3 | 锁屏 10 分钟 | 不应有采集增长（当前实现可能仍在截屏→记录黑屏帧）；恢复后应补一拍 | 是否有增长、是否出现黑屏/锁屏帧 |
| S4 | 2in1：切换到其他应用，观察胶囊 | 胶囊出现在前台、可点；不应抢走输入焦点导致其他应用失焦（当前 `focusOnShow:true` 可能短暂抢焦点） | 抢夺焦点与否、胶囊是否可交互 |
| S5 | 2in1：把胶囊拖动到屏幕边缘/最小化（若 UI 提供） | 胶囊不可见后计数是否停止；重新可见后是否自动恢复 | 计数停摆/恢复情况 |
| S6 | 手动切系统省电模式后等 10 分钟 | 可能整体停止；恢复后设置页应能显示「上次中止原因」（当前还不显示，属缺口） | 是否停止、有无提示 |
| S7 | 高频压测：interval 设 30s，1 小时活跃使用 | 设置页存储字节增长速率、是否被杀、设备是否发热/卡顿 | 存储增量/小时、是否掉记录 |
| S8 | 结束压测后看诊断 | 「最近错误」「胶囊矩形」应能解释停摆原因；若显示「未注册」则任务丢了 | 诊断字段截图 |

> 报告给开发时，请附上「S1 与 S3/S5 的对比现象」——这能直接区分「任务被收」与「胶囊不可见导致进程后台」两类根因。

---

## 5. 未验证清单

| # | 断言 | 状态 | 验证方式 |
|---|---|---|---|
| 1 | 2in1 上「支持 phone 的应用」窗口隐藏是否驱动 `onBackground`（`window-lifecycle` 与 `application-lifecycle` 表述差异） | 文档存在张力【未验证】 | 真机 2in1：切换应用看 `fishAppBackground` 是否变化 |
| 2 | `focusOnShow:false` 悬浮窗不可交互（已在真机踩到），`focusOnShow:true` 的抢焦点时长与副作用 | 现象已见，量化未验证 | 2in1 真机反复切后台计时 |
| 3 | 锁屏时全局悬浮窗是否仍显示、是否仍能接收 `screenshot.capture`（是否黑屏） | 【未验证】 | 真机锁屏 10 分钟后看帧内容 |
| 4 | 24h 磁盘写 IO 配额的具体阈值 | 官方未公布【未验证】 | 长时压测 + `IOHighload` 事件/日志 |
| 5 | `HiAppEvent` APP_KILLED 订阅是否需要额外权限/AGC 配置 | 【未验证】 | 真机订阅后杀进程验证回调 |
| 6 | 手机/平板上 `DATA_TRANSFER` 承载截屏 AI 是否会被稳定判违规 | 【未验证】 | 长跑观察 cancel reason / 上架审核反馈 |
| 7 | `requestSuspendDelay` 在长时任务已激活时是否仍能叠加申请 | 【未验证】 | 真机打印 `requestId` 与配额 |
| 8 | 延迟任务在 2in1 上实际可用性 | 【未验证】 | 见 02 §7 |
| 9 | 胶囊 `minimize()` 后 2in1 的「前台应用」判定是否彻底失效 | 推断【未验证】 | 真机 minimize 后尝试 `startAbility` |

---

## 6. 证据索引

### 6.1 代码锚点（本文引用）

| 主题 | 位置 |
|---|---|
| 长时任务常量（8min/30min/60s） | `harmony/entry/src/main/ets/memory/MemoryEngine.ets:140-142` |
| 取消/挂起/激活回调 | `MemoryEngine.ets:2095-2143` |
| 申请/降级链 | `MemoryEngine.ets:2145-2168`（旧重载申请）、`:2170-2207`（taskKeeping→dataTransfer） |
| 停止任务 | `MemoryEngine.ets:2210-2227` |
| 看门狗 + 续签/唤醒 | `MemoryEngine.ets:2228-2281` |
| 启停/暂停/前后台 | `MemoryEngine.ets:2299-2373`、`:2375-2407`、`:2409-2436`、`:2438-2453` |
| 胶囊显示/隐藏 | `MemoryEngine.ets:856-885` |
| 采集主循环 / 自愈 | `MemoryEngine.ets:1722-1920`（captureOnce）、`:1947-1998`（scheduleNext/markWake）、`:2030-2070`（runTick）、`:1660-1690`（pending 扫描） |
| 统计/引擎状态 | `MemoryEngine.ets:665,740`、`:2859` |
| 事件推送 | `MemoryEngine.ets:592-605` |
| 前后台标记 | `harmony/entry/src/main/ets/entryability/EntryAbility.ets:109-121` |
| 引擎启停接缝 / setPageVisible | `harmony/entry/src/main/ets/pages/Index.ets:3142-3175`、`:3677`、`:3643` |
| 胶囊窗口（获焦/尺寸/圆角/最小化） | `harmony/entry/src/main/ets/window/FloatCapsule.ets:13-15,46,181-182,424,517-554,579,627-720` |
| 权限与 backgroundModes | `harmony/entry/src/main/module.json5:21,31,38-59,81-87` |
| Web 诊断解析 | `app/src/lib/shellMemory.ts:120,555-591`；`app/src/lib/captureCollector.ts:153,203`；`app/src/pages/settings/CaptureSection.tsx:894,988,998-1000,1014-1018`；`app/src/lib/memory/shellBridge.ts:72-83` |

### 6.2 官方文档（【MCP】）

| 主题 | URI |
|---|---|
| 长时任务（类型/约束/运行限制/DATA_TRANSFER 10 分钟/通知删除即停） | `alliance/document/cn/harmonyos-guides/continuous-task` |
| 后台任务简介（挂起/配额/24h 磁盘写 IO） | `alliance/document/cn/harmonyos-guides/background-task-overview` |
| 应用生命周期（进程状态表/锁屏切后台/2in1 差异） | `alliance/document/cn/harmonyos-guides/application-lifecycle` |
| 窗口生命周期（PAUSED/HIDDEN/悬浮窗跟随/不同设备差异） | `alliance/document/cn/harmonyos-guides/window-lifecycle` |
| 窗口类型概述（全局悬浮窗后台可见） | `alliance/document/cn/harmonyos-guides/window-type-overview` |
| 组件启动规则（前台应用判定/悬浮窗豁免） | `alliance/document/cn/harmonyos-guides/component-startup-rules` |
| App Killed 检测（LastExitReason/APP_KILLED/PowerSaveClean） | `alliance/document/cn/harmonyos-guides/appkilled-guidelines` |
| 短时任务（3 分钟/24h 10 分钟配额） | `alliance/document/cn/harmonyos-guides/transient-task` |
| 延迟任务（2h/2min/活跃分组） | `alliance/document/cn/harmonyos-guides/work-scheduler` |
| 后台网络冻结（2s/12s） | `alliance/document/cn/harmonyos-guides/application-network-reconnection` |
| 定时器后台不触发 | `alliance/document/cn/harmonyos-references/js-apis-timer` |
| 违规处罚标准（恶意保活边界） | `alliance/document/cn/harmonyos-guides/bgtask-design-formula` |

### 6.3 本地 API 声明（【本地】）

| 主题 | 路径 |
|---|---|
| 长时任务事件/原因码/详情码/挂起原因 | `JsEtsAPIReference/api26/openharmony-js/@ohos.resourceschedule.backgroundTaskManager.d.ts.md:383,517-545,1493,1587,1721` |
| 申请重载与 `ContinuousTaskNotification` | 同上 `:739,776,812` |
| 窗口显示/焦点/圆角/最小化 | `JsEtsAPIReference/api26/openharmony-js/@ohos.window.d.ts.md:3435,6664,7072,9124` |

---

*审计边界：本文基于代码阅读 + 官方文档，未做真机实验；标注【未验证】的条目需真机确认。未覆盖：华为推送（Push Kit）的离线唤醒、企业 MDM 后台策略、系统应用专属接口。*
