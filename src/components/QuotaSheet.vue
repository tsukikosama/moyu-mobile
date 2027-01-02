<script setup lang="ts">
import type { MobileSubscriptionQuota } from '@/types/protocol'
import AppIcon from './AppIcon.vue'

defineProps<{
  open: boolean
  subscriptions: MobileSubscriptionQuota[]
  online: boolean
  refreshing: boolean
}>()

const emit = defineEmits<{
  close: []
  refresh: []
}>()

const percentFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const resetTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit'
})

function formatPercent(value: number) {
  return percentFmt.format(value)
}

function formatResetTime(ts?: number) {
  return ts ? resetTimeFmt.format(ts) : ''
}

function formatUpdatedAt(ts?: number) {
  if (!ts) return ''
  return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}
</script>

<template>
  <Teleport to="body">
    <Transition name="toast">
      <div v-if="open" class="changelog-backdrop" @click.self="emit('close')">
        <section class="changelog-sheet quota-sheet" role="dialog" aria-modal="true" aria-label="订阅剩余额度">
          <div class="changelog-handle" aria-hidden="true"></div>

          <header class="changelog-head">
            <div class="changelog-title-group">
              <span class="changelog-icon">
                <AppIcon name="bolt" :size="18" />
              </span>
              <div>
                <h2>订阅剩余额度</h2>
                <div class="changelog-sub">
                  <span>同步自电脑端 Agent 订阅</span>
                </div>
              </div>
            </div>
            <div class="changelog-head-actions">
              <button
                type="button"
                class="mini-icon-btn"
                aria-label="刷新订阅额度"
                :disabled="!online || refreshing"
                @click="emit('refresh')"
              >
                <AppIcon name="refresh" :size="17" :class="{ spinning: refreshing }" />
              </button>
              <button
                type="button"
                class="mini-icon-btn"
                aria-label="关闭订阅额度"
                @click="emit('close')"
              >
                <AppIcon name="close" :size="18" />
              </button>
            </div>
          </header>

          <div class="quota-sheet-body">
            <div v-if="!subscriptions.length" class="quota-empty">
              暂无订阅额度信息，请确认电脑端已升级至最新版本并登录订阅账号。
            </div>

            <section v-for="item in subscriptions" :key="item.id" class="quota-card">
              <div class="quota-card-head">
                <div class="quota-card-title">
                  <strong>{{ item.name }}</strong>
                  <span v-if="item.plan" class="quota-plan-badge">{{ item.plan }}</span>
                </div>
                <small v-if="item.loading" class="quota-updated">查询中…</small>
                <small v-else-if="item.updatedAt" class="quota-updated">
                  {{ formatUpdatedAt(item.updatedAt) }} 更新
                </small>
              </div>

              <p v-if="!item.loading && !item.windows.length" class="quota-empty inline">
                {{ item.error || '当前账号未返回订阅额度' }}
              </p>

              <div v-for="(quota, i) in item.windows" :key="i" class="quota-item">
                <div class="quota-row">
                  <span>{{ quota.label }}</span>
                  <strong :class="{ 'is-low': quota.remaining < 20 }">
                    剩余 {{ formatPercent(quota.remaining) }}%
                  </strong>
                </div>
                <div
                  class="quota-bar"
                  role="progressbar"
                  :aria-label="`${quota.label}剩余额度`"
                  :aria-valuenow="quota.remaining"
                  :aria-valuemin="0"
                  :aria-valuemax="100"
                >
                  <span
                    class="quota-bar-fill"
                    :class="{ 'is-low': quota.remaining < 20 }"
                    :style="{ width: `${Math.max(0, Math.min(100, quota.remaining))}%` }"
                  ></span>
                </div>
                <small v-if="quota.resetsAt" class="quota-reset">
                  {{ formatResetTime(quota.resetsAt) }} 预计恢复
                </small>
              </div>
            </section>
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>
