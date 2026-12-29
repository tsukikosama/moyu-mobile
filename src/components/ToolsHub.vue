<script setup lang="ts">
import { computed } from 'vue'
import { categoryLabels, mobileModules, type MobileModule } from '@/modules/registry'
import { wsClient } from '@/services/wsClient'
import AppIcon from './AppIcon.vue'

const emit = defineEmits<{
  open: [mod: MobileModule]
  toast: [message: string]
}>()

const readyModules = computed(() => mobileModules.filter((m) => m.status === 'ready'))
const plannedModules = computed(() => mobileModules.filter((m) => m.status === 'planned'))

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
      <p class="subtitle">模块化拓展架构，新能力注册后自动呈现于此</p>
    </div>

    <div class="hub-group">
      <div class="hub-group-head">
        <h2>可用模块</h2>
        <span class="hub-count">{{ readyModules.length }}</span>
      </div>
      <div class="bento-grid">
        <button
          v-for="mod in readyModules"
          :key="mod.id"
          type="button"
          class="bento-card ready"
          @click="handleTap(mod)"
        >
          <div class="bento-top">
            <span class="bento-icon active">
              <AppIcon :name="mod.icon" :size="20" />
            </span>
            <span class="module-badge ready">{{ mod.badge || '可用' }}</span>
          </div>
          <strong>{{ mod.name }}</strong>
          <p>{{ mod.description }}</p>
          <span class="bento-cat">{{ categoryLabels[mod.category] }}</span>
        </button>
      </div>
    </div>

    <div class="hub-group">
      <div class="hub-group-head">
        <h2>预留拓展位</h2>
        <span class="hub-count">{{ plannedModules.length }}</span>
      </div>
      <div class="bento-grid">
        <button
          v-for="mod in plannedModules"
          :key="mod.id"
          type="button"
          class="bento-card planned"
          @click="handleTap(mod)"
        >
          <div class="bento-top">
            <span class="bento-icon">
              <AppIcon :name="mod.icon" :size="20" />
            </span>
            <span class="module-badge">{{ mod.badge || '预留' }}</span>
          </div>
          <strong>{{ mod.name }}</strong>
          <p>{{ mod.description }}</p>
          <span class="bento-cat">{{ categoryLabels[mod.category] }}</span>
        </button>
      </div>
    </div>

    <div class="hub-tip">
      <AppIcon name="link" :size="15" />
      <span>开发者只需在 <code>src/modules/registry.ts</code> 注册新模块，并通过消息总线收发事件即可快速扩展。</span>
    </div>
  </section>
</template>
