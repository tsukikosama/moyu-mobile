import { reactive, computed } from 'vue'
import { Capacitor } from '@capacitor/core'
import type { SavedHost } from '@/types/protocol'

const STORAGE_KEY = 'moyu_mobile_hosts_v1'
const ACTIVE_KEY = 'moyu_mobile_active_host_v1'
const CLIENT_ID_KEY = 'moyu_mobile_client_id_v1'
const DEVICE_NAME_KEY = 'moyu_mobile_device_name_v1'

const isIpOrLocalhost = (hostname: string) =>
  hostname === 'localhost' || /^(\d{1,3}\.){3}\d{1,3}$/.test(hostname)

const isEphemeralTunnelUrl = (url: string) => {
  try {
    return /\.trycloudflare\.com$/i.test(new URL(url).hostname)
  } catch {
    return false
  }
}

export function normalizeServerUrl(raw: string): string {
  let value = raw.trim().replace(/\/+$/, '')
  if (!value) return ''
  // Strip any hash fragment if user pasted full QR url
  const hashIdx = value.indexOf('#')
  if (hashIdx >= 0) value = value.slice(0, hashIdx).replace(/\/+$/, '')
  const hasProtocol = /^https?:\/\//i.test(value)
  if (!hasProtocol) {
    const authority = value.split('/')[0]
    const colonIdx = authority.lastIndexOf(':')
    const hostPart = colonIdx >= 0 ? authority.slice(0, colonIdx) : authority
    const portPart = colonIdx >= 0 ? authority.slice(colonIdx + 1) : ''
    const hasCustomNonTlsPort = Boolean(portPart && portPart !== '443')
    const useHttp = isIpOrLocalhost(hostPart) || hasCustomNonTlsPort
    value = (useHttp ? 'http://' : 'https://') + value
  }
  try {
    const parsed = new URL(value)
    if (parsed.protocol === 'http:' && !parsed.port && isIpOrLocalhost(parsed.hostname)) {
      parsed.port = '9527'
    }
    return parsed.origin
  } catch {
    return value
  }
}

function defaultDeviceName(): string {
  const platform = Capacitor.getPlatform()
  if (platform === 'android') return 'Android 手机'
  if (platform === 'ios') return 'iPhone'
  return '移动浏览器'
}

function mergeUrls(primary: string, fresh?: string[], previous?: string[]): string[] {
  const out: string[] = []
  const normalizedFresh = (fresh ?? []).map(normalizeServerUrl).filter(Boolean)
  const freshHasEphemeral = normalizedFresh.some(isEphemeralTunnelUrl)
  const push = (u: string) => {
    const normalized = normalizeServerUrl(u)
    if (normalized && !out.includes(normalized) && out.length < 6) out.push(normalized)
  }
  push(primary)
  for (const item of normalizedFresh) push(item)
  if (previous) {
    for (const item of previous) {
      const normalized = normalizeServerUrl(item)
      if (!normalized) continue
      if (freshHasEphemeral && isEphemeralTunnelUrl(normalized) && !normalizedFresh.includes(normalized)) {
        continue
      }
      push(normalized)
    }
  }
  return out
}

function loadClientId(): string {
  try {
    const existing = localStorage.getItem(CLIENT_ID_KEY)
    if (existing && existing.trim()) return existing.trim()
  } catch {
    // ignore
  }
  const generated = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  try {
    localStorage.setItem(CLIENT_ID_KEY, generated)
  } catch {
    // ignore
  }
  return generated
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
        ((typeof item.token === 'string' && Boolean(item.token)) || item.authExpired === true)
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

let cachedClientId = ''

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
  getClientId(): string {
    if (!cachedClientId) cachedClientId = loadClientId()
    return cachedClientId
  },
  getDeviceName(): string {
    try {
      const saved = localStorage.getItem(DEVICE_NAME_KEY)?.trim()
      if (saved) return saved.slice(0, 40)
    } catch {
      // ignore
    }
    return defaultDeviceName()
  },
  setDeviceName(name: string) {
    const trimmed = name.trim().slice(0, 40)
    try {
      if (trimmed) localStorage.setItem(DEVICE_NAME_KEY, trimmed)
      else localStorage.removeItem(DEVICE_NAME_KEY)
    } catch {
      // ignore
    }
  },
  findMatchingHost(rawUrl: string, hostId?: string): SavedHost | undefined {
    const url = rawUrl ? normalizeServerUrl(rawUrl) : ''
    if (hostId) {
      const byId = state.hosts.find((h) => h.hostId && h.hostId === hostId)
      if (byId) return byId
    }
    if (!url) return undefined
    return state.hosts.find((h) => h.url === url || (Array.isArray(h.urls) && h.urls.includes(url)))
  },
  upsertHost(input: {
    url: string
    token: string
    name?: string
    hostId?: string
    urls?: string[]
    deviceId?: string
  }): SavedHost {
    const url = normalizeServerUrl(input.url)
    const existing = this.findMatchingHost(url, input.hostId)
    if (existing) {
      existing.url = url
      existing.urls = mergeUrls(url, input.urls, existing.urls)
      existing.token = input.token
      existing.authExpired = false
      if (input.hostId) existing.hostId = input.hostId
      if (input.deviceId) existing.deviceId = input.deviceId
      if (!existing.customName && input.name && input.name.trim()) {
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
    const now = Date.now()
    const created: SavedHost = {
      id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
      ...(input.hostId ? { hostId: input.hostId } : {}),
      name: (input.name?.trim() || fallbackName).slice(0, 40),
      url,
      urls: mergeUrls(url, input.urls),
      token: input.token,
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
      pairedAt: now,
      lastConnected: now,
      authExpired: false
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
    host.customName = true
    persist()
  },
  updateHostUrl(id: string, newUrl: string) {
    const host = state.hosts.find((h) => h.id === id)
    if (!host) return
    const normalized = normalizeServerUrl(newUrl)
    if (!normalized) return
    host.url = normalized
    host.urls = mergeUrls(normalized, host.urls)
    persist()
  },
  removeHost(id: string) {
    state.hosts = state.hosts.filter((h) => h.id !== id)
    if (state.activeId === id) {
      state.activeId = state.hosts[0]?.id ?? ''
    }
    persist()
  },
  invalidateToken(url: string, hostId?: string) {
    const host = this.findMatchingHost(url, hostId)
    if (host) {
      host.token = ''
      host.authExpired = true
      if (state.activeId === host.id) state.activeId = ''
      persist()
    }
  },
  setActiveHost(id: string) {
    state.activeId = id
    persist()
  }
}
