<script setup lang="ts">
import { ref, watch } from 'vue'
import AppIcon from './AppIcon.vue'

const props = defineProps<{
  modelValue: string
  roles: string[]
  role: number
  showRolePicker: boolean
  disabled: boolean
  sending: boolean
  running: boolean
  locked: boolean
  lockedLabel: string
  placeholder: string
  error: string
}>()

const emit = defineEmits<{
  'update:modelValue': [value: string]
  'update:role': [value: number]
  submit: []
}>()

const textareaRef = ref<HTMLTextAreaElement>()

function autoResize() {
  const el = textareaRef.value
  if (!el) return
  el.style.height = 'auto'
  el.style.height = Math.min(el.scrollHeight, 132) + 'px'
}

watch(
  () => props.modelValue,
  () => autoResize()
)

function onInput(e: Event) {
  emit('update:modelValue', (e.target as HTMLTextAreaElement).value)
  autoResize()
}

function onSubmit() {
  if (props.disabled || props.sending || !props.modelValue.trim()) return
  emit('submit')
}
</script>

<template>
  <footer class="composer-wrap">
    <p v-if="error" role="alert" class="composer-error">{{ error }}</p>
    <p v-if="locked" class="locked-note">{{ lockedLabel }}</p>
    <form v-else class="composer-form" @submit.prevent="onSubmit">
      <div v-if="showRolePicker" class="role-row">
        <span>单独提问（不推进任务）</span>
        <select
          class="role-pill-select"
          :value="role"
          :disabled="sending"
          @change="emit('update:role', Number(($event.target as HTMLSelectElement).value))"
        >
          <option v-for="(r, i) in roles" :key="i" :value="i">{{ r }}</option>
        </select>
      </div>
      <div class="compose-box">
        <textarea
          ref="textareaRef"
          :value="modelValue"
          rows="1"
          maxlength="8000"
          :readonly="sending"
          :placeholder="placeholder"
          aria-label="消息内容"
          @input="onInput"
        ></textarea>
        <button
          type="submit"
          class="send-circle"
          :class="{ ready: !disabled && !sending && modelValue.trim(), queueing: running }"
          :disabled="disabled || sending || !modelValue.trim()"
          :aria-label="running ? '排队发送' : '发送消息'"
        >
          <AppIcon name="send" :size="18" />
        </button>
      </div>
    </form>
  </footer>
</template>
