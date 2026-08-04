# 个人知识库 · 执行方案

> 日期：2026-08-03 ｜ 状态：已确认，开始实施
> 定位：`Note.kind='knowledge'` 的独立知识条目层

## 一、共识要点

- **定位**：独立知识条目层。`Note.kind='knowledge'`，复用现有 zustand store 与 localStorage，侧栏新增「知识库」入口，三栏页面（分类树｜卡片列表｜详情/编辑）。知识卡与便签并存、互不干扰，Notes 页默认过滤掉 knowledge。
- **来源（四条入口）**：
  1. 手动新建
  2. 便签「转为知识卡」→ **复制 + `sourceNoteId` 关联**，原便签保留，卡片可跳回原文
  3. 回忆书 AI 答案「收藏为知识卡」
  4. 本地文件夹多格式导入（PDF/docx/图片OCR）
- **分类**：独立 `category` 字段，分类树从 category 派生；标签复用 `tags`；旧数据归"未分类"。
- **AI 检索集成**：回忆书范围新增"仅知识库"；"全部便签/近30天"等范围默认融合知识卡；来源溯源标注 kind。
- **AI 加工**：沉淀/导入时 AI 预填（标题/摘要/分类/关键词）→ 单张确认面板 / 批量待确认列表，用户可改。导入卡**只存 AI 提炼**，原文留源文件。
- **范围**：一期全做（含多格式解析）。

## 二、UI 一致性约束

知识库页直接镜像 `Notes.tsx` 的三栏骨架（NotebookNav｜NoteListPanel｜EditorPane）。

| 维度 | 约束 |
|---|---|
| 设计令牌 | 只用 `bg-surface / border-line / text-ink-* / brand-* / ai-* / bg-subtle / shadow-card / shadow-pop / font-display / tnum`，深浅主题自动适配 |
| 共享组件 | 正文用 `shared/MarkdownRenderer`、空态用 `shared/EmptyState`、弹窗用 `ui/dialog`、图标用 lucide、动效用 framer-motion |
| 交互 | hover 态 `bg-subtle`、Tooltip 快捷键、Toast 走 `notify()`、确认弹窗按钮顺序与 Reports 页一致 |
| 移动端 | 三栏 → 抽屉式（沿 Notes 现有断点行为），不另起炉灶 |

## 三、数据模型改动（`app/src/types/index.ts`）

```ts
export type NoteKind = 'daily' | 'weekly' | 'monthly' | 'memo' | 'plan' | 'knowledge'

export type KnowledgeSourceType = 'manual' | 'note' | 'chat' | 'file'
export interface KnowledgeSource {
  type: KnowledgeSourceType
  refId?: string        // 来源便签 id / 聊天消息 id
  fileName?: string     // 来源文件名（file 类型）
  mimeType?: string
  fileSize?: number
}
// Note 新增两个可选字段（向后兼容）：
//   category?: string   — 知识分类，undefined 归「未分类」
//   source?: KnowledgeSource
```

**关键：不升 `DATA_VERSION`**——`migrate.ts` 版本变更会清空全部数据，而新字段全是可选的，旧 Note 缺 `category` 运行时归"未分类"即可。

## 四、AI Provider 扩展

新增 `AIProvider.extractKnowledge(input, opts?) → KnowledgeDraft`：

```ts
interface ExtractKnowledgeInput { raw: string; sourceHint?: string }
interface KnowledgeDraft { title: string; summary: string; keywords: string[]; category: string }
```

- **openai**：system prompt 要求输出 JSON（摘要 + 要点 + 关键词 + 建议分类），`raw` 截断 ~4000 字符控 token。
- **mock**：本地规则模拟。
- 卡片正文 `contentMarkdown` 由 draft 组装，`keywords`→`tags`、`category`→`category`。

## 五、Web 页面与组件

**路由与导航**
- `App.tsx`：lazy 引入 `pages/knowledge`，注册 `path="knowledge"`。
- `SidebarRail.tsx`：`NAV_ITEMS` 插入 `{ to: '/knowledge', label: '知识库', icon: LibraryBig, shortcut: 'G then K' }`。
- 检查 `CommandPalette` 是否需同步注册。

**新目录 `pages/knowledge/`**

```
├── index.tsx            # 三栏布局（镜像 Notes）：分类树｜卡片列表｜详情
├── CategoryTree.tsx     # 全部 / 各 category（带计数）/ 未分类；新建·重命名·删除分类
├── CardList.tsx         # 搜索（复用 lib/search）、标签筛选、来源图标、摘要、置顶
├── CardDetail.tsx       # MarkdownRenderer + 来源徽标 + 「查看原便签」跳转 + 编辑/删除
├── CardEditor.tsx       # 编辑表单（标题/分类/标签/正文，复用 MarkdownEditor）
├── ConfirmCardDialog.tsx# 单张转卡/收藏：AI 预填 标题/摘要/分类/关键词，可改后保存
├── ImportModal.tsx      # 文件夹导入：解析→AI 提炼→待确认列表（逐卡可改/一键接受）
└── importParsers.ts     # Web 层解析：按扩展名分派 pdf.js / mammoth / txt
```

**既有页面改动**
- **Notes**：过滤 `kind !== 'knowledge'`；操作菜单加「转为知识卡片」。
- **回忆书**：scope 加 `'knowledge'`；`retrieveNotes` 支持 scope；`SourceDrawer` 标注 kind；答案气泡加「收藏为知识卡」。

## 六、壳侧桥（`harmony/entry/.../Index.ets`）

沿用现有 `fishnote://webSearch` 的 URL scheme 通道模式：

- **`pickFiles`**：`DocumentViewPicker` 多选/目录 → `fileIo` 读字节 → base64 过桥回传 `{ name, mimeType, size, base64 }[]`。
- **`ocrImage`**：图片 base64 → PixelMap → `@kit.CoreVisionKit` 的 `textRecognition.recognizeText` → 文本过桥。
- Web 层 `lib/fileImport.ts`：壳内走桥；浏览器降级 `<input type="file">` + FileReader；图片 OCR 提示"仅鸿蒙应用可用"。统一输出 `{ name, text, mimeType, size }[]`。

## 七、依赖与构建

- `npm install pdfjs-dist mammoth`（Web 层，纯 JS 可在 ArkWeb 跑）。
- 动态 `import()` 分包（`pdfjs-dist` 大且非首屏）。
- 完成后必须 `bash scripts/sync-webapp.sh` 同步到鸿蒙壳。

## 八、实施步骤

| # | 任务 | 验收 |
|---|---|---|
| 1 | types：NoteKind/category/KnowledgeSource | `npm run build` 通过 |
| 2 | AIProvider.extractKnowledge（mock+openai） | mock 离线可出草稿 |
| 3 | 路由 + 侧栏入口 + Notes 过滤 | 便签页不混入知识卡 |
| 4 | 三栏页 + 手动新建/编辑/删除 | 分类树计数正确、深浅主题正常 |
| 5 | 便签转卡（复制+关联跳转）+ 答案收藏 | 原便签保留、卡片可回跳 |
| 6 | 回忆书 scope + 检索过滤 + 溯源 kind | "仅知识库"只出知识卡 |
| 7 | importParsers（pdf.js/mammoth/txt + 浏览器降级） | 浏览器可导入 txt/docx/pdf |
| 8 | 壳侧桥 pickFiles + OCR | 真机导入 PDF/图片出提炼 |
| 9 | ImportModal 批量待确认 | 批量导入逐卡可改、一键接受 |
| 10 | 收尾：lint + build + sync-webapp + 数据兼容检查 | 旧数据不丢、全站一致 |

## 附：技术事实（调研结论）

- ohpm 生态无纯 ArkTS 的 PDF/docx 解析库；利用 ArkWeb + Web 层 JS 库（pdf.js / mammoth.js）绕开。
- 图片 OCR 走鸿蒙系统原生 `@kit.CoreVisionKit` 的 `textRecognition`（端侧、离线、支持简繁中英日韩）。
- `retrieveNotes()` 现检索全部未删除便签（不区分 kind），知识卡入库即天然可被回忆书命中；"仅知识库"范围需把过滤推进到检索层。
- `migrate.ts` 升版本会清空全部 `sg-*`，故本次不加字段版本、不升级，靠运行时默认值兼容。
