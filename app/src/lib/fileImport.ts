/**
 * 本地文件导入解析层 —— 知识库「文件夹/多文件导入」。
 *
 * 架构（混合方案）：
 * - 浏览器 / ArkWeb：<input type="file"> 读取本地文件字节；
 *   PDF → pdf.js 抽文本；docx → mammoth；txt/md 直读；图片 → 仅鸿蒙壳可用（系统 OCR）。
 * - 鸿蒙壳：优先走原生桥（task #8 实现 pickFiles + ocrImage），此处按能力检测分发。
 *
 * pdfjs/mammoth 均为纯 JS，可动态 import 在 ArkWeb 运行（vite 自动分包）。
 */

export interface ImportedFile {
  name: string
  /** 解析出的纯文本（图片经壳侧 OCR 返回） */
  text: string
  mimeType: string
  size: number
  /** 相对路径（文件夹导入时 webkitRelativePath / 壳侧 listFileSync 相对路径），用于展示来源与去重 */
  path?: string
  /** 源文件真实父目录 URI（壳内「打开所在文件夹」跳转定位；嵌套目录时为最近一层，浏览器无此能力） */
  sourcePath?: string
  /** 源文件真实 URI（壳内「打开源文件」跳转用），浏览器无此能力 */
  fileUri?: string
}

/** 导入来源：多文件 / 整个文件夹 */
export type ImportSource = 'files' | 'folder'

/** 导入文件夹元信息（文件夹导入时，用于生成「导入文件夹」分类条目） */
export interface ImportFolderMeta {
  /** 文件夹名（壳侧取目录 URI 末段；浏览器从 webkitRelativePath 首段推断） */
  folderName?: string
  /** 文件夹真实 URI（壳内可跳转；浏览器无此能力） */
  folderUri?: string
}

/** 读取进度回调：壳侧分批回传时逐批推送（供导入列表流式追加行） */
export interface ImportProgress {
  onTotal?: (total: number) => void
  onFiles?: (files: ImportedFile[]) => void
  /** 文件夹导入元信息（读取开始时回传一次） */
  onFolderMeta?: (meta: ImportFolderMeta) => void
}

const TEXT_EXT = /\.(txt|md|markdown|csv|json|log)$/i
const PDF_EXT = /\.pdf$/i
const DOCX_EXT = /\.docx$/i
const IMG_EXT = /\.(png|jpe?g|webp|bmp)$/i

/** 浏览器文件选择可接受的扩展名（仅 docx 新版 Word；旧版 .doc 无解析方案；图片仅壳内 OCR） */
const ACCEPT =
  '.pdf,.docx,.txt,.md,.markdown,.csv,.json,.log,.png,.jpg,.jpeg,.webp,.bmp'

/** 单个文件大小上限（避免撑爆 localStorage 处理，超出只保留 AI 提炼时仍可读小样本） */
export const MAX_READ_BYTES = 20 * 1024 * 1024

/* ================= 入口：按壳能力分发 ================= */

/** 知识库导入统一入口：壳内走原生桥（pickDirectory/pickFiles），否则浏览器文件/文件夹选择 */
export async function readFilesForImport(
  source: ImportSource = 'files',
  progress?: ImportProgress,
): Promise<ImportedFile[]> {
  if (window.fishNoteShell) {
    return readViaShellUrlChannel(source, progress)
  }
  return readViaInput(source, progress)
}

/* ---------------- 鸿蒙壳：URL scheme 通道 pickFiles ---------------- */

const PICK_CB_PREFIX = '__fishPickCb'
/**
 * 壳侧分批回传（防大文件夹一次性 JSON OOM），整体超时放宽到 120s：
 * 多次回调「文件数组」，最后一次 { done: true } 结束标记触发 resolve。
 */
const PICK_TIMEOUT = 120000
let pickSeq = 0
let pickChain: Promise<unknown> = Promise.resolve()
let pickFrame: HTMLIFrameElement | undefined

/** 壳侧返回的单个文件结果（图片已由壳侧 OCR 转成 text；其余为 base64） */
interface ShellPickFile {
  name: string
  mimeType: string
  size: number
  base64?: string
  /** 图片经壳侧系统 OCR 识别的文本（base64 不随结果回传） */
  text?: string
  /** 文件夹导入时的相对路径（listFileSync 返回，以 / 开头） */
  path?: string
  /** 源文件真实父目录的 URI（壳内可跳转打开；文件夹导入时为嵌套最近一层） */
  dirUri?: string
  /** 源文件真实 URI（壳内「打开源文件」跳转用） */
  uri?: string
}

async function readViaShellUrlChannel(source: ImportSource, progress?: ImportProgress): Promise<ImportedFile[]> {
  // 串行化：隐藏 iframe 单例，同一时刻只承载一次 pick，避免回调互相覆盖
  const result = pickChain.then(() => doPick(source, progress), () => doPick(source, progress))
  pickChain = result.catch(() => {})
  return result
}

function doPick(source: ImportSource, progress?: ImportProgress): Promise<ImportedFile[]> {
  return new Promise<ImportedFile[]>((resolve) => {
    const w = window as unknown as Record<string, unknown>
    const reqId = `p${++pickSeq}_${Date.now()}`
    const cbName = `${PICK_CB_PREFIX}_${reqId}`
    // 壳侧分批回传：每批到达立即解析（base64→字节→文本），只累积解析后的文本，
    // 避免把整文件夹 base64 全攒在内存里再统一解析（真机 OOM 复现）。{ done: true } 结束。
    const parsed: ImportedFile[] = []
    let pending = 0
    let finished = false
    const maybeFinish = () => {
      if (finished && pending === 0) resolve(parsed)
    }
    const timer = setTimeout(() => {
      cleanup()
      resolve([])
    }, PICK_TIMEOUT)
    const cleanup = () => {
      clearTimeout(timer)
      delete w[cbName]
      // 关键：把常驻 iframe 的 src 重置为 about:blank，避免携带 fishnote://pickFiles
      // 的克隆被 ThemeRipple 的 body.cloneNode 重新导航 → 深浅色切换时误拉文件选择窗
      if (pickFrame) pickFrame.src = 'about:blank'
    }
    // 单批文件 → ImportedFile（path 为壳内相对路径、sourcePath 为所在文件夹 URI，供卡片跳转源位置）
    const handleBatch = (items: ShellPickFile[]) => {
      pending += 1
      void Promise.all(
        items.map(async (f): Promise<ImportedFile> => {
          const base = { path: f.path, sourcePath: f.dirUri, fileUri: f.uri }
          try {
            if (typeof f.text === 'string' && f.text.length > 0) {
              return { name: f.name, text: f.text, mimeType: f.mimeType, size: f.size, ...base }
            }
            if (f.base64) {
              const bin = base64ToBytes(f.base64)
              const text = await parseFileBytes(f.name, bin)
              return { name: f.name, text, mimeType: f.mimeType || 'application/octet-stream', size: f.size || bin.byteLength, ...base }
            }
            return { name: f.name, text: '', mimeType: f.mimeType, size: f.size, ...base }
          } catch {
            return { name: f.name, text: '', mimeType: f.mimeType, size: f.size, ...base }
          }
        }),
      ).then((list) => {
        parsed.push(...list)
        pending -= 1
        progress?.onFiles?.(list) // 流式推送本批，供导入列表逐行追加
        maybeFinish()
      })
    }
    w[cbName] = (json: unknown) => {
      let data: unknown
      try {
        data = JSON.parse(json as string)
      } catch {
        return // 脏数据忽略，等待 done 标记 / 超时兜底
      }
      if (Array.isArray(data)) {
        handleBatch(data as ShellPickFile[])
        return
      }
      if (data !== null && typeof data === 'object' && 'total' in data) {
        const meta = data as { total: number; folderName?: string; folderUri?: string }
        progress?.onTotal?.(meta.total)
        if (meta.folderName) progress?.onFolderMeta?.({ folderName: meta.folderName, folderUri: meta.folderUri })
        return
      }
      if (data !== null && typeof data === 'object' && 'error' in data) {
        cleanup()
        resolve([])
        return
      }
      if (data !== null && typeof data === 'object' && (data as { done?: boolean }).done === true) {
        cleanup()
        finished = true
        maybeFinish()
      }
    }
    if (!pickFrame) {
      pickFrame = document.createElement('iframe')
      pickFrame.style.display = 'none'
      pickFrame.setAttribute('aria-hidden', 'true')
      document.body.appendChild(pickFrame)
    }
    pickFrame.src = `fishnote://${source === 'folder' ? 'pickDirectory' : 'pickFiles'}?req=${reqId}&t=${Date.now()}`
  })
}

/* ================= 浏览器路径：文件/文件夹选择 + 解析 ================= */

function readViaInput(source: ImportSource, progress?: ImportProgress): Promise<ImportedFile[]> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = true
    if (source !== 'folder') input.accept = ACCEPT
    if (source === 'folder') {
      // 整个文件夹：webkitdirectory 让系统按目录递归列出文件（非标准属性，ArkWeb 同样支持）
      ;(input as HTMLInputElement & { webkitdirectory: boolean }).webkitdirectory = true
    }
    input.onchange = async () => {
      const files = Array.from(input.files ?? [])
      progress?.onTotal?.(files.length)
      // 文件夹导入：从 webkitRelativePath 首段推断文件夹名（如 "MyFolder/sub/a.md" → "MyFolder"）
      if (source === 'folder') {
        const first = files.find((f) => f.webkitRelativePath && f.webkitRelativePath.includes('/'))
        if (first) {
          const name = first.webkitRelativePath.split('/')[0]
          if (name) progress?.onFolderMeta?.({ folderName: name })
        }
      }
      const parsed = await parseFilesFromFileList(files, source === 'folder')
      progress?.onFiles?.(parsed)
      resolve(parsed)
    }
    input.oncancel = () => resolve([])
    input.click()
  })
}

/**
 * 文件列表 → 解析为 ImportedFile（浏览器文件选择与拖拽上传共用）。
 * folder=true 时保留 webkitRelativePath 作为 path 字段。
 */
export async function parseFilesFromFileList(files: File[], folder = false): Promise<ImportedFile[]> {
  const out: ImportedFile[] = []
  for (const file of files) {
    try {
      if (IMG_EXT.test(file.name)) {
        out.push({ name: file.name, text: '', mimeType: file.type || 'image/png', size: file.size, path: folder ? file.webkitRelativePath : undefined })
        continue // 浏览器无 OCR，空文本由 ImportModal 提示
      }
      const buf = await file.arrayBuffer()
      const text = await parseFileBytes(file.name, buf)
      out.push({ name: file.name, text, mimeType: file.type, size: file.size, path: folder ? file.webkitRelativePath : undefined })
    } catch (e) {
      console.warn('[fileImport] 解析失败:', file.name, e)
      out.push({ name: file.name, text: '', mimeType: file.type, size: file.size, path: folder ? file.webkitRelativePath : undefined })
    }
  }
  return out
}

/* ================= 字节 → 文本解析 ================= */

/** 按扩展名分派解析（pdf / docx / 纯文本；图片交给壳侧 OCR，此处不处理） */
export async function parseFileBytes(name: string, buffer: ArrayBuffer): Promise<string> {
  if (PDF_EXT.test(name)) return parsePdf(buffer)
  if (DOCX_EXT.test(name)) return parseDocx(buffer)
  if (TEXT_EXT.test(name)) return new TextDecoder().decode(buffer).slice(0, MAX_READ_BYTES)
  // 未知/二进制类型：尝试按 UTF-8 文本读，失败返回空
  try {
    return new TextDecoder().decode(buffer).slice(0, MAX_READ_BYTES)
  } catch {
    return ''
  }
}

/** pdf.js 文本抽取（worker 走 Vite ?url 静态资源，兼容 ArkWeb file://） */
async function parsePdf(buffer: ArrayBuffer): Promise<string> {
  const pdfjs = await import('pdfjs-dist')
  const workerUrl = (await import('pdfjs-dist/build/pdf.worker.min.js?url')).default as string
  pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buffer.slice(0, MAX_READ_BYTES)),
    useWorkerFetch: false,
    isEvalSupported: false,
  }).promise
  const pages: string[] = []
  const maxPage = Math.min(doc.numPages, 60)
  for (let i = 1; i <= maxPage; i++) {
    const page = await doc.getPage(i)
    const tc = await page.getTextContent()
    // 按 y 坐标分组还原行（pdf.js 把同一行切成多个 item）
    const items = tc.items as Array<{ str?: string; transform?: number[] }>
    let line = ''
    let lastY: number | null = null
    const lines: string[] = []
    for (const it of items) {
      const str = it.str ?? ''
      const y = it.transform?.[5] ?? 0
      if (lastY !== null && Math.abs(y - lastY) > 3) {
        lines.push(line)
        line = ''
      }
      line += str
      lastY = y
    }
    if (line) lines.push(line)
    pages.push(`【第 ${i} 页】\n${lines.join('\n')}`)
  }
  await doc.destroy()
  return pages.join('\n\n').slice(0, MAX_READ_BYTES)
}

/** mammoth：docx → 纯文本（浏览器原生，无需服务器） */
async function parseDocx(buffer: ArrayBuffer): Promise<string> {
  const mammoth = await import('mammoth/mammoth.browser.js')
  const result = await mammoth.extractRawText({ arrayBuffer: buffer.slice(0, MAX_READ_BYTES) })
  return (result.value ?? '').slice(0, MAX_READ_BYTES)
}

/* ================= 工具 ================= */

function base64ToBytes(base64: string): ArrayBuffer {
  const bin = atob(base64)
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
  return bytes.buffer as ArrayBuffer
}
