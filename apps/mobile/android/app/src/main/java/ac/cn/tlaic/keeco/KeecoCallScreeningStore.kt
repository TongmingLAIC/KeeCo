package ac.cn.tlaic.keeco

import ac.cn.tlaic.keeco.trusted.KeecoKeystore
import android.content.Context
import android.util.AtomicFile
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.UUID

/** Only a single authenticated local session can supply active rules. No history of unrecognised calls. */
internal class KeecoCallScreeningStore(app: Context) {
    private val file = AtomicFile(File(app.noBackupFilesDir, "keeco-screening"))
    private val keys = KeecoKeystore.open(app)

    data class State(val owner: String, val expires: Long, val data: KeecoCallScreeningRules)

    fun erase() {
        file.delete()
        check(!file.baseFile.exists())
    }

    private fun aad(owner: String, expires: Long, batch: String, index: Int, count: Int) =
        "screening:v1:$owner:$expires:$batch:$index:$count".toByteArray()

    fun read(): State? {
        if (!file.baseFile.exists()) return null
        check(file.baseFile.length() in 1..131072)
        val row = JSONObject(file.readFully().decodeToString())
        val owner = row.getString("owner")
        val expires = row.getLong("expires")
        val batch = row.getString("batch")
        val parts = row.getJSONArray("parts")
        val count = parts.length().also { check(it in 1..12) }
        val payload = buildString {
            for (i in 0 until count)
                append(keys.openEnvelopeAad(parts.getString(i), aad(owner, expires, batch, i, count)))
        }
        val data = KeecoCallScreeningRules.parse(JSONObject(Base64.decode(payload, Base64.NO_WRAP).decodeToString()))
        return State(owner, expires, data)
    }

    fun write(state: State) {
        if (state.data.rules.isEmpty()) return erase()
        val batch = UUID.randomUUID().toString()
        // The host keyring bounds each plaintext to 8 KiB. Authenticate page order and generation.
        val chunks = Base64.encodeToString(state.data.json().toString().toByteArray(), Base64.NO_WRAP).chunked(8192)
        val parts = JSONArray(chunks.mapIndexed { i, text ->
            keys.sealEnvelopeAad(text, aad(state.owner, state.expires, batch, i, chunks.size))
        })
        val row = JSONObject().put("owner", state.owner).put("expires", state.expires)
            .put("batch", batch).put("parts", parts)
        val output = file.startWrite()
        try {
            output.write(row.toString().toByteArray())
            file.finishWrite(output)
        } catch (error: Exception) {
            file.failWrite(output)
            throw error
        }
    }
}
