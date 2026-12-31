import { reactive } from 'vue'

const STORAGE_KEY = 'moyu_mobile_dismissed_tips_v1'

function loadDismissed(): string[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((item): item is string => typeof item === 'string' && Boolean(item))
  } catch {
    return []
  }
}

const dismissed = reactive(new Set<string>(loadDismissed()))

function persist() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(dismissed)))
  } catch {
    // Ignore storage quota errors
  }
}

export const tipsStore = {
  isDismissed(key: string): boolean {
    return dismissed.has(key)
  },
  dismiss(key: string): void {
    if (!key || dismissed.has(key)) return
    dismissed.add(key)
    persist()
  },
  restoreAll(): void {
    if (dismissed.size === 0) return
    dismissed.clear()
    persist()
  },
  get dismissedCount(): number {
    return dismissed.size
  }
}
