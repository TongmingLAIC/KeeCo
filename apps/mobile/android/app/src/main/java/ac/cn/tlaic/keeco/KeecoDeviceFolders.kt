package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Process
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
        internal fun singleFileGrant(flags: Int, hasClip: Boolean): Boolean {
            val required = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
            return !hasClip && flags and required == required && flags and Intent.FLAG_GRANT_PREFIX_URI_PERMISSION == 0
        }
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
    private val previewOnly = action in setOf("folder.fetch", "folder.list") && input.opt("preview") == true
    private val fileMode = input.optJSONObject("file")?.getString("mode")
    val openOriginal get() = fileMode == "open"
    private var reviewed: Entry? = null
    private var provider: Int? = null
    val canRequestEdit get() = provider != null && reviewed?.supportsWrite == true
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

    override val confirms get() = (action == "folder.list" || action == "folder.fetch") && !previewOnly && fileMode != "read"
    override val title get() = when {
        previewOnly -> "预览文件夹里的图片"
        openOriginal -> "用其他应用打开原文件"
        fileMode == "read" -> "读取原文件"
        action == "folder.fetch" -> "取用文件夹里的文件"
        else -> "列出文件夹内容"
    }
    override val scope: String
        get() {
            checkAccess()
            val label = name(context, tree!!, confirmation = true)
            if (openOriginal) {
                val entry = original()
                reviewed = entry
                provider = runCatching {
                    if (entry.supportsWrite && !hasWrite(document(entry))) providerUid() else null
                }.getOrNull()
            }
            return label + (path?.let { "/$it" } ?: "") + when {
                previewOnly -> "\n仅在本机显示，不添加为附件，也不发送给模型。"
                canRequestEdit -> "\n编辑前请在系统文件选择器中重新选中这个文件。文件夹仍为只读。"
                openOriginal -> "\n仅向你选择的应用授予这个文件的临时读取权限。"
                fileMode == "read" -> "\n仅在本机查看，不添加为附件，也不发送给模型。"
                action == "folder.fetch" -> "\n把这个文件交给当前任务。"
                else -> "\n第 ${offset + 1}–${offset + limit} 项"
            }
        }
    override val permissions get() = emptyArray<String>()
    override val granted get() = true
    override val refusal get() = ""
    override val settings get() = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null))
    override val handoff: Intent? get() = null

    private data class Entry(val id: String, val name: String, val folder: Boolean, val size: Long?, val modified: Long?,
                             val type: String, val supportsWrite: Boolean)
    private fun children(parent: String): List<Entry> {
        checkAccess()
        val columns = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE, DocumentsContract.Document.COLUMN_LAST_MODIFIED)
        val projection = if (openOriginal) columns + DocumentsContract.Document.COLUMN_FLAGS else columns
        val found = ArrayList<Entry>()
        (context.contentResolver.query(DocumentsContract.buildChildDocumentsUriUsingTree(tree!!, parent), projection, null, null, null) ?: error("provider")).use {
            val flags = it.getColumnIndex(DocumentsContract.Document.COLUMN_FLAGS)
            while (it.moveToNext() && found.size < 5000) {
                val name = it.getString(1).orEmpty()
                if (name.isEmpty() || name.length > 255 || name == "." || name == ".." || name.any { char -> char == '/' || char == '\\' || char.code < 32 }) continue
                val type = it.getString(2).orEmpty()
                found += Entry(it.getString(0), name, type == DocumentsContract.Document.MIME_TYPE_DIR, if (it.isNull(3)) null else it.getLong(3), if (it.isNull(4)) null else it.getLong(4), type,
                    flags >= 0 && it.getInt(flags) and DocumentsContract.Document.FLAG_SUPPORTS_WRITE != 0)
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

    private fun original(): Entry {
        check(openOriginal)
        val entry = resolve(path!!.split("/"), true) ?: error("path")
        if (entry.folder) throw KeecoDeviceData.Refused("folder_unavailable")
        if (reviewed != null && reviewed != entry) throw KeecoDeviceData.Refused("target_changed")
        checkAccess()
        return entry
    }

    fun viewOriginal(): Intent {
        val entry = original()
        val document = DocumentsContract.buildDocumentUriUsingTree(tree!!, entry.id)
        return Intent(Intent.ACTION_VIEW).setDataAndType(document, entry.type)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }

    private fun document(entry: Entry): Uri = DocumentsContract.buildDocumentUri(requireNotNull(tree?.authority), entry.id)
    private fun providerUid() = context.packageManager.resolveContentProvider(requireNotNull(tree?.authority), 0)
        ?.applicationInfo?.uid?.takeUnless { it == Process.myUid() }
    private fun hasWrite(uri: Uri) = context.checkUriPermission(uri, Process.myPid(), Process.myUid(),
        Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED

    fun editPicker(): Intent {
        checkAccess()
        val entry = checkNotNull(reviewed)
        if (!canRequestEdit || provider != providerUid() || hasWrite(document(entry)))
            throw KeecoDeviceData.Refused("permission_denied")
        return Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").addCategory(Intent.CATEGORY_OPENABLE).apply {
            if (Build.VERSION.SDK_INT >= 26) putExtra(DocumentsContract.EXTRA_INITIAL_URI, document(entry))
        }
    }

    fun checkEdit(selected: Uri) {
        checkAccess()
        if (!canRequestEdit || provider != providerUid() || selected != document(checkNotNull(reviewed)))
            throw KeecoDeviceData.Refused("target_changed")
        val access = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        if (!hasWrite(selected) || context.checkUriPermission(selected, Process.myPid(), Process.myUid(), access) != PackageManager.PERMISSION_GRANTED)
            throw KeecoDeviceData.Refused("permission_denied")
    }

    fun editor(selected: Uri): Intent {
        checkEdit(selected)
        val entry = original()
        return Intent(Intent.ACTION_EDIT).setDataAndType(selected, entry.type)
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
    }

    override fun handover(): KeecoDeviceFile? {
        if (action != "folder.fetch") return null
        val entry = resolve(path!!.split("/"), true) ?: error("path")
        val direct = fileMode == "read"
        if (entry.folder || (!direct && (entry.size == null || entry.size == 0L)) ||
            (entry.size != null && entry.size !in 0..KeecoDeviceData.LIMIT))
            throw KeecoDeviceData.Refused("file_unavailable_or_too_large")
        if (previewOnly && entry.type !in setOf("image/png", "image/jpeg", "image/gif", "image/webp", "image/heic", "image/heif"))
            throw KeecoDeviceData.Refused("file_unavailable_or_too_large")
        checkAccess()
        val bytes = context.contentResolver.openInputStream(DocumentsContract.buildDocumentUriUsingTree(tree!!, entry.id))?.use { KeecoDeviceAccess.bounded(it) { KeecoFolderGrants.requireOwner(ticket); check(active()) } } ?: throw KeecoDeviceData.Refused("file_unavailable_or_too_large")
        checkAccess()
        if (!direct && bytes.isEmpty()) throw KeecoDeviceData.Refused("file_unavailable_or_too_large")
        if (direct && (entry.size != null && entry.size != bytes.size.toLong() ||
            resolve(path.split("/"), true)?.let { it.id == entry.id && it.modified == entry.modified } != true))
            throw KeecoDeviceData.Refused("target_changed")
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
