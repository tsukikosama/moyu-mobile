import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { generateChangelog } from './scripts/generate-changelog.mjs'

const pkg = JSON.parse(readFileSync(resolve(__dirname, 'package.json'), 'utf8'))
const bundledChangelog = generateChangelog(__dirname)

export default defineConfig({
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
    __APP_BUILD__: Number(process.env.APP_BUILD || '1'),
    __APP_CHANGELOG__: JSON.stringify(bundledChangelog)
  },
  resolve: {
    alias: {
      '@': resolve(__dirname, 'src')
    }
  },
  server: {
    port: 5174,
    host: true
  },
  build: {
    target: 'es2020',
    outDir: 'dist'
  }
})
