import { reactive } from 'vue'
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'

const KEEPALIVE_STORAGE_KEY = 'moyu_mobile_keepalive_enabled_v1'

export interface KeepAliveConnectOptions {
  url: string
  urls?: string[]
  pairKey?: string
  token?: string
  hostName?: string
  clientId?: string
  deviceName?: string
  platform?: string
  notifyEnabled?: boolean
}

export interface KeepAliveSnapshot {
  running: boolean
  status: string
  hostUrl: string
  hostName: string
  notice: string
  error: string
  lastStateMessage?: string
  authed: boolean
}

export interface KeepAliveStatusEvent {
  status: string
  hostUrl: string
  hostName: string
  notice: string
  error: string
}

export interface KeepAliveCloseEvent {
  code: number
  reason: string
  wasAuthed: boolean
  userInitiated: boolean
}

export interface KeepAliveWsPluginInterface {
  connect(options: KeepAliveConnectOptions): Promise<{ started: boolean }>
  disconnect(): Promise<void>
  reconnectNow(): Promise<void>
  send(options: { data: string }): Promise<{ ok: boolean }>
  watchJob(options: { jobId: string }): Promise<void>
  setAppForeground(options: { foreground: boolean }): Promise<void>
  setNotifyEnabled(options: { enabled: boolean }): Promise<void>
  getSnapshot(): Promise<KeepAliveSnapshot>
  isIgnoringBatteryOptimizations(): Promise<{ ignoring: boolean }>
  requestIgnoreBatteryOptimizations(): Promise<{ requested: boolean; ignoring: boolean }>
  addListener(
    eventName: 'wsStatus',
    listenerFunc: (data: KeepAliveStatusEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'wsMessage',
    listenerFunc: (data: { data: string }) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'wsClose',
    listenerFunc: (data: KeepAliveCloseEvent) => void
  ): Promise<PluginListenerHandle>
}

export const KeepAliveWs = registerPlugin<KeepAliveWsPluginInterface>('KeepAliveWs')

function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android'
}

function readStoredEnabled(): boolean {
  try {
    const raw = localStorage.getItem(KEEPALIVE_STORAGE_KEY)
    if (raw === '0' || raw === 'false') return false
    return true
  } catch {
    return true
  }
}

function writeStoredEnabled(enabled: boolean) {
  try {
    localStorage.setItem(KEEPALIVE_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // ignore storage errors
  }
}

export const keepAliveState = reactive({
  supported: isAndroidNative(),
  enabled: readStoredEnabled(),
  ignoringBatteryOptimizations: false,
  serviceRunning: false,
  serviceStatus: 'idle' as string
})

export function isNativeKeepAliveActive(): boolean {
  return keepAliveState.supported && keepAliveState.enabled
}

export function setKeepAliveEnabledPreference(enabled: boolean): void {
  keepAliveState.enabled = enabled
  writeStoredEnabled(enabled)
}

export async function syncNativeNotifyEnabled(enabled: boolean): Promise<void> {
  if (!keepAliveState.supported) return
  try {
    await KeepAliveWs.setNotifyEnabled({ enabled })
  } catch {
    // ignore
  }
}

export async function refreshKeepAliveStatus(): Promise<boolean> {
  if (!keepAliveState.supported) return false
  try {
    const snap = await KeepAliveWs.getSnapshot()
    keepAliveState.serviceRunning = Boolean(snap.running)
    keepAliveState.serviceStatus = snap.status || 'idle'
    return keepAliveState.serviceRunning
  } catch {
    keepAliveState.serviceRunning = false
    keepAliveState.serviceStatus = 'idle'
    return false
  }
}

export async function refreshBatteryOptimizationStatus(): Promise<boolean> {
  if (!keepAliveState.supported) return false
  try {
    const res = await KeepAliveWs.isIgnoringBatteryOptimizations()
    keepAliveState.ignoringBatteryOptimizations = Boolean(res.ignoring)
    return keepAliveState.ignoringBatteryOptimizations
  } catch {
    return false
  }
}

export async function requestIgnoreBatteryOptimizations(): Promise<{ requested: boolean; ignoring: boolean }> {
  if (!keepAliveState.supported) {
    return { requested: false, ignoring: false }
  }
  try {
    const res = await KeepAliveWs.requestIgnoreBatteryOptimizations()
    keepAliveState.ignoringBatteryOptimizations = Boolean(res.ignoring)
    return {
      requested: Boolean(res.requested),
      ignoring: Boolean(res.ignoring)
    }
  } catch {
    return { requested: false, ignoring: keepAliveState.ignoringBatteryOptimizations }
  }
}
