import { useEffect, useState } from 'react'
import { Loader2 } from 'lucide-react'

/**
 * 路由级 Suspense 兜底。
 *
 * 原先 `<Suspense fallback={null}>`：懒加载 chunk 解析期间整页空白，
 * 用户不知道点击是否生效。这里给一个「延迟 180ms 才出现」的轻量指示器——
 * 秒开时完全不闪，慢时才提示，避免加载态本身造成闪烁。
 */
export default function RouteFallback() {
  const [show, setShow] = useState(false)
  useEffect(() => {
    const t = setTimeout(() => setShow(true), 180)
    return () => clearTimeout(t)
  }, [])

  return (
    <div aria-busy="true" className="flex min-h-[60dvh] w-full items-center justify-center">
      {/* 延迟 180ms 才挂载状态区：快速加载不闪、也不让读屏在加载前误报 */}
      {show && (
        <span role="status" className="flex items-center gap-2 text-body text-ink-400">
          <Loader2 size={16} className="animate-spin" />
          加载中…
        </span>
      )}
    </div>
  )
}
