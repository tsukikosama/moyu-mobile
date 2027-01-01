<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  changelogState,
  closeChangelog,
  loadChangelog,
  openReleasesPage,
  type ChangelogEntry
} from '@/services/changelog'
import { CURRENT_BUILD, CURRENT_VERSION, isNewerVersion, updateState } from '@/services/updater'
import { renderMarkdown } from '@/services/markdown'
import AppIcon from './AppIcon.vue'

const emit = defineEmits<{ toast: [message: string] }>()

const expandedVersions = ref<Set<string>>(new Set())

const sourceLabel = computed(() => {
  if (changelogState.loading) return '同步中…'
  if (changelogState.source === 'remote') return '已同步最新'
  if (changelogState.source === 'cache') return '离线缓存'
  return '内置记录'
})

function resetExpanded() {
  const next = new Set<string>()
  const entries = changelogState.entries
  for (let i = 0; i < Math.min(3, entries.length); i++) {
    next.add(entries[i].version)
  }
  if (changelogState.highlightVersion) {
    next.add(changelogState.highlightVersion)
  }
  next.add(CURRENT_VERSION)
  expandedVersions.value = next
}

watch(
  () => changelogState.open,
  (open) => {
    if (open) resetExpanded()
  }
)

watch(
  () => changelogState.entries.length,
  () => {
    if (changelogState.open && expandedVersions.value.size === 0) {
      resetExpanded()
    }
  }
)

function isExpanded(version: string): boolean {
  return expandedVersions.value.has(version)
}

const allExpanded = computed(
  () =>
    changelogState.entries.length > 0 &&
    changelogState.entries.every((item) => expandedVersions.value.has(item.version))
)

function toggleExpandAll() {
  if (allExpanded.value) {
    resetExpanded()
    return
  }
  expandedVersions.value = new Set(changelogState.entries.map((item) => item.version))
}

function toggleVersion(version: string) {
  const next = new Set(expandedVersions.value)
  if (next.has(version)) {
    next.delete(version)
  } else {
    next.add(version)
  }
  expandedVersions.value = next
}

function isCurrent(entry: ChangelogEntry): boolean {
  return entry.version === CURRENT_VERSION
}

function isNewer(entry: ChangelogEntry): boolean {
  return isNewerVersion(entry.version, entry.build ?? 0, CURRENT_VERSION, CURRENT_BUILD)
}

function formatDate(raw: string): string {
  if (!raw) return ''
  const match = raw.match(/^(\d{4}-\d{2}-\d{2})/)
  if (match) return match[1]
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return ''
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

async function handleRefresh() {
  await loadChangelog(true)
  if (changelogState.error) {
    emit('toast', '拉取在线日志失败，已展示本地记录')
  } else if (changelogState.source === 'remote') {
    emit('toast', '已更新至最新变更记录')
  }
}

function handleOpenUpdate() {
  closeChangelog()
  if (updateState.latest) {
    updateState.modalOpen = true
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition name="toast">
      <div v-if="changelogState.open" class="changelog-backdrop" @click.self="closeChangelog">
        <section class="changelog-sheet" role="dialog" aria-modal="true" aria-label="更新日志">
          <div class="changelog-handle" aria-hidden="true"></div>

          <header class="changelog-head">
            <div class="changelog-title-group">
              <span class="changelog-icon">
                <AppIcon name="sparkle" :size="18" />
              </span>
              <div>
                <h2>更新日志</h2>
                <div class="changelog-sub">
                  <span>当前 v{{ CURRENT_VERSION }}</span>
                  <span class="changelog-dot">·</span>
                  <span>{{ changelogState.entries.length }} 个版本</span>
                  <span class="changelog-dot">·</span>
                  <span>{{ sourceLabel }}</span>
                </div>
              </div>
            </div>
            <div class="changelog-head-actions">
              <button
                type="button"
                class="mini-icon-btn"
                aria-label="刷新更新日志"
                :disabled="changelogState.loading"
                @click="handleRefresh"
              >
                <AppIcon
                  name="refresh"
                  :size="17"
                  :class="{ spinning: changelogState.loading }"
                />
              </button>
              <button
                type="button"
                class="mini-icon-btn"
                aria-label="关闭更新日志"
                @click="closeChangelog"
              >
                <AppIcon name="close" :size="18" />
              </button>
            </div>
          </header>

          <div v-if="changelogState.justUpdated" class="changelog-banner success">
            <AppIcon name="check" :size="16" />
            <span>已升级至 <strong>v{{ CURRENT_VERSION }}</strong>，快来看看本次更新了什么</span>
          </div>

          <div v-else-if="updateState.available && updateState.latest" class="changelog-banner upgrade">
            <div class="changelog-banner-text">
              <strong>发现新版本 v{{ updateState.latest.version }}</strong>
              <small>点击立即下载安装最新版本</small>
            </div>
            <button type="button" class="btn btn-primary changelog-upgrade-btn" @click="handleOpenUpdate">
              立即更新
            </button>
          </div>

          <div class="changelog-body">
            <div v-if="!changelogState.entries.length" class="changelog-empty">
              暂无更新记录
            </div>

            <article
              v-for="entry in changelogState.entries"
              :key="entry.version"
              class="changelog-item"
              :class="{
                current: isCurrent(entry),
                highlighted: entry.version === changelogState.highlightVersion,
                expanded: isExpanded(entry.version)
              }"
            >
              <button
                type="button"
                class="changelog-item-head"
                :aria-expanded="isExpanded(entry.version)"
                @click="toggleVersion(entry.version)"
              >
                <div class="changelog-item-meta">
                  <span class="changelog-ver">{{ entry.title || `v${entry.version}` }}</span>
                  <span v-if="isCurrent(entry)" class="changelog-tag current">当前</span>
                  <span v-else-if="isNewer(entry)" class="changelog-tag newer">新版本</span>
                  <span v-if="formatDate(entry.publishedAt)" class="changelog-date">
                    {{ formatDate(entry.publishedAt) }}
                  </span>
                </div>
                <AppIcon
                  name="chevron-right"
                  :size="15"
                  class="changelog-chevron"
                  :class="{ open: isExpanded(entry.version) }"
                />
              </button>

              <div v-if="isExpanded(entry.version)" class="changelog-item-content">
                <div
                  class="md-body changelog-md"
                  v-html="renderMarkdown(entry.notes || '常规功能优化与问题修复。')"
                ></div>
              </div>
            </article>
          </div>

          <footer class="changelog-foot">
            <div class="changelog-foot-left">
              <button
                v-if="changelogState.entries.length > 3"
                type="button"
                class="text-btn"
                @click="toggleExpandAll"
              >
                {{ allExpanded ? '仅展开近期' : '展开全部' }}
              </button>
              <button type="button" class="text-btn muted" @click="openReleasesPage()">
                GitHub 发布页
              </button>
            </div>
            <button type="button" class="btn btn-soft changelog-close-btn" @click="closeChangelog">
              我知道了
            </button>
          </footer>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>
