/**
 * 全局导入任务 store —— 文件/文件夹导入知识卡的完整流程（读取 → AI 提炼 → 确认）。
 *
 * 任务状态放全局（而非 ImportModal 组件内），支撑「后台导入」：点后台进行关闭弹窗，
 * 读取/提炼进程继续，顶栏进度胶囊跨页面常驻显示进度，随时点回确认。
 *
 * 速度优化：读取阶段壳侧分批流式回传（逐行追加）；提炼阶段并发池 MAX_CONCURRENCY 并行
 * 调用 AI，单文件失败重试 MAX_RETRY 次，不阻塞其余文件。
 */
import { create } from 'zustand'
import { getAIProvider, isAIReady } from '@/ai'
import { notify } from '@/lib/toast'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import type { KnowledgeLevel } from '@/types'
import { DEFAULT_KNOWLEDGE_LEVEL } from '@/types'
import {
  parseFilesFromFileList,
  readFilesForImport,
  type ImportedFile,
  type ImportFolderMeta,
  type ImportSource,
} from '@/lib/fileImport'
import { useNotesStore } from './useNotesStore'

/** AI 提炼并发数（开源项目普遍 3-5，取 4） */
const MAX_CONCURRENCY = 4
/** 单文件失败重试次数（重试 1 次 = 共尝试 2 次） */
const MAX_RETRY = 1

/** 导入列表中的一行（一个文件 → 一张知识卡） */
export interface ImportRow {
  id: string
  fileName: string
  /** 相对路径（文件夹导入时显示来源） */
  path?: string
  /** 源文件所在文件夹真实 URI（卡片跳转源位置用） */
  sourcePath?: string
  /** 源文件真实 URI（卡片「打开源文件」用） */
  fileUri?: string
  mimeType: string
  size: number
  /** 提取的纯文本（AI 提炼输入） */
  text: string
  /** 是否成功提取到文字 */
  ok: boolean
  /** 确认列表中是否勾选 */
  included: boolean
  title: string
  category: string
  tags: string[]
  summary: string
  points: string[]
  /** 深入级别以上：深入分析（Markdown，进入卡片正文） */
  analysis?: string
  /** 专家级别：拓展延伸（Markdown，进入卡片正文） */
  expand?: string
  status: 'reading' | 'extracting' | 'done' | 'failed'
}

export type ImportPhase = 'reading' | 'extracting' | 'ready'

export interface ImportJob {
  phase: ImportPhase
  /** 文件总数（壳侧先回传 {total}） */
  total: number
  rows: ImportRow[]
  /** 已完成（含失败）文件数：读取阶段=已读条数，提炼阶段=已提炼条数，整体进度 = doneCount/total */
  doneCount: number
  failCount: number
  /** 是否被最小化到后台（弹窗关闭，进程继续） */
  minimized: boolean
  /** 本次导入的文件夹元信息（文件夹导入时才有；用于生成「导入文件夹」分类与卡片去重） */
  folderMeta?: ImportFolderMeta
  /** 本次导入的提炼级别（导入弹窗开始前选定，作用于整批；默认 standard） */
  level: KnowledgeLevel
}

interface ImportStoreState {
  job: ImportJob | null
  modalOpen: boolean
  openModal: () => void
  closeModal: () => void
  /** 从系统选择文件夹/文件开始导入 */
  startImport: (source: ImportSource, level?: KnowledgeLevel) => Promise<void>
  /** 拖拽上传：文件已就绪，直接解析 + 提炼 */
  startImportFromFiles: (files: File[], level?: KnowledgeLevel) => Promise<void>
  /** 中止任务并丢弃 */
  cancelImport: () => void
  /** 后台进行：关弹窗，进程继续 */
  minimizeToBackground: () => void
  patchRow: (id: string, patch: Partial<ImportRow>) => void
  toggleRow: (id: string) => void
  toggleAll: (on: boolean) => void
  /** 确认导入：写入便签库 */
  commitImport: () => void
}

let draftSeq = 0
/** 请求序号：取消时自增，中止在途读取/提炼 */
let reqSeq = 0

/** 文件 → 行（初始 status='reading'） */
function toRow(f: ImportedFile): ImportRow {
  const ok = f.text.trim().length > 0
  return {
    id: `d${++draftSeq}`,
    fileName: f.name,
    path: f.path,
    sourcePath: f.sourcePath,
    fileUri: f.fileUri,
    mimeType: f.mimeType,
    size: f.size,
    text: f.text,
    ok,
    included: ok,
    title: baseName(f.name),
    category: '',
    tags: [],
    summary: '',
    points: [],
    status: 'reading',
  }
}

/** 文件名去扩展名作默认标题 */
function baseName(name: string): string {
  const noExt = name.replace(/\.[^.]+$/, '')
  return noExt.slice(0, 30) || name
}

/** 提炼内容 → 卡片正文（摘要 + 要点 +（深入起）深入分析 +（专家）拓展延伸 + 关键词，原文不落库，符合「只存 AI 提炼」） */
function buildImportContent(
  summary: string,
  points: string[],
  keywords: string[],
  analysis?: string,
  expand?: string,
): string {
  const parts: string[] = []
  if (summary.trim()) parts.push(`> ${summary.trim()}`)
  if (points.length > 0) parts.push(`## 要点\n${points.map((p) => `- ${p}`).join('\n')}`)
  if (analysis?.trim()) parts.push(`## 深入分析\n${analysis.trim()}`)
  if (expand?.trim()) parts.push(`## 拓展延伸\n${expand.trim()}`)
  if (keywords.length > 0) parts.push(`## 关键词\n${keywords.map((k) => `#${k}`).join(' ')}`)
  return parts.join('\n\n')
}

/** 并发池提炼：MAX_CONCURRENCY 个 worker 并行处理每行，单文件失败重试 MAX_RETRY 次 */
async function runExtraction(req: number): Promise<void> {
  const set = useImportStore.setState
  const get = useImportStore.getState
  const provider = getAIProvider()
  const aiReady = isAIReady()
  const rows = get().job?.rows ?? []
  if (rows.length === 0) {
    const j = get().job
    if (j) set({ job: { ...j, phase: 'ready' } })
    return
  }
  let idx = 0
  let done = 0
  let fail = 0
  const setRow = (i: number, patch: Partial<ImportRow>) => {
    const j = get().job
    if (j) set({ job: { ...j, rows: j.rows.map((r, ri) => (ri === i ? { ...r, ...patch } : r)) } })
  }
  const worker = async () => {
    while (req === reqSeq) {
      const i = idx++
      if (i >= rows.length) break
      const row = get().job!.rows[i]
      setRow(i, { status: 'extracting' })
      let ok = false
      if (row.ok) {
        for (let attempt = 0; attempt <= MAX_RETRY && req === reqSeq; attempt++) {
          try {
            if (aiReady) {
              const draft = await provider.extractKnowledge({
                raw: row.text.slice(0, 4000),
                sourceHint: `来源：文件导入（${row.fileName}）`,
                level: get().job?.level ?? DEFAULT_KNOWLEDGE_LEVEL,
              })
              setRow(i, {
                title: draft.title || row.title,
                category: draft.category,
                tags: draft.keywords,
                summary: draft.summary,
                points: draft.points,
                analysis: draft.analysis,
                expand: draft.expand,
                status: 'done',
              })
            } else {
              setRow(i, { status: 'done' })
            }
            ok = true
            break
          } catch {
            /* 单次失败，重试 */
          }
        }
      } else {
        // 无文字文件（图片无 OCR 等）：标记完成，但确认列表默认不勾选
        setRow(i, { status: 'done' })
        ok = true
      }
      if (!ok) {
        setRow(i, { status: 'failed', included: false })
        fail++
      }
      done++
      const j = get().job
      if (j) set({ job: { ...j, doneCount: done, failCount: fail } })
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENCY, rows.length) }, () => worker()))
  if (req !== reqSeq) return
  const j = get().job
  if (!j) return
  set({ job: { ...j, phase: 'ready' } })
  notify.success(`已提炼 ${j.rows.length} 个文件，可编辑后导入`)
  // 批量导入只记 1 条汇总（避免一次导入几十个文件刷屏）；无成功提炼则不记
  const finalRows = get().job?.rows ?? []
  const successRows = finalRows.filter((r) => r.status === 'done' && r.ok && r.title.trim())
  if (successRows.length > 0) {
    const list = successRows.slice(0, 20).map((r) => `- ${r.title}`).join('\n')
    useInteractionHistoryStore.getState().addRecord({
      category: 'knowledge',
      input: `导入 ${j.rows.length} 个文件提炼`,
      output: successRows.length > 20 ? `${list}\n…（共 ${successRows.length} 条）` : list,
      metadata: { total: j.rows.length, success: successRows.length, failCount: j.failCount, source: 'import', level: j.level },
    })
  }
}

export const useImportStore = create<ImportStoreState>((set, get) => ({
  job: null,
  modalOpen: false,

  openModal: () => set({ modalOpen: true }),

  closeModal: () => {
    const j = get().job
    if (j && (j.phase === 'reading' || j.phase === 'extracting')) {
      set({ job: { ...j, minimized: true } })
    }
    set({ modalOpen: false })
  },

  minimizeToBackground: () => {
    const j = get().job
    if (j) set({ job: { ...j, minimized: true } })
    set({ modalOpen: false })
  },

  startImport: async (source, level) => {
    const cur = get().job
    if (cur && (cur.phase === 'reading' || cur.phase === 'extracting')) return
    const req = ++reqSeq
    set({
      job: { phase: 'reading', total: 0, rows: [], doneCount: 0, failCount: 0, minimized: false, level: level ?? DEFAULT_KNOWLEDGE_LEVEL },
      modalOpen: true,
    })
    try {
      const files = await readFilesForImport(source, {
        onTotal: (n) => {
          if (req !== reqSeq) return
          const j = get().job
          if (j) set({ job: { ...j, total: n } })
        },
        onFolderMeta: (meta) => {
          if (req !== reqSeq) return
          const j = get().job
          if (j) set({ job: { ...j, folderMeta: meta } })
        },
        onFiles: (batch) => {
          if (req !== reqSeq) return
          const j = get().job
          if (j) set({ job: { ...j, rows: [...j.rows, ...batch.map(toRow)], doneCount: j.rows.length + batch.length } })
        },
      })
      if (req !== reqSeq) return
      const j = get().job
      if (!j) return
      // 读取完成 → 提炼
      set({ job: { ...j, phase: 'extracting', total: j.total || files.length, doneCount: 0, failCount: 0 } })
      await runExtraction(req)
    } catch {
      if (req === reqSeq) set({ job: null })
    }
  },

  startImportFromFiles: async (files, level) => {
    const cur = get().job
    if (cur && (cur.phase === 'reading' || cur.phase === 'extracting')) return
    const req = ++reqSeq
    set({
      job: { phase: 'reading', total: files.length, rows: [], doneCount: 0, failCount: 0, minimized: false, level: level ?? DEFAULT_KNOWLEDGE_LEVEL },
      modalOpen: true,
    })
    try {
      const parsed = await parseFilesFromFileList(files, true)
      if (req !== reqSeq) return
      const rows = parsed.map(toRow)
      const j = get().job
      if (!j) return
      // 拖拽整个文件夹：所有文件 webkitRelativePath 首段一致才推断文件夹名（多文件夹混拖时不做分类）
      let folderMeta: ImportFolderMeta | undefined
      const firstSegs = new Set(parsed.filter((f) => f.path?.includes('/')).map((f) => f.path!.split('/')[0]))
      if (firstSegs.size === 1) folderMeta = { folderName: [...firstSegs][0] }
      set({ job: { ...j, rows, phase: 'extracting', total: rows.length, doneCount: 0, failCount: 0, folderMeta } })
      await runExtraction(req)
    } catch {
      if (req === reqSeq) set({ job: null })
    }
  },

  cancelImport: () => {
    reqSeq++
    set({ job: null, modalOpen: false })
  },

  patchRow: (id, patch) => {
    const j = get().job
    if (!j) return
    set({ job: { ...j, rows: j.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) } })
  },

  toggleRow: (id) => {
    const j = get().job
    if (!j) return
    set({ job: { ...j, rows: j.rows.map((r) => (r.id === id ? { ...r, included: !r.included } : r)) } })
  },

  toggleAll: (on) => {
    const j = get().job
    if (!j) return
    set({ job: { ...j, rows: j.rows.map((r) => (r.ok ? { ...r, included: on } : r)) } })
  },

  commitImport: () => {
    const j = get().job
    if (!j || j.phase !== 'ready') return
    // 文件夹导入：卡片挂上 folderName/folderImportedAt/folderUri，供「导入文件夹」分类分组
    // 同文件夹重复导入去重：同一 folderKey（folderUri 顶层目录 URI || folderName）下已有同名文件卡片则跳过
    const folderKey = j.folderMeta?.folderUri || j.folderMeta?.folderName
    const existingNotes = useNotesStore.getState().notes.filter((n) => {
      const s = n.source
      return n.kind === 'knowledge' && !n.deletedAt && s?.type === 'file' && (s.folderName || s.sourcePath)
    })
    const seen = new Set(
      existingNotes.map((n) => {
        const s = n.source
        return `${s!.sourcePath || s!.folderName}|${s!.fileName}`
      }),
    )
    // 同文件夹已存在时沿用旧展示名（用户可能重命名过文件夹分类）
    const existingFolderName = folderKey
      ? existingNotes.find((n) => {
          const s = n.source
          return !!s && (s.folderUri || s.folderName) === folderKey
        })?.source?.folderName
      : undefined
    const folderName = j.folderMeta?.folderName ? (existingFolderName ?? j.folderMeta.folderName) : undefined
    const importedAt = new Date().toISOString()
    let skipped = 0
    const cards = j.rows.filter((r) => r.included && r.ok)
    const imported = cards.filter((r) => {
      if (!folderKey || !r.sourcePath || !folderName) return true // 非文件夹导入不参与去重
      if (seen.has(`${folderKey}|${r.fileName}`)) {
        skipped++
        return false
      }
      return true
    })
    if (imported.length === 0) {
      notify.info(skipped > 0 ? '所选文件均已导入过，无需重复导入' : '没有可导入的卡片（文件未能提取到文字）')
      return
    }
    for (const r of imported) {
      useNotesStore.getState().addNote({
        title: r.title.trim() || baseName(r.fileName),
        contentMarkdown: buildImportContent(r.summary, r.points, r.tags, r.analysis, r.expand),
        kind: 'knowledge',
        category: r.category.trim() || undefined,
        tags: r.tags,
        source: {
          type: 'file',
          fileName: r.fileName,
          mimeType: r.mimeType,
          fileSize: r.size,
          sourcePath: r.sourcePath,
          fileUri: r.fileUri,
          folderName,
          folderUri: folderName ? j.folderMeta?.folderUri : undefined,
          folderImportedAt: folderName ? importedAt : undefined,
          aiLevel: j.level,
          // 保存提炼源文本（前 4000 字），供后续「重新提炼」复用
          draftRaw: r.text.slice(0, 4000),
        },
      })
    }
    notify.success(skipped > 0 ? `已导入 ${imported.length} 张知识卡片（跳过 ${skipped} 张重复）` : `已导入 ${imported.length} 张知识卡片`)
    set({ job: null, modalOpen: false })
  },
}))
