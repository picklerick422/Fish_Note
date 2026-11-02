/**
 * 全局划选菜单：雅思模式下选中文字后弹出浮动操作栏。
 * - 保存到词汇闪卡复习列表（AI 自动生成释义、音标、例句）
 * - 高亮选中文字
 *
 * 挂载在雅思功能子页面容器上，监听 document 级 mouseup 事件。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { BookOpen, Highlighter, Loader2 } from 'lucide-react'
import { uid } from '@/lib/utils'
import { notify } from '@/lib/toast'
import { getAIProvider, isAIReady } from '@/ai'
import { useRecordInteraction } from '@/hooks/useRecordInteraction'
import { useVocabStore } from '@/store/useVocabStore'
import { useIELTSStore } from '@/store/useIELTSStore'

interface SelectedText {
  text: string
  /** 选中文字所在的段落/父级文本（给 AI 更多上下文） */
  context: string
  rect: DOMRect
}

interface TextSelectionMenuProps {
  /** 仅在雅思模式激活时启用 */
  enabled: boolean
}

/** 获取选中文字的上下文（向上遍历找到最近的文本块父元素） */
function getSelectionContext(): string {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0) return ''
  const node = sel.anchorNode
  if (!node) return ''
  // 向上找到最近的段落级元素
  let el = node.nodeType === Node.ELEMENT_NODE ? node as Element : node.parentElement
  while (el && !['P', 'DIV', 'SECTION', 'ARTICLE', 'BLOCKQUOTE', 'LI'].includes(el.tagName)) {
    el = el.parentElement
  }
  return el?.textContent?.trim().slice(0, 300) ?? ''
}

/** 从 AI chat 响应中解析词汇详情（容错：JSON 代码块 / 裸 JSON / 正则兜底） */
function parseVocabFromAI(response: string): { phonetic: string; meaning: string; exampleSentence: string; exampleTranslation: string } | null {
  // 尝试从 ```json ... ``` 代码块中提取
  const codeBlockMatch = response.match(/```(?:json)?\s*([\s\S]*?)```/)
  const jsonStr = codeBlockMatch ? codeBlockMatch[1].trim() : response.trim()

  // 尝试直接解析
  try {
    const obj = JSON.parse(jsonStr)
    if (obj && typeof obj === 'object' && (obj.meaning || obj.word)) {
      return {
        phonetic: obj.phonetic ?? '',
        meaning: obj.meaning ?? '',
        exampleSentence: obj.exampleSentence ?? obj.example ?? '',
        exampleTranslation: obj.exampleTranslation ?? obj.translation ?? '',
      }
    }
  } catch { /* not JSON */ }

  // 正则兜底：从响应中提取常见字段
  const phonetic = response.match(/phonetic[：:]\s*["']?([^"'\n,}]+)/)?.[1]?.trim() ?? ''
  const meaning = response.match(/meaning[：:]\s*["']?([^"'\n,}]+)/)?.[1]?.trim() ?? ''
  const exampleSentence = response.match(/example(?:Sentence)?[：:]\s*["']?([^"'\n,}]+)/)?.[1]?.trim() ?? ''
  const exampleTranslation = response.match(/(?:exampleTranslation|translation)[：:]\s*["']?([^"'\n,}]+)/)?.[1]?.trim() ?? ''

  if (meaning) return { phonetic, meaning, exampleSentence, exampleTranslation }
  return null
}

export default function TextSelectionMenu({ enabled }: TextSelectionMenuProps) {
  const [selection, setSelection] = useState<SelectedText | null>(null)
  const [saving, setSaving] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const hideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const addVocabItems = useVocabStore((s) => s.addVocabItems)
  const updateVocabItem = useVocabStore((s) => s.updateVocabItem)
  const addHighlight = useIELTSStore((s) => s.addHighlight)
  const { record } = useRecordInteraction()

  const clearHideTimer = useCallback(() => {
    if (hideTimerRef.current) {
      clearTimeout(hideTimerRef.current)
      hideTimerRef.current = null
    }
  }, [])

  // 监听鼠标松开：检测是否有文本选中
  useEffect(() => {
    if (!enabled) return

    const handleMouseUp = () => {
      clearHideTimer()
      requestAnimationFrame(() => {
        const sel = window.getSelection()
        const text = sel?.toString().trim() ?? ''
        if (text.length > 0 && text.length < 200) {
          const range = sel?.getRangeAt(0)
          const rect = range?.getBoundingClientRect()
          if (rect && rect.width > 0) {
            setSelection({ text, context: getSelectionContext(), rect })
            return
          }
        }
        setSelection(null)
      })
    }

    document.addEventListener('mouseup', handleMouseUp)
    return () => document.removeEventListener('mouseup', handleMouseUp)
  }, [enabled, clearHideTimer])

  // ESC 关闭
  useEffect(() => {
    if (!enabled || !selection) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setSelection(null)
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [enabled, selection])

  // 点击菜单外部关闭
  useEffect(() => {
    if (!enabled || !selection) return
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setSelection(null)
      }
    }
    const timer = setTimeout(() => {
      document.addEventListener('mousedown', handleClick)
    }, 0)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('mousedown', handleClick)
    }
  }, [enabled, selection])

  useEffect(() => () => clearHideTimer(), [clearHideTimer])

  /** 保存到词汇闪卡（AI 自动生成释义、音标、例句） */
  const handleSaveVocab = useCallback(async () => {
    if (!selection || saving) return
    const text = selection.text
    const vocabId = uid('vocab')
    const now = new Date().toISOString()

    // 1. 先保存基础词条（用户立即看到反馈）
    const basicItem = {
      id: vocabId,
      word: text,
      phonetic: '',
      meaning: '',
      exampleSentence: selection.context || text,
      tag: 'IELTS',
      starred: false,
      mastery: 0,
      nextReview: now,
      difficulty: 'medium' as const,
      sourceText: selection.context.slice(0, 200) || undefined,
      createdAt: now,
    }
    addVocabItems([basicItem])
    setSelection(null)
    window.getSelection()?.removeAllRanges()

    // 2. 如果 AI 可用，异步获取详细释义
    if (!isAIReady()) {
      notify.success(`已保存 "${text}"（AI 未配置，请手动补充释义）`)
      return
    }

    setSaving(true)
    try {
      const ai = getAIProvider()
      const prompt = `请为以下英语单词/短语生成词汇卡片信息，直接返回 JSON，不要加其他文字：
单词：${text}
${selection.context ? `上下文：${selection.context.slice(0, 200)}` : ''}

返回格式：
{"phonetic":"IPA音标","meaning":"中文释义（简洁准确）","exampleSentence":"一个地道的英文例句","exampleTranslation":"例句的中文翻译"}`

      const response = await record(
        'ielts_vocab',
        `词汇卡生成 · ${text.slice(0, 40)}`,
        ai.chat([
          { role: 'system', content: '你是雅思词汇助手。用户给你一个英语单词或短语，你返回 JSON 格式的词汇信息。只返回 JSON，不要其他文字。' },
          { role: 'user', content: prompt },
        ]),
        { kind: 'vocab-card' },
      )

      const details = parseVocabFromAI(response)
      if (details) {
        updateVocabItem(vocabId, {
          phonetic: details.phonetic,
          meaning: details.meaning,
          exampleSentence: details.exampleSentence || selection.context || text,
          exampleTranslation: details.exampleTranslation,
        })
        notify.success(`已保存 "${text}" — ${details.meaning}`)
      } else {
        notify.success(`已保存 "${text}"（AI 响应格式异常，请手动补充释义）`)
      }
    } catch {
      notify.success(`已保存 "${text}"（AI 查询失败，请手动补充释义）`)
    } finally {
      setSaving(false)
    }
  }, [selection, saving, addVocabItems, updateVocabItem, record])

  /** 高亮选中文字 */
  const handleHighlight = useCallback(() => {
    if (!selection) return
    addHighlight(selection.text)
    notify.success('已高亮选中文字')
    setSelection(null)
    window.getSelection()?.removeAllRanges()
  }, [selection, addHighlight])

  if (!enabled || !selection) return null

  // 定位：选区上方居中；超出视口时翻转到下方
  const menuW = 240
  const menuH = 40
  const gap = 8
  let top = selection.rect.top - menuH - gap
  let left = selection.rect.left + selection.rect.width / 2 - menuW / 2
  if (top < gap) top = selection.rect.bottom + gap
  left = Math.max(gap, Math.min(left, window.innerWidth - menuW - gap))

  return (
    <AnimatePresence>
      <motion.div
        ref={menuRef}
        initial={{ opacity: 0, y: 6, scale: 0.95 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        exit={{ opacity: 0, y: 6, scale: 0.95 }}
        transition={{ duration: 0.15, ease: [0.16, 1, 0.3, 1] }}
        style={{ position: 'fixed', top, left, zIndex: 200 }}
        className="flex items-center gap-1 rounded-lg border border-line bg-surface px-2 py-1.5 shadow-lg"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <button
          onClick={() => void handleSaveVocab()}
          disabled={saving}
          title="保存到词汇闪卡（AI 自动生成释义和例句）"
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm font-medium text-ink-700 transition-colors hover:bg-brand-50 hover:text-brand-600 disabled:opacity-50"
        >
          {saving ? <Loader2 size={13} className="animate-spin" /> : <BookOpen size={13} />}
          {saving ? '查询中…' : '保存词汇'}
        </button>
        <div className="mx-0.5 h-4 w-px bg-line" />
        <button
          onClick={() => void handleHighlight()}
          title="高亮选中文字"
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm font-medium text-ink-700 transition-colors hover:bg-amber-soft hover:text-amber"
        >
          <Highlighter size={13} />
          高亮
        </button>
      </motion.div>
    </AnimatePresence>
  )
}
