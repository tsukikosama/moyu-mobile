<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import {
  cancelVoiceDictation,
  initMeetingAsr,
  isMeetingNative,
  meetingState,
  startVoiceDictation,
  stopVoiceDictation,
  voiceInputState
} from '@/services/meetingStore'
import { formatMeetingTime } from '@/types/meeting'
import AppIcon from './AppIcon.vue'

export interface ComposerImageAttachment {
  preview: string
  name: string
  size: number
  status: 'uploading' | 'ready' | 'error'
  error?: string
}

const props = defineProps<{
  modelValue: string
  roles: string[]
  role: number
  showRolePicker: boolean
  disabled: boolean
  sending: boolean
  attachment?: ComposerImageAttachment
  canAttach: boolean
  running: boolean
  locked: boolean
  lockedLabel: string
  placeholder: string
  error: string
  sessionKey?: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'update:role': [value: number]
  image: [file: File]
  retryImage: []
  removeImage: []
  previewImage: [src: string]
  stop: []
  submit: []
  toast: [message: string]
  'open-model-sheet': []
  dismissError: []
}>()

const textareaRef = ref<HTMLTextAreaElement>()

const isVoiceActive = computed(() => voiceInputState.phase !== 'idle')
const isVoiceBusy = computed(
  () => voiceInputState.phase === 'starting' || voiceInputState.phase === 'stopping'
)
const needsModelBadge = computed(
  () =>
    isMeetingNative &&
    meetingState.initialized &&
    Boolean(meetingState.models && !meetingState.models.readyForAsr)
)
const voiceStatusLabel = computed(() => {
  if (voiceInputState.phase === 'starting') return '正在启动…'
  if (voiceInputState.phase === 'stopping') return '整理识别…'
  return formatMeetingTime(voiceInputState.durationSec)
})
const effectivePlaceholder = computed(() =>
  isVoiceActive.value ? '请直接说话，文字将实时填入…' : props.placeholder
)

async function haptic() {
  try {
    await Haptics.impact({ style: ImpactStyle.Light })
  } catch {
    // Ignore on web
  }
}

function autoResize() {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 132) + 'px'
}

watch(
  () => props.modelValue,
  () => {
    void nextTick(() => {
      autoResize()
      if (isVoiceActive.value && textareaRef.value) {
        textareaRef.value.scrollTop = textareaRef.value.scrollHeight
      }
    })
  }
)

watch(
  () => props.locked,
  (isLocked) => {
    if (isLocked && isVoiceActive.value) {
      void cancelVoiceDictation()
    }
  }
)

watch(
  () => props.sessionKey,
  () => {
    if (isVoiceActive.value) {
      void cancelVoiceDictation()
    }
  }
)

onMounted(() => {
  if (isMeetingNative) {
    void initMeetingAsr().catch(() => {})
  }
})

onBeforeUnmount(() => {
  if (isVoiceActive.value) {
    void cancelVoiceDictation()
  }
})

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLTextAreaElement).value)
  autoResize()
}

const imageInput = ref<HTMLInputElement>()
const imageReady = computed(() => props.attachment?.status === 'ready')
const imageBlocked = computed(
  () => !!props.attachment && props.attachment.status !== 'ready'
)
const canSubmit = computed(
  () =>
    !isVoiceActive.value &&
    !props.disabled &&
    !props.sending &&
    !props.running &&
    !imageBlocked.value &&
    (Boolean(props.modelValue.trim()) || imageReady.value)
)

function formatFileSize(bytes: number): string {
  if (!bytes || bytes < 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function chooseImage(event: Event) {
  const input = event.target as HTMLInputElement
  if (input.files?.[0]) emit('image', input.files[0])
  input.value = ''
}

function onPaste(event: ClipboardEvent) {
  if (!props.canAttach || props.disabled || props.sending || props.running) return
  const items = event.clipboardData?.items
  if (!items) return
  for (const item of items) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (file) {
        event.preventDefault()
        emit('image', file)
        return
      }
    }
  }
}

function onSubmit() {
  if (!canSubmit.value) return
  emit('submit')
}

async function toggleVoice() {
  if (isVoiceBusy.value) return
  if (voiceInputState.phase === 'listening') {
    await handleFinishVoice()
    return
  }
  if (props.disabled || props.sending) return

  await haptic()
  const res = await startVoiceDictation({
    baseText: props.modelValue,
    onText: (merged) => emit('update:modelValue', merged),
    onError: (msg) => emit('toast', msg)
  })

  if (!res.ok) {
    if (res.reason === 'need-model') {
      if (res.message) emit('toast', res.message)
      emit('open-model-sheet')
    } else if (res.message) {
      emit('toast', res.message)
    }
  }
}

async function handleFinishVoice() {
  if (voiceInputState.phase !== 'listening') return
  await haptic()
  const { spokenText } = await stopVoiceDictation()
  if (!spokenText.trim()) {
    emit('toast', '未检测到有效语音')
  }
  void nextTick(() => {
    autoResize()
    textareaRef.value?.focus()
  })
}

async function handleCancelVoice() {
  await haptic()
  await cancelVoiceDictation()
  emit('toast', '已取消语音输入')
  void nextTick(() => autoResize())
}

function handleClear() {
  emit('update:modelValue', '')
  void nextTick(() => {
    autoResize()
    textareaRef.value?.focus()
  })
}

function handleBack(): boolean {
  if (isVoiceActive.value) {
    void handleCancelVoice()
    return true
  }
  return false
}

defineExpose({ handleBack })
</script>

<template>
  <footer class="composer-wrap">
    <div v-if="error" role="alert" class="composer-error">
      <span>{{ error }}</span>
      <button type="button" class="dismiss-btn" aria-label="关闭错误提示" @click="emit('dismissError')">
        <AppIcon name="close" :size="14" />
      </button>
    </div>
    <p v-if="locked" class="locked-note">{{ lockedLabel }}</p>
    <form v-else class="composer-form" @submit.prevent="onSubmit">
      <div v-if="showRolePicker" class="role-row">
        <span>单独提问（不推进任务）</span>
        <select
          class="role-pill-select"
          :value="role"
          :disabled="sending || isVoiceActive"
          @change="emit('update:role', Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-for="(r, i) in roles" :key="i" :value="i">{{ r }}</option>
        </select>
      </div>
      <Transition name="voice-bar">
        <div v-if="isVoiceActive" class="voice-bar" role="status" aria-live="polite">
          <div class="voice-bar-left">
            <span class="voice-dot" :class="{ busy: isVoiceBusy }"></span>
            <div class="voice-mini-wave" aria-hidden="true">
              <span
                v-for="(bar, idx) in voiceInputState.waveformBars"
                :key="idx"
                class="voice-mini-bar"
                :style="{ transform: `scaleY(${Math.max(0.18, bar)})` }"
              ></span>
            </div>
            <span class="voice-bar-label">{{ voiceStatusLabel }}</span>
          </div>
          <div class="voice-bar-actions">
            <button
              type="button"
              class="voice-bar-btn cancel"
              :disabled="voiceInputState.phase === 'stopping'"
              @click="handleCancelVoice"
            >
              取消
            </button>
            <button
              type="button"
              class="voice-bar-btn done"
              :disabled="voiceInputState.phase !== 'listening'"
              @click="handleFinishVoice"
            >
              <AppIcon name="check" :size="14" />
              <span>完成</span>
            </button>
          </div>
        </div>
      </Transition>
      <Transition name="voice-bar">
        <div
          v-if="attachment"
          class="image-attachment"
          :class="{
            'is-uploading': attachment.status === 'uploading',
            'is-error': attachment.status === 'error'
          }"
        >
          <button
            type="button"
            class="attachment-thumb-btn"
            aria-label="预览图片"
            @click="emit('previewImage', attachment.preview)"
          >
            <img :src="attachment.preview" :alt="attachment.name || '待发送图片'" />
            <span v-if="attachment.status === 'uploading'" class="attachment-thumb-mask">
              <span class="attachment-spinner"></span>
            </span>
          </button>
          <div class="attachment-info">
            <strong class="attachment-name">{{ attachment.name || '图片附件' }}</strong>
            <div class="attachment-meta">
              <span v-if="attachment.size">{{ formatFileSize(attachment.size) }}</span>
              <span
                class="attachment-status"
                :class="{
                  ready: attachment.status === 'ready',
                  error: attachment.status === 'error'
                }"
              >
                <template v-if="attachment.status === 'uploading'">正在上传…</template>
                <template v-else-if="attachment.status === 'error'">
                  {{ attachment.error || '上传失败' }}
                </template>
                <template v-else>已就绪</template>
              </span>
            </div>
          </div>
          <div class="attachment-actions">
            <button
              v-if="attachment.status === 'error'"
              type="button"
              class="attachment-retry-btn"
              :disabled="sending"
              @click="emit('retryImage')"
            >
              <AppIcon name="refresh" :size="13" />
              <span>重试</span>
            </button>
            <button
              type="button"
              class="attachment-remove-btn"
              aria-label="移除图片"
              :disabled="sending"
              @click="emit('removeImage')"
            >
              <AppIcon name="close" :size="14" />
            </button>
          </div>
        </div>
      </Transition>
      <div class="compose-box" :class="{ recording: isVoiceActive }">
        <button
          type="button"
          class="mic-circle"
          :class="{ active: voiceInputState.phase === 'listening', busy: isVoiceBusy }"
          :disabled="isVoiceBusy || (!isVoiceActive && (disabled || sending))"
          :aria-label="isVoiceActive ? '停止语音输入' : '语音输入'"
          @click="toggleVoice"
        >
          <AppIcon :name="isVoiceActive ? 'stop' : 'mic'" :size="18" />
          <span v-if="needsModelBadge && !isVoiceActive" class="mic-badge-dot" aria-hidden="true"></span>
        </button>
        <input ref="imageInput" hidden type="file" accept="image/*" @change="chooseImage" />
        <button
          v-if="canAttach && !running"
          class="mic-circle attach-circle"
          :class="{ 'has-image': !!attachment }"
          type="button"
          aria-label="添加图片"
          :disabled="disabled || sending || isVoiceActive"
          @click="imageInput?.click()"
        >
          <AppIcon name="image" :size="18" />
        </button>
        <textarea
          ref="textareaRef"
          :value="modelValue"
          rows="1"
          maxlength="8000"
          :readonly="sending || isVoiceActive"
          :placeholder="effectivePlaceholder"
          aria-label="消息内容"
          @input="onInput"
          @paste="onPaste"
        ></textarea>
        <button
          v-if="modelValue.length > 0 && !isVoiceActive && !sending"
          type="button"
          class="clear-inline-btn"
          aria-label="清空输入"
          @click="handleClear"
        >
          <AppIcon name="close" :size="14" />
        </button>
        <button
          v-if="running"
          type="button"
          class="send-circle stopping"
          aria-label="停止生成"
          :disabled="disabled"
          @click="emit('stop')"
        >
          <AppIcon name="stop" :size="16" />
        </button>
        <button
          v-else
          type="submit"
          class="send-circle"
          :class="{ ready: canSubmit }"
          :disabled="!canSubmit"
          aria-label="发送消息"
        >
          <AppIcon name="send" :size="18" />
        </button>
      </div>
    </form>
  </footer>
</template>
