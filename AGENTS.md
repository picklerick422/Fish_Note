# Fish Note (鱼记)

## Project

- 纯前端智能便签应用：便签/知识库 + AI 整理/报告 + 对话式记忆检索 + IELTS 练习 + 微信读书阅读模块。无后端，全部数据存 localStorage。
- 双栈仓库：
  - `app/` — React Web 应用（主要开发对象，所有 npm 命令都在此目录执行）
  - `harmony/` — HarmonyOS ArkWeb 原生壳，将 Web 产物打包为平板/二合一鸿蒙应用
- 根目录没有 `package.json`；根 `package-lock.json` 是空壳，不要在仓库根跑 npm。
- 背景文档：`app/info.md`、`docs/*.md`、`BACKUP.md`。`docs/superpowers/` 下的 specs/plans 是历史设计，可能已过时；以代码和本文件为准。
- 仓库无 CI 工作流、无 pre-commit 配置（未发现 `.github/workflows`、husky 等）。

## Commands

Web 命令均在 `app/` 下执行：

```bash
npm install        # 首次需要；若遇 EPERM 见 Pitfalls 的 virtiofs 说明
npm run dev        # Vite dev server，端口 3000
npm run build      # tsc -b && vite build（类型检查 + 打包，常用验证命令）
npm run lint       # ESLint
npm run preview    # 预览构建产物
```

- 无测试框架/测试脚本；Playwright 仅作为开发依赖用于手动/截图验证。快速验证 = `npm run build && npm run lint`。
- 无单独的 formatter 脚本/Prettier 配置；ESLint 是唯一静态检查。
- 单测/单包聚焦验证：项目无测试运行器，没有单测命令；用 `npm run build`（含 `tsc -b`）做类型检查级验证。
- 同步 Web 产物到鸿蒙壳（仓库根执行）：

```bash
bash scripts/sync-webapp.sh
```

  该脚本会加载 nvm 的 Node v22.23.1、执行 `npm run build`、清空并重建
  `harmony/entry/src/main/resources/resfile/webapp/`。**涉及 Web 端的改动完成后都应运行它。**

- 鸿蒙壳构建/安装：仓库内没有 hvigorw wrapper 或 npm 脚本；用 DevEco Studio 打开 `harmony/` 后 Run（hvigor 打包 + 自动签名安装）。ARkTS 侧改动无法在当前虚拟机直接编译验证。
- 图标生成：`scripts/gen-icons.py`（需 Python Pillow）。

## Architecture

- `app/src/main.tsx` 是 Web 入口，第一行 `import './migrate'`（顺序敏感，见 Pitfalls）。
- `app/src/App.tsx` 定义 HashRouter 路由：`/`、`/notes`、`/knowledge`、`/fish-assistant`、`/reports`、`/stats`、`/settings`、`/history`、`/reading`、`/reading/:bookId`；`/memory` 重定向到 `/fish-assistant`。
- `app/src/ai/` — 可插拔 AI Provider 层。`provider.ts` 定义 `AIProvider` 接口（已远超早期 7 方法：chat/structure/complete/summarize/extractTodos/generateReport/ask/correctWriting/generateVocabList/generateStudyPlan/generateWritingTopic/generateSpeakingTopic/gradeSpeaking/speakingHint/speakingOutline/generateSpeakingKeySentences/generateModelAnswer/analyzeModelEssay/translate/refinePlanItem/extractKnowledge）。页面只通过 `getAIProvider()` / `isAIReady()` 使用，不直接依赖 mock/openai 实现。
- `app/src/store/` — zustand 状态切片，全部用 `createThrottledStorage()` 持久化到 localStorage（key 统一 `sg-*`）。核心：`useNotesStore`、`useSettingsStore`、`useChatStore`、`useReportsStore`、`useStatsStore`；另有 books/IELTS/speaking/vocab/pomodoro/interactions 等切片。
- `app/src/pages/` — 路由页面；页面有独立子目录（`notes/`、`knowledge/`、`fish-assistant/`、`reading/`、`settings/`、`stats/` 等）存放拆分子组件。
- **报告中心的「自动记录日报」收录**（2026-10-26）：`app/src/pages/reports/AutoReportStack.tsx` 是报告中心顶部的微信式卡片堆（滚轮/↑↓/触屏横滑翻一天，点开进收录详情页），`ArchiveView.tsx` 是详情页（URL 状态 `?archive=1&id=…`，左侧日期索引可跳任意一天）。自动日报靠 `Report.status`（`draft`/`final`）识别，`reportUtils.ts` 的 `isAutoReport()` 是唯一判据，**不要**再新增 `origin` 之类字段；`dailyCaptureReport.ts` 的 `reconcileAutoReports()` 在启动时把过去遗留的 draft 补定稿（不调 AI、内容不动）；设置 → 数据管理有「清空自动日报收录」。
- **计划数据模型（2026-10-26 重构，spec: `docs/aegis/specs/2026-10-26-quick-capture-plan-confirm-redesign.md`）**：`PlanItem` = `planDate`（归属日/区间起点，**本地日期键**，用 `lib/date.ts` 的 `dateKey()`，不要用 `toISOString().slice(0,10)` 的 UTC 口径）+ `planDateEnd`（区间止点，缺省=单日）+ `steps`（子计划 `PlanStep[]`，无日期/时段/优先级）。首页按「日期是否落在区间内」汇总（`lib/plan.ts` 的 `planItemCoversDate`），**逾期按止点判**（`collectOverduePlanItems`），已完成的区间条目只在开始日出现；历史条目缺 `planDate` 时只在读取路径回退到便签 `createdAt`（`planItemDate`，不写库、不 bump `DATA_VERSION`）。摘要「计划」列走同一个 `collectPlanItemsOnDate`，自动继承区间语义。
- **快速记录「计划」是确认制（2026-10-26）**：生成只写 `useQuickCaptureStore.planDraft`（可编辑草稿 + 持久化），**绝不落库**；点「确认添加」才 `addNote({kind:'plan'})` 并给奖励（XP/灵感/活跃度/`markRecordSaved`），生成阶段零奖励、不切 `viewDate`。选项只有「简洁/详细」（简洁 = 用户事项 1:1、无步骤/备注/摘要、全中优；详细 = 可补 2~4 步 + 备注 + 一句摘要），红线是**不新增用户没提的事项与日期**；区间最宽 14 天，超出落开始日并把截止日写进 text。旧的「今日/本周/本月」「工作/学习/生活」两档已删。
- **自动记录 2.0 / 记忆系统（2026-10-28 落地，spec: `docs/aegis/specs/2026-10-27-auto-record-redesign.md`，研究: `docs/aegis/research/2026-10-27-auto-record/`）**：旧链路（Web 采集 + 回前台补析）已被**原生执行器**取代——`harmony/entry/src/main/ets/memory/MemoryEngine.ets`（采集循环 / dHash 变化检测 / 长时任务自愈 / 预算 / `@ohos.net.http` 调多模态）+ `memory/MemoryStore.ets`（`filesDir/fishmemory/` 原子写：config/meta/L0/L1/L2/L4/queue）+ `pages/Index.ets` 的 14 个 `fishnote://memory*` 分片桥。Web 侧只做「供智 + 呈现」：`app/src/lib/shellMemory.ts`（桥客户端，浏览器 dev 降级 localStorage）、`app/src/lib/memory/{config,aggregate,ai,cache,hash,dayReport,retrieve}.ts`、`app/src/store/useMemoryStore.ts`（唯一状态入口，契约 `app/src/types/memory.ts` 的 `MemoryStoreApi`）。记忆四层 L0 帧卡 → L1 事件块（可编辑/合并/拆分/否决）→ L2 日记忆（日终确认，未确认不进检索、不被次日分析引用）→ L4 画像（项目线 + 节奏基线，变更需 diff 确认）。UI：新页面 `/memory`（三 Tab，shortcut **G then J**，`y` 仍是历史页）、日报页 `MemoryPendingBar` 待确认条、设置页 `CaptureSection.tsx` 五组 + 诊断折叠区、小鱼助手 `MemoryAskPanel`（结构化检索 + `[e_id]` 引用，无向量库）。
  - **项目线详情 = 居中弹窗，不是右滑抽屉**（2026-10-28 按用户要求对齐 ⌘K 命令面板）：点卡片打开 `app/src/pages/memory/ThreadDrawer.tsx`（文件名沿用 Drawer，实体是 modal：`fixed inset-0 z-[80]` + `var(--overlay)` 遮罩 + 960px 双栏 + ESC/点遮罩关闭）；左栏「进展」按天分组（点一条跳时间线）+「本周总结」（AI 总结 → 复制 / 存为便签 / 存为周报），右栏「状态 / 别名 / 合并同类项目线 / 备注」即时保存。人工编辑一律写 `profile.threadOverrides`，渲染时由 `app/src/lib/memory/threads.ts` 的 `applyThreadOverrides()` 套在派生聚类之上；`THREAD_SCHEMA` 升级时 store 自动本地重算 threads（不调 AI）。⚠ **不要再引入悬停预览**：`ThreadHoverPreview.tsx` 与 `components/ui/hover-card.tsx` 已因「和卡片几乎没差别、面板边界不清」被用户否掉删除，速览统一走「点开弹窗」。
  - ⚠⚠ **原生调模型必须拼全 `/chat/completions`（真机 404 事故）**：Web 下发的 `baseURL` 是「API 根」（`https://api.openai.com/v1`），与 `app/src/ai/openaiProvider.ts` 的 `fetch(`${base}/chat/completions`)` 同一约定；`MemoryEngine.callModelOnce` 曾直接 `request.request(cfg.ai.baseURL)` ⇒ POST 到 `/v1` ⇒ 404，表现为「帧在采、已分析 0、调用 0、永远无记录」。现在走 `resolveChatUrl(baseURL)`。请求头走 `buildRequestHeaders(cfg)`：`Content-Type` + Web 下发的 `ai.headers`（`buildAIHeaders` 生成的 `x-opencode-session` 等，opencode 网关缺失会 400）+ `Authorization`。
  - ⚠ **「记录中 + 永远无记录」必须能被看见**：`finalizeFailed` 对 `auth_* / model_* / http_*` 一律 `setCapError` 进异常态，`CapsuleSnapshot` 带 `analyzed/lastErr`，悬浮窗活动卡显示「分析失败 + 人话原因」（`humanizeErr`）；否则用户只能看到「记录中」而不知道该去查 AI 配置。
  - ⚠⚠ **ArkTS 对象字面量规则（DevEco 编译，tsc 查不出）**：`const x: Record<string, Object> = { ok: true }` 这种「标识符键 + Record 类型」字面量报 `10605038 arkts-no-untyped-obj-literals`；空 `{}` 与带引号键（`{ 'Content-Type': ... }`）可以。桥回包一律先声明 interface 再赋值；interface **不支持索引访问**（`out['err']` 报 `10605029 arkts-no-props-by-index`，改点访问）；字段名避开关键字（原生 schema 用 `enumValues` 接 Web 的 `enum`）。
  - ⚠⚠ **悬浮窗（两态浮层）的四个平台事实**：① 窗口尺寸 ≠ 内容尺寸——**窗口 = 内容 + 2×`GLOW_PAD_VP`**，否则光晕/阴影没有绘制空间且四角被矩形窗口裁掉；窗口透明 + `setWindowShadowRadius(0)` + `setWindowCornerRadius(24)`（**单位 vp**），底色/描边/光晕全由页面自绘。② 展开/收起**以内容中心为锚点**（窗口 API 单位是 **px**，ArkUI 是 vp），只改尺寸、中心不动，越界再夹回屏内（夹回不篡改锚点）。③ **不要用 `Window.startMoving()`**：它必须在 `onTouch` 的 Down 同步调用，会与「轻点展开」抢手势（真机现象：想拖动却展开）；改自定义拖动（`moveWindowTo` 跟手）+ **位移阈值 8vp + 仅 Up 判定轻点**。④ 页面用「两个固定尺寸视图常驻 + 交叉淡入」做动画（`curves.cubicBezierCurve(0.16,1,0.3,1)`，300ms），**不要用 if/else 切换**——否则无动画且宽度变化导致文字重排/定位漂移。⑤ ⚠⚠ **必须 `showWindow({ focusOnShow: true })`（默认值）**：官方《窗口焦点》原文「窗口焦点状态表示当前窗口是否能接收用户输入事件（如点击、按键等）；WINDOW_INACTIVE：窗口失焦，**无法接收输入**」——曾为「不抢焦点」改成 `false`，真机现象是「胶囊看得见、点不动、拖不动」（事件根本到不了页面，不是命中链问题）；另显式 `setWindowTouchable(true)` / `setWindowFocusable(true)`。代价：切后台首次弹出会短暂抢一次焦点，这是平台约束下的取舍。⑥ 光晕不要用「组件尺寸 + 大 radius 的 `radialGradient`」：断点相对 radius，半径大于组件时断点落在组件外 ⇒ 整块被中间色填满，blur 后是「圆角矩形色块」。正解 = 与内容同尺寸的圆角矩形 + `blur` 向外扩散 + 贴边 `shadow`。⑦ ⚠⚠ **两态视图常驻时，非激活态整棵子树必须 `hitTestBehavior(HitTestMode.BLOCK_DESCENDANTS)`**（API 20+）：`HitTestMode.None` 只关掉自身，**后代仍参与触摸测试**，而 `Default` 子树「自身命中会阻塞兄弟节点」⇒ 不可见的展开态卡片子树会吞掉落在胶囊上的按压（真机现象：焦点已修好、光晕正常，但完全点不动/拖不动；旧实现用 `if` 只挂一棵子树所以能点）。诊断口径：`getCapsuleRectText()` 末尾 `f=<0|1 焦点> e=<最近 windowEvent> t=<页面触摸次数>` —— `t` 不涨＝事件没到页面（窗口没焦点/未分发），`t` 涨但无反应＝命中链问题。⑧ ⚠⚠ **拖动坐标必须用 `displayX/displayY`**（API 10+，「触摸点在当前应用屏幕坐标系中的坐标」，vp）：`screenX/screenY` 自 API 10 废弃且是**窗口相对坐标**——窗口一移动读数就反向变化 ⇒ 拖动正反馈，真机现象是「大范围抽搐、闪烁」。另外窗口尺寸/位置只能瞬变，而展开/收起是 300ms 页面动画：**贴边时展开态被 `clampPos` 夹回，展开窗中心 E ≠ 收起窗中心 C（差 S）**，若不补偿就会出现「收起动画停在 E、窗口缩回 C ⇒ 胶囊先移动再闪现」。正解 = 窗口层算并下发 S（`fishCapsuleShiftXvP/YvP`）+ 几何落位计数（`fishCapsuleGeometryTick`），页面在动画期间对根 Stack `.translate()` 补偿、落位后清零；`resize` 与 `moveWindowTo` 用 `Promise.all` 并发少让帧；拖动时 `moveWindowTo` 必须**合并请求**（`dragMoveBusy` + pending 坐标），否则 Move 事件把移动请求排成长队，手指停下后窗口还在「追尾」＝抖动。
  - ⚠ **原生→Web 的全局回调必须有人消费**：`Index.ets` 的 `forwardMemoryToWeb` 推 `__fishMemoryDeepLink / __fishMemoryEvent / __fishMemoryStats`，Web 侧入口是 `app/src/lib/memory/shellBridge.ts`（App.tsx 挂 `<MemoryShellBridge />`）。漏了它，悬浮窗「确认今日记忆/打开」只会把窗口拉到前台，不跳页（已踩）。转发后 `Index.ets` 会清空 AppStorage 标记，否则同一按钮连点不触发 `@Watch`；`EntryAbility.onNewWant` 把 `fishnote://` uri 再写一次，覆盖「已有进程被 startAbility 拉起」的路径。
  - ⚠ 开关默认 **关**（`MemorySettings.enabled=false`）：关闭时旧采集器仍按 `sg-captures` 跑（保留回退），打开才走新链路——别把旧采集器直接删掉。
  - ⚠⚠ **后台保活：官方只有四类任务，没有第五种「保活 API」**（研究 `docs/aegis/research/2026-10-28-keepalive/`，spec §18）：短时任务（单次 ≤3min、日配额 10min）、长时任务（2in1 的 `TASK_KEEPING` 免 ACL 且无进度约束）、延迟任务（≥2h、回调 2min、独立 Extension、不能续长时任务）、代理提醒（只发通知）。**模拟定位保活证伪**（hdc `testhelper enable-location-mock` 属伪造业务，`Location.isFromMock` 只是标记）、**`@ohos.request` 托管下载也会被挂起** ⇒ 都不做。2in1 只申请 `TASK_KEEPING`（不再尝试 DATA_TRANSFER，**删掉 30 分钟周期续签**——续签=stop+start 会重启通知）；`DATA_TRANSFER` 仅非 2in1 降级用且需实况窗进度（首更超 10min 即取消，原因码 12）。
  - ⚠ **长时任务取消要分类 + 长退避 + 用户取消永不自动拉起**：`USER_CANCEL=1` / `USER_CANCEL_REMOVE_NOTIFICATION=3` → `userStopped`（等用户在应用内显式恢复）；系统取消 → `scheduleContinuousRetry` 线性退避 60s×N（上限 10min、会话 3 次，超限 `continuous_retry_exhausted`）。旧实现「2 秒就重申请」踩官方违规边界（系统取消/暂停后不得立即再次申请）。
  - ⚠⚠ **配置下发 ≠ 重启引擎（真机「胶囊消失 / 模式抖动」根因）**：Web 每次 `syncNow` 都会 `pushMemoryConfig`，而原生 `applyMemoryConfig` 以前每次都 `stopMemoryEngine → startMemoryEngine`（销毁胶囊、注销长时任务、清定时器）；回前台的一次同步就把引擎重启一遍。现在原生用 `runningConfigVersion` 比对 `configHashOf(raw)`：**内容没变且引擎在跑 → 直接返回、绝不重启**；只有内容变化或引擎未运行才启动。配套：`resumeMemoryEngine(ctx)` 由 `EntryAbility.onForeground` 直接调用（不等 Web），Web 侧 `startMemoryHealthWatch()`（45s + 回前台）发现 `stats.running === false` 就 `ensureEngine()` 自愈（20s 去重 / toast 60s 节流 / mock 跳过）。改配置或保活链路时先确认这条不变量。
  - ⚠ **胶囊可见本身就是保活资产**：官方《组件启动规则》「2in1 和 Tablet 从 API 18 起，应用已创建前台显示的悬浮窗时，退后台无需 BACKGROUND 权限也可拉起 Ability」。所以看门狗每 30s 检查「后台 + 胶囊未显示」并自愈重试（≤5 次/会话，`capsuleShowFailCount` 上报）；退后台同时申请短时任务（`requestSuspendDelay`，回前台/超时回调里 `cancelSuspendDelay`）；锁屏/息屏用 `display.state === STATE_OFF` 跳过截图（`screenOffSkips` 计数）。诊断字段已进 `MemoryNativeStats`（continuousRunning/continuousMode/cancelReason/suspendState/continuousRetryCount/transientTaskActive/transientQuotaMs/capsuleShowFailCount/screenOffSkips/userStopped），`EntryAbility.onCreate` 写 `fishLastExitReason`（lastExitReason/lastExitMessage）。
  - ⚠⚠ **保活状态必须来自记忆引擎 `stats`，不要复用旧 `captureCollector` 心跳（真机「原生采集未启用」误报根因）**：设置页「保活状态」块曾经用记忆 `settings.enabled` 门控、却渲染旧管线 `getKeepaliveStatus()`；记忆开启时旧采集器根本不启动 ⇒ `nativeMode=false` ⇒ 永远显示「原生采集未启用，已降级为页面内定时」，而「重试原生采集」只是重启旧采集器（假修复）。现在二分支：**记忆开启 → 读 `useMemoryStore.stats`**（`running` / `continuousRunning` / `continuousMode` / `capsuleVisible` / `lastErr` / `continuousRetryCount`），未运行时给「立即恢复」→ `ensureEngine()`；**记忆关闭 → 才显示旧管线心跳**。胶囊常驻兜底：`pages/Index.ets` 每 20s 跑 `superviseMemoryEngine(shellContext)`（`MEM_SUPERVISOR_MS`）——引擎停了就 `startMemoryEngine`，后台态胶囊不可见就 `showEngineCapsule`，长时任务没注册就 `ensureContinuousTask`；**新增自愈逻辑都挂这个监督器**（引擎停了自己那个 watchdog 也不跑）。胶囊异常显示人话：`setCapError` 的 label 走 `capErrorLabel()`（Key 需重填 / 接口地址错 / 调用太频繁 / 模型不支持图 / 配置未下发 / 网络超时 / 返回格式错 / 模型无返回 / 截图不可用 / 截图无权限 / 保活失败 / 异常），不要退化成裸错误码或只写「异常」。
  - ⚠ 配置单点仍在 Web：`buildMemoryConfig()` 把 prompt/schema/模型/预算/`schedule`/`keepFramesDays` 下发并 hash 版本化；改 prompt 只改 `app/src/ai/memoryPrompts.ts`（`frame-v1/segment-v1/day-v1/profile-v1` 版本号要 +1），**不要**在 ArkTS 里写 prompt。
  - ⚠ ArkTS 侧本 VM 无法编译；改 `harmony/**/memory/*`、`pages/Index.ets`、`FloatCapsule*` 后必须由用户在 DevEco 验证（P0–P5 清单见 spec §17.2）。`SYSTEM_FLOAT_WINDOW` 仍是受限 ACL（上架必驳）；`showWindow` 的焦点语义见上条，后台 HTTP/写盘仍待真机验证。
  - ⚠ 没有 bump `DATA_VERSION`：旧 `sg-captures` 只读不迁移，记忆数据在主存 `filesDir`；Web 端「清空数据」需同时清记忆（`clearMemory`）。
- **视觉规范（2026-10-26）**：计划链路（快速记录 / 计划卡 / 计划便签编辑器）用户可见文案零 emoji（`✦` 作为 AI 符号保留；代码注释里的 `⚠️/✅` 不算）；时段标签用 `index.css` 的 `--period-morning/-afternoon/-evening` 的 `-bg/-fg` 令牌（ins 风低饱和、浅深两套），不要写任意 hex；日期输入统一用 `components/shared/DatePicker.tsx`，**禁止再写原生 `input[type=date]`**（原生面板不随主题，深色下是白底）。
- **布局规范（2026-10-27，顶栏/面板对齐重构）**：`Layout.tsx` 的 `<main>` 不再有 `max-width: 92vw`（那层收窄随窗口漂移，会让正文左边界比顶栏标题右移 `(8vw − rail-w)/2`，实测 0~62px，是「标题与正文不齐」的真因）。现在两条路，页面自己选：
  - **文档流页**（首页/统计/设置/历史/报告中心列表/书架）：什么都不用做，吃 `--gutter-x/--gutter-y` 版心，正文左边界 = 顶栏标题左边界（自动对齐），不设像素上限。
  - **满高工作台页**（便签/知识库/小鱼助手/读书详情/日报收录/报告阅读）**全部去掉了全局顶栏**（2026-10-28 二轮重构）：组件里调 `useHeaderlessLayout()`（`@/components/Layout`）—— 不渲染全局 `<PageHeader>`、`<main>` 内边距归零、并把 `--system-btn-height` 归零（于是页面里所有 `sticky top-[var(--system-btn-height,44px)]` 自动贴窗口顶边，日报收录/报告阅读的二级顶栏不用逐处改）、`--content-h` = `100dvh`。页面根用 `flex h-[var(--content-h)] w-full flex-col` 铺满，页头由 `<PageHeading>`（`@/components/shared/PageHeading`）落在**页面自己的栏目里**：44px 高、整行是窗口拖动把手（操作区自己 `stopPropagation`），大标题与副标题**左右紧挨、底部对齐**，与全局顶栏**逐项对齐**：26px/700 粗标题（`leading-7`）+ 13px 灰副标题（`text-body leading-none`）、`gap 10px`、条带 44px；左内边距 `min(var(--gutter-x), 32px)`（封顶 32px 是因为标题放在 240px 栏目里，再大就会把副标题挤截断），右内边距 = 有操作区时 `max(var(--system-btn-width),var(--gutter-x))`、无操作区 12px；标题基线落在条带底边（`items-end`，不是垂直居中）—— 实测与全局顶栏同一 x=112 / y=15 / bottom=43。不要改回上下两行小字号，用户明确嫌小。窄屏（<lg）没有左侧栏的页面，用 `<PageHeading className="lg:hidden">` 当兜底条并放抽屉入口（便签/知识库的「列表」按钮）。想保留全局顶栏又要贴满的页才用 `useFillLayout()`。⚠ **例外：小鱼助手首页**用 `useLayoutMode(子页 ? 'headerless' : 'fill')` —— 首页聊天视图保留全局顶栏（旧样式，用户要求恢复），雅思功能子页 / 记忆检索子页才去顶栏（自带返回栏）。同页内模式随状态切换**必须**用 `useLayoutMode` 单一入口，分别调 `useFillLayout` / `useHeaderlessLayout` 会互相覆盖。
  - **中栏工具区同构**：便签列表栏与知识库卡片栏都用「`shrink-0 border-b border-line p-3` 一整块 + 搜索行 34px + 第二行（排序 / 显示模式 / 导入 / 新建，按钮 `h-7`）」。原知识库页头的「导入 / 新建知识卡」在去顶栏后下沉到卡片栏行 2；页头统计条（总卡片/分类/置顶 + 来源分布）拆成「`PageHeading` 副标题」+「分类树底部一行小字图例」，不再占独立横条。
  - **禁止**再写反向出血 calc（`-mx-8`、`marginInline: -var(--gutter-x)`、`width: calc(100% + …)`、`100dvh-136px` 之类）：它们只能抵掉固定值，抵不掉导轨/顶栏/gutter 的漂移，且「全出血」与「留版心」两档语义混在一起。
  - 顶栏左右内边距必须与内容区同源：左 `--gutter-x`，右 `max(var(--system-btn-width,0px), var(--gutter-x))`（壳内给系统三键让位、浏览器里 = gutter）。**任何新写的二级顶栏 / sticky 工具条都照此**，否则右边缘会和正文差一个 gutter。
  - ⚠ **`setWindowLayoutFullScreen(true)` ⇒ 壳内窗口三键是浮在 Web 内容右上角的**。去顶栏后「窗口最右上角」变成了各页自己的内容：日报收录/报告阅读的二级顶栏、读书详情头部、知识库详情栏顶部工具行都补了 `paddingRight: max(var(--system-btn-width,0px), …)`（浏览器里该变量为 0px，视觉无变化）。以后任何**贴窗口右上角**的新工具行都要这样让位，否则真机上按钮会被三键盖住。
- `app/src/components/` — `shared/` 业务共享组件 + `ui/` shadcn/ui 组件；`Layout.tsx` 为侧栏布局。
- `app/src/lib/` — 工具：`persistStorage.ts`（1000ms 节流写盘）、`download.ts`（浏览器下载 / 鸿蒙壳桥）、`date.ts`、`related.ts` 等。
- `app/src/types/index.ts` — 全局类型；日期时间统一用 ISO 字符串。
- `app/src/migrate.ts` — 数据版本迁移：版本不符时清空全部 `sg-*` 并由 seed 重新注入；同时在 `sg-data-created-at` 写入数据生命周期起点（仅初始化时变），供壳侧自动快照恢复判据使用。
- **localStorage 自动快照（壳侧数据兜底）**：ArkWeb 的 DOM Storage 落盘在应用沙箱 cache 目录，系统「清理缓存」会连它一起删（应用无 API 迁移）。壳侧 `Index.ets` 定期（5min / pagehide / 退后台 / onPageEnd）把 `sg-*` 全量拉出写到 `filesDir/fishnote-autosave/`（滚动 5 槽、tmp+rename 原子写）；启动时若快照的数据创建时间早于当前 `sg-data-created-at`（＝存储被清后重新播种）则自动注入恢复并 reload。Web 端「清空全部数据」会先经 `fishnote://purgeAutosave` 清掉快照，否则清空会被自动恢复抵消。
  - **手动恢复入口（2026-09-13 新增）**：设置页「数据管理 → 备份与迁移」底部有「本地快照」区，列出 5 个槽位（时间/大小/键数/是否可解析）+ 二次确认的「恢复」按钮。壳侧实现是 `listAutosaveSnapshots()` / `restoreSnapshotSlot(idx)` + scheme `fishnote://listSnapshots` / `fishnote://restoreSnapshot?idx=N`；Web 侧是 `listShellSnapshots()` / `restoreShellSnapshot(idx)`。它**不依赖**自动恢复的启发式（用户显式点的快照一律可恢复），是数据出事后的兜底入口。
  - **「立即备份一次」+ 链路诊断（2026-09-13 晚补，因为「快照 0 份」曾是个查不动的现象）**：同一张卡片有「立即备份一次」按钮（走 `snapshotNowFromWeb()` → `fishnote://snapshotPut` 分片推送，失败才回退 `fishnote://snapshotNow`）。现场事实（**「Web 端存储自检」**：`probeWebStorage()`，页面自己的 `localStorage` 里键总数 / sg-* 个数 / 读写是否正常，探针键 `fishnote-probe` **刻意不带 sg- 前缀**；以及**「链路诊断」**：`SnapshotListResult.diag` = 壳侧 `autosaveDiag`，Web 侧类型 `ShellSnapshotDiag`，`describeSnapshotStage()` 翻成人话）**默认收在「链路诊断」折叠区里**（`DiagPanel`），不再铺在卡片上；唯一常驻的是「壳/Web 版本戳不一致」那条红字。诊断行显示：尝试 N 次 / 成功 M 次 · 最近 `<reason>` → `<stage>`（取值 `guard-no-webview|guard-no-context|guard-busy|pull-failed|push-failed|push-len-mismatch|push-bad-payload|write-failed|exception|ok`）· 目录 · filesDir。
    - **为什么必须有它**：`本地快照` 为空时，「**没触发**」和「**触发了但失败**」在界面上长得一模一样，过去只能连 hdc 捞 hilog。所以 `snapshotWebStorage()` 现在**每个分支都留痕**（hilog + `noteAutosave`）——**别再把守卫写成静默 `return`**。
    - ⚠⚠ **先确认「装的是不是新包」，再怀疑代码**：界面上加了一行**链路版本戳**（Web 侧 `SNAP_WEB_VERSION` / 壳侧 `SNAP_SHELL_VERSION`，随 `listSnapshots` 的 `ver` 字段回传）。它治的是一个真实踩过的坑 —— 用户报「还是 no-keys」，而那条 `err` 里**没有**新代码必然会追加的现场事实（`single(len=..)/chunked(len=..)`），且界面上**没有**自检行 ⇒ 只能说明装的应用还是上一轮构建，白查一轮。**只要动了 Index.ets 的推送/拉取/写盘逻辑或 `app/src/lib/shellAutosave.ts`，就把两个版本戳一起 +1 —— 并且两侧必须取同一个字面量。** ⚠ 首版写成 `s3` / `w3` 两条不同的串，相等判断恒为假、每次都快「两侧不一致」，版本戳自己成了假警报源（用户真被它误导过一次）；现已统一为 `v4`。 两个「旧构建」指纹（缺自检行 / `err` 缺现场事实）在 `docs/harmonyos-shell-guide.md` 第 12 节也记了。
    - ⚠⚠ **最阴的失败模式：互斥量被永久占住**。快照用 `autosaveBusy` 做互斥，而 `runJavaScript` 的回调在页面重载/导航临界点上**不保证一定回来**（官方只说「失败或无返回值时返回 null」，没承诺必回调）。回调不回来 ⇒ `autosaveBusy` 永远是 true ⇒ **之后每次快照都在守卫处直接 return，连一行日志都没有**。现在所有 `runJavaScript` 统一走 `runJsWithTimeout(wc, script, RUN_JS_TIMEOUT_MS)`（15s 硬超时），超时/报错都照常走 `finally` 放锁。**新增任何桥调用都要用它，不要写裸 Promise。**
  - **⚠⚠ 真机实证：「快照永远 0 份」的真正成因 = 桥把脚本返回的字符串又 JSON 编码了一层（2026-09-13 晚；我上一轮的判断是错的）**：脚本 `return JSON.stringify(o)` 时，`runJavaScript` 回调拿到的 `data` **不是** `{"__k":[...]}` 原文，而是它的 **JSON 字面量形式** `"{\"__k\":[...]}"`（外层带引号、内部引号被转义）。依据是官方那句「前端页面传到应用侧的 string 数据类型会被视为 JSON 格式的数据，需要调用 JSON.parse 反序列化」。**同一个原因造出三个看起来毫不相干的假象**：
    - 大载荷被判成「不是以 `{` 开头」——诊断原文 `single(len=895564 head="{\"__k\")`：**数据明明回来了 895KB**；
    - 分片键清单脚本解析出的是一个**字符串**，于是 `__len`/`__err` 全读不到（表现为 `chunked(len=-1)` 却不报错）；
    - 启动自动恢复的 `curCat` 永远是空 ⇒ **自动恢复从来没生效过**。
    - ⇒ 修法：`unwrapJsResult(raw)`（`Index.ets`）——只在「看起来是带引号的 JSON 字符串字面量」时剥一层（合法载荷以 `{` 开头，不会误判），最多剥两层。**任何消费 `runJavaScript` 返回值的代码都必须先过它**（现用于：全量拉取、键列表、单键取值、生命周期检查四处）。
    - ⚠⚠ **我犯过的错（别再犯）**：看到「键清单为空」就断言「壳侧求值上下文看不到页面的 DOM Storage」，并据此把整条链路改成「页面推」。**那个结论是错的** —— 键清单为空只是「没解包」的副作用。教训：诊断串里出现「长度很大却内容不符」这种自相矛盾的组合时，**先把包装 / 编码层查清楚**，别急着换架构。（推送这条路本身没问题且不依赖返回值语义，故保留为主路径；拉取修好后作兜底。）
  - **主路径 = Web 侧分片推送**（`fishnote://snapshotPut`，`app/src/lib/shellAutosave.ts` 的 `pushSnapshot()` → 壳侧 `handleSnapshotPut()`）：
    - 页面用 `buildSnapshotPayload()` 拼出与拉取路径**完全同构**的载荷（`{"__k":[键名...],键名:值...}`），按 **8K 原文**切片，逐片 `shellBridge('snapshotPut', {seq,total,len,stamp,data})` 并等回执；壳侧集齐后校验 `len`、再走**完全相同**的 `writeSnapshotFile` + `writeCloudBackup`（所以脱敏/上云/指纹一行都没改）。
    - ⚠ **必须在码点上切片**（`Array.from` + 累积），绝不能让代理对跨片 —— 否则 `encodeURIComponent` 遇到落单代理直接抛 `URIError`（笔记里带 emoji 就会踩到）。
    - ⚠ **每片各自 `decodeURIComponent` 一次，然后纯字符串拼接**（壳侧 `buf.parts[seq] = decoded` + `out += parts[i]`）。**不要**「拼接后再整体 decode 一次」：载荷里本来就可能含裸 `%`（例如正文写 `100%`），二次 decode 会抛 `URIError: URI malformed`（写这条测试时我自己的 mock 就先踩了一次，反而证明了这条约束是真的）。
    - 壳侧有 `PUSH_BUFFER_TTL_MS`（半截缓冲 2 分钟过期）、`PUSH_MAX_CHUNKS=900`（与 Web 侧 `MAX_CHUNKS` 对齐）、`len` 长度校验（宁可报错也不写半截数据）与 `push-len-mismatch`/`push-bad-payload` 两个 stage。
    - ⚠ **`__err` 非空 ⇒ 整份载荷作废**：拉取脚本若自身抛异常（读不到 storage）会同时给出 `__len=-1` 与真实异常串，此时**绝不写半截数据**（部分键的快照比没有快照更危险）。这也是 `__len`/`__sample`/`__err` 三条现场事实存在的理由 —— 它们把「存储真空」/「前缀不对」/「这个上下文读不到 storage」区分开。
    - 两条路互为兜底：Web 侧推送失败会回退壳侧拉取；壳侧周期拉取在 `lastPushAt` 处于 2 个周期内时**主动让路**（避免同内容被写两次）。
  - **`writeSnapshotFile` 返回槽位号**（-1 = 失败）。⚠ **0 是合法槽位**，判断必须用 `slot >= 0`；写成 `if (writeSnapshotFile(x))` 会让「写到槽位 0」被当成失败、连带 `writeCloudBackup` 都不执行。tmp+rename 失败会降级直写（`lastWriteVia='direct'`）。
    - **内容判重（`payloadSig`，`lastWriteVia='dedup'`）**：载荷与上一次完全相同就不再占新槽位。有了「推 + 拉」两个写入者，同一分钟内写两次是常态；不判重会把「滚动 5 份」的时间跨度吃掉一半（用户反复切后台时更明显）。
  - **Web 侧的第二条触发路径**（`app/src/lib/shellAutosave.ts`，`App.tsx` 启动时 `startShellAutosave()`）：壳内才生效，20s 首拍 + 每 5 分钟 + `pagehide`/`visibilitychange→hidden` 调 `snapshotNowFromWeb()`。壳侧 `onPageEnd` 的自动恢复也改成了 `try/finally` —— 恢复里的桥调用即使超时也不能吞掉那次基线快照。
  - ⚠ **自动快照挡不住卸载重装**：`filesDir` 在应用沙箱内，卸载会连它一起删除；同理 `harmony/build-profile.json5` 里换签名配置（两张证书切换）通常也要求先卸载 ⇒ 数据全丢。能跨装的备份只有两条：**手动「导出 JSON」**（`fishnote-backup-YYYYMMDD.json`，经 `DocumentViewPicker` 存到用户选的目录）与**下面的华为云空间备份**（前提是用户开了系统云备份开关）。排查「数据丢失能否恢复」时的顺序：① 问用户有没有开过「设置 > 云空间 > 云备份」，有则在设置页看「华为云空间备份」区；② 找有没有导出的 backup JSON；③ 现装应用里点「本地快照 → 刷新」看还有没有槽位；④ 都没有就是真没了（本机 `grep -rl contentMarkdown --include=*.json` 也确认过 VM/共享盘上没有导出文件）。
- **华为云空间备份（2026-09-13 落地，两条互补路径 —— 别把它们的「可见性」搞混）**：`filesDir` 与 localStorage 都随应用沙箱走，**只有上云的数据能扛住卸载重装 / 换机 / 设备丢失**。鱼记同时接了两条路，载荷同源同内容（都由 `Index.ets` 在每次写快照成功后刷新）：
  - **① 系统「备份恢复框架」**（`ets/backup/BackupExtension.ets` + `resources/base/profile/backup_config.json` + `module.json5` 的 `extensionAbilities`，三处缺一不可）：华为云空间的**云备份**、数据克隆、换机迁移共用这套框架；`allowToBackupRestore` **默认 false** ⇒ 不接入就根本进不了用户的云备份。载荷 `filesDir/fishnote-cloud/latest.json`（单文件，不是快照目录：体积 1/5 且恢复源唯一）。⚠⚠ **它在「设置 > 云空间」里不会产生任何应用级开关** —— 用户看不到「鱼记」条目是**正常现象**，不是配置错误。官方文档里「在设置-云空间内即可看到应用开关」这句话**只**出现在 `cloudStructuredDataSyncEnabled`（端云同步）与 `cloudFileSyncEnabled`（端云文件协同）两处。备份调度权在系统（典型：熄屏 + 充电 + WLAN），应用无法主动触发。
  - **② 端云文件协同**（`harmony/AppScope/app.json5` 的 `cloudFileSyncEnabled: true`）：写进 `context.cloudFileDir`（= `/data/storage/el2/cloud`）的文件由系统**自动上云**，**并且会在「设置 > 云空间」里出现鱼记的同步开关**（这是唯一会出现鱼记条目的地方）。载荷 `cloudFileDir/fishnote/latest.json`，与 ① 同源同内容。生效条件（官方《端云文件协同适配指导》）：系统 ≥ HarmonyOS 6.0.0.115、云空间 ≥ 6.0.0.300、SDK API 21 Release+，老设备上该字段被忽略、功能降级为仅本地。是否已上云用 `fs.statSync(path).location` 判断：**1=仅本地 2=仅云端 3=本地+云端，本地新建文件上云成功后为 3**。
  - **不可能直接备份 localStorage**：DOM Storage 在沙箱 **cache** 目录，而 `includes` 白名单只允许 `database / base/files / preferences / distributedfiles`，无 API 可改 Web 数据落盘位置——所以必须靠壳侧桥先导出到 `filesDir`。
  - **「② 尚未写入云空间目录」的定位法（2026-09-13 晚）**：`cloudStatus` 多回一个 `write`（`CloudWriteDiag`：`at/latestOk/syncOk/syncDir/bytes/err`），设置页在 ② 没有文件时直接把原因写在下面。判据链：`sync.supported === true` ⇒ `cloudSyncDir()` 拿到了 `cloudFileDir` ⇒ **`shellContext` 一定不是 undefined**（否则 `cloudSyncInfo()` 会报 `supported:false`，界面显示的是「本机不支持端云文件协同」）。所以「`supported:true` + `exists:false`」只有一个可能：**`writeCloudBackup` 从未被调用过**，而它只由 `snapshotWebStorage` 成功写盘后触发 ⇒ 问题必然在**本地快照那条链路**上，不要再去查云空间的配置。`write.at === 0` 就是这一判据的机器可读形式。
  - **恢复三条路**：① 启动自动恢复把云载荷当作**第二个恢复源**（判据同本地快照：载荷的 `sg-data-created-at` 早于当前值 ⇒ 换机/重装主场景）；② 设置页显式恢复（`fishnote://cloudRestore`，不做新旧判断）；③ `fishnote-state/cloud-meta.json` 存本机写入指纹（mtime/size/cat），该目录**刻意不在 includes 里** ⇒ 盘上文件与指纹对不上即「系统还原回来的备份」，设置页据此提示。桥：`cloudStatus` / `cloudRestore` / `openCloudSpace`（后者 startAbility `hicloud://cloudDrive/getInfo?path=MainActivity`）。Web 侧统一走 `app/src/lib/cloudBackup.ts`。
  - **备份范围**：与本地快照完全同源 = **全部 `sg-*` localStorage 键**（便签/笔记本、报告、对话、统计、设置、知识库、微信读书、IELTS/口语/词汇、番茄钟、专注、交互历史、自动记录 `sg-captures`）。体积大头是 `sg-captures` 里的 `screenshotThumb`（最多 12 张 512px JPEG base64）。
  - **上云载荷强制脱敏（`redactCloudSecrets`）**：抹掉 `sg-settings.state.ai.apiKey`——API Key 是可计费可冒用的凭据，不该随备份落到云侧；**本地自动快照保留完整内容**（本地恢复要能直接用）。脱敏失败（结构不符/解析失败）时**原样返回**，宁可少删也不能弄坏载荷。恢复后 `App.tsx` 检测「provider 是 openai 但 Key 为空」会提示重新填写。
  - 排除的替代路线：端云同步（`cloudStructuredDataSyncEnabled`）要求数据在 ArkData RDB 且需 AGC 建容器/逐字段配类型/开发→生产两套环境（字段部署后不可改）——数据全在 localStorage，等于先重写持久层；Cloud Foundation Kit 的数据落在开发者云资源里，与「用户的云空间」不是一回事。
  - ⚠ **`purgeAutosaveDir()` 必须把两个云副本一起清**：云载荷与云同步副本都是启动自动恢复的来源，只清 `fishnote-autosave` 的话，用户点完「清空全部数据」重启后旧数据会倒灌回来，清空形同虚设。
  - ⚠ **注入脚本是字符串拼装的 JS，`tsc`/`build` 查不出其中的语法错误**：三段模板串里 `if` + `for` 用 `}}` 收、`try` 用 `}` 收，`mark` 变量插在 for 与 try 之间时最容易漏 `try` 的 `}`。改完用 node 以 mock 的 `localStorage`/`location` 求值一遍再提交（历史上真踩过：漏一个 `}` 让**既有本地快照自动恢复**一起 `Unexpected token 'catch'`）。同理 `redactCloudSecrets` 这类「catch 里返回原文」的脱敏函数必须用**真实持久化信封**跑一遍正/负用例，确认它真的删掉了、且没弄坏其余字段 —— 静默失败就是密钥泄露。
  - ⚠ ArkTS 侧本 VM 无法编译验证；真机验证需两台设备（官方给的路径是「数据克隆」应用）。完整细节见 `docs/harmonyos-shell-guide.md` 第 12 节。
- `harmony/entry/src/main/ets/pages/Index.ets` — ArkWeb 壳主页面：
  - 用 `file://` + `setPathAllowingUniversalAccess` 加载 `resfile/webapp/index.html`（`resource://rawfile` 有 CORS 限制，子资源会被拦截，不要改回 rawfile）。
  - `javaScriptProxy` 注入 `window.fishNoteShell`（saveFile/startMoving/setDarkMode）。
  - `onLoadIntercept` 处理 `fishnote://` scheme 桥：webSearch / weread / openExternal / pickFiles / pickDirectory / openFolder / openFile；`onShowFileSelector` 接管 `.json` 备份导入。
  - `domStorageAccess(true)`、`darkMode(WebDarkMode.Auto)`、`zoomAccess(false)`。
- Vite：`base: './'`（兼容 `file://`）、`@` alias → `./src`、dev 代理 `/weread-proxy` -> `https://i.weread.qq.com`、`manualChunks` 拆分 vendor。`plugin-inspect-react-code` 仅在 dev server 启用。
- TypeScript：`erasableSyntaxOnly: true`（禁止 enum/namespace）、`verbatimModuleSyntax: true`（必须 `import type`）。
- **微信读书 Skill 版本与更新机制**：网关按请求体 `skill_version` 做硬闸门——低于官方最新版即回包 `upgrade_info` 要求升级（旧实现只把 `message` 抛成错误，刷新因此永久失败）。现在版本唯一真源是本地包 `sg-weread-skill` 里 `SKILL.md` 的 front-matter `version`（未安装时回落内置 `BUNDLED_SKILL_VERSION`，`app/src/lib/wereadSkill.ts`）。手动更新 = 设置页「检查并更新」/ 读书页升级横幅；自动更新 = `syncAll` 前 12h TTL 预检 + 网关报 `upgrade_info` 时兜底升级并重试一次（`app/src/lib/wereadSkillUpdater.ts`）；**更新失败一律沿用本地旧版本、绝不阻断同步**。CDN 无 CORS，壳内下载走 `fishnote://wereadSkill` 原生桥，dev 走 Vite `/weread-skill-proxy`。完整设计见 `docs/weread-skill-update.md`。

## Conventions

- **Web 端每次修改完成后必须运行 `bash scripts/sync-webapp.sh` 同步产物到鸿蒙壳**，不要遗漏。这是硬性要求，适用于所有 Web 端改动（代码、样式、组件等）。
- 代码注释与 UI 文案使用中文；新代码保持一致。
- 不使用 `enum` / `namespace`；类型导入必须写 `import type`。
- 新 store 持久化 key 使用 `sg-` 前缀，并通过 `createThrottledStorage()` 包裹，不要直接写裸 `localStorage` 做主要状态。
- 新增 AI 能力时扩展 `AIProvider` 接口并在 mock/openai 实现，页面层只依赖 `getAIProvider()`。
- 主题/设计系统使用 `index.css` + `tailwind.config.js` 中的语义 token 与字号/圆角标尺；不要随意引入任意值（如 `text-[13px]`）或重复自定义 token。
- 自建日历 `app/src/components/shared/DatePicker.tsx` 的交互契约：面板 `z-[300]`；打开时按视口空间自动翻转（下方放不下就往上、右侧越界就右对齐）——否则贴着页面底部的触发器展开后下半部分落到视口外，那一半日期鼠标根本点不到；日期格/月份切换/「今天」用 `onPointerDown` 生效、`onClick` 只兜键盘（`e.detail === 0`），避免被外层弹窗的 click 链路或 ArkWeb 合成事件时序吞掉；`useClickOutside` 会忽略 `!target.isConnected` 的目标（节点被同轮重渲染替换时不算「点外面」，否则在弹窗里选日期会把整个弹窗关掉）。
- 不要读取 `design.md`（不在仓库中；注释里引用它时忽略）。
- **设置页的排查信息一律收进折叠区**（`controls.tsx` 的 `DiagPanel`，如「数据管理」的「链路诊断」、「自动记录」的「后台采集诊断」），界面默认只留「结论 + 数字」：链路版本戳、存储自检、`lastStage/lastErr`、胶囊窗口矩形、原生计数器这类现场事实平时是噪音、出事时是唯一能定位的证据 —— **别删，折叠**。只有「装的应用不是最新构建」这种会让人白查一轮的信号才常驻在折叠区外。用户可见说明保持一两句，实现细节（保活顺序、错误码语义、权限名）放折叠区或注释。
- 不要在 `harmony/entry/src/main/resources/resfile/webapp/` 下手改：它是构建产物（gitignored），由 `sync-webapp.sh` 生成。
- **页面进入动效规范（2026-10-27，唯一真源 `app/src/lib/motion.ts`）**：全应用只有一种「进了一页」的语言，参数不许在页面里另写。
  - **舞台**（`Layout.tsx` 用 `stageKey` 包住 `<Outlet />`）：整页上浮 8px + 淡入，220ms expo-out（`PAGE_ENTER`）。`stageKey = pathname.split('/')[1]`，所以**每次切一级路由都重播**，页内视图切换（`?id=` / `?archive=1` / `/reading/:bookId`）不重播。旧页瞬时卸载，不做交叉淡出/退出动画。
  - **页内（可选、受控）**：只许 `y` + `opacity`，位移 ≤8px、单元素 160ms、40ms 一阶、最多 4 阶（最晚 280ms 收完）——直接 `{...innerEnter(step)}` / `innerDelay(step)`。**禁止 x 方向位移**（左右滑动是「层级位移」语义，与「进页」冲突），也禁止页内 spring 入场。
  - **不属于本规范的动画别动**：图表绘制/圆环充能/数字滚动/热力格/列表增删、抽屉与弹窗进出、hover/拖拽反馈，它们各自的既有参数保持原样。
  - 换页一律瞬时 `window.scrollTo(0, 0)` 回顶（`Layout.tsx` 里做）；有 hash 锚点时让路给页面自己 `scrollIntoView`。
  - ⚠ 舞台的 `transform` 会在入场窗口期（220ms）内成为页内 `position: fixed` 后代的定位基准 —— **「进入即显示的 fixed 常驻浮层」不能挂在页面子树里**（提到 Layout 层，或延后挂载，参考 `home/WelcomeBubble.tsx` 的 1200ms）。
  - `prefers-reduced-motion` 由 `App.tsx` 的 `<MotionConfig reducedMotion="user">` + `index.css` 的 CSS 兜底两层覆盖，不必在新动画里另写判断。

## Pitfalls

- **ArkTS 对象字面量规则（2026-10-28 DevEco 实编译，23 个错误的根因）**：① 对象字面量只能对应**显式声明的 class/interface**，`const out: Record<string, Object> = { ok: true }` 直接报 `10605038 arkts-no-untyped-obj-literals`（空 `{}`、带引号键的 `{ 'Content-Type': ... }` 反而可以）。拼 JSON 回包时**先声明 interface**，或改写 `out.err = ...` 式的显式字段赋值；interface 不支持 `out['err']` 索引访问。② `enum` 是 ArkTS 关键字：JSON schema 字段在原生侧叫 `enumValues: string[]`（由 `parseSchemaProperty` 把 Web 的 `enum` 映射过来），默认 schema 用工厂函数构造、不能嵌套字面量塞 `Record`。③ 这些错误 TypeScript `tsc` 查不出来（`tsc` 只做类型检查），只有 DevEco 的 ArkTS 编译器/`assembleHap` 会报，所以「本地 tsc 全绿」≠「能装」。

- `harmony/entry/src/main/resources/resfile/webapp/` 被根 `.gitignore` 忽略，克隆后不存在；必须先跑 `bash scripts/sync-webapp.sh` 再构建鸿蒙壳。
- `app/dist` 在当前虚拟机是指向 `~/.cache/fishnote/dist` 的符号链接；不要把它当普通目录提交/删除，也不要假设它一定存在。
- 项目位于 virtiofs 共享目录时 `npm install` 可能在 bin 链接阶段报 `EPERM`。已知绕过：把依赖装到本地盘（如 `~/.cache/fishnote/appdeps`）再把 `app/node_modules` 符号链接过去；参见 `.claude/settings.local.json` 与 `docs/harmonyos-shell-guide.md`。
- 虚拟机 + 真机共享网络：给用户预览地址时让 Vite 绑定 `0.0.0.0`，用 `hostname -I` 取局域网 IP，不要给 `localhost`/`127.0.0.1`。
- 不要移动 `main.tsx` 里的 `import './migrate'` 位置：它必须在任何 zustand store 水合之前执行。改动 `migrate.ts` 的 `DATA_VERSION` 会清空用户全部 `sg-*` 数据，只在确有破坏性 schema 变更时递增。
- Harmony 壳不用 BrowserRouter：`file://` 下必须保持 HashRouter。
- ArkTS 侧代码在当前环境无法用 DevEco/hvigor 编译验证；改动 `harmony/` 后必须由用户在 DevEco Studio 构建，不要声称已通过原生构建验证。
- 项目无测试框架，不要假设有 `npm test`；也不要为临时改动引入整套测试脚手架（除非用户明确要求）。
- virtiofs 下文件写入工具的「临时文件 + 原子 link」策略在**新建**文件时可能报 `EPERM ... link`（编辑已有文件不受影响）；此时改用 bash heredoc（`cat > path << 'EOF'`）创建，再正常 edit。
- 自动记录（截屏采集）的平台硬约束，改动 `lib/captureCollector.ts` / `lib/screenCapture.ts` / `Index.ets` 前必读：
  - ✅ **`screenshot.capture` 就是「全屏截图」，与遮盖/前后台无关（2026-09-13 更正，仓库此前写错了）**：官方 `@ohos.screenshot` 原文「获取屏幕**全屏**截图…**只能截取全屏**」，可按 `CaptureOption.displayId` 指定屏幕；错误码仅 `201`(权限) / `401`(参数) / `801`(设备·形态不支持) / `1400003`。**文档里没有任何「本窗口被遮盖 / 必须在前台」的前置条件** —— 它截的是 display 的合成结果，不是本应用窗口。所以**「后台定时截屏记录用户在其他应用里的工作」是成立的**，这正是自动记录能在后台工作的基础（用户实测也确认「之前一直都可以」）。
    - ⚠⚠ **历史误判（教训，不要再犯）**：本文件曾断言「`screenshot.capture` 在鱼记被完全遮盖时返回 `1400003`（经验值）」，并据此推出「后台记录结构性不可达，只能拍到鱼记自身窗口」「必须改用录屏」。**两个结论都是错的。** `1400003` 的官方语义是「屏幕管理服务没有正常启动 / 底层图形图像合成渲染异常」，处理建议「稍候重试，或重启设备」——属**瞬时**故障，典型诱因是熄屏、休眠、合成服务抖动。把「某次观察到 A 与 B 同时出现」写成「B 导致 A」并当成仓库事实，会让后续设计全建在错的根因上（本次代价：白做了一整套 Native 录屏方案）。
    - `screenshot.pick` 是另一回事：非 2in1 返回 801，2in1 上是**需要用户框选的交互**，绝不能进后台/定时/启动链路。
  - **失败时不要用「应用内快照」顶替整屏截图**：`captureScreenWithMeta()` 只在 `801`（设备本就不支持）时才退到 `captureViaComponent()`；`201` / `401` / `1400003` 一律返回 `placeholder`，由上层丢弃这一拍并把错误码暴露在诊断行。理由：拿鱼记自己的窗口冒充整屏记录，会让 Vision 去描述鱼记界面、却把摘要挂到「用户当时在做什么」上 —— 那正是「摘要千篇一律 / 分析全部异常」的成因之一。
  - ⚠⚠ **`screenshot.pick` 绝不能出现在自动链路里（2026-09-13 真机现象实证）**：它曾是 `captureScreenWithMeta()` 里 `screenshot.capture` 失败后的第二回退，而 `App.tsx` 启动时无条件跑 `runStartupCheck()` → `captureScreen()`。于是**重装后首次打开应用就会弹出系统「选择截屏区域」框选 UI**（新装设备 capture 权限还没授予 ⇒ 报 201 ⇒ 落到 pick）。现在 `captureScreenWithMeta()` 已彻底移除 pick 分支，pick 只经 `capturePickManual()`（`fishnote://capturePick`）+ 设置页「框选截屏」按钮由用户显式触发。**任何自动/定时/启动链路都不要把它加回来。**
  - **长时任务类型（2026-09-13 修正，官方 API 参考实证）**：`MODE_DATA_TRANSFER`(1) 有硬规则「进度长时间（首次更新超过 **10 分钟**）未更新即取消」，对应 `ContinuousTaskDetailedCancelReason.SYSTEM_CANCEL_DATA_TRANSFER_NOT_UPDATE = 12`，且更新进度的通知必须是**实况窗**。原实现用 DATA_TRANSFER 却从不更新进度，且**每 15 分钟才续签一次 ⇒ 每轮必然有约 5 分钟采集空窗**。正解是 2in1/PC 用 `MODE_TASK_KEEPING`(9)（计算任务，**无进度约束**，2in1 无需 ACL；非 2in1 需 `KEEP_BACKGROUND_RUNNING_SYSTEM` ACL，失败才降级 DATA_TRANSFER）。`module.json5` 的 `backgroundModes` 必须同时列出 `["taskKeeping","dataTransfer"]`，否则申请报「bgMode 无效」。降级路径把续签压到 **8 分钟**（< 10 分钟阈值）。
  - **`continuousRunning` 这种进程内布尔量在系统收回长时任务后不会自己变 false**（进程是被挂起而非被杀）。必须靠 `backgroundTaskManager.on('continuousTaskCancel')`（API 15+）才拿得到真相；`on('continuousTaskSuspend'/'continuousTaskActive')`（API 20+）注册后系统**首次**判定「未执行业务」只会暂停而非直接取消，更温和，值得一并注册。用户主动取消（`USER_CANCEL` / `USER_CANCEL_REMOVE_NOTIFICATION`）时不要再自动拉起。
  - **系统休眠/挂起恢复必须由原生侧自愈**：后台期间 ArkWeb 的 JS 是冻结的，Web 侧看门狗那时根本跑不了 —— 这就是「后台停了、直到手动切回前台才恢复」的机制原因。`Index.ets` 用两条网识别唤醒：采集 tick 迟到 > 2.5 个周期、看门狗 tick 迟到 > 150s；`EntryAbility.onForeground` 经 `AppStorage('fishAppForeground')` 通知页面再补一次。
  - **原生侧必须把截图压成「最长边 1568 的 JPEG」再交给 Web**（`packCaptureDataUrl`）。全屏 PNG quality100 的 base64 有 3–8MB：① `runJavaScript` 推这么大字符串过桥极慢、后台经常推不进去；② 后台补传队列（`PENDING_CAPTURE_MAX = 30`）会堆到上百 MB，是后台进程被系统回收的头号嫌疑；③ Web 侧调 Vision 前本来就要缩到 1568px。`PixelMap.scale(x, y)`（API 9+，Promise 版）可用于缩放，失败时回退原尺寸 JPEG。
- **Vision 失败必须重投同一张图，不能一次失败就落兜底摘要（2026-09-13 真机实证）**：真机偶发 `TypeError: Failed to fetch`（网络抖动 / 网关瞬时不可达），旧实现一次失败就写「⚠ 未分析画面 · Failed to fetch」，那张图的画面信息就**永久丢了**（原图不落库，只留 512px 缩略图，事后无法重放）。
  - 实现在 `captureCollector.ts` 的 `isVisionRetryable()` + `analyzeVisionWithRetry()`：3 次尝试、退避 1.5s/5s，**每次重新 `enqueueAI`**（退避期间把串行队列让给别的任务，而不是干等）。
  - 判定顺序**必须先看 HTTP 状态码再看文本**：错误信息里带供应商原始响应体，正文可能恰好含「网络」等字样，先跑通用文本匹配会把 400/401 误判成可重试。可重试 = 408/425/429/5xx、`Failed to fetch`/NetworkError/超时、网关返回非 JSON（HTML 错误页）；**不可重试** = 400/401/403/404/413、「Vision 返回空正文」（多半是推理 token 用尽）。
  - `VISION_RETRY_BUDGET_MS = 60s` 是**单张图的重试总预算**：Vision 单次硬超时 45s，若无预算约束，一张图最坏占 2 分多钟，而采集间隔只有 30/60s ⇒ 队列越排越长、整条记录时间轴跟着后移。所以「快速失败跑满 3 次、慢性超时只再试一次」。实际尝试次数落在 `details.visionTries`，设置页告警会显示「已重投 N 次仍失败」。
- **`startedAt` 必须是本条自己的采集时刻，不能用「上一条的结束时间」（2026-09-13 真机实证）**：真机现象是**补传回来后整批记录显示同一个时间**，看着像「这些图是同一时刻一起去处理的」。根因：`startedAt = lastCaptureAt ?? nowIso`（链式区间），而补传队列是**一次回推 N 条**（间隔 `PENDING_FLUSH_GAP_MS = 150ms`），每个 `processAndStore` 一进来就 `await toVisionImage` 让出控制权 ⇒ N 个调用全都读到同一个**批前**的 `lastCaptureAt`。现已改为 `startedAt = endedAt = 本条 ts`（点时刻，UI 上就是「屏幕确实长这样的那一刻」），`lastCaptureAt` 整个删掉。
  - 附带澄清：**它们并不是一次性发给模型的**。Vision 全程走 `enqueueAI` 全局串行队列，仍是一张一张处理；「看起来一起」纯粹是时间戳被写成同一个 + 补传时集中入库造成的错觉。
  - 顺带说明：卡片/详情排序与显示都用 `startedAt`（`CapturePreviewDialog`），`createdAt` 是入库时刻（补传场景会明显晚于采集时刻），**不要拿 `createdAt` 当展示时间**。
- **Vision 「HTTP 200 但正文为空」的诊断顺序**（`openaiProvider.analyzeScreenshot`）：先看 `finish_reason`，再看 `message.reasoning_content`，最后看 `usage.completion_tokens_details.reasoning_tokens`。推理型模型（MiMo / o 系 / R1 类）会把 token 先烧在 reasoning 上，`max_tokens: 1000` 时正文直接写不出来 —— 所以上限设为 `VISION_MAX_TOKENS = 2048`，且正文空而 `reasoning_content` 有内容时直接采用后者；`finish_reason === 'length'` 则抛出「token 全用在推理上」的明确错误。兜底摘要必须显式标注「⚠ 未分析画面 · 原因」，**不要**按 app/title 关键字拼出「正在 X 中处理「Y」相关任务」这种完整句式伪装成真实记录。
- **不要向 Vision 谎报「当前活跃应用」**：`lib/focusTracker.ts` 只跟踪应用内路由，且 `flush()` 绑定 `pagehide`/`beforeunload` 会清空焦点，而 `setFocusKey` 只在**路由变化**时调用 —— 所以 `focus.key` 在不换页时永久为 null，回落到 `deriveRoute()` 只会得到鱼记自己的路由（`deriveRoute()` 已去掉 `#/settings#capture` 这类二级锚点残留）。焦点未知时应当**不传** `app`/`windowTitle`，让 prompt 退化成「请分析这张屏幕截图」，而不是把 Fish Note 自己的路由和 `document.title` 当作【当前活跃应用】喂给模型。
- Web 侧保活状态机（`captureCollector`）的两个历史 bug：① `restartCollector()` → `stopCollector()` / `enterNativeMode()` 都会把 `degradedStreak` 清零，使自愈计数永远停在 1、`'dead'` 分支实现上不可达（表现为 15s 一轮无意义 stop/start churn）—— 自愈路径必须用 `stopCollector(true)` 保留计数，只在真正收到心跳或用户手动重启时归零；② `lastNativeHeartbeatAt === null` 同时表示「刚启动」和「重启后仍无心跳」，宽限期永不结束，需另存 `nativeModeStartedAt` 作基线。另外回前台时先 `fetchNativeState()` 问壳侧真实状态，能自证健康就只重置基线、不盲目重启。
- **录屏采集（原 B 方案）已于 2026-09-13 整体移除 —— 不要再加回来**：它当年被引入，是为了绕开「鱼记窗口被其他应用完全遮盖时截不到画面」这个**后来被证伪的**前提（见上一条 `screenshot.capture` 更正）。原实现 = `harmony/entry/src/main/cpp/`（CMake + `napi_init.cpp`，模块名 `fishcapture`，`OH_AVScreenCapture` 的 `OH_ORIGINAL_STREAM` + `OH_VIDEO_SOURCE_SURFACE_RGBA` → `AcquireVideoBuffer()` 取帧）+ `ets/capture/ScreenRecordCapture.ets` + `libfishcapture.so` 依赖 + `externalNativeOptions` + scheme `startScreenRecord/stopScreenRecord` + Web 侧 `sg-capture-record-enabled` 开关 + `NativeKeepaliveState.recording/record*` 诊断字段 + `audioRecording` 长时任务类型（含 `module.json5` 的 `backgroundModes`）。**全部已删除**。
  - **移除原因（用户实测判定）**：系统在录屏会话期间会压低**显示**帧率（不是采集帧率），整机肉眼可见变卡，不可接受。⚠ 注意这条与官方 `OH_AVScreenCapture_SetMaxVideoFrameRate` 文档口径（60FPS 是**上限**不是下限）不冲突但也**不能相互证伪** —— 官方讲的是采集流上限，用户讲的是整机显示帧率，以用户实测为准。
  - ⚠ **删掉录屏不影响整屏采集（更正上一版的说法）**：整屏单帧截屏一直由 `screenshot.capture` 提供，与录屏无关 —— 录屏当年只是为了绕开一个**不存在的**遮盖限制。两者在 display 合成正常时等价（都是「取当前整块屏幕」），合成异常时录屏同样取不到。熄屏/休眠造成的空窗由「休眠恢复自愈 + 下个采集周期重试」覆盖。若哪天真的需要「每秒多帧」的连续画面再考虑引入录屏，但必须接受显示帧率下降的代价（用户已明确不接受）。
  - 保留件：`ets/capture/ImagePack.ets` 的 `packCaptureDataUrl`（截图链路仍在用，**不要一起删**）。NDK 仍在共享盘 `/mnt/linux_share/ohos-ndk/`；本 VM 的 clang 跑不起来（`mallinfo2`/`arc4random` 符号解析失败），Native 代码只能由用户在 DevEco 里编译验证。
- **「前台锚」置顶小胶囊（2026-09-13 落地，`ets/window/FloatCapsule.ets` + `ets/pages/FloatCapsule.ets`）**：治的是「切走就不记录、切回来才继续」的**根因**——ArkWeb 的 JS 在应用进程退至后台时被冻结，采集定时器随之停摆。官方进程前后台判定规则是「**进程中存在任何前台状态的 UIAbility/UIExtensionAbility 或可见窗口，则认为进程状态为前台**」，而全局悬浮窗（`window.WindowType.TYPE_FLOAT`）具备「应用主窗口与其 UIAbility 退至后台后仍在最前显示」的能力且层级高于所有应用主窗口/子窗口 ⇒ 胶囊可见 = 进程前台 = JS 不被冻结。
  - 生命周期：`startNativeCollector` 里**预创建但保持隐藏**（创建窗口通常要求调用方在窗口前台，退后台后再建有失败风险）；退后台才 `showWindow`，回前台 `minimize()`（见下，全局悬浮窗没有 `hideWindow`）。**两路触发互为兜底**：① 原生 `EntryAbility.onBackground/onForeground`（经 AppStorage `fishAppBackground/fishAppForeground` 通知页面）② Web 侧 `visibilitychange` 上报 `fishnote://setPageVisible`。2in1 上窗口被遮挡时 UIAbility **未必**进入后台（见官方《不同设备 UIAbility 生命周期的差异化行为》），所以第 ② 路不能省。
  - **停止采集后拆除胶囊有 30s 宽限期**（`CAPSULE_TEARDOWN_GRACE_MS`）：Web 侧 `restartCollector()` 是「stop → 300ms → start」，stop 时立刻销毁会让胶囊每轮自愈闪一下。
  - ⚠ **全局悬浮窗没有 `hideWindow()`** —— `Window` 上不存在该成员，写了就是编译期硬错（`10505001 ArkTS Compiler Error: Property 'hideWindow' does not exist on type 'Window'`）。正解是 `minimize()`：官方接口说明「当调用对象为主窗口时，实现最小化功能…**当调用对象为子窗口或全局悬浮窗时，实现隐藏功能，可以使用 `showWindow()` 进行还原**」。所以隐藏用 `minimize()`、还原用 `showWindow()`。
  - **开关语义（2026-09-13 补，用户要求）**：胶囊是**功能级开关**（Web 侧 `sg-capsule-enabled` 默认开，壳侧 `capsuleFeatureEnabled`），不是「点一下显示一次」——打开后壳侧在 `startNativeCollector` 里预建、**应用一退到后台自动出现**、回前台自动收起，用户不需要任何手动操作。设置页原来的「测试显示 / 隐藏」两个按钮已改为 Switch + 一个「立即验证」（仅为当场验证 ACL，不必等一个后台周期）。
    - 传值有两条路：① 随 `fishnote://startNativeCollector?sec=..&capsule=0|1` 一起下发（避免「已关闭却又先建出来再销毁」的闪烁）；② 单独切开关走 `fishnote://setCapsuleEnabled?on=0|1`（`handleSetCapsuleEnabled`：开 ⇒ 采集在跑才预建；关 ⇒ 直接 `stopCapsule()` 销毁）。关掉等于放弃后台持续记录，`showCapsuleOnBackground()` 与 `startCapsule()` 都会短路。
    - 壳侧状态经 `getKeepaliveState` 的 `capsuleEnabled` 回报，设置页据它把诊断行显示成「已按你的设置关闭」而不是误报「未创建」。
  - **拖动必须自己实现（2026-09-13 补）**：全局悬浮窗**没有标题栏**（`decorEnabled` 是子窗口的概念），系统不会替它实现拖动。唯一可用的官方能力是 `Window.startMoving()`（API 14+，官方原文「自由窗口状态下，对系统窗口、应用主窗口、应用子窗口、**全局悬浮窗口**和模态窗口生效」），但它有硬性前提：**必须在本窗口的 onTouch 回调里、事件类型为 `TouchType.Down` 时调用**才有移动效果 —— `PanGesture` / `onClick` 都不行（`window-layout` 原文）。所以胶囊页把 `onTouch` 只挂在左侧那个「≡」抓手上，右侧状态区用 `onClick` 打开鱼记：两者各管各的，不必做「轻点 vs 拖动」的手势判别（也就**不依赖能否收到 Up 事件**，实现最稳）。`stopMoving()`（API 15+，返回 Promise）在 `TouchType.Up/Cancel` 时兜底调一次，顺便用 `getWindowProperties().windowRect` 记下新位置（`capsuleX/capsuleY`，隐藏/销毁时也记），下次重建沿用而不是跳回右下角。
  - ⚠⚠ **四角黑框的正解是在「窗口」这一层设圆角（2026-09-13 真机实证）**：页面里给 Row 设 `borderRadius` 只把**内容**裁圆，窗口本身仍是矩形，四角露出窗口底色（黑）。必须调 `win.setWindowCornerRadius(vpToPx(CAPSULE_RADIUS_VP))` —— 官方 `getWindowCornerRadius()` 说明写的就是「获取**子窗或全局悬浮窗**的圆角半径」，`window-appearance` 指导里也直接给了 `floatWindowObj?.setWindowCornerRadius(val)` 的悬浮窗示例。页面 `borderRadius` 与窗口半径取同值（24vp = 高度一半 ⇒ 两端全圆）。
  - ⚠⚠ **窗口 API 收 px，ArkUI 布局用 vp —— 单位错位会让胶囊文案被截成「自动…」（2026-09-13 真机实证）**：`window.resize()` / `moveWindowTo()` 的参数单位是 **px**，而 `width/padding/fontSize` 默认是 **vp/fp**。旧代码把同一套 vp 数值直接当 px 传，于是 `densityPixels = 2` 的二合一上窗口实际只有 104vp 宽 ⇒ 状态文案只剩「自动…」。现在尺寸以 vp 声明（`CAPSULE_WIDTH_VP = 184` / `CAPSULE_HEIGHT_VP = 48`）并经 `vpToPx()`（读 `display.getDefaultDisplaySync().densityPixels`）换算，同时把窗口实际生效的矩形经 `getCapsuleRectText()` 报给设置页诊断行（形如 `368x96@120,900 px`）——**排查这类问题时先看这个数字，比猜布局快**。
    - **宽度只放三样东西**：抓手 + 状态点 + 一句状态（`记录中 · N`，见 `Index.ets` 的 `updateCapsuleStatus`）。`Window` 是带黑底的矩形窗口，内容再宽只会让「胶囊 + 两侧黑边」更显眼 —— 用户明确嫌长，别再为了塞「打开」按钮把宽度加回去（打开已经改成点状态区）。状态区可用宽度约 110vp ≈ 9 个 12fp 汉字。
  - 其余窗口调用均为 Promise 重载且已对文档核过：`window.createWindow(config): Promise<Window>`、`setUIContent(path)`、`resize(w,h)`、`moveWindowTo(x,y)`、`showWindow()`、`destroyWindow()`、`startMoving()`、`stopMoving()`、`getWindowProperties().windowRect`。⚠ `showWindow()` 文档补充：「如果系统窗口、应用子窗口、模态窗和全局悬浮窗**没有完成页面加载**，直接调用该接口，窗口会处于前台但**不可见**」⇒ 必须 `setUIContent` 之后再 `showWindow`。
  - 诊断：设置页自动记录底部同时给出「开关状态 / 显示中（前台锚生效）/ 已就绪（退后台时自动出现）/ 已按你的设置关闭 / 未创建（原因）」+ 实际窗口矩形；开关旁边的「立即验证」按钮走 `fishnote://showCapsule` 当场验证权限与尺寸，不必等一个后台周期。
  - ⚠ **未在真机验证过「从后台 `showWindow()` 能否成功」**。若实测显示失败，降级方向是「常驻显示」——把 `startCapsule(!pageVisible)` 改成 `startCapsule(true)` 即可，功能仍成立（代价是用鱼记时胶囊也浮在角落）。
- **受限权限（ACL）：声明了就装不上，必须先拿到 AGC 下发的 ACL 授权（2026-09-13 真机实证）**：`SYSTEM_FLOAT_WINDOW`（全局悬浮窗）、`FLOAT_VIEW`（闪控窗）、`USE_FLOAT_BALL`（闪控球）、`CUSTOM_SCREEN_RECORDING`（录屏免隐私弹窗，本项目已不需要）、`VISIBLE_WINDOW_INFO`（枚举他应用可见窗口）**全部是受限权限**（system_basic + AGC 审核）。
  - ⚠⚠ **实测报错**：只在 `module.json5` 里声明 `SYSTEM_FLOAT_WINDOW` 就 Run，编译能过、**安装必挂**：
    `bm install failed → code: 9568289 / error: install failed due to grant request permissions failed`
    （`bm` 工具文档：9568289 = 权限请求失败导致安装失败）。官方《申请受限权限》原文：**「如果应用未申请相应的权限证书，却试图在配置文件中声明此类权限，将会导致应用安装失败。」**
  - **⚠ 我踩并必须记住的措辞陷阱**：自动签名文档里「未关联注册应用…**在调试签名时，不会强制校验配置文件中添加的 ACL 权限**」说的是**签名阶段 DevEco 不拦你**，**不等于设备安装时放行** —— Profile 里没有这条 ACL，设备照样拒装。别把这句读成「调试期免 ACL」。
  - **正确路径（两条，都要经 AGC）**：
    - **A. 关联注册应用的自动签名**：`File > Project Structure > Project > Signing Configs` → 勾选「Associate with registered application」（需登录，且 AGC 已有**同包名**应用，否则会提示「未查询到应用或应用冲突」）→ `Enable ACL Permissions` 添加权限（填 Module / Reason / When / Abilities）→ 提交申请。**审批完成前 AGC 会先下发一张有效期较短的临时 Profile**，用它即可签名安装运行；审批通过后换成正式 Profile。
    - **B. 手动签名**：在 AGC 申请带该 ACL 的调试 Profile（.p7b），配置到 Signing Configs。
  - **当前仓库状态（2026-09-13 晚更新）**：该权限**已正式声明在 `module.json5`**（上方保留了 9568289 的排错说明）。也就是说：现在 Run 若仍报 `9568289` ⇒ **Profile 里还没有这条 ACL**，回去走 A/B；若装上了但胶囊报 `201 Permission verification failed ... TYPE_FLOAT CheckCallingPermission failed` ⇒ 安装的构建里**没有**这条声明（旧构建）或 ACL 没真正下发。`201` 与 `9568289` 是这条链上仅有的两个错误码，分别对应「运行期无权限」和「安装期无证书」，别混。
    - 判据：`harmony/entry/build/default/intermediates/merge_profile/default/module.json` 里有没有 `SYSTEM_FLOAT_WINDOW` —— 它反映**上一次真正构建出来**的 Profile，比看源码更可信。
  - ⚠ **上架必驳**：官方给 `SYSTEM_FLOAT_WINDOW` 的开放场景是「多人视频通话、屏幕共享」，本用途不符。所以这块只应存在于调试构建。
- **对比：`CUSTOM_SCREEN_CAPTURE` 是开放权限**（`user_grant` / `normal` 级，PC/2in1|Tablet|Phone，API 14+），只要声明 + 运行时弹窗授权即可，**不走 ACL**。`screenshot.capture` 与 `window.getMainWindowSnapshot` 都用它。
  - **`window.getMainWindowSnapshot(windowId[], {useCache})`（API 21+，本项目尚未使用）**：走 **SessionManager**，而 `screenshot.capture` 走 **DisplayManager**（`1400003` 是 DisplayManager 的错误码）。文档明写「该接口在 **PC/2in1** 设备中可正常调用，在其他设备中返回 801」。权限同 `CUSTOM_SCREEN_CAPTURE`。局限：拿别人窗口的 `windowId` 需要 `VISIBLE_WINDOW_INFO`（受限，见上），所以只能截自己的窗口 —— 对「记录用户在其他应用里的操作」没有价值，别再把它当成 `screenshot.capture` 的替代品（后者本来就截整块屏幕）。
- **`OH_AVScreenCapture_SetMaxVideoFrameRate` 的 60FPS 是上限不是下限**（官方原文：「当入参设置超过60FPS，将以60FPS处理。不超过上限时，则按照实际入参值处理」），且「该接口应在录屏启动之后被调用」。⚠ 这条**只说明采集流没有被强行锁 60 帧**，不能推出「录屏不影响整机流畅度」——用户实测的正是后者（录屏期间整机**显示**帧率被压低）。别再拿这条文档去反驳用户的体感；录屏采集已因此整体移除。
- **记忆事件块 `tags` 必须走 `truncateTag()`（`app/src/lib/memory/tag.ts`），不要用 `truncateText(…, 12)`**：旧实现把标签硬切 12 码点且无省略号，`deepseek-harness`（16 字符）被切成 `deepseek-har`，用户报「tag 识别不全」其实不是模型问题而是落库截断（12 码点 ≈ 4 个汉字，英文项目名几乎必超）。现规则：上限 `TAG_MAX_LEN = 24` 码点 + 超长时在 `- _ . / 空格` 处回退（至少保留 60%），避免切出半个单词；prompt (`ai/memoryPrompts.ts`) 同步要求每个 tag ≤16 字、用完整名称。四个调用点（**漏一个就会复现「tag 识别不全」**）：`lib/memory/ai.ts` 的 `asStringArray(rec.tags, 4, TAG_MAX_LEN, truncateTag)`（段级 AI 草稿）、`lib/memory/aggregate.ts` 的 `pickTags()`（帧分析 entities → 自动块标签，**自动识别块走的是这条**）与 `mergeTags()`（合并）、`store/useMemoryStore.ts` 的 `dedupeStrings(…, TAG_MAX_LEN, truncateTag)`（编辑保存 / 合并）。标签 chip 的 `max-w` 也从 140px 提到 200px，否则 16 字符的英文标签会被 CSS 省略号二次截断。存量数据不会自动变长。
- AI 出网请求统一走 `app/src/ai/opencodeSession.ts` 的 `buildAIHeaders(baseURL, apiKey, scope)`，**不要**再手写 `{ 'Content-Type', Authorization }`。OpenCode 网关（`opencode.ai` / `*.opencode.ai`，如 `https://opencode.ai/zen/go/v1`）要求每个请求带稳定的 `x-opencode-session`（官方 Go 文档 "Where can I use it?"），缺失时直接返回 400 `MissingSessionID`。会话 id 按 scope 分桶持久化在 `sg-ai-session-<scope>`（自动记录用 `capture` bucket），浏览器 `fetch` 无法自定义 User-Agent（forbidden header），只能补这一个头。

## Maintenance

- 后续 agent 发现新的仓库专属命令、约定或坑时，直接就地更新本文件。
- 保持内容准确、简洁；删除已失效条目（例如早期 `AIProvider 7 方法`、`app/` 路由列表等已随功能扩展变化）。
- 本文件是给未来 agent 的快速上手入口；`docs/*.md` 可作深度背景，但不要复制大段文档进来。
