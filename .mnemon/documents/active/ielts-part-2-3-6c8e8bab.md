---
id: "6c8e8bab-6548-42ef-9b7d-84fa12944dea"
title: "IELTS Part 2/3 语音识别润色与词汇闪卡复习范围"
description: "Part 2/3 口语练习同步 Part 1 的 polishSpeech 语音识别润色（SpeakingPractice.tsx 状态机移植）；词汇闪卡新增复习范围选择（全部/今天新添加，VocabTab.tsx）。含一个已知 UX 缺陷。"
status: "active"
created_at: "2026-08-28T11:11:35.387Z"
updated_at: "2026-08-28T11:11:35.387Z"
content_hash: "69f715e6fa49a0a950cba3ca2b5d4a4b76f95130ce88088f9bcca9ca82f07715"
source_paths:
  - "app/src/pages/fish-assistant/SpeakingPractice.tsx"
  - "app/src/pages/fish-assistant/VocabTab.tsx"
  - "AGENTS.md"
session_ids:
  - "ce46ff62-21f2-4fdf-821f-ad4572410f3c"
memory_body_ids:
  []
---

# IELTS Part 2/3 语音识别润色 + 词汇闪卡复习范围（2026-08-30）

## 背景
- Part 1（SpeakingChat.tsx）已有语音识别润色：发送答案后并发调用 `AIProvider.polishSpeech`，状态机 idle→loading→result→done，气泡下方常驻润色按钮，可查看修复/替换/忽略/重新润色。
- 用户要求 Part 2/3（卡片翻页界面 SpeakingPractice.tsx）具备同样的润色功能；随后要求词汇闪卡「开始闪卡复习」按钮支持选择复习范围（今天新添加）。
- **用户硬性约定（已写入 AGENTS.md）**：Web 端每次修改完成后必须运行 `bash scripts/sync-webapp.sh` 同步鸿蒙壳，不可遗漏。

## Part 2/3 润色（SpeakingPractice.tsx）
- `app/src/pages/fish-assistant/SpeakingPractice.tsx`——从 SpeakingChat 移植润色状态机，按 `questionId` 为 key：
  - 状态：`polishResults`（Record<qid, PolishSpeechResult>）、`polishLoading`（Set<qid>）、`polishedDone`（Set<qid>）、`polishOpen`（当前展开弹窗的 qid）
  - `autoPolish(qid, answer)`：调 `getAIProvider().polishSpeech({question, topic, answer})`，abort 支持，静默失败
  - `applyPolish` 写回作答框（onAnswerChange）、`ignorePolish`、`rePolish`、跟随切题关闭弹窗 + 卸载中止
  - 无改动的结果自动标记 done（显示 ✓ 识别正常）；`PolishPopover` 绝对定位子组件（修复后文本 + 忽略/替换）
- 作答框下方状态栏（`text.trim()` 时显示）：检测中 / AI 修复可用（点击展开）/ 识别正常（点击重新润色）/ 润色（手动触发）+ 复制按钮
- **自动触发**：「下一题」「提交评分」「提前结束并评分」时对当前题非阻塞触发润色

## ⚠️ 已知 UX 缺陷（待修）
卡片翻页 UI 是线性前进（不可回退），`polishResults` 只对**当前题**渲染。在「下一题/提交」时触发的自动润色为 fire-and-forget——结果按旧题 qid 落库，但用户已切走且无法返回查看，导致自动结果**永远不可见**。目前唯一可见路径是停在当前题时手动点「润色」。
候选修复：① 去掉导航时的自动触发，仅保留手动按钮；② 前进前短暂展示结果（阻断式）；③ 非当前题也展示结果条。修复时注意与 Part 1 一致的状态机语义，勿破坏草稿同步（onAnswerChange / syncDraft）。

## 词汇闪卡复习范围（VocabTab.tsx）
- `app/src/pages/fish-assistant/VocabTab.tsx`——「开始闪卡复习」改为**拆分按钮**：左侧主按钮开始复习，右侧 ◢ 下拉展开范围选项：
  - `全部待复习`（Layers 图标，默认）：`getItemsForReview()` 原逻辑
  - `今天新添加`（CalendarDays 图标）：在到期队列上再过滤 `v.createdAt >= 本地零点.toISOString()`
- 过滤方式：`reviewScope==='today'` 时 `const d=new Date(); d.setHours(0,0,0,0); queue=queue.filter(v=>v.createdAt>=d.toISOString())`——ISO 字符串字典序比较等价时间比较，时间戳用 UTC ISO 存储（项目约定），跨时区正确。
- 点外部关闭（mousedown listener + scopeRef），`AnimatePresence` 动画；选中项高亮 + 图标变色；无词时 toast 区分文案（「今天没有新添加的词汇」）。
- 复习范围为本会话内状态（未持久化）。
- 自定义按钮样式使用 `bg-blue` / `border-blue-600` / `rounded-l-md` 等类，需在真机/浏览器目视确认与语义 token 一致（Tailwind 类不参与 tsc/eslint，构建无法校验）。

## 验证状态
- `npx tsc -b`、`vite build`、对两文件 `npx eslint` 均通过（替换主 ActionButton 前曾有多余 lucide 图标导入，已清理）。
- `bash scripts/sync-webapp.sh` 两次运行 exit 0，111 个文件同步至 `harmony/entry/src/main/resources/resfile/webapp/`。
- 仓库无测试框架；视觉效果需用户在 Web/鸿蒙真机确认。
