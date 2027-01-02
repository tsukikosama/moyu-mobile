<script setup lang="ts">
import { computed, onMounted } from 'vue'
import type { SavedHost } from '@/types/protocol'
import { hostStore } from '@/services/hostStore'
import { tipsStore } from '@/services/tipsStore'
import { applyTheme, themeMode, type ThemeMode } from '@/services/themeStore'
import { checkForUpdates, CURRENT_BUILD, CURRENT_VERSION, updateState } from '@/services/updater'
import { openChangelog } from '@/services/changelog'
import {
  notifyState,
  openNotificationSettings,
  requestNotificationPermission,
  sendDelayedTestNotification,
  sendTestNotification,
  setNotificationsEnabled
} from '@/services/notificationService'
import {
  keepAliveState,
  refreshBatteryOptimizationStatus,
  refreshKeepAliveStatus,
  requestIgnoreBatteryOptimizations
} from '@/services/keepAliveService'
import {
  connectWithHost,
  disconnect,
  reconnectNow,
  setKeepAliveEnabled,
  wsClient
} from '@/services/wsClient'
import AppIcon, { type IconName } from './AppIcon.vue'

const emit = defineEmits<{
  goConnect: []
  switchHost: []
  disconnect: []
  toast: [message: string]
}>()

const isConnected = computed(() => wsClient.status === 'connected')
const isConnecting = computed(
  () =>
    wsClient.status === 'connecting' ||
    wsClient.status === 'reconnecting' ||
    wsClient.status === 'pending'
)
const savedHosts = computed(() =>
  isConnected.value
    ? hostStore.hosts.filter((item) => item.url !== wsClient.hostUrl)
    : hostStore.hosts
)
const statusBadgeText = computed(() => {
  if (isConnected.value) return '已连接'
  if (wsClient.status === 'pending') return '等待确认'
  if (wsClient.status === 'reconnecting') return '重连中'
  if (wsClient.status === 'connecting') return '连接中'
  return '未连接'
})

function handleConnectHost(host: SavedHost) {
  if (!connectWithHost(host)) {
    emit('toast', '该电脑授权已失效，请重新配对')
    emit('goConnect')
    return
  }
  emit('toast', `正在连接 ${host.name}…`)
}

function handleRestoreTips() {
  tipsStore.restoreAll()
  emit('toast', '已恢复全部提示')
}

const themeOptions: { id: ThemeMode; label: string; icon: IconName }[] = [
  { id: 'auto', label: '跟随系统', icon: 'monitor' },
  { id: 'light', label: '浅色', icon: 'sun' },
  { id: 'dark', label: '深色', icon: 'moon' }
]

function setTheme(mode: ThemeMode) {
  applyTheme(mode)
  emit('toast', mode === 'auto' ? '已切换为跟随系统' : mode === 'dark' ? '已切换为深色模式' : '已切换为浅色模式')
}

async function handleCheckUpdate() {
  const result = await checkForUpdates(false)
  if (result === 'up_to_date') {
    emit('toast', `当前已是最新版本 v${CURRENT_VERSION}`)
  } else if (result === 'error') {
    emit('toast', updateState.error || '检查更新失败，请稍后重试')
  }
}

const notifyPermLabel = computed(() => {
  if (notifyState.permission === 'granted') return '已授权'
  if (notifyState.permission === 'denied') return '未授权'
  if (notifyState.permission === 'unsupported') return '当前环境不支持'
  return '待授权'
})

async function handleToggleNotify() {
  const next = !notifyState.enabled
  const res = await setNotificationsEnabled(next)
  if (!res.enabled) {
    emit('toast', '已关闭对话与任务通知')
    return
  }
  emit('toast', res.granted ? '已开启对话与任务通知' : '已开启通知开关，请在系统设置允许通知权限')
}

async function handleRequestNotifyPermission() {
  const granted = await requestNotificationPermission()
  if (granted) {
    emit('toast', '已获得系统通知权限')
  } else {
    emit('toast', '未获得通知权限，正在打开系统通知设置')
    await openNotificationSettings()
  }
}

async function handleTestNotify() {
  const res = await sendTestNotification()
  emit('toast', res.message)
}

async function handleDelayedTestNotify() {
  const res = await sendDelayedTestNotification(5000)
  emit('toast', res.message)
}

const keepAliveServiceHint = computed(() => {
  if (keepAliveState.serviceRunning) {
    if (keepAliveState.serviceStatus === 'connected' || isConnected.value) {
      return '前台保活服务运行中，后台与锁屏可接收系统提醒'
    }
    if (keepAliveState.serviceStatus === 'reconnecting') {
      return '前台保活服务运行中，正在后台自动重连电脑'
    }
    return '前台保活服务运行中'
  }
  if (!keepAliveState.enabled) {
    return '已关闭后台保活，切后台后可能无法收到推送'
  }
  if (!isConnected.value && !isConnecting.value) {
    return '连接电脑后将自动启动前台保活服务'
  }
  return '前台服务未运行，请检查通知权限或重新连接'
})

async function handleToggleKeepAlive() {
  const next = !keepAliveState.enabled
  await setKeepAliveEnabled(next)
  emit(
    'toast',
    next
      ? '已开启后台长连接保活（连接后通知栏将显示常驻状态）'
      : '已关闭后台保活，切后台后连接可能被系统暂停'
  )
}

async function handleRequestBatteryIgnore() {
  const res = await requestIgnoreBatteryOptimizations()
  if (res.ignoring) {
    emit('toast', '已在电池优化白名单中，无需重复设置')
  } else if (res.requested) {
    emit('toast', '请在系统弹窗或设置中允许 Moyu Agent 忽略电池优化')
  } else {
    emit('toast', '未能打开电池优化设置，请在系统应用管理中手动开启后台无限制')
  }
}

onMounted(() => {
  if (keepAliveState.supported) {
    void refreshBatteryOptimizationStatus()
    void refreshKeepAliveStatus()
  }
})
</script>

<template>
  <section class="hub-page">
    <div class="hub-intro">
      <h1>我的</h1>
      <p class="subtitle">连接管理、外观偏好与客户端信息</p>
    </div>

    <!-- Current host card -->
    <div class="card profile-host-card">
      <template v-if="isConnected">
        <div class="profile-host-head">
          <span class="host-avatar large">
            <AppIcon name="laptop" :size="22" />
          </span>
          <div class="profile-host-meta">
            <div class="host-name-row">
              <strong>{{ wsClient.hostName || '桌面工作台' }}</strong>
              <span class="status-badge online">{{ statusBadgeText }}</span>
            </div>
            <small>{{ wsClient.hostUrl }}</small>
          </div>
        </div>

        <div v-if="wsClient.capabilities.length" class="cap-row">
          <span v-for="cap in wsClient.capabilities" :key="cap" class="cap-pill">{{ cap }}</span>
        </div>

        <div class="profile-host-actions">
          <button type="button" class="btn btn-soft action-pill" @click="emit('switchHost')">
            <AppIcon name="switch" :size="15" />
            <span>切换或配对电脑</span>
          </button>
          <button type="button" class="btn btn-danger-soft action-pill" @click="emit('disconnect')">
            <span>断开连接</span>
          </button>
        </div>
      </template>

      <template v-else-if="isConnecting">
        <div class="profile-host-head">
          <span class="host-avatar large">
            <AppIcon name="laptop" :size="22" />
          </span>
          <div class="profile-host-meta">
            <div class="host-name-row">
              <strong>{{ wsClient.hostName || '桌面工作台' }}</strong>
              <span class="status-badge pending">{{ statusBadgeText }}</span>
            </div>
            <small>{{ wsClient.notice || wsClient.hostUrl }}</small>
          </div>
        </div>

        <div class="profile-host-actions">
          <button
            v-if="wsClient.status === 'reconnecting'"
            type="button"
            class="btn btn-primary action-pill"
            @click="reconnectNow()"
          >
            <span>立即重连</span>
          </button>
          <button type="button" class="btn btn-soft action-pill" @click="emit('goConnect')">
            <span>查看状态</span>
          </button>
          <button type="button" class="btn btn-ghost action-pill" @click="disconnect()">
            <span>取消</span>
          </button>
        </div>
      </template>

      <template v-else>
        <div class="profile-host-head">
          <span class="host-avatar large">
            <AppIcon name="laptop" :size="22" />
          </span>
          <div class="profile-host-meta">
            <div class="host-name-row">
              <strong>未连接电脑</strong>
              <span class="status-badge">{{ statusBadgeText }}</span>
            </div>
            <small>
              {{
                wsClient.error ||
                '离线状态仍可查看工具箱、切换主题和检查更新；连接桌面端后即可使用完整远程功能'
              }}
            </small>
          </div>
        </div>

        <div class="profile-host-actions">
          <button type="button" class="btn btn-primary action-pill" @click="emit('goConnect')">
            <AppIcon name="qr" :size="15" />
            <span>扫码 / 配对电脑</span>
          </button>
        </div>
      </template>
    </div>

    <!-- Saved hosts quick switcher -->
    <div v-if="savedHosts.length > 0" class="hub-group">
      <div class="hub-group-head">
        <h2>{{ isConnected ? '其他已配对电脑' : '已配对电脑' }}</h2>
        <span class="hub-count">{{ savedHosts.length }}</span>
      </div>
      <div class="host-list">
        <button
          v-for="h in savedHosts"
          :key="h.id"
          type="button"
          class="host-item compact"
          @click="handleConnectHost(h)"
        >
          <span class="host-avatar">
            <AppIcon name="laptop" :size="18" />
          </span>
          <div class="host-meta">
            <div class="host-name-row">
              <strong>{{ h.name }}</strong>
              <span v-if="h.authExpired || !h.token" class="status-badge expired">需重配</span>
            </div>
            <small>{{ h.url }}</small>
          </div>
          <AppIcon name="chevron-right" :size="16" class="connect-arrow muted" />
        </button>
      </div>
    </div>

    <!-- Appearance -->
    <div class="hub-group">
      <div class="hub-group-head">
        <h2>外观主题</h2>
      </div>
      <div class="segmented">
        <button
          v-for="opt in themeOptions"
          :key="opt.id"
          type="button"
          class="theme-btn"
          :aria-pressed="themeMode === opt.id"
          @click="setTheme(opt.id)"
        >
          <AppIcon :name="opt.icon" :size="15" />
          <span>{{ opt.label }}</span>
        </button>
      </div>
    </div>

    <!-- Background Keep-Alive (Android Native) -->
    <div v-if="keepAliveState.supported" class="hub-group">
      <div class="hub-group-head">
        <h2>后台保活</h2>
      </div>
      <div class="card about-card">
        <div class="setting-row">
          <div class="setting-label-col">
            <span class="setting-label">后台长连接保活</span>
            <small class="setting-hint">
              通过系统前台服务在锁屏与切后台期间维持连接和消息推送，通知栏会显示静音常驻状态
            </small>
          </div>
          <button
            type="button"
            class="notify-switch"
            role="switch"
            :aria-checked="keepAliveState.enabled"
            @click="handleToggleKeepAlive"
          >
            <span class="notify-switch-thumb"></span>
          </button>
        </div>
        <div class="setting-row">
          <div class="setting-label-col">
            <span class="setting-label">保活服务状态</span>
            <small class="setting-hint">{{ keepAliveServiceHint }}</small>
          </div>
          <span
            class="status-badge"
            :class="keepAliveState.serviceRunning ? 'online' : 'expired'"
          >
            {{ keepAliveState.serviceRunning ? '运行中' : '未运行' }}
          </span>
        </div>
        <div class="setting-row">
          <div class="setting-label-col">
            <span class="setting-label">忽略电池优化</span>
            <small class="setting-hint">允许后台无限制运行，防止锁屏或国产系统清理后台连接</small>
          </div>
          <div class="notify-perm-actions">
            <span
              class="status-badge"
              :class="keepAliveState.ignoringBatteryOptimizations ? 'online' : 'expired'"
            >
              {{ keepAliveState.ignoringBatteryOptimizations ? '已忽略' : '未开启' }}
            </span>
            <button
              v-if="!keepAliveState.ignoringBatteryOptimizations"
              type="button"
              class="update-check-btn"
              @click="handleRequestBatteryIgnore"
            >
              <span>去开启</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Notifications -->
    <div class="hub-group">
      <div class="hub-group-head">
        <h2>消息通知</h2>
      </div>
      <div class="card about-card">
        <div class="setting-row">
          <div class="setting-label-col">
            <span class="setting-label">对话与任务提醒</span>
            <small class="setting-hint">对话回复、任务完成、待审批/待验收及失败时推送通知</small>
          </div>
          <button
            type="button"
            class="notify-switch"
            role="switch"
            :aria-checked="notifyState.enabled"
            @click="handleToggleNotify"
          >
            <span class="notify-switch-thumb"></span>
          </button>
        </div>
        <div class="setting-row">
          <span class="setting-label">系统通知权限</span>
          <div class="notify-perm-actions">
            <span class="status-badge" :class="notifyState.permission === 'granted' ? 'online' : 'expired'">
              {{ notifyPermLabel }}
            </span>
            <button
              v-if="notifyState.permission !== 'granted' && notifyState.permission !== 'unsupported'"
              type="button"
              class="update-check-btn"
              @click="handleRequestNotifyPermission"
            >
              <span>{{ notifyState.permission === 'denied' ? '去设置' : '授权' }}</span>
            </button>
          </div>
        </div>
        <div class="setting-row">
          <div class="setting-label-col">
            <span class="setting-label">通知通道测试</span>
            <small class="setting-hint">点「5 秒后测试」并立刻切回桌面或锁屏，可验证后台弹窗</small>
          </div>
          <div class="notify-perm-actions">
            <button type="button" class="update-check-btn" @click="handleTestNotify">
              <span>立即测试</span>
            </button>
            <button type="button" class="update-check-btn" @click="handleDelayedTestNotify">
              <span>5 秒后测试</span>
            </button>
          </div>
        </div>
      </div>
    </div>

    <!-- Companion desktop guide -->
    <div v-if="!tipsStore.isDismissed('profile.companion-guide')" class="hub-group">
      <div class="hub-group-head">
        <h2>使用说明</h2>
        <button type="button" class="dismiss-btn" aria-label="关闭使用说明" @click="tipsStore.dismiss('profile.companion-guide')">
          <AppIcon name="close" :size="14" />
        </button>
      </div>
      <div class="card companion-card">
        <div class="companion-head">
          <span class="offline-banner-icon">
            <AppIcon name="laptop" :size="18" />
          </span>
          <strong>需配套 Moyu App 桌面端使用</strong>
          <span class="module-badge">配套说明</span>
        </div>
        <p class="companion-desc">
          Moyu Agent 手机端是 <strong>Moyu App（摸鱼神器）桌面端</strong> 的配套客户端，Agent
          工作台、实时对话与任务审批等远程能力需连接电脑端使用；未连接时仍可自由浏览其他页面、调整外观主题与检查更新。
        </p>
        <ol class="companion-steps">
          <li>在电脑上启动 <strong>Moyu App</strong> 桌面客户端；</li>
          <li>进入「Agent 工作台 → 手机访问」，选择局域网或 Tailscale 网卡并开启服务；</li>
          <li>回到手机端「工作台」，扫码或输入电脑地址与 6 位配对码即可完成配对（后续支持自动重连）。</li>
        </ol>
        <button
          v-if="!isConnected"
          type="button"
          class="btn btn-soft btn-block"
          @click="emit('goConnect')"
        >
          前往连接电脑
        </button>
      </div>
    </div>

    <!-- About & Updates -->
    <div class="card about-card">
      <button type="button" class="setting-row setting-row-btn" @click="openChangelog()">
        <span class="setting-label">应用版本</span>
        <span class="setting-row-val">
          <strong>v{{ CURRENT_VERSION }}<template v-if="CURRENT_BUILD > 0"> (#{{ CURRENT_BUILD }})</template></strong>
          <AppIcon name="chevron-right" :size="15" class="muted" />
        </span>
      </button>
      <div class="setting-row">
        <span class="setting-label">更新日志</span>
        <button type="button" class="update-check-btn" @click="openChangelog()">
          <span>查看历次更新</span>
        </button>
      </div>
      <div class="setting-row">
        <span class="setting-label">版本更新</span>
        <button
          type="button"
          class="update-check-btn"
          :disabled="updateState.checking"
          @click="handleCheckUpdate"
        >
          <span v-if="updateState.available" class="update-dot"></span>
          <span>{{ updateState.checking ? '检查中…' : updateState.available ? '发现新版本' : '检查更新' }}</span>
        </button>
      </div>
      <div v-if="tipsStore.dismissedCount > 0" class="setting-row">
        <span class="setting-label">界面提示</span>
        <button type="button" class="update-check-btn" @click="handleRestoreTips">
          恢复已关闭提示 ({{ tipsStore.dismissedCount }})
        </button>
      </div>
      <div class="setting-row">
        <span class="setting-label">通信协议</span>
        <strong>WebSocket v2（可扩展）</strong>
      </div>
      <div class="setting-row">
        <span class="setting-label">拓展架构</span>
        <strong>模块注册表 + 通用消息总线</strong>
      </div>
    </div>
  </section>
</template>
