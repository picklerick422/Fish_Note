import { Fragment } from 'react'
import { isExternalHttpUrl, openExternalLink } from '@/lib/external'

/**
 * 纯文本 URL 自动识别：把文本中出现的 http(s) 链接渲染为可点击 <a>，
 * 点击后经 openExternalLink 在真机默认浏览器/浏览器新标签打开。
 * 用于计划条目、便签标题、聊天气泡等非 Markdown 渲染的纯文本场景。
 * 尾部剥离 ASCII/中文常见标点，避免把句号、右括号等吞进链接。
 */
const URL_RE = /(https?:\/\/[^\s<>"'`]+[^\s<>"'`.，。、；;!！?？)）])/gi

interface AutoLinkProps {
  text: string
  className?: string
  /** 链接样式（默认品牌色；深色气泡（如用户消息）里传白色系覆盖） */
  linkClassName?: string
}

export default function AutoLink({
  text,
  className,
  linkClassName = 'font-medium text-brand-600 underline-offset-2 hover:underline',
}: AutoLinkProps) {
  const parts = text.split(URL_RE)
  // 无链接时原样返回，避免多余的 split 数组遍历
  if (parts.length === 1) {
    return <span className={className}>{text}</span>
  }
  return (
    <span className={className}>
      {parts.map((part, i) =>
        isExternalHttpUrl(part) ? (
          <a
            key={i}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              // stopPropagation：链接常嵌在可点击卡片（如便签卡）里，点击链接不应同时触发卡片
              e.preventDefault()
              e.stopPropagation()
              openExternalLink(part)
            }}
            className={linkClassName}
          >
            {part}
          </a>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </span>
  )
}
