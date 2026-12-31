<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { formatBytes, type MeetingModelId, type MeetingModelMirror } from '@/types/meeting'
import {
  cancelModelDownload,
  deleteModels,
  downloadModels,
  importModelsFromFolder,
  isMeetingNative,
  meetingState,
  migrateModelsToShared,
  refreshModels,
  requestSharedStoragePermission,
  setModelMirror
} from '@/services/meetingStore'
import AppIcon from '@/components/AppIcon.vue'

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  close: []
  toast: [message: string]
}>()

const storageBusy = ref(false)
const models = computed(() => meetingState.models)
const progress = computed(() => meetingState.modelProgress)
const downloading = computed(() => Boolean(models.value?.downloading))
const isBusy = computed(() => downloading.value || storageBusy.value)
const hasAnyDownloaded = computed(() => Boolean(models.value?.items.some((i) => i.downloaded)))
const isSharedStorage = computed(
  () => models.value?.storageMode === 'shared' || Boolean(models.value?.hasSharedStorageAccess)
)
const hasPrivateModels = computed(() => Boolean(models.value?.hasPrivateModels))
const friendlySharedPath = 'Documents/MoyuAgent/meeting-models'

const asrIds: MeetingModelId[] = ['sense-voice', 'silero-vad']

watch(
  () => props.open,
  (open) => {
    if (open && isMeetingNative && !downloading.value) {
      void refreshModels().catch(() => {})
    }
  }
)

async function handleEnableSharedStorage() {
  if (!isMeetingNative || isBusy.value) return
  storageBusy.value = true
  try {
    const res = await requestSharedStoragePermission()
    if (!res.granted) {
      emit('toast', '未授予文件访问权限，模型将继续保存在应用私有目录')
    } else if (res.migratedCount > 0) {
      emit('toast', '已开启共享存储并将已有模型迁移至共享目录，卸载重装无需重新下载')
    } else if (res.state.readyForAsr) {
      emit('toast', '已自动检测到共享目录中的语音模型，无需重新下载')
    } else {
      emit('toast', '已开启共享存储，后续下载的模型卸载重装将自动保留')
    }
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '开启共享存储失败')
  } finally {
    storageBusy.value = false
  }
}

async function handleMigrateToShared() {
  if (!isMeetingNative || isBusy.value) return
  storageBusy.value = true
  try {
    const res = await migrateModelsToShared()
    if (res.migratedCount > 0) {
      emit('toast', `已迁移 ${res.migratedCount} 个模型文件至共享目录`)
    } else if (res.cleanedCount > 0) {
      emit('toast', '共享目录已存在完整模型，已清理私有目录副本')
    } else {
      emit('toast', '私有目录中没有需要迁移的模型文件')
    }
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '迁移失败')
  } finally {
    storageBusy.value = false
  }
}

async function handleImportFolder() {
  if (!isMeetingNative || isBusy.value) return
  storageBusy.value = true
  try {
    const res = await importModelsFromFolder()
    if (res.canceled) return
    if (res.importedCount > 0) {
      emit('toast', `已从所选文件夹导入 ${res.importedCount} 个模型文件`)
    } else {
      emit('toast', '所选目录未发现可导入的新模型文件')
    }
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '导入模型失败')
  } finally {
    storageBusy.value = false
  }
}

async function switchMirror(mirror: MeetingModelMirror) {
  try {
    await setModelMirror(mirror)
    emit('toast', mirror === 'hf-mirror' ? '已切换至国内镜像 hf-mirror' : '已切换至官方源 HuggingFace')
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '切换镜像失败')
  }
}

async function handleDownload(ids?: MeetingModelId[]) {
  if (!isMeetingNative) {
    emit('toast', '请在 Android 客户端中下载离线模型')
    return
  }
  try {
    await downloadModels(ids)
    emit('toast', '模型下载完成')
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '下载失败，可尝试切换镜像后重试')
  }
}

async function handleCancel() {
  await cancelModelDownload()
  emit('toast', '已取消下载')
}

async function handleDelete(ids?: MeetingModelId[]) {
  const label = ids ? '该模型' : '全部离线模型'
  if (!window.confirm(`确定删除${label}以释放手机存储空间吗？`)) return
  try {
    await deleteModels(ids)
    emit('toast', `已删除${label}`)
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '删除失败')
  }
}

function handleBackdrop() {
  if (downloading.value) {
    emit('toast', '模型正在下载中，可先点击取消下载')
    return
  }
  if (storageBusy.value) {
    emit('toast', '正在处理模型存储，请稍候')
    return
  }
  emit('close')
}
</script>

<template>
  <Transition name="fade">
    <div v-if="open" class="update-backdrop" @click.self="handleBackdrop">
      <div class="update-modal model-sheet" role="dialog" aria-label="离线语音模型管理">
        <div class="model-sheet-head">
          <div>
            <h2>离线语音模型</h2>
            <p class="model-sheet-sub">
              {{
                isSharedStorage
                  ? '模型保存在共享目录，卸载重装无需重新下载'
                  : '识别过程完全离线，开启共享存储可跨卸载保留模型'
              }}
            </p>
          </div>
          <button type="button" class="icon-btn" aria-label="关闭" @click="handleBackdrop">
            <AppIcon name="close" :size="19" />
          </button>
        </div>

        <div v-if="isMeetingNative" class="model-storage-card" :class="{ shared: isSharedStorage }">
          <div class="model-storage-top">
            <span class="model-storage-title">
              <AppIcon :name="isSharedStorage ? 'check' : 'folder'" :size="15" />
              <template v-if="isSharedStorage">跨卸载保留已开启</template>
              <template v-else-if="hasAnyDownloaded">当前在应用私有目录（卸载会被清空）</template>
              <template v-else>之前下载过模型？授权后自动复用</template>
            </span>
          </div>
          <p class="model-storage-desc">
            <template v-if="isSharedStorage">
              模型保存在共享目录，卸载重装后会自动识别复用。
            </template>
            <template v-else-if="hasAnyDownloaded">
              开启共享存储后会自动迁移至共享目录，后续卸载重装无需重新下载。
            </template>
            <template v-else>
              开启共享存储后，模型将保存在以下目录，卸载重装后无需重新下载。
            </template>
          </p>
          <code class="model-storage-path">{{ friendlySharedPath }}</code>
          <div class="model-storage-actions">
            <button
              v-if="!isSharedStorage"
              type="button"
              class="btn btn-primary"
              :disabled="isBusy"
              @click="handleEnableSharedStorage"
            >
              {{ hasAnyDownloaded ? '开启并迁移至共享目录' : '授权并检测已有模型' }}
            </button>
            <button
              v-else-if="hasPrivateModels"
              type="button"
              class="btn btn-primary"
              :disabled="isBusy"
              @click="handleMigrateToShared"
            >
              迁移私有目录旧模型
            </button>
            <button
              type="button"
              class="btn btn-soft"
              :disabled="isBusy"
              @click="handleImportFolder"
            >
              从文件夹导入
            </button>
          </div>
        </div>

        <div class="mirror-row">
          <span class="mirror-label">下载源</span>
          <div class="mirror-pills">
            <button
              type="button"
              class="mirror-pill"
              :class="{ active: models?.mirror === 'hf-mirror' }"
              :disabled="isBusy"
              @click="switchMirror('hf-mirror')"
            >
              国内加速
            </button>
            <button
              type="button"
              class="mirror-pill"
              :class="{ active: models?.mirror === 'huggingface' }"
              :disabled="isBusy"
              @click="switchMirror('huggingface')"
            >
              HuggingFace
            </button>
          </div>
        </div>

        <div v-if="downloading && progress" class="model-progress-box">
          <div class="model-progress-meta">
            <strong>正在下载 {{ progress.fileName }}</strong>
            <span>{{ progress.overallPercent }}%</span>
          </div>
          <div class="progress-track">
            <div class="progress-fill" :style="{ width: `${progress.overallPercent}%` }"></div>
          </div>
          <div class="model-progress-foot">
            <small>{{ formatBytes(progress.receivedBytes) }} / {{ formatBytes(progress.totalBytes) }}</small>
            <button type="button" class="text-btn danger" @click="handleCancel">取消下载</button>
          </div>
        </div>

        <div class="model-list">
          <div v-for="item in models?.items ?? []" :key="item.id" class="model-item">
            <div class="model-item-main">
              <div class="model-item-title">
                <strong>{{ item.name }}</strong>
                <span class="model-tag" :class="item.requiredFor">
                  {{ item.requiredFor === 'asr' ? '基础转写' : '多人声纹' }}
                </span>
              </div>
              <p>{{ item.description }}</p>
              <div class="model-item-foot">
                <span class="model-size">{{ formatBytes(item.totalBytes) }}</span>
                <span v-if="item.downloaded" class="model-done">
                  <AppIcon name="check" :size="13" />
                  已就绪
                </span>
                <button
                  v-if="item.downloaded && isMeetingNative"
                  type="button"
                  class="text-btn danger mini"
                  :disabled="isBusy"
                  @click="handleDelete([item.id])"
                >
                  删除
                </button>
                <button
                  v-else-if="!item.downloaded"
                  type="button"
                  class="text-btn mini"
                  :disabled="isBusy || !isMeetingNative"
                  @click="handleDownload([item.id])"
                >
                  下载
                </button>
              </div>
            </div>
          </div>
        </div>

        <div class="model-sheet-actions">
          <button
            v-if="!models?.readyForAsr"
            type="button"
            class="btn btn-primary"
            :disabled="isBusy || !isMeetingNative"
            @click="handleDownload(asrIds)"
          >
            <AppIcon name="download" :size="17" />
            <span>下载基础转写 (~230 MB)</span>
          </button>
          <button
            v-if="!models?.readyForDiarization"
            type="button"
            class="btn"
            :class="models?.readyForAsr ? 'btn-primary' : 'btn-soft'"
            :disabled="isBusy || !isMeetingNative"
            @click="handleDownload(undefined)"
          >
            <AppIcon name="download" :size="17" />
            <span>{{ models?.readyForAsr ? '补充下载多人声纹 (~33 MB)' : '下载全部含声纹 (~265 MB)' }}</span>
          </button>
          <div class="model-sheet-footer">
            <button
              v-if="hasAnyDownloaded && isMeetingNative"
              type="button"
              class="text-btn danger"
              :disabled="isBusy"
              @click="handleDelete(undefined)"
            >
              清理全部模型
            </button>
            <button type="button" class="text-btn" @click="handleBackdrop">完成</button>
          </div>
        </div>
      </div>
    </div>
  </Transition>
</template>
