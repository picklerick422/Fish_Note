/**
 * 统一剪贴板写入。
 *
 * 背景：本应用运行在 ArkWeb 壳内（自定义 scheme / 非 https），
 * `navigator.clipboard` 可能整体缺失（读 `.writeText` 直接抛 TypeError），
 * 也可能存在但因非安全上下文而 reject。原先各调用点直接 `await
 * navigator.clipboard.writeText(...)`，前一种情况会抛出未捕获异常。
 *
 * 这里做三级降级：
 *  1. Async Clipboard API（安全上下文）
 *  2. `document.execCommand('copy')` + 离屏 textarea（ArkWeb / http 场景）
 *  3. 都失败 → 返回 false，由调用方提示用户手动复制
 */

/** 是否具备任意一种可用的复制能力（用于按钮禁用/文案切换） */
export function canCopy(): boolean {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    return true
  }
  return typeof document !== 'undefined' && typeof document.execCommand === 'function'
}

function legacyCopy(text: string): boolean {
  if (typeof document === 'undefined') return false
  const ta = document.createElement('textarea')
  ta.value = text
  // 离屏但仍可被选中：不能用 display:none / visibility:hidden
  ta.setAttribute('readonly', '')
  ta.style.position = 'fixed'
  ta.style.top = '0'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  ta.style.pointerEvents = 'none'
  document.body.appendChild(ta)

  // 保存原选区，复制后还原，避免打断用户的文本选择
  const selection = document.getSelection()
  const prevRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null

  let ok = false
  try {
    ta.select()
    ta.setSelectionRange(0, ta.value.length)
    ok = document.execCommand('copy')
  } catch {
    ok = false
  } finally {
    document.body.removeChild(ta)
    if (prevRange && selection) {
      selection.removeAllRanges()
      selection.addRange(prevRange)
    }
  }
  return ok
}

/**
 * 复制文本到剪贴板，永不抛错。
 * @returns 是否复制成功
 */
export async function copyText(text: string): Promise<boolean> {
  if (!text) return false

  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch {
      // 非安全上下文 / 权限被拒 → 继续走 execCommand 降级
    }
  }

  return legacyCopy(text)
}

/** 统一失败文案，供各调用点复用 */
export const COPY_FAIL_HINT = '复制失败，请手动选择文本复制'
