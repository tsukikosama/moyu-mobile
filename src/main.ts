import { createApp } from 'vue'
import { initTheme } from './services/themeStore'
import './styles/main.css'
import './styles/idea.css'
import App from './App.vue'

initTheme()
createApp(App).mount('#app')
