---
id: "98fd8d83-9580-4da8-8149-70e5aaccb3e2"
title: "Harmony 截屏 URL scheme 桥架构（round4 修复记录）"
description: "javaScriptProxy asyncMethodList 设备不稳定 bug 及 URL scheme 桥替代方案"
status: "active"
created_at: "2026-08-27T13:22:03.034Z"
updated_at: "2026-08-27T13:22:03.034Z"
content_hash: "136ca2b6fb672b2cf7a49459fd6ec101bfe9978a8f41bbfec5dcc75e56053498"
source_paths:
  - "app/src/lib/screenCapture.ts"
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "app/src/pages/settings/CaptureSection.tsx"
  - "app/src/lib/captureCollector.ts"
session_ids:
  - "77c967c1-5d98-4849-87ec-6ea8062a5175"
memory_body_ids:
  []
---

# Harmony 截屏 URL scheme 桥架构

## 状态：已实施（2026-08-28，tsc + vite build 通过，111 files synced）

## 根因

`javaScriptProxy` 的 `asyncMethodList` 在部分 HarmonyOS 设备上返回 **`number`** 而非 `string`/`Promise`，导致：
- `captureScreenWithMeta()` 返回数字 → Web 端 `raw.startsWith is not a function`
- `checkCapturePermission()` 返回数字 → 权限检测异常
- `requestCapturePermission()` 返回数字 → 授权请求异常
- `openPermissionSettings()` 返回数字 → 设置页打开异常

这是 HarmonyOS ArkWeb 的设备特定 bug，无法从代码侧修复。

## 解决方案：URL scheme 桥

统一走 `fishnote://<action>?req=<id>` URL scheme + `runJavaScript` 回调，与已验证稳定的 `webSearch`/`pickFiles` 相同模式。

### 壳侧（Index.ets）

`onLoadIntercept` 新增 5 个 handler：
- `fishnote://captureScreenWithMeta?req=xxx` → `shell.captureScreenWithMeta()` → `shellCallback(reqId, metaStr)`
- `fishnote://checkCapturePermission?req=xxx` → `shell.checkCapturePermission()` → `shellCallback(reqId, result)`
- `fishnote://requestCapturePermission?req=xxx` → `shell.requestCapturePermission()` → `shellCallback(reqId, result)`
- `fishnote://openPermissionSettings?req=xxx` → `shell.openPermissionSettings()` → `shellCallback(reqId, result)`
- `fishnote://getPermissionDetail?req=xxx` → `shell.getPermissionDetail()` → `shellCallback(reqId, result)`

通用回调：`shellCallback(reqId, json)` → `runJavaScript("window.__fishShellCb_<reqId>(JSON.stringify(json))")`

### Web 侧（screenCapture.ts）

`shellBridge<T>(action, timeoutMs)` 函数：
1. 生成唯一 reqId `sbr{counter}`
2. 注册 `window.__fishShellCb_<reqId>` 回调
3. 创建隐藏 `<a>` 标签导航 `fishnote://<action>?req=<reqId>`
4. 壳侧拦截 → 执行 → 回调 → Promise resolve
5. 15s 超时兜底

双重保险：URL scheme 桥失败时 fallback 到旧 `javaScriptProxy` 方式（兼容未更新的壳）。

## 关联修复

### openPermissionSettings 逻辑修正
- `requestPermissionOnSetting` 返回 `denied`（用户拒绝弹窗）也视为「弹窗已展示」→ return true
- 错误码 `12100011`（已授权）/ `12100012`（含未撤回权限）亦视为成功
- fallback 增加隐式 Want（`ohos.want.action.viewData` + `settings://permissions`）替代纯硬编码 bundleName

### pushNativeCapture double-stringify
- 移除 `const payload = JSON.stringify(metaStr)` 中间变量，直接内联使用

### 截屏类型守卫
- `captureScreen()` 的 `raw` 变量改为 `unknown` + `typeof` 守卫

## 约束

- URL scheme 桥需要 `onLoadIntercept` 返回 `true` 取消导航
- 壳侧必须在 DevEco Studio 重新构建才能生效（`Index.ets` 改动不走 Web 热更新）
- `getLastCaptureError` 是同步方法（`methodList`），保持 `javaScriptProxy`（同步方法稳定）
- 原生定时采集（`startNativeCollector`）仍走 `javaScriptProxy`（壳侧直接调用，不经过 Web bridge）

## 测试要点

1. 手动截屏 → 不再报 `startsWith` 或 `类型异常(number)` 错误
2. 重新请求授权 → 弹系统授权框
3. 前往系统设置 → 弹出权限设置弹窗
4. 权限诊断 → 显示正确的 selfCapture/tokenCapture/lastErr
5. 自动采集 → 通过 `__fishNativeCapturePush` 推送（不变）
