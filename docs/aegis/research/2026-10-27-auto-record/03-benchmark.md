# 鱼记「自动记录」重设计 · 行业基准调研

> 调研时间：2026-10-27 　调研人：bench-research 　服务对象：Fish_note（鱼记）自动记录 + AI 日报链路重构
> 方法：官方站点/官方手册/web_search/web_fetch（Firecrawl）/`gh api` 实测仓库元数据。可信度分级：**A** = 官方一手；**B** = 第三方可交叉核实；**C** = 二手/未核实。
> 约束：中文互联网内容只作旁证并标注可信度；找不到的项直接写「未找到可信来源」，不做推测性补全。

---

## 0. 结论先行

1. **「小黑日报助手」真实存在、可查、有官方手册与主体信息**，产品名就是「小黑日报助手」（英文 XiaoHei Daily Assistant，配套 Bot 产品叫「超能伙伴」）。定位「AI 工作记忆与复盘助手」，官方自述闭环是「自动记录 — 理解工作 — 生成报告 — 执行任务」（[官网](https://www.xiaoheiribao.com/)、[使用手册](https://www.xiaoheiribao.com/docs/)、[关于我们](https://www.xiaoheiribao.com/about)）。**不是网名黑话，也不是"某某日报"的误记。**
2. 它真正值得抄的不是"更强的单次 Vision prompt"，而是四件事：**多路采集且每帧带上下文 → 用户可见可编辑的「记忆时间线」→ 基于已整理记忆生成日报/周报/月报（含上下文预算管理）→ 一切自动写入都要"强结论 + 并发保护 + 可审阅"**。
3. **官方口径里的「多 agent」= 多角色 Bot 协作**（单聊/群聊、每 Bot 独立轻量记忆、两档权限），**未找到任何公开证据表明日报分析由并行多 agent 管线完成**。可核实的工程化参考是非官方复刻仓库里的「分析 pass → 报告 → 自检」串行多阶段流水线（中间产物 JSON 可审阅重跑）。→ 抄"角色分工 + 中间结论可审阅"，不要抄"并行投票"这个想象。
4. **开源竞品里没有一家做「多 agent 日报」**；共性答案是「帧/事件 → 本地索引 → 检索或摘要」两层结构。采集侧两极：**事件驱动**（screenpipe：应用切换/点击/输入停顿/滚动才截一帧）vs **固定间隔 + 变化才索引**（Windrecorder 3s、Recall 每几秒、小黑 15/30/60s）。
5. **记忆工程已有成熟四件套**：分层（Letta 三层 + memory blocks）、反思（Generative Agents 的检索三因子 + 阈值触发 reflection）、**时序事实失效**（Zep/Graphiti 双时态 + fact invalidation）、巩固（Letta sleep-time agent 在后台改写记忆）。
6. **「AI 结果先确认再落库」已是 2026 年主流 AI UX 的标准范式**：HITL 状态机（proposed → review → edit → approve/reject → executed）+ smart diff（语义分组、逐块接受）+ 记忆可管理（ChatGPT 的「Memory updated / Manage memories」）。鱼记当前「AI 直接写日报/直接落库」的做法是明显短板。
7. 对鱼记最值得抄的 **10 条设计模式**见第 5 节（每条标注出处与鱼记落点）。

---

## 1. 小黑日报助手 / 小黑日报 产品调研

### 1.1 是什么、谁做的（可信度 A）

| 项 | 内容 |
| --- | --- |
| 产品名 | 小黑日报助手（XiaoHei Daily Assistant），配套 Bot 品牌「超能伙伴」（v1.7.4 起由「小黑 Bot」更名） |
| 运营主体 | 由**上海暨岳信息技术有限公司**提供，其全资子公司**上海听悟智能科技有限公司**负责研发与运营；听悟成立于 2023 年，做 AI 应用层产品，2026 年起聚焦本产品 |
| 团队 | 4 位核心成员：Leo（创始人 / 产品、架构与增长）、Miranda（PM / AI 产品与用户体验）、Ariza（核心开发 / 全栈）、Wayne（核心开发 / 桌面端） |
| 定位 | 「AI 工作记忆与复盘助手」；让工作「从记录走向行动」 |
| 平台 | Windows / macOS 桌面端（非移动优先；微信小程序端云同步「小黑助手Lite」即将上线） |
| 商业模式 | 免费下载 + 订阅积分制（v1.5.0 起统一积分） |
| 资质 | 已完成电子版权认证与软件著作权认证；沪ICP备2025108601号-14；© 2026 XiaoHei Daily Assistant |
| 可信度 | **A（官方一手）**：官网 + 使用手册 + 关于页 |

出处：<https://www.xiaoheiribao.com/>、<https://www.xiaoheiribao.com/about>、<https://www.xiaoheiribao.com/docs/>

### 1.2 采集方式（8 路数据源 + 默认参数）

| 来源 | 触发方式 | 备注 |
| --- | --- | --- |
| 自动识别 | **按设定间隔截屏** + 前台应用 / 窗口标题上下文 → 所选 AI 生成文字摘要与分类 → 写本地数据库 | v1.7.4 起截图间隔支持 **15 / 30 / 60 秒**；默认**不长期保存原始截图**（分析后删除，可选保留） |
| 手动截图 | 用户主动触发（v1.7.4 加全局快捷键） | 补录关键画面 |
| 图片上传 | 用户上传图片 | 补充线下/手机素材 |
| 文字补录 | 用户手写文本 | 采集缺口的人工兜底 |
| 音频转写 | 录音 → 转文字 | 会议/口述场景 |
| 快捷记录 | **按回车键**快捷记录（v1.7.5 支持"回车键首尾帧识别"） | 低摩擦标注"这一刻值得记" |
| 导入 | 导入历史数据 | 换机/迁移 |
| Agent 写入 | 外部 Agent 经本地接口写入 | 属状态变更，需用户明确提出或确认 |

额外采集策略（均可配置）：**跳过未变化画面**、排除软件/例外规则、多显示器选择（选择要记录的显示器）、关闭详细上下文、空闲自动暂停、敏感工作可主动暂停。

> **设计要点**：采集与理解分离——截图只是证据，落库的是"AI 生成的文字摘要 + 分类"，原始图默认分析后即删。这直接对应鱼记现在"缩略图+文字摘要"的现状，但鱼记缺了「上下文（应用/窗口/URL）」与「结构化分类」两层。

出处：<https://www.xiaoheiribao.com/docs/manual/chapter-3/>、<https://www.xiaoheiribao.com/docs/manual/chapter-10/>、<https://www.xiaoheiribao.com/about#privacy>

### 1.3 分析维度（产品把"多维度"落成了多视图）

| 视图 | 回答什么问题 | 关键设计 |
| --- | --- | --- |
| 今日工作 | 今天干了什么、专注多久、主要分类、时段活跃 | 仪表盘聚合（记录数 / 专注时长 / 主要分类 / 时段） |
| 记忆时间线（原"工作时间线"，v1.7.0 更名） | 一天按时间轴发生了什么 | **可编辑/可合并语义相近片段/可修正分类与摘要/可删除/可补录**——记忆是可校对的一等公民 |
| 生成报告 | 日报 / 周报 / 月报 / 自定义范围 | 模板市场、可改、存历史报告、HTML 可视化；v1.7.0 起"记录分析模型"与"报告模型"可分开配置 |
| 热力图 | 什么时候最活跃、节奏是否健康 | 时段/年度/键盘/七日工作节奏 + 成就勋章 |
| 应用记录 | 时间花在哪些应用/网站上 | 活跃、空闲、会话、切换、专注时段、窗口标题、浏览器域名 |
| 待办 | 接下来做什么、做到哪了 | 列表/看板/甘特 + 子任务 + 负责人/关注人 + 重复规则 + 桌面悬浮 |
| 历史报告 | 过去写过什么 | 筛选、改标题正文、导出 |
| 接入 Agent | 让外部 AI 读取个人工作数据 | 本地 HTTP 只读接口（chapter-11） |
| 我的资料（profile） | AI 如何理解"我是谁、在做什么" | 称呼/角色/组织/项目/职责/团队/常见协作者，本地保存、按需进上下文，v1.7.5 支持对话式修改 |
| 工具箱 | 图片/视频/声音/文档/白板/压缩与发布准备 | 与记录主线松耦合 |

出处：<https://www.xiaoheiribao.com/docs/>、<https://www.xiaoheiribao.com/docs/manual/chapter-3/>、<https://www.xiaoheiribao.com/docs/manual/chapter-10/>

### 1.4 「多 agent 分工」到底指什么（关键澄清）

**可核实的部分（官方手册 chapter-4，可信度 A）**

- v1.6.2 正式加入「小黑 Bot」，v1.7.4 更名「超能伙伴」；支持**多角色单聊 + 群聊**（每个群 2–6 个 Bot）。
- 11 个推荐角色（角色市场）：小黑总控、阿策（汇报/提案）、数衡（数据分析）、寻真（调研/核验）、墨白（写作）、听澜（会议）、方寸（归档）、今朝（日报复盘）、拾光（学习）、定心（专注）、温故（复习）。
- **角色档案由真实任务 + 偏好 + 反馈逐步形成**；每 Bot 支持**独立轻量记忆**与跨会话历史；权限两档：仅聊天 / 完全访问。
- 风险动作纪律：删除、覆盖、对外发送、付费、发布等**必须再次说明并确认**；角色分享模板自动排除个人记忆/账号/后台地址；Bot 查询工作数据受权限约束，且「**没有记录支撑的内容不应被当作已完成事实**」，保存报告需用户明确要求。
- v1.7.1 账号共享 MCP 插件 + 内置浏览器工具；v1.7.2 账号级公共工作空间 + 长会话管理。

**未找到证据的部分（如实标注）**

- 官方**没有公开**「日报分析由多个 agent 并行执行」的管线、调度或融合策略。产品层可见的"多 agent"主要是**角色化协作 + 多视图统计**，不是分析管线层面的并行 agent 编排。
- 未找到官方开源仓库、技术博客或论文描述其分析架构。

**可参考的工程实现（非官方，可信度 C）**

GitHub 上的复刻项目 `samlaying/xiaohei-daily-backend`（**非官方**，Python）把链路拆成可审阅的串行阶段：

- 截图 → AI Vision → 分类存储 → 读记忆 → 分析 → 生成 → 自检 → Markdown 日报/周报/月报；
- `analyzer.py`：分析 pass 输出 **JSON**（headline / topItems / compress / misc / deliverables / drillDown / risks）落库，`/api/analysis` 可人工审阅重跑；
- `report.py`：四段式（今日重点进展 / 问题与风险 / 明日计划 / 需要支持）+ 附录，≤500 字；
- `checker.py`：自检（规则硬指标 + AI 软指标，不合格带问题重写一轮，仍不过则标 warning）；
- SQLite 表：`work_records` / `app_usage_sessions` / `reports` / `daily_inputs` / `day_analysis`；截图保留 7 天；`SCREENSHOT_INTERVAL_SEC` 默认 60；AI 全挂时降级规则模板 `status=fallback`。
- 价值：**把"记忆 → 分析 → 生成 → 自检"拆成可审阅的中间产物**，且分析结论 JSON 可人工重跑。这比"多 agent"更接近鱼记真正缺的东西。

> **给鱼记的结论**：要做"多维度多 agent 分析"，正确形态是「**分析角色分工 + 结构化中间结果 + 用户可审阅/重跑**」，而不是让多个模型并行投票产出同一篇日报。

### 1.5 记忆结构（个人数字记忆的产品化形态）

| 层 | 载体 | 写入者 | 用户可编辑性 | 生命周期 |
| --- | --- | --- | --- | --- |
| L0 原始证据 | 截图（默认分析后删除，可选保留）、文字/音频补录 | 采集器 / 用户 | 可删除 | 默认即弃；保留则受存储策略约束 |
| L1 记忆时间线 | 按时间排列的工作片段（分类 + 摘要 + 应用/窗口上下文） | AI 生成 + 用户校正 | **可编辑/合并片段/改分类摘要/删除/补录** | 长期，主要资产 |
| L2 日报/周报/月报 | 报告（可改、可存历史、可导出、可 HTML 可视化） | AI 生成 + 用户编辑 | 可改可删 | 长期，历史报告库 |
| L3 历史报告 | 过往报告索引 | 系统 | 可筛选/导出 | 长期 |
| L4 个人资料 profile | 称呼/角色/组织/项目/职责/团队/协作者 | 用户（v1.7.5 支持对话式修改） | 可改 | 长期，每次按需注入上下文 |
| L5 全局 AI memory | 记忆开关 + 记忆摘要/条目 | 系统 + 用户管理 | 可关闭、可删；**关闭 ≠ 删除**，永久删除是独立数据管理动作 | 用户控制；官方建议定期更新/缩短过期记忆 |
| 旁支 | 每个 Bot 独立轻量记忆 + 跨会话历史 | Bot 自身 | 受权限约束 | 随会话管理 |

关键细节（都能直接抄）：

- **有专门 no-memory prompt 路径**：关闭记忆时把整段记忆从 prompt 移除，而不是塞一个空的「用户记忆」标题——避免模型被空段落误导；
- **"我的资料"是显式的、用户可维护的实体表**：发现 AI 混淆人名/项目，官方建议"先更新资料再重生成"，而不是反复换模型；
- **记忆是可检索沉淀，不是隐藏向量库**：官方表述为「持续记录 + 定期复盘」→ 时间线 → 报告 → 历史记录/个人记忆/导出 → 可回看/搜索/复用；
- 记忆质量靠"维护"而不是"全量喂"：过长/过期记忆会挤占上下文，建议缩短或更新。

出处：<https://www.xiaoheiribao.com/docs/manual/chapter-3/>、<https://www.xiaoheiribao.com/docs/manual/chapter-8/>、<https://www.xiaoheiribao.com/docs/manual/chapter-4/>

### 1.6 用户确认交互（最值得抄的一节）

| # | 确认点 | 具体机制（官方手册口径） |
| --- | --- | --- |
| 1 | **先改记忆，再生成报告** | 时间线支持合并语义相近片段、修正分类/摘要、删除、补录；生成报告前先核对成果/关键数字/风险/下一步 |
| 2 | 报告可改、可存历史 | 生成后用户可编辑正文/标题，保存进历史报告；模板可自定义 |
| 3 | **待办自动完成的强约束**（防误写范本） | AI 用时间线证据评估完成度，但**只有"强结论"且无并发冲突才改状态**；候选任务必须"有明确可验收产出"；**不因出现相似词就判完成**；"进行中/继续/等反馈"判为进展而非完成；递归任务排除自动完成；**评估期间任务被用户/协作者改动则放弃写入**；评估历史可审阅（哪些任务、什么结论、是否改状态）；完成时关注者一次性通知；官方定位「AI 评估是维护助手，不是最终验收权威」 |
| 4 | 高风险动作二次确认 | 删除/覆盖/对外发送/付费/发布必须再次说明并确认 |
| 5 | **Agent 写入必须显式** | 写入属状态变更，必须用户明确提出或确认；「第三方 Agent 不应把推测当记录写入」；通知 API 需来源/标题/摘要/类型/可定位目标；安全=仅绑本机、鉴权、限流、日志不记密钥、写删外发需确认、停用即撤凭据 |
| 6 | 确认贯彻到产品全链路 | v1.7.2 起更新改为「用户确认后再下载」；更新日志也做用户可见版本说明 |

出处：<https://www.xiaoheiribao.com/docs/manual/chapter-3/>、<https://www.xiaoheiribao.com/docs/manual/chapter-11/>、<https://www.xiaoheiribao.com/docs/manual/chapter-10/>

### 1.7 UI 形态（按手册描述，未逐一核实视觉稿）

- 桌面 App，左侧功能导航（今日工作 / 记忆时间线 / 报告 / 热力图 / 应用记录 / 待办 / 历史报告 / Agent / 工具箱 / 设置）。
- 首页是**今日工作仪表盘**：记录数、专注时长、主要分类、时段活跃。
- 时间线是竖向流，片段卡片带分类/摘要/上下文，卡片上有编辑、合并、删除入口。
- 报告页是编辑态 + 模板市场的组合，历史报告可回看/导出。
- Bot 侧是聊天壳：单聊/群聊 Tab + 角色市场 + 分享模板；权限在角色卡上配置。
- 待办有列表/看板/甘特三种视图 + 桌面悬浮窗。
- 设置里有「隐私保护与设置」：记录范围、排除软件、数据、模型、通知、系统权限。

> 注：本报告未能核实其视觉细节（无公开截图比对），上述结构来自官方手册章节描述；**视觉层不要照搬，抄它的信息架构即可**。

### 1.8 未找到 / 存疑清单（如实）

- **未找到**官方开源仓库、公开技术架构文档、或"多 agent 分析管线"的一手材料。
- **未找到**可信的小红书 / 知乎 / B 站独立深度测评。B 站存在视频 <https://www.bilibili.com/video/BV15TW6kEML>（标题/内容未核实，可信度 C）。
- 腾讯云开发者社区文章（作者「杰希」，2026-07-22，第三方投稿，可信度 C）称其核心不是"让 AI 编日报"，而是先把真实工作过程整理成结构化记录——与官方自述一致，仅作旁证：<https://developer.cloud.tencent.com/article/2713893>
- 官方**未公开**"多 agent 并行分析"细节；本报告不把它当事实。

---

## 2. 开源竞品对比

### 2.1 总表 A：采集 / 存储 / 隐私 / 技术栈 / License / 活跃度

> 元数据为 2026-10-27 经 `gh api` 实测（stars、最近 push、license）；采集细节来自各仓库 README。

| 项目 | 采集方式与频率 | 存储格式与体积策略 | 隐私处理 | 技术栈 | License | 活跃度（★ / 最近 push） |
| --- | --- | --- | --- | --- | --- | --- |
| **screenpipe** | **事件驱动**：监听应用切换/点击/输入停顿/滚动，画面有实际变化才截一帧；每帧配 **accessibility tree**，无 a11y 时回落 OCR；另采音频转写/说话人/键盘输入/应用切换 | 本地 **SQLite + FTS5** 全文检索，媒体文件落盘；体积随活动/显示器/音频/保留策略变化，README 不给固定数字 | **local-first**；可选静态加密；端到端加密同步（zero-knowledge）；云端 AI/同步/团队存储为独立数据路径 | Rust 内核 + 桌面应用；pipes/MCP/CLI | NOASSERTION → 实为 **Screenpipe Commercial License**（Negentropy Labs, Inc.） | 22,087★ / 2,253 fork；2026-10-27 push（极活跃）；YC S26 |
| **Dayflow** | 捕获「lightweight screen chunks」（片段化截屏）→ 交所选 AI 分析 → 生成活动卡；README 未给固定间隔 | 本地存储（录屏/时间线/DB 在 Mac），**存储上限自动清理旧录制** | 本地优先；AI 可选本地模型或 Gemini/ChatGPT/Claude | Swift / macOS 原生 | MIT | 7,336★ / 455 fork；2026-10-22 push（活跃） |
| **Windrecorder** | **默认每 3 秒截图**；**仅在内容或文本变化时索引**；每 15 分钟把截图合成视频；跳过条件（窗口标题/进程名/包含文本/画面静止）；锁屏/空闲自动暂停 | 视频 **10–20GB/月**、SQLite 约 **160MB/月**；压缩预设可到 **0.1–0.7×**；带压缩/清理/图像嵌入维护 | **100% 本地离线**，无云依赖 | Python + RapidOCR/微信 OCR/Tesseract + WebUI | GPL-2.0 | 3,967★；2026-09-25 push（活跃） |
| **OpenRecall** | 定期截图（间隔 README 未给定量）→ 本地 OCR + 语义分析 → 关键词/语义搜索；可手动回滚历史 | 本地存储；`--storage-path` 支持放到加密卷 | **100% 本地、无需联网**；`--primary-monitor-only` 只录主屏 | Python；localhost:8082 Web UI | AGPL-3.0 | 2,966★；2025-09-24 push（约 13 个月未更新，低活跃） |
| **ActivityWatch** | **不截屏**：watchers 采集窗口标题/应用、AFK、键鼠活动等事件，按 bucket/event 存 | 本地 aw-server 数据库；事件粒度 | 隐私优先；全本地；可自建/自托管 | Python（+Rust server 实现）+ WebUI | MPL-2.0 | 19,384★ / 1,053 fork；2026-10-26 push（活跃） |
| **selfspy** | 守护进程持续记录键盘、鼠标、窗口标题、剪贴板 | SQLAlchemy 管理 SQLite | 纯本地 | Python（Unix/X11、macOS、Windows） | GPL-3.0 | 2,499★；2019-03-06 push（基本停更） |
| **Omi** | 可穿戴 + 桌面 + 手机：捕获屏幕与对话、实时转写 | Firestore/Redis/LLM（**云端后端为主**）+ 本地客户端 | 非纯本地；依赖云服务 | Python FastAPI+Firebase 后端、macOS Swift/SwiftUI、Flutter、Soniox/Deepgram | MIT | 13,833★ / 2,663 fork；2026-10-27 push（活跃） |
| *参考：Microsoft Recall* | *opt-in 保存快照：每几秒 + 活动窗口内容变化时截一张* | *本地加密快照 + 加密向量索引库* | *本地 OCR；Windows Hello ESS 即时解密；快照与向量库均加密* | *闭源（Windows）* | *闭源* | *—（Copilot+ PC 内置）* |
| *参考：Rewind / Limitless* | *定时截屏 + OCR + 本地索引* | *本地* | *本地优先，部分功能云* | *闭源* | *闭源* | *—* |
| *参考：Memex* | *—* | *—* | *—* | *—* | *—* | *1945 年 Vannevar Bush 概念；**未找到活跃当代开源实现**，仅作理念引用* |

### 2.2 总表 B：分析管线 / 记忆模型 / 确认环节 / 可借鉴点

| 项目 | 分析管线（单次 vs 多 agent/分层） | 记忆模型（原始→段→日→周） | 用户确认环节 | 最值得借鉴 |
| --- | --- | --- | --- | --- |
| **screenpipe** | 单层：采集即结构化（a11y tree/OCR/转写），查询侧交给 pipes（agents/skills/automations）与 MCP；**不做日报式多层总结** | 原始 captures →（应用/时间过滤）→ 检索；无显式日/周层 | 无写入型确认；查询即读 | **事件驱动采集 + a11y/OCR 双通道 + FTS5 检索 + 可插拔 pipes** |
| **Dayflow** | 单层但**片段化**：screen chunks → AI → activity cards；再基于卡片生成 standup / weekly review | 原始 chunks → **activity cards（段级）** → 日（standup）/ 周（weekly review） | AI 结果先成为卡片，用户**浏览/编辑/删除**；导出前可见 | **activity card 作为最小记忆单元**；weekly review 基于日卡片二次归纳 |
| **Windrecorder** | 单层索引（OCR 文本/窗口标题/浏览器 URL），检索为主；无 LLM 总结层 | 原始截图+视频 → 变化事件索引（可按时间检索）；无日/周总结 | 无（回看录像） | **固定 3s + 变化才索引**；给出真实体积数字与压缩预设；维护任务（压缩/清理/嵌入）自动化 |
| **OpenRecall** | 单层：截图 → 本地 OCR → 语义搜索；无分层总结 | 原始截图 + 文本索引 | 无 | 本地 OCR + 语义检索的最小实现；可放加密卷 |
| **ActivityWatch** | 单层：事件流聚合统计；无 LLM | 原始事件 → 按时间聚合（日/周统计视图） | 无 | watchers 可插拔架构；"只记录事件、不存画面"的隐私折中 |
| **selfspy** | 无 AI；纯采集 | 原始事件表 | 无 | 数据模型（键鼠/窗口/剪贴板统一表）历史参考 |
| **Omi** | 云端：转写 → 摘要 + action items；记忆即对话历史 | 原始音频/屏幕 → 转写 → 摘要/action item | 部分动作需确认（如发送） | 摘要 + action item 双产出；可穿戴+桌面多端协同 |
| *Recall（参考）* | *本地 OCR + 向量索引；检索为主* | *原始快照 → 加密索引；无日/周总结* | *opt-in + 可暂停/删除/排除应用* | *隐私默认值（opt-in、本地加密、ESS、可排除）* |
| *小黑日报助手（对照）* | *多阶段：截屏→AI 摘要分类→时间线→报告→自检；**无公开并行多 agent 证据*** | *L0 原始→L1 记忆时间线→L2 日/周/月报→L3 历史报告→L4 profile* | *时间线可编辑、报告可改、待办自动完成强约束、Agent 写入需显式请求* | *"记忆时间线"作为产品对象 + 报告上下文预算管理 + 防误写纪律* |

### 2.3 逐项目要点（补充说明）

- **screenpipe**：真正稀缺的是**采集策略**——"不做逐秒录屏，而是把 OS 事件当触发器"。它把每帧的 accessibility tree 也存下来，等于免费获得"结构化文本"，OCR 只是兜底，这对鱼记启示很大：**HarmonyOS 侧拿不到 a11y 时，至少可以拿"前台应用 + 窗口标题 + 时间 + 屏幕变化检测"作结构化上下文**。
- **Dayflow**：把"一帧"变成"活动卡（activity card）"，再用卡片生成 standup/weekly review——这是鱼记最直接可借的**两级摘要**结构；且它证明"轻量 chunk + 本地 DB + 自动清理"能在 macOS 上做成产品。
- **Windrecorder**：唯一给出**真实体积数字**的开源项目（10–20GB/月视频、~160MB/月 SQLite、压缩 0.1–0.7×），是鱼记设计"保留策略/缩略图策略"最好的参照；"每 15 分钟把截图合成视频"是节省 inode 的工程技巧。
- **OpenRecall**：最小实现，AGPL，已 13 个月未更新——**不建议直接 fork**，但 `--storage-path` 加密卷 / `--primary-monitor-only` 两个设计值钱。
- **ActivityWatch**：证明"不存画面也能做有价值的个人记录"，且 watchers 插件架构值得抄到鱼记的"采集 source 抽象"里（截屏 / 手动 / 音频 / 导入 都是 source）。
- **selfspy**：数据模型历史参考；已停更，不推荐依赖。
- **Omi**：偏可穿戴对话记录，云端后端为主，与鱼记"纯前端本地"路线冲突，**只借"摘要 + action item 双产出"**。
- **Recall / Rewind**：隐私默认值的行业标杆（opt-in、本地处理、加密、可排除应用/网站、可暂停），但闭源。

### 2.4 共性结论

1. **没有一家开源项目做"多 agent 日报"**；主流是"原始层 → 索引/检索"，少数做"段/日"两级摘要（Dayflow、小黑）。鱼记若做出"帧→段→日→周→长期主题"五层，反而是差异化。
2. **原始介质默认不长期保留**是共识：小黑默认分析后删截图；Dayflow 存储上限自动清旧录制；Recall 可随时删/暂停；Windrecorder 靠压缩+合并视频控体积。→ 鱼记 localStorage 里囤 512px 缩略图的做法应改成"默认短保留 + 可导出归档"。
3. **元数据进 SQLite/结构化库，媒体进文件**是标准分工；检索用 FTS5 / 向量 / 关键词组合，而非纯向量。
4. **用户可见可编辑的"记忆层"是产品差异化点**（小黑的时间线、ChatGPT 的 Manage memories），不是技术附属品。
5. **确认环节普遍薄弱**：开源项目几乎都"只读不写"或"直接写"，只有产品化项目（小黑、ChatGPT、Notion）认真做确认。鱼记要抄的确认设计主要来自产品，不是开源仓库。

---

## 3. 个人数字记忆的工程模式

### 3.1 五个环节 × 代表实现 × 鱼记可落地

| 环节 | 做什么 | 代表实现（URL） | 鱼记可落地 |
| --- | --- | --- | --- |
| **① 分层摘要** | L0 原始证据 → L1 帧/事件卡 → L2 活动段 → L3 日 → L4 周/主题；每层只引用下一层的 id | Generative Agents 的 memory stream + reflection（<https://arxiv.org/abs/2304.03442>）；Letta memory blocks（<https://www.letta.com/blog/memory-blocks/>）；Dayflow activity cards（<https://github.com/JerryZLiu/Dayflow>）；小黑时间线→报告（<https://www.xiaoheiribao.com/docs/manual/chapter-3/>） | 现在只有"帧摘要 + 日报告"两层；补 L1 结构化卡与 L2 活动段，日报改为"读 L2/L3 + 少量 L1 证据" |
| **② 实体抽取** | 从记忆里抽人物/项目/工具/决策/产出/阻塞，建实体-时间线；冲突时以用户 profile 为准 | Zep/Graphiti：entities + 带有效期 facts + episodes + communities（<https://arxiv.org/abs/2501.13956>、<https://github.com/getzep/graphiti>）；小黑「我的资料」profile（chapter-3） | 先做轻量实体表（项目/人物/工具），日报引用实体 id；AI 混淆人名时提示"先更新资料" |
| **③ 巩固 / 遗忘** | 空闲时后台合并重复、提炼洞察、失效过期事实、压缩长度；按重要度阈值触发 | Letta sleep-time compute：后台 agent 改主 agent 记忆（<https://www.letta.com/blog/sleep-time-compute/>）；Generative Agents reflection 阈值 150（importance 之和）；Zep fact invalidation；Mem0 抽取-巩固-检索（<https://arxiv.org/abs/2504.19413>） | 加"日终巩固"作业（不调大模型也可先做规则版）：合并同 app 连续段、丢无变化帧、把当日洞察写成待确认候选 |
| **④ 检索** | 三因子：recency（指数衰减）、importance、relevance（向量）；再叠加结构化过滤（日期/应用/项目）与全文检索 | Generative Agents 检索公式（recency 衰减 0.995、importance 1–10、relevance 余弦，min-max 归一加权）；screenpipe SQLite FTS5；Zep 混合检索（语义+关键词+图遍历） | 先做"结构化过滤 + FTS"，再上向量；检索结果必须**回链到原始记录**（时间线片段 id） |
| **⑤ 用户校正回写** | 用户改过的记忆/结论优先级最高，回写后进入下次生成上下文；可一键"记住/忘记" | ChatGPT Memory（Manage memories / Memory updated）；小黑时间线编辑；Uvik「edit-and-approve」把编辑当训练数据（<https://uvik.net/blog/human-in-the-loop-ai/>） | 时间线片段支持"编辑/合并/删除/补录"，并把用户修改作为 next-run 的强证据 |

### 3.2 三个代表实现（可直接读的论文/文档）

1. **Generative Agents（Stanford/Google，2023）**——"记忆流 + 检索 + 反思"的原始范式，参数可直接抄：
   - memory stream 用自然语言记录全部经历；检索分三因子：recency（指数衰减，**衰减因子 0.995**）、importance（LLM 打 **1–10** 分 poignant）、relevance（embedding 余弦相似度）；三者 min-max 归一后加权求和；
   - **reflection 触发条件**：最近事件的 importance 之和超过 **阈值 150**（实践中每天约 **2–3 次**）；取最近 **100 条**记录让 LLM 生成 **3 个高价值问题** → 用问题检索相关记忆 → 综合成反思写回 memory stream，并**带被引用记忆的指针**；
   - plans 也存回 memory stream 参与检索；消融实验：完整记忆组 μ=26.88，无 memory/planning/reflection 组 μ=21.21。
   - URL：<https://arxiv.org/abs/2304.03442>、<https://dl.acm.org/doi/fullHtml/10.1145/3586183.3606763>

2. **MemGPT → Letta（2023–2025）**——"分层上下文 + 自编辑记忆 + 后台巩固"：
   - 三层：**core memory**（上下文内 memory blocks，类比 RAM）/ **recall storage**（完整会话历史，类比磁盘缓存，自动落盘）/ **archival storage**（向量库冷存）；
   - agent 通过工具调用自编辑记忆（memory insert/replace、archival_memory_search），核心是 OS 式「virtual context management」；
   - **sleep-time agent**：主 agent 不直接编辑自己的 core memory，改由后台 agent 在空闲时管理（可同时改主 agent 与自己），实现"边跑边巩固"；也用于后台读文档后把发现写进主记忆。
   - URL：<https://www.letta.com/blog/agent-memory/>、<https://www.letta.com/blog/memory-blocks/>、<https://www.letta.com/blog/sleep-time-compute/>、<https://arxiv.org/abs/2504.13171>

3. **Zep / Graphiti（2025）**——"时序知识图谱 + 事实失效"：
   - Graphiti 把非结构化对话与结构化业务数据综合成**时序感知知识图**，节点含 entities、带**有效期（validity window）**的 facts、episodes、communities；
   - **bi-temporal 跟踪 + 自动事实失效**（fact invalidation）：旧事实不删除而是标记失效，保留历史关系；
   - 基准：DMR **94.8% vs MemGPT 93.4%**；LongMemEval 准确率最高 **+18.5%**，响应延迟 **−90%**。
   - URL：<https://arxiv.org/abs/2501.13956>、<https://github.com/getzep/graphiti>

**产品化参考（闭源）**：Microsoft Recall 把"原始层"做成产品——opt-in 快照、本地 OCR、加密快照与加密向量索引、Windows Hello ESS 即时解密（<https://support.microsoft.com/en-us/windows/ai/ai-features/retrace-your-steps-with-recall>、<https://support.microsoft.com/en-us/windows/privacy/privacy-and-control-over-your-recall-experience>）。**它证明"原始层可以不做总结，只做可搜索证据"**，而"总结"是上层按需生成的。

### 3.3 鱼记的最小可行记忆模型（草案，供设计阶段讨论）

| 层 | 示例字段 | 写入者 | 可编辑 | 生命周期 |
| --- | --- | --- | --- | --- |
| L0 capture | id, ts, app, windowTitle, screenHash, thumb(可选), ocrText(可选) | 采集器 | 删 | 7 天或按体积上限滚动 |
| L1 frameCard | id, captureIds[], activity, objects[], intent, project, outcome, evidenceQuote, confidence, model | AI 单图结构化抽取 | 改/合并/删 | 长期（这是记忆主体） |
| L2 segment | id, dateKey, start/end, title, summary, apps[], projectId, frameCardIds[] | AI 聚合（规则+LLM） | 改/合并/拆分 | 长期 |
| L3 daily | id, dateKey, highlights[], timeAllocation, blockers[], nextSteps[], segmentIds[] | AI 日终巩固 | 改/确认 | 长期 |
| L4 weekly | id, weekKey, themes[], trends[], dailyIds[] | AI 周总结 | 改/确认 | 长期 |
| profile | displayName, role, org, projects[], collaborators[], preferences | 用户 | 改 | 长期，注入上下文 |
| draft | id, kind(report/todo/memory), payload, sourceRefs[], status(draft/pending/accepted/rejected), diff | AI | 接受/编辑/拒绝 | 接受后转正，拒绝留审计 |

> 关键约束：**每层都只引用下一层 id，不复制文本**（改一层不会导致全链路漂移）；**所有 AI 产出先落 draft，不直接进 L1–L4**；用户编辑过的条目带 `editedByUser` 标记，检索与生成时权重最高。

---

## 4. 「AI 结果先确认再落库」的交互模式

### 4.1 统一状态机（可直接用于鱼记的日报/待办/记忆写入）

```
Proposed → Under review → Editing → Approved / Rejected → Executed
                ↑______________________|（可退回、可批量）
```

每个状态必须展示的六要素（AI UX Playground 的 HITL 模式，可信度 B）：

| 要素 | 要求 |
| --- | --- |
| **Action** | 用主动动词 + 具体对象说清"将发生什么"（如"把 3 段合并为「需求评审」"） |
| **Scope** | 目标/数量/边界；给出可展开查看与编辑的入口 |
| **Impact** | 用平实语言说清影响范围、可见性、是否可逆；不能只靠风险色 |
| **Reason** | 解释为什么需要确认（规则/阈值/风险级别），让打断可预期 |
| **Alternatives** | 编辑与拒绝必须是一等公民，不能只给"确定" |
| **Recovery** | 先说清执行后能否撤销/回滚/只能补救 |

出处：<https://aiuxplayground.com/pattern/human-in-the-loop>（状态 6 段、六要素、反模式清单）

### 4.2 五种可落地形态

| 形态 | 说明 | 适用场景 | 参考 |
| --- | --- | --- | --- |
| **① 单条确认卡** | 一次一个提案，展示完整 payload + Approve/Edit/Reject | 单条记忆写入、待办完成判定、单条日报结论 | AI UX Playground HITL；LangGraph `approve/edit/reject` |
| **② 草稿箱 + 批量审阅队列** | AI 产出全部进草稿箱；按天/按项目聚合成队列，支持批量接受/批量拒绝/逐条编辑；队列展示"来源模型/工具 + 生成时间 + 置信度" | 每日自动日报、当天所有待办状态变更、批量记忆候选 | SitePoint《Human Review Queue》；小黑"评估历史可审阅" |
| **③ smart diff（语义分组差异）** | 对"改写已有内容"显示 before/after，按语义分组（重命名/格式化/移动聚成一组），支持逐块接受/拒绝；**不能只给整篇 accept-all** | 用户手动改过日报后 AI 重新生成；记忆片段合并 | AI UX Playground Smart Diff；Notion AI rewrite preview；GitHub/Copilot、Google Docs suggesting mode、Cursor |
| **④ 记忆管理层** | 「已记住 X」轻提示 → 点开 Manage memories → 可编辑/删除/关闭；关闭 ≠ 删除 | AI 自主记忆写入 | ChatGPT Memory（<https://help.openai.com/en/articles/8590148-memory-in-chatgpt>、<https://openai.com/index/memory-and-new-controls-for-chatgpt/>） |
| **⑤ 写入后可见化 + 撤销** | 写入成功给轻提示 + 撤销/重生成入口；变更留审计（谁改的、AI 还是人、原值） | 所有自动写入 | 小黑"评估历史可审阅"；LangGraph 幂等副作用要求 |

### 4.3 案例表

| 产品 / 框架 | 具体实现 | 出处 |
| --- | --- | --- |
| **ChatGPT Memory** | 「Memory updated」轻提示 → 「Manage memories」审阅全部记忆；可编辑记忆摘要/单条记忆；可"删除并关闭记忆"；删除聊天 ≠ 删除已保存记忆 | <https://help.openai.com/en/articles/8590148-memory-in-chatgpt>、<https://openai.com/index/memory-and-new-controls-for-chatgpt/> |
| **Notion AI** | 计划先审阅再执行；改写对选中块显示 before/after 预览，用户选择替换/插入/丢弃 | <https://www.notion.com/help/notion-ai-faqs>、Smart Diff 页（同上） |
| **GitHub Copilot / Cursor / Google Docs** | 代码建议逐条接受/拒绝/编辑；PR diff 审阅；Cursor 内联与多文件 diff；Docs 建议模式标记改动供审阅 | <https://aiuxplayground.com/pattern/smart-diff> |
| **LangGraph / deepagents（框架层）** | `interrupt()` 暂停图执行，持久化 thread；决策四类：`approve`（原样执行）/`edit`（改参数再执行）/`reject`（带反馈拒绝）/`respond`（向用户要答案）；多工具审批会**批量合并**成一个 interrupt；**interrupt 之前的副作用必须幂等**（upsert 可以、append 不行） | <https://docs.langchain.com/oss/python/langchain/human-in-the-loop>、<https://docs.langchain.com/oss/python/langgraph/interrupts> |
| **小黑日报助手** | 时间线可编辑/合并/补录后再生成；报告可改可存历史；待办自动完成需"强结论 + 可验收产出 + 无并发改动"；高风险动作二次确认；Agent 写入需显式请求 | <https://www.xiaoheiribao.com/docs/manual/chapter-3/>、<https://www.xiaoheiribao.com/docs/manual/chapter-11/> |
| **Uvik HITL 六模式** | 含「edit-and-approve」：审阅者先改再批，编辑被当作高价值数据；审阅界面应展示提案、依据、与当前状态的 diff、模型理由、最近 3 个相似决策；三个动作：approve / edit / reject-with-reason | <https://uvik.net/blog/human-in-the-loop-ai/> |
| **SitePoint 审阅队列** | 把"生成模型/工具、上下文、版本"随内容一起存进队列，队列同时改进内容与 prompt | <https://www.sitepoint.com/how-to-build-a-human-review-queue-for-ai-generated-content/> |

### 4.4 反模式清单（不要做）

1. **静默写入 + 只留埋得很深的撤销**（AI UX Playground 明列为反模式）。
2. **确认 UI 不展示实际 payload**（用户批的是摘要，执行的是另一份）。
3. **一个「总是允许」不区分风险等级**，高风险动作永不再次询问。
4. **副作用已经发生后才请求确认**（"马后炮确认"）。
5. **整篇 accept-all，不能逐块接受**（对日报这类长文本尤其致命）。

---

## 5. 对鱼记自动记录重设计最值得抄的 10 条设计模式

> 鱼记现状（据仓库）：后台定时截屏（30/60s）→ Vision 单图摘要 → 每日自动日报（单次 LLM）；数据存 localStorage；缩略图 512px、最多 12 张。以下每条都给"出处"与"鱼记落点"。

| # | 设计模式 | 做法（1–2 句） | 出处 | 鱼记落点 |
| --- | --- | --- | --- | --- |
| 1 | **变化驱动采集，而非纯定时帧** | 定时器只做"检查"，真正决定是否落一帧的是"画面/窗口是否变化"；每帧必带结构化上下文（前台应用、窗口标题，鸿蒙可取则再取 URL/页面文本）。 | screenpipe README（事件驱动 + a11y tree + OCR 兜底）：<https://github.com/screenpipe/screenpipe>；Windrecorder "仅内容变化时索引"：<https://github.com/yuka-friends/Windrecorder> | `captureCollector` 加"窗口/画面变化判定 + app/windowTitle 上下文"，无变化帧只留时间戳不调 AI |
| 2 | **每帧结构化 JSON 抽取，不要散文摘要** | Vision 每帧只输出固定 schema 的 JSON（activity/objects/intent/project/outcome/evidence/confidence），散文只在段级/日级生成。 | 非官方复刻 `samlaying/xiaohei-daily-backend` 的 analyzer JSON（可信度 C）：<https://github.com/samlaying/xiaohei-daily-backend>；screenpipe 结构化 capture | `AIProvider` 加 `analyzeFrame()` 返回结构化类型；为 schema 加校验与降级 |
| 3 | **把帧聚成"活动卡/片段"（L2）** | 连续相似帧合并成一个活动片段（标题+摘要+起止+app+项目），用户可合并/拆分/改名；日报只读片段，不读原始帧。 | Dayflow activity cards：<https://github.com/JerryZLiu/Dayflow>；小黑"记忆时间线（可合并语义相近片段）"：<https://www.xiaoheiribao.com/docs/manual/chapter-3/> | 新增 L2 聚合层（规则+LLM 一次），时间线卡片照此设计；缩略图可改为"每片段 1 张代表图" |
| 4 | **分层记忆 + 反思生成高层记忆** | L0 原始→L1 帧卡→L2 段→L3 日→L4 周；高层记忆由低层"反思"生成并**回链低层 id**，而不是重新读原始数据。 | Generative Agents（reflection 阈值 150、100 条、2–3 次/天）：<https://arxiv.org/abs/2304.03442>；Letta memory blocks：<https://www.letta.com/blog/memory-blocks/> | 日报改读 L2/L3；周报读 L3；上下文超限时按层裁剪（先丢 L0/L1） |
| 5 | **日终「巩固」作业 + 遗忘策略** | 每日结束时后台跑一次巩固：去重合并、提炼 3–5 条洞察、把过期事实标记失效、生成"待确认记忆候选"；原始图按 7 天滚动清理。 | Letta sleep-time compute（后台 agent 改记忆）：<https://www.letta.com/blog/sleep-time-compute/>；Zep fact invalidation：<https://arxiv.org/abs/2501.13956>；小黑"定期更新/缩短过期记忆"：chapter-8 | 新增 `consolidateDaily()`；localStorage 加 L0 7 天滚动清理，替代永久囤缩略图 |
| 6 | **分层检索 + 证据回链** | 查询先按结构化条件过滤（日期/项目/app），再 FTS/向量召回；任何 AI 结论必须带 `sourceRefs`（片段 id + 原始时间点），支持点开看原图。 | screenpipe SQLite FTS5；Zep 混合检索；小黑"没有记录支撑的内容不应被当作已完成事实"：chapter-11 | 日报每条结论加 evidence 链接；鱼记记忆检索页支持"点击跳回那一刻" |
| 7 | **一切 AI 产出先进草稿箱：approve / edit / reject 三态门** | 自动日报、待办完成判定、记忆候选一律先落 draft；展示完整 payload 与来源；支持逐条接受、编辑后再接受、批量审阅。 | LangGraph HITL（approve/edit/reject/respond + 幂等副作用）：<https://docs.langchain.com/oss/python/langchain/human-in-the-loop>；ChatGPT Memory 管理界面 | 报告中心加"待确认"队列；`Report.status` 已有 draft/final，可直接扩成状态机（draft→pending→final/rejected） |
| 8 | **用户校正回写，且编辑优先于模型输出** | 时间线/报告内所有内容可编辑、合并、删除、补录；用户改过的条目打 `editedByUser`，下次生成作为最高优先级证据，且不覆盖用户原文。 | 小黑时间线（chapter-3）；Uvik edit-and-approve：<https://uvik.net/blog/human-in-the-loop-ai/>；ChatGPT 记忆可编辑 | 现有自动日报"内容不动"的 reconcile 逻辑要扩：用户已编辑的条目永不静默覆盖 |
| 9 | **防误写纪律** | 只有"强结论 + 有可验收产出 + 无并发改动"才允许自动写状态；写入幂等、留审计（谁改/原值/时间）、可撤销；不使用"相似词命中"当完成证据。 | 小黑待办完成判定（官方定位"AI 评估是维护助手，不是最终验收权威"）：chapter-3；LangGraph "side effects before interrupt must be idempotent" | 待办/目标状态自动更新加三道闸；加 `auditLog` 与撤销入口 |
| 10 | **隐私默认值 + 上下文预算** | 默认本地处理、截图分析后即删（或短保留）、可排除应用/暂停记录、可导出可清除；报告生成前按阈值压缩上下文，保留日期顺序/成果/决策/阻塞/下一步，超限**显式报错**而不是产出"体面但残缺"的日报。 | Recall opt-in + 本地 OCR + 加密：<https://support.microsoft.com/en-us/windows/privacy/privacy-and-control-over-your-recall-experience>；小黑长上下文压缩与截图默认删除：<https://www.xiaoheiribao.com/docs/manual/chapter-3/>、<https://www.xiaoheiribao.com/about#privacy> | 设置页加"自动记录隐私"区（排除/暂停/保留天数）；日报告生成加 token 预算与降级提示 |

> 如果只能做三条：**#2 结构化帧卡 + #3 活动片段 + #7 草稿箱确认门**。这三条能把「Vision 单图散文 → 每日单次日报」直接升级为「可审阅的分层记忆」，且不需要引入多 agent。

---

## 附录 A：来源清单与可信度

| # | 来源 | 类型 | 可信度 | 用途 |
| --- | --- | --- | --- | --- |
| 1 | <https://www.xiaoheiribao.com/> | 官网 | A | 产品定位 |
| 2 | <https://www.xiaoheiribao.com/about> | 官网 | A | 主体/团队/资质/隐私默认值 |
| 3 | <https://www.xiaoheiribao.com/docs/> | 官方手册 | A | 功能地图/章节结构 |
| 4 | <https://www.xiaoheiribao.com/docs/manual/chapter-3/> | 官方手册 | A | 自动记录/时间线/报告/待办/我的资料 |
| 5 | <https://www.xiaoheiribao.com/docs/manual/chapter-4/> | 官方手册 | A | 小黑 Bot / 超能伙伴、角色、权限、独立记忆 |
| 6 | <https://www.xiaoheiribao.com/docs/manual/chapter-8/> | 官方手册 | A | 隐私与权限、记忆开关 |
| 7 | <https://www.xiaoheiribao.com/docs/manual/chapter-10/> | 官方手册 | A | 版本线与行为变更 |
| 8 | <https://www.xiaoheiribao.com/docs/manual/chapter-11/> | 官方手册 | A | Agent 接口与写入纪律 |
| 9 | <https://github.com/samlaying/xiaohei-daily-backend> | 第三方复刻 | C | 工程化参考（非官方） |
| 10 | <https://developer.cloud.tencent.com/article/2713893> | 第三方文章 | C | 旁证 |
| 11 | <https://www.bilibili.com/video/BV15TW6kEML> | 第三方视频 | C（未核实内容） | 存在性 |
| 12 | <https://github.com/screenpipe/screenpipe> | 仓库 + README | A | 采集策略/存储/隐私/license |
| 13 | <https://github.com/JerryZLiu/Dayflow> | 仓库 | A | activity cards/本地优先 |
| 14 | <https://github.com/yuka-friends/Windrecorder> | 仓库 | A | 3s 截图/体积数字/压缩 |
| 15 | <https://github.com/openrecall/openrecall> | 仓库 | A | 本地 OCR/加密卷 |
| 16 | <https://github.com/ActivityWatch/activitywatch> | 仓库 | A | watchers 架构 |
| 17 | <https://github.com/selfspy/selfspy> | 仓库 | A | 历史参考 |
| 18 | <https://github.com/BasedHardware/omi> | 仓库 | A | 摘要+action items |
| 19 | <https://arxiv.org/abs/2304.03442> / <https://dl.acm.org/doi/fullHtml/10.1145/3586183.3606763> | 论文 | A | memory stream/reflection/检索三因子 |
| 20 | <https://www.letta.com/blog/agent-memory/>、<https://www.letta.com/blog/memory-blocks/>、<https://www.letta.com/blog/sleep-time-compute/>、<https://arxiv.org/abs/2504.13171> | 官方博客/论文 | A | 分层记忆/sleep-time |
| 21 | <https://arxiv.org/abs/2501.13956>、<https://github.com/getzep/graphiti> | 论文/仓库 | A | 双时态/事实失效/benchmark |
| 22 | <https://arxiv.org/abs/2504.19413> | 论文 | A | Mem0 抽取-巩固-检索 |
| 23 | <https://support.microsoft.com/en-us/windows/ai/ai-features/retrace-your-steps-with-recall>、<https://support.microsoft.com/en-us/windows/privacy/privacy-and-control-over-your-recall-experience> | 官方支持页 | A | Recall 采集/加密/opt-in |
| 24 | <https://help.openai.com/en/articles/8590148-memory-in-chatgpt>、<https://openai.com/index/memory-and-new-controls-for-chatgpt/> | 官方帮助/博客 | A | ChatGPT 记忆管理 |
| 25 | <https://docs.langchain.com/oss/python/langchain/human-in-the-loop>、<https://docs.langchain.com/oss/python/langgraph/interrupts> | 官方文档 | A | HITL 四决策/幂等约束 |
| 26 | <https://aiuxplayground.com/pattern/human-in-the-loop>、<https://aiuxplayground.com/pattern/smart-diff> | 设计模式站 | B | HITL 状态机/六要素/smart diff |
| 27 | <https://uvik.net/blog/human-in-the-loop-ai/> | 厂商博客 | B | 六模式/edit-and-approve/审阅界面要素 |
| 28 | <https://www.sitepoint.com/how-to-build-a-human-review-queue-for-ai-generated-content/> | 技术文章 | B | 审阅队列设计 |
| 29 | <https://www.notion.com/help/notion-ai-faqs> | 官方帮助 | A | Notion AI 计划审阅/改写预览 |

## 附录 B：未能核实 / 方法说明

- **小黑日报助手**：未找到官方开源仓库、公开技术架构文章、或"并行多 agent 分析管线"的一手证据；"多 agent"在产品层的可核实形态是多角色 Bot 协作 + 独立轻量记忆。小红书/知乎/B 站独立深度测评未找到可信来源。其视觉稿未逐屏核实，本报告只使用官方文字描述。
- **开源竞品**：screenpipe、Dayflow、OpenRecall 的 README 未给固定采集间隔（分别为事件驱动/lightweight chunks/定期），本报告不臆造数字；Windrecorder 3s、Recall "every few seconds"、小黑 15/30/60s 为明确值。
- **license 提示**：screenpipe 为商业许可（非 OSI 开源），若鱼记考虑借鉴代码需另行评估；Graphiti/Zep 论文为 CC BY-NC-SA 4.0（论文本身），代码仓库另有其 license，使用前需核对。
- 仓库元数据（stars/最近 push/license）经 GitHub REST API 于 2026-10-27 实测，会随时间变化。
