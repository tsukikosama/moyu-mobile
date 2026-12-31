package com.moyu.agent

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.Executors

@CapacitorPlugin(
    name = "MeetingAsr",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone"),
        Permission(
            strings = [
                Manifest.permission.READ_EXTERNAL_STORAGE,
                Manifest.permission.WRITE_EXTERNAL_STORAGE
            ],
            alias = "storage"
        )
    ]
)
class MeetingAsrPlugin : Plugin() {
    private val downloadExecutor = Executors.newSingleThreadExecutor()
    private val workExecutor = Executors.newSingleThreadExecutor()
    private val translateExecutor = Executors.newFixedThreadPool(2)

    @Volatile
    private var preferredTranslateProvider = 0

    private lateinit var modelManager: MeetingModelManager
    private lateinit var engine: MeetingAudioEngine

    override fun load() {
        super.load()
        modelManager = MeetingModelManager(context)
        engine = MeetingAudioEngine(context)
    }

    private fun setKeepScreenOn(on: Boolean) {
        val act = activity ?: return
        act.runOnUiThread {
            if (on) {
                act.window?.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } else {
                act.window?.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
    }

    @PluginMethod
    fun getModelsState(call: PluginCall) {
        call.resolve(modelManager.getState())
    }

    @PluginMethod
    fun setModelMirror(call: PluginCall) {
        val mirror = call.getString("mirror", "hf-mirror") ?: "hf-mirror"
        call.resolve(modelManager.setMirror(mirror))
    }

    @PluginMethod
    fun downloadModels(call: PluginCall) {
        val rawIds = call.getArray("modelIds")
        val modelIds = parseStringList(rawIds)
        downloadExecutor.execute {
            try {
                val state = modelManager.downloadModels(modelIds) { progress ->
                    notifyListeners("modelProgress", progress)
                }
                call.resolve(state)
            } catch (e: Exception) {
                call.reject(e.message ?: "模型下载失败")
            }
        }
    }

    @PluginMethod
    fun cancelModelDownload(call: PluginCall) {
        modelManager.cancelDownload()
        call.resolve()
    }

    @PluginMethod
    fun deleteModels(call: PluginCall) {
        val rawIds = call.getArray("modelIds")
        val modelIds = parseStringList(rawIds)
        try {
            call.resolve(modelManager.deleteModels(modelIds))
        } catch (e: Exception) {
            call.reject(e.message ?: "删除模型失败")
        }
    }

    @PluginMethod
    fun requestSharedStoragePermission(call: PluginCall) {
        if (modelManager.hasSharedStorageAccess()) {
            resolveStoragePermissionResult(call, openedSettings = false)
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                val appIntent = Intent(
                    Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                    Uri.parse("package:${context.packageName}")
                )
                startActivityForResult(call, appIntent, "manageStorageCallback")
            } catch (_: Exception) {
                try {
                    val fallbackIntent = Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION)
                    startActivityForResult(call, fallbackIntent, "manageStorageCallback")
                } catch (e: Exception) {
                    call.reject(e.message ?: "无法打开文件访问权限设置")
                }
            }
            return
        }
        requestPermissionForAlias("storage", call, "storagePermsCallback")
    }

    @ActivityCallback
    private fun manageStorageCallback(call: PluginCall, result: ActivityResult) {
        resolveStoragePermissionResult(call, openedSettings = true)
    }

    @PermissionCallback
    private fun storagePermsCallback(call: PluginCall) {
        resolveStoragePermissionResult(call, openedSettings = false)
    }

    private fun resolveStoragePermissionResult(call: PluginCall, openedSettings: Boolean) {
        downloadExecutor.execute {
            val granted = modelManager.hasSharedStorageAccess()
            var migratedCount = 0
            var cleanedCount = 0
            if (granted && modelManager.hasPrivateModels() && !modelManager.isBusy()) {
                try {
                    val mig = modelManager.migratePrivateModelsToShared()
                    migratedCount = mig.migratedCount
                    cleanedCount = mig.cleanedCount
                } catch (_: Exception) {
                    // Permission grant itself still succeeds; user can retry migration manually
                }
            }
            val res = JSObject()
            res.put("granted", granted)
            res.put("openedSettings", openedSettings)
            res.put("migratedCount", migratedCount)
            res.put("cleanedCount", cleanedCount)
            res.put("state", modelManager.getState())
            call.resolve(res)
        }
    }

    @PluginMethod
    fun migrateModelsToShared(call: PluginCall) {
        downloadExecutor.execute {
            try {
                val mig = modelManager.migratePrivateModelsToShared()
                val res = JSObject()
                res.put("migratedCount", mig.migratedCount)
                res.put("cleanedCount", mig.cleanedCount)
                res.put("state", mig.state)
                call.resolve(res)
            } catch (e: Exception) {
                call.reject(e.message ?: "迁移模型失败")
            }
        }
    }

    @PluginMethod
    fun importModelsFromFolder(call: PluginCall) {
        if (modelManager.isBusy()) {
            call.reject("模型正在下载或迁移中，请稍候")
            return
        }
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        startActivityForResult(call, intent, "pickModelFolderCallback")
    }

    @ActivityCallback
    private fun pickModelFolderCallback(call: PluginCall, result: ActivityResult) {
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            val res = JSObject()
            res.put("canceled", true)
            res.put("importedCount", 0)
            res.put("skippedCount", 0)
            res.put("state", modelManager.getState())
            call.resolve(res)
            return
        }
        downloadExecutor.execute {
            try {
                val imported = modelManager.importModelsFromTreeUri(uri)
                val res = JSObject()
                res.put("canceled", false)
                res.put("importedCount", imported.importedCount)
                res.put("skippedCount", imported.skippedCount)
                res.put("state", imported.state)
                call.resolve(res)
            } catch (e: Exception) {
                call.reject(e.message ?: "导入模型失败")
            }
        }
    }

    @PluginMethod
    fun checkMicPermission(call: PluginCall) {
        val res = JSObject()
        res.put("granted", getPermissionState("microphone") == PermissionState.GRANTED)
        call.resolve(res)
    }

    @PluginMethod
    fun requestMicPermission(call: PluginCall) {
        if (getPermissionState("microphone") == PermissionState.GRANTED) {
            val res = JSObject()
            res.put("granted", true)
            call.resolve(res)
            return
        }
        requestPermissionForAlias("microphone", call, "micPermsCallback")
    }

    @PermissionCallback
    private fun micPermsCallback(call: PluginCall) {
        val res = JSObject()
        res.put("granted", getPermissionState("microphone") == PermissionState.GRANTED)
        call.resolve(res)
    }

    @PluginMethod
    fun startRecording(call: PluginCall) {
        val meetingId = call.getString("meetingId", "")?.trim() ?: ""
        val language = call.getString("language", "auto") ?: "auto"
        if (meetingId.isEmpty()) {
            call.reject("缺少 meetingId")
            return
        }
        if (getPermissionState("microphone") != PermissionState.GRANTED) {
            call.reject("MIC_PERMISSION_DENIED")
            return
        }
        if (!modelManager.isReadyForAsr()) {
            call.reject("请先下载基础语音识别模型")
            return
        }

        workExecutor.execute {
            try {
                val paths = modelManager.resolvePaths()
                setKeepScreenOn(true)
                engine.startRecording(
                    meetingId = meetingId,
                    paths = paths,
                    language = language,
                    onMeter = { level, durationSec ->
                        val payload = JSObject()
                        payload.put("meetingId", meetingId)
                        payload.put("level", level)
                        payload.put("durationSec", durationSec)
                        notifyListeners("recordingMeter", payload)
                    },
                    onLiveCaption = { id, start, end, text, lang, isFinal ->
                        val payload = JSObject()
                        payload.put("meetingId", meetingId)
                        payload.put("id", id)
                        payload.put("start", start)
                        payload.put("end", end)
                        payload.put("text", text)
                        payload.put("lang", lang)
                        payload.put("isFinal", isFinal)
                        notifyListeners("liveCaption", payload)
                    },
                    onError = { message ->
                        emitProcessError(meetingId, message)
                    }
                )
                val res = JSObject()
                res.put("ok", true)
                res.put("meetingId", meetingId)
                call.resolve(res)
            } catch (e: Exception) {
                setKeepScreenOn(false)
                call.reject(e.message ?: "启动录音失败")
            }
        }
    }

    @PluginMethod
    fun stopRecording(call: PluginCall) {
        val meetingId = call.getString("meetingId", "")?.trim() ?: ""
        val enableDiarization = call.getBoolean("enableDiarization", false) ?: false
        val numSpeakers = call.getInt("numSpeakers")
        val language = call.getString("language", "auto") ?: "auto"

        if (meetingId.isEmpty()) {
            call.reject("缺少 meetingId")
            return
        }

        workExecutor.execute {
            try {
                val stopped = engine.stopRecording(meetingId)
                val canDiarize = enableDiarization && modelManager.isReadyForDiarization()

                if (canDiarize) {
                    val res = JSObject()
                    res.put("status", "processing")
                    res.put("durationSec", stopped.durationSec)
                    res.put("audioPath", stopped.wavFile.absolutePath)
                    call.resolve(res)
                    runProcessingTask(meetingId, stopped.wavFile, true, numSpeakers, language)
                    return@execute
                }

                if (stopped.liveSegments.isEmpty() && stopped.durationSec >= 0.5) {
                    val res = JSObject()
                    res.put("status", "processing")
                    res.put("durationSec", stopped.durationSec)
                    res.put("audioPath", stopped.wavFile.absolutePath)
                    call.resolve(res)
                    runProcessingTask(meetingId, stopped.wavFile, false, numSpeakers, language)
                    return@execute
                }

                setKeepScreenOn(false)
                val segArr = segmentsToJsArray(stopped.liveSegments)
                val spkArr = JSArray()
                if (stopped.liveSegments.isNotEmpty()) {
                    spkArr.put("0")
                }
                val res = JSObject()
                res.put("status", "ready")
                res.put("durationSec", stopped.durationSec)
                res.put("audioPath", stopped.wavFile.absolutePath)
                res.put("segments", segArr)
                res.put("speakerIds", spkArr)
                call.resolve(res)
            } catch (e: Exception) {
                setKeepScreenOn(false)
                call.reject(e.message ?: "停止录音失败")
            }
        }
    }

    @PluginMethod
    fun cancelRecording(call: PluginCall) {
        val meetingId = call.getString("meetingId", "")?.trim() ?: ""
        workExecutor.execute {
            try {
                if (meetingId.isNotEmpty()) {
                    engine.cancelRecording(meetingId)
                }
                setKeepScreenOn(false)
                call.resolve()
            } catch (e: Exception) {
                setKeepScreenOn(false)
                call.reject(e.message ?: "取消录音失败")
            }
        }
    }

    @PluginMethod
    fun pickAndImportAudio(call: PluginCall) {
        val meetingId = call.getString("meetingId", "")?.trim() ?: ""
        val enableDiarization = call.getBoolean("enableDiarization", false) ?: false
        if (meetingId.isEmpty()) {
            call.reject("缺少 meetingId")
            return
        }
        if (!modelManager.isReadyForAsr()) {
            call.reject("请先下载基础语音识别模型")
            return
        }
        if (enableDiarization && !modelManager.isReadyForDiarization()) {
            call.reject("开启多人声纹区分前，请先下载声纹模型")
            return
        }
        if (engine.isRecording()) {
            call.reject("请先停止当前录音后再导入音频")
            return
        }

        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
            addCategory(Intent.CATEGORY_OPENABLE)
            type = "audio/*"
            putExtra(
                Intent.EXTRA_MIME_TYPES,
                arrayOf(
                    "audio/*",
                    "application/ogg"
                )
            )
        }
        startActivityForResult(call, intent, "pickAudioCallback")
    }

    @ActivityCallback
    private fun pickAudioCallback(call: PluginCall, result: ActivityResult) {
        if (result.resultCode != Activity.RESULT_OK || result.data?.data == null) {
            val res = JSObject()
            res.put("canceled", true)
            call.resolve(res)
            return
        }

        val uri = result.data!!.data!!
        val meetingId = call.getString("meetingId", "")?.trim() ?: ""
        val enableDiarization = call.getBoolean("enableDiarization", false) ?: false
        val numSpeakers = call.getInt("numSpeakers")
        val language = call.getString("language", "auto") ?: "auto"
        val fileName = resolveDisplayName(uri) ?: "导入音频"

        val res = JSObject()
        res.put("canceled", false)
        res.put("fileName", fileName)
        call.resolve(res)

        workExecutor.execute {
            setKeepScreenOn(true)
            try {
                emitJobProgress(meetingId, "loading", 2, "正在解码音频文件...")
                val decoded = engine.decodeUriToWav16kMono(uri, meetingId)
                runProcessingTask(meetingId, decoded.wavFile, enableDiarization, numSpeakers, language)
            } catch (e: Exception) {
                setKeepScreenOn(false)
                emitProcessError(meetingId, e.message ?: "音频导入或解码失败")
            }
        }
    }

    @PluginMethod
    fun reprocessMeeting(call: PluginCall) {
        val meetingId = call.getString("meetingId", "")?.trim() ?: ""
        val enableDiarization = call.getBoolean("enableDiarization", false) ?: false
        val numSpeakers = call.getInt("numSpeakers")
        val language = call.getString("language", "auto") ?: "auto"

        if (meetingId.isEmpty()) {
            call.reject("缺少 meetingId")
            return
        }
        if (!modelManager.isReadyForAsr()) {
            call.reject("请先下载基础语音识别模型")
            return
        }
        if (enableDiarization && !modelManager.isReadyForDiarization()) {
            call.reject("开启多人声纹区分前，请先下载声纹模型")
            return
        }
        val wavFile = engine.wavFileFor(meetingId)
        if (!wavFile.exists()) {
            call.reject("未找到本地原始录音文件")
            return
        }

        val res = JSObject()
        res.put("status", "processing")
        call.resolve(res)

        workExecutor.execute {
            setKeepScreenOn(true)
            runProcessingTask(meetingId, wavFile, enableDiarization, numSpeakers, language)
        }
    }

    @PluginMethod
    fun translateText(call: PluginCall) {
        val text = call.getString("text", "")?.trim() ?: ""
        val sourceLang = call.getString("sourceLang", "auto")?.trim()?.lowercase() ?: "auto"
        val targetLang = call.getString("targetLang", "zh")?.trim()?.lowercase() ?: "zh"

        if (text.isEmpty()) {
            val res = JSObject()
            res.put("translatedText", "")
            res.put("provider", "none")
            call.resolve(res)
            return
        }

        translateExecutor.execute {
            val providers = listOf("youdao", "google", "mymemory")
            val startIdx = preferredTranslateProvider.coerceIn(0, providers.lastIndex)
            for (offset in providers.indices) {
                val idx = (startIdx + offset) % providers.size
                val provider = providers[idx]
                try {
                    val translated = when (provider) {
                        "youdao" -> translateViaYoudao(text, sourceLang, targetLang)
                        "google" -> translateViaGoogle(text, sourceLang, targetLang)
                        else -> translateViaMyMemory(text, sourceLang, targetLang)
                    }
                    if (!translated.isNullOrBlank()) {
                        preferredTranslateProvider = idx
                        val res = JSObject()
                        res.put("translatedText", translated.trim())
                        res.put("provider", provider)
                        call.resolve(res)
                        return@execute
                    }
                } catch (_: Exception) {
                    // fallback to next provider
                }
            }
            call.reject("翻译服务暂不可用（请检查网络）")
        }
    }

    @PluginMethod
    fun deleteMeetingAudio(call: PluginCall) {
        val meetingId = call.getString("meetingId", "")?.trim() ?: ""
        val deleted = if (meetingId.isNotEmpty()) engine.deleteAudio(meetingId) else false
        val res = JSObject()
        res.put("deleted", deleted)
        call.resolve(res)
    }

    @PluginMethod
    fun shareMarkdown(call: PluginCall) {
        val rawName = call.getString("fileName", "meeting-notes.md") ?: "meeting-notes.md"
        val content = call.getString("content", "") ?: ""
        if (content.isBlank()) {
            call.reject("导出内容为空")
            return
        }
        val safeName = rawName.replace(Regex("[^a-zA-Z0-9._\\-\\u4e00-\\u9fa5]"), "_")
            .let { if (it.endsWith(".md")) it else "$it.md" }
        try {
            val exportDir = File(context.filesDir, "meeting-exports")
            if (!exportDir.exists() && !exportDir.mkdirs()) {
                call.reject("无法创建导出目录")
                return
            }
            val file = File(exportDir, safeName)
            file.writeText(content, Charsets.UTF_8)
            val uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                file
            )
            val sendIntent = Intent(Intent.ACTION_SEND).apply {
                type = "text/markdown"
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_SUBJECT, safeName)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(sendIntent, "分享或保存会议纪要").apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(chooser)
            val res = JSObject()
            res.put("ok", true)
            call.resolve(res)
        } catch (e: Exception) {
            call.reject("分享失败：${e.message}")
        }
    }

    override fun handleOnDestroy() {
        modelManager.cancelDownload()
        engine.releaseAll()
        downloadExecutor.shutdownNow()
        workExecutor.shutdownNow()
        translateExecutor.shutdownNow()
        super.handleOnDestroy()
    }

    private fun runProcessingTask(
        meetingId: String,
        wavFile: File,
        enableDiarization: Boolean,
        numSpeakers: Int?,
        language: String = "auto"
    ) {
        try {
            val paths = modelManager.resolvePaths()
            val result = engine.processWavFile(
                meetingId = meetingId,
                wavFile = wavFile,
                paths = paths,
                enableDiarization = enableDiarization,
                numSpeakers = numSpeakers,
                language = language,
                onProgress = { stage, percent, message ->
                    emitJobProgress(meetingId, stage, percent, message)
                }
            )
            emitJobProgress(meetingId, "done", 100, "识别完成")
            val payload = JSObject()
            payload.put("meetingId", meetingId)
            payload.put("durationSec", result.durationSec)
            payload.put("audioPath", result.audioPath)
            payload.put("segments", segmentsToJsArray(result.segments))
            val spkArr = JSArray()
            for (spk in result.speakerIds) {
                spkArr.put(spk)
            }
            payload.put("speakerIds", spkArr)
            notifyListeners("processComplete", payload)
        } catch (e: Exception) {
            emitProcessError(meetingId, e.message ?: "音频识别失败")
        } finally {
            setKeepScreenOn(false)
        }
    }

    private fun segmentsToJsArray(segments: List<NativeSegment>): JSArray {
        val arr = JSArray()
        for (seg in segments) {
            val obj = JSObject()
            obj.put("id", seg.id)
            obj.put("start", seg.start)
            obj.put("end", seg.end)
            obj.put("speakerId", seg.speakerId)
            obj.put("text", seg.text)
            obj.put("lang", seg.lang)
            arr.put(obj)
        }
        return arr
    }

    private fun httpGetText(urlStr: String): String {
        val conn = URL(urlStr).openConnection() as HttpURLConnection
        conn.requestMethod = "GET"
        conn.connectTimeout = 3500
        conn.readTimeout = 5000
        conn.setRequestProperty("User-Agent", "Mozilla/5.0 MoyuMobile/1.0")
        try {
            val code = conn.responseCode
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code")
            }
            return conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
        } finally {
            conn.disconnect()
        }
    }

    private fun inferTextLang(text: String): String {
        var hasKana = false
        var hasHangul = false
        var hasHan = false
        for (ch in text) {
            when (ch.code) {
                in 0x3040..0x30FF -> hasKana = true
                in 0xAC00..0xD7AF, in 0x1100..0x11FF -> hasHangul = true
                in 0x4E00..0x9FFF -> hasHan = true
            }
        }
        return when {
            hasKana -> "ja"
            hasHangul -> "ko"
            hasHan -> "zh-CN"
            else -> "en"
        }
    }

    private fun mapYoudaoPair(sourceLang: String, targetLang: String): String? {
        val src = if (sourceLang == "yue") "zh" else sourceLang
        val tgt = if (targetLang == "yue") "zh" else targetLang
        if (tgt == "zh") {
            return when (src) {
                "en" -> "EN2ZH_CN"
                "ja" -> "JA2ZH_CN"
                "ko" -> "KR2ZH_CN"
                "auto" -> "AUTO"
                else -> null
            }
        }
        if (src == "zh" || src == "auto") {
            return when (tgt) {
                "en" -> "ZH_CN2EN"
                "ja" -> "ZH_CN2JA"
                "ko" -> "ZH_CN2KR"
                else -> null
            }
        }
        return null
    }

    private fun translateViaYoudao(text: String, sourceLang: String, targetLang: String): String? {
        val pair = mapYoudaoPair(sourceLang, targetLang) ?: return null
        val encoded = URLEncoder.encode(text, "UTF-8")
        val url = "https://fanyi.youdao.com/translate?doctype=json&type=$pair&i=$encoded"
        val body = httpGetText(url)
        val root = JSONObject(body)
        if (root.optInt("errorCode", -1) != 0) return null
        val lines = root.optJSONArray("translateResult") ?: return null
        val sb = StringBuilder()
        for (i in 0 until lines.length()) {
            val row = lines.optJSONArray(i) ?: continue
            if (i > 0 && sb.isNotEmpty()) sb.append('\n')
            for (j in 0 until row.length()) {
                val seg = row.optJSONObject(j) ?: continue
                sb.append(seg.optString("tgt", ""))
            }
        }
        val out = sb.toString().trim()
        return out.ifEmpty { null }
    }

    private fun translateViaGoogle(text: String, sourceLang: String, targetLang: String): String? {
        val sl = when (sourceLang) {
            "zh", "yue" -> "zh-CN"
            "en", "ja", "ko" -> sourceLang
            else -> "auto"
        }
        val tl = when (targetLang) {
            "zh" -> "zh-CN"
            else -> targetLang
        }
        val encoded = URLEncoder.encode(text, "UTF-8")
        val url = "https://translate.googleapis.com/translate_a/single?client=gtx&sl=$sl&tl=$tl&dt=t&q=$encoded"
        val body = httpGetText(url)
        val root = JSONArray(body)
        val items = root.optJSONArray(0) ?: return null
        val sb = StringBuilder()
        for (i in 0 until items.length()) {
            val entry = items.optJSONArray(i) ?: continue
            sb.append(entry.optString(0, ""))
        }
        val out = sb.toString().trim()
        return out.ifEmpty { null }
    }

    private fun translateViaMyMemory(text: String, sourceLang: String, targetLang: String): String? {
        val sl = when (sourceLang) {
            "zh", "yue" -> "zh-CN"
            "en", "ja", "ko" -> sourceLang
            else -> inferTextLang(text)
        }
        val tl = when (targetLang) {
            "zh" -> "zh-CN"
            else -> targetLang
        }
        if (sl == tl) return null
        val encoded = URLEncoder.encode(text, "UTF-8")
        val pair = URLEncoder.encode("$sl|$tl", "UTF-8")
        val url = "https://api.mymemory.translated.net/get?q=$encoded&langpair=$pair"
        val body = httpGetText(url)
        val root = JSONObject(body)
        val responseData = root.optJSONObject("responseData") ?: return null
        val translated = responseData.optString("translatedText", "").trim()
        if (translated.isEmpty() || translated.contains("MYMEMORY WARNING", ignoreCase = true)) {
            return null
        }
        return translated
    }

    private fun emitJobProgress(meetingId: String, stage: String, percent: Int, message: String) {
        val data = JSObject()
        data.put("meetingId", meetingId)
        data.put("stage", stage)
        data.put("percent", percent)
        data.put("message", message)
        notifyListeners("jobProgress", data)
    }

    private fun emitProcessError(meetingId: String, error: String) {
        val data = JSObject()
        data.put("meetingId", meetingId)
        data.put("error", error)
        notifyListeners("processError", data)
    }

    private fun resolveDisplayName(uri: android.net.Uri): String? {
        return try {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)
                ?.use { cursor ->
                    if (cursor.moveToFirst()) {
                        val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                        if (idx >= 0) cursor.getString(idx) else null
                    } else null
                }
        } catch (_: Exception) {
            null
        }
    }

    private fun parseStringList(arr: JSArray?): List<String>? {
        if (arr == null || arr.length() == 0) return null
        val list = mutableListOf<String>()
        for (i in 0 until arr.length()) {
            val s = arr.optString(i, "")
            if (s.isNotBlank()) list.add(s)
        }
        return if (list.isEmpty()) null else list
    }
}
