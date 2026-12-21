package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.DocumentsContract
import android.system.ErrnoException
import android.system.OsConstants
import org.json.JSONArray
import org.json.JSONObject
import java.io.FileNotFoundException
import java.util.UUID

/** A virtual directory, not a mapping to any part of the attachment store. The trusted
 * session and every byte disappear together when the process or owner session ends. */
internal object KeecoPublishedDocuments {
    val actions = setOf("provider.publish", "provider.list", "provider.remove")
    private val reference = Regex("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
    private const val lifetime = 10 * 60 * 1000L
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private class Session(val issuer: Any, val account: String, val expiresAt: Long) {
        val root = UUID.randomUUID().toString()
    }
    data class Document(val id: String, val name: String, val type: String, val size: Int)
    private class Copy(val context: Context, val ref: String, val document: Document, val bytes: ByteArray,
                       val deadline: Long, val root: String) {
        var opened = false
    }
    private var session: Session? = null
    private val copies = mutableMapOf<String, Copy>()

    @Synchronized fun update(issuer: Any, input: JSONObject) {
        val account = input.opt("accountScope") as? String
        val expires = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        val old = session
        if (old?.issuer === issuer && old.account == account && old.expiresAt == expires &&
            expires > System.currentTimeMillis()) return
        if (old != null) revoke(old.issuer)
        if (!account.isNullOrBlank() && account.length <= 256 && expires > System.currentTimeMillis())
            session = Session(issuer, account, expires)
    }

    @Synchronized fun revoke(issuer: Any) {
        if (session?.issuer !== issuer) return
        session = null
        for (id in copies.keys.toList()) discard(id)
    }

    private fun prune() {
        val current = session ?: return
        if (current.expiresAt <= System.currentTimeMillis()) return revoke(current.issuer)
        val now = SystemClock.elapsedRealtime()
        copies.values.filter { it.deadline <= now }.forEach { discard(it.document.id) }
    }

    @Synchronized fun ticket(issuer: Any, account: String): String? {
        prune()
        return session?.takeIf { it.issuer === issuer && it.account == account }?.root
    }

    private fun authorize(ticket: String?, account: String): Session {
        prune()
        return session?.takeIf { it.root == ticket && it.account == account }
            ?: throw KeecoDeviceData.Refused("provider_session_expired")
    }

    private fun changed(context: Context, root: String, removed: String? = null) {
        main.post {
            val authority = context.packageName + ".published"
            if (removed != null) runCatching {
                context.revokeUriPermission(DocumentsContract.buildDocumentUri(authority, removed),
                    Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
            }
            runCatching {
                context.contentResolver.notifyChange(DocumentsContract.buildRootsUri(authority), null)
                context.contentResolver.notifyChange(DocumentsContract.buildChildDocumentsUri(authority, root), null)
            }
        }
    }

    private fun discard(id: String) {
        val copy = copies.remove(id) ?: return
        copy.bytes.fill(0)
        changed(copy.context, copy.root, id)
    }

    @Synchronized fun publish(context: Context, ticket: String?, account: String, ref: String,
                              name: String, type: String, bytes: ByteArray) {
        val current = authorize(ticket, account)
        require(reference.matches(ref) && copies.values.none { it.ref == ref })
        require(name.isNotBlank() && name !in setOf(".", "..") && name.length <= 180 &&
            !name.contains(Regex("[/\\\\\\p{Cc}\\p{Cf}]")))
        require(type.length <= 128 && type.matches(Regex("[a-zA-Z0-9.+-]+/[a-zA-Z0-9.+-]+")) &&
            type != DocumentsContract.Document.MIME_TYPE_DIR)
        if (bytes.isEmpty() || copies.size >= 100 || copies.values.sumOf { it.bytes.size } + bytes.size > KeecoDeviceData.LIMIT)
            throw KeecoDeviceData.Refused("provider_limit")
        // The picker gets a fresh opaque id. A receipt or a historical URI is never a grant.
        val document = Document(UUID.randomUUID().toString(), name, type, bytes.size)
        val ttl = minOf(lifetime, current.expiresAt - System.currentTimeMillis())
        if (ttl <= 0) throw KeecoDeviceData.Refused("provider_session_expired")
        copies[document.id] = Copy(context.applicationContext, ref, document, bytes, SystemClock.elapsedRealtime() + ttl, current.root)
        main.postDelayed({ synchronized(this) { discard(document.id) } }, ttl)
        changed(context.applicationContext, current.root)
    }

    @Synchronized fun list(ticket: String?, account: String): JSONObject {
        authorize(ticket, account)
        val items = copies.values.filterNot { it.opened }.map {
            JSONObject().put("ref", it.ref).put("name", it.document.name).put("sizeBytes", it.document.size)
        }
        return JSONObject().put("files", JSONArray(items)).put("truncated", false)
    }

    @Synchronized fun selected(ticket: String?, account: String, ref: String): Document {
        authorize(ticket, account)
        return copies.values.firstOrNull { it.ref == ref }?.document
            ?: throw KeecoDeviceData.Refused("provider_unavailable")
    }

    @Synchronized fun remove(ticket: String?, account: String, ref: String) {
        discard(selected(ticket, account, ref).id)
    }

    @Synchronized fun root(): String? {
        prune()
        return session?.root?.takeIf { copies.values.any { !it.opened } }
    }

    @Synchronized fun children(parent: String): List<Document> {
        if (root() != parent) throw FileNotFoundException()
        return copies.values.filterNot { it.opened }.map { it.document }
    }

    @Synchronized fun document(id: String): Document {
        prune()
        return copies[id]?.document ?: throw FileNotFoundException()
    }

    @Synchronized fun open(id: String) {
        prune()
        val copy = copies[id]?.takeUnless { it.opened } ?: throw FileNotFoundException()
        copy.opened = true
        changed(copy.context, copy.root)
    }

    @Synchronized fun read(id: String, offset: Long, size: Int, out: ByteArray): Int {
        prune()
        val bytes = copies[id]?.takeIf { it.opened }?.bytes ?: throw ErrnoException("read", OsConstants.EBADF)
        if (offset < 0 || size < 0) throw ErrnoException("read", OsConstants.EINVAL)
        if (offset >= bytes.size) return 0
        val count = minOf(size, out.size, bytes.size - offset.toInt())
        bytes.copyInto(out, 0, offset.toInt(), offset.toInt() + count)
        return count
    }

    @Synchronized fun release(id: String) { if (copies[id]?.opened == true) discard(id) }
}
