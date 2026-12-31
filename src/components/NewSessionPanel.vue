<script setup lang="ts">
import type { MobileOption } from '@/types/protocol'
import { tipsStore } from '@/services/tipsStore'
import AppIcon from './AppIcon.vue'

defineProps<{
  teams: (MobileOption & { roles: string[] })[]
  engines: MobileOption[]
  roles: string[]
  task: boolean
  team: string
  role: number
  engine: string
  disabled: boolean
}>()

const emit = defineEmits<{
  'update:task': [val: boolean]
  'update:team': [val: string]
  'update:role': [val: number]
  'update:engine': [val: string]
  prefill: [text: string]
}>()

const chatStarters = [
  '帮我梳理一下当前项目的目录结构',
  '检查最近改动有没有潜在 Bug',
  '给我写一份简明的代码评审意见'
]

const taskStarters = [
  '分析当前项目性能瓶颈并输出优化方案',
  '梳理核心业务流程并给出重构计划',
  '排查最近报错原因并给出修复步骤'
]
</script>

<template>
  <section class="setup-panel">
    <div class="setup-hero">
      <div class="brand-mark small">
        <AppIcon name="logo" :size="22" />
      </div>
      <h1>今天想做什么？</h1>
      <p class="subtitle">
        {{ task ? '发起只读分析与规划任务，可在手机端直接审批' : '选择团队角色，立即开始对话' }}
      </p>
    </div>

    <nav class="segmented">
      <button type="button" :aria-pressed="!task" :disabled="disabled" @click="emit('update:task', false)">
        快速对话
      </button>
      <button type="button" :aria-pressed="task" :disabled="disabled" @click="emit('update:task', true)">
        新建任务
      </button>
    </nav>

    <p v-if="!teams.length" class="alert-banner">请先在电脑端创建 Agent 团队。</p>

    <div v-else class="card setup-card">
      <div class="setting-row">
        <span class="setting-label">团队</span>
        <select
          class="inline-select"
          :value="team"
          :disabled="disabled"
          @change="emit('update:team', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="t in teams" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
      </div>

      <template v-if="!task">
        <div class="setting-block">
          <span class="setting-label">角色</span>
          <div v-if="roles.length <= 6" class="chip-scroll">
            <button
              v-for="(r, i) in roles"
              :key="i"
              type="button"
              class="role-chip"
              :class="{ active: role === i }"
              :disabled="disabled"
              @click="emit('update:role', i)"
            >
              {{ r }}
            </button>
          </div>
          <select
            v-else
            class="inline-select full"
            :value="role"
            :disabled="disabled"
            @change="emit('update:role', Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="(r, i) in roles" :key="i" :value="i">{{ r }}</option>
          </select>
        </div>

        <div class="setting-row">
          <span class="setting-label">引擎</span>
          <select
            class="inline-select"
            :value="engine"
            :disabled="disabled"
            @change="emit('update:engine', ($event.target as HTMLSelectElement).value)"
          >
            <option value="">跟随角色配置</option>
            <option v-for="e in engines" :key="e.id" :value="e.id">{{ e.name }}</option>
          </select>
        </div>
      </template>

      <div v-else-if="!tipsStore.isDismissed('session.task-note')" class="task-note">
        <AppIcon name="sparkle" :size="16" />
        <span>计划生成后，你可以在此批准、要求修改或验收。</span>
        <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="tipsStore.dismiss('session.task-note')">
          <AppIcon name="close" :size="14" />
        </button>
      </div>
    </div>

    <div class="starter-section">
      <span class="starter-label">快速开始</span>
      <div class="starter-list">
        <button
          v-for="(item, idx) in task ? taskStarters : chatStarters"
          :key="idx"
          type="button"
          class="starter-chip"
          :disabled="disabled"
          @click="emit('prefill', item)"
        >
          <span>{{ item }}</span>
          <AppIcon name="chevron-right" :size="15" />
        </button>
      </div>
    </div>
  </section>
</template>
