# HarmonyOS ArkWeb 壳完整实践指南

本文档记录将 FishNote Web 应用封装为 HarmonyOS ArkWeb 原生壳的完整方案，涵盖从基础加载到沉浸式窗口、拖拽、主题同步等全部关键问题的解决路径。

---

## 目录

1. [基础架构](#1-基础架构)
2. [WebView 加载与配置](#2-webview-加载与配置)
3. [沉浸式窗口（无标题栏）](#3-沉浸式窗口无标题栏)
4. [窗口启动尺寸恢复（消灭闪烁）](#4-窗口启动尺寸恢复消灭闪烁)
5. [窗口拖拽](#5-窗口拖拽)
6. [系统三键避让](#6-系统三键避让)
7. [深浅色主题同步](#7-深浅色主题同步)
8. [JS 桥接（原生能力）](#8-js-桥接原生能力)
9. [构建与同步流程](#9-构建与同步流程)
10. [常见问题与陷阱](#10-常见问题与陷阱)
11. [关键文件速查](#11-关键文件速查)
12. [华为云空间备份](#12-华为云空间备份)

---

## 1. 基础架构

### 双栈结构

```
Fish_note/
├── app/                          # React Web 应用
│   ├── src/
│   │   ├── components/Layout.tsx # App Shell（PageHeader + 侧栏）
│   │   ├── components/SidebarRail.tsx
│   │   └── ...
│   └── dist/                     # Vite 构建产物
├── harmony/                      # HarmonyOS ArkWeb 原生壳
│   └── entry/src/main/ets/
│       ├── entryability/EntryAbility.ets  # 窗口级配置
│       └── pages/Index.ets                # WebView 壳页面
└── scripts/
    └── sync-webapp.sh            # Web 构建 → 鸿蒙 resfile 同步
```

**运行模型**：
- Web 应用独立开发（`npm run dev`，热更新）
- 需要真机/模拟器验证时：`sync-webapp.sh` 构建并复制产物到 `harmony/entry/.../resfile/webapp/`
- DevEco Studio 构建鸿蒙壳，WebView 从 `resfile` 加载 `file://` 协议的 Web 产物

---

## 2. WebView 加载与配置

### 为什么用 resfile + file:// 而不是 resource://rawfile

`resource://rawfile` 协议的 CORS origin 为 `null`，会导致子资源 JS/CSS 被拦截，页面白屏。**必须使用 `setPathAllowingUniversalAccess` + `file://` 协议**。

```typescript
// Index.ets — onControllerAttached
const ctx = this.getUIContext().getHostContext()
if (ctx) {
  this.controller.setPathAllowingUniversalAccess([ctx.resourceDir])
  this.controller.loadUrl('file://' + ctx.resourceDir + '/webapp/index.html')
}
```

> `resfile` 编译后位于沙盒目录 `/data/storage/el1/bundle/entry/resources/resfile/`

### WebView 关键配置

| 配置 | 值 | 原因 |
|------|-----|------|
| `fileAccess(true)` | 必需 | 允许加载本地文件 |
| `domStorageAccess(true)` | 必需 | localStorage 持久化 |
| `darkMode(WebDarkMode.Auto)` | 推荐 | 跟随系统深浅色 |
| `javaScriptAccess(true)` | 必需 | JS bridge 依赖 |
| `zoomAccess(false)` | 推荐 | 桌面设备禁用手势缩放 |

### 完整 Web 组件配置

```typescript
Web({ src: '', controller: this.controller })
  .fileAccess(true)
  .domStorageAccess(true)
  .darkMode(WebDarkMode.Auto)
  .javaScriptAccess(true)
  .zoomAccess(false)
  .javaScriptProxy({
    object: this.shell,
    name: 'fishNoteShell',
    methodList: ['saveFile', 'startMoving', 'setDarkMode'],
    controller: this.controller,
  })
  .width('100%')
  .height('100%')
```

---

## 3. 沉浸式窗口（无标题栏）

### 目标

去掉原生标题栏装饰，让 Web 内容延伸到窗口边缘（边缘到边缘），同时保留系统三键（最小化/最大化/关闭）。

### 实现（EntryAbility.ets）

```typescript
const mainWindow = windowStage.getMainWindowSync()

// 1. 隐藏标题栏装饰（API 11+）
mainWindow.setWindowDecorVisible(false)

// 2. 启用沉浸式布局：内容延伸到状态栏和导航栏背后（API 9+）
await mainWindow.setWindowLayoutFullScreen(true)

// 3. 系统栏背景透明化（API 9+）
await mainWindow.setWindowSystemBarProperties({
  statusBarColor: '#00000000',
  navigationBarColor: '#00000000',
  statusBarContentColor: '#000000',       // 浅色模式用暗图标
  navigationBarContentColor: '#000000',
})
```

### ArkUI 侧 Stack 布局

```typescript
Stack() {
  Web({ ... })
    .width('100%').height('100%')

  // 顶层：窄条拖拽回落层
  Row() { ... }
    .width('100%').height(12)
}
.alignContent(Alignment.Top)
.expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
```

`expandSafeArea` 确保 WebView 绘制到系统安全区域（状态栏/导航栏背后），实现真正的边缘到边缘。

---

## 4. 窗口启动尺寸恢复（消灭闪烁）

### 问题现象

应用启动时，窗口先在屏幕中央以默认尺寸显示，随后"闪烁"到上次用户调整的尺寸。左上角位置不变（窗口向右下角膨胀），导致窗口偏离居中位置。

### 问题根因

`loadContent` 回调执行时，系统**已经将窗口以默认尺寸渲染到屏幕上**。回调中无论多早调用 `resizeAsync`，用户都已经看到了默认尺寸的第一帧：

```
系统创建默认尺寸窗口 → 渲染第一帧 → loadContent 回调 → resizeAsync → 用户看到闪烁
```

### 尝试过但不够彻底的方案

**方案A：将 resize 移到回调最前面（消除前面的 await）**。用 `preferences.getPreferencesSync` 同步读取替代 `await getPreferences`，去掉 `await getWindowStatus`，让 `resizeAsync` 成为回调中第一个 await。但即便没有显式 await，`loadContent` 的回调本身就在异步上下文中，系统已经渲染了第一帧。

**方案B：在 `onWindowStageCreate` 中、`loadContent` 之前调用 resize**。此时 `getMainWindowSync()` 在 loadContent 之前调用不受官方推荐，且主窗口尚未就绪，resize 可能不生效。

### 最终方案：`setWindowRectAutoSave`（API 14+）

系统级窗口尺寸/位置记忆 API。在 `loadContent` **之前**同步调用，系统在创建窗口时直接使用记忆的尺寸——**没有先默认再 resize 的过程**。

```
setWindowRectAutoSave(true) → loadContent → 系统以记忆尺寸创建窗口 → 首帧即正确尺寸
```

#### 核心代码

```typescript
// EntryAbility.ets — onWindowStageCreate
onWindowStageCreate(windowStage: window.WindowStage): void {
  // 在 loadContent 之前调用，确保窗口以记忆尺寸创建，消灭闪烁
  try {
    windowStage.setWindowRectAutoSave(true);
  } catch (_e) {
    // 设备不支持（非自由窗口模式等），静默跳过
  }

  windowStage.loadContent('pages/Index', async (err) => {
    // ... 沉浸式配置等
  });
}
```

**一行 API 替代了之前 ~60 行手动代码**：不再需要 `preferences` 读/写、`resizeAsync`、`moveWindowToAsync`（居中）、`windowSizeChange` 监听保存。

#### 记忆规则

| 上一次窗口状态 | 记忆规则 |
|--------------|---------|
| 自由窗口 | 保留大小和位置（含居中位置），超出工作区自动回弹 |
| 最大化/全屏 | 保留最大化状态 |
| 二分屏 | 保留切分前的自由窗口大小/位置 |
| 沉浸式/最小化 | 保留切换前的自由窗口大小/位置 |

#### 兼容性

| 条件 | 行为 |
|------|------|
| 支持自由窗口的设备（2-in-1、平板） | 正常工作，记忆尺寸+位置 |
| 支持但不处于自由窗口模式 | 调用不报错不生效，切换回自由窗口后生效 |
| 不支持自由窗口的设备 | 调用不报错不生效，窗口以默认尺寸启动 |

API 级别要求 14+（项目 SDK 已升到 26.0.0 / API 26，完全满足）。该接口无额外权限要求。

#### 与优先级的关系

主窗显示设置优先级（来自官方文档）：

> 全屏显示 > startOptions 指定大小/位置 > **setWindowRectAutoSave** > metadata 最大化 > metadata 大小/位置

`setWindowRectAutoSave` 优先级高于 metadata 静态配置，但低于显式全屏命令。对本应用（自由窗口+浅色模式启动）完全适用。

---

## 5. 窗口拖拽

### 核心挑战

没有可见标题栏后，用户无法拖拽窗口。需要在不遮挡 Web 交互元素的前提下，在正确的位置响应拖拽。

### 最终方案：双层拖拽

**第一层（ArkUI）**：12vp 窄条位于窗口最顶部，仅覆盖标题栏的极顶部区域。左 35% 响应拖拽，右 65%（对应系统三键区和操作区）事件穿透。

**第二层（Web → JS bridge）**：Web 的 `<header>` 元素整体可拖拽（调用 `fishNoteShell.startMoving()`），但 `actions` 区域（搜索栏、按钮）通过 `stopPropagation` 排除。

### ArkUI 层代码

```typescript
Row() {
  Blank()
    .layoutWeight(35)
    .onTouch((event: TouchEvent) => {
      if (event.type === TouchType.Down) {
        const w = AppStorage.get<window.Window>('mainWindow')
        if (w) { w.startMoving().catch(() => {}) }
      }
    })
  Blank()
    .layoutWeight(65)
    .hitTestBehavior(HitTestMode.None)
}
.width('100%').height(12)
```

### Web 层代码（Layout.tsx）

```tsx
<header
  onPointerDown={() => {
    const shell = (window as any).fishNoteShell
    if (shell?.startMoving) shell.startMoving()
  }}
>
  <div>标题区域（继承拖拽）</div>
  <div onPointerDown={(e) => e.stopPropagation()}>
    搜索栏 / 按钮（不触发拖拽）
  </div>
</header>
```

### JS Bridge 方法（Index.ets FishNoteShell）

```typescript
startMoving(): void {
  try {
    const w = AppStorage.get<window.Window>('mainWindow')
    if (w) { w.startMoving().catch(() => {}) }
  } catch (_) { /* 静默 */ }
}
```

> `startMoving()` 是 API 14+ 的系统级窗口拖拽，仅在自由窗口模式（2-in-1 设备）生效。非支持场景下静默失败。

---

## 6. 系统三键避让

### 问题

系统三键（最小化/最大化/关闭）浮在窗口右上角，会与 Web 页面的搜索栏、按钮等右上角元素重叠。

### 解决方案：CSS 变量 + 动态注入

#### ArkWeb 注入（Index.ets onPageEnd）

```typescript
.onPageEnd(() => {
  const btnW = (this.btnRect?.width ?? 138) + 12  // 三键宽度 + 12vp 边距
  const btnH = (this.btnRect?.height ?? 40) + 4   // 三键高度 + 4vp
  this.controller.runJavaScript(
    `(function(){
      var s = document.documentElement.style
      s.setProperty('--system-btn-width', '${btnW}px')
      s.setProperty('--system-btn-height', '${btnH}px')
    })()`
  )
})
```

#### CSS 默认值（index.css）

```css
:root {
  --system-btn-width: 0px;    /* 浏览器默认 0，仅 ArkWeb 注入生效 */
  --system-btn-height: 44px;  /* 浏览器默认 44px */
}
```

#### 应用（Layout.tsx）

```tsx
<header style={{
  height: 'var(--system-btn-height, 44px)',
  paddingRight: 'var(--system-btn-width, 0px)',
}}>
```

`paddingRight` 将 header 的 actions 区域左移，为系统三键留出空间。

#### 三键区域信息获取（EntryAbility.ets）

```typescript
const btnRect = mainWindow.getTitleButtonRect()
AppStorage.setOrCreate('titleButtonRect', btnRect)
mainWindow.on('windowTitleButtonRectChange', (rect) => {
  AppStorage.setOrCreate('titleButtonRect', rect)
})
```

> `getTitleButtonRect()` 返回 `{ right, top, width, height }`。API 11+。不支持时使用默认值 `{ width: 138, height: 40 }`。

---

## 7. 深浅色主题同步

### 问题

Web 端切换深色模式后，系统状态栏图标仍为暗色（不可见）。需要 Web 通知原生侧同步切换。

### 方案：JS Bridge 双向同步

#### Web → 原生（App.tsx）

```typescript
useEffect(() => {
  document.documentElement.classList.toggle('dark', theme === 'dark')
  // 同步系统状态栏/导航栏图标颜色
  const shell = (window as any).fishNoteShell
  if (shell?.setDarkMode) {
    shell.setDarkMode(theme === 'dark')
  }
}, [theme])
```

#### 原生侧（Index.ets FishNoteShell）

```typescript
setDarkMode(isDark: boolean): void {
  try {
    const w = AppStorage.get<window.Window>('mainWindow')
    if (w) {
      const color = isDark ? '#FFFFFF' : '#000000'
      w.setWindowSystemBarProperties({
        statusBarContentColor: color,
        navigationBarContentColor: color,
      })
    }
  } catch (_) { /* 静默 */ }
}
```

### 关键点

- 状态栏图标颜色 `#000000` = 暗色图标（浅色背景用），`#FFFFFF` = 亮色图标（深色背景用）
- WebView 自身的 `darkMode(WebDarkMode.Auto)` 仅影响 Web 内容的 `prefers-color-scheme`，不影响系统栏
- 必须通过 JS bridge 手动同步

---

## 8. JS 桥接（原生能力）

### FishNoteShell 类

```typescript
class FishNoteShell {
  // 文件导出：将 base64 数据保存到用户选择的位置
  saveFile(filename: string, base64: string): void

  // 窗口拖拽：Web 标题区域 pointerdown 时调用
  startMoving(): void

  // 主题同步：Web 切换深浅色时调用
  setDarkMode(isDark: boolean): void
}
```

### 注册

```typescript
.javaScriptProxy({
  object: this.shell,
  name: 'fishNoteShell',
  methodList: ['saveFile', 'startMoving', 'setDarkMode'],
  controller: this.controller,
})
```

> **重要**：`javaScriptProxy` 注册对象**禁止声明属性**，只能声明方法。模块级变量（如 `shellContext`）不受此限。

### 文件选择器接管

```typescript
.onShowFileSelector((event) => {
  if (!event) return false
  this.pickFile(event)  // 拉起 DocumentViewPicker，过滤 .json
  return true
})
```

---

## 9. 构建与同步流程

### 日常开发

```bash
cd app && npm run dev        # Web 热更新开发
```

### 鸿蒙验证

```bash
bash scripts/sync-webapp.sh  # 构建 Web + 复制产物到 harmony/resfile/
```

然后在 DevEco Studio 中构建鸿蒙壳并部署到模拟器/真机。

### sync-webapp.sh 核心逻辑

```bash
cd "$APP_DIR"
npm run build                           # tsc -b && vite build
rm -rf "$DST_DIR"/*
cp -r "$APP_DIR/dist/"* "$DST_DIR/"    # 复制全部产物
```

### Vite 构建要点

- `base: './'` — 相对路径，兼容 `file://` 协议
- `manualChunks` — 手动拆分 vendor 包
- 构建产物输出到 `app/dist/`（实际为 `~/.cache/fishnote/dist` 的符号链接）

---

## 10. 常见问题与陷阱

### 9.1 virtiofs 文件系统限制

若项目位于 virtiofs 共享目录（如虚拟机共享文件夹），git 和 npm 的 chmod 操作会失败：

- **git**：`git init`、`git remote add` 等写 `.git/config` 的操作可能失败。绕过：手动编辑 `.git/config`。
- **npm**：`npm install` 在 bin 链接阶段 chmod → EPERM。绕过：影子安装（symlink node_modules 到本地盘）。

### 9.2 ArkWeb 组件层级与事件穿透

- ArkUI Stack 中，上层组件默认拦截所有事件
- 想让事件到达下层（WebView），需使用 `HitTestMode.None`
- **不要用全屏透明层做拖拽**——会阻挡整个 WebView 交互

### 9.3 TitleButtonRect 兼容性

- `getTitleButtonRect()` 是 API 11+，部分设备可能不支持
- 始终提供 try-catch 回退 + 默认值 `{ width: 138, height: 40 }`

### 9.4 Web 端默认值策略

CSS 变量的浏览器默认值应为 **0 或无害值**：`--system-btn-width: 0px`、`--shell-drag-height: 0px`。仅在 ArkWeb 壳内由 `runJavaScript` 注入实际值。

### 9.5 startMoving 前置条件

`window.startMoving()` 仅在**自由窗口模式**下生效（2-in-1 设备的多窗口模式）。全屏/分屏模式下会静默失败，不影响正常使用。

### 9.6 图片与链接的拖拽

ArkWeb 中拖拽 `<img>` 或 `<a>` 会显示 `file://` 路径。全局阻止：

```css
img, a { -webkit-user-drag: none; }
```

---

## 11. 关键文件速查

| 文件 | 职责 |
|------|------|
| `harmony/.../EntryAbility.ets` | 窗口装饰隐藏、沉浸式布局、TitleButtonRect 监听、AppStorage 初始化 |
| `harmony/.../Index.ets` | WebView 加载、JS bridge 注册、CSS 变量注入、ArkUI 拖拽回落层 |
| `app/src/components/Layout.tsx` | PageHeader（高度/拖拽/避让）、usePageHeader hook |
| `app/src/index.css` | CSS 变量默认值、深色主题 token、拖拽阻止规则 |
| `app/src/App.tsx` | 主题切换 + 通知原生侧同步系统栏颜色 |
| `app/src/components/ui/tooltip.tsx` | Tooltip 深色模式适配 |
| `app/src/lib/download.ts` | 导出：检测 fishNoteShell 桥，走原生或浏览器下载 |
| `app/src/lib/cloudBackup.ts` | 华为云空间备份：状态读取 / 显式恢复 / 拉起云空间设置 |
| `harmony/.../ets/backup/BackupExtension.ets` | 备份恢复扩展能力（接入系统「备份恢复框架」） |
| `harmony/.../resources/base/profile/backup_config.json` | 备份范围声明（includes 白名单路径） |
| `scripts/sync-webapp.sh` | Web 构建 + 同步到鸿蒙 resfile |

---

## 12. 华为云空间备份

### 目标

让用户华为云空间里的数据把鱼记一起带走，从而扛住**卸载重装 / 换机 / 设备丢失**——
这三种场景下 localStorage 与 `filesDir` 里的本地快照都会一起消失。

### ⚠ 先分清两条路径：它们在哪「看得见」完全不同

这是本节最容易踩的坑，**别把两者的可见性搞混**：

| | ① 系统「备份恢复框架」 | ② 端云文件协同 |
|---|---|---|
| 接入方式 | `BackupExtensionAbility` + `backup_config.json` + `module.json5` 注册 | `AppScope/app.json5` 的 `cloudFileSyncEnabled: true` |
| 载荷位置 | `filesDir/fishnote-cloud/latest.json` | `cloudFileDir/fishnote/latest.json`（= `/data/storage/el2/cloud/...`） |
| 上云机制 | 系统调度**整机云备份** / 数据克隆 / 换机迁移 | 文件写入即由端云协同服务**自动上云** |
| **「设置 > 云空间」里有鱼记开关吗** | ❌ **没有，且这是正常的** | ✅ **有** —— 这是唯一会出现鱼记条目的地方 |
| 触发者 | 系统（熄屏 + 充电 + WLAN），应用无法主动触发 | 写文件即触发 |

**依据**：官方文档里「在设置-云空间内即可看到应用开关」这句话**只**出现在
`cloudStructuredDataSyncEnabled`（端云同步）和 `cloudFileSyncEnabled`（端云文件协同）两处；
`BackupExtensionAbility` 的文档从头到尾没有这个说法。所以「用户抱怨云空间里找不到鱼记」时，
**不要怀疑备份配置写错了**，而是要看他期待的是哪种可见性 —— 要开关就得接 ②。

### 路线选择

| 路线 | 结论 | 原因 |
|------|------|------|
| **① 系统备份恢复框架** | ✅ 采用 | 云备份 / 数据克隆 / 换机迁移共用这一套框架；应用只需声明接入，云侧零配置 |
| **② 端云文件协同**（`cloudFileSyncEnabled`） | ✅ 采用 | 写 `el2/cloud` 即自动上云，**且能产生用户期待的「设置 > 云空间」应用开关**；云侧同样零配置 |
| 端云同步（`cloudStructuredDataSyncEnabled`） | ❌ 排除 | 要求数据存在 ArkData 关系型数据库，且必须在 AGC 建容器、逐字段配类型、区分开发/生产两套环境（字段一经部署不可增删改）。鱼记数据全在 localStorage，走这条路等于先重写持久层 |
| Cloud Foundation Kit（云数据库/云存储） | ❌ 排除 | 数据落在**开发者**的云资源里（需 AGC 项目 + 计费），与「用户的华为云空间」不是同一件事 |

关键前提：`backup_config.json` 的 `allowToBackupRestore` **默认就是 false**，所以不接入的应用
其数据根本不会进入用户的云备份。

② 的生效条件（官方《端云文件协同适配指导》）：系统 ≥ HarmonyOS **6.0.0.115**、
云空间 ≥ **6.0.0.300**、SDK **API 21 Release+**。老设备上该字段被忽略，功能降级为「仅本地」。
是否已上云用 `fileIo.statSync(path).location` 判断（`1`=仅本地 `2`=仅云端 `3`=本地+云端，
**本地新建文件上云成功后为 3**）。

### ① 的三处注册（缺一不可）

1. `harmony/entry/src/main/module.json5` → `module.extensionAbilities`，`type: "backup"`，
   `metadata.name` 必须为 `ohos.extension.backup`，`resource: "$profile:backup_config"`
2. `harmony/entry/src/main/resources/base/profile/backup_config.json`
3. `harmony/entry/src/main/ets/backup/BackupExtension.ets`（`srcEntry` 指向它）

### 数据流与载荷设计

```
localStorage (ArkWeb) ─┬─ 主路径：页面自己读 → fishnote://snapshotPut 分片推送 ──┐
                       └─ 兜底：壳侧 runJavaScript 拉全量（退化「列键名 + 逐个取值」）┴─▶ Index.ets 快照
                                                     │
                        ┌────────────────────────────┴──────────────────────────┐
                        ▼                                                       ▼
    filesDir/fishnote-autosave/snapshot-N.json             redactCloudSecrets() 脱敏
    （滚动 5 份，防「系统清理缓存」，保留完整内容）                    │
                                                                      ▼
                                          ┌───────────────────────────┴──────────────────────┐
                                          ▼                                                  ▼
                    filesDir/fishnote-cloud/latest.json              cloudFileDir/fishnote/latest.json
                    （① 备份恢复框架搬它）                              （② 端云文件协同自动上云）
                                          │                                                  │
                            backup_config.json includes                        写文件即触发
                                          ▼                                                  ▼
                            系统云备份 / 数据克隆 / 换机迁移              华为云空间（「设置 > 云空间」可见）
```

**为什么载荷是「一个文件」而不是快照目录**：同样的内容体积只有 1/5，且恢复源唯一、不必挑槽位。

**为什么不可能直接备份 localStorage**：ArkWeb 的 DOM Storage 落盘在应用沙箱 **cache** 目录，
而 `includes` 白名单只允许 `database / base/files / preferences / distributedfiles`——
cache 不在其中，且没有公开 API 能改 Web 数据的落盘位置。所以必须先由壳侧 JS 桥把
localStorage 导出到 `filesDir`，云备份再搬 `filesDir`。这正是既有自动快照机制的价值所在。

**备份范围**：与本地快照完全同源 = **全部 `sg-*` localStorage 键**（便签/笔记本、报告、对话、
统计、设置、知识库、微信读书、IELTS/口语/词汇、番茄钟、专注、交互历史、自动记录 `sg-captures`）。
体积大头是 `sg-captures` 里的 `screenshotThumb`（最多 12 张 512px JPEG base64）。

**⚠ 上云载荷强制脱敏（`redactCloudSecrets`）**：抹掉 `sg-settings.state.ai.apiKey`。
API Key 是可计费、可冒用的凭据，不该随备份落到云侧；**本地自动快照保留完整内容**（本地恢复
要能直接用）。脱敏失败（结构不符/解析失败）时**原样返回** —— 宁可少删，也不能弄坏载荷。
恢复后 `App.tsx` 检测「provider 是 openai 但 Key 为空」会提示重新填写，避免用户以为功能坏了。

### ⚠⚠ 桥返回的字符串多了一层 JSON 编码 —— 「快照永远 0 份」的真正成因（2026-09-13 真机实证）

**现象**（点「立即备份一次」后的诊断行原文，注意 `single(...)` 里的数字）：

```
链路诊断：尝试 1 次 · 成功 0 次 · 最近 pageEnd → 壳侧拉取 Web 数据失败
          （no-keys single(len=895564 head="{\"__k\") chunked(len=-1)）
Web 端存储自检：sg-* 键 21 个（localStorage 共 21 个）· 读写 正常
```

**读数**：页面侧明明有 21 个 `sg-*` 键，壳侧那一趟却**回来了 895,564 个字符** —— 数据是回来的，
只是被判定成「不是以 `{` 开头」。这就是根因：`runJavaScript` 的脚本 `return JSON.stringify(o)` 时，
回调拿到的 `data` **不是**载荷原文，而是它的 **JSON 字面量形式**（外层带引号、内部引号被转义）：
`"{\"__k\":[...]}"`。依据是官方那句「前端页面传到应用侧的 string 数据类型会被视为 JSON 格式的
数据，需要调用 JSON.parse 反序列化」—— 桥把脚本结果按 JSON 序列化了一次。

**同一个原因造出三个看起来毫不相干的假象**：

| 假象 | 真相 |
|---|---|
| 大载荷「不是以 `{` 开头」⇒ 判为 unparsable | 开头是个 `"`，因为整串被包成了 JSON 字符串 |
| 分片键清单脚本解析出的是一个**字符串**，`__len`/`__err` 全读不到（`len=-1` 却不报错） | `JSON.parse` 只掉了外层引号，拿到的是字符串，字段自然都 undefined |
| `restoreAutosaveIfNeeded()` 的 `curCat` 永远是空 ⇒ **启动自动恢复从来没生效过** | 同一条回传路径，同一个原因 |

**修法**：`Index.ets` 的 `unwrapJsResult(raw)` —— 只在「看起来是带引号的 JSON 字符串字面量」时
剥一层（合法载荷以 `{` 开头，不会误判），最多剥两层（防桥哪天改成双重包装）。
**任何消费 `runJavaScript` 返回值的代码都必须先过它**：现用于全量拉取、键列表、单键取值、
生命周期检查四处；三段注入脚本不回读返回值，无需处理。

> ⚠⚠ **我犯过的错（这一节的第一版写错了，留作教训）**：看到「键清单为空」就断言
> 「壳侧求值上下文看不到页面的 DOM Storage」，并据此把整条链路改成「页面推」。
> **那个结论是错的** —— 空清单只是「没解包」的副作用，数据一直好好地在回传。
> 教训：诊断串里出现「**长度很大却内容不符**」这种自相矛盾的组合时，
> **先把包装 / 编码层查清楚**，不要急着换架构。
> （推送那条路本身没问题，而且**完全不依赖返回值语义**，所以保留为主路径；拉取修好后作兜底。）

> ⚠ **先排除「装了旧包」再动代码**。用户第二次反馈时贴的仍是
> `拉取 Web 端数据失败（no-keys）`，但新代码里这条 err **必然**带现场事实
> （`no-keys single(len=..)/chunked(len=..)`），且设置页**必然**多一行「Web 端存储自检」——
> 两者都没有 ⇒ 那条界面来自**上一轮的构建**，白查一轮。为此加了**链路版本戳**：
> 设置页显示「链路版本：Web `v4` · 壳 `v4`」，不一致时直接红字提示「请重新构建安装」。
> 两个「旧构建」指纹（缺自检行 / err 缺现场事实）都很好认，遇到先核对版本戳。
> **改了推送 / 拉取 / 写盘逻辑就要把 `SNAP_WEB_VERSION`（`shellAutosave.ts`）与
> `SNAP_SHELL_VERSION`（`Index.ets`）一起 +1。**

1. `runJavaScript` 的**求值上下文看不到页面的 DOM Storage**。它同时解释了为什么
   `restoreAutosaveIfNeeded()` 的 `curCat` 一直是空的 ⇒ **启动自动恢复从来就没生效过**。
2. ⇒ **「壳侧拉」不能作为主路径**，只能当兜底。主路径必须由**页面自己读、推给壳侧**。

> 为什么推送值得当主路径：它走 `fishnote://` URL 参数，**不经过 `runJavaScript` 的返回值**，
> 因此天然绕开上面这层编码；而且 `javaScriptProxy` 在真机上报 `non-injected object`，
> 能用的通道本来就只有 `fishnote://` URL（其它功能如 `cloudStatus` 也走它）。

#### 推送协议（`fishnote://snapshotPut`）

```
Web 侧：buildSnapshotPayload()  →  {"__k":[键名...],键名:值...}（与拉取路径完全同构）
        按 8K 原文切片 → 逐片 shellBridge('snapshotPut', {seq,total,len,stamp,data})，每片等回执
壳侧：  handleSnapshotPut()   →  按 stamp 累积；集齐 → 校验 len → writeSnapshotFile() + writeCloudBackup()
```

- **切片的唯一硬约束：必须按码点切**（`Array.from` 累积），绝不能让代理对跨片 ——
  `encodeURIComponent` 遇到落单代理会直接抛 `URIError`（笔记里带 emoji 就会踩）。
- **壳侧每片各自 `decodeURIComponent` 一次，然后纯字符串拼接**。⚠ 不要「先拼接再整体 decode」：
  载荷里本来就可能含裸 `%`（正文写 `100%` 就会出现），二次 decode 会抛 `URIError: URI malformed`。
  （写这条的测试时，测试用的 mock 壳侧就先踩了一次二次 decode —— 这个坑是真的。）
- 壳侧护栏：`PUSH_BUFFER_TTL_MS`（半截缓冲 2 分钟过期）、`PUSH_MAX_CHUNKS=900`（与 Web 侧
  `MAX_CHUNKS` 对齐）、`len` 长度校验（**宁可报错也不写半截数据**）、`push-len-mismatch` /
  `push-bad-payload` 两个 stage。
- **两条路互为兜底**：Web 侧推送失败 → 回退壳侧拉取；壳侧周期拉取在最近 2 个周期内
  有成功推送时**主动让路**（避免同内容被写两次）。
- **内容判重**（`payloadSig` + `lastWriteVia='dedup'`）：有了推 + 拉两个写入者，同一分钟内写两次
  是常态；不判重会把「滚动 5 份」的时间跨度吃掉一半。第一次写入后取到「空载荷」也会跳过
  （`no-keys` 不写空快照）。

#### 拉取脚本新增的三条现场事实

两条拉取脚本（全量与分片）都会带回 `__len`（存储里键总数）、`__sample`（前 3 个键名，不限前缀）、
`__err`（脚本自身抛的异常），并拼进 stage 的 `err` 里：

| 现场 | 说明 |
|---|---|
| `len=0 sample=` | 该上下文里存储是**真空的**（数据不在这个存储里） |
| `len=24 sample=sg-notes\|...\|other` | 存储有数据，但**没有 sg- 前缀的键** ⇒ 键名/前缀问题 |
| `len=-1 err=SecurityError...` | **读不到 storage**（`__len` 为 -1 就是这一类的标记） |

⚠ **`__err` 非空即判失败**：脚本抛异常时 `__k` 可能是「部分键」，**绝不写半截数据**
（部分键的快照比没有快照更危险）。`catch(e){}` 把异常吞掉是这里最该避免的写法。

#### 设置页新增的自检行（现收在「链路诊断」折叠区里）

「Web 端存储自检」（`probeWebStorage()`）显示页面**自己的** `localStorage`：键总数 / `sg-*` 个数 /
读写是否正常。它与壳侧链路诊断**同处一个折叠区**（`DiagPanel`，点「链路诊断」展开），两侧一对照
就能定位「壳侧说 0 个键 / 页面说 24 个键」这类矛盾。探针键 `fishnote-probe` **刻意不带 `sg-` 前缀**，
绝不能进快照载荷。
⚠ 界面默认只留「结论 + 数字」，**这些行没有删、只是折叠了**：排查时先点开「链路诊断」，
唯一常驻可见的是「壳/Web 版本戳不一致」那条红字。

### 快照链路写不出来时怎么定位（2026-09-13 晚补）

**先记住这条判据链**：设置页「② 云空间文件同步」显示「**本机不支持端云文件协同**」才代表
`shellContext` / `cloudFileDir` 有问题；只要显示的是「**尚未写入云空间目录**」，就说明
`sync.supported === true` ⇒ 上下文与 `cloudFileDir` 都正常 ⇒ **`writeCloudBackup` 从未被调用过**。
而它只由快照写盘成功后触发。所以
**「本地快照 0 份」与「② 没有文件」永远是同一个根因**，不要分头去查云空间的配置。

**以前为什么查不动**：`snapshotWebStorage()` 的守卫是 `if (!wc || !shellContext || autosaveBusy) return`
—— 静默返回；再叠加一个更阴的失败模式：`runJavaScript` 的回调在页面重载 / 导航的临界点上
**不保证一定回来**（官方只承诺「失败或无返回值时返回 null」，没承诺必回调），而 `autosaveBusy`
是互斥量：回调不回来 ⇒ 锁永远不放 ⇒ **之后每次快照都在守卫处直接 return，一行日志都没有**。
现象正是「快照永远 0 份，`hdc shell hilog | grep autosave` 也什么都搜不到」。

**现在有三件工具**：

| 工具 | 位置 | 用途 |
|---|---|---|
| 「链路诊断」折叠区 | 设置页 → 数据管理 → 本地快照 底部（**默认收起，需点开**） | 页面侧（`sg-*` 个数 / 读写）+ 壳侧（版本戳/尝试/成功/最近 stage/err/目录） |
| 「立即备份一次」按钮 | 同上（推送为主、拉取兜底） | 不用等 5 分钟，当场把结果弹出来 |
| `hilog` + diag 同名 stage | `hdc shell hilog \| grep -iE "autosave\|FishNoteShell"` | 需要完整堆栈时用；stage 字符串两边一致，便于对照 |

**stage 对照表**：

| stage | 含义 | 下一步 |
|---|---|---|
| `never` | 本次启动尚未触发过快照 | 点「立即备份一次」；若仍 `never`，说明连按钮的桥都没通 |
| `storage-empty` | **页面自己**都没有 `sg-*` 键 | 这不是备份问题，是数据没落在 localStorage 里；先看自检行的键数 |
| `guard-no-webview` | `webController` 未就绪 | 页面还没加载完就触发了；等 onPageEnd 后重试 |
| `guard-no-context` | 拿不到应用上下文 | `getHostContext()` 失败 —— 检查 `aboutToAppear` 的赋值时机 |
| `guard-busy` | 上一次快照还没结束 | 若长期停在这里 ⇒ 15s 超时没生效（回归 bug） |
| `pull-failed` | 壳侧拉 Web 数据失败 | 看 `err` 里的 `len/sample/err` 三条事实（见上一节） |
| `push-failed` | 页面推送失败 | 看 `err`：第几片失败、桥超时还是桥报错 |
| `push-len-mismatch` | 分片集齐但长度不符 | 有片被截断 ⇒ 调小 `CHUNK_CHARS` |
| `push-bad-payload` | 推送内容不是合法载荷 | 前缀检查失败，多半是分片装配错位 |
| `write-failed` | 拉到了但写盘失败 | 看 hilog 的 `writeSnapshotFile failed: <错误码>`；`rename` 失败已自动降级直写 |
| `exception` | 未预期异常 | 看 hilog 完整信息 |
| `push-ok` / `pull-ok` / `ok` | 成功 | 诊断行给出槽位、字节数与 `via`（`push/rename`、`pull/dedup` 这类组合） |

**`via` 字段的用处**：`single`/`chunked` 表示壳侧拉取走的是哪条路；`push` 表示页面推送；
`rename`/`direct`/`dedup` 表示落盘方式。**长期只有 `push/*` 而没有 `pull/*` 是预期状态**。

**排查顺序（照着走一遍就有结论）**：① 打开设置页「数据管理」，点「刷新」，再点开「链路诊断」折叠区看自检行与诊断行；
② 点「立即备份一次」看弹窗；③ 按上表定位；④ 需要细节时再捞 hilog。

### 恢复路径（三条）

1. **启动自动恢复**：`restoreAutosaveIfNeeded()` 把云载荷当作**第二个恢复源**，判据与本地快照
   完全一致——载荷里的 `sg-data-created-at` 早于当前值 ⇒ 当前数据是「清空后重新播种」的。
   换机/重装主场景恰好落在这里（新装首次启动时 `migrate.ts` 播种写入的是「现在」）。恢复后写
   `fishnote-just-restored` 一次性标记，Web 端 reload 后弹一次 toast。
2. **设置页显式恢复**：`fishnote://cloudRestore` → 不做生命周期判断（用户点了就是要这一份）。
3. **反向识别**：`fishnote-state/cloud-meta.json` 记录本机写入 latest.json 的指纹（mtime /
   size / cat）。该目录**刻意不在 includes 里**，故不会被上云、也不会被还原 ⇒ 盘上文件与指纹
   对不上就说明「这是系统还原回来的」，设置页据此提示「检测到一份由系统还原回来的备份」。

### 四个必须记住的坑

- ⚠ **`purgeAutosaveDir()` 必须把两个云副本一起清**（`fishnote://purgeAutosave`）。云载荷与
  云同步副本都是自动恢复的来源，只清 `fishnote-autosave` 的话，用户点完「清空全部数据」重启后，
  壳侧会按「当前数据比备份新」把旧数据倒灌回来，清空功能形同虚设。
- ⚠ **注入脚本是字符串拼装的 JS，`tsc` 查不出其中的语法错误**。三段模板串的括号必须
  `if` + `for` 用 `}}` 收、`try` 用 `}` 收（`mark` 变量插在 for 与 try 的闭合之间时尤其容易漏）。
  改动后用 node 以 mock 的 `localStorage`/`location` 求值一次再提交。
- ⚠ **`redactCloudSecrets` 这种「catch 里返回原文」的脱敏函数必须实测**：用**真实持久化信封**
  （`{state:{ai:{apiKey:...}},version:N}`）跑正/负用例，确认它真的删掉了 Key、且没弄坏其余字段。
  它的静默失败模式就是**密钥泄露**，而 `tsc` 与构建都不会报警。
- ⚠ **`BackupExtension` 只做接入与日志，不碰文件系统**：它在独立 serviceExt 进程里跑，既没有
  ArkWeb（拿不到实时 localStorage），`BackupExtensionContext.filesDir` 是否与
  `UIAbilityContext.filesDir` 完全一致也无从在本机验证。让 UIAbility 侧（确定拿到
  `haps/entry/files`）写文件，可把「路径不确定性」整类消灭。
- ⚠ **备份调度权在系统**（典型为熄屏 + 充电 + WLAN），应用无法主动触发。因此载荷新鲜度 =
  用户最后一次使用鱼记时的自动快照时刻（退后台 / pagehide / 每 5 分钟 / onPageEnd），
  不是云备份发生的那一刻。

### 验证方法

**① 系统备份恢复框架**：官方给的验证路径是**数据克隆**应用（两部真机、均装鱼记）：旧机选
「这是旧设备」→ 新机选「这是新设备」→ 勾选「应用及数据」里的鱼记 → 看迁移结果。若显示
「仅克隆应用，不迁移数据」，按 `FishNoteBackup` 域 hilog → `backup_config.json` →
`module.json5` 三处依次排查。

**② 端云文件协同**：装好后打开鱼记，到设置页「数据管理 → 本地快照」点「**立即备份一次**」
（比等 5 分钟快，失败时会直接告诉你卡在哪一步），再点「刷新」确认有槽位；然后到
「设置 > 华为账号 > 云空间」找鱼记的同步开关；打开后用 DevEco 的 **Device File Browser**
看 `/data/storage/el2/cloud/fishnote/latest.json`。设置页「华为云空间备份 → ② 云空间文件同步」
会显示 `location` 推导出的状态（**已同步到云空间** 即 `location === 3`）。

⚠ 本仓库开发者环境是 Linux VM，**ArkTS 侧无法编译验证**，必须在 DevEco Studio 里由用户构建；
且真机验证需要两台设备。

---

## 附录：顶栏设计演变摘要

| 迭代 | 高度 | 标题 | 搜索栏/按钮 | 拖拽方式 |
|------|------|------|------------|---------|
| 初版 | `clamp(56px, 5vh, 72px)` | `24px`，小标题在下方 | `h-9` (36px) | ArkUI 40vp × 100% |
| 优化 | `var(--system-btn-height, 44px)` | `22px`，小标题右置基线对齐 | `h-7` (28px) | ArkUI 12vp × 35% + Web header JS bridge |

核心原则：**顶栏高度匹配系统三键，标题区可拖拽，操作区不遮挡，系统栏颜色跟随主题**。
