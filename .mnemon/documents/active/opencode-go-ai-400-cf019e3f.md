---
id: "cf019e3f-d239-450e-9e71-714f0f2d4220"
title: "OpenCode Go 网关会话头缺失：鱼记全部 AI 请求 400 的定位与修复"
description: "纠正 b175707f 中「AI 通道为直连小米 MiMo」的前提：实测报错证明鱼记走的是 OpenCode Go 网关（opencode.ai/zen/go/v1），该网关强制要求 x-opencode-session 头，缺失即 400 MissingSessionID，影响含自动记录 Vision 在内的全部 AI 请求；含修复设计与注入点清单"
status: "active"
created_at: "2026-09-12T02:52:19.790Z"
updated_at: "2026-09-12T02:52:19.790Z"
content_hash: "a86aa709d979bb2e1c21151b9eac06631f4385dd4cb6ebd683c031ca4e4b8594"
source_paths:
  - "app/src/ai/opencodeSession.ts"
  - "app/src/ai/openaiProvider.ts"
  - "app/src/pages/settings/AISection.tsx"
  - "AGENTS.md"
session_ids:
  - "45be7592-125b-432e-ac9f-a93f1497df42"
memory_body_ids:
  []
---

# OpenCode Go 网关会话头缺失：鱼记全部 AI 请求 400 的定位与修复

**状态**：已修复并落地（`npm run build` + ESLint 通过，`sync-webapp.sh` 已同步 111 个文件到鸿蒙壳）；尚未在真机验证。
**基线**：git `main` @ `88bc5f1` + 未提交改动。
**承接**：[[documents/active/vision-fcc63e09.md]]（id `fcc63e09-519a-4410-9174-4c21c02c2b3a`）与 [[documents/active/p0-2in1-b175707f.md]]（id `b175707f-1d97-4d16-982e-7a81aeb0bd4c`）。

## 0. 对既有文档的纠偏（重要）

`b175707f` 记录的前提是「AI 供应商为小米 MiMo，`https://api.xiaomimimo.com/v1`」。**这是错的**，该结论建立在对用户口述模型名（"momo v2.5"）的推测上，未经证据验证。

真机回传的原始错误推翻了它：

```
Vision 请求失败（400）：{"type":"error","error":{"type":"MissingSessionID",
"message":"Error from provider (Console Go): Request is missing x-opencode-session
and cannot be routed efficiently."}}
```

`Console Go` 指向 **OpenCode Go** 网关。用户实际使用的是 `https://opencode.ai/zen/go/v1`（OpenCode Go 订阅，$10/月，提供 MiMo-V2.5、GLM-5.x、Kimi K3、DeepSeek V4 系列等开源模型）。所以「Vision 全部失败」与 MiMo 是否支持图像**无关**，与模型选择也无关。

**教训**：模型名口述（"momo v2.5"）不足以推断接入点；必须等到真实报错或在设置页看到 `baseURL` 才能定论。

## 1. 根因：网关强制的会话头，鱼记所有出网请求都没带

OpenCode Go 官方文档 `https://opencode.ai/docs/go/` "Where can I use it?" 明确规定客户端应当：

1. 发送典型 coding agent 流量；
2. 用自己的 User-Agent 标识（如 `my-coding-agent/1.0`），而非通用 SDK / HTTP 库名；
3. **"Send a stable session ID in `x-opencode-session` for each conversation so we can optimize routing and prompt caching."**

缺失该头时网关直接返回 `400 MissingSessionID`。文档的 "Known Problematic Clients" 表格专门维护了缺会话头的客户端清单（DeepSeek Harness、GitHub Copilot Chat、Kimi Code、MiMo Code 等在列）——鱼记此前正属于这一类。

**影响面**：不是视觉专属，而是**全部** AI 请求。`callChat()` 是所有对话类能力（chat / structure / ask / 报告 / 雅思 / 知识提炼…）的唯一出口，它与 `analyzeScreenshot()` 共用同一套手写请求头 `{ 'Content-Type', Authorization }`。用户最先在自动记录里看到，只是因为那是唯一会把失败原因落库并展示出来的路径。

## 2. 修复设计

新增 `app/src/ai/opencodeSession.ts`，作为 AI 出网请求头的唯一出口：

```ts
export function isOpenCodeGateway(baseURL: string): boolean
export function getOpenCodeSessionId(scope = 'default'): string
export function buildAIHeaders(baseURL, apiKey, scope = 'default'): Record<string, string>
```

设计要点：

- **按主机名门控**：仅当 hostname 为 `opencode.ai` 或 `*.opencode.ai` 时注入该头，避免向第三方网关发送无关注解（与 DSH 的 `providerID.startsWith("opencode")` 门控思路一致）；`new URL()` 抛错时退化为字符串匹配，防止设置页输入半成品 URL 时炸掉。
- **会话 id 按 scope 分桶持久化**，key 为 `sg-ai-session-<scope>`，值优先 `crypto.randomUUID()`，退化到 `getRandomValues` 十六进制，再退化到时间戳随机串。稳定性是收益前提（路由亲和 + prompt 缓存），因此**不能每次请求生成新 id**。
- 自动记录使用独立 `capture` 桶：截图分析自成一条会话，与对话流量互不干扰。
- 写入 localStorage 失败时返回常量 `'fishnote'` 兜底，不阻断请求。

## 3. 注入点清单（全部 5 处出网点）

| 位置 | 说明 |
| --- | --- |
| `openaiProvider.ts#callChat` | 所有对话类能力的唯一出口（默认 scope） |
| `openaiProvider.ts#analyzeScreenshot` | 自动记录 Vision，`scope='capture'` |
| `AISection.tsx#testConnection` | 设置页连通性文本 ping |
| `AISection.tsx#probeVisionSupport` | 视觉能力探针 |
| `AISection.tsx#fetchModels` | `/models` 模型列表拉取 |

并在 Base URL 输入框的 hint 中按 `isOpenCodeGateway()` 切换文案，提示"请求会自动附带稳定的 x-opencode-session 会话头"。

## 4. 遗留与风险

- **无法满足文档第 2 条**：浏览器与 ArkWeb 的 `fetch` 均禁止自定义 `User-Agent`（forbidden header），鱼记无法用自家 UA 标识客户端。这条只能放弃。
- **合规风险（需用户自行判断）**：Go 文档写明它 "designed for OpenCode and other coding agents"，且 "Traffic is monitored for abuse that degrades the experience for other users"。鱼记拿它跑截图分析不属于 coding agent 流量，长期高频使用存在被限流或封号的可能。这是用户账号层面的决策，不在代码可控范围。
- **仍未解决的结构性限制**：AI 设置只有一个 `model` 字段，对话与 Vision 共用。若所选模型不支持图像，用户只能二选一。彻底解法是新增独立的「视觉模型」字段（候选：Go 列表中明确支持视觉的 `deepseek-v4-flash-vision-exp`）。**该改动未做**。
- **不要回退成手写请求头**：新增任何 AI 出网请求时，必须走 `buildAIHeaders()`；直接写 `{ 'Content-Type', Authorization }` 会在 OpenCode 网关上静默 400。此约定已写入 `AGENTS.md`。

## 5. 验证方式

1. 用 DevEco Studio 重新构建并安装 HAP（Web 产物在 HAP 内的 `resfile/webapp/`，只同步不重装不生效）。
2. 设置 → AI 供应商 → 点「测试连接」：文本 ping 应通过；黄色告警条会独立给出视觉能力结论。
3. 设置 → 自动记录 → 看是否仍出现红色「视觉失败」告警条；若有，条内即为新的真实错误。
4. 产物自检：`grep -l "x-opencode-session" harmony/entry/src/main/resources/resfile/webapp/assets/*.js` 应命中 Settings 与主 chunk。

## 6. 与自动记录链路的关系

本修复解除了「AI 请求全部 400」这一层，但它**不改变** `fcc63e09` 记录的根因 A：在当前 API 组合下，采集链路结构性地只能拍到鱼记自身（详见该文档第 1 节）。采集侧的路线选择（C1 录屏 / C3 无障碍）仍待用户拍板，见 `b175707f` 第三节。
