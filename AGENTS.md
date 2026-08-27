# Fish Note (鱼记)

## Project

- 纯前端智能便签应用：便签/知识库 + AI 整理/报告 + 对话式记忆检索 + IELTS 练习 + 微信读书阅读模块。无后端，全部数据存 localStorage。
- 双栈仓库：
  - `app/` — React Web 应用（主要开发对象，所有 npm 命令都在此目录执行）
  - `harmony/` — HarmonyOS ArkWeb 原生壳，将 Web 产物打包为平板/二合一鸿蒙应用
- 根目录没有 `package.json`；根 `package-lock.json` 是空壳，不要在仓库根跑 npm。
- 背景文档：`app/info.md`、`docs/*.md`、`BACKUP.md`。`docs/superpowers/` 下的 specs/plans 是历史设计，可能已过时；以代码和本文件为准。
- 仓库无 CI 工作流、无 pre-commit 配置（未发现 `.github/workflows`、husky 等）。

## Commands

Web 命令均在 `app/` 下执行：

```bash
npm install        # 首次需要；若遇 EPERM 见 Pitfalls 的 virtiofs 说明
npm run dev        # Vite dev server，端口 3000
npm run build      # tsc -b && vite build（类型检查 + 打包，常用验证命令）
npm run lint       # ESLint
npm run preview    # 预览构建产物
```

- 无测试框架/测试脚本；Playwright 仅作为开发依赖用于手动/截图验证。快速验证 = `npm run build && npm run lint`。
- 无单独的 formatter 脚本/Prettier 配置；ESLint 是唯一静态检查。
- 单测/单包聚焦验证：项目无测试运行器，没有单测命令；用 `npm run build`（含 `tsc -b`）做类型检查级验证。
- 同步 Web 产物到鸿蒙壳（仓库根执行）：

```bash
bash scripts/sync-webapp.sh
```

  该脚本会加载 nvm 的 Node v22.23.1、执行 `npm run build`、清空并重建
  `harmony/entry/src/main/resources/resfile/webapp/`。**涉及 Web 端的改动完成后都应运行它。**

- 鸿蒙壳构建/安装：仓库内没有 hvigorw wrapper 或 npm 脚本；用 DevEco Studio 打开 `harmony/` 后 Run（hvigor 打包 + 自动签名安装）。ARkTS 侧改动无法在当前虚拟机直接编译验证。
- 图标生成：`scripts/gen-icons.py`（需 Python Pillow）。

## Architecture

- `app/src/main.tsx` 是 Web 入口，第一行 `import './migrate'`（顺序敏感，见 Pitfalls）。
- `app/src/App.tsx` 定义 HashRouter 路由：`/`、`/notes`、`/knowledge`、`/fish-assistant`、`/reports`、`/stats`、`/settings`、`/history`、`/reading`、`/reading/:bookId`；`/memory` 重定向到 `/fish-assistant`。
- `app/src/ai/` — 可插拔 AI Provider 层。`provider.ts` 定义 `AIProvider` 接口（已远超早期 7 方法：chat/structure/complete/summarize/extractTodos/generateReport/ask/correctWriting/generateVocabList/generateStudyPlan/generateWritingTopic/generateSpeakingTopic/gradeSpeaking/speakingHint/speakingOutline/generateSpeakingKeySentences/generateModelAnswer/analyzeModelEssay/translate/refinePlanItem/extractKnowledge）。页面只通过 `getAIProvider()` / `isAIReady()` 使用，不直接依赖 mock/openai 实现。
- `app/src/store/` — zustand 状态切片，全部用 `createThrottledStorage()` 持久化到 localStorage（key 统一 `sg-*`）。核心：`useNotesStore`、`useSettingsStore`、`useChatStore`、`useReportsStore`、`useStatsStore`；另有 books/IELTS/speaking/vocab/pomodoro/interactions 等切片。
- `app/src/pages/` — 路由页面；页面有独立子目录（`notes/`、`knowledge/`、`fish-assistant/`、`reading/`、`settings/`、`stats/` 等）存放拆分子组件。
- `app/src/components/` — `shared/` 业务共享组件 + `ui/` shadcn/ui 组件；`Layout.tsx` 为侧栏布局。
- `app/src/lib/` — 工具：`persistStorage.ts`（1000ms 节流写盘）、`download.ts`（浏览器下载 / 鸿蒙壳桥）、`date.ts`、`related.ts` 等。
- `app/src/types/index.ts` — 全局类型；日期时间统一用 ISO 字符串。
- `app/src/migrate.ts` — 数据版本迁移：版本不符时清空全部 `sg-*` 并由 seed 重新注入。
- `harmony/entry/src/main/ets/pages/Index.ets` — ArkWeb 壳主页面：
  - 用 `file://` + `setPathAllowingUniversalAccess` 加载 `resfile/webapp/index.html`（`resource://rawfile` 有 CORS 限制，子资源会被拦截，不要改回 rawfile）。
  - `javaScriptProxy` 注入 `window.fishNoteShell`（saveFile/startMoving/setDarkMode）。
  - `onLoadIntercept` 处理 `fishnote://` scheme 桥：webSearch / weread / openExternal / pickFiles / pickDirectory / openFolder / openFile；`onShowFileSelector` 接管 `.json` 备份导入。
  - `domStorageAccess(true)`、`darkMode(WebDarkMode.Auto)`、`zoomAccess(false)`。
- Vite：`base: './'`（兼容 `file://`）、`@` alias → `./src`、dev 代理 `/weread-proxy` -> `https://i.weread.qq.com`、`manualChunks` 拆分 vendor。`plugin-inspect-react-code` 仅在 dev server 启用。
- TypeScript：`erasableSyntaxOnly: true`（禁止 enum/namespace）、`verbatimModuleSyntax: true`（必须 `import type`）。

## Conventions

- 代码注释与 UI 文案使用中文；新代码保持一致。
- 不使用 `enum` / `namespace`；类型导入必须写 `import type`。
- 新 store 持久化 key 使用 `sg-` 前缀，并通过 `createThrottledStorage()` 包裹，不要直接写裸 `localStorage` 做主要状态。
- 新增 AI 能力时扩展 `AIProvider` 接口并在 mock/openai 实现，页面层只依赖 `getAIProvider()`。
- 主题/设计系统使用 `index.css` + `tailwind.config.js` 中的语义 token 与字号/圆角标尺；不要随意引入任意值（如 `text-[13px]`）或重复自定义 token。
- 不要读取 `design.md`（不在仓库中；注释里引用它时忽略）。
- 不要在 `harmony/entry/src/main/resources/resfile/webapp/` 下手改：它是构建产物（gitignored），由 `sync-webapp.sh` 生成。

## Pitfalls

- `harmony/entry/src/main/resources/resfile/webapp/` 被根 `.gitignore` 忽略，克隆后不存在；必须先跑 `bash scripts/sync-webapp.sh` 再构建鸿蒙壳。
- `app/dist` 在当前虚拟机是指向 `~/.cache/fishnote/dist` 的符号链接；不要把它当普通目录提交/删除，也不要假设它一定存在。
- 项目位于 virtiofs 共享目录时 `npm install` 可能在 bin 链接阶段报 `EPERM`。已知绕过：把依赖装到本地盘（如 `~/.cache/fishnote/appdeps`）再把 `app/node_modules` 符号链接过去；参见 `.claude/settings.local.json` 与 `docs/harmonyos-shell-guide.md`。
- 虚拟机 + 真机共享网络：给用户预览地址时让 Vite 绑定 `0.0.0.0`，用 `hostname -I` 取局域网 IP，不要给 `localhost`/`127.0.0.1`。
- 不要移动 `main.tsx` 里的 `import './migrate'` 位置：它必须在任何 zustand store 水合之前执行。改动 `migrate.ts` 的 `DATA_VERSION` 会清空用户全部 `sg-*` 数据，只在确有破坏性 schema 变更时递增。
- Harmony 壳不用 BrowserRouter：`file://` 下必须保持 HashRouter。
- ArkTS 侧代码在当前环境无法用 DevEco/hvigor 编译验证；改动 `harmony/` 后必须由用户在 DevEco Studio 构建，不要声称已通过原生构建验证。
- 项目无测试框架，不要假设有 `npm test`；也不要为临时改动引入整套测试脚手架（除非用户明确要求）。
- virtiofs 下文件写入工具的「临时文件 + 原子 link」策略在**新建**文件时可能报 `EPERM ... link`（编辑已有文件不受影响）；此时改用 bash heredoc（`cat > path << 'EOF'`）创建，再正常 edit。

## Maintenance

- 后续 agent 发现新的仓库专属命令、约定或坑时，直接就地更新本文件。
- 保持内容准确、简洁；删除已失效条目（例如早期 `AIProvider 7 方法`、`app/` 路由列表等已随功能扩展变化）。
- 本文件是给未来 agent 的快速上手入口；`docs/*.md` 可作深度背景，但不要复制大段文档进来。
