<script setup lang="ts">
import { computed, ref } from 'vue'
import { phaseLabels, phaseTone, type MobileJob, type MobileSpace } from '@/types/protocol'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  open: boolean
  spaces: MobileSpace[]
  spaceId: string
  jobs: MobileJob[]
  selectedId: string
  hostName: string
  hostUrl: string
  sending: boolean
}>()

const emit = defineEmits<{
  close: []
  'update:spaceId': [id: string]
  select: [id: string]
  switchHost: []
}>()

const query = ref('')
const filter = ref<'all' | 'chat' | 'task'>('all')

const filteredJobs = computed(() => {
  const q = query.value.trim().toLowerCase()
  return props.jobs.filter((j) => {
    if (j.space !== props.spaceId) return false
    if (filter.value === 'chat' && j.chatRole == null) return false
    if (filter.value === 'task' && j.chatRole != null) return false
    if (q && !j.goal.toLowerCase().includes(q)) return false
    return true
  })
})

function shortDirName(path: string) {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

function formatTime(ts: number) {
  const d = new Date(ts)
  const now = new Date()
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' })
}
</script>

<template>
  <Teleport to="body">
    <Transition name="drawer">
      <div v-if="open" class="drawer-backdrop" @click.self="emit('close')">
        <aside class="drawer" aria-label="工作空间与历史会话">
          <header class="drawer-head">
            <div class="drawer-brand">
              <span class="drawer-logo">
                <AppIcon name="logo" :size="16" />
              </span>
              <strong>工作空间</strong>
            </div>
            <button type="button" class="icon-btn" aria-label="关闭" @click="emit('close')">
              <AppIcon name="close" />
            </button>
          </header>

          <div class="drawer-body">
            <select
              aria-label="选择工作空间"
              class="space-select"
              :value="spaceId"
              :disabled="sending"
              @change="emit('update:spaceId', ($event.target as HTMLSelectElement).value)"
            >
              <option v-for="s in spaces" :key="s.id" :value="s.id">
                {{ s.name }}{{ s.projects?.length ? `（${s.projects.length} 个目录）` : '' }}
              </option>
            </select>

            <button
              type="button"
              class="btn btn-primary btn-block"
              :disabled="sending"
              @click="emit('select', '')"
            >
              <AppIcon name="plus" :size="18" />
              <span>新建会话</span>
            </button>

            <div class="drawer-controls">
              <div class="search-wrap">
                <AppIcon name="search" :size="16" class="search-icon" />
                <input v-model="query" type="search" placeholder="搜索会话…" class="search-input" />
              </div>
              <div class="segmented compact">
                <button type="button" :aria-pressed="filter === 'all'" @click="filter = 'all'">全部</button>
                <button type="button" :aria-pressed="filter === 'chat'" @click="filter = 'chat'">对话</button>
                <button type="button" :aria-pressed="filter === 'task'" @click="filter = 'task'">任务</button>
              </div>
            </div>

            <div class="drawer-label">历史会话 · {{ filteredJobs.length }}</div>

            <div class="history-list">
              <button
                v-for="j in filteredJobs"
                :key="j.id"
                type="button"
                class="history-item"
                :class="{ active: j.id === selectedId }"
                :disabled="sending"
                @click="emit('select', j.id)"
              >
                <strong class="history-title">{{ j.goal }}</strong>
                <div class="history-meta">
                  <span class="phase-dot" :data-tone="phaseTone(j.phase)"></span>
                  <span>{{ j.chatRole == null ? '任务' : '对话' }} · {{ phaseLabels[j.phase] }}</span>
                  <span v-if="j.projectPath" class="history-direct-tag">直连 · {{ shortDirName(j.projectPath) }}</span>
                  <span class="history-time">{{ formatTime(j.created) }}</span>
                </div>
              </button>
              <p v-if="!filteredJobs.length" class="empty-hint">暂无匹配的会话</p>
            </div>
          </div>

          <footer class="drawer-foot">
            <div class="host-pill">
              <strong>{{ hostName || '已连接电脑' }}</strong>
              <small>{{ hostUrl }}</small>
            </div>
            <button type="button" class="btn btn-soft switch-btn" @click="emit('switchHost')">
              <AppIcon name="switch" :size="15" />
              <span>切换</span>
            </button>
          </footer>
        </aside>
      </div>
    </Transition>
  </Teleport>
</template>
