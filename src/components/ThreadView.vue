<script setup lang="ts">
import { renderMarkdown } from '@/services/markdown'
import { isPhaseRunning, type MobileDetail } from '@/types/protocol'

defineProps<{
  detail: MobileDetail
}>()

const emit = defineEmits<{ toast: [message: string] }>()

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
    <!-- Task goal bubble -->
    <div v-if="detail.chatRole == null" class="bubble-me">{{ detail.goal }}</div>

    <!-- Plan card -->
    <details v-if="detail.plan" class="info-card" :open="detail.phase === 'approval'">
      <summary>任务计划</summary>
      <div class="md-body" v-html="renderMarkdown(detail.plan)"></div>
    </details>

    <!-- Steps progress -->
    <section v-if="detail.steps?.length" class="info-card">
      <div class="card-title">执行步骤 · {{ detail.steps.filter((s) => s.result).length }}/{{ detail.steps.length }}</div>
      <ul class="step-list">
        <li v-for="(s, i) in detail.steps" :key="i" :class="{ done: !!s.result }">
          <span class="step-mark">{{ s.result ? '✓' : i + 1 }}</span>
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
