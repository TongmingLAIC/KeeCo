package ac.cn.tlaic.keeco

import android.content.Context
import androidx.core.content.edit
import org.json.JSONArray
import org.json.JSONObject
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** Local account binding for system jobs. URLs, notification IDs, paths and printer details never enter receipts. */
internal class KeecoJobLedger(context: Context, private val kind: String, account: String) {
    private val store = context.getSharedPreferences("keeco-$kind-jobs", Context.MODE_PRIVATE)
    private val owner = digest(account.toByteArray())

    init { require(account.isNotBlank() && account.length <= 256) }

    companion object {
        val reference = Regex("[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}")
        fun digest(bytes: ByteArray) = android.util.Base64.encodeToString(
            MessageDigest.getInstance("SHA-256").digest(bytes), android.util.Base64.NO_WRAP)
        fun stamp(millis: Long) = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply {
            timeZone = TimeZone.getTimeZone("UTC")
        }.format(Date(millis))
        fun receipt(ref: String, state: String): JSONObject = JSONObject().put("ref", ref).put("state", state)
    }

    private fun own(json: String?): JSONObject? = json?.let {
        runCatching { JSONObject(it) }.getOrNull()?.takeIf { row -> row.optString("_owner") == owner }
    }
    fun find(ref: String) = own(store.getString(ref, null))
    private fun rows() = store.all.values.mapNotNull { own(it as? String) }.sortedByDescending { it.getString("createdAt") }

    fun reserve(ref: String, name: String, state: String): JSONObject = synchronized(store) {
        if (!reference.matches(ref) || store.contains(ref))
            throw KeecoDeviceData.Refused(if (kind == "print") "print_unavailable" else "download_unavailable")
        val row = receipt(ref, state).put("_owner", owner).put("name", name)
            .put("createdAt", stamp(System.currentTimeMillis()))
        val all = rows()
        val expired = if (all.size >= 100) {
            all.lastOrNull { it.getString("state") in setOf("cancelled", "completed", "failed", "unavailable") }
                ?: throw KeecoDeviceData.Refused(if (kind == "print") "print_unavailable" else "download_limit")
        } else null
        check(store.edit().apply {
            if (expired != null) remove(expired.getString("ref"))
            putString(ref, row.toString())
        }.commit())
        row
    }

    fun save(row: JSONObject) = synchronized(store) {
        val ref = row.getString("ref")
        check(row.optString("_owner") == owner && find(ref) != null)
        store.edit { putString(ref, row.toString()) }
    }

    fun list(input: JSONObject, refresh: (JSONObject) -> Unit): JSONObject {
        val all = if (input.has("ref")) listOfNotNull(find(input.getString("ref"))) else rows()
        val jobs = JSONArray()
        for (row in all.take(50)) {
            refresh(row)
            val result = receipt(row.getString("ref"), row.getString("state"))
                .put("name", row.getString("name")).put("createdAt", row.getString("createdAt"))
            if (kind == "download") {
                result.put("receivedBytes", row.optLong("receivedBytes"))
                if (row.has("totalBytes")) result.put("totalBytes", row.getLong("totalBytes"))
                if (row.has("reason")) result.put("reason", row.getString("reason"))
            }
            jobs.put(result)
        }
        return JSONObject().put("jobs", jobs).put("truncated", all.size > 50)
    }
}
