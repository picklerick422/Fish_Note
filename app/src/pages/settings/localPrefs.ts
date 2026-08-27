/**
 * 设置页本地偏好（不改动全局 store，持久化到 localStorage `sg-local-prefs`）。
 * 统计页通过 getTokenPrice() 读取 Token 单价做成本估算。
 */
import { useCallback, useSyncExternalStore } from 'react'

const KEY = 'sg-local-prefs'

export interface LocalPrefs {
  /** 主题模式：system 时跟随 prefers-color-scheme */
  themeMode: 'light' | 'dark' | 'system'
  /** 深浅色切换动画：标准（圆盘揭示） / 增强（真实液体水波） */
  themeAnim: 'standard' | 'enhanced'
  editor: {
    autoSave: boolean
    autoSaveInterval: '1s' | '3s' | '5s'
    lineNumbers: boolean
    /** 手动创建/打开便签的默认视图 */
    defaultManualView: 'split' | 'edit' | 'preview'
    /** AI 生成便签的默认视图 */
    defaultAiView: 'split' | 'edit' | 'preview'
    aiAutocomplete: boolean
    defaultNoteKind: 'memo' | 'daily'
  }
  general: {
    startPage: 'home' | 'last' | 'new-note'
    weekStart: 'monday' | 'sunday'
  }
  ai: {
    maxTokens: number
    /** ¥ / 1K tokens（统计页成本估算） */
    tokenPrice: number
    /** 日报 Prompt 自定义指令（追加到默认 Prompt 末尾） */
    dailyPromptExtra?: string
    /** 简洁版完整 Prompt（覆盖默认，空则使用默认） */
    dailyPromptConcise?: string
    /** 详细版完整 Prompt（覆盖默认，空则使用默认） */
    dailyPromptDetailed?: string
  }
  trashAutoClean: '7d' | '30d' | 'never'
}

export const DEFAULT_LOCAL_PREFS: LocalPrefs = {
  themeMode: 'light',
  themeAnim: 'standard',
  editor: {
    autoSave: true,
    autoSaveInterval: '3s',
    lineNumbers: true,
    defaultManualView: 'edit',
    defaultAiView: 'preview',
    aiAutocomplete: true,
    defaultNoteKind: 'memo',
  },
  general: { startPage: 'home', weekStart: 'monday' },
  ai: { maxTokens: 2048, tokenPrice: 0.002 },
  trashAutoClean: '30d',
}

/* ---------------- 单一数据源 ----------------
 * 原实现里每个消费方各自 useState(loadLocalPrefs())，同页面内互不感知：
 * 设置页改了主题，SidebarRail 只能靠「监听 store.theme 变化再回读
 * localStorage」间接同步 —— 当目标主题与当前主题相同（light → system
 * 且系统就是浅色）时 store.theme 不变，边栏图标就停在旧值。
 * 这里改成模块级缓存 + 订阅，写入即广播，所有消费方共享同一份快照。 */

let cache: LocalPrefs | null = null
const listeners = new Set<(prefs: LocalPrefs) => void>()

function readFromStorage(): LocalPrefs {
  try {
    const raw = localStorage.getItem(KEY)
    if (!raw) return DEFAULT_LOCAL_PREFS
    const parsed = JSON.parse(raw) as Partial<LocalPrefs>
    return {
      ...DEFAULT_LOCAL_PREFS,
      ...parsed,
      editor: { ...DEFAULT_LOCAL_PREFS.editor, ...parsed.editor },
      general: { ...DEFAULT_LOCAL_PREFS.general, ...parsed.general },
      ai: { ...DEFAULT_LOCAL_PREFS.ai, ...parsed.ai },
    }
  } catch {
    return DEFAULT_LOCAL_PREFS
  }
}

function emit(next: LocalPrefs) {
  cache = next
  listeners.forEach((l) => l(next))
}

export function loadLocalPrefs(): LocalPrefs {
  if (!cache) cache = readFromStorage()
  return cache
}

export function saveLocalPrefs(prefs: LocalPrefs) {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs))
  } catch {
    /* 隐私模式 / 配额满：内存态仍然生效，避免 UI 卡住 */
  }
  emit(prefs)
}

/** 订阅偏好变化（同页面写入 + 跨标签页 storage 事件） */
export function onLocalPrefsChange(cb: (prefs: LocalPrefs) => void): () => void {
  listeners.add(cb)
  const handler = (e: StorageEvent) => {
    if (e.key !== KEY) return
    emit(readFromStorage())
  }
  window.addEventListener('storage', handler)
  return () => {
    listeners.delete(cb)
    window.removeEventListener('storage', handler)
  }
}

/** 只读订阅：任何组件都能拿到最新偏好且自动重渲染 */
export function useLocalPrefsValue(): LocalPrefs {
  return useSyncExternalStore(
    (notify) => onLocalPrefsChange(() => notify()),
    loadLocalPrefs,
    loadLocalPrefs,
  )
}

/** 设置页使用的响应式偏好；跨页面读取用 loadLocalPrefs() / getTokenPrice() */
export function useLocalPrefs(): [LocalPrefs, (patch: (prev: LocalPrefs) => LocalPrefs) => void] {
  const prefs = useLocalPrefsValue()
  const update = useCallback((patch: (prev: LocalPrefs) => LocalPrefs) => {
    saveLocalPrefs(patch(loadLocalPrefs()))
  }, [])
  return [prefs, update]
}

export function getTokenPrice(): number {
  return loadLocalPrefs().ai.tokenPrice
}

/** 首次挂载时确保 KEY 存在 */
export function ensureLocalPrefs() {
  try {
    if (!localStorage.getItem(KEY)) saveLocalPrefs(loadLocalPrefs())
  } catch {
    /* ignore */
  }
}
