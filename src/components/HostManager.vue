<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import jsQR from 'jsqr'
import { hostStore, normalizeServerUrl } from '@/services/hostStore'
import { connectWithHost, connectWithPair, disconnect, pingServer, wsClient } from '@/services/wsClient'
import { nativeScanQr, parsePairPayload } from '@/services/scanner'
import type { SavedHost } from '@/types/protocol'

const emit = defineEmits<{ toast: [message: string] }>()

const mode = ref<'home' | 'manual' | 'webscan'>('home')
const hostInput = ref('')
const codeInput = ref('')
const checking = ref(false)
const pingStatus = ref<'idle' | 'ok' | 'fail'>('idle')
const pingHostName = ref('')
const formError = ref('')
const hostOnlineMap = ref<Record<string, boolean>>({})
const editingId = ref('')
const editingName = ref('')

// Web QR scanner refs
const videoRef = ref<HTMLVideoElement>()
const canvasRef = ref<HTMLCanvasElement>()
let stream: MediaStream | undefined
let scanRaf = 0

async function refreshHostPings() {
  const hosts = hostStore.hosts
  await Promise.all(
    hosts.map(async (h) => {
      const res = await pingServer(h.url)
      hostOnlineMap.value[h.id] = res.ok
    })
  )
}

function handleScannedText(raw: string) {
  const parsed = parsePairPayload(raw)
  if (!parsed) {
    formError.value = '无效的配对二维码，请扫描电脑端「手机访问」中的二维码'
    emit('toast', formError.value)
    return
  }
  stopWebScan()
  mode.value = 'home'
  formError.value = ''
  connectWithPair(parsed.url, parsed.pair)
}

async function startScan() {
  formError.value = ''
  try {
    const raw = await nativeScanQr()
    handleScannedText(raw)
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e)
    if (msg === 'WEB_FALLBACK') {
      await startWebScan()
      return
    }
    formError.value = msg
    emit('toast', msg)
  }
}

async function startWebScan() {
  mode.value = 'webscan'
  formError.value = ''
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: 'environment' },
      audio: false
    })
    const video = videoRef.value
    if (video) {
      video.srcObject = stream
      await video.play()
      scanLoop()
    }
  } catch {
    formError.value = '无法打开摄像头，请使用手动配对或检查浏览器权限'
    mode.value = 'manual'
  }
}

function scanLoop() {
  const video = videoRef.value
  const canvas = canvasRef.value
  if (!video || !canvas || mode.value !== 'webscan') return
  if (video.readyState === video.HAVE_ENOUGH_DATA) {
    canvas.width = video.videoWidth
    canvas.height = video.videoHeight
    const ctx = canvas.getContext('2d')
    if (ctx) {
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height)
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const code = jsQR(img.data, img.width, img.height)
      if (code?.data) {
        handleScannedText(code.data)
        return
      }
    }
  }
  scanRaf = requestAnimationFrame(scanLoop)
}

function stopWebScan() {
  cancelAnimationFrame(scanRaf)
  if (stream) {
    stream.getTracks().forEach((t) => t.stop())
    stream = undefined
  }
}

function closeSubMode() {
  stopWebScan()
  mode.value = 'home'
  formError.value = ''
}

async function checkHost() {
  const url = normalizeServerUrl(hostInput.value)
  if (!url) {
    formError.value = '请输入电脑 IP 地址或完整 URL'
    return
  }
  checking.value = true
  pingStatus.value = 'idle'
  formError.value = ''
  const res = await pingServer(url)
  checking.value = false
  if (res.ok) {
    pingStatus.value = 'ok'
    pingHostName.value = res.hostName ?? ''
    hostInput.value = url
  } else {
    pingStatus.value = 'fail'
    formError.value = '无法连接到该地址，请确认电脑端已开启服务且处于同一网络 / Tailscale'
  }
}

function submitManual() {
  formError.value = ''
  const rawHost = hostInput.value.trim()
  // Allow pasting full QR URL directly
  const asQr = parsePairPayload(rawHost)
  if (asQr) {
    connectWithPair(asQr.url, asQr.pair)
    return
  }
  const url = normalizeServerUrl(rawHost)
  const code = codeInput.value.replace(/\s+/g, '').trim()
  if (!url) {
    formError.value = '请输入电脑地址，例如 192.168.1.10'
    return
  }
  if (!code) {
    formError.value = '请输入电脑端显示的 6 位配对码'
    return
  }
  connectWithPair(url, code)
}

function startRename(host: SavedHost) {
  editingId.value = host.id
  editingName.value = host.name
}

function saveRename(id: string) {
  hostStore.renameHost(id, editingName.value)
  editingId.value = ''
}

function removeHost(host: SavedHost) {
  hostStore.removeHost(host.id)
  emit('toast', `已移除 ${host.name}`)
}

function openManual() {
  mode.value = 'manual'
  formError.value = ''
  pingStatus.value = 'idle'
}

onMounted(() => {
  void refreshHostPings()
})
onBeforeUnmount(() => {
  stopWebScan()
})
</script>

<template>
  <div class="host-page">
    <div class="host-hero">
      <div class="brand-mark">M</div>
      <h1>Moyu Agent</h1>
      <p class="subtitle">连接桌面端 Agent 工作台，随时审批任务与对话</p>
    </div>

    <!-- Pending approval state -->
    <section v-if="wsClient.status === 'pending'" class="card pending-card">
      <div class="pulse-ring"></div>
      <p class="muted-label">等待电脑端确认</p>
      <div class="device-code">{{ wsClient.pendingDeviceId }}</div>
      <p class="hint">
        请在电脑端「手机访问」中核对以上设备码，并点击<strong>「允许访问」</strong>。
      </p>
      <button type="button" class="btn btn-ghost" @click="disconnect()">取消配对</button>
    </section>

    <!-- Connecting / Reconnecting state -->
    <section v-else-if="wsClient.status === 'connecting' || wsClient.status === 'reconnecting'" class="card pending-card">
      <div class="spinner"></div>
      <p class="hint">{{ wsClient.notice || '正在连接电脑…' }}</p>
      <button type="button" class="btn btn-ghost" @click="disconnect()">取消</button>
    </section>

    <!-- Web QR scanner fallback -->
    <section v-else-if="mode === 'webscan'" class="card scan-card">
      <video ref="videoRef" playsinline muted class="scan-video"></video>
      <canvas ref="canvasRef" hidden></canvas>
      <p class="hint">将电脑端二维码放入取景框内</p>
      <button type="button" class="btn btn-ghost" @click="closeSubMode">返回</button>
    </section>

    <!-- Manual pair form -->
    <section v-else-if="mode === 'manual'" class="card form-card">
      <div class="card-head">
        <h2>手动配对</h2>
        <button type="button" class="icon-btn" aria-label="返回" @click="closeSubMode">×</button>
      </div>
      <form class="stack" @submit.prevent="submitManual">
        <label class="field">
          <span>电脑地址（局域网 IP / Tailscale IP）</span>
          <div class="input-row">
            <input
              v-model="hostInput"
              type="text"
              inputmode="url"
              autocomplete="off"
              autocapitalize="off"
              placeholder="例如 192.168.1.10"
              @input="pingStatus = 'idle'"
            />
            <button type="button" class="btn btn-soft" :disabled="checking" @click="checkHost">
              {{ checking ? '检测中' : '测试' }}
            </button>
          </div>
          <small v-if="pingStatus === 'ok'" class="text-ok">
            ✓ 连接正常{{ pingHostName ? ` · ${pingHostName}` : '' }}
          </small>
        </label>

        <label class="field">
          <span>6 位配对码</span>
          <input
            v-model="codeInput"
            type="text"
            inputmode="numeric"
            autocomplete="one-time-code"
            maxlength="7"
            placeholder="000 000"
            class="code-input"
          />
        </label>

        <p v-if="formError || wsClient.error" role="alert" class="alert-text">
          {{ formError || wsClient.error }}
        </p>

        <button type="submit" class="btn btn-primary btn-block">开始配对</button>
      </form>
    </section>

    <!-- Home screen -->
    <template v-else>
      <p v-if="wsClient.error || formError" role="alert" class="alert-banner">
        {{ wsClient.error || formError }}
      </p>

      <div class="primary-actions">
        <button type="button" class="btn btn-primary action-tile" @click="startScan">
          <span class="tile-icon">⌗</span>
          <strong>扫码连接</strong>
          <small>扫描桌面二维码</small>
        </button>
        <button type="button" class="btn btn-soft action-tile" @click="openManual">
          <span class="tile-icon">#</span>
          <strong>手动配对</strong>
          <small>IP + 6 位配对码</small>
        </button>
      </div>

      <section v-if="hostStore.hosts.length" class="saved-section">
        <div class="section-head">
          <h2>已配对电脑</h2>
          <button type="button" class="text-btn" @click="refreshHostPings">刷新状态</button>
        </div>

        <div class="host-list">
          <article v-for="h in hostStore.hosts" :key="h.id" class="host-item">
            <template v-if="editingId === h.id">
              <div class="input-row">
                <input v-model="editingName" type="text" maxlength="40" @keyup.enter="saveRename(h.id)" />
                <button type="button" class="btn btn-primary" @click="saveRename(h.id)">保存</button>
              </div>
            </template>
            <template v-else>
              <button type="button" class="host-main" @click="connectWithHost(h)">
                <span class="dot" :class="{ online: hostOnlineMap[h.id] }"></span>
                <div class="host-meta">
                  <strong>{{ h.name }}</strong>
                  <small>{{ h.url }}</small>
                </div>
                <span class="chevron">›</span>
              </button>
              <div class="host-actions">
                <button type="button" class="text-btn" @click="startRename(h)">重命名</button>
                <button type="button" class="text-btn danger" @click="removeHost(h)">移除</button>
              </div>
            </template>
          </article>
        </div>
      </section>

      <p class="footer-note">
        请在电脑端打开 Moyu App → Agent 工作台 → 手机访问，开启服务后扫码或输入配对码连接。
      </p>
    </template>
  </div>
</template>
