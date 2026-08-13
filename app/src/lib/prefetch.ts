/**
 * 路由 chunk 预加载：侧栏导航 hover 时提前拉取目标页代码块，
 * 点击切换时 chunk 已在模块缓存，省去「下载 + 解析」等待（WebView 真机上尤为明显）。
 * React.lazy 与这里的 import() 共用同一模块缓存，预取与正式加载天然去重。
 */
const PAGE_LOADERS: Record<string, () => Promise<unknown>> = {
  '/': () => import('@/pages/Home'),
  '/notes': () => import('@/pages/Notes'),
  '/knowledge': () => import('@/pages/knowledge'),
  '/fish-assistant': () => import('@/pages/fish-assistant'),
  '/reports': () => import('@/pages/Reports'),
  '/stats': () => import('@/pages/Stats'),
  '/settings': () => import('@/pages/Settings'),
  '/history': () => import('@/pages/History'),
  '/reading': () => import('@/pages/reading'),
}

export function prefetchPage(path: string) {
  const loader = PAGE_LOADERS[path]
  if (loader) void loader().catch(() => {})
}
