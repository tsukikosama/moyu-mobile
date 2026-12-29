import { createApp } from 'vue'
import { Capacitor } from '@capacitor/core'
import { StatusBar, Style } from '@capacitor/status-bar'
import './styles/main.css'
import App from './App.vue'

async function syncStatusBar() {
  if (!Capacitor.isNativePlatform()) return
  const dark = window.matchMedia?.('(prefers-color-scheme: dark)').matches
  try {
    await StatusBar.setOverlaysWebView({ overlay: false })
    await StatusBar.setStyle({ style: dark ? Style.Dark : Style.Light })
    await StatusBar.setBackgroundColor({ color: dark ? '#121a17' : '#ffffff' })
  } catch {
    // Ignore on platforms that do not support status bar customization
  }
}

void syncStatusBar()
window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
  void syncStatusBar()
})

createApp(App).mount('#app')
