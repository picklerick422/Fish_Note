# 微信读书 Skill 更新机制（手动按键 + 自动更新）

> 状态：已实现（Web 侧 build/lint 通过；鸿蒙壳 ArkTS 侧未在本机编译验证，需 DevEco 构建）。
> 适用版本：skill v1.0.4 → v1.0.5 起（官方当前包 v1.0.5）。

## 0. 结论速览

- **根因**：网关按请求体 `skill_version` 做硬闸门。鱼记此前把版本写死为 `1.0.4`，官方已于
  2026-10-11 拒收 1.0.4，网关回包带 `upgrade_info` 要求升级；旧实现只把
  `upgrade_info.message` 抛成一句错误，**没有任何更新能力**，于是「刷新」永久失败。
- **修法**：把「Skill 包」变成应用内可更新的数据（存 localStorage），版本号从已安装包的
  `SKILL.md` front-matter 读取；新增**手动更新按键**（设置页 + 读书页横幅）与**自动更新**
  （同步前 TTL 预检 + 网关回 `upgrade_info` 时兜底升级并重试一次）。
- **失败不影响原有功能**：所有更新路径失败都降级为「继续用本地旧版本 + 提示」，同步链路
  的既有错误处理（`syncError`/toast）保持不变。

## 1. 现状梳理

### 1.1 故障链路（修复前）

```
读书页「同步」按钮 (app/src/pages/reading/index.tsx)
  └─ useBooksStore.syncAll()            app/src/store/useBooksStore.ts
      └─ syncShelf() → fetchShelf()      app/src/lib/wereadApi.ts
          └─ wereadGatewayCall('/shelf/sync', {})   app/src/lib/weread.ts
              └─ 壳内: 隐藏 iframe → fishnote://weread → 壳侧 POST
                      https://i.weread.qq.com/api/agent/gateway
              └─ 壳外: fetch('/weread-proxy/api/agent/gateway')（Vite 代理）
      └─ expectOk(json)   app/src/lib/wereadApi.ts:expectOk
          └─ 看到 upgrade_info → throw new Error('微信读书 Skill 需要升级：' + message)
```

关键旧代码（`app/src/lib/weread.ts`）：

```ts
// 修复前：版本号硬编码，无法更新
const WEREAD_SKILL_VERSION = '1.0.4'
const data = JSON.stringify({ api_name: op, skill_version: WEREAD_SKILL_VERSION, ...params })
```

```ts
// 修复前 app/src/lib/wereadApi.ts:expectOk —— 只读 message，丢掉了可能存在的升级地址
const upgrade = asObj(json['upgrade_info'])
if (upgrade['message']) throw new Error(`微信读书 Skill 需要升级：${asStr(upgrade['message'])}`)
```

### 1.2 Skill 本地存放位置与文件结构

**修复前：本地没有任何 SKILL.md 文件**（Skill 只是「远程网关协议 + 一个硬编码版本常量」）。

修复后按纯前端架构把 Skill 包作为**数据**存在 localStorage（唯一可写、Web/壳内同构、
不需要额外文件系统权限的存储）：

| 键 | 内容 | 写入者 |
|---|---|---|
| `sg-weread-skill` | 当前包 + 上一版（回滚用） | `app/src/lib/wereadSkillPackage.ts`（原子写，唯一真源） |
| `sg-weread-skill-tmp` | 安装中间态（写盘后校验用，成功后删除） | 同上 |
| `sg-weread-skill-state` | 轻量元信息（lastCheckAt/lastUpgradeAt/lastError/autoUpdate） | `app/src/store/useWereadSkillStore.ts`（节流持久化） |

包结构（`StoredSkillEnvelope`）：

```jsonc
{
  "current": {
    "version": "1.0.5",                    // 来自 SKILL.md front-matter 的 version
    "files": [ { "name": "SKILL.md", "content": "...", "size": 6237 }, ... ],
    "installedAt": "2026-10-26T11:20:00.000Z",
    "sourceUrl": "https://cdn.weread.qq.com/skills/weread-skills.zip",
    "md5": "ba6fccef2e5bdded5da5401f490f6bdc",   // 下载包 MD5（= CDN etag）
    "bytes": 27999
  },
  "previous": { /* 同结构，回滚目标；安装第二版后被覆盖 */ }
}
```

官方 zip 实测内容（10 个 UTF-8 Markdown，合计约 67KB）：

```
weread-skills/SKILL.md            6237B   ← 唯一权威的版本来源（front-matter version）
weread-skills/SERVICE_PROFILE.md  4376B
weread-skills/notes.md           13323B
weread-skills/readdata.md        12251B
weread-skills/shelf.md            8179B
weread-skills/search.md           7068B
weread-skills/review.md           4164B
weread-skills/book.md             3748B
weread-skills/discover.md         3684B
weread-skills/profile.md          2877B
```

> 未安装任何包时（首次启动），生效版本回落为内置常量
> `BUNDLED_SKILL_VERSION = '1.0.5'`（`app/src/lib/wereadSkill.ts`），随应用一起发布，
> 保证「离线也能正常请求」。

### 1.3 upgrade_url 的来源与获取方式

> ⚠ **待补充（官方未公开）**：`upgrade_info` 的 JSON schema 官方从未定义；
> 10 个官方 md 中 `upgrade_url` 零定义；7 个第三方实现都只读 `message`。
> 即「字段是否真的存在、值是 zip 直链还是落地页」**不可证实**。

因此实现采用**四级解析链**（`app/src/lib/wereadSkillUpdater.ts:resolveSkillDownloadUrl`），
前级拿不到就降级到后级，最后一级永远可用：

1. 调用方显式传入的 URL（手动「重试」/测试用）；
2. 网关回包 `upgrade_info` 里的 URL 型字段（`upgrade_url`/`url`/`download_url`，容错解析）；
3. `upgrade_info.message` 文案中出现的 http(s) URL（当前样本里只有字面 token，故实际空转）；
4. **兜底**：官方分发地址 `https://cdn.weread.qq.com/skills/weread-skills.zip`
   （`WEREAD_SKILL_FALLBACK_URL`）。

兜底地址的取证（2026-10-26）：

- `GET https://cdn.weread.qq.com/skills/weread-skills.zip` → `200`，`content-type: application/zip`，
  `content-length: 27999`，`etag: "ba6fccef2e5bdded5da5401f490f6bdc"`（与文件 MD5 一致），
  `last-modified: 2026-10-10T10:07:28Z`；
- 该地址来自微信读书 App「关于 Skill」页，也是官方 `npx skills add Tencent/WeChatReading -g` 的
  实际下载源；zip 内 `SKILL.md` 的 `version` 即当前 `skill_version`；
- 官方只发布这一份**未版本化**的包（所有 `latest`/版本清单端点 404），因此「下载它就是最新版」，
  语义上等价于 `upgrade_url`。

## 2. 手动更新

### 2.1 按键位置（两处，同一实现）

| 位置 | 文件 | 按钮 |
|---|---|---|
| 设置 → 微信读书 → 「Skill 版本」区块 | `app/src/pages/settings/WereadSection.tsx` | 「检查并更新」 |
| 读书页（书架）顶部升级横幅 | `app/src/pages/reading/index.tsx` | 「立即更新」 |

两处都调用同一个编排入口：

```ts
// app/src/lib/wereadSkillUpdater.ts
requestSkillUpgrade({ trigger: 'manual', force?: boolean })
```

- 设置页主按钮「检查并更新」**不带 force**：正常走「官方包版本高于本地才安装」，
  版本不升反降会被校验层拒绝（避免 CDN 临时回退旧版时把本地较新的包降级）；
  `force` 仅保留给内部/后续「修复重装」入口，当前 UI 不暴露。没有新版本时点击会显示
  「当前已是最新版本 vX（官方包 vX），无需更新」。
- 读书页横幅的「立即更新」是网关报错的响应路径，成功后自动**重放用户原本的请求**。

### 2.2 触发后的完整交互流程

```
用户点击
  → 加锁（upgrading=true，单飞；重复点击直接复用同一 Promise）
  → stage=checking     解析下载地址（四级链 + 白名单校验）
  → stage=downloading  GET 官方 zip（壳内桥 / dev 代理），校验 size 上限 1MB
  → stage=validating   Content-Length → ETag/MD5 → zip CRC → 路径安全 → UTF-8
                       → 必须含 SKILL.md + ≥1 子文件 → 解析 front-matter version
  → stage=installing   原子写 sg-weread-skill（tmp → 回读校验 → 主键 → 删 tmp）
  → stage=done         刷新内存镜像；清空 upgradeInfo；toast「已更新到 vX」
  → 重新执行用户请求    retryPendingRequest()（有 pendingRequest='syncAll' 时）
                       否则由调用方重新发起 syncAll（读书页横幅路径）
```

「重新执行用户请求」的实现要点：网关报升级时 `useBooksStore.syncAll` 会把待重试请求记在
store（`setPendingRequest('syncAll')`），更新成功后由 UI 调用 `retryPendingRequest()` 重放，
所以用户点一次「立即更新」就完成了「下载 → 替换 → 重试同步」全流程。

### 2.3 进度与结果反馈

| 状态 | 反馈 |
|---|---|
| 进行中 | 按钮变 spinner + 阶段文案（「正在检查 Skill 更新…」→「正在下载…」→「正在校验、安装…」）；`stage/progress` 在 `useWereadSkillStore` |
| 成功 | 成功条「已更新到 v1.0.5」+ toast；版本号区块即时刷新 |
| 无需更新 | 信息条「当前已是最新版本 v1.0.5（官方包 v1.0.5），无需更新」 |
| 失败 | 红色失败条「更新失败：<原因>」+「重试」按钮；原因已翻译成中文 |
| 诊断 | 设置页折叠区「Skill 更新诊断」：阶段、最近检查时间、失败原因、来源 URL、包文件数/字节数 |

### 2.4 失败提示（用户可读）

失败原因统一经 `friendlyFailure()` 翻译，不把底层异常原样抛给用户：

| 底层情况 | 用户看到的文案 |
|---|---|
| 网络不通 / 超时 | 无法连接更新服务器，已继续使用本地版本 v1.0.4 |
| HTTP 404/5xx | 下载失败（HTTP N），已继续使用本地版本 |
| 包体不完整 | 下载内容不完整（长度不符），已继续使用本地版本 |
| MD5/ETag 不符或 CRC 失败 | 更新包校验未通过（可能被篡改或下载不完整），已继续使用本地版本 |
| 结构不符 | 更新包内容不是有效的 Skill 包… |
| 版本不高于本地 | 当前已是最新版本 v1.0.5（官方包 v1.0.5），无需更新 |
| 本地存储写失败/配额满 | 写入本地存储失败（可能空间不足），已继续使用本地版本 |
| 地址不在白名单 | 更新地址不在微信读书官方域名白名单内，已拒绝下载 |

## 3. 自动更新

### 3.1 触发时机

1. **同步前 TTL 预检**（主路径）：`useBooksStore.syncAll()` 开头调用
   `maybeAutoUpdateBeforeSync()`；满足「开关开 + 距上次检查 > 12h（`SKILL_CHECK_TTL_MS`）
   + 在线 + 当前没有任务」才真正发起，**总预算 20s**（`AUTO_BUDGET_MS`），超时即放弃。
2. **网关报错兜底**（第二道）：任何网关调用抛 `WereadUpgradeRequiredError` 时，
   `withSkillAutoUpgrade(fn)` 自动升级一次并**重试原调用一次**（只一次，避免死循环）。
   `syncAll` 的书架同步已接入这条包裹。

### 3.2 版本比对方式

- 版本号来源：**已安装包的 `SKILL.md` front-matter `version`**（`readVersionFromSkillMd`），
  未安装时用内置 `BUNDLED_SKILL_VERSION`；
- 比较：`compareVersion(a, b)` 按 `主.次.修订` 数字逐段比较（非语义化字符串比较，
  避免 `1.0.10 < 1.0.9` 这类错误）；
- 决策：`compareVersion(候选, 当前) <= 0` 时视为「无需更新」并给出 `upToDate`，
  **手动强制更新**（`forceInstall`）例外；
- 防回退：安装校验阶段就拒绝「低于当前版本」的包（防降级攻击/错误 CDN 回源）。

### 3.3 下载与替换策略

- 唯一来源：官方 zip（见 1.3 四级解析链）；**不向 CDN 发送任何 API Key**；
- 下载：壳内走 `fishnote://wereadSkill` 原生 HTTP 桥（CDN 无 CORS，浏览器不能直连），
  dev 走 Vite `/weread-skill-proxy`；
- 替换：整包替换（不是逐文件替换）——先 tmp 后主键，`previous` 只占一份，体积约 134KB；
- 替换生效：`getWereadSkillVersion()` 每次请求同步读取，替换后**下一次请求立即使用新版本**，
  无需重启。

### 3.4 失败时的降级处理

| 情况 | 行为 |
|---|---|
| 无网络（`navigator.onLine === false`） | 直接跳过自动更新，不打扰用户 |
| 下载/校验/安装失败 | 静默沿用本地旧版本；`upgradeInfo` 写库 → 读书页出现升级横幅（用户可手动重试） |
| 自动更新超时（>20s） | 放弃本轮，继续同步（旧版本） |
| 更新成功但网关仍要求升级 | 抛明确错误「已更新到 vX 但仍被要求升级，请等待官方新版本或更新应用」，不无限重试 |
| 包已是最新但网关仍要求升级 | 「当前 Skill 已是最新版本 vX，但网关仍要求升级…」 |

> 自动更新**永不阻断**同步：`maybeAutoUpdateBeforeSync()` 内部吞掉全部异常并返回 `null`。

## 4. 实现方案

### 4.1 涉及文件

| 文件 | 类型 | 职责 |
|---|---|---|
| `app/src/lib/wereadSkill.ts` | 新增 | 常量、类型、版本比较、UpgradeInfo 容错解析、URL 白名单、MD5/UTF-8/Base64 工具、`WereadUpgradeRequiredError` |
| `app/src/lib/wereadSkillPackage.ts` | 新增 | zip/JSON 解析与完整校验链、原子安装、回读校验、`previous` 备份、`rollbackSkillPackage()` |
| `app/src/lib/wereadSkillUpdater.ts` | 新增 | 编排：单飞锁、阶段机、四级 URL 解析、超时预算、TTL 预检、升级后重试、待重试请求重放、`rollbackSkill()` |
| `app/src/store/useWereadSkillStore.ts` | 新增 | 包体内存镜像（从 `sg-weread-skill` 水合）、升级状态机、`getActiveSkillVersion()`；只持久化轻量元信息 |
| `app/src/lib/weread.ts` | 改 | `skill_version` 改为动态读取；新增 `wereadSkillDownload()`（壳桥 + dev 代理）；网关请求与下载共用隐藏 iframe 串行队列 |
| `app/src/lib/wereadApi.ts` | 改 | `expectOk` 解析 `upgrade_info` 并抛 `WereadUpgradeRequiredError`（带 `upgradeInfo`） |
| `app/src/store/useBooksStore.ts` | 改 | `syncAll`：同步前自动更新预检 + 升级错误兜底升级并重试一次 + 记录待重试请求 |
| `app/src/store/useSettingsStore.ts` | 改 | 新增 `wereadAutoUpdate`（默认 `true`）+ setter |
| `app/src/pages/settings/WereadSection.tsx` | 改 | Skill 版本区块、检查并更新按钮、进度/结果/失败重试、自动更新开关、诊断折叠区 |
| `app/src/pages/reading/index.tsx` | 改 | 升级横幅「立即更新」→ 更新 → 重放同步；空书架态同样展示 |
| `harmony/entry/src/main/ets/pages/Index.ets` | 改 | 新增 `fishnote://wereadSkill` 桥：白名单校验、1MB 上限、超时、`ARRAY_BUFFER` → Base64 回调 |
| `app/vite.config.ts` | 改 | 新增 `/weread-skill-proxy` → `https://cdn.weread.qq.com`（仅开发期） |

### 4.2 数据流

```
syncAll ──▶ maybeAutoUpdateBeforeSync() ──▶ requestSkillUpgrade({trigger:'before-sync'})
                                                │
                        ┌───────────────────────┴────────────────────────┐
                        ▼                                                ▼
              wereadSkillDownload(url)                        parseSkillPackage(dl)
            壳内: fishnote://wereadSkill                       /  installSkillPackage(pkg)
            壳外: /weread-skill-proxy                          │
                        │                                      ▼
                        └──────────────▶ sg-weread-skill ──▶ useWereadSkillStore.current
                                                               │
网关请求(api_name+skill_version) ──▶ upgrade_info?             ▼
        │                              │            getWereadSkillVersion() 每次读
        ▼                              ▼
   errcode≠0 → throw           WereadUpgradeRequiredError
                                        │
                             withSkillAutoUpgrade → 升级一次 → 重试一次 → 仍失败则提示
```

### 4.3 核心代码

（代码以真实实现为准，路径写在每块首行注释；此处摘关键片段，完整实现见文件。）

**① 版本解析与升级错误** — `app/src/lib/wereadSkill.ts`

```ts
/** 应用内置包版本：未安装任何更新包时的兜底 skill_version */
export const BUNDLED_SKILL_VERSION = '1.0.5'
export const WEREAD_SKILL_FALLBACK_URL = 'https://cdn.weread.qq.com/skills/weread-skills.zip'
export const SKILL_CHECK_TTL_MS = 12 * 60 * 60 * 1000
export const SKILL_DOWNLOAD_MAX_BYTES = 1024 * 1024
export const SKILL_FILE_MAX_BYTES = 256 * 1024
export const SKILL_MAX_FILES = 64
/** 官方 CDN 域名白名单（壳侧与 Web 侧各自再校验一次） */
export const WEREAD_SKILL_ALLOWED_HOSTS = ['cdn.weread.qq.com', 'weread.qq.com', 'i.weread.qq.com']

/** 网关要求升级时抛出的专用错误：携带容错解析后的 upgrade_info，供 UI/自动升级使用 */
export class WereadUpgradeRequiredError extends Error {
  readonly upgradeInfo: WereadSkillUpgradeInfo
  constructor(message: string, upgradeInfo: WereadSkillUpgradeInfo) {
    super(message)
    this.name = 'WereadUpgradeRequiredError'
    this.upgradeInfo = upgradeInfo
  }
}

/** 容错解析 upgrade_info：兼容 string / 对象 / 仅 message；upgrade_url 可能不存在 */
export function parseUpgradeInfo(raw: unknown): WereadSkillUpgradeInfo | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') return raw.trim() ? { message: raw.trim() } : null
  const obj = raw as Record<string, unknown>
  const message = str(obj['message']) || str(obj['msg']) || ''
  const url = pickUrl(obj['upgrade_url'], obj['url'], obj['download_url'], obj['downloadUrl'])
  if (!message && !url) return null
  return { message: message || '微信读书 Skill 需要升级', upgradeUrl: url || undefined }
}

/** 数字逐段比较（1.0.10 > 1.0.9） */
export function compareVersion(a: string, b: string): number {
  const pa = parseVersion(a), pb = parseVersion(b)
  if (!pa || !pb) return 0
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i]
  return 0
}
```

**② 校验链与原子安装** — `app/src/lib/wereadSkillPackage.ts`

```ts
export function parseSkillPackage(
  dl: SkillDownload,
  opts: { currentVersion?: string; forceInstall?: boolean } = {},
): Promise<WereadSkillPackage> // 空/超1MB → Content-Length 不符 → ETag≠MD5 → zip CRC32
                               // → 路径安全(.md、拒 ../ 绝对路径) → 单文件≤256KB
                               // → UTF-8 → 必须含 SKILL.md + ≥1 子文件
                               // → front-matter version 合法 → 不低于当前版本(非 force)

export function installSkillPackage(pkg: WereadSkillPackage): boolean {
  // 1) 写 sg-weread-skill-tmp（含 previous = 旧 current）
  // 2) 读回并重新解析校验（确认落盘内容与内存一致）
  // 3) 写主键 sg-weread-skill
  // 4) 删除 tmp
  // 任一步失败：删 tmp 并保留旧主键 ⇒ 旧版本仍可用（原子性）
  // 配额不足：先丢 previous 再重试一次
}

export function rollbackSkillPackage(): boolean  // 用 previous 覆盖 current（回滚）
```

**③ 更新编排** — `app/src/lib/wereadSkillUpdater.ts`

```ts
export function requestSkillUpgrade(opts: RequestSkillUpgradeOptions): Promise<UpgradeResult> {
  if (inFlight && Date.now() - inFlightStartedAt < STALE_LOCK_MS) return inFlight   // 单飞复用
  if (!useWereadSkillStore.getState().beginUpgrade()) return /* 已在更新中 */ ...
  const budget = opts.trigger === 'manual' ? MANUAL_TIMEOUT_MS : AUTO_BUDGET_MS     // 90s / 20s
  const timed = withTimeout(runUpgrade(opts, ++generation, fromVersion), budget,
    '更新超时，已继续使用本地版本')
  // 关键：超时/内层异常一律转成失败结果 ⇒ 本函数永不 reject（UI/自动路径直接 await 也不会炸）；
  // 同时 generation++ 作废本代，内层迟到任务的 applyInstalled/failUpgrade/setStage 全部被丢弃。
  const task = timed.catch((err) => {
    const message = friendlyFailure(err, fromVersion)
    if (gen === generation) { generation += 1; store.failUpgrade(message) }
    return { ok: false, fromVersion, message, error: message }
  })
  inFlight = task
  // 用 then(两参) 而不是 finally：派生 Promise 不会因 reject 产生 unhandledRejection
  void task.then(cleanup, cleanup)
  return task
}

/** 自动更新：开关 + TTL + 在线 + 不阻断，失败静默返回 null */
export async function maybeAutoUpdateBeforeSync(): Promise<UpgradeResult | null> {
  try {
    if (useSettingsStore.getState().wereadAutoUpdate === false) return null
    if (navigator?.onLine === false) return null
    if (Date.now() - (useWereadSkillStore.getState().lastCheckAt ?? 0) < SKILL_CHECK_TTL_MS) return null
    const r = await withTimeout(requestSkillUpgrade({ trigger: 'before-sync' }), AUTO_BUDGET_MS, '自动更新超时')
    return r.ok ? r : null
  } catch { return null }
}

/** 网关报升级 → 自动升级一次 → 重试原调用一次（不无限重试） */
export async function withSkillAutoUpgrade<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn() } catch (err) {
    if (!isWereadUpgradeError(err)) throw err
    useWereadSkillStore.getState().setUpgradeInfo(err.upgradeInfo)
    const r = await requestSkillUpgrade({ trigger: 'gateway-error', upgradeUrl: err.upgradeInfo.upgradeUrl })
    if (!r.ok) throw err                       // 失败：保留原错误，UI 提示（旧版本仍可用）
    return await fn()                          // 成功后重试一次
  }
}

export async function retryPendingRequest(): Promise<boolean>   // 更新成功后重放 syncAll
export function rollbackSkill(): boolean                        // 回滚到上一版并刷新内存镜像
```

**④ 下载出口** — `app/src/lib/weread.ts`

```ts
export function wereadSkillDownload(url: string): Promise<SkillDownload> {
  const parsed = new URL(url)                                  // 无效 URL 直接 reject
  if (parsed.protocol !== 'https:' || !isAllowedSkillUrl(url)) {
    return Promise.reject(new Error('更新地址不在微信读书官方域名白名单内，已拒绝下载'))
  }
  return window.fishNoteShell
    ? enqueueWeread(() => doSkillBridgeDownload(parsed))        // 壳内：fishnote://wereadSkill
    : downloadSkillViaDevProxy(parsed)                          // dev：/weread-skill-proxy
}
```

**⑤ 壳侧原生下载** — `harmony/entry/src/main/ets/pages/Index.ets`

```ts
// onLoadIntercept: 新增分支（必须在 fishnote://weread? 之前）
if (url.startsWith('fishnote://wereadSkill?')) { void this.handleWereadSkill(url); return true }

private async handleWereadSkill(url: string): Promise<void> {
  // 1) 解析 url/req；2) normalizeWereadSkillUrl：仅 https + 主机白名单 + 端口 443，
  //    并按白名单字面量重拼 URL（不把入参原样交给 http）
  // 3) http.createHttp().request(target, { method: GET, expectDataType: ARRAY_BUFFER,
  //    header: { 'Accept-Encoding': 'identity' }, connectTimeout: 15000, readTimeout: 30000 })
  // 4) 非 2xx / 非 ARRAY_BUFFER / >1MB ⇒ 回 {status, error}（每条失败路径都回调）
  // 5) new util.Base64Helper().encodeToStringSync(new Uint8Array(resp.result as ArrayBuffer))
  // 6) callbackWereadSkill(req, {status, bodyBase64, contentType, etag, lastModified, contentLength})
}
```

**⑥ 同步链路接入** — `app/src/store/useBooksStore.ts`

```ts
syncAll: async () => {
  if (get().syncing) return { added: 0, updated: 0, total: get().books.length }
  await maybeAutoUpdateBeforeSync()                   // TTL 预检，失败静默
  let result: ShelfSyncResult
  try {
    result = await withSkillAutoUpgrade(() => get().syncShelf())   // 升级错误 → 升级 → 重试一次
  } catch (err) {
    if (isWereadUpgradeError(err)) setPendingRequest('syncAll')    // 更新成功后自动重放
    set({ syncError: err instanceof Error ? err.message : '同步失败' })
    throw err
  }
  // …原有逐本书内容同步逻辑不变…
}
```

**⑦ 壳侧回调协议（Web 端消费）**

```ts
// 壳侧 runJavaScript('window.__fishWereadSkillCb_<req>(JSON.stringify({...}))')
window.__fishWereadSkillCb_<req> = (json: string) => JSON.parse(json)  // → {status, bodyBase64, etag, ...}
```

### 4.4 构建与同步

```bash
cd app && npm run build    # tsc -b && vite build（类型检查 + 打包）
cd app && npm run lint     # ESLint
bash scripts/sync-webapp.sh  # Web 产物 → harmony/entry/src/main/resources/resfile/webapp/
```

鸿蒙壳侧 `Index.ets` 需在 DevEco Studio 中构建（本仓库环境无法编译 ArkTS）。

## 5. 安全与健壮性

### 5.1 下载校验（Web + 壳双层）

| 校验 | 位置 | 失败行为 |
|---|---|---|
| 仅 `https:` | Web `wereadSkill()` + 壳 `normalizeWereadSkillUrl()` | 拒绝下载 |
| 域名白名单（精确匹配、小写、禁 userinfo/反斜杠/控制字符） | Web `isAllowedSkillUrl()` + 壳 `WEREAD_SKILL_ALLOWED_HOSTS` | 拒绝 |
| 响应大小 ≤ 1MB（Content-Length + 实际字节） | 壳 + `parseSkillPackage` | 报「更新包超过 1MB 上限」 |
| `ETag` 为 32 位 hex 时必须等于实际 MD5 | `parseSkillPackage` | 「更新包校验未通过」 |
| zip CRC32 全量校验 | `JSZip.loadAsync(bytes, { checkCRC32: true })` | 「压缩包损坏」 |
| 路径安全：拒 `../`、绝对路径、非 `.md`、大小写重名 | `normalizeSkillPath` | 「包含非法文件路径」 |
| UTF-8 编解码（非法字节直接失败） | `decodeUtf8` | 「文件编码不是 UTF-8」 |
| 必须含 `SKILL.md` 且至少 1 个子文件 | `parseSkillPackage` | 「不是有效的 Skill 包」 |
| 版本号合法且不低于当前版本（手动 force 例外） | `parseSkillPackage` | 拒绝降级 |
| 包内容只当**纯文本**保存，永不 `eval`/执行 | 全链路 | — |
| 不向 CDN 发送 API Key（下载请求不带任何凭据） | `wereadSkillDownload` / 壳 | — |

### 5.2 替换原子性

- 写入顺序：`sg-weread-skill-tmp` → **读回 + 重新解析校验** → `sg-weread-skill` → 删 tmp；
- 任一步失败：删 tmp、保留旧主键 ⇒ 旧版本仍在，刷新功能不受影响；
- localStorage 单键写入本身是同步不可分割的，`tmp→主键` 的切换保证「要么旧包、要么新包」，
  不会出现「包写到一半」；
- 首次启动（`hydrateFromStorage()`）会清理 tmp 残留并重新校验主键，损坏则回落内置版本。

### 5.3 备份与回滚

- 每次安装成功后，旧 `current` 自动写入 `previous`（只保留一版，避免存多版撑爆 localStorage）；
- `rollbackSkillPackage()` / `rollbackSkill()` 可用 `previous` 覆盖当前版本，并立即刷新内存镜像；
- 应用内置 `BUNDLED_SKILL_VERSION = '1.0.5'` 是最后兜底：本地包缺失/损坏时仍能正常请求。

### 5.4 并发与重复触发防护

| 场景 | 防护 |
|---|---|
| 用户连点「更新」/两处按钮同时点 | `requestSkillUpgrade` 单飞：进行中的 Promise 直接复用；`beginUpgrade()` 拒绝第二次 |
| 自动更新与手动更新撞车 | 同上单飞；`upgrading` 在 store 中，UI 按钮置灰 |
| 卡死/页面重载导致锁不释放 | `STALE_LOCK_MS = 2min` 后强制另起一代（`generation` 代号防止旧任务回写状态） |
| 网关请求与下载并发（同一隐藏 iframe 不能并发导航） | 共用 `enqueueWeread()` 串行队列 |
| 自动更新每次同步都重试（离线/校验失败） | 失败也写 `lastCheckAt`，12h 内不再自动重试 |
| 升级成功后旧任务回写状态 | `generation` 世代号：仅当前代可更新 UI 状态 |

### 5.5 边界情况处理

| 边界 | 处理方式 | 用户提示 |
|---|---|---|
| `upgrade_url` 不可用/不存在 | 四级解析链降级到官方 zip；**网关给的地址下载/解析失败时，自动改用官方固定 zip 重试一次** | 更新成功即无感；失败见下一行 |
| 下载失败（网络/HTTP/超时） | 保留旧包；自动路径静默，手动路径报错并给重试 | 「无法连接更新服务器，已继续使用本地版本 vX」 |
| 下载内容不完整（长度不符/CRC 失败/MD5 不符） | 拒绝安装，删 tmp，旧包不动 | 「更新包校验未通过（可能被篡改或下载不完整）」 |
| 校验不通过（路径/编码/结构） | 拒绝安装 | 「不是有效的 Skill 包…」 |
| 本地文件缺失（首次使用/被清空） | 回落 `BUNDLED_SKILL_VERSION` 内置版本 | 设置页显示「当前 v1.0.5（内置）」 |
| 本地包损坏 | 读取时校验失败 → 清主键并回落内置 | 「本地 Skill 包校验失败，已回落内置版本」 |
| 更新过程中重复触发 | 单飞复用同一任务；按钮置灰 | 「更新正在进行中，请稍候」 |
| 无网络环境 | 自动更新跳过（`navigator.onLine === false`）；手动更新给明确错误 | 「无法连接更新服务器…」 |
| 存储空间不足 | 先丢 `previous` 再重试一次；仍失败则放弃安装 | 「写入本地存储失败（可能空间不足），已继续使用本地版本」 |
| 更新成功但网关仍要升级 | 只重试一次，之后明确报错 | 「已更新到 vX 但仍被要求升级，请等待官方新版本或更新应用」 |

## 6. 验收步骤（可复现）

1. **手动更新**：设置 → 微信读书 →「检查并更新」→ 观察阶段文案 → 成功条出现
   「已更新到 v1.0.5」；再点一次应显示「无需更新」。
2. **手动 + 重试同步**：把 `sg-weread-skill` 删掉、把 `BUNDLED_SKILL_VERSION` 临时改成 1.0.4
   重启 → 点读书页「同步」→ 出现升级横幅 → 点「立即更新」→ 更新成功后自动重试同步，
   书架拉到数据。
3. **自动更新**：清空 `sg-weread-skill-state`（`lastCheckAt`）→ 点同步 → 在诊断区看到
   阶段走完；失败注入（断网/改 URL 为非白名单）后，同步仍正常执行（旧版本）。
4. **失败不影响原功能**：断网状态下点同步：更新失败提示出现，但错误仅是升级提示，
   书架/笔记等既有本地数据可正常浏览。
5. **重复触发**：更新中连点按钮，只产生一次下载（观察网络面板/壳日志）。
6. **超时（回归项）**：令下载挂起（dev 下断掉代理进程），确认自动 20s / 手动 90s 超时后
   界面回到可点击状态、出现「更新超时，已继续使用本地版本」，同步流程继续（不得卡在「更新中」）。

### 6.1 独立验证记录（2026-10-26，verifier）

- 运行用例：首轮 **230 PASS / 0 FAIL**；修复后复验（补 D11/D12 负例）**244 PASS / 0 FAIL**。
  真实官方 zip 正例（27999B、md5=etag、version=1.0.5、10 文件）；28 处随机翻字节全部 CRC 拒绝；
  截断/长度不符/ETag 不符/删 SKILL.md/`../`/非 `.md`/单文件 >256KB/>64 文件/版本不升
  全部按预期拒绝并给出中文文案。完整报告：`docs/weread-skill-update-verify.md`。
- 原子性：注入第 2 次 `setItem` 失败 → 安装返回 false、旧包与 previous 原样、tmp 清理；
  配额错误走「丢 previous 重试」；`rollbackSkillPackage` 恢复上一版；主键损坏自愈。
- 单飞：并发两次返回同一 Promise、只下载 1 次；「升级后重试一次」业务函数恰好调用 2 次。
- 超时：自动 20s / 手动 90s 两路均 resolve 为失败结果（不 reject、无 unhandledRejection）、
  `upgrading` 复位、文案含「更新超时」；内层任务迟到完成（24s）也不会再落盘。
- 边界：用户提出的 5 类边界逐条有处理且有用户提示（详见 `docs/weread-skill-update-verify.md`）。
- 修复记录：首轮发现并已修复——① 超时路径 `upgrading` 卡死 + unhandledRejection（现已转失败结果 +
  generation 作废 + UI catch）；② 读书页把 `upToDate` 当红色错误（改 info）；③ 设置页主按钮
  总是 force 会绕过降级保护（改非 force）；④ zip `..` 检查误用归一化名（改用 `unsafeOriginalName`，
  死代码修复）；⑤ 超时内层迟到任务仍会落盘（安装前加 generation 守卫）；另修空 `upgrade_info` 误判、
  升级地址失败自动回退官方 zip、`syncAll` 预检期并发窗口、超时文案被折叠成网络错误等。
- 未验证：ArkTS 壳侧未在本机编译（需 DevEco）；真实网关 `upgrade_info` 样本未抓到；壳桥端到端需真机。
- 未验证：ArkTS 壳侧未在本机编译（需 DevEco）；真实网关 `upgrade_info` 样本未抓到；壳桥端到端需真机。

## 7. 待补充与已知风险

- **（待补充）`upgrade_info` 精确 schema / `upgrade_url` 字段是否存在及取值格式**：官方未公开，
  当前按四级链容错处理，兜底官方 zip（语义等价）。
- **（待补充）真机验收数据**：`Index.ets` 的 `fishnote://wereadSkill` 桥需在 DevEco 构建后验证：
  status 200、`bodyBase64` 解码 27999 字节、`etag` = `ba6fccef2e5bdded5da5401f490f6bdc`。
- **ArkTS 未在本机编译验证**（`Object.keys`+`Record` 断言、`resultType` 比较、`Base64Helper`）。
- **`http.request` 默认跟随重定向**：理论上可跳到非白名单主机，但内容只作为只读文本校验后
  保存，永不执行；如需更严格可关重定向（原生 API 暂无对应参数）。
- **v1.0.5 新增 `readerLink` 字段未对齐**：现有 `wereadApi.ts`/`BookDetail.tsx` 仍只读 `deepLink`，
  v1.0.5 建议优先 `readerLink`、回退 `deepLink`；本次不扩范围，列为后续任务。
- **单文件 `SKILL.md` 形态是死路径**：解析层支持，但安装校验要求「SKILL.md + 至少 1 个子文件」，
  因此该形态永远不会被安装（当前官方只会发 zip，不影响使用）；后续若要支持需放宽校验下限。
- **开发代理只覆盖 `cdn.weread.qq.com`**：白名单含 `weread.qq.com`/`i.weread.qq.com`，壳内都能下，
  但 dev 环境对这两个 host 会直接报「开发环境仅支持官方 CDN 下载」；真实升级地址若指向文档页，
  会走「官方 zip 兜底重试」路径（D7②修复后已可用）。
