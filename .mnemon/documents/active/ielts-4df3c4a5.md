---
id: "4df3c4a5-f428-44a3-b0ef-fc690eafe107"
title: "IELTS 全局划选菜单与范文双语对照"
description: "雅思模式划选→词汇闪卡（AI 释义回填）/高亮渲染 + EssayAnalysis 句下内联双语对照，最终实现记录"
status: "active"
created_at: "2026-08-27T13:50:43.602Z"
updated_at: "2026-08-28T02:22:41.394Z"
content_hash: "3626aebc5d2e6334f70f63435c66fc759cafa130d627cd06c89fc06e332e0450"
source_paths:
  - "app/src/pages/fish-assistant/TextSelectionMenu.tsx"
  - "app/src/pages/fish-assistant/HighlightText.tsx"
  - "app/src/store/useIELTSStore.ts"
  - "app/src/pages/fish-assistant/EssayAnalysis.tsx"
  - "app/src/pages/fish-assistant/WritingCompare.tsx"
  - "app/src/pages/fish-assistant/SpeakingChat.tsx"
  - "app/src/pages/fish-assistant/index.tsx"
session_ids:
  - "74aa29d0-96bd-4a9a-9491-d79dfde6e577"
  - "b7c4755e-ab73-49bc-a92d-d16ae33e8e9d"
memory_body_ids:
  []
---

# IELTS 全局划选菜单与范文双语对照

状态：已实施并上屏（tsc + vite build 通过，111 文件同步鸿蒙壳；commits 940322e / 165e7df / e94da57）

## 功能 1：全局划选菜单（TextSelectionMenu）

雅思模式下任意子功能中选中文字（1-200字符），弹出浮动操作栏：

- **保存词汇**：保存到词汇闪卡复习列表，并自动 AI 生成释义/音标/例句
- **高亮**：将选中文字标记为高亮（amber 色 `<mark>`），在所有接入文本区域可见

### 架构
- `TextSelectionMenu.tsx`：监听 document 级 mouseup，`window.getSelection()` 取选区，`position: fixed` 定位在选区上方（视口钳制 + 上方放不下翻转下方）；ESC/点击外部关闭
- `getSelectionContext()`：向上取最近段落级祖先（P/DIV/SECTION/ARTICLE/BLOCKQUOTE/LI）的 textContent 前 300 字符，作为 AI 上下文
- 挂载位置：`fish-assistant/index.tsx` 中 IELTS 功能子页面容器内（`<div className="absolute inset-0 z-10">` 之后），`enabled={ieltsEnabled}`

### 保存词汇流程（两段式，用户即时反馈 + AI 异步回填）
1. 先落盘基础词条（word=选中文字，exampleSentence=上下文，sourceText=上下文前 200 字符，mastery=0，nextReview=now）
2. `isAIReady()` 时异步调 `ai.chat`（系统提示「雅思词汇助手，只返回 JSON」），prompt 要求返回 `{"phonetic","meaning","exampleSentence","exampleTranslation"}`
3. `parseVocabFromAI` 三重容错解析：```json 代码块 → 裸 JSON → 正则兜底；成功后 `updateVocabItem` 回填
4. AI 未配置/响应异常/失败：词条仍保存，toast 提示「请手动补充释义」

### 高亮状态与渲染
- `useIELTSStore` 新增 `highlights: string[]`（会话级不持久化）+ addHighlight/removeHighlight/toggleHighlight，`partialize` 排除
- `HighlightText.tsx` 为**自包含组件**：内部 `useIELTSStore(s => s.highlights)` 读取（不再接收 highlights prop），正则按长度降序匹配，无高亮时直接返回原文零开销
- 已接入渲染点：EssayAnalysis（范文句子 + 解析摘录）、WritingCompare（逐句对照原文）、SpeakingChat（消息气泡）
- 注意：ChatTab 用 MarkdownRenderer/AutoLink 渲染，未包裹 HighlightText（避免与 Markdown 语法冲突）

## 功能 2：范文解析双语对照（EssayAnalysis）

- 范文全文 CardHead 右侧「双语对照」按钮（Languages 图标），风格与 WritingResult 润色双语一致
- **最终布局为句下内联**（用户否决了早期 grid-cols-2 双栏）：每句英文（含编号联动）下方 `pl-7` 缩进紧跟对应中文译文
- 懒翻译：首次开启调 `AIProvider.translate([modelEssay])`，按记录 id 隔离；翻译中占位 / 失败可重试；切换解析记录自动复位
- `splitTranslationToSentences(text)` — 按中文句末标点（。！？；）切分取逐句译文（zhSents[si] 对应英文句 si，缺句则跳过）

## 文件清单
| 文件 | 变更 |
|------|------|
| `app/src/pages/fish-assistant/TextSelectionMenu.tsx` | 新建（划选菜单 + AI 释义回填） |
| `app/src/pages/fish-assistant/HighlightText.tsx` | 新建（自包含高亮渲染） |
| `app/src/store/useIELTSStore.ts` | 新增 highlights 状态 + partialize 排除 |
| `app/src/pages/fish-assistant/EssayAnalysis.tsx` | 双语对照（句下内联）+ HighlightText 包裹 |
| `app/src/pages/fish-assistant/WritingCompare.tsx` | HighlightText 包裹原文句 |
| `app/src/pages/fish-assistant/SpeakingChat.tsx` | HighlightText 包裹消息气泡 |
| `app/src/pages/fish-assistant/index.tsx` | 挂载 TextSelectionMenu |

## 已知事项
- ESLint 在 SpeakingChat（runAssist 前向引用）与 EssayAnalysis（refs 规则）有**预先存在**的告警，与本次改动无关（stash 验证过）
- 划选保存的多词短语（如 "in conclusion"）作为整体词条保存，释义由 AI 决定；单词效果最佳
