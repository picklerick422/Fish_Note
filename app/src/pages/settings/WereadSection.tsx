import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { BookOpen, Check, ExternalLink, Eye, EyeOff, Info, Loader2, RefreshCw, X } from 'lucide-react'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { openExternalLink } from '@/lib/external'
import { wereadGatewayCall } from '@/lib/weread'
import { BUNDLED_SKILL_VERSION } from '@/lib/wereadSkill'
import { requestSkillUpgrade, retryPendingRequest } from '@/lib/wereadSkillUpdater'
import { useSettingsStore } from '@/store/useSettingsStore'
import { useWereadSkillStore } from '@/store/useWereadSkillStore'
import { Switch } from '@/components/ui/switch'
import { DiagPanel, GhostButton, PrimaryButton, SecondaryButton, SettingCard } from './controls'

/** 微信读书官方 Skill 获取页（网页版登录后复制 wrk- Key） */
const WEREAD_SKILLS_URL = 'https://weread.qq.com/r/weread-skills'

/** 设置页诊断小字 */
const DIAG = 'text-xs leading-[16px] text-ink-400'

type TestState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; bookCount: number | null }
  | { status: 'fail'; message: string }

/** Skill 更新的即时反馈（成功/无需更新/失败） */
type UpdateFeedback = { tone: 'success' | 'info' | 'error'; message: string } | null

/** 时间戳 → `YYYY-MM-DD HH:mm`（设置页本地展示用，避免引入额外日期依赖） */
function formatTs(ts: number | null): string {
  if (!ts || !Number.isFinite(ts)) return '—'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const inputCls =
  'h-[38px] w-full rounded-sm border border-line-strong bg-surface px-3 text-body text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-500 focus:ring-[3px] focus:ring-ai-100'

/** 从 /shelf/sync 响应宽容探测书架书籍数（官方结构以真机实测为准，拿不到就只显示连接成功） */
function countShelfBooks(json: Record<string, unknown>): number | null {
  const books = json['books']
  return Array.isArray(books) ? books.length : null
}

/** 组 3 · 微信读书：官方 Skill API Key 配置 + 测试连接（读书模块同步数据源） */
export default function WereadSection() {
  const savedKey = useSettingsStore((s) => s.wereadKey)
  const setWereadKey = useSettingsStore((s) => s.setWereadKey)

  const [draft, setDraft] = useState(savedKey)
  const [test, setTest] = useState<TestState>({ status: 'idle' })
  const [showKey, setShowKey] = useState(false)
  const [feedback, setFeedback] = useState<UpdateFeedback>(null)

  // Skill 更新状态（契约 §9：版本 / 更新按钮 / 自动更新开关 / 升级提示）
  const currentSkill = useWereadSkillStore((s) => s.current)
  const upgrading = useWereadSkillStore((s) => s.upgrading)
  const stage = useWereadSkillStore((s) => s.stage)
  const progress = useWereadSkillStore((s) => s.progress)
  const stageMessage = useWereadSkillStore((s) => s.stageMessage)
  const lastCheckAt = useWereadSkillStore((s) => s.lastCheckAt)
  const lastUpgradeAt = useWereadSkillStore((s) => s.lastUpgradeAt)
  const lastError = useWereadSkillStore((s) => s.lastError)
  const upgradeInfo = useWereadSkillStore((s) => s.upgradeInfo)
  const autoUpdate = useSettingsStore((s) => s.wereadAutoUpdate)
  const setWereadAutoUpdate = useSettingsStore((s) => s.setWereadAutoUpdate)

  const installedVersion = currentSkill?.version ?? BUNDLED_SKILL_VERSION

  const dirty = draft.trim() !== savedKey

  // 草稿改动后旧的测试结果失效
  useEffect(() => setTest({ status: 'idle' }), [draft])

  const runTest = async () => {
    const key = draft.trim()
    if (!key) {
      setTest({ status: 'fail', message: '请先填写微信读书 API Key' })
      return
    }
    setTest({ status: 'loading' })
    try {
      // 草稿直测（与 AI 供应商测试连接一致）：不要求先保存，用输入框当前值请求
      const json = await wereadGatewayCall('/shelf/sync', {}, key)
      setTest({ status: 'ok', bookCount: countShelfBooks(json) })
    } catch (err) {
      const message = err instanceof Error ? err.message : '未知错误'
      setTest({ status: 'fail', message })
    }
  }

  const save = () => {
    setWereadKey(draft.trim())
    notify.success('微信读书 Key 已保存 ✦')
  }

  /** 手动更新 Skill：下载 → 校验 → 原子安装 → 重放待重试请求；失败给出中文原因与重试入口 */
  const runUpdate = async (force = false) => {
    setFeedback(null)
    const result = await requestSkillUpgrade({ trigger: 'manual', force }).catch((err: unknown) => {
      // requestSkillUpgrade 正常不会 reject（超时也转成失败结果），这里兜底防止 UI 抛未捕获异常
      const message = err instanceof Error ? err.message : '更新失败'
      setFeedback({ tone: 'error', message: `更新失败：${message}` })
      notify.error(`微信读书 Skill 更新失败：${message}`)
      return null
    })
    if (!result) return
    if (result.ok) {
      const replayed = await retryPendingRequest()
      const message = `已更新到 v${result.toVersion}${replayed ? '，正在重新执行上次的同步…' : ''}`
      setFeedback({ tone: 'success', message })
      notify.success(message)
    } else if (result.upToDate) {
      setFeedback({ tone: 'info', message: result.message })
      notify.info(result.message)
    } else {
      // 统一话术：失败不会改动本地包，明确告知仍在使用哪个版本
      const reason = result.message.includes('已继续使用本地')
        ? result.message
        : `${result.message}，已继续使用本地 v${installedVersion}`
      setFeedback({ tone: 'error', message: `更新失败：${reason}` })
      notify.error(`微信读书 Skill 更新失败：${reason}`)
    }
  }

  /** 更新按钮文案按当前阶段变化（下载时带百分比） */
  const updateLabel = (() => {
    if (!upgrading) return '检查并更新'
    if (stage === 'downloading') return progress !== null && progress >= 0 ? `下载中 ${progress}%` : '下载中…'
    if (stage === 'checking') return '检测中…'
    if (stage === 'validating') return '校验中…'
    if (stage === 'installing') return '安装中…'
    return '更新中…'
  })()

  return (
    <div className="flex flex-col gap-5">
      <SettingCard
        title={
          <span className="flex items-center gap-2">
            微信读书
            {dirty && <span className="h-1.5 w-1.5 rounded-full bg-amber" title="有未保存的修改" />}
          </span>
        }
        caption="官方 Skill API：同步书架、划线、想法、阅读进度到读书模块（仅鸿蒙应用内可用）"
      >
        <div className="flex flex-col gap-4">
          <label className="block">
            <span className="mb-1.5 block text-body font-medium text-ink-700">微信读书 API Key</span>
            <span className="relative block">
              <input
                type={showKey ? 'text' : 'password'}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                placeholder="wrk-..."
                spellCheck={false}
                autoComplete="off"
                className={cn(inputCls, 'pr-10 font-mono')}
              />
              <button
                type="button"
                aria-label={showKey ? '隐藏 API Key' : '显示 API Key'}
                onClick={() => setShowKey((v) => !v)}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-1.5 text-ink-400 transition-colors hover:bg-subtle hover:text-ink-700"
              >
                {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
            </span>
            <span className="mt-1.5 flex items-center gap-1.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">
              仅存储在本机 localStorage，不会上传任何服务器；Key 长期有效，无需重复登录
            </span>
          </label>

          <GhostButton onClick={() => openExternalLink(WEREAD_SKILLS_URL)} className="self-start text-ai-600 hover:bg-ai-50">
            <ExternalLink size={14} />
            前往微信读书获取 Key（网页版登录后复制）
          </GhostButton>

          {/* 测试结果条 */}
          <AnimatePresence>
            {(test.status === 'ok' || test.status === 'fail') && (
              <motion.div
                initial={{ opacity: 0, y: -6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0 }}
                transition={{ duration: 0.24 }}
                className={cn(
                  'flex items-center gap-2 rounded-sm px-3.5 py-2.5 text-body font-medium',
                  test.status === 'ok' ? 'bg-brand-50 text-brand-700' : 'bg-red-soft text-red',
                )}
              >
                {test.status === 'ok' ? <Check size={15} /> : <X size={15} />}
                {test.status === 'ok'
                  ? test.bookCount !== null
                    ? `连接成功 · 书架共 ${test.bookCount} 本书，可前往读书页同步`
                    : '连接成功'
                  : `连接失败：${test.message}`}
              </motion.div>
            )}
          </AnimatePresence>

          {/* 底部操作行 */}
          <div className="flex items-center gap-2 border-t border-line pt-4">
            {savedKey ? (
              <span className="flex items-center gap-1.5 text-sm text-ink-400">
                <BookOpen size={14} />
                已配置
              </span>
            ) : (
              <span className="text-sm text-ink-400">未配置</span>
            )}
            <span className="flex-1" />
            {dirty && <span className="mr-1 flex items-center gap-1.5 text-sm text-amber">● 未保存</span>}
            <SecondaryButton onClick={runTest} disabled={test.status === 'loading'}>
              {test.status === 'loading' && <Loader2 size={14} className="animate-spin" />}
              测试连接
            </SecondaryButton>
            <PrimaryButton onClick={save} disabled={!dirty}>
              保存
            </PrimaryButton>
          </div>

          {/* Skill 版本与更新（契约 §9：与 API Key 配置共用同一张卡片） */}
          <div className="flex flex-col gap-3 border-t border-line pt-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-body font-medium text-ink-700">Skill 版本</span>
                  <span className="rounded-sm bg-subtle px-1.5 py-0.5 font-mono text-xs text-ink-500">
                    v{installedVersion}
                    {currentSkill ? `（已更新 · ${formatTs(Date.parse(currentSkill.installedAt))}）` : '（内置）'}
                  </span>
                </div>
                {/* 副文案一行：最近检查时间 / 上次失败原因（完整现场事实在下方折叠区） */}
                <div
                  className={cn(
                    'mt-0.5 truncate text-sm leading-[18px]',
                    lastError ? 'text-amber' : 'text-ink-400',
                  )}
                  title={lastError ?? undefined}
                >
                  {lastError
                    ? `上次更新失败：${lastError}`
                    : `最近检查：${formatTs(lastCheckAt)} · 同步请求会携带此版本`}
                </div>
              </div>
              {/* force=false：主按钮走正常「有新版本才装」，版本不升反降会被校验层拒绝；
                  强制重装（force=true）不在此暴露，避免 CDN 临时回退旧版时把本地降级 */}
              <PrimaryButton onClick={() => void runUpdate()} disabled={upgrading}>
                {upgrading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                {updateLabel}
              </PrimaryButton>
            </div>

            {upgrading && stageMessage && <div className={cn(DIAG, 'truncate')}>{stageMessage}</div>}

            {/* 更新结果条（成功 / 无需更新 / 失败可重试） */}
            <AnimatePresence>
              {feedback && (
                <motion.div
                  initial={{ opacity: 0, y: -6 }}
                  animate={{ opacity: 1, y: 0 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.24 }}
                  className={cn(
                    'flex items-center gap-2 rounded-sm px-3.5 py-2.5 text-body font-medium',
                    feedback.tone === 'success' && 'bg-brand-50 text-brand-700',
                    feedback.tone === 'info' && 'bg-subtle text-ink-700',
                    feedback.tone === 'error' && 'bg-red-soft text-red',
                  )}
                >
                  {feedback.tone === 'success' ? (
                    <Check size={15} />
                  ) : feedback.tone === 'info' ? (
                    <Info size={15} />
                  ) : (
                    <X size={15} />
                  )}
                  <span className="min-w-0 flex-1 truncate" title={feedback.message}>
                    {feedback.message}
                  </span>
                  {feedback.tone === 'error' && (
                    <button
                      type="button"
                      onClick={() => void runUpdate()}
                      disabled={upgrading}
                      className="shrink-0 rounded-sm px-1.5 py-0.5 text-sm font-medium underline decoration-dotted underline-offset-2 hover:bg-red-soft disabled:opacity-50"
                    >
                      重试
                    </button>
                  )}
                </motion.div>
              )}
            </AnimatePresence>

            {/* 自动更新开关 */}
            <div className="flex items-center justify-between gap-3 rounded-md border border-line bg-subtle px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-body font-medium text-ink-900">自动更新</div>
                <div className="text-sm leading-[18px] text-ink-400">
                  同步前每 12 小时检查一次官方包；失败静默沿用本地版本，不打断同步
                </div>
              </div>
              <Switch
                checked={autoUpdate}
                onCheckedChange={(v) => {
                  setWereadAutoUpdate(v)
                  notify.info(v ? '已开启微信读书 Skill 自动更新' : '已关闭微信读书 Skill 自动更新')
                }}
                aria-label="开启微信读书 Skill 自动更新"
              />
            </div>

            {/* 排查信息按 AGENTS.md 约定收进折叠区 */}
            <DiagPanel label="Skill 更新诊断">
              <div className={DIAG}>
                当前生效：v{installedVersion} · 来源：{currentSkill?.sourceUrl ?? '内置（随应用打包）'}
              </div>
              <div className={DIAG}>
                最近检查：{formatTs(lastCheckAt)}
                {lastUpgradeAt ? ` · 最近更新：${formatTs(lastUpgradeAt)}` : ''}
              </div>
              {lastError && <div className="text-xs leading-[16px] text-red">上次失败：{lastError}</div>}
              {upgradeInfo?.message && <div className={DIAG}>网关提示：{upgradeInfo.message}</div>}
              {currentSkill && currentSkill.files.length > 0 && (
                <div className={DIAG}>
                  文件：{currentSkill.files.length} 个 ·{' '}
                  {(currentSkill.files.reduce((n, f) => n + (f.size ?? 0), 0) / 1024).toFixed(1)} KB
                </div>
              )}
            </DiagPanel>
          </div>
        </div>
      </SettingCard>

      {/* 卡片下方：网关升级提示一行（存在 upgrade_info 时才出现） */}
      {upgradeInfo?.message && (
        <p className="text-sm leading-[18px] text-amber">网关提示：{upgradeInfo.message}</p>
      )}
    </div>
  )
}
