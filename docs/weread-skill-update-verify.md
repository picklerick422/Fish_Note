# 微信读书 Skill 更新机制 · 独立验证报告

- 验证人：verifier（独立验证工程师，只读验证，未修改任何仓库源码）
- 日期：2026-10-26
- 被测范围：`wereadSkill.ts` / `wereadSkillPackage.ts` / `wereadSkillUpdater.ts` / `useWereadSkillStore.ts`（新增，untracked）+ `weread.ts` / `wereadApi.ts` / `useBooksStore.ts` / `useSettingsStore.ts` / `WereadSection.tsx` / `reading/index.tsx` / `vite.config.ts` / `harmony/.../Index.ets`（改动）
- 验收基准：`.scratch-weread/CONTRACT.md`
- 环境：本机 Node v22（`app/node_modules` 已装，未 npm install）；无真机/无 ArkTS 编译器；用 `app/node_modules/esbuild` 把被测模块打成 CJS 后在 Node 里用自建 `localStorage`/`navigator`/`window` mock 运行（脚手架在 `.scratch-weread/verify/`）。

## 一、结论

**判定：需修复后发布（无阻塞级缺陷）。**

核心链路（版本动态化、URL 白名单、真实官方 zip 解析、校验链、原子安装/回滚、单飞、升级后只重试一次、失败沿用旧版本）经 230 条测试用例逐条验证通过，**未发现数据损坏、旧包被破坏、白名单绕过、路径逃逸**；`npm run build` 通过，功能相关文件 lint 零问题。

需修复的是 1 个中等级健壮性缺陷（超时路径状态卡死 + unhandledRejection + UI 未捕获异常）和若干低等级/一致性缺陷，详见 §4。若发布窗口紧，可在「已知问题」记录后发布，但建议先修 D1/D2（改动很小）。

## 二、验证结果总表

| # | 验证项 | 结论 | 说明 |
|---|---|---|---|
| 1 | 静态审阅（4 新增 + 8 改动） | **PASS（有缺陷）** | 架构与契约一致；发现 2 中/低缺陷 + 8 提示项，见 §4 |
| 2 | 运行测试（真实 zip / 负例 / 原子性 / 状态机 / 单飞 / 重试） | **PASS** | 230 用例全部通过（skill 81 + package 64 + store 26 + updater 59），0 FAIL |
| 3 | 构建与静态检查 | **PASS（附归因）** | `tsc -b --force` 0、`npm run build` 0；skill 相关 10 文件 eslint 0；仓库整体 lint 仍 14 errors，全部为既有基线/并发会话无关文件，见 §8 |
| 4 | UI 接线走查 | **PASS（有缺陷）** | 设置页/读书页接线完整；读书页 upToDate 误报 error、设置页主按钮总是 force，见 §4/§6 |
| 5 | 5 类边界情况 | **PASS** | 逐条处理与用户提示见 §5 |
| 6 | 壳侧 ArkTS 走查 | **PASS（未编译）** | 桥分支/白名单/1MB/超时/每分支回调齐全，顺序正确；ArkTS 无法本机编译，风险点见 §7/§9 |

**运行测试总计：230 PASS / 0 FAIL**（另有 2 个超时探针专门用于暴露 D1 缺陷，见 §3.6）。

## 三、运行测试结果（关键实证）

测试方式：esbuild 打包为 CJS（`platform=node`，`@` alias 指向 `app/src`），mock `localStorage`（可注入 setItem 失败/配额错误）、`navigator.onLine`、`window.fishNoteShell`；真实官方 zip（`.scratch-weread/weread-skills.zip`，27999 B，md5 `ba6fccef2e5bdded5da5401f490f6bdc`）作为正例输入。

### 3.1 纯函数（run-skill.cjs，81 PASS）
- `compareVersion`：1.0.5>1.0.4、1.0.10>1.0.9、1.10.0>1.9.9、相等=0、缺失段补零、非法段按 0、空串安全。
- `parseUpgradeInfo`：对象（message+upgrade_url）/仅 message/字符串/null/undefined/数组/空对象（默认文案）/`msg`/`upgradeUrl` 别名/空白串→null。
- `isAllowedSkillUrl`：`http://`、`https://user@cdn.weread.qq.com/x.zip`、`user:pass@`、`cdn.weread.qq.com.evil.com`、`evil.com/?x=cdn.weread.qq.com`、`:8443`、`:80`、`javascript:`、`data:`、`file:`、空串、非 URL、反斜杠混淆**全部拒绝**；`https://cdn.weread.qq.com/skills/weread-skills.zip` 通过。大写 `CDN.WEREAD.QQ.COM` 被判为同一官方主机（`URL.hostname` 自动小写）——与任务清单「大写应拒绝」的字面预期不同，但非安全漏洞（仍是官方主机），记 INFO。
- `resolveUpgradeUrl`：gateway → message 正则 → fallback 顺序正确；非白名单 URL 被跳过；尾随中文标点被清理。
- `readVersionFromSkillMd`、`normalizeSkillPath`（`../`/绝对路径/盘符/非 .md 拒绝；`.MD` 大小写接受）、`md5Hex`（与 node crypto 8 种尺寸逐字节一致）、`decodeUtf8`、base64 编解码（含换行输入）均正确。

### 3.2 真实 zip 正例 + 负例（run-package.cjs，64 PASS）
- 正例：md5 与 ETag 一致、`version=1.0.5`、10 个 `.md`、`weread-skills/` 顶层被剥离、每文件 md5 32 hex；ETag 无引号 / `W/"..."` / 大写 hex 均可，非 md5 格式 ETag 被忽略（不误伤）。
- 负例（原样捕获文案）：空内容→「下载内容为空」；>1MB→「下载内容过大（1024KB > 1MB 上限）」；截断 5000B→「下载内容校验失败（压缩包损坏或 CRC 错误）」；声明长度不符→「下载内容校验失败（声明 100 字节，实际 27999 字节）」；ETag 不符→「下载内容校验失败（ETag 与内容不一致）」；**28 处随机翻转字节全部被 CRC 拒绝**；删 SKILL.md→「Skill 包缺少 SKILL.md」；无 version→「SKILL.md 缺少合法版本号（front-matter version）」；仅 SKILL.md→「Skill 包不完整（仅有 SKILL.md，缺少子说明文件）」；非 `.md` 条目不计数（files 仍 10）；单文件 >256KB→「Skill 文件过大：big.md（256KB > 256KB）」；65 文件→「Skill 包文件数超出上限（65 > 64）」；版本不升→「候选版本 v1.0.5 不高于当前版本 v2.0.0，已拒绝安装」。
- 其他形态：JSON manifest 正例（9.9.9）通过；JSON 内嵌 `zipBase64` 递归解析通过；坏 JSON→「Skill 包 JSON 解析失败」；未知文本→「无法识别的下载内容类型（既不是 zip、JSON manifest，也不是 SKILL.md）」。JSON manifest 中的 `../evil.md`、`/etc/absolute.md`、`C:/win/evil.md` 条目被 `normalizeSkillPath` 丢弃。
- 路径穿越备注：JSZip 会把 zip 内 `weread-skills/../evil.md` 归一成根级 `evil.md` 并被当合法文件收下，`../../etc/passwd.md` 同理——**无文件系统逃逸**（包只作为 JSON 存 localStorage，从不落盘），记为提示项（§4 D8）。

### 3.3 安装原子性 / 回滚（同 run-package.cjs，全部 PASS）
- 首次安装：只写 `sg-weread-skill`，无 previous，tmp 清理。
- 二次安装：current 更新、previous=旧包。
- **注入第 2 次 `setItem` 抛普通错误 → 返回 false、旧主键与 previous 原样未动、tmp 清理**（关键验收点）。
- 注入 `QuotaExceededError` → 走「丢 previous 重试」成功，current 更新、previous 丢弃。
- 回滚：`rollbackSkillPackage()` 恢复 previous 并清空 previous；无 previous 返回 false。
- 主键坏 JSON → `loadInstalledEnvelope` 返回空并删除坏主键（自愈）；tmp 残留被清理；无 localStorage 时 install=false / load=null；存储内 content 被改（md5 不符）→ 整包被拒。

### 3.4 store 状态机与版本真源（run-store.cjs，26 PASS）
- `getActiveSkillVersion`：有合法包→包版本；无包→内置 1.0.5；主键损坏→1.0.5 且坏键被删；内容被篡改→1.0.5 且 `current=null`；`current` 被写成无 SKILL.md 的包→1.0.5 且 `lastError='本地 Skill 包校验失败，已回落内置版本'`（防御分支可达）。
- `beginUpgrade` 重入返回 false；`failUpgrade` 置 failed/upgrading=false/lastError/lastCheckAt；`applyInstalled` 回读落盘结果、清空 upgradeInfo、stage=done。
- 持久化实测：`sg-weread-skill-state` 只含 `{lastCheckAt,lastUpgradeAt,lastError,autoUpdate}`（version 1），**不含** current/previous/upgrading/stage/progress/upgradeInfo/pendingRequest；包体仍在 `sg-weread-skill`。
- 设置页开关与 store 镜像双向同步。

### 3.5 updater（run-updater.cjs，59 PASS）
- **单飞**：并发两次返回同一 Promise、全程只下载 1 次；陈旧锁（>2min）可另起一代；手工置 `upgrading=true` 模拟异常中断后新请求能复位并成功。
- **仅重试一次**：`withSkillAutoUpgrade` 升级成功后业务函数共调用 2 次并返回业务结果；持续要求升级→调用仍 2 次+明确拒绝文案；本地已最新但网关仍要求→不重试业务函数+明确文案；非升级错误原样抛、不下载。
- URL 安全：显式非白名单 `upgradeUrl` → 下载 0 次、拒绝文案「更新地址不在微信读书官方域名白名单内，已拒绝下载」、锁正常释放；store 内非白名单 URL 回落 fallback。
- 离线：`navigator.onLine===false` → 不下载、文案「无法连接更新服务器，已继续使用本地版本 v1.0.4」、锁释放。
- 自动预检：开关关闭/TTL 内/离线均不下载；TTL 到期自动升级成功；下载失败吞异常返回 null 且记 lastCheckAt（防重试风暴，注释已说明）。
- `retryPendingRequest`：无 pending→false；pending='syncAll' 且网关失败→false 且 pending 清空；`rollbackSkill` 回滚生效并同步 store 镜像。
- `isWereadUpgradeError`：真实实例、跨 bundle 的同名 Error 均识别；普通 Error/普通对象不误判。

### 3.6 超时探针（暴露 D1，非 PASS 项）
- 下载永久挂起 + 自动预算 20s：`elapsedMs=20011`，返回 null，但 `upgrading=true`、`stage=downloading`、`lastError=null`，且**下一次 tick 出现 1 个 unhandledRejection：`更新超时，已继续使用本地版本`**。
- 下载永久挂起 + 手动预算 90s：`elapsedMs=90078`，返回的 Promise **rejected**（`更新超时，已继续使用本地版本`），同样 `upgrading=true`、`lastError=null`、unhandledRejection 1。
- 影响：设置页/读书页按钮 `disabled={upgrading}` 无法再点；`maybeAutoUpdateBeforeSync` 因 `state.upgrading` 直接返回 null；无任何用户提示，只能刷新页面恢复（真实壳内下载有 45s 桥超时，故手动 90s 超时在壳内不可达；20s 自动预算 < 45s 桥超时，**每次慢网自动更新都会触发该路径**；dev 代理 `fetch` 无超时，可能永久卡住）。
- 另注：`withTimeout` 只让外层 Promise reject，内层 `runUpgrade` 仍在跑且 `generation` 未变，故内层最终完成时仍会 `applyInstalled`/`failUpgrade`——多数情况下状态会在 45s 内自愈，但超时文案已丢失、且期间 UI 卡住；若内层永不结束则永久卡住。

### 3.7 生产 CDN 实测（补充正例）
- `curl https://cdn.weread.qq.com/skills/weread-skills.zip`：HTTP 200、`content-length: 27999`、`etag: "ba6fccef2e5bdded5da5401f490f6bdc"`、`content-type: application/zip`、server tencent-cos；下载文件 md5 与本地 zip **完全一致**。说明 fallback URL 有效、真实 ETag=内容 MD5 的假设成立、正例与线上现状一致（下载件存于 `.scratch-weread/verify/cdn-weread-skills.zip`）。
- 备注：响应未出现 gzip 内容编码；壳侧已强制 `Accept-Encoding: identity`，dev 代理路径未观察到 content-length 不一致风险（但若 CDN 未来改 gzip，dev 路径可能因解压后长度≠头长度而误报，见 §9）。

## 四、缺陷清单

| ID | 严重度 | 位置 | 问题 | 复现 | 建议 |
|---|---|---|---|---|---|
| D1 | **中** | `app/src/lib/wereadSkillUpdater.ts:202-210`（`withTimeout` + `void task.finally(...)`）；`app/src/pages/settings/WereadSection.tsx:102`；`app/src/pages/reading/index.tsx:83` | 超时后 `upgrading` 保持 true、`stage=downloading`、`lastError=null`；`void task.finally(...)` 在超时 reject 时产生 unhandledRejection；两处 UI `await requestSkillUpgrade()` 无 try/catch，超时会抛未捕获异常 | 令 `wereadSkillDownload` 永不 resolve：手动路径 90s 后 Promise reject、状态卡在 downloading、unhandledRejection=1；自动路径 20s 后同上且 `maybeAutoUpdateBeforeSync` 返回 null | ① `void task.then(()=>{},()=>{})` 或 `task.catch(()=>{}).finally(...)` 消除 unhandledRejection；② 超时分支主动 `failUpgrade('更新超时…')` 并把 `upgrading` 复位（或 `withTimeout` reject 时 `generation+=1` 使内层结果作废）；③ UI 两处加 try/catch 并 `notify.error`；④ dev 代理 `fetch` 加 `AbortSignal.timeout` |
| D2 | 低 | `app/src/pages/reading/index.tsx:84-87`（对比 `WereadSection.tsx:108-110`） | `ok:false + upToDate:true`（当前已是最新）被当 `notify.error('更新失败：当前已是最新版本…')` 展示，语义错误；该状态下 banner 只能点 X 关闭 | 本地 1.0.5、CDN 1.0.5、网关仍要求升级 → 点读书页「立即更新」→ 红色 error toast | 与设置页对齐：先判 `result.upToDate` → `notify.info`，其余才 error |
| D3 | 低 | `app/src/pages/settings/WereadSection.tsx:242` + `:102` | 主按钮「检查并更新」**总是** `runUpdate(true)`（force=true），绕过 `parseSkillPackage` 的「版本不升反降」闸门：若 CDN 暂回退旧版本会把本地较新包装回旧版本；且主按钮永远走重装，`upToDate` 分支在设置页主按钮不可达（每次点击都重新下载安装） | 本地手动装 1.0.6 后点主按钮，CDN 1.0.5 → 安装成功并降级 | 主按钮改为 `runUpdate(false)`；把 force 留给明确语义的「重装/修复」入口（当前 error 重试按钮已是 false，语义正好相反，需对调或拆两个按钮） |
| D4 | 低 | `wereadSkillPackage.ts:353` vs CONTRACT.md:69；`wereadSkillPackage.ts:185-200` vs CONTRACT.md:60-64；`useWereadSkillStore.ts:161` vs CONTRACT.md:78；`useWereadSkillStore.ts:136-145` vs CONTRACT.md:92 | 契约/代码不一致：① `installSkillPackage` 无 `opts?:{forceInstall?}`（force 在 parse 层处理，功能等价）；②「单 SKILL.md 形态」解析支持但 finalize 要求 ≥2 文件 ⇒ **该形态永远装不上**（死路径）；③ persist 未含 current/previous（实现更合理，避免双写）；④「失败也更新 lastCheckAt」偏离契约「成功后更新」（注释说明为防重试风暴，可接受） | 代码走查 + 单 SKILL.md 正例被「Skill 包不完整」拒绝（已实测） | 更新 CONTRACT.md/`docs/weread-skill-update.md` 使其与实现一致；明确「单 SKILL.md 不支持」或放宽 files 下限 |
| D5 | 低 | `app/src/lib/wereadSkillUpdater.ts:241-271` + `app/src/store/useBooksStore.ts:313-316` | `withSkillAutoUpgrade` 内部吞掉首个升级错误后，重试仍失败抛的是**普通 Error**；`syncAll` catch 只在 `isWereadUpgradeError` 时 `setPendingRequest('syncAll')`，该路径不置 pending ⇒ 「网关要求升级但自动升级失败」后，用户手动更新成功时设置页不会自动重放上次同步（读书页会兜底 `syncAll()`） | mock：网关持续要求升级 → syncAll 抛错 → 手动更新成功 → `retryPendingRequest()` 返回 false | 在 updater 的两个失败分支（upToDate / 仍要求升级）显式 `setPendingRequest('syncAll')`（当 trigger==='gateway-error'） |
| D6 | 低 | `harmony/entry/src/main/ets/pages/Index.ets:43`（`WEREAD_SKILL_VERSION='1.0.4'`，用于 2993-2998） | 壳侧仍保留硬编码旧版本；仅当 Web 传入的 `data` 非法 JSON 时兜底使用，正常路径原样透传 Web 拼好的动态 `skill_version`（无阻断），但与本仓库「版本唯一真源是本地包」的约定冲突，易误导后续维护 | 走查 | 删除该常量；兜底请求体不带 `skill_version` 或带 `0.0.0` 并留日志；或从 Web data 中透传 |
| D7 | 提示 | `app/src/lib/weread.ts:149-152`；`wereadSkillUpdater.ts:92-108`；`wereadApi.ts:50-57` | ① dev 路径只允许 `cdn.weread.qq.com`，而白名单含 `weread.qq.com`/`i.weread.qq.com` ⇒ 若网关 `upgrade_url` 指向后两者，壳内可下、dev 必失败；② 若 `upgrade_url` 在官方域但指向文档页（非 zip），当前会优先使用它并解析失败，**不会回退 fallback URL 重试**；③ `expectOk` 把任意非 null `upgrade_info`（含空对象 `{}`，会得到默认文案）都判为需要升级（真实网关 schema 未验证） | 走查 + 未捕获真实 upgrade_info | 解析失败且 URL≠fallback 时用 fallback 重试一次；dev 放宽到白名单三主机或明确提示；`parseUpgradeInfo` 对空对象返回 null（或 expectOk 仅在存在实质字段时判升级） |
| D8 | 提示 | `app/src/lib/wereadSkillPackage.ts:90-107`（readZipEntries） | zip 内 `../` 条目被 JSZip 归一化后作为合法根级 md 收下（无落盘，故无逃逸风险）；JSON manifest 路径则会被 `normalizeSkillPath` 拒绝——两种形态行为不一致 | 构造含 `weread-skills/../evil.md` 的 zip → 作为 `evil.md` 收下 | 对原始 `entry.name` 显式检查含 `..` 段则拒绝整包（防御一致性） |
| D9 | 提示 | `app/src/store/useBooksStore.ts:303-320` | `syncing` 置位在 `syncShelf` 完成之后（既有行为），新增的 `maybeAutoUpdateBeforeSync()` 最长 20s 把「双开窗口」拉长：双击同步可并发执行两次 `syncShelf`（既有竞态被放大；updater 单飞只防重复下载 Skill，不防重复拉书架） | 走查；连续点两次同步后首次预检期间 | 在 `await maybeAutoUpdateBeforeSync()` 之前先置一个独立 `syncing/prechecking` 标志或用 store 级 inFlight 标志 |
| D10 | 提示 | 契约/文档层面；`WereadSection.tsx:295-324` 等 | 实现者文字回报与磁盘代码不符（回报称 `parseSkillPackage(dl)` 单参、trigger 为 `'auto-before-sync'|'upgrade-error'|'retry-pending'`；磁盘实际为 `parseSkillPackage(dl, opts)`、trigger 为 `'manual'|'before-sync'|'gateway-error'`）。已按 Lead 指示以磁盘代码为准验证；此处仅记录回报失真 | — | 以代码为准更新实现者回报/文档 |

### 已确认无问题的关键安全/数据点
- URL 白名单：Web 侧（`https` + 三主机精确匹配 + 拒 userinfo + 端口仅 443/空）与壳侧（重建为 `https://` + canonical host + authority 正则拒绝 `@`/反斜杠/空白，端口仅 443，去 fragment）**双层校验**；`cdn.weread.qq.com.evil.com`、`evil.com/?x=cdn.weread.qq.com`、`https://user@…`、非 443 端口、`javascript:` 均被拒。
- 不向 CDN 发 API Key：壳侧下载仅 `Accept-Encoding: identity` + UA，无 Authorization；Web 侧 dev fetch 也不带 Key。
- 不执行包内容：仅 JSZip 解析 + UTF-8 解码 + 文本存 localStorage，无 eval/无动态 import/无落盘。
- 原子安装：tmp → 回读严格相等 → 校验信封 → 主键 → 删 tmp；失败清理 tmp；配额不足降级丢 previous 重试；主键损坏自愈；回滚可用。真实验证「第 2 次 setItem 失败时旧包完好」。
- 版本真源：网关请求体 `skill_version` 全部来自 `getActiveSkillVersion()`（`weread.ts:68`、`:102`、`:284`），无硬编码残留（Web 侧）；包损坏自动回落内置 1.0.5。

## 五、5 类边界情况逐条判定

| 用户提出的边界 | 代码处理 | 用户提示 | 判定 |
|---|---|---|---|
| ① `upgrade_url` 不可用 / 下载失败 | `resolveSkillDownloadUrl`（`wereadSkillUpdater.ts:92-108`）显式 URL 需过白名单，否则抛「更新地址不在微信读书官方域名白名单内，已拒绝下载」；线索顺序 opts→store.upgradeInfo→message 正则→fallback（`wereadSkill.ts:136-152`）；下载层壳桥/代理每条失败路径都有明确中文错误（`weread.ts:118-240`）；网络类错误映射为「无法连接更新服务器，已继续使用本地版本 vX」（`wereadSkillUpdater.ts:117-123`） | 手动：设置页 feedback 红色条 + `notify.error` + 可「重试」（`WereadSection.tsx:250-286`）；读书页 banner + toast；自动：静默、不阻断同步，诊断区留 lastError | **PASS** |
| ② 内容不完整 / 校验不通过 | 空/>1MB/长度不符/ETag 不符/CRC 错/缺 SKILL.md/version 非法/文件数/单文件大小/路径不安全/版本不升 全部有独立中文错误（`wereadSkillPackage.ts:218-241`、`:168-200`、`:90-107`）；校验失败在安装前抛出 ⇒ 旧包恒不被破坏（原子写 + 回读校验） | 同①；文案直接可读，含具体原因；旧版本继续可用 | **PASS** |
| ③ 本地文件缺失 / 包损坏 | `loadInstalledEnvelope` 坏 JSON 删主键返回空（`wereadSkillPackage.ts:297-323`）；`getActiveSkillVersion` 无包/不可用→`BUNDLED_SKILL_VERSION` 并记 lastError（`useWereadSkillStore.ts:181-194`）；安装前 `normalizeStoredPackage` 重算 md5 拒篡改 | 设置页诊断区显示「当前生效/来源/上次失败」；版本徽标显示「（内置）」 | **PASS** |
| ④ 更新过程中重复触发 | `requestSkillUpgrade` 单飞：未过期 inFlight 直接返回同一 Promise，2min 陈旧锁另起一代（`wereadSkillUpdater.ts:183-212`）；`beginUpgrade` 重入返回 false（store:111-116）；UI 按钮 `disabled={upgrading}`（设置页 :242、读书页 :115）；页头同步按钮 `disabled={syncing||upgrading}`（reading:142） | 暂无重复提示文案（第二次点击直接复用/被禁用），符合预期 | **PASS**（实测并发只剩一次下载） |
| ⑤ 无网络 | `navigator.onLine===false` 快速失败并给「无法连接更新服务器，已继续使用本地版本 vX」（updater:138-140）；网络异常正则映射同文案（:117-123）；自动预检离线直接 null 不打扰（:224） | 手动：红色 feedback/toast；自动：静默 | **PASS** |

补充：更新成功后仍被网关要求升级 → 只重试业务一次，然后抛「已更新到 vX 但仍被要求升级，请等待官方新版本或更新应用」；本地已最新但网关仍要求 → 「当前 Skill 已是最新版本 vX，但网关仍要求升级…」，均不无限重试（已实测）。

## 六、UI 接线走查（file:line）

### 设置页 `app/src/pages/settings/WereadSection.tsx`
- 版本区块：`installedVersion = currentSkill?.version ?? BUNDLED_SKILL_VERSION`（:70）；徽标「vX（已更新 · 时间）/（内置）」:220-230；副文案「最近检查/上次失败」:231-240。
- 主按钮「检查并更新」:242-246，`disabled={upgrading}`；按 stage 变文案「检测中/下载中 N%/校验中/安装中/更新中」:122-130；`upgrading && stageMessage` :248。
- 结果反馈条（success/info/error + error 可重试）:250-286；重试按钮 `disabled={upgrading}` :279。
- 自动更新开关（Switch）+ 说明文案 :291-306，`checked={autoUpdate}`、`onCheckedChange` 写设置 store + toast。
- 诊断折叠区 `DiagPanel label="Skill 更新诊断"` :308-324：当前生效/来源、最近检查/更新、上次失败、网关提示、文件数/总 KB。
- 卡片下方 `upgradeInfo?.message` 一行提示 :330+。
- **缺陷 D2 的设置页对照**：upToDate 分支处理正确（:108-110，info）；**缺陷 D3**：主按钮总 force=true（:242 → :102）。

### 读书页 `app/src/pages/reading/index.tsx`
- 订阅 upgradeInfo/upgrading/currentSkill :53-57。
- 横幅条件 `upgradeInfo?.message` :99-100（安装成功 `applyInstalled` 会清空 upgradeInfo；X 按钮 `setUpgradeInfo(null)` :124 可关闭）；标题「微信读书 Skill 需要升级 · 当前 v{skillVersion}」+ message :104-109；「立即更新」按钮 `disabled={upgrading}` :115-121。
- 空态分支插入 banner :182；书架网格分支插入 :206。
- `runUpgrade` :82-93：成功 → toast + `retryPendingRequest()`；无 pending → `syncAll()`（重放同步）✓；**失败/upToDate 一律 error toast**（D2）。
- 页头同步按钮 `disabled={syncing || upgrading}` :142-151，`upgrading` 时显示「Skill 更新中…」:151。
- **缺陷 D1 的 UI 侧**：`await requestSkillUpgrade(...)` 无 try/catch（:83）；设置页 :102 同样。

## 七、壳侧 ArkTS 走查（`harmony/entry/src/main/ets/pages/Index.ets`，本机无法编译）

- `onLoadIntercept` 分支顺序 :4039-4050：`fishnote://webSearch?` → `fishnote://wereadSkill?`（:4045）→ `fishnote://weread?`（:4049）→ openExternal…。**wereadSkill 在 weread 之前，且用 `?` 精确区分**，不会被误匹配。✓
- `handleWereadSkill` :3030-3126：解析 url/req（req 只留 `[a-zA-Z0-9_]`，防拼进 runJavaScript 注入）；参数解析异常→回调「请求参数解析失败」；`normalizeWereadSkillUrl` 拒绝→回调「不支持的更新地址」；GET + `Accept-Encoding: identity`（防二进制被 gzip 破坏）+ UA；`connectTimeout=15s` / `readTimeout=30s`；非 2xx→回调 HTTP 状态 + 「下载失败（HTTP n）」；resultType 非 ARRAY_BUFFER→「响应格式异常」；>1MB→「更新包超过 1MB 上限」；contentLength 取头、缺失回填实际字节；头读取容错（大小写不敏感，异常返回空）；base64 编码后回调；catch→「网络请求异常」；finally `req.destroy()`。**每个失败路径都回调**。✓
- 白名单 `normalizeWereadSkillUrl` :95-142：仅 `https://`；authority 正则 `^[A-Za-z0-9.-]+(?::[0-9]+)?$`（拒 `@`/反斜杠/空白/控制字符/IPv6）；端口只允许 443 或省略；host 小写后与三主机精确匹配；去 fragment；以 canonical 常量重建 URL（不重放用户输入）。✓
- 回调 `callbackWereadSkill` :3571-3585：`window.__fishWereadSkillCb_<req>(json)`，req 空则用裸前缀；`try/catch` 包住 `runJavaScript`；`JSON.stringify(json)` 二次转义正确（json 为字符串）。与 Web `weread.ts:19`（前缀常量一致）、`:189`（45s 超时 + cleanup 删除回调）命名/时序对应。✓
- 大小/超时常量 :47/:51/:52；接口 `WereadSkillResult` :1882-1898 字段与 Web `SkillBridgeResponse`（weread.ts:143-153）一致。✓
- **ArkTS 风险点（无法编译验证，仅走查）**：
  - `readHttpHeader(headers: Object, ...)` 用 `headers as Record<string, Object>` + `Object.keys` + `record[key]` 动态下标（:148-163）。该文件已有 3 处相同 `as Record<string, Object>` 用法（:897/:1403/:1470），推定工程可接受；但 `Object` 类型偏宽松，若 ArkTS 严格模式报错，可改为显式 `Record<string, string>` 或通过 `http.HttpResponse.header` 已知字段读取。
  - `for (const allowed of WEREAD_SKILL_ALLOWED_HOSTS)` :124、`for (const kv of qs.split('&'))` :3037：ArkTS 支持 for-of（Array/string），风险低（同文件已有同类写法）。
  - `new Uint8Array(resp.result as ArrayBuffer)` :3085、`resp.resultType` 比较 :3079、`http.HttpDataType.ARRAY_BUFFER` :3069：与既有 `resp.result as string`（:3015）同类断言，推定可用；`ARRAY_BUFFER` 为官方枚举成员名，风险低。
  - `JSON.parse(data)` 作为纯校验语句 :2990：语法合法（调用表达式），但 `JSON.parse` 返回值未使用；无 ArkTS 规则禁止，风险低。
  - `DataView`/`Uint8Array` 在壳侧仅用于字节与 base64，无 Node API。✓
- 备注 D6：顶部 `WEREAD_SKILL_VERSION='1.0.4'`（:43）仅 `handleWeread` 的兜底请求体使用（:2993-2998），正常路径透传 Web 动态版本，**不阻断功能**。
- 联动：Web 桥常量与前缀（`app/src/lib/weread.ts:19-23`、`:189-191`）与壳侧一致；壳侧最坏 connect15s+read30s=45s 与 Web 45s 打平，极致慢网下 Web 可能先超时（壳侧晚到回调会因回调已删而仅 hilog warn，无副作用），记提示。

## 八、构建与静态检查

- `cd app && npx tsc -b --force`：**exit 0**（强制全量重建，无错误）。
- `cd app && npm run build`：**exit 0**，Vite 产物生成成功（`✓ built in 1m 5s`）。
- `cd app && npm run lint`：整体 **exit 1 / 17 problems (14 errors, 3 warnings)**，但**与本功能无关**，归因如下：
  - `lib/captureCollector.ts`（373/423/697）：`git show HEAD:` 基线同为 3 errors（126:5 @ts-ignore、163:20 no-useless-escape、344:13 no-empty，仅行号漂移）→ **既有**，且该文件属并发会话改动。
  - `lib/screenCapture.ts`（56/98/211/301 no-empty、262 proxyErr）：HEAD 基线同为 5 errors → **既有**，并发会话文件。
  - `pages/settings/CapturePreviewDialog.tsx`（82:24/143:18「@next/next/no-img-element rule not found」）：HEAD 基线同为 2 errors（82:24/140:18）→ **既有**，并发会话文件。
  - `pages/fish-assistant/EssayAnalysis.tsx`、`SpeakingChat.tsx`、`pages/reports/GenerateModal.tsx`：**未被 git 修改** → 纯既有基线错误。
  - `pages/settings/CaptureSection.tsx`（1 warning exhaustive-deps）：仅 warning；基线检查命令超时未取到对照，但 warning 非 error 且属既有 hook 依赖问题。
  - **本功能相关 10 个文件**（4 新增 + weread.ts / wereadApi.ts / useBooksStore.ts / useSettingsStore.ts / WereadSection.tsx / reading/index.tsx）单独跑 `npx eslint`：**exit 0，零问题**。
- 依赖：`jszip ^3.10.1` + `@types/jszip ^3.4.0` 本来就在 `app/package.json`（tracked、无 diff），**不是新增依赖**；`wereadSkill.ts` 的 MD5 为纯 TS 实现、未引入第三方。
- TypeScript 约定：`erasableSyntaxOnly`（无 enum/namespace）+ `verbatimModuleSyntax`（`import type`）由 `tsc -b` 全量通过证明合规；新增代码未使用 `any`（仅少量必要断言，如 `window as unknown as Record<string, unknown>`、`resp.result as ArrayBuffer`）。

## 九、未验证项 / 残留风险（发布前需要人工确认）

1. **壳侧 ArkTS 未编译验证**：本机无 DevEco/hvigor，`Index.ets` 只能走查（见 §7）；需用户在 DevEco 构建 + 真机跑一次「设置页检查并更新」与「读书页立即更新」。
2. **真实网关 `upgrade_info` schema 未抓包验证**：`parseUpgradeInfo` 的字段别名（message/msg/errmsg/upgrade_message、upgrade_url 等）基于契约推测；若线上 `upgrade_info` 为空对象或结构不同，可能误判/漏判（D7）。建议修复后用真实过期版本触发一次并记录原始回包。
3. **真实 CDN 下载桥端到端未验证**：仅验证了「命令行直连 CDN」与纯逻辑；壳内 `fishnote://wereadSkill` 的 ArkWeb 拦截、base64 回传、45s 超时链路需真机验证。
4. **UI 交互未在浏览器/真机点击验证**：按钮禁用、进度文案、重试、开关、折叠区仅代码走查；无 DOM/截图级验证。
5. **`npm run lint` 整体非零**：已归因为既有基线 + 并发会话文件（见 §8），但若验收标准要求「仓库级 lint 零错误」，需由并发会话/既有基线负责人处理，不应算在本功能头上（本功能 10 文件零问题）。
6. **未跑 `scripts/sync-webapp.sh`**（按 Lead 指示不跑）；鸿蒙壳产物同步需由 Lead 执行。
7. 超时路径在真实壳内的表现为推断（手动 90s 预算 > 桥 45s 超时故不可达；自动 20s < 桥 45s 可达，会先报超时再等内层完成）——建议在 D1 修复后用 mock/真机各确认一次。
8. 未验证「本地已是最新但网关持续要求升级」的真实场景（需官方版本错配环境）；逻辑层已用 mock 覆盖。

## 附录：测试脚本与复现命令

均在 `.scratch-weread/verify/` 下：
```
node run-skill.cjs      # 81 PASS / 0 FAIL（纯函数）
node run-package.cjs    # 64 PASS / 0 FAIL（真实 zip 正/负例 + 安装原子性/回滚）
node run-store.cjs      # 26 PASS / 0 FAIL（水合/状态机/持久化）
node run-updater.cjs    # 59 PASS / 0 FAIL（单飞/URL/离线/TTL/重试策略）
node run-timeout.cjs        # 超时探针（20s 自动预算；暴露 D1）
node run-manual-timeout.cjs # 超时探针（90s 手动预算；暴露 D1）
```
构建：`cd app && npx tsc -b --force && npm run build`；lint 归因：`git show HEAD:app/<file> | npx eslint --stdin --stdin-filename <file>`。

---

# 复验（2026-10-26 20:10+，Lead 按本报告修复 D1/D2/D3/D5/D6/D7/D8/D9 之后）

- 复验范围：上述 8 项修复的独立复验 + 原有 230 用例回归 + 新增负例。约束：只跑 `npx tsc -b` 与 esbuild 测试；**未跑** `npm run build` / `sync-webapp.sh`；未改源码。
- 复验结论：**8 项修复中 7 项验证通过；D8（zip `../` 拒绝）修复无效（新发现 D11）；另发现 D12（超时后迟到任务静默落盘导致内存与存储不一致，低危）**。无既有用例回退。
- 复验后判定：**有条件通过** —— D1/D2/D3 已实质修复；建议把 D11/D12 作为低危已知问题记录，或在下一轮顺手修（D11 改一行、D12 加一道 gen 守卫）。

## 复验结果表（每项 PASS/FAIL + 证据）

| 项 | 结论 | 证据 |
|---|---|---|
| D1 手动 90s 超时 | **PASS** | `run-manual-timeout.cjs`：elapsed=90081ms（≤91000）、Promise **resolve** `{ok:false, fromVersion:'1.0.4', message:'无法连接更新服务器，已继续使用本地版本 v1.0.4'}`；`upgrading=false`、`stage='failed'`、`lastError` 非空；unhandledRejection=0 |
| D1 自动 20s 超时 | **PASS** | `run-timeout.cjs`：elapsed=20005ms（≤21000）、`maybeAutoUpdateBeforeSync()` 返回 null（设计不变）；`upgrading=false`、`stage='failed'`、`lastError` 非空；unhandledRejection=0；下载仅 1 次 |
| D1 判定细节（文案） | **注意** | 超时原始文案是「更新超时，已继续使用本地版本」，被 `friendlyFailure` 映射成「无法连接更新服务器，已继续使用本地版本 vX」→ 最终 message **不含「超时」字样**（与 Lead「message 含超时」的期望有措辞偏差；语义与 UI 可读性可接受，若需保留超时语义则超时分支不要过 friendlyFailure） |
| D1 超时后迟到完成 | **部分（新缺陷 D12）** | 新增 `run-late.cjs`：下载 24s 才成功（晚于 20s 自动预算）→ 20s 时状态 failed/current=1.0.4（generation 作废状态回写**生效**）；但 26s 检查发现 `sg-weread-skill` 已被迟到任务写成 1.0.5，而 `store.current`/`getActiveSkillVersion()` 仍为 1.0.4、stage 仍 failed → **内存与存储不一致**（无数据损坏，下次请求/刷新自愈） |
| D2 读书页 upToDate 不再误报 error | **PASS** | 静态走查 `reading/index.tsx:82-101`：runUpgrade 有 `.catch()`（:82-85）；`result.upToDate → notify.info`（:89-91），其余失败才 notify.error（:93）；横幅逻辑未受影响 |
| D3 设置页主按钮不再 force | **PASS** | `grep runUpdate(` → 主按钮 `WereadSection.tsx:251` = `runUpdate()`（无 force）、error 重试 `:287` = `runUpdate()`；`runUpdate` 增 `.catch()` 兜底（:100-109），成功/upToDate/失败三分支不受影响 |
| D5 pendingRequest 登记 | **PASS** | updater 套件 N8b（重试仍要求升级分支）、N11b（upToDate 分支）：`store.pendingRequest === 'syncAll'`；源码 updater:289/:302 显式 `setPendingRequest('syncAll')` |
| D6 壳侧兜底版本常量 | **PASS（未编译）** | 静态走查 `Index.ets:43` 已改 `'1.0.5'` 并加「仅作兜底常量」注释；正常路径仍透传 Web 动态 skill_version；ArkTS 仍未编译 |
| D7① 升级地址失败 → fallback 重试 | **PASS** | N15-N21：首地址返回非 zip → fallback 二次下载成功（2 次调用，第 2 次 = 官方 fallback URL）；首地址下载抛错 → 同样 fallback 成功；fallback 也失败 → `ok:false` 且只重试一次（downloads=2）；安装/版本闸门无回退 |
| D7② dev fetch 超时 | **PASS** | 新增 `run-weread-dev.cjs` W1-W10：成功下载 27999B/长度/ETag 透传；404→缺代理提示；500→HTTP 错误；**AbortError→「下载超时」**；网络异常→「无法连接更新服务器」；非 cdn 白名单域/http/非 URL 均拒绝（Node 中 `DOMException instanceof Error === true`，AbortError 分支可达） |
| D7③ `upgrade_info={}` 不误判 | **PASS** | `run-skill.cjs`：`parseUpgradeInfo({})===null`、非空无 message 对象仍为默认文案；新增 `run-weread-api.cjs` E1/E2：`upgrade_info={}`/`null` → fetchShelf 正常返回；E3/E4 对象/字符串→抛 `WereadUpgradeRequiredError`；E5 errcode→普通 Error；E6 upgrade_info 优先；E7 非空无 message→默认文案升级信号 |
| D8 zip `../` 整包拒绝 | **FAIL（修复无效，新缺陷 D11）** | `run-package.cjs` B13：构造含 `weread-skills/../evil.md`、`weread-skills/../../etc/passwd.md` 的 zip → **未抛错**，files=12 且包含 `evil.md`、`etc/passwd.md`。根因：JSZip `loadAsync` 在返回前已把 `entry.name` 归一化（原始路径保存在 `entry.unsafeOriginalName`，`app/node_modules/jszip/index.d.ts:80` 有类型）；代码检查的是 `entry.name.split('/').includes('..')`（`wereadSkillPackage.ts:104`），对已归一化名字恒为 false ⇒ 该分支是死代码。**影响**：无文件系统逃逸（包只作为 JSON 存 localStorage、从不落盘），但修复目标未达成且与 JSON manifest 口径不一致 |
| D9 syncAll syncing 立即置位/复位 | **PASS** | updater 套件 Q1-Q4：同步请求期间 `syncing=true` 立即置位；失败后复位 false 且写 `syncError`；`syncing` 守卫仍生效（不重复请求） |
| 回归（无回退） | **PASS** | 全部套件重跑：skill 82/0、package 63/1（唯一 FAIL=B13 见上）、store 26/0、updater 72/0、weread-dev 10/0、weread-api 7/0 ⇒ **260 用例 259 PASS / 1 FAIL**；单飞（K1-K2）、只重试一次（N2/N7/N10）、原子安装/配额降级/回滚（D1-D25）、URL 白名单（C 段/J9）、版本比较（A 段/C 段）均无回退 |
| 类型与 lint | **PASS** | `cd app && npx tsc -b` exit 0；8 个改动文件 `npx eslint ...` exit 0（独立复跑确认 Lead 结论）；未跑 `npm run build` |

## 复验新增缺陷

| ID | 严重度 | 位置 | 问题 | 复现 | 建议 |
|---|---|---|---|---|---|
| D11 | 低 | `app/src/lib/wereadSkillPackage.ts:104` | D8 修复检查的是 JSZip 归一化后的 `entry.name`，`..` 永远已被消掉 ⇒ 「Skill 包包含非法文件路径（..）」分支不可达；zip 内穿越条目仍被当根级 md 收下（JSON manifest 路径则会被丢弃，口径不一致） | `node run-package.cjs` 的 B13（PASS 63/FAIL 1）；或直接用含 `weread-skills/../evil.md` 的 zip 调 `parseSkillPackage` → 返回 files 含 `evil.md` | 改为检查原始名：`const original = entry.unsafeOriginalName ?? entry.name; if (original.split('/').includes('..')) throw new Error('Skill 包包含非法文件路径（..）')`（jszip 自带的 `unsafeOriginalName` 有类型，无需断言） |
| D12 | 低 | `app/src/lib/wereadSkillUpdater.ts:155-166`（install 在 gen 校验之前） | 超时后内层 `runUpgrade` 迟到完成时：`installSkillPackage` 仍会写 `sg-weread-skill`，但 `gen !== generation` 使 `applyInstalled` 被跳过 ⇒ 存储已更新为 1.0.5、内存 `current`/`getActiveSkillVersion()` 仍 1.0.4、UI 显示失败；网关随后仍收到旧 skill_version，可能继续要求升级（下一次请求/刷新自愈） | `node run-late.cjs`：20s 超时后 24s 下载成功 → `localStorageVersion=1.0.5` 而 `getActiveSkillVersion=1.0.4`、stage=failed | 安装前加守卫：`if (gen !== generation) throw new Error('更新已取消（超时/新一轮已开始）')`（放在 `installSkillPackage` 之前）；或把 `gen` 传入安装层，仅当代号匹配才落盘 |

## 复验未覆盖
- 壳侧 ArkTS 仍无法本机编译/真机验证（D6 只做了静态走查）；真实网关 `upgrade_info` schema 未抓包；UI 按钮未做真实点击验证；`npm run lint` 仓库整体仍非零（归因同首轮：既有基线 + 并发会话文件；本功能 8 文件独立 eslint exit 0）。

## 复验新增脚本
```
node run-weread-dev.cjs   # 10 PASS：dev 代理下载/超时/错误分支
node run-weread-api.cjs   # 7 PASS：expectOk 对 upgrade_info 的判定
node run-late.cjs         # 超时后迟到完成探针（暴露 D12）
# 更新：run-skill.cjs（82）、run-package.cjs（64，B13 暴露 D11）、run-updater.cjs（72，含 fallback/pending/syncAll 新用例）
```

---

# 复验二（2026-10-26 20:22+，D11/D12/超时文案的定向快验）

- 范围：仅针对本轮 3 处改动做定向验证 + 相关套件回归；未跑 `npm run build` / `sync-webapp.sh`；未改源码。
- 输入改动：① `wereadSkillPackage.ts:readZipEntries` 用 `entry.unsafeOriginalName ?? entry.name` 判 `..`；② `wereadSkillUpdater.ts:runUpgrade` 安装前加 `if (gen !== generation) throw new Error('更新已取消（超时或新一轮更新已开始）')`（:172，install :175 之前）；③ `friendlyFailure` 先判 `/超时|timed out/` 直接返回原文（:118-121）。
- **结论：A/B/C/D 全部 PASS，无回归。**

| 项 | 结论 | 证据 |
|---|---|---|
| A. zip `../` → 整包拒绝 | **PASS** | `run-package.cjs` B13 抛「Skill 包包含非法文件路径（..）」；正常官方 zip 仍 A2=1.0.5、A3=10 文件、B7 28 处翻转字节全部 CRC 拒绝；**package 套件 64 PASS / 0 FAIL**（上轮唯一 FAIL 已修复） |
| B. 超时后迟到完成不再落盘（D12） | **PASS** | `run-late.cjs`：20s 自动预算超时 → 24s 内层下载成功 → `envelopeBefore === envelopeAfter`（`sg-weread-skill` 保持 1.0.4 未被替换/写入）、`localStorageVersion=1.0.4`、`getActiveSkillVersion()=1.0.4`、`current=1.0.4`、`stage=failed`、`upgrading=false`、unhandledRejection=0 ⇒ 内层被 gen 守卫拦截在 install 之前；探针输出 `pass:true` |
| C. 超时文案/状态（自动 20s + 手动 90s） | **PASS** | 自动：`run-timeout.cjs` elapsed=20014ms，`maybeAutoUpdateBeforeSync()` 返回 null（设计），`lastError='更新超时，已继续使用本地版本'`（**含「超时」**）、upgrading=false、stage=failed、unhandled=0。手动：`run-manual-timeout.cjs` elapsed=90083ms，Promise **resolve** `{ok:false, message:'更新超时，已继续使用本地版本'}`（含「超时」）、upgrading=false、stage=failed、unhandled=0 |
| D. 类型检查 | **PASS** | `cd app && npx tsc -b` exit 0 |
| 回归（相关套件） | **PASS** | package 64/0、skill 82/0、updater 72/0（单飞/仅重试一次/fallback/离线/TTL/pendingRequest/syncAll 均无回退）、store 26/0 ⇒ **244 PASS / 0 FAIL** |

### 复验二留下的既有未验证项（未变）
- 壳侧 ArkTS 仍未编译/真机验证（本轮无壳侧改动）；真实网关 `upgrade_info` schema 未抓包；UI 未做真实点击验证。
- 首轮/复验一登记的其它低危项（D1 文案已修；D4 契约文档偏差、D7 dev 主机不对称等提示项）不在本轮范围，维持原记录。

### 复验二复现命令
```
node run-package.cjs        # 64 PASS（B13 = zip ../ 拒绝）
node run-timeout.cjs        # AUTO_TIMEOUT_PROBE_PASS
node run-manual-timeout.cjs # MANUAL_TIMEOUT_PROBE_PASS
node run-late.cjs           # pass:true（storageUnchanged=true）
node run-updater.cjs        # 72 PASS
node run-skill.cjs          # 82 PASS
node run-store.cjs          # 26 PASS
```
