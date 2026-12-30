<script setup lang="ts">
import { computed } from 'vue'
import { formatBytes, type MeetingModelId, type MeetingModelMirror } from '@/types/meeting'
import {
  cancelModelDownload,
  deleteModels,
  downloadModels,
  isMeetingNative,
  meetingState,
  setModelMirror
} from '@/services/meetingStore'
import AppIcon from '@/components/AppIcon.vue'

defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  close: []
  toast: [message: string]
}>()

const models = computed(() => meetingState.models)
const progress = computed(() => meetingState.modelProgress)
const downloading = computed(() => Boolean(models.value?.downloading))
const hasAnyDownloaded = computed(() => Boolean(models.value?.items.some((i) => i.downloaded)))

const asrIds: MeetingModelId[] = ['sense-voice', 'silero-vad']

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
            <p class="model-sheet-sub">模型下载至手机私有目录，识别过程无需联网</p>
          </div>
          <button type="button" class="icon-btn" aria-label="关闭" @click="handleBackdrop">
            <AppIcon name="close" :size="19" />
          </button>
        </div>

        <div class="mirror-row">
          <span class="mirror-label">下载源</span>
          <div class="mirror-pills">
            <button
              type="button"
              class="mirror-pill"
              :class="{ active: models?.mirror === 'hf-mirror' }"
              :disabled="downloading"
              @click="switchMirror('hf-mirror')"
            >
              国内加速
            </button>
            <button
              type="button"
              class="mirror-pill"
              :class="{ active: models?.mirror === 'huggingface' }"
              :disabled="downloading"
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
                  :disabled="downloading"
                  @click="handleDelete([item.id])"
                >
                  删除
                </button>
                <button
                  v-else-if="!item.downloaded"
                  type="button"
                  class="text-btn mini"
                  :disabled="downloading || !isMeetingNative"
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
            :disabled="downloading || !isMeetingNative"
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
            :disabled="downloading || !isMeetingNative"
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
              :disabled="downloading"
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
