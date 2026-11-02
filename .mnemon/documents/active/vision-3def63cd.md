---
id: "3def63cd-09b5-4cb6-b7a9-151f93f3b65d"
title: "自动记录后台保活链路修复：长时任务类型错配、休眠自愈与 Vision 空响应诊断"
description: "鱼记自动记录「切后台即暂停 / 休眠后不恢复 / Vision 返回为空」的根因与修复：DATA_TRANSFER 10 分钟进度取消规则、改用 TASK_KEEPING、continuousTaskCancel 监听、原生侧休眠恢复自愈、原生 JPEG 降采样过桥、推理型模型空正文诊断"
status: "active"
created_at: "2026-09-12T12:05:16.390Z"
updated_at: "2026-09-12T12:05:16.390Z"
content_hash: "58222a6cb04b06d19f765660281b63e13c8332ab4df51c1a8bb188bb63242a84"
source_paths:
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "harmony/entry/src/main/ets/entryability/EntryAbility.ets"
  - "harmony/entry/src/main/module.json5"
  - "app/src/lib/captureCollector.ts"
  - "app/src/ai/openaiProvider.ts"
  - "app/src/pages/settings/CaptureSection.tsx"
session_ids:
  - "ca7d93c1-0aea-4ef4-b6f9-2bf442c68fcc"
memory_body_ids:
  []
---

# 自动记录后台保活链路修复

承接 [[documents/active/p0-2in1-b175707f.md]]（id `b175707f-1d97-4d16-982e-7a81aeb0bd4c`）与 [[documents/active/vision-fcc63e09.md]]（id `fcc63e09-519a-4410-9174-4c21c02c2b3a`）。
前者覆盖「采集可见范围」与「Vision 失败被静默吞掉」，本文档只记录**它之后新增**的后台保活链路结论与修复。

## 0. 触发症状

用户报告：电脑睡眠后重新打开，应用在后台不能继续自动记录，一直暂停，直到手动把鱼记切回前台才恢复；恢复后仍出现「最近一次视觉分析失败，摘要由本地兜底生成 — Vision 返回为空」。

## 1. 根因：三条独立的缺陷（均有官方文档背书）

### 根因 1（后台暂停主因）：长时任务类型与续签周期双重错配

官方《@ohos.resourceschedule.backgroundTaskManager》对 `BackgroundMode.DATA_TRANSFER`(=1) 的原文约束：

> 在数据传输时，应用需要更新进度，如果进度长时间（超过 10 分钟）未更新，数据传输的长时任务会被取消。更新进度的通知类型必须为实况窗。

对应的取消原因枚举 `ContinuousTaskDetailedCancelReason.SYSTEM_CANCEL_DATA_TRANSFER_NOT_UPDATE = 12`：「申请 DATA_TRANSFER 类型长时任务，但是进度长时间（首次更新超过 10 分钟）未更新。」

而原实现：

- 用 `DATA_TRANSFER` 跑定时截屏业务，**从不调用** `updateBackgroundRunning`，也从未接入实况窗；
- 看门狗是 60s 周期，但续签条件是 `Date.now() - keepaliveLastRefresh > 15 * 60_000`。

**15 分钟 > 10 分钟取消阈值 ⇒ 每一轮都必然留下约 5 分钟的采集空窗。** 任务被系统收回后进程在后台被挂起，ArkTS `setInterval` 随之停摆，表现就是「暂停，直到切回前台」。

### 根因 2：系统收回任务时应用毫无感知

系统收回长时任务后，**进程内的 `continuousRunning` 布尔量不会自己变 false**（进程是被挂起而非被杀）。唯一可靠信号是 `backgroundTaskManager.on('continuousTaskCancel')`（API 15+），而原实现完全没有注册它 —— 于是看门狗永远「以为任务还在」。

另有 API 20+ 的 `on('continuousTaskSuspend')` / `on('continuousTaskActive')`：注册暂停回调后，系统**首次**判定「未执行业务」只会把任务标记为暂停而非直接取消（暂停态下应用退后台被挂起、回前台自动激活），比直接取消温和得多，同样未被使用。

### 根因 3：Vision「HTTP 200 但正文为空」

用户此前遇到的 400 `MissingSessionID` 已修（见 OpenCode 网关会话头修复）。本条是新的一层：请求成功返回 200，但 `choices[0].message.content` 为空。

原解析只读 `content`，失败时抛一句 `Vision 返回为空`，无任何可诊断信息。而 `analyzeScreenshot` 的请求体是 `max_tokens: 1000` —— 推理型模型（MiMo / o 系 / R1 类）会把 token 先烧在 `reasoning_content` 上，正文还没开始写就被 `finish_reason: length` 截断。

### 附带根因 4：全屏 PNG 经 `runJavaScript` 过桥 + 后台补传队列内存

原生侧四个截屏路径（`captureViaSystem` / `captureViaComponent`×2 / `captureViaPick`）都按 `format: 'image/png', quality: 100` 打包全屏原图，base64 达 3–8MB：

1. `runJavaScript` 要推这么大字符串过桥，ArkWeb 解析极慢，后台经常推不进去 ⇒ 采集结果堆积、记录延迟甚至落空；
2. 后台补传队列 `pendingCaptures`（`PENDING_CAPTURE_MAX = 30`）会堆到上百 MB 常驻内存，是后台进程被系统回收的头号嫌疑。

### 附带根因 5：Web 看门狗状态机不可达

- `restartCollector()` → `stopCollector()` 与 `enterNativeMode()` 都把 `degradedStreak` 清零，使 `keepaliveTick` 的自愈计数永远停在 1，`'dead'` 分支实现上不可达；表现为 15s 一轮无意义的 stop/start churn。
- `lastNativeHeartbeatAt === null` 同时表示「刚启动」与「重启后仍无心跳」，宽限期永不结束，自愈计数再也涨不上去。

## 2. 修复决策与落地

### 2.1 长时任务类型：2in1 改用 `TASK_KEEPING`

官方文档：`MODE_TASK_KEEPING`(=9) 计算任务，**仅对 PC/2in1 设备开放**（或非 PC/2in1 但申请了 `ohos.permission.KEEP_BACKGROUND_RUNNING_SYSTEM` ACL）。在 PC/2in1 上无需 ACL。

关键取舍依据：`ContinuousTaskDetailedCancelReason` 的「未执行业务即取消」条款只覆盖 audio playback / audio recording / location / bluetooth / multi-device / voip / data transfer / special scenario，**`TASK_KEEPING` 没有任何进度更新或业务探测约束** —— 它是当前唯一适合「持续截屏 + 视觉分析」这类长跑业务的类型。

诚实标注（不要粉饰）：`TASK_KEEPING` 官方给的使用场景举例是「杀毒软件」，鱼记的用途属语义擦边。这是按工程正确性做的选择，是否符合应用市场审核口径需产品侧判断。

落地：

- `harmony/entry/src/main/module.json5`：`backgroundModes: ["taskKeeping", "dataTransfer"]`（两者都要列，否则申请报「bgMode 无效」；`dataTransfer` 保留给非 2in1 降级）。
- `Index.ets#requestBackgroundRunning`：按 `['taskKeeping', 'dataTransfer']` 顺序尝试，新增 `tryStartContinuous(mode)` 逐类申请且失败不抛；成功后记录 `continuousMode`。
- 续签阈值按类型分档：`dataTransfer` → `CONTINUOUS_REFRESH_MS = 8 * 60_000`（必须严格小于系统的 10 分钟取消阈值）；`taskKeeping` → `TASK_KEEPING_REFRESH_MS = 30 * 60_000`（无进度约束，只做轻量兜底以降低通知栏 churn）。

### 2.2 注册长时任务生命周期监听

`Index.ets#bindContinuousListeners()`（模块级，`continuousListenerBound` 保证只注册一次）：

- `on('continuousTaskCancel')`：记录 `lastContinuousCancel`；用 `continuousStopAt` 时间窗（5s）区分「应用自己 stop」与「系统真的收回」；`USER_CANCEL` / `USER_CANCEL_REMOVE_NOTIFICATION` 视为用户明确不想后台运行，置 `keepaliveRequested = false` 不再自动拉起；其余情况按 `min(60s, 2s × 重试次数)` 退避重注册。
- `on('continuousTaskSuspend')` / `on('continuousTaskActive')`：仅记日志，价值在于让系统走「先暂停后取消」的温和路径。

模块级监听回调通过 `continuousReRegister` 回调槽调用回 `FishNoteShell.requestBackgroundRunning()`，避免模块级反向类型依赖。

### 2.3 休眠/挂起恢复由**原生侧**自愈

这是「后台停了、直到手动切回前台才恢复」的机制性原因：**后台期间 ArkWeb 的 JS 是冻结的，Web 侧看门狗那时根本跑不了**。任何依赖 Web 的自愈在后台都不可用。

两条独立识别网：

- 采集 tick 迟到：`gap > sec * 1000 * SLEEP_GAP_FACTOR`（2.5 个周期）⇒ `onSystemResume()`；
- 保活看门狗 tick 迟到：`wdGap > 150_000`（60s 周期，迟到 2.5 个周期）⇒ `onSystemResume()`。

`onSystemResume()` 幂等（`lastResumeHealAt` 20s 去重）：**无条件**把 `continuousRunning = false` 后重注册（因为该标志在系统收回后不可信），并在原生采集仍标记为运行时 `startNativeCollector(nativeCollectorInterval)`。

第三道网：`EntryAbility.onForeground()` 写 `AppStorage.setOrCreate('fishAppForeground', Date.now())`，`Index.ets` 用 `@StorageProp('fishAppForeground') @Watch('onAppForegroundMark')` 触发 `onSystemResume()` —— 回前台确定性恢复，不再依赖 Web 侧「心跳过期 90s 判废」的间接推断。

### 2.4 原生侧先降采样再交 Web

新增模块级 `packCaptureDataUrl(pm)`（`Index.ets`）：`CAPTURE_MAX_EDGE = 1568` + `CAPTURE_JPEG_QUALITY = 80`，长边超限时用 `pm.scale(scale, scale)`（`PixelMap.scale(x, y): Promise<void>`，API 9+，官方文档确认 API 23 可用；已标注「API 26 起建议改用 applyScale」）按比例缩小，缩放失败则回退原尺寸 JPEG。四个打包点全部替换，文件中只剩 `packCaptureDataUrl` 内部一处 `image.createImagePacker`。

收益：过桥体积降一个数量级、后台队列内存同步受控、Web 侧调 Vision 前本来就要缩到 1568px 因此省掉一整轮解码 + canvas 重绘。

`CAPTURE_MAX_EDGE` 必须与 Web 侧 `captureCollector.VISION_MAX_EDGE` 保持一致。

### 2.5 Vision 空响应可诊断

`app/src/ai/openaiProvider.ts#analyzeScreenshot`：

- `VISION_MAX_TOKENS = 2048`（原为 1000）；
- 先 `res.text()` 再 `JSON.parse`，非 JSON 响应直接抛出「Vision 返回非 JSON（HTTP …）+ 前 200 字」；
- 新增 `VisionChatResponse` 形状：`finish_reason` / `message.reasoning_content` / `message.refusal` / `usage.completion_tokens_details.reasoning_tokens`；
- 判定顺序：`finish_reason === 'length'` 且有 reasoning ⇒ 抛「模型把 N 个 token 全用在推理上，被 max_tokens(2048) 截断」；正文空但 reasoning 有内容 ⇒ **直接采用 reasoning**；有 `refusal` ⇒ 抛出拒绝原因；其余抛「正文为空 + 建议跑视觉探针」。

### 2.6 兜底摘要与「活跃应用」不再撒谎

- `captureCollector.ts#deriveRoute()`：`hash.split('/')[0].split('#')[0]`，去掉 `#/settings#capture` 这类 HashRouter 二级锚点残留。
- `captureCollector.ts#processAndStore`：焦点未知时**不传** `app`/`windowTitle`（传空串），让 `buildScreenshotUserPrompt` 退化成「请分析这张屏幕截图」；入库 `details.app` 用诚实标签「鱼记自身页面 <route>」。理由：`focusTracker` 只跟踪应用内路由且 `flush()` 在 `pagehide` 清空焦点，此前等于把 Fish Note 自己的路由与 `document.title` 当作【当前活跃应用】喂给模型，摘要必然全错。这直接修掉了此前那条「正在 `settings#capture` 中处理「鱼记 FishNote」相关任务」的伪造记录。
- 兜底摘要改为 `⚠ 未分析画面 · <原因>`（原因取错误首句 ≤40 字），不再拼「正在 X 中处理「Y」相关任务」这类完整句式伪装成真实记录。

### 2.7 Web 侧保活状态机修复

`app/src/lib/captureCollector.ts`：

- `stopCollector(keepStreak = false)`：自愈路径用 `stopCollector(true)` 保留 `degradedStreak`；`enterNativeMode()` 也不再清零。只在真正收到心跳（`__fishNativeHeartbeat`）或用户手动 `restartKeepalive()` 时归零。
- 新增 `nativeModeStartedAt` 作心跳基线：`const base = lastNativeHeartbeatAt ?? nativeModeStartedAt`，同时用于 `getKeepaliveStatus()` 与 `keepaliveTick()`，修掉「宽限期永不结束」。
- 回前台（`visibilitychange` → `keepaliveTick(true)`）先 `fetchNativeState()` 问壳侧真实状态：若 `nativeCollecting && continuousRunning` 则只重置基线不重启，避免此前的盲目 stop/start。
- `NativeKeepaliveState` 扩展 `continuousMode` / `cancelReason` / `resumeHealCount` / `sleepGapMs`，`CaptureSection.tsx` 诊断行展示长时任务类型、「已自动恢复 N 次（最近一次中断 N 分钟）」与最近取消原因。

## 3. 验证状态与遗留

- Web 侧：`npm run build`（含 `tsc -b`）通过；`npx eslint` 三个改动文件仅剩 3 条既有错误（`captureCollector.ts` 的 `@ts-ignore` / `no-useless-escape` / `no-empty`，非本次引入）；`bash scripts/sync-webapp.sh` 已同步 111 个文件；已 grep 确认 `resfile/webapp/assets/index-*.js` 内含「未分析画面」「Vision 返回空正文」「reasoning_content」，`Settings-*.js` 内含「已自动恢复」。
- **ArkTS 侧无法在本机编译验证**（无 hvigor/DevEco）。必须在 DevEco Studio 重新 Run 安装 HAP 后才生效 —— 设备加载的是 HAP 内 `resfile/webapp/` 的那份产物，仅同步到仓库不生效。
- 实机验证入口：「设置 → 自动记录」诊断行应显示长时任务「已注册（计算任务）」，并在休眠唤醒后出现「已自动恢复 N 次」。
- 未解决的结构性限制：2in1 上鱼记窗口被其他应用完全遮盖时 `screenshot.capture` 返回 1400003（隐私设计），只能拍到鱼记自身窗口 —— 这与 [[documents/active/p0-2in1-b175707f.md]] 的 C1/C2/C3 路线判定同源，本修复不改变该前提。
- 待确认：MiMo 是否支持图像输入。若「测试连接」的视觉探针报不支持，则自动记录会持续走兜底路径，需要引入独立「视觉模型」字段（当前只有一个 `model` 字段，对话与 Vision 共用）。

## 4. 可复用的通用结论

1. 任何「后台长跑」诉求，先核对长时任务**类型**与**该类型的取消规则**：`DATA_TRANSFER` 有 10 分钟进度约束且进度通知必须是实况窗；PC/2in1 上的持续计算类业务应优先 `TASK_KEEPING`。
2. 续签周期必须严格小于系统取消阈值，否则每轮都留空窗（15min vs 10min 这种错配很隐蔽，看门狗日志一切「正常」）。
3. 进程内状态标志不能作为「系统资源是否仍归我」的判据，必须订阅系统回调。
4. ArkWeb 冻结特性决定了：**后台期间只有原生侧能自愈**，把保活自愈放在 Web 是结构性错误。
5. 图片过桥前必须降采样；全屏无损原图会让桥、内存、下游三处同时恶化。
6. 多模态请求「200 但 content 空」时，先看 `finish_reason` 与 `reasoning_content`，再怀疑模型不支持图像。
