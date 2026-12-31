export type MeetingModelMirror = 'hf-mirror' | 'huggingface'

export type MeetingModelId =
  | 'sense-voice'
  | 'silero-vad'
  | 'pyannote-seg'
  | 'speaker-embedding'

export interface MeetingModelItemStatus {
  id: MeetingModelId
  name: string
  description: string
  requiredFor: 'asr' | 'diarization'
  totalBytes: number
  downloaded: boolean
  files: string[]
}

export type MeetingModelStorageMode = 'shared' | 'private'

export interface MeetingModelsState {
  dir: string
  sharedDir?: string
  storageMode?: MeetingModelStorageMode
  hasSharedStorageAccess?: boolean
  hasPrivateModels?: boolean
  mirror: MeetingModelMirror
  readyForAsr: boolean
  readyForDiarization: boolean
  downloading: boolean
  items: MeetingModelItemStatus[]
}

export interface MeetingStoragePermissionResult {
  granted: boolean
  openedSettings: boolean
  migratedCount: number
  cleanedCount?: number
  state: MeetingModelsState
}

export interface MeetingFolderImportResult {
  canceled: boolean
  importedCount: number
  skippedCount?: number
  state: MeetingModelsState
}

export interface MeetingModelProgressEvent {
  modelId: MeetingModelId
  fileName: string
  receivedBytes: number
  totalBytes: number
  overallPercent: number
  status: 'downloading' | 'done' | 'error' | 'cancelled'
  error?: string
}

export type MeetingSource = 'mic' | 'import'

export type MeetingStatus = 'recording' | 'processing' | 'ready' | 'error'

export type MeetingRecognitionLang = 'auto' | 'zh' | 'en' | 'ja' | 'ko' | 'yue'

export type MeetingTranslateTarget = 'off' | 'zh' | 'en' | 'ja' | 'ko'

export type MeetingTranslateLang = Exclude<MeetingTranslateTarget, 'off'>

export const RECOGNITION_LANG_OPTIONS: ReadonlyArray<{
  value: MeetingRecognitionLang
  label: string
}> = [
  { value: 'auto', label: '自动语种' },
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'English' },
  { value: 'ja', label: '日本語' },
  { value: 'ko', label: '한국어' },
  { value: 'yue', label: '粤语' }
]

export const TRANSLATE_TARGET_OPTIONS: ReadonlyArray<{
  value: MeetingTranslateTarget
  label: string
}> = [
  { value: 'zh', label: '译为中文' },
  { value: 'en', label: '译为英文' },
  { value: 'ja', label: '译为日文' },
  { value: 'ko', label: '译为韩文' },
  { value: 'off', label: '关闭翻译' }
]

export interface MeetingSpeaker {
  id: string
  name: string
  color: string
}

export interface MeetingSegment {
  id: string
  start: number
  end: number
  speakerId: string
  text: string
  lang?: string
  translatedText?: string
  translatedLang?: MeetingTranslateLang
}

export interface MeetingRecord {
  id: string
  title: string
  createdAt: number
  updatedAt: number
  durationSec: number
  source: MeetingSource
  status: MeetingStatus
  error?: string
  audioPath?: string
  language?: MeetingRecognitionLang
  translateTarget?: MeetingTranslateTarget
  speakers: Record<string, MeetingSpeaker>
  segments: MeetingSegment[]
}

export interface MeetingLiveCaptionEvent {
  meetingId: string
  id: string
  start: number
  end: number
  text: string
  lang?: string
  translatedText?: string
  translating?: boolean
  translateError?: boolean
  isFinal: boolean
}

export interface MeetingJobProgressEvent {
  meetingId: string
  stage: 'loading' | 'diarizing' | 'transcribing' | 'done' | 'error'
  percent: number
  message: string
}

export interface MeetingProcessCompleteEvent {
  meetingId: string
  durationSec: number
  audioPath: string
  segments: MeetingSegment[]
  speakerIds: string[]
}

export interface MeetingProcessErrorEvent {
  meetingId: string
  error: string
}

export interface MeetingRecordingMeterEvent {
  meetingId: string
  level: number
  durationSec: number
}

export const SPEAKER_COLORS: readonly string[] = [
  '#0a725c',
  '#2563eb',
  '#d97706',
  '#db2777',
  '#7c3aed',
  '#0891b2',
  '#ea580c',
  '#16a34a'
]

function hashString(value: string): number {
  let h = 0
  for (let i = 0; i < value.length; i++) {
    h = (h * 31 + value.charCodeAt(i)) | 0
  }
  return h
}

export function speakerColorForId(speakerId: string): string {
  const num = Number.parseInt(speakerId, 10)
  const idx = Number.isFinite(num) && num >= 0 ? num : Math.abs(hashString(speakerId))
  return SPEAKER_COLORS[idx % SPEAKER_COLORS.length]
}

export function defaultSpeakerName(speakerId: string): string {
  const num = Number.parseInt(speakerId, 10)
  if (Number.isFinite(num) && num >= 0) {
    return `说话人 ${num + 1}`
  }
  return `说话人 ${speakerId}`
}

export function stripSenseVoiceTags(text: string): string {
  return text.replace(/<\|[^|]+\|>/g, '').replace(/\s+/g, ' ').trim()
}

export function formatLangLabel(lang?: string): string {
  switch ((lang || '').toLowerCase()) {
    case 'zh':
      return '中文'
    case 'en':
      return 'EN'
    case 'ja':
      return '日语'
    case 'ko':
      return '韩语'
    case 'yue':
      return '粤语'
    default:
      return ''
  }
}

export function detectTextLang(text: string): string {
  if (!text) return ''
  if (/[\u3040-\u30ff]/.test(text)) return 'ja'
  if (/[\uac00-\ud7af\u1100-\u11ff]/.test(text)) return 'ko'
  const hanCount = (text.match(/[\u4e00-\u9fff]/g) ?? []).length
  const latinCount = (text.match(/[A-Za-z]/g) ?? []).length
  if (hanCount > 0 && hanCount >= latinCount * 0.25) return 'zh'
  if (latinCount > 0) return 'en'
  return ''
}

export function formatMeetingTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '00:00'
  const total = Math.floor(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) {
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function buildMeetingMarkdown(record: MeetingRecord): string {
  const lines: string[] = []
  const dateStr = new Date(record.createdAt).toLocaleString('zh-CN', { hour12: false })
  lines.push(`# ${record.title}`)
  lines.push('')
  lines.push(`- **时间**：${dateStr}`)
  lines.push(`- **时长**：${formatMeetingTime(record.durationSec)}`)
  lines.push(`- **来源**：${record.source === 'mic' ? '手机录音' : '导入音频'}`)
  const speakerNames = Object.values(record.speakers).map((s) => s.name)
  if (speakerNames.length > 0) {
    lines.push(`- **说话人**：${speakerNames.join('、')}`)
  }
  lines.push('')
  lines.push('## 逐字稿')
  lines.push('')
  if (record.segments.length === 0) {
    lines.push('_暂无转写内容_')
  } else {
    for (const seg of record.segments) {
      const speaker = record.speakers[seg.speakerId]?.name ?? defaultSpeakerName(seg.speakerId)
      const timeRange = `${formatMeetingTime(seg.start)} - ${formatMeetingTime(seg.end)}`
      lines.push(`**${speaker}** \`${timeRange}\``)
      lines.push(seg.text)
      if (seg.translatedText?.trim()) {
        lines.push(`> 译文：${seg.translatedText.trim()}`)
      }
      lines.push('')
    }
  }
  return lines.join('\n').trim() + '\n'
}
