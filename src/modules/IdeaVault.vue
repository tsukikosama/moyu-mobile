<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Haptics, ImpactStyle } from '@capacitor/haptics'
import {
  formatIdeaRelativeTime,
  getIdeaColorMeta,
  getIdeaStatusMeta,
  IDEA_COLOR_LIST,
  IDEA_STATUS_LIST,
  nextIdeaStatus,
  type IdeaAiMode,
  type IdeaColor,
  type IdeaItem,
  type IdeaStatus
} from '@/types/idea'
import {
  abortIdeaAi,
  addIdea,
  canSyncIdeas,
  captureIdeaFromClipboard,
  exportIdeasMarkdown,
  getAllIdeaTags,
  getFilteredIdeas,
  getIdeaStatusCounts,
  ideaState,
  initIdeaSync,
  removeIdea,
  runIdeaAi,
  setIdeaActiveColor,
  setIdeaActiveStatus,
  setIdeaActiveTag,
  syncIdeasNow,
  togglePinIdea,
  updateIdea
} from '@/services/ideaStore'
import {
  cancelVoiceDictation,
  initMeetingAsr,
  isMeetingNative,
  startVoiceDictation,
  stopVoiceDictation,
  voiceInputState
} from '@/services/meetingStore'
import { wsClient } from '@/services/wsClient'
import { formatMeetingTime } from '@/types/meeting'
import AppIcon from '@/components/AppIcon.vue'

const emit = defineEmits<{
  toast: [message: string]
  'open-model-sheet': []
  'send-to-workbench': [content: string]
}>()

const draftContent = ref('')
const draftColor = ref<IdeaColor>('default')
const draftStatus = ref<IdeaStatus>('spark')
const draftInputRef = ref<HTMLTextAreaElement>()

const selectedId = ref<string | null>(null)
const editContent = ref('')
const editInputRef = ref<HTMLTextAreaElement>()
const copiedId = ref<string | null>(null)
const voiceTarget = ref<'composer' | 'editor' | null>(null)

let copyTimer: number | undefined

const isDesktopOnline = computed(() => wsClient.status === 'connected')
const hasSyncCap = computed(() => canSyncIdeas())
const statusCounts = computed(() => getIdeaStatusCounts())
const allTags = computed(() => getAllIdeaTags())
const filteredItems = computed(() => getFilteredIdeas())

const selectedItem = computed<IdeaItem | null>(() => {
  if (!selectedId.value) return null
  return ideaState.items.find((item) => item.id === selectedId.value) ?? null
})

const isEditDirty = computed(() => {
  if (!selectedItem.value) return false
  return editContent.value.trim() !== selectedItem.value.content
})

const isVoiceActive = computed(() => voiceInputState.phase !== 'idle')
const isVoiceBusy = computed(
  () => voiceInputState.phase === 'starting' || voiceInputState.phase === 'stopping'
)
const voiceStatusLabel = computed(() => {
  if (voiceInputState.phase === 'starting') return '正在启动…'
  if (voiceInputState.phase === 'stopping') return '整理识别…'
  return formatMeetingTime(voiceInputState.durationSec)
})

const syncBadgeInfo = computed(() => {
  if (ideaState.syncing) return { label: '同步中…', cls: 'pending', clickable: false }
  if (hasSyncCap.value) {
    if (ideaState.pendingOps.length > 0) {
      return {
        label: `待同步 ${ideaState.pendingOps.length}`,
        cls: 'pending',
        clickable: true
      }
    }
    return { label: '已同步桌面', cls: 'synced', clickable: true }
  }
  if (isDesktopOnline.value) {
    return { label: '桌面端待更新', cls: '', clickable: false }
  }
  if (ideaState.pendingOps.length > 0) {
    return {
      label: `离线 · 待同步 ${ideaState.pendingOps.length}`,
      cls: 'pending',
      clickable: false
    }
  }
  return { label: '离线本地', cls: '', clickable: false }
})

const displayAiText = computed(() => {
  if (ideaState.aiLoading && ideaState.aiTargetId === selectedItem.value?.id) {
    return ideaState.aiDraft
  }
  return selectedItem.value?.aiNote ?? ''
})

async function haptic() {
  try {
    await Haptics.impact({ style: ImpactStyle.Light })
  } catch {
    // Ignore on web
  }
}

function autoResize(el?: HTMLTextAreaElement) {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = `${Math.min(el.scrollHeight, 180)}px`
}

watch(
  () => selectedItem.value?.id,
  (id) => {
    if (id && selectedItem.value) {
      editContent.value = selectedItem.value.content
      if (ideaState.aiTargetId !== id) {
        ideaState.aiError = ''
      }
      void nextTick(() => autoResize(editInputRef.value))
    } else {
      editContent.value = ''
    }
  },
  { immediate: true }
)

watch(
  () => selectedItem.value?.content,
  (nextContent) => {
    if (!selectedItem.value || nextContent === undefined) return
    if (!isEditDirty.value && !isVoiceActive.value) {
      editContent.value = nextContent
    }
  }
)

watch(draftContent, () => {
  void nextTick(() => autoResize(draftInputRef.value))
})

function handleBack(): boolean {
  if (isVoiceActive.value) {
    void handleCancelVoice()
    return true
  }
  if (selectedId.value) {
    closeDetail()
    return true
  }
  return false
}

defineExpose({ handleBack })

function handleSyncTap() {
  if (!syncBadgeInfo.value.clickable) return
  const ok = syncIdeasNow()
  if (ok) emit('toast', '正在与桌面端同步…')
}

async function handleCreate() {
  const content = draftContent.value.trim()
  if (!content) return
  if (isVoiceActive.value) {
    await stopVoiceDictation()
    voiceTarget.value = null
  }
  const created = addIdea(content, {
    color: draftColor.value,
    status: draftStatus.value
  })
  if (created) {
    await haptic()
    draftContent.value = ''
    if (ideaState.activeStatus !== 'all' && ideaState.activeStatus !== created.status) {
      setIdeaActiveStatus('all')
    }
    emit('toast', hasSyncCap.value ? '已记录并同步' : '已保存到本地')
    void nextTick(() => autoResize(draftInputRef.value))
  }
}

async function handleClipboardImport() {
  const res = await captureIdeaFromClipboard({ color: draftColor.value, status: draftStatus.value })
  if (res.ok && res.item) {
    await haptic()
    emit('toast', '已从剪贴板入库')
  } else if (res.empty) {
    emit('toast', '剪贴板为空')
  } else {
    emit('toast', '读取剪贴板失败')
  }
}

async function handleExportMarkdown() {
  const target = filteredItems.value.length > 0 ? filteredItems.value : ideaState.items
  try {
    const res = await exportIdeasMarkdown(target)
    if (res.empty) {
      emit('toast', '暂无可导出的随心记')
    } else if (res.mode === 'downloaded') {
      emit('toast', '已导出 Markdown')
    }
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '导出失败')
  }
}

async function openDetail(item: IdeaItem) {
  if (isVoiceActive.value) {
    await cancelVoiceDictation()
    voiceTarget.value = null
  }
  selectedId.value = item.id
  editContent.value = item.content
}

function closeDetail() {
  if (isVoiceActive.value) {
    void cancelVoiceDictation()
    voiceTarget.value = null
  }
  if (ideaState.aiLoading && ideaState.aiTargetId === selectedId.value) {
    abortIdeaAi()
  }
  selectedId.value = null
}

function saveEdit() {
  if (!selectedItem.value || !isEditDirty.value) return
  const trimmed = editContent.value.trim()
  if (!trimmed) return
  updateIdea({ id: selectedItem.value.id, content: trimmed })
  emit('toast', '已保存修改')
}

function cycleCardStatus(item: IdeaItem) {
  const next = nextIdeaStatus(item.status)
  updateIdea({ id: item.id, status: next })
  emit('toast', `已切换为「${getIdeaStatusMeta(next).label}」`)
}

function setItemStatus(id: string, status: IdeaStatus) {
  updateIdea({ id, status })
}

function setItemColor(id: string, color: IdeaColor) {
  updateIdea({ id, color })
}

function handleDelete(item: IdeaItem) {
  if (!window.confirm('确定删除这条随心记吗？')) return
  removeIdea(item.id)
  if (selectedId.value === item.id) {
    selectedId.value = null
  }
  emit('toast', '已删除')
}

async function copyText(id: string, text: string) {
  try {
    await navigator.clipboard.writeText(text)
    copiedId.value = id
    window.clearTimeout(copyTimer)
    copyTimer = window.setTimeout(() => {
      if (copiedId.value === id) copiedId.value = null
    }, 1500)
    emit('toast', '已复制')
  } catch {
    emit('toast', '复制失败')
  }
}

function handleSendToWorkbench() {
  const content = editContent.value.trim()
  if (!content) return
  emit('send-to-workbench', content)
}

function runAiAction(mode: IdeaAiMode) {
  if (!selectedItem.value) return
  if (isEditDirty.value) {
    const trimmed = editContent.value.trim()
    if (trimmed) {
      updateIdea({ id: selectedItem.value.id, content: trimmed })
    }
  }
  void runIdeaAi(selectedItem.value.id, mode)
}

function appendAiNoteToContent() {
  const item = selectedItem.value
  if (!item || !item.aiNote) return
  const merged = `${item.content}\n\n---\n${item.aiNote}`
  updateIdea({ id: item.id, content: merged })
  editContent.value = merged
  emit('toast', '已追加到正文')
}

function clearAiNote() {
  const item = selectedItem.value
  if (!item) return
  ideaState.aiDraft = ''
  updateIdea({ id: item.id, aiNote: '' })
  emit('toast', '已清空 AI 整理')
}

async function toggleVoice(target: 'composer' | 'editor') {
  if (isVoiceBusy.value) return
  if (voiceInputState.phase === 'listening') {
    await handleFinishVoice()
    return
  }

  await haptic()
  voiceTarget.value = target
  const baseText = target === 'composer' ? draftContent.value : editContent.value
  const res = await startVoiceDictation({
    baseText,
    onText: (merged) => {
      if (target === 'composer') draftContent.value = merged
      else editContent.value = merged
    },
    onError: (msg) => emit('toast', msg),
    onAutoEnd: () => {
      voiceTarget.value = null
    }
  })

  if (!res.ok) {
    voiceTarget.value = null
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
  voiceTarget.value = null
  if (!spokenText.trim()) {
    emit('toast', '未检测到有效语音')
  }
}

async function handleCancelVoice() {
  await haptic()
  await cancelVoiceDictation()
  voiceTarget.value = null
  emit('toast', '已取消语音输入')
}

onMounted(() => {
  initIdeaSync()
  if (isMeetingNative) {
    void initMeetingAsr().catch(() => {})
  }
})

onBeforeUnmount(() => {
  if (isVoiceActive.value) {
    void cancelVoiceDictation()
  }
  window.clearTimeout(copyTimer)
})
</script>

<template>
  <section class="idea-page">
    <!-- Detail Subview -->
    <template v-if="selectedItem">
      <div class="idea-detail-head">
        <button type="button" class="idea-detail-back" @click="closeDetail">
          <AppIcon name="arrow-left" :size="17" />
          <span>返回列表</span>
        </button>
        <div class="idea-meta-actions">
          <span class="idea-time">更新于 {{ formatIdeaRelativeTime(selectedItem.updatedAt) }}</span>
          <button
            type="button"
            class="mini-icon-btn"
            :style="selectedItem.pinned ? 'color: var(--brand)' : undefined"
            :aria-label="selectedItem.pinned ? '取消置顶' : '置顶'"
            @click="togglePinIdea(selectedItem.id)"
          >
            <AppIcon name="pin" :size="16" />
          </button>
          <button
            type="button"
            class="mini-icon-btn"
            aria-label="复制正文"
            @click="copyText(selectedItem.id, editContent)"
          >
            <AppIcon name="copy" :size="16" />
          </button>
          <button
            type="button"
            class="mini-icon-btn danger"
            aria-label="删除"
            @click="handleDelete(selectedItem)"
          >
            <AppIcon name="trash" :size="16" />
          </button>
        </div>
      </div>

      <!-- Editor Card -->
      <div class="idea-detail-card">
        <div class="idea-detail-card-head">
          <strong>编辑内容</strong>
          <button
            type="button"
            class="idea-mic-btn"
            :class="{ active: isVoiceActive && voiceTarget === 'editor' }"
            :disabled="isVoiceBusy"
            :aria-label="isVoiceActive && voiceTarget === 'editor' ? '停止语音输入' : '语音追加输入'"
            @click="toggleVoice('editor')"
          >
            <AppIcon :name="isVoiceActive && voiceTarget === 'editor' ? 'stop' : 'mic'" :size="17" />
          </button>
        </div>

        <div v-if="isVoiceActive && voiceTarget === 'editor'" class="voice-bar" role="status" aria-live="polite">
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

        <textarea
          ref="editInputRef"
          v-model="editContent"
          class="idea-detail-textarea"
          :readonly="isVoiceActive && voiceTarget === 'editor'"
          placeholder="记录你的想法… 支持 #标签"
          @input="autoResize(editInputRef)"
        ></textarea>

        <div v-if="selectedItem.tags.length > 0" class="idea-tags-row">
          <span v-for="tag in selectedItem.tags" :key="tag" class="idea-card-tag">#{{ tag }}</span>
        </div>

        <div class="idea-detail-actions">
          <button
            type="button"
            class="btn btn-primary idea-submit-btn"
            :disabled="!isEditDirty || !editContent.trim()"
            @click="saveEdit"
          >
            保存修改
          </button>
          <button
            type="button"
            class="btn btn-soft idea-submit-btn"
            :disabled="!editContent.trim()"
            @click="handleSendToWorkbench"
          >
            <AppIcon name="sparkle" :size="15" />
            <span>发送到工作台</span>
          </button>
        </div>
      </div>

      <!-- Status & Color Card -->
      <div class="idea-detail-card">
        <div>
          <span class="idea-section-label">状态流转</span>
          <div class="idea-control-group">
            <button
              v-for="status in IDEA_STATUS_LIST"
              :key="status.id"
              type="button"
              class="idea-tab-pill"
              :class="{ active: selectedItem.status === status.id }"
              @click="setItemStatus(selectedItem.id, status.id)"
            >
              {{ status.label }}
            </button>
          </div>
        </div>

        <div>
          <span class="idea-section-label">分类色标</span>
          <div class="idea-control-group">
            <button
              v-for="color in IDEA_COLOR_LIST"
              :key="color.id"
              type="button"
              class="idea-color-chip"
              :class="{ active: selectedItem.color === color.id }"
              @click="setItemColor(selectedItem.id, color.id)"
            >
              <span class="idea-dot sm" :style="{ background: color.dot }"></span>
              <span>{{ color.label }}</span>
            </button>
          </div>
        </div>
      </div>

      <!-- AI Studio Card -->
      <div class="idea-detail-card">
        <div class="idea-detail-card-head">
          <strong>AI 灵感实验室</strong>
          <span v-if="hasSyncCap && ideaState.aiConfigured && ideaState.aiModelName" class="idea-ai-model-tag">
            {{ ideaState.aiModelName }}
          </span>
        </div>

        <p v-if="!hasSyncCap" class="idea-ai-hint">
          {{
            isDesktopOnline
              ? '当前桌面端版本暂未开启随心记同步与 AI 接口，请更新电脑端 moyu-app 后重试。'
              : '连接电脑端后可直接使用桌面端全局 AI 配置进行扩写方案、拆解待办与自动提炼标签。'
          }}
        </p>

        <p v-else-if="!ideaState.aiConfigured" class="idea-ai-hint">
          桌面端尚未配置可用的 AI 模型，请在电脑端「AI 模型配置」中添加并启用后再使用。
        </p>

        <template v-else>
          <div class="idea-ai-btns">
            <button
              type="button"
              class="idea-ai-btn"
              :disabled="ideaState.aiLoading"
              @click="runAiAction('expand')"
            >
              {{ ideaState.aiLoading && ideaState.aiMode === 'expand' ? '扩写中…' : 'AI 扩写方案' }}
            </button>
            <button
              type="button"
              class="idea-ai-btn"
              :disabled="ideaState.aiLoading"
              @click="runAiAction('tasks')"
            >
              {{ ideaState.aiLoading && ideaState.aiMode === 'tasks' ? '拆解中…' : '拆解待办' }}
            </button>
            <button
              type="button"
              class="idea-ai-btn"
              :disabled="ideaState.aiLoading"
              @click="runAiAction('tags')"
            >
              {{ ideaState.aiLoading && ideaState.aiMode === 'tags' ? '提炼中…' : '提炼标签' }}
            </button>
            <button
              v-if="ideaState.aiLoading"
              type="button"
              class="idea-ai-btn danger"
              @click="abortIdeaAi"
            >
              停止
            </button>
          </div>
        </template>

        <p v-if="ideaState.aiError" role="alert" class="idea-ai-error">
          {{ ideaState.aiError }}
        </p>

        <div v-if="displayAiText" class="idea-ai-result">
          <pre>{{ displayAiText }}</pre>
          <div v-if="!ideaState.aiLoading" class="idea-ai-result-foot">
            <button
              type="button"
              class="idea-foot-btn"
              @click="copyText(`ai-${selectedItem.id}`, displayAiText)"
            >
              {{ copiedId === `ai-${selectedItem.id}` ? '已复制' : '复制结果' }}
            </button>
            <button
              type="button"
              class="idea-foot-btn pinned"
              @click="appendAiNoteToContent"
            >
              追加到正文
            </button>
            <button
              type="button"
              class="idea-foot-btn danger"
              @click="clearAiNote"
            >
              清空
            </button>
          </div>
        </div>
      </div>
    </template>

    <!-- List View -->
    <template v-else>
      <div class="idea-meta-bar">
        <div class="idea-meta-left">
          <span class="idea-count-pill">{{ ideaState.items.length }} 条</span>
          <button
            type="button"
            class="idea-sync-pill"
            :class="syncBadgeInfo.cls"
            :disabled="!syncBadgeInfo.clickable"
            @click="handleSyncTap"
          >
            <span class="idea-sync-dot"></span>
            <span>{{ syncBadgeInfo.label }}</span>
          </button>
        </div>

        <div class="idea-meta-actions">
          <button type="button" class="idea-chip-action" @click="handleClipboardImport">
            <AppIcon name="clipboard" :size="14" />
            <span>剪贴板</span>
          </button>
          <button type="button" class="idea-chip-action" @click="handleExportMarkdown">
            <AppIcon name="share" :size="14" />
            <span>导出</span>
          </button>
        </div>
      </div>

      <!-- Quick Composer -->
      <form class="idea-composer-card" @submit.prevent="handleCreate">
        <div v-if="isVoiceActive && voiceTarget === 'composer'" class="voice-bar" role="status" aria-live="polite">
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

        <div class="idea-composer-input-row">
          <textarea
            ref="draftInputRef"
            v-model="draftContent"
            class="idea-composer-textarea"
            :readonly="isVoiceActive && voiceTarget === 'composer'"
            placeholder="记下闪现的想法… 支持 #标签，也可点右侧语音速记"
            aria-label="记录新随心记"
            @input="autoResize(draftInputRef)"
          ></textarea>
          <button
            type="button"
            class="idea-mic-btn"
            :class="{ active: isVoiceActive && voiceTarget === 'composer' }"
            :disabled="isVoiceBusy"
            :aria-label="isVoiceActive && voiceTarget === 'composer' ? '停止语音输入' : '语音输入'"
            @click="toggleVoice('composer')"
          >
            <AppIcon :name="isVoiceActive && voiceTarget === 'composer' ? 'stop' : 'mic'" :size="18" />
          </button>
        </div>

        <div class="idea-composer-controls">
          <div class="idea-control-group">
            <button
              v-for="color in IDEA_COLOR_LIST"
              :key="color.id"
              type="button"
              class="idea-color-dot-btn"
              :class="{ active: draftColor === color.id }"
              :title="`分类：${color.label}`"
              :aria-label="`分类：${color.label}`"
              @click="draftColor = color.id"
            >
              <span class="idea-dot" :style="{ background: color.dot }"></span>
            </button>
          </div>

          <div class="idea-control-group">
            <button
              v-for="status in IDEA_STATUS_LIST.filter((s) => s.id !== 'archived')"
              :key="status.id"
              type="button"
              class="idea-status-pick"
              :class="{ active: draftStatus === status.id }"
              @click="draftStatus = status.id"
            >
              {{ status.label }}
            </button>
            <button
              type="submit"
              class="btn btn-primary idea-submit-btn"
              :disabled="!draftContent.trim()"
            >
              记录
            </button>
          </div>
        </div>
      </form>

      <!-- Filters -->
      <div v-if="ideaState.items.length > 0" class="idea-filter-bar">
        <div class="idea-scroll-row">
          <button
            v-for="tab in [{ id: 'all' as const, label: '全部' }, ...IDEA_STATUS_LIST]"
            :key="tab.id"
            type="button"
            class="idea-tab-pill"
            :class="{ active: ideaState.activeStatus === tab.id }"
            @click="setIdeaActiveStatus(tab.id)"
          >
            <span>{{ tab.label }}</span>
            <span class="idea-tab-count">{{ statusCounts[tab.id] }}</span>
          </button>
        </div>

        <div class="idea-search-row">
          <div class="idea-search-box">
            <AppIcon name="search" :size="15" class="idea-search-icon" />
            <input v-model="ideaState.searchQuery" type="search" placeholder="搜索正文、AI 笔记或 #标签…" />
            <button
              v-if="ideaState.searchQuery"
              type="button"
              class="idea-search-clear"
              aria-label="清除搜索"
              @click="ideaState.searchQuery = ''"
            >
              <AppIcon name="close" :size="13" />
            </button>
          </div>
        </div>

        <div class="idea-scroll-row">
          <button
            v-for="color in IDEA_COLOR_LIST"
            :key="color.id"
            type="button"
            class="idea-color-chip"
            :class="{ active: ideaState.activeColor === color.id }"
            @click="setIdeaActiveColor(color.id)"
          >
            <span class="idea-dot sm" :style="{ background: color.dot }"></span>
            <span>{{ color.label }}</span>
          </button>
          <template v-if="allTags.length > 0">
            <button
              v-for="tag in allTags"
              :key="tag"
              type="button"
              class="idea-tag-chip"
              :class="{ active: ideaState.activeTag === tag }"
              @click="setIdeaActiveTag(tag)"
            >
              #{{ tag }}
            </button>
          </template>
        </div>
      </div>

      <!-- Empty State -->
      <div v-if="filteredItems.length === 0" class="idea-empty">
        <div class="idea-empty-icon">
          <AppIcon name="bulb" :size="24" />
        </div>
        <strong>{{ ideaState.items.length === 0 ? '随心记还是空的' : '当前筛选下没有记录' }}</strong>
        <p>
          {{
            ideaState.items.length === 0
              ? '在上方输入想法、使用离线语音速记或从剪贴板导入；连接电脑后会自动双向同步。'
              : '试试切换状态、分类色标或清空搜索条件。'
          }}
        </p>
      </div>

      <!-- Idea Cards -->
      <div v-else class="idea-list">
        <article
          v-for="item in filteredItems"
          :key="item.id"
          class="idea-card"
          :style="{
            borderLeftColor: item.pinned ? 'var(--brand)' : getIdeaColorMeta(item.color).border
          }"
          @click="openDetail(item)"
        >
          <div class="idea-card-top">
            <div class="idea-card-badges">
              <button
                type="button"
                class="idea-status-badge"
                :class="item.status"
                title="点击切换状态"
                @click.stop="cycleCardStatus(item)"
              >
                {{ getIdeaStatusMeta(item.status).label }}
              </button>
              <span class="idea-color-label">
                <span class="idea-dot sm" :style="{ background: getIdeaColorMeta(item.color).dot }"></span>
                {{ getIdeaColorMeta(item.color).label }}
              </span>
              <span v-if="item.aiNote" class="idea-ai-badge">AI</span>
            </div>

            <span class="idea-time">
              <AppIcon v-if="item.pinned" name="pin" :size="12" class="idea-pin-indicator" />
              <span>{{ formatIdeaRelativeTime(item.createdAt) }}</span>
            </span>
          </div>

          <p class="idea-content-preview">{{ item.content }}</p>

          <div v-if="item.tags.length > 0" class="idea-tags-row">
            <button
              v-for="tag in item.tags"
              :key="tag"
              type="button"
              class="idea-card-tag"
              @click.stop="setIdeaActiveTag(tag)"
            >
              #{{ tag }}
            </button>
          </div>

          <div class="idea-card-foot">
            <button
              type="button"
              class="idea-foot-btn"
              @click.stop="copyText(item.id, item.content)"
            >
              <AppIcon name="copy" :size="13" />
              <span>{{ copiedId === item.id ? '已复制' : '复制' }}</span>
            </button>
            <button
              type="button"
              class="idea-foot-btn"
              :class="{ pinned: item.pinned }"
              @click.stop="togglePinIdea(item.id)"
            >
              <AppIcon name="pin" :size="13" />
              <span>{{ item.pinned ? '取消置顶' : '置顶' }}</span>
            </button>
            <button
              type="button"
              class="idea-foot-btn danger"
              @click.stop="handleDelete(item)"
            >
              <AppIcon name="trash" :size="13" />
              <span>删除</span>
            </button>
          </div>
        </article>
      </div>
    </template>
  </section>
</template>
