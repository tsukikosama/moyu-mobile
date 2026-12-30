package com.moyu.agent

import android.annotation.SuppressLint
import android.content.Context
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaRecorder
import android.net.Uri
import com.k2fsa.sherpa.onnx.FastClusteringConfig
import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineSenseVoiceModelConfig
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarization
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationConfig
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationSegment
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationModelConfig
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationPyannoteModelConfig
import com.k2fsa.sherpa.onnx.SileroVadModelConfig
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import com.k2fsa.sherpa.onnx.Vad
import com.k2fsa.sherpa.onnx.VadModelConfig
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

data class NativeSegment(
    val id: String,
    val start: Double,
    val end: Double,
    val speakerId: String,
    val text: String,
    val lang: String = ""
)

private data class DecodedText(
    val text: String,
    val lang: String
)

data class RecordingStopResult(
    val wavFile: File,
    val durationSec: Double,
    val liveSegments: List<NativeSegment>
)

data class ProcessResult(
    val durationSec: Double,
    val audioPath: String,
    val segments: List<NativeSegment>,
    val speakerIds: List<String>
)

data class DecodeAudioResult(
    val wavFile: File,
    val durationSec: Double
)

private data class NormalizedTurn(
    var start: Double,
    var end: Double,
    val speakerId: String
)

class MeetingAudioEngine(private val context: Context) {
    companion object {
        const val SAMPLE_RATE = 16000
        private const val VAD_WINDOW_SIZE = 512
        private const val MAX_PREVIEW_SAMPLES = SAMPLE_RATE * 10
        private const val PRE_ROLL_WINDOWS = 8
        private val LANG_TAG_REGEX = Regex("<\\|(zh|en|ja|ko|yue)\\|>")
        private val TAG_REGEX = Regex("<\\|[^|]+\\|>")
        private val WS_REGEX = Regex("\\s+")
        private val POISON_PILL = ShortArray(0)
        private val ALLOWED_LANGS = setOf("auto", "zh", "en", "ja", "ko", "yue")
    }

    private val audioDir = File(context.filesDir, "meeting-audio")
    private val cpuThreads = Runtime.getRuntime().availableProcessors().coerceIn(2, 4)

    private val recognizerLock = Any()
    private var recognizer: OfflineRecognizer? = null
    private var recognizerKey: String = ""

    private var liveVad: Vad? = null
    private var liveVadPath: String = ""

    @Volatile
    private var activeMeetingId: String? = null
    private val recordingFlag = AtomicBoolean(false)
    private val cancelLiveFlag = AtomicBoolean(false)
    private val totalCapturedSamples = AtomicLong(0L)

    private var captureThread: Thread? = null
    private var asrThread: Thread? = null
    private var audioRecord: AudioRecord? = null
    private var currentWavFile: File? = null
    private var currentQueue: LinkedBlockingQueue<ShortArray>? = null
    private val liveFinalSegments = mutableListOf<NativeSegment>()

    fun ensureAudioDir(): File {
        if (!audioDir.exists() && !audioDir.mkdirs()) {
            throw IllegalStateException("无法创建音频目录")
        }
        return audioDir
    }

    fun wavFileFor(meetingId: String): File {
        val safe = meetingId.replace(Regex("[^a-zA-Z0-9._-]"), "_")
        return File(ensureAudioDir(), "$safe.wav")
    }

    fun isRecording(): Boolean = recordingFlag.get()

    fun stripSenseVoiceTags(raw: String): String {
        return raw.replace(TAG_REGEX, "").replace(WS_REGEX, " ").trim()
    }

    private fun normalizeLanguage(raw: String?): String {
        val cleaned = raw?.trim()?.lowercase() ?: "auto"
        return if (ALLOWED_LANGS.contains(cleaned)) cleaned else "auto"
    }

    private fun ensureRecognizer(paths: ResolvedModelPaths, language: String = "auto"): OfflineRecognizer {
        val lang = normalizeLanguage(language)
        synchronized(recognizerLock) {
            val key = "${paths.senseVoiceModel}|${paths.senseVoiceTokens}|$lang"
            val existing = recognizer
            if (existing != null && recognizerKey == key) {
                return existing
            }
            existing?.release()
            val config = OfflineRecognizerConfig(
                featConfig = FeatureConfig(sampleRate = SAMPLE_RATE, featureDim = 80),
                modelConfig = OfflineModelConfig(
                    senseVoice = OfflineSenseVoiceModelConfig(
                        model = paths.senseVoiceModel,
                        language = lang,
                        useInverseTextNormalization = true
                    ),
                    tokens = paths.senseVoiceTokens,
                    numThreads = cpuThreads,
                    provider = "cpu",
                    debug = false
                ),
                decodingMethod = "greedy_search"
            )
            val created = OfflineRecognizer(assetManager = null, config = config)
            recognizer = created
            recognizerKey = key
            return created
        }
    }

    private fun ensureLiveVad(sileroVadPath: String): Vad {
        val existing = liveVad
        if (existing != null && liveVadPath == sileroVadPath) {
            existing.reset()
            return existing
        }
        existing?.release()
        val config = VadModelConfig(
            sileroVadModelConfig = SileroVadModelConfig(
                model = sileroVadPath,
                threshold = 0.35f,
                minSilenceDuration = 0.35f,
                minSpeechDuration = 0.15f,
                windowSize = VAD_WINDOW_SIZE,
                maxSpeechDuration = 12f
            ),
            sampleRate = SAMPLE_RATE,
            numThreads = 1,
            provider = "cpu",
            debug = false
        )
        val created = Vad(assetManager = null, config = config)
        liveVad = created
        liveVadPath = sileroVadPath
        return created
    }

    private fun decodeSamples(rec: OfflineRecognizer, samples: FloatArray): DecodedText {
        if (samples.size < (SAMPLE_RATE * 0.15).toInt()) return DecodedText("", "")
        synchronized(recognizerLock) {
            val stream = rec.createStream()
            try {
                stream.acceptWaveform(samples, SAMPLE_RATE)
                rec.decode(stream)
                val result = rec.getResult(stream)
                val raw = result.text
                val lang = LANG_TAG_REGEX.find(raw)?.groupValues?.getOrNull(1) ?: ""
                return DecodedText(stripSenseVoiceTags(raw), lang)
            } finally {
                stream.release()
            }
        }
    }

    private fun createAudioRecord(): AudioRecord {
        val minBuf = AudioRecord.getMinBufferSize(
            SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        )
        val bufferSize = max(if (minBuf > 0) minBuf * 2 else 6400, 6400)
        val sources = listOf(MediaRecorder.AudioSource.MIC, MediaRecorder.AudioSource.VOICE_RECOGNITION)
        for (source in sources) {
            try {
                @SuppressLint("MissingPermission")
                val rec = AudioRecord(
                    source,
                    SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT,
                    bufferSize
                )
                if (rec.state == AudioRecord.STATE_INITIALIZED) {
                    return rec
                }
                rec.release()
            } catch (_: SecurityException) {
                throw SecurityException("缺少麦克风录音权限")
            } catch (_: Exception) {
                // try fallback source
            }
        }
        throw IllegalStateException("无法初始化手机麦克风录音器")
    }

    fun startRecording(
        meetingId: String,
        paths: ResolvedModelPaths,
        language: String = "auto",
        onMeter: (level: Double, durationSec: Double) -> Unit,
        onLiveCaption: (id: String, start: Double, end: Double, text: String, lang: String, isFinal: Boolean) -> Unit,
        onError: (message: String) -> Unit
    ) {
        if (recordingFlag.get()) {
            throw IllegalStateException("当前正在录音中")
        }

        val rec = ensureRecognizer(paths, language)
        val vad = ensureLiveVad(paths.sileroVad)
        val recorder = createAudioRecord()
        val wavFile = wavFileFor(meetingId)
        if (wavFile.exists()) {
            wavFile.delete()
        }

        val queue = LinkedBlockingQueue<ShortArray>(256)
        synchronized(liveFinalSegments) {
            liveFinalSegments.clear()
        }
        totalCapturedSamples.set(0L)
        cancelLiveFlag.set(false)
        recordingFlag.set(true)
        activeMeetingId = meetingId
        audioRecord = recorder
        currentWavFile = wavFile
        currentQueue = queue

        val fos = FileOutputStream(wavFile)
        val bos = BufferedOutputStream(fos, 16 * 1024)
        bos.write(ByteArray(44))
        bos.flush()

        try {
            recorder.startRecording()
        } catch (e: Exception) {
            bos.close()
            recorder.release()
            audioRecord = null
            recordingFlag.set(false)
            activeMeetingId = null
            wavFile.delete()
            throw IllegalStateException("启动录音失败：${e.message}")
        }

        val captureWorker = Thread {
            val readBuf = ShortArray(1024)
            val byteBuf = ByteBuffer.allocate(readBuf.size * 2).order(ByteOrder.LITTLE_ENDIAN)
            var lastMeterAt = 0L
            try {
                while (recordingFlag.get() && !cancelLiveFlag.get()) {
                    val count = recorder.read(readBuf, 0, readBuf.size)
                    if (count > 0) {
                        byteBuf.clear()
                        var sumSq = 0.0
                        for (i in 0 until count) {
                            val s = readBuf[i]
                            byteBuf.putShort(s)
                            val n = s / 32768.0
                            sumSq += n * n
                        }
                        bos.write(byteBuf.array(), 0, count * 2)
                        val total = totalCapturedSamples.addAndGet(count.toLong())

                        val chunk = readBuf.copyOf(count)
                        if (!queue.offer(chunk)) {
                            queue.poll()
                            queue.offer(chunk)
                        }

                        val now = System.currentTimeMillis()
                        if (now - lastMeterAt >= 90L) {
                            lastMeterAt = now
                            val rms = sqrt(sumSq / count)
                            val level = min(1.0, rms * 4.5)
                            onMeter(level, total.toDouble() / SAMPLE_RATE)
                        }
                    } else if (count < 0) {
                        break
                    }
                }
            } catch (e: Exception) {
                if (!cancelLiveFlag.get()) {
                    onError("录音中断：${e.message ?: "未知错误"}")
                }
            } finally {
                try {
                    bos.flush()
                    bos.close()
                } catch (_: Exception) {
                }
                if (!cancelLiveFlag.get()) {
                    patchWavHeader(wavFile, totalCapturedSamples.get() * 2L)
                }
                queue.offer(POISON_PILL)
            }
        }
        captureWorker.name = "MeetingCapture-$meetingId"

        val asrWorker = Thread {
            val pending = FloatArray(VAD_WINDOW_SIZE)
            var pendingLen = 0
            var totalFedSamples = 0L
            val preRoll = ArrayDeque<FloatArray>(PRE_ROLL_WINDOWS)
            var speakingBuffer = FloatArray(0)
            var speakingStartSample = 0L
            var silenceWindows = 0
            var wasSpeaking = false
            var lastPreviewAt = 0L
            var partialId = ""
            var seq = 0

            fun resetSpeakingState() {
                partialId = ""
                speakingBuffer = FloatArray(0)
                silenceWindows = 0
                wasSpeaking = false
            }

            fun drainVad() {
                while (!vad.empty()) {
                    val seg = vad.front()
                    vad.pop()
                    if (cancelLiveFlag.get()) continue
                    val decoded = decodeSamples(rec, seg.samples)
                    if (decoded.text.isEmpty()) continue
                    val start = seg.start.toDouble() / SAMPLE_RATE
                    val end = (seg.start + seg.samples.size).toDouble() / SAMPLE_RATE
                    val id = if (partialId.isNotEmpty()) partialId else "live-${++seq}"
                    resetSpeakingState()
                    synchronized(liveFinalSegments) {
                        liveFinalSegments.add(
                            NativeSegment(
                                id = id,
                                start = round2(start),
                                end = round2(end),
                                speakerId = "0",
                                text = decoded.text,
                                lang = decoded.lang
                            )
                        )
                    }
                    onLiveCaption(id, round2(start), round2(end), decoded.text, decoded.lang, true)
                }
            }

            fun processChunk(chunk: ShortArray) {
                for (s in chunk) {
                    pending[pendingLen++] = s / 32768f
                    if (pendingLen == VAD_WINDOW_SIZE) {
                        val window = pending.copyOf()
                        val windowStart = totalFedSamples
                        totalFedSamples += VAD_WINDOW_SIZE
                        pendingLen = 0

                        vad.acceptWaveform(window)
                        val detected = vad.isSpeechDetected()
                        if (detected) {
                            if (!wasSpeaking) {
                                wasSpeaking = true
                                val preRollSamples = preRoll.size * VAD_WINDOW_SIZE
                                speakingStartSample = max(0L, windowStart - preRollSamples.toLong())
                                speakingBuffer = FloatArray(0)
                                for (prev in preRoll) {
                                    speakingBuffer = appendFloatWithCap(speakingBuffer, prev, MAX_PREVIEW_SAMPLES)
                                }
                                preRoll.clear()
                                partialId = "live-${++seq}"
                            }
                            silenceWindows = 0
                            speakingBuffer = appendFloatWithCap(speakingBuffer, window, MAX_PREVIEW_SAMPLES)
                        } else if (wasSpeaking) {
                            silenceWindows++
                            speakingBuffer = appendFloatWithCap(speakingBuffer, window, MAX_PREVIEW_SAMPLES)
                        } else {
                            if (preRoll.size >= PRE_ROLL_WINDOWS) {
                                preRoll.removeFirst()
                            }
                            preRoll.addLast(window)
                        }
                        drainVad()

                        // Safety flush if speaker paused > ~1.1s and VAD has not emitted a segment yet
                        val silenceSec = (silenceWindows * VAD_WINDOW_SIZE).toDouble() / SAMPLE_RATE
                        if (wasSpeaking && silenceSec >= 1.1 && speakingBuffer.size >= (SAMPLE_RATE * 0.4).toInt()) {
                            val decoded = decodeSamples(rec, speakingBuffer)
                            if (decoded.text.isNotEmpty()) {
                                val id = if (partialId.isNotEmpty()) partialId else "live-${++seq}"
                                val start = speakingStartSample.toDouble() / SAMPLE_RATE
                                val end = (speakingStartSample + speakingBuffer.size).toDouble() / SAMPLE_RATE
                                synchronized(liveFinalSegments) {
                                    liveFinalSegments.add(
                                        NativeSegment(
                                            id = id,
                                            start = round2(start),
                                            end = round2(end),
                                            speakerId = "0",
                                            text = decoded.text,
                                            lang = decoded.lang
                                        )
                                    )
                                }
                                onLiveCaption(id, round2(start), round2(end), decoded.text, decoded.lang, true)
                            }
                            resetSpeakingState()
                        }
                    }
                }
            }

            try {
                while (true) {
                    val firstChunk = queue.poll(120, TimeUnit.MILLISECONDS) ?: continue
                    if (firstChunk === POISON_PILL) {
                        break
                    }
                    if (cancelLiveFlag.get()) {
                        continue
                    }

                    var sawPoison = false
                    processChunk(firstChunk)
                    while (!cancelLiveFlag.get()) {
                        val next = queue.poll() ?: break
                        if (next === POISON_PILL) {
                            sawPoison = true
                            break
                        }
                        processChunk(next)
                    }
                    if (sawPoison) {
                        break
                    }

                    val now = System.currentTimeMillis()
                    if (!cancelLiveFlag.get() &&
                        wasSpeaking &&
                        speakingBuffer.size >= (SAMPLE_RATE * 0.55).toInt() &&
                        now - lastPreviewAt >= 650L
                    ) {
                        lastPreviewAt = now
                        val decoded = decodeSamples(rec, speakingBuffer)
                        if (decoded.text.isNotEmpty()) {
                            val id = if (partialId.isNotEmpty()) partialId else "live-${++seq}"
                            val start = speakingStartSample.toDouble() / SAMPLE_RATE
                            val end = (speakingStartSample + speakingBuffer.size).toDouble() / SAMPLE_RATE
                            onLiveCaption(id, round2(start), round2(end), decoded.text, decoded.lang, false)
                        }
                    }
                }

                if (!cancelLiveFlag.get()) {
                    if (pendingLen > 0) {
                        val padded = FloatArray(VAD_WINDOW_SIZE)
                        System.arraycopy(pending, 0, padded, 0, pendingLen)
                        vad.acceptWaveform(padded)
                    }
                    vad.flush()
                    drainVad()
                    if (wasSpeaking && speakingBuffer.size >= (SAMPLE_RATE * 0.35).toInt()) {
                        val decoded = decodeSamples(rec, speakingBuffer)
                        if (decoded.text.isNotEmpty()) {
                            val id = if (partialId.isNotEmpty()) partialId else "live-${++seq}"
                            val start = speakingStartSample.toDouble() / SAMPLE_RATE
                            val end = (speakingStartSample + speakingBuffer.size).toDouble() / SAMPLE_RATE
                            synchronized(liveFinalSegments) {
                                liveFinalSegments.add(
                                    NativeSegment(
                                        id = id,
                                        start = round2(start),
                                        end = round2(end),
                                        speakerId = "0",
                                        text = decoded.text,
                                        lang = decoded.lang
                                    )
                                )
                            }
                            onLiveCaption(id, round2(start), round2(end), decoded.text, decoded.lang, true)
                        }
                    }
                }
            } catch (e: Exception) {
                if (!cancelLiveFlag.get()) {
                    onError("实时识别异常：${e.message ?: "未知错误"}")
                }
            } finally {
                try {
                    vad.reset()
                } catch (_: Exception) {
                }
            }
        }
        asrWorker.name = "MeetingLiveAsr-$meetingId"

        captureThread = captureWorker
        asrThread = asrWorker
        captureWorker.start()
        asrWorker.start()
    }

    fun stopRecording(meetingId: String): RecordingStopResult {
        if (!recordingFlag.get() && activeMeetingId != meetingId) {
            throw IllegalStateException("未找到正在进行的录音任务")
        }
        cancelLiveFlag.set(false)
        recordingFlag.set(false)
        try {
            audioRecord?.stop()
        } catch (_: Exception) {
        }
        try {
            captureThread?.join(5000L)
        } catch (_: InterruptedException) {
        }
        try {
            audioRecord?.release()
        } catch (_: Exception) {
        }
        audioRecord = null
        try {
            asrThread?.join(15000L)
        } catch (_: InterruptedException) {
        }

        val wavFile = currentWavFile ?: wavFileFor(meetingId)
        val durationSec = round2(totalCapturedSamples.get().toDouble() / SAMPLE_RATE)
        val finalSegs = synchronized(liveFinalSegments) { liveFinalSegments.toList() }

        captureThread = null
        asrThread = null
        currentQueue = null
        currentWavFile = null
        activeMeetingId = null

        return RecordingStopResult(
            wavFile = wavFile,
            durationSec = durationSec,
            liveSegments = finalSegs
        )
    }

    fun cancelRecording(meetingId: String) {
        cancelLiveFlag.set(true)
        recordingFlag.set(false)
        try {
            audioRecord?.stop()
        } catch (_: Exception) {
        }
        try {
            captureThread?.join(3000L)
        } catch (_: InterruptedException) {
        }
        try {
            audioRecord?.release()
        } catch (_: Exception) {
        }
        audioRecord = null
        currentQueue?.clear()
        currentQueue?.offer(POISON_PILL)
        try {
            asrThread?.join(3000L)
        } catch (_: InterruptedException) {
        }
        val wavFile = currentWavFile ?: wavFileFor(meetingId)
        if (wavFile.exists()) {
            wavFile.delete()
        }
        synchronized(liveFinalSegments) {
            liveFinalSegments.clear()
        }
        captureThread = null
        asrThread = null
        currentQueue = null
        currentWavFile = null
        activeMeetingId = null
    }

    fun processWavFile(
        meetingId: String,
        wavFile: File,
        paths: ResolvedModelPaths,
        enableDiarization: Boolean,
        numSpeakers: Int?,
        language: String = "auto",
        onProgress: (stage: String, percent: Int, message: String) -> Unit
    ): ProcessResult {
        onProgress("loading", 5, "正在读取音频与加载识别模型...")
        val samples = readWavPcm16Mono(wavFile)
        val durationSec = round2(samples.size.toDouble() / SAMPLE_RATE)
        if (durationSec < 0.2) {
            return ProcessResult(durationSec, wavFile.absolutePath, emptyList(), emptyList())
        }

        val rec = ensureRecognizer(paths, language)
        val turns: List<NormalizedTurn>

        if (enableDiarization) {
            onProgress("diarizing", 15, "正在分析说话人声纹（较长音频可能需要较长时间）...")
            val diarizerConfig = OfflineSpeakerDiarizationConfig(
                segmentation = OfflineSpeakerSegmentationModelConfig(
                    pyannote = OfflineSpeakerSegmentationPyannoteModelConfig(
                        model = paths.pyannoteSeg
                    ),
                    numThreads = cpuThreads,
                    debug = false,
                    provider = "cpu"
                ),
                embedding = SpeakerEmbeddingExtractorConfig(
                    model = paths.speakerEmbedding,
                    numThreads = cpuThreads,
                    debug = false,
                    provider = "cpu"
                ),
                clustering = FastClusteringConfig(
                    numClusters = if (numSpeakers != null && numSpeakers > 0) numSpeakers else -1,
                    threshold = 0.55f
                ),
                minDurationOn = 0.3f,
                minDurationOff = 0.4f
            )
            val diarizer = OfflineSpeakerDiarization(assetManager = null, config = diarizerConfig)
            val rawSegments: Array<OfflineSpeakerDiarizationSegment> = try {
                var lastPct = 15
                diarizer.processWithCallback(samples, { processed, total, _ ->
                    if (total > 0) {
                        val pct = 15 + ((processed.toDouble() / total) * 35.0).toInt()
                        if (pct >= lastPct + 3 || processed == total) {
                            lastPct = pct
                            onProgress("diarizing", pct.coerceIn(15, 50), "正在分析说话人声纹 ($pct%)...")
                        }
                    }
                    0
                }, 0L)
            } finally {
                diarizer.release()
            }
            turns = mergeAndSplitTurns(rawSegments)
            onProgress("transcribing", 52, "声纹分离完成（共 ${turns.size} 段），正在高精度转写...")
        } else {
            onProgress("transcribing", 22, "正在通过 VAD 切分语音片段...")
            val vadConfig = VadModelConfig(
                sileroVadModelConfig = SileroVadModelConfig(
                    model = paths.sileroVad,
                    threshold = 0.38f,
                    minSilenceDuration = 0.4f,
                    minSpeechDuration = 0.18f,
                    windowSize = VAD_WINDOW_SIZE,
                    maxSpeechDuration = 22f
                ),
                sampleRate = SAMPLE_RATE,
                numThreads = 1,
                provider = "cpu",
                debug = false
            )
            val fileVad = Vad(assetManager = null, config = vadConfig)
            val vadTurns = mutableListOf<NormalizedTurn>()
            try {
                var offset = 0
                while (offset < samples.size) {
                    val remaining = samples.size - offset
                    val slice = if (remaining >= VAD_WINDOW_SIZE) {
                        samples.copyOfRange(offset, offset + VAD_WINDOW_SIZE)
                    } else {
                        val padded = FloatArray(VAD_WINDOW_SIZE)
                        System.arraycopy(samples, offset, padded, 0, remaining)
                        padded
                    }
                    fileVad.acceptWaveform(slice)
                    while (!fileVad.empty()) {
                        val seg = fileVad.front()
                        fileVad.pop()
                        vadTurns.add(
                            NormalizedTurn(
                                start = seg.start.toDouble() / SAMPLE_RATE,
                                end = (seg.start + seg.samples.size).toDouble() / SAMPLE_RATE,
                                speakerId = "0"
                            )
                        )
                    }
                    offset += VAD_WINDOW_SIZE
                }
                fileVad.flush()
                while (!fileVad.empty()) {
                    val seg = fileVad.front()
                    fileVad.pop()
                    vadTurns.add(
                        NormalizedTurn(
                            start = seg.start.toDouble() / SAMPLE_RATE,
                            end = (seg.start + seg.samples.size).toDouble() / SAMPLE_RATE,
                            speakerId = "0"
                        )
                    )
                }
            } finally {
                fileVad.release()
            }
            turns = vadTurns
        }

        val segments = mutableListOf<NativeSegment>()
        val speakerSet = linkedSetOf<String>()
        val basePct = if (enableDiarization) 52 else 30
        val spanPct = 98 - basePct

        for (i in turns.indices) {
            val turn = turns[i]
            val startSample = max(0, floor((turn.start - 0.1) * SAMPLE_RATE).toInt())
            val endSample = min(samples.size, ceil((turn.end + 0.1) * SAMPLE_RATE).toInt())
            if (endSample > startSample) {
                val clip = samples.copyOfRange(startSample, endSample)
                val decoded = decodeSamples(rec, clip)
                if (decoded.text.isNotEmpty()) {
                    segments.add(
                        NativeSegment(
                            id = "$meetingId-seg-${segments.size + 1}",
                            start = round2(turn.start),
                            end = round2(turn.end),
                            speakerId = turn.speakerId,
                            text = decoded.text,
                            lang = decoded.lang
                        )
                    )
                    speakerSet.add(turn.speakerId)
                }
            }
            if (i % 2 == 0 || i == turns.lastIndex) {
                val pct = min(98, basePct + (((i + 1).toDouble() / max(1, turns.size)) * spanPct).toInt())
                onProgress("transcribing", pct, "正在转写第 ${i + 1}/${turns.size} 段...")
            }
        }

        val speakerIds = speakerSet.sortedBy { it.toIntOrNull() ?: Int.MAX_VALUE }
        return ProcessResult(
            durationSec = durationSec,
            audioPath = wavFile.absolutePath,
            segments = segments,
            speakerIds = speakerIds
        )
    }

    fun decodeUriToWav16kMono(uri: Uri, meetingId: String): DecodeAudioResult {
        val outWav = wavFileFor(meetingId)
        if (outWav.exists()) {
            outWav.delete()
        }

        val tempInput = File.createTempFile("moyu_import_", ".tmp", context.cacheDir)
        val extractor = MediaExtractor()
        var codec: MediaCodec? = null
        var wavOut: BufferedOutputStream? = null

        try {
            val inputStream = context.contentResolver.openInputStream(uri)
                ?: throw IllegalStateException("无法读取所选音频文件")
            inputStream.use { ins ->
                FileOutputStream(tempInput).use { fos ->
                    ins.copyTo(fos, 32 * 1024)
                }
            }

            FileInputStream(tempInput).use { fis ->
                extractor.setDataSource(fis.fd)
            }

            var trackIndex = -1
            var format: MediaFormat? = null
            var mime = ""
            for (i in 0 until extractor.trackCount) {
                val fmt = extractor.getTrackFormat(i)
                val m = fmt.getString(MediaFormat.KEY_MIME) ?: continue
                if (m.startsWith("audio/")) {
                    trackIndex = i
                    format = fmt
                    mime = m
                    break
                }
            }
            if (trackIndex < 0 || format == null) {
                throw IllegalStateException("所选文件中未找到音轨")
            }

            extractor.selectTrack(trackIndex)
            var srcSampleRate = format.getInteger(MediaFormat.KEY_SAMPLE_RATE)
            var srcChannels = format.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
            var isFloatPcm = false
            if (format.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                isFloatPcm = format.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
            }

            codec = MediaCodec.createDecoderByType(mime)
            codec.configure(format, null, null, 0)
            codec.start()

            wavOut = BufferedOutputStream(FileOutputStream(outWav), 16 * 1024)
            wavOut.write(ByteArray(44))
            val outByteBuf = ByteBuffer.allocate(8192).order(ByteOrder.LITTLE_ENDIAN)

            val bufferInfo = MediaCodec.BufferInfo()
            var sawInputEos = false
            var sawOutputEos = false
            var totalOutSamples = 0L
            var resamplePhase = 0.0
            var prevSample = 0f
            var hasPrev = false

            fun writeResampledMono(mono: FloatArray, monoLen: Int) {
                if (monoLen <= 0) return
                val step = srcSampleRate.toDouble() / SAMPLE_RATE.toDouble()
                if (srcSampleRate == SAMPLE_RATE) {
                    outByteBuf.clear()
                    var pos = 0
                    while (pos < monoLen) {
                        val take = min(monoLen - pos, outByteBuf.capacity() / 2)
                        outByteBuf.clear()
                        for (k in 0 until take) {
                            val v = (mono[pos + k].coerceIn(-1f, 1f) * 32767f).toInt().toShort()
                            outByteBuf.putShort(v)
                        }
                        wavOut?.write(outByteBuf.array(), 0, take * 2)
                        totalOutSamples += take
                        pos += take
                    }
                    return
                }

                // Streaming linear resampler to 16kHz
                var localIdx = resamplePhase
                outByteBuf.clear()
                var bufferedShorts = 0
                while (localIdx < monoLen) {
                    val i0 = floor(localIdx).toInt()
                    val frac = (localIdx - i0).toFloat()
                    val s0 = if (i0 < 0 && hasPrev) prevSample else mono[i0.coerceIn(0, monoLen - 1)]
                    val s1 = if (i0 + 1 < monoLen) mono[(i0 + 1).coerceIn(0, monoLen - 1)] else mono[monoLen - 1]
                    val interp = s0 + (s1 - s0) * frac
                    val v = (interp.coerceIn(-1f, 1f) * 32767f).toInt().toShort()
                    outByteBuf.putShort(v)
                    bufferedShorts++
                    totalOutSamples++
                    if (bufferedShorts == outByteBuf.capacity() / 2) {
                        wavOut?.write(outByteBuf.array(), 0, bufferedShorts * 2)
                        outByteBuf.clear()
                        bufferedShorts = 0
                    }
                    localIdx += step
                }
                if (bufferedShorts > 0) {
                    wavOut?.write(outByteBuf.array(), 0, bufferedShorts * 2)
                }
                resamplePhase = localIdx - monoLen
                prevSample = mono[monoLen - 1]
                hasPrev = true
            }

            while (!sawOutputEos) {
                if (!sawInputEos) {
                    val inIndex = codec.dequeueInputBuffer(10_000L)
                    if (inIndex >= 0) {
                        val inBuf = codec.getInputBuffer(inIndex)
                        if (inBuf != null) {
                            val sampleSize = extractor.readSampleData(inBuf, 0)
                            if (sampleSize < 0) {
                                codec.queueInputBuffer(
                                    inIndex,
                                    0,
                                    0,
                                    0L,
                                    MediaCodec.BUFFER_FLAG_END_OF_STREAM
                                )
                                sawInputEos = true
                            } else {
                                codec.queueInputBuffer(
                                    inIndex,
                                    0,
                                    sampleSize,
                                    extractor.sampleTime,
                                    0
                                )
                                extractor.advance()
                            }
                        }
                    }
                }

                val outIndex = codec.dequeueOutputBuffer(bufferInfo, 10_000L)
                when {
                    outIndex == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                        val outFmt = codec.outputFormat
                        if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                            srcSampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                        }
                        if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                            srcChannels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                        }
                        if (outFmt.containsKey(MediaFormat.KEY_PCM_ENCODING)) {
                            isFloatPcm = outFmt.getInteger(MediaFormat.KEY_PCM_ENCODING) == AudioFormat.ENCODING_PCM_FLOAT
                        }
                    }

                    outIndex >= 0 -> {
                        if (bufferInfo.size > 0) {
                            val outBuf = codec.getOutputBuffer(outIndex)
                            if (outBuf != null) {
                                outBuf.position(bufferInfo.offset)
                                outBuf.limit(bufferInfo.offset + bufferInfo.size)
                                outBuf.order(ByteOrder.LITTLE_ENDIAN)
                                val bytesPerSample = if (isFloatPcm) 4 else 2
                                val frameSize = bytesPerSample * max(1, srcChannels)
                                val frames = bufferInfo.size / frameSize
                                if (frames > 0) {
                                    val mono = FloatArray(frames)
                                    for (f in 0 until frames) {
                                        var sum = 0f
                                        for (ch in 0 until max(1, srcChannels)) {
                                            sum += if (isFloatPcm) {
                                                outBuf.float
                                            } else {
                                                outBuf.short / 32768f
                                            }
                                        }
                                        mono[f] = sum / max(1, srcChannels)
                                    }
                                    writeResampledMono(mono, frames)
                                }
                            }
                        }
                        codec.releaseOutputBuffer(outIndex, false)
                        if ((bufferInfo.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                            sawOutputEos = true
                        }
                    }
                }
            }

            wavOut?.flush()
            wavOut?.close()
            wavOut = null
            patchWavHeader(outWav, totalOutSamples * 2L)

            return DecodeAudioResult(
                wavFile = outWav,
                durationSec = round2(totalOutSamples.toDouble() / SAMPLE_RATE)
            )
        } catch (e: Exception) {
            if (outWav.exists()) {
                outWav.delete()
            }
            throw e
        } finally {
            try {
                wavOut?.close()
            } catch (_: Exception) {
            }
            try {
                codec?.stop()
            } catch (_: Exception) {
            }
            try {
                codec?.release()
            } catch (_: Exception) {
            }
            try {
                extractor.release()
            } catch (_: Exception) {
            }
            if (tempInput.exists()) {
                tempInput.delete()
            }
        }
    }

    fun deleteAudio(meetingId: String): Boolean {
        val file = wavFileFor(meetingId)
        return if (file.exists()) file.delete() else false
    }

    fun releaseAll() {
        cancelLiveFlag.set(true)
        recordingFlag.set(false)
        try {
            audioRecord?.stop()
        } catch (_: Exception) {
        }
        try {
            audioRecord?.release()
        } catch (_: Exception) {
        }
        audioRecord = null
        synchronized(recognizerLock) {
            try {
                recognizer?.release()
            } catch (_: Exception) {
            }
            recognizer = null
            recognizerKey = ""
        }
        try {
            liveVad?.release()
        } catch (_: Exception) {
        }
        liveVad = null
        liveVadPath = ""
    }

    private fun appendFloatWithCap(a: FloatArray, b: FloatArray, cap: Int): FloatArray {
        val combinedLen = a.size + b.size
        return if (combinedLen <= cap) {
            val out = FloatArray(combinedLen)
            System.arraycopy(a, 0, out, 0, a.size)
            System.arraycopy(b, 0, out, a.size, b.size)
            out
        } else {
            val drop = combinedLen - cap
            val out = FloatArray(cap)
            if (drop < a.size) {
                val keepA = a.size - drop
                System.arraycopy(a, drop, out, 0, keepA)
                System.arraycopy(b, 0, out, keepA, b.size)
            } else {
                val dropB = drop - a.size
                System.arraycopy(b, dropB, out, 0, cap)
            }
            out
        }
    }

    private fun mergeAndSplitTurns(raw: Array<OfflineSpeakerDiarizationSegment>): List<NormalizedTurn> {
        val sorted = raw
            .filter { it.start.isFinite() && it.end.isFinite() && it.end - it.start >= 0.2f }
            .sortedBy { it.start }

        val merged = mutableListOf<NormalizedTurn>()
        for (seg in sorted) {
            val spk = seg.speaker.toString()
            val start = seg.start.toDouble()
            val end = seg.end.toDouble()
            val prev = merged.lastOrNull()
            if (prev != null &&
                prev.speakerId == spk &&
                start - prev.end < 0.8 &&
                end - prev.start <= 25.0
            ) {
                prev.end = max(prev.end, end)
            } else {
                merged.add(NormalizedTurn(start, end, spk))
            }
        }

        val finalTurns = mutableListOf<NormalizedTurn>()
        for (turn in merged) {
            val dur = turn.end - turn.start
            if (dur <= 28.0) {
                finalTurns.add(turn)
                continue
            }
            var cursor = turn.start
            while (cursor < turn.end) {
                val nextEnd = min(turn.end, cursor + 24.0)
                if (nextEnd - cursor >= 0.25) {
                    finalTurns.add(NormalizedTurn(cursor, nextEnd, turn.speakerId))
                }
                cursor = nextEnd
            }
        }
        return finalTurns
    }

    private fun readWavPcm16Mono(wavFile: File): FloatArray {
        val bytes = wavFile.readBytes()
        if (bytes.size < 44) {
            throw IllegalStateException("音频文件过短或为空")
        }
        val riff = String(bytes, 0, 4, Charsets.US_ASCII)
        val wave = String(bytes, 8, 4, Charsets.US_ASCII)
        if (riff != "RIFF" || wave != "WAVE") {
            throw IllegalStateException("不支持的音频格式（仅支持 PCM WAV）")
        }

        val bb = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        var offset = 12
        var channels = 1
        var bitsPerSample = 16
        var dataOffset = -1
        var dataSize = 0

        while (offset + 8 <= bytes.size) {
            val chunkId = String(bytes, offset, 4, Charsets.US_ASCII)
            val chunkSize = bb.getInt(offset + 4)
            val payloadOffset = offset + 8
            if (chunkSize < 0) break
            if (chunkId == "fmt " && chunkSize >= 16 && payloadOffset + 16 <= bytes.size) {
                channels = bb.getShort(payloadOffset + 2).toInt() and 0xFFFF
                bitsPerSample = bb.getShort(payloadOffset + 14).toInt() and 0xFFFF
            } else if (chunkId == "data") {
                dataOffset = payloadOffset
                dataSize = min(chunkSize, bytes.size - payloadOffset)
                break
            }
            offset = payloadOffset + chunkSize + (chunkSize and 1)
        }

        if (dataOffset < 0 || dataSize <= 0) {
            throw IllegalStateException("音频文件中未找到有效的音频数据")
        }
        if (bitsPerSample != 16) {
            throw IllegalStateException("仅支持 16-bit PCM WAV，当前为 $bitsPerSample-bit")
        }
        val safeChannels = max(1, channels)
        val frameSize = 2 * safeChannels
        val frameCount = dataSize / frameSize
        val samples = FloatArray(frameCount)
        for (i in 0 until frameCount) {
            var sum = 0f
            val base = dataOffset + i * frameSize
            for (ch in 0 until safeChannels) {
                sum += bb.getShort(base + ch * 2) / 32768f
            }
            samples[i] = sum / safeChannels
        }
        return samples
    }

    private fun patchWavHeader(file: File, pcmDataBytes: Long) {
        if (!file.exists()) return
        val totalDataLen = pcmDataBytes + 36L
        val byteRate = SAMPLE_RATE * 2L
        val header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN)
        header.put("RIFF".toByteArray(Charsets.US_ASCII))
        header.putInt(totalDataLen.toInt())
        header.put("WAVE".toByteArray(Charsets.US_ASCII))
        header.put("fmt ".toByteArray(Charsets.US_ASCII))
        header.putInt(16) // PCM chunk size
        header.putShort(1) // AudioFormat PCM
        header.putShort(1) // Mono
        header.putInt(SAMPLE_RATE)
        header.putInt(byteRate.toInt())
        header.putShort(2) // BlockAlign
        header.putShort(16) // BitsPerSample
        header.put("data".toByteArray(Charsets.US_ASCII))
        header.putInt(pcmDataBytes.toInt())
        RandomAccessFile(file, "rw").use { raf ->
            raf.seek(0L)
            raf.write(header.array())
        }
    }

    private fun round2(v: Double): Double {
        return Math.round(v * 100.0) / 100.0
    }
}
