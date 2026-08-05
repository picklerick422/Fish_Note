/**
 * 外部链接出口：鸿蒙壳内走 URL scheme 桥（fishnote://openExternal?url=…，壳侧
 * onLoadIntercept 拦截后 startAbility 调起系统默认浏览器），浏览器环境用 window.open 新标签打开。
 */
/** 是否为可放行的 http/https 链接（javascript:/data: 等危险 scheme 一律拒绝） */
export function isExternalHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url)
}

/** 打开外部链接：只放行 http/https；非鸿蒙壳（浏览器 preview）新窗口打开 */
export function openExternalLink(url: string): void {
  if (!isExternalHttpUrl(url)) return
  if (window.fishNoteShell) {
    // 隐藏 iframe 触发壳侧 onLoadIntercept（与联网搜索同通道）；无回调，发完即弃
    const frame = document.createElement('iframe')
    frame.style.display = 'none'
    frame.src = `fishnote://openExternal?url=${encodeURIComponent(url)}&t=${Date.now()}`
    document.body.appendChild(frame)
    setTimeout(() => frame.remove(), 1000)
  } else {
    window.open(url, '_blank', 'noopener,noreferrer')
  }
}

/** 在系统文件管理器中打开目录（壳内 fishnote://openFolder 桥；浏览器无 OS 集成，直接忽略） */
export function openFolderInShell(dirUri: string): void {
  if (!window.fishNoteShell || !dirUri) return
  const frame = document.createElement('iframe')
  frame.style.display = 'none'
  frame.src = `fishnote://openFolder?uri=${encodeURIComponent(dirUri)}&t=${Date.now()}`
  document.body.appendChild(frame)
  setTimeout(() => frame.remove(), 1000)
}

/** 用系统默认应用打开文件（壳内 fishnote://openFile 桥；浏览器无 OS 集成，直接忽略） */
export function openFileInShell(fileUri: string): void {
  if (!window.fishNoteShell || !fileUri) return
  const frame = document.createElement('iframe')
  frame.style.display = 'none'
  frame.src = `fishnote://openFile?uri=${encodeURIComponent(fileUri)}&t=${Date.now()}`
  document.body.appendChild(frame)
  setTimeout(() => frame.remove(), 1000)
}
