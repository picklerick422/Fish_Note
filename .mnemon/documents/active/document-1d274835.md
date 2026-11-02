---
id: "1d274835-e756-4688-8a57-41523b46093c"
title: "华为云空间备份（二）：端云文件协同补全与「云空间里为什么没有鱼记开关」的认知修正"
description: "用户实测反馈「设置>云空间里看不到鱼记开关」后的修正与补全：备份恢复框架不产生应用级开关（附官方文档出处判据）、补接端云文件协同 cloudFileSyncEnabled 作为第二条路径与 location 状态判据、备份范围清单、上云载荷剔除 AI API Key 的脱敏决策，以及已验证/未验证状态"
status: "active"
created_at: "2026-09-13T08:38:33.038Z"
updated_at: "2026-09-13T08:38:33.038Z"
content_hash: "bd44cfcf6050b517148394f7874625446f10dc1330221cfeaac61331f983d9a0"
source_paths:
  - "harmony/AppScope/app.json5"
  - "harmony/entry/src/main/ets/backup/BackupExtension.ets"
  - "harmony/entry/src/main/resources/base/profile/backup_config.json"
  - "harmony/entry/src/main/module.json5"
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "app/src/lib/cloudBackup.ts"
  - "app/src/pages/settings/DataSection.tsx"
  - "app/src/App.tsx"
session_ids:
  - "6755c0a9-8f29-4dfc-8f19-fd668d16c1ce"
memory_body_ids:
  []
---

# 华为云空间备份（二）：端云文件协同补全与「云空间里为什么没有鱼记开关」的认知修正

**日期**：2026-09-13
**关系**：承接 `030ed60e-0d31-443e-81d4-30876ca2a8cf`（《华为云空间备份接入（系统「备份恢复框架」）设计与实现》）。
⚠ **本文在「可见性」这一点上取代该文 §1/§2 的表述**：那两节把「采用系统备份恢复框架」写成了完整答案，而它并不能满足「在设置 > 云空间里看到鱼记开关」这一诉求。该文的技术细节（三处注册、单文件载荷、平台约束、恢复三路径、指纹机制）依然有效。
**触发**：用户实测报障 ——「云空间的设置里面我没有看到我们当前的软件的开启选项呀，是不是你的设置有点问题」。

---

## 1. 核心认知错误（本文最该被复用的部分）

**现象**：用户按引导去「设置 > 云空间」找鱼记的开关，找不到。

**根因**：系统「备份恢复框架」（`BackupExtensionAbility`）**根本不会**在「设置 > 云空间」产生应用级开关。它的产物是整机云备份内容的一部分，用户看不到逐应用条目。

**判据（可复用的查证方法）**：官方文档里「在**设置-云空间**内即可看到应用开关」这句话，**只**出现在两处：

| 字段 | 所属能力 | 文档 |
| --- | --- | --- |
| `cloudStructuredDataSyncEnabled` | 端云同步（需 ArkData RDB + AGC 容器/字段配置） | 《端云数据同步云侧环境部署指导》 |
| `cloudFileSyncEnabled` | 端云文件协同（无需 AGC 配置） | 《端云文件协同适配指导》 |

`BackupExtensionAbility` / 《应用接入数据备份恢复》通篇没有这个说法。**凡是「用户期待在云空间里看到应用开关」的诉求，只能用云同步家族满足。**

**我当时的错误链条**：从「`allowToBackupRestore` 默认 false ⇒ 不接入就进不了云备份」（有原文支撑）推到「进云备份 ⇒ 云空间里有开关」（**无任何依据**）。这一跳没有去反查那句话的出处，就当成结论写进了设计文档与 UI 文案，等于把用户指向一个不存在的界面。

**教训**：从文档 A 成立推出相邻结论 B 时，必须去确认 B 有独立出处；否则要显式标成未验证，而不是写进给用户看的引导文案。**UI 上的引导语是最昂贵的未验证断言**——它会让用户去摸索一个不存在的地方，并合理地把问题归到你身上。

## 2. 现在采用的两条互补路径

两条**共用同一份载荷、同一个刷新点**（`Index.ets` 的 `writeCloudBackup`，在每次快照写成功后调用）：

|  | ① 系统「备份恢复框架」 | ② 端云文件协同 |
| --- | --- | --- |
| 接入 | `BackupExtension.ets` + `backup_config.json` + `module.json5` 的 `extensionAbilities` | `harmony/AppScope/app.json5` 的 `cloudFileSyncEnabled: true` |
| 载荷位置 | `filesDir/fishnote-cloud/latest.json` | `cloudFileDir/fishnote/latest.json`（`/data/storage/el2/cloud/...`） |
| 上云机制 | 系统调度云备份 / 数据克隆 / 换机迁移 | 文件写入成功即由端云协同服务自动上云 |
| 云空间里有开关 | ❌ 没有，**且这是正常的** | ✅ 有，**唯一**会出现鱼记条目的地方 |
| 触发者 | 系统（熄屏 + 充电 + WLAN），应用无法主动触发 | 写文件即触发 |
| 官方定位 | 备份 / 迁移 | 多端同步 |

**② 的生效前提**（官方《端云文件协同适配指导》）：系统 ≥ HarmonyOS **6.0.0.115**、云空间 ≥ **6.0.0.300**、SDK **API 21 Release+**。老设备上该字段被忽略 ⇒ 功能降级为「仅本地」，不报错。

**② 的状态判据**：`fileIo.statSync(path).location` —— `1`=仅本地（尚未上云）`2`=仅云端 `3`=本地+云端；**本地新建文件上云成功后为 3**，所以 `3` 即「已同步到华为云空间」。设置页据此显示状态，无需 `cloudSync.FileSync` 订阅（`FileSync.start()` 可作为「功耗管控拖延同步」时的兜底，本项目暂未使用）。

**路径取值**：`cloudFileDir` 自 API 12 起可用；通过 `shellContext as common.UIAbilityContext` 取（官方说明 UIAbilityContext 提供 `<前缀>/el2/cloud/`）。取不到时返回空串，功能降级为 `supported: false`。

**一个诚实保留**：② 的文档通篇是「多端同步」语义，我**没有找到**「卸载重装后云侧副本会下发回来」的官方说明。所以 ① 仍是备份/迁移的主力，② 的角色是「可见、可控的开关 + 多端一致」，二者不是替代关系。

## 3. 备份范围（= 本地快照的全部内容）

**全部 `sg-*` localStorage 键**，与「本地快照」完全同源、同一份 JSON：

- 便签与笔记本、报告、对话（回忆书）、统计、设置、知识库、微信读书、IELTS/口语/词汇、番茄钟、专注、交互历史
- 自动记录 `sg-captures` —— **体积大头**：其 `screenshotThumb` 是最多 12 张 512px JPEG base64（`useCaptureStore` 的配额：auto 8 + manual 4）

## 4. 上云载荷强制脱敏（安全决策，`redactCloudSecrets`）

`sg-settings.state.ai.apiKey` 是用户填的 **AI API Key** —— 可计费、可冒用的凭据。本地自动快照**保留**完整内容（本地恢复要能直接用），但**上云副本一律剔除**：那份数据会离开应用沙箱的加密边界，落到云侧存储。凭证不进备份是通行做法。

- **失败姿态**：解析失败 / 结构不符时**原样返回** —— 宁可少删，也不能把载荷弄坏。
- **恢复后提示**：`App.tsx` 检测「`provider === 'openai'` 但 Key 为空」时 toast 提示重新填写，避免用户以为功能坏了。
- ⚠ **这类「catch 里返回原文」的脱敏函数必须实测**：它的静默失败模式就是**密钥泄露**，而 `tsc`、构建、lint 全都不会报警。改动后用**真实持久化信封**（`{state:{ai:{apiKey:...}},version:N}`）跑正例与各降级用例。

## 5. 顺带修掉的两个缺陷

- ⚠ **「清空全部数据」必须把两个云副本一起清**（`purgeAutosaveDir` ← `fishnote://purgeAutosave`）。云载荷与云同步副本都是启动自动恢复的来源，只清 `fishnote-autosave` 的话，用户清空后重启会被旧数据**倒灌回来**，清空功能形同虚设。这个缺陷是我自查时发现的，不是用户报的 —— 新增任何「自动恢复来源」时都要回来同步检查这个清理点。
- ⚠ **注入脚本是字符串拼装的 JS，`tsc`/构建查不出其中的语法错误**。三段模板串里 `if` + `for` 用 `}}` 收、`try` 用 `}` 收；把额外语句（如一次性提示键）插在 for 与 try 之间时，最容易漏掉 `try` 的 `}`。本轮真踩过：漏一个 `}` 会让**既有的本地快照自动恢复**一起抛 `Unexpected token 'catch'`。

## 6. 验证状态（区分已验证与未验证，避免再次过度断言）

**已验证**
- `npm run build`（含 `tsc -b`）通过；本次改动的 Web 文件 ESLint **零告警**（仓库另有既有告警，与本次无关）
- `bash scripts/sync-webapp.sh` 已同步产物，并 grep 确认新文案进入 bundle
- **注入脚本**：以 mock 的 `localStorage`/`location` 对两路（本地快照 / 云备份）求值，确认键写入与 reload 均正常
- **脱敏函数**：用真实持久化信封跑 11 个用例全过（主路径抹掉 Key 且 provider/model/theme 等其余字段分毫不动 + 5 类降级输入原样返回）
- **新 UI**：Playwright 注入伪造的 `fishNoteShell` 桥并截获 `fishnote://cloudStatus` 回调，灌入真实形状的 payload，3 个场景（已同步 / 系统还原回来的备份 / 设备不支持端云文件协同）渲染全部正确 —— 同时验证了壳侧 JSON 与 Web 端 TS 类型字段对齐

**未验证（需用户在 DevEco / 真机确认）**
- **ArkTS 编译**：本 VM 无 hvigor，NDK clang 也跑不起来（`mallinfo2`/`arc4random` 符号解析失败），`harmony/` 改动一律未过原生编译
- **数据克隆实机迁移**：官方验证路径需两台真机
- **云备份实际调度**：权在系统，应用无法主动触发
- **② 是否真的出现开关**：取决于设备系统/云空间版本是否达到 §2 的门槛；另 ② 的「卸载重装后云侧副本能否下行」缺官方说明（见 §2 文末保留）

## 7. 本次改动的文件

| 文件 | 改动 |
| --- | --- |
| `harmony/AppScope/app.json5` | 新增 `cloudFileSyncEnabled: true`（② 的接入开关） |
| `harmony/entry/src/main/ets/backup/BackupExtension.ets` | ① 的扩展能力（只 hilog，不碰文件系统） |
| `harmony/entry/src/main/resources/base/profile/backup_config.json` | ① 的 includes 白名单（只列 `files/fishnote-cloud/`） |
| `harmony/entry/src/main/module.json5` | `extensionAbilities` 注册（`type: "backup"`） |
| `harmony/entry/src/main/ets/pages/Index.ets` | 双载荷写入 + `redactCloudSecrets` + `cloudSyncInfo`（location）+ 指纹与三条恢复路径 + 3 个 `fishnote://` 桥（`cloudStatus`/`cloudRestore`/`openCloudSpace`）+ purge 连带清理 |
| `app/src/lib/cloudBackup.ts` | Web 侧桥封装与类型（含 `CloudSyncInfo`） |
| `app/src/pages/settings/DataSection.tsx` | 设置页「华为云空间备份」区：①② 分区展示 + 状态 + 二次确认恢复 |
| `app/src/App.tsx` | 恢复完成的 toast + AI Key 未上云的提示 |

仓库内文档已同步：`AGENTS.md`（架构条目 + 坑）与 `docs/harmonyos-shell-guide.md` 第 12 节（含官方文档出处、版本门槛、验证方法）。
