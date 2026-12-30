<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  buildMeetingMarkdown,
  defaultSpeakerName,
  formatMeetingTime,
  type MeetingRecord,
  type MeetingSegment
} from '@/types/meeting'
import {
  cancelRecording,
  deleteMeetingRecord,
  disposeMeetingAsr,
  getAudioPlaybackUrl,
  initMeetingAsr,
  isMeetingNative,
  meetingState,
  pickAndImportAudio,
  renameMeetingSpeaker,
  reprocessMeeting,
  shareMeetingMarkdown,
  startRecording,
  stopRecording,
  updateMeetingSegment,
  updateMeetingTitle
} from '@/services/meetingStore'
import AppIcon from '@/components/AppIcon.vue'
import MeetingModelSheet from './MeetingModelSheet.vue'

const emit = defineEmits<{
  toast: [message: string]
}>()

const modelSheetOpen = ref(false)
const selectedId = ref('')
const listQuery = ref('')
const detailQuery = ref('')
const speakerFilter = ref('')
const enableDiarization = ref(false)
const numSpeakers = ref(0)
const showReprocessBar = ref(false)
const editingTitle = ref(false)
const titleDraft = ref('')
const editingSegmentId = ref('')
const segmentDraft = ref('')
const audioEl = ref<HTMLAudioElement>()
const audioTime = ref(0)
const liveBoxRef = ref<HTMLElement>()
const busyAction = ref(false)

const models = computed(() => meetingState.models)
const isRecording = computed(() => Boolean(meetingState.recordingMeetingId))
const selectedRecord = computed(() =>
  meetingState.records.find((r) => r.id === selectedId.value)
)
const activeJob = computed(() =>
  selectedRecord.value ? meetingState.jobProgressMap[selectedRecord.value.id] : undefined
)
const audioUrl = computed(() => getAudioPlaybackUrl(selectedRecord.value))

const filteredRecords = computed(() => {
  const q = listQuery.value.trim().toLowerCase()
  if (!q) return meetingState.records
  return meetingState.records.filter(
    (r) =>
      r.title.toLowerCase().includes(q) ||
      r.segments.some((s) => s.text.toLowerCase().includes(q))
  )
})

const speakerList = computed(() => {
  const rec = selectedRecord.value
  if (!rec) return []
  return Object.values(rec.speakers).sort(
    (a, b) => (Number(a.id) || 0) - (Number(b.id) || 0)
  )
})

const filteredSegments = computed(() => {
  const rec = selectedRecord.value
  if (!rec) return []
  const q = detailQuery.value.trim().toLowerCase()
  return rec.segments.filter((s) => {
    if (speakerFilter.value && s.speakerId !== speakerFilter.value) return false
    if (q && !s.text.toLowerCase().includes(q)) return false
    return true
  })
})

const meterPercent = computed(() =>
  Math.round(Math.min(1, Math.max(0.04, meetingState.recordingLevel)) * 100)
)

const modelSummaryText = computed(() => {
  if (!models.value) return '正在检查本地模型…'
  if (models.value.readyForDiarization) return '基础转写 + 多人声纹已全部就绪'
  if (models.value.readyForAsr) return '基础转写已就绪（可按需下载多人声纹）'
  return '尚未下载离线识别模型（约 230 MB）'
})

watch(
  () => models.value?.readyForDiarization,
  (ready) => {
    if (ready && !enableDiarization.value) {
      enableDiarization.value = true
    } else if (!ready && enableDiarization.value) {
      enableDiarization.value = false
    }
  }
)

watch(
  () => meetingState.liveCaptions.map((c) => `${c.id}:${c.text}`).join('|'),
  () => {
    void nextTick(() => {
      const el = liveBoxRef.value
      if (el) el.scrollTop = el.scrollHeight
    })
  }
)

function handleBack(): boolean {
  if (modelSheetOpen.value) {
    if (models.value?.downloading) {
      emit('toast', '模型正在下载中，可先取消下载')
      return true
    }
    modelSheetOpen.value = false
    return true
  }
  if (editingSegmentId.value) {
    editingSegmentId.value = ''
    return true
  }
  if (editingTitle.value) {
    editingTitle.value = false
    return true
  }
  if (showReprocessBar.value) {
    showReprocessBar.value = false
    return true
  }
  if (selectedId.value) {
    selectedId.value = ''
    detailQuery.value = ''
    speakerFilter.value = ''
    return true
  }
  return false
}

defineExpose({ handleBack })

function formatDateTime(ts: number): string {
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function recordSnippet(record: MeetingRecord): string {
  if (record.status === 'recording') return '正在录音并实时识别…'
  if (record.status === 'processing') {
    return meetingState.jobProgressMap[record.id]?.message || '正在离线识别处理中…'
  }
  if (record.status === 'error') return record.error || '处理失败'
  if (!record.segments.length) return '未检测到有效语音内容'
  return record.segments.slice(0, 2).map((s) => s.text).join(' ')
}

function statusBadgeLabel(record: MeetingRecord): string {
  if (record.status === 'recording') return '录音中'
  if (record.status === 'processing') return '识别中'
  if (record.status === 'error') return '失败'
  return '已完成'
}

function openRecord(record: MeetingRecord) {
  if (record.status === 'recording') return
  selectedId.value = record.id
  detailQuery.value = ''
  speakerFilter.value = ''
  editingTitle.value = false
  editingSegmentId.value = ''
  showReprocessBar.value = false
  audioTime.value = 0
}

function toggleDiarization() {
  if (!enableDiarization.value && !models.value?.readyForDiarization) {
    emit('toast', '请先下载多人声纹模型')
    modelSheetOpen.value = true
    return
  }
  enableDiarization.value = !enableDiarization.value
}

async function handleStartRecording() {
  if (busyAction.value) return
  if (!isMeetingNative) {
    emit('toast', '离线语音识别仅在 Android 客户端中可用')
    return
  }
  if (!models.value?.readyForAsr) {
    emit('toast', '请先下载基础语音识别模型')
    modelSheetOpen.value = true
    return
  }
  busyAction.value = true
  try {
    await startRecording()
    emit('toast', '已开始录音，说话即可实时出字')
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '启动录音失败')
  } finally {
    busyAction.value = false
  }
}

async function handleStopRecording() {
  if (busyAction.value) return
  busyAction.value = true
  try {
    const rec = await stopRecording({
      enableDiarization: enableDiarization.value && Boolean(models.value?.readyForDiarization),
      numSpeakers: numSpeakers.value
    })
    if (rec) {
      selectedId.value = rec.id
      emit(
        'toast',
        rec.status === 'processing'
          ? '已保存录音，正在进行离线声纹分离与转写…'
          : '录音已保存并完成转写'
      )
    }
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '停止录音失败')
  } finally {
    busyAction.value = false
  }
}

async function handleCancelRecording() {
  if (!window.confirm('确定取消本次录音并丢弃已录内容吗？')) return
  await cancelRecording()
  emit('toast', '已取消录音')
}

async function handleImportAudio() {
  if (busyAction.value) return
  if (!isMeetingNative) {
    emit('toast', '音频导入识别仅在 Android 客户端中可用')
    return
  }
  if (!models.value?.readyForAsr) {
    emit('toast', '请先下载基础语音识别模型')
    modelSheetOpen.value = true
    return
  }
  busyAction.value = true
  try {
    const rec = await pickAndImportAudio({
      enableDiarization: enableDiarization.value && Boolean(models.value?.readyForDiarization),
      numSpeakers: numSpeakers.value
    })
    if (rec) {
      selectedId.value = rec.id
      emit('toast', '已导入音频，正在离线解码与转写…')
    }
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '导入音频失败')
  } finally {
    busyAction.value = false
  }
}

async function handleDeleteRecord(record: MeetingRecord) {
  if (!window.confirm(`确定删除「${record.title}」及其本地录音吗？`)) return
  await deleteMeetingRecord(record.id)
  if (selectedId.value === record.id) {
    selectedId.value = ''
  }
  emit('toast', '已删除记录')
}

async function handleReprocess() {
  const rec = selectedRecord.value
  if (!rec) return
  if (enableDiarization.value && !models.value?.readyForDiarization) {
    emit('toast', '请先下载多人声纹模型')
    modelSheetOpen.value = true
    return
  }
  try {
    await reprocessMeeting(rec.id, {
      enableDiarization: enableDiarization.value,
      numSpeakers: numSpeakers.value
    })
    showReprocessBar.value = false
    emit('toast', '已开始重新识别')
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '重新识别失败')
  }
}

function beginEditTitle() {
  if (!selectedRecord.value) return
  titleDraft.value = selectedRecord.value.title
  editingTitle.value = true
}

function saveTitle() {
  if (selectedRecord.value && titleDraft.value.trim()) {
    updateMeetingTitle(selectedRecord.value.id, titleDraft.value)
  }
  editingTitle.value = false
}

function handleRenameSpeaker(speakerId: string) {
  const rec = selectedRecord.value
  if (!rec) return
  const current = rec.speakers[speakerId]?.name ?? defaultSpeakerName(speakerId)
  const next = window.prompt('输入说话人名称', current)
  if (next && next.trim()) {
    renameMeetingSpeaker(rec.id, speakerId, next.trim())
    emit('toast', '已更新说话人姓名')
  }
}

function beginEditSegment(seg: MeetingSegment) {
  editingSegmentId.value = seg.id
  segmentDraft.value = seg.text
}

function saveSegment(seg: MeetingSegment) {
  if (!selectedRecord.value) return
  updateMeetingSegment(selectedRecord.value.id, seg.id, { text: segmentDraft.value })
  editingSegmentId.value = ''
}

function seekToSegment(seg: MeetingSegment) {
  const el = audioEl.value
  if (!el) return
  el.currentTime = Math.max(0, seg.start)
  void el.play().catch(() => {})
}

function isSegmentActive(seg: MeetingSegment): boolean {
  return audioTime.value > 0 && audioTime.value >= seg.start && audioTime.value <= seg.end
}

async function handleCopyMarkdown() {
  if (!selectedRecord.value) return
  try {
    await navigator.clipboard.writeText(buildMeetingMarkdown(selectedRecord.value))
    emit('toast', '已复制 Markdown 逐字稿')
  } catch {
    emit('toast', '复制失败')
  }
}

async function handleShareMarkdown() {
  if (!selectedRecord.value) return
  try {
    const mode = await shareMeetingMarkdown(selectedRecord.value)
    emit('toast', mode === 'shared' ? '已调起系统分享' : '已下载 Markdown 文件')
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '导出失败')
  }
}

onMounted(async () => {
  await initMeetingAsr()
  if (models.value?.readyForDiarization) {
    enableDiarization.value = true
  }
})

onBeforeUnmount(() => {
  if (!isMeetingNative) {
    void disposeMeetingAsr()
  }
})
</script>

<template>
  <section class="meeting-page">
    <!-- Detail View -->
    <template v-if="selectedRecord">
      <div class="meeting-detail-bar">
        <button type="button" class="text-btn meeting-back-btn" @click="handleBack">
          <AppIcon name="arrow-left" :size="16" />
          <span>全部记录</span>
        </button>
        <div class="meeting-detail-actions">
          <button type="button" class="icon-btn mini-btn" aria-label="复制逐字稿" @click="handleCopyMarkdown">
            <AppIcon name="copy" :size="17" />
          </button>
          <button type="button" class="icon-btn mini-btn" aria-label="分享导出" @click="handleShareMarkdown">
            <AppIcon name="share" :size="17" />
          </button>
          <button
            v-if="selectedRecord.audioPath && selectedRecord.status !== 'processing'"
            type="button"
            class="icon-btn mini-btn"
            aria-label="重新识别"
            @click="showReprocessBar = !showReprocessBar"
          >
            <AppIcon name="refresh" :size="17" />
          </button>
          <button
            type="button"
            class="icon-btn mini-btn danger"
            aria-label="删除记录"
            @click="handleDeleteRecord(selectedRecord)"
          >
            <AppIcon name="trash" :size="17" />
          </button>
        </div>
      </div>

      <div class="meeting-detail-head">
        <form v-if="editingTitle" class="meeting-title-edit" @submit.prevent="saveTitle">
          <input v-model="titleDraft" type="text" maxlength="80" autofocus />
          <button type="submit" class="btn btn-primary mini-submit">保存</button>
        </form>
        <button v-else type="button" class="meeting-title-btn" @click="beginEditTitle">
          <h1>{{ selectedRecord.title }}</h1>
          <AppIcon name="edit" :size="15" />
        </button>
        <div class="meeting-meta-row">
          <span>{{ formatDateTime(selectedRecord.createdAt) }}</span>
          <span>·</span>
          <span>{{ formatMeetingTime(selectedRecord.durationSec) }}</span>
          <span>·</span>
          <span>{{ selectedRecord.source === 'mic' ? '手机录音' : '导入音频' }}</span>
        </div>
      </div>

      <div v-if="showReprocessBar" class="meeting-card reprocess-card">
        <div class="option-row">
          <button type="button" class="check-toggle" @click="toggleDiarization">
            <span class="check-box" :class="{ checked: enableDiarization }">
              <AppIcon v-if="enableDiarization" name="check" :size="12" />
            </span>
            <span>开启多人声纹区分</span>
          </button>
          <select v-if="enableDiarization" v-model.number="numSpeakers" class="speaker-count-select">
            <option :value="0">自动人数</option>
            <option :value="2">2 人</option>
            <option :value="3">3 人</option>
            <option :value="4">4 人</option>
            <option :value="5">5 人</option>
            <option :value="6">6 人</option>
          </select>
        </div>
        <button type="button" class="btn btn-primary" @click="handleReprocess">
          开始重新识别
        </button>
      </div>

      <div v-if="selectedRecord.status === 'processing'" class="meeting-card progress-card">
        <div class="progress-card-head">
          <div class="spinner mini"></div>
          <strong>{{ activeJob?.message || '正在离线识别处理中…' }}</strong>
          <span>{{ activeJob?.percent ?? 5 }}%</span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" :style="{ width: `${activeJob?.percent ?? 5}%` }"></div>
        </div>
      </div>

      <div v-else-if="selectedRecord.status === 'error'" class="meeting-card error-card">
        <strong>识别未完成</strong>
        <p>{{ selectedRecord.error || '请检查模型状态后重试' }}</p>
        <button
          v-if="selectedRecord.audioPath"
          type="button"
          class="btn btn-soft"
          @click="handleReprocess"
        >
          重新识别
        </button>
      </div>

      <div v-if="audioUrl && selectedRecord.status !== 'processing'" class="meeting-card player-card">
        <audio
          ref="audioEl"
          controls
          preload="metadata"
          :src="audioUrl"
          @timeupdate="audioTime = ($event.target as HTMLAudioElement).currentTime"
        ></audio>
      </div>

      <div v-if="speakerList.length > 0" class="speaker-chips">
        <button
          type="button"
          class="speaker-chip"
          :class="{ active: !speakerFilter }"
          @click="speakerFilter = ''"
        >
          全部
        </button>
        <div
          v-for="spk in speakerList"
          :key="spk.id"
          class="speaker-chip"
          :class="{ active: speakerFilter === spk.id }"
        >
          <button
            type="button"
            class="speaker-chip-main"
            @click="speakerFilter = speakerFilter === spk.id ? '' : spk.id"
          >
            <span class="speaker-dot" :style="{ background: spk.color }"></span>
            <span>{{ spk.name }}</span>
          </button>
          <button
            type="button"
            class="speaker-chip-edit"
            aria-label="修改说话人姓名"
            @click="handleRenameSpeaker(spk.id)"
          >
            <AppIcon name="edit" :size="12" />
          </button>
        </div>
      </div>

      <div v-if="selectedRecord.segments.length > 0" class="meeting-search">
        <AppIcon name="search" :size="16" />
        <input v-model="detailQuery" type="search" placeholder="搜索逐字稿关键词…" />
      </div>

      <div v-if="filteredSegments.length > 0" class="segment-list">
        <article
          v-for="seg in filteredSegments"
          :key="seg.id"
          class="segment-item"
          :class="{ active: isSegmentActive(seg) }"
        >
          <div class="segment-head">
            <span class="segment-speaker">
              <span
                class="speaker-dot"
                :style="{ background: selectedRecord.speakers[seg.speakerId]?.color || '#0a725c' }"
              ></span>
              {{ selectedRecord.speakers[seg.speakerId]?.name || defaultSpeakerName(seg.speakerId) }}
            </span>
            <button type="button" class="segment-time" @click="seekToSegment(seg)">
              {{ formatMeetingTime(seg.start) }}
            </button>
          </div>

          <div v-if="editingSegmentId === seg.id" class="segment-editor">
            <textarea v-model="segmentDraft" rows="3"></textarea>
            <div class="segment-editor-actions">
              <button type="button" class="text-btn muted" @click="editingSegmentId = ''">取消</button>
              <button type="button" class="text-btn" @click="saveSegment(seg)">保存</button>
            </div>
          </div>
          <p v-else class="segment-text" @click="beginEditSegment(seg)">{{ seg.text }}</p>
        </article>
      </div>
      <div v-else-if="selectedRecord.status === 'ready'" class="meeting-empty">
        <AppIcon name="mic" :size="26" />
        <p>{{ detailQuery || speakerFilter ? '没有匹配的发言片段' : '暂无识别出的文字内容' }}</p>
      </div>
    </template>

    <!-- Home / List View -->
    <template v-else>
      <div v-if="!isMeetingNative" class="offline-banner">
        <span class="offline-banner-icon">
          <AppIcon name="mic" :size="18" />
        </span>
        <div class="offline-banner-copy">
          <strong>本地离线识别仅限 Android 客户端</strong>
          <small>当前为网页预览模式；安装 APK 后即可在手机上离线录音与转写</small>
        </div>
      </div>

      <!-- Model Status Card -->
      <button type="button" class="meeting-card model-banner" @click="modelSheetOpen = true">
        <span class="model-banner-icon" :class="{ ready: models?.readyForAsr }">
          <AppIcon :name="models?.readyForAsr ? 'check' : 'download'" :size="19" />
        </span>
        <div class="model-banner-copy">
          <strong>{{ models?.readyForAsr ? '离线模型已就绪' : '需要下载离线模型' }}</strong>
          <small>{{ modelSummaryText }}</small>
        </div>
        <span class="model-banner-link">管理</span>
      </button>

      <!-- Active Recording Card -->
      <div v-if="isRecording" class="meeting-card record-active-card">
        <div class="record-active-head">
          <span class="record-pulse-dot"></span>
          <strong>正在离线录音识别</strong>
          <span class="record-timer">{{ formatMeetingTime(meetingState.recordingDuration) }}</span>
        </div>

        <div class="meter-track" aria-hidden="true">
          <div class="meter-fill" :style="{ width: `${meterPercent}%` }"></div>
        </div>

        <div ref="liveBoxRef" class="live-captions">
          <p v-if="meetingState.liveCaptions.length === 0" class="live-placeholder">
            正在聆听… 说话后会自动出现实时字幕
          </p>
          <p
            v-for="cap in meetingState.liveCaptions"
            :key="cap.id"
            class="live-line"
            :class="{ interim: !cap.isFinal }"
          >
            <span class="live-time">{{ formatMeetingTime(cap.start) }}</span>
            <span>{{ cap.text }}</span>
          </p>
        </div>

        <div class="record-active-actions">
          <button type="button" class="btn btn-soft" :disabled="busyAction" @click="handleCancelRecording">
            取消
          </button>
          <button type="button" class="btn btn-primary" :disabled="busyAction" @click="handleStopRecording">
            <AppIcon name="stop" :size="16" />
            <span>停止并保存</span>
          </button>
        </div>
      </div>

      <!-- Idle Action Hero -->
      <div v-else class="meeting-card record-hero">
        <div class="record-hero-btns">
          <button
            type="button"
            class="btn btn-primary record-main-btn"
            :disabled="busyAction"
            @click="handleStartRecording"
          >
            <AppIcon name="mic" :size="19" />
            <span>开始录音</span>
          </button>
          <button
            type="button"
            class="btn btn-soft record-import-btn"
            :disabled="busyAction"
            @click="handleImportAudio"
          >
            <AppIcon name="folder" :size="18" />
            <span>导入音频</span>
          </button>
        </div>

        <div class="option-row">
          <button type="button" class="check-toggle" @click="toggleDiarization">
            <span class="check-box" :class="{ checked: enableDiarization }">
              <AppIcon v-if="enableDiarization" name="check" :size="12" />
            </span>
            <span>多人声纹区分</span>
          </button>
          <select v-if="enableDiarization" v-model.number="numSpeakers" class="speaker-count-select">
            <option :value="0">自动人数</option>
            <option :value="2">2 人</option>
            <option :value="3">3 人</option>
            <option :value="4">4 人</option>
            <option :value="5">5 人</option>
            <option :value="6">6 人</option>
          </select>
        </div>
      </div>

      <!-- History List -->
      <div class="meeting-list-head">
        <h2>历史记录</h2>
        <span class="hub-count">{{ meetingState.records.length }}</span>
      </div>

      <div v-if="meetingState.records.length > 0" class="meeting-search">
        <AppIcon name="search" :size="16" />
        <input v-model="listQuery" type="search" placeholder="搜索标题或转写内容…" />
      </div>

      <div v-if="filteredRecords.length > 0" class="record-list">
        <div
          v-for="record in filteredRecords"
          :key="record.id"
          class="record-item"
          @click="openRecord(record)"
        >
          <div class="record-item-top">
            <strong>{{ record.title }}</strong>
            <span class="record-status" :class="record.status">{{ statusBadgeLabel(record) }}</span>
          </div>
          <p class="record-snippet">{{ recordSnippet(record) }}</p>
          <div class="record-item-meta">
            <span>{{ formatDateTime(record.createdAt) }}</span>
            <span>·</span>
            <span>{{ formatMeetingTime(record.durationSec) }}</span>
            <template v-if="Object.keys(record.speakers).length > 1">
              <span>·</span>
              <span>{{ Object.keys(record.speakers).length }} 位说话人</span>
            </template>
            <button
              v-if="record.status !== 'recording'"
              type="button"
              class="record-del-btn"
              aria-label="删除"
              @click.stop="handleDeleteRecord(record)"
            >
              <AppIcon name="trash" :size="14" />
            </button>
          </div>
        </div>
      </div>

      <div v-else class="meeting-empty">
        <AppIcon name="mic" :size="28" />
        <p>{{ listQuery ? '没有找到匹配的记录' : '点击上方「开始录音」或「导入音频」，所有识别均在手机本地完成' }}</p>
      </div>
    </template>

    <MeetingModelSheet
      :open="modelSheetOpen"
      @close="modelSheetOpen = false"
      @toast="emit('toast', $event)"
    />
  </section>
</template>
