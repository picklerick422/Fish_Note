/**
 * 原生「自动记录」画面识别 → AI 交互记录。
 *
 * 原生记忆引擎（harmony/entry/src/main/ets/memory/MemoryEngine.ets）在后台直接调用多模态模型
 * 分析屏幕画面帧，完全绕过 Web 的 AIProvider；结果通过记忆桥同步回来
 * （原生 queue/results-<date>.jsonl → pullResults → mergeResultsIntoFrames）。
 *
 * 这些帧级分析同样是一次次真实的大模型交互，所以在这里按已同步的结构化结果合成记录，
 * 保证「设置 → AI 交互记录」覆盖自动记录的全部图像识别分析（成功与失败都要）。
 *
 * 关键约束：
 * - 同步会按天窗口重复拉取同一批帧卡/结果，必须按帧去重，否则每同步一次就重复记一遍；
 * - 只记录**真正调用过模型**的终态：analyzed（成功）与 failed（模型调用失败且带 err）；
 * - 提示词不落库（帧分析提示词是内置模板），History 按 metadata.promptKind='frame'
 *   现场用 buildFramePrompt() 展开，避免每条记录存 3.5KB 提示词。
 */
import { format } from 'date-fns'
import { logAICall } from '@/lib/aiLog'
import { useInteractionHistoryStore } from '@/store/useInteractionHistoryStore'
import type { FrameAnalysis, FrameKind, L0Frame } from '@/types/memory'

/** 单次同步最多补记多少帧（首次启用记忆系统时避免一次写入成百上千条） */
const MAX_FRAME_LOGS_PER_SYNC = 300

const FRAME_KIND_LABEL: Record<FrameKind, string> = {
  change: '画面变化帧',
  still: '静止帧',
  boundary: '时段边界帧',
}

function formatAnalysis(analysis: FrameAnalysis): string {
  const lines = [
    `**${analysis.title || '（未命名活动）'}** · ${analysis.category} / ${analysis.activity}`,
    '',
    analysis.detail,
  ]
  if (analysis.entities.length > 0) lines.push('', `- 实体：${analysis.entities.join('、')}`)
  lines.push(
    `- 敏感度：${analysis.sensitivity}｜置信度：${Math.round(analysis.confidence * 100)}%`,
  )
  return lines.join('\n')
}

/**
 * 把本次同步拿到的帧卡里的画面识别结果补写成「AI 交互记录」。
 * @returns 本次实际新增的记录条数（没有新帧时返回 0）
 */
export function logNativeFrameAnalyses(frames: L0Frame[]): number {
  if (frames.length === 0) return 0
  const store = useInteractionHistoryStore.getState()
  // 已记录过的帧（frameKey = frameId + 终态）不再重复记录
  const loggedKeys = new Set<string>()
  for (const record of store.records) {
    if (record.category !== 'vision') continue
    const key = record.metadata?.frameKey
    if (typeof key === 'string') loggedKeys.add(key)
  }

  const candidates = frames.filter(
    (f) => (f.state === 'analyzed' && !!f.frame) || (f.state === 'failed' && !!f.err),
  )
  // 新的同步窗口包含旧帧，优先补最新的
  candidates.sort((a, b) => b.ts.localeCompare(a.ts))

  let added = 0
  for (const frame of candidates) {
    if (added >= MAX_FRAME_LOGS_PER_SYNC) break
    const frameKey = `${frame.id}:${frame.state}`
    if (loggedKeys.has(frameKey)) continue
    const analyzed = frame.state === 'analyzed' && !!frame.frame
    const modelName = frame.model?.name?.trim() || '—'
    const modelMeta = frame.model
      ? `耗时：${frame.model.ms}ms｜tokens：${frame.model.tokens}`
      : '耗时/用量：—'
    const [input, output] = analyzed
      ? [
          [
            `【自动记录 · 画面识别】${format(new Date(frame.ts), 'yyyy-MM-dd HH:mm:ss')} · ${FRAME_KIND_LABEL[frame.kind] ?? frame.kind}`,
            `模型：${modelName}｜${modelMeta}｜提示词：帧级图像分析（配置版本 ${frame.model?.promptVer || '—'}）`,
            '说明：原生自动记录引擎在后台直接调用多模态模型分析画面帧，Web 侧仅同步结构化结果，本记录由同步结果合成。',
          ].join('\n'),
          formatAnalysis(frame.frame as FrameAnalysis),
        ]
      : [
          [
            `【自动记录 · 画面识别】${format(new Date(frame.ts), 'yyyy-MM-dd HH:mm:ss')} · ${FRAME_KIND_LABEL[frame.kind] ?? frame.kind}`,
            `模型：${modelName}｜${modelMeta}｜提示词：帧级图像分析（配置版本 ${frame.model?.promptVer || '—'}）`,
            '说明：该帧的模型调用失败，原生侧未落任何画面分析结果。',
          ].join('\n'),
          `⚠ 画面识别失败：${frame.err || frame.skipReason || '未知原因'}`,
        ]

    logAICall({
      category: 'vision',
      input,
      output,
      metadata: {
        provider: 'native',
        model: modelName,
        source: 'native-frame',
        kind: 'frame-vision',
        frameId: frame.id,
        frameKey,
        frameKind: frame.kind,
        promptKind: 'frame',
        promptVer: frame.model?.promptVer,
        tokens: frame.model?.tokens,
        latency: frame.model?.ms,
        ts: frame.ts,
        ok: analyzed,
        error: analyzed ? undefined : frame.err || undefined,
        appSource: frame.appSource,
        title: frame.frame?.title,
      },
      durationMs: frame.model?.ms,
      ok: analyzed,
      error: analyzed ? undefined : frame.err || undefined,
    })
    loggedKeys.add(frameKey)
    added += 1
  }
  return added
}
