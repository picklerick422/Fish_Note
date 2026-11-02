import { useState } from 'react'
import { motion } from 'framer-motion'
import { Check } from 'lucide-react'
import { cn } from '@/lib/utils'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useLocalPrefs, type LocalPrefs } from './localPrefs'
import { SavedFlash, SettingCard, SettingRow, SgSelect, SgSwitch } from './controls'
import { triggerThemeRipple } from '@/components/ThemeRipple'

type ThemeMode = LocalPrefs['themeMode']
type ViewMode = LocalPrefs['editor']['defaultManualView']

/** 编辑器视图模式选项（手写/AI 便签默认视图共用） */
const VIEW_OPTIONS = [
  { value: 'split', label: '分栏' },
  { value: 'edit', label: '编辑' },
  { value: 'preview', label: '预览' },
] as const satisfies ReadonlyArray<{ value: ViewMode; label: string }>

/**
 * 96×64 微缩界面预览（CSS 绘制的迷你 UI：侧边条 + 卡片示意）。
 * 配色不再硬编码 hex：外层套 `.theme-light` / `.dark` 作用域，
 * 内部一律读 var(--bg-base) 等真实设计令牌 —— 改主题色时预览图自动跟随。
 */
function ThemePreview({ mode }: { mode: ThemeMode }) {
  const renderHalf = (scope: 'theme-light' | 'dark', clip?: string) => (
    <div
      className={cn('absolute inset-0 flex', scope)}
      style={{ background: 'var(--bg-base)', clipPath: clip }}
    >
      <div
        className="h-full w-[18px] border-r"
        style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}
      >
        <div className="mx-auto mt-1.5 h-2 w-2 rounded-[3px]" style={{ background: 'var(--brand-500)' }} />
        <div className="mx-auto mt-2 h-1.5 w-1.5 rounded-full" style={{ background: 'var(--ink-300)' }} />
        <div className="mx-auto mt-1 h-1.5 w-1.5 rounded-full" style={{ background: 'var(--ink-300)' }} />
      </div>
      <div className="flex-1 p-1.5">
        <div className="h-1.5 w-8 rounded-full" style={{ background: 'var(--ink-300)' }} />
        <div className="mt-1.5 flex gap-1">
          <div className="h-4 flex-1 rounded-[3px] border" style={{ background: 'var(--surface)', borderColor: 'var(--border)' }} />
          <div className="h-4 flex-1 rounded-[3px] border" style={{ background: 'var(--surface)', borderColor: 'var(--border)' }} />
        </div>
        <div className="mt-1 h-5 rounded-[3px] border" style={{ background: 'var(--surface)', borderColor: 'var(--border)' }}>
          <div className="ml-1 mt-1 h-1 w-10 rounded-full" style={{ background: 'var(--brand-500)', opacity: 0.6 }} />
          <div className="ml-1 mt-1 h-1 w-6 rounded-full" style={{ background: 'var(--ink-300)' }} />
        </div>
      </div>
    </div>
  )
  return (
    <div className="relative h-16 w-24 overflow-hidden rounded-sm border border-line-strong">
      {mode === 'system' ? (
        <>
          {renderHalf('theme-light', 'inset(0 50% 0 0)')}
          {renderHalf('dark', 'inset(0 0 0 50%)')}
        </>
      ) : (
        renderHalf(mode === 'dark' ? 'dark' : 'theme-light')
      )}
    </div>
  )
}

/** 组 1 · 偏好（settings.md）：外观 / 编辑器 / 通用 */
export default function PreferencesSection({ tab = 'appearance' }: { tab?: string }) {
  const userName = useSettingsStore((s) => s.userName)
  const setUserName = useSettingsStore((s) => s.setUserName)
  const [prefs, updatePrefs] = useLocalPrefs()
  const [savedTick, setSavedTick] = useState(0)
  const [nameDraft, setNameDraft] = useState(userName)
  const [prevName, setPrevName] = useState(userName)
  if (prevName !== userName) {
    // 外部（如清空数据）改动用户名时同步草稿（render 期派生状态）
    setPrevName(userName)
    setNameDraft(userName)
  }

  // 注：system 模式的监听统一收敛到 App.tsx（全局唯一），此处不再重复注册，
  // 避免两处 setTheme 相互覆盖导致的闪烁。

  const pickTheme = (mode: ThemeMode, e: React.MouseEvent) => {
    if (mode === prefs.themeMode) return // 已是当前模式：不重复触发涟漪
    updatePrefs((p) => ({ ...p, themeMode: mode }))
    if (mode !== 'system') {
      triggerThemeRipple(e.clientX, e.clientY, mode)
    } else {
      const mq = window.matchMedia('(prefers-color-scheme: dark)')
      triggerThemeRipple(e.clientX, e.clientY, mq.matches ? 'dark' : 'light')
    }
    setSavedTick((t) => t + 1)
  }

  // 选中态直接反映用户「意图」（themeMode），而不是解析后的实际主题：
  // 否则 themeMode=light 但涟漪过渡中 theme 仍为 dark 时会高亮错卡片
  const selectedTheme: ThemeMode = prefs.themeMode
  const saveName = () => {
    const next = nameDraft.trim()
    if (next && next !== userName) {
      setUserName(next)
      setSavedTick((t) => t + 1)
    } else {
      setNameDraft(userName)
    }
  }

  return (
    <div className="flex flex-col gap-5">
      {/* 子页签「外观」：包裹层 display:contents 不产生盒子，父级 flex 布局与改造前一致 */}
      <div data-sg-panel="appearance" style={{ display: tab === 'appearance' ? 'contents' : 'none' }}>
      {/* 卡片 A · 外观 */}
      <SettingCard
        title="外观"
        caption="选择界面深浅模式"
        className="scroll-mt-24"
      >
        <div className="flex items-start justify-between">
          <div className="flex gap-4">
            {(
              [
                { mode: 'light', label: '浅色' },
                { mode: 'dark', label: '深色' },
                { mode: 'system', label: '跟随系统' },
              ] as const
            ).map((item) => {
              const active = selectedTheme === item.mode
              return (
                <button
                  key={item.mode}
                  type="button"
                  onClick={(e) => pickTheme(item.mode, e)}
                  className="group flex flex-col items-center gap-2"
                >
                  <span
                    className={cn(
                      'relative rounded-sm p-[2px] transition-shadow duration-200',
                      active ? 'shadow-[0_0_0_2px_var(--brand-500)]' : 'group-hover:shadow-[0_0_0_2px_var(--border-strong)]',
                    )}
                  >
                    <ThemePreview mode={item.mode} />
                    {active && (
                      <motion.span
                        initial={{ scale: 0 }}
                        animate={{ scale: 1 }}
                        transition={{ type: 'spring', stiffness: 600, damping: 20 }}
                        className="absolute -right-1.5 -top-1.5 flex h-4 w-4 items-center justify-center rounded-full bg-brand-500 text-white"
                      >
                        <Check size={10} strokeWidth={3} />
                      </motion.span>
                    )}
                  </span>
                  <span className={cn('text-body', active ? 'font-medium text-ink-900' : 'text-ink-500')}>
                    {item.label}
                  </span>
                </button>
              )
            })}
          </div>
          <SavedFlash tick={savedTick} />
        </div>
        <div className="mt-4 border-t border-line pt-4">
          <SettingRow label="切换动画" hint="增强：真实液体水波，波纹折射作用于所有组件">
            <SgSelect
              aria-label="切换动画"
              value={prefs.themeAnim}
              options={[
                { value: 'standard', label: '标准' },
                { value: 'enhanced', label: '增强' },
              ]}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, themeAnim: v }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
        </div>
      </SettingCard>
      </div>

      {/* 子页签「编辑器」：同上，只切换可见性，卡片保持挂载 */}
      <div data-sg-panel="editor" style={{ display: tab === 'editor' ? 'contents' : 'none' }}>
      {/* 卡片 B · 编辑器 */}
      <SettingCard title="编辑器" caption="即改即存，作用于便签编辑体验">
        <div className="divide-y divide-line">
          <SettingRow label="自动保存" hint="编辑停笔后自动保存草稿">
            <SgSwitch
              aria-label="自动保存"
              checked={prefs.editor.autoSave}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, editor: { ...p.editor, autoSave: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
            <SgSelect
              aria-label="自动保存间隔"
              value={prefs.editor.autoSaveInterval}
              disabled={!prefs.editor.autoSave}
              options={[
                { value: '1s', label: '1s' },
                { value: '3s', label: '3s' },
                { value: '5s', label: '5s' },
              ]}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, editor: { ...p.editor, autoSaveInterval: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
          <SettingRow label="显示行号">
            <SgSwitch
              aria-label="显示行号"
              checked={prefs.editor.lineNumbers}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, editor: { ...p.editor, lineNumbers: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
          <SettingRow label="手写便签默认视图" hint="手动创建/打开便签时默认进入的视图">
            <SgSelect<ViewMode>
              aria-label="手写便签默认视图"
              value={prefs.editor.defaultManualView}
              options={VIEW_OPTIONS}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, editor: { ...p.editor, defaultManualView: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
          <SettingRow label="AI 便签默认视图" hint="AI 生成的便签默认进入的视图">
            <SgSelect<ViewMode>
              aria-label="AI 便签默认视图"
              value={prefs.editor.defaultAiView}
              options={VIEW_OPTIONS}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, editor: { ...p.editor, defaultAiView: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
          <SettingRow label="AI 自动补全" hint="停笔 0.8s 后给出续写建议，Tab 接受">
            <SgSwitch
              aria-label="AI 自动补全"
              variant="ai"
              checked={prefs.editor.aiAutocomplete}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, editor: { ...p.editor, aiAutocomplete: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
          <SettingRow label="新便签默认类型">
            <SgSelect
              aria-label="新便签默认类型"
              value={prefs.editor.defaultNoteKind}
              options={[
                { value: 'memo', label: '随手记' },
                { value: 'daily', label: '日报' },
              ]}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, editor: { ...p.editor, defaultNoteKind: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
        </div>
      </SettingCard>
      </div>

      {/* 子页签「通用」 */}
      <div data-sg-panel="general" style={{ display: tab === 'general' ? 'contents' : 'none' }}>
      {/* 卡片 C · 通用 */}
      <SettingCard title="通用">
        <div className="divide-y divide-line">
          <SettingRow label="用户名" hint="显示在问候语与头像上">
            <input
              value={nameDraft}
              onChange={(e) => setNameDraft(e.target.value)}
              onBlur={saveName}
              onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
              maxLength={12}
              className="h-[38px] w-40 rounded-sm border border-line-strong bg-surface px-3 text-body text-ink-700 outline-none transition-colors focus:border-brand-500 focus:ring-[3px] focus:ring-brand-100"
            />
          </SettingRow>
          <SettingRow label="启动时打开">
            <SgSelect
              aria-label="启动时打开"
              value={prefs.general.startPage}
              options={[
                { value: 'home', label: '工作台' },
                { value: 'last', label: '上次的页面' },
                { value: 'new-note', label: '新建便签' },
              ]}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, general: { ...p.general, startPage: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
          <SettingRow label="每周起始日" hint="影响热力图与周报范围">
            <SgSelect
              aria-label="每周起始日"
              value={prefs.general.weekStart}
              options={[
                { value: 'monday', label: '周一' },
                { value: 'sunday', label: '周日' },
              ]}
              onChange={(v) => {
                updatePrefs((p) => ({ ...p, general: { ...p.general, weekStart: v } }))
                setSavedTick((t) => t + 1)
              }}
            />
          </SettingRow>
        </div>
      </SettingCard>
      </div>
    </div>
  )
}
