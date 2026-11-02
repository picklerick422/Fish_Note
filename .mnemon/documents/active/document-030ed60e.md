---
id: "030ed60e-0d31-443e-81d4-30876ca2a8cf"
title: "华为云空间备份接入（系统「备份恢复框架」）设计与实现"
description: "鱼记接入华为云空间云备份的路线选型依据、backup_config/BackupExtension 三处注册、单文件载荷与三条恢复路径、ArkWeb localStorage 在 cache 目录导致无法直备的平台约束，以及自查修复的两个缺陷与已验证/未验证状态"
status: "active"
created_at: "2026-09-13T06:07:41.856Z"
updated_at: "2026-09-13T06:07:41.856Z"
content_hash: "e67522ee7977ac8618cc923726693f94807ee59615b93da70beb484cd7bce81f"
source_paths:
  - "harmony/entry/src/main/ets/backup/BackupExtension.ets"
  - "harmony/entry/src/main/resources/base/profile/backup_config.json"
  - "harmony/entry/src/main/module.json5"
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "app/src/lib/cloudBackup.ts"
  - "app/src/pages/settings/DataSection.tsx"
  - "app/src/App.tsx"
  - "app/src/migrate.ts"
  - "docs/harmonyos-shell-guide.md"
  - "AGENTS.md"
session_ids:
  - "8f7a9ed8-492a-48e8-910f-41bf05c86e2e"
memory_body_ids:
  []
---

# 华为云空间备份接入（系统「备份恢复框架」）设计与实现

**日期**：2026-09-13
**关系**：直接回应 [[documents/active/2026-09-13-c7a94619.md]]（id `c7a94619-96c7-4f36-9e4e-b254a3046136`）所记录的能力边界 ——「自动快照挡不住卸载重装；唯一能跨装的备份是用户手动导出 JSON」。本文落地的是给该边界补的第二个出口。
**触发**：用户要求「给鱼记做一个云备份的功能，备份到华为的云空间里」，并指向 `harmonyos_knowledge` MCP 查官方文档。

---

## 1. 结论

采用系统「备份恢复框架」（`BackupExtensionAbility` + `backup_config.json` + `module.json5` 注册）。接入后，用户的**华为云空间「云备份」**、数据克隆、换机迁移会把鱼记数据一起带走；云侧零配置、无需 AGC 开通任何服务。

## 2. 路线选型（本文最该被复用的部分）

| 路线 | 结论 | 依据 |
| --- | --- | --- |
| 系统备份恢复框架 | ✅ 采用 | 云备份 / 数据克隆 / 换机迁移共用同一框架；官方《应用接入数据备份恢复》给出三处注册即可 |
| 端云同步（`app.json5` 的 `cloudStructuredDataSyncEnabled`） | ❌ 排除 | 要求数据存 ArkData 关系型数据库，且必须在 AGC 建容器、逐字段配类型、区分开发/生产两套环境，官方明言「一旦部署到生产环境，数据类型和字段不允许删除或修改」。鱼记数据全在 localStorage ⇒ 等于先重写持久层 |
| Cloud Foundation Kit（云数据库 / 云存储） | ❌ 排除 | 数据落在**开发者**的云资源（需 AGC 项目 + 计费），与「用户的华为云空间」不是同一件事 |

**关键前提（也是必须写代码的原因）**：`backup_config.json` 的 `allowToBackupRestore` **默认为 false**（官方元数据配置表原文即「是否允许备份恢复，默认为 false」）⇒ 不接入的应用，其数据根本不会进入用户的云备份。

## 3. 决定实现形状的平台约束

- ArkWeb 的 DOM Storage（localStorage）落盘在应用沙箱 **cache** 目录。
- `includes` 白名单只允许 `data/storage/el1|el2|el5/` 下的 `database` / `base/files` / `base/preferences` / `haps/*/files` / `haps/*/preferences` / `distributedfiles`；**cache 不在其中**，且没有公开 API 能改 Web 数据的落盘位置。
- ⇒ 云备份**不可能直接搬 localStorage**，只能搬一份由壳侧桥（`runJavaScript` 拉全量）导出的副本。这正是既有「localStorage 自动快照」机制的价值：`localStorage → filesDir →（框架）→ 云空间`。
- 另：官方约束明确备份/恢复**不支持软链接与 `../` 相对路径**，单个应用的备份或迁移有 **15 分钟**上限（超时即失败）。

## 4. 三处注册（缺一不可）

1. `module.json5#module.extensionAbilities`：`type: "backup"`、`exported: false`、`metadata.name` 必须为 `ohos.extension.backup`、`resource: "$profile:backup_config"`
2. `resources/base/profile/backup_config.json`
3. `ets/backup/BackupExtension.ets`（由 `srcEntry` 指向）

本仓库的 `BackupExtension` 只做 hilog、**不碰文件系统**，理由见 §6。

## 5. 载荷与数据流

只备份**一个文件** `filesDir/fishnote-cloud/latest.json`，而不是把 `fishnote-autosave/` 的 5 份滚动快照整目录带走：同样内容体积只有 1/5，且恢复源唯一、不必挑槽位。

它由 `Index.ets` 在**每次写快照成功后同源刷新**（`writeCloudBackup`），保证云侧内容不落后于本地。热路径直接用手中已有内容算指纹，不把刚写下的多兆 JSON 再读回来一遍。

`includes` 只列 `data/storage/el2/base/haps/entry/files/fishnote-cloud/`（`shellContext = UIContext.getHostContext()`，其 `filesDir` 即 `haps/entry/files`）。

指纹目录 `fishnote-state/` **刻意不在 includes 里**（详见 §7.3）。

## 6. 为什么 BackupExtension 不碰文件系统

它跑在独立的 serviceExt 进程里：既没有 ArkWeb（拿不到实时 localStorage），`BackupExtensionContext.filesDir` 是否与 `UIAbilityContext.filesDir` 完全一致也无从在本机验证。把「写文件」交给 UIAbility 侧（确定拿到 `haps/entry/files`），可把「路径不确定性」这一整类问题消灭在源头。

## 7. 恢复的三条路径

### 7.1 启动自动恢复（覆盖换机/重装主场景）
`restoreAutosaveIfNeeded()` 把云载荷当作**第二个恢复源**，判据与本地快照完全一致：载荷里的 `sg-data-created-at` 早于当前值 ⇒ 当前数据是「清空后重新播种」的。换机/重装恰好落在这里 —— 新装首启时 `migrate.ts` 播种写入的是「现在」，必然晚于云备份里的旧值。恢复后写 `fishnote-just-restored` 一次性标记（**刻意不带 `sg-` 前缀** ⇒ 不会被快照采集），Web reload 后弹一次 toast。

### 7.2 设置页显式恢复
`fishnote://cloudRestore`，**不做**新旧判断（用户点了就是要这一份），带二次确认 UI。

### 7.3 反向识别「外部还原」
`fishnote-state/cloud-meta.json` 记录本机写入 latest.json 的指纹（mtime / size / cat）。该目录刻意不在 includes 里 ⇒ 不会被上云、也不会被还原 ⇒ **「盘上文件与指纹对不上」即「这是系统还原回来的备份」**，设置页据此提示并提供恢复入口。

桥共三个：`cloudStatus` / `cloudRestore` / `openCloudSpace`。后者 `startAbility` 到 `hicloud://cloudDrive/getInfo?path=MainActivity`（官方文档给出的云空间首页 deeplink），失败则提示用户手动前往。

## 8. 自查发现并修复的两个缺陷

### 8.1 `purgeAutosaveDir()` 必须连云载荷一起清（倒灌漏洞）
云载荷也是启动自动恢复的来源。原本 `fishnote://purgeAutosave` 只清 `fishnote-autosave/`，于是用户点完「清空全部数据」重启后，壳侧会按「当前数据比备份新」把旧数据从云载荷灌回来 —— 清空功能形同虚设。已改为连带清 `latest.json` / `latest.tmp` / `cloud-meta.json`。

### 8.2 注入脚本是字符串拼装的 JS，`tsc`/`build` 查不出其中的语法错误
改写 `restoreAutosaveIfNeeded` 时漏掉了 `try` 的闭合 `}`（`}}` 应为 `}}` + 语句 + `}`），运行期会抛 `Unexpected token 'catch'`，且会**连既有的本地快照自动恢复一起打挂**。类型检查与打包全部通过 —— 因为它藏在字符串里。

**可复用的验证手法**：用 node 以 mock 的 `localStorage` / `location` 对该字符串求值一遍，两路（本地快照 / 云备份）都要验。`Index.ets` 现有三处此类构造，括号规则是 `if` + `for` 用 `}}` 收、`try` 用 `}` 收。

## 9. 验证状态（诚实记录）

**已做**
- `npm run build`（含 `tsc -b`）与 ESLint 通过；改动的 4 个 Web 文件单独 eslint 零告警（仓库另有 17 个既有告警，与本次无关）。
- `bash scripts/sync-webapp.sh` 已同步产物，并确认新文案进了 Settings bundle。
- Playwright 冒烟打开 `#/settings`：卡片正确渲染、浏览器环境走「不在鸿蒙壳内」降级、`用云空间备份恢复` 正确隐藏、零 console 报错。
- 注入脚本用 node 求值验证（§8.2）。

**未做（本 VM 结构性做不到）**
- **ArkTS 编译**：无 hvigor，NDK clang 也跑不起来 ⇒ `harmony/` 改动未过原生编译，需在 DevEco Studio 构建。
- **数据克隆实机迁移**：官方验证路径需两台真机。
- **云备份实际调度**：权在系统（典型为熄屏 + 充电 + WLAN），应用无法主动触发 ⇒ 载荷新鲜度 = 最后一次自动快照时刻，而非云备份发生的那一刻。

## 10. 对数据安全语义的改变（用户口径）

能跨「卸载重装 / 换机 / 设备丢失」的备份现在有两条：手动导出 JSON（用户自己保存）与华为云空间备份（**前提是用户开了系统云备份开关**，应用无法代办，故设置页提供「打开云空间设置」按钮）。

排查「数据丢失能否恢复」的顺序也应更新为：① 先问是否开过云备份、看设置页「华为云空间备份」区 → ② 找导出的 backup JSON → ③ 看本地快照槽位 → ④ 都没有才是真没了。

## 11. 相关文件

- `harmony/entry/src/main/ets/backup/BackupExtension.ets`（新增）
- `harmony/entry/src/main/resources/base/profile/backup_config.json`（新增）
- `harmony/entry/src/main/module.json5`（注册 extensionAbilities）
- `harmony/entry/src/main/ets/pages/Index.ets`（云载荷与指纹维护、第二恢复源、3 个 `fishnote://` 桥、purge 连带清理）
- `app/src/lib/cloudBackup.ts`（新增，Web 侧桥封装）
- `app/src/pages/settings/DataSection.tsx`（设置页「华为云空间备份」区）
- `app/src/App.tsx`、`app/src/migrate.ts`（恢复 toast；版本重置时消费掉假提示）
- `AGENTS.md`、`docs/harmonyos-shell-guide.md` 第 12 节（仓库内就地文档）

## 12. 官方依据

- 《应用接入数据备份恢复》`document/cn/harmonyos-guides/app-file-backup-extension`
- 《@ohos.application.BackupExtensionAbility（备份恢复扩展能力）》`document/cn/harmonyos-references/js-apis-application-backupextensionability`
- 《@ohos.file.BackupExtensionContext》`document/cn/harmonyos-references/js-apis-file-backupextensioncontext`
- 《应用数据备份恢复验证指导》`document/cn/harmonyos-guides/app-file-backup-dataclone`
- 《端云数据同步云侧环境部署指导》`document/cn/harmonyos-guides/data-sync-with-cloud`
- 《应用数据迁移适配指导》`document/cn/harmonyos-guides/app-data-migration-adaptation`
