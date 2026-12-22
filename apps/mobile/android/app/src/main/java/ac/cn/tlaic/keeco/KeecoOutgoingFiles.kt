package ac.cn.tlaic.keeco

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.util.UUID

/** Files handed to the chooser outlive the bridge job, which ends before the recipient can even open them. */
internal class KeecoOutgoingFiles private constructor(
    private val context: Context, private val directory: File, val intent: Intent, private val uris: ArrayList<Uri>
) {
    data class Part(val name: String, val type: String, val size: Int)

    fun discard() {
        uris.forEach { runCatching { context.revokeUriPermission(it, Intent.FLAG_GRANT_READ_URI_PERMISSION) } }
        directory.deleteRecursively()
    }

    fun expire() {
        Handler(Looper.getMainLooper()).postDelayed({ Thread { discard() }.start() }, LIFETIME)
    }

    companion object {
        private const val LIFETIME = 600000L
        private val mime = Regex("[A-Za-z0-9.+-]+/[A-Za-z0-9.+-]+")
        private val unsafe = Regex("[/\\\\\\p{Cc}\\p{Cf}]")

        fun count(request: JSONObject): Int {
            if (!request.has("additionalAttachmentIds")) return 1
            val additional = request.getJSONArray("additionalAttachmentIds")
            require(additional.length() in 1 until KeecoIncomingFiles.MAX_FILES)
            val ids = listOf(request.opt("attachmentId")) + List(additional.length()) { additional.opt(it) }
            require(ids.all { it is String && it.isNotBlank() && it.length <= 256 })
            require(ids.distinctBy { (it as String).lowercase() }.size == ids.size)
            return ids.size
        }

        fun parts(envelope: JSONObject, expected: Int, length: Int): List<Part> {
            require(length in 1..KeecoDeviceData.LIMIT && expected in 1..KeecoIncomingFiles.MAX_FILES)
            val files = if (expected > 1) {
                require(!envelope.has("mediaType") && !envelope.has("name"))
                envelope.getJSONArray("files").also { require(it.length() == expected) }
            } else {
                require(!envelope.has("files"))
                null
            }
            var left = length
            return List(expected) { i ->
                val item = files?.getJSONObject(i) ?: envelope
                val type = item.opt("mediaType") as String
                require(type.length <= 128 && mime.matches(type))
                val raw = if (files != null) item.opt("name") as String else item.optString("name", "file")
                if (files != null) require(raw.isNotBlank() && raw.length <= 180 && !unsafe.containsMatchIn(raw))
                val name = KeecoDeviceData.clip(raw, 180).replace(unsafe, "_").ifBlank { "file" }
                require(name != "." && name != "..")
                val size = if (files != null) item.opt("sizeBytes") as Int else length
                require(size in 1..left)
                left -= size
                Part(name, type, size)
            }.also { require(left == 0) }
        }

        private fun root(context: Context) = File(context.filesDir, "exports/office-share")

        fun cleanExpired(context: Context) {
            val cutoff = System.currentTimeMillis() - LIFETIME
            root(context).listFiles()?.filter { it.lastModified() <= cutoff }?.forEach { it.deleteRecursively() }
        }

        fun prepare(context: Context, parts: List<Part>, bytes: KeecoChunkBuffer, active: () -> Boolean): KeecoOutgoingFiles {
            val directory = File(root(context), "share-" + UUID.randomUUID())
            check(directory.mkdirs())
            try {
                var offset = 0
                val uris = arrayListOf<Uri>()
                for ((index, part) in parts.withIndex()) {
                    check(active())
                    // Distinct backing paths preserve both copies even when the display names coincide.
                    val extension = part.name.substringAfterLast('.', "").takeIf { it.matches(Regex("[A-Za-z0-9]{1,16}")) }
                    val file = File(directory, index.toString() + (extension?.let { ".$it" } ?: ""))
                    file.outputStream().use { bytes.writePart(it, offset, part.size) }
                    offset += part.size
                    uris.add(FileProvider.getUriForFile(context, context.packageName + ".fileprovider", file, part.name))
                }
                check(active() && offset == bytes.size())
                val types = parts.map { it.type }.distinct()
                val type = types.singleOrNull() ?: types.map { it.substringBefore('/') }.distinct().singleOrNull()
                    ?.let { "$it/*" } ?: "*/*"
                val send = if (uris.size > 1)
                    Intent(Intent.ACTION_SEND_MULTIPLE).putParcelableArrayListExtra(Intent.EXTRA_STREAM, uris)
                else Intent(Intent.ACTION_SEND).putExtra(Intent.EXTRA_STREAM, uris.single())
                send.type = type
                send.clipData = ClipData(null, types.toTypedArray(), ClipData.Item(uris.first())).apply {
                    uris.drop(1).forEach { addItem(ClipData.Item(it)) }
                }
                send.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                return KeecoOutgoingFiles(context, directory, send, uris)
            } catch (failure: Exception) {
                directory.deleteRecursively()
                throw failure
            }
        }
    }
}
