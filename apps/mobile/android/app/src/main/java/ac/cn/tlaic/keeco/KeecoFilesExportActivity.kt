package ac.cn.tlaic.keeco

import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import org.json.JSONObject
import java.lang.ref.WeakReference
import java.util.UUID

/** The tree grant belongs to this short-lived activity. Never persist or revoke the user's other grants. */
class KeecoFilesExportActivity : ComponentActivity() {
    private class Request(
        val batch: KeecoExportBatch, val parts: List<KeecoOutgoingFiles.Part>, val bytes: KeecoChunkBuffer,
        val complete: (JSONObject) -> Unit
    ) {
        val key = UUID.randomUUID().toString()
    }

    companion object {
        private var waiting: Request? = null
        private var current = WeakReference<KeecoFilesExportActivity>(null)

        internal fun parse(input: JSONObject, expiresAt: Any?): KeecoExportBatch = try {
            require(expiresAt is Int || expiresAt is Long)
            require(input.length() == 2 && input.has("attachmentId") && input.has("additionalAttachmentIds"))
            val count = KeecoOutgoingFiles.count(input)
            require(KeecoExportBatch.validId(input.getString("attachmentId")))
            val others = input.getJSONArray("additionalAttachmentIds")
            repeat(others.length()) { require(KeecoExportBatch.validId(others.getString(it))) }
            KeecoExportBatch(count, (expiresAt as Number).toLong())
        } catch (_: Exception) { throw KeecoDeviceData.Refused("invalid_request") }

        internal fun start(host: MainActivity, batch: KeecoExportBatch, parts: List<KeecoOutgoingFiles.Part>,
                           bytes: KeecoChunkBuffer, complete: (JSONObject) -> Unit) {
            if (!batch.active()) return complete(result(batch, false))
            check(waiting == null && current.get() == null)
            val request = Request(batch, parts, bytes, complete)
            waiting = request
            try {
                host.startActivity(Intent(host, KeecoFilesExportActivity::class.java).setAction(request.key))
            } catch (failure: Exception) {
                waiting = null
                throw failure
            }
        }

        internal fun release(batch: KeecoExportBatch) {
            if (waiting?.batch === batch) waiting = null
            current.get()?.takeIf { it.request?.batch === batch }?.close(true)
        }

        internal fun result(batch: KeecoExportBatch, cancelled: Boolean): JSONObject {
            val outcome = batch.settle(cancelled)
            val result = JSONObject()
            when (outcome) {
                "failed" -> return result.put("status", "failed").put("code", "file_export_failed")
                "cancelled" -> return result.put("status", "cancelled")
                "completed" -> result.put("status", "completed")
                else -> result.put("status", "failed").put("code", outcome)
            }
            return result.put("data", JSONObject().put("exported", batch.exported).put("total", batch.total))
        }
    }

    private var request: Request? = null
    private var selected: Uri? = null
    private var copying = false
    private val choose = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { response ->
        val data = response.data
        val required = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        if (request?.batch?.active() != true) close(false)
        else if (response.resultCode == RESULT_CANCELED) close(true)
        else if (response.resultCode != RESULT_OK || data?.data == null || data.clipData != null ||
            data.flags and required != required) close(false)
        else selected = data.data
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val pending = waiting
        if (savedInstanceState != null || pending == null || intent.action != pending.key) {
            finish()
            return
        }
        waiting = null
        request = pending
        current = WeakReference(this)
        if (!pending.batch.active()) return close(true)
        try {
            val picker = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
            val target = requireNotNull(packageManager.resolveActivity(picker,
                PackageManager.MATCH_DEFAULT_ONLY or PackageManager.MATCH_SYSTEM_ONLY)?.activityInfo)
            choose.launch(picker.setComponent(ComponentName(target.packageName, target.name)))
        } catch (_: Exception) { close(false) }
    }

    override fun onResume() {
        super.onResume()
        val tree = selected ?: return
        val job = request ?: return
        selected = null
        if (!job.batch.active()) return close(true)
        copying = true
        val app = applicationContext
        Thread {
            // A thrown create, write, close or read cannot confirm this item. Keep only the verified prefix.
            try { KeecoDocumentCopies(app, tree, job.batch).copy(job.parts, job.bytes) }
            catch (_: Exception) { }
            runOnUiThread { close(false) }
        }.start()
    }

    private fun close(cancelled: Boolean) {
        val job = request ?: return
        request = null
        selected = null
        current.clear()
        val result = result(job.batch, cancelled)
        if (!isFinishing && !isDestroyed) finish()
        job.complete(result)
    }

    override fun onStop() {
        if (copying) close(true)
        super.onStop()
    }

    override fun onDestroy() {
        close(true)
        super.onDestroy()
    }
}
