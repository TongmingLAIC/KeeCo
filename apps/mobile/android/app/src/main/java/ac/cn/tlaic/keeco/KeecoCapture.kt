package ac.cn.tlaic.keeco

import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.hardware.display.DisplayManager
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.IBinder
import android.provider.MediaStore
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import java.io.File

internal object KeecoCapture {
    private const val limit = KeecoDeviceData.LIMIT

    fun hasCamera(context: Context): Boolean = runCatching {
        context.packageManager.hasSystemFeature(android.content.pm.PackageManager.FEATURE_CAMERA_ANY) &&
            context.getSystemService(android.hardware.camera2.CameraManager::class.java).cameraIdList.isNotEmpty()
    }.getOrDefault(false)

    private fun target(task: KeecoSystemTask, suffix: String): File {
        val dir = File(task.host.filesDir, "exports/camera").apply { mkdirs() }
        dir.listFiles()?.filter { it.lastModified() < System.currentTimeMillis() - 3600000 }?.forEach { it.delete() }
        return File.createTempFile("capture-", suffix, dir).also { file -> task.dispose { file.delete() } }
    }

    fun camera(task: KeecoSystemTask) {
        val video = when (task.input.optString("kind", "photo")) {
            "photo" -> false
            "video" -> true
            else -> error("invalid_kind")
        }
        val host = task.host
        val file = target(task, if (video) ".mp4" else ".jpg")
        val uri = FileProvider.getUriForFile(host, host.packageName + ".fileprovider", file)
        val grants = Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION
        val intent = Intent(if (video) MediaStore.ACTION_VIDEO_CAPTURE else MediaStore.ACTION_IMAGE_CAPTURE)
            .putExtra(MediaStore.EXTRA_OUTPUT, uri).addFlags(grants)
        intent.clipData = ClipData.newRawUri("capture", uri)
        if (video) intent.putExtra(MediaStore.EXTRA_DURATION_LIMIT, 30)
            .putExtra(MediaStore.EXTRA_SIZE_LIMIT, limit.toLong()).putExtra(MediaStore.EXTRA_VIDEO_QUALITY, 0)
        task.dispose { host.revokeUriPermission(uri, grants) }
        task.activity(intent) {
            // Ignore arbitrary result URIs. Accept only the one file granted to the camera.
            host.revokeUriPermission(uri, grants)
            Thread {
                task.guard {
                    if (file.length() !in 1..limit.toLong()) return@guard task.fail("media_unavailable_or_too_large")
                    if (video) task.deliver(recording(file, true, "camera.mp4"))
                    else task.deliver(photo(file))
                }
            }.start()
        }
    }

    internal fun photo(file: File): KeecoDeviceFile {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.path, options)
        require(options.outWidth in 1..32768 && options.outHeight in 1..32768 && options.outMimeType == "image/jpeg")
        options.inJustDecodeBounds = false
        options.inSampleSize = 1
        while (maxOf(options.outWidth, options.outHeight) / options.inSampleSize > 3072) options.inSampleSize *= 2
        val rotate = when (ExifInterface(file.path).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)) {
            3 -> 180f
            6 -> 90f
            8 -> 270f
            else -> 0f
        }
        val source = BitmapFactory.decodeFile(file.path, options) ?: error("invalid_photo")
        try {
            val image = if (rotate == 0f) source else Bitmap.createBitmap(
                source, 0, 0, source.width, source.height, Matrix().apply { postRotate(rotate) }, true)
            try {
                val output = KeecoChunkBuffer(limit)
                check(image.compress(Bitmap.CompressFormat.JPEG, 90, output))
                return KeecoDeviceFile(output.toByteArray(), "image/jpeg", "camera.jpg")
            } finally { if (image !== source) image.recycle() }
        } finally { source.recycle() }
    }

    private fun recording(file: File, video: Boolean, name: String): KeecoDeviceFile {
        require(file.length() in 1..limit.toLong())
        val metadata = MediaMetadataRetriever()
        try {
            metadata.setDataSource(file.absolutePath)
            val key = if (video) MediaMetadataRetriever.METADATA_KEY_HAS_VIDEO else MediaMetadataRetriever.METADATA_KEY_HAS_AUDIO
            require(metadata.extractMetadata(key) == "yes")
            require((metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L) > 0)
            if (video) require(metadata.extractMetadata(MediaMetadataRetriever.METADATA_KEY_MIMETYPE) == "video/mp4")
        } finally { metadata.release() }
        val bytes = file.inputStream().use { KeecoDeviceAccess.bounded(it) }
        require(bytes.size > 12 && bytes.copyOfRange(4, 8).decodeToString() == "ftyp")
        return KeecoDeviceFile(bytes, if (video) "video/mp4" else "audio/mp4", name)
    }

    fun audio(task: KeecoSystemTask, seconds: Int) {
        task.foreground()
        record(task, seconds, null)
    }

    fun screen(task: KeecoSystemTask, seconds: Int) {
        val manager = task.host.getSystemService(MediaProjectionManager::class.java)
        task.activity(manager.createScreenCaptureIntent()) { consent ->
            if (consent == null) return@activity task.fail("permission_denied")
            task.later(0) {
                task.foreground()
                KeecoProjectionService.start(task) {
                    val projection = manager.getMediaProjection(Activity.RESULT_OK, consent) ?: error("projection")
                    task.dispose { projection.stop() }
                    val callback = object : MediaProjection.Callback() {
                        override fun onStop() { task.finish("cancelled") }
                    }
                    projection.registerCallback(callback, task.main)
                    task.dispose { projection.unregisterCallback(callback) }
                    record(task, seconds, projection)
                }
            }
        }
    }

    @Suppress("DEPRECATION")
    private fun record(task: KeecoSystemTask, seconds: Int, projection: MediaProjection?) {
        val video = projection != null
        val file = target(task, if (video) ".mp4" else ".m4a")
        val recorder = if (Build.VERSION.SDK_INT >= 31) MediaRecorder(task.host) else MediaRecorder()
        task.dispose { recorder.release() }
        if (video) recorder.setVideoSource(MediaRecorder.VideoSource.SURFACE)
        else recorder.setAudioSource(MediaRecorder.AudioSource.MIC)
        recorder.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
        val display = task.host.resources.displayMetrics
        val scale = minOf(1.0, 1280.0 / maxOf(display.widthPixels, display.heightPixels))
        val width = (display.widthPixels * scale / 16).toInt() * 16
        val height = (display.heightPixels * scale / 16).toInt() * 16
        if (video) {
            recorder.setVideoSize(width, height)
            recorder.setVideoEncoder(MediaRecorder.VideoEncoder.H264)
            recorder.setVideoEncodingBitRate(1_500_000)
            recorder.setVideoFrameRate(24)
        } else {
            recorder.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
            recorder.setAudioSamplingRate(44100)
            recorder.setAudioEncodingBitRate(96000)
        }
        recorder.setOutputFile(file.path)
        recorder.setMaxFileSize(limit.toLong())
        recorder.setOnInfoListener { _, what, _ ->
            if (what == MediaRecorder.MEDIA_RECORDER_INFO_MAX_FILESIZE_REACHED) task.fail("media_unavailable_or_too_large")
        }
        recorder.setOnErrorListener { _, _, _ -> task.fail("recording_failed") }
        recorder.prepare()
        if (projection != null) {
            val surface = recorder.surface
            task.dispose { surface.release() }
            val mirror = projection.createVirtualDisplay("KeeCo", width, height, display.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR, surface, null, task.main) ?: error("projection")
            task.dispose { mirror.release() }
        }
        recorder.start()
        var stopped = false
        task.dispose { if (!stopped) recorder.stop() }
        fun stop() {
            if (stopped || !task.active) return
            stopped = true
            recorder.stop()
            Thread {
                task.guard {
                    task.deliver(recording(file, video, if (video) "screen.mp4" else "recording.m4a"))
                }
            }.start()
        }
        task.later(seconds * 1000L) { stop() }
        if (!video) {
            val timer = android.widget.Chronometer(task.host).apply {
                textSize = 32f
                gravity = android.view.Gravity.CENTER
                setPadding(0, (resources.displayMetrics.density * 12).toInt(), 0, 0)
                start()
            }
            val sheet = KeecoActionSheet(task.host, task.action, "结束并使用录音")
            task.dispose { timer.stop(); sheet.dismiss() }
            sheet.present("正在录音", "最长录制 $seconds 秒。取消会丢弃本次录音。", timer, false,
                { task.finish("cancelled") }) { task.guard { stop() } }
            // AAC needs a first sample before stop() can finalize a valid container.
            val finish = sheet.findViewById<android.view.View>(android.R.id.button1)
            finish.isEnabled = false
            task.later(500) { finish.isEnabled = true }
        }
    }
}

/** Projection consent is single-use. Keep it out of service intents and never restart a capture. */
class KeecoProjectionService : Service() {
    companion object {
        private var pending: ((Boolean) -> Unit)? = null
        private var sequence = 0
        internal fun start(task: KeecoSystemTask, ready: () -> Unit) {
            check(pending == null)
            val id = ++sequence
            val app = task.host.applicationContext
            val intent = Intent(app, KeecoProjectionService::class.java).putExtra("sequence", id)
            pending = { started -> if (started) task.guard(ready) else task.fail("recording_unavailable") }
            task.dispose {
                if (sequence == id) {
                    pending = null
                    app.stopService(intent)
                }
            }
            ContextCompat.startForegroundService(app, intent)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val callback = pending
        if (callback == null || intent?.getIntExtra("sequence", -1) != sequence) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        pending = null
        try { beginProjection() }
        catch (_: Exception) {
            stopSelf(startId)
            callback(false)
            return START_NOT_STICKY
        }
        callback(true)
        return START_NOT_STICKY
    }

    private fun beginProjection() {
        val channel = "keeco-screen-capture"
        if (Build.VERSION.SDK_INT >= 26) getSystemService(NotificationManager::class.java).createNotificationChannel(
            NotificationChannel(channel, "屏幕录制", NotificationManager.IMPORTANCE_LOW))
        val notice = NotificationCompat.Builder(this, channel).setSmallIcon(R.drawable.ic_launcher_foreground)
            .setContentTitle("KeeCo 正在录制屏幕").setOngoing(true).setSilent(true).build()
        if (Build.VERSION.SDK_INT >= 29) startForeground(3101, notice, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION)
        else startForeground(3101, notice)
    }
}
