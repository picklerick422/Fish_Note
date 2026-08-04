/**
 * 统一下载出口：鸿蒙壳内走 fishNoteShell 桥，浏览器走 <a download>。
 * 壳侧桥由 harmony/entry/src/main/ets/pages/Index.ets 通过 javaScriptProxy 注入。
 */
import { notify } from '@/lib/toast'

/** 鸿蒙壳注入的原生桥（见 harmony/entry/src/main/ets/pages/Index.ets） */
export interface FishNoteShell {
  /** 异步保存（asyncMethodList 注册）：保存失败时 reject；用户取消保存框为正常 resolve */
  saveFile: (filename: string, base64: string) => Promise<void>
}
/** 联网搜索不走桥方法（javaScriptProxy 注入调用在真机报 non-injected），改走 URL scheme 通道，见 @/lib/search */

declare global {
  interface Window {
    fishNoteShell?: FishNoteShell
  }
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const dataUrl = reader.result as string
      resolve(dataUrl.slice(dataUrl.indexOf(',') + 1)) // 去掉 data:*;base64, 前缀
    }
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

export async function downloadBlob(filename: string, blob: Blob) {
  // 鸿蒙 ArkWeb 壳内 <a download> 不可用，走原生桥保存
  if (window.fishNoteShell?.saveFile) {
    try {
      // await 桥的 Promise：解码/写入失败会 reject，这里统一提示；用户取消则正常 resolve
      await window.fishNoteShell.saveFile(filename, await blobToBase64(blob))
    } catch {
      notify.error('保存文件失败')
    }
    return
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
