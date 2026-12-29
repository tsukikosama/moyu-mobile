import { reactive, computed } from 'vue'
import type { SavedHost } from '@/types/protocol'

const STORAGE_KEY = 'moyu_mobile_hosts_v1'
const ACTIVE_KEY = 'moyu_mobile_active_host_v1'

export function normalizeServerUrl(raw: string): string {
  let value = raw.trim().replace(/\/+$/, '')
  if (!value) return ''
  // Strip any hash fragment if user pasted full QR url
  const hashIdx = value.indexOf('#')
  if (hashIdx >= 0) value = value.slice(0, hashIdx).replace(/\/+$/, '')
  if (!/^https?:\/\//i.test(value)) {
    value = 'http://' + value
  }
  try {
    const parsed = new URL(value)
    if (!parsed.port) {
      parsed.port = '9527'
    }
    return parsed.origin
  } catch {
    return value
  }
}

function loadHosts(): SavedHost[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter(
      (item): item is SavedHost =>
        item &&
        typeof item.id === 'string' &&
        typeof item.url === 'string' &&
        typeof item.token === 'string' &&
        Boolean(item.token)
    )
  } catch {
    return []
  }
}

function loadActiveId(): string {
  try {
    return localStorage.getItem(ACTIVE_KEY) ?? ''
  } catch {
    return ''
  }
}

const state = reactive<{ hosts: SavedHost[]; activeId: string }>({
  hosts: loadHosts(),
  activeId: loadActiveId()
})

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state.hosts))
    localStorage.setItem(ACTIVE_KEY, state.activeId)
  } catch {
    // Ignore storage quota errors
  }
}

export const hostStore = {
  get hosts(): SavedHost[] {
    return [...state.hosts].sort((a, b) => b.lastConnected - a.lastConnected)
  },
  get activeId(): string {
    return state.activeId
  },
  activeHost: computed(() => state.hosts.find((h) => h.id === state.activeId)),
  upsertHost(input: { url: string; token: string; name?: string }): SavedHost {
    const url = normalizeServerUrl(input.url)
    const existing = state.hosts.find((h) => h.url === url)
    if (existing) {
      existing.token = input.token
      if (input.name && input.name.trim()) {
        existing.name = input.name.trim().slice(0, 40)
      }
      existing.lastConnected = Date.now()
      state.activeId = existing.id
      persist()
      return existing
    }
    let fallbackName = url
    try {
      fallbackName = new URL(url).hostname
    } catch {
      // keep url
    }
    const created: SavedHost = {
      id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      name: (input.name?.trim() || fallbackName).slice(0, 40),
      url,
      token: input.token,
      lastConnected: Date.now()
    }
    state.hosts.push(created)
    state.activeId = created.id
    persist()
    return created
  },
  renameHost(id: string, name: string) {
    const host = state.hosts.find((h) => h.id === id)
    if (!host) return
    const trimmed = name.trim().slice(0, 40)
    if (!trimmed) return
    host.name = trimmed
    persist()
  },
  removeHost(id: string) {
    state.hosts = state.hosts.filter((h) => h.id !== id)
    if (state.activeId === id) {
      state.activeId = state.hosts[0]?.id ?? ''
    }
    persist()
  },
  invalidateToken(url: string) {
    const normalized = normalizeServerUrl(url)
    const host = state.hosts.find((h) => h.url === normalized)
    if (host) {
      state.hosts = state.hosts.filter((h) => h.id !== host.id)
      if (state.activeId === host.id) state.activeId = ''
      persist()
    }
  },
  setActiveHost(id: string) {
    state.activeId = id
    persist()
  }
}
