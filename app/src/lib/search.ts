/**
 * 联网搜索出口：鸿蒙壳内走 URL scheme 桥——Web 端创建隐藏 iframe 导航 fishnote://webSearch?…，
 * 壳侧 onLoadIntercept 拦截后发起必应搜索，完成后 runJavaScript 回调 window.__fishSearchCb(json)。
 * （javaScriptProxy 注入的方法调用在真机 ArkWeb 上报 "non-injected object"，asyncMethodList 与
 * methodList 均复现，故弃用桥方法调用，改为 URL 通道。）
 * 浏览器 preview 无壳，抛出明确错误。
 */
export interface WebSearchResult {
  title: string
  url: string
  summary: string
}

/** 壳侧完成后回调的全局函数名前缀（Index.ets 的 handleWebSearch 按 req 回调 __fishSearchCb_<req>） */
const WEB_SEARCH_CB = '__fishSearchCb'
/** 搜索整体超时（壳侧 HTTP 超时 8s/10s，留足缓冲；拦截失败时防止永久 pending） */
const SEARCH_TIMEOUT = 15000

/** 隐藏 iframe 单例：src 指向 fishnote:// 触发壳侧 onLoadIntercept */
let probeFrame: HTMLIFrameElement | undefined
/** 请求序号：生成唯一 reqId（仅用单词字符，保证 __fishSearchCb_<req> 是合法 JS 标识符） */
let searchSeq = 0
/**
 * 串行化队列：隐藏 iframe 为单例，同一时刻只能承载一次导航。用 promise 链排队，
 * 避免并发搜索时后一次导航打断前一次、回调互相覆盖。
 */
let searchChain: Promise<unknown> = Promise.resolve()

/** 搜索 query 构造：剥离口语语气词/动词/修饰词（帮我、找、文章、备注…） */
const SEARCH_STOP_WORDS =
  /(帮我|请|麻烦|一下|几篇|一些|一篇|两篇|相关|内容|优质|好的|好|文章|资料|链接|网址|找|搜索|查询|添加|插入|加入|放到|写进|写入|填到|备注|计划|里面|里边|上面|关于|有关|然后|并且|的|了)/g

/**
 * 从用户口语指令 + 目标条目构造搜索 query：
 * 指令剥离停用词后剩余实词（如「雅思写作Task2」）；无实词时退化为条目文本
 * （用户说「找几篇相关文章」时，主题词来自条目本身）。
 */
export function buildSearchQuery(instruction: string, itemText: string): string {
  const cleaned = instruction
    .replace(/[，。、,.;；!！?？:：]/g, ' ')
    .replace(SEARCH_STOP_WORDS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (cleaned.length >= 2) {
    return cleaned.length > 30 ? cleaned.slice(0, 30) : cleaned
  }
  // u flag 使 emoji 字符类按完整码点匹配，避免匹配半个代理对产生孤儿字符
  return itemText.replace(/[🔴🟡🟢]|\[.\]/gu, '').trim().slice(0, 30)
}

/** 搜索一次：返回必应结果（标题/URL/摘要）。非鸿蒙壳时抛错。并发调用自动排队串行执行。 */
export function searchWeb(query: string, count = 8): Promise<WebSearchResult[]> {
  if (!window.fishNoteShell) {
    return Promise.reject(new Error('联网搜索仅在鸿蒙应用中可用'))
  }
  // 前一次无论成功/失败/超时都继续执行本次；链本身用 catch 吞错以免中断后续排队
  const result = searchChain.then(
    () => doSearch(query, count),
    () => doSearch(query, count),
  )
  searchChain = result.catch(() => {})
  return result
}

/** 单次搜索实现：注册独立回调 → 触发 iframe 导航 → 壳侧按 req 回调 */
function doSearch(query: string, count: number): Promise<WebSearchResult[]> {
  return new Promise<WebSearchResult[]>((resolve, reject) => {
    const w = window as unknown as Record<string, unknown>
    const reqId = `r${++searchSeq}_${Date.now()}`
    const cbName = `${WEB_SEARCH_CB}_${reqId}`
    // 显式初始值：规避 @typescript-eslint/prefer-const 对「带类型注解、无初始化器」的 let 后续赋值的误报
    let timer: ReturnType<typeof setTimeout> | undefined = undefined
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      delete w[cbName]
      // 关键：把常驻 iframe 的 src 重置为 about:blank，避免携带 fishnote://webSearch
      // 的克隆被 ThemeRipple 的 body.cloneNode 重新导航 → 深浅色切换时触发意外搜索
      if (probeFrame) probeFrame.src = 'about:blank'
    }
    timer = setTimeout(() => {
      cleanup()
      reject(new Error('联网搜索超时，请重试'))
    }, SEARCH_TIMEOUT)
    // 注册独立回调：壳侧必应解析完成后按 reqId 精确调用本次请求的回调。
    // 正常为 [{title,url,summary}] 数组；壳侧请求失败时返回 {error: string}，透传明确原因
    w[cbName] = (json: unknown) => {
      cleanup()
      let data: unknown
      try {
        data = JSON.parse(json as string)
      } catch {
        reject(new Error('联网搜索返回数据异常'))
        return
      }
      if (Array.isArray(data)) {
        resolve(data as WebSearchResult[])
        return
      }
      if (data !== null && typeof data === 'object' && 'error' in data) {
        const err = (data as { error: unknown }).error
        reject(new Error(`联网搜索失败：${typeof err === 'string' ? err : '未知错误'}`))
        return
      }
      reject(new Error('联网搜索返回数据异常'))
    }
    if (!probeFrame) {
      probeFrame = document.createElement('iframe')
      probeFrame.style.display = 'none'
      probeFrame.setAttribute('aria-hidden', 'true')
      document.body.appendChild(probeFrame)
    }
    // req 标识本次请求（壳侧据此回调对应函数）；t 保证 URL 唯一以触发新一轮 iframe 导航
    probeFrame.src = `fishnote://webSearch?q=${encodeURIComponent(query)}&count=${count}&req=${reqId}&t=${Date.now()}`
  })
}
