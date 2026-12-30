import { reactive } from 'vue'
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import {
  buildMeetingMarkdown,
  defaultSpeakerName,
  speakerColorForId,
  type MeetingJobProgressEvent,
  type MeetingLiveCaptionEvent,
  type MeetingModelId,
  type MeetingModelMirror,
  type MeetingModelProgressEvent,
  type MeetingModelsState,
  type MeetingProcessCompleteEvent,
  type MeetingProcessErrorEvent,
  type MeetingRecord,
  type MeetingRecordingMeterEvent,
  type MeetingSegment,
  type MeetingSpeaker
} from '@/types/meeting'

interface MeetingAsrPlugin {
  getModelsState(): Promise<MeetingModelsState>
  setModelMirror(options: { mirror: MeetingModelMirror }): Promise<MeetingModelsState>
  downloadModels(options?: { modelIds?: MeetingModelId[] }): Promise<MeetingModelsState>
  cancelModelDownload(): Promise<void>
  deleteModels(options?: { modelIds?: MeetingModelId[] }): Promise<MeetingModelsState>

  checkMicPermission(): Promise<{ granted: boolean }>
  requestMicPermission(): Promise<{ granted: boolean }>

  startRecording(options: { meetingId: string }): Promise<{ ok: boolean; meetingId: string }>
  stopRecording(options: {
    meetingId: string
    enableDiarization: boolean
    numSpeakers?: number
  }): Promise<
    | { status: 'processing'; durationSec: number; audioPath: string }
    | {
        status: 'ready'
        durationSec: number
        audioPath: string
        segments: MeetingSegment[]
        speakerIds: string[]
      }
  >
  cancelRecording(options: { meetingId: string }): Promise<void>

  pickAndImportAudio(options: {
    meetingId: string
    enableDiarization: boolean
    numSpeakers?: number
  }): Promise<{ canceled: boolean; fileName?: string }>

  reprocessMeeting(options: {
    meetingId: string
    enableDiarization: boolean
    numSpeakers?: number
  }): Promise<{ status: 'processing' }>

  deleteMeetingAudio(options: { meetingId: string }): Promise<{ deleted: boolean }>
  shareMarkdown(options: { fileName: string; content: string }): Promise<{ ok: boolean }>

  addListener(
    eventName: 'modelProgress',
    listenerFunc: (data: MeetingModelProgressEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'recordingMeter',
    listenerFunc: (data: MeetingRecordingMeterEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'liveCaption',
    listenerFunc: (data: MeetingLiveCaptionEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'jobProgress',
    listenerFunc: (data: MeetingJobProgressEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'processComplete',
    listenerFunc: (data: MeetingProcessCompleteEvent) => void
  ): Promise<PluginListenerHandle>
  addListener(
    eventName: 'processError',
    listenerFunc: (data: MeetingProcessErrorEvent) => void
  ): Promise<PluginListenerHandle>
}

const STORAGE_KEY = 'moyu_mobile_meetings_v1'
const MeetingAsr = registerPlugin<MeetingAsrPlugin>('MeetingAsr')

export const isMeetingNative = Capacitor.isNativePlatform()

function defaultWebModelsState(): MeetingModelsState {
  return {
    dir: 'Android 手机本地私有目录',
    mirror: 'hf-mirror',
    readyForAsr: false,
    readyForDiarization: false,
    downloading: false,
    items: [
      {
        id: 'sense-voice',
        name: 'SenseVoice 中文/多语识别 (int8)',
        description: '主力语音转文字模型，中英混杂会议准确率高，自带标点',
        requiredFor: 'asr',
        totalBytes: 239548841,
        downloaded: false,
        files: ['model.int8.onnx', 'tokens.txt']
      },
      {
        id: 'silero-vad',
        name: 'Silero VAD 语音活动检测',
        description: '实时静音切分与句子边界检测，支撑边录边出字',
        requiredFor: 'asr',
        totalBytes: 1807522,
        downloaded: false,
        files: ['silero_vad.onnx']
      },
      {
        id: 'pyannote-seg',
        name: 'Pyannote 3.0 说话人分段',
        description: '检测多人会议中说话人切换边界（多人区分必需）',
        requiredFor: 'diarization',
        totalBytes: 5992913,
        downloaded: false,
        files: ['model.onnx']
      },
      {
        id: 'speaker-embedding',
        name: '3D-Speaker CAM++ 中文声纹',
        description: '提取说话人声纹特征向量并聚类区分不同发言人',
        requiredFor: 'diarization',
        totalBytes: 28281165,
        downloaded: false,
        files: ['3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx']
      }
    ]
  }
}

export const meetingState = reactive({
  initialized: false,
  records: [] as MeetingRecord[],
  models: null as MeetingModelsState | null,
  modelProgress: null as MeetingModelProgressEvent | null,
  recordingMeetingId: '',
  recordingLevel: 0,
  recordingDuration: 0,
  liveCaptions: [] as MeetingLiveCaptionEvent[],
  jobProgressMap: {} as Record<string, MeetingJobProgressEvent>
})

let listeners: PluginListenerHandle[] = []
let initPromise: Promise<void> | null = null

function createId(prefix = 'm'): string {
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`
}

function defaultMeetingTitle(prefix = '语音记录'): string {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${prefix} ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function loadRecordsFromStorage(): MeetingRecord[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    let changed = false
    const cleaned: MeetingRecord[] = parsed.map((r: MeetingRecord) => {
      if (r.status === 'recording' || r.status === 'processing') {
        changed = true
        if (Array.isArray(r.segments) && r.segments.length > 0) {
          return { ...r, status: 'ready' as const, error: undefined }
        }
        return {
          ...r,
          status: 'error' as const,
          error: '上次任务未完成（应用已退出），如有本地音频可点击重新识别'
        }
      }
      return r
    })
    if (changed) {
      saveRecordsToStorage(cleaned)
    }
    return cleaned
  } catch {
    return []
  }
}

function saveRecordsToStorage(records: MeetingRecord[] = meetingState.records) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(records))
  } catch {
    // ignore storage quota errors
  }
}

function buildSpeakersMap(
  speakerIds: string[],
  existing?: Record<string, MeetingSpeaker>
): Record<string, MeetingSpeaker> {
  const map: Record<string, MeetingSpeaker> = {}
  for (const id of speakerIds) {
    map[id] = existing?.[id]
      ? { ...existing[id] }
      : {
          id,
          name: defaultSpeakerName(id),
          color: speakerColorForId(id)
        }
  }
  return map
}

function upsertRecord(record: MeetingRecord) {
  const idx = meetingState.records.findIndex((r) => r.id === record.id)
  if (idx >= 0) {
    meetingState.records[idx] = record
  } else {
    meetingState.records.unshift(record)
  }
  meetingState.records.sort((a, b) => b.createdAt - a.createdAt)
  saveRecordsToStorage()
}

function updateRecord(id: string, updater: (r: MeetingRecord) => MeetingRecord) {
  const idx = meetingState.records.findIndex((r) => r.id === id)
  if (idx < 0) return
  meetingState.records[idx] = updater(meetingState.records[idx])
  saveRecordsToStorage()
}

function applyProcessComplete(data: MeetingProcessCompleteEvent) {
  const record = meetingState.records.find((r) => r.id === data.meetingId)
  if (!record) return
  const speakerIds =
    data.speakerIds && data.speakerIds.length > 0
      ? data.speakerIds
      : Array.from(new Set(data.segments.map((s) => s.speakerId)))
  updateRecord(data.meetingId, (r) => ({
    ...r,
    durationSec: data.durationSec || r.durationSec,
    audioPath: data.audioPath || r.audioPath,
    segments: data.segments,
    speakers: buildSpeakersMap(speakerIds, r.speakers),
    status: 'ready',
    error: undefined,
    updatedAt: Date.now()
  }))
  delete meetingState.jobProgressMap[data.meetingId]
}

function applyLiveCaption(event: MeetingLiveCaptionEvent) {
  if (event.meetingId !== meetingState.recordingMeetingId) return
  const idx = meetingState.liveCaptions.findIndex((c) => c.id === event.id)
  if (idx >= 0) {
    meetingState.liveCaptions[idx] = event
  } else {
    meetingState.liveCaptions.push(event)
  }
  // Keep list in chronological order
  meetingState.liveCaptions.sort((a, b) => a.start - b.start)
}

export async function initMeetingAsr(): Promise<void> {
  if (meetingState.initialized) return
  if (initPromise) return initPromise

  initPromise = (async () => {
    meetingState.records = loadRecordsFromStorage()
    if (!isMeetingNative) {
      meetingState.models = defaultWebModelsState()
      meetingState.initialized = true
      return
    }

    const handles = await Promise.all([
      MeetingAsr.addListener('modelProgress', (data) => {
        meetingState.modelProgress = data
        if (data.status === 'done' || data.status === 'cancelled' || data.status === 'error') {
          void refreshModels()
        }
      }),
      MeetingAsr.addListener('recordingMeter', (data) => {
        if (data.meetingId === meetingState.recordingMeetingId) {
          meetingState.recordingLevel = data.level
          meetingState.recordingDuration = data.durationSec
        }
      }),
      MeetingAsr.addListener('liveCaption', (data) => {
        applyLiveCaption(data)
      }),
      MeetingAsr.addListener('jobProgress', (data) => {
        if (data.stage === 'done') {
          delete meetingState.jobProgressMap[data.meetingId]
        } else {
          meetingState.jobProgressMap[data.meetingId] = data
        }
      }),
      MeetingAsr.addListener('processComplete', (data) => {
        applyProcessComplete(data)
      }),
      MeetingAsr.addListener('processError', (data) => {
        delete meetingState.jobProgressMap[data.meetingId]
        updateRecord(data.meetingId, (r) => ({
          ...r,
          status: 'error',
          error: data.error,
          updatedAt: Date.now()
        }))
        if (meetingState.recordingMeetingId === data.meetingId) {
          meetingState.recordingMeetingId = ''
          meetingState.recordingLevel = 0
        }
      })
    ])
    listeners = handles
    await refreshModels()
    meetingState.initialized = true
  })()

  try {
    await initPromise
  } finally {
    initPromise = null
  }
}

export async function disposeMeetingAsr(): Promise<void> {
  const active = listeners
  listeners = []
  await Promise.all(active.map((h) => h.remove().catch(() => {})))
  meetingState.initialized = false
}

export async function refreshModels(): Promise<MeetingModelsState | null> {
  if (!isMeetingNative) {
    if (!meetingState.models) meetingState.models = defaultWebModelsState()
    return meetingState.models
  }
  const state = await MeetingAsr.getModelsState()
  meetingState.models = state
  return state
}

export async function setModelMirror(mirror: MeetingModelMirror): Promise<void> {
  if (!isMeetingNative) {
    if (meetingState.models) meetingState.models.mirror = mirror
    return
  }
  meetingState.models = await MeetingAsr.setModelMirror({ mirror })
}

export async function downloadModels(modelIds?: MeetingModelId[]): Promise<void> {
  if (!isMeetingNative) {
    throw new Error('请在 Android 客户端中下载离线模型')
  }
  meetingState.modelProgress = null
  if (meetingState.models) meetingState.models.downloading = true
  try {
    meetingState.models = await MeetingAsr.downloadModels(modelIds ? { modelIds } : undefined)
  } finally {
    if (meetingState.models) meetingState.models.downloading = false
  }
}

export async function cancelModelDownload(): Promise<void> {
  if (!isMeetingNative) return
  await MeetingAsr.cancelModelDownload()
}

export async function deleteModels(modelIds?: MeetingModelId[]): Promise<void> {
  if (!isMeetingNative) return
  meetingState.models = await MeetingAsr.deleteModels(modelIds ? { modelIds } : undefined)
}

export async function startRecording(): Promise<MeetingRecord> {
  if (!isMeetingNative) {
    throw new Error('离线录音识别仅在 Android 客户端中可用')
  }
  const perm = await MeetingAsr.checkMicPermission()
  if (!perm.granted) {
    const req = await MeetingAsr.requestMicPermission()
    if (!req.granted) {
      throw new Error('需要麦克风录音权限才能开始识别')
    }
  }
  if (!meetingState.models?.readyForAsr) {
    throw new Error('请先下载基础语音识别模型')
  }

  const id = createId('rec')
  const now = Date.now()
  const record: MeetingRecord = {
    id,
    title: defaultMeetingTitle('录音'),
    createdAt: now,
    updatedAt: now,
    durationSec: 0,
    source: 'mic',
    status: 'recording',
    speakers: {},
    segments: []
  }

  meetingState.liveCaptions = []
  meetingState.recordingLevel = 0
  meetingState.recordingDuration = 0
  meetingState.recordingMeetingId = id
  upsertRecord(record)

  try {
    await MeetingAsr.startRecording({ meetingId: id })
    return record
  } catch (e) {
    meetingState.recordingMeetingId = ''
    meetingState.records = meetingState.records.filter((r) => r.id !== id)
    saveRecordsToStorage()
    throw e
  }
}

export async function stopRecording(options: {
  enableDiarization: boolean
  numSpeakers?: number
}): Promise<MeetingRecord | null> {
  const id = meetingState.recordingMeetingId
  if (!id || !isMeetingNative) return null

  const res = await MeetingAsr.stopRecording({
    meetingId: id,
    enableDiarization: options.enableDiarization,
    numSpeakers: options.numSpeakers && options.numSpeakers > 0 ? options.numSpeakers : undefined
  })

  meetingState.recordingMeetingId = ''
  meetingState.recordingLevel = 0

  if (res.status === 'processing') {
    updateRecord(id, (r) => ({
      ...r,
      durationSec: res.durationSec,
      audioPath: res.audioPath,
      status: 'processing',
      error: undefined,
      updatedAt: Date.now()
    }))
    meetingState.jobProgressMap[id] = {
      meetingId: id,
      stage: 'loading',
      percent: 5,
      message: '正在准备音频处理...'
    }
  } else {
    const spkIds = res.speakerIds.length > 0 ? res.speakerIds : res.segments.length ? ['0'] : []
    updateRecord(id, (r) => ({
      ...r,
      durationSec: res.durationSec,
      audioPath: res.audioPath,
      segments: res.segments,
      speakers: buildSpeakersMap(spkIds, r.speakers),
      status: 'ready',
      error: undefined,
      updatedAt: Date.now()
    }))
  }
  meetingState.liveCaptions = []
  return meetingState.records.find((r) => r.id === id) ?? null
}

export async function cancelRecording(): Promise<void> {
  const id = meetingState.recordingMeetingId
  if (!id) return
  if (isMeetingNative) {
    await MeetingAsr.cancelRecording({ meetingId: id }).catch(() => {})
  }
  meetingState.recordingMeetingId = ''
  meetingState.recordingLevel = 0
  meetingState.recordingDuration = 0
  meetingState.liveCaptions = []
  meetingState.records = meetingState.records.filter((r) => r.id !== id)
  saveRecordsToStorage()
}

export async function pickAndImportAudio(options: {
  enableDiarization: boolean
  numSpeakers?: number
}): Promise<MeetingRecord | null> {
  if (!isMeetingNative) {
    throw new Error('音频导入离线识别仅在 Android 客户端中可用')
  }
  if (!meetingState.models?.readyForAsr) {
    throw new Error('请先下载基础语音识别模型')
  }
  if (options.enableDiarization && !meetingState.models?.readyForDiarization) {
    throw new Error('开启多人声纹区分前，请先下载声纹模型')
  }

  const id = createId('imp')
  const res = await MeetingAsr.pickAndImportAudio({
    meetingId: id,
    enableDiarization: options.enableDiarization,
    numSpeakers: options.numSpeakers && options.numSpeakers > 0 ? options.numSpeakers : undefined
  })
  if (res.canceled) return null

  const cleanName = (res.fileName || '导入音频').replace(/\.[^.]+$/, '').trim() || '导入音频'
  const now = Date.now()
  const record: MeetingRecord = {
    id,
    title: cleanName,
    createdAt: now,
    updatedAt: now,
    durationSec: 0,
    source: 'import',
    status: 'processing',
    speakers: {},
    segments: []
  }
  upsertRecord(record)
  meetingState.jobProgressMap[id] = {
    meetingId: id,
    stage: 'loading',
    percent: 2,
    message: '正在解码音频文件...'
  }
  return record
}

export async function reprocessMeeting(
  meetingId: string,
  options: { enableDiarization: boolean; numSpeakers?: number }
): Promise<void> {
  if (!isMeetingNative) {
    throw new Error('请在 Android 客户端中重新识别')
  }
  await MeetingAsr.reprocessMeeting({
    meetingId,
    enableDiarization: options.enableDiarization,
    numSpeakers: options.numSpeakers && options.numSpeakers > 0 ? options.numSpeakers : undefined
  })
  updateRecord(meetingId, (r) => ({
    ...r,
    status: 'processing',
    error: undefined,
    updatedAt: Date.now()
  }))
  meetingState.jobProgressMap[meetingId] = {
    meetingId,
    stage: 'loading',
    percent: 5,
    message: '正在准备重新识别...'
  }
}

export function updateMeetingTitle(meetingId: string, title: string) {
  const trimmed = title.trim()
  if (!trimmed) return
  updateRecord(meetingId, (r) => ({ ...r, title: trimmed, updatedAt: Date.now() }))
}

export function renameMeetingSpeaker(meetingId: string, speakerId: string, name: string) {
  const trimmed = name.trim()
  if (!trimmed) return
  updateRecord(meetingId, (r) => {
    const existing = r.speakers[speakerId] ?? {
      id: speakerId,
      name: defaultSpeakerName(speakerId),
      color: speakerColorForId(speakerId)
    }
    return {
      ...r,
      speakers: {
        ...r.speakers,
        [speakerId]: { ...existing, name: trimmed }
      },
      updatedAt: Date.now()
    }
  })
}

export function updateMeetingSegment(
  meetingId: string,
  segmentId: string,
  patch: { text?: string; speakerId?: string }
) {
  updateRecord(meetingId, (r) => {
    const nextSpeakers = { ...r.speakers }
    if (patch.speakerId && !nextSpeakers[patch.speakerId]) {
      nextSpeakers[patch.speakerId] = {
        id: patch.speakerId,
        name: defaultSpeakerName(patch.speakerId),
        color: speakerColorForId(patch.speakerId)
      }
    }
    const nextSegments = r.segments.map((seg) => {
      if (seg.id !== segmentId) return seg
      return {
        ...seg,
        ...(patch.text !== undefined ? { text: patch.text.trim() } : {}),
        ...(patch.speakerId !== undefined ? { speakerId: patch.speakerId } : {})
      }
    })
    return {
      ...r,
      speakers: nextSpeakers,
      segments: nextSegments,
      updatedAt: Date.now()
    }
  })
}

export async function deleteMeetingRecord(meetingId: string): Promise<void> {
  if (isMeetingNative) {
    await MeetingAsr.deleteMeetingAudio({ meetingId }).catch(() => {})
  }
  meetingState.records = meetingState.records.filter((r) => r.id !== meetingId)
  delete meetingState.jobProgressMap[meetingId]
  saveRecordsToStorage()
}

export async function shareMeetingMarkdown(record: MeetingRecord): Promise<'shared' | 'downloaded'> {
  const markdown = buildMeetingMarkdown(record)
  const fileName = `${record.title}.md`
  if (isMeetingNative) {
    await MeetingAsr.shareMarkdown({ fileName, content: markdown })
    return 'shared'
  }
  const blob = new Blob([markdown], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return 'downloaded'
}

export function getAudioPlaybackUrl(record: MeetingRecord | undefined): string {
  if (!record?.audioPath || !isMeetingNative) return ''
  return Capacitor.convertFileSrc(record.audioPath)
}
