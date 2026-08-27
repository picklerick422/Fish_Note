---
id: "e89fbb4c-b7f2-4914-bde4-8881babe6686"
title: "IELTS Part 1 口语练习交互重设计"
description: "补丁7-14：弹窗侧栏停靠、编辑/回退/复制、草稿恢复、题库对话流重排、润色状态机"
status: "active"
created_at: "2026-08-22T02:15:02.360Z"
updated_at: "2026-08-24T03:15:18.295Z"
content_hash: "8b40a9f0d507dbf601b9f649ef42a5fc13375f344338a7e29360453cdf2a9086"
source_paths:
  - "app/src/pages/fish-assistant/SpeakingChat.tsx"
  - "app/src/pages/fish-assistant/speaking.ts"
  - "app/src/pages/fish-assistant/SpeakingTab.tsx"
  - "app/src/ai/provider.ts"
  - "app/src/ai/openaiProvider.ts"
  - "app/src/ai/mockEngine.ts"
session_ids:
  - "f3c6792b-64da-47b9-bf26-5fa259c98c38"
  - "49c2ba6c-08df-4619-91c7-ff8c8bc6dbc7"
  - "7d4de39a-51a6-45d6-b9cb-2d2402fe0cbd"
  - "6ed63206-2981-4025-a678-e1f51759f397"
  - "588b0782-a41a-4ec5-9f81-43d31e21f606"
  - "48509faa-a557-4e71-b936-975a024b506f"
  - "66f1843d-a040-4103-828a-d05bd8e3f083"
  - "5b43ccf1-aa00-4793-b1d4-88185d0b1cbc"
  - "7127dd97-77e2-4ea2-b083-26261ed96486"
memory_body_ids:
  []
---

# IELTS Part 1 口语练习交互重设计

## 状态：已实施（2026-08-22~24，tsc + vite build 通过）+ 十四轮补丁已同步鸿蒙壳（109 文件）

## 调研结论（联网验证）
- **时长**：4-5 分钟；**题量**：8-12 题（典型 8-11 题）
- **结构**：Warm-up 2-3 题（hometown/home/work/study）+ 2 个日常话题各 3-4 题
- **回答长度**：2-3 句（官方 "You don't need long answers"），模式 Answer + Detail + Example
- 来源：IELTS 官方、Keith Speaking Academy、ieltsliz.com

## 实施内容
### 新建
- `app/src/pages/fish-assistant/SpeakingChat.tsx` — 对话式练习核心组件

### 修改
- `app/src/pages/fish-assistant/speaking.ts` — 题库 + 组题逻辑
- `app/src/pages/fish-assistant/SpeakingTab.tsx` — Part 1 路由到 SpeakingChat + 草稿恢复
- `app/src/ai/provider.ts` — 新增 `PolishSpeechInput/PolishSpeechResult` + `AIProvider.polishSpeech`
- `app/src/ai/openaiProvider.ts` / `app/src/ai/mockEngine.ts` — polishSpeech 实现 + Part1 prompt 收紧

## 设计决策
1. 聊天对话式，AI 自动衔接下一题，无需手动"下一题"
2. 每组 8 题（2 warm-up + 6 话题），固定顺序不 shuffle
3. Part1 AI 提示/大纲收紧为短句风格
4. Part2/3 保持卡片翻页不变
5. 语音修复仅补"口胡/断续/识别错"，不改原意与结构；替换后答案进入评分（方案 A，并发不阻塞下一题）
6. 弹窗侧栏停靠（左=guitar AI辅助，右=润色），fixed 定位随滚动跟踪按钮垂直位置
7. 润色按钮常驻气泡下方，状态机：idle→loading→result→done（对号），点击对号重新润色

## 补丁 1（2026-08-22）
- AI 提示/大纲缺失修复：SpeakingChat 补回 AssistPopover
- 题序修复：话题题由 shuffle 改为 slice 保持渐进顺序

## 补丁 2 — 语音修复 polishSpeech
- AIProvider 新增 `polishSpeech`；发送回答后并发调用；结果显示在 user 气泡下方

## 补丁 3 — 弹窗与按钮终版
- 所有弹窗改为 `position: fixed` + `zIndex:200` 的 FloatingPopover
- AI 提示/大纲改为 assistant 题目气泡右侧 6×6 图标按钮

## 补丁 4 — 编辑与回退
- 编辑：Pencil 图标 → inline textarea → Enter 保存/Esc 取消
- 回退：RotateCcw 图标 → 清除该题及之后答案 → 重置进度

## 补丁 5 — 五项修复
- 草稿恢复：SpeakingChat 新增 initialMessages + startIndex props
- 编辑深色适配：bg-white → bg-surface
- AI 按钮对齐：items-start → items-end pb-2.5
- 回退保留历史：不再 slice 删除消息
- 题库全面重排：8 个 Part1 话题按渐进式排列

## 补丁 6 — 对话流最终版
- warm-up 改为固定顺序不 shuffle
- 8 个 Part1 话题全部按"自然对话流"细化
- warm-up 与话题题去重

## 补丁 7 — AI 提示/大纲弹窗修复（2026-08-24）
- 弹窗不可见修复：改用 FloatingPopover fixed 定位脱离 overflow 容器
- 按钮改为气泡右侧小图标（💡📋），底部对齐气泡（items-end pb-2.5）
- 润色无变化时显示 ✓ 识别正常（而非什么都不显示）
- 编辑气泡深色模式修复：bg-white → bg-surface

## 补丁 8 — 编辑/回退/复制（2026-08-24）
- 复制按钮：Copy 图标，navigator.clipboard.writeText，成功 toast
- 回退逻辑修正：保留全部历史消息，仅清除 answersRef + 重置 currentIndex/answeredCount
- rewindTo 补回当前题目气泡（q-{idx}），确保回退后有题目可答
- sendAnswer 增强：已存在 a-{index} 时替换 + slice 清理后续旧消息

## 补丁 9 — 草稿恢复修复（2026-08-24）
- 根因：Part 1 聊天模式下 answersRef 存在 SpeakingChat 内部，SpeakingTab 不知道，syncDraft 从未被调用
- SpeakingChat 新增 onAnswerChange 回调（发送/编辑/润色替换/回退删除时触发）
- SpeakingTab 传入回调：从 chatAnswers 找最后已回答索引，调用 syncDraft
- resumeDraft 重建完整消息历史（assistant 提问 + user 回答交替）

## 补丁 10 — 题库顺序全面重排（2026-08-24）
- 每个 Part1 话题按「自然对话流」排列：身份/概况 → 具体细节 → 日常习惯 → 个人偏好 → 对比/变化 → 深度反思/未来
- warm-up 也固定顺序（身份→日常→偏好），不 shuffle
- warm-up 与话题题去重（"What do you like about your hometown?" → "What is your favourite season?"）
- 每话题 8 题，练习取前 6 道，第 7-8 道为备选

## 补丁 11 — 弹窗侧栏停靠定位（2026-08-24）
- PopoverPos 新增 side: 'left' | 'right' + btnEl: HTMLElement
- calcGutterPos：左侧弹窗贴左边距，右侧弹窗贴右边距；垂直与按钮顶部对齐，上下边界钳制
- FloatingPopover：监听 scroll 事件实时重算按钮垂直位置；入场动画方向跟随 side
- AI 辅助弹窗 → left gutter；AI 润色弹窗 → right gutter

## 补丁 12 — 润色按钮常驻 + 状态机（2026-08-24）
- polishedDone: Set<string> 跟踪已完成润色的消息
- 四种状态：未触发（Wand2 润色）→ 加载中（Loader2 检测中）→ 有修复（Wand2 AI 修复可用）→ 已完成（✓ 识别正常）
- 点击对号 → rePolish：清除旧结果 + 重新调用 AI
- useEffect 自动标记：hasChanges=false 时自动加入 polishedDone
- 忽略/接受修复 → 加入 polishedDone

## 已知待完善
- SpeakingChat onExit 预留未用
- generateSpeakingTopic 仍返回单题
