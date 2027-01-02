package com.moyu.agent

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "KeepAliveWs")
class KeepAliveWsPlugin : Plugin() {

    private val serviceListener = object : KeepAliveWsService.EventListener {
        override fun onStatusChanged(
            status: String,
            hostUrl: String,
            hostName: String,
            notice: String,
            error: String
        ) {
            val payload = JSObject().apply {
                put("status", status)
                put("hostUrl", hostUrl)
                put("hostName", hostName)
                put("notice", notice)
                put("error", error)
            }
            notifyListeners("wsStatus", payload)
        }

        override fun onMessage(data: String) {
            val payload = JSObject().apply {
                put("data", data)
            }
            notifyListeners("wsMessage", payload)
        }

        override fun onClosed(code: Int, reason: String, wasAuthed: Boolean, userInitiated: Boolean) {
            val payload = JSObject().apply {
                put("code", code)
                put("reason", reason)
                put("wasAuthed", wasAuthed)
                put("userInitiated", userInitiated)
            }
            notifyListeners("wsClose", payload)
        }
    }

    override fun load() {
        super.load()
        KeepAliveWsService.setEventListener(serviceListener)
    }

    override fun handleOnDestroy() {
        KeepAliveWsService.setEventListener(null)
        super.handleOnDestroy()
    }

    @PluginMethod
    fun connect(call: PluginCall) {
        val urlsArray = call.getArray("urls")
        val urls = mutableListOf<String>()
        if (urlsArray != null) {
            for (i in 0 until urlsArray.length()) {
                val item = urlsArray.optString(i, "").trim()
                if (item.isNotEmpty()) urls.add(item)
            }
        }
        val singleUrl = call.getString("url", "")?.trim() ?: ""
        if (singleUrl.isNotEmpty() && !urls.contains(singleUrl)) {
            urls.add(0, singleUrl)
        }
        if (urls.isEmpty()) {
            call.reject("Missing server url")
            return
        }

        val config = KeepAliveWsService.ConnectConfig(
            urls = urls,
            pairKey = call.getString("pairKey", "") ?: "",
            token = call.getString("token", "") ?: "",
            hostName = call.getString("hostName", "") ?: "",
            clientId = call.getString("clientId", "") ?: "",
            deviceName = call.getString("deviceName", "Android 手机") ?: "Android 手机",
            platform = call.getString("platform", "android") ?: "android",
            notifyEnabled = call.getBoolean("notifyEnabled", true) ?: true
        )

        try {
            KeepAliveWsService.startAndConnect(context, config)
            val result = JSObject().apply { put("started", true) }
            call.resolve(result)
        } catch (e: Exception) {
            call.reject("Failed to start keep-alive service: ${e.message}", e)
        }
    }

    @PluginMethod
    fun disconnect(call: PluginCall) {
        KeepAliveWsService.disconnect(context)
        call.resolve()
    }

    @PluginMethod
    fun reconnectNow(call: PluginCall) {
        KeepAliveWsService.reconnectNow()
        call.resolve()
    }

    @PluginMethod
    fun send(call: PluginCall) {
        val data = call.getString("data")
        if (data == null) {
            call.reject("Missing data")
            return
        }
        val ok = KeepAliveWsService.sendText(data)
        val result = JSObject().apply { put("ok", ok) }
        call.resolve(result)
    }

    @PluginMethod
    fun watchJob(call: PluginCall) {
        val jobId = call.getString("jobId", "") ?: ""
        KeepAliveWsService.setWatchedJob(jobId)
        call.resolve()
    }

    @PluginMethod
    fun setAppForeground(call: PluginCall) {
        val foreground = call.getBoolean("foreground", true) ?: true
        KeepAliveWsService.setAppForeground(foreground)
        call.resolve()
    }

    @PluginMethod
    fun setNotifyEnabled(call: PluginCall) {
        val enabled = call.getBoolean("enabled", true) ?: true
        KeepAliveWsService.setNotifyEnabled(enabled)
        call.resolve()
    }

    @PluginMethod
    fun getSnapshot(call: PluginCall) {
        val snap = KeepAliveWsService.getSnapshot()
        val result = JSObject().apply {
            put("running", snap.running)
            put("status", snap.status)
            put("hostUrl", snap.hostUrl)
            put("hostName", snap.hostName)
            put("notice", snap.notice)
            put("error", snap.error)
            put("authed", snap.authed)
            if (snap.lastStateMessage != null) {
                put("lastStateMessage", snap.lastStateMessage)
            }
        }
        call.resolve(result)
    }

    @PluginMethod
    fun isIgnoringBatteryOptimizations(call: PluginCall) {
        val ignoring = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
            pm?.isIgnoringBatteryOptimizations(context.packageName) ?: false
        } else {
            true
        }
        val result = JSObject().apply { put("ignoring", ignoring) }
        call.resolve(result)
    }

    @SuppressLint("BatteryLife")
    @PluginMethod
    fun requestIgnoreBatteryOptimizations(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            val result = JSObject().apply { put("requested", false); put("ignoring", true) }
            call.resolve(result)
            return
        }
        val pm = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (pm?.isIgnoringBatteryOptimizations(context.packageName) == true) {
            val result = JSObject().apply { put("requested", false); put("ignoring", true) }
            call.resolve(result)
            return
        }
        try {
            val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            val result = JSObject().apply { put("requested", true); put("ignoring", false) }
            call.resolve(result)
        } catch (_: Exception) {
            try {
                val fallback = Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                context.startActivity(fallback)
                val result = JSObject().apply { put("requested", true); put("ignoring", false) }
                call.resolve(result)
            } catch (e: Exception) {
                call.reject("Unable to open battery optimization settings: ${e.message}", e)
            }
        }
    }
}
