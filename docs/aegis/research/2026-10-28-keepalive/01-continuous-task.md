# 01 · 长时任务（Continuous Task）官方能力全表与鱼记适配研究

- 调研对象：HarmonyOS NEXT / HarmonyOS 6.x，SDK **26.0.0**（API 26）
- 调研日期：2026-10-28
- 性质：**只读调研，不改代码**
- 聚焦：`@ohos.resourceschedule.backgroundTaskManager` 的**长时任务（continuous task）**——全部业务类型、申请/续期/取消语义、2in1 与 Phone/Tablet 差异、审核口径。回答的问题是：**除现有 `TASK_KEEPING` / `DATA_TRANSFER` 外，官方还有哪些合法的「延长后台运行」方式，鱼记能用哪些、代价是什么。**
- 证据约定：
  - 【MCP】= harmonyos_knowledge 在线文档（developer.huawei.com），给出文档 id（`alliance/document/cn/...`）
  - 【本地】= 离线 skill 资料，绝对路径 `/home/user/.dsh/skills/harmony-next/references/...`
  - 【未验证】= 推断 / 文档口径不一致 / 需真机核对（集中列于 §9）
- 配套：[02-alternatives.md](./02-alternatives.md)（长时任务之外的机制：短时任务、延迟任务、代理提醒、悬浮窗、重新拉起）；[01-current-implementation.md](../2026-10-27-auto-record/01-current-implementation.md)（鱼记现状审计）。

---

## 0. 结论速览

1. **官方长时任务共 11 种业务类型**（API 26 声明），其中只有 **`TASK_KEEPING`（计算任务）在 2in1/PC 上免 ACL**。其余类型要求业务真实匹配官方场景举例，而鱼记的「定时截屏 + AI 分析 + 写本地文件」**不属于任何一种官方场景**。【MCP】`alliance/document/cn/harmonyos-guides/continuous-task`；【本地】`JsEtsAPIReference/api26/openharmony-js/@ohos.resourceschedule.backgroundTaskManager.d.ts.md`
2. **2in1 与 Phone/Tablet 是两套 ACL 规则**：`TASK_KEEPING` 的官方说明是「从 API version 21 开始，对 PC/2in1 设备、非 PC/2in1 设备但申请了 ACL 权限为 `ohos.permission.KEEP_BACKGROUND_RUNNING_SYSTEM` 的应用开放；**对 PC/2in1 设备，应用不需要申请 ACL 权限**」。即：2in1 直接可申；手机/平板必须持受限权限（AGC 审批）。【MCP】`.../continuous-task`
3. **`DATA_TRANSFER` 在鱼记的用法是硬伤**：官方要求「在数据传输时，应用需要更新进度，如果进度长时间（首次更新超过 10 分钟）未更新，数据传输的长时任务会被取消。**更新进度的通知类型必须为实况窗**」；而实况窗「**当前仅支持 Phone 和 Tablet 机型**」，其 PROGRESS 场景又明确「不适用场景案例：文件在后台自动上传/下载」。→ **2in1 上 `DATA_TRANSFER` 无法满足进度要求；手机/平板上也无法把「后台自动采集」包装成 PROGRESS。现有「8 分钟续签」是在绕一条官方明确会取消的规则。**
4. **「暂停 ≠ 取消」是官方留下的唯一可恢复语义**：注册 `on('continuousTaskSuspend')` 后，长时任务被暂停时「应用退后台会被挂起，回前台自动激活」——被挂起期间**不能**跑代码，恢复只能靠用户回前台。这不是保活，只是「别被杀」的缓冲。【MCP】`.../harmonyos-references/js-apis-resourceschedule-backgroundtaskmanager`
5. **真正最大的官方「保活红利」在 2in1 生命周期，而不在长时任务**：`deviceTypes` **仅**声明 PC/2in1 的应用，「当用户进行应用间切换时，UIAbility 会保持前台状态，系统不会触发 `onBackground()` 生命周期回调。……由于 UIAbility 运行态长期处于前台状态，故进程长期处于前台状态」——即 **2in1 专属包切走其它应用后进程仍是「前台」，长时任务都不必申请**。本项目 `deviceTypes` 同时含 `phone/tablet/2in1`，因此**用不到**这条红利（见 §5.2）。【MCP】`alliance/document/cn/harmonyos-guides/application-lifecycle`
6. **「后台重申请」是官方明说会失败的**：错误码 `9800005` 的可能原因逐条列出「应用重复申请长时任务」「**在后台申请除播音外新的长时任务类型**」「应用申请 TASK_KEEPING 长时任务时，未申请 ACL 授权」等；同时接入规范禁止「在系统检测到应用不合理使用长时任务，并取消/暂停长时任务后，立即再次申请」。→ 看门狗在后台 `stop + start` 反复拉起的收益很低、风险很高。【本地】`JsEtsAPIReference/errors/backgroundTaskManager错误码.md:85-128`；【MCP】`.../harmonyos-guides/bgtask-design-formula`
7. 由此给出方向性结论：**2in1 上「最稳」= 只保留一条 `TASK_KEEPING` + 去掉后台自动重启 + 用户可感知/可停止；手机/平板不应拿 `DATA_TRANSFER` 硬撑，应转「前台采集 + 短时任务收尾 + 延迟任务自检」并明确降级预期**（三种组合详见 §8）。

---

## 1. 长时任务是什么：官方定位与硬边界

后台任务体系只有四类（长时任务、短时任务、延迟任务、代理提醒），长时任务是唯一能被系统保证「进程不挂起直到任务结束」的机制，但代价是**通知可感知 + 业务类型必须匹配 + 审核可追溯**。

| 官方硬边界 | 原文 | 来源 |
|---|---|---|
| 只能 UIAbility 申请 | 「Stage 模型中，长时任务仅支持 UIAbility 申请」 | 【MCP】`.../continuous-task`（约束与限制·申请限制） |
| 必须有通知 | 「应用申请长时任务成功后，系统会在通知栏显示长时任务通知弹窗，弹窗的生命周期与长时任务的申请周期绑定，当长时任务取消后，通知也随之取消」 | 同上（通知说明） |
| 建议在 onBackground 申请 | 「建议应用将申请长时任务推迟到 onBackground 生命周期函数中执行」 | 同上 |
| 必须真的在干这件事 | 「申请长时任务后，应用未执行相应的业务，系统会对应用进行管控，即应用退至后台会被挂起」「业务类型与申请的不一致……会被挂起或终止」「应用的业务已执行完……会被挂起」 | 同上（运行限制） |
| 后台负载不能超标 | 「若运行长时任务的进程后台负载持续高于所申请类型的典型负载，系统会对应用进行管控，即应用退至后台会被挂起或终止」 | 同上 |
| 挂起 ≠ 一定存活 | 「应用申请了规范内的后台任务，仅会提升应用进程被回收的优先级。当系统资源严重不足时，即使应用进程申请了规范内的后台任务，系统仍会终止部分进程」；且内存/CPU/24h 磁盘 IO 均有配额上限 | 【MCP】`.../background-task-overview` |
| 已取消就要收尾 | 「任务结束后，应用需及时取消该任务。如果任务结束后不取消，应用退至后台时会被挂起」 | 【MCP】`.../continuous-task`（约束与限制·说明） |

一句话：长时任务是「有监督的延长运行」，不是「永久后台」。鱼记把「截屏 + 多模态 API」塞进长时任务，天然处在「业务类型不符 + 负载偏高」的双重风险区。

---

## 2. 全部业务类型总表（2in1 vs Phone/Tablet 适用性）

> 枚举值/配置项来自【MCP】`.../continuous-task`「表 1 长时任务类型」与【本地】`api26/.../backgroundTaskManager.d.ts.md`（`BackgroundTaskMode`）。模块头设备支持：`phone 12+ | 2in1 13+ | tablet 12+ | tv 19+ | wearable 18+`（【本地】`modules/ohos/@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md`）。

| # | 类型（枚举） | 值 | 配置项 | 起始/设备 | 权限 / ACL | 官方关键约束（原文要点） | 对鱼记可行性 | 审核风险 |
|---|---|---|---|---|---|---|---|---|
| 1 | `DATA_TRANSFER` | 1 | `dataTransfer` | 全设备 | `KEEP_BACKGROUND_RUNNING`（normal，无需 AGC） | 「非托管形式的上传、下载」；「进度长时间（首次更新超过 10 分钟）未更新……会被取消」「更新进度的通知类型**必须为实况窗**」；@ohos.request 托管时「即使申请 DATA_TRANSFER……退后台还是会被挂起」 | ⚠️ 现降级路径，但**不可持续**（见 §3.2） | 中高（业务不符） |
| 2 | `AUDIO_PLAYBACK` | 2 | `audioPlayback` | 全设备（12 起元服务） | 同上 | 媒体/游戏流「必须接入 AVSession + AUDIO_PLAYBACK」；无有效音频播放「可能被系统冻结」；接入 AVSession 后系统不发通知 | ❌ 不符 | 极高（静音播放=恶意保活） |
| 3 | `AUDIO_RECORDING` | 3 | `audioRecording` | 全设备 | 同上 | 「录音、录屏退后台」 | ❌ 不符（录屏采帧已移除） | 高 |
| 4 | `LOCATION` | 4 | `location` | 全设备 | `KEEP_BACKGROUND_RUNNING` + 定位用户授权 | 「定位、导航」 | ❌ 不符 | 极高（伪造定位） |
| 5 | `BLUETOOTH_INTERACTION` | 5 | `bluetoothInteraction` | 全设备 | 同上 + 蓝牙权限 | 仅蓝牙任务时断连会被系统取消；「断连后的一段时间内（……最长可达十分钟），系统允许满足如下条件的应用在恢复连接时重新保活」（注册 suspend + 主动重连） | ❌ 无蓝牙业务 | 高 |
| 6 | `MULTI_DEVICE_CONNECTION` | 6 | `multiDeviceConnection` | 全设备 | 同上 + 分布式权限 | 「分布式业务连接、投播」 | ❌ 不符 | 中高 |
| 7 | `VOIP` | 8 | `voip` | 13+ | 同上 | 「某些聊天类应用（具有音视频业务）音频、视频通话时退后台」 | ❌ 不符 | 极高 |
| 8 | `TASK_KEEPING` | 9 | `taskKeeping` | 2in1 常驻；21+ 非 2in1 需 ACL | `KEEP_BACKGROUND_RUNNING`；**2in1 免 ACL**；非 2in1 需 ACL `KEEP_BACKGROUND_RUNNING_SYSTEM` | 「计算任务。使用场景举例：杀毒软件。」2in1 无进度取消规则；非 2in1 需 ACL 才能申请 | ✅ **2in1 主力**（现主路径） | 中（业务需真实计算） |
| 9 | `AV_PLAYBACK_AND_RECORD` | 12 | `avPlaybackAndRecord` | 22+；26 起元服务 | 同上 | 「音视频播放、录制、音视频通话时退后台，上述三种场景选本类型或对应类型均可」 | ❌ 不符 | 极高 |
| 10 | `SPECIAL_SCENARIO_PROCESSING` | 13 | `specialScenarioProcessing` | 22+，**仅 Phone/Tablet/PC-2in1** | ACL：API 24+ 为 `KEEP_BACKGROUND_RUNNING_SPECIAL_SCENARIO`，API 23 及更早为 `KEEP_BACKGROUND_RUNNING_SYSTEM`；**另需向用户弹窗授权** | 场景仅「后台导出媒体文件、使用三方投播组件后台投播、后台室内运动」；「必须单独使用且不支持通知合并」 | ❌ 不符（见 §3.3） | 高（ACL 审批 + 场景审核） |
| 11 | `NEARLINK` | 14 | `nearlink` | 26.0.0（仅 Stage） | 同上 + 星闪权限 | 「通过星闪传输文件时退后台」；断连后 1–10 分钟内重连可重新保活 | ❌ 不符 | 中高 |

**读表要点**：类型是「业务用途声明」，不是「额度档位」。系统会按申请的用途校验实际行为，业务类型不符是**运行限制**明确会触发挂起/终止的情形；上架审核同样按用途审。
- **系统能力**：全部类型统一为 `SystemCapability.ResourceSchedule.BackgroundTaskManager.ContinuousTask`（【本地】`JsEtsAPIReference/api26/openharmony-js/@ohos.resourceschedule.backgroundTaskManager.d.ts.md:35`）。
- **后台网络/写盘**：长时任务保证「应用不会被挂起，直到取消任务」（【MCP】`.../best-practices/bpta-use-of-background-tasks`），故任务期间进程可继续使用 CPU、网络、写盘；但受后台「内存的使用、CPU使用占比，以及24小时磁盘写的IO量」配额约束（【MCP】`.../background-task-overview`）及「后台进程在10分钟内的单核CPU使用率不得超过80%」约束（【MCP】`.../best-practices/bpta-controlling-background-process-cpu`）。唯一例外是上传下载：若交给 `@ohos.request` 托管，「即使申请 DATA_TRANSFER 的后台任务，应用退后台时还是会被挂起」（【MCP】`.../continuous-task`）。

---

## 3. 对鱼记最重要的 4 个类型深度拆解

### 3.1 `TASK_KEEPING`（计算任务）：2in1 唯一现成可用的类型

- 场景举例原文只有一句：「**计算任务。使用场景举例：杀毒软件。**」【MCP】`.../continuous-task`
- 设备与 ACL 原文：「从 API version 21 开始，对 PC/2in1 设备、非 PC/2in1 设备但申请了 ACL 权限为 `ohos.permission.KEEP_BACKGROUND_RUNNING_SYSTEM` 的应用开放；**对 PC/2in1 设备，应用不需要申请 ACL 权限**。API version 20 及之前版本，仅对 PC/2in1 设备开放。」
- **没有** `DATA_TRANSFER` 那种「10 分钟进度更新」规则；一旦申请成功，保证「应用不会被挂起，直到取消任务。任务结束不取消，应用进程会被终止」（【MCP】`.../best-practices/bpta-use-of-background-tasks` 对比表）。
- 受限权限口径（非 2in1 路径）：`KEEP_BACKGROUND_RUNNING_SYSTEM` 在 API 26 声明页被链接到 `restricted-permissions.md` 锚点 ⇒ 属**受限开放权限**（需 ACL 审批）。【本地】`api26/.../backgroundTaskManager.d.ts.md:1215,1234,1332,1369`
- 官方给的受限权限申请口径：「应用使用**计算任务**类型长时任务，可申请 `ohos.permission.KEEP_BACKGROUND_RUNNING_SYSTEM` 权限。典型场景包括：应用需要在后台执行**自动接单等计算类业务**」；且「数据传输、音视频播放……等类型……仅需使用 `KEEP_BACKGROUND_RUNNING` 权限。该权限无需在 AppGallery Connect（简称 AGC）上申请审批」。【MCP】`.../bgtask-design-formula`
- **对鱼记的判定**：2in1 上「截屏 → 变化检测 → 多模态分析」属于端侧计算，**勉强可归入「计算任务」**，且 2in1 无需 ACL，是当前最可行的一条；但「杀毒/自动接单」的举例与「自动记录便签」的差距，仍会在审核/运行管控时被追问（§7）。【未验证：审核员是否接受「自动记录」为计算任务】

### 3.2 `DATA_TRANSFER`：鱼记在当前形态下**不能**长期依赖

原文三连（同一份指南）：
1. 「在数据传输时，若应用使用 @ohos.request（上传下载）托管给系统，即使申请 DATA_TRANSFER 的后台任务，应用退后台时还是会被挂起。」
2. 「在数据传输时，应用需要更新进度，如果进度长时间（首次更新超过 10 分钟）未更新，数据传输的长时任务会被取消。**更新进度的通知类型必须为实况窗**，具体实现可参考 startBackgroundRunning() 中的示例。」
3. 实况窗侧：「实况窗当前仅支持 **Phone** 和 **Tablet** 机型。」「单个实况窗的生命周期最长不超过 **8 小时**」；PROGRESS 场景「**不适用场景案例**：文件在后台自动上传/下载、资源在后台自动导入/导出等」。【MCP】`.../continuous-task`、`.../liveview-introduction`

推导（**推断**）：
- **2in1**：实况窗接口「在 Phone、Tablet 中可正常调用，在其他设备类型中无效果」（【MCP】`.../harmonyos-references/liveview-liveviewmanager`；与模块头「2in1 5.0.1(13)+」口径矛盾，标注于 §9 U2）⇒ 2in1 上无法满足「必须实况窗更新进度」⇒ `DATA_TRANSFER` 会在 10 分钟内被取消。
- **Phone/Tablet**：能开实况窗，但「后台自动上传/下载」被 PROGRESS 场景明确排除 ⇒ 仍不匹配；且实况窗需「开通推送服务权益和开通实况窗服务权益」（AGC 权益审批）。
- 所以现在「8 分钟 `stop + restart`」虽然把 10 分钟红线绕开了，但：(a) 每次重启都会产生一次通知重建/任务中断；(b) 官方接入规范禁止被取消后立即再申请；(c) 后台申请新类型直接命中错误码 9800005。

### 3.3 `SPECIAL_SCENARIO_PROCESSING`：唯一「用户授权换后台」通道，但场景不符

- 类型说明：「特殊场景类型（**仅对 Phone、Tablet、PC/2in1 设备开放**）。使用场景举例：应用在后台导出媒体文件、应用使用三方投播组件在后台进行投播，**场景需与长时任务子类型相匹配**。」
- 附加要求：需 ACL（24+ `KEEP_BACKGROUND_RUNNING_SPECIAL_SCENARIO`；23- `KEEP_BACKGROUND_RUNNING_SYSTEM`）；「必须单独使用且不支持通知合并，即申请或更新长时任务时，长时任务类型只能有特殊场景类型，否则返回错误」；可通过 `requestAuthFromUser` 请求用户授权（会发带声音的横幅通知），`checkSpecialScenarioAuth` 查询结果。【本地】`modules/ohos/@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md:1777`；`api26/...d.ts.md`
- 接入规范另有一句原则：「特殊场景长时任务后台运行开关需由用户授权允许，应用使用特殊场景长时任务时需弹窗询问用户是否允许应用后台执行」。【MCP】`.../bgtask-design-formula`
- **判定**：它确实是「用一次明确授权换更长后台」的官方通道，但准入场景被框死在「媒体导出/投播/室内运动」，鱼记**不属于**；强行套用会同时踩场景审核与 ACL 审批两道关。**不推荐**。

### 3.4 其余类型（`AUDIO_*`/`LOCATION`/`VOIP`/`BLUETOOTH`/`MULTI_DEVICE`/`NEARLINK`/`AV_*`）：全部不适用

这些类型的共同点是「有真实硬件/通信业务发生」。鱼记若申请，必须伪造播放/定位/蓝牙/星闪业务，而接入规范把「应用不得通过后台任务恶意保活」定义为「**未经过用户允许和非正常业务需要的场景下，应用持续在后台运行**」；违规后果从「立刻禁止违规场景长时任务」到「7 个自然日内整改」。【MCP】`.../bgtask-design-formula`

---

## 4. API 机制详解（API 12 → API 26）

### 4.1 两代接口

| 代 | 接口 | 关键点 |
|---|---|---|
| 单任务（API 12–） | `startBackgroundRunning(context, bgMode, wantAgent)` / `stopBackgroundRunning(context)` | 「一个 UIAbility（FA 模型则为 ServiceAbility）同一时刻仅支持通过本接口申请一个长时任务」；需权限 `ohos.permission.KEEP_BACKGROUND_RUNNING`；申请成功「会有通知栏消息，没有提示音」【MCP】`.../harmonyos-references/js-apis-resourceschedule-backgroundtaskmanager` |
| 多任务（API 21+） | `startBackgroundRunning(context, request: ContinuousTaskRequest)`，返回 `ContinuousTaskNotification`；`updateBackgroundRunning`、`stopBackgroundRunning(context, continuousTaskId)`、`getAllContinuousTasks(context[, includeSuspended])` | 「从 API version 21 开始，支持一个 UIAbility 同一时刻申请多个长时任务，最多可申请 10 个……」；`updateBackgroundRunning` 只能更新 21 接口申请的任务、且「同主/子类型只能更新 wantAgent」、含数据传输类型更新失败【MCP】`.../continuous-task`、`.../js-apis-...` |

> 数量限制原文还带一句对保活有利的话：「如果一个应用创建了多个 UIAbility，一个 UIAbility 申请长时任务后，**整个应用下的所有进程均不会被挂起**」——意味着鱼记只需保住**一条**任务，不必为每个进程申请。
- **重复调用**：同一 UIAbility 用单任务接口再次申请、或重复取消，都会返回 `9800005`（可能原因第 1 条「应用重复申请长时任务」、第 2 条「应用重复取消长时任务」）（【本地】`JsEtsAPIReference/errors/backgroundTaskManager错误码.md:97-98`）——即「先 stop 再 start 续签」本身就在错误码的射程内。

### 4.2 `ContinuousTaskRequest` 与子类型

- 字段：`backgroundTaskModes` / `backgroundTaskSubmodes` / `wantAgent` / `combinedTaskNotification?` / `continuousTaskId?`
- 方法：`isModeSupported()`、`requestAuthFromUser(context, cb)`（仅 `MODE_SPECIAL_SCENARIO_PROCESSING`）、`checkSpecialScenarioAuth(context)`（22+）；26.0.0 新增 `requestAuthFromUserByDialog`、`checkSpecialScenarioAuthResult`。【本地】`api26/.../backgroundTaskManager.d.ts.md`
- 子类型 `BackgroundTaskSubmode` 11 项（车钥匙 1、普通通知 2、实况窗通知 3、音频播放普通通知 4、AVSession 5、录音 6、录屏 7、语音通话 8、媒体处理 9、视频直播 10、运动 11）——它们是**通知形态/业务细分**，不是「保活档位」。【本地】`api26/...d.ts.md`
- 通知合并规则：包含数据传输不可合并；合并后不可取消/不可解合并；点击跳首个任务对应 UIAbility。（同上）
- **对鱼记**：`DATA_TRANSFER` 若要合规，子类型必须走「实况窗通知」，即 3.2 的死结；`TASK_KEEPING` 无强制子类型，走普通通知即可。

### 4.3 取消与暂停语义（决定「不稳定」体验的部分）

| 回调 | 起始 | 原文要点 |
|---|---|---|
| `on('continuousTaskCancel')` | 15+ | `ContinuousTaskCancelReason`：1 `USER_CANCEL`、2 `SYSTEM_CANCEL`、3 `USER_CANCEL_REMOVE_NOTIFICATION`（预留未启用）、4–11 全部「预留接口，暂未启用」【MCP】`.../js-apis-resourceschedule-backgroundtaskmanager`（本地同文档 :1500-1540） |
| `on('continuousTaskSuspend')` | 20+ | 「长时任务处于暂停状态时，应用退后台会被挂起，回前台自动激活」；`suspendState`：false=激活、true=暂停 |
| `on('continuousTaskActive')` | 20+ | 从暂停恢复激活（本项目用它触发 `onWakeDetected`，方向正确） |

**注意**：当前系统真正会返回的取消原因只有 `USER_CANCEL`（用户主动停止）与 `SYSTEM_CANCEL`（系统管控）；代码里「`USER_CANCEL_REMOVE_NOTIFICATION` 视为用户取消」是保守处理，但该原因**预留未启用**，当前不会出现。

### 4.4 错误码 `9800005`：现有「看门狗重申请」的直接风险

`9800005 长时任务校验失败` 可能原因包含（原文逐条）：「应用重复申请长时任务」「**在后台申请除播音外新的长时任务类型**」「只有特定设备才能申请长时任务 TASK_KEEPING」「应用申请 TASK_KEEPING 长时任务时，未申请 ACL 授权」「数据传输类型不支持通知合并」等。【本地】`JsEtsAPIReference/errors/backgroundTaskManager错误码.md:85-128`

对照本项目 `MemoryEngine.ets:2251-2275 keepaliveTick()`：60 秒一次检查，`!continuousRunning` 就 `ensureContinuousTask()`，且 dataTransfer 每 8 分钟主动 `stop+start`。这条路径在**前台**没问题，但一旦进程已在后台、任务被系统取消，再申请即可能命中「在后台申请除播音外新的长时任务类型」而失败——这正好解释了「后台保活不稳定」的一部分现象（**推断**，需真机复现日志确认）。

---

## 5. 设备差异：2in1 与 Phone/Tablet 的三条分水岭

### 5.1 ACL 与设备支持

| 维度 | PC/2in1 | Phone / Tablet |
|---|---|---|
| 长时任务基础权限 `KEEP_BACKGROUND_RUNNING` | 需要；「权限级别：normal，授权方式：系统授权（system_grant）」⇒ 无需 AGC 审批【MCP】`.../permissions-for-all` | 同左 |
| `TASK_KEEPING` 准入 | **免 ACL**（21+ 说明：PC/2in1 不需要 ACL） | 需 ACL `KEEP_BACKGROUND_RUNNING_SYSTEM`（受限开放权限，AGC 审核） |
| `DATA_TRANSFER` 进度要求 | 需实况窗；实况窗在 2in1「无效果」⇒ **无法满足**（口径矛盾见 §9 U2） | 实况窗可用，但 PROGRESS 场景排除「后台自动」⇒ 仍不符 |
| `SPECIAL_SCENARIO_PROCESSING` | 支持（22+） | 支持（22+） |
| 多任务上限 | 单个 UIAbility 最多 10 个（21+） | 同左 |

### 5.2 生命周期差异：本项目「含 phone」反而在 2in1 上更吃亏

- **仅声明 2in1 的应用**：「`module.json5` 文件的 deviceTypes 仅声明支持 PC/2in1 设备的应用……当用户进行应用间切换时，UIAbility 会保持前台状态，系统不会触发 `onBackground()` 生命周期回调。……由于 UIAbility 运行态长期处于前台状态，故**进程长期处于前台状态**，仅在进程正常退出过程中短暂处于后台状态。」【MCP】`.../application-lifecycle`
- **同时支持 phone 的应用**（鱼记现状：`deviceTypes ["2in1","tablet","phone"]`，`harmony/entry/src/main/module.json5:7-11`）：「针对支持在 phone 设备运行的应用……窗口从前台进入后台状态，会驱动 UIAbility 到后台状态」。【MCP】`.../window-lifecycle`
- **推论**：本项目在 2in1 上切换到其它应用时会被正常驱动到 `onBackground`，因此**必须**靠长时任务保活；如果未来要做「2in1 专属包（`deviceTypes` 仅 2in1）」，则官方语义下进程始终前台，**长时任务本身都可省去**（但 Web 引擎对隐藏窗口的定时器节流仍需实测，见 §9 U3）。
- 另外 2in1/Tablet 上「用户通过 Dock 栏退出，UIAbility 的 `onDestroy` **不保证回调**」（【MCP】`.../app-stop`）⇒ 不能把「退出时 `stopBackgroundRunning`」当成清理保证；`EntryAbility.ets:22` 的 `onDestroy` 清理只是尽力而为。

### 5.3 实况窗的设备口径矛盾（影响 DATA_TRANSFER 判定）

| 文档 | 原文 | 冲突 |
|---|---|---|
| 实况窗简介 | 「实况窗当前仅支持 **Phone** 和 **Tablet** 机型」 | 2in1 不支持 |
| `liveViewManager` API 参考 | 模块头「phone 5.0.0(12)+ \| **2in1 5.0.1(13)+** \| tablet 5.0.0(12)+」，但每个接口「设备行为差异：该接口在 Phone、Tablet 中可正常调用，在其他设备类型中无效果」 | 自相矛盾 |

**本文取「2in1 上实况窗无效果」作为工作假设**（更保守，也与 PROGRESS 场景排除后台自动任务一致），并列为未验证项 U2。

### 5.4 审核口径差异：规则条目未列 2in1

官方应用市场「规则」条目（长时任务）原文：「应用或元服务应合理使用后台长时任务：1. 仅允许针对原定用途使用后台任务。 2. 后台任务可以让用户主动开始和停止。 3. 后台任务执行期间用户可感知。 其中原定用途需要提前声明（如：在提交应用市场应用功能介绍中说明）」，其「适用设备」列的是「**手机、平板**、智能穿戴、轻量级智能穿戴」，**不含 PC/2in1**。【MCP】`.../standard-background-task`

推断：2in1 应用的审核口径可能另有规则/更宽松（未验证 U4），但**不要**据此假设 2in1 可以随便保活——`bgtask-design-formula` 的接入规范与「恶意保活」定义没有排除 2in1。

### 5.5 系统级白名单 / 耗电优化豁免：官方**不存在**面向普通应用的入口

- 检索结论：以「应用保活 白名单 耗电优化 后台运行 豁免」「系统白名单」「耗电优化豁免」等在 harmonyos_knowledge 中检索，命中均为通用机制文档（`background-task-overview`、`bpta-power-consumption-experience` 等），**未出现**任何「申请加入保活白名单 / 申请耗电豁免」的官方入口、资质或申请表单。⇒ **普通三方应用没有官方保活白名单**（未验证 U13：是否存在仅面向企业/系统应用/运营商定制的非公开通道）。
- 官方文档体系中与「豁免」最接近的三样东西，都不是白名单：

| 机制 | 性质 | 可用性 | 对鱼记 |
|---|---|---|---|
| `MODE_SPECIAL_SCENARIO_PROCESSING` + `requestAuthFromUser` | **逐次用户授权**（会发带声音的横幅通知），不是后台白名单 | 场景限定「媒体导出 / 三方投播 / 后台室内运动」，另需 ACL（24+ `KEEP_BACKGROUND_RUNNING_SPECIAL_SCENARIO`） | ❌ 场景不符（§3.3） |
| 仅 2in1 声明（`deviceTypes` 只写 2in1） | **设备模型差异**（进程长期前台），不是豁免申请 | 平台默认行为，无需申请 | ⚠️ 可选增强（§5.2 / U3） |
| `backgroundProcessManager.setPowerSaveMode`（2in1，20+） | **解除能效模式 / CPU 资源限制**，不解除挂起 | 需 `ohos.permission.BACKGROUND_MANAGER_POWER_SAVE_MODE`；设备行为差异「该接口在 PC/2in1 中可正常调用，在其他设备类型中返回 801 错误码」 | ⚠️ 只提升 CPU 供给，不延长后台寿命（U10） |

- `setPowerSaveMode` 可申请条件原文（三项满足其一）：「应用未获取系统焦点，未执行音频或界面刷新操作」「无法通过框架层获取电源锁」「应用需要执行压缩、解压缩、编译等耗时较长的计算任务，不希望这些任务受到显著的 CPU 资源限制（即被迫进入能效模式）」；`PowerSaveMode.EFFICIENCY_MODE=1`「不会跟随系统进入能效模式」、`DEFAULT_MODE=2`「跟随系统」。【本地】`JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.backgroundProcessManager (后台子进程管控).md`
- 另有「应用快启（hyperstartup）」类文档，定位是冷启动加速，与后台保活不是同一机制（未逐字核实，不计入可用手段）。
- **结论**：不要等「白名单」；普通应用的合规空间只有四条——业务类型匹配、用户主动触发、后台执行可感知、不绕过系统管控。

---

## 6. 鱼记现状体检（代码 × 官方条款）

| # | 现有行为 | 代码位置 | 对应官方条款 | 判定 |
|---|---|---|---|---|
| 1 | 2in1 优先 `taskKeeping`，失败降级 `dataTransfer` | `MemoryEngine.ets:2170-2200`（`ensureContinuousTask`）；`Index.ets:2792-2834` | `TASK_KEEPING` 2in1 免 ACL；`DATA_TRANSFER` 需实况窗进度 | ⚠️ 降级路径本身不可持续（§3.2） |
| 2 | `dataTransfer` 每 8 分钟 `stop + start` 续签 | `MemoryEngine.ets:126,140-144,2251-2275` | 10 分钟未更新即取消；接入规范「不得……立即再次申请」 | ❌ 高风险，建议移除 |
| 3 | 看门狗 60s 检查，`!continuousRunning` 立即重申请 | `MemoryEngine.ets:2251-2257` | 错误码 9800005「在后台申请除播音外新的长时任务类型」；「不得在系统……取消/暂停后，立即再次申请」 | ❌ 大概率失败 + 违规 |
| 4 | 系统取消后指数退避（2s 起，上限 60s）自动重申请 | `MemoryEngine.ets:2101-2127` | 同上；`SYSTEM_CANCEL` 后应停止并提示用户 | ❌ 建议改为「通知用户 + 一键恢复」 |
| 5 | `TASK_KEEPING` 也做 30 分钟 stop/restart 续签 | `MemoryEngine.ets:2258-2274` | `TASK_KEEPING` 无进度规则，「任务结束不取消→进程终止」 | ⚠️ 无必要，增加中断面 |
| 6 | 用户主动停止后不再拉起（`continuousUserCancelled`） | `MemoryEngine.ets:2105-2112` | 审核规则「后台任务可以让用户主动开始和停止」 | ✅ 合规 |
| 7 | 长时任务由 Web 设置开关触发（用户主动） | `Index.ets:3600-3648`（`fishnote://startNativeCollector` / `requestBackgroundRunning`） | 「不得在非用户主动行为触发的场景，申请长时任务后台运行」 | ✅ 合规 |
| 8 | 通知栏常驻长时任务通知，未改文案 | `startBackgroundRunning` 调用处 | 「不得修改长时任务通知内容（数据传输任务除外……仅限进度展示）」 | ✅ 合规 |
| 9 | 后台每 30–60s 截屏 + 图像差分 + 多模态 HTTP | `MemoryEngine.ets` 采集循环 | 「后台负载持续高于所申请类型的典型负载……会被挂起或终止」；后台进程 10 分钟单核 CPU ≤80% | ⚠️ 负载与「计算任务典型负载」不匹配（推断） |
| 10 | 全仓**无**实况窗、**无** `dataTransfer` 进度更新 | `grep liveViewManager` 无命中 | `DATA_TRANSFER` 明确要求实况窗进度 | ❌ 硬伤 |
| 11 | `SYSTEM_FLOAT_WINDOW`（ACL）用于置顶胶囊 | `module.json5:38-66` | 受限权限，官方开放场景为「多人视频通话、屏幕共享」；代码注释已自认「发布签名/上架会被驳回」 | ❌ 上架风险（仅调试可留） |
| 12 | 2in1 上含 phone 声明 ⇒ 切应用会 `onBackground` | `module.json5:7-11` | 【MCP】`.../window-lifecycle` | ℹ️ 现状可解释「2in1 上仍需要保活」 |

---

## 7. 合规红线清单（长时任务相关）

1. **不得恶意保活**：「应用不得通过后台任务恶意"保活"。恶意"保活"：指的是未经过用户允许和非正常业务需要的场景下，应用持续在后台运行。」【MCP】`.../bgtask-design-formula`
2. **不得非用户主动触发申请**；**不得在用户主动停止后立即再申请**；**不得在系统取消/暂停后立即再申请**（同上）。
3. **不得修改长时任务通知内容**（数据传输进度除外，且仅限进度展示）（同上）。
4. **用途必须真实**：类型与实际业务不一致 → 运行期被挂起/终止（`continuous-task` 运行限制）+ 上架审核「仅允许针对原定用途」+「原定用途需要提前声明」。【MCP】`.../standard-background-task`
5. **受限权限需 AGC 审批**：「当前仅少量符合特殊场景的应用可在通过审批后，使用受限权限……AGC 将根据应用的使用场景审核是否可以使用对应的受限权限。如不符合，应用的上架申请将被驳回」。【本地】`JsEtsAPIReference/guides/受限开放权限.md:7-9`；【MCP】`.../restricted-permissions`
6. **后台资源配额**：内存/CPU/24h 磁盘写 IO 有上限，超限进程被终止；后台进程 10 分钟单核 CPU ≤80%。【MCP】`.../background-task-overview`、`.../best-practices/bpta-controlling-background-process-cpu`

---

## 8. 三种推荐组合（最稳 / 最合规 / 最省电）

> 前提：**只做研究不改代码**；下列是组合建议，落地由实现侧决策。共同前提是「用户主动开启自动记录」这一现状保持不变（已合规）。

### 8.1 最稳（2in1 主战场，推荐默认）

```
L1 长时任务：只申请一条 TASK_KEEPING（不降级、不并申请 dataTransfer）
L2 续期策略：删除 8 分钟 / 30 分钟 stop+start；改为「申请成功后不主动重启」
L3 异常恢复：仅响应 continuousTaskSuspend（UI 显示"已暂停"）与 continuousTaskActive（恢复采集）
            系统取消（SYSTEM_CANCEL）后不自动重申请 → 通知用户「点击恢复」
L4 回前台补偿：onForeground 立即补采一次 + 补发错过的分析
L5 兜底：切后台瞬间申请短时任务（3 分钟/次）覆盖文件落盘与网络收尾
```

- 依据：`TASK_KEEPING` 在 2in1 免 ACL 且无进度取消规则；删除 stop/start 后不踩「重复申请/后台申请」错误码；「暂停 ≠ 取消」由系统在回前台自动激活。
- **可选增强（需产品决策）**：做「2in1 专属包」（`deviceTypes` 仅 `2in1`），按官方文档此时进程长期前台，长时任务仅作为兜底——这是所有官方路径里最接近「真保活」的一条（未验证 U3）。
- 取舍：只保 2in1；手机/平板需另选 8.2/8.3；去掉自动重启后，极端情况下（系统回收）需要用户手动恢复，必须做好 UI 提示。

### 8.2 最合规（全设备可上架）

```
2in1：TASK_KEEPING（免 ACL）+ 用户可见的任务通知 + 用户主动开启/停止
Phone/Tablet：不申请 DATA_TRANSFER（无实况窗进度 → 必被取消，且业务不符）
             改为「前台采集 + 短时任务（3min/次、10min/天）收尾 + 延迟任务（≥2h）自检 + 代理提醒提醒用户」
上架材料：在应用市场介绍中声明「自动记录 = 端侧计算任务」的用途边界
不做：伪造音频/定位/蓝牙业务；不改通知文案；被取消后不自动重申；不把 SYSTEM_FLOAT_WINDOW 带进发布包
```

- 依据：审核规则要求「原定用途提前声明」「用户可感知」「用户可主动停止」；手机/平板没有免 ACL 的 `TASK_KEEPING`。
- 取舍：**手机/平板无法 7×24 无感采集**，必须向用户明示「仅前台/亮屏记录 + 定时提醒」；2in1 仍是最佳体验设备。

### 8.3 最省电（几乎不保活）

```
长时任务：不申请
调度：延迟任务按活跃分组频率（≥2h，最长 48h）+ 代理提醒（用户可见的定时提醒）
采集：仅在应用前台/窗口可见时采集；回前台做一次批量补采 + 落盘
```

- 依据：`work-scheduler` 的频率表（活跃分组 2h / 经常使用 4h / 常用 24h / 极少使用 48h；受限使用、从未使用禁止）；每次回调最长 2 分钟。
- 取舍：记录密度最低、时延大；但完全避开长期后台负载与审核争议，续航最好。

### 8.4 取舍对照

| 组合 | 2in1 持续采集 | Phone/Tablet 持续采集 | 审核风险 | 耗电 | 实现改动 | 适用判断 |
|---|---|---|---|---|---|---|
| 最稳（8.1） | ✅ 高（去掉自动重启后仍连续） | ❌ 不承诺 | 中（计算任务用途需说明） | 中高 | 小（删续签/看门狗重申请） | ✅ 首选：用户主战场是 2in1 |
| 最合规（8.2） | ✅（TASK_KEEPING） | ⚠️ 仅前台 + 兜底 | 低 | 中 | 中（分区策略 + 文案/上架说明） | 若要同时上手机/平板 |
| 最省电（8.3） | ⚠️ 仅前台/提醒 | ⚠️ 仅前台/提醒 | 极低 | 低 | 中（删除长时任务链路） | 若审核/续航优先 |
| 现状（对照） | ⚠️ 反复重申请 | ❌ dataTransfer 必取消 | 中高 | 高 | — | 不建议继续 |

**建议落地顺序**：先按 8.1 收敛 2in1 路径（删除 8/30 分钟续签与后台自动重申请，保留 suspend/active + 回前台补偿），再按 8.2 给手机/平板单独设降级策略与用户提示，最后用真机压测验证 §9 的 U1–U6。

---

## 9. 未验证清单（真机/在线全文核对项）

| # | 断言 | 状态 | 验证方式 |
|---|---|---|---|
| U1 | 鱼记「截屏 + 多模态分析」能被审核接受为 `TASK_KEEPING` 计算任务 | 推断（举例仅「杀毒软件」「自动接单」） | 提交审核说明 + 工单确认 |
| U2 | 2in1 上实况窗完全无效果（`liveViewManager` 模块头写了 2in1 支持，接口又写仅 Phone/Tablet） | 文档矛盾，未验证 | 2in1 真机调用 `isLiveViewEnabled` 观察 |
| U3 | 仅声明 2in1 的包在窗口隐藏后进程仍可跑满采集循环（官方说长期前台，但 Web 引擎可能节流隐藏窗口的 JS 定时器） | 推断 | 2in1 真机：最小化/切换后观察采集时间戳 |
| U4 | 2in1 应用的市场审核规则是否独立于手机/平板（规则条目适用设备未列 2in1） | 推断 | 咨询 AGC/华为工单 |
| U5 | 后台重申请 `TASK_KEEPING` 实测是否返回 9800005 | 推断（依据错误码可能原因） | 真机复现并抓 hilog |
| U6 | `TASK_KEEPING` 在 2in1 上被系统判定「负载高于典型负载」的阈值 | 未验证 | 长时间压测 + `top -p <pid>` |
| U7 | 后台每 30–60s 截屏 + HTTP 的实际单核 CPU 是否超 80%（10 分钟窗口） | 未验证 | 同上 |
| U8 | `continuousTaskSuspend` 在 2in1 上实际由哪些业务触发（除数据/音频/定位等既有规则外） | 未验证 | 真机触发设备负载/低电量场景 |
| U9 | `KEEP_BACKGROUND_RUNNING_SYSTEM` 的权限级别/是否支持证书授权（本地受限权限副本未收录该条目） | 未验证（API 26 声明页链接到 restricted-permissions） | 在线 restricted-permissions 全文 |
| U10 | `backgroundProcessManager.setPowerSaveMode`（2in1）能否对 UIAbility 主进程设置（模块级说明「仅对 OH_Ability_StartNativeChildProcess 创建的子进程生效」，但参数说明写「进程号」） | 文档歧义，未验证 | 2in1 真机试调 |
| U11 | 同一 UIAbility 同时申请 `TASK_KEEPING + DATA_TRANSFER` 是否可行（21+ 多任务允许 10 个，但通知合并规则排除数据传输） | 未验证 | 真机试申请 |
| U12 | `USER_CANCEL_REMOVE_NOTIFICATION`（值 3）是否真的永不返回（文档写「预留接口，暂未启用」） | 未验证 | 删通知实测 |
| U13 | 是否存在非公开的保活白名单 / 耗电豁免通道（企业、系统应用、运营商定制） | 未验证（公开文档中未找到任何入口） | 工单/合作渠道确认 |

---

## 10. 证据索引

### 10.1 在线文档（【MCP】，developer.huawei.com/consumer/cn/doc/）

| 主题 | 文档 id |
|---|---|
| 长时任务(ArkTS)：类型表/约束/运行限制/通知/开发步骤 | `alliance/document/cn/harmonyos-guides/continuous-task` |
| 后台任务管理 API：申请/取消/暂停/枚举/错误语义 | `alliance/document/cn/harmonyos-references/js-apis-resourceschedule-backgroundtaskmanager` |
| 后台任务概述：四类任务/资源配额/回收优先级 | `alliance/document/cn/harmonyos-guides/background-task-overview` |
| 长时任务接入规范（含恶意保活定义、受限权限口径、处罚） | `alliance/document/cn/harmonyos-guides/bgtask-design-formula` |
| 应用市场「规则」条目（长时/短时/延迟/代理提醒） | `alliance/document/cn/harmonyos-guides/standard-background-task` |
| 应用后台运行最佳实践（对比表） | `alliance/document/cn/best-practices/bpta-back-task-implement` |
| 后台任务类型对比（长时任务不挂起等） | `alliance/document/cn/best-practices/bpta-use-of-background-tasks` |
| 后台进程 CPU 约束（10 分钟单核 ≤80%） | `alliance/document/cn/best-practices/bpta-controlling-background-process-cpu` |
| 应用生命周期 / PC-2in1 应用模型特征 | `alliance/document/cn/harmonyos-guides/application-lifecycle` |
| 不同设备 UIAbility 生命周期差异化行为 | `alliance/document/cn/harmonyos-guides/window-lifecycle` |
| 应用退出（PC/2in1）/ Dock 栏退出不保证 onDestroy | `alliance/document/cn/harmonyos-guides/app-stop-for-2in1`、`.../app-stop` |
| 实况窗简介（仅 Phone/Tablet、8 小时、PROGRESS 场景限制） | `alliance/document/cn/harmonyos-guides/liveview-introduction` |
| liveViewManager API（设备口径矛盾） | `alliance/document/cn/harmonyos-references/liveview-liveviewmanager` |
| 短时任务(ArkTS)（配额/超时） | `alliance/document/cn/harmonyos-guides/transient-task` |
| 延迟任务(ArkTS)（上限/频率/2 分钟） | `alliance/document/cn/harmonyos-guides/work-scheduler` |
| 开放权限（`KEEP_BACKGROUND_RUNNING` normal/system_grant） | `alliance/document/cn/harmonyos-guides/permissions-for-all` |
| 受限开放权限（AGC 审批口径） | `alliance/document/cn/harmonyos-guides/restricted-permissions` |

### 10.2 本地离线资料（【本地】，`/home/user/.dsh/skills/harmony-next/references/`）

| 主题 | 路径（行号） |
|---|---|
| 后台任务管理 API（中文，API 12–23 快照） | `JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md:955-961,1425-1540,1775-1777` |
| 后台任务管理 API（API 26 英文声明，`BackgroundTaskMode`/ACL 链接） | `JsEtsAPIReference/api26/openharmony-js/@ohos.resourceschedule.backgroundTaskManager.d.ts.md:780-1010,1215,1234,1332,1369` |
| 后台任务错误码（9800005 可能原因） | `JsEtsAPIReference/errors/backgroundTaskManager错误码.md:85-128` |
| 后台子进程管控（`setPowerSaveMode`，2in1） | `JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.backgroundProcessManager (后台子进程管控).md` |
| 代理提醒（AGC 开放能力 8 工作日） | `JsEtsAPIReference/guides/代理提醒（ArkTS）.md` |
| 受限开放权限（本地副本仅 3 条，未含 KEEP_BACKGROUND_RUNNING_SYSTEM） | `JsEtsAPIReference/guides/受限开放权限.md:7-9` |
| 离线资料索引 | `INDEX.md`、`TASK_MAP.md`、`KITS.md` |

### 10.3 本项目代码（只读引用）

| 主题 | 位置 |
|---|---|
| `deviceTypes` / `backgroundModes` / 权限声明 | `harmony/entry/src/main/module.json5:7-11,12-67,81-88` |
| 长时任务申请/监听/看门狗/续签 | `harmony/entry/src/main/ets/memory/MemoryEngine.ets:126,140-144,2092-2281` |
| ArkWeb 壳第二条保活链路（含短时任务兜底） | `harmony/entry/src/main/ets/pages/Index.ets:2787-2971,3600-3648` |
| 生命周期清理/前后台快照 | `harmony/entry/src/main/ets/entryability/EntryAbility.ets:22,109-121` |

---

## 11. 调研边界

- 本文基于**官方文档 + 本地 API 声明 + 只读代码**，未做真机实验；所有推断集中于 §9。
- 截屏 API 与 `CUSTOM_SCREEN_CAPTURE` 权限本身的 ACL/合规问题超出本文范围（见另一份调研/02 文档），本文只在与长时任务类型匹配相关处提及。
- 与 [02-alternatives.md](./02-alternatives.md) 的分工：02 覆盖「长时任务之外」的机制（短时/延迟/代理提醒/悬浮窗/重新拉起），本文只负责「长时任务本体」的类型、语义、设备差异与审核口径；两份文档的推荐结论一致：**2in1 走 `TASK_KEEPING`，手机/平板必须降低预期**。
