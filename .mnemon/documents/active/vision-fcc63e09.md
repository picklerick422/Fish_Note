---
id: "fcc63e09-519a-4410-9174-4c21c02c2b3a"
title: "自动记录功能全链路故障审计（自拍采集 / 保活类型错配 / Vision 静默降级）"
description: "鱼记「自动记录」为何全面失效的根因审计：采集只能拍到鱼记自身、长时任务类型与实际业务不符、Vision 失败被固定模板静默吞掉；含逐条 file:line 证据与分阶段修复路线"
status: "active"
created_at: "2026-09-12T02:16:03.718Z"
updated_at: "2026-09-12T02:16:03.718Z"
content_hash: "b1cf1851ca3f29d141b2a2b44091ce5095284a37af7536c7a667361e698d3647"
source_paths:
  - "app/src/lib/captureCollector.ts"
  - "app/src/lib/screenCapture.ts"
  - "app/src/lib/focusTracker.ts"
  - "app/src/ai/openaiProvider.ts"
  - "app/src/ai/index.ts"
  - "app/src/lib/aiQueue.ts"
  - "app/src/pages/settings/AISection.tsx"
  - "app/src/pages/settings/CaptureSection.tsx"
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "harmony/entry/src/main/module.json5"
  - "AGENTS.md"
session_ids:
  - "8309efcd-488f-4eab-848d-ef690fe97290"
memory_body_ids:
  []
---

# 自动记录功能全链路故障审计

**状态**：审计完成，未改动功能代码（等待用户就「产品的可见范围」定调后再动手）。
**审计基线**：git `main` @ `88bc5f1`；此时 `app/src/lib/captureCollector.ts`、`app/src/lib/screenCapture.ts`、`harmony/entry/src/main/ets/pages/Index.ets` 均带未提交改动。

## 0. 触发线索：用户报告的症状本身就是案发现场

用户报告记录内容恒为：

> 正在 `settings#capture` 中处理「鱼记 FishNote」相关任务（Vision 暂不可用，本地生成）

拆解后可以反推出两件同时发生的事：

- `settings#capture` 是**鱼记自己的路由 hash**，不是用户当时在用的应用；
- `鱼记 FishNote` 是**鱼记自己的 `document.title`**（`app/index.html`）。

也就是说：送进 Vision 的「当前活跃应用 / 当前窗口标题」从来就是鱼记自身，且 Vision 请求确实抛错了（否则会走 mock 模板，不会出现「Vision 暂不可用」后缀）。

## 1. 根因 A：采集链路结构性地只能拍到鱼记自己

链路（`Index.ets#captureScreenWithMeta`）：`screenshot.capture` → `screenshot.pick` → `window.snapshot/componentSnapshot` → placeholder。

- `screenshot.capture` 在鱼记窗口被其他应用完全遮盖时返回 `1400003`（项目内经验值，非官方文档语义）。**用户最需要被记录的时刻，恰是唯一拍不到的时刻。**
- 第二级回退 `screenshot.pick` 在非 2in1 设备直接返回 `801`；在 2in1 上它是**需要用户框选的交互式接口**，后台定时器里不可能成功，属无效回退（`Index.ets:1186-1190`）。
- 于是只剩 `window.snapshot`，它拍的就是鱼记自己的窗口。
- 且 `pageVisible=false` 时壳侧会主动丢弃 `component` 来源（`Index.ets#pushNativeCapture`），所以后台期间近似零记录。

**结论：在当前 API 组合下，「后台定时截屏记录用户在其他应用里的工作」不可达。** 这不是 bug，是产品前提问题，必须先定调再修。

### 1.1 附带：焦点状态会永久丢失，使污染固定化

- `app/src/lib/focusTracker.ts:59-83` 把 `flush()` 挂在 `pagehide`/`beforeunload`，flush 会把 `currentKey`/`currentLabel` 置空。
- `setFocusKey` 只在**路由变化**时调用（`app/src/App.tsx:44-58`），所以触发过 pagehide 后若不换页，焦点永久为 null。
- 采集侧因此回落到 `app = deriveRoute()`、`title = document.title`（`captureCollector.ts:260-261`）。
- `deriveRoute()` 只按 `/` 切分（`captureCollector.ts:14-21`），`#/settings#capture` 原样变成 `settings#capture` —— 与用户报告的文案逐字吻合。

**即使焦点没丢，`app` 也只是鱼记自己的路由**，Vision 提示词却写着「请重点分析上述活跃应用窗口」（`openaiProvider.ts:402-409`），等于主动把模型引向描述鱼记界面。

## 2. 根因 B：Vision 失败被静默吞掉

| 级别 | 缺陷 | 证据 |
| --- | --- | --- |
| P0 | 全屏 PNG 原图直送，发送前无缩放/转码 | `Index.ets:786-789`（`format:'image/png'`, `quality:100`）+ `openaiProvider.ts:618`。2in1 全屏 base64 常 3–8MB，供应商直接 400/413。缩略图压缩逻辑只用于入库（`captureCollector.ts:196-226`），发送前未用。 |
| P0 | 单个 `model` 字段，无视觉能力探测 | AI 设置只有一个 model；「测试连接」只发纯文本 ping（`AISection.tsx:44-71`）。选到纯文本模型（deepseek-chat 等）仍显示「连接成功」，但 Vision 必挂。 |
| P0 | 无超时、无 AbortSignal，且与日报共用一把全局串行锁 | `openaiProvider.ts:619-626` 的 fetch 不带 signal；`aiQueue.ts:10-16` 是全局串行链。一个卡死的 Vision 请求会堵死包含日报总结在内的全部 AI。 |
| P1 | 失败原因不进 `details`，`confidence` 恒为 0.8 | `captureCollector.ts:274`（仅 console.warn）、`:283`、`:303`。UI 只能显示「全部异常」，无法定位原因。 |
| P1 | 兜底摘要恒定 + 120 秒去重 | `captureCollector.ts:285-288`。Vision 一挂摘要句句相同，30/60 秒间隔下每隔一条被静默丢弃。 |
| P2 | 分类器对模板文案无命中 | `deriveRoute`/固定模板文本命中不了 `classifier.ts` 任何关键词 → 全部落 `其他`。 |
| P2 | `mockEnabled` 不参与 Provider 选择 | `ai/index.ts:12-16` 只看 `provider==='openai' && apiKey`；`mockEnabled` 仅用于 `selectAIReady`（`useSettingsStore.ts:84-85`），易造成排查误判。 |

**为什么必然是 openaiProvider 抛错**：`getAIProvider()` 在无 key 时返回 `mockEngine`，而 mock 的 `analyzeScreenshot` 不抛错（`mockEngine.ts:749`）。所以设备上确实配了 openai 且请求真失败。最可能三种：模型不支持图像、图片过大被拒、baseURL/Key 问题。

## 3. 根因 C：后台保活选错了长时任务类型

| 级别 | 缺陷 | 证据 |
| --- | --- | --- |
| P0 | 长时任务类型与实际业务不符 | `Index.ets:1081` 申请 `BackgroundMode.DATA_TRANSFER`，`module.json5` 声明 `backgroundModes:["dataTransfer"]`，实际业务是定时截屏。官方《长时任务》约束：**业务类型与申请不一致时系统会挂起或终止应用**；且 DATA_TRANSFER 有「首次进度更新超过 10 分钟即取消」规则（当前从不更新进度）。2in1/PC 上「计算任务」语义对应 `TASK_KEEPING`（无需 ACL）。 |
| P0 | 没有「任务被取消」的真实信号源 | 全仓无 `backgroundTaskManager.on('continuousTaskCancel')`（API 15+）。ArkTS 侧 60s 看门狗只读进程内布尔 `continuousRunning`（`Index.ets:1148-1160`），而系统取消长时任务时进程是挂起而非被杀，该标志永不变 false，看门狗自身也跑不动。→ 设置页绿色「后台保活运行中」永远为真。 |
| P1 | `degradedStreak` 被 restart 清零，`dead` 分支不可达 | `captureCollector.ts:507-511` 自增后调用 `restartCollector()`，而 `restartCollector → stopCollector()` 在 `:478` 立刻 `degradedStreak = 0`。结果永远 ≤1，表现为每 15 秒一次的「停采集 → 重注册长时任务」抖动，而不是红色告警。 |
| P1 | 心跳在后台必然过期 → 每次回前台都重启一遍 | 心跳由 ArkTS 每 30s 经 `runJavaScript` 推送（`Index.ets:1044-1050`），页面隐藏时 ArkWeb JS 被冻结推送失败；回前台 `visibilitychange → keepaliveTick(true)` 见 age > 90s 即判 degraded 并 `restartCollector()`（`captureCollector.ts:499`）。 |
| P1 | Web 看门狗后台冻结，判活只靠 Web 侧时间差 | `captureCollector.ts:63`、`:486`、`:499` 处处以 `visibilityState` 早退；后台发生的一切 Web 侧毫不知情。 |
| P1 | 积压队列存全屏 PNG，上限 30 条 | `Index.ets:98-100`。单条 3–8MB base64，峰值上百 MB 常驻 ArkTS 堆，有 OOM 风险；回前台后还要串行跑 30 次 Vision。队列里应只存缩略图。 |
| P1 | 降级判定可能与原生双跑 | `startCollector()` 对 `startNativeCollector` 用 8s 超时，超时即 `fallbackWeb()`，但壳侧可能只是回包慢——此时原生定时与 Web 定时**同时**推截图，`isRunning` 只保护 Web 侧，导致重复记录 + Vision 双倍消耗。 |

## 4. 附带问题

- `CaptureSection.tsx:230` 文案仍写「若在截稿前退出应用，会立即以当前数据定稿」，但实现已在 2026-08-28 改为 beforeunload 只刷新草稿、不定稿（见文档 `f5b42525-3405-495f-bfaa-b369818897b8`）。文案过期会误导用户。
- 保活说明文案「切到后台/锁屏期间，原生定时采集持续运行」与根因 C 冲突。
- `nativeCollectorInterval` 在 stop 时不清零，诊断面板可能显示过期间隔。
- `sg-captures` 常驻最多 12 张缩略图 base64；配额写满时 `persistStorage.ts:20-27` 只派发事件、静默丢记录。

## 5. 修复路线（分阶段）

**P0 —— 不修这些，功能没有意义**

1. **先定调「能拍到什么」**，三选一：
   - (a) 只记录鱼记自身使用轨迹：去掉 Vision，改用路由 + 焦点事件，成本最低、100% 准确；
   - (b) 只在鱼记可见/分屏时采集，并在 UI 如实告知用户需保持鱼记在屏幕上；
   - (c) 换 `avScreenCapture` 录屏路线（需 `CUSTOM_SCREEN_RECORDING` 受限权限或系统授权弹窗，需评估申请成本）。
2. **净化 Vision 输入**：删除 `app`/`windowTitle` 或换成真实前台应用（拿不到就完全不传）；发送前缩到长边 ≤1568px、JPEG q80（预计 200–400KB）。
3. **补视觉能力探测**：AI 设置增加独立的「视觉模型」字段，并用真实图片探针测试；`isAIReady` 增加 vision 支持判断。
4. **保活类型纠正**：`dataTransfer` → `taskKeeping`（2in1）；注册 `continuousTaskCancel` 把真实状态回传 Web。
5. **超时与隔离**：`analyzeScreenshot` 增加 AbortSignal + 30s 超时；Vision 与日报不共用同一把全局锁（或给队列加超时踢出）。
6. **失败可诊断**：catch 中把 `visionErr` 写入 `details` 并在设置页/预览弹窗展示；兜底记录 `confidence` 降到 0.3 并打标记。

**P1**

7. 修 `degradedStreak` 清零（让 `dead` 可达，并加退避，禁止 15s 抖动）。
8. 心跳语义修正：后台期间不做心跳判定；回前台用壳侧 `getKeepaliveState` 而非 Web 侧时间差判活。
9. 积压队列改存缩略图并给 flush 加并发上限。
10. 去重逻辑改为按 `app + summary + 时间桶`；兜底模板不参与去重（或干脆不写兜底记录，改标记为「待分析」）。
11. 文案与实现对齐（截稿定稿说明、后台采集说明）。

**P2**

12. `deriveRoute()` 去掉 `#` 后缀；`getAIProvider()` 尊重 `mockEnabled` 并给出明确提示。
13. 失败的 Vision 记录标记为「待分析」，网络恢复后补跑。

## 6. 未决问题（阻塞 P0 开工）

1. 目标设备是 **2in1 还是平板**？决定 `TASK_KEEPING` 是否可用。
2. AI 设置里具体的 **baseURL / model** 是什么？决定 Vision 是否死在「模型不支持图像」上。
3. 产品路线选 **a / b / c**？

## 7. 现场取证方法（5 分钟）

- 设置 → 自动记录 → 缩略图「查看」→ 点任意记录：底部显示 `来源 xxx · provider/model`。`来源 = component` 即说明系统截屏未成功、拍到的是鱼记自己。
- `hdc shell hilog | grep -i fishnote` 查看 ArkTS 侧 `captureViaSystem failed code=`：`201`（权限 token 未刷新，需杀进程重启）/ `801`（设备不支持）/ `1400003`（显示服务异常）。

## 8. 已沉淀的仓库级约束

本次审计中两条平台级硬约束与一条本地坑已写入 `AGENTS.md` 的 Pitfalls 段（自动记录平台约束、长时任务类型一致性、`focusTracker.flush()` 导致焦点永久丢失），后续 agent 改动该链路前必读。

## 关联文档

- `f5b42525-3405-495f-bfaa-b369818897b8` — 自动记录日报两段式机制与时间线渲染修复（本文档第 4 节的文案不一致问题指向该文档的实现变更）
- `98fd8d83-9580-4da8-8149-70e5aaccb3e2` — Harmony 截屏 URL scheme 桥架构（round4），本文档的采集链路证据建立在其之上
