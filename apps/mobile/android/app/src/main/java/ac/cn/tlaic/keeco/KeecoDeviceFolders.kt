package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract
import android.provider.Settings
import org.json.JSONObject

/** Folders the person picked in the system picker. A request names one by the reference minted
 *  when it was picked and a path below it; every step of the path is looked up by name among that
 *  folder's own children, so no request can name a document outside the granted tree. */
internal class KeecoDeviceFolders(private val context: Context, val action: String, private val input: JSONObject,
    private val ticket: Any?, private val active: () -> Boolean) : KeecoDeviceOperation {
    companion object {
        val actions = listOf("folder.grant", "folders.read", "folder.list", "folder.fetch", "folder.revoke")
        // A provider may be offline while the person still needs to see and revoke its grant.
        // Never use a placeholder to identify a target in a confirmation sheet.
        internal fun displayName(confirmation: Boolean, query: () -> String?): String {
            val value = try { query() }
            catch (refused: KeecoDeviceData.Refused) { throw refused }
            catch (_: SecurityException) { throw KeecoDeviceData.Refused(KeecoFolderGrants.UNAVAILABLE) }
            catch (_: Exception) { null }
            if (!value.isNullOrBlank() && value.none { it.isISOControl() }) return KeecoDeviceData.clip(value, 500)
            if (confirmation) throw KeecoDeviceData.Refused(KeecoFolderGrants.UNAVAILABLE)
            return "文件夹名称不可用"
        }

        fun name(context: Context, tree: Uri, confirmation: Boolean = false): String = displayName(confirmation) {
            val uri = DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
            context.contentResolver.query(uri, arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME), null, null, null)
                ?.use { if (it.moveToFirst()) it.getString(0) else null }
        }
    }

    private val paged = action == "folders.read" || action == "folder.list"
    private val limit = if (paged) input.getInt("limit").also { require(it in 1..100) } else 1
    private val offset = if (paged && input.has("cursor")) input.getString("cursor").let { require(it.length <= 9); it.toInt() }.also { require(it > 0) } else 0
    private val ref = if (action == "folders.read") null else input.getString("ref").also { require(it.length in 1..512) }
    private val path = if (input.has("path")) input.getString("path").also { value ->
        require(value.length in 1..1024 && value.none { it == '\\' || it.code < 32 } && value.split("/").none { it.isEmpty() || it == "." || it == ".." })
    } else null
    private val tree: Uri? = ref?.let { KeecoFolderGrants.tree(context, ticket, it) }

    fun checkAccess() {
        if (!active()) throw KeecoDeviceData.Refused(KeecoFolderGrants.EXPIRED)
        KeecoFolderGrants.requireOwner(ticket)
        if (ref != null && KeecoFolderGrants.tree(context, ticket, ref) != tree)
            throw KeecoDeviceData.Refused(KeecoFolderGrants.UNAVAILABLE)
    }

    init {
        KeecoFolderGrants.requireOwner(ticket)
        require(action in actions && action != "folder.grant")
        if (action == "folder.fetch") require(path != null)
    }

    override val confirms get() = action == "folder.list" || action == "folder.fetch"
    override val title get() = if (action == "folder.fetch") "取用文件夹里的文件" else "列出文件夹内容"
    override val scope: String
        get() {
            checkAccess()
            val label = name(context, tree!!, confirmation = true)
            return label + (path?.let { "/$it" } ?: "") + if (action == "folder.fetch") "\n把这个文件交给当前任务。" else "\n第 ${offset + 1}–${offset + limit} 项"
        }
    override val permissions get() = emptyArray<String>()
    override val granted get() = true
    override val refusal get() = ""
    override val settings get() = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
    override val handoff: Intent? get() = null

    private class Entry(val id: String, val name: String, val folder: Boolean, val size: Long?, val modified: Long?, val type: String)
    private fun children(parent: String): List<Entry> {
        checkAccess()
        val columns = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED)
        val found = ArrayList<Entry>()
        (context.contentResolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree!!, parent), columns, null, null, null) ?: error("provider")).use {
            while (it.moveToNext() && found.size < 5000) {
                val name = it.getString(1).orEmpty()
                if (name.isEmpty() || name.length > 255 || name == "." || name == ".." || name.any { char -> char == '/' || char == '\\' || char.code < 32 }) continue
                val type = it.getString(2).orEmpty()
                found += Entry(it.getString(0), name, type == DocumentsContract.Document.MIME_TYPE_DIR, if (it.isNull(3)) null else it.getLong(3), if (it.isNull(4)) null else it.getLong(4), type)
            }
        }
        return found
    }
    private fun resolve(segments: List<String>, file: Boolean): Entry? {
        var parent = DocumentsContract.getTreeDocumentId(tree!!); var entry: Entry? = null
        for ((index, segment) in segments.withIndex()) {
            entry = children(parent).singleOrNull { it.name == segment && (it.folder || file && index == segments.lastIndex) } ?: throw KeecoDeviceData.Refused("folder_unavailable")
            parent = entry.id
        }
        return entry
    }

    override fun handover(): KeecoDeviceFile? {
        if (action != "folder.fetch") return null
        val entry = resolve(path!!.split("/"), true) ?: error("path")
        if (entry.folder || entry.size == null || entry.size !in 1..KeecoDeviceData.LIMIT) throw KeecoDeviceData.Refused("file_unavailable_or_too_large")
        checkAccess()
        val bytes = context.contentResolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree!!, entry.id))?.use { KeecoDeviceAccess.bounded(it) { KeecoFolderGrants.requireOwner(ticket); check(active()) } } ?: throw KeecoDeviceData.Refused("file_unavailable_or_too_large")
        checkAccess()
        if (bytes.isEmpty()) throw KeecoDeviceData.Refused("file_unavailable_or_too_large")
        return KeecoDeviceFile(bytes, entry.type.takeIf { Regex("^[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+$").matches(it) } ?: "application/octet-stream", KeecoDeviceData.clip(entry.name, 180))
    }

    override fun perform(): JSONObject = when (action) {
        "folders.read" -> page(KeecoFolderGrants.list(context, ticket).entries.map {
            checkAccess()
            it.key to name(context, it.value)
        }.sortedWith(compareBy({ it.second }, { it.first }))) { JSONObject().put("ref", it.first).put("name", it.second) }
        "folder.revoke" -> {
            checkAccess()
            KeecoFolderGrants.revoke(context, ticket, checkNotNull(ref))
            JSONObject()
        }
        "folder.list" -> {
            val segments = path?.split("/").orEmpty()
            val parent = resolve(segments, false)?.id ?: DocumentsContract.getTreeDocumentId(tree!!)
            page(children(parent).sortedWith(compareBy({ !it.folder }, { it.name }, { it.id })).filter { (segments + it.name).joinToString("/").length <= 1024 }) { entry ->
                JSONObject().put("name", entry.name).put("path", (segments + entry.name).joinToString("/")).put("kind", if (entry.folder) "folder" else "file").apply {
                    if (!entry.folder && entry.size != null && entry.size >= 0) put("sizeBytes", entry.size)
                    if (entry.modified != null && entry.modified in 1..4102444800000L) put("modifiedAt", KeecoDeviceData.stamp(entry.modified))
                }
            }
        }
        else -> error("action")
    }
    private fun <T> page(all: List<T>, record: (T) -> JSONObject): JSONObject {
        require(offset <= all.size)
        val records = org.json.JSONArray()
        for (item in all.subList(offset, minOf(offset + limit, all.size))) records.put(record(item))
        return JSONObject().put("records", records).apply { if (offset + limit < all.size) put("cursor", (offset + limit).toString()) }
    }
}
