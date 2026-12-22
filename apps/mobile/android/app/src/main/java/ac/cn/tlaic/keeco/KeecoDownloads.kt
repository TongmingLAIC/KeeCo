package ac.cn.tlaic.keeco

import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import androidx.annotation.RequiresApi

internal object KeecoDownloads {
    fun intent(pm: PackageManager): Intent? {
        val intent = Intent(DownloadManager.ACTION_VIEW_DOWNLOADS)
        val activity = pm.queryIntentActivities(intent, PackageManager.MATCH_DEFAULT_ONLY)
            .map { it.activityInfo }.firstOrNull {
                it.enabled && it.exported && (it.applicationInfo.flags and ApplicationInfo.FLAG_SYSTEM) != 0
            } ?: return null
        return intent.setClassName(activity.packageName, activity.name)
    }

    fun open(task: KeecoSystemTask) {
        val downloads = intent(task.host.packageManager) ?: return task.fail("handler_unavailable")
        task.host.startActivity(downloads)
        task.finish("opened")
    }

    @RequiresApi(29)
    fun save(task: KeecoSystemTask) {
        task.foreground()
        val progress = AlertDialog.Builder(task.host).setTitle("正在保存副本")
            .setMessage("0%").setNegativeButton("取消") { _, _ -> task.finish("cancelled") }
            .setOnCancelListener { task.finish("cancelled") }.show()
        task.dispose { progress.dismiss() }
        val resolver = task.host.contentResolver
        val name = task.input.getString("name")
        val type = task.input.getString("mediaType")
        Thread {
            try {
                var shown = 0
                val uri = stage(resolver, name, type, task.bytes()) { percent ->
                    if (percent >= shown + 5) {
                        shown = percent
                        task.later(0) { progress.setMessage("$percent%") }
                    }
                    task.active
                }
                // A task may be released while the last chunk is flushing. Cleanup must still run.
                Handler(Looper.getMainLooper()).post {
                    var published = false
                    try {
                        if (!task.active) return@post
                        val ready = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
                        check(resolver.update(uri, ready, null, null) == 1)
                        if (!task.active) return@post
                        published = true
                        task.finish("completed")
                    } catch (_: Exception) { task.fail("download_save_failed") }
                    finally { if (!published) runCatching { resolver.delete(uri, null, null) } }
                }
            } catch (_: Exception) { task.fail("download_save_failed") }
        }.start()
    }

    @RequiresApi(29)
    internal fun stage(resolver: ContentResolver, name: String, type: String, bytes: ByteArray,
                       proceed: (Int) -> Boolean): Uri {
        require(name.isNotBlank() && name.length <= 180 && !name.startsWith(".") &&
            !name.contains(Regex("[/\\\\\\p{Cc}\\p{Cf}]")))
        require(bytes.size in 1..KeecoDeviceData.LIMIT)
        check(proceed(0))
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            put(MediaStore.Downloads.MIME_TYPE, type)
            put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/KeeCo")
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values) ?: error("downloads")
        try {
            resolver.openOutputStream(uri, "w")?.use { stream ->
                for (offset in bytes.indices step 65536) {
                    val count = minOf(65536, bytes.size - offset)
                    stream.write(bytes, offset, count)
                    check(proceed((offset + count) * 100 / bytes.size))
                }
            } ?: error("downloads")
            return uri
        } catch (failure: Exception) {
            runCatching { resolver.delete(uri, null, null) }
            throw failure
        }
    }
}
