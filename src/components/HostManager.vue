<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import jsQR from 'jsqr'
import { hostStore, normalizeServerUrl } from '@/services/hostStore'
import { tipsStore } from '@/services/tipsStore'
import {
  connectDirectToUrl,
  connectWithHost,
  connectWithPair,
  disconnect,
  pingServer,
  reconnectNow,
  wsClient
} from '@/services/wsClient'
import { nativeScanQr, parsePairPayload } from '@/services/scanner'
import type { SavedHost } from '@/types/protocol'
import AppIcon from './AppIcon.vue'

const emit = defineEmits<{ toast: [message: string] }>()

const mode = ref<'home' | 'manual' | 'webscan'>('home')
const hostInput = ref('')
const codeInput = ref('')
const checking = ref(false)
const pingStatus = ref<'idle' | 'ok' | 'fail'>('idle')
const pingHostName = ref('')
const pingHostId = ref('')
const formError = ref('')
const hostOnlineMap = ref<Record<string, boolean>>({})
const hostReachableUrlMap = ref<Record<string, string>>({})
const editingId = ref('')
const editingName = ref('')
const editingUrl = ref('')

const videoRef = ref<HTMLVideoElement>()
const canvasRef = ref<HTMLCanvasElement>()
let stream: MediaStream | undefined
let scanRaf = 0

const isConnecting = computed(
  () => wsClient.status === 'connecting' || wsClient.status === 'reconnecting'
)

const matchedSavedHost = computed<SavedHost | undefined>(() => {
  const raw = hostInput.value.trim()
  const normalized = raw ? normalizeServerUrl(raw) : ''
  const hit = hostStore.findMatchingHost(normalized, pingHostId.value || undefined)
  return hit && hit.token && !hit.authExpired ? hit : undefined
})

function formatLastConnected(ts: number) {
  if (!ts) return ''
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return new Date(ts).toLocaleDateString([], { month: 'numeric', day: 'numeric' })
}

function hostBadgeText(h: SavedHost) {
  if (isConnecting.value && wsClient.connectingHostId === h.id) {
    return wsClient.status === 'reconnecting' ? '重连中' : '连接中'
  }
  if (h.authExpired || !h.token) return '需重新配对'
  return hostOnlineMap.value[h.id] ? '在线' : '离线'
}

function hostBadgeClass(h: SavedHost) {
  if (isConnecting.value && wsClient.connectingHostId === h.id) return 'pending'
  if (h.authExpired || !h.token) return 'expired'
  return hostOnlineMap.value[h.id] ? 'online' : ''
}

function dismissError() {
  formError.value = ''
  wsClient.error = ''
}

async function refreshHostPings() {
  const hosts = hostStore.hosts
  await Promise.all(
    hosts.map(async (h) => {
      const urls = Array.from(new Set([h.url, ...(h.urls ?? [])].map(normalizeServerUrl).filter(Boolean)))
      let hitUrl = ''
      await Promise.all(
        urls.map(async (u) => {
          const res = await pingServer(u)
          if (res.ok && !hitUrl) hitUrl = u
        })
      )
      hostOnlineMap.value[h.id] = Boolean(hitUrl)
      if (hitUrl) {
        hostReachableUrlMap.value[h.id] = hitUrl
      } else {
        delete hostReachableUrlMap.value[h.id]
      }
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
    formError.value = '无法打开摄像头，请使用手动配对或检查权限'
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
  pingHostId.value = ''
}

function handleSelectHost(h: SavedHost) {
  dismissError()
  if (!connectWithHost(h, hostReachableUrlMap.value[h.id])) {
    hostInput.value = h.url
    codeInput.value = ''
    pingStatus.value = 'idle'
    pingHostId.value = ''
    mode.value = 'manual'
    emit('toast', '该电脑授权已失效，请输入新的 6 位配对码')
  }
}

function handleDirectConnectFromManual() {
  const matched = matchedSavedHost.value
  const url = normalizeServerUrl(hostInput.value) || matched?.url || ''
  if (!matched || !url) return
  formError.value = ''
  mode.value = 'home'
  connectDirectToUrl(url, matched)
}

async function checkHost() {
  const url = normalizeServerUrl(hostInput.value)
  if (!url) {
    formError.value = '请输入电脑 IP 地址或完整 URL'
    return
  }
  checking.value = true
  pingStatus.value = 'idle'
  pingHostId.value = ''
  formError.value = ''
  const res = await pingServer(url)
  checking.value = false
  if (res.ok) {
    pingStatus.value = 'ok'
    pingHostName.value = res.hostName ?? ''
    pingHostId.value = res.hostId ?? ''
    hostInput.value = url
  } else {
    pingStatus.value = 'fail'
    formError.value = '无法连接到该地址，请确认电脑端已开启服务及公网穿透 / 网络正常'
  }
}

function submitManual() {
  formError.value = ''
  const rawHost = hostInput.value.trim()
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
  if (!code && matchedSavedHost.value) {
    mode.value = 'home'
    connectDirectToUrl(url, matchedSavedHost.value)
    return
  }
  if (!code) {
    formError.value = '请输入电脑端显示的 6 位配对码'
    return
  }
  mode.value = 'home'
  connectWithPair(url, code)
}

function startRename(host: SavedHost) {
  editingId.value = host.id
  editingName.value = host.name
  editingUrl.value = host.url
}

function saveRename(id: string) {
  hostStore.renameHost(id, editingName.value)
  if (editingUrl.value.trim()) {
    hostStore.updateHostUrl(id, editingUrl.value)
  }
  editingId.value = ''
  void refreshHostPings()
}

function removeHost(host: SavedHost) {
  hostStore.removeHost(host.id)
  emit('toast', `已移除 ${host.name}`)
}

function openManual() {
  mode.value = 'manual'
  formError.value = ''
  pingStatus.value = 'idle'
  pingHostId.value = ''
}

function handleBack(): boolean {
  if (mode.value !== 'home') {
    closeSubMode()
    return true
  }
  if (editingId.value) {
    editingId.value = ''
    return true
  }
  return false
}

defineExpose({ handleBack })

onMounted(() => {
  void refreshHostPings()
})
onBeforeUnmount(() => {
  stopWebScan()
})
</script>

<template>
  <div class="host-page">
    <div class="host-glow" aria-hidden="true"></div>

    <header class="host-hero">
      <div class="brand-mark">
        <AppIcon name="logo" :size="28" />
      </div>
      <h1>Moyu Agent</h1>
      <p class="subtitle">随时随地连接桌面工作台，审批计划与对话</p>
      <span class="hero-pill">
        <span class="hero-pill-dot"></span>
        局域网 · 公网穿透 · Tailscale
      </span>
    </header>

    <!-- Pending approval -->
    <section v-if="wsClient.status === 'pending'" class="card state-card">
      <div class="pulse-ring"></div>
      <div class="state-title">等待电脑端确认</div>
      <div class="device-code">{{ wsClient.pendingDeviceId }}</div>
      <p class="hint">
        请在电脑端「手机访问」中核对以上设备码<br />点击<strong>「允许访问」</strong>即可完成配对
      </p>
      <button type="button" class="btn btn-ghost btn-block" @click="disconnect()">取消配对</button>
    </section>

    <!-- Web QR scanner fallback -->
    <section v-else-if="mode === 'webscan'" class="card scan-card">
      <div class="card-head">
        <h2>扫描二维码</h2>
        <button type="button" class="icon-btn" aria-label="返回" @click="closeSubMode">
          <AppIcon name="close" />
        </button>
      </div>
      <video ref="videoRef" playsinline muted class="scan-video"></video>
      <canvas ref="canvasRef" hidden></canvas>
      <p class="hint">将电脑端「手机访问」二维码放入取景框内</p>
      <button type="button" class="btn btn-ghost btn-block" @click="closeSubMode">返回</button>
    </section>

    <!-- Manual pair form -->
    <section v-else-if="mode === 'manual'" class="card form-card">
      <div class="card-head">
        <h2>手动连接 / 配对</h2>
        <button type="button" class="icon-btn" aria-label="返回" @click="closeSubMode">
          <AppIcon name="close" />
        </button>
      </div>
      <form class="stack" @submit.prevent="submitManual">
        <label class="field">
          <span>电脑地址（公网 HTTPS 穿透地址 / 局域网 IP / Tailscale IP）</span>
          <div class="input-row">
            <input
              v-model="hostInput"
              type="text"
              inputmode="url"
              autocomplete="off"
              autocapitalize="off"
              placeholder="例如 https://xxx.devtunnels.ms 或 192.168.1.10"
              @input="pingStatus = 'idle'; pingHostId = ''"
            />
            <button type="button" class="btn btn-soft ping-btn" :disabled="checking" @click="checkHost">
              {{ checking ? '检测中' : '测试' }}
            </button>
          </div>
          <small v-if="pingStatus === 'ok'" class="text-ok">
            ✓ 连接正常{{ pingHostName ? ` · ${pingHostName}` : '' }}
          </small>
        </label>

        <div v-if="matchedSavedHost" class="direct-connect-card">
          <div class="direct-connect-copy">
            <strong>已配对此电脑（{{ matchedSavedHost.name }}）</strong>
            <small>无需配对码，可直接恢复连接</small>
          </div>
          <button type="button" class="btn btn-primary ping-btn" @click="handleDirectConnectFromManual">
            直接连接
          </button>
        </div>

        <label class="field">
          <span>{{ matchedSavedHost ? '6 位配对码（可选，用于重新授权）' : '6 位配对码' }}</span>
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

        <div v-if="formError || wsClient.error" role="alert" class="alert-banner">
          <span>{{ formError || wsClient.error }}</span>
          <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="dismissError">
            <AppIcon name="close" :size="14" />
          </button>
        </div>

        <button type="submit" class="btn btn-primary btn-block">
          {{ matchedSavedHost && !codeInput.trim() ? '直接连接' : '开始配对' }}
        </button>
      </form>
    </section>

    <!-- Home screen -->
    <template v-else>
      <!-- Inline non-blocking connecting / reconnecting banner -->
      <div v-if="isConnecting" class="card connect-status-card">
        <div class="spinner mini"></div>
        <div class="connect-status-copy">
          <strong>{{ wsClient.status === 'reconnecting' ? '正在重新连接' : '正在连接' }}{{ wsClient.connectingHostName ? ` · ${wsClient.connectingHostName}` : '' }}</strong>
          <small>{{ wsClient.notice || wsClient.hostUrl || '请稍候…' }}</small>
        </div>
        <div class="connect-status-actions">
          <button
            v-if="wsClient.status === 'reconnecting'"
            type="button"
            class="btn btn-primary mini-action-btn"
            @click="reconnectNow()"
          >
            重试
          </button>
          <button type="button" class="btn btn-ghost mini-action-btn" @click="disconnect()">
            取消
          </button>
        </div>
      </div>

      <div v-if="wsClient.error || formError" role="alert" class="alert-banner">
        <span>{{ wsClient.error || formError }}</span>
        <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="dismissError">
          <AppIcon name="close" :size="14" />
        </button>
      </div>

      <!-- Paired hosts prioritized for one-tap direct connect -->
      <section v-if="hostStore.hosts.length" class="saved-section">
        <div class="section-head">
          <h2>已配对电脑 · 点按直连</h2>
          <button type="button" class="text-btn icon-inline" @click="refreshHostPings">
            <AppIcon name="refresh" :size="14" />
            <span>刷新</span>
          </button>
        </div>

        <div class="host-list">
          <article
            v-for="h in hostStore.hosts"
            :key="h.id"
            class="host-item"
            :class="{ expired: h.authExpired || !h.token }"
          >
            <template v-if="editingId === h.id">
              <div class="host-edit-stack">
                <input v-model="editingName" type="text" maxlength="40" placeholder="电脑名称" @keyup.enter="saveRename(h.id)" />
                <div class="input-row">
                  <input v-model="editingUrl" type="text" inputmode="url" placeholder="IP 地址或 URL" @keyup.enter="saveRename(h.id)" />
                  <button type="button" class="btn btn-primary ping-btn" @click="saveRename(h.id)">保存</button>
                  <button type="button" class="btn btn-ghost ping-btn" @click="editingId = ''">取消</button>
                </div>
              </div>
            </template>
            <template v-else>
              <button type="button" class="host-main" @click="handleSelectHost(h)">
                <span class="host-avatar">
                  <AppIcon name="laptop" :size="20" />
                </span>
                <div class="host-meta">
                  <div class="host-name-row">
                    <strong>{{ h.name }}</strong>
                    <span class="status-badge" :class="hostBadgeClass(h)">
                      {{ hostBadgeText(h) }}
                    </span>
                  </div>
                  <small class="host-sub-meta">
                    <span>{{ h.url }}</span>
                    <template v-if="h.lastConnected">
                      <span>·</span>
                      <span>{{ formatLastConnected(h.lastConnected) }}</span>
                    </template>
                  </small>
                </div>
                <span class="host-direct-pill" :class="{ warn: h.authExpired || !h.token }">
                  {{ h.authExpired || !h.token ? '重配' : '直连' }}
                </span>
              </button>
              <div class="host-item-tools">
                <button type="button" class="mini-icon-btn" aria-label="编辑" @click="startRename(h)">
                  <AppIcon name="edit" :size="16" />
                </button>
                <button type="button" class="mini-icon-btn danger" aria-label="移除" @click="removeHost(h)">
                  <AppIcon name="trash" :size="16" />
                </button>
              </div>
            </template>
          </article>
        </div>
      </section>

      <div class="connect-cards">
        <button type="button" class="connect-card primary" @click="startScan">
          <span class="connect-icon">
            <AppIcon name="qr" :size="24" />
          </span>
          <div class="connect-copy">
            <strong>扫码连接</strong>
            <small>扫描桌面端「手机访问」二维码，秒级配对</small>
          </div>
          <AppIcon name="chevron-right" :size="18" class="connect-arrow" />
        </button>

        <button type="button" class="connect-card secondary" @click="openManual">
          <span class="connect-icon soft">
            <AppIcon name="keyboard" :size="22" />
          </span>
          <div class="connect-copy">
            <strong>手动连接 / 配对</strong>
            <small>输入公网 HTTPS 域名或局域网 / Tailscale IP</small>
          </div>
          <AppIcon name="chevron-right" :size="18" class="connect-arrow muted" />
        </button>
      </div>

      <footer v-if="!tipsStore.isDismissed('host.footer-path')" class="host-footer">
        <p>电脑端路径：Moyu App → Agent 工作台 → 手机访问</p>
        <button type="button" class="dismiss-btn" aria-label="关闭提示" @click="tipsStore.dismiss('host.footer-path')">
          <AppIcon name="close" :size="14" />
        </button>
      </footer>
    </template>
  </div>
</template>
