import { reactive } from 'vue'
import { Capacitor } from '@capacitor/core'
import { App } from '@capacitor/app'
import type {
  MobileDecide,
  MobileDetail,
  MobileNotifyPayload,
  MobileNotifyStatus,
  MobileSend,
  MobileState,
  SavedHost
} from '@/types/protocol'
import { hostStore, normalizeServerUrl } from './hostStore'

export type ConnectionStatus =
  | 'idle'
  | 'connecting'
  | 'pending'
  | 'connected'
  | 'reconnecting'
  | 'error'

function wsUrlFromHttp(httpUrl: string): string {
  const parsed = new URL(httpUrl)
  const proto = parsed.protocol === 'https:' ? 'wss:' : 'ws:'
  return `${proto}//${parsed.host}/ws`
}

export interface PingResult {
  ok: boolean
  hostId?: string
  hostName?: string
  url?: string
  urls?: string[]
  version?: number
}

export async function pingServer(rawUrl: string): Promise<PingResult> {
  const url = normalizeServerUrl(rawUrl)
  if (!url) return { ok: false }
  const isNgrok = /ngrok/i.test(url)

  const attempt = async (skipNgrokWarning: boolean): Promise<{ res?: Response; data?: any; nonJson?: boolean }> => {
    const controller = new AbortController()
    const timer = window.setTimeout(() => controller.abort(), 4000)
    try {
      const headers: Record<string, string> = { Accept: 'application/json' }
      if (skipNgrokWarning) {
        headers['ngrok-skip-browser-warning'] = 'true'
      }
      const res = await fetch(`${url}/api/ping`, {
        method: 'GET',
        headers,
        cache: 'no-store',
        signal: controller.signal
      })
      if (!res.ok) return { res }
      const contentType = res.headers.get('content-type') ?? ''
      if (contentType && !/application\/json/i.test(contentType)) {
        return { res, nonJson: true }
      }
      try {
        const data = await res.json()
        return { res, data }
      } catch {
        return { res, nonJson: true }
      }
    } finally {
      window.clearTimeout(timer)
    }
  }

  try {
    let result = await attempt(isNgrok)
    if (result.nonJson && !isNgrok) {
      result = await attempt(true)
    }
    const data = result.data
    if (result.res?.ok && data?.ok) {
      return {
        ok: true,
        hostId: typeof data.hostId === 'string' && data.hostId ? data.hostId : undefined,
        hostName: typeof data.hostName === 'string' ? data.hostName : undefined,
        url: typeof data.url === 'string' ? data.url : url,
        urls: Array.isArray(data.urls)
          ? data.urls.filter((u: unknown): u is string => typeof u === 'string' && Boolean(u))
          : undefined,
        version: typeof data.version === 'number' ? data.version : 1
      }
    }
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

export const wsClient = reactive({
  status: 'idle' as ConnectionStatus,
  hostId: '',
  hostUrl: '',
  hostName: '',
  connectingHostId: '',
  connectingHostName: '',
  capabilities: [] as string[],
  pendingDeviceId: '',
  notice: '',
  error: '',
  appState: undefined as MobileState | undefined,
  detail: undefined as MobileDetail | undefined,
  sending: false,
  deciding: false
})

type RawMessageHandler = (msg: Record<string, any>) => void
const rawListeners = new Map<string, Set<RawMessageHandler>>()

export function onRawMessage(type: string, handler: RawMessageHandler): () => void {
  let set = rawListeners.get(type)
  if (!set) {
    set = new Set()
    rawListeners.set(type, set)
  }
  set.add(handler)
  return () => {
    set?.delete(handler)
  }
}

export function sendRaw(type: string, payload: Record<string, unknown> = {}): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN || wsClient.status !== 'connected') {
    return false
  }
  socket.send(JSON.stringify({ ...payload, type }))
  return true
}

type EventListenerMap = {
  sent: (id: string) => void
  decided: (id: string, action: string) => void
  error: (text: string) => void
  state: (state: MobileState, detail?: MobileDetail) => void
  notify: (payload: MobileNotifyPayload) => void
}

const listeners: { [K in keyof EventListenerMap]: Set<EventListenerMap[K]> } = {
  sent: new Set(),
  decided: new Set(),
  error: new Set(),
  state: new Set(),
  notify: new Set()
}

export function onWsEvent<K extends keyof EventListenerMap>(
  event: K,
  fn: EventListenerMap[K]
): () => void {
  listeners[event].add(fn)
  return () => listeners[event].delete(fn)
}

const CONNECT_TIMEOUT_MS = 8000
const HEARTBEAT_INTERVAL_MS = 15000
const PONG_TIMEOUT_MS = 4000
const RESUME_PING_TIMEOUT_MS = 2500

let socket: WebSocket | undefined
let retryTimer: number | undefined
let connectTimer: number | undefined
let heartbeatTimer: number | undefined
let pongTimer: number | undefined
let retryAttempt = 0
let intentionalClose = false
let currentPairKey = ''
let currentToken = ''
let currentHostId = ''
let candidateUrls: string[] = []
let candidateIdx = 0
let watchedJobId = ''
let lifecycleBound = false
let appActive = typeof document === 'undefined' ? true : !document.hidden
let lastResumeAt = 0

function clearRetry() {
  if (retryTimer !== undefined) {
    window.clearTimeout(retryTimer)
    retryTimer = undefined
  }
}

function clearConnectTimer() {
  if (connectTimer !== undefined) {
    window.clearTimeout(connectTimer)
    connectTimer = undefined
  }
}

function clearHeartbeat() {
  if (heartbeatTimer !== undefined) {
    window.clearInterval(heartbeatTimer)
    heartbeatTimer = undefined
  }
  if (pongTimer !== undefined) {
    window.clearTimeout(pongTimer)
    pongTimer = undefined
  }
}

function clearAllTimers() {
  clearRetry()
  clearConnectTimer()
  clearHeartbeat()
}

function detachAndClose(ws: WebSocket | undefined) {
  if (!ws) return
  ws.onopen = null
  ws.onmessage = null
  ws.onerror = null
  ws.onclose = null
  if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
    ws.close()
  }
}

function scheduleRetry(url: string) {
  clearRetry()
  if (intentionalClose || !currentToken) return
  if (!appActive || document.hidden) {
    wsClient.status = 'reconnecting'
    wsClient.notice = '连接已暂停，返回应用后自动重连…'
    return
  }
  let targetUrl = url
  const hasMultiple = candidateUrls.length > 1
  if (hasMultiple) {
    candidateIdx = (candidateIdx + 1) % candidateUrls.length
    targetUrl = candidateUrls[candidateIdx]
  }
  retryAttempt = Math.min(retryAttempt + 1, 4)
  const fastSwitch = hasMultiple && retryAttempt < candidateUrls.length
  const delay = fastSwitch ? 300 : Math.min(2000 * Math.pow(1.6, retryAttempt - 1), 8000)
  wsClient.status = 'reconnecting'
  wsClient.notice = fastSwitch
    ? '正在切换备用地址重连…'
    : `连接中断，${Math.round(delay / 1000)} 秒后自动重连…`
  retryTimer = window.setTimeout(() => openSocket(targetUrl, '', currentToken), delay)
}

function sendPing(timeoutMs: number) {
  if (!socket || socket.readyState !== WebSocket.OPEN || wsClient.status !== 'connected') return
  if (pongTimer !== undefined) {
    window.clearTimeout(pongTimer)
    pongTimer = undefined
  }
  try {
    socket.send(JSON.stringify({ type: 'ping' }))
  } catch {
    reconnectNow()
    return
  }
  pongTimer = window.setTimeout(() => {
    pongTimer = undefined
    reconnectNow()
  }, timeoutMs)
}

function startHeartbeat() {
  clearHeartbeat()
  if (!wsClient.capabilities.includes('ping')) return
  heartbeatTimer = window.setInterval(() => {
    if (!appActive || document.hidden) return
    sendPing(PONG_TIMEOUT_MS)
  }, HEARTBEAT_INTERVAL_MS)
}

export function reconnectNow() {
  if (intentionalClose || !wsClient.hostUrl || !currentToken) return
  clearAllTimers()
  retryAttempt = 0
  openSocket(wsClient.hostUrl, '', currentToken)
}

function bindLifecycle() {
  if (lifecycleBound) return
  lifecycleBound = true
  const onBackground = () => {
    appActive = false
    clearRetry()
  }
  const tryResume = () => {
    appActive = true
    if (intentionalClose || !wsClient.hostUrl || !currentToken) return
    const now = Date.now()
    if (now - lastResumeAt < 500) return
    lastResumeAt = now
    if (!socket || socket.readyState !== WebSocket.OPEN || wsClient.status !== 'connected') {
      reconnectNow()
      return
    }
    if (wsClient.capabilities.includes('ping')) {
      sendPing(RESUME_PING_TIMEOUT_MS)
    } else {
      reconnectNow()
    }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) onBackground()
    else tryResume()
  })
  window.addEventListener('online', () => {
    if (appActive && !document.hidden) tryResume()
  })
  if (Capacitor.isNativePlatform()) {
    void App.addListener('appStateChange', ({ isActive }) => {
      if (isActive) tryResume()
      else onBackground()
    })
  }
}

function openSocket(rawUrl: string, pairKey: string, token: string) {
  bindLifecycle()
  clearAllTimers()
  intentionalClose = false
  const url = normalizeServerUrl(rawUrl)
  wsClient.hostUrl = url
  currentPairKey = pairKey
  currentToken = token
  wsClient.error = ''
  if (socket) {
    const old = socket
    socket = undefined
    detachAndClose(old)
  }

  wsClient.status = retryAttempt > 0 ? 'reconnecting' : 'connecting'
  wsClient.notice = retryAttempt > 0 ? '连接中断，正在重连…' : '正在连接电脑…'

  let ws: WebSocket
  try {
    ws = new WebSocket(wsUrlFromHttp(url))
  } catch (e) {
    wsClient.status = 'error'
    wsClient.error = '服务器地址无效'
    wsClient.notice = ''
    return
  }
  socket = ws

  const timeoutMs = candidateUrls.length > 1 && retryAttempt < candidateUrls.length ? 4000 : CONNECT_TIMEOUT_MS
  connectTimer = window.setTimeout(() => {
    connectTimer = undefined
    if (socket !== ws) return
    socket = undefined
    detachAndClose(ws)
    if (currentPairKey && !currentToken) {
      currentPairKey = ''
      wsClient.status = 'error'
      wsClient.notice = ''
      wsClient.error = '连接超时，请确认电脑端已开启服务及网络 / 公网穿透正常。'
      return
    }
    scheduleRetry(url)
  }, timeoutMs)

  ws.onopen = () => {
    if (socket !== ws) return
    ws.send(
      JSON.stringify({
        type: currentPairKey ? 'pair' : 'auth',
        key: currentPairKey || currentToken,
        name: hostStore.getDeviceName(),
        clientId: hostStore.getClientId(),
        platform: Capacitor.getPlatform()
      })
    )
  }

  let authedOnThisSocket = false

  ws.onmessage = (event) => {
    if (socket !== ws) return
    let msg: Record<string, any>
    try {
      msg = JSON.parse(event.data)
    } catch {
      return
    }
    if (pongTimer !== undefined) {
      window.clearTimeout(pongTimer)
      pongTimer = undefined
    }
    if (msg.type === 'pong') {
      return
    }
    if (msg.type === 'pending') {
      clearConnectTimer()
      currentPairKey = ''
      currentToken = ''
      wsClient.pendingDeviceId = String(msg.id ?? '')
      if (typeof msg.hostName === 'string' && msg.hostName) wsClient.hostName = msg.hostName
      wsClient.status = 'pending'
      wsClient.notice = `请在电脑上核对设备码 ${wsClient.pendingDeviceId} 并允许访问`
      return
    }
    if (msg.type === 'state') {
      clearConnectTimer()
      authedOnThisSocket = true
      const wasOffline = wsClient.status !== 'connected'
      retryAttempt = 0
      currentPairKey = ''
      wsClient.status = 'connected'
      wsClient.pendingDeviceId = ''
      wsClient.notice = ''
      if (typeof msg.hostId === 'string' && msg.hostId) {
        currentHostId = msg.hostId
        wsClient.hostId = msg.hostId
      }
      if (typeof msg.hostName === 'string' && msg.hostName) {
        wsClient.hostName = msg.hostName
      }
      if (Array.isArray(msg.capabilities)) {
        wsClient.capabilities = msg.capabilities.filter((c): c is string => typeof c === 'string')
      }
      const msgUrls = Array.isArray(msg.urls)
        ? msg.urls.filter((u: unknown): u is string => typeof u === 'string' && Boolean(u))
        : undefined
      const tokenToSave = typeof msg.token === 'string' && msg.token ? msg.token : currentToken
      if (tokenToSave) {
        currentToken = tokenToSave
        const saved = hostStore.upsertHost({
          url,
          token: tokenToSave,
          name: wsClient.hostName || undefined,
          hostId: wsClient.hostId || undefined,
          urls: msgUrls,
          deviceId: typeof msg.deviceId === 'string' && msg.deviceId ? msg.deviceId : undefined
        })
        wsClient.connectingHostId = saved.id
        wsClient.connectingHostName = saved.name
        candidateUrls = saved.urls?.length ? [...saved.urls] : [url]
        candidateIdx = Math.max(0, candidateUrls.indexOf(url))
      }
      wsClient.appState = msg.state as MobileState
      wsClient.detail =
        msg.detail && msg.detail.id === watchedJobId ? (msg.detail as MobileDetail) : undefined
      if (wasOffline && watchedJobId) {
        ws.send(JSON.stringify({ type: 'watch', job: watchedJobId }))
      }
      startHeartbeat()
      listeners.state.forEach((fn) => fn(msg.state, wsClient.detail))
      return
    }
    if (msg.type === 'output' && wsClient.detail && wsClient.detail.id === msg.id) {
      wsClient.detail.output = String(msg.output ?? '')
      return
    }
    if (msg.type === 'sent') {
      wsClient.sending = false
      listeners.sent.forEach((fn) => fn(String(msg.id ?? '')))
      return
    }
    if (msg.type === 'decided') {
      wsClient.deciding = false
      listeners.decided.forEach((fn) => fn(String(msg.id ?? ''), String(msg.action ?? '')))
      return
    }
    if (msg.type === 'notify') {
      const payload: MobileNotifyPayload = {
        taskId: String(msg.taskId ?? ''),
        spaceId: typeof msg.spaceId === 'string' && msg.spaceId ? msg.spaceId : undefined,
        status: (typeof msg.status === 'string' ? msg.status : 'chat') as MobileNotifyStatus,
        isChat: Boolean(msg.isChat),
        title: String(msg.title ?? 'Moyu Agent'),
        body: String(msg.body ?? ''),
        at: typeof msg.at === 'number' ? msg.at : Date.now()
      }
      listeners.notify.forEach((fn) => fn(payload))
      return
    }
    if (msg.type === 'error') {
      wsClient.sending = false
      wsClient.deciding = false
      const text = String(msg.text ?? '操作失败')
      wsClient.error = text
      listeners.error.forEach((fn) => fn(text))
      return
    }
    if (typeof msg.type === 'string') {
      rawListeners.get(msg.type)?.forEach((fn) => fn(msg))
    }
  }

  ws.onclose = (event) => {
    if (socket !== ws) return
    socket = undefined
    clearConnectTimer()
    clearHeartbeat()
    const wasSending = wsClient.sending
    wsClient.sending = false
    wsClient.deciding = false
    if (wasSending) {
      wsClient.error = '连接中断，请检查会话记录后再决定是否重发。'
    }
    if (intentionalClose) {
      wsClient.status = 'idle'
      return
    }
    if (event.code === 4002) {
      if (currentToken) scheduleRetry(url)
      return
    }
    if (event.code === 4003 || (event.code === 4001 && currentToken && !authedOnThisSocket)) {
      hostStore.invalidateToken(url, currentHostId || undefined)
      currentToken = ''
      currentPairKey = ''
      currentHostId = ''
      candidateUrls = []
      candidateIdx = 0
      wsClient.connectingHostId = ''
      wsClient.connectingHostName = ''
      wsClient.pendingDeviceId = ''
      wsClient.appState = undefined
      wsClient.detail = undefined
      wsClient.status = 'error'
      wsClient.error = wsClient.error || '授权已失效或已被电脑端撤销，请重新配对。'
      return
    }
    if ((event.code === 4001 && currentPairKey) || (!currentToken && !currentPairKey)) {
      currentToken = ''
      currentPairKey = ''
      wsClient.connectingHostId = ''
      wsClient.connectingHostName = ''
      wsClient.pendingDeviceId = ''
      wsClient.appState = undefined
      wsClient.detail = undefined
      wsClient.status = 'error'
      wsClient.error = wsClient.error || '配对码无效或已过期，请在电脑端刷新后重试。'
      return
    }
    scheduleRetry(url)
  }

  ws.onerror = () => {
    // Handled by onclose
  }
}

export function connectWithPair(rawUrl: string, pairKey: string) {
  retryAttempt = 0
  watchedJobId = ''
  currentHostId = ''
  candidateUrls = [normalizeServerUrl(rawUrl)]
  candidateIdx = 0
  wsClient.connectingHostId = ''
  wsClient.connectingHostName = ''
  wsClient.appState = undefined
  wsClient.detail = undefined
  openSocket(rawUrl, pairKey.trim().replace(/\s+/g, ''), '')
}

export function connectWithHost(host: SavedHost, preferredUrl?: string): boolean {
  if (!host.token || host.authExpired) {
    return false
  }
  retryAttempt = 0
  watchedJobId = ''
  currentHostId = host.hostId ?? ''
  const ordered = [preferredUrl ?? '', host.url, ...(host.urls ?? [])]
    .filter(Boolean)
    .map(normalizeServerUrl)
    .filter(Boolean)
  candidateUrls = Array.from(new Set(ordered))
  const startUrl = candidateUrls[0] || host.url
  candidateIdx = 0
  wsClient.hostId = host.hostId ?? ''
  wsClient.hostName = host.name
  wsClient.connectingHostId = host.id
  wsClient.connectingHostName = host.name
  wsClient.appState = undefined
  wsClient.detail = undefined
  hostStore.setActiveHost(host.id)
  openSocket(startUrl, '', host.token)
  return true
}

export function connectDirectToUrl(rawUrl: string, host: SavedHost): boolean {
  if (!host.token || host.authExpired) {
    return false
  }
  const normalized = normalizeServerUrl(rawUrl)
  retryAttempt = 0
  watchedJobId = ''
  currentHostId = host.hostId ?? ''
  candidateUrls = Array.from(new Set([normalized, host.url, ...(host.urls ?? [])].map(normalizeServerUrl).filter(Boolean)))
  candidateIdx = 0
  wsClient.hostId = host.hostId ?? ''
  wsClient.hostName = host.name
  wsClient.connectingHostId = host.id
  wsClient.connectingHostName = host.name
  wsClient.appState = undefined
  wsClient.detail = undefined
  hostStore.setActiveHost(host.id)
  openSocket(normalized, '', host.token)
  return true
}

export function disconnect() {
  intentionalClose = true
  clearAllTimers()
  if (socket) {
    const old = socket
    socket = undefined
    detachAndClose(old)
  }
  currentPairKey = ''
  currentToken = ''
  currentHostId = ''
  candidateUrls = []
  candidateIdx = 0
  watchedJobId = ''
  wsClient.status = 'idle'
  wsClient.hostId = ''
  wsClient.connectingHostId = ''
  wsClient.connectingHostName = ''
  wsClient.capabilities = []
  wsClient.pendingDeviceId = ''
  wsClient.notice = ''
  wsClient.error = ''
  wsClient.appState = undefined
  wsClient.detail = undefined
  wsClient.sending = false
  wsClient.deciding = false
}

export function watchJob(id: string) {
  watchedJobId = id
  wsClient.detail = undefined
  if (socket?.readyState === WebSocket.OPEN && wsClient.status === 'connected') {
    socket.send(JSON.stringify({ type: 'watch', job: id }))
  }
}

export function sendMessage(payload: Omit<MobileSend, 'type'>): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN || wsClient.status !== 'connected' || wsClient.sending) {
    return false
  }
  wsClient.sending = true
  wsClient.error = ''
  socket.send(JSON.stringify({ type: 'send', ...payload } satisfies MobileSend))
  return true
}

export function decideJob(payload: Omit<MobileDecide, 'type'>): boolean {
  if (!socket || socket.readyState !== WebSocket.OPEN || wsClient.status !== 'connected' || wsClient.deciding) {
    return false
  }
  wsClient.deciding = true
  wsClient.error = ''
  socket.send(JSON.stringify({ type: 'decide', ...payload } satisfies MobileDecide))
  return true
}
