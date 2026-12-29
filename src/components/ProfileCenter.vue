<script setup lang="ts">
import { hostStore } from '@/services/hostStore'
import { applyTheme, themeMode, type ThemeMode } from '@/services/themeStore'
import { checkForUpdates, CURRENT_BUILD, CURRENT_VERSION, updateState } from '@/services/updater'
import { connectWithHost, wsClient } from '@/services/wsClient'
import AppIcon, { type IconName } from './AppIcon.vue'

const emit = defineEmits<{
  switchHost: []
  toast: [message: string]
}>()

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
</script>

<template>
  <section class="hub-page">
    <div class="hub-intro">
      <h1>我的</h1>
      <p class="subtitle">连接管理、外观偏好与客户端信息</p>
    </div>

    <!-- Current host card -->
    <div class="card profile-host-card">
      <div class="profile-host-head">
        <span class="host-avatar large">
          <AppIcon name="laptop" :size="22" />
        </span>
        <div class="profile-host-meta">
          <div class="host-name-row">
            <strong>{{ wsClient.hostName || '桌面工作台' }}</strong>
            <span class="status-badge online">已连接</span>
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
      </div>
    </div>

    <!-- Saved hosts quick switcher -->
    <div v-if="hostStore.hosts.length > 1" class="hub-group">
      <div class="hub-group-head">
        <h2>其他已配对电脑</h2>
        <span class="hub-count">{{ hostStore.hosts.length - 1 }}</span>
      </div>
      <div class="host-list">
        <button
          v-for="h in hostStore.hosts.filter((item) => item.url !== wsClient.hostUrl)"
          :key="h.id"
          type="button"
          class="host-item compact"
          @click="connectWithHost(h)"
        >
          <span class="host-avatar">
            <AppIcon name="laptop" :size="18" />
          </span>
          <div class="host-meta">
            <strong>{{ h.name }}</strong>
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

    <!-- About & Updates -->
    <div class="card about-card">
      <div class="setting-row">
        <span class="setting-label">应用版本</span>
        <strong>v{{ CURRENT_VERSION }}<template v-if="CURRENT_BUILD > 0"> (#{{ CURRENT_BUILD }})</template></strong>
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
