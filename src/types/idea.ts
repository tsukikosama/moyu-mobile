export type IdeaStatus = 'spark' | 'active' | 'done' | 'archived'

export type IdeaColor = 'default' | 'indigo' | 'emerald' | 'amber' | 'rose'

export type IdeaAiMode = 'expand' | 'tasks' | 'tags'

export interface IdeaStatusMeta {
  id: IdeaStatus
  label: string
}

export interface IdeaColorMeta {
  id: IdeaColor
  label: string
  dot: string
  border: string
}

export const IDEA_STATUS_LIST: readonly IdeaStatusMeta[] = [
  { id: 'spark', label: '闪念' },
  { id: 'active', label: '跟进中' },
  { id: 'done', label: '已落地' },
  { id: 'archived', label: '已归档' }
] as const

export const IDEA_COLOR_LIST: readonly IdeaColorMeta[] = [
  { id: 'default', label: '综合', dot: '#8c9691', border: 'var(--line)' },
  { id: 'indigo', label: '技术', dot: '#6366f1', border: '#6366f1' },
  { id: 'emerald', label: '产品', dot: '#10b981', border: '#10b981' },
  { id: 'amber', label: '工作', dot: '#f59e0b', border: '#f59e0b' },
  { id: 'rose', label: '生活', dot: '#f43f5e', border: '#f43f5e' }
] as const

export function getIdeaStatusMeta(status: IdeaStatus): IdeaStatusMeta {
  return IDEA_STATUS_LIST.find((item) => item.id === status) ?? IDEA_STATUS_LIST[0]
}

export function getIdeaColorMeta(color: IdeaColor): IdeaColorMeta {
  return IDEA_COLOR_LIST.find((item) => item.id === color) ?? IDEA_COLOR_LIST[0]
}

export function nextIdeaStatus(status: IdeaStatus): IdeaStatus {
  if (status === 'spark') return 'active'
  if (status === 'active') return 'done'
  return 'spark'
}

export interface IdeaItem {
  id: string
  content: string
  tags: string[]
  pinned: boolean
  status: IdeaStatus
  color: IdeaColor
  aiNote?: string
  createdAt: number
  updatedAt: number
}

export interface IdeaCreateInput {
  id?: string
  content: string
  pinned?: boolean
  status?: IdeaStatus
  color?: IdeaColor
  aiNote?: string
  createdAt?: number
  updatedAt?: number
}

export interface IdeaUpdateInput {
  id: string
  content?: string
  pinned?: boolean
  status?: IdeaStatus
  color?: IdeaColor
  aiNote?: string
}

export type PendingIdeaOp =
  | { opId: string; kind: 'add'; item: IdeaItem }
  | { opId: string; kind: 'update'; patch: IdeaUpdateInput; updatedAt: number }
  | { opId: string; kind: 'delete'; id: string }

export function extractIdeaTags(content: string): string[] {
  const tags: string[] = []
  const seen = new Set<string>()
  const pattern = /(?:^|\s)#([^\s#]{1,20})/g

  for (const match of content.matchAll(pattern)) {
    const tag = match[1]
    if (!tag || seen.has(tag)) continue
    seen.add(tag)
    tags.push(tag)
    if (tags.length >= 8) break
  }

  return tags
}

export function formatIdeaRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
  if (diffSec < 60) return '刚刚'
  const diffMin = Math.floor(diffSec / 60)
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour} 小时前`
  const date = new Date(timestamp)
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${month}-${day}`
}

export function buildIdeasMarkdown(items: readonly IdeaItem[]): string {
  const now = new Date()
  const headerDate = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')} ${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`
  const lines: string[] = ['# 随心记导出', '', `> 导出时间：${headerDate} · 共 ${items.length} 条`, '']

  for (const item of items) {
    const statusLabel = getIdeaStatusMeta(item.status).label
    const colorLabel = getIdeaColorMeta(item.color).label
    const time = new Date(item.createdAt)
    const timeText = `${time.getFullYear()}-${String(time.getMonth() + 1).padStart(2, '0')}-${String(time.getDate()).padStart(2, '0')} ${String(time.getHours()).padStart(2, '0')}:${String(time.getMinutes()).padStart(2, '0')}`
    const pinPrefix = item.pinned ? '📌 ' : ''
    const firstLine = item.content.split(/\r?\n/)[0].slice(0, 40)

    lines.push(`## ${pinPrefix}${firstLine}${item.content.length > 40 ? '…' : ''}`)
    lines.push('')
    lines.push(
      `- **状态**：${statusLabel} · **分类**：${colorLabel} · **记录时间**：${timeText}${item.tags.length ? ` · **标签**：${item.tags.map((t) => `#${t}`).join(' ')}` : ''}`
    )
    lines.push('')
    lines.push(item.content)

    if (item.aiNote?.trim()) {
      lines.push('')
      lines.push('### AI 整理')
      lines.push('')
      lines.push(item.aiNote.trim())
    }

    lines.push('')
    lines.push('---')
    lines.push('')
  }

  return lines.join('\n')
}
