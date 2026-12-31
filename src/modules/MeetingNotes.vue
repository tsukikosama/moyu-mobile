<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  RECOGNITION_LANG_OPTIONS,
  TRANSLATE_TARGET_OPTIONS,
  buildMeetingMarkdown,
  defaultSpeakerName,
  formatLangLabel,
  formatMeetingTime,
  type MeetingRecognitionLang,
  type MeetingRecord,
  type MeetingSegment,
  type MeetingTranslateTarget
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
  retranslateLiveCaptions,
  shareMeetingMarkdown,
  startRecording,
  stopRecording,
  translateRecordSegments,
  translateSingleSegment,
  updateMeetingPrefs,
  updateMeetingSegment,
  updateMeetingTitle
} from '@/services/meetingStore'
import { tipsStore } from '@/services/tipsStore'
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
const showReprocessBar = ref(false)
const editingTitle = ref(false)
const titleDraft = ref('')
const editingSegmentId = ref('')
const segmentDraft = ref('')
const segmentSpeakerDraft = ref('')
const audioEl = ref<HTMLAudioElement>()
const isPlaying = ref(false)
const audioTime = ref(0)
const audioDuration = ref(0)
const playbackRate = ref(1)
const liveBoxRef = ref<HTMLElement>()
const livePinned = ref(true)
const busyAction = ref(false)
const translatingSegId = ref('')

const models = computed(() => meetingState.models)
const prefs = computed(() => meetingState.prefs)
const isInLiveStage = computed(
  () =>
    Boolean(meetingState.recordingMeetingId) ||
    meetingState.recordingPhase === 'starting' ||
    meetingState.recordingPhase === 'stopping'
)
const selectedRecord = computed(() =>
  meetingState.records.find((r) => r.id === selectedId.value)
)
const activeJob = computed(() =>
  selectedRecord.value ? meetingState.jobProgressMap[selectedRecord.value.id] : undefined
)
const isTranslatingSelected = computed(
  () => Boolean(selectedRecord.value && meetingState.translatingRecordId === selectedRecord.value.id)
)
const audioUrl = computed(() => getAudioPlaybackUrl(selectedRecord.value))

const filteredRecords = computed(() => {
  const q = listQuery.value.trim().toLowerCase()
  if (!q) return meetingState.records
  return meetingState.records.filter(
    (r) =>
      r.title.toLowerCase().includes(q) ||
      r.segments.some(
        (s) =>
          s.text.toLowerCase().includes(q) ||
          (s.translatedText?.toLowerCase().includes(q) ?? false)
      )
  )
})

const speakerList = computed(() => {
  const rec = selectedRecord.value
  if (!rec) return []
  const counts = new Map<string, number>()
  for (const seg of rec.segments) {
    counts.set(seg.speakerId, (counts.get(seg.speakerId) ?? 0) + 1)
  }
  return Object.values(rec.speakers)
    .map((spk) => ({
      ...spk,
      count: counts.get(spk.id) ?? 0
    }))
    .sort((a, b) => (Number(a.id) || 0) - (Number(b.id) || 0))
})

const filteredSegments = computed(() => {
  const rec = selectedRecord.value
  if (!rec) return []
  const q = detailQuery.value.trim().toLowerCase()
  return rec.segments.filter((s) => {
    if (speakerFilter.value && s.speakerId !== speakerFilter.value) return false
    if (q) {
      const hitSrc = s.text.toLowerCase().includes(q)
      const hitDst = s.translatedText?.toLowerCase().includes(q) ?? false
      if (!hitSrc && !hitDst) return false
    }
    return true
  })
})

const activeSegmentId = computed(() => {
  const rec = selectedRecord.value
  if (!rec || audioTime.value <= 0) return ''
  const hit = rec.segments.find((s) => audioTime.value >= s.start && audioTime.value <= s.end + 0.25)
  return hit?.id ?? ''
})

const liveCharCount = computed(() =>
  meetingState.liveCaptions.reduce((sum, c) => sum + c.text.length, 0)
)

const modelSummaryText = computed(() => {
  if (!models.value) return '正在检查本地模型…'
  const shared = models.value.storageMode === 'shared' || Boolean(models.value.hasSharedStorageAccess)
  if (models.value.readyForDiarization) {
    return shared ? '离线转写 + 声纹已就绪 · 共享目录' : '离线转写 + 多人声纹已就绪'
  }
  if (models.value.readyForAsr) {
    return shared ? '离线转写已就绪 · 共享目录' : '离线转写已就绪 · 可按需下载声纹'
  }
  if (isMeetingNative && !shared) {
    return '未检测到模型 · 已下载可授权复用，或立即下载 (~230 MB)'
  }
  return '首次使用需下载离线识别模型（约 230 MB）'
})

const effectiveAudioDuration = computed(() => {
  const d = audioDuration.value || selectedRecord.value?.durationSec || 0
  return d > 0 ? d : 0
})

watch(
  () => models.value?.readyForDiarization,
  (ready) => {
    if (ready && !prefs.value.enableDiarization) {
      updateMeetingPrefs({ enableDiarization: true })
    } else if (!ready && prefs.value.enableDiarization) {
      updateMeetingPrefs({ enableDiarization: false })
    }
  }
)

watch(
  () =>
    meetingState.liveCaptions
      .map((c) => `${c.id}:${c.text}:${c.translatedText ?? ''}:${c.isFinal ? 1 : 0}`)
      .join('|'),
  () => {
    if (!livePinned.value) return
    void nextTick(() => {
      const el = liveBoxRef.value
      if (el) el.scrollTop = el.scrollHeight
    })
  }
)

watch(activeSegmentId, (segId) => {
  if (!segId || !isPlaying.value || !prefs.value.followPlayback) return
  void nextTick(() => {
    const el = document.getElementById(`seg-card-${segId}`)
    el?.scrollIntoView({ behavior: 'smooth', block: 'center' })
  })
})

watch(
  () => selectedRecord.value?.id,
  () => {
    isPlaying.value = false
    audioTime.value = 0
    audioDuration.value = selectedRecord.value?.durationSec ?? 0
    playbackRate.value = 1
    editingTitle.value = false
    editingSegmentId.value = ''
    showReprocessBar.value = false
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
  if (isInLiveStage.value) {
    emit('toast', '正在实时识别中，请点击底部「停止并保存」或「取消」')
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
    const liveHint = record.segments.length
      ? `（已暂存 ${record.segments.length} 句实时字幕）`
      : ''
    return `${meetingState.jobProgressMap[record.id]?.message || '正在离线识别处理中…'}${liveHint}`
  }
  if (record.status === 'error') return record.error || '处理失败'
  if (!record.segments.length) return '未检测到有效语音内容'
  return record.segments.slice(0, 2).map((s) => s.text).join(' ')
}

function hasTranslations(record: MeetingRecord): boolean {
  return record.segments.some((s) => Boolean(s.translatedText?.trim()))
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

function onRecognitionLangChange(val: string) {
  updateMeetingPrefs({ recognitionLang: val as MeetingRecognitionLang })
}

function onTranslateTargetChange(val: string, live = false) {
  const next = val as MeetingTranslateTarget
  updateMeetingPrefs({ translateTarget: next })
  if (live) {
    retranslateLiveCaptions()
    if (next === 'off') {
      emit('toast', '已关闭实时翻译')
    } else {
      const label = TRANSLATE_TARGET_OPTIONS.find((o) => o.value === next)?.label ?? next
      emit('toast', `已切换为${label}`)
    }
  }
}

function toggleDiarization() {
  if (!prefs.value.enableDiarization && !models.value?.readyForDiarization) {
    emit('toast', '请先下载多人声纹模型')
    modelSheetOpen.value = true
    return
  }
  updateMeetingPrefs({ enableDiarization: !prefs.value.enableDiarization })
}

function onNumSpeakersChange(val: number) {
  updateMeetingPrefs({ numSpeakers: val })
}

function toggleLargeFont() {
  updateMeetingPrefs({ largeCaptionFont: !prefs.value.largeCaptionFont })
}

function toggleShowBilingual() {
  updateMeetingPrefs({ showBilingual: !prefs.value.showBilingual })
}

function toggleFollowPlayback() {
  updateMeetingPrefs({ followPlayback: !prefs.value.followPlayback })
  emit('toast', prefs.value.followPlayback ? '已开启跟随播放滚动' : '已关闭跟随播放滚动')
}

function onLiveScroll() {
  const el = liveBoxRef.value
  if (!el) return
  livePinned.value = el.scrollHeight - el.clientHeight - el.scrollTop < 72
}

function scrollLiveToBottom() {
  livePinned.value = true
  void nextTick(() => {
    const el = liveBoxRef.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

async function copyLiveCaptions() {
  if (meetingState.liveCaptions.length === 0) {
    emit('toast', '暂无可复制的实时字幕')
    return
  }
  const text = meetingState.liveCaptions
    .map((c) => {
      const head = `[${formatMeetingTime(c.start)}] ${c.text}`
      return c.translatedText ? `${head}\n${c.translatedText}` : head
    })
    .join('\n\n')
  try {
    await navigator.clipboard.writeText(text)
    emit('toast', '已复制当前实时字幕')
  } catch {
    emit('toast', '复制失败')
  }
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
  livePinned.value = true
  try {
    await startRecording()
    emit('toast', '开始实时转写，说话即可出字')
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
      enableDiarization: prefs.value.enableDiarization && Boolean(models.value?.readyForDiarization),
      numSpeakers: prefs.value.numSpeakers
    })
    if (rec) {
      selectedId.value = rec.id
      emit(
        'toast',
        rec.status === 'processing'
          ? '已保存录音，正在后台声纹分离与精转写…'
          : '录音已保存'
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
      enableDiarization: prefs.value.enableDiarization && Boolean(models.value?.readyForDiarization),
      numSpeakers: prefs.value.numSpeakers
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
  if (prefs.value.enableDiarization && !models.value?.readyForDiarization) {
    emit('toast', '请先下载多人声纹模型')
    modelSheetOpen.value = true
    return
  }
  try {
    await reprocessMeeting(rec.id, {
      enableDiarization: prefs.value.enableDiarization,
      numSpeakers: prefs.value.numSpeakers,
      language: prefs.value.recognitionLang
    })
    showReprocessBar.value = false
    emit('toast', '已开始重新识别')
  } catch (e) {
    emit('toast', e instanceof Error ? e.message : '重新识别失败')
  }
}

async function handleTranslateAll() {
  const rec = selectedRecord.value
  if (!rec) return
  const target = prefs.value.translateTarget
  if (target === 'off') {
    emit('toast', '请先选择目标翻译语言')
    return
  }
  if (isTranslatingSelected.value) return
  updateMeetingPrefs({ showBilingual: true })
  const res = await translateRecordSegments(rec.id, target, true)
  if (res.translatedCount > 0) {
    emit('toast', `已完成 ${res.translatedCount} 句翻译`)
  } else if (res.failedCount > 0) {
    emit('toast', '翻译失败，请检查网络连接')
  } else {
    emit('toast', '当前内容无需翻译（源语种与目标语种一致）')
  }
}

async function handleTranslateOne(seg: MeetingSegment) {
  const rec = selectedRecord.value
  if (!rec) return
  const target = prefs.value.translateTarget
  if (target === 'off') {
    emit('toast', '请先选择目标翻译语言')
    return
  }
  translatingSegId.value = seg.id
  try {
    const ok = await translateSingleSegment(rec.id, seg.id, target)
    if (ok) {
      updateMeetingPrefs({ showBilingual: true })
      emit('toast', '已更新本句译文')
    } else {
      emit('toast', '源语种与目标语种相同，无需翻译')
    }
  } catch {
    emit('toast', '翻译失败，请检查网络连接')
  } finally {
    translatingSegId.value = ''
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
  segmentSpeakerDraft.value = seg.speakerId
}

function saveSegment(seg: MeetingSegment) {
  if (!selectedRecord.value) return
  updateMeetingSegment(selectedRecord.value.id, seg.id, {
    text: segmentDraft.value,
    speakerId: segmentSpeakerDraft.value || seg.speakerId
  })
  editingSegmentId.value = ''
}

function togglePlay() {
  const el = audioEl.value
  if (!el) return
  if (el.paused) {
    void el.play().catch(() => {
      emit('toast', '音频播放失败')
    })
  } else {
    el.pause()
  }
}

function onSeekInput(event: Event) {
  const el = audioEl.value
  const val = Number((event.target as HTMLInputElement).value)
  if (el && Number.isFinite(val)) {
    el.currentTime = val
  }
  audioTime.value = val
}

function cycleSpeed() {
  const speeds = [1, 1.25, 1.5, 2]
  const next = speeds[(speeds.indexOf(playbackRate.value) + 1) % speeds.length]
  playbackRate.value = next
  if (audioEl.value) {
    audioEl.value.playbackRate = next
  }
}

function seekToSegment(seg: MeetingSegment) {
  const el = audioEl.value
  if (!el) return
  el.currentTime = Math.max(0, seg.start)
  audioTime.value = el.currentTime
  void el.play().catch(() => {})
}

function splitHighlight(text: string, query: string): Array<{ text: string; hit: boolean }> {
  const q = query.trim()
  if (!q || !text) return [{ text, hit: false }]
  const lower = text.toLowerCase()
  const qLower = q.toLowerCase()
  const parts: Array<{ text: string; hit: boolean }> = []
  let cursor = 0
  while (cursor < text.length) {
    const idx = lower.indexOf(qLower, cursor)
    if (idx === -1) {
      parts.push({ text: text.slice(cursor), hit: false })
      break
    }
    if (idx > cursor) {
      parts.push({ text: text.slice(cursor, idx), hit: false })
    }
    parts.push({ text: text.slice(idx, idx + q.length), hit: true })
    cursor = idx + q.length
  }
  return parts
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
})

onBeforeUnmount(() => {
  if (!isMeetingNative) {
    void disposeMeetingAsr()
  }
})
</script>

<template>
  <section class="meeting-page" :class="{ 'is-live': isInLiveStage }">
    <!-- 1. Immersive Live Subtitle Stage -->
    <template v-if="isInLiveStage">
      <div class="live-stage">
        <header class="live-stage-head">
          <div class="live-stage-status">
            <div v-if="meetingState.recordingPhase === 'starting'" class="spinner mini"></div>
            <span
              v-else-if="meetingState.recordingPhase === 'recording'"
              class="record-pulse-dot"
            ></span>
            <div v-else class="spinner mini"></div>
            <div class="live-stage-status-copy">
              <strong>
                {{
                  meetingState.recordingPhase === 'starting'
                    ? '正在初始化语音引擎…'
                    : meetingState.recordingPhase === 'stopping'
                      ? '正在保存录音…'
                      : '实时转写中'
                }}
              </strong>
              <small>
                {{ meetingState.liveCaptions.length }} 句 · {{ liveCharCount }} 字
              </small>
            </div>
          </div>
          <div class="live-stage-timer">
            {{ formatMeetingTime(meetingState.recordingDuration) }}
          </div>
        </header>

        <div class="live-toolbar">
          <label class="live-tool-pill">
            <AppIcon name="languages" :size="14" />
            <select
              :value="prefs.translateTarget"
              aria-label="实时翻译目标语言"
              @change="onTranslateTargetChange(($event.target as HTMLSelectElement).value, true)"
            >
              <option
                v-for="opt in TRANSLATE_TARGET_OPTIONS"
                :key="opt.value"
                :value="opt.value"
              >
                {{ opt.label }}
              </option>
            </select>
          </label>
          <button
            type="button"
            class="live-tool-pill"
            :class="{ active: prefs.largeCaptionFont }"
            @click="toggleLargeFont"
          >
            <AppIcon name="type" :size="14" />
            <span>{{ prefs.largeCaptionFont ? '大字开' : '字号' }}</span>
          </button>
          <button type="button" class="live-tool-pill" @click="copyLiveCaptions">
            <AppIcon name="copy" :size="14" />
            <span>复制</span>
          </button>
        </div>

        <div class="waveform-panel" aria-hidden="true">
          <div class="waveform-bars">
            <span
              v-for="(bar, idx) in meetingState.waveformBars"
              :key="idx"
              class="waveform-bar"
              :class="{ active: bar > 0.14 }"
              :style="{ height: `${Math.round(Math.min(1, Math.max(0.12, bar)) * 100)}%` }"
            ></span>
          </div>
          <p v-if="meetingState.translationNotice" class="live-notice">
            {{ meetingState.translationNotice }}
          </p>
        </div>

        <div class="live-stream-wrap">
          <div
            ref="liveBoxRef"
            class="live-stream"
            :class="{ 'large-font': prefs.largeCaptionFont }"
            @scroll="onLiveScroll"
          >
            <div v-if="meetingState.liveCaptions.length === 0" class="live-empty">
              <div class="live-empty-icon">
                <AppIcon name="waveform" :size="28" />
              </div>
              <strong>
                {{
                  meetingState.recordingPhase === 'starting'
                    ? '正在加载本地离线模型…'
                    : '正在聆听，请直接说话'
                }}
              </strong>
              <p>
                {{
                  prefs.translateTarget === 'off'
                    ? '识别结果将实时显示在此处'
                    : '外语将自动附带实时译文，同语种保持纯净原文'
                }}
              </p>
            </div>

            <article
              v-for="cap in meetingState.liveCaptions"
              :key="cap.id"
              class="live-card"
              :class="{ interim: !cap.isFinal }"
            >
              <div class="live-card-meta">
                <span class="live-time">{{ formatMeetingTime(cap.start) }}</span>
                <span v-if="formatLangLabel(cap.lang)" class="lang-tag">
                  {{ formatLangLabel(cap.lang) }}
                </span>
                <span v-if="!cap.isFinal" class="live-draft-tag">识别中…</span>
              </div>
              <p class="live-src-text">{{ cap.text }}</p>
              <div
                v-if="prefs.translateTarget !== 'off' && (cap.translatedText || cap.translating || cap.translateError)"
                class="live-dst-box"
              >
                <p v-if="cap.translatedText" class="live-dst-text">{{ cap.translatedText }}</p>
                <p v-else-if="cap.translating" class="live-dst-loading">正在翻译…</p>
                <p v-else-if="cap.translateError" class="live-dst-err">暂未联网，稍后可补翻</p>
              </div>
            </article>
          </div>

          <button
            v-if="!livePinned && meetingState.liveCaptions.length > 0"
            type="button"
            class="live-pin-btn"
            @click="scrollLiveToBottom"
          >
            <AppIcon name="arrow-down" :size="14" />
            <span>最新字幕</span>
          </button>
        </div>

        <footer class="live-stage-foot">
          <div class="live-stage-actions">
            <button
              type="button"
              class="btn btn-soft"
              :disabled="busyAction || meetingState.recordingPhase === 'stopping'"
              @click="handleCancelRecording"
            >
              取消
            </button>
            <button
              type="button"
              class="btn btn-primary"
              :disabled="busyAction || meetingState.recordingPhase === 'starting'"
              @click="handleStopRecording"
            >
              <AppIcon name="stop" :size="16" />
              <span>停止并保存</span>
            </button>
          </div>
          <p class="live-foot-hint">
            {{
              prefs.enableDiarization && models?.readyForDiarization
                ? '结束后将保留当前字幕，并在后台自动区分多人声纹'
                : '结束后直接保存为逐字稿，可随时回放检索或补翻'
            }}
          </p>
        </footer>
      </div>
    </template>

    <!-- 2. Record Detail View -->
    <template v-else-if="selectedRecord">
      <div class="meeting-detail-bar">
        <button type="button" class="text-btn meeting-back-btn" @click="handleBack">
          <AppIcon name="arrow-left" :size="16" />
          <span>全部记录</span>
        </button>
        <div class="meeting-detail-actions">
          <button
            type="button"
            class="icon-btn mini-btn"
            :class="{ 'is-active': prefs.showBilingual }"
            aria-label="切换双语显示"
            @click="toggleShowBilingual"
          >
            <AppIcon name="languages" :size="17" />
          </button>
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
            :class="{ 'is-active': showReprocessBar }"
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
          <AppIcon name="edit" :size="14" />
        </button>
        <div class="meeting-meta-row">
          <span>{{ formatDateTime(selectedRecord.createdAt) }}</span>
          <span>·</span>
          <span>{{ formatMeetingTime(selectedRecord.durationSec) }}</span>
          <span>·</span>
          <span>{{ selectedRecord.source === 'mic' ? '手机录音' : '导入音频' }}</span>
          <span>·</span>
          <span>{{ selectedRecord.segments.length }} 段</span>
        </div>
      </div>

      <div v-if="showReprocessBar" class="meeting-card reprocess-card">
        <div class="reprocess-grid">
          <label class="ctrl-chip">
            <select
              :value="prefs.recognitionLang"
              @change="onRecognitionLangChange(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="opt in RECOGNITION_LANG_OPTIONS" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </label>
          <button type="button" class="check-toggle" @click="toggleDiarization">
            <span class="check-box" :class="{ checked: prefs.enableDiarization }">
              <AppIcon v-if="prefs.enableDiarization" name="check" :size="12" />
            </span>
            <span>多人声纹</span>
          </button>
          <select
            v-if="prefs.enableDiarization"
            :value="prefs.numSpeakers"
            class="speaker-count-select"
            @change="onNumSpeakersChange(Number(($event.target as HTMLSelectElement).value))"
          >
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
        <small v-if="selectedRecord.segments.length > 0" class="progress-hint">
          下方已暂存实时字幕，完成后将自动更新为精校版
        </small>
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

      <!-- Custom Audio Player -->
      <div v-if="audioUrl && selectedRecord.status !== 'processing'" class="meeting-card player-card">
        <audio
          ref="audioEl"
          preload="metadata"
          :src="audioUrl"
          @play="isPlaying = true"
          @pause="isPlaying = false"
          @ended="isPlaying = false"
          @loadedmetadata="audioDuration = ($event.target as HTMLAudioElement).duration || selectedRecord.durationSec"
          @timeupdate="audioTime = ($event.target as HTMLAudioElement).currentTime"
        ></audio>
        <button
          type="button"
          class="player-play-btn"
          :aria-label="isPlaying ? '暂停' : '播放'"
          @click="togglePlay"
        >
          <AppIcon :name="isPlaying ? 'pause' : 'play'" :size="16" />
        </button>
        <span class="player-time">{{ formatMeetingTime(audioTime) }}</span>
        <input
          type="range"
          class="player-slider"
          min="0"
          :max="Math.max(0.1, effectiveAudioDuration)"
          step="0.1"
          :value="audioTime"
          aria-label="播放进度"
          @input="onSeekInput"
        />
        <span class="player-time muted">{{ formatMeetingTime(effectiveAudioDuration) }}</span>
        <button type="button" class="player-rate-btn" @click="cycleSpeed">
          {{ playbackRate }}x
        </button>
        <button
          type="button"
          class="player-follow-btn"
          :class="{ active: prefs.followPlayback }"
          aria-label="跟随播放滚动"
          @click="toggleFollowPlayback"
        >
          <AppIcon name="locate" :size="15" />
        </button>
      </div>

      <!-- Speaker Chips -->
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
            <small class="speaker-count">{{ spk.count }}</small>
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

      <!-- Bilingual & Translate Toolbar -->
      <div v-if="selectedRecord.segments.length > 0" class="detail-bilingual-bar">
        <label class="ctrl-chip compact">
          <AppIcon name="languages" :size="14" />
          <select
            :value="prefs.translateTarget"
            aria-label="翻译目标语言"
            @change="onTranslateTargetChange(($event.target as HTMLSelectElement).value)"
          >
            <option v-for="opt in TRANSLATE_TARGET_OPTIONS" :key="opt.value" :value="opt.value">
              {{ opt.label }}
            </option>
          </select>
        </label>
        <button
          type="button"
          class="bilingual-toggle-btn"
          :class="{ active: prefs.showBilingual }"
          @click="toggleShowBilingual"
        >
          {{ prefs.showBilingual ? '双语显示' : '仅原文' }}
        </button>
        <button
          type="button"
          class="bilingual-run-btn"
          :disabled="isTranslatingSelected || prefs.translateTarget === 'off'"
          @click="handleTranslateAll"
        >
          <template v-if="isTranslatingSelected">
            翻译中 {{ meetingState.translatingProgress.done }}/{{ meetingState.translatingProgress.total }}
          </template>
          <template v-else>翻译全文</template>
        </button>
      </div>

      <!-- Search -->
      <div v-if="selectedRecord.segments.length > 0" class="meeting-search">
        <AppIcon name="search" :size="16" />
        <input v-model="detailQuery" type="search" placeholder="搜索原文或译文关键词…" />
        <span v-if="detailQuery" class="search-hit-count">{{ filteredSegments.length }}</span>
        <button
          v-if="detailQuery"
          type="button"
          class="search-clear-btn"
          aria-label="清除搜索"
          @click="detailQuery = ''"
        >
          <AppIcon name="close" :size="14" />
        </button>
      </div>

      <!-- Segments -->
      <div v-if="filteredSegments.length > 0" class="segment-list">
        <article
          v-for="seg in filteredSegments"
          :id="`seg-card-${seg.id}`"
          :key="seg.id"
          class="segment-item"
          :class="{ active: activeSegmentId === seg.id }"
        >
          <div class="segment-head">
            <span class="segment-speaker">
              <span
                class="speaker-dot"
                :style="{ background: selectedRecord.speakers[seg.speakerId]?.color || '#0a725c' }"
              ></span>
              {{ selectedRecord.speakers[seg.speakerId]?.name || defaultSpeakerName(seg.speakerId) }}
            </span>
            <span v-if="formatLangLabel(seg.lang)" class="lang-tag">
              {{ formatLangLabel(seg.lang) }}
            </span>
            <button type="button" class="segment-time" @click="seekToSegment(seg)">
              {{ formatMeetingTime(seg.start) }}
            </button>
          </div>

          <div v-if="editingSegmentId === seg.id" class="segment-editor">
            <div v-if="speakerList.length > 1" class="segment-editor-row">
              <label>说话人</label>
              <select v-model="segmentSpeakerDraft">
                <option v-for="spk in speakerList" :key="spk.id" :value="spk.id">
                  {{ spk.name }}
                </option>
              </select>
            </div>
            <textarea v-model="segmentDraft" rows="3"></textarea>
            <div class="segment-editor-actions">
              <button type="button" class="text-btn muted" @click="editingSegmentId = ''">取消</button>
              <button type="button" class="text-btn" @click="saveSegment(seg)">保存</button>
            </div>
          </div>

          <template v-else>
            <p class="segment-text" @click="beginEditSegment(seg)">
              <template v-for="(part, pIdx) in splitHighlight(seg.text, detailQuery)" :key="pIdx">
                <mark v-if="part.hit" class="seg-hl">{{ part.text }}</mark>
                <template v-else>{{ part.text }}</template>
              </template>
            </p>
            <div
              v-if="prefs.showBilingual && seg.translatedText"
              class="segment-trans-box"
            >
              <p class="segment-trans-text">
                <template
                  v-for="(part, tIdx) in splitHighlight(seg.translatedText, detailQuery)"
                  :key="tIdx"
                >
                  <mark v-if="part.hit" class="seg-hl">{{ part.text }}</mark>
                  <template v-else>{{ part.text }}</template>
                </template>
              </p>
              <button
                type="button"
                class="seg-retrans-btn"
                :disabled="translatingSegId === seg.id"
                aria-label="重新翻译本句"
                @click="handleTranslateOne(seg)"
              >
                <AppIcon name="refresh" :size="12" />
              </button>
            </div>
            <div
              v-else-if="prefs.showBilingual && prefs.translateTarget !== 'off'"
              class="segment-trans-trigger-row"
            >
              <button
                type="button"
                class="seg-inline-trans-btn"
                :disabled="translatingSegId === seg.id"
                @click="handleTranslateOne(seg)"
              >
                <AppIcon name="languages" :size="12" />
                <span>{{ translatingSegId === seg.id ? '翻译中…' : '翻译本句' }}</span>
              </button>
            </div>
          </template>
        </article>
      </div>
      <div v-else-if="selectedRecord.status === 'ready'" class="meeting-empty">
        <div class="empty-icon-ring">
          <AppIcon name="mic" :size="24" />
        </div>
        <p>{{ detailQuery || speakerFilter ? '没有匹配的发言片段' : '暂无识别出的文字内容' }}</p>
      </div>
    </template>

    <!-- 3. Home / Console + History View -->
    <template v-else>
      <div v-if="!isMeetingNative && !tipsStore.isDismissed('meeting.web-only-banner')" class="offline-banner">
        <span class="offline-banner-icon">
          <AppIcon name="mic" :size="18" />
        </span>
        <div class="offline-banner-copy">
          <strong>本地离线识别仅限 Android 客户端</strong>
          <small>当前为网页预览模式；安装 APK 后即可边说边出字并自动翻译</small>
        </div>
        <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="tipsStore.dismiss('meeting.web-only-banner')">
          <AppIcon name="close" :size="14" />
        </button>
      </div>

      <!-- Compact Model Bar (prominent only when missing ASR model) -->
      <button
        type="button"
        class="model-bar"
        :class="{ ready: models?.readyForAsr }"
        @click="modelSheetOpen = true"
      >
        <span class="model-bar-dot" :class="{ ready: models?.readyForAsr, full: models?.readyForDiarization }"></span>
        <span class="model-bar-text">{{ modelSummaryText }}</span>
        <span class="model-bar-action">{{ models?.readyForAsr ? '管理' : '去设置' }}</span>
      </button>

      <!-- Live Recognition Console Hero -->
      <div class="console-hero">
        <div class="console-head">
          <div class="console-title-wrap">
            <h1>实时语音转写</h1>
            <p>本地离线出字 · 自动双语字幕</p>
          </div>
          <span class="console-badge">
            <AppIcon name="waveform" :size="15" />
          </span>
        </div>

        <div class="console-chips">
          <label class="ctrl-chip">
            <select
              :value="prefs.recognitionLang"
              aria-label="识别语种"
              @change="onRecognitionLangChange(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="opt in RECOGNITION_LANG_OPTIONS" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </label>
          <label class="ctrl-chip">
            <AppIcon name="languages" :size="13" />
            <select
              :value="prefs.translateTarget"
              aria-label="实时翻译目标"
              @change="onTranslateTargetChange(($event.target as HTMLSelectElement).value)"
            >
              <option v-for="opt in TRANSLATE_TARGET_OPTIONS" :key="opt.value" :value="opt.value">
                {{ opt.label }}
              </option>
            </select>
          </label>
          <button
            type="button"
            class="ctrl-chip toggle"
            :class="{ active: prefs.enableDiarization }"
            @click="toggleDiarization"
          >
            <AppIcon name="users" :size="13" />
            <span>{{ prefs.enableDiarization ? '声纹开' : '声纹关' }}</span>
          </button>
          <select
            v-if="prefs.enableDiarization"
            :value="prefs.numSpeakers"
            class="ctrl-chip compact-select"
            aria-label="说话人数"
            @change="onNumSpeakersChange(Number(($event.target as HTMLSelectElement).value))"
          >
            <option :value="0">自动人数</option>
            <option :value="2">2 人</option>
            <option :value="3">3 人</option>
            <option :value="4">4 人</option>
            <option :value="5">5 人</option>
            <option :value="6">6 人</option>
          </select>
        </div>

        <div class="console-actions">
          <button
            type="button"
            class="btn btn-primary console-start-btn"
            :disabled="busyAction"
            @click="handleStartRecording"
          >
            <span class="console-start-icon">
              <AppIcon name="mic" :size="20" />
            </span>
            <span class="console-start-copy">
              <strong>开始实时转写</strong>
              <small>边说边出字</small>
            </span>
          </button>
          <button
            type="button"
            class="btn btn-soft console-import-btn"
            :disabled="busyAction"
            @click="handleImportAudio"
          >
            <AppIcon name="folder" :size="18" />
            <span>导入音频</span>
          </button>
        </div>
      </div>

      <!-- History Section -->
      <div class="meeting-list-head">
        <h2>历史记录</h2>
        <span class="hub-count">{{ meetingState.records.length }}</span>
      </div>

      <div v-if="meetingState.records.length > 0" class="meeting-search">
        <AppIcon name="search" :size="16" />
        <input v-model="listQuery" type="search" placeholder="搜索标题、原文或译文…" />
        <button
          v-if="listQuery"
          type="button"
          class="search-clear-btn"
          aria-label="清除搜索"
          @click="listQuery = ''"
        >
          <AppIcon name="close" :size="14" />
        </button>
      </div>

      <div v-if="filteredRecords.length > 0" class="record-list">
        <div
          v-for="record in filteredRecords"
          :key="record.id"
          class="record-item"
          :class="record.status"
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
            <template v-if="record.segments.length > 0">
              <span>·</span>
              <span>{{ record.segments.length }} 句</span>
            </template>
            <span v-if="hasTranslations(record)" class="record-mini-tag">双语</span>
            <template v-if="Object.keys(record.speakers).length > 1">
              <span>·</span>
              <span>{{ Object.keys(record.speakers).length }} 人</span>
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

      <div v-else class="meeting-empty home-empty">
        <div class="empty-icon-ring">
          <AppIcon name="waveform" :size="24" />
        </div>
        <strong>{{ listQuery ? '没有找到匹配的记录' : '准备好开始第一条实时转写' }}</strong>
        <p>{{ listQuery ? '尝试换一个关键词搜索' : '点击上方「开始实时转写」，所有语音识别都在手机本地完成' }}</p>
        <div v-if="!listQuery" class="empty-feature-tags">
          <span>实时字幕</span>
          <span>双语翻译</span>
          <span>声纹区分</span>
        </div>
      </div>
    </template>

    <MeetingModelSheet
      :open="modelSheetOpen"
      @close="modelSheetOpen = false"
      @toast="emit('toast', $event)"
    />
  </section>
</template>
