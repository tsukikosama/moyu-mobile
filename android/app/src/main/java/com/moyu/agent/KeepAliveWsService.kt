package com.moyu.agent

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

class KeepAliveWsService : Service() {

    interface EventListener {
        fun onStatusChanged(status: String, hostUrl: String, hostName: String, notice: String, error: String)
        fun onMessage(data: String)
        fun onClosed(code: Int, reason: String, wasAuthed: Boolean, userInitiated: Boolean)
    }

    data class ConnectConfig(
        val urls: List<String>,
        val pairKey: String,
        val token: String,
        val hostName: String,
        val clientId: String,
        val deviceName: String,
        val platform: String,
        val notifyEnabled: Boolean
    )

    data class Snapshot(
        val running: Boolean,
        val status: String,
        val hostUrl: String,
        val hostName: String,
        val notice: String,
        val error: String,
        val lastStateMessage: String?,
        val authed: Boolean
    )

    companion object {
        private const val KEEPALIVE_CHANNEL_ID = "moyu_agent_keepalive"
        private const val KEEPALIVE_CHANNEL_NAME = "后台连接保活"
        private const val KEEPALIVE_CHANNEL_DESC = "维持与电脑端 Moyu App 的后台长连接"
        private const val FOREGROUND_NOTIFY_ID = 90001

        // Keep consistent with LocalNotifyPlugin.java so notification taps open the target session
        private const val MSG_CHANNEL_ID = "moyu_agent_notify"
        private const val MSG_CHANNEL_NAME = "对话与任务通知"
        private const val MSG_CHANNEL_DESC = "Agent 对话回复与任务状态变更提醒"
        private const val EXTRA_TASK_ID = "moyu_notify_task_id"
        private const val EXTRA_SPACE_ID = "moyu_notify_space_id"

        private const val ACTION_START = "com.moyu.agent.action.KEEPALIVE_START"
        private const val ACTION_USER_DISCONNECT = "com.moyu.agent.action.KEEPALIVE_DISCONNECT"
        private const val ACTION_HEARTBEAT_ALARM = "com.moyu.agent.action.KEEPALIVE_HEARTBEAT_ALARM"
        private const val ACTION_RETRY_ALARM = "com.moyu.agent.action.KEEPALIVE_RETRY_ALARM"
        private const val REQ_HEARTBEAT_ALARM = 91001
        private const val REQ_RETRY_ALARM = 91002

        private const val PREFS_NAME = "moyu_keepalive_ws_prefs"
        private const val KEY_URLS = "urls"
        private const val KEY_TOKEN = "token"
        private const val KEY_HOST_NAME = "host_name"
        private const val KEY_CLIENT_ID = "client_id"
        private const val KEY_DEVICE_NAME = "device_name"
        private const val KEY_PLATFORM = "platform"
        private const val KEY_NOTIFY_ENABLED = "notify_enabled"

        private const val CONNECT_TIMEOUT_MS = 8000L
        private const val FAST_CONNECT_TIMEOUT_MS = 4000L
        private const val HEARTBEAT_INTERVAL_MS = 25000L
        private const val ALARM_HEARTBEAT_INTERVAL_MS = 45000L
        private const val STALE_ACTIVITY_THRESHOLD_MS = 65000L
        private const val PONG_TIMEOUT_MS = 8000L
        private const val QUICK_PING_TIMEOUT_MS = 3500L
        private const val CLOSE_USER_DISCONNECT = 4999

        private val NEXT_MSG_NOTIFY_ID = AtomicInteger(50000)

        private val stateLock = Any()

        @Volatile
        private var instance: KeepAliveWsService? = null

        @Volatile
        private var eventListener: EventListener? = null

        @Volatile
        private var pendingConfig: ConnectConfig? = null

        @Volatile
        private var nativeActivityResumed: Boolean = false

        @Volatile
        private var appInForeground: Boolean = false

        @Volatile
        private var notifyEnabledFlag: Boolean = true

        @Volatile
        private var watchedJobId: String = ""

        fun setEventListener(listener: EventListener?) {
            eventListener = listener
        }

        @JvmStatic
        fun setNativeActivityForeground(resumed: Boolean) {
            nativeActivityResumed = resumed
            appInForeground = resumed
            if (resumed) {
                instance?.onAppReturnedToForeground()
            }
        }

        fun setAppForeground(foreground: Boolean) {
            if (!foreground) {
                appInForeground = false
                return
            }
            if (nativeActivityResumed) {
                appInForeground = true
                instance?.onAppReturnedToForeground()
            }
        }

        fun setNotifyEnabled(enabled: Boolean) {
            notifyEnabledFlag = enabled
            instance?.persistNotifyEnabled(enabled)
        }

        fun setWatchedJob(jobId: String) {
            watchedJobId = jobId
        }

        fun startAndConnect(context: Context, config: ConnectConfig) {
            synchronized(stateLock) {
                pendingConfig = config
                notifyEnabledFlag = config.notifyEnabled
            }
            val service = instance
            if (service != null) {
                service.applyConfigAndConnect(config)
                return
            }
            val intent = Intent(context.applicationContext, KeepAliveWsService::class.java).apply {
                action = ACTION_START
            }
            ContextCompat.startForegroundService(context.applicationContext, intent)
        }

        fun disconnect(context: Context) {
            synchronized(stateLock) {
                pendingConfig = null
            }
            clearPersistedConfig(context.applicationContext)
            val service = instance
            if (service != null) {
                service.performDisconnect(userInitiated = false)
            } else {
                context.applicationContext.stopService(
                    Intent(context.applicationContext, KeepAliveWsService::class.java)
                )
            }
        }

        fun reconnectNow() {
            instance?.triggerReconnectNow()
        }

        fun sendText(data: String): Boolean {
            return instance?.sendRawText(data) ?: false
        }

        fun getSnapshot(): Snapshot {
            val service = instance
            if (service != null) {
                return service.buildSnapshot()
            }
            return Snapshot(
                running = false,
                status = "idle",
                hostUrl = "",
                hostName = "",
                notice = "",
                error = "",
                lastStateMessage = null,
                authed = false
            )
        }

        private fun clearPersistedConfig(context: Context) {
            try {
                context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .clear()
                    .apply()
            } catch (_: Exception) {
            }
        }
    }

    private val lock = Any()
    private val scheduler = Executors.newSingleThreadScheduledExecutor()
    private val httpClient: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(8, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .writeTimeout(15, TimeUnit.SECONDS)
        .pingInterval(20, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .build()

    private var activeSocket: WebSocket? = null
    private var connectTask: ScheduledFuture<*>? = null
    private var retryTask: ScheduledFuture<*>? = null
    private var heartbeatTask: ScheduledFuture<*>? = null
    private var pongTask: ScheduledFuture<*>? = null

    private var candidateUrls: MutableList<String> = mutableListOf()
    private var candidateIdx: Int = 0
    private var currentUrl: String = ""
    private var currentPairKey: String = ""
    private var currentToken: String = ""
    private var currentHostName: String = ""
    private var currentClientId: String = ""
    private var currentDeviceName: String = "Android 手机"
    private var currentPlatform: String = "android"

    private var status: String = "idle"
    private var notice: String = ""
    private var error: String = ""
    private var retryAttempt: Int = 0
    private var intentionalClose: Boolean = false
    private var authedOnCurrentSocket: Boolean = false
    private var lastStateMessage: String? = null
    private var lastActivityElapsedMs: Long = 0L
    private var awaitingPongSinceElapsedMs: Long = 0L
    private var awaitingPongDeadlineElapsedMs: Long = 0L
    private val seenNotifyIds: LinkedHashSet<String> = LinkedHashSet()

    private var networkCallbackRegistered = false
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var alarmReceiverRegistered = false
    private val alarmReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                ACTION_HEARTBEAT_ALARM -> handleHeartbeatAlarm()
                ACTION_RETRY_ALARM -> handleRetryAlarm()
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        instance = this
        ensureChannels()
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "MoyuAgent::KeepAliveWsLock")?.apply {
            setReferenceCounted(false)
        }
        try {
            val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
            val wifiMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                WifiManager.WIFI_MODE_FULL_LOW_LATENCY
            } else {
                @Suppress("DEPRECATION")
                WifiManager.WIFI_MODE_FULL_HIGH_PERF
            }
            wifiLock = wm?.createWifiLock(wifiMode, "MoyuAgent::KeepAliveWifiLock")?.apply {
                setReferenceCounted(false)
            }
        } catch (_: Exception) {
            wifiLock = null
        }
        registerAlarmReceiver()
        registerNetworkCallback()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        ensureChannels()
        try {
            startAsForeground(buildForegroundNotification())
        } catch (e: Exception) {
            synchronized(lock) {
                status = "error"
                error = "后台保活服务启动失败：${e.message ?: "系统限制"}"
                notice = ""
                emitStatusLocked(updateNotification = false)
            }
            stopSelf()
            return START_NOT_STICKY
        }

        if (intent?.action == ACTION_USER_DISCONNECT) {
            performDisconnect(userInitiated = true)
            return START_NOT_STICKY
        }

        val config = synchronized(stateLock) {
            val pending = pendingConfig
            pendingConfig = null
            pending
        }

        if (config != null) {
            applyConfigAndConnect(config)
            return START_STICKY
        }

        // Service restarted by OS with null intent (START_STICKY) — try restoring saved token
        val restored = loadPersistedConfig()
        if (restored != null && restored.token.isNotEmpty() && restored.urls.isNotEmpty()) {
            applyConfigAndConnect(restored)
            return START_STICKY
        }

        if (status == "idle" && currentToken.isEmpty() && currentPairKey.isEmpty()) {
            stopSelf()
            return START_NOT_STICKY
        }

        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Defensive handler for Android 15+ FGS timeout policy
        performDisconnect(userInitiated = false)
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        // User swiped the app away from Recents: mark as background and keep the service alive
        nativeActivityResumed = false
        appInForeground = false
        super.onTaskRemoved(rootIntent)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onDestroy() {
        unregisterNetworkCallback()
        cancelAllAlarms()
        unregisterAlarmReceiver()
        synchronized(lock) {
            intentionalClose = true
            clearAllTimersLocked()
            val ws = activeSocket
            activeSocket = null
            try {
                ws?.close(1000, "service_destroyed")
            } catch (_: Exception) {
            }
        }
        releaseWifiLock()
        releaseWakeLock()
        try {
            scheduler.shutdownNow()
        } catch (_: Exception) {
        }
        try {
            httpClient.dispatcher.executorService.shutdown()
            httpClient.connectionPool.evictAll()
        } catch (_: Exception) {
        }
        if (instance === this) {
            instance = null
        }
        super.onDestroy()
    }

    private fun startAsForeground(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            ServiceCompat.startForeground(
                this,
                FOREGROUND_NOTIFY_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING
            )
        } else {
            startForeground(FOREGROUND_NOTIFY_ID, notification)
        }
    }

    private fun updateForegroundNotification() {
        try {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            nm.notify(FOREGROUND_NOTIFY_ID, buildForegroundNotification())
        } catch (_: Exception) {
        }
    }

    private fun buildForegroundNotification(): Notification {
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val contentIntent = PendingIntent.getActivity(this, 0, launchIntent, flags)

        val disconnectIntent = Intent(this, KeepAliveWsService::class.java).apply {
            action = ACTION_USER_DISCONNECT
        }
        val disconnectPending = PendingIntent.getService(this, 1, disconnectIntent, flags)

        val hostLabel = currentHostName.ifBlank { "电脑端" }
        val text = when (status) {
            "connected" -> "已连接 · $hostLabel（后台保活中）"
            "pending" -> "等待电脑端确认配对…"
            "reconnecting" -> "连接中断，后台自动重连中…"
            "connecting" -> "正在连接 $hostLabel…"
            "error" -> "连接异常，请打开应用重新连接"
            else -> "后台连接服务运行中"
        }

        return NotificationCompat.Builder(this, KEEPALIVE_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("Moyu Agent")
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setContentIntent(contentIntent)
            .addAction(0, "断开连接", disconnectPending)
            .build()
    }

    private fun ensureChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return

        if (manager.getNotificationChannel(KEEPALIVE_CHANNEL_ID) == null) {
            val channel = NotificationChannel(
                KEEPALIVE_CHANNEL_ID,
                KEEPALIVE_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = KEEPALIVE_CHANNEL_DESC
                setShowBadge(false)
                enableVibration(false)
                enableLights(false)
                setSound(null, null)
            }
            manager.createNotificationChannel(channel)
        }

        if (manager.getNotificationChannel(MSG_CHANNEL_ID) == null) {
            val msgChannel = NotificationChannel(
                MSG_CHANNEL_ID,
                MSG_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = MSG_CHANNEL_DESC
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
                enableVibration(true)
                enableLights(true)
            }
            manager.createNotificationChannel(msgChannel)
        }
    }

    private fun isAppActuallyInForeground(): Boolean {
        if (!nativeActivityResumed || !appInForeground || eventListener == null) {
            return false
        }
        val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (pm != null && !pm.isInteractive) {
            return false
        }
        return true
    }

    private fun acquireShortWakeLock(durationMs: Long = 10_000L) {
        try {
            wakeLock?.acquire(durationMs)
        } catch (_: Exception) {
        }
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) {
                wakeLock?.release()
            }
        } catch (_: Exception) {
        }
    }

    private fun acquireWifiLock() {
        try {
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (_: Exception) {
        }
    }

    private fun releaseWifiLock() {
        try {
            if (wifiLock?.isHeld == true) {
                wifiLock?.release()
            }
        } catch (_: Exception) {
        }
    }

    private fun registerAlarmReceiver() {
        if (alarmReceiverRegistered) return
        val filter = IntentFilter().apply {
            addAction(ACTION_HEARTBEAT_ALARM)
            addAction(ACTION_RETRY_ALARM)
        }
        try {
            ContextCompat.registerReceiver(
                this,
                alarmReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            alarmReceiverRegistered = true
        } catch (_: Exception) {
        }
    }

    private fun unregisterAlarmReceiver() {
        if (!alarmReceiverRegistered) return
        try {
            unregisterReceiver(alarmReceiver)
        } catch (_: Exception) {
        }
        alarmReceiverRegistered = false
    }

    private fun buildAlarmPendingIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(action).setPackage(packageName)
        val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        return PendingIntent.getBroadcast(this, requestCode, intent, flags)
    }

    private fun scheduleWakeAlarm(action: String, requestCode: Int, delayMs: Long) {
        val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        val triggerAt = SystemClock.elapsedRealtime() + delayMs.coerceAtLeast(1000L)
        val pi = buildAlarmPendingIntent(action, requestCode)
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            } else {
                am.set(AlarmManager.ELAPSED_REALTIME_WAKEUP, triggerAt, pi)
            }
        } catch (_: Exception) {
        }
    }

    private fun cancelWakeAlarm(action: String, requestCode: Int) {
        val am = getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
        try {
            am.cancel(buildAlarmPendingIntent(action, requestCode))
        } catch (_: Exception) {
        }
    }

    private fun scheduleHeartbeatAlarm() {
        scheduleWakeAlarm(ACTION_HEARTBEAT_ALARM, REQ_HEARTBEAT_ALARM, ALARM_HEARTBEAT_INTERVAL_MS)
    }

    private fun cancelHeartbeatAlarm() {
        cancelWakeAlarm(ACTION_HEARTBEAT_ALARM, REQ_HEARTBEAT_ALARM)
    }

    private fun scheduleRetryAlarm(delayMs: Long) {
        scheduleWakeAlarm(ACTION_RETRY_ALARM, REQ_RETRY_ALARM, delayMs)
    }

    private fun cancelRetryAlarm() {
        cancelWakeAlarm(ACTION_RETRY_ALARM, REQ_RETRY_ALARM)
    }

    private fun cancelAllAlarms() {
        cancelHeartbeatAlarm()
        cancelRetryAlarm()
    }

    private fun handleHeartbeatAlarm() {
        acquireShortWakeLock(12_000L)
        synchronized(lock) {
            if (intentionalClose || currentToken.isEmpty() || candidateUrls.isEmpty()) {
                cancelAllAlarms()
                releaseWakeLock()
                return
            }
            if (status == "connected" && activeSocket != null) {
                val now = SystemClock.elapsedRealtime()
                if (lastActivityElapsedMs > 0L && now - lastActivityElapsedMs > STALE_ACTIVITY_THRESHOLD_MS) {
                    val staleWs = activeSocket
                    activeSocket = null
                    try {
                        staleWs?.cancel()
                    } catch (_: Exception) {
                    }
                    clearHeartbeatLocked()
                    retryAttempt = 0
                    val target = currentUrl.ifEmpty { candidateUrls.first() }
                    openSocketLocked(target)
                    return
                }
                scheduleHeartbeatAlarm()
                sendPingLocked(PONG_TIMEOUT_MS)
            } else if (status == "reconnecting" || status == "error" || status == "idle") {
                val target = currentUrl.ifEmpty { candidateUrls.first() }
                openSocketLocked(target)
            } else {
                scheduleHeartbeatAlarm()
                releaseWakeLock()
            }
        }
    }

    private fun handleRetryAlarm() {
        acquireShortWakeLock(12_000L)
        synchronized(lock) {
            if (intentionalClose || currentToken.isEmpty() || candidateUrls.isEmpty()) {
                cancelAllAlarms()
                releaseWakeLock()
                return
            }
            if (status == "connected" && activeSocket != null) {
                scheduleHeartbeatAlarm()
                releaseWakeLock()
                return
            }
            if (status == "connecting") {
                releaseWakeLock()
                return
            }
            val target = currentUrl.ifEmpty { candidateUrls.first() }
            openSocketLocked(target)
        }
    }

    private fun registerNetworkCallback() {
        if (networkCallbackRegistered) return
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                handleNetworkAvailable()
            }

            override fun onLost(network: Network) {
                handleNetworkLost()
            }
        }
        try {
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(req, cb)
            networkCallback = cb
            networkCallbackRegistered = true
        } catch (_: Exception) {
        }
    }

    private fun unregisterNetworkCallback() {
        if (!networkCallbackRegistered) return
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
        val cb = networkCallback ?: return
        try {
            cm.unregisterNetworkCallback(cb)
        } catch (_: Exception) {
        }
        networkCallback = null
        networkCallbackRegistered = false
    }

    private fun handleNetworkAvailable() {
        synchronized(lock) {
            if (intentionalClose || currentToken.isEmpty() || candidateUrls.isEmpty()) return
            if (status == "connected" && activeSocket != null) {
                // Verify half-open socket quickly after network switch
                sendPingLocked(QUICK_PING_TIMEOUT_MS)
            } else if (status == "reconnecting" || status == "error" || status == "idle") {
                retryAttempt = 0
                val target = currentUrl.ifEmpty { candidateUrls.first() }
                openSocketLocked(target)
            }
        }
    }

    private fun handleNetworkLost() {
        synchronized(lock) {
            if (intentionalClose || currentToken.isEmpty() || candidateUrls.isEmpty()) return
            val ws = activeSocket ?: return
            if (status != "connected") return
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            val activeNet = cm?.activeNetwork
            val caps = activeNet?.let { cm.getNetworkCapabilities(it) }
            val hasInternet = caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            if (!hasInternet) {
                handleHeartbeatTimeoutLocked(ws)
            } else {
                sendPingLocked(QUICK_PING_TIMEOUT_MS)
            }
        }
    }

    private fun onAppReturnedToForeground() {
        synchronized(lock) {
            if (intentionalClose || currentToken.isEmpty() || candidateUrls.isEmpty()) return
            if (status == "connected" && activeSocket != null) {
                sendPingLocked(QUICK_PING_TIMEOUT_MS)
            } else if (status == "reconnecting" || status == "error") {
                retryAttempt = 0
                val target = currentUrl.ifEmpty { candidateUrls.first() }
                openSocketLocked(target)
            }
        }
    }

    fun applyConfigAndConnect(config: ConnectConfig) {
        synchronized(lock) {
            intentionalClose = false
            clearAllTimersLocked()
            candidateUrls = config.urls.map { it.trim().trimEnd('/') }.filter { it.isNotEmpty() }.distinct().toMutableList()
            candidateIdx = 0
            currentPairKey = config.pairKey
            currentToken = config.token
            currentHostName = config.hostName
            currentClientId = config.clientId
            currentDeviceName = config.deviceName.ifBlank { "Android 手机" }
            currentPlatform = config.platform.ifBlank { "android" }
            notifyEnabledFlag = config.notifyEnabled
            retryAttempt = 0
            error = ""
            if (candidateUrls.isEmpty()) {
                status = "error"
                error = "服务器地址无效"
                emitStatusLocked()
                return
            }
            if (currentToken.isNotEmpty()) {
                persistConfigLocked()
            }
            openSocketLocked(candidateUrls[0])
        }
    }

    fun triggerReconnectNow() {
        synchronized(lock) {
            if (intentionalClose || currentToken.isEmpty() || candidateUrls.isEmpty()) return
            clearAllTimersLocked()
            retryAttempt = 0
            val target = currentUrl.ifEmpty { candidateUrls.first() }
            openSocketLocked(target)
        }
    }

    fun sendRawText(data: String): Boolean {
        synchronized(lock) {
            val ws = activeSocket ?: return false
            if (status != "connected") return false
            val sent = try {
                ws.send(data)
            } catch (_: Exception) {
                false
            }
            if (!sent) {
                handleHeartbeatTimeoutLocked(ws)
            }
            return sent
        }
    }

    fun performDisconnect(userInitiated: Boolean) {
        synchronized(lock) {
            intentionalClose = true
            clearAllTimersLocked()
            val ws = activeSocket
            activeSocket = null
            val wasAuthed = authedOnCurrentSocket
            authedOnCurrentSocket = false
            currentPairKey = ""
            currentToken = ""
            candidateUrls.clear()
            candidateIdx = 0
            currentUrl = ""
            lastStateMessage = null
            status = "idle"
            notice = ""
            error = ""
            try {
                ws?.close(1000, "disconnect")
            } catch (_: Exception) {
            }
            clearPersistedConfig(applicationContext)
            if (userInitiated) {
                eventListener?.onClosed(CLOSE_USER_DISCONNECT, "user_disconnect", wasAuthed, true)
            }
            emitStatusLocked(updateNotification = false)
        }
        cancelAllAlarms()
        releaseWifiLock()
        releaseWakeLock()
        try {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        } catch (_: Exception) {
        }
        stopSelf()
    }

    fun buildSnapshot(): Snapshot {
        synchronized(lock) {
            return Snapshot(
                running = true,
                status = status,
                hostUrl = currentUrl,
                hostName = currentHostName,
                notice = notice,
                error = error,
                lastStateMessage = lastStateMessage,
                authed = authedOnCurrentSocket && status == "connected"
            )
        }
    }

    private fun clearAllTimersLocked() {
        connectTask?.cancel(false)
        connectTask = null
        retryTask?.cancel(false)
        retryTask = null
        heartbeatTask?.cancel(false)
        heartbeatTask = null
        pongTask?.cancel(false)
        pongTask = null
        awaitingPongSinceElapsedMs = 0L
        awaitingPongDeadlineElapsedMs = 0L
        cancelAllAlarms()
    }

    private fun clearConnectTimerLocked() {
        connectTask?.cancel(false)
        connectTask = null
    }

    private fun clearHeartbeatLocked() {
        heartbeatTask?.cancel(false)
        heartbeatTask = null
        pongTask?.cancel(false)
        pongTask = null
        awaitingPongSinceElapsedMs = 0L
        awaitingPongDeadlineElapsedMs = 0L
        cancelHeartbeatAlarm()
    }

    private fun wsUrlFromHttp(httpUrl: String): String {
        val trimmed = httpUrl.trim().trimEnd('/')
        return when {
            trimmed.startsWith("https://", ignoreCase = true) -> "wss://" + trimmed.substring(8) + "/ws"
            trimmed.startsWith("http://", ignoreCase = true) -> "ws://" + trimmed.substring(7) + "/ws"
            trimmed.startsWith("wss://", ignoreCase = true) || trimmed.startsWith("ws://", ignoreCase = true) -> {
                if (trimmed.endsWith("/ws")) trimmed else "$trimmed/ws"
            }
            else -> "ws://$trimmed/ws"
        }
    }

    private fun openSocketLocked(url: String) {
        clearAllTimersLocked()
        val old = activeSocket
        activeSocket = null
        if (old != null) {
            try {
                old.cancel()
            } catch (_: Exception) {
            }
        }

        currentUrl = url
        authedOnCurrentSocket = false
        error = ""
        status = if (retryAttempt > 0) "reconnecting" else "connecting"
        notice = if (retryAttempt > 0) "连接中断，正在重连…" else "正在连接电脑…"
        emitStatusLocked()
        updateForegroundNotification()
        acquireWifiLock()
        acquireShortWakeLock(10_000L)

        val wsUrl = wsUrlFromHttp(url)
        val request = try {
            val builder = Request.Builder().url(wsUrl)
            if (wsUrl.contains("ngrok", ignoreCase = true)) {
                builder.header("ngrok-skip-browser-warning", "true")
            }
            builder.build()
        } catch (_: Exception) {
            status = "error"
            error = "服务器地址无效"
            notice = ""
            emitStatusLocked()
            releaseWakeLock()
            return
        }

        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                synchronized(lock) {
                    if (activeSocket !== webSocket) return
                    val authJson = JSONObject().apply {
                        put("type", if (currentPairKey.isNotEmpty()) "pair" else "auth")
                        put("key", if (currentPairKey.isNotEmpty()) currentPairKey else currentToken)
                        put("name", currentDeviceName)
                        put("clientId", currentClientId)
                        put("platform", currentPlatform)
                        put("supportsNotifyAck", true)
                    }
                    try {
                        webSocket.send(authJson.toString())
                    } catch (_: Exception) {
                        webSocket.cancel()
                    }
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleIncomingMessage(webSocket, text)
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                try {
                    webSocket.close(code, reason)
                } catch (_: Exception) {
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                handleSocketClosed(webSocket, code, reason)
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                handleSocketClosed(webSocket, 1006, t.message ?: "network_failure")
            }
        }

        val ws = httpClient.newWebSocket(request, listener)
        activeSocket = ws

        val timeoutMs = if (candidateUrls.size > 1 && retryAttempt < candidateUrls.size) {
            FAST_CONNECT_TIMEOUT_MS
        } else {
            CONNECT_TIMEOUT_MS
        }
        connectTask = scheduler.schedule({
            synchronized(lock) {
                if (activeSocket !== ws) return@schedule
                activeSocket = null
                try {
                    ws.cancel()
                } catch (_: Exception) {
                }
                if (currentPairKey.isNotEmpty() && currentToken.isEmpty()) {
                    currentPairKey = ""
                    status = "error"
                    notice = ""
                    error = "连接超时，请确认电脑端已开启服务及网络 / 公网穿透正常。"
                    emitStatusLocked()
                    releaseWakeLock()
                    return@schedule
                }
                scheduleRetryLocked(url)
            }
        }, timeoutMs, TimeUnit.MILLISECONDS)
    }

    private fun handleIncomingMessage(webSocket: WebSocket, text: String) {
        var shouldShowBgNotify = false
        var notifyIdForAck = ""
        var notifyTitle = "Moyu Agent"
        var notifyBody = ""
        var notifyTaskId = ""
        var notifySpaceId = ""

        synchronized(lock) {
            if (activeSocket !== webSocket) return
            lastActivityElapsedMs = SystemClock.elapsedRealtime()
            awaitingPongSinceElapsedMs = 0L
            awaitingPongDeadlineElapsedMs = 0L
            pongTask?.cancel(false)
            pongTask = null

            val parsed = try {
                JSONObject(text)
            } catch (_: Exception) {
                null
            }
            val msgType = parsed?.optString("type", "") ?: ""

            when (msgType) {
                "pong" -> {
                    scheduleHeartbeatAlarm()
                    releaseWakeLock()
                    return
                }
                "pending" -> {
                    clearConnectTimerLocked()
                    currentPairKey = ""
                    currentToken = ""
                    val hostName = parsed?.optString("hostName", "") ?: ""
                    if (hostName.isNotEmpty()) currentHostName = hostName
                    status = "pending"
                    val deviceId = parsed?.optString("id", "") ?: ""
                    notice = "请在电脑上核对设备码 $deviceId 并允许访问"
                    emitStatusLocked()
                    updateForegroundNotification()
                    releaseWakeLock()
                }
                "state" -> {
                    clearConnectTimerLocked()
                    val wasOffline = status != "connected"
                    authedOnCurrentSocket = true
                    retryAttempt = 0
                    currentPairKey = ""
                    status = "connected"
                    notice = ""
                    error = ""
                    lastStateMessage = text

                    val hostName = parsed?.optString("hostName", "") ?: ""
                    if (hostName.isNotEmpty()) currentHostName = hostName

                    val newToken = parsed?.optString("token", "") ?: ""
                    if (newToken.isNotEmpty()) {
                        currentToken = newToken
                    }

                    val urlsArr = parsed?.optJSONArray("urls")
                    if (urlsArr != null && urlsArr.length() > 0) {
                        val merged = mutableListOf<String>()
                        if (currentUrl.isNotEmpty()) merged.add(currentUrl)
                        for (i in 0 until urlsArr.length()) {
                            val u = urlsArr.optString(i, "").trim().trimEnd('/')
                            if (u.isNotEmpty() && !merged.contains(u)) merged.add(u)
                        }
                        for (oldUrl in candidateUrls) {
                            if (oldUrl.isNotEmpty() && !merged.contains(oldUrl) && merged.size < 6) {
                                merged.add(oldUrl)
                            }
                        }
                        if (merged.isNotEmpty()) {
                            candidateUrls = merged
                            candidateIdx = candidateUrls.indexOf(currentUrl).coerceAtLeast(0)
                        }
                    }

                    if (currentToken.isNotEmpty()) {
                        persistConfigLocked()
                    }

                    if (wasOffline && watchedJobId.isNotEmpty()) {
                        try {
                            val watchObj = JSONObject().apply {
                                put("type", "watch")
                                put("job", watchedJobId)
                            }
                            webSocket.send(watchObj.toString())
                        } catch (_: Exception) {
                        }
                    }

                    startHeartbeatLocked()
                    emitStatusLocked()
                    updateForegroundNotification()
                    releaseWakeLock()
                }
                "notify" -> {
                    val notifyId = parsed?.optString("id", "") ?: ""
                    if (notifyId.isNotEmpty() && seenNotifyIds.contains(notifyId)) {
                        sendNotifyAckLocked(webSocket, notifyId)
                        return
                    }
                    if (!isAppActuallyInForeground()) {
                        if (notifyEnabledFlag && parsed != null) {
                            shouldShowBgNotify = true
                            notifyIdForAck = notifyId
                            notifyTitle = parsed.optString("title", "Moyu Agent").ifBlank { "Moyu Agent" }
                            notifyBody = parsed.optString("body", "")
                            notifyTaskId = parsed.optString("taskId", "")
                            notifySpaceId = parsed.optString("spaceId", "")
                        } else {
                            if (notifyId.isNotEmpty()) {
                                markNotifySeenLocked(notifyId)
                                sendNotifyAckLocked(webSocket, notifyId)
                            }
                            return
                        }
                    }
                }
            }
        }

        if (shouldShowBgNotify) {
            acquireShortWakeLock(6_000L)
            val delivered = showBackgroundNotification(notifyTitle, notifyBody, notifyTaskId, notifySpaceId)
            if (delivered && notifyIdForAck.isNotEmpty()) {
                synchronized(lock) {
                    markNotifySeenLocked(notifyIdForAck)
                    if (activeSocket === webSocket) {
                        sendNotifyAckLocked(webSocket, notifyIdForAck)
                    }
                }
            }
            return
        }

        eventListener?.onMessage(text)
    }

    private fun markNotifySeenLocked(notifyId: String) {
        if (notifyId.isEmpty()) return
        seenNotifyIds.add(notifyId)
        if (seenNotifyIds.size > 200) {
            val iter = seenNotifyIds.iterator()
            if (iter.hasNext()) {
                iter.next()
                iter.remove()
            }
        }
    }

    private fun sendNotifyAckLocked(webSocket: WebSocket, notifyId: String) {
        if (notifyId.isEmpty()) return
        try {
            val ackObj = JSONObject().apply {
                put("type", "notify:ack")
                put("ids", JSONArray().put(notifyId))
            }
            webSocket.send(ackObj.toString())
        } catch (_: Exception) {
        }
    }

    private fun handleSocketClosed(webSocket: WebSocket, code: Int, reason: String) {
        var shouldStopService = false
        var wasAuthedSnapshot = false
        synchronized(lock) {
            if (activeSocket !== webSocket) return
            activeSocket = null
            clearConnectTimerLocked()
            clearHeartbeatLocked()
            wasAuthedSnapshot = authedOnCurrentSocket

            if (intentionalClose) {
                status = "idle"
                emitStatusLocked(updateNotification = false)
                releaseWakeLock()
                return
            }

            if (code == 4002) {
                if (currentToken.isNotEmpty()) {
                    scheduleRetryLocked(currentUrl)
                }
                return
            }

            if (code == 4003 || (code == 4001 && currentToken.isNotEmpty() && !wasAuthedSnapshot)) {
                currentToken = ""
                currentPairKey = ""
                candidateUrls.clear()
                lastStateMessage = null
                status = "error"
                error = "授权已失效或已被电脑端撤销，请重新配对。"
                notice = ""
                clearPersistedConfig(applicationContext)
                emitStatusLocked(updateNotification = false)
                shouldStopService = true
            } else if ((code == 4001 && currentPairKey.isNotEmpty()) || (currentToken.isEmpty() && currentPairKey.isEmpty())) {
                currentToken = ""
                currentPairKey = ""
                lastStateMessage = null
                status = "error"
                error = "配对码无效或已过期，请在电脑端刷新后重试。"
                notice = ""
                emitStatusLocked(updateNotification = false)
                shouldStopService = true
            } else {
                scheduleRetryLocked(currentUrl)
                return
            }
        }

        eventListener?.onClosed(code, reason, wasAuthedSnapshot, false)
        releaseWakeLock()
        if (shouldStopService) {
            cancelAllAlarms()
            releaseWifiLock()
            try {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            } catch (_: Exception) {
            }
            stopSelf()
        }
    }

    private fun scheduleRetryLocked(lastUrl: String) {
        retryTask?.cancel(false)
        retryTask = null
        if (intentionalClose || currentToken.isEmpty() || candidateUrls.isEmpty()) return

        var targetUrl = lastUrl.ifEmpty { candidateUrls.first() }
        val hasMultiple = candidateUrls.size > 1
        if (hasMultiple) {
            candidateIdx = (candidateIdx + 1) % candidateUrls.size
            targetUrl = candidateUrls[candidateIdx]
        }
        retryAttempt = (retryAttempt + 1).coerceAtMost(5)
        val fastSwitch = hasMultiple && retryAttempt < candidateUrls.size
        val delayMs = if (fastSwitch) {
            400L
        } else {
            (2000.0 * Math.pow(1.6, (retryAttempt - 1).toDouble())).toLong().coerceAtMost(15000L)
        }
        status = "reconnecting"
        notice = if (fastSwitch) {
            "正在切换备用地址重连…"
        } else {
            "连接中断，${Math.max(1L, Math.round(delayMs / 1000.0))} 秒后自动重连…"
        }
        emitStatusLocked()
        updateForegroundNotification()
        releaseWakeLock()

        val nextUrl = targetUrl
        currentUrl = nextUrl
        retryTask = scheduler.schedule({
            synchronized(lock) {
                if (intentionalClose || currentToken.isEmpty()) return@schedule
                openSocketLocked(nextUrl)
            }
        }, delayMs, TimeUnit.MILLISECONDS)
        // Backup wakeup alarm so reconnect still fires if CPU enters Doze/sleep
        scheduleRetryAlarm(delayMs + 1500L)
    }

    private fun startHeartbeatLocked() {
        clearHeartbeatLocked()
        heartbeatTask = scheduler.scheduleAtFixedRate({
            synchronized(lock) {
                if (intentionalClose || status != "connected" || activeSocket == null) return@scheduleAtFixedRate
                sendPingLocked(PONG_TIMEOUT_MS)
            }
        }, HEARTBEAT_INTERVAL_MS, HEARTBEAT_INTERVAL_MS, TimeUnit.MILLISECONDS)
        scheduleHeartbeatAlarm()
    }

    private fun handleHeartbeatTimeoutLocked(ws: WebSocket) {
        if (activeSocket !== ws) return
        activeSocket = null
        try {
            ws.cancel()
        } catch (_: Exception) {
        }
        clearHeartbeatLocked()
        scheduleRetryLocked(currentUrl)
    }

    private fun schedulePongTimeoutLocked(ws: WebSocket, timeoutMs: Long) {
        pongTask?.cancel(false)
        pongTask = scheduler.schedule({
            synchronized(lock) {
                handleHeartbeatTimeoutLocked(ws)
            }
        }, timeoutMs, TimeUnit.MILLISECONDS)
    }

    private fun sendPingLocked(timeoutMs: Long) {
        val ws = activeSocket ?: return
        if (status != "connected") return
        val now = SystemClock.elapsedRealtime()
        if (awaitingPongSinceElapsedMs > 0L) {
            if (awaitingPongDeadlineElapsedMs in 1L..now) {
                handleHeartbeatTimeoutLocked(ws)
                return
            }
            val requestedDeadline = now + timeoutMs
            if (requestedDeadline < awaitingPongDeadlineElapsedMs) {
                awaitingPongDeadlineElapsedMs = requestedDeadline
                schedulePongTimeoutLocked(ws, timeoutMs)
            }
            return
        }
        acquireShortWakeLock(timeoutMs + 2000L)
        val sent = try {
            ws.send("{\"type\":\"ping\"}")
        } catch (_: Exception) {
            false
        }
        if (!sent) {
            handleHeartbeatTimeoutLocked(ws)
            return
        }
        awaitingPongSinceElapsedMs = now
        awaitingPongDeadlineElapsedMs = now + timeoutMs
        schedulePongTimeoutLocked(ws, timeoutMs)
    }

    private fun emitStatusLocked(updateNotification: Boolean = true) {
        val s = status
        val u = currentUrl
        val h = currentHostName
        val n = notice
        val e = error
        if (updateNotification) {
            updateForegroundNotification()
        }
        eventListener?.onStatusChanged(s, u, h, n, e)
    }

    private fun showBackgroundNotification(title: String, body: String, taskId: String, spaceId: String): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                return false
            }
        }
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) {
            return false
        }
        ensureChannels()

        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (taskId.isNotEmpty()) putExtra(EXTRA_TASK_ID, taskId)
            if (spaceId.isNotEmpty()) putExtra(EXTRA_SPACE_ID, spaceId)
        }

        val notifyId = NEXT_MSG_NOTIFY_ID.incrementAndGet()
        val pendingFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        } else {
            PendingIntent.FLAG_UPDATE_CURRENT
        }
        val pendingIntent = PendingIntent.getActivity(this, notifyId, launchIntent, pendingFlags)

        val notification = NotificationCompat.Builder(this, MSG_CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setWhen(System.currentTimeMillis())
            .setShowWhen(true)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .build()

        return try {
            NotificationManagerCompat.from(this).notify(notifyId, notification)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    private fun persistConfigLocked() {
        try {
            val arr = JSONArray()
            candidateUrls.forEach { arr.put(it) }
            getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putString(KEY_URLS, arr.toString())
                .putString(KEY_TOKEN, currentToken)
                .putString(KEY_HOST_NAME, currentHostName)
                .putString(KEY_CLIENT_ID, currentClientId)
                .putString(KEY_DEVICE_NAME, currentDeviceName)
                .putString(KEY_PLATFORM, currentPlatform)
                .putBoolean(KEY_NOTIFY_ENABLED, notifyEnabledFlag)
                .apply()
        } catch (_: Exception) {
        }
    }

    private fun persistNotifyEnabled(enabled: Boolean) {
        try {
            getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(KEY_NOTIFY_ENABLED, enabled)
                .apply()
        } catch (_: Exception) {
        }
    }

    private fun loadPersistedConfig(): ConnectConfig? {
        return try {
            val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val token = prefs.getString(KEY_TOKEN, "") ?: ""
            if (token.isEmpty()) return null
            val rawUrls = prefs.getString(KEY_URLS, "[]") ?: "[]"
            val arr = JSONArray(rawUrls)
            val urls = mutableListOf<String>()
            for (i in 0 until arr.length()) {
                val u = arr.optString(i, "").trim()
                if (u.isNotEmpty()) urls.add(u)
            }
            if (urls.isEmpty()) return null
            ConnectConfig(
                urls = urls,
                pairKey = "",
                token = token,
                hostName = prefs.getString(KEY_HOST_NAME, "") ?: "",
                clientId = prefs.getString(KEY_CLIENT_ID, "") ?: "",
                deviceName = prefs.getString(KEY_DEVICE_NAME, "Android 手机") ?: "Android 手机",
                platform = prefs.getString(KEY_PLATFORM, "android") ?: "android",
                notifyEnabled = prefs.getBoolean(KEY_NOTIFY_ENABLED, true)
            )
        } catch (_: Exception) {
            null
        }
    }
}
