import { reactive } from 'vue'
import { Capacitor, CapacitorHttp } from '@capacitor/core'
import { CURRENT_VERSION, isNewerVersion, updateState } from './updater'

export interface ChangelogEntry {
  version: string
  title: string
  publishedAt: string
  notes: string
  url: string
  build?: number
}

export type ChangelogSource = 'remote' | 'cache' | 'bundled'

const RELEASES_URL = 'https://github.com/tsukikosama/moyu-mobile/releases'
const CHANGELOG_JSON_URL =
  'https://github.com/tsukikosama/moyu-mobile/releases/latest/download/changelog.json'
const CACHE_KEY = 'moyu_mobile_changelog_cache_v1'
const LAST_SEEN_VERSION_KEY = 'moyu_mobile_last_seen_version_v1'
const CACHE_TTL_MS = 15 * 60 * 1000

interface CachedChangelog {
  fetchedAt: number
  entries: ChangelogEntry[]
}

function normalizeVersion(ver: string): string {
  return ver.trim().replace(/^v/i, '')
}

function parseSemver(ver: string): number[] {
  return normalizeVersion(ver)
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0)
}

export function compareVersionsDesc(a: string, b: string): number {
  const pa = parseSemver(a)
  const pb = parseSemver(b)
  const len = Math.max(pa.length, pb.length, 3)
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0)
    if (diff !== 0) return diff
  }
  return 0
}

function getBundledEntries(): ChangelogEntry[] {
  if (typeof __APP_CHANGELOG__ === 'undefined' || !Array.isArray(__APP_CHANGELOG__)) {
    return []
  }
  return __APP_CHANGELOG__.map((item) => ({
    version: normalizeVersion(item.version),
    title: item.title || `v${normalizeVersion(item.version)}`,
    publishedAt: item.publishedAt || '',
    notes: item.notes || '',
    url: item.url || RELEASES_URL
  }))
}

function readCache(): CachedChangelog | null {
  try {
    const raw = localStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CachedChangelog
    if (!parsed || typeof parsed.fetchedAt !== 'number' || !Array.isArray(parsed.entries)) {
      return null
    }
    return parsed
  } catch {
    return null
  }
}

function writeCache(entries: ChangelogEntry[]) {
  try {
    const payload: CachedChangelog = {
      fetchedAt: Date.now(),
      entries
    }
    localStorage.setItem(CACHE_KEY, JSON.stringify(payload))
  } catch {
    // ignore storage quota errors
  }
}

function sanitizeEntries(raw: unknown): ChangelogEntry[] {
  if (!Array.isArray(raw)) return []
  const list: ChangelogEntry[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const version = typeof rec.version === 'string' ? normalizeVersion(rec.version) : ''
    if (!version) continue
    list.push({
      version,
      title: typeof rec.title === 'string' && rec.title.trim() ? rec.title.trim() : `v${version}`,
      publishedAt: typeof rec.publishedAt === 'string' ? rec.publishedAt : '',
      notes: typeof rec.notes === 'string' ? rec.notes.trim() : '',
      url: typeof rec.url === 'string' && rec.url.trim() ? rec.url.trim() : RELEASES_URL,
      build: typeof rec.build === 'number' ? rec.build : undefined
    })
  }
  return list
}

function mergeEntries(remote: ChangelogEntry[], bundled: ChangelogEntry[]): ChangelogEntry[] {
  const map = new Map<string, ChangelogEntry>()

  const upsert = (entry: ChangelogEntry, preferIncoming: boolean) => {
    const key = normalizeVersion(entry.version)
    if (!key) return
    const existing = map.get(key)
    if (!existing) {
      map.set(key, { ...entry, version: key })
      return
    }
    const existingNotes = existing.notes.trim()
    const incomingNotes = entry.notes.trim()
    const useIncomingNotes =
      !existingNotes ||
      (preferIncoming && incomingNotes.length >= existingNotes.length) ||
      incomingNotes.length > existingNotes.length + 20

    map.set(key, {
      version: key,
      title: preferIncoming && entry.title ? entry.title : existing.title || entry.title,
      publishedAt: existing.publishedAt || entry.publishedAt,
      notes: useIncomingNotes ? incomingNotes : existingNotes,
      url: preferIncoming && entry.url ? entry.url : existing.url || entry.url || RELEASES_URL,
      build: entry.build ?? existing.build
    })
  }

  for (const item of bundled) upsert(item, false)
  for (const item of remote) upsert(item, true)

  // Also include latest detected release from auto-updater if newer or richer
  if (updateState.latest?.version) {
    const latestVer = normalizeVersion(updateState.latest.version)
    upsert(
      {
        version: latestVer,
        title: `v${latestVer}`,
        publishedAt: updateState.latest.publishedAt || '',
        notes: updateState.latest.notes || '',
        url: updateState.latest.releaseUrl || RELEASES_URL,
        build: updateState.latest.build || undefined
      },
      true
    )
  }

  return Array.from(map.values()).sort((a, b) => compareVersionsDesc(a.version, b.version))
}

async function fetchRemoteChangelog(): Promise<ChangelogEntry[]> {
  const url = `${CHANGELOG_JSON_URL}?t=${Date.now()}`
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({
      url,
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      connectTimeout: 10000,
      readTimeout: 10000
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}`)
    }
    const data = typeof res.data === 'string' ? JSON.parse(res.data) : res.data
    return sanitizeEntries(data)
  }

  const res = await fetch(url, {
    cache: 'no-store',
    headers: { Accept: 'application/json' }
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return sanitizeEntries(await res.json())
}

const initialCache = readCache()
const initialBundled = getBundledEntries()

export const changelogState = reactive({
  open: false,
  loading: false,
  error: '',
  source: (initialCache?.entries.length ? 'cache' : 'bundled') as ChangelogSource,
  entries: mergeEntries(initialCache?.entries ?? [], initialBundled),
  justUpdated: false,
  highlightVersion: CURRENT_VERSION
})

export async function loadChangelog(force = false): Promise<void> {
  const bundled = getBundledEntries()
  const cached = readCache()

  if (!force && cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS && cached.entries.length) {
    changelogState.entries = mergeEntries(cached.entries, bundled)
    changelogState.source = 'cache'
    changelogState.error = ''
    return
  }

  if (changelogState.loading) return
  changelogState.loading = true
  changelogState.error = ''

  try {
    const remote = await fetchRemoteChangelog()
    if (remote.length) {
      writeCache(remote)
      changelogState.entries = mergeEntries(remote, bundled)
      changelogState.source = 'remote'
    } else {
      changelogState.entries = mergeEntries(cached?.entries ?? [], bundled)
      changelogState.source = cached?.entries.length ? 'cache' : 'bundled'
    }
  } catch (e) {
    changelogState.entries = mergeEntries(cached?.entries ?? [], bundled)
    changelogState.source = cached?.entries.length ? 'cache' : 'bundled'
    if (force) {
      changelogState.error = e instanceof Error ? e.message : '拉取在线更新日志失败，当前显示本地记录'
    }
  } finally {
    changelogState.loading = false
  }
}

export function markCurrentVersionSeen() {
  try {
    localStorage.setItem(LAST_SEEN_VERSION_KEY, normalizeVersion(CURRENT_VERSION))
  } catch {
    // ignore
  }
}

export function openChangelog(options?: {
  highlightVersion?: string
  justUpdated?: boolean
  forceRefresh?: boolean
}) {
  changelogState.highlightVersion = normalizeVersion(options?.highlightVersion || CURRENT_VERSION)
  changelogState.justUpdated = Boolean(options?.justUpdated)
  changelogState.error = ''
  changelogState.entries = mergeEntries(readCache()?.entries ?? [], getBundledEntries())
  changelogState.open = true
  void loadChangelog(Boolean(options?.forceRefresh))
}

export function closeChangelog() {
  changelogState.open = false
  changelogState.justUpdated = false
  markCurrentVersionSeen()
}

export function checkJustUpdatedOnLaunch() {
  try {
    const current = normalizeVersion(CURRENT_VERSION)
    const lastSeen = localStorage.getItem(LAST_SEEN_VERSION_KEY)
    if (!lastSeen) {
      localStorage.setItem(LAST_SEEN_VERSION_KEY, current)
      return
    }
    if (isNewerVersion(current, 0, lastSeen, 0)) {
      openChangelog({
        highlightVersion: current,
        justUpdated: true,
        forceRefresh: false
      })
    }
  } catch {
    // ignore storage errors
  }
}

export function openReleasesPage(url?: string) {
  window.open(url || RELEASES_URL, '_blank', 'noopener,noreferrer')
}
