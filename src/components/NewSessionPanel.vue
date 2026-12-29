<script setup lang="ts">
import type { MobileOption } from '@/types/protocol'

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
}>()
</script>

<template>
  <section class="setup-panel">
    <div class="brand-mark small">M</div>
    <h1>今天想做什么？</h1>

    <nav class="segmented">
      <button type="button" :aria-pressed="!task" :disabled="disabled" @click="emit('update:task', false)">
        快速对话
      </button>
      <button type="button" :aria-pressed="task" :disabled="disabled" @click="emit('update:task', true)">
        新建任务
      </button>
    </nav>

    <p v-if="!teams.length" class="alert-banner">请先在电脑端创建 Agent 团队。</p>

    <div class="card setup-card">
      <label class="field">
        <span>团队</span>
        <select :value="team" :disabled="disabled" @change="emit('update:team', ($event.target as HTMLSelectElement).value)">
          <option v-for="t in teams" :key="t.id" :value="t.id">{{ t.name }}</option>
        </select>
      </label>

      <template v-if="!task">
        <label class="field">
          <span>角色</span>
          <select :value="role" :disabled="disabled" @change="emit('update:role', Number(($event.target as HTMLSelectElement).value))">
            <option v-for="(r, i) in roles" :key="i" :value="i">{{ r }}</option>
          </select>
        </label>

        <label class="field">
          <span>Agent 引擎</span>
          <select :value="engine" :disabled="disabled" @change="emit('update:engine', ($event.target as HTMLSelectElement).value)">
            <option value="">跟随角色配置</option>
            <option v-for="e in engines" :key="e.id" :value="e.id">{{ e.name }}</option>
          </select>
        </label>
      </template>

      <p v-else class="hint">
        发起只读分析/规划任务。计划生成后，你可以直接在手机端审批、要求修改或验收。
      </p>
    </div>
  </section>
</template>
