/**
 * 启动自检 + 壁纸清理 — 移植小黑 permission_check.py + main.py _cleanup_wallpaper_records
 * Web 侧简化：无 Laplacian/锐利边缘，仅靠摘要关键词 + 占位图大小判断壁纸/无效截屏
 */

import { useCaptureStore } from '@/store/useCaptureStore'
import { captureScreen } from '@/lib/screenCapture'

// 与小黑一致的壁纸垃圾关键词（权限未生效时截图只剩壁纸，Vision 会误判为壁纸描述）
export const WALLPAPER_KEYWORDS = ['壁纸', '系统桌面', '无正在进行的', '窗口被一张风景壁纸', '截图占位', '1x1', 'placeholder'] as const

/** 清理历史壁纸垃圾记录，返回删除条数 */
export function cleanupWallpaperRecords(): number {
  const store = useCaptureStore.getState()
  const before = store.records.length
  const kept = store.records.filter((r) => !WALLPAPER_KEYWORDS.some((kw) => r.summary.includes(kw)))
  const removed = before - kept.length
  if (removed > 0) {
    // 直接替换（绕过 clearOld 的时间逻辑）
    useCaptureStore.setState({ records: kept } as unknown as never)
  }
  return removed
}

/** 单次捕获的壁纸判定：占位图或摘要含关键词即判壁纸 */
export function isWallpaperCapture(dataUrl: string, summary: string): boolean {
  if (WALLPAPER_KEYWORDS_CHECK(summary)) return true
  // 1x1 透明占位图大小特征：dataUrl 长度 < 150 且为 1x1
  if (dataUrl.length < 200 && dataUrl.includes('iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB')) return true
  return false
}
function WALLPAPER_KEYWORDS_CHECK(s: string): boolean {
  return WALLPAPER_KEYWORDS.some((kw) => s.includes(kw))
}

/** 启动自检：捕获一次并判定是否为壁纸/无效，返回 verdict */
export async function runStartupCheck(): Promise<{ status: 'ok' | 'wallpaper' | 'unsupported'; verdict: string; summary: string }> {
  try {
    const cap = await captureScreen()
    // 用占位大小快速判定
    if (cap.dataUrl.length < 300) {
      return { status: 'wallpaper', verdict: '⚠️ 首次截屏为占位图（1x1），可能是权限未生效或 html2canvas 未就绪', summary: '占位' }
    }
    // 尝试走一次 Vision 仅为探测（不入库），此处简化：直接判定 dataUrl 有效即 ok
    return { status: 'ok', verdict: '✅ 截屏捕获正常', summary: 'ok' }
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    // getDisplayMedia 未支持或用户拒绝
    if (/NotAllowed|Permission|denied/i.test(msg)) {
      return { status: 'wallpaper', verdict: `⚠️ 截屏权限未授予：${msg.slice(0, 60)}`, summary: msg }
    }
    if (/unsupported|801/i.test(msg)) {
      return { status: 'unsupported', verdict: `ℹ️ 当前设备不支持系统级截屏，将回退为应用内快照：${msg.slice(0, 40)}`, summary: msg }
    }
    return { status: 'wallpaper', verdict: `⚠️ 自检异常：${msg.slice(0, 60)}`, summary: msg }
  }
}
