import { reactive } from 'vue'
import { Capacitor, CapacitorHttp, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

export const CURRENT_VERSION = __APP_VERSION__
export const CURRENT_BUILD = __APP_BUILD__

const VERSION_JSON_URL =
  'https://github.com/tsukikosama/moyu-mobile/releases/latest/download/version.json'
const GITHUB_RELEASE_API =
  'https://api.github.com/repos/tsukikosama/moyu-mobile/releases/latest'
const DISMISSED_KEY = 'moyu_mobile_dismissed_update_v1'

export interface RemoteReleaseInfo {
  version: string
  build: number
  apkUrl: string
  releaseUrl: string
  notes: string
  publishedAt: string
}

interface AppUpdaterPlugin {
  downloadAndInstall(options: {
    url: string
    fileName?: string
  }): Promise<{ status: 'installing' | 'permission_required' }>
  addListener(
    eventName: 'downloadProgress',
    listenerFunc: (data: { progress: number; downloaded: number; total: number }) => void
  ): Promise<PluginListenerHandle>
}

const AppUpdater = registerPlugin<AppUpdaterPlugin>('AppUpdater')

export const updateState = reactive({
  checking: false,
  downloading: false,
  progress: 0,
  downloaded: 0,
  total: 0,
  available: false,
  latest: null as RemoteReleaseInfo | null,
  error: '',
  modalOpen: false
})

function parseSemver(ver: string): number[] {
  return ver
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0)
}

function withCacheBuster(url: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}t=${Date.now()}`
}

function parseVersionAndBuildFromText(text: string): { version?: string; build?: number } {
  const versionMatch = text.match(/\bv(\d+(?:\.\d+)+)\b/i)
  const buildMatch = text.match(/Build\s*#(\d+)/i)
  return {
    version: versionMatch?.[1],
    build: buildMatch ? Number.parseInt(buildMatch[1], 10) : undefined
  }
}

export function isNewerVersion(
  remoteVersion: string,
  remoteBuild: number,
  localVersion = CURRENT_VERSION,
  localBuild = CURRENT_BUILD
): boolean {
  const r = parseSemver(remoteVersion)
  const l = parseSemver(localVersion)
  const maxLen = Math.max(r.length, l.length, 3)
  for (let i = 0; i < maxLen; i++) {
    const rv = r[i] ?? 0
    const lv = l[i] ?? 0
    if (rv > lv) return true
    if (rv < lv) return false
  }
  return remoteBuild > localBuild
}

async function fetchJson(url: string): Promise<any> {
  if (Capacitor.isNativePlatform()) {
    const res = await CapacitorHttp.get({
      url,
      headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
      connectTimeout: 12000,
      readTimeout: 12000
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`HTTP ${res.status}`)
    }
    return typeof res.data === 'string' ? JSON.parse(res.data) : res.data
  }
  const res = await fetch(url, { cache: 'no-store', headers: { Accept: 'application/json' } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return res.json()
}

async function fetchLatestRelease(): Promise<RemoteReleaseInfo> {
  if (Capacitor.isNativePlatform()) {
    try {
      const data = await fetchJson(withCacheBuster(VERSION_JSON_URL))
      if (data && typeof data.version === 'string' && typeof data.apkUrl === 'string') {
        return {
          version: data.version,
          build: Number(data.build) || 0,
          apkUrl: data.apkUrl,
          releaseUrl:
            typeof data.releaseUrl === 'string'
              ? data.releaseUrl
              : 'https://github.com/tsukikosama/moyu-mobile/releases/latest',
          notes: typeof data.notes === 'string' ? data.notes : '',
          publishedAt: typeof data.publishedAt === 'string' ? data.publishedAt : ''
        }
      }
    } catch {
      // Fall through to GitHub Releases API
    }
  }
  const gh = await fetchJson(GITHUB_RELEASE_API)
  const apkAsset = Array.isArray(gh?.assets)
    ? gh.assets.find((a: any) => typeof a?.name === 'string' && a.name.endsWith('.apk'))
    : undefined
  const versionAsset = Array.isArray(gh?.assets)
    ? gh.assets.find((a: any) => a?.name === 'version.json')
    : undefined
  if (versionAsset?.browser_download_url && Capacitor.isNativePlatform()) {
    try {
      const vData = await fetchJson(withCacheBuster(versionAsset.browser_download_url))
      if (vData?.version && vData?.apkUrl) {
        return {
          version: String(vData.version),
          build: Number(vData.build) || 0,
          apkUrl: String(vData.apkUrl),
          releaseUrl: String(vData.releaseUrl || gh.html_url || ''),
          notes: String(vData.notes || gh.body || ''),
          publishedAt: String(vData.publishedAt || gh.published_at || '')
        }
      }
    } catch {
      // fallback below
    }
  }
  const tag = String(gh?.tag_name || CURRENT_VERSION)
  const parsed = parseVersionAndBuildFromText(`${gh?.name || ''}\n${gh?.body || ''}`)
  return {
    version: tag && tag !== 'latest' ? tag.replace(/^v/i, '') : parsed.version || CURRENT_VERSION,
    build: parsed.build ?? 0,
    apkUrl:
      apkAsset?.browser_download_url ||
      'https://github.com/tsukikosama/moyu-mobile/releases/latest/download/Moyu-Agent.apk',
    releaseUrl:
      typeof gh?.html_url === 'string'
        ? gh.html_url
        : 'https://github.com/tsukikosama/moyu-mobile/releases/latest',
    notes: typeof gh?.body === 'string' ? gh.body : '',
    publishedAt: typeof gh?.published_at === 'string' ? gh.published_at : ''
  }
}

export function getDismissedKey(): string {
  try {
    return localStorage.getItem(DISMISSED_KEY) ?? ''
  } catch {
    return ''
  }
}

export function dismissUpdate() {
  updateState.modalOpen = false
  if (updateState.latest) {
    try {
      localStorage.setItem(DISMISSED_KEY, `${updateState.latest.version}:${updateState.latest.build}`)
    } catch {
      // ignore
    }
  }
}

export async function checkForUpdates(silent = false): Promise<'available' | 'up_to_date' | 'error'> {
  if (updateState.checking) return updateState.available ? 'available' : 'up_to_date'
  updateState.checking = true
  updateState.error = ''
  try {
    const info = await fetchLatestRelease()
    updateState.latest = info
    const hasNew = isNewerVersion(info.version, info.build)
    updateState.available = hasNew
    if (hasNew) {
      const key = `${info.version}:${info.build}`
      if (!silent || getDismissedKey() !== key) {
        updateState.modalOpen = true
      }
      return 'available'
    }
    if (!silent) updateState.modalOpen = false
    return 'up_to_date'
  } catch (e) {
    updateState.error = e instanceof Error ? e.message : '检查更新失败'
    return 'error'
  } finally {
    updateState.checking = false
  }
}

export async function startDownloadAndInstall(): Promise<'installing' | 'permission_required' | 'browser' | 'error'> {
  const info = updateState.latest
  if (!info?.apkUrl) return 'error'
  if (!Capacitor.isNativePlatform()) {
    window.open(info.apkUrl, '_blank', 'noopener,noreferrer')
    return 'browser'
  }
  updateState.downloading = true
  updateState.progress = 0
  updateState.downloaded = 0
  updateState.total = 0
  updateState.error = ''
  let listener: PluginListenerHandle | undefined
  try {
    listener = await AppUpdater.addListener('downloadProgress', (data) => {
      updateState.progress = data.progress
      updateState.downloaded = data.downloaded
      updateState.total = data.total
    })
    const res = await AppUpdater.downloadAndInstall({
      url: info.apkUrl,
      fileName: 'Moyu-Agent.apk'
    })
    if (res.status === 'permission_required') {
      updateState.error = '请先在系统设置中允许「安装未知应用」，返回后再点击立即更新。'
      return 'permission_required'
    }
    updateState.modalOpen = false
    return 'installing'
  } catch (e) {
    updateState.error = e instanceof Error ? e.message : '下载更新失败'
    return 'error'
  } finally {
    updateState.downloading = false
    await listener?.remove().catch(() => {})
  }
}

export function openBrowserDownload() {
  const url =
    updateState.latest?.apkUrl ||
    'https://github.com/tsukikosama/moyu-mobile/releases/latest/download/Moyu-Agent.apk'
  window.open(url, '_blank', 'noopener,noreferrer')
}
