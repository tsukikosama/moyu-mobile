<script setup lang="ts">
import { ref } from 'vue'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import { isPhaseRunning, type MobileDecideAction, type MobileDetail } from '@/types/protocol'

const props = defineProps<{
  detail: MobileDetail
  online: boolean
  deciding: boolean
}>()

const emit = defineEmits<{
  decide: [action: MobileDecideAction, note?: string]
}>()

const reviseOpen = ref(false)
const reviseNote = ref('')

async function haptic() {
  try {
    await Haptics.impact({ style: ImpactStyle.Light })
  } catch {
    // Ignore on web
  }
}

async function trigger(action: MobileDecideAction, note?: string) {
  if (!props.online || props.deciding) return
  await haptic()
  emit('decide', action, note)
  reviseOpen.value = false
  reviseNote.value = ''
}

function submitRevise() {
  const note = reviseNote.value.trim()
  if (!note) return
  void trigger('revise', note)
}
</script>

<template>
  <div v-if="detail.chatRole == null && !['done', 'cancelled'].includes(detail.phase)" class="action-bar">
    <!-- Revise note inline panel -->
    <form v-if="reviseOpen" class="revise-box" @submit.prevent="submitRevise">
      <textarea
        v-model="reviseNote"
        rows="2"
        maxlength="4000"
        placeholder="输入修改意见或补充要求…"
      ></textarea>
      <div class="action-row">
        <button type="button" class="btn btn-ghost" @click="reviseOpen = false">取消</button>
        <button type="submit" class="btn btn-primary" :disabled="!reviseNote.trim() || deciding">提交修改</button>
      </div>
    </form>

    <!-- Approval -->
    <div v-else-if="detail.phase === 'approval'" class="action-row">
      <button type="button" class="btn btn-primary" :disabled="!online || deciding" @click="trigger('continue')">
        批准计划
      </button>
      <button type="button" class="btn btn-soft" :disabled="!online || deciding" @click="reviseOpen = true">
        修改计划
      </button>
      <button type="button" class="btn btn-danger-soft" :disabled="!online || deciding" @click="trigger('cancel')">
        取消
      </button>
    </div>

    <!-- Checkpoint -->
    <div v-else-if="detail.phase === 'checkpoint'" class="action-row">
      <button type="button" class="btn btn-primary" :disabled="!online || deciding" @click="trigger('continue')">
        继续执行
      </button>
      <button type="button" class="btn btn-soft" :disabled="!online || deciding" @click="reviseOpen = true">
        要求修改
      </button>
      <button type="button" class="btn btn-danger-soft" :disabled="!online || deciding" @click="trigger('cancel')">
        取消
      </button>
    </div>

    <!-- Acceptance -->
    <div v-else-if="detail.phase === 'acceptance'" class="action-row">
      <button type="button" class="btn btn-primary" :disabled="!online || deciding" @click="trigger('accept')">
        验收通过
      </button>
      <button type="button" class="btn btn-soft" :disabled="!online || deciding" @click="reviseOpen = true">
        退回修改
      </button>
      <button type="button" class="btn btn-danger-soft" :disabled="!online || deciding" @click="trigger('cancel')">
        取消
      </button>
    </div>

    <!-- Question -->
    <div v-else-if="detail.phase === 'question'" class="action-row">
      <span class="action-hint">请回复澄清问题后再继续</span>
      <button type="button" class="btn btn-danger-soft" :disabled="!online || deciding" @click="trigger('cancel')">
        取消任务
      </button>
    </div>

    <!-- Running -->
    <div v-else-if="isPhaseRunning(detail.phase)" class="action-row">
      <button type="button" class="btn btn-soft" :disabled="!online || deciding" @click="trigger('pause')">
        停止当前调用
      </button>
      <button type="button" class="btn btn-danger-soft" :disabled="!online || deciding" @click="trigger('cancel')">
        取消任务
      </button>
    </div>

    <!-- Paused / Failed -->
    <div v-else-if="detail.phase === 'paused' || detail.phase === 'failed'" class="action-row">
      <button type="button" class="btn btn-primary" :disabled="!online || deciding" @click="trigger('continue')">
        {{ detail.phase === 'failed' ? '重试' : '继续' }}
      </button>
      <button type="button" class="btn btn-soft" :disabled="!online || deciding" @click="reviseOpen = true">
        修改计划
      </button>
      <button type="button" class="btn btn-danger-soft" :disabled="!online || deciding" @click="trigger('cancel')">
        取消
      </button>
    </div>

    <!-- Queued -->
    <div v-else-if="detail.phase === 'queued'" class="action-row">
      <span class="action-hint">前序任务完成后自动启动</span>
      <button type="button" class="btn btn-danger-soft" :disabled="!online || deciding" @click="trigger('cancel')">
        取消排队
      </button>
    </div>
  </div>
</template>
