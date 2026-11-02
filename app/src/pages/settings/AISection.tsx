import { useEffect, useMemo, useState } from 'react'
import { Link } from 'react-router'
import { AnimatePresence, motion } from 'framer-motion'
import { AlertTriangle, ArrowRight, Check, ChevronDown, Eye, EyeOff, Loader2, RefreshCw, Sparkles, X } from 'lucide-react'
import { Slider } from '@/components/ui/slider'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { notify } from '@/lib/toast'
import { formatModelOutput, logAICall, logAIFailure } from '@/lib/aiLog'
import { cn } from '@/lib/utils'
import { mockEngine } from '@/ai/mockEngine'
import { buildAIHeaders, isOpenCodeGateway } from '@/ai/opencodeSession'
import { DEFAULT_AI_SETTINGS, useSettingsStore } from '@/store/useSettingsStore'
import type { AISettings } from '@/types'
import { useLocalPrefs } from './localPrefs'
import { GhostButton, PrimaryButton, SecondaryButton, SettingCard } from './controls'

interface Draft {
  provider: AISettings['provider']
  baseURL: string
  apiKey: string
  model: string
  temperature: number
  maxTokens: number
  tokenPrice: number
}

type TestState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; latency: number; model: string; visionWarning?: string }
  | { status: 'fail'; message: string }

const inputCls =
  'h-[38px] w-full rounded-sm border border-line-strong bg-surface px-3 text-body text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-500 focus:ring-[3px] focus:ring-ai-100'

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-body font-medium text-ink-700">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-sm leading-[18px] tracking-[0.02em] text-ink-400">{hint}</span>}
    </label>
  )
}

/** 视觉探针图：64×64 JPEG（运行时生成，避免硬编码大段 base64；尺寸足够小以免被"图太小"误判） */
function makeVisionProbeImage(): string {
  const canvas = document.createElement('canvas')
  canvas.width = 64
  canvas.height = 64
  const ctx = canvas.getContext('2d')
  if (ctx) {
    ctx.fillStyle = '#4A6FA5'
    ctx.fillRect(0, 0, 64, 64)
    ctx.fillStyle = '#FFFFFF'
    ctx.font = '20px sans-serif'
    ctx.fillText('F', 26, 42)
  }
  return canvas.toDataURL('image/jpeg', 0.8)
}

/**
 * 视觉探针：纯文本 ping 通过不代表支持图像输入。
 * 自动记录完全依赖多模态，若不单独探测，用户会看到"连接成功"却在运行时满屏「Vision 暂不可用」。
 * 返回警告文案（探针失败）或 undefined（支持）。
 * 直连 fetch 不经 AIProvider，故在此手动写「AI 交互记录」；abort（15s 超时）不记录。
 */
async function probeVisionSupport(draft: Draft, signal: AbortSignal): Promise<string | undefined> {
  const startedAt = performance.now()
  // 记录用 model 与请求体保持一致；AISection 的 draft 是待保存配置，不能用 store 当前值
  const model = draft.model.trim() || DEFAULT_AI_SETTINGS.model
  const input = `视觉能力探针（模型 ${model}）`
  const metadata = { kind: 'vision-probe', provider: draft.provider, model }
  try {
    const res = await fetch(`${draft.baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: buildAIHeaders(draft.baseURL, draft.apiKey.trim()),
      body: JSON.stringify({
        model,
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'ping' },
            { type: 'image_url', image_url: { url: makeVisionProbeImage() } },
          ],
        }],
        max_tokens: 1,
        stream: false,
      }),
      signal,
    })
    if (res.ok) {
      logAICall({
        category: 'ai_test',
        input,
        output: `HTTP ${res.status} ${res.statusText || 'OK'} · 视觉探针通过：模型可接收图像输入`,
        metadata,
        durationMs: performance.now() - startedAt,
      })
      return undefined
    }
    const body = await res.text().catch(() => '')
    const warning = /does not support image|not support.{0,20}image|不支持.{0,6}图(片|像)|multimodal/i.test(body)
      ? `该模型不支持图像输入，「自动记录」的视觉分析会全部失败，请改用支持视觉的模型。`
      : `视觉探针失败（${res.status}）：${body.slice(0, 80)}`
    logAICall({
      category: 'ai_test',
      input,
      output: `HTTP ${res.status}\n\n${body ? formatModelOutput(body) : '（空响应）'}\n\n探针结论：${warning}`,
      metadata: { ...metadata, warning },
      durationMs: performance.now() - startedAt,
    })
    return warning
  } catch (e) {
    if (signal.aborted) return undefined
    logAIFailure('ai_test', input, e, metadata, performance.now() - startedAt)
    return `视觉探针未完成：${e instanceof Error ? e.message : String(e)}`
  }
}

/** 测试连接：mock 走本地引擎 ping；openai 直连 chat/completions（+ 视觉能力探针）；两处直连 fetch 均写入 AI 交互记录 */
async function testConnection(draft: Draft, signal: AbortSignal): Promise<{ latency: number; model: string; visionWarning?: string }> {
  const start = performance.now()
  if (draft.provider === 'mock') {
    const input = 'AI 连接测试（内置演示引擎）'
    const metadata = { kind: 'connection-test', provider: draft.provider, model: '内置演示引擎' }
    try {
      const reply = await mockEngine.chat([{ role: 'user', content: 'ping' }], { signal })
      const latency = Math.round(performance.now() - start)
      logAICall({ category: 'ai_test', input, output: formatModelOutput(reply), metadata, durationMs: latency })
      return { latency, model: '内置演示引擎' }
    } catch (err) {
      logAIFailure('ai_test', input, err, metadata, performance.now() - start)
      throw err
    }
  }
  const model = draft.model.trim() || DEFAULT_AI_SETTINGS.model
  const input = `AI 连接测试（模型 ${model}）`
  const metadata = { kind: 'connection-test', provider: draft.provider, model }
  try {
    if (!draft.apiKey.trim()) throw new Error('请先填写 API Key')
    const res = await fetch(`${draft.baseURL.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: buildAIHeaders(draft.baseURL, draft.apiKey.trim()),
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 1,
        stream: false,
      }),
      signal,
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      let hint = res.statusText
      if (res.status === 401) hint = '401 Unauthorized，请检查 API Key'
      else if (res.status === 404) hint = '404 接口不存在，请检查 Base URL'
      throw new Error(`${res.status} ${hint}${text ? `：${text.slice(0, 80)}` : ''}`)
    }
    const raw = await res.text().catch(() => '')
    // 文本连通后才探测视觉能力：失败不视为连接失败，只作附加警告
    const visionWarning = await probeVisionSupport({ ...draft, model }, signal)
    // latency 与原来一致：包含视觉探针耗时，在探针之后取
    const latency = Math.round(performance.now() - start)
    logAICall({
      category: 'ai_test',
      input,
      output: [
        raw ? formatModelOutput(raw) : `HTTP ${res.status} 连接成功`,
        `视觉探针：${visionWarning ?? '通过（模型支持图像输入）'}`,
      ].join('\n\n'),
      metadata,
      durationMs: latency,
    })
    return { latency, model, visionWarning }
  } catch (err) {
    logAIFailure('ai_test', input, err, metadata, performance.now() - start)
    throw err
  }
}

/**
 * 校验 Base URL 安全性：API Key 会作为 Bearer token 发往该地址，必须防止明文泄漏。
 * 允许 https；http 仅限本机回环地址（Ollama 等本地服务）；远程 http 会明文传输密钥，拒绝。
 */
function validateBaseUrl(url: string): { ok: boolean; message?: string } {
  const trimmed = url.trim()
  if (!trimmed) return { ok: false, message: '请填写 Base URL' }
  try {
    const u = new URL(trimmed)
    if (u.protocol === 'https:') return { ok: true }
    if (u.protocol === 'http:') {
      const host = u.hostname
      if (host === 'localhost' || host === '127.0.0.1' || host === '0.0.0.0' || host === '[::1]') {
        return { ok: true }
      }
      return {
        ok: false,
        message: 'HTTP 仅限本机地址（如 Ollama）；远程服务请使用 HTTPS，否则 API Key 会明文传输',
      }
    }
    return { ok: false, message: 'Base URL 必须以 https:// 开头' }
  } catch {
    return { ok: false, message: 'Base URL 格式不正确' }
  }
}

/** 组 2 · AI 供应商（settings.md 核心）：引擎选择 + API 配置 + 测试连接 + 用量说明 */
export default function AISection() {
  const ai = useSettingsStore((s) => s.ai)
  const updateAI = useSettingsStore((s) => s.updateAI)
  const [prefs, updatePrefs] = useLocalPrefs()

  const [draft, setDraft] = useState<Draft>(() => ({
    provider: ai.provider,
    baseURL: ai.baseURL,
    apiKey: ai.apiKey,
    model: ai.model,
    temperature: ai.temperature,
    maxTokens: prefs.ai.maxTokens,
    tokenPrice: prefs.ai.tokenPrice,
  }))
  const [test, setTest] = useState<TestState>({ status: 'idle' })
  const [showKey, setShowKey] = useState(false)
  const [advancedOpen, setAdvancedOpen] = useState(false)
  const [models, setModels] = useState<string[] | null>(null)
  const [modelsLoading, setModelsLoading] = useState(false)

  const dirty = useMemo(
    () =>
      draft.provider !== ai.provider ||
      draft.baseURL !== ai.baseURL ||
      draft.apiKey !== ai.apiKey ||
      draft.model !== ai.model ||
      draft.temperature !== ai.temperature ||
      draft.maxTokens !== prefs.ai.maxTokens ||
      draft.tokenPrice !== prefs.ai.tokenPrice,
    [draft, ai, prefs],
  )

  // Base URL 安全校验（openai 时才校验；用于内联告警与保存/测试/拉模型前拦截）
  const baseUrlCheck = draft.provider === 'openai' ? validateBaseUrl(draft.baseURL) : { ok: true as const }

  // 草稿改动后旧的测试结果失效
  useEffect(() => setTest({ status: 'idle' }), [draft])

  const patch = (p: Partial<Draft>) => setDraft((d) => ({ ...d, ...p }))

  const runTest = async () => {
    if (!baseUrlCheck.ok) {
      setTest({ status: 'fail', message: baseUrlCheck.message ?? 'Base URL 不正确' })
      return
    }
    setTest({ status: 'loading' })
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 15000)
    try {
      const { latency, model, visionWarning } = await testConnection(draft, ctrl.signal)
      setTest({ status: 'ok', latency, model, visionWarning })
    } catch (err) {
      const message =
        err instanceof DOMException && err.name === 'AbortError'
          ? '连接超时（15s），请检查 Base URL 与网络'
          : err instanceof TypeError
            ? '无法连接到服务，请检查 Base URL 与网络'
            : err instanceof Error
              ? err.message
              : '未知错误'
      setTest({ status: 'fail', message })
    } finally {
      clearTimeout(timer)
    }
  }

  const fetchModels = async () => {
    if (!draft.apiKey.trim()) {
      notify.error('请先填写 API Key')
      return
    }
    if (!baseUrlCheck.ok) {
      notify.error(baseUrlCheck.message ?? 'Base URL 不正确')
      return
    }
    setModelsLoading(true)
    try {
      const res = await fetch(`${draft.baseURL.replace(/\/+$/, '')}/models`, {
        headers: buildAIHeaders(draft.baseURL, draft.apiKey.trim()),
      })
      if (!res.ok) throw new Error(`${res.status}`)
      const json = (await res.json()) as { data?: Array<{ id: string }> }
      const list = (json.data ?? []).map((m) => m.id).filter(Boolean).sort()
      if (list.length === 0) throw new Error('empty')
      setModels(list)
      if (!list.includes(draft.model)) patch({ model: list[0] })
      notify.success(`已获取 ${list.length} 个可用模型`)
    } catch {
      notify.error('获取模型列表失败，请检查 Base URL 与 API Key')
    } finally {
      setModelsLoading(false)
    }
  }

  const save = () => {
    if (!baseUrlCheck.ok) {
      notify.error(baseUrlCheck.message ?? 'Base URL 不正确')
      return
    }
    updateAI({
      provider: draft.provider,
      baseURL: draft.baseURL.trim() || DEFAULT_AI_SETTINGS.baseURL,
      apiKey: draft.apiKey.trim(),
      model: draft.model.trim() || DEFAULT_AI_SETTINGS.model,
      temperature: draft.temperature,
      mockEnabled: true,
    })
    updatePrefs((p) => ({ ...p, ai: { maxTokens: draft.maxTokens, tokenPrice: draft.tokenPrice } }))
    notify.ai('AI 供应商已更新 ✦')
  }

  const resetDefaults = () => {
    setDraft({
      provider: 'mock',
      baseURL: DEFAULT_AI_SETTINGS.baseURL,
      apiKey: '',
      model: DEFAULT_AI_SETTINGS.model,
      temperature: DEFAULT_AI_SETTINGS.temperature,
      maxTokens: 2048,
      tokenPrice: 0.002,
    })
    setModels(null)
  }

  const engines = [
    {
      key: 'mock' as const,
      title: '内置演示引擎',
      desc: '无需联网与密钥，本地模拟全部 AI 能力，供体验与开发调试',
    },
    {
      key: 'openai' as const,
      title: 'OpenAI 兼容 API',
      desc: '接入真实大模型（OpenAI / DeepSeek / Moonshot / Ollama 等任意兼容服务）',
    },
  ]

  return (
    <div className="flex flex-col gap-5">
      {/* 卡片 A · 引擎选择 */}
      <SettingCard
        title={
          <span className="flex items-center gap-2">
            引擎选择
            {dirty && <span className="h-1.5 w-1.5 rounded-full bg-amber" title="有未保存的修改" />}
          </span>
        }
        caption="AI 能力可插拔：演示引擎离线可用，兼容 API 接入真实大模型"
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {engines.map((e) => {
            const selected = draft.provider === e.key
            const enabled = ai.provider === e.key
            return (
              <button
                key={e.key}
                type="button"
                onClick={() => patch({ provider: e.key })}
                className={cn(
                  'relative rounded-md border-2 p-4 text-left transition-all duration-200',
                  selected ? 'border-ai-500 bg-ai-50 shadow-ai' : 'border-line bg-surface hover:border-line-strong',
                )}
              >
                <div className="flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-md font-semibold text-ink-900">
                    <Sparkles size={15} className={selected ? 'text-ai-500' : 'text-ink-300'} />
                    {e.title}
                  </span>
                  {selected && (
                    <motion.span
                      initial={{ scale: 0 }}
                      animate={{ scale: 1 }}
                      transition={{ type: 'spring', stiffness: 600, damping: 20 }}
                      className="flex h-[18px] w-[18px] items-center justify-center rounded-full bg-ai-500 text-white"
                    >
                      <Check size={10} strokeWidth={3} />
                    </motion.span>
                  )}
                </div>
                <p className="mt-1.5 text-sm leading-[18px] tracking-[0.02em] text-ink-400">{e.desc}</p>
                {enabled && (
                  <span className="mt-2 inline-flex items-center gap-1 text-sm font-medium text-brand-600">
                    <span className="h-1.5 w-1.5 rounded-full bg-brand-500" />
                    已启用
                  </span>
                )}
              </button>
            )
          })}
        </div>

        {/* 卡片 B · API 配置（openai 选中时展开） */}
        <AnimatePresence initial={false}>
          {draft.provider === 'openai' && (
            <motion.div
              initial={{ height: 0, opacity: 0 }}
              animate={{ height: 'auto', opacity: 1 }}
              exit={{ height: 0, opacity: 0 }}
              transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
              className="overflow-hidden"
            >
              <div className="mt-4 flex flex-col gap-4 border-t border-line pt-5">
                <Field
                  label="Base URL"
                  hint={
                    isOpenCodeGateway(draft.baseURL)
                      ? '已识别为 OpenCode 网关，请求会自动附带稳定的 x-opencode-session 会话头'
                      : '需使用 HTTPS；HTTP 仅限本机（如 Ollama），以免 API Key 明文传输'
                  }
                >
                  <input
                    value={draft.baseURL}
                    onChange={(e) => patch({ baseURL: e.target.value })}
                    placeholder="https://api.openai.com/v1"
                    spellCheck={false}
                    className={cn(inputCls, 'font-mono')}
                  />
                  {!baseUrlCheck.ok && (
                    <span className="mt-1.5 flex items-center gap-1 text-sm font-medium text-red">
                      <X size={13} />
                      {baseUrlCheck.message}
                    </span>
                  )}
                </Field>

                <Field label="API Key" hint="仅存储在本机 localStorage，不会上传任何服务器">
                  <span className="relative block">
                    <input
                      type={showKey ? 'text' : 'password'}
                      value={draft.apiKey}
                      onChange={(e) => patch({ apiKey: e.target.value })}
                      placeholder="sk-..."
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
                </Field>

                <Field label="模型">
                  <span className="flex items-center gap-2">
                    {models ? (
                      <motion.span
                        initial={{ opacity: 0, y: -4 }}
                        animate={{ opacity: 1, y: 0 }}
                        transition={{ duration: 0.2 }}
                        className="relative flex-1"
                      >
                        <Select value={draft.model} onValueChange={(v) => patch({ model: v })}>
                          <SelectTrigger className="h-[38px] w-full rounded-sm border-line-strong bg-surface text-body text-ink-700 font-mono">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent className="z-50 max-h-[280px] min-w-[200px] rounded-md bg-surface text-body shadow-pop">
                            {models.map((m) => (
                              <SelectItem key={m} value={m} className="font-mono cursor-pointer">
                                {m}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                      </motion.span>
                    ) : (
                      <input
                        value={draft.model}
                        onChange={(e) => patch({ model: e.target.value })}
                        placeholder="gpt-4o-mini"
                        spellCheck={false}
                        className={cn(inputCls, 'flex-1 font-mono')}
                      />
                    )}
                    <GhostButton onClick={fetchModels} disabled={modelsLoading} className="shrink-0 text-ai-600 hover:bg-ai-50">
                      {modelsLoading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                      获取模型列表
                    </GhostButton>
                  </span>
                </Field>

                {/* 高级（折叠面板） */}
                <div className="rounded-md border border-line">
                  <button
                    type="button"
                    onClick={() => setAdvancedOpen((v) => !v)}
                    className="flex w-full items-center justify-between px-4 py-3 text-body font-medium text-ink-700 transition-colors hover:bg-subtle"
                  >
                    高级参数
                    <motion.span animate={{ rotate: advancedOpen ? 180 : 0 }} transition={{ duration: 0.2 }}>
                      <ChevronDown size={15} className="text-ink-400" />
                    </motion.span>
                  </button>
                  <AnimatePresence initial={false}>
                    {advancedOpen && (
                      <motion.div
                        initial={{ height: 0, opacity: 0 }}
                        animate={{ height: 'auto', opacity: 1 }}
                        exit={{ height: 0, opacity: 0 }}
                        transition={{ duration: 0.24, ease: [0.16, 1, 0.3, 1] }}
                        className="overflow-hidden"
                      >
                        <div className="flex flex-col gap-5 border-t border-line px-4 py-5">
                          <div>
                            <div className="mb-2 flex items-center justify-between text-body">
                              <span className="font-medium text-ink-700">温度</span>
                              <span className="tnum font-mono text-ink-900">{draft.temperature.toFixed(1)}</span>
                            </div>
                            <Slider
                              aria-label="温度"
                              value={[draft.temperature]}
                              min={0}
                              max={1}
                              step={0.1}
                              onValueChange={([v]) => patch({ temperature: v })}
                              className="[&_[data-slot=slider-range]]:bg-ai-500 [&_[data-slot=slider-thumb]]:border-ai-500"
                            />
                          </div>
                          <div className="grid gap-4 sm:grid-cols-2">
                            <Field label="最大 Token">
                              <input
                                type="number"
                                min={1}
                                max={128000}
                                value={draft.maxTokens}
                                onChange={(e) => patch({ maxTokens: Math.max(1, Number(e.target.value) || 2048) })}
                                className={cn(inputCls, 'font-mono')}
                              />
                            </Field>
                            <Field label="Token 单价（¥/1K）" hint="用于统计页成本估算">
                              <input
                                type="number"
                                min={0}
                                step={0.001}
                                value={draft.tokenPrice}
                                onChange={(e) => patch({ tokenPrice: Math.max(0, Number(e.target.value) || 0) })}
                                className={cn(inputCls, 'font-mono')}
                              />
                            </Field>
                          </div>
                        </div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* 测试结果条 */}
        <AnimatePresence>
          {(test.status === 'ok' || test.status === 'fail') && (
            <motion.div
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.24 }}
              className={cn(
                'mt-4 flex items-center gap-2 rounded-sm px-3.5 py-2.5 text-body font-medium',
                test.status === 'ok' ? 'bg-brand-50 text-brand-700' : 'bg-red-soft text-red',
              )}
            >
              {test.status === 'ok' ? <Check size={15} /> : <X size={15} />}
              {test.status === 'ok'
                ? `连接成功 · 模型 ${test.model} 可用，延迟 ${test.latency}ms`
                : `连接失败：${test.message}`}
            </motion.div>
          )}
        </AnimatePresence>

        {/* 视觉能力警告：文本连通 ≠ 支持图像输入，不提示会让自动记录在运行时才整片失败 */}
        {test.status === 'ok' && test.visionWarning && (
          <div className="mt-2 flex items-start gap-2 rounded-sm bg-amber-50 px-3.5 py-2.5 text-sm font-medium leading-[20px] text-amber-800">
            <AlertTriangle size={15} className="mt-0.5 shrink-0" />
            <span>{test.visionWarning}</span>
          </div>
        )}

        {/* 底部操作行 */}
        <div className="mt-5 flex items-center gap-2 border-t border-line pt-4">
          <GhostButton onClick={resetDefaults}>恢复默认</GhostButton>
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
      </SettingCard>

      {/* 卡片 D · Prompt 自定义 */}
      <SettingCard
        title="Prompt 自定义"
        caption="调整日报生成的提示词，支持追加指令和完整替换默认 Prompt"
      >
        <div className="flex flex-col gap-4">
          <div>
            <label className="mb-1.5 block text-body font-medium text-ink-700">
              追加指令（拼接在默认 Prompt 末尾）
            </label>
            <textarea
              value={prefs.ai.dailyPromptExtra ?? ''}
              onChange={(e) =>
                updatePrefs((p) => ({
                  ...p,
                  ai: { ...p.ai, dailyPromptExtra: e.target.value },
                }))
              }
              placeholder="例如：请用英文输出 / 使用更加幽默的语气 / 专注于技术细节"
              rows={3}
              className="w-full resize-y rounded-sm border border-line-strong bg-surface px-3 py-2 text-body text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-500 focus:ring-[3px] focus:ring-ai-100"
            />
          </div>

          <details className="group rounded-md border border-line">
            <summary className="flex cursor-pointer items-center justify-between px-4 py-3 text-body font-medium text-ink-700 transition-colors hover:bg-subtle">
              完整覆盖默认 Prompt（高级）
              <ChevronDown size={15} className="text-ink-400 transition-transform group-open:rotate-180" />
            </summary>
            <div className="flex flex-col gap-4 border-t border-line px-4 py-4">
              <div>
                <label className="mb-1.5 block text-sm font-medium text-ink-700">
                  简洁版 Prompt（留空则使用默认）
                </label>
                <textarea
                  value={prefs.ai.dailyPromptConcise ?? ''}
                  onChange={(e) =>
                    updatePrefs((p) => ({
                      ...p,
                      ai: { ...p.ai, dailyPromptConcise: e.target.value },
                    }))
                  }
                  placeholder="自定义简洁版 System Prompt…"
                  rows={4}
                  className="w-full resize-y rounded-sm border border-line-strong bg-surface px-3 py-2 text-sm font-mono text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-500 focus:ring-[3px] focus:ring-ai-100"
                />
              </div>
              <div>
                <label className="mb-1.5 block text-sm font-medium text-ink-700">
                  详细版 Prompt（留空则使用默认）
                </label>
                <textarea
                  value={prefs.ai.dailyPromptDetailed ?? ''}
                  onChange={(e) =>
                    updatePrefs((p) => ({
                      ...p,
                      ai: { ...p.ai, dailyPromptDetailed: e.target.value },
                    }))
                  }
                  placeholder="自定义详细版 System Prompt…"
                  rows={4}
                  className="w-full resize-y rounded-sm border border-line-strong bg-surface px-3 py-2 text-sm font-mono text-ink-700 outline-none transition-colors placeholder:text-ink-300 focus:border-ai-500 focus:ring-[3px] focus:ring-ai-100"
                />
              </div>
            </div>
          </details>
        </div>
      </SettingCard>

      {/* 卡片 E · 用量说明 */}
      <SettingCard>
        <div className="flex items-center justify-between gap-3">
          <p className="text-sm leading-[18px] tracking-[0.02em] text-ink-400">
            Token 用量与成本估算显示在「统计」页面，切换时间范围可查看分时段用量。
          </p>
          <Link
            to="/stats"
            className="inline-flex shrink-0 items-center gap-1 text-body font-medium text-ai-600 transition-colors hover:text-ai-500"
          >
            去查看 <ArrowRight size={13} />
          </Link>
        </div>
      </SettingCard>
    </div>
  )
}
