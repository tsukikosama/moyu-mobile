import { createApp } from 'vue'
import { initTheme } from './services/themeStore'
import './styles/main.css'
import App from './App.vue'

initTheme()
createApp(App).mount('#app')
