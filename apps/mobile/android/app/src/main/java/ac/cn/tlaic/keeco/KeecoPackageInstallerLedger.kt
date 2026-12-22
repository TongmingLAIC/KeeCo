package ac.cn.tlaic.keeco

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** Only the receiver may settle a submitted session after the initiating UI has gone away. */
internal class KeecoPackageInstallerLedger(context: Context) {
    private val store = context.getSharedPreferences("keeco-installer-jobs", Context.MODE_PRIVATE)
    private fun rows(owner: String) = store.all.values.mapNotNull {
        (it as? String)?.let(::JSONObject)?.takeIf { row -> row.getString("_owner") == owner }
    }.sortedByDescending { it.getString("createdAt") }

    fun begin(ref: String, owner: String, session: Int, apk: KeecoPackageInstallerArchive) = synchronized(store) {
        check(KeecoJobLedger.reference.matches(ref) && !store.contains(ref))
        val job = KeecoJobLedger.receipt(ref, "queued").put("_owner", owner).put("_session", session)
            .put("packageName", apk.name).put("versionCode", apk.version.toString())
            .put("createdAt", KeecoJobLedger.stamp(System.currentTimeMillis()))
        val edit = store.edit().putString(ref, job.toString())
        // Retain one extra row so the UI can distinguish a full page from truncated history.
        rows(owner).drop(20).forEach { edit.remove(it.getString("ref")) }
        check(edit.commit())
    }

    fun find(ref: String, session: Int): JSONObject? = store.getString(ref, null)?.let(::JSONObject)?.takeIf {
        it.getInt("_session") == session && it.getString("state") in setOf("queued", "unavailable")
    }

    fun settle(ref: String, session: Int, state: String) = synchronized(store) {
        val row = find(ref, session) ?: return@synchronized
        row.put("state", state)
        check(store.edit().putString(ref, row.toString()).commit())
    }

    fun list(owner: String, ref: String?, running: String?): JSONObject = synchronized(store) {
        val all = rows(owner).filter { ref == null || it.getString("ref") == ref }
        val result = JSONArray()
        for (row in all.take(20)) {
            val id = row.getString("ref")
            val state = row.getString("state").let { if (it == "queued" && id != running) "unavailable" else it }
            result.put(KeecoJobLedger.receipt(id, state).put("packageName", row.getString("packageName"))
                .put("versionCode", row.getString("versionCode")).put("createdAt", row.getString("createdAt")))
        }
        JSONObject().put("jobs", result).put("truncated", all.size > 20)
    }
}
