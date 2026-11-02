改写自由度=中等（允许重组但保原意）。联网搜索开关=不做。改动标记样式默认纯文本。设计定案（2026-08-18 已批准，spec: docs/aegis/specs/2026-08-18-ielts-polish-floating-window-brief.md）：方案1=Layout 全局挂载 IELTSPolishWindow（仅 ieltsEnabled && polishOpen 渲染，z-[200]，header 拖动钳制视口）；顶栏按钮在 ImportProgressPill 旁（Languages 图标，所有页面可见）；useUIStore 扩 polishOpen/polishPos（sg-ui 增量，不 bump DATA_VERSION）；AIProvider 新增 suggestPolishDirections（防抖分析）与 polishText（润色，中等自由度，JSON 代码块解析，mock 用规则替换 very→remarkably 等）；首轮输入确定 subject，后续轮为指令；>500 词拦截；并发禁发；只记录实际润色轮次 ielts_polish（Wand2「润色」标签入 History）；会话以段落为 subject。
§
用户未提交 WIP（口语关键句功能 + translation 字段）现分布在 openaiProvider.ts/mockEngine.ts/provider.ts/ai/index.ts/types/index.ts/SpeakingResult.tsx；提交这些文件必须 hunk 隔离（python 重建法），工具链等下同。
§
口语评分 bug（2026-08-18）：历史「再练一遍同组题」偶发「评分失败」——根因=真实供应商 speaking-grade JSON 解析失败（截断/格式漂移），已修：gradeSpeaking 解析失败自动重试一次 + 宽容解码 + toast 透出真实 err.message（commit 8733c1a）。
§
IELTS Part 1 口语练习（2026-08-22~24 十四轮补丁，tsc+build 通过，设计文档 documents/active/ielts-part-1-e89fbb4c.md）：从卡片翻页改为聊天对话式交互（SpeakingChat.tsx），AI 自动衔接下一题，每组 8 题（2 warm-up + 6 话题题，固定顺序不 shuffle）。题库按「对话流式」排列（身份→细节→偏好→反思→展望），warm-up 固定顺序。AI 提示/大纲=气泡右侧小图标（💡📋，底部对齐），弹窗=FloatingPopover 侧栏停靠（left=AI辅助，right=润色，fixed+scroll跟踪）。polishSpeech 语音修复：常驻润色按钮状态机（idle→loading→result→done 对号，点击重新润色），无改动自动标记完成。编辑=✏️ inline textarea；回退=⏪ 保留全部历史仅重置进度（rewindTo 补回 q-{idx}）；复制=📋 clipboard。草稿自动保存=onAnswerChange 回调→syncDraft。深色模式修复（bg-surface）。已知：_onExit 预留未用、generateSpeakingTopic 仍返回单题。
§
展示两处：①出题弹窗带图时 sm:max-w-[880px] 双栏（左题干右图表）②插入后常驻显示。编辑态布局（2026-08-25 二轮）：chartMode=topicType==='task1' && chart 可渲染 时——写作批改 FeatureCard 通栏 col-span-12，内部 lg:grid-cols-2 等高双栏（左=题目+出题操作+配图 flex-1 撑满、右=作答 textarea flex-1 min-h-[280px]+操作行 mt-auto 钉底）；分数趋势+批改历史移到下方 lg:grid-cols-2 并排（items-start）。单列布局（Task 2/无图/收起图）维持原样：表单 xl:col-span-8 + 右竖栏。表单元素抽为复用子块 topicHistoryAside/topicActions/wordCountBadge/essayActions 供两种布局共用。
§
小黑对标 Phase1+Phase2+Phase3 已全量交付（commits 31dde2e/e064000/770247e/51d9b00）。Phase3：自动化两段式日报——草稿每 10 分钟本地聚合全量重建（概要/分类表/时间线），到截稿时间（默认 22:00，设置页 20~23 可调，sg-capture-deadline）定稿最终版（AI 只增补总览+重点事项，segments 始终本地聚合避免 AI 编造无效内容，AI 失败回退本地概述）。beforeunload 不提前定稿（仅刷新草稿，2026-08-28 修复"上午退出即被误定稿"bug）。Report 新增 status='draft'|'final'；scheduleDailyReport 常驻 1min tick + 跨天自动重置 tickDay。ReportTimeline 从 react-markdown <pre> 中提取避免样式污染（splitBlocks 识别 ```timeline 块 + 内联定位兜底 + whiteSpace normal，刻度 4 项 06/12/18/00）。Vision 摘要压缩三层：compactVisionSummary 入库去引导词限长 90 字 + prompt 限"1-2 句 60 字" + buildLocalSegments 段摘要取 2 条代表性。全功能重命名「自动截屏」→「自动记录」，精简 CaptureSection（去掉诊断轮询/时间线预览）。
§
鱼记自动记录（2026-09-13 二次定案，取代「以 B 录屏为主」）：后台采集正解=`screenshot.capture`（官方定义即「全屏截图」，截 display 合成结果，**与被其他应用遮盖、是否前台无关**）；「遮盖⇒1400003⇒后台记录结构性不可达」是误判（1400003=显示服务瞬时异常，重试即可）。「切走就不记录」真因=退后台后 ArkWeb JS 被冻结，解法=置顶胶囊前台锚+长时任务+原生侧休眠自愈。录屏采集已被用户否决并全部删除，不要再加回来。详见 AGENTS.md。
§
ArkTS `ImagePacker.packing()` 从 API13 起已废弃，替代 API 为 `packToData(source, options): Promise<ArrayBuffer>`（API13+）。ArkTS 禁止 `as { ... }` 字面量类型断言（arkts-no-obj-literals-as-types），需预定义 interface。
§
ArkWeb 截图坑（2026-08-27）：①html2canvas(document.documentElement) 默认截 scrollHeight 全文档长图——必须传 width/height/windowWidth/windowHeight/x/y 视口参数；②ArkWeb 中 window.confirm/alert 未默认接管→JS confirm() 返回 false/无响应，按钮点击无反应——需在 Web 组件上实现 .onConfirm/.onAlert 并 handleConfirm()，或改用 Web 内 Dialog 组件（推荐后者）；③鸿蒙壳存在时 screenCapture.ts 禁止回退 html2canvas（防全文档长图替代设备实时画面），应 throw 让上层感知；④ArkTS window.snapshot() API9+ 优于 componentSnapshot（组件快照在 ArkWeb 上可能受滚动高度影响），快照链路应 capture→pick→window.snapshot→componentSnapshot→placeholder。
§
Fish Note（鱼记）：用户明确禁止使用系统录屏采集方案——理由是录屏期间系统会压低整机**显示**帧率（非采集帧率），体验代价不可接受。2026-09-13 已把 Native 录屏链路（src/main/cpp + ScreenRecordCapture.ets + libfishcapture.so + audioRecording 长时任务类型）整体删除，不要再提议或恢复录屏。
§
Fish_note 工作区（/mnt/linux_share/storage/.../Fish_note，SMB 挂载）上 `write` 工具会 EPERM（原子写用硬链接 .tmpdir → target 失败）；新建/覆盖文件改用 bash heredoc（cat > 文件 <<'EOF'）或 `python3 - <<'PY'` 做字符串替换，`edit` 工具正常可用。
§
鱼记仓库（/mnt/linux_share/.../Fish_note，共享盘）上 write/edit 工具落盘可能报 EPERM link（文件系统不支持原子硬链接）；改用 bash heredoc 追加写即可成功。
§
鸿蒙构建 CLI（本机）：`/home/user/harmony-cli/command-line-tools/bin/hvigorw`，需 `DEVECO_SDK_HOME=/home/user/harmony-cli/command-line-tools/sdk`、`JAVA_HOME=/home/user/harmony-cli/jdk-17.0.21+9-jre`，PATH 加 bin 后可在 Fish_note/harmony 与 FishNotePhone 跑 `hvigorw assembleHap --no-daemon` 编译 ArkTS（无需 DevEco GUI）。
§
鱼记云同步 presence 心跳禁忌用 writeFileAtomic（.tmp→unlink→rename 会被端云文件协同当成删除+新建，云端存旧版时生成 dev-xxx(1).json 冲突副本并累积，真机上到过 10 份）。正解：CloudFsPort.writeFileInPlace 原地截断覆盖 + 内容指纹判重（未变且距上次成功写 <CLOUD_PRESENCE_REFRESH_MS=60000 则跳过落盘，TTL=120s）+ 读者只认 <safeDeviceId>.json、isPresenceJunkFile 命中即删、ensureLayout/ensureLayoutV2 启动清一次。其他业务文件仍用 writeFileAtomic。
