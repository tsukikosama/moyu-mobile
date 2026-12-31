import { reactive } from 'vue'
import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core'
import { App } from '@capacitor/app'
import {
  buildMeetingMarkdown,
  defaultSpeakerName,
  detectTextLang,
  speakerColorForId,
  type MeetingFolderImportResult,
  type MeetingJobProgressEvent,
  type MeetingLiveCaptionEvent,
  type MeetingModelId,
  type MeetingModelMirror,
  type MeetingModelProgressEvent,
  type MeetingModelsState,
  type MeetingProcessCompleteEvent,
  type MeetingProcessErrorEvent,
  type MeetingRecognitionLang,
  type MeetingRecord,
  type MeetingRecordingMeterEvent,
  type MeetingSegment,
  type MeetingSpeaker,
  type MeetingStoragePermissionResult,
  type MeetingTranslateLang,
  type MeetingTranslateTarget
} from '@/types/meeting'

interface MeetingAsrPlugin {
  getModelsState(): Promise<MeetingModelsState>
  setModelMirror(options: { mirror: MeetingModelMirror }): Promise<MeetingModelsState>
  downloadModels(options?: { modelIds?: MeetingModelId[] }): Promise<MeetingModelsState>
  cancelModelDownload(): Promise<void>
  deleteModels(options?: { modelIds?: MeetingModelId[] }): Promise<MeetingModelsState>
  requestSharedStoragePermission(): Promise<MeetingStoragePermissionResult>
  migrateModelsToShared(): Promise<{
    migratedCount: number
    cleanedCount: number
    state: MeetingModelsState
  }>
  importModelsFromFolder(): Promise<MeetingFolderImportResult>

  checkMicPermission(): Promise<{ granted: boolean }>
  requestMicPermission(): Promise<{ granted: boolean }>

  startRecording(options: {
    meetingId: string
    language?: MeetingRecognitionLang
  }): Promise<{ ok: boolean; meetingId: string }>
  stopRecording(options: {
    meetingId: string
    enableDiarization: boolean
    numSpeakers?: number
    language?: MeetingRecognitionLang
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
    language?: MeetingRecognitionLang
  }): Promise<{ canceled: boolean; fileName?: string }>

  reprocessMeeting(options: {
    meetingId: string
    enableDiarization: boolean
    numSpeakers?: number
    language?: MeetingRecognitionLang
  }): Promise<{ status: 'processing' }>

  translateText(options: {
    text: string
    sourceLang?: string
    targetLang: MeetingTranslateLang
  }): Promise<{ translatedText: string; provider: string }>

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

export interface MeetingPreferences {
  recognitionLang: MeetingRecognitionLang
  translateTarget: MeetingTranslateTarget
  largeCaptionFont: boolean
  followPlayback: boolean
  showBilingual: boolean
  enableDiarization: boolean
  numSpeakers: number
}

const STORAGE_KEY = 'moyu_mobile_meetings_v1'
const STORAGE_PREFS_KEY = 'moyu_mobile_meeting_prefs_v1'
const WAVEFORM_BAR_COUNT = 28
const VOICE_WAVEFORM_BAR_COUNT = 12
const MeetingAsr = registerPlugin<MeetingAsrPlugin>('MeetingAsr')

export type VoiceInputPhase = 'idle' | 'starting' | 'listening' | 'stopping'

export type VoiceDictationStartResult =
  | { ok: true }
  | {
      ok: false
      reason: 'need-model' | 'busy' | 'unsupported' | 'permission' | 'error'
      message?: string
    }

interface VoiceDictationCallbacks {
  onText: (merged: string) => void
  onError?: (message: string) => void
  onAutoEnd?: () => void
}

interface SpeechRecognitionAlternativeLike {
  transcript: string
}

interface SpeechRecognitionResultLike {
  isFinal: boolean
  0: SpeechRecognitionAlternativeLike
}

interface SpeechRecognitionEventLike {
  resultIndex: number
  results: ArrayLike<SpeechRecognitionResultLike>
}

interface SpeechRecognitionErrorEventLike {
  error: string
}

interface SpeechRecognitionLike {
  continuous: boolean
  interimResults: boolean
  lang: string
  onresult: ((event: SpeechRecognitionEventLike) => void) | null
  onerror: ((event: SpeechRecognitionErrorEventLike) => void) | null
  onend: (() => void) | null
  start(): void
  stop(): void
  abort(): void
}

type SpeechRecognitionCtor = new () => SpeechRecognitionLike

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === 'undefined') return null
  const win = window as Window & {
    SpeechRecognition?: SpeechRecognitionCtor
    webkitSpeechRecognition?: SpeechRecognitionCtor
  }
  return win.SpeechRecognition ?? win.webkitSpeechRecognition ?? null
}

export function isWebSpeechSupported(): boolean {
  return getSpeechRecognitionCtor() !== null
}

function createEmptyVoiceWaveform(): number[] {
  return Array.from({ length: VOICE_WAVEFORM_BAR_COUNT }, () => 0.14)
}

function needSpaceBetween(prev: string, next: string): boolean {
  if (!prev || !next) return false
  return /[A-Za-z0-9]$/.test(prev) && /^[A-Za-z0-9]/.test(next)
}

function joinVoiceSegments(parts: string[]): string {
  let result = ''
  for (const raw of parts) {
    const part = raw.trim()
    if (!part) continue
    if (!result) {
      result = part
    } else if (needSpaceBetween(result, part)) {
      result += ' ' + part
    } else {
      result += part
    }
  }
  return result
}

function mergeVoiceText(base: string, spoken: string, maxLength = 8000): string {
  const cleaned = spoken.trim()
  if (!cleaned) return base
  if (!base) return cleaned.slice(0, maxLength)
  const sep = needSpaceBetween(base, cleaned) ? ' ' : ''
  return `${base}${sep}${cleaned}`.slice(0, maxLength)
}

function mapRecognitionLangToBcp47(lang: MeetingRecognitionLang): string {
  switch (lang) {
    case 'en':
      return 'en-US'
    case 'ja':
      return 'ja-JP'
    case 'ko':
      return 'ko-KR'
    case 'yue':
      return 'zh-HK'
    case 'zh':
    case 'auto':
    default:
      return 'zh-CN'
  }
}

export const voiceInputState = reactive({
  phase: 'idle' as VoiceInputPhase,
  sessionId: '',
  durationSec: 0,
  level: 0,
  waveformBars: createEmptyVoiceWaveform(),
  mode: 'native' as 'native' | 'web'
})

let voiceBaseText = ''
let voiceSegments: Array<{ id: string; start: number; text: string }> = []
let voiceCallbacks: VoiceDictationCallbacks | null = null
let voicePendingFinish: {
  sessionId: string
  timer: number
  resolve: (spoken: string) => void
  reject: (err: Error) => void
} | null = null
let webRecognition: SpeechRecognitionLike | null = null
let webVoiceTimer: number | null = null
let webVoiceStartedAt = 0
let webVoiceFinalText = ''
let webVoiceLatestText = ''
let webVoiceManualStop = false

function clearWebVoiceTimer() {
  if (webVoiceTimer !== null) {
    window.clearInterval(webVoiceTimer)
    webVoiceTimer = null
  }
}

function resetVoiceState() {
  clearWebVoiceTimer()
  voiceInputState.phase = 'idle'
  voiceInputState.sessionId = ''
  voiceInputState.durationSec = 0
  voiceInputState.level = 0
  voiceInputState.waveformBars = createEmptyVoiceWaveform()
  voiceBaseText = ''
  voiceSegments = []
  voiceCallbacks = null
  webRecognition = null
  webVoiceFinalText = ''
  webVoiceLatestText = ''
  webVoiceManualStop = false
}

export const isMeetingNative = Capacitor.isNativePlatform()

function defaultPreferences(): MeetingPreferences {
  return {
    recognitionLang: 'auto',
    translateTarget: 'zh',
    largeCaptionFont: false,
    followPlayback: true,
    showBilingual: true,
    enableDiarization: false,
    numSpeakers: 0
  }
}

function loadPreferences(): MeetingPreferences {
  const base = defaultPreferences()
  try {
    const raw = localStorage.getItem(STORAGE_PREFS_KEY)
    if (!raw) return base
    const parsed = JSON.parse(raw) as Partial<MeetingPreferences>
    return {
      ...base,
      ...(typeof parsed.recognitionLang === 'string'
        ? { recognitionLang: parsed.recognitionLang }
        : {}),
      ...(typeof parsed.translateTarget === 'string'
        ? { translateTarget: parsed.translateTarget }
        : {}),
      ...(typeof parsed.largeCaptionFont === 'boolean'
        ? { largeCaptionFont: parsed.largeCaptionFont }
        : {}),
      ...(typeof parsed.followPlayback === 'boolean'
        ? { followPlayback: parsed.followPlayback }
        : {}),
      ...(typeof parsed.showBilingual === 'boolean'
        ? { showBilingual: parsed.showBilingual }
        : {}),
      ...(typeof parsed.enableDiarization === 'boolean'
        ? { enableDiarization: parsed.enableDiarization }
        : {}),
      ...(typeof parsed.numSpeakers === 'number' ? { numSpeakers: parsed.numSpeakers } : {})
    }
  } catch {
    return base
  }
}

function savePreferences(prefs: MeetingPreferences) {
  try {
    localStorage.setItem(STORAGE_PREFS_KEY, JSON.stringify(prefs))
  } catch {
    // ignore storage errors
  }
}

function createEmptyWaveform(): number[] {
  return Array.from({ length: WAVEFORM_BAR_COUNT }, () => 0.06)
}

function defaultWebModelsState(): MeetingModelsState {
  return {
    dir: 'Android 手机本地私有目录',
    sharedDir: 'Documents/MoyuAgent/meeting-models',
    storageMode: 'private',
    hasSharedStorageAccess: false,
    hasPrivateModels: false,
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
  recordingPhase: 'idle' as 'idle' | 'starting' | 'recording' | 'stopping',
  recordingLevel: 0,
  recordingDuration: 0,
  waveformBars: createEmptyWaveform(),
  liveCaptions: [] as MeetingLiveCaptionEvent[],
  translationNotice: '',
  translatingRecordId: '',
  translatingProgress: { done: 0, total: 0 },
  jobProgressMap: {} as Record<string, MeetingJobProgressEvent>,
  prefs: loadPreferences()
})

let listeners: PluginListenerHandle[] = []
let initPromise: Promise<void> | null = null
const translationCache = new Map<string, string>()
const captionTranslateTimers = new Map<string, number>()

function clearCaptionTimers() {
  for (const timer of captionTranslateTimers.values()) {
    window.clearTimeout(timer)
  }
  captionTranslateTimers.clear()
}

function normalizeSourceLang(raw?: string): string {
  const s = (raw || '').trim().toLowerCase()
  if (s === 'zh' || s === 'en' || s === 'ja' || s === 'ko' || s === 'yue') return s
  return ''
}

function isSameLanguage(sourceLang: string, targetLang: MeetingTranslateLang): boolean {
  if (!sourceLang) return false
  if (sourceLang === targetLang) return true
  if (targetLang === 'zh' && sourceLang === 'yue') return true
  return false
}

async function webTranslateFallback(
  text: string,
  sourceLang: string,
  targetLang: MeetingTranslateLang
): Promise<string> {
  const sl = sourceLang === 'zh' || sourceLang === 'yue' ? 'zh-CN' : sourceLang || 'en'
  const tl = targetLang === 'zh' ? 'zh-CN' : targetLang
  if (sl === tl) return ''
  const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(text)}&langpair=${encodeURIComponent(`${sl}|${tl}`)}`
  const res = await fetch(url)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const data = (await res.json()) as { responseData?: { translatedText?: string } }
  const out = data.responseData?.translatedText?.trim() ?? ''
  if (!out || /MYMEMORY WARNING/i.test(out)) {
    throw new Error('翻译服务暂不可用')
  }
  return out
}

export async function translateTextSmart(
  text: string,
  sourceLang: string | undefined,
  targetLang: MeetingTranslateTarget
): Promise<string> {
  const cleaned = text.trim()
  if (!cleaned || targetLang === 'off') return ''

  const effectiveSource = normalizeSourceLang(sourceLang) || detectTextLang(cleaned)
  if (isSameLanguage(effectiveSource, targetLang)) return ''

  const cacheKey = `${targetLang}:${cleaned}`
  const cached = translationCache.get(cacheKey)
  if (cached !== undefined) return cached

  let translated = ''
  if (isMeetingNative) {
    const res = await MeetingAsr.translateText({
      text: cleaned,
      sourceLang: effectiveSource || 'auto',
      targetLang
    })
    translated = res.translatedText?.trim() ?? ''
  } else {
    translated = await webTranslateFallback(cleaned, effectiveSource, targetLang)
  }

  if (translated) {
    translationCache.set(cacheKey, translated)
    if (translationCache.size > 400) {
      const firstKey = translationCache.keys().next().value
      if (firstKey) translationCache.delete(firstKey)
    }
    meetingState.translationNotice = ''
  }
  return translated
}

export function updateMeetingPrefs(patch: Partial<MeetingPreferences>) {
  Object.assign(meetingState.prefs, patch)
  savePreferences(meetingState.prefs)
}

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

  const target =
    record.translateTarget && record.translateTarget !== 'off'
      ? record.translateTarget
      : meetingState.prefs.translateTarget

  const oldByText = new Map<string, { translatedText?: string; translatedLang?: MeetingTranslateLang }>()
  for (const seg of record.segments) {
    if (seg.translatedText) {
      oldByText.set(seg.text.trim(), {
        translatedText: seg.translatedText,
        translatedLang: seg.translatedLang
      })
    }
  }

  const mergedSegments: MeetingSegment[] = data.segments.map((seg) => {
    const key = seg.text.trim()
    const cached = target !== 'off' ? translationCache.get(`${target}:${key}`) : undefined
    const matched = oldByText.get(key)
    const translatedText = cached ?? (matched?.translatedLang === target ? matched?.translatedText : undefined)
    return {
      ...seg,
      ...(translatedText && target !== 'off'
        ? { translatedText, translatedLang: target }
        : {})
    }
  })

  const speakerIds =
    data.speakerIds && data.speakerIds.length > 0
      ? data.speakerIds
      : Array.from(new Set(mergedSegments.map((s) => s.speakerId)))

  updateRecord(data.meetingId, (r) => ({
    ...r,
    durationSec: data.durationSec || r.durationSec,
    audioPath: data.audioPath || r.audioPath,
    segments: mergedSegments,
    speakers: buildSpeakersMap(speakerIds, r.speakers),
    status: 'ready',
    error: undefined,
    updatedAt: Date.now()
  }))
  delete meetingState.jobProgressMap[data.meetingId]

  if (target !== 'off' && mergedSegments.some((s) => !s.translatedText)) {
    void translateRecordSegments(data.meetingId, target, false)
  }
}

async function runLiveCaptionTranslation(meetingId: string, captionId: string, textSnapshot: string, langSnapshot?: string) {
  const target = meetingState.prefs.translateTarget
  if (target === 'off' || !textSnapshot.trim()) return

  const effectiveSource = normalizeSourceLang(langSnapshot) || detectTextLang(textSnapshot)
  if (isSameLanguage(effectiveSource, target)) {
    const cur = meetingState.liveCaptions.find((c) => c.id === captionId)
    if (cur && cur.text === textSnapshot) {
      cur.translating = false
      cur.translateError = false
    }
    return
  }

  const targetItem = meetingState.liveCaptions.find((c) => c.id === captionId)
  if (targetItem) {
    targetItem.translating = true
    targetItem.translateError = false
  }

  try {
    const translated = await translateTextSmart(textSnapshot, effectiveSource, target)
    if (meetingState.recordingMeetingId !== meetingId) return
    const latest = meetingState.liveCaptions.find((c) => c.id === captionId)
    if (!latest) return
    latest.translating = false
    latest.translateError = false
    if (translated && latest.text === textSnapshot) {
      latest.translatedText = translated
    } else if (translated && !latest.translatedText) {
      latest.translatedText = translated
    }
  } catch {
    if (meetingState.recordingMeetingId !== meetingId) return
    const latest = meetingState.liveCaptions.find((c) => c.id === captionId)
    if (latest) {
      latest.translating = false
      latest.translateError = true
    }
    meetingState.translationNotice = '当前网络暂不可用，实时字幕正常转写，联网后可补翻'
  }
}

function scheduleLiveCaptionTranslation(caption: MeetingLiveCaptionEvent) {
  const target = meetingState.prefs.translateTarget
  if (target === 'off' || !caption.text.trim()) return

  const prevTimer = captionTranslateTimers.get(caption.id)
  if (prevTimer !== undefined) {
    window.clearTimeout(prevTimer)
    captionTranslateTimers.delete(caption.id)
  }

  if (caption.isFinal) {
    void runLiveCaptionTranslation(caption.meetingId, caption.id, caption.text, caption.lang)
    return
  }

  const timer = window.setTimeout(() => {
    captionTranslateTimers.delete(caption.id)
    const cur = meetingState.liveCaptions.find((c) => c.id === caption.id)
    if (!cur || meetingState.recordingMeetingId !== caption.meetingId) return
    void runLiveCaptionTranslation(cur.meetingId, cur.id, cur.text, cur.lang)
  }, 450)
  captionTranslateTimers.set(caption.id, timer)
}

export function retranslateLiveCaptions() {
  const target = meetingState.prefs.translateTarget
  clearCaptionTimers()
  for (const cap of meetingState.liveCaptions) {
    cap.translateError = false
    if (target === 'off') {
      cap.translatedText = undefined
      cap.translating = false
      continue
    }
    cap.translatedText = undefined
    void runLiveCaptionTranslation(cap.meetingId, cap.id, cap.text, cap.lang)
  }
}

function applyLiveCaption(event: MeetingLiveCaptionEvent) {
  if (event.meetingId !== meetingState.recordingMeetingId) return
  const idx = meetingState.liveCaptions.findIndex((c) => c.id === event.id)
  let merged: MeetingLiveCaptionEvent
  if (idx >= 0) {
    const prev = meetingState.liveCaptions[idx]
    merged = {
      ...event,
      lang: event.lang || prev.lang,
      translatedText: prev.translatedText,
      translating: prev.translating,
      translateError: false
    }
    meetingState.liveCaptions[idx] = merged
  } else {
    merged = { ...event }
    meetingState.liveCaptions.push(merged)
  }
  meetingState.liveCaptions.sort((a, b) => a.start - b.start)
  scheduleLiveCaptionTranslation(merged)
}

export async function translateSingleSegment(
  meetingId: string,
  segmentId: string,
  targetLang: MeetingTranslateTarget
): Promise<boolean> {
  if (targetLang === 'off') return false
  const record = meetingState.records.find((r) => r.id === meetingId)
  const seg = record?.segments.find((s) => s.id === segmentId)
  if (!record || !seg) return false

  const translated = await translateTextSmart(seg.text, seg.lang, targetLang)
  if (!translated) return false

  updateRecord(meetingId, (r) => ({
    ...r,
    translateTarget: targetLang,
    segments: r.segments.map((s) =>
      s.id === segmentId
        ? { ...s, translatedText: translated, translatedLang: targetLang }
        : s
    ),
    updatedAt: Date.now()
  }))
  return true
}

export async function translateRecordSegments(
  meetingId: string,
  targetLang: MeetingTranslateTarget,
  force = false
): Promise<{ translatedCount: number; failedCount: number }> {
  const record = meetingState.records.find((r) => r.id === meetingId)
  if (!record || targetLang === 'off') {
    return { translatedCount: 0, failedCount: 0 }
  }

  const targets = record.segments.filter((seg) => {
    if (!seg.text.trim()) return false
    const src = normalizeSourceLang(seg.lang) || detectTextLang(seg.text)
    if (isSameLanguage(src, targetLang)) return false
    if (!force && seg.translatedText && seg.translatedLang === targetLang) return false
    return true
  })

  if (targets.length === 0) {
    return { translatedCount: 0, failedCount: 0 }
  }

  meetingState.translatingRecordId = meetingId
  meetingState.translatingProgress = { done: 0, total: targets.length }

  let translatedCount = 0
  let failedCount = 0
  let cursor = 0

  const worker = async () => {
    while (cursor < targets.length) {
      const idx = cursor++
      const seg = targets[idx]
      try {
        const translated = await translateTextSmart(seg.text, seg.lang, targetLang)
        if (translated) {
          translatedCount++
          updateRecord(meetingId, (r) => ({
            ...r,
            translateTarget: targetLang,
            segments: r.segments.map((s) =>
              s.id === seg.id
                ? { ...s, translatedText: translated, translatedLang: targetLang }
                : s
            ),
            updatedAt: Date.now()
          }))
        }
      } catch {
        failedCount++
      } finally {
        meetingState.translatingProgress = {
          done: meetingState.translatingProgress.done + 1,
          total: targets.length
        }
      }
    }
  }

  try {
    await Promise.all([worker(), worker()])
    if (failedCount > 0 && translatedCount === 0) {
      meetingState.translationNotice = '翻译服务暂不可用，请检查网络连接'
    }
    return { translatedCount, failedCount }
  } finally {
    if (meetingState.translatingRecordId === meetingId) {
      meetingState.translatingRecordId = ''
      meetingState.translatingProgress = { done: 0, total: 0 }
    }
  }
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
        if (data.meetingId === voiceInputState.sessionId) {
          const level = Math.min(1, Math.max(0.08, data.level))
          voiceInputState.level = level
          voiceInputState.durationSec = data.durationSec
          voiceInputState.waveformBars = [
            ...voiceInputState.waveformBars.slice(1),
            level
          ]
          return
        }
        if (data.meetingId === meetingState.recordingMeetingId) {
          const level = Math.min(1, Math.max(0.03, data.level))
          meetingState.recordingLevel = level
          meetingState.recordingDuration = data.durationSec
          meetingState.waveformBars = [
            ...meetingState.waveformBars.slice(1),
            level
          ]
        }
      }),
      MeetingAsr.addListener('liveCaption', (data) => {
        if (data.meetingId === voiceInputState.sessionId) {
          const idx = voiceSegments.findIndex((s) => s.id === data.id)
          if (idx >= 0) {
            voiceSegments[idx] = { id: data.id, start: data.start, text: data.text }
          } else {
            voiceSegments.push({ id: data.id, start: data.start, text: data.text })
          }
          voiceSegments.sort((a, b) => a.start - b.start)
          const joined = joinVoiceSegments(voiceSegments.map((s) => s.text))
          voiceCallbacks?.onText(mergeVoiceText(voiceBaseText, joined))
          return
        }
        applyLiveCaption(data)
      }),
      MeetingAsr.addListener('jobProgress', (data) => {
        if (data.meetingId.startsWith('voice_')) return
        if (data.stage === 'done') {
          delete meetingState.jobProgressMap[data.meetingId]
        } else {
          meetingState.jobProgressMap[data.meetingId] = data
        }
      }),
      MeetingAsr.addListener('processComplete', (data) => {
        if (voicePendingFinish && data.meetingId === voicePendingFinish.sessionId) {
          const pending = voicePendingFinish
          voicePendingFinish = null
          window.clearTimeout(pending.timer)
          void MeetingAsr.deleteMeetingAudio({ meetingId: data.meetingId }).catch(() => {})
          const spoken =
            joinVoiceSegments(data.segments.map((s) => s.text)) ||
            joinVoiceSegments(voiceSegments.map((s) => s.text))
          pending.resolve(spoken)
          return
        }
        if (data.meetingId.startsWith('voice_')) {
          void MeetingAsr.deleteMeetingAudio({ meetingId: data.meetingId }).catch(() => {})
          return
        }
        applyProcessComplete(data)
      }),
      MeetingAsr.addListener('processError', (data) => {
        if (
          data.meetingId === voiceInputState.sessionId ||
          data.meetingId === voicePendingFinish?.sessionId
        ) {
          void MeetingAsr.deleteMeetingAudio({ meetingId: data.meetingId }).catch(() => {})
          if (voicePendingFinish && data.meetingId === voicePendingFinish.sessionId) {
            const pending = voicePendingFinish
            voicePendingFinish = null
            window.clearTimeout(pending.timer)
            pending.reject(new Error(data.error || '语音识别失败'))
            return
          }
          const onError = voiceCallbacks?.onError
          resetVoiceState()
          onError?.(data.error || '语音识别异常')
          return
        }
        if (data.meetingId.startsWith('voice_')) {
          void MeetingAsr.deleteMeetingAudio({ meetingId: data.meetingId }).catch(() => {})
          return
        }
        delete meetingState.jobProgressMap[data.meetingId]
        updateRecord(data.meetingId, (r) => ({
          ...r,
          status: 'error',
          error: data.error,
          updatedAt: Date.now()
        }))
        if (meetingState.recordingMeetingId === data.meetingId) {
          clearCaptionTimers()
          meetingState.recordingMeetingId = ''
          meetingState.recordingPhase = 'idle'
          meetingState.recordingLevel = 0
        }
      }),
      App.addListener('appStateChange', ({ isActive }) => {
        if (isActive && !meetingState.models?.downloading) {
          void refreshModels().catch(() => {})
        }
      })
    ])
    listeners = handles
    await refreshModels()
    if (meetingState.models?.readyForDiarization && !meetingState.prefs.enableDiarization) {
      updateMeetingPrefs({ enableDiarization: true })
    }
    meetingState.initialized = true
  })()

  try {
    await initPromise
  } finally {
    initPromise = null
  }
}

export async function disposeMeetingAsr(): Promise<void> {
  clearCaptionTimers()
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

export async function requestSharedStoragePermission(): Promise<MeetingStoragePermissionResult> {
  if (!isMeetingNative) {
    const state = meetingState.models ?? defaultWebModelsState()
    return { granted: false, openedSettings: false, migratedCount: 0, cleanedCount: 0, state }
  }
  const res = await MeetingAsr.requestSharedStoragePermission()
  meetingState.models = res.state
  if (res.state.readyForDiarization && !meetingState.prefs.enableDiarization) {
    updateMeetingPrefs({ enableDiarization: true })
  }
  return res
}

export async function migrateModelsToShared(): Promise<{
  migratedCount: number
  cleanedCount: number
}> {
  if (!isMeetingNative) {
    throw new Error('请在 Android 客户端中迁移模型')
  }
  const res = await MeetingAsr.migrateModelsToShared()
  meetingState.models = res.state
  return { migratedCount: res.migratedCount, cleanedCount: res.cleanedCount }
}

export async function importModelsFromFolder(): Promise<MeetingFolderImportResult> {
  if (!isMeetingNative) {
    throw new Error('请在 Android 客户端中导入本地模型')
  }
  const res = await MeetingAsr.importModelsFromFolder()
  meetingState.models = res.state
  if (res.state.readyForDiarization && !meetingState.prefs.enableDiarization) {
    updateMeetingPrefs({ enableDiarization: true })
  }
  return res
}

export async function startRecording(): Promise<MeetingRecord> {
  if (!isMeetingNative) {
    throw new Error('离线录音识别仅在 Android 客户端中可用')
  }
  if (voiceInputState.phase !== 'idle') {
    throw new Error('工作台正在语音输入中，请先结束语音输入')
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
    language: meetingState.prefs.recognitionLang,
    translateTarget: meetingState.prefs.translateTarget,
    speakers: {},
    segments: []
  }

  clearCaptionTimers()
  meetingState.liveCaptions = []
  meetingState.translationNotice = ''
  meetingState.recordingLevel = 0
  meetingState.recordingDuration = 0
  meetingState.waveformBars = createEmptyWaveform()
  meetingState.recordingMeetingId = id
  meetingState.recordingPhase = 'starting'
  upsertRecord(record)

  try {
    await MeetingAsr.startRecording({
      meetingId: id,
      language: meetingState.prefs.recognitionLang
    })
    meetingState.recordingPhase = 'recording'
    return record
  } catch (e) {
    meetingState.recordingMeetingId = ''
    meetingState.recordingPhase = 'idle'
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

  meetingState.recordingPhase = 'stopping'
  clearCaptionTimers()
  const captionSnapshot = meetingState.liveCaptions.map((c) => ({ ...c }))
  const targetLang = meetingState.prefs.translateTarget

  try {
    const res = await MeetingAsr.stopRecording({
      meetingId: id,
      enableDiarization: options.enableDiarization,
      numSpeakers: options.numSpeakers && options.numSpeakers > 0 ? options.numSpeakers : undefined,
      language: meetingState.prefs.recognitionLang
    })

    const byId = new Map<string, MeetingLiveCaptionEvent>()
    const byText = new Map<string, MeetingLiveCaptionEvent>()
    for (const c of captionSnapshot) {
      byId.set(c.id, c)
      if (c.text.trim()) byText.set(c.text.trim(), c)
    }

    if (res.status === 'processing') {
      const previewSegments: MeetingSegment[] = captionSnapshot
        .filter((c) => c.text.trim().length > 0)
        .map((c) => ({
          id: c.id,
          start: c.start,
          end: c.end,
          speakerId: '0',
          text: c.text,
          lang: c.lang,
          ...(c.translatedText && targetLang !== 'off'
            ? { translatedText: c.translatedText, translatedLang: targetLang }
            : {})
        }))

      updateRecord(id, (r) => ({
        ...r,
        durationSec: res.durationSec,
        audioPath: res.audioPath,
        status: 'processing',
        error: undefined,
        ...(previewSegments.length > 0
          ? {
              segments: previewSegments,
              speakers: buildSpeakersMap(['0'], r.speakers)
            }
          : {}),
        updatedAt: Date.now()
      }))
      meetingState.jobProgressMap[id] = {
        meetingId: id,
        stage: 'loading',
        percent: 5,
        message: '正在准备声纹分离与精转写...'
      }
    } else {
      const mergedSegments: MeetingSegment[] = res.segments.map((seg) => {
        const hit = byId.get(seg.id) ?? byText.get(seg.text.trim())
        const translatedText =
          hit?.translatedText ??
          (targetLang !== 'off' ? translationCache.get(`${targetLang}:${seg.text.trim()}`) : undefined)
        return {
          ...seg,
          lang: seg.lang || hit?.lang,
          ...(translatedText && targetLang !== 'off'
            ? { translatedText, translatedLang: targetLang }
            : {})
        }
      })

      const spkIds = res.speakerIds.length > 0 ? res.speakerIds : mergedSegments.length ? ['0'] : []
      updateRecord(id, (r) => ({
        ...r,
        durationSec: res.durationSec,
        audioPath: res.audioPath,
        segments: mergedSegments,
        speakers: buildSpeakersMap(spkIds, r.speakers),
        translateTarget: targetLang,
        status: 'ready',
        error: undefined,
        updatedAt: Date.now()
      }))

      if (targetLang !== 'off' && mergedSegments.some((s) => !s.translatedText)) {
        void translateRecordSegments(id, targetLang, false)
      }
    }

    meetingState.recordingMeetingId = ''
    meetingState.recordingPhase = 'idle'
    meetingState.recordingLevel = 0
    meetingState.liveCaptions = []
    meetingState.waveformBars = createEmptyWaveform()
    return meetingState.records.find((r) => r.id === id) ?? null
  } catch (e) {
    meetingState.recordingPhase = 'recording'
    throw e
  }
}

export async function cancelRecording(): Promise<void> {
  const id = meetingState.recordingMeetingId
  clearCaptionTimers()
  if (!id) return
  if (isMeetingNative) {
    await MeetingAsr.cancelRecording({ meetingId: id }).catch(() => {})
  }
  meetingState.recordingMeetingId = ''
  meetingState.recordingPhase = 'idle'
  meetingState.recordingLevel = 0
  meetingState.recordingDuration = 0
  meetingState.liveCaptions = []
  meetingState.waveformBars = createEmptyWaveform()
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
    numSpeakers: options.numSpeakers && options.numSpeakers > 0 ? options.numSpeakers : undefined,
    language: meetingState.prefs.recognitionLang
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
    language: meetingState.prefs.recognitionLang,
    translateTarget: meetingState.prefs.translateTarget,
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
  options: { enableDiarization: boolean; numSpeakers?: number; language?: MeetingRecognitionLang }
): Promise<void> {
  if (!isMeetingNative) {
    throw new Error('请在 Android 客户端中重新识别')
  }
  const language = options.language ?? meetingState.prefs.recognitionLang
  await MeetingAsr.reprocessMeeting({
    meetingId,
    enableDiarization: options.enableDiarization,
    numSpeakers: options.numSpeakers && options.numSpeakers > 0 ? options.numSpeakers : undefined,
    language
  })
  updateRecord(meetingId, (r) => ({
    ...r,
    language,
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

export async function shareMarkdownFile(fileName: string, content: string): Promise<'shared' | 'downloaded'> {
  if (isMeetingNative) {
    await MeetingAsr.shareMarkdown({ fileName, content })
    return 'shared'
  }
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = fileName
  a.click()
  window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  return 'downloaded'
}

export async function shareMeetingMarkdown(record: MeetingRecord): Promise<'shared' | 'downloaded'> {
  const markdown = buildMeetingMarkdown(record)
  return shareMarkdownFile(`${record.title}.md`, markdown)
}

export function getAudioPlaybackUrl(record: MeetingRecord | undefined): string {
  if (!record?.audioPath || !isMeetingNative) return ''
  return Capacitor.convertFileSrc(record.audioPath)
}

export async function startVoiceDictation(options: {
  baseText: string
  onText: (merged: string) => void
  onError?: (message: string) => void
  onAutoEnd?: () => void
}): Promise<VoiceDictationStartResult> {
  if (voiceInputState.phase !== 'idle') {
    return { ok: false, reason: 'busy' }
  }
  if (meetingState.recordingMeetingId) {
    return {
      ok: false,
      reason: 'busy',
      message: '会议纪要正在录音中，请先停止会议录音'
    }
  }

  if (isMeetingNative) {
    try {
      await initMeetingAsr()
    } catch (e) {
      return {
        ok: false,
        reason: 'error',
        message: e instanceof Error ? e.message : '初始化语音识别失败'
      }
    }

    if (!meetingState.models?.readyForAsr) {
      return {
        ok: false,
        reason: 'need-model',
        message: '离线语音输入需要语音模型（如此前已下载，可在弹窗中授权直接复用）'
      }
    }

    try {
      const perm = await MeetingAsr.checkMicPermission()
      if (!perm.granted) {
        const req = await MeetingAsr.requestMicPermission()
        if (!req.granted) {
          return {
            ok: false,
            reason: 'permission',
            message: '需要麦克风录音权限才能语音输入'
          }
        }
      }
    } catch (e) {
      return {
        ok: false,
        reason: 'permission',
        message: e instanceof Error ? e.message : '麦克风权限检查失败'
      }
    }

    const id = createId('voice')
    voiceBaseText = options.baseText
    voiceSegments = []
    voiceCallbacks = {
      onText: options.onText,
      onError: options.onError,
      onAutoEnd: options.onAutoEnd
    }
    voiceInputState.mode = 'native'
    voiceInputState.sessionId = id
    voiceInputState.durationSec = 0
    voiceInputState.level = 0
    voiceInputState.waveformBars = createEmptyVoiceWaveform()
    voiceInputState.phase = 'starting'

    try {
      await MeetingAsr.startRecording({
        meetingId: id,
        language: meetingState.prefs.recognitionLang
      })
      if (voiceInputState.sessionId !== id) {
        void MeetingAsr.cancelRecording({ meetingId: id }).catch(() => {})
        return { ok: false, reason: 'error' }
      }
      voiceInputState.phase = 'listening'
      return { ok: true }
    } catch (e) {
      const msg = e instanceof Error ? e.message : '启动语音输入失败'
      resetVoiceState()
      return { ok: false, reason: 'error', message: msg }
    }
  }

  // Web Speech API fallback
  const SpeechCtor = getSpeechRecognitionCtor()
  if (!SpeechCtor) {
    return {
      ok: false,
      reason: 'unsupported',
      message: '当前浏览器不支持语音输入，请在 Android 客户端中使用离线识别'
    }
  }

  const id = createId('voice')
  voiceBaseText = options.baseText
  voiceSegments = []
  voiceCallbacks = {
    onText: options.onText,
    onError: options.onError,
    onAutoEnd: options.onAutoEnd
  }
  webVoiceFinalText = ''
  webVoiceLatestText = ''
  webVoiceManualStop = false
  voiceInputState.mode = 'web'
  voiceInputState.sessionId = id
  voiceInputState.durationSec = 0
  voiceInputState.level = 0.2
  voiceInputState.waveformBars = createEmptyVoiceWaveform()
  voiceInputState.phase = 'listening'

  try {
    const recognition = new SpeechCtor()
    recognition.continuous = true
    recognition.interimResults = true
    recognition.lang = mapRecognitionLangToBcp47(meetingState.prefs.recognitionLang)

    recognition.onresult = (event) => {
      if (voiceInputState.sessionId !== id) return
      let interim = ''
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i]
        const text = result[0]?.transcript ?? ''
        if (result.isFinal) {
          webVoiceFinalText = joinVoiceSegments([webVoiceFinalText, text])
        } else {
          interim += text
        }
      }
      webVoiceLatestText = joinVoiceSegments([webVoiceFinalText, interim])
      voiceCallbacks?.onText(mergeVoiceText(voiceBaseText, webVoiceLatestText))
    }

    recognition.onerror = (event) => {
      if (voiceInputState.sessionId !== id) return
      if (event.error === 'aborted' || event.error === 'no-speech') return
      const errMap: Record<string, string> = {
        'not-allowed': '请允许浏览器访问麦克风',
        'audio-capture': '未检测到可用麦克风',
        network: '语音识别网络异常'
      }
      const onError = voiceCallbacks?.onError
      webVoiceManualStop = true
      resetVoiceState()
      onError?.(errMap[event.error] ?? `语音识别失败 (${event.error})`)
    }

    recognition.onend = () => {
      if (voiceInputState.sessionId !== id) return
      if (webVoiceManualStop) return
      const onAutoEnd = voiceCallbacks?.onAutoEnd
      resetVoiceState()
      onAutoEnd?.()
    }

    webRecognition = recognition
    webVoiceStartedAt = Date.now()
    webVoiceTimer = window.setInterval(() => {
      if (voiceInputState.sessionId !== id) return
      voiceInputState.durationSec = (Date.now() - webVoiceStartedAt) / 1000
      const t = Date.now() / 220
      const bars = voiceInputState.waveformBars.slice(1)
      const pulse = Math.min(0.9, Math.max(0.18, 0.42 + Math.sin(t) * 0.25 + (Math.random() - 0.5) * 0.16))
      voiceInputState.level = pulse
      voiceInputState.waveformBars = [...bars, pulse]
    }, 250)

    recognition.start()
    return { ok: true }
  } catch (e) {
    const msg = e instanceof Error ? e.message : '无法启动浏览器语音识别'
    resetVoiceState()
    return { ok: false, reason: 'error', message: msg }
  }
}

export async function stopVoiceDictation(): Promise<{ spokenText: string; mergedText: string }> {
  if (voiceInputState.phase !== 'listening' && voiceInputState.phase !== 'starting') {
    return { spokenText: '', mergedText: voiceBaseText }
  }

  const id = voiceInputState.sessionId
  const base = voiceBaseText
  const cb = voiceCallbacks
  const mode = voiceInputState.mode

  if (mode === 'web' || !isMeetingNative) {
    webVoiceManualStop = true
    const spokenText = webVoiceLatestText.trim()
    try {
      webRecognition?.stop()
    } catch {
      // ignore stop errors
    }
    const mergedText = mergeVoiceText(base, spokenText)
    cb?.onText(mergedText)
    resetVoiceState()
    return { spokenText, mergedText }
  }

  voiceInputState.phase = 'stopping'
  try {
    const res = await MeetingAsr.stopRecording({
      meetingId: id,
      enableDiarization: false,
      language: meetingState.prefs.recognitionLang
    })

    let spokenText = ''
    if (res.status === 'ready') {
      void MeetingAsr.deleteMeetingAudio({ meetingId: id }).catch(() => {})
      spokenText =
        joinVoiceSegments(res.segments.map((s) => s.text)) ||
        joinVoiceSegments(voiceSegments.map((s) => s.text))
    } else {
      spokenText = await new Promise<string>((resolve, reject) => {
        const timer = window.setTimeout(() => {
          if (voicePendingFinish?.sessionId === id) {
            voicePendingFinish = null
          }
          void MeetingAsr.deleteMeetingAudio({ meetingId: id }).catch(() => {})
          resolve(joinVoiceSegments(voiceSegments.map((s) => s.text)))
        }, 15000)
        voicePendingFinish = {
          sessionId: id,
          timer,
          resolve,
          reject
        }
      })
    }

    const mergedText = mergeVoiceText(base, spokenText)
    cb?.onText(mergedText)
    resetVoiceState()
    return { spokenText, mergedText }
  } catch (e) {
    void MeetingAsr.deleteMeetingAudio({ meetingId: id }).catch(() => {})
    const fallbackSpoken = joinVoiceSegments(voiceSegments.map((s) => s.text))
    const mergedText = mergeVoiceText(base, fallbackSpoken)
    cb?.onText(mergedText)
    const msg = e instanceof Error ? e.message : '结束语音识别失败'
    resetVoiceState()
    cb?.onError?.(msg)
    return { spokenText: fallbackSpoken, mergedText }
  }
}

export async function cancelVoiceDictation(): Promise<string> {
  const restore = voiceBaseText
  const id = voiceInputState.sessionId
  const cb = voiceCallbacks
  const mode = voiceInputState.mode

  if (voicePendingFinish) {
    const pending = voicePendingFinish
    voicePendingFinish = null
    window.clearTimeout(pending.timer)
    pending.resolve('')
  }

  if (mode === 'web' || !isMeetingNative) {
    webVoiceManualStop = true
    try {
      webRecognition?.abort()
    } catch {
      // ignore abort errors
    }
  } else if (id) {
    await MeetingAsr.cancelRecording({ meetingId: id }).catch(() => {})
  }

  resetVoiceState()
  cb?.onText(restore)
  return restore
}
