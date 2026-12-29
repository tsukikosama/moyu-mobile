import { ref } from 'vue'
import { Capacitor } from '@capacitor/core'
import { StatusBar, Style } from '@capacitor/status-bar'

export type ThemeMode = 'auto' | 'light' | 'dark'

const THEME_KEY = 'moyu_mobile_theme_v1'

function loadMode(): ThemeMode {
  try {
    const raw = localStorage.getItem(THEME_KEY)
    if (raw === 'light' || raw === 'dark' || raw === 'auto') return raw
  } catch {
    // ignore
  }
  return 'auto'
}

export const themeMode = ref<ThemeMode>(loadMode())

async function applyStatusBar() {
  if (!Capacitor.isNativePlatform()) return
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches
  const isDark = themeMode.value === 'dark' || (themeMode.value === 'auto' && systemDark)
  try {
    await StatusBar.setOverlaysWebView({ overlay: false })
    await StatusBar.setStyle({ style: isDark ? Style.Dark : Style.Light })
    await StatusBar.setBackgroundColor({ color: isDark ? '#131c19' : '#ffffff' })
  } catch {
    // ignore
  }
}

export function applyTheme(mode: ThemeMode) {
  themeMode.value = mode
  try {
    localStorage.setItem(THEME_KEY, mode)
  } catch {
    // ignore
  }
  const root = document.documentElement
  if (mode === 'auto') {
    root.removeAttribute('data-theme')
  } else {
    root.setAttribute('data-theme', mode)
  }
  void applyStatusBar()
}

export function initTheme() {
  applyTheme(themeMode.value)
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    if (themeMode.value === 'auto') {
      void applyStatusBar()
    }
  })
}
