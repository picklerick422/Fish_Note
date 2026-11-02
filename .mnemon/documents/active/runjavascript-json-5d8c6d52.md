---
id: "5d8c6d52-f93e-4763-b7f4-3d02750dd413"
title: "华为云空间备份（五）：真根因＝runJavaScript 返回值多包一层 JSON（推翻（四）的结论）"
description: "真机取证推翻文档 21aec583 的根因结论：ArkWeb runJavaScript 回调把脚本返回的 string 再 JSON 序列化一层（返回 \"{\\\"__k\\\":...}\" 而非原文），一个原因造出三个假象（大载荷判为 unparsable / 键清单解析成字符串致 __len=-1 / 自动恢复 curCat 永远为空）；修法 unwrapJsResult 及其四处调用点；可复用教训（诊断串自相矛盾时先查包装层、不要从空清单跳到求值上下文不可用）与验证手法（就地抽取 ArkTS 函数转译后断言）"
status: "active"
created_at: "2026-09-13T11:17:11.638Z"
updated_at: "2026-09-13T11:17:11.638Z"
content_hash: "f80d181a37392b5cbeef55bbdd3b459192a68b085a3f0fb5c24560cf541ff48c"
source_paths:
  - "harmony/entry/src/main/ets/pages/Index.ets"
  - "app/src/lib/shellAutosave.ts"
  - "app/src/lib/screenCapture.ts"
  - "app/src/pages/settings/DataSection.tsx"
  - "app/src/migrate.ts"
  - "AGENTS.md"
  - "docs/harmonyos-shell-guide.md"
session_ids:
  - "badd0b39-1e47-4219-8d05-3e5a95ee58c2"
memory_body_ids:
  []
---

# 华为云空间备份（五）：真根因 = 桥给返回值多包了一层 JSON

> ⚠ **本文推翻 `21aec583-13d1-427f-8aae-727668064db9`（华为云空间备份（四））的根因结论。**
> （四）断言「ArkWeb 壳侧 `runJavaScript` 的求值上下文看不到页面的 DOM Storage」，并据此把主路径
> 改成「页面推」。**那个结论是错的**：数据一直在正常回传。请以本文为准。
> （四）里仍然有效的部分：分片协议的硬性不变量（按码点切片、逐片各 decode 一次、长度校验、
> 绝不写半截载荷、NaN 边界检查）、推送载荷与拉取载荷同构、`snapshotNowFromWeb()` 统一入口 ——
> 那些不依赖根因判断，继续照用。相关背景另见 `46e33a83-feb9-4a34-8f26-db4b8714b760`（telemetry/诊断）、
> `030ed60e-0d31-443e-81d4-30876ca2a8cf`（云空间两条路径选型）。

## 1. 结论

**`runJavaScript` 的脚本 `return JSON.stringify(o)` 时，回调拿到的 `data` 不是载荷原文，
而是它的 JSON 字面量形式** —— 外层带引号、内部引号被转义：

```
期望：{"__k":["sg-notes",...],...}
实收："{\"__k\":[\"sg-notes\",...],...}"      ← 多了最外层一对引号 + 内部转义
```

依据是官方对 `runJavaScript` 的说明：「**前端页面传到应用侧的 string 数据类型会被视为 JSON
格式的数据，需要调用 JSON.parse 反序列化**」—— 桥把脚本结果按 JSON 序列化了一次。

## 2. 决定性证据（真机原文）

```
链路诊断：尝试 1 次 · 成功 0 次 · 最近 pageEnd → 壳侧拉取 Web 数据失败
          （no-keys single(len=895564 head="{\"__k\") chunked(len=-1)）
Web 端存储自检：sg-* 键 21 个（localStorage 共 21 个）· 读写 正常
```

读数：
- 页面侧**有** 21 个 `sg-*` 键（`probeWebStorage()` 直接读页面自己的 localStorage）。
- 壳侧那一趟**回来了 895,564 个字符** —— 数据是回来的，只是被判定成「不是以 `{` 开头」。

这两条合起来把「求值上下文看不到 storage」整类假设排除掉了。

## 3. 一个原因，三个看起来毫不相干的假象

| 假象 | 真相 |
| --- | --- |
| 大载荷「不是以 `{` 开头」⇒ 判为 `unparsable` | 开头是个 `"`，整串被包成了 JSON 字符串 |
| 分片键清单脚本解析出的是一个**字符串** ⇒ `__len`/`__err` 全读不到（`len=-1` 却不报错） | `JSON.parse` 只剥掉外层引号，拿到的是 string，字段自然全 `undefined` |
| `restoreAutosaveIfNeeded()` 的 `curCat` 永远是空（日志 `autosave restore skip: noCat`） | 同一条回传路径、同一个原因 ⇒ **「清缓存/清数据后自动恢复」从来没生效过** |

第三条尤其值得记：它长期被当成「启发式写得不好」，实际只是**输入一直是空**。

## 4. 修法

`unwrapJsResult(raw)`（`harmony/entry/src/main/ets/pages/Index.ets`）：

- 只在「trim 后以 `"` 开头且以 `"` 结尾」时剥一层（`JSON.parse` 后 `String()` 回来），
  最多剥两层（防桥改成双重包装）。
- **合法载荷以 `{` 开头，所以永不误判**；已是原文时原样返回。
- 用普通字符串比较 + `String(...)` 而不是 `as string`：ArkTS 对基本类型断言的支持不明确。

**必须用在全部四处消费返回值的地方**：全量拉取、键列表、单键取值、生命周期检查
（`AUTOSAVE_CHECK_SCRIPT`）。三段注入脚本不回读返回值，无需处理。

**推送路径为什么仍留作主路径**：它走 `fishnote://` URL 参数，**完全不经过 `runJavaScript`
的返回值**，天然绕开这层编码；且 `javaScriptProxy` 在真机上报 `non-injected object`，
可用通道本来就只有 URL scheme。拉取修好后作兜底，两条路互为兜底。

## 5. 可复用的教训（比具体修法更值钱）

1. ⚠ **诊断串里出现「长度很大却内容不符」这种自相矛盾的组合时，先把包装 / 编码层查清楚**，
   不要急着换架构。（四）就是跳过了这一步：见「键清单为空」，直接断言「上下文看不到 storage」，
   于是把整条链路重构成反向推送 —— 方向没错，但**根因是错的**，代价是又一轮真机往返。
2. **「空结果」必须带出现场事实**：这次能定性，全靠拉取脚本额外回报 `__len` / `__sample` / `__err`
   与 `len=` / `head=` 片段。只报一句 `no-keys` 是查不动的。
3. **同一个症状可能只对应一个原因**。本文的三条假象分布在三个不同功能上，却是同一行代码造成的；
   先把「它们是否同源」问一遍，能省掉多轮排查。
4. **版本戳两侧必须取同一个字面量**。首版写成 `s3` / `w3` 两条不同的串，相等判断恒为假、
   每次都快「两侧不一致」，版本戳自己成了假警报源（用户被它误导一次）。现两侧统一为 `v4`；
   版本戳的用途是区分「代码没改对」与「装了旧包」，很有价值，但前提是它不能自相矛盾。

## 6. 验证手法（本项目可复用的模板）

ArkTS 侧本 VM **无法编译**（无 hvigor/DevEco），因此用「就地抽取 + 转译 + 断言」兜底：

- **抽真代码测，不重写**：用脚本从 `Index.ets` 里按花括号配平抽出 `unwrapJsResult` 原文，
  经 `esbuild`（`app/node_modules` 里已有）转译成 CJS 后 `require` 进 node 断言。
  ⚠ 直接抽出来给 `new Function` 会因类型注解报 `Unexpected token ':'`，必须先转译。
- 断言覆盖：包装一层/两层逐字节还原 720KB 载荷（含 emoji、百分号、换行）、已解包不被弄坏、
  `'ok'`/空串/纯数字/内含引号反斜杠的边界、以及「读不到 storage」时 `__err` 可见。
- **抽取 JS 字符串脚本同样按原文测**：三条 `runJavaScript` 脚本（全量、键名、单键取值）
  抽出来对着 mock `localStorage` 跑等价性断言（16 条），含「存储不可读 ⇒ `__len=-1` + 真实异常」。
- **ArkUI 组件区之外的 helper 区可整体做语法体检**：取 `@Entry` 之前的部分交给 `esbuild` 解析，
  能抓住括号/模板串级别的破坏（这轮 2658 行全部通过）。
- **协议层用 Playwright + mock 壳侧做端到端**：把 `HTMLAnchorElement.prototype.click` 换成
  「解析 `fishnote://` → 模拟壳侧装配 → 回调 `__fishShellCb_<req>`」，即可在真浏览器里跑
  真实 Web 代码的推送协议（34 片集齐后逐字节复原、丢片回退、以及把真机那种 `no-keys` 情形灌进去）。
  ⚠ 写这个 mock 时**别在壳侧做二次 decode**（我第一版就踩了：载荷里裸 `%` 会抛 `URIError`）——
  真实壳侧是「每片各自 decode 一次 → 纯字符串拼接」。

## 7. 尚未验证 / 边界

- **真机写入结果仍未确认**：需要用户在 DevEco 重新构建安装（本轮改了 `Index.ets`，属 native 侧）
  后再点「立即备份一次」。期望：链路版本显示 `Web v4 · 壳 v4`，弹「已写入快照 #N」。
- ① 系统「备份恢复框架」的上云时机仍由系统调度（典型：熄屏 + 充电 + WLAN），应用无法主动触发。
- `unwrapJsResult` 只覆盖「脚本返回字符串」这一种形态；若将来有脚本返回对象/数组，
  桥的序列化行为需重新取证再决定要不要扩展。
- 大载荷的分片推送在真机上的 URL 长度上限未经实证（当前 8K/片、总数封顶 900、壳侧校验总长度，
  宁可报错也不写半截）。
