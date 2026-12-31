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

// Native <dialog> bottom sheets
const composerDialogRef = ref<HTMLDialogElement>()
const filterDialogRef = ref<HTMLDialogElement>()
const moreDialogRef = ref<HTMLDialogElement>()
const cardActionDialogRef = ref<HTMLDialogElement>()
const deleteDialogRef = ref<HTMLDialogElement>()

const composerOpen = ref(false)
const filterOpen = ref(false)
const moreOpen = ref(false)
const actionSheetItem = ref<IdeaItem | null>(null)
const deleteTarget = ref<IdeaItem | null>(null)

const supportsClosedBy = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype
let pressedOutsideDialog: HTMLDialogElement | null = null
let copyTimer: number | undefined

const isDesktopOnline = computed(() => wsClient.status === 'connected')
const hasSyncCap = computed(() => canSyncIdeas())
const statusCounts = computed(() => getIdeaStatusCounts())
const allTags = computed(() => getAllIdeaTags())
const filteredItems = computed(() => getFilteredIdeas())
const statusTabs = computed(() => [
  { id: 'all' as const, label: '全部' },
  ...IDEA_STATUS_LIST
])
const quickTagSuggestions = computed(() => allTags.value.slice(0, 10))
const activeColorMeta = computed(() => getIdeaColorMeta(draftColor.value))

const activeFilterCount = computed(() => {
  let count = 0
  if (ideaState.activeColor !== 'all') count += 1
  if (ideaState.activeTag) count += 1
  return count
})

const hasAnyFilter = computed(
  () =>
    ideaState.activeStatus !== 'all' ||
    ideaState.activeColor !== 'all' ||
    Boolean(ideaState.activeTag) ||
    Boolean(ideaState.searchQuery.trim())
)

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

function autoResize(el?: HTMLTextAreaElement, maxPx?: number) {
  if (!el) return
  el.style.height = 'auto'
  const nextHeight = maxPx ? Math.min(el.scrollHeight, maxPx) : el.scrollHeight
  el.style.height = `${nextHeight}px`
}

function onDraftInput() {
  autoResize(draftInputRef.value, Math.round(window.innerHeight * 0.34))
}

function isPointerOutside(event: PointerEvent, dialog: HTMLDialogElement): boolean {
  const rect = dialog.getBoundingClientRect()
  return (
    event.clientX < rect.left ||
    event.clientX > rect.right ||
    event.clientY < rect.top ||
    event.clientY > rect.bottom
  )
}

function onDialogPointerDown(event: PointerEvent, dialog?: HTMLDialogElement) {
  if (supportsClosedBy || !dialog) return
  pressedOutsideDialog = isPointerOutside(event, dialog) ? dialog : null
}

function onDialogPointerUp(
  event: PointerEvent,
  dialog: HTMLDialogElement | undefined,
  onDismiss: () => void,
  blockDismiss = false
) {
  if (supportsClosedBy || !dialog) return
  const shouldClose = pressedOutsideDialog === dialog && isPointerOutside(event, dialog)
  pressedOutsideDialog = null
  if (!shouldClose) return
  if (blockDismiss) {
    emit('toast', '语音输入进行中，请先点击完成或取消')
    return
  }
  onDismiss()
}

function showDialogModal(dialog?: HTMLDialogElement) {
  if (!dialog || dialog.open) return
  dialog.showModal()
}

function closeDialogModal(dialog?: HTMLDialogElement) {
  if (!dialog || !dialog.open) return
  dialog.close()
}

function openComposer(startVoice = false) {
  composerOpen.value = true
  void nextTick(() => {
    showDialogModal(composerDialogRef.value)
    autoResize(draftInputRef.value, Math.round(window.innerHeight * 0.34))
    if (startVoice) {
      void toggleVoice('composer')
    } else {
      draftInputRef.value?.focus()
    }
  })
}

function closeComposer(force = false) {
  if (isVoiceActive.value && voiceTarget.value === 'composer' && !force) {
    emit('toast', '语音输入进行中，请先点击完成或取消')
    return
  }
  composerOpen.value = false
  closeDialogModal(composerDialogRef.value)
}

function onComposerCancel(event: Event) {
  if (isVoiceActive.value && voiceTarget.value === 'composer') {
    event.preventDefault()
    void handleCancelVoice()
    return
  }
  composerOpen.value = false
}

function onComposerClose() {
  if (composerDialogRef.value) composerDialogRef.value.returnValue = ''
  composerOpen.value = false
}

function openFilterSheet() {
  filterOpen.value = true
  void nextTick(() => showDialogModal(filterDialogRef.value))
}

function closeFilterSheet() {
  filterOpen.value = false
  closeDialogModal(filterDialogRef.value)
}

function onFilterClose() {
  if (filterDialogRef.value) filterDialogRef.value.returnValue = ''
  filterOpen.value = false
}

function openMoreSheet() {
  moreOpen.value = true
  void nextTick(() => showDialogModal(moreDialogRef.value))
}

function closeMoreSheet() {
  moreOpen.value = false
  closeDialogModal(moreDialogRef.value)
}

function onMoreClose() {
  if (moreDialogRef.value) moreDialogRef.value.returnValue = ''
  moreOpen.value = false
}

function openCardActions(item: IdeaItem) {
  void haptic()
  actionSheetItem.value = item
  void nextTick(() => showDialogModal(cardActionDialogRef.value))
}

function closeCardActions() {
  closeDialogModal(cardActionDialogRef.value)
  actionSheetItem.value = null
}

function onCardActionsClose() {
  if (cardActionDialogRef.value) cardActionDialogRef.value.returnValue = ''
  actionSheetItem.value = null
}

function requestDelete(item: IdeaItem) {
  closeCardActions()
  deleteTarget.value = item
  void nextTick(() => showDialogModal(deleteDialogRef.value))
}

function closeDeleteDialog() {
  closeDialogModal(deleteDialogRef.value)
  deleteTarget.value = null
}

function onDeleteDialogClose() {
  if (deleteDialogRef.value) deleteDialogRef.value.returnValue = ''
  deleteTarget.value = null
}

function confirmDelete() {
  const target = deleteTarget.value
  closeDeleteDialog()
  if (!target) return
  removeIdea(target.id)
  if (selectedId.value === target.id) {
    selectedId.value = null
  }
  emit('toast', '已删除')
}

function resetAllFilters() {
  ideaState.searchQuery = ''
  setIdeaActiveStatus('all')
  if (ideaState.activeColor !== 'all') setIdeaActiveColor(ideaState.activeColor)
  if (ideaState.activeTag) setIdeaActiveTag(ideaState.activeTag)
}

function resetSheetFilters() {
  if (ideaState.activeColor !== 'all') setIdeaActiveColor(ideaState.activeColor)
  if (ideaState.activeTag) setIdeaActiveTag(ideaState.activeTag)
}

function appendTokenToDraft(token: string) {
  const current = draftContent.value
  const needsSpace = current.length > 0 && !/\s$/.test(current)
  draftContent.value = `${current}${needsSpace ? ' ' : ''}${token}`
  void nextTick(() => {
    autoResize(draftInputRef.value, Math.round(window.innerHeight * 0.34))
    draftInputRef.value?.focus()
  })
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
      void nextTick(() => autoResize(editInputRef.value))
    }
  }
)

watch(draftContent, () => {
  void nextTick(() => autoResize(draftInputRef.value, Math.round(window.innerHeight * 0.34)))
})

function handleBack(): boolean {
  if (isVoiceActive.value) {
    void handleCancelVoice()
    return true
  }
  if (deleteTarget.value) {
    closeDeleteDialog()
    return true
  }
  if (actionSheetItem.value) {
    closeCardActions()
    return true
  }
  if (moreOpen.value) {
    closeMoreSheet()
    return true
  }
  if (filterOpen.value) {
    closeFilterSheet()
    return true
  }
  if (composerOpen.value) {
    closeComposer(true)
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
  if (isVoiceActive.value && voiceTarget.value === 'composer') {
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
    closeComposer(true)
    if (ideaState.activeStatus !== 'all' && ideaState.activeStatus !== created.status) {
      setIdeaActiveStatus('all')
    }
    emit('toast', hasSyncCap.value ? '已记录并同步' : '已保存到本地')
  }
}

async function handlePasteIntoDraft() {
  try {
    if (!navigator.clipboard?.readText) {
      emit('toast', '当前环境不支持读取剪贴板')
      return
    }
    const text = (await navigator.clipboard.readText()).trim()
    if (!text) {
      emit('toast', '剪贴板为空')
      return
    }
    draftContent.value = draftContent.value.trim() ? `${draftContent.value}\n${text}` : text
    await haptic()
    void nextTick(() => {
      autoResize(draftInputRef.value, Math.round(window.innerHeight * 0.34))
      draftInputRef.value?.focus()
    })
  } catch {
    emit('toast', '读取剪贴板失败')
  }
}

async function handleClipboardImport() {
  closeMoreSheet()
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
  closeMoreSheet()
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

function handleSendToWorkbench(text?: string) {
  const content = (text ?? editContent.value).trim()
  if (!content) return
  closeCardActions()
  emit('send-to-workbench', content)
}

function handleSheetCycleStatus() {
  const item = actionSheetItem.value
  if (!item) return
  closeCardActions()
  cycleCardStatus(item)
}

function handleSheetPin() {
  const item = actionSheetItem.value
  if (!item) return
  closeCardActions()
  togglePinIdea(item.id)
}

function handleSheetCopy() {
  const item = actionSheetItem.value
  if (!item) return
  closeCardActions()
  void copyText(item.id, item.content)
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
  void nextTick(() => autoResize(editInputRef.value))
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

function cardSummary(text: string): string {
  const firstLine = text.split(/\r?\n/)[0] ?? text
  return firstLine.length > 36 ? `${firstLine.slice(0, 36)}…` : firstLine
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
  <section class="idea-shell">
    <!-- Detail Subview -->
    <template v-if="selectedItem">
      <div class="idea-detail-bar">
        <div class="idea-detail-meta">
          <button
            type="button"
            class="idea-status-badge"
            :class="selectedItem.status"
            title="点击切换状态"
            @click="cycleCardStatus(selectedItem)"
          >
            {{ getIdeaStatusMeta(selectedItem.status).label }}
          </button>
          <span class="idea-color-label">
            <span class="idea-dot sm" :style="{ background: getIdeaColorMeta(selectedItem.color).dot }"></span>
            {{ getIdeaColorMeta(selectedItem.color).label }}
          </span>
          <span class="idea-time">更新于 {{ formatIdeaRelativeTime(selectedItem.updatedAt) }}</span>
        </div>

        <div class="idea-detail-tools">
          <button
            type="button"
            class="idea-icon-btn"
            :class="{ active: selectedItem.pinned }"
            :aria-label="selectedItem.pinned ? '取消置顶' : '置顶'"
            @click="togglePinIdea(selectedItem.id)"
          >
            <AppIcon name="pin" :size="17" />
          </button>
          <button
            type="button"
            class="idea-icon-btn"
            aria-label="复制正文"
            @click="copyText(selectedItem.id, editContent)"
          >
            <AppIcon :name="copiedId === selectedItem.id ? 'check' : 'copy'" :size="17" />
          </button>
          <button
            type="button"
            class="idea-icon-btn danger"
            aria-label="删除"
            @click="requestDelete(selectedItem)"
          >
            <AppIcon name="trash" :size="17" />
          </button>
        </div>
      </div>

      <div class="idea-detail-scroll">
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

        <!-- Document-style Editor -->
        <div class="idea-editor-card">
          <textarea
            ref="editInputRef"
            v-model="editContent"
            class="idea-editor-textarea"
            :readonly="isVoiceActive && voiceTarget === 'editor'"
            placeholder="记录你的想法… 支持 #标签"
            aria-label="随心记正文"
            @input="autoResize(editInputRef)"
          ></textarea>
          <div v-if="selectedItem.tags.length > 0" class="idea-tags-row">
            <span v-for="tag in selectedItem.tags" :key="tag" class="idea-card-tag">#{{ tag }}</span>
          </div>
        </div>

        <!-- Compact Props Card -->
        <div class="idea-props-card">
          <div class="idea-prop-block">
            <span class="idea-section-label">状态流转</span>
            <div class="idea-status-seg">
              <button
                v-for="status in IDEA_STATUS_LIST"
                :key="status.id"
                type="button"
                class="idea-seg-btn"
                :class="{ active: selectedItem.status === status.id }"
                @click="setItemStatus(selectedItem.id, status.id)"
              >
                {{ status.label }}
              </button>
            </div>
          </div>

          <div class="idea-prop-block">
            <span class="idea-section-label">分类色标</span>
            <div class="idea-scroll-row">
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
        <div class="idea-ai-card">
          <div class="idea-ai-head">
            <div class="idea-ai-title">
              <AppIcon name="sparkle" :size="15" />
              <strong>AI 灵感实验室</strong>
            </div>
            <span v-if="hasSyncCap && ideaState.aiConfigured && ideaState.aiModelName" class="idea-ai-model-tag">
              {{ ideaState.aiModelName }}
            </span>
          </div>

          <p v-if="!hasSyncCap" class="idea-ai-hint">
            {{
              isDesktopOnline
                ? '当前桌面端版本暂未开启随心记同步与 AI 接口，请更新电脑端 moyu-app 后重试。'
                : '连接电脑端后可直接使用桌面端全局 AI 配置进行扩写方案、拆解待办与提炼标签。'
            }}
          </p>

          <p v-else-if="!ideaState.aiConfigured" class="idea-ai-hint">
            桌面端尚未配置可用的 AI 模型，请在电脑端「AI 模型配置」中添加并启用后再使用。
          </p>

          <template v-else>
            <div class="idea-ai-grid">
              <button
                type="button"
                class="idea-ai-btn"
                :disabled="ideaState.aiLoading"
                @click="runAiAction('expand')"
              >
                {{ ideaState.aiLoading && ideaState.aiMode === 'expand' ? '扩写中…' : 'AI 扩写' }}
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
            </div>
            <button
              v-if="ideaState.aiLoading"
              type="button"
              class="btn btn-danger-soft idea-ai-stop-btn"
              @click="abortIdeaAi"
            >
              停止生成
            </button>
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
      </div>

      <!-- Fixed Bottom Detail Dock -->
      <footer class="idea-dock">
        <button
          type="button"
          class="idea-dock-icon"
          :class="{ 'is-recording': isVoiceActive && voiceTarget === 'editor' }"
          :disabled="isVoiceBusy"
          :aria-label="isVoiceActive && voiceTarget === 'editor' ? '停止语音输入' : '语音追加输入'"
          @click="toggleVoice('editor')"
        >
          <AppIcon :name="isVoiceActive && voiceTarget === 'editor' ? 'stop' : 'mic'" :size="19" />
        </button>

        <button
          type="button"
          class="btn btn-soft idea-dock-action"
          :disabled="!editContent.trim()"
          @click="handleSendToWorkbench()"
        >
          <AppIcon name="sparkle" :size="15" />
          <span>发送到工作台</span>
        </button>

        <button
          type="button"
          class="btn btn-primary idea-dock-save"
          :disabled="!isEditDirty || !editContent.trim()"
          @click="saveEdit"
        >
          {{ isEditDirty ? '保存修改' : '已保存' }}
        </button>
      </footer>
    </template>

    <!-- List View -->
    <template v-else>
      <div class="idea-sticky-head">
        <div class="idea-head-row">
          <div class="idea-search-box">
            <AppIcon name="search" :size="15" class="idea-search-icon" />
            <input
              v-model="ideaState.searchQuery"
              type="search"
              placeholder="搜索想法或 #标签…"
              aria-label="搜索随心记"
            />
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

          <button
            type="button"
            class="idea-head-btn"
            :class="{ active: activeFilterCount > 0 }"
            aria-label="筛选分类和标签"
            @click="openFilterSheet"
          >
            <AppIcon name="sliders" :size="18" />
            <span v-if="activeFilterCount > 0" class="idea-head-badge">{{ activeFilterCount }}</span>
          </button>

          <button
            type="button"
            class="idea-head-btn"
            aria-label="更多操作"
            @click="openMoreSheet"
          >
            <AppIcon name="more" :size="18" />
            <span
              v-if="ideaState.pendingOps.length > 0 || ideaState.syncing"
              class="idea-head-dot"
              aria-hidden="true"
            ></span>
          </button>
        </div>

        <div class="idea-scroll-row" role="tablist" aria-label="随心记状态筛选">
          <button
            v-for="tab in statusTabs"
            :key="tab.id"
            type="button"
            role="tab"
            :aria-selected="ideaState.activeStatus === tab.id"
            class="idea-tab-pill"
            :class="{ active: ideaState.activeStatus === tab.id }"
            @click="setIdeaActiveStatus(tab.id)"
          >
            <span>{{ tab.label }}</span>
            <span class="idea-tab-count">{{ statusCounts[tab.id] }}</span>
          </button>
        </div>

        <div
          v-if="ideaState.activeColor !== 'all' || ideaState.activeTag || ideaState.pendingOps.length > 0"
          class="idea-active-row"
        >
          <button
            v-if="ideaState.activeColor !== 'all'"
            type="button"
            class="idea-active-chip"
            @click="setIdeaActiveColor(ideaState.activeColor)"
          >
            <span class="idea-dot sm" :style="{ background: getIdeaColorMeta(ideaState.activeColor).dot }"></span>
            <span>{{ getIdeaColorMeta(ideaState.activeColor).label }}</span>
            <AppIcon name="close" :size="11" />
          </button>
          <button
            v-if="ideaState.activeTag"
            type="button"
            class="idea-active-chip tag"
            @click="setIdeaActiveTag(ideaState.activeTag)"
          >
            <span>#{{ ideaState.activeTag }}</span>
            <AppIcon name="close" :size="11" />
          </button>
          <button
            v-if="ideaState.pendingOps.length > 0"
            type="button"
            class="idea-sync-pill pending"
            :disabled="!syncBadgeInfo.clickable"
            @click="handleSyncTap"
          >
            <span class="idea-sync-dot"></span>
            <span>{{ syncBadgeInfo.label }}</span>
          </button>
        </div>
      </div>

      <div class="idea-feed">
        <div v-if="filteredItems.length === 0" class="idea-empty">
          <div class="idea-empty-icon">
            <AppIcon name="bulb" :size="24" />
          </div>
          <strong>{{ ideaState.items.length === 0 ? '随心记还是空的' : '当前筛选下没有记录' }}</strong>
          <p>
            {{
              ideaState.items.length === 0
                ? '点击底部「记下闪现的想法…」快速记录，支持离线语音速记与桌面端双向同步。'
                : '试试切换状态、分类色标或清空搜索条件。'
            }}
          </p>
          <button
            v-if="ideaState.items.length === 0"
            type="button"
            class="btn btn-primary idea-empty-btn"
            @click="openComposer(false)"
          >
            <AppIcon name="edit" :size="15" />
            <span>记一条想法</span>
          </button>
          <button
            v-else-if="hasAnyFilter"
            type="button"
            class="btn btn-soft idea-empty-btn"
            @click="resetAllFilters"
          >
            清空筛选条件
          </button>
        </div>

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

              <div class="idea-card-right">
                <AppIcon v-if="item.pinned" name="pin" :size="12" class="idea-pin-indicator" />
                <span class="idea-time">{{ formatIdeaRelativeTime(item.createdAt) }}</span>
                <button
                  type="button"
                  class="idea-card-more"
                  aria-label="更多操作"
                  @click.stop="openCardActions(item)"
                >
                  <AppIcon name="more" :size="16" />
                </button>
              </div>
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
          </article>
        </div>
      </div>

      <!-- Bottom Thumb-Zone Quick Capture Dock -->
      <footer class="idea-dock">
        <button
          type="button"
          class="idea-dock-trigger"
          @click="openComposer(false)"
        >
          <AppIcon name="edit" :size="17" />
          <span>记下闪现的想法…</span>
        </button>

        <button
          type="button"
          class="idea-dock-icon"
          aria-label="从剪贴板导入"
          @click="handleClipboardImport"
        >
          <AppIcon name="clipboard" :size="18" />
        </button>

        <button
          type="button"
          class="idea-dock-icon primary"
          aria-label="语音速记"
          @click="openComposer(true)"
        >
          <AppIcon name="mic" :size="19" />
        </button>
      </footer>
    </template>

    <!-- Bottom Sheet 1: Quick Composer -->
    <dialog
      ref="composerDialogRef"
      class="idea-sheet"
      aria-labelledby="idea-composer-title"
      :closedby="isVoiceActive && voiceTarget === 'composer' ? 'none' : 'any'"
      @cancel="onComposerCancel"
      @close="onComposerClose"
      @pointerdown="onDialogPointerDown($event, composerDialogRef)"
      @pointerup="
        onDialogPointerUp(
          $event,
          composerDialogRef,
          () => closeComposer(),
          isVoiceActive && voiceTarget === 'composer'
        )
      "
    >
      <form class="idea-sheet-body" @submit.prevent="handleCreate">
        <div class="idea-sheet-handle" aria-hidden="true"></div>
        <div class="idea-sheet-head">
          <h2 id="idea-composer-title">记一条想法</h2>
          <button
            type="button"
            class="idea-icon-btn"
            aria-label="关闭"
            @click="closeComposer()"
          >
            <AppIcon name="close" :size="18" />
          </button>
        </div>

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

        <textarea
          ref="draftInputRef"
          v-model="draftContent"
          class="idea-sheet-textarea"
          :readonly="isVoiceActive && voiceTarget === 'composer'"
          placeholder="写下你的闪念、待办或灵感… 支持 #标签"
          aria-label="记录新随心记"
          @input="onDraftInput"
        ></textarea>

        <div class="idea-scroll-row idea-quick-tags">
          <button
            type="button"
            class="idea-quick-tag-btn"
            @click="appendTokenToDraft('#')"
          >
            # 标签
          </button>
          <button
            v-for="tag in quickTagSuggestions"
            :key="tag"
            type="button"
            class="idea-quick-tag-btn"
            @click="appendTokenToDraft(`#${tag} `)"
          >
            #{{ tag }}
          </button>
        </div>

        <div class="idea-sheet-prop-row">
          <div class="idea-color-row">
            <button
              v-for="color in IDEA_COLOR_LIST"
              :key="color.id"
              type="button"
              class="idea-color-dot-btn"
              :class="{ active: draftColor === color.id }"
              :aria-label="`分类：${color.label}`"
              @click="draftColor = color.id"
            >
              <span class="idea-dot" :style="{ background: color.dot }"></span>
            </button>
          </div>
          <span class="idea-color-picked">{{ activeColorMeta.label }}</span>
        </div>

        <div class="idea-status-seg">
          <button
            v-for="status in IDEA_STATUS_LIST.filter((s) => s.id !== 'archived')"
            :key="status.id"
            type="button"
            class="idea-seg-btn"
            :class="{ active: draftStatus === status.id }"
            @click="draftStatus = status.id"
          >
            {{ status.label }}
          </button>
        </div>

        <div class="idea-sheet-foot">
          <div class="idea-sheet-tools">
            <button
              type="button"
              class="idea-dock-icon"
              :class="{ 'is-recording': isVoiceActive && voiceTarget === 'composer' }"
              :disabled="isVoiceBusy"
              :aria-label="isVoiceActive && voiceTarget === 'composer' ? '停止语音输入' : '语音输入'"
              @click="toggleVoice('composer')"
            >
              <AppIcon :name="isVoiceActive && voiceTarget === 'composer' ? 'stop' : 'mic'" :size="18" />
            </button>
            <button
              type="button"
              class="idea-dock-icon"
              aria-label="粘贴剪贴板内容"
              @click="handlePasteIntoDraft"
            >
              <AppIcon name="clipboard" :size="17" />
            </button>
          </div>
          <button
            type="submit"
            class="btn btn-primary idea-sheet-submit"
            :disabled="!draftContent.trim()"
          >
            记录
          </button>
        </div>
      </form>
    </dialog>

    <!-- Bottom Sheet 2: Filters -->
    <dialog
      ref="filterDialogRef"
      class="idea-sheet"
      aria-labelledby="idea-filter-title"
      closedby="any"
      @close="onFilterClose"
      @pointerdown="onDialogPointerDown($event, filterDialogRef)"
      @pointerup="onDialogPointerUp($event, filterDialogRef, closeFilterSheet)"
    >
      <div class="idea-sheet-body">
        <div class="idea-sheet-handle" aria-hidden="true"></div>
        <div class="idea-sheet-head">
          <h2 id="idea-filter-title">筛选</h2>
          <button type="button" class="idea-icon-btn" aria-label="关闭" @click="closeFilterSheet">
            <AppIcon name="close" :size="18" />
          </button>
        </div>

        <div class="idea-prop-block">
          <span class="idea-section-label">分类色标</span>
          <div class="idea-chip-wrap">
            <button
              type="button"
              class="idea-color-chip"
              :class="{ active: ideaState.activeColor === 'all' }"
              @click="ideaState.activeColor = 'all'"
            >
              <span>全部</span>
            </button>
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
          </div>
        </div>

        <div class="idea-prop-block">
          <span class="idea-section-label">标签</span>
          <div v-if="allTags.length > 0" class="idea-chip-wrap">
            <button
              type="button"
              class="idea-tag-chip"
              :class="{ active: !ideaState.activeTag }"
              @click="ideaState.activeTag = null"
            >
              全部
            </button>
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
          </div>
          <p v-else class="idea-ai-hint">在随心记正文中输入 #标签 即可自动归类筛选。</p>
        </div>

        <div class="idea-sheet-actions-row">
          <button
            type="button"
            class="btn btn-soft"
            :disabled="activeFilterCount === 0"
            @click="resetSheetFilters"
          >
            重置筛选
          </button>
          <button type="button" class="btn btn-primary" @click="closeFilterSheet">
            查看 {{ filteredItems.length }} 条记录
          </button>
        </div>
      </div>
    </dialog>

    <!-- Bottom Sheet 3: More Actions -->
    <dialog
      ref="moreDialogRef"
      class="idea-sheet"
      aria-labelledby="idea-more-title"
      closedby="any"
      @close="onMoreClose"
      @pointerdown="onDialogPointerDown($event, moreDialogRef)"
      @pointerup="onDialogPointerUp($event, moreDialogRef, closeMoreSheet)"
    >
      <div class="idea-sheet-body">
        <div class="idea-sheet-handle" aria-hidden="true"></div>
        <div class="idea-sheet-head">
          <div>
            <h2 id="idea-more-title">随心记管理</h2>
            <div class="idea-more-meta">
              <span class="idea-count-pill">共 {{ ideaState.items.length }} 条</span>
              <span class="idea-sync-pill" :class="syncBadgeInfo.cls">
                <span class="idea-sync-dot"></span>
                <span>{{ syncBadgeInfo.label }}</span>
              </span>
            </div>
          </div>
          <button type="button" class="idea-icon-btn" aria-label="关闭" @click="closeMoreSheet">
            <AppIcon name="close" :size="18" />
          </button>
        </div>

        <div class="idea-menu-list">
          <button
            v-if="hasSyncCap"
            type="button"
            class="idea-menu-item"
            :disabled="ideaState.syncing"
            @click="closeMoreSheet(); handleSyncTap()"
          >
            <AppIcon name="refresh" :size="18" />
            <span>{{ ideaState.syncing ? '正在同步桌面…' : '立即同步桌面' }}</span>
          </button>
          <button type="button" class="idea-menu-item" @click="handleClipboardImport">
            <AppIcon name="clipboard" :size="18" />
            <span>从剪贴板导入</span>
          </button>
          <button type="button" class="idea-menu-item" @click="handleExportMarkdown">
            <AppIcon name="share" :size="18" />
            <span>导出 Markdown</span>
          </button>
        </div>
      </div>
    </dialog>

    <!-- Bottom Sheet 4: Card Action Menu -->
    <dialog
      ref="cardActionDialogRef"
      class="idea-sheet"
      aria-labelledby="idea-card-action-title"
      closedby="any"
      @close="onCardActionsClose"
      @pointerdown="onDialogPointerDown($event, cardActionDialogRef)"
      @pointerup="onDialogPointerUp($event, cardActionDialogRef, closeCardActions)"
    >
      <div v-if="actionSheetItem" class="idea-sheet-body">
        <div class="idea-sheet-handle" aria-hidden="true"></div>
        <div class="idea-sheet-head">
          <h2 id="idea-card-action-title" class="idea-sheet-preview">
            {{ cardSummary(actionSheetItem.content) }}
          </h2>
          <button type="button" class="idea-icon-btn" aria-label="关闭" @click="closeCardActions">
            <AppIcon name="close" :size="18" />
          </button>
        </div>

        <div class="idea-menu-list">
          <button type="button" class="idea-menu-item" @click="handleSheetCycleStatus">
            <AppIcon name="switch" :size="18" />
            <span>流转状态（→ {{ getIdeaStatusMeta(nextIdeaStatus(actionSheetItem.status)).label }}）</span>
          </button>
          <button type="button" class="idea-menu-item" @click="handleSheetPin">
            <AppIcon name="pin" :size="18" />
            <span>{{ actionSheetItem.pinned ? '取消置顶' : '置顶此条' }}</span>
          </button>
          <button type="button" class="idea-menu-item" @click="handleSheetCopy">
            <AppIcon name="copy" :size="18" />
            <span>复制正文</span>
          </button>
          <button
            type="button"
            class="idea-menu-item"
            @click="handleSendToWorkbench(actionSheetItem.content)"
          >
            <AppIcon name="sparkle" :size="18" />
            <span>发送到 Agent 工作台</span>
          </button>
          <button
            type="button"
            class="idea-menu-item danger"
            @click="requestDelete(actionSheetItem)"
          >
            <AppIcon name="trash" :size="18" />
            <span>删除随心记</span>
          </button>
        </div>
      </div>
    </dialog>

    <!-- Bottom Sheet 5: Delete Confirmation -->
    <dialog
      ref="deleteDialogRef"
      class="idea-sheet"
      aria-labelledby="idea-delete-title"
      closedby="any"
      @close="onDeleteDialogClose"
      @pointerdown="onDialogPointerDown($event, deleteDialogRef)"
      @pointerup="onDialogPointerUp($event, deleteDialogRef, closeDeleteDialog)"
    >
      <div class="idea-sheet-body">
        <div class="idea-sheet-handle" aria-hidden="true"></div>
        <h2 id="idea-delete-title" class="idea-confirm-title">删除这条随心记？</h2>
        <p class="idea-confirm-desc">
          {{ deleteTarget ? `「${cardSummary(deleteTarget.content)}」` : '' }}
          删除后无法恢复，如已连接桌面端也会同步删除。
        </p>
        <div class="idea-sheet-actions-row">
          <button
            type="button"
            class="btn btn-soft"
            autofocus
            @click="closeDeleteDialog"
          >
            取消
          </button>
          <button
            type="button"
            class="btn btn-danger-solid"
            @click="confirmDelete"
          >
            确认删除
          </button>
        </div>
      </div>
    </dialog>
  </section>
</template>
