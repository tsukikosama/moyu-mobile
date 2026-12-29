<script setup lang="ts">
import AppIcon, { type IconName } from './AppIcon.vue'

export type AppTab = 'workbench' | 'tools' | 'me'

defineProps<{
  active: AppTab
}>()

const emit = defineEmits<{
  'update:active': [tab: AppTab]
}>()

const items: { id: AppTab; label: string; icon: IconName }[] = [
  { id: 'workbench', label: '工作台', icon: 'sparkle' },
  { id: 'tools', label: '工具箱', icon: 'grid' },
  { id: 'me', label: '我的', icon: 'user' }
]
</script>

<template>
  <nav class="bottom-tabs" aria-label="主导航">
    <button
      v-for="item in items"
      :key="item.id"
      type="button"
      class="bottom-tab"
      :class="{ active: active === item.id }"
      :aria-current="active === item.id ? 'page' : undefined"
      @click="emit('update:active', item.id)"
    >
      <span class="tab-icon-wrap">
        <AppIcon :name="item.icon" :size="20" />
      </span>
      <span class="tab-label">{{ item.label }}</span>
    </button>
  </nav>
</template>
