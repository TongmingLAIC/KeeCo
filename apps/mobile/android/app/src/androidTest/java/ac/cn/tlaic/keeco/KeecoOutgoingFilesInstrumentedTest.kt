package ac.cn.tlaic.keeco

import android.accessibilityservice.AccessibilityService
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.util.Base64
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class KeecoOutgoingFilesInstrumentedTest {
    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private val ui get() = instrumentation.uiAutomation
    private val request get() = JSONObject().put("attachmentId", "first")
        .put("additionalAttachmentIds", JSONArray().put("second"))
    private fun file(name: String, size: Int) = JSONObject().put("name", name).put("sizeBytes", size)
        .put("mediaType", "text/plain")
    private fun parts(name: String = "second.txt", size: Int = 4) =
        JSONArray().put(file("first.txt", 3)).put(file(name, size))

    @Before fun isolated() {
        assumeTrue(context.packageName == "ac.cn.tlaic.keeco.acceptance" && Build.PRODUCT == "sdk_phone64_arm64")
        assumeTrue(InstrumentationRegistry.getArguments().getString("isolatedDevice") == "1")
    }

    @Test fun distinctSameNameStreamsAreReadOnlyAndIndividuallyReclaimed() {
        val bytes = KeecoChunkBuffer(7).apply { write("AAABBBB".toByteArray()) }
        val metadata = JSONObject().put("files", parts("first.txt"))
        val files = KeecoOutgoingFiles.parts(metadata, KeecoOutgoingFiles.count(request), bytes.size())
        val outgoing = KeecoOutgoingFiles.prepare(context, files, bytes) { true }
        val clip = checkNotNull(outgoing.intent.clipData)
        try {
            assertEquals(Intent.ACTION_SEND_MULTIPLE, outgoing.intent.action)
            assertEquals(Intent.FLAG_GRANT_READ_URI_PERMISSION, outgoing.intent.flags)
            assertEquals(2, clip.itemCount)
            assertNotEquals(clip.getItemAt(0).uri, clip.getItemAt(1).uri)
            for ((index, expected) in listOf("AAA", "BBBB").withIndex()) {
                val uri = clip.getItemAt(index).uri!!
                assertEquals(context.packageName + ".fileprovider", uri.authority)
                val data = context.contentResolver.openInputStream(uri)!!.bufferedReader().use { it.readText() }
                assertEquals(expected, data)
                context.contentResolver.query(uri, null, null, null, null)!!.use {
                    assertTrue(it.moveToFirst())
                    assertEquals("first.txt", it.getString(it.getColumnIndexOrThrow("_display_name")))
                }
            }
        } finally {
            outgoing.discard()
        }
        for (index in 0..1) {
            val uri = clip.getItemAt(index).uri!!
            assertTrue(runCatching { context.contentResolver.openInputStream(uri)!!.close() }.isFailure)
        }
    }

    @Test fun enforcesCountLengthsAndScopeBeforePresentingSystemChooser() {
        ActivityScenario.launch(MainActivity::class.java).use {
            val native = KeecoDeviceFacilities(context)
            fun call(operation: String, payload: JSONObject) = JSONObject(native.call(operation, payload.toString()))
            fun start(input: JSONObject, action: String = "file.share") =
                call("start", JSONObject().put("action", action).put("input", input))
            try {
                assertTrue(call("describe", JSONObject()).getJSONObject("value").getBoolean("multiShare"))
                assertTrue(start(request, "file.export").has("error"))
                assertTrue(start(request.put("additionalAttachmentIds", JSONArray().put("FIRST"))).has("error"))
                assertTrue(start(request.put("additionalAttachmentIds", JSONArray((1..8).map { it.toString() }))).has("error"))
                val job = JSONObject().put("id", start(request).getInt("value"))
                fun append(offset: Int, text: String) = call("append", job.put("offset", offset)
                    .put("data", Base64.encodeToString(text.toByteArray(), Base64.NO_WRAP)))
                assertFalse(append(0, "AAAB").has("error"))
                assertTrue(append(3, "BBB").has("error"))
                assertFalse(append(4, "BBB").has("error"))
                fun present(files: JSONArray) = call("present", JSONObject().put("id", job.getInt("id")).put("files", files))
                for (bad in listOf(parts(size = 5), parts(size = 3), parts(size = 0), parts("../unsafe"),
                    JSONArray().put(file("first.txt", 7)), parts().put(file("extra.txt", 1)))) {
                    assertTrue(present(bad).has("error"))
                }
                assertTrue(call("present", file("first.txt", 7).put("id", job.getInt("id"))).has("error"))
                if (InstrumentationRegistry.getArguments().getString("screenshots") == "1") {
                    val deadline = SystemClock.elapsedRealtime() + 18000
                    while (SystemClock.elapsedRealtime() < deadline) {
                        val root = ui.rootInActiveWindow
                        if (root?.packageName?.toString() == context.packageName) {
                            val dismiss = listOf("稍后设置", "关闭错误提示").firstNotNullOfOrNull { label ->
                                root.findAccessibilityNodeInfosByText(label)
                                    .firstOrNull { it.isClickable }
                            }
                            if (dismiss != null) dismiss.performAction(android.view.accessibility.AccessibilityNodeInfo.ACTION_CLICK)
                            else if (root.findAccessibilityNodeInfosByText("打开扩展菜单").isNotEmpty()) break
                        }
                        SystemClock.sleep(350)
                    }
                }
                assertFalse(present(parts()).has("error"))
                val deadline = SystemClock.elapsedRealtime() + 8000
                var result = JSONObject()
                do {
                    result = call("poll", job).getJSONObject("value")
                    if (result.optString("status") != "pending" &&
                        ui.rootInActiveWindow?.packageName == "com.android.intentresolver") break
                    SystemClock.sleep(100)
                } while (SystemClock.elapsedRealtime() < deadline)
                assertEquals(result.toString(), "opened", result.optString("status"))
                call("release", job)
                assertEquals("com.android.intentresolver", ui.rootInActiveWindow?.packageName)
                if (InstrumentationRegistry.getArguments().getString("screenshots") == "1") {
                    SystemClock.sleep(800)
                    val image = checkNotNull(ui.takeScreenshot())
                    try {
                        java.io.File(context.cacheDir, "system-multi-share.png").outputStream().use {
                            check(image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it))
                        }
                    } finally { image.recycle() }
                }
                ui.performGlobalAction(AccessibilityService.GLOBAL_ACTION_BACK)
            } finally { native.call("close", "{}") }
        }
    }
}
