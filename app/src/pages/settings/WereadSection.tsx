import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { BookOpen, Check, ExternalLink, Eye, EyeOff, Loader2, X } from 'lucide-react'
import { notify } from '@/lib/toast'
import { cn } from '@/lib/utils'
import { openExternalLink } from '@/lib/external'
import { wereadGatewayCall } from '@/lib/weread'
import { useSettingsStore } from '@/store/useSettingsStore'
import { GhostButton, PrimaryButton, SecondaryButton, SettingCard } from './controls'

/** 微信读书官方 Skill 获取页（网页版登录后复制 wrk- Key） */
const WEREAD_SKILLS_URL = 'https://weread.qq.com/r/weread-skills'

type TestState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; bookCount: number | null }
  | { status: 'fail'; message: string }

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
        </div>
      </SettingCard>
    </div>
  )
}
