<script setup lang="ts">
import { computed } from 'vue'
import { renderMarkdown } from '@/services/markdown'
import { isPhaseRunning, type MobileDetail } from '@/types/protocol'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  detail: MobileDetail
}>()

const emit = defineEmits<{ toast: [message: string] }>()

const completedSteps = computed(() => props.detail.steps?.filter((s) => s.result).length ?? 0)
const totalSteps = computed(() => props.detail.steps?.length ?? 0)
const progressPercent = computed(() =>
  totalSteps.value ? Math.round((completedSteps.value / totalSteps.value) * 100) : 0
)

function handleContentClick(event: MouseEvent) {
  const target = event.target as HTMLElement | null
  const btn = target?.closest('.copy-code') as HTMLButtonElement | null
  if (!btn) return
  const raw = btn.getAttribute('data-code') ?? ''
  if (!navigator.clipboard) {
    emit('toast', '当前环境不支持复制')
    return
  }
  navigator.clipboard
    .writeText(raw)
    .then(() => {
      btn.textContent = '已复制'
      window.setTimeout(() => {
        btn.textContent = '复制'
      }, 1500)
    })
    .catch(() => emit('toast', '复制失败'))
}
</script>

<template>
  <div class="thread-content" @click="handleContentClick">
    <!-- Direct workspace path banner -->
    <div v-if="detail.projectPath" class="thread-project-bar">
      <span class="direct-badge">项目直连</span>
      <code class="project-path-text">{{ detail.projectPath }}</code>
    </div>

    <!-- Task goal bubble -->
    <div v-if="detail.chatRole == null" class="bubble-me">{{ detail.goal }}</div>

    <!-- Plan card -->
    <details v-if="detail.plan" class="info-card" :open="detail.phase === 'approval'">
      <summary class="card-summary">
        <span>任务计划</span>
        <span class="summary-tag">点击展开/收起</span>
      </summary>
      <div class="md-body plan-body" v-html="renderMarkdown(detail.plan)"></div>
    </details>

    <!-- Steps progress -->
    <section v-if="totalSteps" class="info-card">
      <div class="card-head-inline">
        <span class="card-title">执行进度</span>
        <span class="progress-text">{{ completedSteps }} / {{ totalSteps }}</span>
      </div>
      <div class="progress-track">
        <div class="progress-fill" :style="{ width: progressPercent + '%' }"></div>
      </div>
      <ul class="step-list">
        <li v-for="(s, i) in detail.steps" :key="i" :class="{ done: !!s.result }">
          <span class="step-mark">
            <AppIcon v-if="s.result" name="check" :size="12" />
            <template v-else>{{ i + 1 }}</template>
          </span>
          <div class="step-body">
            <strong>{{ detail.roles[s.role] ?? '角色' }}</strong>
            <p>{{ s.task }}</p>
          </div>
        </li>
      </ul>
    </section>

    <!-- System / user messages -->
    <div v-for="(m, i) in detail.messages" :key="'m-' + i" class="sys-msg">{{ m }}</div>

    <!-- Turns -->
    <article v-for="(t, i) in detail.turns" :key="'t-' + i" class="turn">
      <div v-if="t.question" class="bubble-me">{{ t.question }}</div>
      <div v-else-if="t.request" class="turn-req">{{ t.request }}</div>

      <div class="turn-meta">
        <span class="role-badge">{{ detail.roles[t.role] ?? 'Agent' }}</span>
        <span class="engine-name">{{ t.name }}</span>
      </div>

      <div v-if="t.answer" class="md-body bubble-ai" v-html="renderMarkdown(t.answer)"></div>
      <div v-else-if="t.error" role="alert" class="alert-banner">{{ t.error }}</div>
    </article>

    <!-- Streaming output -->
    <div v-if="isPhaseRunning(detail.phase)" class="streaming-box" aria-live="off">
      <div class="streaming-head">
        <span class="pulse-dot"></span>
        <span>正在处理…</span>
      </div>
      <pre v-if="detail.output" class="streaming-text">{{ detail.output }}</pre>
    </div>

    <!-- Review -->
    <section v-if="detail.review" class="info-card review-card">
      <div class="card-title">复核结果</div>
      <div class="md-body" v-html="renderMarkdown(detail.review)"></div>
    </section>

    <!-- Error -->
    <div v-if="detail.error" role="alert" class="alert-banner">{{ detail.error }}</div>

    <!-- Queued chats -->
    <div v-for="(m, i) in detail.pendingChats" :key="'q-' + i" class="bubble-me queued">
      <small>排队 {{ i + 1 }}</small>
      {{ m.text }}
    </div>
  </div>
</template>
