package com.moyu.agent

import android.content.Context
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import java.io.File
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

data class ResolvedModelPaths(
    val senseVoiceModel: String,
    val senseVoiceTokens: String,
    val sileroVad: String,
    val pyannoteSeg: String,
    val speakerEmbedding: String
)

private data class ModelFileSpec(
    val relativePath: String,
    val repoPath: String,
    val expectedBytes: Long,
    val label: String
)

private data class ModelSpec(
    val id: String,
    val name: String,
    val description: String,
    val requiredFor: String,
    val files: List<ModelFileSpec>
)

class MeetingModelManager(private val context: Context) {
    companion object {
        private const val PREFS_NAME = "moyu_meeting_asr"
        private const val KEY_MIRROR = "model_mirror"
        private const val MIRROR_HF_CN = "hf-mirror"
        private const val MIRROR_HF = "huggingface"
        private const val MAX_REDIRECTS = 6

        private val MIRROR_BASES = mapOf(
            MIRROR_HF_CN to "https://hf-mirror.com",
            MIRROR_HF to "https://huggingface.co"
        )

        private val MODEL_SPECS = listOf(
            ModelSpec(
                id = "sense-voice",
                name = "SenseVoice 中文/多语识别 (int8)",
                description = "主力语音转文字模型，中英混杂会议准确率高，自带标点",
                requiredFor = "asr",
                files = listOf(
                    ModelFileSpec(
                        relativePath = "sense-voice/model.int8.onnx",
                        repoPath = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx",
                        expectedBytes = 239233841L,
                        label = "model.int8.onnx"
                    ),
                    ModelFileSpec(
                        relativePath = "sense-voice/tokens.txt",
                        repoPath = "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt",
                        expectedBytes = 315000L,
                        label = "tokens.txt"
                    )
                )
            ),
            ModelSpec(
                id = "silero-vad",
                name = "Silero VAD 语音活动检测",
                description = "实时静音切分与句子边界检测，支撑边录边出字",
                requiredFor = "asr",
                files = listOf(
                    ModelFileSpec(
                        relativePath = "silero-vad/silero_vad.onnx",
                        repoPath = "csukuangfj/vad/resolve/main/silero_vad.onnx",
                        expectedBytes = 1807522L,
                        label = "silero_vad.onnx"
                    )
                )
            ),
            ModelSpec(
                id = "pyannote-seg",
                name = "Pyannote 3.0 说话人分段",
                description = "检测多人会议中说话人切换边界（多人区分必需）",
                requiredFor = "diarization",
                files = listOf(
                    ModelFileSpec(
                        relativePath = "pyannote-seg/model.onnx",
                        repoPath = "csukuangfj/sherpa-onnx-pyannote-segmentation-3-0/resolve/main/model.onnx",
                        expectedBytes = 5992913L,
                        label = "model.onnx"
                    )
                )
            ),
            ModelSpec(
                id = "speaker-embedding",
                name = "3D-Speaker CAM++ 中文声纹",
                description = "提取说话人声纹特征向量并聚类区分不同发言人",
                requiredFor = "diarization",
                files = listOf(
                    ModelFileSpec(
                        relativePath = "speaker-embedding/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
                        repoPath = "csukuangfj/speaker-embedding-models/resolve/main/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx",
                        expectedBytes = 28281165L,
                        label = "3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
                    )
                )
            )
        )
    }

    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    private val modelsDir = File(context.filesDir, "meeting-models")
    private val downloading = AtomicBoolean(false)
    private val cancelRequested = AtomicBoolean(false)

    private fun getMirror(): String {
        val raw = prefs.getString(KEY_MIRROR, MIRROR_HF_CN) ?: MIRROR_HF_CN
        return if (MIRROR_BASES.containsKey(raw)) raw else MIRROR_HF_CN
    }

    fun setMirror(mirror: String): JSObject {
        val normalized = if (MIRROR_BASES.containsKey(mirror)) mirror else MIRROR_HF_CN
        prefs.edit().putString(KEY_MIRROR, normalized).apply()
        return getState()
    }

    private fun fileFor(spec: ModelFileSpec): File {
        return File(modelsDir, spec.relativePath)
    }

    private fun isFileValid(spec: ModelFileSpec): Boolean {
        val f = fileFor(spec)
        if (!f.exists() || !f.isFile) return false
        val minSize = (spec.expectedBytes * 0.5).toLong().coerceAtLeast(1024L)
        return f.length() >= minSize
    }

    private fun isModelDownloaded(spec: ModelSpec): Boolean {
        return spec.files.all { isFileValid(it) }
    }

    fun isReadyForAsr(): Boolean {
        return MODEL_SPECS.filter { it.requiredFor == "asr" }.all { isModelDownloaded(it) }
    }

    fun isReadyForDiarization(): Boolean {
        return MODEL_SPECS.all { isModelDownloaded(it) }
    }

    fun resolvePaths(): ResolvedModelPaths {
        return ResolvedModelPaths(
            senseVoiceModel = File(modelsDir, "sense-voice/model.int8.onnx").absolutePath,
            senseVoiceTokens = File(modelsDir, "sense-voice/tokens.txt").absolutePath,
            sileroVad = File(modelsDir, "silero-vad/silero_vad.onnx").absolutePath,
            pyannoteSeg = File(modelsDir, "pyannote-seg/model.onnx").absolutePath,
            speakerEmbedding = File(
                modelsDir,
                "speaker-embedding/3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx"
            ).absolutePath
        )
    }

    fun getState(): JSObject {
        val items = JSArray()
        var readyAsr = true
        var readyDiarization = true

        for (spec in MODEL_SPECS) {
            val done = isModelDownloaded(spec)
            if (spec.requiredFor == "asr" && !done) {
                readyAsr = false
                readyDiarization = false
            } else if (spec.requiredFor == "diarization" && !done) {
                readyDiarization = false
            }

            val filesArr = JSArray()
            var totalBytes = 0L
            for (f in spec.files) {
                filesArr.put(f.label)
                totalBytes += f.expectedBytes
            }

            val item = JSObject()
            item.put("id", spec.id)
            item.put("name", spec.name)
            item.put("description", spec.description)
            item.put("requiredFor", spec.requiredFor)
            item.put("totalBytes", totalBytes)
            item.put("downloaded", done)
            item.put("files", filesArr)
            items.put(item)
        }

        val state = JSObject()
        state.put("dir", modelsDir.absolutePath)
        state.put("mirror", getMirror())
        state.put("readyForAsr", readyAsr)
        state.put("readyForDiarization", readyDiarization)
        state.put("downloading", downloading.get())
        state.put("items", items)
        return state
    }

    fun cancelDownload() {
        cancelRequested.set(true)
    }

    fun deleteModels(modelIds: List<String>?): JSObject {
        if (downloading.get()) {
            throw IllegalStateException("模型正在下载中，请先取消下载")
        }
        val targets = if (modelIds.isNullOrEmpty()) {
            MODEL_SPECS
        } else {
            val idSet = modelIds.toSet()
            MODEL_SPECS.filter { idSet.contains(it.id) }
        }
        for (spec in targets) {
            val dir = File(modelsDir, spec.id)
            if (dir.exists()) {
                dir.deleteRecursively()
            }
        }
        return getState()
    }

    fun downloadModels(modelIds: List<String>?, onProgress: (JSObject) -> Unit): JSObject {
        if (!downloading.compareAndSet(false, true)) {
            throw IllegalStateException("已有模型下载任务正在进行")
        }
        cancelRequested.set(false)

        val selectedSpecs = if (modelIds.isNullOrEmpty()) {
            MODEL_SPECS
        } else {
            val idSet = modelIds.toSet()
            MODEL_SPECS.filter { idSet.contains(it.id) }
        }
        val pendingFiles = mutableListOf<Pair<ModelSpec, ModelFileSpec>>()
        for (spec in selectedSpecs) {
            for (fileSpec in spec.files) {
                if (!isFileValid(fileSpec)) {
                    pendingFiles.add(spec to fileSpec)
                }
            }
        }

        if (pendingFiles.isEmpty()) {
            downloading.set(false)
            return getState()
        }

        val mirrorBase = MIRROR_BASES[getMirror()] ?: "https://hf-mirror.com"
        val grandTotal = pendingFiles.sumOf { it.second.expectedBytes }.coerceAtLeast(1L)
        var completedBytes = 0L
        var lastModelId = pendingFiles.last().first.id
        var lastFileName = pendingFiles.last().second.label

        try {
            if (!modelsDir.exists() && !modelsDir.mkdirs()) {
                throw IllegalStateException("无法创建模型存储目录")
            }

            for ((spec, fileSpec) in pendingFiles) {
                if (cancelRequested.get()) {
                    emitProgress(onProgress, spec.id, fileSpec.label, 0L, fileSpec.expectedBytes, 0, "cancelled", null)
                    return getState()
                }
                lastModelId = spec.id
                lastFileName = fileSpec.label

                val targetFile = fileFor(fileSpec)
                val parent = targetFile.parentFile
                if (parent != null && !parent.exists() && !parent.mkdirs()) {
                    throw IllegalStateException("无法创建目录：${parent.name}")
                }
                val partFile = File(targetFile.absolutePath + ".part")
                if (partFile.exists()) {
                    partFile.delete()
                }

                val urlStr = "$mirrorBase/${fileSpec.repoPath}"
                var conn: HttpURLConnection? = null
                try {
                    conn = openWithRedirects(urlStr)
                    val code = conn.responseCode
                    if (code < 200 || code >= 300) {
                        throw IllegalStateException("下载 ${fileSpec.label} 失败，HTTP $code")
                    }
                    val contentLength = conn.contentLengthLong
                    val fileTotal = if (contentLength > 0L) contentLength else fileSpec.expectedBytes
                    var received = 0L
                    var lastEmitAt = 0L

                    conn.inputStream.use { input ->
                        FileOutputStream(partFile).use { output ->
                            val buffer = ByteArray(32 * 1024)
                            while (true) {
                                if (cancelRequested.get()) {
                                    output.flush()
                                    partFile.delete()
                                    val pct = ((completedBytes * 100.0) / grandTotal).toInt().coerceIn(0, 99)
                                    emitProgress(onProgress, spec.id, fileSpec.label, received, fileTotal, pct, "cancelled", null)
                                    return getState()
                                }
                                val read = input.read(buffer)
                                if (read == -1) break
                                output.write(buffer, 0, read)
                                received += read
                                val now = System.currentTimeMillis()
                                if (now - lastEmitAt >= 150L) {
                                    lastEmitAt = now
                                    val pct = (((completedBytes + received) * 100.0) / grandTotal)
                                        .toInt()
                                        .coerceIn(0, 99)
                                    emitProgress(onProgress, spec.id, fileSpec.label, received, fileTotal, pct, "downloading", null)
                                }
                            }
                            output.flush()
                        }
                    }

                    if (targetFile.exists()) {
                        targetFile.delete()
                    }
                    if (!partFile.renameTo(targetFile)) {
                        partFile.copyTo(targetFile, overwrite = true)
                        partFile.delete()
                    }
                    completedBytes += fileSpec.expectedBytes
                } catch (e: Exception) {
                    if (partFile.exists()) {
                        partFile.delete()
                    }
                    if (cancelRequested.get()) {
                        emitProgress(onProgress, spec.id, fileSpec.label, 0L, fileSpec.expectedBytes, 0, "cancelled", null)
                        return getState()
                    }
                    emitProgress(
                        onProgress,
                        spec.id,
                        fileSpec.label,
                        0L,
                        fileSpec.expectedBytes,
                        ((completedBytes * 100.0) / grandTotal).toInt().coerceIn(0, 99),
                        "error",
                        e.message ?: "下载失败"
                    )
                    throw e
                } finally {
                    conn?.disconnect()
                }
            }

            emitProgress(onProgress, lastModelId, lastFileName, grandTotal, grandTotal, 100, "done", null)
            return getState()
        } finally {
            downloading.set(false)
            cancelRequested.set(false)
        }
    }

    private fun openWithRedirects(initialUrl: String): HttpURLConnection {
        var currentUrl = initialUrl
        for (i in 0..MAX_REDIRECTS) {
            val conn = URL(currentUrl).openConnection() as HttpURLConnection
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 20_000
            conn.readTimeout = 60_000
            conn.setRequestProperty("User-Agent", "MoyuMobileAsr/1.0")
            val code = conn.responseCode
            if (code == HttpURLConnection.HTTP_MOVED_TEMP ||
                code == HttpURLConnection.HTTP_MOVED_PERM ||
                code == 303 || code == 307 || code == 308
            ) {
                val location = conn.getHeaderField("Location")
                val resolved = if (!location.isNullOrBlank()) URL(conn.url, location).toString() else ""
                conn.disconnect()
                if (resolved.isEmpty()) {
                    throw IllegalStateException("模型下载重定向地址为空")
                }
                currentUrl = resolved
                continue
            }
            return conn
        }
        throw IllegalStateException("模型下载重定向次数过多")
    }

    private fun emitProgress(
        onProgress: (JSObject) -> Unit,
        modelId: String,
        fileName: String,
        receivedBytes: Long,
        totalBytes: Long,
        overallPercent: Int,
        status: String,
        error: String?
    ) {
        val data = JSObject()
        data.put("modelId", modelId)
        data.put("fileName", fileName)
        data.put("receivedBytes", receivedBytes)
        data.put("totalBytes", totalBytes)
        data.put("overallPercent", overallPercent)
        data.put("status", status)
        if (error != null) {
            data.put("error", error)
        }
        onProgress(data)
    }
}
