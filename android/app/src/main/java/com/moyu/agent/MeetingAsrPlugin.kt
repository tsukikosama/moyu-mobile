package com.moyu.agent

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.provider.OpenableColumns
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
import java.io.File
import java.util.concurrent.Executors

@CapacitorPlugin(
    name = "MeetingAsr",
    permissions = [
        Permission(strings = [Manifest.permission.RECORD_AUDIO], alias = "microphone")
    ]
)
class MeetingAsrPlugin : Plugin() {
    private val downloadExecutor = Executors.newSingleThreadExecutor()
    private val workExecutor = Executors.newSingleThreadExecutor()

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
                    onMeter = { level, durationSec ->
                        val payload = JSObject()
                        payload.put("meetingId", meetingId)
                        payload.put("level", level)
                        payload.put("durationSec", durationSec)
                        notifyListeners("recordingMeter", payload)
                    },
                    onLiveCaption = { id, start, end, text, isFinal ->
                        val payload = JSObject()
                        payload.put("meetingId", meetingId)
                        payload.put("id", id)
                        payload.put("start", start)
                        payload.put("end", end)
                        payload.put("text", text)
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
                    runProcessingTask(meetingId, stopped.wavFile, true, numSpeakers)
                    return@execute
                }

                if (stopped.liveSegments.isEmpty() && stopped.durationSec >= 0.5) {
                    val res = JSObject()
                    res.put("status", "processing")
                    res.put("durationSec", stopped.durationSec)
                    res.put("audioPath", stopped.wavFile.absolutePath)
                    call.resolve(res)
                    runProcessingTask(meetingId, stopped.wavFile, false, numSpeakers)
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
                runProcessingTask(meetingId, decoded.wavFile, enableDiarization, numSpeakers)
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
            runProcessingTask(meetingId, wavFile, enableDiarization, numSpeakers)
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
        super.handleOnDestroy()
    }

    private fun runProcessingTask(
        meetingId: String,
        wavFile: File,
        enableDiarization: Boolean,
        numSpeakers: Int?
    ) {
        try {
            val paths = modelManager.resolvePaths()
            val result = engine.processWavFile(
                meetingId = meetingId,
                wavFile = wavFile,
                paths = paths,
                enableDiarization = enableDiarization,
                numSpeakers = numSpeakers,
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
            arr.put(obj)
        }
        return arr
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
