<script setup lang="ts">
import { computed } from 'vue'
import {
  CURRENT_BUILD,
  CURRENT_VERSION,
  dismissUpdate,
  openBrowserDownload,
  startDownloadAndInstall,
  updateState
} from '@/services/updater'
import { openChangelog } from '@/services/changelog'
import { renderMarkdown } from '@/services/markdown'
import AppIcon from './AppIcon.vue'

const emit = defineEmits<{ toast: [message: string] }>()

const progressText = computed(() => {
  if (updateState.progress >= 0 && updateState.total > 0) {
    const cur = (updateState.downloaded / 1024 / 1024).toFixed(1)
    const tot = (updateState.total / 1024 / 1024).toFixed(1)
    return `${updateState.progress}% · ${cur} / ${tot} MB`
  }
  if (updateState.downloaded > 0) {
    return `已下载 ${(updateState.downloaded / 1024 / 1024).toFixed(1)} MB`
  }
  return '正在连接下载源…'
})

async function handleInstall() {
  const status = await startDownloadAndInstall()
  if (status === 'permission_required') {
    emit('toast', '请允许安装未知应用后重试')
  } else if (status === 'installing') {
    emit('toast', '下载完成，正在拉起系统安装器')
  } else if (status === 'error' && updateState.error) {
    emit('toast', updateState.error)
  }
}

function handleViewChangelog() {
  const targetVersion = updateState.latest?.version
  updateState.modalOpen = false
  openChangelog({ highlightVersion: targetVersion })
}
</script>

<template>
  <Teleport to="body">
    <Transition name="toast">
      <div v-if="updateState.modalOpen && updateState.latest" class="update-backdrop" @click.self="dismissUpdate">
        <section class="update-modal" role="dialog" aria-modal="true" aria-label="发现新版本">
          <div class="update-head">
            <span class="update-icon">
              <AppIcon name="sparkle" :size="20" />
            </span>
            <div>
              <h2>发现新版本</h2>
              <div class="update-ver-row">
                <span class="ver-old">v{{ CURRENT_VERSION }}<template v-if="CURRENT_BUILD > 0"> #{{ CURRENT_BUILD }}</template></span>
                <span class="ver-arrow">→</span>
                <span class="ver-new">v{{ updateState.latest.version }}<template v-if="updateState.latest.build > 0"> #{{ updateState.latest.build }}</template></span>
              </div>
            </div>
          </div>

          <div
            v-if="updateState.latest.notes"
            class="update-notes md-body changelog-md"
            v-html="renderMarkdown(updateState.latest.notes)"
          ></div>

          <div v-if="updateState.downloading" class="update-progress">
            <div class="progress-track">
              <div
                class="progress-fill"
                :style="{ width: (updateState.progress > 0 ? updateState.progress : 15) + '%' }"
              ></div>
            </div>
            <small>{{ progressText }}</small>
          </div>

          <p v-if="updateState.error" role="alert" class="alert-banner">{{ updateState.error }}</p>

          <div class="update-actions">
            <button
              type="button"
              class="btn btn-primary btn-block"
              :disabled="updateState.downloading"
              @click="handleInstall"
            >
              {{ updateState.downloading ? '正在下载安装包…' : '立即更新' }}
            </button>
            <div class="update-sub-actions">
              <button type="button" class="text-btn" :disabled="updateState.downloading" @click="handleViewChangelog">
                更新日志
              </button>
              <button type="button" class="text-btn" @click="openBrowserDownload">浏览器下载</button>
              <button type="button" class="text-btn muted" :disabled="updateState.downloading" @click="dismissUpdate">
                稍后再说
              </button>
            </div>
          </div>
        </section>
      </div>
    </Transition>
  </Teleport>
</template>
