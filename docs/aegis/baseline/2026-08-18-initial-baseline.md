# Fish Note 初始基线

Date: `2026-08-18`
Status: `initial dual-baseline snapshot`

## 1. Purpose

- 为 Fish Note（鱼记）后续的基线对齐检查提供第一份稳定快照：产品目标、架构 owner、兼容边界。
- 后续改动（尤其跨模块/契约/持久化类）应以此文件 + AGENTS.md 为准绳做 Baseline Check。

## 2. Workspace Structure

- 根目录：`app/`（React Web 应用，主要开发对象）、`harmony/`（ArkWeb 鸿蒙壳）、`scripts/`（构建/同步脚本）、`docs/`（背景与 Aegis 工作区）、`canvas-ui/`（未纳入主线的独立产物，未审计）。
- 无根 `package.json`；npm 命令均在 `app/` 下执行。

## 3. Current Authority Surfaces

- `AGENTS.md`（仓库根）：项目事实、命令、架构、约定、坑的当前权威（本基线大量引用它）。
- `CLAUDE.md`：与 AGENTS.md 同源的环境偏好与架构概述（可能存在轻微过时，以 AGENTS.md 为准）。
- `docs/aegis/`：本次初始化的 Aegis 工作区。
- `docs/superpowers/`：历史 design spec/plan，官方标注"可能已过时；以代码和 AGENTS.md 为准"。
- `docs/*.md`（harmonyos-shell-guide / plan-knowledge-base / performance-review / theme-* / ui-ux-fixes-*）：背景文档。
- Authority gaps：尚无 ADR；尚无稳定产品需求基线文档；`canvas-ui/` 属未审计区域。

## 4. Product / Requirement Baseline

### 4.1 Current Truth

- 纯前端智能便签应用：便签/知识库 + AI 整理/报告 + 对话式记忆检索（RAG）+ IELTS 练习 + 微信读书阅读。无后端，localStorage 持久化。
- 目标用户：个人知识管理 + 雅思备考场景（桌面/鸿蒙平板二合一）。
- 现有功能面（从 AGENTS.md 与代码核实）：路由 `/`、`/notes`、`/knowledge`、`/fish-assistant`、`/reports`、`/stats`、`/settings`、`/history`、`/reading`；雅思模式为 `useIELTSStore.enabled` 全局持久化开关，仅在小鱼助手页顶栏可切换，包含写作批改/学习计划/词汇/口语/对话五个子功能。
- 全部 AI 能力通过 `AIProvider` 接口（`app/src/ai/provider.ts`）+ `getAIProvider()` 使用，mock/openai 双实现是硬约定。

### 4.2 Non-negotiables

1. 无后端；所有数据持久化走 `sg-*` localStorage（`createThrottledStorage` 节流）。
2. 新增 AI 能力必须扩展 `AIProvider` 接口并在 mock/openai 双实现。
3. `migrate.ts` 是首个 import；`DATA_VERSION` 仅在破坏性 schema 变更时递增。
4. Harmony 壳用 HashRouter + file:// 相对路径构建，`webapp/` 为构建产物不手改。
5. UI 文案使用中文；TS 约束 `erasableSyntaxOnly` + `verbatimModuleSyntax`。

### 4.3 Product Non-goals

- 不追求多端（移动端 <768px 明确降级为占位提示）。
- 无账号/云同步。

## 5. Architecture / Runtime Boundary Baseline

### 5.1 Current Truth

- 规范 owner：
  - AI 能力契约 → `app/src/ai/provider.ts`（页面层不得直接依赖实现）。
  - 全局 UI 状态 → `useUIStore`（`sg-ui`：paletteOpen、knowledgeCardMode；已含瞬时 + 跨会话字段混合）。
  - 全局浮层挂载点 → `Layout.tsx`（`CommandPalette` z-[90] / `NotePreviewLayer` z-[200] 先例）。
  - AI 交互记录 → `useRecordInteraction` + `InteractionCategory`（`types/index.ts`）+ History 页 `CATEGORY_OPTIONS`。
  - 雅思业务数据 → `useIELTSStore`（`sg-ielts`，enabled/studyPlans/essays/targetScore 等）。
- 依赖方向：pages → components → (store/lib) → ai；页面禁止反向依赖实现细节。
- z-index 谱系（2026-08-18 核实）：对话框类 50 / 侧栏 40 / CommandPalette 90 / 移动端兜底 100 / NotePreviewLayer 200。
- TypeScript 契约：类型放 `types/index.ts`；provider 输入输出类型同处或类型文件导入。

### 5.2 Architecture Non-negotiables

1. 页面层只通过 `getAIProvider()` / `isAIReady()` 使用 AI。
2. 持久化 key 必须 `sg-` 前缀 + 节流包装；不裸写 localStorage 做主要状态。
3. 不引入 enum/namespace；类型导入必须 `import type`。

### 5.3 Architecture Non-goals

- 不引入测试框架（无测试运行器，验证 = `npm run build` + `npm run lint`）。

## 6. Ownership / Contract Snapshot

| Surface | Owner |
| --- | --- |
| AIProvider 契约 | `app/src/ai/provider.ts` |
| IELTS 模式开关/业务 | `useIELTSStore` |
| 全局顶栏/浮层 | `Layout.tsx` + `usePageHeader` |
| AI 交互历史 | `useInteractionHistoryStore` + History 页 |
| 今日计划 AI 完善 UI（润色弹窗 UI 参考源） | `app/src/pages/home/TodayPlanRefinePopover.tsx` |
| 雅思润色悬浮小窗（UI/入口/持久化） | `IELTSPolishWindow.tsx` + `Layout.tsx` + `useUIStore` |

## 7. Current State and Risks

- 工作区有未提交的既有改动（ai/、pages/、types/ 等，与本任务无关，提交时须按文件隔离）。
- 无 CI/无测试；回归依赖手动验证 + 构建。
- 本项目首个 Aegis 工作区刚初始化，无历史 ADR/基线可对照。

## 8. Alignment Use

- 需求/产品基线新增或冲突 → 对照 §4；架构/契约变动 → 对照 §5。
- 跨模块（契约/持久化/owner 变更）变更按 §4.2、§5.2 硬边界检查；冲突时报 `Design Defect`（基线错）或 `Implementation Drift`（实现漂移），scope 注明 requirements / architecture / both。

## 9. Compatibility Boundary

- 不破坏：`DATA_VERSION` 语义、`sg-*` 现有 key 结构、`AIProvider` 现有签名（扩展只增不改）、HashRouter/file:// 构建、鸿蒙壳桥接（`fishNoteShell`）。
- 新增持久化字段必须向后兼容（zustand persist 合并旧态）。
