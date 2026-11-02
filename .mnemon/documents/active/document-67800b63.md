---
id: "67800b63-126f-407b-ae6b-ccb93403ddc1"
title: "后台采集路线改向：截屏 + 置顶悬浮窗「前台锚」，与受限权限的调试可用性"
description: "鱼记为何放弃录屏取流、改回 screenshot.capture 并以全局悬浮窗把进程钉在前台；四条采屏通道的官方证据对比、受限权限调试与上架的区别、已落地的胶囊实现与待真机验证项"
status: "active"
created_at: "2026-09-13T04:08:31.336Z"
updated_at: "2026-09-13T04:08:31.336Z"
content_hash: "b7c21bd9ce1b69b289bdef9318b5ef1318077c286e0a2f84e94485cc5400edc1"
source_paths:
  - "harmony/entry/src/main/ets/window/FloatCapsule.ets"
  - "harmony/entry/src/main/ets/pages/FloatCapsule.ets"
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "harmony/entry/src/main/module.json5"
  - "harmony/entry/src/main/resources/base/profile/main_pages.json"
  - "app/src/lib/captureCollector.ts"
  - "app/src/pages/settings/CaptureSection.tsx"
  - "AGENTS.md"
session_ids:
  - "1176e1c6-2fd5-4b1a-b2be-4976bbb09776"
memory_body_ids:
  []
---

# 后台采集路线改向：截屏 + 置顶悬浮窗「前台锚」

承接并**修正** [[documents/active/ndk-native-a476bbc9.md]]（id `a476bbc9-f610-42ee-9c91-05455381ba06`）：
该文的核心前提是「放弃 `screenshot.capture`，转向 AVScreenCapture 取原始码流是唯一路径」。
本轮用户明确要求回到截屏路线，且提出用「置顶小胶囊」把应用钉在前台 —— 采集手段与保活手段因此双双改向。

关联文档：
- `fcc63e09-519a-4410-9174-4c21c02c2b3a` — 全链路故障审计
- `b175707f-1d97-4d16-982e-7a81aeb0bd4c` — 路线可行性判定
- `3def63cd-09b5-4cb6-b7a9-151f93f3b65d` — 保活链路与 Vision 修复

---

## 0. 用户输入（本轮的决策）

- 观察与要求：怀疑录屏「锁 60 帧」，要求回到截屏方式；并提出「应用保持前台的话可以做一个常驻前台顶层的小胶囊」。
- 在给出 A/B/C/D 四个选项后，用户选择 **D：先去申请受限权限**，并指出「受限权限在我们未上架的时候也是可以使用的吧，我们自己开发者 debug」。**该判断经官方文档核实成立**（见 §3）。
- 胶囊形态（用户原话）：「**置顶的小胶囊，当打开了自动记录，如果应用退至后台会在前台自动出现一个小胶囊窗，比较小**」。

---

## 1. 「录屏锁 60 帧」是误解（需要纠正的既有认知）

官方 `OH_AVScreenCapture_SetMaxVideoFrameRate` 文档原文：

> 目前接口入参的最大值不设限制，但当前支持的最高帧率为 60FPS，当入参设置超过 60FPS，将以 60FPS 处理。不超过上限时，则按照实际入参值处理。
> 该接口应在**录屏启动之后**被调用。

60 是**上限不是下限**，可以调低（代码中已设为 2fps）。
⇒ 放弃录屏的正确理由是**系统常驻录屏胶囊 + 每次启动会话弹隐私告警**（免弹窗需受限权限 `CUSTOM_SCREEN_RECORDING`），**不是帧率**。这一点 `a476bbc9` 与 `b175707f` 都判断正确，本轮补上的是「帧率不是理由」的澄清。

---

## 2. 四条采屏通道的对比（官方证据）

| 通道 | 权限 | 性质 | 代价 | 可用性 |
| --- | --- | --- | --- | --- |
| `screenshot.capture` | `CUSTOM_SCREEN_CAPTURE` = **开放权限**（user_grant / normal，PC/2in1\|Tablet\|Phone，API 14+） | 一次性全屏；走 **DisplayManager** | 无胶囊、无隐私弹窗 | 已声明已授权；被完全遮盖时实测 `1400003` |
| `window.getMainWindowSnapshot(windowId[], {useCache})`（API 21+，**尚未使用**） | 同上 | 多窗口截图；**走 SessionManager** | 无胶囊无弹窗 | 文档明写「在 **PC/2in1** 设备中可正常调用，在其他设备中返回 801」；但只能取**自己的** windowId |
| `AVScreenCapture` 取原始码流（Native） | `KEEP_BACKGROUND_RUNNING` | 持续采集整屏 | 常驻录屏胶囊 + 每次启动隐私弹窗 | 帧率可调（非锁 60），实现最重 |
| `AccessibilityExtensionAbility` | 无权限（用户需手动开启辅助功能） | 他应用窗口节点树 + `onAccessibilityEvent` 的 `'click'` | 拿不到画面 | 唯一能真正拿到「用户动作」的通道 |

**关键未决问题**：`screenshot.capture` 的 `1400003` 官方语义只是 `This display manager service works abnormally`，**没有**「需前台」这层含义。所以「被遮盖即失败」是**实测经验值而非文档结论**，完全可能其实是**这条服务路径本身**的问题 —— 换到 SessionManager 的 `getMainWindowSnapshot` 正是用来证伪这一点的低成本探针。

另一个限制：枚举他应用窗口的 `windowId` 需要 `ohos.permission.VISIBLE_WINDOW_INFO`，它是**受限权限**（system_basic + AGC 审核），普通应用拿不到 ⇒ `getMainWindowSnapshot` 实际只能截自己的窗口。

---

## 3. 受限权限：调试可用，上架才卡（本轮最实用的结论）

`SYSTEM_FLOAT_WINDOW`（全局悬浮窗）、`FLOAT_VIEW`（闪控窗）、`USE_FLOAT_BALL`（闪控球）、`CUSTOM_SCREEN_RECORDING`（录屏免弹窗）、`VISIBLE_WINDOW_INFO`（枚举可见窗口）**全部是受限权限**。但 DevEco《自动签名》给了两条可用路径：

- **未关联注册应用**：官方原文「**在调试签名时，不会强制校验配置文件中添加的 ACL 权限**」⇒ 直接在 `module.json5` 声明即可签名运行。
- **关联注册应用**（6.0.0 Beta5+）：`Enable ACL Permissions` 提交后，**审批完成前先发一张有效期较短的临时 Profile**，同样能完成签名。
- `SYSTEM_FLOAT_WINDOW` **确实在《自动签名支持的 ACL 权限》清单里**（5.0.0 Release 起）。

⚠ **两条必须同时讲清的边界**：

1. 《全局悬浮窗开发指导》原文：「如果应用未在应用市场（AGC）申请相应的权限证书，却试图在配置文件中声明此类权限，将会**导致应用安装失败**」—— 所以这是「调试签名可以、发布签名不行」，不是「先写上试试」。
2. 该权限的官方开放场景是「**多人视频通话、屏幕共享**」，鱼记「记录日常操作」不符，**上架会被驳回**。

被否掉的顶层胶囊候选（同为受限权限且场景更窄）：

- 闪控窗 → `FLOAT_VIEW`（仅直播类游戏直播、金融盯盘）
- 闪控球 → `USE_FLOAT_BALL`（仅题目搜索/账单记录/商品比价/抢单/翻译/盯盘）
- 子窗口 `windowStage.createSubWindowWithOptions` 零权限，但 `setSubWindowZLevel` 只在「同一应用同一父窗下相同 zLevel 子窗范围内」生效 ⇒ **浮不到别的应用之上**，主窗最小化即消失。

---

## 4. 已落地的架构：置顶悬浮窗当「前台锚」

治的是「切走就不记录」的**根因**：ArkWeb 的 JS 在应用进程退至后台时被冻结，采集定时器随之停摆。官方进程前后台判定规则：

> 进程中存在任何前台状态的 UIAbility/UIExtensionAbility 或可见窗口，则认为进程状态为前台。

全局悬浮窗（`window.WindowType.TYPE_FLOAT`）「具备在应用主窗口和对应 UIAbility 退至后台后仍然可以在前台显示的能力」，且「层级比所有应用主窗口、子窗口的层级高」，**仅支持 PC/2in1**。
⇒ 胶囊可见 = 进程前台 = JS 不被冻结 = 采集 tick 继续。

实现（本轮新增/改动）：

| 文件 | 内容 |
| --- | --- |
| `harmony/entry/src/main/ets/window/FloatCapsule.ets`（新增） | 控制器：`createCapsule`（默认**不显示**）/ `showCapsule` / `hideCapsule` / `destroyCapsule`，逐层容错，失败只写 `capsuleErr`，不拖垮采集主链路 |
| `harmony/entry/src/main/ets/pages/FloatCapsule.ets`（新增） | 胶囊 UI：状态点 + 文案 + 「打开」，点击 `startAbility` 把主窗拉回前台 |
| `harmony/entry/src/main/ets/pages/Index.ets` | 采集启动时预创建但隐藏；退后台 `showWindow`、回前台 `hideWindow`；停止采集后 **30s 宽限期**再销毁；新增 `fishnote://showCapsule` / `hideCapsule`；`getKeepaliveState` 增 `capsule` / `capsuleVisible` / `capsuleErr` / `capsuleWindowId` |
| `harmony/entry/src/main/module.json5` | 声明 `ohos.permission.SYSTEM_FLOAT_WINDOW`（附 reason 与 usedScene） |
| `harmony/entry/src/main/resources/base/profile/main_pages.json` | 登记 `pages/FloatCapsule` |
| `app/src/lib/captureCollector.ts` | `NativeKeepaliveState` 增 `capsule` / `capsuleVisible` / `capsuleErr`；导出 `showCapsule()` / `hideCapsule()` 控制面 |
| `app/src/pages/settings/CaptureSection.tsx` | 胶囊说明卡 + 「测试显示 / 隐藏」按钮 + 诊断行（显示中 / 已就绪 / 未创建（原因）） |

三个值得留档的设计决定：

1. **预创建、退后台才 `show`**：窗口创建通常要求调用方窗口在前台（闪控窗文档明写「请确保传入 context 的应用窗口处于前台」），退后台再创建有失败风险。
2. **双路触发互为兜底**：① 原生 `EntryAbility.onBackground/onForeground`；② Web 侧 `visibilitychange` 上报。2in1 上窗口被遮挡时 UIAbility **未必**进入后台（官方《不同设备 UIAbility 生命周期的差异化行为》），只靠生命周期会漏。
3. **30s 拆除宽限期**（`CAPSULE_TEARDOWN_GRACE_MS`）：Web 侧 `restartCollector()` 是「stop → 300ms → start」，stop 时立刻销毁会让胶囊每轮自愈都闪一下。

---

## 5. 待真机验证（交接清单）

1. **从后台 `showWindow()` 能否成功** —— 全链路唯一没有文档背书的一环，也是整个方案的单点风险。
   降级方案是一行改动：`startCapsule(!pageVisible)` → `startCapsule(true)`（常驻显示，功能仍成立，代价是用鱼记时胶囊也浮在右下角）。
2. **`1400003` 究竟是「遮盖」还是「DisplayManager 服务路径」问题** —— 用 `window.getMainWindowSnapshot` 打一发即可判定；若能截到画面，截屏路线可以在不依赖胶囊的情况下更强。
3. **ACL 权限是否真的随自动签名生效** —— 设置页「测试显示」按钮可当场验证，不必等一个完整的后台周期。

---

## 6. 验证状态

- `cd app && npm run build` 通过；`npm run lint` 仅剩改动前既有的 3 处（`captureCollector.ts` 的 `@ts-ignore` / `no-useless-escape` / `no-empty`，行号因新增代码后移）。
- `bash scripts/sync-webapp.sh` 已同步 111 个文件。
- **ArkTS / Native 无法在本 VM 编译**：本机 NDK 的 clang 跑不起来（`mallinfo2` / `arc4random` 符号解析失败），需用户在 DevEco 中用**自动签名**构建安装验证。
