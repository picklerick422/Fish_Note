# HarmonyOS SDK 26.0.0（API 26）平台能力调研：自动记录「实时化」的边界

> 调研基线：项目目标 SDK **26.0.0**（`harmony/build-profile.json5`：`compatibleSdkVersion` / `targetSdkVersion` = 26.0.0）；SDK 26.0.0 Release 于 **2026-08-29** 发布，底座 OpenHarmony `Ohos_sdk_public 26.0.0.105`。
> 证据来源两类，全文按此标注：
> - **【本地】** = harmony-next skill 离线引用库，根目录 `/home/user/.dsh/skills/harmony-next/references/`（下文路径均从此根开始，均给绝对路径）
> - **【MCP】** = harmonyos_knowledge 检索到的官方在线文档，标注文档标题 + alliance URI
>
> 证据强度标记：**原文**（文档逐字）/ **推断**（多份官方文档拼接，未逐字验证）/ **未验证**（无官方文档，或需真机实测）。本报告**不采信**「仓库历史结论」作为平台结论，但会引用仓库现状做对照。
> 本文件是本次调研的唯一产物；除它之外未修改任何文件。

---

## 0. 结论速览（先看这 9 条）

1. **平台层做不到「实时」（秒级/连续帧）采集，也做不到「零成本高频」。** API 26 没有新增任何截屏/屏幕流/帧回调 API：`screenshot` 仍只有 `capture()` 单帧与 `pick()` 框选两个接口。录屏（AVScreenCapture，且只有 C/NDK 接口）是唯一能拿连续帧的路径，但用户已实测否决（整机显示帧率下降）。→ **「实时采集」在平台层不可行**；能做到的是「准实时」——单帧全屏截图，受调用开销与权限状态约束，实际可用频率在数十秒级（**30–60s 量级为仓库经验，官方无延迟数据，未验证**）。

2. **`screenshot.capture` 的限制与「应用必须在前台/窗口被遮盖」无关。** 文档只写「获取屏幕**全屏**截图…**只能截取全屏**」，可按 `displayId` 截不同屏幕；错误码只有 `201/401/801/1400003`，无任何「窗口可见性」前置条件。且它属于**开放权限** `ohos.permission.CUSTOM_SCREEN_CAPTURE`（API 22 起也可用 `CUSTOM_SCREEN_RECORDING`），不走 ACL。→ 后台截整屏这件事本身是官方支持的。

3. **官方明确「冻结」的是定时器，不是「后台 JS」这个笼统概念；裁决者是「进程是否还有调度」。** 【本地/原文】`js-apis-timer`：「当前应用被切换到后台后，定时器到期不会触发……可以使用 trace 查看进程是否还存在调度，如果没有调度，定时器会被冻结。」而 ArkWeb 的 `onInactive()` 注释【本地/原文】明确写：「the JavaScript is **not** paused. To pause the JavaScript globally, use `pauseAllTimers`」。→ **ArkWeb 自己不会因为页面不可见就暂停 JS；真正让定时器停摆的是进程被挂起（无调度）。**

4. **「进程因可见全局悬浮窗而处于前台」有官方定义（进程状态=前台），但「此时 ArkWeb 后台页面的 JS 是否照跑」官方没有逐字说明 —— 标注未验证。** 可拼的正面证据：进程状态表「所有 UIAbility 后台 + 进程内窗口可见 ⇒ 进程状态=**前台**」；Web 离线组件指导「设置 Web 为 Active 状态来开启渲染引擎，进行**后台渲染**」。反面证据：官方同时建议「预渲染完成后立即停止渲染，防止发热和功耗」。→ 结论按「**条件可，需真机验证**」处理。

5. **「后台每 30–60s 截图 → 原生侧立刻 HTTP 调 AI → 落盘」是可行的，且不必回前台补算 —— 但前提是整条链在原生 ArkTS/TaskPool 侧，不在 ArkWeb 页面里。** HTTP 没有后台禁用条目；长时任务存续且进程未被挂起时，网络/CPU 可用。

6. **后台可靠跑「截图→HTTP→写文件」数小时的载体只有一个：主 HAP 的 UIAbility + 长时任务（TASK_KEEPING，PC/2in1 免 ACL），实际工作放在 ArkTS 主线程或 TaskPool 长时任务里。** Worker 官方原文「**应用挂起后，该应用的 Worker 线程会暂停运行**」→ Worker 不是保活载体；TaskPool `LongTask` 官方写「不设置执行时间上限」；UIExtensionAbility「前后台状态、是否可见均跟随宿主窗口」且「开发者不可以直接继承」；AppServiceExtensionAbility 仅 2in1 且 ACL「只对企业普通应用开放申请」。→ **架构 A 可、B 条件可、C 不可（详见第 7 节）**。

7. **长时任务不是「无限后台」**：它只保证「进程不被挂起/回收优先级提升」，且官方有四条运行期校验（未执行业务/业务类型不一致/业务已执行完/后台负载持续高于典型负载 ⇒ 挂起或取消）。另外「应用进程挂起后，无法使用软件资源（如公共事件、定时器等）和硬件资源（CPU、网络、GPS、蓝牙等）」（【MCP】《后台任务概述》）。

8. **API 26 与悬浮窗相关的最重要变化是「闪控窗（floatView）」全新登场，而不是全局悬浮窗增强。** 全局悬浮窗仍是 PC/2in1 专属 + `SYSTEM_FLOAT_WINDOW` 受限 ACL；闪控窗是 API 26.0.0 新增、系统统一绘制外观（圆角/动效/关闭按钮）、可 `setUIContext()` 加载**自绘的任意 ArkUI 页面**、支持与闪控球绑定，代价是要同时申请 `USE_FLOAT_BALL` + `FLOAT_VIEW` 两个受限 ACL。→ **悬浮窗能承载多复杂，取决于用哪种窗：全局悬浮窗 = 完全自绘、能力最强但只在 2in1；闪控窗 = 可自绘但受模板尺寸/比例与 ACL 约束。**

9. **API 26 对本文问题域的新增能力极少**：后台任务侧只有 `MODE_NEARLINK`、`requestAuthFromUserByDialog`（仅服务 `MODE_SPECIAL_SCENARIO_PROCESSING`）、`SuspendMessage`、取消详情 `detailedReason`；窗口侧有 `setWindowMaskWithAlpha`、`setWindowContainerModalColor`；Web 侧只有安全开关与 cookie 接口。**没有一条能改变「采集频率上限」或「后台 JS 保活」**。

**一句话**：用户问的「为什么不能实时传输、实时 AI 分析」——平台层答案是：**采集只能单帧、频率上限在数十秒级（录屏能实时但已被否决）；AI 分析本身没有平台障碍，卡点在「谁来执行 + 进程是否被挂起」；当前架构把 AI 放在 ArkWeb 页面里，而后台页面 JS 的可靠执行没有官方保证。把「采集 + AI + 落盘」全部搬到原生侧，就能把「回前台才分析」变成「后台每拍即分析」。**

---

## 1. 采集：API 26 有没有新的截屏 / 实时屏幕流能力？

### 1.1 结论

- **没有新增。** API 26 的 `@ohos.screenshot` 声明**只有两个方法**，与 API 14/12 时代完全一致。
- 不存在「持续截屏 / 屏幕帧回调 / 快照缓存 / 低频低成本高频截图」的官方 API。
- 唯一能拿连续帧的是 `AVScreenCapture`（录屏），**只有 C/NDK 接口、没有 ArkTS 接口**，且用户已因「系统压低整机显示帧率」否决。
- `window.getMainWindowSnapshot(windowId[], { useCache })`（API 21+）是**窗口级**快照，能截的对象只能是自己（或已知 windowId）的窗口，不能截整屏 —— 对「记录用户在其他应用里的操作」无效，不能当作 `screenshot.capture` 的低成本替代。

### 1.2 `screenshot.capture` / `pick` 的能力与限制（逐条）

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.screenshot.d.ts.md`
【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.screenshot (屏幕截图).md`
【MCP】《屏幕截图》（`alliance/document/cn/harmonyos-references/js-apis-screenshot`）

| 项目 | 文档原文 / 事实 |
|---|---|
| 方法全集 | `capture(options?: CaptureOption): Promise<image.PixelMap>`（since 14）；`pick(): Promise<PickInfo>`（since 12） |
| 语义 | 「获取屏幕**全屏**截图…**只能截取全屏**…可通过 displayId 截取不同屏幕」 |
| 前台条件 | **无**。文档没有任何「窗口被遮盖 / 应用必须在前台」前置条件；截的是 display 的合成结果 |
| `CaptureOption` 字段 | 仅 `displayId`（14+）与 `blackWindowIds`（21+，仅对闪控球窗口生效——用于把闪控球窗口从截图里抹掉） |
| 权限 | API 22 前：`ohos.permission.CUSTOM_SCREEN_CAPTURE`；API 22 起：`CUSTOM_SCREEN_CAPTURE` 或 `CUSTOM_SCREEN_RECORDING` |
| 权限级别 | `CUSTOM_SCREEN_CAPTURE` 是**开放权限**（`user_grant` / normal，API 14+，Phone/Tablet/PC/2in1），声明 + 运行时弹窗授权即可，**不走 AGC ACL** |
| 设备差异 | API 21 之前 `capture` 仅 2in1/Tablet 可用，其他设备返回 `801`；API 21 起 Phone/2in1/Tablet 可用 |
| 错误码 | 仅 `201`（权限）、`401`（参数）、`801`（设备/形态不支持）、`1400003`（屏幕管理服务未正常启动 / 图形合成渲染异常 → 属瞬时故障，稍候重试） |
| `pick()` | 非 2in1 返回 `801`；2in1 上是**需要用户框选的交互**，绝不能进后台/定时/启动链路 |

→ 对本项目：后台定时截整屏**在平台层是成立的**；`1400003` 只应作为「这一拍失败、下拍重试」处理，而不是「后台记录不可达」的证据（仓库 AGENTS.md 已就此做过更正，本次调研确认该更正是对的）。

### 1.3 调用开销 / 延迟 / 频率上限

- **官方没有任何 `screenshot.capture` 的延迟、帧率或资源开销数据**（本报告检索了 `@ohos.screenshot` 声明与模块文档，两处均无性能描述）→ **未验证**。
- 官方也没有「连续调用」「最小调用间隔」「频率限制」的说明。可确认的间接事实：每次 `capture()` 返回的是 `image.PixelMap`（全屏 RGBA/编码流），后续压缩（`PixelMap.scale` + JPEG 编码）与跨桥传输都会随分辨率线性增长；仓库实测「全屏 PNG base64 有 3–8MB」即为此路径的既知代价（来自 `harmony/entry/src/main/ets/pages/Index.ets` 的 `packCaptureDataUrl` 注释与 AGENTS.md）。
- 实际可用间隔：**30–60s 量级（仓库既有实现的经验值，非官方，未验证）**。本报告不支持任何「1s 级连续截图」的说法：没有官方文档支撑，且与「录屏被否决」的功耗事实相互印证。

### 1.4 `AVScreenCapture`（录屏）的能力与权限成本

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/topics/media/AVScreenCapture.md`
【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/topics/media/native_avscreen_capture.h.md`
【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/topics/media/OH_AVScreenCapture_CaptureStrategy.md`

- **接口形态**：起始版本 10，**仅 native（C/NDK）头文件** `native_avscreen_capture*.h`，**没有 ArkTS/TS 接口**。系统能力 `SystemCapability.Multimedia.Media.AVScreenCapture`。工程要引入 NDK、CMake、`.so`，ArkTS 侧通过 NAPI 封装。
- **两条官方用法**：①录屏取码流（`AcquireVideoBuffer()` 拿 RGBA 帧）②录屏写文件。
- **能力（足以支撑实时）**：连续帧、可设帧率上限（`OH_AVScreenCapture_SetMaxVideoFrameRate`，60FPS 为上限非下限）、可变录制源、隐私遮罩、旋转跟随。
- **API 20+ 录制策略 `CaptureStrategy`**（须在录屏启动前 `SetCaptureStrategy`）：`StrategyForCanvasFollowRotation`（跟随旋转）、`StrategyForKeepCaptureDuringCall`、`StrategyForPrivacyMaskMode`、`StrategyForBFramesEncoding`、`StrategyForPickerPopUp`（false = 应用已指定录屏内容，启动后**无需弹 Picker**；true = 统一弹；不设 = 系统推荐）、`StrategyForFillMode`。
- **API 22+ 交互增强**：`OH_AVScreenCapture_PresentPicker`（录屏中途重新弹 picker 换源，原流程不中断）、`SetCaptureAreaHighlight`、`SetPickerMode`、`ExcludePickerWindows`。
- **权限成本**：运行时需录屏授权弹窗；若希望**免隐私弹窗**需 `ohos.permission.CUSTOM_SCREEN_RECORDING`（**受限权限**：system_basic + AGC ACL，仓库实测未下发 ACL 时安装失败 `code: 9568289`）。即使申请了，用户侧仍可能出现「录屏中」的系统提示与隐私装配流程。
- **状态机**（决定后台可靠性）：`STARTED / CANCELED / STOPPED_BY_USER / INTERRUPTED_BY_OTHER / STOPPED_BY_CALL / MIC_UNAVAILABLE / ENTER_PRIVATE_SCENE / EXIT_PRIVATE_SCENE / STOPPED_BY_USER_SWITCHES`；内容可见性 `OH_SCREEN_CAPTURE_CONTENT_HIDE/VISIBLE/UNAVAILABLE`。→ 来电、隐私场景、用户切换都会中断/隐藏，需要状态回调自愈。
- **否决理由（用户实测，优先级高于任何官方帧率口径）**：录屏会话期间**整机显示帧率被压低**，肉眼可感。注意官方 `SetMaxVideoFrameRate` 的「60FPS 是上限」**不能用来反驳**——它描述的是采集流上限，不是整机显示流畅度。

### 1.5 有没有「连续截图 / 帧回调 / 低成本高频」？

逐项核对（结论：都不存在或都不可用）：

| 候选 | 结论 | 出处 |
|---|---|---|
| 连续截图 API / 截屏流 | **不存在**。`screenshot` 只有单帧 `capture` | 【本地】`api26/openharmony-js/@ohos.screenshot.d.ts.md` |
| 屏幕帧回调（非录屏） | **不存在**。帧回调能力只存在于 `AVScreenCapture`（录屏，C/NDK） | 【本地】`topics/media/AVScreenCapture.md` |
| 屏幕快照缓存 | **不存在屏幕级缓存**。窗口级有 `getMainWindowSnapshot(windowId[], {useCache: boolean})`（API 21+），但**只能作用于已知 windowId 的窗口**（自己的窗口；拿别人 windowId 需受限权限 `VISIBLE_WINDOW_INFO`） | 【本地】`api26/openharmony-js/@ohos.window.d.ts.md` |
| 窗口快照 API | `Window.snapshotSync()`（20+）、`snapshotIgnorePrivacy()`（18+）、`getMainWindowSnapshot()`（21+）**都只能截本应用窗口**，不能截整屏 | 同上 |
| 高频低开销 | **无官方数据/无官方能力**；`capture` 每次都是全屏合成结果的 PixelMap | 未验证 |

---

## 2. 后台执行：长时任务全集、硬规则、退后台后的真实约束

### 2.1 结论

- **长时任务类型的全集在 API 26 是 10 个**（枚举值 1–14，其中 7/10/11 未使用），与自动记录唯一相关的是 `MODE_TASK_KEEPING(9)`；`MODE_DATA_TRANSFER(1)` 有「10 分钟进度未更新即取消」的硬规则，只能作降级且必须持续更新实况窗进度。
- **「后台仍可执行」的官方条件是可判定的**：①进程未被挂起（有合规的后台任务在运行，且业务类型与之相符）；②后台任务的运行期校验不失败（未执行业务 / 业务类型不一致 / 业务已执行完 / 后台负载持续高于典型负载 → 都会被挂起或取消）；③资源配额（内存/CPU/磁盘 IO）未超限。
- **长时任务不是「放开网络」**：官方原文「应用进程挂起后，无法使用软件资源（如公共事件、定时器等）和硬件资源（CPU、网络、GPS、蓝牙等）」。反过来说，进程不被挂起时网络可用；文档里没有任何「后台禁用 HTTP」的条目。
- **API 21–26 从未新增「免挂起/免冻结」的通用保活机制**：新增的都是细分类型的权限/授权/通知子类型/暂停原因细节。

### 2.2 长时任务类型全集（API 26）

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.resourceschedule.backgroundTaskManager.d.ts.md`（`export enum BackgroundTaskMode`）
【MCP】《长时任务开发指导》（`alliance/document/cn/harmonyos-guides/continuous-task`）

| 枚举 | 值 | 起始版本 | 硬规则 / 风险（对自动记录） |
|---|---|---|---|
| `MODE_DATA_TRANSFER` | 1 | 早期 | 「进度长时间（首次更新超过 **10 分钟**）未更新即取消」；进度通知必须为**实况窗**；托管给 `@ohos.request` 的传输即使申请也仍会被挂起。→ 只宜作降级且需 <10min 续签 |
| `MODE_AUDIO_PLAYBACK` | 2 | 早期 | 流类型 MUSIC/MOVIE/AUDIOBOOK/GAME 必须接 AVSession；不满足接入规范退后台会被**静音并冻结**；无有效音频播放可能被冻结。→ 与自动记录无关 |
| `MODE_AUDIO_RECORDING` | 3 | 早期 | 需录音能力；与本需求无关 |
| `MODE_LOCATION` | 4 | 早期 | API 26 起支持元服务；与本需求无关 |
| `MODE_BLUETOOTH_INTERACTION` | 5 | 早期 | 需蓝牙业务；与本需求无关 |
| `MODE_MULTI_DEVICE_CONNECTION` | 6 | 早期 | 需多设备业务；与本需求无关 |
| `MODE_VOIP` | 8 | 13+ | 需音视频通话能力；与本需求无关 |
| `MODE_TASK_KEEPING` | **9** | 21+（对非 2in1 开放）/ 20 及之前仅 PC/2in1 | **计算任务，无进度约束**；PC/2in1 免 ACL；非 PC/2in1 需 ACL `ohos.permission.KEEP_BACKGROUND_RUNNING_SYSTEM`。→ **本项目在 2in1 上的正解** |
| `MODE_AV_PLAYBACK_AND_RECORD` | 12 | 22+ | 音视频播放+录制；需对应业务；与自动记录无关 |
| `MODE_SPECIAL_SCENARIO_PROCESSING` | 13 | 22+ | 仅 Phone/Tablet/PC/2in1；场景限定「后台导出媒体 / 三方投播 / 室内运动」，且 API 26 起需 `requestAuthFromUserByDialog` 向用户申请授权。→ **自动记录不属于这三类，不应使用** |
| `MODE_NEARLINK` | 14 | **26.0.0** | 「使用 NearLink 传输文件时应用退至后台」；与自动记录无关 |

### 2.3 申请与运行硬规则（逐条原文要点）

【MCP】《长时任务开发指导》（`alliance/document/cn/harmonyos-guides/continuous-task`）
【本地】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md`

1. **申请者**：「Stage 模型中，长时任务**仅支持 UIAbility 申请**；FA 模型中仅支持 ServiceAbility 申请」。→ Worker/TaskPool/Extension 都不能自己申请，必须由 UIAbility 持任务。
2. **声明**：需 `ohos.permission.KEEP_BACKGROUND_RUNNING`，并在 `module.json5` 的 `backgroundModes` 声明对应类型（类型名与枚举的映射见文档表格，如 `taskKeeping` / `dataTransfer`）。
3. **数量**：API 21 前一个 UIAbility 同一时刻仅支持一个长时任务；API 21 起 `startBackgroundRunning(context, request: ContinuousTaskRequest)` 可一次申请多个，**同一时间最多 10 个**，可合并通知。
4. **覆盖范围（关键）**：「如果一个应用创建了多个 UIAbility，**一个 UIAbility 申请长时任务后，整个应用下的所有进程均不会被挂起**」。→ 只要一个 UIAbility 持合法长时任务，Worker/TaskPool 也可继续跑（前提是进程没被挂起）。
5. **运行期四条取消/挂起条件**：申请后**未执行**相应业务 / **业务类型不一致** / **业务已执行完** / **后台负载持续高于典型负载** → 退后台会被挂起或终止。
6. **通知绑定**：长时任务通知与申请周期绑定，用户删通知 = 任务自动停止；建议在 `onBackground` 中申请以避开前台通知（前台申请会立即出通知）。
7. **暂停/恢复回调**（API 20+）：`on('continuousTaskSuspend')` / `on('continuousTaskActive')` 原文「如果系统首次检测到应用未执行相应的业务，不会直接取消长时任务，而是将长时任务标记为暂停状态；如果连续检测失败，仍会取消长时任务」「长时任务处于暂停状态时，应用退后台会被挂起，回前台自动激活」。
8. **取消原因**：`ContinuousTaskCancelReason`（15+）含 `USER_CANCEL=1` / `SYSTEM_CANCEL=2` / `USER_CANCEL_REMOVE_NOTIFICATION=3` 等；`ContinuousTaskCancelInfo` 在 **26.0.0** 新增 `detailedReason`。`ContinuousTaskSuspendReason`（20+）含 `SYSTEM_SUSPEND_DATA_TRANSFER_LOW_SPEED=4` 等，**26.0.0** 新增 `SuspendMessage { message, reason }` 提供可读原因。
9. **`isFromWebView` 字段**（20+）原文「是否通过 Webview 方式申请，即通过系统代理应用申请长时任务」→ 说明 ArkWeb 场景存在「系统代理应用代为申请」的形态（本项目是否需要走这条路**未验证**；建议仍按 API 21+ 由 UIAbility 自行申请）。

### 2.4 后台任务体系全景（除长时任务）

【MCP】《后台任务概述》（`alliance/document/cn/harmonyos-guides/background-task-overview`）

| 类别 | 能力 | 对自动记录的价值 |
|---|---|---|
| **短时任务**（transient task） | `requestSuspendDelay`，`actualDelayTime` 原文「申请时间最长为 **3 分钟**，低电量时最长为 **1 分钟**」 | 只能覆盖短时收尾，不能承载数小时采集 |
| **长时任务**（continuous task） | 见 2.2–2.3 | **主载体** |
| **延迟任务**（WorkSchedulerExtensionAbility） | 由系统按条件延迟拉起（网络/充电/定时等） | 可作为「长时任务被收回后的兜底唤醒」，但不能保证频率与时长 |
| **代理提醒**（reminderAgent） | 定时提醒，可拉起应用 | 与采集无关 |

同文档还有两条关键约束：
- 资源使用约束 = 内存 / CPU / **24h 磁盘写 IO 配额**；「超限时前台应用只会被告警，后台应用会被**直接终止**」。→ 长期高频写文件（截图/日志/快照）必须控制总量与分片策略。
- 「应用申请了规范内的后台任务，**仅会提升应用进程被回收的优先级**」；资源严重不足时仍会被终止。→ 长时任务不是免死金牌。

### 2.5 退后台后 ArkTS 线程 / 网络 / 定时器的真实约束

| 资源 | 后台行为 | 出处 |
|---|---|---|
| **定时器**（`setTimeout`/`setInterval`/`@ohos.systemTimer` 的 JS 定时器语义） | 「当前应用被切换到后台后，定时器到期**不会触发**；应用被重新拉起到前台后，到期定时器会**按序触发**……可以使用 trace 查看进程是否还存在调度，如果没有调度，定时器会被冻结」 | 【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/js-apis-timer (Timer定时器).md` |
| **进程挂起后的整体约束** | 「无法使用软件资源（如公共事件、定时器等）和硬件资源（CPU、网络、GPS、蓝牙等）」 | 【MCP】《后台任务概述》 |
| **网络（HTTP）** | 官方模块文档 `@ohos.net.http` 中「后台/background/长时任务」**0 命中** → 无任何后台禁用条目；实际可用性由「进程是否被挂起」决定 | 【本地】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.net.http (数据请求).md` |
| **Worker 线程** | 「**应用挂起后，该应用的 Worker 线程会暂停运行**」 | 【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/guides/Worker简介.md:51` |
| **TaskPool 长时任务** | `LongTask`「**不设置执行时间上限**，长时间运行不会触发超时异常」；执行线程持续存在直到 `terminateTask` | 【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.taskpool（启动任务池）.md:1939` |
| **定时器替代品** | 官方长时任务指导给出的范式：TaskPool `LongTask` 里用 `sensor.on(...)` 等系统回调 + `emitter.emit` 回传宿主线程 —— 即「用系统事件驱动，而不是 JS 定时器驱动」 | 【MCP】《长时任务开发指导 (TaskPool)》（`alliance/document/cn/harmonyos-guides/long-time-task-guide`） |

---

## 3. ArkWeb：后台时页面 JS 到底会不会被冻结？

### 3.1 结论

1. **官方没有一句「ArkWeb 页面退到后台时 JS 被冻结/节流」的机制性声明。** 官方能确认的只有三件事，而且方向各不相同：
   - 定时器冻结的**裁决者是进程调度**（`js-apis-timer`）；
   - ArkWeb 自己**不暂停 JS**，要停只能显式调 `pauseAllTimers()`（`onInactive` 注释）；
   - 官方提供「让不可见的 Web 持续渲染（Active）做后台预渲染」的**能力**，但**劝退**（功耗/发热，建议渲染完立即停）。
2. **「进程因可见全局悬浮窗处于前台 ⇒ ArkWeb 后台页面 JS 照跑」是合理推断，但官方无逐字说明 → 标注未验证。** 需要真机探针验证。
3. **没有任何官方 API 能「后台保活 JS」**：能控制渲染/定时器状态的接口全是「暂停/恢复」方向（`onActive` / `onInactive` / `pauseAllTimers` / `resumeAllTimers`），API 26 没有新增任何保活开关。
4. **对本项目更重要的一点**：仓库现状把「后台不分析」实现成了**原生侧显式门控**（`Index.ets` 中 `pageVisible === false` 时只入队不推 Web），所以即使 JS 在后台能跑，这条门控也会继续压住分析 —— 「JS 冻结」不是唯一原因（详见同目录 `01-current-implementation.md` 第 0 节第 1–4 条）。

### 3.2 官方证据（逐条）

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/js-apis-timer (Timer定时器).md`
- 「在 UI 界面中使用定时器时，定时器的触发机制会受 UI 底层原理管控。如果 UI 界面退到后台，定时器会被冻结。」
- 「定时器的触发受底层任务调度。当前应用被切换到后台后，定时器到期不会触发。应用被重新拉起到前台后，到期定时器会按序触发。**可以使用 trace 查看进程是否还存在调度，如果没有调度，定时器会被冻结。**」
→ 解读：官方把「后台定时器不触发」归因于**进程调度**，不是「定时器 API 在后台被禁用」。

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.web.webview.d.ts.md`
- `onInactive()`（since 9）注释原文：「…any content that can be safely paused, such as animations and geographical locations, is paused as much as possible. **However, the JavaScript is not paused.** To pause the JavaScript globally, use `pauseAllTimers`. To reactivate the Web component, use `onActive`.」
- `static pauseAllTimers()` / `static resumeAllTimers()`（since 12）：全局暂停/恢复 Web 定时器 —— **这是官方唯一的「全局暂停 JS 定时器」入口**，语义是「暂停」而不是「冻结/解冻」。
- `onActive()`（since 9）：「Called when the Web component enters the active state…remains in this state until the focus is moved away」。
→ 解读：**「不可见/失焦」并不等于「JS 暂停」**；ArkWeb 把「暂停 JS」做成需要应用显式调用的动作。

【MCP/原文】《使用离线 Web 组件》（`alliance/document/cn/harmonyos-guides/web-offline-mode`）
- 离线 Web 组件 = `NodeContainer` + `NodeController` + `BuilderNode` 命令式创建，未挂组件树时状态为 **Hidden + Inactive**。
- 「预启动渲染进程」：「提前创建空 Web 组件加载 blank 页」；「仅在采用**单渲染进程模式**的应用中（全局共享一个 Web 渲染进程）效果显著。Web 渲染进程仅在所有 Web 组件都被销毁后才会终止，建议应用至少保持一个 Web 组件处于活动状态。」
- 「预渲染」：「提前创建离线 Web 组件，**设置 Web 为 Active 状态来开启渲染引擎，进行后台渲染**」；示例在 `onPageBegin` 调 `controller.onActive()`、`onFirstMeaningfulPaint` 后调 `controller.onInactive()`。
- ⚠ 同文档警告原文：「由于该方案会将不可见的后台 Web 设置为 Active 状态…**预渲染的网页会在后台不断进行渲染，建议在预渲染完成后立即停止渲染，以防止发热和功耗问题。**」
- 官方示例本身在 `UIAbility.onForeground` 调 `restoreNWebs()`、`onBackground` 调 `recycleNWebs()`（**退后台就释放离线 Web 组件**）。
- 内存：每个 Web 组件约 **200MB**；每个窗口推荐只用一个 Web 组件。

→ 解读：官方承认「不可见 Web 保持 Active = 后台持续渲染」这条路**技术可行但代价明确**；官方默认期望是「退后台停止渲染」。**没有一个字**说「进程前台时不可见 Web 的 JS 会冻结」。

【MCP】《Web 组件生命周期》（`alliance/document/cn/harmonyos-guides/web-event-sequence`）
- 回调全集含 `onControllerAttached / onLoadIntercept / onPageBegin / onProgressChange / onPageEnd / onPageVisible / onRenderExited / onDisAppear`；「Web 页面保活可以参考 使用离线Web组件」；自定义组件析构时 Web 组件销毁、与 `WebviewController` 解绑、JS 运行环境一并销毁。

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/guides/web-render-mode.md`（若本地无此文件则见 MCP《Web 组件渲染模式》`alliance/document/cn/harmonyos-guides/web-render-mode`）
- Web 组件有「异步渲染（默认）/ 同步渲染」两种模式，按容器大小适配与切换 —— **这是渲染管线同步性，不是后台保活开关**，不要误当成「让后台 JS 继续跑」的开关。

### 3.3 「进程前台 + 页面不可见」到底算不算「不冻结」？

**官方没有「页面不可见但进程前台」这一态的 JS 行为说明 → 未验证。** 可拼的证据如下（正反两面都列出）：

| 方向 | 证据 | 说明 |
|---|---|---|
| 正面 | 【MCP/原文】《应用/进程生命周期》（`alliance/document/cn/harmonyos-guides/application-lifecycle`）进程状态表：①任一 UIAbility 前台 + 窗口可见 → 前台；②任一 UIAbility 前台 + 窗口不可见 → 前台；③**所有 UIAbility 后台 + 进程内窗口可见 → 前台状态**；④所有 UIAbility 后台 + 窗口不可见 → 后台状态 | 全局悬浮窗可见即可让「进程状态=前台」。注意表中主体是「进程内窗口」，全局悬浮窗是否被计入「进程内窗口」需以官方原文为准 —— 本条按 ③ 类处理，**标注推断** |
| 正面 | 同一文档 2in1 差异化：2in1 应用「仅启动时切前台、退出时切后台」，应用间切换 UIAbility 保持前台、不触发 `onBackground` | 2in1（本项目主目标设备）本身就更宽松 |
| 正面 | 【MCP/原文】《使用离线 Web 组件》：`onActive()` 可让不可见 Web 开启渲染引擎做后台渲染 | 说明「不可见 ≠ 不能跑」 |
| 反面 | 同一文档：官方警告后台渲染的功耗/发热，示例退后台即 `recycleNWebs()` | 官方**不推荐**长期后台渲染 |
| 反面 | 【本地/原文】`js-apis-timer`：定时器触发依赖「进程是否还有调度」 | 若系统对「前台状态但不可见」的进程降调度，定时器仍可能被拖慢/冻结 |
| 反面 | `web-render-mode`/`onInactive` 语义：Inactive（不可见）时引擎可被停到最小状态 | 「进程前台」不等于「Web 引擎 Active」 |

→ **判定**：**条件可，未验证**。要落到产品上，必须做一次真机探针实验（见 3.5）。

### 3.4 ArkWeb 后台能力的官方原语清单（API 26）

| 能力 | 接口 | 能不能解决「后台跑分析」 |
|---|---|---|
| 激活/失活 Web | `onActive()` / `onInactive()` | 部分：`onActive()` 能让不可见 Web 继续渲染（功耗代价） |
| 全局暂停/恢复定时器 | `static pauseAllTimers()` / `resumeAllTimers()`（12+） | 反向：只能暂停，不能强制继续 |
| 挂起类型 | `SuspendType.ENTER_BACKGROUND`（「The page is displayed in the background」）、`suspendPlayer` | 通知语义，不提供保活 |
| 渲染模式 | `web-render-mode`（异步/同步渲染） | 无关后台保活 |
| 后台音频 | 需长时任务 `MODE_AUDIO_PLAYBACK` + AVSession + 真实音频播放（否则会被静音/冻结） | 与自动记录无关，且**不能**用静音音频骗保活（会被判定并冻结） |
| Web 进程退出回调 | `onRenderExited` | 只能感知，不能阻止 |
| API 26 新增 | `SecurityParams`（JIT/WASM/WebGL/PDF/MathML/ServiceWorker/非代理 UDP 开关）、`ArkWebEngineVersion.M144`、`WebviewController.fetchCookie*` | **没有一条与后台保活/后台渲染/定时器有关** |

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.web.webview.d.ts.md`（本次对整份 API 26 声明做了 `setRenderMode` / `RenderMode` 检索：**0 命中**；即不存在「设置后台渲染模式」这类接口）

### 3.5 必须做的真机验证（如果要在「保持 Web 分析」的路上继续投入）

在现有壳里加一个**后台 JS 存活探针**，一次实验就能定性：

1. Web 侧 `setInterval` 每 10s 把时间戳写 `localStorage`（或经桥写原生文件），同时 `requestAnimationFrame` 打点计数；
2. 原生侧记录 `AppStorage('fishAppForeground/fishAppBackground')`、胶囊显示状态、`process` 是否仍在前台（可用 `backgroundTaskManager.getContinuousTaskInfo?` + 自定义 pid 心跳写文件）；
3. 用户切到其他应用（胶囊可见）停留 5–10 分钟后回来看：JS 定时器到底有没有打点、rAF 有没有跑、`document.visibilityState` 是什么；
4. 对照组：胶囊关闭（进程退后台）重复一次。

→ 如果探针显示「胶囊可见时 JS 定时器照跑」，「保持 Web 分析」才可进入可选架构；否则 C 方案直接判不可。**本报告不预判实验结果。**

### 3.6 小结（对用户的解释口径）

用户问「为什么不能实时 AI 分析」，如果只答「ArkWeb 后台 JS 被冻结」是**不准确**的：
- 平台层真正确定的是「**进程挂起 ⇒ 定时器/网络/CPU 全部不可用**」，以及「定时器依赖调度」；
- 本项目还叠加了一层**自己的门控**（后台只入队、不推送、不分析）；
- 所以正确表述是：**后台分析卡在「执行载体」而不是「模型/网络」**——把执行载体从「不可见的 ArkWeb 页面」换成「原生 ArkTS/TaskPool + 长时任务」，后台每拍即分析就能成立（见第 7 节架构 A）。

---

## 4. 后台可靠执行载体对比：谁能连续数小时跑「截图 → HTTP 调 AI → 写文件」

### 4.1 结论

**唯一能可靠承载「应用不在前台、屏幕亮着、用户在用别的应用」场景下连续数小时跑完「截图→HTTP→写文件」的，是「主 HAP 的 UIAbility + 合规长时任务」这条组合；具体工作放 ArkTS 主线程（异步 HTTP）或 TaskPool 长时任务。**

- **Worker 不是保活载体**：官方原文「应用挂起后，该应用的 Worker 线程会暂停运行」。Worker 只在「进程没被挂起」时才有意义（此时它和主线程一样能跑）。
- **TaskPool 的 `LongTask` 是官方承认的「后台长期线程」**（不设执行时间上限），但它同样依赖「进程不挂起」。
- **UIExtensionAbility / ServiceExtensionAbility / AppServiceExtensionAbility 都不能作为自驱后台载体**（生命周期由系统/宿主掌控，或仅 2in1 + 企业 ACL）。
- **「后台任务」不是执行载体，而是「进程不被挂起」的授权机制** —— 载体永远是进程里的某个线程。

### 4.2 对比表

| 载体 | 后台数小时可行性 | 生命周期 | 权限/门槛 | 关键限制 | 出处 |
|---|---|---|---|---|---|
| **主 HAP UIAbility 的 ArkTS 主线程** | ✅ **可行（推荐）** | 由 UIAbility 生命周期决定；退后台只是窗口不可见，进程仍在（是否被挂起取决于后台任务） | 长时任务需 `ohos.permission.KEEP_BACKGROUND_RUNNING` + `module.json5` `backgroundModes`；截图需 `CUSTOM_SCREEN_CAPTURE`（开放权限）；HTTP 需 `ohos.permission.INTERNET` | 主线程上重计算会卡 UI（建议异步/切 TaskPool）；定时器受进程调度影响（见 2.5） | 【MCP】《长时任务开发指导》；【本地】`@ohos.screenshot (屏幕截图).md` |
| **TaskPool（`taskpool.execute` + `LongTask`）** | ✅ **可行（推荐用于图像压缩/编码/序列化等重活）** | 线程池由系统调度；`LongTask`「不设置执行时间上限」，`terminateTask` 后线程空闲回收 | 无需额外权限；由 UIAbility 持有的长时任务保证进程不被挂起 | `@Concurrent` 函数参数/返回值需可序列化（≤16MB 类限制是 Worker 的，TaskPool 亦受序列化约束，具体上限**未验证**）；不能做 UI 操作；官方不建议长时间阻塞工作线程 | 【本地】`@ohos.taskpool（启动任务池）.md:1939`；【MCP】《长时任务开发指导 (TaskPool)》 |
| **Worker** | ⚠️ **条件可，且不构成保活** | 由应用创建/销毁；**「应用挂起后，该应用的 Worker 线程会暂停运行」** | 无需额外权限 | 上限 64 个（与 napi runtime 合计 ≤80）；内存阈值 min(1.5GB, 物理内存 60%)；单次序列化 ≤16MB；**不支持 AppStorage**；禁止 export | 【本地/原文】`guides/Worker简介.md:44/48/49/51` |
| **UIExtensionAbility** | ❌ **不可** | 「被宿主窗口启动，该组件的前后台切换状态、以及是否可见均跟随宿主窗口」；「开发者不可以直接继承」 | 需嵌入其它应用/系统提供宿主 | 无法自驱、不能独立常驻 | 【本地】`@ohos.app.ability.UIExtensionAbility (带界面的ExtensionAbility组件).md` |
| **AppServiceExtensionAbility**（Stage 后台服务） | ❌ **对消费级应用不可用** | `onCreate/onRequest/onConnect(rpc.RemoteObject)/onDisconnect/onDestroy`，由系统拉起 | **仅支持 2in1 设备**；需 ACL `ohos.permission.SUPPORT_APP_SERVICE_EXTENSION`，且「**该 ACL 权限当前只对企业普通应用开放申请**」 | 三重门槛：设备+ACL+企业资质 | 【本地】`@ohos.app.ability.AppServiceExtensionAbility (应用后台服务扩展组件).md` |
| **ServiceExtensionAbility / ServiceAbility（FA）** | ❌ **不适用** | FA 模型组件；Stage 模型下长时任务只允许 UIAbility 申请 | — | 本项目是 Stage 模型；官方长时任务申请限制写死「Stage 仅支持 UIAbility」 | 【MCP】《长时任务开发指导》 |
| **延迟任务（WorkSchedulerExtensionAbility）** | ⚠️ **只能当兜底唤醒，不能承载采集** | 由系统按条件延迟拉起；`onWorkStop` 在「延迟任务 **2 分钟**超时或调用 `stopWork`」时触发 | 需 `ohos.permission.WORK_SCHEDULER`？——**未验证**（文档未见该权限名，按使用 `workScheduler` 指南为准） | 触发时机由系统决定（可延迟很久）；单次执行窗口短（2 分钟回调超时）；**不能保证 30–60s 频率** | 【本地】`@ohos.WorkSchedulerExtensionAbility (延迟任务调度回调).md`、`@ohos.resourceschedule.workScheduler (延迟任务调度).md` |
| **Native 子进程**（`OH_Ability_StartNativeChildProcess`） | ⚠️ 辅助可行，但**跟随主进程调度状态** | 由主进程创建 | `backgroundProcessManager.setProcessPriority(pid, priority)`（API 17+；`PROCESS_BACKGROUND` / `PROCESS_INACTIVE`）；`setPowerSaveMode`（20+，仅 PC/2in1，需 `BACKGROUND_MANAGER_POWER_SAVE_MODE`） | 「如果主进程调度策略发生变化，如从后台切至前台等，子进程会跟随主进程一同变化」→ **不能脱离主进程**；该模块只管「压制」不管保活 | 【本地】`@ohos.resourceschedule.backgroundProcessManager (后台子进程管控).md` |
| **长时任务的代理形态（`isFromWebView`）** | ⚠️ 未验证 | `ContinuousTaskInfo.isFromWebView` 原文「是否通过 Webview 方式申请，即通过系统代理应用申请长时任务」 | 需系统代理应用配合 | 机制与开放范围未见文档，**标注未验证**，不建议作为主路径 | 【本地】`@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md:1557` |

### 4.3 「谁能跑数小时」的判定链（可操作版）

```
① UIAbility 是否持有一个合规的长时任务？
   否 → 退后台后进程随时可能被挂起 → 定时器/网络/Worker 全部停摆（不可行）
   是 ↓
② 长时任务类型与业务是否相符？后台负载是否持续过高？
   不相符/负载过高 → 系统挂起或取消（见 2.3 第 5 条）
   相符且正常 ↓
③ 进程未被挂起 → 主线程/TaskPool/Worker 都能跑
   但 Worker 没有独立价值（与主线程同生共死），TaskPool 适合重活
④ 截图 API 是否可在非主线程调用？——**未验证**；稳妥做法：主线程 `capture()`，压缩/编码/HTTP 放异步或 TaskPool
```

### 4.4 一条额外的官方「后台长期任务」范式（值得抄）

【MCP/原文】《长时任务开发指导 (TaskPool)》（`alliance/document/cn/harmonyos-guides/long-time-task-guide`）：
- 用 `taskpool.LongTask` + `taskpool.execute(longTask)` 在 TaskPool 线程里长期监听（官方示例是 `sensor.on(...)`），并用 `emitter.emit/on` 把事件回传宿主线程，`taskpool.terminateTask()` 终止。
- → 这个范式对自动记录的启示：**别用 JS `setInterval` 去驱动采集**（后台会被调度拖垮），用「系统事件/系统定时能力驱动」更稳；但**本项目没有「屏幕变化」这类系统事件可订阅**（官方未提供屏幕内容变化监听），所以采集节拍仍需一个「进程活着时能稳定触发」的定时器 —— 这是「长时任务 + 主线程定时器」仍是最优解的原因，也是后台节拍可能变慢（漂移）的根源（**未验证**：官方没有对「长时任务下 `setInterval` 是否准点」的承诺）。

---

## 5. 悬浮窗：API 26 的全局悬浮窗、闪控窗（新）、闪控球能做到多复杂？

### 5.1 结论

1. **「全局悬浮窗（TYPE_FLOAT）」是能力上限最高的形态**：完全由开发者自绘（`setUIContent` 加载任意 ArkUI 页面），层级高于所有应用主窗口/子窗口，可自由 `resize` / `moveWindowTo`，可在窗口层设圆角、阴影、背景色、异形掩码 —— **理论上能承载完整 ArkUI（列表、按钮、输入、动画）**。
2. **但它的两个硬约束决定了产品形态**：①**仅 PC/2in1 设备可用**（手机/平板不可用）；②`SYSTEM_FLOAT_WINDOW` 是**受限权限**（system_basic + AGC ACL），且官方给的开放场景是「多人视频通话、屏幕共享」，本用途不符 ⇒ **上架必驳，只能存在于调试构建**。
3. **API 26 真正的「悬浮窗级新能力」是闪控窗（floatView）**：系统统一绘制外观（圆角/动效/关闭），可 `setUIContext()` 加载**自绘页面**，支持与闪控球绑定，官方场景包含「股市盯盘、手机直播自定义互动面板」—— 形态上最接近「自动记录状态浮层」。代价是要**同时**申请 `USE_FLOAT_BALL` + `FLOAT_VIEW` 两个受限 ACL，且尺寸受模板限制。
4. **窗口级「背景模糊」不存在**：`window` 声明里没有任何模糊 API（`Blur` 检索只命中 `setWindowShadowRadius`）。毛玻璃只能退到「页面内组件级模糊/半透明」，**能否真实模糊桌面背景未验证**。
5. **焦点是悬浮窗能做多复杂的隐形天花板**：官方「**只有当窗口成功获取焦点后，系统方可拉起输入法进行输入**」；而 `showWindow()` 的 `focusOnShow` 默认 `true` ⇒ 悬浮窗默认会**抢焦点**（打断用户在其他应用里的输入）。要「不打扰」就必须 `focusOnShow: false` / `setWindowFocusable(false)`，此时**不能打字**。→ **常驻浮层只适合「展示 + 点按」，不适合承载输入框；编辑必须回主应用。**

### 5.2 全局悬浮窗（TYPE_FLOAT）能力清单

【MCP/原文】《窗口类型》（`alliance/document/cn/harmonyos-guides/window-type-overview`）
- 辅助窗口含：子窗、**全局悬浮窗（TYPE_FLOAT）**、模态窗、画中画、**闪控球**、**闪控窗**。
- 全局悬浮窗与闪控窗：「具备在应用主窗口和对应 UIAbility 退至后台后仍然可以在前台显示的能力」。
- 全局悬浮窗：「由开发者管理并实现 UI 绘制，**无统一 UI 及动效**」「**仅支持在 PC/2in1 设备上使用**」；开放场景 = 多人视频通话 / 屏幕共享。
- 层级：**比所有应用主窗口、子窗口的层级高**。

【MCP/原文】《全局悬浮窗开发指导》（`alliance/document/cn/harmonyos-guides/global-floating-window-guide`）
- 开发步骤：`createWindow(config{name, windowType: TYPE_FLOAT, ctx})` → `moveWindowTo/resize`（示例 600×900）→ `setUIContent('pages/FloatWindow')` → `showWindow()` → `destroyWindow()`。
- 权限：`ohos.permission.SYSTEM_FLOAT_WINDOW`（受控开放权限）；「如果应用未在应用市场（AGC）申请相应的权限证书，却试图在配置文件中声明此类权限，将会导致应用安装失败」。
- 文档**没有**给出尺寸上限/触摸限制/焦点限制的硬约束说明。

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.window.d.ts.md`
【MCP/原文】《控制窗口外观（ArkTS）》（`alliance/document/cn/harmonyos-guides/window-appearance`）

| 能力 | 接口 | 版本 | 关键点 |
|---|---|---|---|
| 窗口圆角 | `setWindowCornerRadius(cornerRadius)` / `getWindowCornerRadius()` | 17+ | **仅子窗和全局悬浮窗**；**参数单位 vp**（错误码 1300004 即「非子窗/悬浮窗」）；半径过大可能裁掉三键/热点 |
| 窗口阴影 | `setWindowShadowRadius(radius)` / `getWindowShadowRadius()` | 17+ | **参数单位 px**；0.0 = 关闭边缘阴影；仅子窗和悬浮窗 |
| 窗口背景色 | `setWindowBackgroundColor(color: string \| ColorMetrics)` | 9+（ColorMetrics 18+） | 可传 `#AARRGGBB`（半透明） |
| 异形窗口 | `setWindowMask(...)` / **`setWindowMaskWithAlpha(windowMask: Uint8Array, maskWidth, maskHeight)`** | 12+ / **26.0.0** | 仅子窗和全局悬浮窗；**设置掩码后「窗口阴影将被禁用，窗口的圆角半径变为 0」**；WithAlpha 取值 0~255、性能优于 `setWindowMask` |
| 容器色 | `setWindowContainerColor()`（20+） / `setWindowContainerModalColor()`（**26.0.0**） | 20+ / 26.0.0 | 主要面向主窗口容器（PC/2in1/Tablet），悬浮窗无三键，意义有限 |
| 显示/隐藏 | `showWindow(options?: ShowWindowOptions)` / `minimize()` | 9+ / `ShowWindowOptions` 20+ | **没有 `hideWindow()`**；全局悬浮窗隐藏用 `minimize()`，还原用 `showWindow()`；页面未加载完就 `showWindow` ⇒ 窗口前台但不可见 |
| 焦点 | `setWindowFocusable()` / `isFocused()` / `on('windowEvent')`（10+） | 9+ / 12+ | 焦点窗口才可拉起输入法；焦点窗口在资源调度中「享有更高优先级」 |
| 移动/尺寸 | `moveWindowTo(x,y)` / `resize(w,h)` / `startMoving()`（14+）/ `stopMoving()`（15+） | — | **窗口 API 参数单位 px**（ArkUI 是 vp，必须换算）；`startMoving` 必须在本窗 `onTouch` 的 `TouchType.Down` 里调用 |
| 背景模糊 | **无窗口级 API** | — | 只能组件级：`backgroundBlurStyle` / `backgroundEffect` / `uiEffect.Filter.blur()` |

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.graphics.uiEffect (效果级联).md`
- `uiEffect.Filter.blur(blurRadius: number)`（模糊半径 ≥0，0=无效果）；
- ArkUI 组件另有 `backgroundBlurStyle` / `backgroundEffect` / `backdropBlur`（菜单等组件的「背板模糊材质」即此）。

【MCP/原文】《窗口焦点》（`alliance/document/cn/harmonyos-guides/window-focus-guide`）
- 「**焦点窗口**不仅能够响应键盘输入，还可在资源调度中享有更高优先级，例如在渲染、任务执行等方面获得系统倾斜。**只有当窗口成功获取焦点后，系统方可拉起输入法进行输入。**」
- 「显示当前窗口」表格：「可用于显示主窗口、子窗口、**全局悬浮窗**及系统窗口。如果传入 `focusOnShow: false`，窗口显示时不可获焦」。
- 建议场景：「监听窗口焦点变化……在窗口失焦时控制后台行为，如暂停动画、释放资源等」；「设置窗口是否可获焦……例如横幅消息通知，设置不可获焦，不打断用户输入法输入」。

【本地/原文】`@ohos.window.d.ts.md` → `interface ShowWindowOptions { focusOnShow?: boolean }`（since 20）：「Whether the window automatically gains focus when showWindow() is called. **The default value is true.** This parameter does not take effect for the main window, modal window, and dialog boxes.」

→ **重设计必须处理的点**：仓库现有胶囊用 `showWindow()`（无参）⇒ 默认 `focusOnShow = true` ⇒ **退后台弹出胶囊时会把焦点从用户当前应用抢走**（若当前应用正在输入，输入法会被打断）。建议改为 `showWindow({ focusOnShow: false })`（**需真机验证该场景是否真的不抢焦点**，标注未验证），或者显式 `setWindowFocusable(false)`。

### 5.3 闪控窗 floatView（API 26.0.0 全新）

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.window.floatView.d.ts.md`

- **命名空间与版本**：`namespace floatView`，**since 26.0.0**，Stage 模型，`SystemCapability.Window.SessionManager`。
- **官方定位原文**（模块说明）：「Both the global floating window and float view are special types of application auxiliary windows that **can remain displayed on the foreground even after the application's main window and corresponding ability transition to the background**… Differences: - The global floating window is managed and its UI is drawn by developers, **without a unified UI or animation effect**. - **The float view is managed by the system and its UI is drawn in a unified manner, offering a more sophisticated and refined animation effect.** - The float view can be bound to the floating ball for joint use」。场景示例：**股票盯盘、手机直播中显示自定义互动面板**。
- **设备范围**：闪控窗属「辅助窗口」，`window-type-overview` 表格中闪控球支持 Phone/Tablet/PC/2in1、闪控窗「可与闪控球 bind 互转」——即**手机/平板也能用**（与全局悬浮窗的 2in1 限制形成关键差别）。
- **接口全集**：
  - `isFloatViewEnabled(): boolean`
  - `create(config: FloatViewConfiguration): Promise<FloatViewController>`（config：`context`、`templateType`、`isConfirmOnClose?`）
  - `bind(floatViewController, floatingBallController, floatingBallParams)` / `unbind(...)`（**需 `ohos.permission.USE_FLOAT_BALL` 和 `ohos.permission.FLOAT_VIEW`，均受限/ACL**）
  - `getFloatViewLimits(templateType): FloatViewLimits`（**单位 px**，含 `minSize/maxSize/ratioLimits`）→ 尺寸不是随便设，必须先读限制
  - `FloatViewController`：`setUIContext(path: string, storage?: LocalStorage)`（**加载当前工程 `main_pages.json` 里配置的任意页面** ⇒ 可承载完全自绘的 ArkUI）、`setUIContextByName(name, storage?)`、`setWindowSize(size)`、`switchTemplate(TemplateProperty{templateType,size})`、`start(): Promise<void>`、`stop()`、`setFloatViewVisibilityInApp(isVisible)`、`restoreMainWindow(wantParameters?)`、`getWindowProperties(): FloatViewProperties`、`onStateChange(cb)`、`onRectChange(cb)`
  - `start()` 的硬前提：需 `ohos.permission.FLOAT_VIEW`；错误码 **1300033** 原文含「**The main window of context is not foreground**」→ **必须主窗口在前台时启动**；**1300034** = 与闪控球/画中画冲突
  - `FloatViewTemplateType`：`ROUNDED_RECTANGLE = 0` / `HORIZONTAL_BAR = 1`
  - `FloatViewProperties`：`templateType / windowId / displayId / windowRect / windowScale / avoidArea`（avoidArea 内组件**不响应手势**，需避让）
- **代价**：两个受限 ACL 权限 + 模板尺寸/宽高比限制 + 系统托管的关闭/最小化交互（自定义自由度低于全局悬浮窗）。

### 5.4 闪控球 floatingBall

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.window.floatingBall (闪控球窗口).md`
【MCP】《窗口类型》
- 需 `ohos.permission.USE_FLOAT_BALL`（受限）；「**只能贴边展示**」「**模板固定，应用不能定制 UI**」；官方场景 = 搜题/记账/比价/抢单/翻译/金融盯盘。
- 只能启动/更新/停止闪控球控制器；恢复主窗口仅支持「点击闪控球后调用」。
→ **闪控球不能替代悬浮窗承载 UI**，只能当「唤起入口」。

### 5.5 有没有官方「悬浮窗 UI 最佳实践/限制」文档？

- **没有专门的「悬浮窗 UI 最佳实践」文档**（本次检索了 window 类型、外观、焦点、布局、全局悬浮窗开发指导、闪控球/闪控窗声明，均无「最佳实践」章节）→ **未验证（= 未找到）**。
- 能拼出的官方约束散落在：`window-type-overview`（能力/设备/开放场景）、`window-appearance`（圆角/阴影/掩码）、`window-focus-guide`（焦点/输入法/调度倾斜）、`window-layout`（`startMoving` 的触摸前提）、`@ohos.window.floatView.d.ts.md`（模板/尺寸/权限）、`@ohos.window.floatingBall`（模板固定）。

### 5.6 对本项目「悬浮窗 UI 重设计」的建议（平台可行范围内）

**如果目标设备是 2in1（现状）**：继续用全局悬浮窗，但把「胶囊」升级为「状态卡」：

| 维度 | 现状（`FloatCapsule.ets`/`pages/FloatCapsule.ets`） | 重设计建议 | 依据 |
|---|---|---|---|
| 形态 | 184×48 vp 单行胶囊：抓手 + 状态点 + 一句状态 | 两行卡片（建议 260–320 vp 宽 × 64–72 vp 高）：状态行（记录中/暂停/异常 + 计数）+ 最近一条摘要或缩略图 + 一个主操作（暂停/打开） | 窗口可自由 resize（px），内容由自绘页面决定 |
| 圆角 | `setWindowCornerRadius(vpToPx(24))` | 直接传 **vp**（`setWindowCornerRadius(24)`）——⚠ **接口单位是 vp，不是 px**；现有代码传 px 值（48）实际等于 48vp，被半高钳制后视觉正确但语义错误 | `@ohos.window.d.ts.md`：`cornerRadius`「measured in **vp**」 |
| 阴影 | 无 | `setWindowShadowRadius(8px 级)` 增加浮起感（参数 **px**） | `setWindowShadowRadius` 17+ |
| 背景 | 窗口默认底色（黑） | `setWindowBackgroundColor('#F2FFFFFF' / 深色对应值)` + 页面内圆角容器；毛玻璃用组件级 `backgroundBlurStyle`（**桌面背景模糊未验证**） | `setWindowBackgroundColor` 9+；`uiEffect.Filter.blur` |
| 焦点 | `showWindow()` 无参（默认抢焦点） | `showWindow({ focusOnShow: false })` + `setWindowFocusable(false)`；仅在用户点「编辑」时临时获焦 | `ShowWindowOptions` 20+；《窗口焦点》 |
| 输入 | 无输入 | **不要**在常驻浮层里放输入框；需要输入时跳回主应用对应页面 | 「只有获焦窗口才能拉起输入法」 |
| 交互 | 左抓手拖动、右状态区点击打开 | 保留（`startMoving` 必须 onTouch Down）；增加「折叠/展开」按钮、长按暂停 | `window-layout` |
| 动画 | 无 | 窗口级无动画 API；用页面内 `animateTo` 做透明度/缩放；**避免频繁改窗口尺寸**（窗口 resize 无动画） | 无窗口动画接口 |
| 诊断 | 已有窗口矩形回报 | 保留并加「焦点态/focusOnShow 生效值」 | 《窗口焦点》`isFocused()` |

**如果将来要覆盖手机/平板**：全局悬浮窗不可用（仅 2in1）⇒ 只有两条路：①闪控窗（floatView，API 26，双 ACL，模板与尺寸受限，可自绘页面）；②**不用悬浮窗**：改「通知/实况窗 + 回应用查看」的形态（实况窗能力需另行调研，本报告未覆盖）。

**上架风险必须提前确认**：`SYSTEM_FLOAT_WINDOW` 的开放场景是「多人视频通话、屏幕共享」，`FLOAT_VIEW` 的场景是「股市盯盘、直播互动」——**自动记录都不在其列**，AGC ACL 审核是否放行**未验证**。这决定了「悬浮窗」能不能进正式版，还是只能做调试期能力。

---

## 6. 桥通信：后台时 `runJavaScript` / `registerJavaScriptProxy` 可靠吗？更稳的通道是什么？

### 6.1 结论

1. **`runJavaScript` 不是为「后台大批量投喂」设计的**：官方原文明确它「**必须在用户界面（UI）线程上使用，并且回调也将在用户界面（UI）线程上调用**」「JavaScript 脚本若执行失败或无返回值时，返回 null」；且「跨导航（`loadUrl`）时 JS 状态不保留」。后台时它是否还能送达，取决于「进程是否被挂起 + ArkWeb 页面 JS 是否还在跑」两个未知/未验证项 ⇒ **不能把「后台可靠投递」建在它上面**。
2. **更适合大载荷/二进制的是 `WebMessagePort`**：`createWebMessagePorts()` 建端口 → `postMessage(name, ports, uri)` → 前端 `onMessageEvent` 可收 `string` 或 **`ArrayBuffer`**（官方声明即支持二进制）。
3. **跨进程/跨线程没有「万能总线」**：`emitter` 官方原文「同一进程不同线程间或同一线程内发送和处理事件」→ **仅进程内**；`AppStorage` Worker 用不了；`Preferences`「**不支持在多进程场景下使用**」；RDB 跨进程能力文档未承诺（**未验证**）；`fs` 文件系统是跨进程/跨线程都能用的公共面（但并发写需自己加锁）。
4. **推荐形态**：原生侧「采集 + AI + 落盘」全链路自己做，**落盘文件（JSON + 缩略图 JPEG）作为唯一事实源**；Web 侧只在**前台**读取展示；状态变化用 `emitter`/`EventHub`/`AppStorage` 通知 UI；**不要再用 base64 大字符串过桥做数据通路**。

### 6.2 `runJavaScript` 的官方边界（逐条）

【本地/原文】`/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/types/classes/Class (WebviewController).md`
- 「此方法必须在用户界面（UI）线程上使用，并且回调也将在用户界面（UI）线程上调用」；
- 「不支持传入对象，只支持传入结构体」；
- 「前端页面传到应用侧的 string 数据类型会被视为 JSON 格式的数据，需要调用 `JSON.parse` 反序列化」；
- 「JavaScript 脚本若执行失败或无返回值时，返回 `null`」；
- 错误码仅 `17100001`（init 未完成/参数缺失）、`401`（参数错误）；
- `runJavaScriptExt(script: string | ArrayBuffer)`：需在 `loadUrl` 完成后调用。

**仓库侧实践补充（不是官方文档，但与本结论一致）**：`runJavaScript` 的回调「在页面重载/导航临界点上不保证一定回来」（`docs/harmonyos-shell-guide.md`/AGENTS.md 的 `runJsWithTimeout` 15s 硬超时即为此设）；后台推大字符串「经常推不进去」（`packCaptureDataUrl` 注释）。→ **后台投递必须做超时与兜底，且不能当数据主通道。**

### 6.3 `registerJavaScriptProxy`

- 作用：把 ArkTS 对象注入 `window.<name>`，供页面**主动调用** ArkTS。优势：不需要「原生推 JS」，页面自己调、参数是结构体，天然适合「页面拉取」模型。
- 限制：注册发生在 Web 组件生命周期内；页面 `loadUrl`/重载后需要重新 `refresh()`（官方文档：`registerJavaScriptProxy` 需在 `loadUrl` 之前调用，`refresh()` 使注入对象立即生效）；Web 组件销毁/与 controller 解绑时 JS 环境一并销毁 ⇒ 注入对象失效。
- **后台价值判断**：如果后台 ArkWeb 页面 JS 不跑（未验证的 3.3 情形），`registerJavaScriptProxy` 与 `runJavaScript` 一样无从执行；它解决的是「方向」，不解决「后台执行」。

### 6.4 `WebMessagePort`（推荐用于大载荷/二进制）

【本地/原文】`Class (WebviewController).md` → `createWebMessagePorts(isExtentionType?: boolean): Array<WebMessagePort>`（9+）
- `postMessage(name: string, ports: Array<WebMessagePort>, uri: string)`：把端口发给 HTML；
- `ports[1].onMessageEvent((result: webview.WebMessage) => …)` 支持 `string` 与 **`ArrayBuffer`**（二进制）；
- `ports[0].onMessageEvent` 双向；用完 `close()`。
→ 截图（JPEG/PixelMap 编码后）走 `ArrayBuffer` 比 base64 字符串过 `runJavaScript` 省 ~33% 体积且不触发 JSON 包装；但**仍然要求页面 JS 活着**，对「后台执行」无解，只能优化「前台回显」与「补传」。

### 6.5 进程内跨线程 / 跨进程通道对比

| 通道 | 官方边界 | 适用 |
|---|---|---|
| `@ohos.events.emitter` | 原文「**同一进程不同线程间**或同一线程内发送和处理事件」「同一进程的同一 Emitter 类实例中跨线程」 | 主线程 ↔ TaskPool/Worker 的事件通知；**不能跨进程** |
| `EventHub`（Context/UIAbility） | UIAbility 内事件总线，同进程 | 原生页面 ↔ Ability |
| `AppStorage` / `LocalStorage` | UI 状态存储；**Worker 不支持 AppStorage**（`Worker简介.md:49`） | 仅 UI 线程；跨线程用 `emitter`/`Sendable` |
| `Sendable` 对象 / `SharedArrayBuffer` | 跨线程共享内存（需 `@Sendable` 受限类型） | TaskPool/Worker 传二进制帧（**具体可用性未逐条验证**） |
| `@ohos.data.preferences`（首选项） | 原文「**首选项无法保证进程并发安全**……**不支持在多进程场景下使用**」；`multiProcessChange` 仅 `dataGroupId` 场景（输入法/系统应用） | 仅单进程；WAL 不适合高频写 |
| `@ohos.data.relationalStore`（RDB） | 文档未见「跨进程」承诺（grep「多进程/并发/线程」**0 命中**） | 单进程持久化；**跨进程未验证** |
| `@ohos.file.fs` | 文件系统是跨线程/跨进程公共面；文档 grep「Worker/线程」0 命中（**在 Worker/TaskPool 的可用性未验证**） | **推荐的事实源**：JSONL/缩略图/状态文件；需自己控制并发与原子写（tmp+rename） |
| Native bridge（NAPI / `napi_init.cpp`） | 可跨 ArkTS↔C++，性能最好，但要维护 NDK 构建 | 仅在确有性能瓶颈时；本 VM 无法编译验证 |
| Web 侧 `localStorage` | ArkWeb DOM Storage，**落盘在沙箱 cache 目录**（系统清理缓存会删） | 仓库已用快照兜底；**不能当后台事实源** |

### 6.6 对「实时传输」问题的直接回答

用户问「为什么不能实时传输」。**传输本身不是瓶颈，瓶颈是「后台谁在执行 + 页面 JS 是否还在跑」**：
- 同一进程内，原生 → Web 的前台传输完全可以做到「每拍一次、几百 KB 级」；
- 后台时，**「原生推给不可见的 ArkWeb」这条链没有官方可靠性承诺**（`runJavaScript` 回调可能不回来、JS 环境可能不跑、大字符串过桥慢）；
- 一旦把分析放在原生侧，**「传输」这个环节就消失了**——原生算完直接写文件，Web 前台读文件展示即可，实时性不再依赖桥。

---

## 7. 结论：「鱼记自动记录实时化」的候选架构

### 7.0 先厘清「为什么现在不能实时」

把问题拆成四段，平台层逐段判定：

| 链路 | 平台层能否后台做 | 现状卡点（不是平台限制的部分用 ⚠ 标出） |
|---|---|---|
| ① 采集（`screenshot.capture`） | ✅ 能（开放权限 + 全屏截图，与前台/遮盖无关） | 无平台卡点；只有「频率上限」问题（见 §1.3） |
| ② 传输（原生 → Web） | ⚠️ 前台能、**后台无可靠性承诺** | ⚠ 原生侧 `pageVisible === false` 时**主动不推**（`Index.ets` 门控，见 `01-current-implementation.md` 第 0 节第 1 条）；大字符串过桥慢 |
| ③ AI 分析（Vision） | ✅ 能（HTTP 无后台禁用；长时任务下进程不挂起即可） | ⚠ 分析逻辑写在 ArkWeb 页面里（`openaiProvider` 走浏览器 `fetch`）⇒ 依赖页面 JS 存活 |
| ④ 落盘（写记录） | ✅ 能（`@ohos.file.fs` / Preferences / RDB 均可；`fs` 推荐） | ⚠ 现状由 Web 侧 `localStorage` 承载，后台写不了 |

→ **「不能实时」= ②③④ 被绑在 ArkWeb 页面里 + 一条显式门控**。平台对「后台采集 + 后台 HTTP + 后台写盘」是开放的，前提是「进程不被挂起」。

### 7.1 三个候选架构

#### 架构 A：主 HAP 原生侧做全部「采集 + AI + 落盘」，Web 只做展示 —— ✅ **可（推荐）**

```
UIAbility（前台/后台一致）
  ├─ 长时任务：MODE_TASK_KEEPING(9)（2in1 免 ACL；非 2in1 需 KEEP_BACKGROUND_RUNNING_SYSTEM ACL，否则降级 DATA_TRANSFER + 8min 续签）
  ├─ 节拍：主线程 setInterval（受调度影响，见风险 R1）/ 或 TaskPool LongTask + 系统事件
  ├─ 采集：screenshot.capture() → PixelMap.scale(最长边 1568) → JPEG
  ├─ 分析：@ohos.net.http POST（OpenAI 兼容 Vision 接口，密钥存原生侧 Preferences/加密）
  ├─ 落盘：filesDir/auto-record/YYYYMMDD.jsonl（逐条 append，原子写）+ thumbs/*.jpg
  └─ 通知：emitter / AppStorage → 若 Web 在前台则更新 UI；后台不依赖 Web
Web（ArkWeb）
  ├─ 前台时：读文件（经桥/HTTP 服务）渲染时间线与日报
  └─ 后台时：什么都不需要做
悬浮窗（可选）
  └─ 全局悬浮窗（2in1）/ 闪控窗（手机/平板）显示「记录中 · N / 最近摘要 / 暂停」
```

- **平台可行性：可**。逐项依据见 §1（采集）、§2（长时任务）、§4（载体）、§5（悬浮窗）。
- **关键风险**：
  - **R1 后台节拍漂移/停摆**：官方没有「长时任务下定时器准点」的承诺；`js-apis-timer` 明说「触发受底层任务调度」。缓解：用「上次 tick 时间戳」判断迟到并补拍（现有 `Index.ets` 已有迟到检测）；同时注册 `continuousTaskCancel/Suspend/Active` 回调自愈。
  - **R2 长时任务被系统收回**：四条运行期校验（§2.3 第 5 条）。缓解：业务类型与实现严格对齐（真截图/真分析 = 计算任务，TASK_KEEPING 相符）；控制后台负载，不要持续跑满 CPU。
  - **R3 资源配额**：内存 / CPU / **24h 磁盘写 IO 配额**（§2.4）。缓解：滚动删除原图（只留缩略图 + 摘要）、JSONL 按日分片、写盘节流。
  - **R4 AI 密钥迁移**：现在 Key 在 Web `localStorage`（且上云备份会脱敏），原生侧需要一份可用配置。缓解：设置页保存时经桥下发到原生 Preferences；或原生侧只存加密副本。
  - **R5 采集频率上限**：30–60s 是经验值（未验证）；「实时」只能定义为「准实时」。若用户坚持 <10s，平台无解（录屏已否决）。
  - **R6 功耗/发热**：后台持续截图 + 编码 + HTTP 是重负载；官方对后台负载有「持续高于典型负载 ⇒ 挂起/终止」的判定（§2.3）。
- **工作量（相对现状）**：中等偏高但路径清晰——把 `openaiProvider.analyzeScreenshot` 的请求体/prompt 在 ArkTS 侧复刻（一个 POST），把 `captureCollector` 的状态机与日报聚合在原生侧实现，Web 侧改为读文件。

#### 架构 B：原生采集 + TaskPool/Worker 做分析（A 的性能变体）—— ⚠️ **条件可**

- 做法：A 架构中把「压缩/编码/HTTP/写盘」移入 TaskPool `LongTask` 或 Worker；主线程只做截图与调度。
- **平台可行性：条件可**：
  - TaskPool `LongTask`「不设置执行时间上限」→ 官方支持长期线程；
  - Worker 官方明说「**应用挂起后 Worker 线程会暂停运行**」→ 它**不是保活手段**，只能在「进程已由长时任务保住」时承担计算；
  - 跨线程传图受序列化限制（Worker 单次 ≤16MB；`PixelMap` 能否跨线程传递**未验证**，稳妥是传 `ArrayBuffer` 或写临时文件后传路径）。
- **关键风险**：跨线程数据拷贝/序列化开销可能吃掉收益；Worker 内存与主线程共享阈值（min(1.5GB, 物理内存 60%)）；调试复杂度上升。
- **定位**：**不是独立架构，而是 A 的线程模型优化**。建议先做 A（主线程 + `http` 异步），只有主线程出现明显卡顿时再引入 TaskPool。

#### 架构 C：保持 Web 侧分析，只解决「后台冻结」—— ❌ **不可（作为产品主线）**

- 做法：让 ArkWeb 页面在后台继续跑 `setInterval` + Vision 分析 + `localStorage` 落盘。
- **平台可行性：不可**：
  1. **没有官方 API 能让后台页面 JS 保活**（§3.4：API 26 新增全部无关；能控制的只有 `onActive/onInactive`、`pauseAllTimers/resumeAllTimers`，都是「暂停/恢复」方向）；
  2. 唯一接近的官方手段是「离线 Web 组件设 Active ⇒ 后台渲染」，但官方原文**明确劝退**：「预渲染的网页会在后台不断进行渲染，**建议在预渲染完成后立即停止渲染，以防止发热和功耗问题**」，且官方示例在 `onBackground` 就 `recycleNWebs()`；
  3. JS 定时器仍受「进程是否有调度」约束（§2.5），即使页面 Active，节拍也不保证；
  4. 即使 JS 活着，现有**原生门控**（后台不推图）与**大字符串过桥**问题仍在（§7.0 ②）。
- **残余的「条件可」路径（仅当探针实验证伪 3.3 的顾虑时才考虑）**：若真机验证「全局悬浮窗可见 ⇒ ArkWeb 后台页面定时器照跑、`runJavaScript` 照送达」，则 C 可以「改门控 + 保持 Web 分析」低成本续命。但这依赖**未验证**行为 + 高功耗 + 官方劝退，**不应作为长期主线**；最多作为「A 落地前的过渡」。
- **关键风险**：验证成本、功耗、系统无承诺的后台行为随时可能随版本变化而失效。

### 7.2 选择建议（一句话版）

- **要做「后台每 30–60s 采集 + 即时 AI 分析」→ 选 A**（必要时叠加 B 的 TaskPool 优化）。
- **要做「悬浮窗里操作体验」→ 2in1 用全局悬浮窗状态卡；手机/平板评估闪控窗（双 ACL）或「通知 + 回应用」形态**（§5.6）。
- **C 只在「A 的迁移成本无法接受、且探针实验证明后台 JS 存活」时作为过渡，不要写进长期架构。**

### 7.3 「实时」的准确分级（给用户的表述口径）

| 档位 | 平台可行性 | 说明 |
|---|---|---|
| **连续实时（秒级/逐帧）** | ❌ 不可（录屏可但用户已否决） | 只有 `AVScreenCapture`（C/NDK + 录屏授权 + 显示帧率下降） |
| **准实时（10–60s 一拍，后台即分析）** | ✅ **可（架构 A）** | 受采集开销、后台调度、AI 时延共同约束；这是本项目唯一可交付的「实时化」 |
| **前台实时（页面可见时）** | ✅ 可（现状已具备） | Web 可见时 `setInterval` + `fetch` 正常；体验瓶颈是 AI 推理时长而非平台 |

### 7.4 API 26 新能力取舍清单（本项目）

| 新能力 | 用不用 | 原因 |
|---|---|---|
| `floatView`（闪控窗，26.0.0） | **可评估** | 唯一能「手机/平板 + 系统统一外观 + 自绘页面」的浮层；双 ACL 是门槛 |
| `setWindowMaskWithAlpha`（26.0.0） | 可选 | 若要做「非矩形浮层」再用；注意会禁用阴影与圆角 |
| `setWindowContainerModalColor`（26.0.0） | 不用 | 面向主窗口容器，与浮层无关 |
| `MODE_NEARLINK`（26.0.0） | 不用 | NearLink 传文件场景 |
| `requestAuthFromUserByDialog` / `checkSpecialScenarioAuthResult`（26.0.0） | 不用 | 仅服务 `MODE_SPECIAL_SCENARIO_PROCESSING`（媒体导出/投播/室内运动） |
| `SuspendMessage` / `detailedReason`（26.0.0） | **用** | 长时任务暂停/取消的可读原因，直接进诊断面板 |
| `WebviewController.fetchCookie*`、`SecurityParams`（26.0.0） | 不用 | 与自动记录无关 |

---

## 8. 未验证清单（落地前必须真机/实测确认）

| # | 待验证项 | 为什么重要 | 建议验证方法 |
|---|---|---|---|
| V1 | **进程前台 + ArkWeb 页面不可见时，页面 JS 定时器/rAF 是否继续执行** | 决定架构 C 是否还有残值（§3.3） | 后台 JS 存活探针（§3.5）：`setInterval` 写 `localStorage`/文件 + rAF 计数，切后台 10 分钟后回读 |
| V2 | 全局悬浮窗可见是否真的把「进程状态」拉成前台 | 「前台锚」保活的理论基础（§3.3 表格 ③ 的行为主体是否包含全局悬浮窗需以官方原文/实测为准） | 后台期间通过 `hdc shell` 看进程调度/`trace`；或原生侧写心跳文件看是否持续 |
| V3 | `screenshot.capture` 的真实延迟、可稳定达到的最短间隔 | 决定「准实时」能做到 10s 还是只能 30–60s（§1.3） | 原生侧连续调用 100 次，记录 p50/p95 耗时与 `1400003` 率 |
| V4 | 长时任务（TASK_KEEPING）下主线程 `setInterval` 的准点性 | 架构 A 的节拍可靠性（风险 R1） | 连续 2 小时记录每次 tick 与计划时间的偏差分布 |
| V5 | `showWindow({focusOnShow:false})` / `setWindowFocusable(false)` 是否真的不抢其他应用焦点、不打断输入法 | 悬浮窗重设计的核心体验点（§5.2） | 在其他应用输入框打字时触发浮层显示，观察输入法是否收起/焦点是否跳走 |
| V6 | 组件级 `backgroundBlurStyle`/`backdropBlur` 能否模糊「窗口外」的桌面内容 | 决定「毛玻璃悬浮窗」是否可做（§5.2） | 真机视觉验证；若只能模糊窗内内容则改半透明方案 |
| V7 | `PixelMap` / `ArrayBuffer` 能否跨 TaskPool/Worker 传递、截图的 `PixelMap` 是否可被 TaskPool 消费 | 决定架构 B 是否划算（§7.1 B） | 写最小 demo：主线程 capture → 传给 `@Concurrent` 函数压缩 → 返回长度 |
| V8 | `screenshot.capture` 能否在 Worker/TaskPool 线程调用 | 若不能，采集必须留在主线程（§4.2） | 同上 demo，在 Worker 内直接调用并 catch 错误 |
| V9 | `@ohos.file.fs` / Preferences / RDB 在 Worker/TaskPool 中的可用性 | 架构 A/B 的落盘位置 | 同上 demo |
| V10 | 闪控窗 `getFloatViewLimits()` 的具体尺寸/比例数值与 `HORIZONTAL_BAR` 形态的可用内容区 | 决定闪控窗能否承载「状态卡」（§5.3） | 真机打印 limits + 实际渲染 |
| V11 | AGC 对以下受限权限「自动记录」用途的审核口径：`SYSTEM_FLOAT_WINDOW`、`FLOAT_VIEW`、`USE_FLOAT_BALL`（以及是否需要 `CUSTOM_SCREEN_RECORDING`） | 决定悬浮窗/闪控窗能否进正式版（§5.6 末） | 提交 ACL 申请时按真实用途填写，拿结果；**不要**假定能过 |
| V12 | WorkScheduler 延迟任务的权限名、最小调度间隔、单次执行上限 | 决定它能否作为「长时任务被收回后的兜底」（§4.2） | 官方《延迟任务调度》在线文档 + 真机实测 |
| V13 | `ContinuousTaskInfo.isFromWebView` 的「系统代理应用申请」机制 | 是否是 ArkWeb 应用的合法保活捷径（§2.3 第 9 条） | 咨询/实测；本报告倾向不用 |
| V14 | 后台 `screenshot.capture` 在「权限刚授予 / 多屏 / 熄屏唤醒」等边界下的稳定性（`1400003` 频率） | 采集成功率与诊断口径 | 现有采集诊断行已记录错误码，长期观察即可 |

> 说明：本报告所有「未验证」均指**没有找到官方文档明确表述**，不等于「一定不成立」。凡涉及产品决策的项（V1/V5/V6/V11），建议先做探针/真机实验再定架构。

---

## 9. 证据索引

### 9.1 harmony-next skill 离线引用库（绝对路径）

根目录：`/home/user/.dsh/skills/harmony-next/references/`

| 主题 | 文件 |
|---|---|
| 截屏 API 26 声明 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.screenshot.d.ts.md` |
| 截屏模块文档（中文） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.screenshot (屏幕截图).md` |
| 窗口 API 26 声明（圆角/阴影/背景/焦点/showWindow/快照/浮层） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.window.d.ts.md` |
| 窗口模块文档（中文） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.window (窗口).md` |
| 闪控窗 floatView（API 26.0.0） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.window.floatView.d.ts.md` |
| 闪控球 floatingBall | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.window.floatingBall (闪控球窗口).md` |
| 后台任务管理（长时任务枚举/回调/限制） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.backgroundTaskManager (后台任务管理).md` |
| 后台任务管理 API 26 声明（枚举值/新增接口） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.resourceschedule.backgroundTaskManager.d.ts.md` |
| 后台子进程管控 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.backgroundProcessManager (后台子进程管控).md` |
| 延迟任务调度 / 回调 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.resourceschedule.workScheduler (延迟任务调度).md`、`.../@ohos.WorkSchedulerExtensionAbility (延迟任务调度回调).md` |
| Worker（官方指南） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/guides/Worker简介.md` |
| Worker 模块 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.worker (启动一个Worker).md` |
| TaskPool（含 LongTask 语义） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.taskpool（启动任务池）.md` |
| AppServiceExtensionAbility | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.app.ability.AppServiceExtensionAbility (应用后台服务扩展组件).md` |
| UIExtensionAbility | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.app.ability.UIExtensionAbility (带界面的ExtensionAbility组件).md` |
| ExtensionAbility 通则 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/guides/ExtensionAbility组件.md` |
| Web 组件 controller（runJavaScript/WebMessagePort/registerJavaScriptProxy） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/types/classes/Class (WebviewController).md` |
| webview API 26 声明（onActive/onInactive/pauseAllTimers/SuspendType/新增项） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/api26/openharmony-js/@ohos.web.webview.d.ts.md` |
| Web 组件渲染模式 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/guides/web-render-mode.md`（若本地缺，见 MCP《Web 组件渲染模式》） |
| 定时器冻结 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/js-apis-timer (Timer定时器).md` |
| Emitter（进程内跨线程） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.events.emitter (Emitter).md` |
| 用户首选项（不支持多进程） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.data.preferences (用户首选项).md` |
| 关系型数据库 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.data.relationalStore (关系型数据库).md` |
| 文件管理 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.file.fs (文件管理).md` |
| 效果级联（blur） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.graphics.uiEffect (效果级联).md` |
| AVScreenCapture（录屏，C/NDK） | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/topics/media/AVScreenCapture.md`、`.../topics/media/native_avscreen_capture.h.md`、`.../topics/media/OH_AVScreenCapture_CaptureStrategy.md` |
| HTTP 数据请求 | `/home/user/.dsh/skills/harmony-next/references/JsEtsAPIReference/modules/ohos/@ohos.net.http (数据请求).md` |
| API 26 Release 说明 | `/home/user/.dsh/skills/harmony-next/references/harmonyos-releases/api-26-release.md` |

### 9.2 harmonyos_knowledge MCP 文档（标题 + alliance URI）

| 文档标题 | URI |
|---|---|
| 《应用/进程生命周期》 | `alliance/document/cn/harmonyos-guides/application-lifecycle` |
| 《长时任务开发指导》 | `alliance/document/cn/harmonyos-guides/continuous-task` |
| 《长时任务开发指导 (TaskPool)》 | `alliance/document/cn/harmonyos-guides/long-time-task-guide` |
| 《后台任务概述》 | `alliance/document/cn/harmonyos-guides/background-task-overview` |
| 《使用离线 Web 组件》 | `alliance/document/cn/harmonyos-guides/web-offline-mode` |
| 《Web 组件生命周期》 | `alliance/document/cn/harmonyos-guides/web-event-sequence` |
| 《窗口类型》 | `alliance/document/cn/harmonyos-guides/window-type-overview` |
| 《控制窗口外观（ArkTS）》 | `alliance/document/cn/harmonyos-guides/window-appearance` |
| 《全局悬浮窗开发指导》 | `alliance/document/cn/harmonyos-guides/global-floating-window-guide` |
| 《窗口焦点》 | `alliance/document/cn/harmonyos-guides/window-focus-guide` |
| 《屏幕截图》 | `alliance/document/cn/harmonyos-references/js-apis-screenshot` |

### 9.3 仓库内对照材料（只读引用，未修改）

- `docs/aegis/research/2026-10-27-auto-record/01-current-implementation.md` —— 现状审计：后台不分析是 `Index.ets` 门控导致（第 0 节第 1–4 条），与本报告 §7.0 的「②传输」卡点相互印证。
- `harmony/entry/src/main/ets/pages/Index.ets`（`pageVisible` 门控、`packCaptureDataUrl`、看门狗）、`harmony/entry/src/main/ets/entryability/EntryAbility.ets`、`harmony/entry/src/main/ets/window/FloatCapsule.ets`、`harmony/entry/src/main/ets/pages/FloatCapsule.ets` —— 现状实现（供架构迁移评估）。
- `AGENTS.md`（自动记录平台硬约束一节）—— 历史踩坑与实测结论（本报告对其中「长时任务类型」「CUSTOM_SCREEN_CAPTURE 开放权限」「全局悬浮窗无 hideWindow」「窗口 API 单位」等条目做了官方文档复核；**发现一处需注意**：`setWindowCornerRadius` 官方参数单位是 **vp**，仓库现有实现按 px 传值（`vpToPx(24)`），实际得到 48vp，被半高钳制后视觉正确但语义不符，后续改尺寸/半径时应直接传 vp）。

---

## 10. 调研边界声明

- 本报告为**只读文档调研**：未编译 ArkTS、未真机运行、未修改任何代码或配置。
- 官方在线文档可能随版本更新；本报告以 2026-10-27 检索到的内容为准，SDK 基线 26.0.0（2026-08-29 发布）。
- MCP 检索曾出现瞬时 `fetch failed`，已重试恢复；若某条结论与在线最新文档冲突，以在线文档为准。
- 所有「未验证」项集中在第 8 节，产品决策前应先跑 V1/V5/V6/V11 四项。
