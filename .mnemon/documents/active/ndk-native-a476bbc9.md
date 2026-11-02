---
id: "a476bbc9-f610-42ee-9c91-05455381ba06"
title: "后台屏幕采集转向录屏取流：架构决策、NDK 实证与 Native 实现交接"
description: "鱼记自动记录为何放弃 screenshot.capture 转 AVScreenCapture 取原始码流、为何必须写 Native 而非 ArkTS、真机 NDK 头文件实证的接口约束与踩坑、已落地的 fishcapture 模块与 Web 接线，以及尚待 DevEco 编译验证的交接清单"
status: "active"
created_at: "2026-09-12T13:04:56.735Z"
updated_at: "2026-09-12T13:04:56.735Z"
content_hash: "d42056f535b77b3c9523d02dcc24624e61d040a869aa1178d3ef342fbed4570f"
source_paths:
  - "harmony/entry/src/main/cpp/CMakeLists.txt"
  - "harmony/entry/src/main/cpp/napi_init.cpp"
  - "harmony/entry/src/main/cpp/types/libfishcapture/index.d.ts"
  - "harmony/entry/src/main/ets/capture/ScreenRecordCapture.ets"
  - "harmony/entry/src/main/ets/capture/ImagePack.ets"
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "harmony/entry/src/main/ets/entryability/EntryAbility.ets"
  - "harmony/entry/src/main/module.json5"
  - "harmony/entry/build-profile.json5"
  - "harmony/entry/oh-package.json5"
  - "app/src/lib/captureCollector.ts"
  - "app/src/pages/settings/CaptureSection.tsx"
  - "AGENTS.md"
session_ids:
  - "cd715d68-4a7e-4624-9928-0f513cb12ae5"
memory_body_ids:
  []
---

# 后台屏幕采集转向录屏取流：架构决策与 Native 实现交接

承接 [[documents/active/vision-3def63cd.md]]（id `3def63cd-09b5-4cb6-b7a9-151f93f3b65d`，后台保活链路修复）与
[[documents/active/p0-2in1-b175707f.md]]（id `b175707f-1d97-4d16-982e-7a81aeb0bd4c`，路线可行性判定）。

本文档只记录**它之后新增**的结论：采集手段本身换掉了，以及由此产生的 Native 实现。

---

## 0. 决策前提（用户输入）

用户在确认「已用 DevEco 重新打包安装、后台仍录不到」之后，对路线选择回答：**以 B（录屏取流）为主、C（辅助功能）为辅**。

这条输入**推翻了** `b175707f` 当时给出的判断。原文对比表把 `C2 AVScreenCapture 取码流（NDK）` 标为「不建议先做」，
理由是需要自写 NDK 回调且「同样逃不掉弹窗」，并推荐 `C3 无障碍`。

推翻的依据有二：

1. **C3 拿不到画面**，而用户的原始诉求是「记录全局的日常操作」，画面在这个场景里是有信息量的；
2. **C2 的实际权限代价被高估了**：`CUSTOM_SCREEN_RECORDING` 只是「免掉每次弹窗」的**可选**受限权限，
   `AVScreenCapture` 本身不依赖它（见 §4）。把它计入 C2 的成本是当时的误判。

结论：B 仍是唯一能在后台取到画面的路径，Native 的代价是对得起这个能力的。

---

## 1. 为什么 `screenshot.capture` 这条路到顶了

- 它是**单帧截屏**接口，鱼记窗口被其他应用完全遮盖时取不到画面（实测错误码 `1400003`）。
  官方对该错误码的定义只是 `This display manager service works abnormally`，**并未**写明「需前台」，
  所以「窗口被遮盖即失败」是实测经验值，不是文档语义 —— 但用户已重装验证过，结论成立。
- `screenshot.pick` 不能当后台回退：非 2in1 直接返回 `801`，2in1 上是**需要用户框选的交互**。

**关键认识**：这不是保活没修好，而是采集手段的边界。上一轮做的长时任务类型纠正、`continuousTaskCancel` 监听、
休眠自愈、原生 JPEG 降采样**全部仍然必要**（它们解决的是「进程被挂起」与「过桥体积」），但都改变不了「截不到别的窗口」。

---

## 2. 为什么纯 ArkTS 的录屏也不行（这是本轮的拐点）

官方对比文档《屏幕录制（ArkTS）》对 `media.AVScreenCaptureRecorder` 的自述缺点：

> - 功能缺失，仅支持文件输出模式（`OH_CAPTURE_FILE`），**无法获取原始数据码流**。
> - 格式受限，仅支持输出 MP4 格式。
> - CPU 占用率高。

再叠加一个协议层事实：**MP4 的 moov 索引在停止录制时才落盘**，因此**录制进行中的文件抽不了帧**。
两者相乘的结果是：想周期性取帧，就必须 `stopRecording` → 抽帧 → 重新 `startRecording`，
而**每次重启录屏会话都会重新拉起系统隐私授权弹窗**。对「全天自动记录」而言完全不可用。

⇒ 要真正做到后台连续取帧，只能走 C API `OH_AVScreenCapture` 的**原始码流**模式。

---

## 3. NDK 实证（本机可读真机同款头文件）

**鸿蒙 NDK 就在共享盘上**：`/mnt/linux_share/ohos-ndk/`
（`sysroot/` 头文件与各 ABI `.so`、`llvm/bin/clang`、`docs/html/` 离线文档）。
**改 Native 代码前先读这里的头文件核对签名，不要靠记忆写。**
⚠ 该 `clang` 在本 VM 上跑不起来（动态符号 `mallinfo2` / `arc4random` 解析失败），所以 Native 代码只能由用户在 DevEco 里编译。

核对到的关键约束（全部来自 `sysroot/usr/include/multimedia/player_framework/native_avscreen_capture*.h`
与 `sysroot/usr/include/native_buffer/`）：

| 结论 | 细节 |
| --- | --- |
| `Init` 是**传值**不是传指针 | `OH_AVScreenCapture_Init(capture, OH_AVScreenCaptureConfig config)` |
| **`SetCallback` 与按需取帧互斥** | `AcquireVideoBuffer` 的错误码文档写明 `not permit for has set DataCallback`。注册了数据回调，按需取帧这条路就废了 ⇒ 只用 `SetStateCallback(capture, cb, userData)`（API 12+，含 `userData`） |
| 原始码流模式怎么配 | `dataType = OH_ORIGINAL_STREAM`（`OH_CAPTURE_FILE = 2` 不要用）+ `videoSource = OH_VIDEO_SOURCE_SURFACE_RGBA`，且**不设** DataCallback |
| 取帧返回的是原始像素 | `OH_NativeBuffer* OH_AVScreenCapture_AcquireVideoBuffer(capture, &fence, &timestamp, &OH_Rect region)` → `OH_NativeBuffer_GetConfig()` 拿宽高/stride/format → `OH_NativeBuffer_Map()` 拿虚拟地址 → 用完先 `Unmap` 再 `OH_AVScreenCapture_ReleaseVideoBuffer()` |
| 状态码枚举 | `OH_AVScreenCaptureStateCode`：`STARTED=0 CANCELED=1 STOPPED_BY_USER=2 INTERRUPTED_BY_OTHER=3 STOPPED_BY_CALL=4` … |
| 宽高对齐要求 | 录屏要求**宽度为 64 的倍数**（官方开发指导原文），代码里做了向上取整 |
| 链接库 | `libace_napi.z.so`、`libhilog_ndk.z.so`、`libnative_avscreen_capture.so`、`libnative_buffer.so`、`libnative_image.so` —— 已逐个确认存在于 `sysroot/usr/lib/<abi>-linux-ohos/` |

### ⚠ 最容易踩的坑：两套像素格式编号

`NATIVEBUFFER_PIXEL_FMT_*`（ArkGraphics2D）与 ArkTS `image.PixelMapFormat` 是**两套独立编号**，
把 `OH_NativeBuffer_Config.format` 直接透传给 `image.createPixelMapSync` 必然错色甚至失败。
因此 Native 侧**先归一化**成自定义编号再过桥：`0=RGBA_8888（含 RGBX） 1=BGRA_8888（含 BGRX） 2=RGB_565 -1=未知`。

---

## 4. 长时任务与权限

- **类型优先级改为 `audioRecording → taskKeeping → dataTransfer`**。
  `AUDIO_RECORDING` 的官方场景原文是「录制。使用场景举例：录音、**录屏退后台**」—— 这是录屏业务的首选类型；
  `TASK_KEEPING`（计算任务，2in1 免 ACL）次之；`DATA_TRANSFER` 仅作最后降级（有 10 分钟进度取消规则，续签压到 8 分钟）。
  `module.json5` 的 `backgroundModes` 必须同时列出这三项，否则申请报「bgMode 无效」。
- **权限只需要 `ohos.permission.KEEP_BACKGROUND_RUNNING`**。
  `CUSTOM_SCREEN_RECORDING` 是**受限权限**，作用仅是「录制屏幕时不再弹出隐私告警弹窗」，
  且可申请场景只有「录屏 UI / 远程登录 / 桌面共享」三类 —— 本用途不在其中，**不申请**。

### 产品代价（必须在 UI 上讲清楚，不是 bug）

1. 录屏期间系统**常驻「录屏胶囊」**，用户全程可见，无法绕过；
2. 每次**开启**录屏会话都会弹一次系统隐私授权，用户拒绝（`stateCode === 1`）则完全不可用；
3. 因此只允许用户在设置页手动开启（`sg-capture-record-enabled`），**不能默认打开或偷偷打开**。

---

## 5. 已落地的实现（数据流）

```
OH_AVScreenCapture（ORIGINAL_STREAM + SURFACE_RGBA）
  → AcquireVideoBuffer() → OH_NativeBuffer*
  → GetConfig/Map → ArrayBuffer（含 width/height/stride/pixelFormat/timestamp）
  → ArkTS: image.createPixelMapSync → packCaptureDataUrl（长边 1568 / JPEG q80）
  → 复用既有 __fishNativeCapturePush 通道 → Web 侧 processAndStore
```

**设计要点：Native 只负责「拿到最近一帧原始像素」**，转 PixelMap / 压 JPEG / 推 Web 全部复用 ArkTS 既有管线，
并且**复用既有推 Web 通道**——Web 侧只新增 `source === 'record'` 一个取值，没有新协议。

文件清单：

| 文件 | 作用 |
| --- | --- |
| `harmony/entry/src/main/cpp/napi_init.cpp` | NAPI 模块（`nm_modname = "fishcapture"`），导出 `start/stop/grabFrame/getState` |
| `harmony/entry/src/main/cpp/CMakeLists.txt` | 链接上面 5 个 `.so` |
| `harmony/entry/src/main/cpp/types/libfishcapture/{index.d.ts,oh-package.json5}` | 类型声明；入口 `oh-package.json5` 以 `file:` 依赖引入 |
| `harmony/entry/src/main/ets/capture/ScreenRecordCapture.ets` | ArkTS 桥：启停会话、原始帧 → PixelMap → dataUrl、状态诊断 |
| `harmony/entry/src/main/ets/capture/ImagePack.ets` | 公共 JPEG 压缩（从 `Index.ets` 抽出，截图/录屏两条链路共用） |
| `app/src/lib/captureCollector.ts` | 开关 `sg-capture-record-enabled`、启停会话、状态解析与诊断字段 |
| `app/src/pages/settings/CaptureSection.tsx` | 「录屏采集」开关 + 诊断行（已取帧数 / 像素格式 / 错误码） |

`Index.ets` 的分流点：`captureScreenWithMeta()` 开头若 `isRecording()` 则先取录屏帧（`source='record'`），
取不到再回退原有截图链路；后台补传白名单同步加入 `'record'`。

---

## 6. 尚未验证的部分（交接清单）

静态验证通过：`npm run build`、`npx eslint`（仅剩改动前既有的 3 处）、`bash scripts/sync-webapp.sh` 同步 111 文件。

**未经任何编译或真机验证**：`napi_init.cpp`（C++ 盲写）、两个 `.ets`、`Index.ets` 改动、`build-profile.json5` 的
`externalNativeOptions` 与 `oh-package.json5` 的本地依赖。首次 DevEco 构建大概率需要修小错。

最可能出问题、已预先处理或需重点观察的点：

1. **像素格式**——已用归一化映射规避两套编号混用；若仍错色，诊断行会显示实测 RGBA/BGRA 值；
2. **取不到帧**——`grabFrame()` 返回 `null` 是正常可重试路径（距上一帧太近 / 画面无变化 / 会话被收回），
   判据是诊断行的「已取帧 N」是否增长；
3. **ArkTS 导入形态**——`import fishCapture from 'libfishcapture.so'` 沿用 DevEco 官方 Native 模板写法；
4. **`extensionProcessMode` / 签名**——`audioRecording` 长时任务是否需要额外声明，需以实机为准。

---

## 7. 验证步骤与观测点

1. DevEco Studio Run（先编 Native 再打 HAP）；**编译报错需回传**。
2. 「设置 → 自动记录」打开新增的**「录屏采集」**开关 → 系统隐私授权选「允许」。
3. 看底部诊断行：
   - 出现**「录屏会话 已取帧 N」且 N 持续增长** ⇒ 取流成功；
   - 只显示「在跑但尚未取到帧」 ⇒ 会话活着但拿不到帧，需 `hdc shell hilog | grep FishNoteCapture`；
   - 显示「你拒绝了录屏授权」⇒ `stateCode === 1`，重开一次并允许；
   - 画面错色 ⇒ 像素格式，取诊断行的 RGBA/BGRA 值定位；
   - 「录屏会话未运行」⇒ 看「录屏错误」行的原始错误码。
4. **最终验收**：把鱼记切后台挂半小时，回来看记录是否连续。

---

## 8. 未动的部分

**C（`AccessibilityExtensionAbility`，纯 ETS、无像素、零功耗）本轮未实现**，仍是「信息够用且成本最低」的备选：
- 官方支持三方（`module.json5` 的 `extensionAbilities` 可为 `type: "accessibility"`；`module-configuration-file` 明确标注
  `service` / `fileAccess` 三方不生效，而 `accessibility` **未**如此标注）；
- 能拿到前台应用包名与窗口文本树，可解决「向 Vision 谎报活跃应用」的问题；
- 但 `onConnect/onDisconnect/onAccessibilityEvent/onKeyEvent` 自 **API 12 起全部 deprecated**，
  实施前需先确认现行替代（`AccessibilityExtensionContext` 的事件订阅接口），建议先写一个只打日志的最小扩展验证。

---

## 关联文档

- `3def63cd-09b5-4cb6-b7a9-151f93f3b65d` — 后台保活链路修复（长时任务类型、休眠自愈、Vision 空响应诊断），本文档的直接前序
- `b175707f-1d97-4d16-982e-7a81aeb0bd4c` — 采集路线可行性判定；本文档 §0 记录了其「C2 不建议先做」结论被推翻的依据
- `fcc63e09-519a-4410-9174-4c21c02c2b3a` — 全链路故障审计（自拍采集 / 保活类型错配 / Vision 静默降级），最早的根因审计
