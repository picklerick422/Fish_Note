# 设置页布局：保留整体长滚动 + 长分组内子页签

> 日期：2026-10-28（二版）· 状态：已实施 · 关联：`app/src/pages/Settings.tsx`、`app/src/pages/settings/*`
>
> 一版「左侧分组导航 + 单面板呈现 + 全局搜索」已实施并验收，但用户反馈希望保留原来「整体滚动」的浏览手感，
> 因此改为二版：**整体结构原样保留，只在内容长的分组内部加左右切换的子页签**。全局搜索组件暂不接线（保留代码）。

## 1. 问题

改造前 7 个分组 / 19 张卡片在一条长滚动里：1440×900 下整页约 **7680px（8.5 屏）**。
`sections` 高度实测：prefs 1154 / ai 737 / weread 565 / shortcuts 632 / capture 2515 / data 1321 / about 449。
其中「偏好」「自动记录」「数据管理」三个分组各自就有一屏以上，是最主要的滚动负担。

## 2. 方案

1. **整体结构恢复原样**：左侧 sticky 锚点导航（scroll spy 高亮）+ 右侧 7 个分组顺序长滚动，页面仍是一条大滚动。
2. **只在长分组内部加子页签**（下划线页签，framer `layoutId` 丝滑滑动）：
   - 偏好：外观 / 编辑器 / 通用
   - 自动记录：采集 / 分析 / 隐私 / 记忆 / 诊断
   - 数据管理：存储概况 / 备份与迁移 / 清理与危险区
   - AI 供应商 / 微信读书 / 快捷键 / 关于：不足一屏，保持整段呈现，无页签。
3. **页签位置**：留在该分组在滚动流中的原位置（分组标题 h2 之下、卡片之上），不吸顶、不浮层。
4. **高度自适应**：页签只控制组内卡片显隐（`display: contents | none`），切换页签后整页高度自然收缩/伸展，
   不固定视口、不做分栏面板。
5. **锚点兼容**：旧深链 `/settings#ai`、`#capture`、`#weread` 仍滚动定位到分组；
   新增 `#<section>-<tab>`（如 `#capture-analyze`）会同时选中对应子页签；点击页签用 `replace` 写锚点。

### 布局

```
PageHeader：设置 · 让 FishNote 按你的方式工作          （全局，不动）
┌───────────────┬─────────────────────────────────────────────┐
│ 偏好        ▎ │ 偏好                                        │
│ AI 供应商  ● │ 外观 | 编辑器 | 通用                        │  ← 组内下划线页签
│ 微信读书      │ ┌─────────────────────────────────────────┐ │
│ 快捷键        │ │ 外观卡片（当前子页）                     │ │
│ 自动记录      │ └─────────────────────────────────────────┘ │
│ 数据管理      │                                             │
│ AI 交互记录 ↗ │ AI 供应商                                   │
│ 关于          │ ┌─────────────────────────────────────────┐ │
│               │ │ 引擎选择 / Prompt 自定义 / 用量说明      │ │
│               │ └─────────────────────────────────────────┘ │
│               │ ……继续向下滚动（自动记录 / 数据管理 / 关于）  │
└───────────────┴─────────────────────────────────────────────┘
```

- 左导航与原版完全一致：`sticky top-24`、`clamp(160px, 15vw, 220px)`、行高 38px、胶囊选中（layoutId `settings-nav-pill`）。
- 右列 `maxWidth: 65vw`（原版值）、不居中：Layout 页标题与正文左边界必须同源。
- 页签条：`role=tablist`、`border-b border-line`、按钮 `h-9 px-3`、选中 `font-medium` + 2px 下划线 `bg-brand-500`，
  下划线用 `layoutId="settings-tab-<section>"` 跨页签滑动。
- 不改变任何设置项的行为、文案与 store 读写；只改变呈现方式。

## 3. 组件契约（Section 组件）

有子页签的分组，Section 组件接收 `tab`：

```tsx
export default function CaptureSection({ tab = 'collect' }: { tab?: string }) { ... }
```

- 页签 id 见 `app/src/pages/settings/sectionTabs.ts` 的 `tabs` 数组（**唯一数据源**）。
- **必须渲染全部卡片**（隐藏仍挂载，保持 DOM 与状态），每张卡片（或同页签的多张卡片）包一层：

```tsx
<div data-sg-panel="collect" style={{ display: tab === 'collect' ? 'contents' : 'none' }}>
  {/* 该子页的卡片，原样保留 */}
</div>
```

`display: contents` 让包裹层不产生盒子，父级 `flex flex-col gap-5` 的布局与改造前完全一致。

- 卡片保留现有 `id`（如 `capture-analyze`），外部锚点兼容。
- 已接入：`PreferencesSection`（39 行起 3 层）、`CaptureSection`（5 层）、`DataSection`（storage/backup 各 1 层 + cleanup 3 层，4 个 `SgModal` 留在包裹层外）。

## 4. 搜索（暂未接线）

一版做的全局设置搜索（`app/src/pages/settings/SettingsSearch.tsx`）与配套 DOM 索引属性仍在仓库，
但二版页面未挂载搜索框——二版的目标是「恢复原结构 + 局部页签」，不额外增加界面元素。
索引属性保留，后续若要挂回搜索，直接复用即可：

| 属性 | 挂载位置 |
| --- | --- |
| `data-sg-section` / `-section-label` | 分组 `<section>` 容器 |
| `data-sg-panel` | 子页签包裹层 |
| `data-sg-card` / `data-sg-title` / `data-sg-keywords` | `SettingCard` |
| `data-sg-row` / `data-sg-label` | `SettingRow` |

## 5. 实测与验收

- 整页高度：**7680px → 4203px**（1440×900；默认页签：外观 / 采集 / 存储概况），约 8.5 屏 → 4.7 屏。
  各分组高度：prefs 392（编辑器页签 570）/ ai 737 / weread 565 / shortcuts 632 / capture 879（分析 591）/ data 241 / about 449。
- 页签切换正常、页面高度随之自适应（采集 4381 → 诊断 3925），切换页签不引起滚动跳动（scrollY 不变）。
- 旧深链 `#ai` / `#capture` / `#weread` 滚动定位正常；`#capture-analyze` → 选中「分析」并定位到自动记录。
- 点左侧导航平滑滚动，scroll spy 高亮正确（滚到底 = 数据管理），滚动补偿 `scroll-mt-24` 生效。
- 1440×900、820×1180、深色主题均正常，无横向溢出、无 console error。
- `npx tsc --noEmit -p tsconfig.app.json` 0 错误；`npm run build` + `bash scripts/sync-webapp.sh` 已同步到鸿蒙壳。
- 截图：`app/_tmp_shots/settings-layout/after2-*.png`（before-* 为一版前的长滚动原样）。
