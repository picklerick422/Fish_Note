/**
 * 同步冲突中心（DESIGN §7.7）：列出壳侧记录的字段级冲突，逐条/批量裁决。
 * 数据来自 `syncConflicts`（壳返回冲突快照），裁决后壳回传 applySeq，Web 再 pull 拉平。
 */
import { X } from 'lucide-react'
import type { ConflictChoice, SyncConflict } from '@/sync/types'
import { useSyncStore } from '@/store/useSyncStore'
import { openConflictCenter, resolveConflict } from '@/lib/syncBridge'
import { cn } from '@/lib/utils'

/** 实体中文名（与实体注册表一一对应） */
const ENTITY_LABEL: Record<string, string> = {
  note: '便签',
  notebook: '笔记本',
  report: '报告',
  message: '对话消息',
  vocab_item: '单词',
  weread_book: '微信读书',
  ielts_essay: '写作批改',
  ielts_topic: '写作题目',
  study_plan: '学习计划',
  speaking_record: '口语练习',
  ielts_chat_message: '雅思对话',
  daily_record: '每日记录',
  profile: '雅思配置',
}

function entityLabel(entity: string): string {
  return ENTITY_LABEL[entity] ?? entity
}

/** 值摘要：字符串去掉换行，长文本截断 */
function previewValue(value: string | undefined): string {
  if (value === undefined || value === '') return '（空）'
  const normalized = value.replace(/\n/g, ' ')
  const text = normalized.slice(0, 120)
  return text.length < normalized.length ? `${text}…` : text
}

function fieldLabel(field: string): string {
  const LABELS: Record<string, string> = {
    title: '标题',
    contentMarkdown: '正文',
    content: '内容',
    tags: '标签',
    relatedIds: '关联',
    notebookId: '所属笔记本',
    kind: '类型',
    color: '颜色',
    pinned: '置顶',
    icon: '图标',
    name: '名称',
    overview: '总评',
    answer: '回答',
  }
  return LABELS[field] ?? field
}

function ConflictRow({ conflict, busy }: { conflict: SyncConflict; busy: boolean }) {
  const apply = (choice: ConflictChoice): void => {
    void resolveConflict(conflict.id, choice)
  }
  const buttonClass = cn(
    'rounded-md border border-line px-2.5 py-1 text-xs text-ink-700 transition-colors',
    busy ? 'opacity-50' : 'hover:bg-brand-50 hover:text-brand-700',
  )
  return (
    <div className="rounded-lg border border-line p-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-500">
        <span className="rounded bg-brand-50 px-1.5 py-0.5 text-brand-700">{entityLabel(conflict.entity)}</span>
        <span className="tnum">{conflict.entityId}</span>
        <span>· {fieldLabel(conflict.field)}</span>
        {typeof conflict.createdAt === 'number' ? (
          <span className="tnum">· {new Date(conflict.createdAt).toLocaleString('zh-CN')}</span>
        ) : null}
      </div>
      <div className="mt-2 grid gap-2 text-xs sm:grid-cols-2">
        <div className="rounded-md bg-surface p-2">
          <div className="mb-0.5 text-ink-400">本机</div>
          <div className="break-words text-ink-700">{previewValue(conflict.localValue)}</div>
        </div>
        <div className="rounded-md bg-surface p-2">
          <div className="mb-0.5 text-ink-400">其他设备</div>
          <div className="break-words text-ink-700">{previewValue(conflict.remoteValue)}</div>
        </div>
      </div>
      <div className="mt-2 flex flex-wrap gap-2">
        <button type="button" className={buttonClass} disabled={busy} onClick={() => apply('local')}>
          保留本机
        </button>
        <button type="button" className={buttonClass} disabled={busy} onClick={() => apply('remote')}>
          用其他设备
        </button>
        <button type="button" className={buttonClass} disabled={busy} onClick={() => apply('both')}>
          两者都留
        </button>
      </div>
    </div>
  )
}

export default function SyncConflictCenter() {
  const open = useSyncStore((s) => s.conflictCenterOpen)
  const conflicts = useSyncStore((s) => s.conflicts)
  const busy = useSyncStore((s) => s.busy)
  const close = useSyncStore((s) => s.closeConflictCenter)
  if (!open) return null

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4" role="dialog" aria-modal="true">
      <div className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-xl border border-line bg-surface shadow-card">
        <div className="flex items-center justify-between border-b border-line px-4 py-3">
          <div>
            <div className="text-sm font-medium text-ink-900">同步冲突</div>
            <div className="text-xs text-ink-400">
              {conflicts.length > 0 ? `共 ${conflicts.length} 处字段冲突，需逐条裁决` : '当前没有待处理的冲突'}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              className="rounded-md px-2 py-1 text-xs text-brand-600 transition-colors hover:bg-brand-50"
              disabled={busy}
              onClick={() => void openConflictCenter()}
            >
              刷新
            </button>
            <button
              type="button"
              aria-label="关闭"
              className="rounded-md p-1 text-ink-400 transition-colors hover:bg-surface hover:text-ink-700"
              onClick={close}
            >
              <X size={16} />
            </button>
          </div>
        </div>
        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-3">
          {conflicts.length === 0 ? (
            <div className="py-10 text-center text-sm text-ink-400">
              两端数据没有字段级冲突。若状态卡仍显示冲突数，点「刷新」重新拉取。
            </div>
          ) : (
            conflicts.map((conflict) => <ConflictRow key={conflict.id} conflict={conflict} busy={busy} />)
          )}
        </div>
      </div>
    </div>
  )
}
