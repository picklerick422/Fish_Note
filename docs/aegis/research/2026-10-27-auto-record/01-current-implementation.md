# 自动记录（截屏 → Vision → 日报）现状审计

> 审计基线：**工作区当前文件（未提交状态）**。HEAD = `main` @ `88bc5f1` **并不包含这批自动记录实现**（工作区 vs HEAD：`Index.ets` +2837 行、`captureCollector.ts` +545 行、`openaiProvider.ts` +303 行、`dailyCaptureReport.ts` +79 行，均为未提交改动）。本报告所有行号/结论以工作区文件为准。
> 审计方式：静态代码审计（grep + 定点 read），未运行应用、未编译 ArkTS（本 VM 无法编译鸿蒙侧）。审计期间目标文件 mtime 未变化（最后一次改动 2026-10-27 19:10，早于本次审计开始）。
> 本文件是唯一产物；除它之外未修改任何文件。

---

## 0. 结论速览（先看这 8 条）

1. **「应用不在前台时只暂存截图，回到前台才做 AI 分析」是原生侧显式设计，不是 AI 侧排队、也不是 Vision 重试策略的结果。** 关键闸门在 `harmony/entry/src/main/ets/pages/Index.ets:2258-2265`：`pageVisible === false` 时，整屏截图只 `enqueuePending()` 入队、**直接 return，不调 `runJavaScript` 推给 Web**。
2. 补传（flush）**只由 Web 侧 `visibilitychange` 经桥上报 `setPageVisible` 后触发**（`Index.ets:3311-3335`，延迟 600ms），逐条间隔 150ms 推给 Web。原生 `EntryAbility.onForeground` 那条路（`Index.ets:2863-2866` → `onSystemResume()`）**只重启采集定时器，不 flush**。
3. 需要区分两个并行事实：**原生侧在后台确实还在截**（`screenshot.capture` 取整块 display 合成结果，不要求本应用在前台）；**Web 侧的 AI 分析确实停摆**（推送被门控 + 页面隐藏时 ArkWeb JS 被冻结/节流，`runJavaScript` 也不保证送达）。
4. **悬浮胶囊（`TYPE_FLOAT` 前台锚）救不了这个暂存行为。** 胶囊能让「进程」保持前台（防 JS 冻结），但 Web 主页面本身仍然不可见 ⇒ `document.visibilityState === 'hidden'` ⇒ 仍上报 `setPageVisible(0)` ⇒ 原生侧照样入队。胶囊只解决「JS 别被冻死」，没解决「门控仍把图扣在原生侧」。这是本次用户观察最值得注意的设计错位。
5. **Vision 是「一图一次调用、一图一句话摘要（≤60 字），没有前后帧、没有任务上下文」**；更糟的是 prompt 里的【当前活跃应用】几乎总是**鱼记自身的路由**（`notes`/`settings`…，由 `App.tsx` 的 `FocusTrackerGuard` 写入），等于给模型一个错误锚点（详见 D4）。摘要还经过 3 次递进截断（60 字 → 90 字 → 日报段标题 22 字/段摘要 96 字）。
6. **日报是两段式**：草稿由**本地模板**每 10 分钟重建（零 AI、零成本）；到截稿时间（默认 22:00）定稿时 **AI 只补 overview + highlights**，时间线永远由本地按 15 分钟间隔聚合。
7. **一天数据量**：间隔 30/60/300s 理论 2880/1440/288 条；实际保留受 `clearOld(7天, 2000条)` 与定稿时 `clearOld(3天, 2000条)` 双层裁剪；缩略图**全局只有 12 张**（自动 8 + 手动 4），原图从不落库。
8. **共 12 个具体缺陷**（第 8 节），其中 3 个直接影响本现象：后台不分析（D1）、队列 30 条/30 分钟溢出丢图（D2）、回前台串行补分析的延迟放大（D3）。

---

## 1. 审计范围与证据约定

- 覆盖文件：`app/src/lib/captureCollector.ts`(851)、`app/src/lib/screenCapture.ts`(463)、`app/src/lib/dailyCaptureReport.ts`(411)、`app/src/store/useCaptureStore.ts`、`app/src/ai/openaiProvider.ts`、`app/src/ai/queue` 相关、`app/src/lib/aiQueue.ts`、`app/src/lib/focusTracker.ts`、`app/src/lib/classifier.ts`、`app/src/lib/permissionCheck.ts`、`app/src/lib/persistStorage.ts`、`app/src/pages/settings/CaptureSection.tsx`(359)、`CapturePreviewDialog.tsx`(175)、`App.tsx` 接线、`harmony/entry/src/main/ets/pages/Index.ets`(4260)、`window/FloatCapsule.ets`(362)、`pages/FloatCapsule.ets`(96)、`entryability/EntryAbility.ets`(107)、`capture/ImagePack.ets`(49)。
- 行号均指**当前工作区文件**的行号；引用格式 `相对仓库根路径:行号`。
- 标注「估算」处为按代码常量推算，不是实测值。

---

## 2. 运行时链路（端到端时间线）

### 2.1 总览

```
[Web 启动] App.tsx → startCaptureCollector()
   │
   ├─(壳内)─ shellControl('requestBackgroundRunning')   → 长时任务（taskKeeping→dataTransfer 降级）
   └──────── shellControl('startNativeCollector',{sec,capsule})
                 │
                 ▼
[原生 Index.ets] startNativeCollector()  首拍 + setInterval(sec*1000)
   │
   ├─ captureScreenWithMeta()
   │     ├─ screenshot.capture({displayId:0})          ← 原生整屏
   │     ├─ ImagePack.packCaptureDataUrl()              ← 缩放到最长边 1568 + JPEG q80
   │     └─（801 不支持才退 component；否则 placeholder → 丢弃本拍）
   │
   ├─ pushNativeCapture()
   │     ├─ pageVisible === false ─→ enqueuePending()  （只暂存，不推）
   │     └─ pageVisible === true  ─→ deliverCapture()  （runJavaScript 推给 Web）
   │
   ▼  window.__fishNativeCapturePush(payload)
[Web captureCollector] processAndStore()
   │
   ├─ toVisionImage()   ← canvas 再缩到最长边 1568 + JPEG q0.8（即使无需缩放也重编码）
   ├─ analyzeVisionWithRetry() → enqueueAI(...)（全局串行）
   │     └─ openaiProvider.analyzeScreenshot()  system prompt + 单图 → 1-2 句摘要
   ├─ compactVisionSummary()（≤90 字）+ classify()（12 类）
   └─ useCaptureStore.addRecord() → localStorage 'sg-captures'
   │
   ▼
[dailyCaptureReport] 每 10 分钟 refreshDailyReport()（本地模板草稿）
   └─ 到截稿时间 finalizeDailyReport()（AI 只补 overview/highlights；segments 本地聚合）
```

### 2.2 逐步证据

| # | 步骤 | 位置 | 关键行为 / 证据 |
|---|---|---|---|
| T0 | Web 启动采集 | `app/src/App.tsx:80`；`app/src/lib/captureCollector.ts:638-666` | `isCaptureEnabled()` 时 `startCaptureCollector()`；壳内先 `requestBackgroundRunning`，再 `startNativeCollector({sec,capsule})`，成功才 `enterNativeMode()`；桥失败回退「javaScriptProxy 旧壳」，最后才回退「页面内 setInterval」（`captureCollector.ts:668-679`，后台/锁屏即停）。 |
| T0b | 壳侧长时任务 | `harmony/.../Index.ets:2529-2571`、`2638-2676` | `TASK_KEEPING(9)` 优先、失败降级 `DATA_TRANSFER(1)`，再失败 `requestSuspendDelay`；续签周期 dataTransfer 8min / taskKeeping 30min；`continuousTaskCancel` 监听重注册（`Index.ets:249-289`）。 |
| T1 | 原生定时器 | `Index.ets:2338-2404` | 启动时**立即首拍**（L2365）；`setInterval(sec*1000)`（L2366-2396）；若 `gap > sec*1000*SLEEP_GAP_FACTOR(2.5)` 判为休眠唤醒 → `onSystemResume()` 并跳过本拍（L2373-2377）。`nativeCollecting` 互斥防重入。 |
| T2 | 截屏 | `Index.ets:2727-2757` → `2110-2163` | `screenshot.capture({displayId:0})` 取整块屏幕；错误码 201/801/1400003/401 分类记录；**只有 801（设备不支持）才退** `captureViaComponent()`（`Index.ets:2760-2762`），其它错误返回 1×1 透明 PNG `placeholder`，由上层丢弃本拍。**明确不含 `screenshot.pick`**（L2748-2752 注释）。 |
| T3 | 原生压缩 | `harmony/.../capture/ImagePack.ets:16-18,28-49` | `CAPTURE_MAX_EDGE=1568`、`CAPTURE_JPEG_QUALITY=80`；`PixelMap.scale()` 等比缩放（失败仅告警）→ `ImagePacker.packToData({format:'image/jpeg',quality:80})` → Base64 → `data:image/jpeg;base64,...`。 |
| T4 | 推送决策 | `Index.ets:2244-2279` | 解析 meta；placeholder 丢弃；**`!pageVisible` 时 `source==='system'||'pick'` 只 `enqueuePending()` 后 return**（L2258-2265），其它 source 直接丢；`pageVisible` 且队列非空 → 先 flush，再自身延迟 `kept*150ms` 送达；否则直接 `deliverCapture()`。 |
| T5 | 过桥 | `Index.ets:2282-2293` | `webController.runJavaScript("window.__fishNativeCapturePush && window.__fishNativeCapturePush(JSON.parse(" + JSON.stringify(metaStr) + "))")`；**回调 err 时回退入队**（补传的兜底）。 |
| T6 | 原生补传队列 | `Index.ets:2295-2336` | 上限 `PENDING_CAPTURE_MAX=30`，超出 `shift()` 丢最早（L2297-2301）；flush 时丢弃 `ts>0 && now-ts>PENDING_STALE_MS(30min)`（L2325）；其余按 `idx*150ms` 逐条补推。 |
| T7 | Web 入队 | `app/src/lib/captureCollector.ts:547-595` | 原生注入 `window.__fishNativeCapturePush`：兼容 JSON 字符串/对象/二次 stringify；要求 `dataUrl` 以 `data:image` 开头；placeholder 丢弃；否则 `void processAndStore(dataUrl, source, err, 'screenshot', ts)`（L567-593）。**Web 侧没有独立采集队列**，每条 push 各起一个 async 任务，真正的串行化发生在 AI 层。 |
| T8 | 图像二次压缩 + 重试 | `captureCollector.ts:370-412,59-86` | `toVisionImage()` = canvas 缩到 1568 + JPEG q0.8（即使 scale===1 也重编码）；`analyzeVisionWithRetry` 最多 3 次、退避 1.5s/5s、单图总预算 60s，**每次尝试重新 `enqueueAI`**（让出串行队列）。 |
| T9 | Vision 调用 | `app/src/ai/openaiProvider.ts:638-721` | `system` = `SCREENSHOT_SYSTEM_PROMPT_ZH`；`user` = 文本（活跃应用/窗口标题或退化文案）+ `image_url`；`POST ${baseURL}/chat/completions`，`max_tokens:2048`、`stream:false`、45s AbortController；**不传 temperature/top_p/response_format**。 |
| T10 | 落库 | `captureCollector.ts:433-527` → `app/src/store/useCaptureStore.ts:40-70` | `startedAt=endedAt=本条 ts`；同摘要且距上条 <120s 去重；失败写「⚠ 未分析画面 · 原因」兜底摘要；`addRecord()` 前插到 `sg-captures`。 |
| T11 | 日报草稿 | `captureCollector.ts:812-851` → `dailyCaptureReport.ts:315-344` | 60s tick：未到截稿时间则每 `DRAFT_REFRESH_MS(10min)` 触发一次 `refreshDailyReport()`，**纯本地模板**重建草稿；启动时立即刷新一版。 |
| T12 | 日报定稿 + 清理 | `dailyCaptureReport.ts:353-411` | 到截稿小时 → `finalizeDailyReport()`：segments 始终本地聚合，AI 只补 overview/highlights；写库后 `useCaptureStore.clearOld(3, 2000)`（L405/L410 两分支）。 |

### 2.3 一个容易忽略的事实：时间戳是「点时刻」

`processAndStore` 用推送带来的原生时间戳作为 `startedAt = endedAt = capturedIso`（`captureCollector.ts:456-458`）。所以回前台补传的一批记录，时间轴仍然正确落在「当时截屏的那一刻」，UI 上看起来像「这些图是一起处理的」，其实只是入库集中。

---

## 3. 「后台暂存、回前台才分析」的机制定位（核心结论）

### 3.1 直接成因：原生侧 `pageVisible` 门控（设计行为）

```ts
// harmony/entry/src/main/ets/pages/Index.ets:2258-2265
if (!pageVisible) {
  if (meta.source === 'system' || meta.source === 'pick') {
    this.enqueuePending(metaStr)          // 只暂存，不推给 Web
  } else {
    hilog.info(... 'hidden, drop low-value source' ...)
  }
  return                                  // ← 本拍到此为止
}
```

`pageVisible` 是**壳侧模块级布尔量**，初值 `true`（`Index.ets:302`）；唯一写入口是桥 `setPageVisible`：

```ts
// harmony/entry/src/main/ets/pages/Index.ets:3311-3335
pageVisible = raw !== '0'
if (this.shell.isNativeCollecting()) {
  if (pageVisible) void this.shell.hideCapsuleOnForeground()
  else void this.shell.showCapsuleOnBackground()
}
if (!pageVisible) void snapshotWebStorage('hide')
if (pageVisible && pendingCaptures.length > 0) {
  setTimeout(() => { this.shell.flushPendingCaptures() }, 600)   // ← 回前台唯一 flush 入口
}
```

而 `setPageVisible` 只由 Web 侧 `document.visibilitychange` 上报：

```ts
// app/src/lib/captureCollector.ts:561-565
const visible = document.visibilityState === 'visible'
void shellControl('setPageVisible', { visible: visible ? 1 : 0 }, 4000)
if (visible) void keepaliveTick(true)
```

**因此链条是：Web 页面不可见 ⇒ `document.visibilityState==='hidden'` ⇒ `setPageVisible(0)` ⇒ 原生把每一拍扣进 `pendingCaptures` ⇒ 回前台可见 ⇒ `setPageVisible(1)` ⇒ 600ms 后 flush。**

### 3.2 「胶囊前台锚」为什么没有改变这个行为

胶囊的设计目的写在注释里（`Index.ets:2420-2429`）：官方规则「进程中存在任何前台状态的 UIAbility/UIExtensionAbility **或可见窗口** ⇒ 进程为前台」，而 ArkWeb 的 JS 只在**进程退后台**时被冻结。所以 `TYPE_FLOAT` 胶囊可见时，进程保持前台，JS 不被系统冻结。

但它不能改变两件事：

1. **Web 主页面本身仍然不可见。** 胶囊是独立的 ArkTS 页面（`pages/FloatCapsule.ets`），不是 ArkWeb 内容；用户切到别的应用后，WebView 的 `document.visibilityState` 依然是 `hidden`。⇒ **仍上报 `setPageVisible(0)` ⇒ 门控仍把图扣在原生侧。**
2. **`pageVisible` 的语义是「Web 页可见」，不是「进程在前台」。** `pageVisible` 的写入口只有桥 `setPageVisible`（`Index.ets:3311-3335`）；代码里没有任何「胶囊可见 ⇒ 视为 pageVisible」的反向补偿逻辑。胶囊与 `pageVisible` 唯一的交叉点是 `startNativeCollector()` 里的 `startCapsule(!pageVisible)`（`Index.ets:2353`，只决定「启动采集时是先显示还是先隐藏胶囊」），不构成补偿。

即：**胶囊解决的是「JS 别被冻死」，没解决「图被门控扣在原生侧」。两者是不同层面的问题，当前实现只修了前一半。** 这就是「后台明明在截图、却直到回前台才开始分析」的直接解释。

### 3.3 三个候选机制的真实贡献（排序）

| 候选机制 | 是否存在 | 代码证据 | 真实贡献 |
|---|---|---|---|
| **`pageVisible` 门控入队** | ✅ 主因 | `Index.ets:2258-2265`、`3311-3335` | **决定性**：后台期间 Web 侧根本收不到图，Vision 调用次数为 0。 |
| **ArkWeb JS 冻结** | ✅ 次因 | 设计注释 `Index.ets:302`；`getKeepaliveStatus` 在不可见时直接返回 `'ok'`（`captureCollector.ts:143-148`，因为「不可见时 JS 冻结、收不到心跳属正常」） | 加剧：即使某拍被 `deliverCapture` 推过去，页面隐藏时 `runJavaScript` 也可能不执行/回调不回来；`deliverCapture` 已在 err 时回退入队（L2282-2293）。 |
| **`onForeground` 触发 flush** | ⚠️ 部分成立、易误判 | `EntryAbility.onForeground`（`EntryAbility.ets:94-99`）→ AppStorage `fishAppForeground` → 页面 `onAppForegroundMark`（`Index.ets:2863-2866`）→ `onSystemResume()`（`Index.ets:2683-2704`）只做「重注册长时任务 + 重启采集定时器」，**不调用 flushPendingCaptures** | 真正 flush 的是 **Web `visibilitychange` → `setPageVisible`** 这条（600ms 延迟，L3329-3333），不是 `onForeground`。两路信号经常同时到，容易让人误以为是 `onForeground` 在补传。 |
| **队列容量/过期** | ✅ 第三限制 | `PENDING_CAPTURE_MAX=30`（L312）、`PENDING_STALE_MS=30min`（L314）、溢出 `shift()`（L2297-2301） | 决定「暂存」能撑多久：30s 间隔最多 15 分钟、60s 最多 30 分钟、300s 可撑 2.5h（但超过 30 分钟的老图直接被丢弃）。 |

### 3.4 两个并行事实（用户观察的正确拆分）

- **事实 A：原生侧仍在截。** `screenshot.capture({displayId:0})` 取的是 display 合成结果，不要求 Fish Note 窗口在前台；`nativeCollectorTimer` 在原生侧运行，与 Web 页面可见性无关（只要进程还在、长时任务还在、系统没休眠）。证据：`Index.ets:2110-2163`、`2338-2404`。
- **事实 B：Web 侧停处理。** 后台期间 `deliverCapture` 被门控跳过，Web 侧 `__fishNativeCapturePush` 收不到调用 ⇒ `processAndStore` 不执行 ⇒ 无 Vision、无落库。证据：`Index.ets:2258-2265`、`captureCollector.ts:547-595`。
- **推论：** 后台「有截图但没有 AI 分析」= 截图确实进了原生 `pendingCaptures`（有上限），而 `sg-captures` 完全没增长。回前台后 flush 才批量产生 `sg-captures` 记录。**这正好解释了用户看到的「只暂存截图、回前台才 AI 分析」。**

### 3.5 未验证 / 不确定项（需要真机确认）

1. 胶囊可见时 WebView 的 `visibilityState` 究竟是 `hidden` 还是 `visible`（不同 ArkWeb 版本可能不同）。如果是 `visible`，门控不会生效，那就说明真机上的「暂存」另有原因（例如胶囊创建失败、`pageVisible` 未被正确上报），需要 hilog 对 `setPageVisible` 打点确认。
2. 进程被系统回收/挂起时 `nativeCollectorTimer` 的存活时长（长时任务 + 胶囊只是降低概率，不是保证）。
3. 熄屏/休眠下 `screenshot.capture` 的表现（1400003 属瞬时故障码，会按拍重试）。

---

## 4. AI 分析现状

### 4.1 Vision prompt 全文（原样引用，`app/src/ai/openaiProvider.ts:393-433`）

```
根据当前电脑屏幕截图，记录此刻正在进行的工作活动。
核心目标：1. 尽可能记录有日报价值的工作内容。2. 保留工作主题、任务名称、项目方向、需求内容、技术问题、交付物、进展、待办。3. 保护员工隐私：不记录私人聊天细节，不记录联系人身份，不记录账号、密钥、完整链接等敏感信息。4. 不要因为隐私保护而把所有内容都写成空泛描述。只需要脱敏"身份信息"和"敏感字段"，工作任务本身要尽量保留。
优先级：1. 隐私与敏感信息脱敏 2. 保留工作任务信息 3. 准确描述当前活动 4. 简洁输出
你应该记录什么：1. 当前正在做的具体工作任务。2. 当前正在阅读、编辑、核对、调试、整理、沟通的内容主题。3. 当前任务属于哪个工作方向，例如：产品设计、代码开发、运营分析、数据复盘、客户支持、项目管理、日报整理、资料研究等。4. 能用于日报的具体进展。5. 如果是在聊天工具里处理工作，要提取"工作事项"和"任务含义"，但不要复述聊天原文。
你不应该记录什么：1. 不要描述桌面壁纸、系统状态栏、时间、电量、天气、Dock、任务栏等无关信息。2. 不要输出联系人昵称、群名、备注名、头像文字、账号名。3. 不要逐字复述聊天消息。4. 不要输出私人聊天细节。5. 不要输出手机号、邮箱、身份证、银行卡、地址、验证码、密码、Token、API Key、Cookie。6. 不要输出客户个人身份、员工个人身份、具体薪酬绩效、敏感财务明细。
关于聊天和沟通界面的处理：如果截图中出现微信、飞书、钉钉、Slack、Telegram、邮件、私信、群聊、文件传输助手、评论区等沟通界面：允许输出：沟通的工作主题/任务方向/可识别的工作需求待办结论文件用途。禁止输出：联系人是谁/群名是什么/对方原话/聊天逐字内容/完整链接账号等。
示例：如果截图里聊天内容是："做一个 ios 的原生 app 原型" 可以输出："正在整理或沟通 iOS 原生 App 原型设计相关任务。" 如果截图里聊天内容是："做海龟策略回测" 可以输出："正在处理量化交易策略回测相关任务。" 如果截图里聊天内容是私人闲聊：只输出："当前包含私人沟通内容，具体内容已脱敏，不纳入日报。"
输出要求：内容要对日报有用；允许保留工作任务细节；不要泄露敏感字段；不要逐字复述；不要输出无关桌面环境；不要编造；隐私与工作冲突时优先保留脱敏后的工作事项。输出格式：只输出 1-2 句工作摘要（60 字以内），不要分段、不要列表、不要引导语、不要提及"截图""屏幕"字样。
```

user prompt（`openaiProvider.ts:435-442`）：

```ts
// 有活跃应用上下文时
`【当前活跃应用】${app}\n【当前窗口标题】${windowTitle}\n\n请重点分析上述活跃应用窗口中的工作内容，用中文描述当前正在进行的工作活动。`
// 无上下文时退化为
'请分析这张屏幕截图，用中文描述当前正在进行的工作活动。'
```

### 4.2 调用参数（`openaiProvider.ts:638-721`）

| 项 | 值 | 证据 |
|---|---|---|
| 端点 | `POST ${baseURL}/chat/completions` | L660-668 |
| 头 | `buildAIHeaders(baseURL, apiKey, 'capture')`（带稳定 `x-opencode-session`） | L662 |
| body | `{ model, messages, max_tokens: 2048, stream: false }` | L664-668 |
| temperature | **未传**（settings 里有该字段，Vision 链路不用） | L664-668 |
| 响应格式约束 | **未传** `response_format`，靠 prompt 里「只输出 1-2 句」 | L393-433 |
| 单次硬超时 | `VISION_TIMEOUT_MS = 45_000` | L353 |
| 输出上限 | `VISION_MAX_TOKENS = 2048` | L359 |
| 空正文兜底 | 先看 `finish_reason`，再看 `message.reasoning_content`，再看 `usage…reasoning_tokens`；推理型模型正文为空时采用 reasoning_content；`finish_reason==='length'` 抛明确错误 | L384-391、700-710 |
| 重试 | 最多 3 次，退避 1.5s / 5s，单图总预算 60s；只重试 408/425/429/5xx、网络错误、非 JSON、超时 | `captureCollector.ts:20-29,39-52,59-86` |
| 并发 | `enqueueAI()` 全局串行（与日报 AI 共用） | `app/src/lib/aiQueue.ts:1-18` |

### 4.3 单图预算核算

- 最坏：45s 超时 + 1.5s + 45s 超时 + 5s + 45s 超时 ≈ 141s，但受 `VISION_RETRY_BUDGET_MS=60s` 约束：**「快速失败跑满 3 次、慢性超时只再试一次」**（`captureCollector.ts:74-82`）。
- 典型：一次成功 2–6s。
- 每次尝试都重新进串行队列（退避期间让别的任务跑），所以一张图卡住不会阻塞队列里的其它图，但**总吞吐仍由单串行队列决定**。

### 4.4 摘要压缩链（3 次递进截断）

| 层 | 限制 | 位置 |
|---|---|---|
| Vision 输出 | 「只输出 1-2 句工作摘要（60 字以内）」 | `openaiProvider.ts:393-433` 末段 |
| 入库前清洗 | `compactVisionSummary(s, maxLen=90)`：去引导语/去 markdown/压空白，超长按分句回退 + `…` | `captureCollector.ts:418-431,486` |
| 日报段聚合 | 段标题 `maxLen=22`、段摘要 `maxLen=96`（段内取「去重后最长的 2 条」拼接） | `dailyCaptureReport.ts:110-115,122-163` |
| 日报 AI 输入 | >100 条时只取前 90 条 + `…（共 N 条，其余从略）` | `dailyCaptureReport.ts:191-197` |

### 4.5 日报：草稿（本地）与定稿（AI 只补一部分）

**草稿 `refreshDailyReport()`（`dailyCaptureReport.ts:315-344`）——零 AI：**

1. `useCaptureStore.query(range.start, range.end)` 取当天记录；
2. `buildLocalSegments()`：按 `startedAt` 排序，`gap > MERGE_GAP_MS(15min)` 切段；段内 category 取众数；摘要去重后取最长 2 条（各 22/96 字）；count = 段内条数；
3. 概要 `statsLines()`：记录条数 / 专注时长（`focusSecondsToday`）/ 活跃时段 + 分类分布表；
4. `## 活动时间线` + `\`\`\`timeline` JSON（前端渲染成时间轴）；
5. 标题 `${reportTitle}（草稿）`，页脚「*草稿 · 每 10 分钟自动刷新（更新于 HH:MM），HH:00 生成最终版*」；
6. 已存在同日 `final` 则直接跳过（不再降级覆盖）。

**定稿 `finalizeDailyReport()`（`dailyCaptureReport.ts:353-411`）：**

- `segments` **永远本地聚合**（不调 AI）；
- AI 仅通过 `aiSummarize()` 生成 `overview` + `highlights`（3-5 条 ≤40 字），失败/超时自动回落本地版本，页脚带不带「（AI 总结）」即由此区分；
- 标题 `${reportTitle}（最终版）`，页脚「*由鱼记自动生成 · 截稿 HH:00 · HH:MM*」；
- 落库后 `useCaptureStore.getState().clearOld(3, 2000)` 触发数据裁剪（L405/L410）。

**定稿触发：** `scheduleDailyReport()` 每 60s tick（`captureCollector.ts:812-851`），`now.getHours() >= getDeadlineHour()`（20/21/22/23，默认 22）且当日未定稿 → `onFinalize()` 一次。**应用没运行则不触发**，下次启动由 `reconcileAutoReports()` 补定稿。

**`reconcileAutoReports()`（`dailyCaptureReport.ts:289-308`）：** 启动时把所有 `dateRange.start < 今天`、`status === 'draft'` 的自动日报改成 `final`，标题「（草稿）」→「（最终版）」、页脚换「补定稿」，**不调 AI、不重算内容**。

### 4.6 一天的数据量与成本（估算）

| 指标 | 30s 间隔 | 60s 间隔（默认） | 300s 间隔 |
|---|---|---|---|
| 理论条数/8h | 960 | 480 | 96 |
| 理论条数/24h | 2880 | 1440 | 288 |
| Vision 调用次数 | = 条数（一图一次） | — | — |
| Vision 输入 token/次（估） | ≈ 2.2–2.7K（prompt ~1.0K + 图 ~1.1–1.6K） | 同 | 同 |
| Vision 输入 token/天（8h，估） | ≈ 2.1–2.6M | ≈ 1.1–1.3M | ≈ 0.21–0.26M |
| 记录 JSON 体积/天（不含缩略图，估） | ≈ 0.3–0.6MB | ≈ 0.17–0.3MB | ≈ 35–60KB |
| 缩略图（全局 12 张，512px JPEG q0.6，估） | 合计 ≈ 0.3–1.0MB | 同 | 同 |

> 说明：以上为按常量推算的**估算**，模型单价另算；token 数为量级估计，非实测。

---

## 5. 悬浮胶囊（前台锚）

### 5.1 窗口与页面

| 项 | 值 | 证据 |
|---|---|---|
| 窗口类型 | `WindowType.TYPE_FLOAT`（全局悬浮窗，层级高于所有应用主/子窗） | `window/FloatCapsule.ets:168-245` |
| 名称 | `fishnote-capsule` | 同上 |
| 尺寸 | `184vp × 48vp`，窗口 API 用 px（`vpToPx()` 读 `densityPixels`） | `FloatCapsule.ets:57-67,168-245` |
| 圆角 | `setWindowCornerRadius(24vp)`（页面 `borderRadius(24)` 同值，否则四角露窗口黑底） | `FloatCapsule.ets:168-245`；`pages/FloatCapsule.ets:68-73` |
| 位置 | 右下角（`display.getDefaultDisplaySync()` 宽高 − 宽 − margin），或记忆坐标 | `FloatCapsule.ets:168-245` |
| 页面结构 | 左「抓手」`≡`（onTouch 拖动）+ 右「状态区」（绿点 8×8 + 一句文案，onClick 拉回主窗） | `pages/FloatCapsule.ets:39-66` |
| 背景 | `#E61F2937`（约 90% 不透明深灰蓝） | `pages/FloatCapsule.ets:68-73` |
| 打开主窗 | `ctx.startAbility({bundleName, abilityName:'EntryAbility'})` | `pages/FloatCapsule.ets:76-95` |
| 拖动 | `startMoving()` **必须在 onTouch `TouchType.Down` 里调用**；Up/Cancel 时 `stopMoving()` + 记位置 | `FloatCapsule.ets:329-362`；页面 `:39-50` |
| 隐藏/还原 | 全局悬浮窗**没有** `hideWindow()`：隐藏用 `minimize()`，还原用 `showWindow()` | `FloatCapsule.ets:281-296` |
| 创建前置 | `canIUse('SystemCapability.Window.SessionManager')`，否则报「设备不支持（仅 PC/2in1）」；`SYSTEM_FLOAT_WINDOW` 为**受限权限**，需 AGC ACL | `FloatCapsule.ets:168-245`；`module.json5` |

### 5.2 生命周期与触发源（4 路信号并存）

| 触发 | 动作 | 证据 |
|---|---|---|
| `startNativeCollector()` | **预创建但隐藏**：`startCapsule(!pageVisible)`，成功则状态「记录中」 | `Index.ets:2353-2356` |
| `EntryAbility.onBackground` → AppStorage `fishAppBackground` → 页面 `@Watch` | `snapshotWebStorage('background')` + 原生在采集则 `showCapsuleOnBackground()` | `EntryAbility.ets:101-106`；`Index.ets:2851-2857` |
| Web `visibilitychange` → 桥 `setPageVisible` | hidden → `showCapsuleOnBackground()`；visible → `hideCapsuleOnForeground()` | `Index.ets:3311-3335`；`captureCollector.ts:561-565` |
| `EntryAbility.onForeground` → AppStorage `fishAppForeground` → 页面 `@Watch` | `hideCapsuleOnForeground()` + `onSystemResume()` | `EntryAbility.ets:94-99`；`Index.ets:2863-2866` |
| 停止采集 | `scheduleCapsuleTeardown()` 30s 宽限后销毁（避免自愈重启时胶囊闪烁） | `Index.ets:2406-2417`；`CAPSULE_TEARDOWN_GRACE_MS=30_000` L243 |
| 用户开关 | `setCapsuleEnabled` 桥：开且采集在跑 → 预建；关 → 直接销毁 | `Index.ets:3533-3553` |

### 5.3 状态文案的来源与刷新

- 文案经 `AppStorage` 键 `fishCapsuleStatus` 推到胶囊页（`@StorageProp`），由原生 `updateCapsuleStatus()` 写（`window/FloatCapsule.ets:153-160`）。
- 更新点全仓只有两处（`grep updateCapsuleStatus`）：采集启动成功 → `记录中`（`Index.ets:2356`）；每拍成功 → `记录中 · N`（N = 本次采集会话累计张数，采集重启归零，L2388-2390）；其余（失败/暂停/积压/补传）**无文案**，胶囊页默认文案为「自动记录中」。
- 状态区可用宽度约 110vp ≈ 9 个 12fp 汉字（文件头注释明确说明），所以只能用短串。
- 因此胶囊**不暴露**「待补传 N 条 / Vision 失败 / 保活降级 / 队列溢出」——这些只在设置页「后台采集诊断」折叠区（`CaptureSection.tsx:323-354`）。

### 5.4 与 ArkWeb 生命周期的耦合点

1. **胶囊可见 = 进程前台 = ArkWeb JS 不被系统冻结**（这正是它存在的理由，`Index.ets:2420-2426` 注释）。
2. 但**它不改变 `document.visibilityState`**（胶囊是独立 ArkTS 页面）⇒ Web 仍上报 `setPageVisible(0)` ⇒ 原生采集门控仍暂存（见 3.2）。
3. 所以当前实现里，胶囊只对以下两件事有效：① 让 ArkWeb 的 JS 定时器/看门狗在后台继续跑（`keepaliveTick`、快照推送）；② 给用户一个「我在记录」的可见凭证。**它救不了「后台不分析」。**

### 5.5 已知限制

- 仅 PC/2in1 支持（SessionManager 能力）；不支持设备上 `capsuleErr` 报错，保活降级。
- `SYSTEM_FLOAT_WINDOW` 属受限权限（AGC ACL），**上架场景不符**，只应存在于调试构建。
- 「从后台 `showWindow()` 是否一定成功」未在真机验证（AGENTS.md 明示）；失败降级方向是「常驻显示」。
- 胶囊初始预创建要求调用方在前台，后台才首次创建有失败风险（`Index.ets:2444-2458` 有兜底注释）。

---

## 6. 数据模型与存储

### 6.1 `CaptureRecord` 全字段（`app/src/store/useCaptureStore.ts:7-19`）

> 注意：`app/src/types/index.ts` **没有** `ScreenCapture` / `CaptureRecord` 类型；采集记录类型只定义在 store 里。行号引用多处的 `ScreenCapture` 在本仓库不存在。

| 字段 | 类型 | 说明 |
|---|---|---|
| `id` | string | `uid()` |
| `startedAt` | string(ISO) | **本条采集时刻**（原生 ts；点时刻，不是区间） |
| `endedAt` | string(ISO) | 当前恒等于 `startedAt` |
| `category` | `WorkCategory`（12 类） | `classify(summary)` 本地规则分类 |
| `summary` | string | Vision 摘要（≤90 字）或「⚠ 未分析画面 · 原因」 |
| `confidence` | number | Vision 成功 0.8；失败 0.3 |
| `source` | `'screenshot' \| 'manual'` | 自动/手动 |
| `screenshotDataUrl` | string? | **恒为 undefined**（原图从不落库，只留缩略图） |
| `screenshotThumb` | string? | 512px JPEG q0.6 base64，受全局 12 张配额 |
| `details` | string? | JSON：`{provider, model, app, windowTitle, captureSource, captureErr, visionFailed, visionErr, visionTries}` |
| `createdAt` | string(ISO) | 入库时刻（补传时会显著晚于 `startedAt`） |

### 6.2 `sg-captures` 存储结构

- zustand persist，`name: 'sg-captures'`、`version: 1`，storage = `createThrottledStorage()`（1000ms 节流写盘；`beforeunload/pagehide/visibilitychange(hidden)` flush；写失败 dispatch `fishnote:storage-quota`）——`app/src/lib/persistStorage.ts:1-45`。
- 信封形如 `{state:{records:[...]},version:1}`；与其它 `sg-*` 共用 localStorage 配额，也被壳侧自动快照/云备份整包带走（体积大头是缩略图）。
- 读取方：日报（`dailyCaptureReport`）、统计卡 `CaptureTimelineCard`（只取最近 12 条）、报告生成 `GenerateModal`（只注入统计，不注入画面内容）、设置页/预览弹窗。

### 6.3 缩略图策略与配额

- `THUMB_MAX_EDGE=512`、quality 0.6（`captureCollector.ts:400-403`），仅 `sg-capture-thumb-enabled` 开启时生成（默认开）。
- 全局配额**12 张**（自动 8 + 手动 4）；超限按类型踢最旧（`autoThumbs[0]` → `manualThumbs[0]` → `withThumb[0]`），被踢者 `screenshotThumb=undefined`（`useCaptureStore.ts:44-62`）。
- 设置页可「查看缩略图」（最多 12 张）与「清空缩略图」。

### 6.4 上限与清理矩阵（三层）

| 层 | 规则 | 位置 |
|---|---|---|
| 补传队列（原生内存） | 30 条上限；>30 丢最早；flush 时 >30min 的丢弃 | `Index.ets:312,314,2297-2301,2325` |
| 记录条数 | `clearOld(7天, 2000条)`：保留 `startedAt >= now-7d` 的前 2000 条 | `useCaptureStore.ts:84-91`；设置页「清理旧记录」调用 |
| 定稿后裁剪 | 每次日报定稿后 `clearOld(3天, 2000条)` | `dailyCaptureReport.ts:405,410` |
| 缩略图 | 全局 12 张（见上） | `useCaptureStore.ts:44-62` |

> 结果：**默认配置下最多保留 2–3 天可回看的记录**（定稿裁剪），且画面证据只有 12 张缩略图；7 天规则只在「没有日报定稿」的情况下兜底。

### 6.5 「专注时长」的口径错位（容易被误读成自动记录时长）

- 记录条数：`CaptureSection.tsx` 显示「共 N 条 · 今日 N 条」；「今日」用 `new Date().toISOString().slice(0,10)`（UTC，见 D9）。
- 日报概要里的「专注时长」**不是**来自 `CaptureRecord`，而是 `focusSecondsToday()`（`dailyCaptureReport.ts:55-65`）累加 `useFocusStore.sessions[].durationSec`。
- 这些 session 由 `lib/focusTracker.ts` 产生：只在**鱼记页面自己前台**时计时；`visibilitychange → hidden` 时切片，回前台时 `currentStart = new Date()` **不计后台时长**（`focusTracker.ts:70-77`）。`CaptureRecord.endedAt === startedAt`（点时刻），所以 capture 记录本身也不携带任何时长（`captureCollector.ts:456-458`）。
- 结论：自动记录测的是「整屏在干什么」，日报里的「专注时长」测的是「鱼记在前台用了多久」——在「用户一直在别的应用工作」的核心场景下，专注时长会明显偏小（甚至接近 0），却与记录条数并列展示（`statsLines`，`dailyCaptureReport.ts:267-273`），容易误导。

---

## 7. 设置页 UI 现状（`CaptureSection.tsx`）

| 区块 | 暴露内容 | 行号 |
|---|---|---|
| 开关 | 自动记录总开关 | 145-180 |
| 间隔 | 30 / 60 / 300 秒 | 145-180 |
| 截稿 | 20 / 21 / 22 / 23 点 | 145-180 |
| 权限 | denied/prompt 提示、「前往系统设置」「请求授权」 | 183-203 |
| 胶囊 | 开关 + 「立即验证」（当场 showCapsule 验权限/尺寸） | 206-232 |
| 保活 | 四态：web / ok / degraded / dead（含按钮「重启采集」） | 235-274 |
| 日报说明 | 两句话说明自动记录与定稿 | 277-279 |
| Vision 告警 | 「最近一次视觉分析失败…」+ 错误原文（取最近一条 `details.visionFailed`） | 282-287 |
| 缩略图 | 开关 + `缩略图 N/12` + 查看（打开预览弹窗） | 290-302 |
| 手动 | 「手动记录一次」「框选截屏」（`screenshot.pick` 只在此处，绝不进自动链路） | 305-320 |
| 清理 | 清理旧记录（7 天/200 条）、清空全部、共 N 条 · 今日 N 条 | 305-320 |
| 诊断（折叠） | 原生定时、长时任务类型、待补传 queueLen、自动恢复次数、胶囊状态/矩形、最近取消原因、最近截屏错误 | 323-354（`DiagPanel`） |

> 诊断区是**唯一**能看到「待补传 N 条」的地方（`queueLen`）；主界面与胶囊都不显示。

---

## 8. 缺陷清单（12 条）

> 每条 = 现象 + 证据（file:line）+ 影响。按用户痛感排序。

### D1【实时性·结构性】后台只暂存、回前台才做 AI 分析，且设计不自知
- **现象**：`pageVisible===false` 时整屏截图只入队、不推给 Web，`processAndStore`/Vision 完全不执行；回前台 600ms 后批量补推。胶囊能保 JS 不被冻结，却保不住这条门控（`document.visibilityState` 仍是 hidden）。
- **证据**：`harmony/.../pages/Index.ets:2258-2265`（门控）、`:3311-3335`（回前台 flush）、`app/src/lib/captureCollector.ts:561-565`（visibilitychange 上报）、`:143-148`（不可见时 keepalive 恒 ok）。
- **影响**：用户以为「AI 在后台持续分析」，实际后台零分析；回前台后才出现一批延迟记录。长会议/演示场景最明显。

### D2【数据丢失】补传队列 30 条 + 30 分钟过期，溢出静默丢图
- **现象**：`PENDING_CAPTURE_MAX=30`，超出 `shift()` 丢最早，只写 hilog 不通知 UI；flush 时超过 30 分钟的老图直接丢弃。
- **证据**：`Index.ets:312,314,2297-2301,2325-2333`。
- **影响**：30s 间隔仅能覆盖 15 分钟、60s 覆盖 30 分钟的后台时间；再长就不可逆丢画面（原图本来就没落库）。

### D3【延迟·成本】回前台补分析是一次串行风暴，且期间新图继续进队
- **现象**：一次 flush 最多 30 条 × 每 150ms 推送；每条都要 Vision（全局串行 + 单图最坏 45s×最多 3 次/60s 预算）。30 条最坏要跑数十分钟；期间回前台后的新截图仍在继续入队。
- **证据**：`Index.ets:2308-2336`（flush）、`app/src/lib/aiQueue.ts:1-18`（全局串行）、`captureCollector.ts:20-29,59-86`、`openaiProvider.ts:353`。
- **影响**：回前台后「AI 分析明显滞后」，积压进一步加重；用户若又切走，下一轮继续积压。

### D4【AI 质量·上下文】prompt 里的「当前活跃应用」几乎总是鱼记自身路由；每图独立、无前后帧
- **现象**：`processAndStore` 用 `focusKnown = !!focus.key || !!focus.label` 决定是否传 `app/windowTitle`（`captureCollector.ts:463-471`）。而 `focusTracker` 的 `focus.key` 由 `App.tsx` 的 `FocusTrackerGuard` 在路由变化时写成**鱼记自己的页面键**（`home`/`notes`/`settings`…，label 为「工作台/便签/设置」），挂载时即被设置（`App.tsx:43-61`，`setFocusKey` 在 `:59`）。因此 `focusKnown` 几乎恒为 true ⇒ 即使截图里是 VS Code / 微信，prompt 也会声称【当前活跃应用】=「notes（便签）」。代码注释声称「宁可不说也不能说错」，但实现仍会把鱼记自身上下文写给模型。
- **证据**：`captureCollector.ts:459-471,483`；`app/src/App.tsx:43-61`；`app/src/lib/focusTracker.ts:16-18,21-33`；`openaiProvider.ts:435-442`。
- **影响**：模型被错误上下文锚定（把画面内容硬套到「便签/设置」），摘要质量下降且难以排查；同时每张图独立分析、没有前后帧，「同一任务持续 20 分钟」无法体现，日报时间线易碎片化。

### D5【AI 质量·截断】60 字 → 90 字 → 22/96 字的三级压缩，日报 AI 只看到前 90 条
- **现象**：Vision 要求 60 字内，入库再裁到 90 字，日报段标题 22 字/摘要 96 字；单日 >100 条时只把前 90 条交给 AI。
- **证据**：`openaiProvider.ts:393-433`（末段）、`captureCollector.ts:418-431`、`dailyCaptureReport.ts:110-115,191-197`。
- **影响**：细节在每一层被丢弃；日报「概述」与「卡片摘要」信息量趋同，缺进展/交付物等具体内容。

### D6【成本·参数】Vision 不传 temperature / response_format；串行队列与日报共用
- **现象**：body 只有 `model/messages/max_tokens/stream`；`settings.temperature` 不生效；无 JSON 约束（靠 prompt 保证 1-2 句）。
- **证据**：`openaiProvider.ts:664-668`、`app/src/lib/aiQueue.ts:1-18`、`dailyCaptureReport.ts:231-252`。
- **影响**：输出风格不稳定；推理型模型偶发「200 但正文空」（已有 2048 上限 + reasoning 兜底，但仍会消耗 token）；串行下日报 AI 会排在所有截图之后。

### D7【数据衰减·成本】原图不落库，Vision 终态失败即画面信息永久丢失
- **现象**：`screenshotDataUrl: undefined` 恒成立；失败只留「⚠ 未分析画面 · 原因」；重试 3 次/60s 后放弃，无事后重放/换模型重析能力。
- **证据**：`captureCollector.ts:20-29,488-500,515-527`；`useCaptureStore.ts:7-19`。
- **影响**：网络抖动/网关 5xx 期间的那段工作内容不可恢复；兜底摘要还会进入日报（被当作真实记录）。

### D8【存储·衰减】三层淘汰叠加，可回看窗口实际只有 2–3 天且画面证据仅 12 张
- **现象**：定稿后 `clearOld(3天,2000条)`；缩略图全局 12 张；与全部业务数据共用 localStorage 配额。
- **证据**：`dailyCaptureReport.ts:405,410`、`useCaptureStore.ts:44-62,84-91`、`persistStorage.ts:37-46`。
- **影响**：三天前的自动记录不可回看；用户想核对「上周做了什么」时数据已消失；配额写失败只 dispatch 事件，无醒目提示。

### D9【数据归属·时区】`startedAt` 是 UTC ISO，日报却按本地日期键取数 → 早 8 点前的记录归到前一天
- **现象**：`todayRange()` 用 `format(new Date(),'yyyy-MM-dd')`（本地日期），但 `query()` 用 `startedAt.slice(0,10)`（UTC 日期）比较。UTC+8 下，本地 00:00–07:59 的记录 UTC 日期是前一天，被排除在当天日报之外；反之本地次日 00:00–07:59 的记录会落入前一天。**日报实际窗口 = 当天 08:00 → 次日 07:59。**
- **证据**：`captureCollector.ts:456`（`new Date(ts).toISOString()`）、`dailyCaptureReport.ts:44-47`（todayRange 本地）、`:55-65`（focusSecondsToday UTC 切片）、`useCaptureStore.ts:72-83`（query UTC 切片）、`CaptureSection.tsx:62-66`（「今日」用 `toISOString()`）。
- **影响**：早班/跨夜工作记录归错日期，日报缺上午记录、多出前一天深夜记录；统计口径不一致（AGENTS.md 也明确要求日期键用 `lib/date.ts` 的 `dateKey()`，这里是历史遗留偏差）。
- **关联口径问题**：日报「专注时长」并非来自采集记录，而是 `focusTracker` 的会话累计（只统计鱼记自身前台时长，后台不计），与整屏自动记录语义不同，详见 6.5。

### D10【UI】胶囊只显示「记录中 · N」，不显示积压/失败/暂停；设置页 Keepalive 在页面不可见时恒为 ok
- **现象**：胶囊文案只有两态（记录中 / 记录中·N），N 是本次会话采集计数，采集重启归零；`queueLen` 只在折叠诊断区；`getKeepaliveStatus()` 在 `visibilityState!=='visible'` 时直接返回 `'ok'`。
- **证据**：`Index.ets:2356,2388-2390`、`captureCollector.ts:141-150`、`CaptureSection.tsx:235-274,323-354`。
- **影响**：用户无法区分「在记录」和「在暂存」——这正是本次观察只凭直觉发现的原因；「后台保活运行中」也可能与真实状态不符。

### D11【可维护性】生命周期信号 4 路并存 + 3 条桥通道并存，行为难以推理
- **现象**：前后台信号同时来自 ① `EntryAbility.onBackground/onForeground` → AppStorage `@Watch`、② Web `visibilitychange` → 桥 `setPageVisible`、③ `pageVisible` 初值 true、④ 长时任务 suspend/active 监听；桥有 ① URL scheme（`fishnote://` + 回调）、② `javaScriptProxy` 旧壳通道、③ 原生 `runJavaScript` 直推。
- **证据**：`EntryAbility.ets:94-106`、`Index.ets:302,249-289,2851-2866,3311-3335`、`captureCollector.ts:547-595,638-666`、`screenCapture.ts:40-106`。
- **影响**：加一个信号容易与既有信号打架（例如「胶囊可见 ⇒ 是否 pageVisible」没有统一定义）；问题定位必须同时看 4 个入口；改动破坏旧壳兼容的路径多。

### D12【图像质量/性能】原生 JPEG q80 + Web canvas 再编码 q0.8 的双重有损，且每拍必做两次 canvas
- **现象**：`packCaptureDataUrl` 先缩到 1568 + JPEG q80；`toVisionImage()` 再用 canvas 缩到 1568 + JPEG q0.8（**即使 scale===1 也重编码**）；同一拍还要生成 512 缩略图。小字号代码/UI 文本在两次有损 + 缩放下易糊。
- **证据**：`harmony/.../capture/ImagePack.ets:16-18,28-49`、`captureCollector.ts:370-412`。
- **影响**：Vision 识别小字能力下降（直接拉低摘要质量）；每拍一次 Image 解码 + 两次 canvas 绘制的 CPU/内存开销在后台常驻。

---

## 9. 附录

### A. 关键常量表

| 常量 | 值 | 位置 |
|---|---|---|
| 采集间隔 | 30 / 60（默认）/ 300 s | `captureCollector.ts:264-280`、`sg-capture-interval` |
| 原生压缩 | 最长边 1568 / JPEG q80 | `ImagePack.ets:16-18` |
| Web 缩略图 | 512 / q0.6 | `captureCollector.ts:269,400-403` |
| Web Vision 图 | 1568 / q0.8 | `captureCollector.ts:271,410-412` |
| Vision 重试 | 3 次 / 退避 [1500,5000]ms / 总预算 60s | `captureCollector.ts:20-29` |
| Vision 超时 / 输出上限 | 45s / 2048 tokens | `openaiProvider.ts:353,359` |
| 心跳超时 / 自愈上限 | 90s / 3 轮 | `captureCollector.ts:123,125` |
| 补传队列 | 30 条 / 30min 过期 / 150ms 间隔 / 回前台 600ms 后 flush | `Index.ets:312,314,316,3329-3333` |
| 休眠判定 | tick 迟到 > 2.5 周期 / 看门狗 >150s | `Index.ets:217,2638-2676` |
| 长时任务续签 | dataTransfer 8min / taskKeeping 30min | `Index.ets:217-219` |
| 日报草稿刷新 | 每 10min；截稿小时 20/21/22/23（默认 22） | `captureCollector.ts:785-786,812-851` |
| 日报聚合 | 15min 分段；段标题 22 字；段摘要 96 字；日报 AI 超时 25s | `dailyCaptureReport.ts:26,28,110-115` |
| 数据裁剪 | 7 天/2000 条（手动清理）/ 定稿后 3 天/2000 条 | `useCaptureStore.ts:84-91`、`dailyCaptureReport.ts:405,410` |
| 缩略图配额 | 12（自动 8 + 手动 4） | `useCaptureStore.ts:44-62` |

### B. 证据索引（按主题）

| 主题 | 主要文件:行段 |
|---|---|
| 原生采集循环 | `harmony/.../Index.ets:2338-2404` |
| 截屏与降级 | `Index.ets:2110-2163,2166-2203,2727-2757` |
| 图像打包 | `capture/ImagePack.ets:16-18,28-49` |
| 推送/门控/补传 | `Index.ets:2244-2336,3311-3335` |
| Web 采集与 Vision | `app/src/lib/captureCollector.ts:433-595,638-782` |
| Vision API | `app/src/ai/openaiProvider.ts:353-442,638-721` |
| AI 串行队列 | `app/src/lib/aiQueue.ts:1-18` |
| 日报草稿/定稿/补定稿 | `app/src/lib/dailyCaptureReport.ts:289-411` |
| 存储与配额 | `app/src/store/useCaptureStore.ts:7-91` |
| 胶囊窗口/页面 | `harmony/.../window/FloatCapsule.ets:153-362`、`pages/FloatCapsule.ets:26-95` |
| 前后台信号 | `entryability/EntryAbility.ets:94-106`、`Index.ets:2851-2866,3311-3335` |
| 设置页 | `app/src/pages/settings/CaptureSection.tsx:142-354` |

### C. 审计限制

- **基线是未提交的工作区**：自动记录这批实现相对 HEAD 有大量未提交改动（见开头基线说明），若后续提交/改动代码，行号会漂移，需按函数名重新定位。
- 未运行应用、未连真机，所有「时序/可见性」结论来自静态代码；3.5 列的不确定项需 hilog/hdc 实测确认。
- ArkTS 侧无法在当前 VM 编译验证（AGENTS.md 已声明）；行号以当前工作区文件为准。
- 数据量/成本为按常量的估算，非实测；token 估算未考虑图片 detail 参数与供应商计费差异。
