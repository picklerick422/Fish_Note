/**
 * 设置页信息架构（2026-10-28 布局重构·二版）：组内子页签的唯一数据源。
 *
 * 背景：改造前 7 个分组 / 19 张卡片在一条长滚动里（约 7680px，8.5 屏），
 * 浏览一个设置项要滚很久。二版保留原来的整体长滚动 + 左侧锚点导航，
 * 只为内容长的分组（偏好 / 自动记录 / 数据管理）在组内加一行左右切换的子页签，
 * 页签留在该分组在滚动流中的原位置，整页高度随页签自适应。
 *
 * 本文件只放纯数据（无 JSX）：Settings.tsx 渲染导航/页签，
 * 各 Section 组件按 `tab` 属性只显示对应子页内容。
 */
import {
  BookOpen,
  Camera,
  Database,
  FileClock,
  Info,
  Keyboard,
  SlidersHorizontal,
  Sparkles,
  type LucideIcon,
} from 'lucide-react'

/** 分组 id（与旧锚点 /settings#<id> 完全兼容） */
export type SettingsSectionId = 'prefs' | 'ai' | 'weread' | 'shortcuts' | 'capture' | 'data' | 'about'

/** 子页签 id（同一分组内唯一；组合锚点形如 #capture-analyze） */
export interface SettingsTabDef {
  id: string
  label: string
  /** 搜索同义词（用户不会按 UI 文案原样搜时用） */
  keywords?: string[]
}

export interface SettingsSectionDef {
  id: SettingsSectionId
  label: string
  /** 面板标题下的一句话说明（回答「这一组管什么」） */
  desc: string
  icon: LucideIcon
  /** 导航项右侧的 AI 紫点（纯视觉标记，沿用旧行为） */
  aiBadge?: boolean
  keywords?: string[]
  /** 有子页签的分组：面板顶部渲染页签条，Section 内按 tab 切换 */
  tabs?: SettingsTabDef[]
}

/** 导航顺序 = 数组顺序（按分组切块） */
export const SETTINGS_SECTIONS: readonly SettingsSectionDef[] = [
  {
    id: 'prefs',
    label: '偏好',
    desc: '外观、编辑器与日常使用习惯',
    icon: SlidersHorizontal,
    keywords: ['主题', '外观', '深色', '深色模式', '深浅色', '暗黑', '夜间模式', '编辑器', '用户名', '启动页', '通用'],
    tabs: [
      { id: 'appearance', label: '外观', keywords: ['主题', '深色', '深色模式', '浅色', '深浅色', '暗黑', '夜间', '跟随系统', '切换动画'] },
      { id: 'editor', label: '编辑器', keywords: ['自动保存', '行号', '默认视图', '补全', '新便签类型'] },
      { id: 'general', label: '通用', keywords: ['用户名', '启动时打开', '每周起始日', '语言'] },
    ],
  },
  {
    id: 'shortcuts',
    label: '快捷键',
    desc: '全应用键盘快捷键一览',
    icon: Keyboard,
    keywords: ['快捷键', '热键', '键盘', 'Ctrl', 'Command'],
  },
  {
    id: 'ai',
    label: 'AI 供应商',
    desc: '引擎、模型与提示词配置',
    icon: Sparkles,
    aiBadge: true,
    keywords: ['模型', 'API', '密钥', '供应商', '引擎', '温度', 'Prompt', '提示词', 'token'],
  },
  {
    id: 'weread',
    label: '微信读书',
    desc: '书架、划线、想法与阅读进度同步',
    icon: BookOpen,
    keywords: ['微信读书', '书架', '划线', '想法', '同步', '读书'],
  },
  {
    id: 'capture',
    label: '自动记录',
    desc: '定时截图 → 变化检测 → 事件块，后台持续记录',
    icon: Camera,
    keywords: ['自动记录', '截图', '采集', '识别', '预算', '隐私', '敏感', '记忆', '画像', '诊断'],
    tabs: [
      { id: 'collect', label: '采集', keywords: ['采集', '截图', '间隔', '灵敏度', '时段', '保活', '胶囊', '降频'] },
      { id: 'analyze', label: '分析', keywords: ['分析', '帧级模型', '段级模型', '预算', '调用', 'token'] },
      { id: 'privacy', label: '隐私', keywords: ['隐私', '敏感', '原图', '保留', '清除记忆', '本地'] },
      { id: 'memory', label: '记忆', keywords: ['记忆', '确认提醒', '降级', '智能整理', '整理间隔'] },
      { id: 'diag', label: '诊断', keywords: ['诊断', '链路', '旧截图管线', '缩略图', '排查'] },
    ],
  },
  {
    id: 'data',
    label: '数据管理',
    desc: '本地存储、备份迁移与清理',
    icon: Database,
    keywords: ['备份', '导出', '导入', '恢复', '回收站', '清理', '存储', '占用', '重置', '清空'],
    tabs: [
      { id: 'storage', label: '存储概况', keywords: ['存储', '占用', '空间', '容量'] },
      { id: 'backup', label: '备份与迁移', keywords: ['备份', '导出', '导入', '迁移', '恢复', '快照', '云空间', '华为'] },
      { id: 'cleanup', label: '清理与危险区', keywords: ['回收站', '清理', '清空', '收录', '危险区', '重置', '删除'] },
    ],
  },
  {
    id: 'about',
    label: '关于',
    desc: '版本、致谢与开源信息',
    icon: Info,
    keywords: ['版本', '关于', '致谢', '开源', '许可'],
  },
]

/** 外链导航项：跳到 /history（不属于设置面板） */
export const EXTERNAL_NAV_ITEM = { id: 'history', label: 'AI 交互记录', icon: FileClock } as const

/** 左侧导航分组（同组条目之间不出现分组标题变化） */
export const SETTINGS_NAV_GROUPS: ReadonlyArray<{
  label: string
  items: ReadonlyArray<SettingsSectionId | typeof EXTERNAL_NAV_ITEM.id>
}> = [
  { label: '常规', items: ['prefs', 'shortcuts'] },
  { label: '智能能力', items: ['ai', 'weread', 'capture'] },
  { label: '数据与关于', items: ['data', 'history', 'about'] },
]

/** 某分组的默认子页签（无页签返回 undefined） */
export function defaultTabOf(sectionId: SettingsSectionId): string | undefined {
  return SETTINGS_SECTIONS.find((s) => s.id === sectionId)?.tabs?.[0]?.id
}

/** 按 id 取分组定义 */
export function sectionDefOf(sectionId: SettingsSectionId): SettingsSectionDef {
  const found = SETTINGS_SECTIONS.find((s) => s.id === sectionId)
  if (!found) throw new Error(`unknown settings section: ${sectionId}`)
  return found
}

/**
 * 解析锚点：'#capture' → { section: 'capture' }；'#capture-analyze' → { section: 'capture', tab: 'analyze' }。
 * 支持旧卡片锚点（capture-collect / capture-analyze …）—— 它们是 SettingCard 的 id，
 * 外部页面链接仍可能带着它们，解析成对应分组 + 页签后行为一致。
 */
export function parseSettingsHash(hash: string): { section: SettingsSectionId; tab?: string } | null {
  const raw = hash.replace(/^#/, '')
  if (!raw) return null
  const direct = SETTINGS_SECTIONS.find((s) => s.id === raw)
  if (direct) return { section: direct.id }
  // 最长前缀匹配：capture-analyze → capture + analyze
  let best: { section: SettingsSectionDef; tab: string } | null = null
  for (const s of SETTINGS_SECTIONS) {
    if (!raw.startsWith(`${s.id}-`)) continue
    const tabId = raw.slice(s.id.length + 1)
    if (!tabId) continue
    if (s.tabs ? s.tabs.some((t) => t.id === tabId) : false) {
      if (!best || s.id.length > best.section.id.length) best = { section: s, tab: tabId }
    }
  }
  return best ? { section: best.section.id, tab: best.tab } : null
}
