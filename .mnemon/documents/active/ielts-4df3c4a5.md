---
id: "4df3c4a5-f428-44a3-b0ef-fc690eafe107"
title: "IELTS 全局划选菜单与范文双语对照"
description: "雅思模式划选→词汇闪卡/高亮 + EssayAnalysis 双语对照功能设计与实现记录"
status: "active"
created_at: "2026-08-27T13:50:43.602Z"
updated_at: "2026-08-27T13:50:43.602Z"
content_hash: "5649823a0bca59206a261987071a0a0f45b0cebabe5ed6bc4b4775288341f664"
source_paths:
  - "app/src/pages/fish-assistant/TextSelectionMenu.tsx"
  - "app/src/pages/fish-assistant/HighlightText.tsx"
  - "app/src/store/useIELTSStore.ts"
  - "app/src/pages/fish-assistant/EssayAnalysis.tsx"
  - "app/src/pages/fish-assistant/index.tsx"
session_ids:
  - "74aa29d0-96bd-4a9a-9491-d79dfde6e577"
memory_body_ids:
  []
---

# IELTS 全局划选菜单与范文双语对照

状态：已实施（tsc + vite build 通过，111 文件已同步鸿蒙壳）

## 功能 1：全局划选菜单（TextSelectionMenu）

雅思模式下任意子功能中选中文字（1-200字符），弹出浮动操作栏：

- **保存词汇**：将选中文字一键保存到词汇闪卡复习列表（VocabItem，tag='IELTS'，mastery=0，nextReview=now，立即可复习）
- **高亮**：将选中文字标记为高亮（amber 色底色），在范文解析等文本区域自动显示

### 架构
- `TextSelectionMenu.tsx`：监听 document 级 mouseup，通过 `window.getSelection()` 获取选区，`position: fixed` 定位在选区上方
- `HighlightText.tsx`：纯展示组件，接收 text + highlights[] 数组，用正则按长度降序匹配，包裹 `<mark>` 标签
- 挂载位置：`fish-assistant/index.tsx` 中 IELTS 功能子页面容器内（`<div className="absolute inset-0 z-10">` 之后）
- `enabled` prop 由 `ieltsEnabled` 控制

### 高亮状态
- `useIELTSStore` 新增 `highlights: string[]`（会话级，不持久化）
- `addHighlight` / `removeHighlight` / `toggleHighlight` 操作
- `partialize` 排除 highlights 字段，不写入 localStorage

## 功能 2：范文解析双语对照（EssayAnalysis bilingual toggle）

与 WritingResult 润色双语对照风格一致：

- 范文全文 CardHead 右侧新增「双语对照」按钮（Languages 图标）
- 开启后范文面板切换为左右双栏：左=英文句子（带编号联动）| 右=中文翻译
- 懒翻译：首次开启时调 `AIProvider.translate([modelEssay])`，按记录 id 隔离
- 翻译失败支持重试；切换解析记录时自动复位
- 中文按句末标点（。！？；）切分，与英文句子对应

### 新增辅助函数
- `splitTranslationToSentences(text)` — 将翻译文本按中文句末标点切分

## 文件清单
| 文件 | 变更 |
|------|------|
| `app/src/pages/fish-assistant/TextSelectionMenu.tsx` | 新建 |
| `app/src/pages/fish-assistant/HighlightText.tsx` | 新建 |
| `app/src/store/useIELTSStore.ts` | 新增 highlights 状态 + partialize 排除 |
| `app/src/pages/fish-assistant/EssayAnalysis.tsx` | 新增双语对照（Languages 按钮 + 双栏渲染 + translateEssay） |
| `app/src/pages/fish-assistant/index.tsx` | 引入 TextSelectionMenu 并挂载 |
