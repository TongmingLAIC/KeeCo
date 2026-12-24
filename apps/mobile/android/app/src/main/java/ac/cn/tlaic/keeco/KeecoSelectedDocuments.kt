package ac.cn.tlaic.keeco

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.DocumentsContract

/** Keep fingerprints only. A newly granted URI must not revive a previously revoked attachment. */
internal object KeecoSelectedDocuments {
    private const val READ = Intent.FLAG_GRANT_READ_URI_PERMISSION
    private const val PERSIST = Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION
    private fun digest(value: String) = KeecoJobLedger.digest(value.toByteArray())
    private fun ledger(context: Context) = context.getSharedPreferences("keeco-selected-documents", Context.MODE_PRIVATE)
    private fun key(locator: String) = locator.also { require(it.matches(Regex("[0-9a-f]{64}"))) }
    private fun held(context: Context) = context.contentResolver.persistedUriPermissions
        .filter { it.isReadPermission && !DocumentsContract.isTreeUri(it.uri) }
        .associate { digest("${it.persistedTime}:${it.uri}") to it.uri }

    fun supports(flags: Int) = flags and (READ or PERSIST or Intent.FLAG_GRANT_PREFIX_URI_PERMISSION) == (READ or PERSIST)

    @Synchronized fun retain(context: Context, locator: String, owner: String, uri: Uri): Boolean {
        val prefs = ledger(context)
        require(owner.isNotBlank() && !prefs.contains(key(locator)))
        if (!DocumentsContract.isDocumentUri(context, uri) || DocumentsContract.isTreeUri(uri) ||
            uri != DocumentsContract.buildDocumentUri(requireNotNull(uri.authority), DocumentsContract.getDocumentId(uri))) return false
        val previous = held(context).entries.singleOrNull { it.value == uri }?.key
        val resolver = context.contentResolver
        if (previous == null) {
            try { resolver.takePersistableUriPermission(uri, READ) }
            catch (_: SecurityException) { return false }
        }
        var committed = false
        try {
            val handle = previous ?: held(context).entries.singleOrNull { it.value == uri }?.key ?: return false
            val acquired = previous == null || prefs.all.values.any { it is String && it.endsWith(":held:$handle") }
            val mode = if (acquired) "held" else "external"
            committed = prefs.edit().putString(locator, "${digest(owner)}:$mode:$handle").commit()
            check(committed)
            return true
        } finally {
            if (!committed && previous == null) runCatching { resolver.releasePersistableUriPermission(uri, READ) }
        }
    }

    @Synchronized fun resolve(context: Context, locator: String, owner: String): Uri {
        val entry = checkNotNull(ledger(context).getString(key(locator), null))
        check(owner.isNotBlank() && entry.startsWith(digest(owner) + ":"))
        return checkNotNull(held(context)[entry.substringAfterLast(':')])
    }

    @Synchronized fun release(context: Context, locator: String) {
        val prefs = ledger(context)
        val entry = prefs.getString(key(locator), null) ?: return
        val handle = entry.substringAfterLast(':')
        if (entry.endsWith(":held:$handle") &&
            prefs.all.none { (key, value) -> key != locator && value is String && value.endsWith(":$handle") }) {
            held(context)[handle]?.let { context.contentResolver.releasePersistableUriPermission(it, READ) }
        }
        check(prefs.edit().remove(locator).commit())
    }
}
