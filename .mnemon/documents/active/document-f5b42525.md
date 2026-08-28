---
id: "f5b42525-3405-495f-bfaa-b369818897b8"
title: "自动记录日报两段式机制与时间线渲染修复"
description: "草稿每10分钟增量刷新 + 截稿时间定稿最终版；timeline从react-markdown pre包裹中提取避免样式污染；Vision摘要压缩；beforeunload不提前定稿"
status: "active"
created_at: "2026-08-28T02:43:58.510Z"
updated_at: "2026-08-28T02:43:58.510Z"
content_hash: "60a0a1da532f18faa50a8bdf488205cbcdc19855e3f3598b5c147c7e75a5e442"
source_paths:
  - "app/src/lib/dailyCaptureReport.ts"
  - "app/src/lib/captureCollector.ts"
  - "app/src/pages/reports/ReportMarkdownBody.tsx"
  - "app/src/pages/reports/ReportTimeline.tsx"
  - "app/src/pages/settings/CaptureSection.tsx"
  - "app/src/App.tsx"
session_ids:
  - "6dbeeceb-8bcb-4893-86fe-4fdd0fa954a5"
memory_body_ids:
  []
---

# 自动记录日报两段式机制与时间线渲染修复

状态：已实施（2026-08-28，tsc + vite build 通过，产物同步鸿蒙壳 resfile/webapp）

## 一、日报两段式机制

### 草稿（draft）— 每 10 分钟刷新
- `scheduleDailyReport(onRefresh, onFinalize)` 在 `captureCollector.ts`，常驻 1min tick
- 距上次刷新 ≥10min 且未到截稿 → 调 `refreshDailyReport()`（`dailyCaptureReport.ts`）
- 纯本地聚合：概要（条数/专注时长/活跃时段）→ 分类分布表 → 活动时间线（```timeline JSON 块）
- 无 AI 成本，全量重建（非追加），同一天同一篇报告（findTodayDaily 按 type+dateRange 查）
- Report.status = `'draft'`，ReportCard 显示琥珀色「草稿 · 自动刷新中」徽章

### 最终版（final）— 截稿时间定稿
- 默认 22:00，设置页可选 20/21/22/23，存 localStorage `sg-capture-deadline`
- `finalizeDailyReport(useAI=true)` 在截稿时间触发一次，不再刷新
- **AI 只增补总览+重点**：segments 始终用 `buildLocalSegments()`（本地聚合），不使用 AI segments（避免 AI 编造产生无效内容）
- Report.status = `'final'`，ReportCard 显示绿色「已截稿」徽章
- 定稿后 `clearOld(3, 2000)` 清理旧记录

### 关键约束
- **beforeunload 不提前定稿**（2026-08-28 修复：用户上午退出即被误定稿的 bug）— 退出前只刷新草稿（`refreshDailyReport()`），最终版只在截稿时间生成
- 跨天：tick 常驻不停止，日期变化自动重置 `finalizeDone`/`lastDraftRefreshAt`/`tickDay`
- `findTodayDaily()` 按 type='daily' + dateRange.start=today + status in draft|final 查找
- `Report.status?: 'draft' | 'final'` 可选字段，向后兼容旧数据

## 二、时间线渲染修复

### 根因
`ReportTimeline` 原先放在 markdown fenced code block（```` ```timeline ````）中，react-markdown 将其包在 `<pre><code>` 里。`.markdown-body pre` 样式（等宽字体、`white-space: pre`、背景 padding）污染了内部 div，导致 Tailwind `absolute`/`-translate-x-1/2` 定位失效 → 刻度全部连排显示。另外原刻度数组 5 项（最后一项 1800 分钟 = 次日 06:00，left 125% 溢出）。

### 修复
- `splitBlocks()`（`ReportMarkdownBody.tsx`）**在解析阶段提取 ```timeline 块**为独立 MdBlock（`segments` 字段），绕过 react-markdown 的 `<pre>` 包裹
- `ReportTimeline` 组件**不用 Tailwind 定位类**，改用内联 style（`position:'absolute'` + `left%` + `transform`）兜底，根 div 加 `style={{ whiteSpace: 'normal', fontFamily: 'inherit' }}`
- 刻度修正为 4 项 `[360, 720, 1080, 1440]`（06:00/12:00/18:00/00:00）

## 三、Vision 摘要压缩

### 问题
AI Vision 分析输出多行长文（引导语+列表），存入 summary 后在时间线段内堆积成冗长无意义文本。

### 解决（三层）
1. **入库压缩** `compactVisionSummary()`（`captureCollector.ts`）：去掉"根据当前屏幕内容"等引导语、砍掉"具体操作包括…"列表尾巴、单行化、限长 90 字
2. **Prompt 限制**（`openaiProvider.ts` SCREENSHOT_SYSTEM_PROMPT_ZH）：追加"只输出 1-2 句工作摘要（60 字以内），不要分段/列表/引导语"
3. **段摘要策略** `buildLocalSegments()`（`dailyCaptureReport.ts`）：段内摘要去重后按出现顺序取 2 条最有代表性的（各截 40 字），不 join 全部

## 四、保活机制 round5（同次会话）

见 MEMORY.md 中 round5 条目。关键：
- 原生 heartbeatTimer 30s push `__fishNativeHeartbeat(Date.now())`
- keepaliveWatchdog 60s tick：任务失联→重注册；15min 周期续签
- Web KeepaliveStatus（web/ok/degraded/dead），90s 无心跳→degraded→自愈→>3 轮 dead
- CaptureSection 显示保活状态条 + dead 红条 + 「重新开启保活」按钮
- aiQueue.ts 全局 AI 串行队列（Vision+日报共用，防并发限流）

## 文件清单
- `app/src/lib/dailyCaptureReport.ts` — 重构为 refreshDailyReport/draft + finalizeDailyReport/final + findTodayDaily
- `app/src/lib/captureCollector.ts` — getDeadlineHour/setDeadlineHour + 常驻 tick 调度 + compactVisionSummary
- `app/src/pages/reports/ReportMarkdownBody.tsx` — splitBlocks 提取 timeline 块，绕过 pre 包裹
- `app/src/pages/reports/ReportTimeline.tsx` — 内联定位兜底 + 4 刻度 + whiteSpace normal
- `app/src/pages/settings/CaptureSection.tsx` — 截稿时间 Select + 保活状态条 + 机制说明
- `app/src/pages/reports/ReportCard.tsx` — 草稿/已截稿状态徽章
- `app/src/App.tsx` — 新调度接入 + beforeunload 改为 refresh（不 finalize）
- `app/src/types/index.ts` + `app/src/store/useReportsStore.ts` — Report.status 字段
- `app/src/lib/aiQueue.ts` — 全局 AI 串行队列
- `app/src/ai/openaiProvider.ts` — Vision prompt 输出格式限制
