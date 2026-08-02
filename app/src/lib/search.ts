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

/** 壳侧完成后回调的全局函数名（Index.ets 的 handleWebSearch 对应实现） */
const WEB_SEARCH_CB = '__fishSearchCb'
/** 搜索整体超时（壳侧 HTTP 超时 8s/10s，留足缓冲；拦截失败时防止永久 pending） */
const SEARCH_TIMEOUT = 15000

/** 隐藏 iframe 单例：src 指向 fishnote:// 触发壳侧 onLoadIntercept */
let probeFrame: HTMLIFrameElement | undefined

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
  return itemText.replace(/[🔴🟡🟢]|\[.\]/g, '').trim().slice(0, 30)
}

/** 搜索一次：返回必应结果（标题/URL/摘要）。非鸿蒙壳时抛错。 */
export function searchWeb(query: string, count = 8): Promise<WebSearchResult[]> {
  if (!window.fishNoteShell) {
    return Promise.reject(new Error('联网搜索仅在鸿蒙应用中可用'))
  }
  return new Promise<WebSearchResult[]>((resolve, reject) => {
    const w = window as unknown as Record<string, unknown>
    const prev = w[WEB_SEARCH_CB]
    let timer: ReturnType<typeof setTimeout> | undefined
    timer = setTimeout(() => {
      w[WEB_SEARCH_CB] = prev
      reject(new Error('联网搜索超时，请重试'))
    }, SEARCH_TIMEOUT)
    // 注册回调：壳侧必应解析完成后调用一次。
    // 正常为 [{title,url,summary}] 数组；壳侧请求失败时返回 {error: string}，透传明确原因
    w[WEB_SEARCH_CB] = (json: unknown) => {
      if (timer) clearTimeout(timer)
      w[WEB_SEARCH_CB] = prev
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
    // t 参数保证每次 URL 不同，强制触发新一轮 iframe 导航
    probeFrame.src = `fishnote://webSearch?q=${encodeURIComponent(query)}&count=${count}&t=${Date.now()}`
  })
}
