import { reactive } from 'vue'
import { Capacitor } from '@capacitor/core'
import { App } from '@capacitor/app'
import type {
  MobileAttachment,
  MobileDecide,
  MobileDetail,
  MobileNotifyPayload,
  MobileNotifyStatus,
  MobileSend,
  MobileState,
  SavedHost
} from '@/types/protocol'
import { hostStore, normalizeServerUrl } from './hostStore'
import {
  isNativeKeepAliveActive,
  KeepAliveWs,
  keepAliveState,
  refreshBatteryOptimizationStatus,
  setKeepAliveEnabledPreference
} from './keepAliveService'
import { notifyState } from './notificationService'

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
  reconnectingGrace: false,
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

function sendFrame(payload: string): boolean {
  if (wsClient.status !== 'connected') {
    return false
  }
  if (usingNativeTransport) {
    void KeepAliveWs.send({ data: payload })
      .then((res) => {
        if (res && res.ok === false) {
          if (wsClient.sending) {
            wsClient.sending = false
            wsClient.error = '连接已断开，正在重连，请稍后重试。'
          }
          if (wsClient.deciding) {
            wsClient.deciding = false
          }
        }
      })
      .catch(() => {})
    return true
  }
  if (!socket || socket.readyState !== WebSocket.OPEN) {
    return false
  }
  socket.send(payload)
  return true
}

export function sendRaw(type: string, payload: Record<string, unknown> = {}): boolean {
  return sendFrame(JSON.stringify({ ...payload, type }))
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
const RECONNECT_GRACE_MS = 2800

let socket: WebSocket | undefined
let usingNativeTransport = false
let nativeListenersBound = false
let retryTimer: number | undefined
let connectTimer: number | undefined
let heartbeatTimer: number | undefined
let pongTimer: number | undefined
let pongDeadline = 0
let graceTimer: number | undefined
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
const seenNotifyIds = new Set<string>()

function startGracePeriod() {
  if (graceTimer !== undefined) {
    window.clearTimeout(graceTimer)
  }
  wsClient.reconnectingGrace = true
  graceTimer = window.setTimeout(() => {
    graceTimer = undefined
    wsClient.reconnectingGrace = false
  }, RECONNECT_GRACE_MS)
}

function clearGracePeriod() {
  if (graceTimer !== undefined) {
    window.clearTimeout(graceTimer)
    graceTimer = undefined
  }
  wsClient.reconnectingGrace = false
}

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
  pongDeadline = 0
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

function handleIncomingPayload(
  rawData: string,
  url: string,
  onAuthed?: () => void
) {
  let msg: Record<string, any>
  try {
    msg = JSON.parse(rawData)
  } catch {
    return
  }
  if (pongTimer !== undefined) {
    window.clearTimeout(pongTimer)
    pongTimer = undefined
  }
  pongDeadline = 0
  if (msg.type === 'pong') {
    return
  }
  if (msg.type === 'pending') {
    clearConnectTimer()
    clearGracePeriod()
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
    clearGracePeriod()
    onAuthed?.()
    const wasOffline = wsClient.status !== 'connected'
    retryAttempt = 0
    currentPairKey = ''
    wsClient.status = 'connected'
    wsClient.pendingDeviceId = ''
    wsClient.notice = ''
    wsClient.error = ''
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
    const effectiveUrl = url || wsClient.hostUrl
    const tokenToSave = typeof msg.token === 'string' && msg.token ? msg.token : currentToken
    if (tokenToSave && effectiveUrl) {
      currentToken = tokenToSave
      const saved = hostStore.upsertHost({
        url: effectiveUrl,
        token: tokenToSave,
        name: wsClient.hostName || undefined,
        hostId: wsClient.hostId || undefined,
        urls: msgUrls,
        deviceId: typeof msg.deviceId === 'string' && msg.deviceId ? msg.deviceId : undefined
      })
      wsClient.connectingHostId = saved.id
      wsClient.connectingHostName = saved.name
      candidateUrls = saved.urls?.length ? [...saved.urls] : [effectiveUrl]
      candidateIdx = Math.max(0, candidateUrls.indexOf(effectiveUrl))
    }
    wsClient.appState = msg.state as MobileState
    wsClient.detail =
      msg.detail && msg.detail.id === watchedJobId ? (msg.detail as MobileDetail) : undefined
    if (wasOffline && watchedJobId) {
      sendFrame(JSON.stringify({ type: 'watch', job: watchedJobId }))
    }
    if (!usingNativeTransport) {
      startHeartbeat()
    }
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
    const id = typeof msg.id === 'string' && msg.id ? msg.id : undefined
    if (id) {
      sendFrame(JSON.stringify({ type: 'notify:ack', ids: [id] }))
      if (seenNotifyIds.has(id)) return
      seenNotifyIds.add(id)
      if (seenNotifyIds.size > 200) {
        const oldest = seenNotifyIds.values().next().value
        if (oldest) seenNotifyIds.delete(oldest)
      }
    }
    const payload: MobileNotifyPayload = {
      id,
      taskId: String(msg.taskId ?? ''),
      spaceId: typeof msg.spaceId === 'string' && msg.spaceId ? msg.spaceId : undefined,
      status: (typeof msg.status === 'string' ? msg.status : 'chat') as MobileNotifyStatus,
      isChat: Boolean(msg.isChat),
      title: String(msg.title ?? 'Moyu Agent'),
      body: String(msg.body ?? ''),
      at: typeof msg.at === 'number' ? msg.at : Date.now(),
      replay: Boolean(msg.replay)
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

function handleTerminalAuthFailure(message: string, invalidate: boolean) {
  clearGracePeriod()
  if (invalidate && wsClient.hostUrl) {
    hostStore.invalidateToken(wsClient.hostUrl, currentHostId || undefined)
  }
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
  wsClient.error = wsClient.error || message
  wsClient.notice = ''
}

function ensureNativeListeners() {
  if (nativeListenersBound || !keepAliveState.supported) return
  nativeListenersBound = true

  void KeepAliveWs.addListener('wsStatus', (ev) => {
    if (!usingNativeTransport) return
    const nextStatus = ev.status as ConnectionStatus
    keepAliveState.serviceRunning = nextStatus !== 'idle' && nextStatus !== 'error'
    keepAliveState.serviceStatus = nextStatus || 'idle'
    if (ev.hostUrl) wsClient.hostUrl = ev.hostUrl
    if (ev.hostName) wsClient.hostName = ev.hostName

    if (nextStatus === 'reconnecting' || nextStatus === 'connecting') {
      if (nextStatus === 'reconnecting') {
        const wasSending = wsClient.sending
        wsClient.sending = false
        wsClient.deciding = false
        if (wasSending) {
          wsClient.error = '连接中断，请检查会话记录后再决定是否重发。'
        }
      }
      if (wsClient.status === 'connected' || wsClient.appState) {
        startGracePeriod()
      }
      wsClient.status = nextStatus
      wsClient.notice = ev.notice || ''
      if (nextStatus === 'connecting') {
        wsClient.error = ''
      }
      return
    }
    if (nextStatus === 'connected') {
      clearGracePeriod()
      wsClient.status = 'connected'
      wsClient.notice = ''
      wsClient.error = ''
      return
    }
    if (nextStatus === 'pending') {
      clearGracePeriod()
      wsClient.status = 'pending'
      wsClient.notice = ev.notice || ''
      return
    }
    if (nextStatus === 'error') {
      clearGracePeriod()
      wsClient.sending = false
      wsClient.deciding = false
      wsClient.status = 'error'
      wsClient.notice = ''
      if (ev.error) wsClient.error = ev.error
      return
    }
    if (nextStatus === 'idle') {
      clearGracePeriod()
      wsClient.sending = false
      wsClient.deciding = false
      wsClient.status = 'idle'
      wsClient.notice = ''
    }
  })

  void KeepAliveWs.addListener('wsMessage', (ev) => {
    if (!usingNativeTransport || !ev?.data) return
    handleIncomingPayload(ev.data, wsClient.hostUrl)
  })

  void KeepAliveWs.addListener('wsClose', (ev) => {
    if (!usingNativeTransport) return
    keepAliveState.serviceRunning = false
    keepAliveState.serviceStatus = 'idle'
    const wasSending = wsClient.sending
    wsClient.sending = false
    wsClient.deciding = false

    if (ev.userInitiated || ev.code === 4999) {
      // User clicked "断开连接" in the persistent notification bar
      intentionalClose = true
      usingNativeTransport = false
      clearGracePeriod()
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
      return
    }

    if (wasSending) {
      wsClient.error = '连接中断，请检查会话记录后再决定是否重发。'
    }
    if (ev.code === 4003 || (ev.code === 4001 && currentToken && !ev.wasAuthed)) {
      usingNativeTransport = false
      handleTerminalAuthFailure('授权已失效或已被电脑端撤销，请重新配对。', true)
      return
    }
    if ((ev.code === 4001 && currentPairKey) || (!currentToken && !currentPairKey)) {
      usingNativeTransport = false
      handleTerminalAuthFailure('配对码无效或已过期，请在电脑端刷新后重试。', false)
    }
  })
}

async function syncNativeSnapshotOnResume() {
  if (!usingNativeTransport || !keepAliveState.supported) return
  try {
    const snap = await KeepAliveWs.getSnapshot()
    keepAliveState.serviceRunning = Boolean(snap.running)
    keepAliveState.serviceStatus = snap.status || 'idle'
    if (!snap.running) {
      if (!intentionalClose && currentToken && wsClient.hostUrl) {
        openSocket(wsClient.hostUrl, '', currentToken)
      }
      return
    }
    if (snap.hostUrl) wsClient.hostUrl = snap.hostUrl
    if (snap.hostName) wsClient.hostName = snap.hostName
    if (snap.status === 'connected') {
      clearGracePeriod()
      wsClient.status = 'connected'
      wsClient.notice = ''
      wsClient.error = ''
      if (snap.lastStateMessage) {
        handleIncomingPayload(snap.lastStateMessage, snap.hostUrl || wsClient.hostUrl)
      }
      if (watchedJobId) sendFrame(JSON.stringify({ type: 'watch', job: watchedJobId }))
    } else if (snap.status === 'reconnecting' || snap.status === 'connecting') {
      startGracePeriod()
      wsClient.status = snap.status as ConnectionStatus
      wsClient.notice = snap.notice || ''
    }
  } catch {
    // ignore snapshot failure
  }
}

export async function restoreNativeConnectionIfActive(): Promise<boolean> {
  if (!isNativeKeepAliveActive()) return false
  bindLifecycle()
  ensureNativeListeners()
  void refreshBatteryOptimizationStatus()
  try {
    const snap = await KeepAliveWs.getSnapshot()
    keepAliveState.serviceRunning = Boolean(snap.running)
    keepAliveState.serviceStatus = snap.status || 'idle'
    if (!snap.running) return false
    const activeStatuses = ['connected', 'connecting', 'reconnecting', 'pending']
    if (!activeStatuses.includes(snap.status)) return false

    usingNativeTransport = true
    intentionalClose = false
    void KeepAliveWs.setAppForeground({ foreground: appActive && !document.hidden }).catch(() => {})
    if (snap.hostUrl) wsClient.hostUrl = snap.hostUrl
    if (snap.hostName) wsClient.hostName = snap.hostName

    const matched = hostStore.findMatchingHost(snap.hostUrl) ?? hostStore.activeHost.value
    if (matched) {
      currentToken = matched.token
      currentHostId = matched.hostId ?? ''
      candidateUrls = Array.from(
        new Set([snap.hostUrl, matched.url, ...(matched.urls ?? [])].map(normalizeServerUrl).filter(Boolean))
      )
      candidateIdx = Math.max(0, candidateUrls.indexOf(normalizeServerUrl(snap.hostUrl)))
      wsClient.hostId = matched.hostId ?? ''
      wsClient.connectingHostId = matched.id
      wsClient.connectingHostName = matched.name
    }

    if (snap.status === 'connected' && snap.lastStateMessage) {
      handleIncomingPayload(snap.lastStateMessage, snap.hostUrl)
      return true
    }

    wsClient.status = snap.status as ConnectionStatus
    wsClient.notice = snap.notice || ''
    wsClient.error = snap.error || ''
    if (snap.status === 'connecting' || snap.status === 'reconnecting') {
      startGracePeriod()
    }
    return true
  } catch {
    return false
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

function schedulePongTimeout(timeoutMs: number) {
  if (pongTimer !== undefined) {
    window.clearTimeout(pongTimer)
  }
  pongDeadline = Date.now() + timeoutMs
  pongTimer = window.setTimeout(() => {
    pongTimer = undefined
    pongDeadline = 0
    reconnectNow()
  }, timeoutMs)
}

function sendPing(timeoutMs: number) {
  if (!socket || socket.readyState !== WebSocket.OPEN || wsClient.status !== 'connected') return
  if (pongTimer !== undefined) {
    const now = Date.now()
    if (pongDeadline > 0 && now >= pongDeadline) {
      pongTimer = undefined
      pongDeadline = 0
      reconnectNow()
      return
    }
    if (now + timeoutMs < pongDeadline) {
      schedulePongTimeout(timeoutMs)
    }
    return
  }
  try {
    socket.send(JSON.stringify({ type: 'ping' }))
  } catch {
    reconnectNow()
    return
  }
  schedulePongTimeout(timeoutMs)
}

function startHeartbeat() {
  clearHeartbeat()
  if (!wsClient.capabilities.includes('ping')) return
  heartbeatTimer = window.setInterval(() => {
    const timeoutMs = !appActive || document.hidden ? PONG_TIMEOUT_MS * 2 : PONG_TIMEOUT_MS
    sendPing(timeoutMs)
  }, HEARTBEAT_INTERVAL_MS)
}

export function reconnectNow() {
  if (intentionalClose || !wsClient.hostUrl || !currentToken) return
  if (usingNativeTransport) {
    startGracePeriod()
    void KeepAliveWs.reconnectNow().catch(() => {
      openSocket(wsClient.hostUrl, '', currentToken)
    })
    return
  }
  clearAllTimers()
  retryAttempt = 0
  startGracePeriod()
  openSocket(wsClient.hostUrl, '', currentToken)
}

function bindLifecycle() {
  if (lifecycleBound) return
  lifecycleBound = true
  const onBackground = () => {
    appActive = false
    if (keepAliveState.supported) {
      void KeepAliveWs.setAppForeground({ foreground: false }).catch(() => {})
    }
    if (!usingNativeTransport) {
      clearRetry()
    }
  }
  const tryResume = () => {
    appActive = true
    if (keepAliveState.supported) {
      void KeepAliveWs.setAppForeground({ foreground: true }).catch(() => {})
      void refreshBatteryOptimizationStatus()
    }
    if (intentionalClose || !wsClient.hostUrl || !currentToken) return
    const now = Date.now()
    if (now - lastResumeAt < 500) return
    lastResumeAt = now

    if (usingNativeTransport) {
      void syncNativeSnapshotOnResume()
      return
    }

    if (!socket || socket.readyState !== WebSocket.OPEN || wsClient.status !== 'connected') {
      startGracePeriod()
      reconnectNow()
      return
    }
    if (wsClient.capabilities.includes('ping')) {
      sendPing(RESUME_PING_TIMEOUT_MS)
    } else {
      startGracePeriod()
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

  if (wsClient.appState || retryAttempt > 0) {
    startGracePeriod()
  }

  wsClient.status = retryAttempt > 0 ? 'reconnecting' : 'connecting'
  wsClient.notice = retryAttempt > 0 ? '连接中断，正在重连…' : '正在连接电脑…'

  if (isNativeKeepAliveActive()) {
    ensureNativeListeners()
    usingNativeTransport = true
    const urls = Array.from(new Set([url, ...candidateUrls].map(normalizeServerUrl).filter(Boolean)))
    void KeepAliveWs.setAppForeground({ foreground: appActive && !document.hidden }).catch(() => {})
    void KeepAliveWs.connect({
      url,
      urls,
      pairKey,
      token,
      hostName: wsClient.hostName,
      clientId: hostStore.getClientId(),
      deviceName: hostStore.getDeviceName(),
      platform: Capacitor.getPlatform(),
      notifyEnabled: notifyState.enabled
    })
      .then(() => {
        keepAliveState.serviceRunning = true
      })
      .catch(() => {
        // Fallback cleanly to WebView WebSocket if ForegroundService could not start
        usingNativeTransport = false
        keepAliveState.serviceRunning = false
        openWebViewSocket(url)
      })
    return
  }

  usingNativeTransport = false
  openWebViewSocket(url)
}

function openWebViewSocket(url: string) {
  let ws: WebSocket
  try {
    ws = new WebSocket(wsUrlFromHttp(url))
  } catch {
    clearGracePeriod()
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
      clearGracePeriod()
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
        platform: Capacitor.getPlatform(),
        supportsNotifyAck: true
      })
    )
  }

  let authedOnThisSocket = false

  ws.onmessage = (event) => {
    if (socket !== ws) return
    handleIncomingPayload(String(event.data ?? ''), url, () => {
      authedOnThisSocket = true
    })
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
      clearGracePeriod()
      wsClient.status = 'idle'
      return
    }
    if (event.code === 4002) {
      if (currentToken) scheduleRetry(url)
      return
    }
    if (event.code === 4003 || (event.code === 4001 && currentToken && !authedOnThisSocket)) {
      handleTerminalAuthFailure('授权已失效或已被电脑端撤销，请重新配对。', true)
      return
    }
    if ((event.code === 4001 && currentPairKey) || (!currentToken && !currentPairKey)) {
      handleTerminalAuthFailure('配对码无效或已过期，请在电脑端刷新后重试。', false)
      return
    }
    scheduleRetry(url)
  }

  ws.onerror = () => {
    // Handled by onclose
  }
}

export async function setKeepAliveEnabled(enabled: boolean): Promise<void> {
  setKeepAliveEnabledPreference(enabled)
  if (!keepAliveState.supported) return

  const hasActiveTarget = !intentionalClose && Boolean(wsClient.hostUrl && currentToken)
  if (!enabled) {
    keepAliveState.serviceRunning = false
    try {
      await KeepAliveWs.disconnect()
    } catch {
      // ignore
    }
    if (usingNativeTransport) {
      usingNativeTransport = false
      if (hasActiveTarget) {
        retryAttempt = 0
        startGracePeriod()
        openSocket(wsClient.hostUrl, '', currentToken)
      }
    }
    return
  }

  if (hasActiveTarget && !usingNativeTransport) {
    if (socket) {
      const old = socket
      socket = undefined
      detachAndClose(old)
    }
    clearAllTimers()
    retryAttempt = 0
    startGracePeriod()
    openSocket(wsClient.hostUrl, '', currentToken)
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
  if (keepAliveState.supported) {
    void KeepAliveWs.watchJob({ jobId: '' }).catch(() => {})
  }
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
  if (keepAliveState.supported) {
    void KeepAliveWs.watchJob({ jobId: '' }).catch(() => {})
  }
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
  if (keepAliveState.supported) {
    void KeepAliveWs.watchJob({ jobId: '' }).catch(() => {})
  }
  openSocket(normalized, '', host.token)
  return true
}

export function disconnect() {
  intentionalClose = true
  clearAllTimers()
  clearGracePeriod()
  if (socket) {
    const old = socket
    socket = undefined
    detachAndClose(old)
  }
  if (usingNativeTransport || keepAliveState.supported) {
    usingNativeTransport = false
    keepAliveState.serviceRunning = false
    void KeepAliveWs.disconnect().catch(() => {})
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
  if (keepAliveState.supported) {
    void KeepAliveWs.watchJob({ jobId: id }).catch(() => {})
  }
  if (wsClient.status === 'connected') {
    sendFrame(JSON.stringify({ type: 'watch', job: id }))
  }
}

const IMAGE_EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  bmp: 'image/bmp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif'
}

function inferImageMime(file: File): string {
  const rawType = (file.type || '').trim().toLowerCase()
  if (rawType.startsWith('image/')) return rawType
  const ext = (file.name || '').split('.').pop()?.toLowerCase() ?? ''
  return IMAGE_EXT_MIME[ext] || ''
}

function readFileAsArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === 'function') {
    return file.arrayBuffer().catch(() => readWithFileReader(file))
  }
  return readWithFileReader(file)
}

function readWithFileReader(file: File): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) {
        resolve(reader.result)
      } else {
        reject(Error('读取图片内容失败，请重新选择'))
      }
    }
    reader.onerror = () => reject(Error('读取图片内容失败，请检查相册权限'))
    reader.readAsArrayBuffer(file)
  })
}

export async function uploadChatImage(file: File): Promise<MobileAttachment> {
  if (!wsClient.hostUrl) {
    throw Error('当前未连接电脑端，无法上传图片')
  }
  const token =
    currentToken ||
    hostStore.findMatchingHost(wsClient.hostUrl)?.token ||
    hostStore.activeHost.value?.token ||
    ''
  if (!token) {
    throw Error('设备授权信息缺失，请重新连接电脑端')
  }
  const mime = inferImageMime(file)
  if (!mime) {
    throw Error('仅支持常见图片格式（PNG / JPG / WebP / GIF / HEIC）')
  }
  if (file.size > 20 * 1024 * 1024) {
    throw Error('请选择 20 MB 以内的图片')
  }

  const buffer = await readFileAsArrayBuffer(file)
  if (!buffer.byteLength) {
    throw Error('图片内容为空或无法读取，请重新选择')
  }
  if (buffer.byteLength > 20 * 1024 * 1024) {
    throw Error('请选择 20 MB 以内的图片')
  }

  const fallbackExt = mime.split('/')[1]?.replace('jpeg', 'jpg') || 'png'
  const fileName = (file.name || '').trim() || `image-${Date.now()}.${fallbackExt}`
  const controller = new AbortController()
  const timer = window.setTimeout(() => controller.abort(), 30000)

  let response: Response
  try {
    response = await fetch(new URL('/api/upload', wsClient.hostUrl), {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'X-File-Name': encodeURIComponent(fileName),
        'Content-Type': mime,
        'ngrok-skip-browser-warning': '1',
        'X-Tunnel-Skip-AntiPhishing-Page': '1'
      },
      body: buffer,
      signal: controller.signal
    })
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw Error('图片上传超时，请检查网络连接后重试')
    }
    throw Error('无法连接电脑端上传接口，请检查网络或重新连接')
  } finally {
    window.clearTimeout(timer)
  }

  const rawText = await response.text().catch(() => '')
  let result: { ok?: boolean; file?: MobileAttachment; error?: string } | null = null
  if (rawText) {
    try {
      result = JSON.parse(rawText)
    } catch {
      result = null
    }
  }

  if (!response.ok || !result?.file?.id) {
    if (result?.error) throw Error(result.error)
    if (response.status === 401) throw Error('设备授权已失效，请重新配对电脑端')
    if (response.status === 403) throw Error('上传请求被电脑端拒绝，请更新桌面端后重试')
    if (response.status === 404) throw Error('电脑端暂不支持图片上传，请先更新桌面端')
    if (response.status === 413) throw Error('图片体积超过 20 MB 限制')
    throw Error(`图片上传失败（HTTP ${response.status}）`)
  }
  return result.file
}

export function sendMessage(payload: Omit<MobileSend, 'type'>): boolean {
  if (wsClient.status !== 'connected' || wsClient.sending) {
    return false
  }
  wsClient.sending = true
  wsClient.error = ''
  const ok = sendFrame(JSON.stringify({ type: 'send', ...payload } satisfies MobileSend))
  if (!ok) wsClient.sending = false
  return ok
}

export function decideJob(payload: Omit<MobileDecide, 'type'>): boolean {
  if (wsClient.status !== 'connected' || wsClient.deciding) {
    return false
  }
  wsClient.deciding = true
  wsClient.error = ''
  const ok = sendFrame(JSON.stringify({ type: 'decide', ...payload } satisfies MobileDecide))
  if (!ok) wsClient.deciding = false
  return ok
}

export function refreshQuota(): boolean {
  return sendRaw('quota:refresh')
}
