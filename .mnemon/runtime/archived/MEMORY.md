# MEMORY.md archive

Entries that left MEMORY.md at its limit while no Memory Space could take them, oldest first.

## 2026-10-27T16:15:04.907Z

Harmony 截屏 round3（2026-08-27）三处根治：①captureScreenWithMeta 链路升级 system→pick→component→placeholder，新增 captureViaPick()（screenshot.pick()，API12+，文档未声明权限要求、错误码仅 801/1400003，2in1 可用）——capture 报 201/801 时 pick 常能救回全屏（source='pick'，Web 当全屏成功）；②pushNativeCapture / Web __fishNativeCapturePush 弃用「err 含 1400003 即丢」改为仅丢 placeholder——原逻辑会把 component 回退证据也丢掉、自动采集整轮无记录；③201 且设置里已授权=进程内 token 未刷新，需杀进程重启应用（hilog 已加指引）；DevEco 重装会重置 user_grant 权限。Web CaptureResult.source 加 'pick'；设置页「最近捕获/手动 toast」对 system/pick 均显示 全屏✅。+round4（2026-08-28）：javaScriptProxy asyncMethodList 在部分设备返回 number 而非 string/Promise（ArkWeb 设备特定 bug），所有异步桥接改走 URL scheme（fishnote://xxx?req=...）+runJavaScript 回调（与 webSearch/pickFiles 同模式）；openPermissionSettings 修正：requestPermissionOnSetting 返回 denied 也视为弹窗已展示→true，错误码 12100011/12100012 亦成功，fallback 增隐式 Want；pushNativeCapture 移除多余 JSON.stringify；Web shellBridge<T>() 通用函数（reqId→__fishShellCb_回调→<a>导航→onLoadIntercept→runJavaScript→Promise，15s 超时）。文档 documents/active/harmony-url-scheme-round4-98fd8d83.md。
§
Harmony 截屏 round4（2026-08-28）+ round5（保活+UI修复）：round4：raw unknown+typeof 守卫；openPermissionSettings denied→true+隐式 Want fallback；pushNativeCapture 去 double stringify。round5：①Index.ets heartbeatTimer 30s push __fishNativeHeartbeat + keepaliveWatchdog 60s tick（失联重注册+15min 续签+requestSuspendDelay 泄漏修复）；②Web KeepaliveStatus（web/ok/degraded/dead）+ aiQueue.ts 串行队列（Vision+日报共用锁）；③deriveRoute() 从 hash 解析路由修复 file:// path 泄露；④设置页保活状态条（dead 红条+重新开启按钮）。requestPermissionOnSetting 需先调 requestPermissionsFromUser 后才可用。
§
IELTS 划选菜单架构（2026-08-28 定稿，commits 940322e/165e7df/e94da57/0600e86/88bc5f1）：TextSelectionMenu 挂载 fish-assistant/index.tsx 雅思子页（absolute inset-0 z-10），document mouseup 监听 1-200 字符选区；保存词汇两段式=先落盘基础词条→isAIReady 时 ai.chat 生成 IPA/释义/例句/译文（parseVocabFromAI 三重容错）→updateVocabItem 回填。高亮=useIELTSStore.highlights 会话级不持久化（partialize 排除）；HighlightText 自包含（内部读 store），接入 EssayAnalysis/WritingCompare/SpeakingChat（ChatTab 因 MarkdownRenderer 未接入）。EssayAnalysis 双语=句下内联（用户否决双栏）：每句英文下 pl-7 中文译文。翻译持久化（用户要求退出重进仍在）：ModelEssayAnalysisRecord.translation?: string + updateAnalysisRecord 落盘、切换记录恢复秒开、bilingual 不随记录重置；失败旧根因=recordRef+空依赖 useCallback 读旧/空 essay，已改依赖 record prop。用户仍复报翻译失败→openaiProvider.translate 增 parseJsonArray 四策略（直接/去码块/正则[…]//分行）应对 AI 包代码块/附文，transError 改 string 透出真实错误+console.error（commit 88bc5f1，用户未确认修复）。

## 2026-10-31T06:33:02.663Z

鱼记 UI 设计规范（用户 2026-10-26 明确）：界面零 emoji（✦ 作为既有 AI 品牌符号保留，代码注释里的 ⚠️/✅ 不算）；时间/时段标签用 ins 风低饱和淡色 + 深浅色两套令牌；日期输入禁用原生 input type=date（不随主题），必须自绘令牌化 DatePicker。
§
ArkTS（API 26 / DevEco 实编译）规则坑：① 对象字面量只能初始化显式声明的 class/interface，`const x: Record<string, Object> = { ok: true }` 报 10605038 arkts-no-untyped-obj-literals（空 `{}` 与带引号键的 Record 字面量可以）；拼 JSON 回包须先声明 interface。② interface 不支持索引访问，`out['err']=` 要写 `out.err=`（字段声明成可选 `err?: string`）。③ `enum` 是关键字，JSON schema 字段在 ArkTS 侧用 `enumValues` 并由工厂函数构造，不能用嵌套字面量塞进 Record。
§
Fish_note 工作区位于 /mnt/linux_share（VM 共享盘）：用 write 工具新建大文件可能报 EPERM（link tmpdir -> 目标文件，共享盘不支持该原子写）；改用 bash heredoc（cat <<'EOF' > 绝对路径）写入即可。
§
Fish_note 设置页布局重构（2026-10-28 完成，未提交）：设置页从「8 分组长滚动 7680px」改为「左侧 3 簇分组导航（常规/智能能力/数据与关于）+ 右侧单面板」，prefs/capture/data 三个长分组内部再加下划线子页签，面板头右侧全局设置搜索（扫 DOM 建索引）。新增 app/src/pages/settings/sectionTabs.ts（SETTINGS_SECTIONS/NAV_GROUPS/parseSettingsHash，支持 #section 与 #section-tab 深链）、SettingsSearch.tsx（data-sg-card/data-sg-title/data-sg-row/data-sg-label 索引 + ↑↓/↵/Esc）；Settings.tsx 重写为壳；controls.tsx 的 SettingCard/SettingRow 加 data-sg-* 属性；CaptureSection/DataSection/PreferencesSection 接 tab prop，用 `<div data-sg-panel style={{display: tab===id?'contents':'none'}}>` 包裹卡片（display:contents 无布局盒，不能量 rect）。各分组面板全部挂载、非当前 display:none（搜索索引需要）。所有面板高 900~1057px（≤1.2 屏）。spec: docs/aegis/specs/2026-10-28-settings-layout.md；备份在 _backups/settings-layout-20261028/。
§
设置页布局定案（2026-10-28 二版，用户已选）：保留「整体长滚动 + 左侧 sticky 锚点导航」，只在长分组（偏好/自动记录/数据管理）内部加下划线子页签，页签留在分组原位置，整页高度随页签自适应（各 Section 收 tab prop + display contents/none 包裹，纯数据源 app/src/pages/settings/sectionTabs.ts）；v1「左分组导航 + 单面板 + 全局搜索」被用户否决，SettingsSearch.tsx 保留未接线；深链兼容 /settings#id 与 #id-tab（如 #capture-analyze）。整页 7680px→4203px。
§
本工作区（DevEcoStudioProjects/Fish_note，virtiofs 共享盘）用 write 工具新建文件必报 `EPERM ... link`；改用 `bash` heredoc（`cat > path << 'EOF'`）建新文件，之后 edit 工具可正常修改。工作区外路径只读，新工程必须建在工作区内。

## 2026-11-01T04:47:53.156Z

FishNotePhone 云同步（task-9 结论）：华为云空间云目录按签名 app-identifier 隔离而非 bundleName——手机端自动签名（appId 6918737186445275364）与 2in1 手工调试证书（6917616280151001864）不同即两个应用、文件全部 location=1 且互不可见；两端必须同一套签名。手机端对 fishnote/latest.json 默认只读（syncNow 不写），仅显式 exportSnapshotToCloud 时合并写（保留 2in1 的 sg-data-created-at 等键），读不出旧快照则跳过并记 compat.write.skipped。
§
鱼记记忆页折叠规范（2026-10-31 定案）：所有日期/工作段折叠统一用 app/src/pages/memory/shared.tsx 的 MemoryFold；超长方列表用 measured 变体（外层 height 200ms transition + overflow 裁切、内容留在文档流，不用 Framer height auto/layout 投影），小段用 GridFold（grid-template-rows 0fr↔1fr）；不得再用「>N 块就不做动画」的 instant 降级，否则会出现今日无动效、其他日有动效的不一致。inert/aria-hidden 在收起动画结束后用 requestIdleCallback 施加；收起 settle 时清 border/box-shadow 避免 0 高度残留 2px 线。
§
真机 VPN=ClashNEXT(mihomo)，规则文件为 ~/BigME.yaml（mode:Rule，mixed-port 7890；VM 的 http://172.16.105.1:7890 当前 Connection refused）。分流结论：opencode.ai（Cloudflare 172.65.90.x）无任何规则命中→MATCH→✈️Final→Proxies=走 VPN 节点；dashscope.aliyuncs.com 命中 Direct_2 `DOMAIN-SUFFIX,aliyuncs.com`、open.bigmodel.cn 命中 Direct_2 `DOMAIN-SUFFIX,cn`（均落 🎯Direct 组首项 DIRECT，兜底 GEOIP,CN），故阿里百炼与智谱接入点均直连、不耗 VPN 流量。~/.cache/opencode/models.json（models.dev 快照）显示：opencode 配置的 6 个模型中只有 glm-5.3-flash 支持图像（zhipuai/zhipuai-coding-plan attachment=true，text+image+video+pdf），deepseek-v4-flash/mimo-v2.5-pro/glm-4.7/glm-5.1/glm-4-flash 均纯文本。鱼记自动记录用 OpenAI 兼容 baseURL，若仍指 opencode.ai/zen/go/v1 则图片流量全走 VPN；直连替代=open.bigmodel.cn coding plan + glm-5.3-flash。
§
鱼记记忆页时间线排版（2026-10-31）：日内容卡内所有行统一内缩——外层包裹 `px-3 sm:px-4`，工作段头不再用 mx-3、与块行左缘对齐；事件块时间轨宽 `w-[96px]`（原 88px 会让 12px 等宽时间戳溢出到卡片边框外）。改这里时同步检查工作段头、兜底平铺列表两处容器。
§
FishNotePhone 工程（/mnt/linux_share/storage/Users/currentUser/Documents/DevEcoStudioProjects/Fish_note/FishNotePhone）：沉浸式 UI 的三类真机才暴露的坑已写入 docs/14-ui-pitfalls.md —— ①List 的 .padding() 裁剪视口（要用 .contentStartOffset/.contentEndOffset 让内容穿到悬浮栏下）②EdgeFade 顶部渐隐必须 fromTop:true（已用 @Require @Param 强制显式传参）③Circle().backgroundColor() 会显示黑点（改用 Row().borderRadius()）。本机编译用 bash tools/build/build-local-signing.sh（ARM64 工具链 /home/user/harmony-cli/command-line-tools），真机用 hdc 无线调试装包+snapshot_display 截图。
