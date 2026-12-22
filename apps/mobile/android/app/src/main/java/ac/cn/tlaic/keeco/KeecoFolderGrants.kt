package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.provider.DocumentsContract
import org.json.JSONObject
import java.util.UUID

/** A session ticket is an object identity. Signing back in, even to the same account, cannot reuse it. */
internal object KeecoFolderGrants {
    const val EXPIRED = "folder_session_expired"
    const val UNAVAILABLE = "folder_unavailable"
    private const val READ = Intent.FLAG_GRANT_READ_URI_PERMISSION
    private val main by lazy { Handler(Looper.getMainLooper()) }
    private class Lease(val issuer: Any, val owner: String, var until: Long, val invalidated: () -> Unit)
    private var current: Lease? = null
    private fun digest(value: String) = KeecoJobLedger.digest(value.toByteArray())
    private fun unavailable(): Nothing = throw KeecoDeviceData.Refused(UNAVAILABLE)

    @Synchronized fun update(issuer: Any, input: JSONObject, invalidated: () -> Unit) {
        val account = (input.opt("accountScope") as? String)?.takeIf { it.isNotBlank() && it.length <= 256 }
        val until = (input.opt("expiresAt") as? Number)?.toLong() ?: 0L
        if (account == null || until <= System.currentTimeMillis()) return close(issuer)
        val previous = current
        val lease = ticket(issuer, account) as? Lease ?: run {
            if (previous != null) close(previous.issuer)
            Lease(issuer, digest(account), until, invalidated).also { current = it }
        }
        lease.until = until
        main.removeCallbacksAndMessages(lease)
        schedule(lease)
    }

    private fun schedule(lease: Lease) {
        main.postAtTime({
            synchronized(this) {
                if (current !== lease) return@synchronized
                if (lease.until <= System.currentTimeMillis()) close(lease.issuer) else schedule(lease)
            }
        }, lease, SystemClock.uptimeMillis() + (lease.until - System.currentTimeMillis()).coerceIn(1L, 86400000L))
    }

    @Synchronized fun close(issuer: Any) {
        val lease = current?.takeIf { it.issuer === issuer } ?: return
        current = null
        main.removeCallbacksAndMessages(lease)
        main.post(lease.invalidated)
    }

    @Synchronized fun ticket(issuer: Any, account: String): Any? = current?.takeIf {
        it.issuer === issuer && it.owner == digest(account) && it.until > System.currentTimeMillis()
    }

    @Synchronized fun requireOwner(ticket: Any?): String = current?.takeIf {
        it === ticket && it.until > System.currentTimeMillis()
    }?.owner ?: throw KeecoDeviceData.Refused(EXPIRED)

    // The old unscoped preferences are never read. Keep only fingerprints here; the URI always
    // comes from Android. A later OS grant for the same tree must not revive a withdrawn reference.
    private fun ledger(context: Context) = context.getSharedPreferences("keeco-owned-folders", Context.MODE_PRIVATE)
    private fun held(context: Context): Map<String, Uri> = context.contentResolver.persistedUriPermissions
        .filter { it.isReadPermission && DocumentsContract.isTreeUri(it.uri) }
        .associate { digest(it.persistedTime.toString() + ":" + it.uri.toString()) to it.uri }

    @Synchronized fun list(context: Context, ticket: Any?): Map<String, Uri> {
        val prefix = requireOwner(ticket) + ":"
        val live = held(context)
        val known = ledger(context)
        val all = known.all
        val missing = all.filter { (key, value) -> key.startsWith(prefix) && (value !is String || value !in live) }.keys
        if (missing.isNotEmpty()) check(known.edit().apply { missing.forEach { remove(it) } }.commit())
        requireOwner(ticket)
        return all.mapNotNull { (key, value) ->
            if (!key.startsWith(prefix) || value !is String) null
            else live[value]?.let { key.removePrefix(prefix) to it }
        }.toMap()
    }

    fun tree(context: Context, ticket: Any?, ref: String): Uri =
        list(context, ticket)[ref] ?: unavailable()

    @Synchronized fun grant(context: Context, ticket: Any?, tree: Uri): String {
        val owner = requireOwner(ticket)
        val authority = tree.authority
        if (tree.scheme != "content" || !DocumentsContract.isTreeUri(tree) || tree.pathSegments.size != 2 ||
            authority.isNullOrEmpty() || authority != tree.encodedAuthority || '@' in authority ||
            authority.startsWith(context.packageName + ".", true) ||
            context.packageManager.resolveContentProvider(authority, 0)?.applicationInfo?.uid == Process.myUid() ||
            context.checkUriPermission(tree, Process.myPid(), Process.myUid(), READ) != PackageManager.PERMISSION_GRANTED)
            unavailable()
        list(context, ticket).entries.singleOrNull { it.value == tree }?.let { return it.key }
        val resolver = context.contentResolver
        val acquired = tree !in held(context).values
        if (acquired) resolver.takePersistableUriPermission(tree, READ)
        try {
            val key = held(context).entries.singleOrNull { it.value == tree }?.key ?: unavailable()
            val ref = UUID.randomUUID().toString()
            requireOwner(ticket)
            val prefs = ledger(context)
            check(prefs.edit().putString("$owner:$ref", key).commit())
            try { requireOwner(ticket) }
            catch (expired: KeecoDeviceData.Refused) {
                check(prefs.edit().remove("$owner:$ref").commit())
                throw expired
            }
            return ref
        } catch (failure: Exception) {
            if (acquired) runCatching { resolver.releasePersistableUriPermission(tree, READ) }
            throw failure
        }
    }

    @Synchronized fun revoke(context: Context, ticket: Any?, ref: String) {
        val uri = tree(context, ticket, ref)
        val key = requireOwner(ticket) + ":" + ref
        val prefs = ledger(context)
        val id = prefs.getString(key, null) ?: unavailable()
        check(prefs.edit().remove(key).commit())
        if (id !in prefs.all.values) runCatching {
            context.contentResolver.releasePersistableUriPermission(uri, READ)
        }
    }
}
