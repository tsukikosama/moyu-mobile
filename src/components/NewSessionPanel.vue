<script setup lang="ts">
import { computed } from 'vue'
import type { MobileEngine, MobileSpace, MobileSubscriptionQuota, MobileTeam } from '@/types/protocol'
import { tipsStore } from '@/services/tipsStore'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  spaces: MobileSpace[]
  spaceId: string
  projects: string[]
  projectIndex: number
  taskMode: 'auto' | 'review'
  supportsDirect: boolean
  teams: MobileTeam[]
  engines: MobileEngine[]
  roles: string[]
  task: boolean
  team: string
  role: number
  engine: string
  disabled: boolean
  subscriptions?: MobileSubscriptionQuota[]
  online?: boolean
  quotaRefreshing?: boolean
}>()

const emit = defineEmits<{
  'update:spaceId': [val: string]
  'update:projectIndex': [val: number]
  'update:taskMode': [val: 'auto' | 'review']
  'update:task': [val: boolean]
  'update:team': [val: string]
  'update:role': [val: number]
  'update:engine': [val: string]
  prefill: [text: string]
  'refresh-quota': []
  'open-quota': []
}>()

const percentFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const subscriptionList = computed(() => props.subscriptions ?? [])
const activeQuotaItems = computed(() => subscriptionList.value.filter((s) => s.windows.length > 0))
function formatPercent(value: number) {
  return percentFmt.format(value)
}

const activeProject = computed(() =>
  props.supportsDirect && props.projectIndex >= 0 ? props.projects[props.projectIndex] ?? '' : ''
)
const isDirect = computed(() => Boolean(activeProject.value))
const activeTeam = computed(() => props.teams.find((t) => t.id === props.team))
const activeRoleEngineId = computed(() =>
  props.engine || activeTeam.value?.roleEngines?.[props.role] || ''
)
const activeRoleEngine = computed(() =>
  props.engines.find((e) => e.id === activeRoleEngineId.value)
)
const activeRoleReadOnly = computed(() =>
  Boolean(activeTeam.value?.roleReadOnly?.[props.role])
)
const directChatWarning = computed(() => {
  if (!isDirect.value || props.task) return ''
  if (activeRoleReadOnly.value) {
    return '当前角色为只读角色，无法直连修改代码，请切换其他角色或选择「仅纯对话（只读）」。'
  }
  if (activeRoleEngine.value && activeRoleEngine.value.cli === false) {
    return '工作空间直连对话需要 CLI 引擎，请在上方「引擎」中改选 CLI 或切换为「仅纯对话（只读）」。'
  }
  if (!props.engine && activeRoleEngineId.value && !activeRoleEngine.value) {
    if (activeRoleEngineId.value.startsWith('api:')) {
      return '当前角色默认使用全局 API，直连改代码请在上方「引擎」中选择 CLI。'
    }
  }
  return ''
})
const directTaskWarning = computed(() => {
  if (!isDirect.value || !props.task || !activeTeam.value) return ''
  const roleReadOnly = activeTeam.value.roleReadOnly
  const roleEngines = activeTeam.value.roleEngines
  if (!roleReadOnly || !roleEngines) return ''
  const startIdx = activeTeam.value.hasLead === false ? 0 : 1
  const workers = roleEngines.slice(startIdx).filter((_, i) => !roleReadOnly[startIdx + i])
  if (!workers.length) {
    return '当前团队没有可写执行角色，请切换团队或改为「仅纯对话（只读）」。'
  }
  const nonCli = workers.some((id) => {
    const found = props.engines.find((e) => e.id === id)
    return (found && found.cli === false) || id.startsWith('api:')
  })
  if (nonCli) {
    return '直连任务要求可写执行角色均使用 CLI 引擎，请在电脑端调整团队配置或改用「快速对话」直连。'
  }
  return ''
})

function shortDirName(path: string) {
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts[parts.length - 1] || path
}

const chatStarters = computed(() =>
  isDirect.value
    ? [
        '检查当前工作空间改动，修复问题并执行构建部署',
        '拉取最新代码并运行构建测试，汇报结果',
        '梳理当前项目结构并检查潜在 Bug'
      ]
    : [
        '帮我梳理一下当前项目的目录结构',
        '检查最近改动有没有潜在 Bug',
        '给我写一份简明的代码评审意见'
      ]
)

const taskStarters = computed(() =>
  isDirect.value
    ? [
        '更新当前项目代码并执行构建与部署流程',
        '排查最近报错原因，修复代码并验证构建',
        '完成指定需求修改并提交部署'
      ]
    : [
        '分析当前项目性能瓶颈并输出优化方案',
        '梳理核心业务流程并给出重构计划',
        '排查最近报错原因并给出修复步骤'
      ]
)
</script>

<template>
  <section class="setup-panel">
    <div class="setup-hero">
      <div class="brand-mark small">
        <AppIcon name="logo" :size="22" />
      </div>
      <h1>今天想做什么？</h1>
      <p class="subtitle">
        <template v-if="isDirect">
          {{ task ? '在所选项目目录直接执行代码更新与部署任务' : '直连所选工作空间项目，可对话改代码并执行部署' }}
        </template>
        <template v-else>
          {{ task ? '发起只读分析与规划任务，可在手机端直接审批' : '选择团队角色，立即开始对话' }}
        </template>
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

    <p v-if="!spaces.length" class="alert-banner">请先在电脑端添加并共享工作空间。</p>
    <p v-else-if="!teams.length" class="alert-banner">请先在电脑端创建 Agent 团队。</p>

    <div v-else class="card setup-card">
      <div class="setting-row">
        <span class="setting-label">工作空间</span>
        <select
          class="inline-select"
          :value="spaceId"
          :disabled="disabled"
          @change="emit('update:spaceId', ($event.target as HTMLSelectElement).value)"
        >
          <option v-for="s in spaces" :key="s.id" :value="s.id">
            {{ s.name }}{{ s.projects?.length ? ` (${s.projects.length})` : '' }}
          </option>
        </select>
      </div>

      <template v-if="supportsDirect && projects.length">
        <div class="setting-row">
          <span class="setting-label">项目目录</span>
          <select
            class="inline-select"
            :value="projectIndex"
            :disabled="disabled"
            @change="emit('update:projectIndex', Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="(p, i) in projects" :key="p" :value="i">
              直连 · {{ shortDirName(p) }}
            </option>
            <option :value="-1">仅纯对话（只读）</option>
          </select>
        </div>
        <div v-if="activeProject" class="project-path-bar">
          <span class="direct-badge">直连可写</span>
          <code class="project-path-text">{{ activeProject }}</code>
        </div>
      </template>
      <p v-else-if="!supportsDirect && projects.length === 0" class="inline-warn">
        请更新并重启桌面端摸鱼 App 以开启工作空间直连与部署能力。
      </p>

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
            <option
              v-for="e in engines"
              :key="e.id"
              :value="e.id"
              :disabled="isDirect && e.cli === false"
            >
              {{ e.name }}{{ isDirect && e.cli === false ? '（仅纯对话）' : '' }}
            </option>
          </select>
        </div>

        <p v-if="directChatWarning" class="inline-warn">{{ directChatWarning }}</p>
      </template>

      <template v-else>
        <div v-if="isDirect" class="setting-row">
          <span class="setting-label">执行方式</span>
          <select
            class="inline-select"
            :value="taskMode"
            :disabled="disabled"
            @change="emit('update:taskMode', ($event.target as HTMLSelectElement).value as 'auto' | 'review')"
          >
            <option value="auto">全自动执行</option>
            <option value="review">先审批再执行</option>
          </select>
        </div>
        <p v-if="directTaskWarning" class="inline-warn">{{ directTaskWarning }}</p>
        <div v-else-if="!tipsStore.isDismissed('session.task-note')" class="task-note">
          <AppIcon name="sparkle" :size="16" />
          <span>{{ isDirect ? '直连任务可直接改代码、构建与部署，改动即时生效。' : '计划生成后，你可以在此批准、要求修改或验收。' }}</span>
          <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="tipsStore.dismiss('session.task-note')">
            <AppIcon name="close" :size="14" />
          </button>
        </div>
      </template>
    </div>

    <section v-if="subscriptionList.length" class="card quota-summary-card">
      <div class="quota-summary-head">
        <strong>订阅剩余额度</strong>
        <div class="quota-summary-actions">
          <button
            type="button"
            class="quota-mini-btn"
            :disabled="!online || quotaRefreshing"
            @click="emit('refresh-quota')"
          >
            {{ quotaRefreshing ? '刷新中…' : '刷新' }}
          </button>
          <button type="button" class="quota-mini-btn" @click="emit('open-quota')">详情</button>
        </div>
      </div>

      <small v-if="quotaRefreshing && !activeQuotaItems.length" class="quota-summary-tip">
        正在同步电脑端剩余额度…
      </small>
      <div v-else-if="activeQuotaItems.length" class="quota-summary-list">
        <div v-for="item in activeQuotaItems" :key="item.id" class="quota-summary-group">
          <div class="quota-summary-name">
            <span>{{ item.name }}</span>
            <span v-if="item.plan" class="quota-plan-badge">{{ item.plan }}</span>
          </div>
          <div v-for="(quota, i) in item.windows" :key="i" class="quota-item compact">
            <div class="quota-row">
              <span>{{ quota.label }}</span>
              <strong :class="{ 'is-low': quota.remaining < 20 }">
                {{ formatPercent(quota.remaining) }}%
              </strong>
            </div>
            <div class="quota-bar">
              <span
                class="quota-bar-fill"
                :class="{ 'is-low': quota.remaining < 20 }"
                :style="{ width: `${Math.max(0, Math.min(100, quota.remaining))}%` }"
              ></span>
            </div>
          </div>
        </div>
      </div>
      <small v-else class="quota-summary-tip">
        暂未获取到可用订阅额度，点击「详情」查看原因或刷新。
      </small>
    </section>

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
