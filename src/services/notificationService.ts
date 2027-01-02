import { reactive } from 'vue'
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { App } from '@capacitor/app'
import { Haptics, NotificationType } from '@capacitor/haptics'
import type { MobileNotifyPayload } from '@/types/protocol'
import { syncNativeNotifyEnabled } from './keepAliveService'

const ENABLED_STORAGE_KEY = 'moyu_mobile_notify_enabled_v1'
const ASKED_STORAGE_KEY = 'moyu_mobile_notify_asked_v1'

export type NotificationPermissionState = 'granted' | 'denied' | 'prompt' | 'unsupported'

export interface NotificationTapTarget {
  taskId: string
  spaceId?: string
}

interface LocalNotifyPlugin {
  checkPermission(): Promise<{ granted: boolean; state?: string }>
  requestPermission(): Promise<{ granted: boolean }>
  openSettings(): Promise<void>
  show(options: {
    title: string
    body: string
    taskId?: string
    spaceId?: string
    delayMs?: number
  }): Promise<{ shown: boolean; scheduled?: boolean; delayMs?: number; reason?: string }>
  addListener(
    eventName: 'notificationTap',
    listenerFunc: (data: { taskId?: string; spaceId?: string }) => void
  ): Promise<PluginListenerHandle>
}

const LocalNotify = registerPlugin<LocalNotifyPlugin>('LocalNotify')

function readEnabled(): boolean {
  try {
    const raw = localStorage.getItem(ENABLED_STORAGE_KEY)
    if (raw === '0' || raw === 'false') return false
    return true
  } catch {
    return true
  }
}

function writeEnabled(enabled: boolean) {
  try {
    localStorage.setItem(ENABLED_STORAGE_KEY, enabled ? '1' : '0')
  } catch {
    // ignore storage errors
  }
}

export const notifyState = reactive({
  enabled: readEnabled(),
  permission: 'prompt' as NotificationPermissionState,
  initialized: false
})

let appForeground = typeof document === 'undefined' ? true : !document.hidden
let tapCallback: ((target: NotificationTapTarget) => void) | undefined
let tapHandle: PluginListenerHandle | undefined
let appStateHandle: PluginListenerHandle | undefined
let lifecycleInitialized = false

function isNative(): boolean {
  return Capacitor.isNativePlatform()
}

export async function refreshNotificationPermission(): Promise<NotificationPermissionState> {
  if (isNative()) {
    try {
      const res = await LocalNotify.checkPermission()
      if (res.granted) {
        notifyState.permission = 'granted'
      } else if (res.state === 'denied') {
        notifyState.permission = 'denied'
      } else {
        notifyState.permission = 'prompt'
      }
      return notifyState.permission
    } catch {
      notifyState.permission = 'unsupported'
      return notifyState.permission
    }
  }
  if (typeof window === 'undefined' || !('Notification' in window)) {
    notifyState.permission = 'unsupported'
    return notifyState.permission
  }
  const perm = Notification.permission
  notifyState.permission = perm === 'granted' ? 'granted' : perm === 'denied' ? 'denied' : 'prompt'
  return notifyState.permission
}

export async function requestNotificationPermission(): Promise<boolean> {
  if (isNative()) {
    try {
      const res = await LocalNotify.requestPermission()
      await refreshNotificationPermission()
      return Boolean(res.granted)
    } catch {
      return false
    }
  }
  if (typeof window === 'undefined' || !('Notification' in window)) {
    notifyState.permission = 'unsupported'
    return false
  }
  try {
    const perm = await Notification.requestPermission()
    notifyState.permission = perm === 'granted' ? 'granted' : perm === 'denied' ? 'denied' : 'prompt'
    return perm === 'granted'
  } catch {
    return false
  }
}

export async function openNotificationSettings(): Promise<void> {
  if (!isNative()) return
  try {
    await LocalNotify.openSettings()
  } catch {
    // ignore
  }
}

export async function setNotificationsEnabled(enabled: boolean): Promise<{ enabled: boolean; granted: boolean }> {
  notifyState.enabled = enabled
  writeEnabled(enabled)
  void syncNativeNotifyEnabled(enabled)
  if (!enabled) {
    return { enabled: false, granted: notifyState.permission === 'granted' }
  }
  const perm = await refreshNotificationPermission()
  if (perm === 'granted') {
    return { enabled: true, granted: true }
  }
  const granted = await requestNotificationPermission()
  return { enabled: true, granted }
}

async function showSystemNotification(
  payload: Pick<MobileNotifyPayload, 'title' | 'body' | 'taskId' | 'spaceId'>,
  delayMs?: number
): Promise<boolean> {
  if (isNative()) {
    try {
      const res = await LocalNotify.show({
        title: payload.title,
        body: payload.body,
        taskId: payload.taskId,
        spaceId: payload.spaceId,
        delayMs
      })
      return Boolean(res.shown)
    } catch {
      return false
    }
  }
  if (typeof window !== 'undefined' && 'Notification' in window && Notification.permission === 'granted') {
    try {
      const n = new Notification(payload.title, { body: payload.body })
      n.onclick = () => {
        window.focus()
        if (payload.taskId) {
          tapCallback?.({ taskId: payload.taskId, spaceId: payload.spaceId })
        }
        n.close()
      }
      return true
    } catch {
      return false
    }
  }
  return false
}

function triggerHaptic(status: MobileNotifyPayload['status']) {
  if (!isNative()) return
  const type =
    status === 'failed'
      ? NotificationType.Error
      : status === 'approval' || status === 'checkpoint' || status === 'question' || status === 'acceptance'
        ? NotificationType.Warning
        : NotificationType.Success
  void Haptics.notification({ type }).catch(() => {})
}

export async function sendTestNotification(): Promise<{ ok: boolean; message: string }> {
  let perm = await refreshNotificationPermission()
  if (perm !== 'granted') {
    const granted = await requestNotificationPermission()
    perm = await refreshNotificationPermission()
    if (!granted && perm !== 'granted') {
      return {
        ok: false,
        message: '未获得系统通知权限，请在系统设置中允许 Moyu Agent 发送通知'
      }
    }
  }
  const shown = await showSystemNotification({
    title: 'Moyu Agent · 通知测试',
    body: '对话回复和任务状态变更时，手机将这样提醒你',
    taskId: ''
  })
  return shown
    ? { ok: true, message: '已发送测试通知，请查看通知栏' }
    : { ok: false, message: '发送失败，请检查系统通知权限是否已开启' }
}

export async function sendDelayedTestNotification(delayMs = 5000): Promise<{ ok: boolean; message: string }> {
  let perm = await refreshNotificationPermission()
  if (perm !== 'granted') {
    const granted = await requestNotificationPermission()
    perm = await refreshNotificationPermission()
    if (!granted && perm !== 'granted') {
      return {
        ok: false,
        message: '未获得系统通知权限，请在系统设置中允许 Moyu Agent 发送通知'
      }
    }
  }
  const seconds = Math.max(1, Math.round(delayMs / 1000))
  const payload = {
    title: 'Moyu Agent · 后台通知测试',
    body: '如果你在桌面或锁屏看到了这条提醒，说明后台系统通知正常可用',
    taskId: ''
  }
  if (isNative()) {
    const shown = await showSystemNotification(payload, delayMs)
    return shown
      ? { ok: true, message: `已预约 ${seconds} 秒后推送，请立即切回桌面或锁屏验证` }
      : { ok: false, message: '预约测试通知失败，请检查系统通知权限是否已开启' }
  }
  window.setTimeout(() => {
    void showSystemNotification(payload)
  }, delayMs)
  return { ok: true, message: `已预约 ${seconds} 秒后发送测试通知` }
}

export async function deliverIncomingNotification(
  payload: MobileNotifyPayload,
  context: {
    activeTaskId: string
    inWorkbench: boolean
    onInAppBanner: (payload: MobileNotifyPayload) => void
  }
): Promise<void> {
  if (!notifyState.enabled) return
  triggerHaptic(payload.status)

  const inForeground = appForeground && (typeof document === 'undefined' || !document.hidden)
  if (!inForeground) {
    await showSystemNotification(payload)
    return
  }

  context.onInAppBanner(payload)
}

export function initNotifications(onTap: (target: NotificationTapTarget) => void): () => void {
  tapCallback = onTap

  if (!lifecycleInitialized) {
    lifecycleInitialized = true
    const onVisibility = () => {
      appForeground = !document.hidden
      if (appForeground) {
        void refreshNotificationPermission()
      }
    }
    document.addEventListener('visibilitychange', onVisibility)

    if (isNative()) {
      void App.addListener('appStateChange', ({ isActive }) => {
        appForeground = isActive
        if (isActive) {
          void refreshNotificationPermission()
        }
      }).then((handle) => {
        appStateHandle = handle
      })

      void LocalNotify.addListener('notificationTap', (data) => {
        if (data?.taskId) {
          tapCallback?.({
            taskId: String(data.taskId),
            spaceId: data.spaceId ? String(data.spaceId) : undefined
          })
        }
      }).then((handle) => {
        tapHandle = handle
      })
    }
  }

  if (!notifyState.initialized) {
    notifyState.initialized = true
    void refreshNotificationPermission().then((perm) => {
      if (notifyState.enabled && perm === 'prompt' && isNative()) {
        try {
          if (!localStorage.getItem(ASKED_STORAGE_KEY)) {
            localStorage.setItem(ASKED_STORAGE_KEY, '1')
            void requestNotificationPermission()
          }
        } catch {
          void requestNotificationPermission()
        }
      }
    })
  }

  return () => {
    tapCallback = undefined
    void tapHandle?.remove()
    tapHandle = undefined
    void appStateHandle?.remove()
    appStateHandle = undefined
    lifecycleInitialized = false
  }
}
