export type Phase =
  | 'queued'
  | 'chatting'
  | 'chatReady'
  | 'planning'
  | 'question'
  | 'approval'
  | 'executing'
  | 'checkpoint'
  | 'reviewing'
  | 'acceptance'
  | 'paused'
  | 'failed'
  | 'done'
  | 'cancelled'

export const phaseLabels: Record<Phase, string> = {
  queued: '排队中',
  chatting: '回复中',
  chatReady: '待对话',
  planning: '规划中',
  question: '待澄清',
  approval: '待审批',
  executing: '执行中',
  checkpoint: '待确认',
  reviewing: '复核中',
  acceptance: '待验收',
  paused: '已暂停',
  failed: '执行失败',
  done: '已完成',
  cancelled: '已取消'
}

export interface MobileOption {
  id: string
  name: string
}

export interface MobileSpace extends MobileOption {
  projects?: string[]
}

export interface MobileEngine extends MobileOption {
  cli?: boolean
}

export interface AgentModel {
  id: string
  name: string
  efforts: string[]
  default?: boolean
}

export interface ModelChoice {
  model: string
  effort?: string
}

export interface MobileTeam extends MobileOption {
  roles: string[]
  hasLead?: boolean
  roleEngines?: string[]
  roleChoices?: (ModelChoice | undefined)[]
  roleReadOnly?: boolean[]
}

export interface MobileJob {
  id: string
  phase: Phase
  chatRole?: number
  goal: string
  created: number
  space: string
  directProject?: number
  projectPath?: string
}

export interface MobileQuotaWindow {
  label: string
  remaining: number
  resetsAt?: number
  group?: string
  models?: string[]
}

export interface MobileSubscriptionQuota {
  id: string
  name: string
  plan?: string
  windows: MobileQuotaWindow[]
  error?: string
  loading?: boolean
  updatedAt?: number
}

export interface MobileState {
  spaces: MobileSpace[]
  teams: MobileTeam[]
  engines: MobileEngine[]
  jobs: MobileJob[]
  subscriptions?: MobileSubscriptionQuota[]
  catalogs?: Record<string, AgentModel[]>
  catalogLoading?: Record<string, boolean>
}

export interface MobileStep {
  task: string
  role: number
  result?: string
  status?: 'pending' | 'running' | 'done' | 'failed'
}

export interface MobileTurn {
  role: number
  name: string
  engine?: string
  model?: string
  question?: string
  answer?: string
  error?: string
  request: string
}

export interface MobileDetail {
  id: string
  goal: string
  phase: Phase
  version: number
  stage: 'planning' | 'executing' | 'reviewing'
  chatRole?: number
  directProject?: number
  projectPath?: string
  roles: string[]
  roleEngines?: string[]
  roleChoices?: (ModelChoice | undefined)[]
  roleReadOnly?: boolean[]
  activeSteps?: number[]
  steps: MobileStep[]
  pendingChats?: { role: number; text: string }[]
  output?: string
  error?: string
  plan?: string
  review?: string
  messages: string[]
  turns: MobileTurn[]
}

export interface MobileAttachment {
  id: string
  name: string
  size: number
  mime: string
}

export interface MobileSend {
  parallelSession?: boolean
  attachments?: MobileAttachment[]
  type: 'send'
  job: string
  space: string
  team: string
  engine: string
  task: boolean
  role: number
  text: string
  directProject?: number
  mode?: 'review' | 'auto'
}

export type MobileDecideAction = 'continue' | 'revise' | 'pause' | 'cancel' | 'accept'

export interface MobileDecide {
  type: 'decide'
  job: string
  version: number
  action: MobileDecideAction
  note?: string
}

export type MobileNotifyStatus =
  | 'done'
  | 'failed'
  | 'acceptance'
  | 'approval'
  | 'checkpoint'
  | 'question'
  | 'chat'

export interface MobileNotifyPayload {
  id?: string
  taskId: string
  spaceId?: string
  status: MobileNotifyStatus
  isChat?: boolean
  title: string
  body: string
  at?: number
  replay?: boolean
}

export interface SavedHost {
  id: string
  hostId?: string
  name: string
  customName?: boolean
  url: string
  urls?: string[]
  token: string
  deviceId?: string
  pairedAt?: number
  lastConnected: number
  authExpired?: boolean
}

export function isPhaseRunning(phase?: Phase): boolean {
  return !!phase && ['planning', 'executing', 'reviewing', 'chatting'].includes(phase)
}

export function isPhaseLocked(phase?: Phase): boolean {
  return !!phase && ['done', 'cancelled', 'queued'].includes(phase)
}

export function phaseTone(phase: Phase): 'active' | 'warn' | 'done' | 'idle' {
  if (['planning', 'executing', 'reviewing', 'chatting'].includes(phase)) return 'active'
  if (['approval', 'checkpoint', 'acceptance', 'question'].includes(phase)) return 'warn'
  if (phase === 'done') return 'done'
  if (phase === 'failed') return 'warn'
  return 'idle'
}
