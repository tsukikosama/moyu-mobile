<script setup lang="ts">
import { computed } from 'vue'
import { categoryLabels, mobileModules, type MobileModule } from '@/modules/registry'
import { tipsStore } from '@/services/tipsStore'
import { reconnectNow, wsClient } from '@/services/wsClient'
import AppIcon from './AppIcon.vue'

const emit = defineEmits<{
  open: [mod: MobileModule]
  goConnect: []
  toast: [message: string]
}>()

const online = computed(() => wsClient.status === 'connected')
const connecting = computed(
  () =>
    wsClient.status === 'connecting' ||
    wsClient.status === 'reconnecting' ||
    wsClient.status === 'pending'
)

const readyModules = computed(() => mobileModules.filter((m) => m.status === 'ready'))
const plannedModules = computed(() => mobileModules.filter((m) => m.status === 'planned'))

function needsDesktop(mod: MobileModule): boolean {
  return mod.requiresConnection ?? Boolean(mod.requiresCapability)
}

function hasCap(mod: MobileModule) {
  if (!mod.requiresCapability) return true
  // Backward compatible when server doesn't advertise capabilities yet
  if (!wsClient.capabilities.length) return true
  return wsClient.capabilities.includes(mod.requiresCapability)
}

function handleTap(mod: MobileModule) {
  if (mod.status === 'planned') {
    emit('toast', `「${mod.name}」已预留接口，后续接入即可使用`)
    return
  }
  if (needsDesktop(mod) && !online.value) {
    if (mod.tab === 'workbench') {
      emit('toast', '请先连接电脑以使用 Agent 工作台')
      emit('open', mod)
    } else {
      emit('toast', '该模块需要连接电脑端后使用')
      emit('goConnect')
    }
    return
  }
  if (!hasCap(mod)) {
    emit('toast', `当前桌面端暂未开启「${mod.name}」能力`)
    return
  }
  emit('open', mod)
}
</script>

<template>
  <section class="hub-page">
    <div class="hub-intro">
      <h1>工具箱</h1>
      <p class="subtitle">常用离线工具与桌面协同能力</p>
    </div>

    <div v-if="!online && !tipsStore.isDismissed('tools.offline-banner')" class="offline-banner">
      <span class="offline-banner-icon">
        <AppIcon name="laptop" :size="18" />
      </span>
      <div class="offline-banner-copy">
        <strong>
          {{
            wsClient.status === 'pending'
              ? '等待电脑端确认配对'
              : wsClient.status === 'reconnecting'
                ? '桌面端连接中断，正在重连…'
                : wsClient.status === 'connecting'
                  ? '正在连接桌面端…'
                  : '尚未连接电脑'
          }}
        </strong>
        <small>连接桌面端后即可使用远程协作能力，离线仍可浏览界面</small>
      </div>
      <button
        v-if="wsClient.status === 'reconnecting'"
        type="button"
        class="btn btn-soft offline-banner-btn"
        @click="reconnectNow()"
      >
        立即重连
      </button>
      <button v-else type="button" class="btn btn-soft offline-banner-btn" @click="emit('goConnect')">
        {{ connecting ? '查看进度' : '去连接' }}
      </button>
      <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="tipsStore.dismiss('tools.offline-banner')">
        <AppIcon name="close" :size="14" />
      </button>
    </div>

    <div class="hub-group">
      <div class="hub-group-head">
        <h2>可用模块</h2>
        <span class="hub-count">{{ readyModules.length }}</span>
      </div>
      <div class="tool-list">
        <button
          v-for="mod in readyModules"
          :key="mod.id"
          type="button"
          class="tool-row"
          @click="handleTap(mod)"
        >
          <span class="tool-row-icon">
            <AppIcon :name="mod.icon" :size="22" />
          </span>
          <div class="tool-row-body">
            <div class="tool-row-head">
              <strong>{{ mod.name }}</strong>
              <span class="module-badge" :class="{ ready: online || !needsDesktop(mod) }">
                {{ !online && needsDesktop(mod) ? '需连接' : mod.badge || '可用' }}
              </span>
            </div>
            <p>{{ mod.description }}</p>
          </div>
          <AppIcon name="chevron-right" :size="17" class="tool-row-arrow" />
        </button>
      </div>
    </div>

    <div class="hub-group">
      <div class="hub-group-head">
        <h2>预留拓展位</h2>
        <span class="hub-count">{{ plannedModules.length }}</span>
      </div>
      <div class="bento-grid compact">
        <button
          v-for="mod in plannedModules"
          :key="mod.id"
          type="button"
          class="bento-card planned"
          @click="handleTap(mod)"
        >
          <div class="bento-top">
            <span class="bento-icon">
              <AppIcon :name="mod.icon" :size="19" />
            </span>
            <span class="module-badge">{{ mod.badge || '预留' }}</span>
          </div>
          <strong>{{ mod.name }}</strong>
          <p>{{ mod.description }}</p>
          <span class="bento-cat">{{ categoryLabels[mod.category] }}</span>
        </button>
      </div>
    </div>

    <div v-if="!tipsStore.isDismissed('tools.dev-tip')" class="hub-tip">
      <AppIcon name="link" :size="15" />
      <span>开发者只需在 <code>src/modules/registry.ts</code> 注册新模块，并通过消息总线收发事件即可快速扩展。</span>
      <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="tipsStore.dismiss('tools.dev-tip')">
        <AppIcon name="close" :size="14" />
      </button>
    </div>
  </section>
</template>
