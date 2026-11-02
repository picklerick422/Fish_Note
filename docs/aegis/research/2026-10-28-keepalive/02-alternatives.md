# 02 · 后台保活与「被挂起后重新拉起」机制调研

- 调研对象：HarmonyOS NEXT / HarmonyOS 6.x，SDK **26.0.0**（API 26；底座 OpenHarmony Ohos_sdk_public 26.0.0.105）
- 调研日期：2026-10-28；性质：**只读调研，不改代码**
- 配套文档：[01-current-implementation.md](./01-current-implementation.md)（鱼记现状审计）
- 证据约定：
  - `【本地】` = 离线 skill 资料，绝对路径 `/home/user/.dsh/skills/harmony-next/references/...`
  - `【MCP】` = harmonyos_knowledge 在线文档（developer.huawei.com），标注文档 URI
  - `【未验证】` = 推断 / 本地资料未逐字覆盖 / 需要真机或在线全文核对
- 本文回答的问题：**除了「长时任务 + 全局悬浮窗」，官方还有哪些合法机制能让应用在后台继续跑代码、或在被挂起/回收后重新被拉起？**

---

## 0. 结论速览（先看这里）

1. **平台没有「普通应用永久后台运行」的合法后门。** 官方只承认四类后台任务：短时任务、长时任务、延迟任务、代理提醒（【MCP】`alliance/document/cn/harmonyos-guides/background-task-overview`）。任何超出这四类的「保活」都属于违规表述（见 §3.7 违规处罚标准原文）。
2. **「模拟定位」不是保活手段。** 它是 hdc/testhelper 的位置注入测试命令（【MCP】`.../testhelper-guidelines`）+ `Location.isFromMock` 字段（【MCP】`.../js-apis-geolocationmanager`，26.0.0 新增），既不改变后台调度、也不产生可用的 CPU/网络配额；把「正在定位」伪装成业务属于**恶意保活**（§4）。
3. **真正有用的只有两条杠杆**：
   - **长时任务 `TASK_KEEPING`（计算任务）**：2in1/PC 免 ACL、无进度约束（【MCP】`.../continuous-task`）——鱼记已在用，是 2in1 上最稳的一条；
   - **可见悬浮窗**：2in1/Tablet 从 **API 18** 起，应用退后台后「无需校验 BACKGROUND 权限也可以拉起其他 Ability」（【MCP】`.../component-startup-rules` 原文）——悬浮窗不仅能钉前台，还能**给「兜底拉起」开权限口子**。
4. **能「重新拉起应用」的官方机制极其有限**：延迟任务（最短 2h、单次回调最长 2min，跑在系统拉起的 Extension 进程里）、代理提醒（到点只发通知/横幅，**不执行应用代码**）、以及用户手动打开。**没有任何机制能保证「进程被杀后自动重启并继续采集」**。
5. **对鱼记的推荐组合**（详见 §6）：
   - **2in1**：长时任务 `TASK_KEEPING` + 可见悬浮窗（顺带豁免后台拉起限制）+ 短时任务兜底 + 延迟任务 2h 级自检/补偿；
   - **手机/平板**：没有免 ACL 的 `TASK_KEEPING`（需 `KEEP_BACKGROUND_RUNNING_SYSTEM` ACL），只能 `DATA_TRANSFER` + 实况窗进度 + 8 分钟续签，或走 ACL 审批；**必须向用户明示「不能 7×24 无感后台采集」**。
6. **不要做的三件事**：伪造定位/音频/蓝牙业务换保活；用 request 后台传输「借下载保活」（官方明确托管给系统的传输即使申请 `DATA_TRANSFER`，应用退后台仍会被挂起）；频繁 start/stop 长时任务规避「业务已执行完」（官方列为违规）。

---

## 1. 问题拆解与判定标准

鱼记当前依赖「长时任务 + 全局悬浮窗」两层，用户反馈「保活还不够稳定」。把问题拆成三个独立问题，才能对应到不同机制：

| 编号 | 问题 | 对应机制 |
|---|---|---|
| Q1 | 进程**不被挂起**，代码能持续跑 | 长时任务（各种类型）、悬浮窗钉前台 |
| Q2 | 进程被挂起/回收后，**重新被拉起** | 延迟任务、代理提醒、用户手动、系统事件 |
| Q3 | 拉起后**快速恢复采集** | 本地落盘 + 启动补偿（工程问题，非平台机制） |

评测一份机制时统一看 7 个字段：准入/权限、拉起粒度、回调能跑多久、能否执行应用代码、能否重建采集、审核合规风险、对鱼记的适用性。

---

## 2. 机制总表

> 说明：「能后台跑代码?」指**系统保证进程不被挂起**的前提下，应用代码是否真的会被执行；「能重启采集?」指能否让鱼记的「截图→AI→落盘」循环重新跑起来。

| 机制 | 官方文档 | 准入/权限/ACL | 拉起粒度与延迟 | 能后台跑代码? | 能重启采集? | 审核/合规风险 | 本项目建议 |
|---|---|---|---|---|---|---|---|
| 长时任务 `TASK_KEEPING`（计算任务） | 【MCP】`.../continuous-task` | `ohos.permission.KEEP_BACKGROUND_RUNNING` + `backgroundModes:["taskKeeping"]`；**2in1/PC 免 ACL**；非 2in1 需 ACL `KEEP_BACKGROUND_RUNNING_SYSTEM` | 无（申请后持续，直至取消/被系统判定无业务） | ✅ | ✅（进程还活着时） | 中：必须真实计算业务，否则被判「未执行业务」 | ✅ 主力（2in1 已用） |
| 长时任务 `DATA_TRANSFER` | 同上 | 同 `KEEP_BACKGROUND_RUNNING`；`dataTransfer` | 无（但需进展） | ⚠️ 仅「非托管」传输；进度 10min 未更新即取消 | ✅（进程还活着时） | 中：需实况窗更新进度，否则取消 | ⚠️ 手机/平板降级方案 |
| 长时任务 `LOCATION` | 同上 | `LOCATION`（用户授权）+ 可选 `LOCATION_IN_BACKGROUND`；`location` | 无 | ✅ | ✅（进程还活着时） | **高**：需真实定位/导航业务，鱼记不符 | ❌ 不用 |
| 长时任务 `AUDIO_PLAYBACK` | 同上 | `audioPlayback`；流类型 MUSIC/MOVIE/AUDIOBOOK/GAME **必须接 AVSession** | 无 | ✅ | ✅（进程还活着时） | **极高**：静音播放=恶意保活 | ❌ 不用 |
| 长时任务 `BLUETOOTH_INTERACTION` | 同上 | `bluetoothInteraction`；蓝牙权限 | 无；断连后系统取消，10min 内可重新保活 | ✅ | ✅（进程还活着时） | **高**：需真实蓝牙业务 | ❌ 不用 |
| 长时任务 `MULTI_DEVICE_CONNECTION` | 同上 | `multiDeviceConnection`；分布式权限 | 无 | ✅ | ✅（进程还活着时） | 中高：需真实分布式业务 | ❌ 不用 |
| 长时任务 `MODE_SPECIAL_SCENARIO_PROCESSING` | 同上 | `specialScenarioProcessing`（22+，Phone/Tablet/PC/2in1），子模式如后台媒体导出 | 无 | ✅ | ✅（进程还活着时） | 中：场景限定（媒体导出/投播/室内运动） | ❌ 不适用 |
| 短时任务 `requestSuspendDelay` | 【本地】`.../@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md:1412`；【MCP】`.../background-tasks-glossary` | 无权限，配额机制（Transparency Quota） | 退后台后最长 **3 分钟**（低电 1 分钟） | ✅（3 分钟内） | ⚠️ 只争取几分钟 | 低 | ✅ 兜底（切换窗口/续签空窗） |
| 延迟任务 WorkScheduler | 【本地】`.../@ohos.resourceschedule.workScheduler (延迟任务调度).md`；【MCP】`.../work-scheduler` | 无需权限，注册 `WorkSchedulerExtensionAbility`（`type:"workScheduler"`） | 最短 **2 小时**（活跃分组 2h/4h/24h/48h 或不许）；单次回调 **最长 2 分钟** | ⚠️ 仅 2 分钟内、跑在独立 Extension 进程 | ⚠️ 不能（见 §3.1） | 低 | ✅ 兜底自检/补偿（不能当主链路） |
| 代理提醒 reminderAgent | 【本地】`.../@ohos.reminderAgentManager (后台代理提醒).md`；【MCP】`.../reminder-agent`（代理提醒 ArkTS 指南） | `PUBLISH_AGENT_REMINDER`；手机/平板/PC·2in1 需 AGC 申请权益（8 工作日）+ 分类白名单 | 到点（倒计时/日历/闹钟） | ❌ 不执行应用代码（系统代发通知） | ❌ 最多弹通知，用户点才拉起 | 中：营销类不支持 | ⚠️ 仅当「定时提醒用户」 |
| 后台下载/上传（`@ohos.request`） | 【MCP】`.../js-apis-request`；【MCP】`.../continuous-task` DATA_TRANSFER 说明 | 无 | 系统代理传输，应用退后台仍会被挂起 | ❌（托管后传输由系统做，代码不跑） | ❌ | 低 | ❌ 不能保活 |
| 通知 / 实况窗 | 【MCP】`.../liveview-introduction`、`.../notification-glossary` | 通知需授权 | 瞬时/时段性展示 | ❌ | ❌ | 低 | ⚠️ 仅作长时任务通知载体 |
| 可见悬浮窗（`TYPE_FLOAT` 全局悬浮窗 / 闪控窗） | 【MCP】`.../window-type-overview`、`.../global-floating-window-guide`；`.../component-startup-rules` | 全局悬浮窗：`SYSTEM_FLOAT_WINDOW`（受限 ACL，且仅 2in1）；闪控窗：`USE_FLOAT_BALL`+`FLOAT_VIEW`（受限 ACL） | 不计时（用户删除即失效） | ✅（进程状态为前台，官方生命周期表） | ✅ 并且在 2in1/Tablet **API18+ 豁免后台拉起限制** | 中高：ACL 审核；全局悬浮窗官方场景不含本用途 | ✅ 2in1 主力；手机/平板用闪控窗需评估 ACL |
| 应用自启/关联启动 | 【本地】`.../@ohos.app.ability.autoStartupManager (应用自启动管理).md` | 仅 `getAutoStartupStatusForSelf()` 读取（API21+，Phone/PC·2in1/Tablet/Wearable） | 无第三方设置接口 | — | ❌ | 低 | ⚠️ 引导用户手动开，不依赖 |
| 状态栏（API21+ 豁免） | 【MCP】`.../component-startup-rules` | 原文「如果应用自身已经添加到状态栏……无需校验 BACKGROUND 权限也可以拉起自身的 UIAbility」 | — | — | ⚠️ 语义未验证 | 未验证 | ⚠️ 待查（§7） |
| 待机分组 / 省电 / 后台白名单 | 【MCP】`.../work-scheduler`（表1）、`.../background-task-overview` | 无普通应用可申请的保活白名单【未验证】 | — | — | ❌ | — | ❌ 不可依赖 |

---

## 3. 逐机制核查（含原文引用）

### 3.1 延迟任务 WorkScheduler

**是什么**：应用退后台后被放入执行队列，满足触发条件后由系统统一调度拉起。它**不是**「定时器」，而是「系统在合适时机给你一个 2 分钟窗口」。

**原文与硬规则**

- 回调载体（【MCP】`alliance/document/cn/harmonyos-guides/work-scheduler`）：
  - 「系统会根据内存、功耗、设备温度、用户使用习惯等统一调度拉起应用。」
  - 「系统会为应用单独创建一个 Extension 扩展进程用以承载 WorkSchedulerExtensionAbility，并给 WorkSchedulerExtensionAbility 一定的活动周期。」
- **单次回调上限 2 分钟**（同上）：「WorkSchedulerExtensionAbility 单次回调最长运行 2 分钟。如果超时不取消，系统会终止对应的 Extension 进程。」
  - 佐证【本地】`JsEtsAPIReference/modules/ohos/@ohos.WorkSchedulerExtensionAbility (延迟任务调度回调).md:70`：`onWorkStop` 触发条件「当延迟任务 2 分钟超时或应用调用 stopWork 接口取消任务时」。
- **循环任务最小间隔 2 小时**（【本地】`.../@ohos.resourceschedule.workScheduler (延迟任务调度).md:488`）：「对于循环任务，任务执行间隔至少 2 小时。设置了循环任务时间间隔时，须同时设置是否循环或循环次数中的一个。」
- **执行频率按「应用活跃分组」分级**（【MCP】`.../work-scheduler` 表 1）：

| 应用活跃分组 | 延迟任务最小间隔 |
|---|---|
| 活跃分组 | 2 小时 |
| 经常使用分组 | 4 小时 |
| 常用分组 | 24 小时 |
| 极少使用分组 | 48 小时 |
| 受限使用分组 | 禁止 |
| 从未使用分组 | 禁止 |

- **数量上限**：一个应用同一时刻最多申请 **10 个**延迟任务（同指南「约束与限制」）。
- **触发条件**（【本地】`@ohos.resourceschedule.workScheduler` 的 `WorkInfo`）：`networkType`、`isCharging`、`chargerType`、`batteryLevel`、`batteryStatus`、`storageRequest`、`isDeepIdle`、`idleWaitTime`；另有 `isRepeat`、`repeatCycleTime`、`repeatCount`、`isPersisted`（系统重启后任务可恢复）、`earliestStartTime`（22+，首次执行距申请时间的毫秒数）、`parameters`（仅 number/string/boolean）。
- **权限**：开发步骤写明「导入模块，无需配置权限」，只需在 `module.json5` 的 `extensionAbilities` 注册 `type:"workScheduler"`。
- **2in1 可用性**：本地与在线文档均**未列出设备限制**；推断 2in1 可用【未验证】。

**关键限制：回调里能不能「续命」？**

- 官方原文（【MCP】`.../continuous-task`「申请限制」）：「Stage 模型中，长时任务仅支持 UIAbility 申请；FA 模型中，长时任务仅支持 ServiceAbility 申请。」
- ⇒ `WorkSchedulerExtensionAbility` 是 ExtensionAbility，**不能申请长时任务**（推断；具体错误码【未验证】）。
- 想「拉起 UIAbility」则受《组件启动规则》约束（§3.9）。
- 可行做法：在 2 分钟窗口内做**纯本地短动作**——自检状态、补写落盘、写标记文件、发一条本地通知（用户点通知再拉起应用）。

**对鱼记的结论**：延迟任务**不能**作为 30–60s 采集链路；只能作为「2 小时级看门狗 / 补偿入口 / 提醒用户」。

### 3.2 代理提醒 reminderAgent

- 定位（【本地】`.../@ohos.reminderAgentManager (后台代理提醒).md`）：「当应用被冻结或应用退出时，定时提醒功能将被系统服务代理。」类型：倒计时、日历、闹钟。
- 权限：`ohos.permission.PUBLISH_AGENT_REMINDER`；使用前需 `notificationManager.requestEnableNotification`。
- **准入（关键）**（【本地】`JsEtsAPIReference/guides/代理提醒（ArkTS）.md`）：设备范围=手机/平板/PC·2in1/智慧屏/智能穿戴；**手机、平板、PC/2in1 存在管控** ⇒ 需在 AGC「开发与服务 → 项目设置 → 开放能力管理 → 代理提醒」申请权益，**8 个工作日反馈**；应用分类白名单=工具、商务、效率、金融理财、教育、生活服务、旅游、医疗、运动健康、游戏；**营销类场景不支持**；通过后「调试与发布须重新生成 Profile 并手动签名」。
- 到点行为：`wantAgent` 的 `pkgName/abilityName`「指明提醒到达时自动拉起的目标包名/ability 名（**如果设备在使用中，则只弹出通知横幅框**）」；`maxScreenWantAgent` 为「预留接口，暂不支持使用」。
- **结论**：代理提醒**不执行应用代码**，不能重启采集；只能作为「提醒用户 / 用户点击后拉起」的兜底，且准入成本高、有合规限制。

### 3.3 后台下载/上传（`@ohos.request`）

- 能力（【MCP】`.../js-apis-request`）：上传下载、后台代理传输、进度监控、断点续传、后台任务管理；「request 暂不支持在 Extension 中调用」。
- 前台/后台模式（【本地】`.../@ohos.request (上传下载).md` 的 `Mode`）：`FOREGROUND`（前台任务）/`BACKGROUND`（后台任务）；「当应用的前台任务切换到后台一段时间后会显示运行失败或暂停，而后台任务不受此操作影响」。
- **与 `MODE_DATA_TRANSFER` 的关系（决定性原文）**（【MCP】`.../continuous-task`「关于 DATA_TRANSFER 说明」）：
  - 「在数据传输时，若应用使用 `@ohos.request` 托管给系统，即使申请 DATA_TRANSFER 的后台任务，应用退后台时还是会被挂起。」
  - 「在数据传输时，应用需要更新进度，如果进度长时间（首次更新超过 10 分钟）未更新，数据传输的长时任务会被取消。更新进度的通知类型必须为实况窗。」
- ⇒ 两点结论：① **request 托管传输不能给应用进程保活**（应用照样被挂起，只是传输由系统代理继续，属「下载/上传本身」的能力，不是「代码继续跑」）；② **long-task DATA_TRANSFER 面向「非托管」传输**（场景原文：「非托管形式的上传、下载，如在浏览器后台上传或下载数据。」）。
- 由此也否掉一种常见「奇技」：**靠常驻小文件循环下载维持进程活跃——不成立**（应用仍被系统挂起，`request` 的后台任务在系统侧跑，不会回调应用代码；即便回调，也无法在挂起态执行）。

### 3.4 定位类长时任务 + 「模拟定位」是否算保活

**MODE_LOCATION 准入与成本**

- 类型表（【MCP】`.../continuous-task`）：`LOCATION`「定位导航」，配置项 `location`，场景「定位、导航」；API 26 起支持元服务。
- 权限路径（【本地】`JsEtsAPIReference/guides/开放权限（用户授权）.md`）：`ohos.permission.LOCATION_IN_BACKGROUND` 为开放权限（user_grant），申请流程须先申请前台定位（`APPROXIMATELY_LOCATION`/`LOCATION`），再引导用户到系统设置授予后台定位。原文：「当前系统提供了长时任务机制，对于需要在后台使用位置的应用，结合自身业务场景，可通过申请 LOCATION 类型的长时任务和前台位置权限的方式在后台获取位置，而不必申请后台位置权限。」
- 失败码（【本地】`.../@ohos.geoLocationManager (位置服务).md:424-425`）：`LOCATING_FAILED_LOCATION_PERMISSION_DENIED = -2`、`LOCATING_FAILED_BACKGROUND_PERMISSION_DENIED = -3`（「应用在后台时位置权限校验失败导致持续定位失败」）。
- **审核**：定位类长时任务面向导航/运动轨迹等真实定位业务；鱼记是「看屏幕内容」，业务不一致，属违规使用场景（§3.7）。

**模拟定位（mock location）—— 不是保活手段，明确证伪**

- 官方文档（【MCP】`alliance/document/cn/harmonyos-guides/testhelper-guidelines`）原文：「`testhelper enable-location-mock` 启用位置模拟功能。启用后支持使用 `testhelper set-mocked-locations` 命令设置模拟位置信息」——这是 **hdc + testhelper 的测试命令**，属开发调试工具。
- API 侧证据（【MCP】`.../js-apis-geolocationmanager`）：`Location` 新增字段 `isFromMock`（26.0.0）「true：位置信息来自于位置模拟功能」——只是**标签字段**，不产生后台执行能力。
- 旧的 `enableLocationMock/setMockedLocations` 在本地 `@ohos.geolocation`/`@ohos.geoLocationManager` 文档中 **0 命中**；当前 API 版本是否仍对三方开放【未验证】。
- **结论**：模拟定位**不改变进程调度、不产生 CPU/网络配额、不会阻止挂起**，与保活无因果关系；把它当成「让应用一直在定位所以不会被挂起」的说法**没有文档依据**。相反，用虚假定位支撑「定位长时任务」属于伪造业务场景，会命中恶意保活违规。

### 3.5 音频后台播放（`AUDIO_PLAYBACK`）作为保活的代价

- 接入规范（【MCP】`.../continuous-task`「关于 AUDIO_PLAYBACK 说明」）：「当应用需要在后台播放媒体类型（流类型为 `STREAM_USAGE_MUSIC`、`STREAM_USAGE_MOVIE`、`STREAM_USAGE_AUDIOBOOK`）和游戏类型（`STREAM_USAGE_GAME`）时，必须接入媒体会话服务（AVSession）并申请 AUDIO_PLAYBACK 类型长时任务。」「如果应用不满足上述接入规范，退至后台播放时会被系统静音并冻结……直到应用重新切回前台时，才会解除静音并恢复播放。」「应用申请 AUDIO_PLAYBACK 类型长时任务，退至后台时，如果设备没有有效音频播放，应用可能被系统冻结。」
- AVSession 后台播放模式（【MCP】`.../avsession-background-scene`）：「对于 AVSessionType 为 audio 类型的应用，系统默认值为 `ENABLE_BACKGROUND_PLAY`，video 类型默认值为 `DISABLE_BACKGROUND_PLAY`。」
- **代价**：静音播放维持后台 = 典型「恶意保活」；且用户可感知（通知栏播放卡片），审核与处罚风险最高。**鱼记不应使用**。

### 3.6 蓝牙 / 多设备协同 / 特殊场景

- `BLUETOOTH_INTERACTION`（【MCP】`.../continuous-task`）：场景「通过蓝牙传输文件时退后台」；断连后「系统将取消应用的蓝牙长时任务」，官方给了「断连后一段时间内（最长可达十分钟）」重新保活的条件（注册 `on('continuousTaskSuspend')`、BLE `startScan`、扫描到后 `connect`；API 26 起 BR 断连可用 `onAclStateChange`）。
- `MULTI_DEVICE_CONNECTION`：场景「分布式业务连接、投播」（API 12 起支持元服务）。
- `MODE_SPECIAL_SCENARIO_PROCESSING`（22+，仅 Phone/Tablet/PC/2in1）：场景「在后台进行导出媒体文件，使用三方投播组件在后台进行投播，应用在后台有室内运动场景」；另有子模式 `SUBMODE_MEDIA_PROCESS_NORMAL_NOTIFICATION`（后台视频导出，【MCP】`.../bpta-video-background-export`）。
- `MODE_NEARLINK`（26.0.0）：星闪传输；断连后重新保活机制与蓝牙类似。
- **代价**：这些类型都要求**真实业务**在上演；鱼记没有蓝牙/分布式/媒体导出业务，借用即为违规。

### 3.7 违规边界（必须写进设计约束）

【MCP】`alliance/document/cn/harmonyos-guides/bgtask-design-formula`（Background Tasks Kit 违规处罚标准）原文列出的违规行为包括：

- 「应用在长时任务类型规定的场景范围外使用。」
- 「应用执行完规定场景的业务后，未及时取消长时任务。」
- 「在非用户主动行为触发的场景下，申请长时任务后台运行，用户对应用后台运行无明确的预期。」
- 「用户主动停止（通过删除长时任务通知、删除 AVSession 通知等方式）并取消长时任务后，立即再次申请长时任务。」
- 「在系统检测到应用不合理使用长时任务，并取消/暂停长时任务后，不得立即再次申请长时任务。」
- 「修改长时任务通知内容。」
- 「应用通过后台任务恶意“保活”。恶意“保活”，指的是未经过用户允许和非正常业务需要的场景下，应用持续在后台运行。」

处罚：严重 → 立刻在违规场景禁止使用长时任务；轻微 → 7 个自然日内整改，否则禁止。

> 对鱼记的直接含义：① 自动记录必须在用户**明确开启**后运行，且界面上要能解释「为什么在后台」；② 续签失败/被用户删通知后**不要立刻重申请**；③ 不能为了保活伪装成定位/音频/蓝牙业务。

### 3.8 通知 / 实况窗是否提升保活

- 实况窗是**通知的一种形态**（胶囊态/卡片态，锁屏、通知中心、状态栏），特点「时段性、时效性、变化性」（【MCP】`.../liveview-introduction`）。
- 「系统实况窗由系统代理创建的实况窗通知，第三方应用无法直接创建，但可通过发布相同 ID 的通知更新其中指定内容」（【MCP】`.../notification-glossary`）。
- 长时任务通知与申请周期绑定：用户删除通知 → 系统自动停止长时任务（【MCP】`.../continuous-task`「关于长时任务通知说明」）。
- **未找到任何「通知/实况窗可提升进程优先级或保活」的官方表述**【未验证】。结论：通知/实况窗是**长时任务的用户感知载体**（`DATA_TRANSFER` 的进度通知甚至必须是实况窗），本身不是保活来源。

### 3.9 前后台判定、后台启动与「悬浮窗豁免」（对兜底拉起最关键）

【MCP】`alliance/document/cn/harmonyos-guides/component-startup-rules`（组件启动规则（Stage 模型））原文：

> 「位于后台的 UIAbility 应用，启动组件需校验 BACKGROUND 权限 `ohos.permission.START_ABILITIES_FROM_BACKGROUND`（该权限仅系统应用可申请）。前后台应用的判断依据：若应用进程获焦或所属的 UIAbility 组件位于前台则判定为前台应用，否则为后台应用。对于 2in1 和 Tablet 设备：从 API version 18 开始，如果应用已创建在前台显示的悬浮窗，当该应用退至后台时，无需校验 BACKGROUND 权限也可以拉起其他 Ability。」

要点：

1. **「前台应用」判定是「获焦或 UIAbility 在前台」**，比「进程状态」严格——单纯「进程内有一个可见窗口（悬浮窗）」在生命周期表里能让进程处于「前台状态」（【MCP】`.../application-lifecycle`），但**不等于**「应用是前台应用」；所以悬浮窗本身不能替代长时任务。
2. **API 18+ 的悬浮窗豁免仅限 2in1 和 Tablet**，且前提是「已创建在前台显示的悬浮窗」——这正好解释了鱼记「胶囊可见时更稳」的现象，但**手机不适用**。
3. API 21+ 另有「如果应用自身已经添加到状态栏……无需校验 BACKGROUND 权限也可以拉起自身的 UIAbility」——「添加到状态栏」具体指什么、如何操作，本地/在线文档未展开【未验证】。

### 3.10 待机分组 / 省电模式 / 低电量 / 白名单

- 应用活跃分组（【MCP】`.../work-scheduler` 表 1）同时是延迟任务的频率分级依据，说明系统对应用的后台资源按「用户使用习惯」分组管理。
- 第三方应用**能否查询/修改自身分组：未找到 API**【未验证】。
- 低电量：短时任务最长从 3 分钟降为 1 分钟（【本地】`@ohos.resourceschedule.backgroundTaskManager:1412`）；长时任务在「后台负载持续高于所申请类型的典型负载」时会被挂起或终止（【MCP】`.../continuous-task`「运行限制」）。
- 资源配额：内存、CPU、24h 磁盘写 IO 均有上限，「超过配额上限时，如果进程处于前台，系统会有对应的 warning 日志，如果进程处于后台，系统会终止该进程」（【MCP】`.../background-task-overview`）。
- **保活白名单**：未找到普通应用可申请的「后台运行/保活白名单」；系统应用/企业 MDM 另有能力，不对三方开放【未验证】。PC/2in1 是否存在「电池优化」类用户设置未验证。

### 3.11 自启 / 关联启动 / 开机自启 / 2in1 系统设置

- 【本地】`.../@ohos.app.ability.autoStartupManager (应用自启动管理).md`：API 21+，仅提供 `getAutoStartupStatusForSelf(): Promise<boolean>`（查询「用户是否设置了开机自启动」），设备范围 Phone / PC·2in1 / Tablet / Wearable；**没有设置接口**——即三方应用只能**查询**、不能**设置**开机自启。
- 关联启动（拉起其他应用）受 §3.9 后台启动限制约束。
- **2in1「应用后台运行」类系统设置：未找到官方文档**【未验证】。反而 2in1 的窗口生命周期差异本身对鱼记有利：2in1 应用「仅启动时切前台、退出时切后台」，应用间切换不触发 `onBackground`（【MCP】`.../application-lifecycle`；另见【MCP】`.../window-lifecycle`「不同设备 UIAbility 生命周期的差异化行为」）。

---

## 4. 专节：「模拟定位」到底能不能保活？

**结论：不能。** 依据链：

1. 模拟定位的官方入口是 **hdc 测试命令**（【MCP】`.../testhelper-guidelines`：`testhelper enable-location-mock` / `testhelper set-mocked-locations`），不是应用 API，不能由应用在运行时开启并持续生效。
2. `Location.isFromMock`（26.0.0，【MCP】`.../js-apis-geolocationmanager`）只是标记「位置来自模拟功能」，与调度/保活无关。
3. 保活的裁决者是**进程调度状态**：进程被挂起后「无法使用软件资源（如公共事件、定时器等）和硬件资源（CPU、网络、GPS、蓝牙等）」（【MCP】`.../background-task-overview`）。模拟位置既不阻止挂起，也不恢复调度。
4. 即便应用能自己调 mock 接口（旧 API），也只是「输入假坐标」，不会让系统给应用额外后台配额；反而会命中「应用在长时任务类型规定的场景范围外使用」的违规条款（【MCP】`.../bgtask-design-formula`）。

**因此**：把「模拟定位」列入保活候选属于误判，应在设计上排除；若要验证，唯一正确做法是看进程是否还有调度（`trace`/hilog 观察），而不是看定位是否在更新。

---

## 5. 保活分层模型（建议工程落地按层设计）

| 层 | 机制 | 作用 | 鱼记落地 |
|---|---|---|---|
| L0 | 可见悬浮窗（`TYPE_FLOAT` / 闪控窗） | 进程状态=前台；2in1/Tablet API18+ 顺带豁免后台拉起限制 | 2in1 保留胶囊；手机/平板评估闪控窗（ACL） |
| L1 | 长时任务 `TASK_KEEPING` | 防挂起（2in1 免 ACL、无进度约束） | 主力，`onBackground` 申请 |
| L1' | 长时任务 `DATA_TRANSFER`（+实况窗进度） | 防挂起（手机/平板降级路径） | 仅 ACL 不通过时使用，8 分钟续签 |
| L2 | 短时任务（3 分钟） | 退后台瞬间的缓冲窗口 | 采集 tick 前/切窗口时申请 |
| L3 | 延迟任务（≥2h，2min 回调） | 看门狗：自检、补偿、提醒 | 每 2h 自检一次，发现断采就发通知/拉起 |
| L4 | 代理提醒 / 通知 | 用户感知与手动恢复入口 | 不需要 |
| L5 | 用户设置（自启动、电池优化） | 兜底 | 设置页引导用户开启，不依赖 |

**硬边界**：L1 失效（用户删通知、系统判定无业务、负载过高）后，**没有任何机制保证自动恢复采集**；L3 只能保证「2 小时后有机会跑 2 分钟本地代码」，且受活跃分组降频（常用 24h、极少 48h）。

---

## 6. 推荐组合

### 6.1 2in1 / PC（鱼记主目标平台）

1. **L1 长时任务 `TASK_KEEPING`**：`backgroundModes:["taskKeeping","dataTransfer"]`；2in1 免 ACL、无进度约束（【MCP】`.../continuous-task`）；在 `onBackground` 申请以避免前台常驻通知。
2. **L0 可见悬浮窗**：保留现有胶囊；利用 API 18+ 悬浮窗豁免（2in1/Tablet）在后台拉起自身 Ability 做恢复。
3. **L2 短时任务**：切窗口/退后台瞬间申请，覆盖续签空窗。
4. **L3 延迟任务**：每 2 小时一次自检（读本地状态文件，判断多久没采集；异常则发通知/拉起）。注意 2 分钟回调上限与活跃分组降频。
5. **L5 引导用户**：设置页说明「需保持长时任务通知」「不要删除通知」，并提供「一键恢复采集」。

### 6.2 手机 / 平板

1. **L0 闪控窗（floatView，API 26 新能力）或通知**：全局悬浮窗仅 2in1；闪控窗可后台显示但需 `USE_FLOAT_BALL` + `FLOAT_VIEW` 两个受限 ACL（审批成本高，且闪控窗模板/尺寸受系统约束）。
2. **L1 长时任务**：`TASK_KEEPING` 在非 2in1 需 ACL `KEEP_BACKGROUND_RUNNING_SYSTEM`（受限权限，需 AGC 审批）；拿不到就只能 `DATA_TRANSFER` + 实况窗进度 + 8 分钟续签，且存在被系统判定「业务类型不符」的风险（截屏+AI 不是数据传输业务，**这是当前方案最大的合规隐患**）。
3. **L2 + L3** 同 2in1。
4. **必须降低用户预期**：手机/平板无法 7×24 无感后台采集；产品上应提供「仅在前台/亮屏时记录」「定时提醒用户打开」等模式。

### 6.3 明确不要做

- 伪装定位 / 静音音频 / 假蓝牙 / 假分布式业务换保活（违规，可被禁用长时任务）；
- 用 `request` 常驻下载「续命」（无效：应用仍被挂起）；
- 被取消后立刻重新申请长时任务（官方明列为违规）；
- 修改长时任务通知文案（违规）。

---

## 7. 未验证清单（后续真机/文档核对项）

| # | 断言 | 状态 | 验证方式 |
|---|---|---|---|
| 1 | `WorkSchedulerExtensionAbility` 回调内不能 `startBackgroundRunning` | 推断（依据：Stage 长时任务仅 UIAbility 申请） | 真机试跑，记录错误码 |
| 2 | 延迟任务回调内 `startAbility` 拉起 UIAbility 会被后台启动限制拦截 | 推断 | 真机试跑；查 `component-startup-rules` 全文与错误码文档 |
| 3 | 延迟任务在 2in1 上可用 | 未验证（文档未列设备限制） | 真机申请一个 2h 任务观察是否触发 |
| 4 | 「添加到状态栏」（API21+ 豁免）的具体含义与操作 | 未验证 | 在线文档全文检索；问华为工单 |
| 5 | 代理提醒数量上限值 | 未验证（仅有错误码 1700002） | 查 `@ohos.reminderAgentManager` 全文错误码表 |
| 6 | 三方能否查询自身「应用活跃分组」 | 未验证 | 检索 `usageStatistics` 相关 API |
| 7 | 普通应用是否存在可申请的「后台运行白名单」 | 倾向不存在（未找到） | 检索受限权限清单与 Background Tasks Kit FAQ |
| 8 | 2in1 是否存在「应用后台运行」类系统设置 | 未验证 | 真机设置页 + 官方 FAQ |
| 9 | 低电量/省电模式挂起长时任务的具体阈值 | 未验证 | 真机低电量场景压测 |
| 10 | `request` 后台任务在应用进程被杀后是否继续 | 推断继续（系统代理） | 真机杀进程观察传输 |
| 11 | 通知/实况窗能否提升进程优先级 | 未找到官方表述 | 检索通知/实况窗文档全文 |
| 12 | 悬浮窗豁免（API18）在 2in1 真机上的实际生效条件 | 原文已确认，行为未实测 | 真机：后台 + 胶囊可见 + startAbility |

---

## 8. 证据索引

### 8.1 在线文档（【MCP】，developer.huawei.com/consumer/cn/doc/）

| 主题 | URI |
|---|---|
| Background Tasks Kit 简介（四类后台任务/配额/挂起） | `alliance/document/cn/harmonyos-guides/background-task-overview` |
| 长时任务(ArkTS)（类型表/约束/运行限制/DATA_TRANSFER 说明） | `alliance/document/cn/harmonyos-guides/continuous-task` |
| 延迟任务(ArkTS)（回调 2 分钟/活跃分组频率/10 个上限） | `alliance/document/cn/harmonyos-guides/work-scheduler` |
| 组件启动规则（Stage 模型）（后台启动/悬浮窗豁免/状态栏豁免） | `alliance/document/cn/harmonyos-guides/component-startup-rules` |
| 应用前后台切换（进程状态表） | `alliance/document/cn/harmonyos-guides/application-lifecycle` |
| 不同设备 UIAbility 生命周期差异化行为 | `alliance/document/cn/harmonyos-guides/window-lifecycle` |
| 网络连接管理（后台 2 秒冻结网络/12 秒释放） | `alliance/document/cn/harmonyos-guides/application-network-reconnection` |
| Background Tasks Kit 违规处罚标准（恶意保活） | `alliance/document/cn/harmonyos-guides/bgtask-design-formula` |
| 代理提醒开发指南（准入/白名单/8 工作日） | `alliance/document/cn/harmonyos-guides/reminder-agent`（对应本地 `guides/代理提醒（ArkTS）.md`） |
| 实况窗介绍 / 通知术语 | `alliance/document/cn/harmonyos-guides/liveview-introduction`、`.../notification-glossary` |
| testhelper 指南（模拟定位命令） | `alliance/document/cn/harmonyos-guides/testhelper-guidelines` |
| 位置服务 API（`isFromMock`） | `alliance/document/cn/harmonyos-references/js-apis-geolocationmanager` |
| 上传下载 API（request） | `alliance/document/cn/harmonyos-references/js-apis-request` |
| 全局悬浮窗开发指导 | `alliance/document/cn/harmonyos-guides/global-floating-window-guide` |
| 窗口类型概述（全局悬浮窗/闪控窗/闪控球） | `alliance/document/cn/harmonyos-guides/window-type-overview` |
| 后台视频导出最佳实践（特殊场景子模式） | `alliance/document/cn/best-practices/bpta-video-background-export` |
| AVSession 后台播放场景 | `alliance/document/cn/harmonyos-guides/avsession-background-scene` |

### 8.2 本地离线资料（【本地】，`/home/user/.dsh/skills/harmony-next/references/`）

| 主题 | 路径 |
|---|---|
| 延迟任务 API（2 小时最小间隔/WorkInfo 字段） | `JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.workScheduler (延迟任务调度).md:488` |
| 延迟任务回调（2 分钟超时） | `JsEtsAPIReference/modules/ohos/@ohos.WorkSchedulerExtensionAbility (延迟任务调度回调).md:70` |
| 代理提醒 API | `JsEtsAPIReference/modules/ohos/@ohos.reminderAgentManager (后台代理提醒).md` |
| 代理提醒指南（AGC 准入/白名单） | `JsEtsAPIReference/guides/代理提醒（ArkTS）.md` |
| 后台任务管理 API（短时任务 3 分钟/1 分钟） | `JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md:1412` |
| 上传下载 API（Mode 前后台） | `JsEtsAPIReference/modules/ohos/@ohos.request (上传下载).md` |
| 位置服务 API（错误码 -2/-3） | `JsEtsAPIReference/modules/ohos/@ohos.geoLocationManager (位置服务).md:424-425` |
| 开放权限（用户授权）（LOCATION_IN_BACKGROUND） | `JsEtsAPIReference/guides/开放权限（用户授权）.md` |
| 应用自启动管理 API（仅查询） | `JsEtsAPIReference/modules/ohos/@ohos.app.ability.autoStartupManager (应用自启动管理).md` |

---

## 9. 调研边界

- 本文基于 **文档 + 本地 API 声明**，未做真机实验；标「未验证」的条目需真机或在线全文核对。
- MCP `searchDocuments/getDocumentsById` 期间出现过 `fetch failed` 抖动，重试后恢复；引用以成功取回的原文为准。
- 未覆盖：企业 MDM Kit 的后台管控能力、系统应用专属接口（`@ohos.app.ability.appManager` 的 kill/属性查询等）、华为推送（Push Kit）的离线唤醒路径——若要「云端推送唤醒」可作为下一轮调研项（Push Kit 的「通知消息 + 点击拉起」不是保活，但可作恢复入口）。
