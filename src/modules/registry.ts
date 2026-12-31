import type { Component } from 'vue'
import type { IconName } from '@/components/AppIcon.vue'
import MeetingNotes from './MeetingNotes.vue'
import IdeaVault from './IdeaVault.vue'

export type ModuleCategory = 'ai' | 'productivity' | 'system' | 'fun'

export interface MobileModule {
  id: string
  name: string
  description: string
  category: ModuleCategory
  icon: IconName
  status: 'ready' | 'planned'
  badge?: string
  requiresCapability?: string
  /** Whether the module requires an active desktop connection. Defaults to true when `requiresCapability` is set. */
  requiresConnection?: boolean
  /** Optional capability used when offline-first modules sync with desktop when connected. */
  syncCapability?: string
  /** Built-in tab target, when the module lives in a primary tab */
  tab?: 'workbench'
  /** Layout mode for standalone module views. Defaults to 'scroll'. */
  layout?: 'scroll' | 'viewport'
  /** Standalone Vue component rendered when opened from ToolsHub */
  component?: Component
}

export const categoryLabels: Record<ModuleCategory, string> = {
  ai: 'AI 协作',
  productivity: '效率工具',
  system: '系统状态',
  fun: '趣味空间'
}

/**
 * 手机端模块注册表：
 * 新增功能时只需在此处追加一项，提供 `component` 即可自动出现在「工具箱」中，
 * 并通过 `wsClient.sendRaw` / `wsClient.onRawMessage` 与桌面端通信。
 */
export const mobileModules: MobileModule[] = [
  {
    id: 'agent-workbench',
    name: 'Agent 工作台',
    description: '多角色对话、任务规划、实时输出与远程审批',
    category: 'ai',
    icon: 'sparkle',
    status: 'ready',
    badge: '已就绪',
    requiresCapability: 'agent-workbench',
    requiresConnection: true,
    tab: 'workbench'
  },
  {
    id: 'meeting-notes',
    name: '语音识别',
    description: '手机本地离线录音转文字、实时字幕与多人声纹分离',
    category: 'ai',
    icon: 'mic',
    status: 'ready',
    badge: '离线可用',
    requiresConnection: false,
    component: MeetingNotes
  },
  {
    id: 'idea-vault',
    name: '随心记',
    description: '随时记录闪念与待办，支持离线语音速记与桌面端双向同步',
    category: 'productivity',
    icon: 'bulb',
    status: 'ready',
    badge: '离线可用',
    syncCapability: 'idea-vault',
    requiresConnection: false,
    layout: 'viewport',
    component: IdeaVault
  },
  {
    id: 'system-monitor',
    name: '电脑状态',
    description: '实时查看桌面端 CPU、内存与运行进程',
    category: 'system',
    icon: 'cpu',
    status: 'planned',
    badge: '预留拓展'
  },
  {
    id: 'agent-town',
    name: 'Agent 小镇',
    description: '在手机上查看小镇居民动态与任务广场',
    category: 'fun',
    icon: 'compass',
    status: 'planned',
    badge: '预留拓展'
  },
  {
    id: 'quick-actions',
    name: '快捷指令',
    description: '一键触发桌面端常用脚本与自定义工作流',
    category: 'productivity',
    icon: 'bolt',
    status: 'planned',
    badge: '预留拓展'
  }
]
