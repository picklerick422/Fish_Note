/**
 * Web ↔ 鸿蒙壳「增量同步 v2」接线层。
 *
 * 分工：
 * - `src/sync/*` 是纯逻辑内核（协议类型/实体注册表/日志/批量应用/编辑守卫/客户端状态机），Node 可直接 import 测试；
 * - 本文件负责把它们接到真实环境：壳桥传输（shellBridge）、9 个 zustand store 的读写适配、
 *   编辑守卫注册、hydrate 后落盘与刷页、UI store 镜像。
 *
 * 契约：`_tmp/cloud-sync-design/BRIDGE-v2.md`（逐字节遵守，不要在此自创协议字段）。
 */
import { createSyncClient, type SyncClient } from '@/sync/client'
import { createJournal } from '@/sync/journal'
import { createEditGuard, type EditingRef, type EditGuard } from '@/sync/guard'
import type { ApplyStoreAdapter } from '@/sync/apply'
import type { ConflictChoice, EntityRecord, SyncConflict } from '@/sync/types'
import type { StoreKey } from '@/sync/registry'
import { inHarmonyShell, shellBridge } from './screenCapture'
import { flushAllPersist } from './persistStorage'
import { notify } from './toast'
import { useSyncStore } from '@/store/useSyncStore'
import { useNotesStore } from '@/store/useNotesStore'
import { useReportsStore } from '@/store/useReportsStore'
import { useChatStore } from '@/store/useChatStore'
import { useVocabStore } from '@/store/useVocabStore'
import { useIELTSStore } from '@/store/useIELTSStore'
import { useSpeakingStore } from '@/store/useSpeakingStore'
import { useIELTSChatStore } from '@/store/useIELTSChatStore'
import { useDailyHistoryStore } from '@/store/useDailyHistoryStore'
import { useBooksStore } from '@/store/useBooksStore'
import type {
  ChatMessage,
  DailyRecord,
  Note,
  Notebook,
  Report,
  SpeakingRecord,
  StudyPlanGroup,
  VocabItem,
  WereadBook,
  WritingEssay,
  WritingTopicRecord,
} from '@/types'
import type { IELTSChatMsg } from '@/store/useIELTSChatStore'

/** syncHello.webVersion：契约未定义具体口径，Web 端用 1（与壳约定的 Web 载荷代数） */
export const WEB_SYNC_VERSION = 1

/** 本实例 id（syncHello.instanceId；只用于配对/诊断，不带 sg- 前缀） */
const INSTANCE_KEY = 'fishnote-sync-instance'

/** 浏览器存储（壳内与普通浏览器一致，都是 localStorage） */
const webStorage = {
  getItem(key: string): string | null {
    try {
      return localStorage.getItem(key)
    } catch {
      return null
    }
  },
  setItem(key: string, value: string): void {
    try {
      localStorage.setItem(key, value)
    } catch (err) {
      console.error('[syncBridge] 写本地同步状态失败', key, err)
    }
  },
  removeItem(key: string): void {
    try {
      localStorage.removeItem(key)
    } catch {
      /* 忽略 */
    }
  },
}

function readInstanceId(): string {
  try {
    const existing = localStorage.getItem(INSTANCE_KEY)
    if (existing) return existing
    const id = `web-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    localStorage.setItem(INSTANCE_KEY, id)
    return id
  } catch {
    return `web-${Math.random().toString(36).slice(2, 10)}`
  }
}

/** 数据版本闸门：与壳内 `meta.dataVersion` 不一致时壳返回 E_DATA_VERSION（不自动清库） */
function readDataVersion(): string {
  try {
    return localStorage.getItem('sg-data-version') ?? '2'
  } catch {
    return '2'
  }
}

/* ---------------- 编辑守卫（正在编辑的便签正文不覆盖） ---------------- */

let editingRef: EditingRef | null = null

/** 由 EditorPane 在便签切换/卸载时上报；null = 没有正在编辑的正文 */
export function setEditingNoteId(noteId: string | null): void {
  editingRef = noteId
    ? {
        entity: 'note',
        id: noteId,
        // 标题与正文都来自同一个编辑面板：远端改动统一推迟到失焦/切换后再应用
        fields: ['title', 'contentMarkdown'],
      }
    : null
}

/** 当前正在编辑的便签（诊断/测试用） */
export function getEditingNoteId(): string | null {
  return editingRef?.id ?? null
}

const editGuard: EditGuard = createEditGuard(() => editingRef)

/* ---------------- zustand store 适配 ---------------- */

function readEntity(entity: string): EntityRecord[] {
  switch (entity) {
    case 'note':
      return useNotesStore.getState().notes as unknown as EntityRecord[]
    case 'notebook':
      return useNotesStore.getState().notebooks as unknown as EntityRecord[]
    case 'report':
      return useReportsStore.getState().reports as unknown as EntityRecord[]
    case 'message':
      return useChatStore.getState().messages as unknown as EntityRecord[]
    case 'vocab_item':
      return useVocabStore.getState().vocabList as unknown as EntityRecord[]
    case 'weread_book':
      return useBooksStore.getState().books as unknown as EntityRecord[]
    case 'ielts_essay':
      return useIELTSStore.getState().essays as unknown as EntityRecord[]
    case 'ielts_topic':
      return useIELTSStore.getState().writingTopics as unknown as EntityRecord[]
    case 'study_plan':
      return useIELTSStore.getState().studyPlans as unknown as EntityRecord[]
    case 'speaking_record':
      return useSpeakingStore.getState().records as unknown as EntityRecord[]
    case 'ielts_chat_message':
      return useIELTSChatStore.getState().messages as unknown as EntityRecord[]
    case 'daily_record':
      return useDailyHistoryStore.getState().records as unknown as EntityRecord[]
    case 'profile': {
      const state = useIELTSStore.getState()
      return [
        {
          id: 'default',
          currentScore: state.currentScore,
          targetScore: state.targetScore,
          examDate: state.examDate,
          weeklyHours: state.weeklyHours,
        },
      ]
    }
    default:
      return []
  }
}

const notesAdapter: ApplyStoreAdapter = {
  store: 'sg-notes',
  read: readEntity,
  commit: (collections) => {
    const patch: { notes?: Note[]; notebooks?: Notebook[] } = {}
    if (collections.notes) patch.notes = collections.notes as unknown as Note[]
    if (collections.notebooks) patch.notebooks = collections.notebooks as unknown as Notebook[]
    if (Object.keys(patch).length > 0) useNotesStore.setState(patch)
  },
}

const reportsAdapter: ApplyStoreAdapter = {
  store: 'sg-reports',
  read: readEntity,
  commit: (collections) => {
    if (collections.reports) useReportsStore.setState({ reports: collections.reports as unknown as Report[] })
  },
}

const chatAdapter: ApplyStoreAdapter = {
  store: 'sg-chat',
  read: readEntity,
  commit: (collections) => {
    if (collections.messages) useChatStore.setState({ messages: collections.messages as unknown as ChatMessage[] })
  },
}

const vocabAdapter: ApplyStoreAdapter = {
  store: 'sg-vocab',
  read: readEntity,
  commit: (collections) => {
    if (collections.vocabList) useVocabStore.setState({ vocabList: collections.vocabList as unknown as VocabItem[] })
  },
}

const booksAdapter: ApplyStoreAdapter = {
  store: 'sg-books',
  read: readEntity,
  commit: (collections) => {
    if (collections.books) useBooksStore.setState({ books: collections.books as unknown as WereadBook[] })
  },
}

const ieltsAdapter: ApplyStoreAdapter = {
  store: 'sg-ielts',
  read: readEntity,
  commit: (collections, singletons) => {
    const patch: {
      essays?: WritingEssay[]
      writingTopics?: WritingTopicRecord[]
      studyPlans?: StudyPlanGroup[]
      currentScore?: number
      targetScore?: number
      examDate?: string
      weeklyHours?: number
    } = {}
    if (collections.essays) patch.essays = collections.essays as unknown as WritingEssay[]
    if (collections.writingTopics) patch.writingTopics = collections.writingTopics as unknown as WritingTopicRecord[]
    if (collections.studyPlans) patch.studyPlans = collections.studyPlans as unknown as StudyPlanGroup[]
    const profile = singletons.profile
    if (profile) {
      if (typeof profile.currentScore === 'number') patch.currentScore = profile.currentScore
      if (typeof profile.targetScore === 'number') patch.targetScore = profile.targetScore
      if (typeof profile.examDate === 'string') patch.examDate = profile.examDate
      if (typeof profile.weeklyHours === 'number') patch.weeklyHours = profile.weeklyHours
    }
    if (Object.keys(patch).length > 0) useIELTSStore.setState(patch)
  },
}

const speakingAdapter: ApplyStoreAdapter = {
  store: 'sg-speaking',
  read: readEntity,
  commit: (collections) => {
    if (collections.records) useSpeakingStore.setState({ records: collections.records as unknown as SpeakingRecord[] })
  },
}

const ieltsChatAdapter: ApplyStoreAdapter = {
  store: 'sg-ielts-chat',
  read: readEntity,
  commit: (collections) => {
    if (collections.messages) useIELTSChatStore.setState({ messages: collections.messages as unknown as IELTSChatMsg[] })
  },
}

const dailyHistoryAdapter: ApplyStoreAdapter = {
  store: 'sg-daily-history',
  read: readEntity,
  commit: (collections) => {
    if (collections.records) useDailyHistoryStore.setState({ records: collections.records as unknown as DailyRecord[] })
  },
}

/** 9 个同步域 store 的适配器（chat_thread 在 2in1 无本地集合，不在其中） */
const ADAPTERS: Partial<Record<StoreKey, ApplyStoreAdapter>> = {
  'sg-notes': notesAdapter,
  'sg-reports': reportsAdapter,
  'sg-chat': chatAdapter,
  'sg-vocab': vocabAdapter,
  'sg-books': booksAdapter,
  'sg-ielts': ieltsAdapter,
  'sg-speaking': speakingAdapter,
  'sg-ielts-chat': ieltsChatAdapter,
  'sg-daily-history': dailyHistoryAdapter,
}

/* ---------------- 客户端单例 ---------------- */

let client: SyncClient | null = null
let started = false

/** 安装 `window.__fishsync`（壳通过 runJavaScript("window.__fishsync('<json>')") 推进来） */
function installFrameBridge(syncClient: SyncClient): void {
  const target = window as unknown as Record<string, unknown>
  target.__fishsync = (raw: unknown): void => {
    try {
      syncClient.handleFrame(raw)
    } catch (err) {
      console.error('[syncBridge] 处理同步帧失败', err)
    }
  }
  // 契约：Web 注册后置 __fishsyncReady，壳在此之前排队帧
  target.__fishsyncReady = true
}

/** 启动 Web 侧同步（App.tsx 启动链调用；浏览器直接打开时只标记 inShell=false） */
export function startWebSync(): void {
  const inShell = inHarmonyShell()
  useSyncStore.getState().setInShell(inShell)
  if (started || !inShell) return
  started = true
  const instanceId = readInstanceId()
  client = createSyncClient({
    transport: {
      call: (action, params, timeoutMs) => shellBridge<unknown>(action, params, timeoutMs),
    },
    adapters: ADAPTERS,
    readEntity,
    journal: createJournal(webStorage),
    guard: editGuard,
    storage: webStorage,
    getDataVersion: readDataVersion,
    getWebVersion: () => WEB_SYNC_VERSION,
    getInstanceId: () => instanceId,
    onStateChange: (view) => {
      useSyncStore.getState().setView(view)
    },
    onPatchesApplied: () => {
      // 契约顺序：apply → flush 本地持久化 → ack（ack 在 client 内部紧跟本回调之后）
      flushAllPersist()
    },
    onNotice: (kind, message) => {
      if (kind === 'conflict' || kind === 'deferred' || kind === 'error') notify.info(message)
    },
    onHydrateDone: () => {
      flushAllPersist()
      // 契约 §3：hydrate 写回后 reload，让所有页面从落盘数据重新水合
      window.setTimeout(() => window.location.reload(), 150)
    },
  })
  installFrameBridge(client)
  void client.start()
}

/** 停止（测试/卸载用；正常页面生命周期不调用） */
export function stopWebSync(): void {
  client?.stop()
  client = null
  started = false
}

/** 立即同步（设置页按钮） */
export function syncNowFromWeb(): void {
  if (!client) {
    startWebSync()
    return
  }
  useSyncStore.getState().setBusy(true)
  void client
    .syncNow()
    .catch((err: unknown) => console.error('[syncBridge] syncNow 失败', err))
    .finally(() => useSyncStore.getState().setBusy(false))
}

/** 自动同步开关（设置页） */
export async function setAutoSyncFromWeb(enabled: boolean): Promise<void> {
  if (!client) return
  useSyncStore.getState().setBusy(true)
  try {
    await client.setAutoSync(enabled)
  } finally {
    useSyncStore.getState().setBusy(false)
  }
}

/** 拉取冲突列表（冲突中心打开/刷新时调用） */
export async function refreshConflicts(): Promise<SyncConflict[]> {
  if (!client) return []
  useSyncStore.getState().setBusy(true)
  try {
    const list = await client.loadConflicts(0, 100)
    useSyncStore.getState().setConflicts(list)
    return list
  } finally {
    useSyncStore.getState().setBusy(false)
  }
}

/** 打开冲突中心（先拉一次列表） */
export async function openConflictCenter(): Promise<void> {
  await refreshConflicts()
  useSyncStore.getState().openConflictCenter()
}

/** 裁决单个冲突：keepLocal / keepRemote / keepBoth */
export async function resolveConflict(conflictId: string, choice: ConflictChoice): Promise<void> {
  if (!client) return
  useSyncStore.getState().setBusy(true)
  try {
    await client.resolveConflict(conflictId, choice)
    const list = await client.loadConflicts(0, 100)
    useSyncStore.getState().setConflicts(list)
  } finally {
    useSyncStore.getState().setBusy(false)
  }
}

/** 刷新链路诊断（诊断面板展开时调用） */
export async function refreshSyncDiagnostics(): Promise<void> {
  if (!client) return
  try {
    const diagnostics = await client.refreshDiagnostics()
    useSyncStore.getState().setDiagnostics(diagnostics)
  } catch (err) {
    console.error('[syncBridge] refreshDiagnostics 失败', err)
  }
}
