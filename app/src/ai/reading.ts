/**
 * 读书模块 AI 助手：书评总结 / 划线延伸 / 单书问答。
 * 复用 getAIProvider().chat()（系统提示词承载角色与书上下文，无需新增 Provider 方法）；
 * mock 模式由 mockEngine.chat 识别系统提示中的「读书笔记助手」给出离线演示回复。
 */
import { getAIProvider } from '@/ai'
import { runWithInteractionLog } from '@/lib/aiLog'
import type { StreamOptions } from './provider'
import type { WereadBook, WereadHighlight } from '@/types'

const ROLE = '你是「鱼记」的读书笔记助手，帮助用户读懂一本书、把划线变成自己的思考。'

/** 构建书上下文（书名/作者/简介 + 划线 + 想法，截断控制 token） */
function buildBookContext(book: WereadBook): string {
  const lines: string[] = [`《${book.title}》${book.author ? ` · ${book.author}` : ''}`]
  if (book.intro) lines.push(`简介：${book.intro.slice(0, 200)}`)
  const highlights = book.highlights.slice(0, 30).map((h, i) => `${i + 1}. ${h.markText}`)
  if (highlights.length) lines.push(`划线摘录：\n${highlights.join('\n')}`)
  const reviews = book.reviews.slice(0, 20).map((r, i) => `${i + 1}. ${r.content}`)
  if (reviews.length) lines.push(`我的想法：\n${reviews.join('\n')}`)
  return lines.join('\n').slice(0, 6000)
}

/** 书级 AI 总结 + 书评（流式 Markdown；opts.hint 为可选的关注点/主题，如「重点关注时间管理方法」） */
export function summarizeBook(book: WereadBook, opts?: StreamOptions & { hint?: string }): Promise<string> {
  const hint = opts?.hint?.trim()
  const sys =
    `${ROLE}\n为这本书生成一份「读书笔记」，包含：① 一句话总评 ② 核心内容概括 ③ 最有启发的观点（尽量结合用户的划线）④ 个人书评与推荐度。` +
    '用 Markdown 输出（可含小标题），中文，300 字左右，直接输出正文，不要任何前后缀解释。'
  // 「AI 交互记录」：读书助手的每次生成都留痕（流式在结束时一次性落库，用户取消自动跳过）
  return runWithInteractionLog(
    'reading',
    `生成读书笔记 · 《${book.title}》${hint ? `（关注点：${hint}）` : ''}`,
    () =>
      getAIProvider().chat(
        [
          { role: 'system', content: sys },
          { role: 'user', content: `请为这本书生成读书笔记：\n\n${buildBookContext(book)}${hint ? `\n\n（关注点：${hint}）` : ''}` },
        ],
        opts,
      ),
    {
      metadata: {
        kind: 'summarize-book',
        book: book.title,
        author: book.author || undefined,
        hint: hint || undefined,
        highlights: book.highlights.length,
        reviews: book.reviews.length,
      },
    },
  )
}

/** 划线 AI 延伸（解读 / 联想 / 应用，流式 Markdown） */
export function extendHighlight(book: WereadBook, highlight: WereadHighlight, opts?: StreamOptions): Promise<string> {
  const sys =
    `${ROLE}\n针对一句划线给出精炼的「延伸思考」：这句话在说什么、为什么重要、能联想到什么、怎么用到实际中。` +
    '用 Markdown 输出（2-3 个小标题或分点），中文，200 字以内，直接输出正文，不要任何前后缀解释。'
  return runWithInteractionLog(
    'reading',
    `划线延伸 · 《${book.title}》\n${highlight.markText.slice(0, 300)}`,
    () =>
      getAIProvider().chat(
        [
          { role: 'system', content: sys },
          {
            role: 'user',
            content: `书：${book.title}\n划线原文：${highlight.markText}${highlight.localNote ? `\n我的批注：${highlight.localNote}` : ''}`,
          },
        ],
        opts,
      ),
    { metadata: { kind: 'extend-highlight', book: book.title } },
  )
}

/** 单书问答（流式；history 为已有多轮，不含本次提问） */
export function askBook(
  book: WereadBook,
  question: string,
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  opts?: StreamOptions,
): Promise<string> {
  const sys = `${ROLE}\n基于书的内容回答用户关于这本书的问题；书里没有的信息就如实说明，不要编造。中文，简洁清晰。`
  const historyText = history
    .slice(-6)
    .map((h) => `${h.role === 'user' ? '问' : '答'}：${h.content}`)
    .join('\n')
  return runWithInteractionLog(
    'reading',
    `问书 · 《${book.title}》\n问题：${question}`,
    () =>
      getAIProvider().chat(
        [
          { role: 'system', content: sys },
          {
            role: 'user',
            content: `书：\n${buildBookContext(book)}\n\n${historyText ? `历史：\n${historyText}\n\n` : ''}问题：${question}`,
          },
        ],
        opts,
      ),
    { metadata: { kind: 'ask-book', book: book.title, rounds: history.length } },
  )
}
