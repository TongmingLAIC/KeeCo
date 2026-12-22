package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.CancellationSignal
import android.os.Process
import android.provider.OpenableColumns
import org.json.JSONArray
import org.json.JSONObject

/** Read every stream before exposing a receipt. Offset zero always belongs to the first file. */
internal class KeecoIncomingFiles private constructor(val result: JSONObject, val bytes: KeecoChunkBuffer) {
    /** A remote provider can stall in query, open or a pipe read. Stop its work without blocking the UI. */
    class Source {
        val signal = CancellationSignal()
        @Volatile var stream: java.io.InputStream? = null
        @Volatile var reading = false

        fun cancel() {
            if (!reading) return
            val input = stream
            Thread {
                runCatching { input?.close() }
                runCatching { signal.cancel() }
            }.start()
        }
    }

    companion object {
        const val MAX_FILES = 8
        private const val MAX_TEXT = 8000
        private val mime = Regex("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")
        private val unsafe = Regex("[/\\\\\\p{Cc}\\p{Cf}]")

        fun failure(code: String) = KeecoIncomingFiles(
            JSONObject().put("status", "failed").put("code", code), KeecoChunkBuffer(1)
        )

        fun read(context: Context, intent: Intent, shared: Boolean, mediaOnly: Boolean = false, source: Source = Source(),
                 active: () -> Boolean): KeecoIncomingFiles {
            val output = KeecoChunkBuffer(KeecoDeviceData.LIMIT)
            source.reading = true
            return try {
                check(active())
                val uris = streams(intent, shared)
                val text = if (shared) caption(intent, uris.size) else null
                require(uris.isNotEmpty() || text != null)
                if (shared && uris.isNotEmpty() && intent.flags and Intent.FLAG_GRANT_READ_URI_PERMISSION == 0)
                    throw SecurityException()
                uris.forEach { checkGrant(context, it) }
                val files = uris.map { uri ->
                    check(active())
                    readOne(context, uri, mediaOnly, output, source, active)
                }
                check(active())
                val receipt = if (files.size == 1 && text == null) files.single() else JSONObject().apply {
                    if (files.isNotEmpty()) put("files", JSONArray(files))
                    if (text != null) put("data", JSONObject().put("text", text))
                }
                KeecoIncomingFiles(receipt.put("status", "completed"), output)
            } catch (e: Exception) {
                output.reset()
                failure(if (e is SecurityException) "permission_denied" else "media_unavailable_or_too_large")
            } finally {
                source.reading = false
                source.stream = null
            }
        }

        private fun streams(intent: Intent, shared: Boolean): List<Uri> {
            val clip = intent.clipData
            val items = if (clip == null) emptyList() else {
                require(clip.itemCount in 1..MAX_FILES + 1)
                List(clip.itemCount) { clip.getItemAt(it) }.onEach {
                    require(it.intent == null && (it.uri != null || shared && !it.text.isNullOrEmpty()))
                }.mapNotNull { it.uri }
            }
            val streams = if (shared && intent.hasExtra(Intent.EXTRA_STREAM)) {
                // Validate the complete parcel, including nulls and non-URI elements on older Android.
                when (val extra = intent.extras?.get(Intent.EXTRA_STREAM)) {
                    is Uri -> listOf(extra)
                    is List<*> -> {
                        require(extra.size in 1..MAX_FILES)
                        extra.map { it as Uri }
                    }
                    else -> error("stream")
                }
            } else emptyList()
            // Android may mirror EXTRA_STREAM in ClipData, or data in the first clip item.
            if (streams.isNotEmpty() && items.isNotEmpty()) require(streams == items)
            val uris = streams.ifEmpty { items }.ifEmpty { listOfNotNull(intent.data) }
            require(uris.size <= MAX_FILES && uris.distinct().size == uris.size)
            if (intent.data != null) require(intent.data == uris.firstOrNull())
            if (intent.action == Intent.ACTION_SEND_MULTIPLE) require(uris.isNotEmpty())
            return uris
        }

        private fun caption(intent: Intent, files: Int): String? {
            val text = when (val extra = intent.extras?.get(Intent.EXTRA_TEXT)) {
                null -> {
                    val clip = intent.clipData ?: return null
                    List(clip.itemCount) { clip.getItemAt(it).text }
                }
                is CharSequence -> listOf(extra)
                is List<*> -> {
                    require(extra.size == files)
                    extra.map { it as CharSequence? }
                }
                else -> error("caption")
            }
            return buildString {
                for (part in text) if (!part.isNullOrEmpty()) {
                    if (isNotEmpty()) append('\n')
                    require(part.length <= MAX_TEXT - length)
                    append(part)
                }
            }.ifEmpty { null }
        }

        private fun checkGrant(context: Context, uri: Uri) {
            val authority = uri.authority
            // Never turn an incoming address into access via this app's own providers or broad media grants.
            if (uri.scheme != "content" || authority.isNullOrBlank() || authority != uri.encodedAuthority ||
                '@' in authority || authority.startsWith(context.packageName + ".", true) ||
                context.checkUriPermission(uri, Process.myPid(), Process.myUid(), Intent.FLAG_GRANT_READ_URI_PERMISSION) !=
                    PackageManager.PERMISSION_GRANTED ||
                context.packageManager.resolveContentProvider(authority, 0)?.applicationInfo?.uid == Process.myUid())
                throw SecurityException()
        }

        private fun readOne(context: Context, uri: Uri, mediaOnly: Boolean, output: KeecoChunkBuffer, source: Source,
                            active: () -> Boolean): JSONObject {
            val resolver = context.contentResolver
            val type = resolver.getType(uri)?.takeIf { it.length <= 128 && mime.matches(it) }
                ?: "application/octet-stream"
            require(!mediaOnly || type.startsWith("image/") || type.startsWith("video/"))
            var name: String? = null
            var expected: Long? = null
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null, source.signal)?.use {
                if (it.moveToFirst()) {
                    val label = it.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (label >= 0) name = it.getString(label)
                    val size = it.getColumnIndex(OpenableColumns.SIZE)
                    if (size >= 0 && !it.isNull(size)) expected = it.getLong(size).takeIf { n -> n >= 0 }
                }
            }
            val safeName = KeecoDeviceData.clip(name, 180).replace(unsafe, "_")
                .takeIf { it.isNotBlank() && it != "." && it != ".." } ?: "file"
            val start = output.size()
            expected?.let { require(it in 1L..(KeecoDeviceData.LIMIT - start).toLong()) }
            check(active())
            resolver.openAssetFileDescriptor(uri, "r", source.signal)?.use { descriptor ->
                val length = descriptor.length
                if (length >= 0) require(length in 1L..(KeecoDeviceData.LIMIT - start).toLong())
                descriptor.createInputStream().use { stream ->
                    source.stream = stream
                    val buffer = ByteArray(65536)
                    while (true) {
                        check(active())
                        val count = stream.read(buffer)
                        if (count == -1) break
                        require(count > 0)
                        output.write(buffer, 0, count)
                    }
                    descriptor.parcelFileDescriptor.checkError()
                }
                source.stream = null
                if (length >= 0) require(output.size() - start == length.toInt())
            } ?: error("read")
            val size = output.size() - start
            require(size > 0 && (expected == null || expected == size.toLong()))
            return JSONObject().put("name", safeName).put("mediaType", type).put("sizeBytes", size)
        }
    }
}
