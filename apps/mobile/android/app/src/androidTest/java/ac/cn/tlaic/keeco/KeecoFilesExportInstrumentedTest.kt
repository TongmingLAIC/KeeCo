package ac.cn.tlaic.keeco

import android.content.Intent
import android.content.pm.PackageManager
import android.net.ConnectivityManager
import android.os.Build
import android.os.Bundle
import android.os.Process
import android.os.SystemClock
import android.provider.DocumentsContract
import android.util.Base64
import android.view.inspector.WindowInspector
import android.widget.Button
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Test

class KeecoFilesExportInstrumentedTest {
    private val args = InstrumentationRegistry.getArguments()
    private val test = InstrumentationRegistry.getInstrumentation()
    private val app = test.targetContext
    private val native = KeecoDeviceFacilities(app)
    private val first = "019b0f61-1594-7889-92b4-a0da541ecf82"
    private val second = "019b0f61-1594-7889-92b4-a0da541ecf83"
    private val input get() = JSONObject().put("attachmentId", first)
        .put("additionalAttachmentIds", JSONArray().put(second))
    private val payload get() = "first\nsecond\n".toByteArray()
    private fun part(size: Int) = JSONObject().put("name", "Export.txt").put("mediaType", "text/plain").put("sizeBytes", size)
    private val files get() = JSONArray().put(part(6)).put(part(7))

    private fun call(operation: String, envelope: JSONObject) = JSONObject(native.call(operation, envelope.toString()))
    private fun start(request: JSONObject, action: String = "files.export", until: Any? = System.currentTimeMillis() + 120000) =
        call("start", JSONObject().put("action", action).put("input", request).put("approved", true).put("expiresAt", until))
    private fun batch() = KeecoExportBatch(2, System.currentTimeMillis() + 120000)
    private fun job(id: Int) = JSONObject().put("id", id)
    private fun append(id: Int, offset: Int = 0) = call("append", job(id).put("offset", offset)
        .put("data", Base64.encodeToString(payload, Base64.NO_WRAP)))
    private fun present(id: Int, items: JSONArray) = call("present", job(id).put("files", items))
    private fun await(timeout: Long, condition: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + timeout
        do {
            if (condition()) return
            SystemClock.sleep(100)
        } while (SystemClock.elapsedRealtime() < end)
        error("export check timed out")
    }

    @Test fun validateMetadataBeforeCreatingAnyDestination() {
        try {
            for (bad in listOf(null, 0L, -1L, System.currentTimeMillis() + 60000.25, true, "4102444800000"))
                assertEquals("invalid_request", start(input, until = bad).getString("error"))
            assertEquals("file_export_failed", start(input, until = System.currentTimeMillis() - 1).getString("error"))
            for (bad in listOf(input.put("expiresAt", 4102444800000), input.put("extra", 1), input.put("attachmentId", second.uppercase()),
                input.put("attachmentId", "other"), input.put("additionalAttachmentIds", JSONArray()),
                input.put("additionalAttachmentIds", JSONArray(List(8) { java.util.UUID.randomUUID() })),
                input.apply { remove("additionalAttachmentIds") })) assertTrue(start(bad).has("error"))
            assertTrue(start(input, "file.export").has("error"))
            val id = start(input).getInt("value")
            assertTrue(append(id, 1).has("error"))
            assertFalse(append(id).has("error"))
            for (items in listOf(JSONArray().put(part(13)), files.put(part(1)), files.put(0, part(5)),
                files.put(0, part(7)), files.put(0, part(6).put("path", "/")), files.put(0, part(6).put("name", "../unsafe")),
                files.put(1, part(0)), files.put(0, part(6).put("mediaType", "bad")))) {
                assertTrue(present(id, items).has("error"))
            }
            assertTrue(call("present", job(id).put("files", files).put("name", "extra")).has("error"))
            assertEquals("cancelled", call("release", job(id)).getString("value"))
            assertTrue(call("poll", job(id)).has("error"))
        } finally { native.call("close", "{}") }
    }

    @Test fun includeOnlyVerifiedCountsOnIncompleteReceipts() {
        for (amount in 0..2) {
            val batch = batch()
            repeat(amount) { batch.creating(it); batch.verified(it) }
            if (amount < 2) batch.creating(amount)
            val outcome = KeecoFilesExportActivity.result(batch, false)
            assertEquals(if (amount == 2) "completed" else "failed", outcome.getString("status"))
            if (amount < 2) assertEquals("file_export_incomplete", outcome.getString("code"))
            val data = outcome.getJSONObject("data")
            assertEquals(2, data.length())
            assertEquals(2, data.getInt("total"))
            assertEquals(amount, data.getInt("exported"))
        }
        assertEquals("file_export_failed", KeecoFilesExportActivity.result(batch(), false).getString("code"))
        assertEquals("cancelled", KeecoFilesExportActivity.result(batch(), true).getString("status"))
    }

    @Test fun isolatedSystemPickerAndTemporaryGrant() {
        val mode = args.getString("isolatedExport")
        assumeTrue(mode in setOf("folder", "prior", "cancel", "review", "release", "expired") &&
            app.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64" &&
            Build.HARDWARE == "ranchu" && Build.VERSION.SDK_INT == 36 &&
            app.getSystemService(ConnectivityManager::class.java).activeNetwork == null)
        val tree = DocumentsContract.buildTreeDocumentUri("com.android.externalstorage.documents", "primary:Download/KeeCo-Export")
        fun access(flags: Int) = app.checkUriPermission(tree, Process.myPid(), Process.myUid(), flags)
        fun grants() = app.contentResolver.persistedUriPermissions.map { Triple(it.uri, it.isReadPermission, it.isWritePermission) }.toSet()
        if (mode == "prior" && Triple(tree, true, false) !in grants()) {
            val owner = "isolated-export-test"
            val session = JSONObject().put("accountScope", owner).put("expiresAt", System.currentTimeMillis() + 180000)
            assertFalse(call("folders.session", session).has("error"))
            ActivityScenario.launch(MainActivity::class.java).use {
                val request = JSONObject().put("action", "folder.grant").put("accountScope", owner).put("input", JSONObject())
                val id = job(call("start", request).getInt("value"))
                await(85000) { call("poll", id).getJSONObject("value").getString("status") != "pending" }
                assertEquals("completed", call("release", id).getString("value"))
                test.waitForIdleSync()
            }
            assertTrue(Triple(tree, true, false) in grants())
        }
        val initial = grants()
        val read = access(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        val write = access(Intent.FLAG_GRANT_WRITE_URI_PERMISSION)
        // AOSP can report the picker's offered persistable bits even when only READ was taken.
        if (initial.none { it.first == tree }) assertEquals(PackageManager.PERMISSION_DENIED, write)
        else assertTrue(Triple(tree, true, false) in initial)
        ActivityScenario.launch(MainActivity::class.java).use {
            try {
                val expires = System.currentTimeMillis() + if (mode == "expired") 3500 else 120000
                val id = start(input, until = expires).getInt("value")
                assertFalse(append(id).has("error"))
                assertFalse(present(id, files).has("error"))
                assertTrue(present(id, files).has("error"))
                assertTrue(append(id, payload.size).has("error"))
                val ok = mode != "review"
                await(8000) {
                    var pressed = false
                    test.runOnMainSync {
                        val button = WindowInspector.getGlobalWindowViews().firstNotNullOfOrNull {
                            it.findViewById<Button>(if (ok) android.R.id.button1 else android.R.id.button2)?.takeIf { b ->
                                b.isShown && b.width > 0 && b.text.toString() == if (ok) "选择文件夹" else "取消"
                            }
                        }
                        if (button != null) pressed = button.performClick()
                    }
                    pressed
                }
                if (mode == "expired") {
                    val ui = test.uiAutomation
                    await(8000) { ui.rootInActiveWindow?.packageName?.toString()?.endsWith("documentsui") == true }
                    // Simulate the WebView being suspended until the user returns from DocumentsUI.
                    await(5000) { System.currentTimeMillis() >= expires }
                    assertTrue(ui.rootInActiveWindow?.packageName?.toString()?.endsWith("documentsui") == true)
                    test.sendStatus(0, Bundle().apply { putString("stream", "\nexpired while DocumentsUI in foreground, no poll\n") })
                    await(70000) { ui.rootInActiveWindow?.packageName == app.packageName }
                }
                if (mode == "release") {
                    SystemClock.sleep(3000)
                    assertEquals("cancelled", call("release", job(id)).getString("value"))
                    assertTrue(call("poll", job(id)).has("error"))
                } else {
                    var result = JSONObject()
                    await(85000) {
                        result = call("poll", job(id)).getJSONObject("value")
                        result.getString("status") != "pending"
                    }
                    test.sendStatus(0, Bundle().apply { putString("stream", "\nfiles.export ($mode) $result\n") })
                    val saving = mode == "folder" || mode == "prior"
                    assertEquals(when {
                        saving -> "completed"
                        mode == "expired" -> "failed"
                        else -> "cancelled"
                    }, result.getString("status"))
                    if (mode == "expired") {
                        assertEquals("file_export_failed", result.getString("code"))
                        assertFalse(result.has("data"))
                    }
                    if (saving) {
                        assertEquals(2, result.getJSONObject("data").getInt("exported"))
                        assertEquals(2, result.getJSONObject("data").getInt("total"))
                    }
                    assertEquals(result.getString("status"), call("release", job(id)).getString("value"))
                }
                await(3000) {
                    access(Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == write &&
                        access(Intent.FLAG_GRANT_READ_URI_PERMISSION) == read
                }
                assertEquals(initial, grants())
                val prior = initial.any { it.first == tree }
                test.sendStatus(0, Bundle().apply { putString("stream",
                    "\n$mode grants unchanged, prior read-only binding=$prior, persisted write=false, checkUriPermission read=$read write=$write\n") })
            } finally { native.call("close", "{}") }
        }
    }
}
