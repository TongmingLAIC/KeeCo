package ac.cn.tlaic.keeco

import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.os.Environment
import android.provider.MediaStore
import android.webkit.MimeTypeMap
import androidx.annotation.RequiresApi
import androidx.core.content.edit

/** Only reclaim exact, journalled pending rows. The system expires any row we cannot prove is ours. */
@RequiresApi(29)
internal object KeecoDownloadStage {
    private val folder = Environment.DIRECTORY_DOWNLOADS + "/KeeCo/"
    private val collection = MediaStore.Downloads.EXTERNAL_CONTENT_URI
    private fun journal(app: Context) = app.getSharedPreferences("keeco-download-staging", Context.MODE_PRIVATE)
    private fun temporary(token: String) = "KeeCo-pending-$token.bin"

    fun create(app: Context, token: String): Uri {
        val fields = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, temporary(token))
            put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream")
            put(MediaStore.Downloads.RELATIVE_PATH, folder)
            put(MediaStore.Downloads.IS_PENDING, 1)
        }
        val uri = checkNotNull(app.contentResolver.insert(collection, fields))
        val id = ContentUris.parseId(uri)
        journal(app).edit(commit = true) { putLong(token, id) }
        return uri
    }

    fun recover(app: Context, live: (String) -> Boolean) {
        journal(app).all.forEach { (token, id) ->
            if (id is Long && id > 0 && !live(token)) discard(app, token)
        }
    }

    fun discard(app: Context, token: String) {
        val id = journal(app).getLong(token, -1)
        if (id <= 0) return
        val uri = ContentUris.withAppendedId(collection, id)
        runCatching {
            val columns = arrayOf(MediaStore.Downloads._ID, MediaStore.Downloads.RELATIVE_PATH,
                MediaStore.Downloads.OWNER_PACKAGE_NAME, MediaStore.Downloads.IS_PENDING, MediaStore.Downloads.DISPLAY_NAME)
            val values = arrayOf(id.toString(), folder, app.packageName, "1", temporary(token))
            val exact = app.contentResolver.query(uri, columns, null, null, null)?.use { cursor ->
                cursor.moveToFirst() && values.indices.all { cursor.getString(it) == values[it] }
            } ?: return
            if (exact) app.contentResolver.delete(uri, columns.joinToString(" AND ") { "$it = ?" }, values)
            journal(app).edit { remove(token) }
        }
    }

    fun publish(app: Context, token: String, uri: Uri, name: String, size: Long): String? {
        val values = ContentValues().apply {
            put(MediaStore.Downloads.DISPLAY_NAME, name)
            val extension = name.substringAfterLast('.', "").lowercase()
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(extension)?.let { put(MediaStore.Downloads.MIME_TYPE, it) }
            put(MediaStore.Downloads.IS_PENDING, 0)
        }
        // Even an unsuccessful binder call may have published the file. Never delete a public copy.
        val changed = runCatching { app.contentResolver.update(uri, values, null, null) }.getOrNull()
        val actual = runCatching {
            val fields = arrayOf(MediaStore.Downloads.IS_PENDING, MediaStore.Downloads.SIZE, MediaStore.Downloads.DISPLAY_NAME)
            app.contentResolver.query(uri, fields, null, null, null)?.use { cursor ->
                if (!cursor.moveToFirst() || cursor.isNull(0) || cursor.getInt(0) != 0 ||
                    cursor.isNull(1) || cursor.getLong(1) != size) return@use null
                cursor.getString(2)?.takeIf { it != temporary(token) && KeecoDownloadSource.validName(it) }
            }
        }.getOrNull()
        if (actual == null) discard(app, token) else journal(app).edit { remove(token) }
        return actual.takeIf { changed == 1 }
    }
}
