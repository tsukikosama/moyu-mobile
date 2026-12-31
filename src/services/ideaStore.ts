import { reactive, watch } from 'vue'
import {
  buildIdeasMarkdown,
  extractIdeaTags,
  type IdeaAiMode,
  type IdeaColor,
  type IdeaItem,
  type IdeaStatus,
  type IdeaUpdateInput,
  type PendingIdeaOp
} from '@/types/idea'
import { onRawMessage, sendRaw, wsClient } from './wsClient'
import { shareMarkdownFile } from './meetingStore'

const STORAGE_ITEMS_KEY = 'moyu_mobile_ideas_v1'
const STORAGE_OPS_KEY = 'moyu_mobile_idea_ops_v1'
const VALID_STATUSES: readonly IdeaStatus[] = ['spark', 'active', 'done', 'archived']
const VALID_COLORS: readonly IdeaColor[] = ['default', 'indigo', 'emerald', 'amber', 'rose']

function makeId(prefix = 'idea'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function normalizeStatus(value: unknown, fallback: IdeaStatus = 'spark'): IdeaStatus {
  return typeof value === 'string' && VALID_STATUSES.includes(value as IdeaStatus)
    ? (value as IdeaStatus)
    : fallback
}

function normalizeColor(value: unknown, fallback: IdeaColor = 'default'): IdeaColor {
  return typeof value === 'string' && VALID_COLORS.includes(value as IdeaColor)
    ? (value as IdeaColor)
    : fallback
}

export function sortIdeas(list: IdeaItem[]): IdeaItem[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.createdAt - a.createdAt
  })
}

function normalizeItem(raw: unknown): IdeaItem | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id.trim()) return null
  if (typeof record.content !== 'string') return null
  const content = record.content.trim()
  if (!content) return null
  const createdAt =
    typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
      ? record.createdAt
      : Date.now()
  const updatedAt =
    typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
      ? record.updatedAt
      : createdAt
  const tags = Array.isArray(record.tags)
    ? record.tags
        .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
        .slice(0, 8)
    : extractIdeaTags(content)
  const aiNote =
    typeof record.aiNote === 'string' && record.aiNote.trim().length > 0
      ? record.aiNote.trim()
      : undefined
  return {
    id: record.id,
    content,
    tags,
    pinned: Boolean(record.pinned),
    status: normalizeStatus(record.status),
    color: normalizeColor(record.color),
    ...(aiNote ? { aiNote } : {}),
    createdAt,
    updatedAt
  }
}

function loadItems(): IdeaItem[] {
  try {
    const raw = localStorage.getItem(STORAGE_ITEMS_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const list: IdeaItem[] = []
    for (const entry of parsed) {
      const item = normalizeItem(entry)
      if (item) list.push(item)
    }
    return sortIdeas(list)
  } catch {
    return []
  }
}

function saveItems(items: IdeaItem[]) {
  try {
    localStorage.setItem(STORAGE_ITEMS_KEY, JSON.stringify(items))
  } catch {
    // 忽略本地存储异常
  }
}

function loadPendingOps(): PendingIdeaOp[] {
  try {
    const raw = localStorage.getItem(STORAGE_OPS_KEY)
    if (!raw) return []
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((op): op is PendingIdeaOp => {
      if (!op || typeof op !== 'object') return false
      const rec = op as Record<string, unknown>
      if (typeof rec.opId !== 'string' || !rec.opId) return false
      if (rec.kind === 'add' && rec.item && typeof rec.item === 'object') return true
      if (rec.kind === 'update' && rec.patch && typeof rec.patch === 'object') return true
      if (rec.kind === 'delete' && typeof rec.id === 'string' && rec.id) return true
      return false
    })
  } catch {
    return []
  }
}

function savePendingOps(ops: PendingIdeaOp[]) {
  try {
    localStorage.setItem(STORAGE_OPS_KEY, JSON.stringify(ops))
  } catch {
    // 忽略本地存储异常
  }
}

export const ideaState = reactive({
  items: loadItems() as IdeaItem[],
  pendingOps: loadPendingOps() as PendingIdeaOp[],
  searchQuery: '',
  activeTag: null as string | null,
  activeStatus: 'all' as IdeaStatus | 'all',
  activeColor: 'all' as IdeaColor | 'all',
  syncing: false,
  lastSyncedAt: 0,
  aiConfigured: false,
  aiModelName: '',
  aiLoading: false,
  aiRequestId: '',
  aiTargetId: '' as string,
  aiMode: null as IdeaAiMode | null,
  aiDraft: '',
  aiError: ''
})

let initialized = false
let inFlightRequestId = ''
let inFlightOpIds = new Set<string>()
let syncTimer: number | undefined
let flushWaiters: Array<() => void> = []

export function canSyncIdeas(): boolean {
  return wsClient.status === 'connected' && wsClient.capabilities.includes('idea-vault')
}

export function getIdeaStatusCounts(): Record<IdeaStatus | 'all', number> {
  const counts: Record<IdeaStatus | 'all', number> = {
    all: 0,
    spark: 0,
    active: 0,
    done: 0,
    archived: 0
  }
  for (const item of ideaState.items) {
    counts[item.status] += 1
    if (item.status !== 'archived') counts.all += 1
  }
  return counts
}

export function getAllIdeaTags(): string[] {
  const freq = new Map<string, number>()
  for (const item of ideaState.items) {
    for (const tag of item.tags) {
      freq.set(tag, (freq.get(tag) ?? 0) + 1)
    }
  }
  return [...freq.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag]) => tag)
}

export function getFilteredIdeas(): IdeaItem[] {
  const query = ideaState.searchQuery.trim().toLowerCase()
  const tag = ideaState.activeTag
  const status = ideaState.activeStatus
  const color = ideaState.activeColor

  return ideaState.items.filter((item) => {
    if (status === 'all') {
      if (item.status === 'archived') return false
    } else if (item.status !== status) {
      return false
    }
    if (color !== 'all' && item.color !== color) return false
    if (tag && !item.tags.includes(tag)) return false
    if (!query) return true
    return (
      item.content.toLowerCase().includes(query) ||
      item.tags.some((t) => t.toLowerCase().includes(query)) ||
      Boolean(item.aiNote?.toLowerCase().includes(query))
    )
  })
}

function applyPatchToItem(item: IdeaItem, patch: IdeaUpdateInput, updatedAt: number): IdeaItem {
  const nextContent =
    typeof patch.content === 'string' && patch.content.trim()
      ? patch.content.trim()
      : item.content
  const nextAiNote =
    typeof patch.aiNote === 'string' ? patch.aiNote.trim() || undefined : item.aiNote
  return {
    id: item.id,
    content: nextContent,
    tags: extractIdeaTags(nextContent),
    pinned: typeof patch.pinned === 'boolean' ? patch.pinned : item.pinned,
    status: patch.status !== undefined ? normalizeStatus(patch.status, item.status) : item.status,
    color: patch.color !== undefined ? normalizeColor(patch.color, item.color) : item.color,
    ...(nextAiNote ? { aiNote: nextAiNote } : {}),
    createdAt: item.createdAt,
    updatedAt
  }
}

function applyPendingOpsToSnapshot(serverItems: IdeaItem[], ops: PendingIdeaOp[]): IdeaItem[] {
  const map = new Map<string, IdeaItem>()
  for (const raw of serverItems) {
    const item = normalizeItem(raw)
    if (item) map.set(item.id, item)
  }

  for (const op of ops) {
    if (op.kind === 'add') {
      if (!map.has(op.item.id)) {
        const item = normalizeItem(op.item)
        if (item) map.set(item.id, item)
      }
    } else if (op.kind === 'update') {
      const existing = map.get(op.patch.id)
      if (existing) {
        map.set(op.patch.id, applyPatchToItem(existing, op.patch, op.updatedAt))
      }
    } else if (op.kind === 'delete') {
      map.delete(op.id)
    }
  }

  return sortIdeas(Array.from(map.values()))
}

function clearSyncTimer() {
  if (syncTimer !== undefined) {
    window.clearTimeout(syncTimer)
    syncTimer = undefined
  }
}

function resolveFlushWaiters() {
  const waiters = flushWaiters
  flushWaiters = []
  waiters.forEach((fn) => fn())
}

function updateAiMeta(msg: Record<string, any>) {
  if (typeof msg.aiConfigured === 'boolean') {
    ideaState.aiConfigured = msg.aiConfigured
  }
  if (typeof msg.aiModelName === 'string') {
    ideaState.aiModelName = msg.aiModelName
  } else if (msg.aiConfigured === false) {
    ideaState.aiModelName = ''
  }
}

function persistOps() {
  savePendingOps(ideaState.pendingOps)
}

function enqueueOp(op: PendingIdeaOp) {
  const next = [...ideaState.pendingOps]

  if (op.kind === 'add') {
    next.push(op)
  } else if (op.kind === 'update') {
    const addIdx = next.findIndex(
      (entry) =>
        entry.kind === 'add' &&
        entry.item.id === op.patch.id &&
        !inFlightOpIds.has(entry.opId)
    )
    if (addIdx !== -1) {
      const addOp = next[addIdx] as Extract<PendingIdeaOp, { kind: 'add' }>
      next[addIdx] = {
        ...addOp,
        item: applyPatchToItem(addOp.item, op.patch, op.updatedAt)
      }
    } else {
      const updIdx = next.findIndex(
        (entry) =>
          entry.kind === 'update' &&
          entry.patch.id === op.patch.id &&
          !inFlightOpIds.has(entry.opId)
      )
      if (updIdx !== -1) {
        const prev = next[updIdx] as Extract<PendingIdeaOp, { kind: 'update' }>
        next[updIdx] = {
          ...prev,
          patch: { ...prev.patch, ...op.patch },
          updatedAt: op.updatedAt
        }
      } else {
        next.push(op)
      }
    }
  } else if (op.kind === 'delete') {
    const addIdx = next.findIndex(
      (entry) =>
        entry.kind === 'add' &&
        entry.item.id === op.id &&
        !inFlightOpIds.has(entry.opId)
    )
    const filtered = next.filter((entry) => {
      if (inFlightOpIds.has(entry.opId)) return true
      if (entry.kind === 'add' && entry.item.id === op.id) return false
      if (entry.kind === 'update' && entry.patch.id === op.id) return false
      return true
    })
    if (addIdx === -1) {
      filtered.push(op)
    }
    ideaState.pendingOps = filtered
    persistOps()
    return
  }

  ideaState.pendingOps = next
  persistOps()
}

export function flushIdeaOps(): boolean {
  if (!canSyncIdeas()) return false
  if (inFlightRequestId) return true
  if (ideaState.pendingOps.length === 0) return false

  const batch = ideaState.pendingOps.slice(0, 200)
  const requestId = makeId('sync')
  inFlightRequestId = requestId
  inFlightOpIds = new Set(batch.map((o) => o.opId))
  ideaState.syncing = true

  clearSyncTimer()
  syncTimer = window.setTimeout(() => {
    if (inFlightRequestId === requestId) {
      inFlightRequestId = ''
      inFlightOpIds.clear()
      ideaState.syncing = false
      resolveFlushWaiters()
    }
  }, 10000)

  const ok = sendRaw('idea:sync-ops', { requestId, ops: batch })
  if (!ok) {
    clearSyncTimer()
    inFlightRequestId = ''
    inFlightOpIds.clear()
    ideaState.syncing = false
    resolveFlushWaiters()
  }
  return ok
}

function waitForFlush(): Promise<void> {
  if (!canSyncIdeas()) return Promise.resolve()
  if (ideaState.pendingOps.length === 0 && !inFlightRequestId) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = window.setTimeout(resolve, 6000)
    flushWaiters.push(() => {
      window.clearTimeout(timer)
      resolve()
    })
    if (!inFlightRequestId) {
      flushIdeaOps()
    }
  })
}

export function syncIdeasNow(): boolean {
  if (!canSyncIdeas()) return false
  if (ideaState.pendingOps.length > 0) {
    return flushIdeaOps()
  }
  ideaState.syncing = true
  clearSyncTimer()
  syncTimer = window.setTimeout(() => {
    ideaState.syncing = false
  }, 8000)
  const ok = sendRaw('idea:list')
  if (!ok) {
    clearSyncTimer()
    ideaState.syncing = false
  }
  return ok
}

export function initIdeaSync() {
  if (initialized) return
  initialized = true

  onRawMessage('idea:sync', (msg) => {
    clearSyncTimer()
    updateAiMeta(msg)
    const serverItems = Array.isArray(msg.items) ? (msg.items as IdeaItem[]) : []
    ideaState.items = applyPendingOpsToSnapshot(serverItems, ideaState.pendingOps)
    saveItems(ideaState.items)
    ideaState.syncing = Boolean(inFlightRequestId)
    ideaState.lastSyncedAt = Date.now()
  })

  onRawMessage('idea:ops-ack', (msg) => {
    const ackReqId = typeof msg.requestId === 'string' ? msg.requestId : ''
    if (ackReqId && ackReqId === inFlightRequestId) {
      clearSyncTimer()
      inFlightRequestId = ''
    }
    const applied = new Set(
      Array.isArray(msg.appliedOpIds)
        ? msg.appliedOpIds.filter((id: unknown): id is string => typeof id === 'string')
        : []
    )
    if (applied.size > 0) {
      ideaState.pendingOps = ideaState.pendingOps.filter((op) => !applied.has(op.opId))
      persistOps()
    }
    for (const id of applied) {
      inFlightOpIds.delete(id)
    }

    updateAiMeta(msg)
    const serverItems = Array.isArray(msg.items) ? (msg.items as IdeaItem[]) : []
    ideaState.items = applyPendingOpsToSnapshot(serverItems, ideaState.pendingOps)
    saveItems(ideaState.items)
    ideaState.lastSyncedAt = Date.now()

    if (!inFlightRequestId && ideaState.pendingOps.length > 0 && canSyncIdeas()) {
      flushIdeaOps()
    } else if (!inFlightRequestId) {
      ideaState.syncing = false
      resolveFlushWaiters()
    }
  })

  onRawMessage('idea:ai:chunk', (msg) => {
    if (!ideaState.aiLoading || msg.requestId !== ideaState.aiRequestId) return
    if (typeof msg.delta === 'string') {
      ideaState.aiDraft += msg.delta
    }
  })

  onRawMessage('idea:ai:done', (msg) => {
    if (msg.requestId !== ideaState.aiRequestId) return
    ideaState.aiLoading = false
    ideaState.aiMode = null
    ideaState.aiRequestId = ''
    if (typeof msg.error === 'string' && msg.error) {
      ideaState.aiError = msg.error
      return
    }
    ideaState.aiError = ''
  })

  watch(
    () => [wsClient.status, wsClient.capabilities.includes('idea-vault')] as const,
    ([status, hasCap]) => {
      if (status === 'connected' && hasCap) {
        syncIdeasNow()
      } else {
        clearSyncTimer()
        inFlightRequestId = ''
        inFlightOpIds.clear()
        ideaState.syncing = false
        resolveFlushWaiters()
        if (status !== 'connected') {
          ideaState.aiConfigured = false
          ideaState.aiModelName = ''
        }
        if (ideaState.aiLoading) {
          ideaState.aiLoading = false
          ideaState.aiMode = null
          ideaState.aiRequestId = ''
          ideaState.aiError = '桌面端连接已断开'
        }
      }
    },
    { immediate: true }
  )
}

export function addIdea(
  rawContent: string,
  options?: { status?: IdeaStatus; color?: IdeaColor }
): IdeaItem | null {
  const content = rawContent.trim()
  if (!content) return null
  const now = Date.now()
  const item: IdeaItem = {
    id: makeId('idea'),
    content,
    tags: extractIdeaTags(content),
    pinned: false,
    status: normalizeStatus(options?.status),
    color: normalizeColor(options?.color),
    createdAt: now,
    updatedAt: now
  }

  ideaState.items = sortIdeas([item, ...ideaState.items])
  saveItems(ideaState.items)
  enqueueOp({ opId: makeId('op'), kind: 'add', item })
  if (canSyncIdeas()) flushIdeaOps()
  return item
}

export function updateIdea(patch: IdeaUpdateInput): IdeaItem | null {
  const idx = ideaState.items.findIndex((item) => item.id === patch.id)
  if (idx === -1) return null
  const now = Date.now()
  const updated = applyPatchToItem(ideaState.items[idx], patch, now)
  ideaState.items = sortIdeas(ideaState.items.map((item, i) => (i === idx ? updated : item)))
  saveItems(ideaState.items)
  enqueueOp({ opId: makeId('op'), kind: 'update', patch: { ...patch }, updatedAt: now })
  if (canSyncIdeas()) flushIdeaOps()
  return updated
}

export function togglePinIdea(id: string) {
  const target = ideaState.items.find((item) => item.id === id)
  if (!target) return
  updateIdea({ id, pinned: !target.pinned })
}

export function removeIdea(id: string) {
  const prevLen = ideaState.items.length
  ideaState.items = ideaState.items.filter((item) => item.id !== id)
  if (ideaState.items.length === prevLen) return
  if (ideaState.activeTag && !ideaState.items.some((item) => item.tags.includes(ideaState.activeTag!))) {
    ideaState.activeTag = null
  }
  saveItems(ideaState.items)
  enqueueOp({ opId: makeId('op'), kind: 'delete', id })
  if (canSyncIdeas()) flushIdeaOps()
}

export async function captureIdeaFromClipboard(options?: {
  color?: IdeaColor
  status?: IdeaStatus
}): Promise<{ ok: boolean; empty?: boolean; item?: IdeaItem }> {
  let text = ''
  try {
    if (!navigator.clipboard?.readText) return { ok: false }
    text = await navigator.clipboard.readText()
  } catch {
    return { ok: false }
  }
  const trimmed = text.trim()
  if (!trimmed) return { ok: false, empty: true }
  const item = addIdea(trimmed, options)
  return item ? { ok: true, item } : { ok: false }
}

export async function exportIdeasMarkdown(
  list?: IdeaItem[]
): Promise<{ ok: boolean; empty?: boolean; mode?: 'shared' | 'downloaded' }> {
  const target = list && list.length > 0 ? list : ideaState.items
  if (target.length === 0) return { ok: false, empty: true }
  const md = buildIdeasMarkdown(target)
  const today = new Date()
  const fileName = `ideas-${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}.md`
  const mode = await shareMarkdownFile(fileName, md)
  return { ok: true, mode }
}

export function setIdeaActiveTag(tag: string | null) {
  ideaState.activeTag = ideaState.activeTag === tag ? null : tag
}

export function setIdeaActiveStatus(status: IdeaStatus | 'all') {
  ideaState.activeStatus = status
}

export function setIdeaActiveColor(color: IdeaColor | 'all') {
  ideaState.activeColor = ideaState.activeColor === color ? 'all' : color
}

export async function runIdeaAi(id: string, mode: IdeaAiMode) {
  if (!canSyncIdeas()) {
    ideaState.aiError = '请先连接支持随心记的电脑端后再调用桌面 AI'
    return
  }
  if (!ideaState.aiConfigured) {
    ideaState.aiError = '桌面端尚未配置 AI 模型，请在电脑端「AI 模型配置」中添加'
    return
  }
  if (ideaState.aiLoading) {
    abortIdeaAi()
  }

  ideaState.aiError = ''
  ideaState.aiDraft = ''
  ideaState.aiTargetId = id
  ideaState.aiMode = mode
  ideaState.aiLoading = true

  await waitForFlush()
  if (!ideaState.aiLoading || ideaState.aiTargetId !== id) return

  const requestId = makeId('ai')
  ideaState.aiRequestId = requestId
  const sent = sendRaw('idea:ai', { requestId, id, mode })
  if (!sent) {
    ideaState.aiLoading = false
    ideaState.aiMode = null
    ideaState.aiRequestId = ''
    ideaState.aiError = '发送 AI 请求失败，请检查桌面端连接'
  }
}

export function abortIdeaAi() {
  const reqId = ideaState.aiRequestId
  ideaState.aiLoading = false
  ideaState.aiMode = null
  ideaState.aiRequestId = ''
  if (reqId && canSyncIdeas()) {
    sendRaw('idea:ai:abort', { requestId: reqId })
  }
}
