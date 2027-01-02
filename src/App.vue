<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { Capacitor, type PluginListenerHandle } from '@capacitor/core'
import { App } from '@capacitor/app'
import { hostStore } from '@/services/hostStore'
import {
  connectWithHost,
  decideJob,
  disconnect,
  onWsEvent,
  reconnectNow,
  refreshQuota,
  restoreNativeConnectionIfActive,
  sendMessage,
  uploadChatImage,
  watchJob,
  wsClient
} from '@/services/wsClient'
import {
  isPhaseLocked,
  isPhaseRunning,
  phaseLabels,
  type AgentModel,
  type MobileAttachment,
  type MobileDecideAction,
  type MobileNotifyPayload,
  type MobileQuotaWindow,
  type MobileSubscriptionQuota
} from '@/types/protocol'
import type { MobileModule } from '@/modules/registry'
import AppIcon from '@/components/AppIcon.vue'
import HostManager from '@/components/HostManager.vue'
import SessionDrawer from '@/components/SessionDrawer.vue'
import NewSessionPanel from '@/components/NewSessionPanel.vue'
import ThreadView from '@/components/ThreadView.vue'
import ActionBar from '@/components/ActionBar.vue'
import ComposerBar from '@/components/ComposerBar.vue'
import BottomTabBar, { type AppTab } from '@/components/BottomTabBar.vue'
import ToolsHub from '@/components/ToolsHub.vue'
import ProfileCenter from '@/components/ProfileCenter.vue'
import UpdateModal from '@/components/UpdateModal.vue'
import ChangelogSheet from '@/components/ChangelogSheet.vue'
import QuotaSheet from '@/components/QuotaSheet.vue'
import MeetingModelSheet from '@/modules/MeetingModelSheet.vue'
import { meetingState } from '@/services/meetingStore'
import { initIdeaSync } from '@/services/ideaStore'
import { checkForUpdates, dismissUpdate, updateState } from '@/services/updater'
import { changelogState, checkJustUpdatedOnLaunch, closeChangelog } from '@/services/changelog'
import {
  deliverIncomingNotification,
  initNotifications,
  type NotificationTapTarget
} from '@/services/notificationService'

const activeTab = ref<AppTab>('workbench')
const activeModule = ref<MobileModule | null>(null)
const drawerOpen = ref(false)
const spaceId = ref('')
const projectIndex = ref(-1)
const projectTouched = ref(false)
const taskMode = ref<'auto' | 'review'>('auto')
const selectedId = ref('')
const teamId = ref('')
const roleIndex = ref(0)
const roleManuallyPicked = ref(false)
const engineId = ref('')
const isTask = ref(false)
const drafts = ref<Record<string, string>>({})
const toastMsg = ref('')
const notifyBanner = ref<MobileNotifyPayload | null>(null)
const pendingNotifyTarget = ref<NotificationTapTarget | null>(null)
const pinned = ref(true)
const threadRef = ref<HTMLElement>()
const hostManagerRef = ref<InstanceType<typeof HostManager>>()
const actionBarRef = ref<InstanceType<typeof ActionBar>>()
const composerBarRef = ref<InstanceType<typeof ComposerBar>>()
const voiceModelSheetOpen = ref(false)
const quotaSheetOpen = ref(false)
const nowTs = ref(Date.now())
const dismissedQuotaSig = ref('')
const activeModuleRef = ref<{ handleBack?: () => boolean }>()
let toastTimer: number | undefined
let notifyBannerTimer: number | undefined
let nowTimer: number | undefined
let offNotifications: (() => void) | undefined
let backListener: PluginListenerHandle | undefined
let unmounted = false
let lastBackAt = 0
const EXIT_CONFIRM_MS = 2000

const state = computed(() => wsClient.appState)
const detail = computed(() => wsClient.detail)
const online = computed(() => wsClient.status === 'connected')

const subscriptions = computed<MobileSubscriptionQuota[]>(() => state.value?.subscriptions ?? [])
const quotaRefreshing = computed(() => subscriptions.value.some((s) => s.loading))
const lowestQuota = computed<number | null>(() => {
  let min: number | null = null
  for (const item of subscriptions.value) {
    for (const w of item.windows) {
      if (w.resetsAt && w.resetsAt <= nowTs.value) continue
      if (min === null || w.remaining < min) min = w.remaining
    }
  }
  return min
})
const quotaAlerts = computed(() =>
  subscriptions.value.flatMap((item) =>
    item.windows
      .filter((w) => w.remaining < 20 && (!w.resetsAt || w.resetsAt > nowTs.value))
      .map((w) => ({ ...w, id: item.id, name: item.name }))
  )
)
const currentQuotaSig = computed(() =>
  quotaAlerts.value.map((w) => `${w.id}:${w.label}:${w.remaining > 0 ? 1 : 0}`).join('|')
)
const visibleQuotaAlerts = computed(() =>
  quotaAlerts.value.length && dismissedQuotaSig.value !== currentQuotaSig.value ? quotaAlerts.value : []
)
const percentFmt = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
function formatPercent(value: number) {
  return percentFmt.format(value)
}
function dismissQuotaAlert() {
  dismissedQuotaSig.value = currentQuotaSig.value
}
function handleRefreshQuota() {
  dismissedQuotaSig.value = ''
  if (!online.value) {
    showToast('当前未连接电脑端')
    return
  }
  if (!refreshQuota()) {
    showToast('刷新请求发送失败，请稍后重试')
  }
}

const showBottomTabs = computed(
  () =>
    !activeModule.value &&
    !(activeTab.value === 'workbench' && !!state.value && !!selectedId.value)
)

const supportsDirect = computed(() => wsClient.capabilities.includes('direct-workspace'))
const currentSpace = computed(() => state.value?.spaces.find((s) => s.id === spaceId.value))
const currentProjects = computed(() => currentSpace.value?.projects ?? [])
const currentJobs = computed(() => state.value?.jobs.filter((j) => j.space === spaceId.value) ?? [])
const currentJob = computed(() => currentJobs.value.find((j) => j.id === selectedId.value))
const currentTeam = computed(() => state.value?.teams.find((t) => t.id === teamId.value))
const currentRoles = computed(() => detail.value?.roles ?? currentTeam.value?.roles ?? [])
const spaceTitle = computed(() => currentSpace.value?.name ?? 'Agent 工作台')
const catalogs = computed<Record<string, AgentModel[]>>(() => state.value?.catalogs ?? {})

function engineLabel(id?: string) {
  if (!id) return ''
  return state.value?.engines.find((e) => e.id === id)?.name ?? id
}

function modelDisplayName(engId?: string, modelId?: string) {
  if (!modelId) return ''
  if (engId) {
    const list = catalogs.value[engId]
    const found = list?.find((m) => m.id === modelId)
    if (found?.name) return found.name
    if (engId === 'agy') {
      const stripped = modelId.replace(/-(low|medium|high|xhigh|max|ultra)$/i, '')
      if (stripped !== modelId) {
        const base = list?.find((m) => m.id === stripped)
        if (base?.name) return base.name
      }
    }
  }
  return modelId
}

function normalizeQuotaToken(text?: string) {
  return (text ?? '')
    .toLowerCase()
    .replace(/\((low|medium|high|xhigh|max|ultra)\)/gi, '')
    .replace(/[-_\s]+(low|medium|high|xhigh|max|ultra)$/i, '')
    .replace(/[-_./()]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function windowMatchesModel(subId: string, win: MobileQuotaWindow, modelId: string, modelName: string): boolean {
  if (subId === 'codex') return true
  if (subId !== 'agy') return true
  const normId = normalizeQuotaToken(modelId)
  const normName = normalizeQuotaToken(modelName)
  if (!normId && !normName) return true

  if (win.models?.length) {
    for (const candidate of win.models) {
      const normCandidate = normalizeQuotaToken(candidate)
      if (!normCandidate) continue
      if (
        (normName && (normCandidate === normName || normName.includes(normCandidate) || normCandidate.includes(normName))) ||
        (normId && (normCandidate === normId || normId.includes(normCandidate) || normCandidate.includes(normId)))
      ) {
        return true
      }
    }
  }

  const groupText = normalizeQuotaToken(win.group || win.label)
  const target = `${normId} ${normName}`.trim()
  if (/\b(claude|gpt|openai|o1|o3|o4|sonnet|opus|haiku)\b/.test(target)) {
    return groupText.includes('claude') || groupText.includes('gpt')
  }
  if (/\b(gemini|orchestrator|neon|carbon|helium|hydrogen)\b/.test(target)) {
    return groupText.includes('gemini')
  }
  return false
}

function resolveLastTurnModel(engId: string, rIdx: number) {
  const turns = detail.value?.turns
  if (!turns?.length || !engId) return ''
  for (let i = turns.length - 1; i >= 0; i--) {
    const t = turns[i]
    if (t.role === rIdx && t.engine === engId && t.model) return t.model
  }
  return ''
}

const activeQuotaRole = computed(() => {
  if (currentJob.value?.chatRole != null) return currentJob.value.chatRole
  if (roleManuallyPicked.value) return roleIndex.value
  const activeSteps = detail.value?.activeSteps ?? []
  if (activeSteps.length) {
    const stepRole = detail.value?.steps[activeSteps[0]]?.role
    if (typeof stepRole === 'number') return stepRole
  }
  const runningStep = detail.value?.steps.find((s) => s.status === 'running')
  if (runningStep && typeof runningStep.role === 'number') return runningStep.role
  const turns = detail.value?.turns
  const lastTurn = turns?.[turns.length - 1]
  if (lastTurn && typeof lastTurn.role === 'number') return lastTurn.role
  return roleIndex.value
})

const activeQuotaContext = computed(() => {
  if (selectedId.value) {
    if (!detail.value) {
      return { engineId: '', modelId: '', modelName: '' }
    }
    const rIdx = activeQuotaRole.value
    const engId = detail.value.roleEngines?.[rIdx] ?? ''
    const modelId =
      detail.value.roleChoices?.[rIdx]?.model ||
      resolveLastTurnModel(engId, rIdx) ||
      catalogs.value[engId]?.find((m) => m.default)?.id ||
      ''
    return {
      engineId: engId,
      modelId,
      modelName: modelDisplayName(engId, modelId)
    }
  }
  if (!isTask.value) {
    const engId = engineId.value || currentTeam.value?.roleEngines?.[roleIndex.value] || ''
    const roleDefaultChoice =
      !engineId.value || engineId.value === currentTeam.value?.roleEngines?.[roleIndex.value]
        ? currentTeam.value?.roleChoices?.[roleIndex.value]
        : undefined
    const modelId = roleDefaultChoice?.model || catalogs.value[engId]?.find((m) => m.default)?.id || ''
    return {
      engineId: engId,
      modelId,
      modelName: modelDisplayName(engId, modelId)
    }
  }
  const engId = currentTeam.value?.roleEngines?.[0] || ''
  const modelId =
    currentTeam.value?.roleChoices?.[0]?.model ||
    catalogs.value[engId]?.find((m) => m.default)?.id ||
    ''
  return {
    engineId: engId,
    modelId,
    modelName: modelDisplayName(engId, modelId)
  }
})

function shortEnginePillLabel(engId: string) {
  if (engId === 'claude') return 'Claude'
  if (engId === 'workbuddy') return 'CodeBuddy'
  if (engId === 'opencode') return 'OpenCode'
  if (engId === 'gemini') return 'Gemini'
  const cleaned = engineLabel(engId).replace(/\s*·\s*CLI$/i, '').trim() || engId
  return cleaned.length > 10 ? cleaned.slice(0, 10) : cleaned
}

function shortQuotaPillLabel(
  sub: MobileSubscriptionQuota,
  matchedWin: MobileQuotaWindow | undefined,
  modelId: string,
  modelName: string
) {
  if (sub.id === 'codex') return 'Codex'
  const group = matchedWin?.group?.trim() || ''
  const target = `${modelId} ${modelName}`.toLowerCase()
  if (group) {
    if (/gemini/i.test(group)) return 'Gemini'
    if (/claude/i.test(group) && /gpt/i.test(group)) {
      if (target.includes('claude') || target.includes('sonnet') || target.includes('opus') || target.includes('haiku')) {
        return 'Claude'
      }
      if (target.includes('gpt') || target.includes('openai')) return 'GPT'
      return 'Claude/GPT'
    }
    return group.length > 10 ? group.slice(0, 10) : group
  }
  if (target.includes('claude') || target.includes('sonnet') || target.includes('opus') || target.includes('haiku')) {
    return 'Claude'
  }
  if (target.includes('gemini') || target.includes('orchestrator')) return 'Gemini'
  return 'AGY'
}

const orderedSubscriptions = computed(() => {
  const engId = activeQuotaContext.value.engineId
  if (!engId) return subscriptions.value
  return [...subscriptions.value].sort((a, b) => {
    const aCurrent = a.id === engId ? 0 : 1
    const bCurrent = b.id === engId ? 0 : 1
    return aCurrent - bCurrent
  })
})

const headerQuota = computed(() => {
  const { engineId: engId, modelId, modelName } = activeQuotaContext.value
  const matchedSub = engId ? subscriptions.value.find((s) => s.id === engId) : undefined
  if (matchedSub) {
    const activeWindows = matchedSub.windows.filter((w) => !w.resetsAt || w.resetsAt > nowTs.value)
    const modelWindows = activeWindows.filter((w) => windowMatchesModel(matchedSub.id, w, modelId, modelName))
    const pool = modelWindows.length ? modelWindows : activeWindows
    let minWin: MobileQuotaWindow | undefined
    for (const w of pool) {
      if (!minWin || w.remaining < minWin.remaining) minWin = w
    }
    const label = shortQuotaPillLabel(matchedSub, minWin, modelId, modelName)
    const remaining = minWin ? minWin.remaining : null
    const subject = modelName || matchedSub.name
    const title =
      remaining !== null
        ? `当前模型（${subject}）剩余额度 ${formatPercent(remaining)}%（${minWin!.label}），点击查看全部额度`
        : matchedSub.loading
          ? `正在查询 ${subject} 的剩余额度…`
          : `${subject} 暂无可用额度数据，点击查看全部额度`
    return {
      label,
      remaining,
      loading: Boolean(matchedSub.loading),
      low: remaining !== null && remaining < 20,
      matchedCurrent: true,
      unsupported: false,
      title
    }
  }

  if (engId) {
    const engineText = engineLabel(engId)
    return {
      label: shortEnginePillLabel(engId),
      remaining: null,
      loading: false,
      low: false,
      matchedCurrent: false,
      unsupported: true,
      title: `当前使用的 ${engineText} 暂无订阅额度统计，点击查看全部订阅额度`
    }
  }

  const remaining = lowestQuota.value
  const title =
    remaining !== null
      ? `订阅剩余额度最低 ${formatPercent(remaining)}%，点击查看详情`
      : '查看订阅剩余额度'
  return {
    label: '额度',
    remaining,
    loading: quotaRefreshing.value,
    low: remaining !== null && remaining < 20,
    matchedCurrent: false,
    unsupported: false,
    title
  }
})

const quotaDialogContextText = computed(() => {
  const { engineId: engId, modelName } = activeQuotaContext.value
  if (!engId) return ''
  const engineText = engineLabel(engId)
  const matched = subscriptions.value.some((s) => s.id === engId)
  if (matched) {
    return modelName ? `当前使用：${engineText} · ${modelName}` : `当前使用：${engineText}`
  }
  return `当前使用：${engineText}（该 Agent 暂无订阅额度统计）`
})

const draftKey = computed(() => selectedId.value || `${spaceId.value}:${isTask.value ? 'task' : 'chat'}`)
const messageText = computed({
  get: () => drafts.value[draftKey.value] ?? '',
  set: (val: string) => {
    drafts.value[draftKey.value] = val
  }
})

const running = computed(() => isPhaseRunning(currentJob.value?.phase))
const locked = computed(() => isPhaseLocked(currentJob.value?.phase))
const lockedLabel = computed(() =>
  currentJob.value?.phase === 'queued' ? '任务排队中，等待前序任务完成' : '会话已结束'
)

const placeholder = computed(() => {
  if (currentJob.value?.phase === 'question') return '输入澄清回复…'
  if (running.value) return '生成中，可切换或新建会话…'
  if (isTask.value && !selectedId.value) return '描述任务目标…'
  return '输入消息…'
})

const statusText = computed(() => {
  if (wsClient.status === 'reconnecting') {
    return wsClient.reconnectingGrace ? '连接恢复中…' : '正在重连… · 点此重试'
  }
  if (wsClient.status === 'connecting') return '正在连接…'
  if (!online.value) return '未连接 · 点此重连'
  if (currentJob.value) return phaseLabels[currentJob.value.phase]
  return wsClient.hostName || '已连接'
})

function showToast(msg: string) {
  toastMsg.value = msg
  window.clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => {
    toastMsg.value = ''
  }, 2400)
}

function showNotifyBanner(payload: MobileNotifyPayload) {
  notifyBanner.value = payload
  window.clearTimeout(notifyBannerTimer)
  const stayMs =
    payload.status === 'failed' ||
    payload.status === 'approval' ||
    payload.status === 'acceptance' ||
    payload.status === 'checkpoint' ||
    payload.status === 'question'
      ? 12000
      : 8000
  notifyBannerTimer = window.setTimeout(() => {
    notifyBanner.value = null
  }, stayMs)
}

function dismissNotifyBanner() {
  notifyBanner.value = null
  window.clearTimeout(notifyBannerTimer)
}

function openNotificationTarget(target: NotificationTapTarget) {
  dismissNotifyBanner()
  if (!target.taskId) return
  const current = state.value
  if (!current) {
    pendingNotifyTarget.value = target
    activeModule.value = null
    activeTab.value = 'workbench'
    return
  }
  const matchedJob = current.jobs.find((j) => j.id === target.taskId)
  const targetSpace = target.spaceId || matchedJob?.space
  if (targetSpace && current.spaces.some((s) => s.id === targetSpace) && spaceId.value !== targetSpace) {
    spaceId.value = targetSpace
    syncDefaultProject(true)
  }
  if (matchedJob || current.jobs.some((j) => j.id === target.taskId)) {
    pendingNotifyTarget.value = null
    if (selectedId.value === target.taskId && activeTab.value === 'workbench' && !activeModule.value) {
      scrollToBottom(true)
    } else {
      selectSession(target.taskId)
    }
  } else {
    pendingNotifyTarget.value = target
  }
}

function scrollToBottom(force = false) {
  if (!force && !pinned.value) return
  if (force) pinned.value = true
  void nextTick(() => {
    const el = threadRef.value
    if (el) el.scrollTop = el.scrollHeight
  })
}

function onScroll() {
  const el = threadRef.value
  if (!el) return
  pinned.value = el.scrollHeight - el.clientHeight - el.scrollTop < 90
}

function selectSession(id = '') {
  if (wsClient.sending) return
  drawerOpen.value = false
  activeTab.value = 'workbench'
  activeModule.value = null
  selectedId.value = id
  const found = currentJobs.value.find((j) => j.id === id)
  roleIndex.value = found?.chatRole ?? 0
  roleManuallyPicked.value = false
  wsClient.error = ''
  pinned.value = true
  watchJob(id)
  scrollToBottom(true)
}

function openModule(mod: MobileModule) {
  if (mod.tab) {
    activeModule.value = null
    activeTab.value = mod.tab
    return
  }
  if (mod.component) {
    activeModule.value = mod
  }
}

function syncDefaultProject(resetTouched = false) {
  if (resetTouched) projectTouched.value = false
  if (!supportsDirect.value || !currentProjects.value.length) {
    projectIndex.value = -1
    return
  }
  if (!projectTouched.value || projectIndex.value >= currentProjects.value.length) {
    projectIndex.value = 0
  }
}

function updateProjectIndex(idx: number) {
  projectTouched.value = true
  projectIndex.value = idx
}

function changeSpace(id: string) {
  spaceId.value = id
  syncDefaultProject(true)
  selectSession('')
}

function onComposerRoleUpdate(nextRole: number) {
  roleIndex.value = nextRole
  if (selectedId.value) roleManuallyPicked.value = true
}

function goConnect() {
  drawerOpen.value = false
  activeModule.value = null
  selectedId.value = ''
  activeTab.value = 'workbench'
}

function handleDisconnect() {
  disconnect()
  drawerOpen.value = false
  activeModule.value = null
  selectedId.value = ''
  showToast('已断开与电脑的连接')
}

function handleSwitchHost() {
  drawerOpen.value = false
  activeModule.value = null
  selectedId.value = ''
  activeTab.value = 'workbench'
  disconnect()
}

function handlePrefill(text: string) {
  messageText.value = text
}

function handleModuleTopBack() {
  if (activeModuleRef.value?.handleBack?.()) return
  activeModule.value = null
}

function handleSendToWorkbench(content: string) {
  if (!online.value || !state.value) {
    showToast('请先连接电脑端后再发送到 Agent 工作台')
    return
  }
  activeModule.value = null
  activeTab.value = 'workbench'
  selectSession('')
  messageText.value = content
  showToast('已填入 Agent 工作台草稿')
}

interface PendingImageAttachment {
  preview: string
  name: string
  size: number
  fileRef: File
  status: 'uploading' | 'ready' | 'error'
  error?: string
  file?: MobileAttachment
}

const images = ref<Record<string, PendingImageAttachment>>({})
const lightboxSrc = ref('')
const imageKey = computed(() => wsClient.hostUrl + ':' + draftKey.value)
const currentImage = computed(() => images.value[imageKey.value])

function removeImage(key = imageKey.value) {
  if (images.value[key]) {
    if (lightboxSrc.value === images.value[key].preview) lightboxSrc.value = ''
    URL.revokeObjectURL(images.value[key].preview)
  }
  delete images.value[key]
}

async function runImageUpload(key: string, preview: string, file: File) {
  try {
    const attachment = await uploadChatImage(file)
    const entry = images.value[key]
    if (entry?.preview === preview) {
      entry.file = attachment
      entry.status = 'ready'
      entry.error = undefined
    }
  } catch (error) {
    const msg = error instanceof Error ? error.message : '图片上传失败'
    const entry = images.value[key]
    if (entry?.preview === preview) {
      entry.file = undefined
      entry.status = 'error'
      entry.error = msg
    }
    showToast(msg)
  }
}

async function pickImage(file: File) {
  const key = imageKey.value
  removeImage(key)
  const preview = URL.createObjectURL(file)
  images.value[key] = {
    preview,
    name: file.name || '图片',
    size: file.size,
    fileRef: file,
    status: 'uploading'
  }
  await runImageUpload(key, preview, file)
}

async function retryImage(key = imageKey.value) {
  const entry = images.value[key]
  if (!entry || entry.status === 'uploading') return
  entry.status = 'uploading'
  entry.error = undefined
  entry.file = undefined
  await runImageUpload(key, entry.preview, entry.fileRef)
}

onBeforeUnmount(() => Object.keys(images.value).forEach((key) => removeImage(key)))

function handleSubmit() {
  const text = messageText.value.trim()
  const image = images.value[imageKey.value]
  if (image && image.status === 'uploading') {
    showToast('图片仍在上传中，请稍候…')
    return
  }
  if (image && image.status === 'error') {
    showToast(image.error || '图片上传失败，请重试或移除')
    return
  }
  if ((!text && !image?.file) || !online.value || running.value) return

  if (detail.value && currentJob.value?.phase === 'question') {
    const ok = decideJob({
      job: detail.value.id,
      version: detail.value.version,
      action: 'continue',
      note: text
    })
    if (ok) messageText.value = ''
    return
  }

  const ok = sendMessage({
    parallelSession: true,
    attachments: image?.file ? [image.file] : undefined,
    job: selectedId.value,
    space: spaceId.value,
    team: teamId.value,
    engine: engineId.value,
    task: isTask.value,
    role: roleIndex.value,
    text,
    directProject: supportsDirect.value && projectIndex.value >= 0 ? projectIndex.value : undefined,
    mode: isTask.value ? (supportsDirect.value && projectIndex.value >= 0 ? taskMode.value : 'review') : undefined
  })
  if (ok) {
    pinned.value = true
    scrollToBottom(true)
  }
}

function handleDecide(action: MobileDecideAction, note?: string) {
  if (!detail.value) return
  decideJob({
    job: detail.value.id,
    version: detail.value.version,
    action,
    note
  })
}

watch(teamId, () => {
  if (!selectedId.value) roleIndex.value = 0
})

watch(
  () => detail.value?.output,
  () => scrollToBottom()
)

const offState = onWsEvent('state', (nextState) => {
  nowTs.value = Date.now()
  if (!nextState.spaces.some((s) => s.id === spaceId.value)) {
    spaceId.value = nextState.spaces[0]?.id ?? ''
    syncDefaultProject(true)
  } else {
    syncDefaultProject(false)
  }
  if (!nextState.teams.some((t) => t.id === teamId.value)) {
    teamId.value = nextState.teams[0]?.id ?? ''
  }
  if (selectedId.value && !nextState.jobs.some((j) => j.id === selectedId.value && j.space === spaceId.value)) {
    selectSession('')
  }
  if (pendingNotifyTarget.value) {
    const target = pendingNotifyTarget.value
    const matched = nextState.jobs.find((j) => j.id === target.taskId)
    if (matched) {
      pendingNotifyTarget.value = null
      if (nextState.spaces.some((s) => s.id === matched.space) && spaceId.value !== matched.space) {
        spaceId.value = matched.space
        syncDefaultProject(true)
      }
      selectSession(matched.id)
    }
  }
  scrollToBottom()
})

const offNotify = onWsEvent('notify', (payload) => {
  void deliverIncomingNotification(payload, {
    activeTaskId: selectedId.value,
    inWorkbench: activeTab.value === 'workbench' && !activeModule.value,
    onInAppBanner: showNotifyBanner
  })
})

const offSent = onWsEvent('sent', (id) => {
  removeImage()
  messageText.value = ''
  if (id && id !== selectedId.value) {
    selectSession(id)
  }
  scrollToBottom(true)
})

const offDecided = onWsEvent('decided', (_id, action) => {
  const map: Record<string, string> = {
    continue: '已提交继续执行',
    revise: '已提交修改意见',
    pause: '已暂停当前调用',
    cancel: '已取消任务',
    accept: '已验收通过'
  }
  showToast(map[action] ?? '操作已执行')
})

const offError = onWsEvent('error', (text) => {
  showToast(text)
})

function handleBackButton() {
  if (lightboxSrc.value) {
    lastBackAt = 0
    lightboxSrc.value = ''
    return
  }
  if (changelogState.open) {
    lastBackAt = 0
    closeChangelog()
    return
  }
  if (quotaSheetOpen.value) {
    lastBackAt = 0
    quotaSheetOpen.value = false
    return
  }
  if (updateState.modalOpen && updateState.latest) {
    lastBackAt = 0
    if (updateState.downloading) {
      showToast('正在下载更新，请稍候…')
      return
    }
    dismissUpdate()
    return
  }
  if (voiceModelSheetOpen.value) {
    lastBackAt = 0
    if (meetingState.models?.downloading) {
      showToast('模型正在下载中，可先取消下载')
      return
    }
    voiceModelSheetOpen.value = false
    return
  }
  if (drawerOpen.value) {
    lastBackAt = 0
    drawerOpen.value = false
    return
  }
  if (activeModule.value) {
    lastBackAt = 0
    if (activeModuleRef.value?.handleBack?.()) {
      return
    }
    activeModule.value = null
    return
  }
  if (activeTab.value === 'workbench' && !state.value && hostManagerRef.value?.handleBack()) {
    lastBackAt = 0
    return
  }
  if (activeTab.value === 'workbench' && state.value && composerBarRef.value?.handleBack()) {
    lastBackAt = 0
    return
  }
  if (activeTab.value === 'workbench' && state.value && selectedId.value && actionBarRef.value?.handleBack()) {
    lastBackAt = 0
    return
  }
  if (activeTab.value === 'workbench' && state.value && selectedId.value) {
    lastBackAt = 0
    if (wsClient.sending) {
      showToast('消息正在发送中，请稍候…')
      return
    }
    selectSession('')
    return
  }
  if (activeTab.value !== 'workbench') {
    lastBackAt = 0
    activeTab.value = 'workbench'
    return
  }
  const now = Date.now()
  if (now - lastBackAt < EXIT_CONFIRM_MS) {
    lastBackAt = 0
    toastMsg.value = ''
    window.clearTimeout(toastTimer)
    void App.minimizeApp().catch(() => App.exitApp())
  } else {
    lastBackAt = now
    showToast('再滑一次返回桌面')
  }
}

onMounted(() => {
  initIdeaSync()
  offNotifications = initNotifications(openNotificationTarget)
  void restoreNativeConnectionIfActive().then((restored) => {
    if (restored) return
    const last = hostStore.activeHost.value ?? hostStore.hosts[0]
    if (last && last.token && !last.authExpired) {
      connectWithHost(last)
    }
  })
  if (Capacitor.isNativePlatform()) {
    void App.addListener('backButton', handleBackButton).then((handle) => {
      if (unmounted) {
        void handle.remove()
      } else {
        backListener = handle
      }
    })
  }
  nowTimer = window.setInterval(() => {
    nowTs.value = Date.now()
  }, 30000)
  window.setTimeout(() => {
    checkJustUpdatedOnLaunch()
    void checkForUpdates(true)
  }, 1500)
})

onBeforeUnmount(() => {
  unmounted = true
  void backListener?.remove()
  offState()
  offNotify()
  offSent()
  offDecided()
  offError()
  offNotifications?.()
  window.clearInterval(nowTimer)
  window.clearTimeout(toastTimer)
  window.clearTimeout(notifyBannerTimer)
})
</script>

<template>
  <div class="app-shell">
    <!-- Standalone Module View -->
    <template v-if="activeModule">
      <header class="topbar">
        <button type="button" class="icon-btn" aria-label="返回" @click="handleModuleTopBack">
          <AppIcon name="arrow-left" />
        </button>
        <div
          class="topbar-center"
          :style="activeModule.requiresConnection !== false && !online ? 'cursor: pointer' : undefined"
          @click="activeModule.requiresConnection !== false && !online && reconnectNow()"
        >
          <strong>{{ activeModule.name }}</strong>
          <span v-if="activeModule.requiresConnection === false && activeModule.syncCapability" class="topbar-status">
            <template v-if="online && wsClient.capabilities.includes(activeModule.syncCapability)">
              <span class="status-dot online"></span>
              已同步桌面
            </template>
            <template v-else-if="online">
              <span class="status-dot"></span>
              本地离线（桌面端待更新）
            </template>
            <template v-else>
              <span class="status-dot online"></span>
              离线可用
            </template>
          </span>
          <span v-else-if="activeModule.requiresConnection === false" class="topbar-status">
            <span class="status-dot online"></span>
            离线可用
          </span>
          <span v-else class="topbar-status">
            <span class="status-dot" :class="{ online }"></span>
            {{ online ? '已连接' : (wsClient.status === 'connecting' || wsClient.reconnectingGrace ? '连接中…' : '未连接') }}
          </span>
        </div>
        <span class="icon-spacer"></span>
      </header>
      <main :class="activeModule.layout === 'viewport' ? 'module-viewport' : 'thread-scroll module-scroll'">
        <component
          :is="activeModule.component"
          ref="activeModuleRef"
          @toast="showToast"
          @open-model-sheet="voiceModelSheetOpen = true"
          @send-to-workbench="handleSendToWorkbench"
        />
      </main>
    </template>

    <!-- Tools Hub Tab -->
    <template v-else-if="activeTab === 'tools'">
      <main class="thread-scroll tab-scroll">
        <ToolsHub @open="openModule" @go-connect="goConnect" @toast="showToast" />
      </main>
    </template>

    <!-- Profile / Settings Tab -->
    <template v-else-if="activeTab === 'me'">
      <main class="thread-scroll tab-scroll">
        <ProfileCenter
          @go-connect="goConnect"
          @switch-host="handleSwitchHost"
          @disconnect="handleDisconnect"
          @toast="showToast"
        />
      </main>
    </template>

    <!-- Workbench Tab -->
    <template v-else>
      <main v-if="!state" class="thread-scroll host-scroll">
        <HostManager ref="hostManagerRef" @toast="showToast" />
      </main>

      <template v-else>
        <header class="topbar">
          <button
            v-if="selectedId"
            type="button"
            class="icon-btn"
            aria-label="返回工作台"
            @click="selectSession('')"
          >
            <AppIcon name="arrow-left" />
          </button>
          <button v-else type="button" class="icon-btn" aria-label="会话列表" @click="drawerOpen = true">
            <AppIcon name="menu" />
          </button>

          <div
            class="topbar-center"
            style="cursor: pointer"
            @click="!online ? reconnectNow() : (!selectedId && (drawerOpen = true))"
          >
            <strong>{{ spaceTitle }}</strong>
            <span class="topbar-status">
              <span class="status-dot" :class="{ online }"></span>
              {{ statusText }}
            </span>
          </div>

          <div class="topbar-right">
            <button
              v-if="subscriptions.length"
              type="button"
              class="quota-pill"
              :class="{
                'is-current': headerQuota.matchedCurrent,
                'is-low': headerQuota.low,
                'is-loading': headerQuota.loading,
                'is-unsupported': headerQuota.unsupported
              }"
              :title="headerQuota.title"
              :aria-label="headerQuota.title"
              @click="quotaSheetOpen = true"
            >
              <span>{{ headerQuota.label }}</span>
              <strong v-if="headerQuota.remaining !== null">{{ formatPercent(headerQuota.remaining) }}%</strong>
              <strong v-else-if="headerQuota.loading">…</strong>
              <strong v-else-if="headerQuota.unsupported">无统计</strong>
              <strong v-else>--</strong>
            </button>
            <button v-if="selectedId" type="button" class="icon-btn" aria-label="历史会话" @click="drawerOpen = true">
              <AppIcon name="menu" :size="19" />
            </button>
            <button
              v-else
              type="button"
              class="icon-btn"
              aria-label="新建会话"
              :disabled="wsClient.sending"
              @click="selectSession('')"
            >
              <AppIcon name="plus" />
            </button>
          </div>
        </header>

        <div v-if="visibleQuotaAlerts.length" class="quota-alert-banner" role="alert">
          <div class="quota-alert-text" @click="quotaSheetOpen = true">
            <strong>{{ visibleQuotaAlerts[0].name }} · {{ visibleQuotaAlerts[0].label }}</strong>
            <small>
              {{ visibleQuotaAlerts[0].remaining > 0 ? `剩余 ${formatPercent(visibleQuotaAlerts[0].remaining)}%` : '额度耗尽，建议切换 Agent' }}
              <template v-if="visibleQuotaAlerts.length > 1">（另有 {{ visibleQuotaAlerts.length - 1 }} 项偏低）</template>
            </small>
          </div>
          <button type="button" class="quota-alert-btn" @click="quotaSheetOpen = true">查看</button>
          <button
            type="button"
            class="notify-banner-close"
            aria-label="关闭额度提醒"
            @click="dismissQuotaAlert"
          >
            <AppIcon name="close" :size="14" />
          </button>
        </div>

        <SessionDrawer
          :open="drawerOpen"
          :spaces="state.spaces"
          :space-id="spaceId"
          :jobs="state.jobs"
          :selected-id="selectedId"
          :host-name="wsClient.hostName"
          :host-url="wsClient.hostUrl"
          :sending="wsClient.sending"
          @close="drawerOpen = false"
          @update:space-id="changeSpace"
          @select="selectSession"
          @switch-host="handleSwitchHost"
        />

        <main ref="threadRef" class="thread-scroll" @scroll="onScroll">
          <NewSessionPanel
            v-if="!selectedId"
            :spaces="state.spaces"
            :space-id="spaceId"
            :projects="currentProjects"
            :project-index="projectIndex"
            :task-mode="taskMode"
            :supports-direct="supportsDirect"
            :teams="state.teams"
            :engines="state.engines"
            :roles="currentRoles"
            :task="isTask"
            :team="teamId"
            :role="roleIndex"
            :engine="engineId"
            :disabled="wsClient.sending"
            @update:space-id="changeSpace"
            @update:project-index="updateProjectIndex"
            @update:task-mode="taskMode = $event"
            @update:task="isTask = $event"
            @update:team="teamId = $event"
            @update:role="roleIndex = $event"
            @update:engine="engineId = $event"
            @prefill="handlePrefill"
          />

          <ThreadView v-else-if="detail" :detail="detail" @toast="showToast" />
          <div v-else class="loading-state">
            <div class="spinner"></div>
            <span>正在加载会话…</span>
          </div>
        </main>

        <button
          v-if="selectedId && !pinned"
          type="button"
          class="scroll-bottom-btn"
          aria-label="回到底部"
          @click="scrollToBottom(true)"
        >
          <AppIcon name="arrow-down" :size="15" />
          <span>回到底部</span>
        </button>

        <ActionBar
          v-if="selectedId && detail"
          ref="actionBarRef"
          :detail="detail"
          :online="online"
          :deciding="wsClient.deciding"
          @decide="handleDecide"
        />

        <ComposerBar
          ref="composerBarRef"
          v-model="messageText"
          :role="roleIndex"
          @update:role="onComposerRoleUpdate"
          :class="{ 'above-tabs': showBottomTabs }"
          :roles="currentRoles"
          :show-role-picker="!!(currentJob && currentJob.chatRole == null && currentJob.phase !== 'question')"
          :disabled="!online || !spaceId || (selectedId ? !detail : !currentRoles.length)"
          :sending="wsClient.sending"
          :running="running"
          :attachment="currentImage"
          :can-attach="currentJob?.phase !== 'question'"
          @image="pickImage"
          @retry-image="retryImage()"
          @remove-image="removeImage()"
          @preview-image="lightboxSrc = $event"
          @stop="handleDecide('pause')"
          :locked="locked"
          :locked-label="lockedLabel"
          :placeholder="placeholder"
          :error="wsClient.error"
          :session-key="draftKey"
          @submit="handleSubmit"
          @toast="showToast"
          @open-model-sheet="voiceModelSheetOpen = true"
          @dismiss-error="wsClient.error = ''"
        />
      </template>
    </template>

    <BottomTabBar v-if="showBottomTabs" v-model:active="activeTab" />

    <UpdateModal @toast="showToast" />
    <ChangelogSheet @toast="showToast" />
    <QuotaSheet
      :open="quotaSheetOpen"
      :subscriptions="orderedSubscriptions"
      :online="online"
      :refreshing="quotaRefreshing"
      :active-engine-id="activeQuotaContext.engineId"
      :active-model-id="activeQuotaContext.modelId"
      :active-model-name="activeQuotaContext.modelName"
      :context-text="quotaDialogContextText"
      @close="quotaSheetOpen = false"
      @refresh="handleRefreshQuota"
    />

    <MeetingModelSheet
      :open="voiceModelSheetOpen"
      @close="voiceModelSheetOpen = false"
      @toast="showToast"
    />

    <Transition name="toast">
      <div
        v-if="notifyBanner"
        class="notify-banner"
        :class="{
          'is-warn': notifyBanner.status === 'failed',
          'is-done': notifyBanner.status === 'done' || notifyBanner.status === 'chat'
        }"
        role="status"
        @click="openNotificationTarget({ taskId: notifyBanner.taskId, spaceId: notifyBanner.spaceId })"
      >
        <div class="notify-banner-body">
          <strong>{{ notifyBanner.title }}</strong>
          <small>{{ notifyBanner.body }}</small>
        </div>
        <button
          type="button"
          class="notify-banner-close"
          aria-label="关闭通知"
          @click.stop="dismissNotifyBanner"
        >
          <AppIcon name="close" :size="15" />
        </button>
      </div>
    </Transition>

    <Transition name="toast">
      <div v-if="lightboxSrc" class="image-lightbox" role="dialog" aria-modal="true" @click="lightboxSrc = ''">
        <button type="button" class="lightbox-close" aria-label="关闭预览" @click.stop="lightboxSrc = ''">
          <AppIcon name="close" :size="20" />
        </button>
        <img :src="lightboxSrc" alt="图片预览" @click.stop />
      </div>
    </Transition>

    <Transition name="toast">
      <div v-if="toastMsg" class="toast" role="status" @click="toastMsg = ''">{{ toastMsg }}</div>
    </Transition>
  </div>
</template>
